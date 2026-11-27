-- Campus Flora — migration 001: core schema (G0 approved 2026-11-26, lean first database).
-- 13 science tables + 5 game tables + leaderboard view. Standard PostgreSQL + PostGIS;
-- Supabase-specific pieces (auth.uid(), storage) are confined to the functions marked
-- "Supabase seam" and to migration 0002 (storage).
--
-- Principles enforced here:
--   * science is authoritative; game reads science and never writes it
--   * no hard deletes by app roles; every change lands in science.audit_event
--   * clients reach data only through SECURITY DEFINER functions (migration 0003);
--     tables have RLS enabled with no client policies (deny by default)

-- Supabase convention: extensions live in their own schema (keeps hundreds of PostGIS
-- functions out of the public API).
create schema if not exists extensions;
create extension if not exists postgis with schema extensions;
create extension if not exists pgcrypto with schema extensions;
set search_path = public, extensions;

create schema if not exists science;
create schema if not exists game;

-- ---------------------------------------------------------------- identity
create table science.app_user (
  id                  uuid primary key default gen_random_uuid(),
  auth_provider       text not null,                 -- 'supabase', later 'lsua-sso', ...
  auth_subject        text not null,                 -- stable id from the sign-in provider
  role                text not null default 'student' check (role in ('student','reviewer','admin','viewer')),
  display_name        text,                          -- private; never exposed by game functions
  institutional_email text,                          -- private
  is_synthetic        boolean not null default false, -- staging test accounts
  created_at          timestamptz not null default now(),
  deactivated_at      timestamptz,
  unique (auth_provider, auth_subject)
);

-- ---------------------------------------------------------------- reference
create table science.taxon (
  id               uuid primary key default gen_random_uuid(),
  scientific_name  text not null,
  authorship       text,
  rank             text not null check (rank in ('infraspecies','species','genus','family','higher')),
  family           text,
  genus            text,
  gbif_key         text,
  accepted_taxon_id uuid references science.taxon(id),
  source           text not null,
  retrieved_at     timestamptz not null default now(),
  unique (scientific_name, rank)
);

create table science.vocab_term (
  vocabulary  text not null,
  code        text not null check (code ~ '^[a-z][a-z0-9_]{0,63}$'),
  label       text not null,
  definition  text,
  version     text not null,
  active      boolean not null default true,
  primary key (vocabulary, code, version)
);

-- ---------------------------------------------------------------- trees
create sequence science.tree_code_seq start 1;
create sequence science.observation_code_seq start 1;

create table science.tree (
  id                     uuid primary key default gen_random_uuid(),
  tree_code              text not null unique default ('LSUA-T-' || lpad(nextval('science.tree_code_seq')::text, 6, '0'))
                         check (tree_code ~ '^LSUA-T-[0-9]{6}$'),
  geom                   geometry(Point, 4326) not null,
  position_uncertainty_m numeric not null check (position_uncertainty_m > 0),
  position_method        text not null check (position_method in ('gps_raw','gps_map_adjusted','gnss_surveyed','map_digitized','imported')),
  growth_form            text not null default 'single_stem' check (growth_form in ('single_stem','multistem','palm')),
  establishment_origin   text not null default 'unknown' check (establishment_origin in ('planted','spontaneous','unknown')),
  origin_evidence        text,
  management_status      text,
  lifecycle_status       text not null default 'provisional'
                         check (lifecycle_status in ('provisional','active','dead_standing','removed','archived','merged')),
  accepted_taxon_id      uuid references science.taxon(id),
  visibility             text not null default 'public' check (visibility in ('public','campus','zone_only','hidden')),
  merged_into_id         uuid references science.tree(id),
  representative_photo_id uuid,               -- FK added after science.photo exists
  first_observation_id   uuid,                -- FK added after science.observation exists
  verified_at            timestamptz,
  verified_by            uuid references science.app_user(id),
  created_at             timestamptz not null default now(),
  created_by             uuid references science.app_user(id),
  check ((lifecycle_status = 'merged') = (merged_into_id is not null))
);
create index tree_geom_gix on science.tree using gist (geom);

-- ---------------------------------------------------------------- observations
-- One field visit. subject_kind = 'tree' (linked to the inventory) or
-- 'plant_occurrence' (one taxon at one place and time; never a Tree ID).
-- Every observation gets a human-readable code, e.g. LSUA-O-000123 (owner clarification 2).
create table science.observation (
  id                         uuid primary key default gen_random_uuid(),
  observation_code           text not null unique default ('LSUA-O-' || lpad(nextval('science.observation_code_seq')::text, 6, '0'))
                             check (observation_code ~ '^LSUA-O-[0-9]{6,}$'),
  client_submission_id       uuid not null unique,
  observer_id                uuid not null references science.app_user(id),
  subject_kind               text not null check (subject_kind in ('tree','plant_occurrence')),
  tree_id                    uuid references science.tree(id),
  match_status               text check (match_status in ('unmatched','linked_by_student','provisional_new','needs_review','linked_by_reviewer','confirmed_new','rejected')),
  observer_geom              geometry(Point, 4326) not null,
  observer_accuracy_m        numeric not null check (observer_accuracy_m > 0),
  position_source            text not null check (position_source in ('gps','network','manual')),
  plant_geom                 geometry(Point, 4326) not null,
  plant_position_method      text not null check (plant_position_method in ('same_as_observer','offset_estimated','map_adjusted')),
  device_captured_at         timestamptz not null,
  server_received_at         timestamptz not null default now(),
  growth_habit               text,                    -- plant_occurrence only
  abundance_class            text check (abundance_class in ('single','few_2_10','many_over_10')),
  establishment_origin_claim text not null default 'unknown' check (establishment_origin_claim in ('planted','spontaneous','unknown')),
  accepted_taxon_id          uuid references science.taxon(id),
  notes                      text check (char_length(notes) <= 2000),
  course_code                text,
  season_id                  uuid,                    -- FK to game.season added below
  device                     jsonb not null default '{}'::jsonb,
  vocab_version              text not null,
  flags                      text[] not null default '{}',
  review_status              text not null default 'unreviewed' check (review_status in ('unreviewed','provisional','validated','rejected','superseded')),
  retired_at                 timestamptz,
  retire_reason              text,
  check (subject_kind <> 'plant_occurrence' or (tree_id is null and match_status is null and growth_habit is not null)),
  check (subject_kind <> 'tree' or (growth_habit is null and abundance_class is null and match_status is not null))
);
create index observation_tree_idx on science.observation (tree_id);
create index observation_observer_idx on science.observation (observer_id);
create index observation_plant_gix on science.observation using gist (plant_geom);

alter table science.tree add constraint tree_first_observation_fk
  foreign key (first_observation_id) references science.observation(id);

create table science.observation_trait (
  id                  uuid primary key default gen_random_uuid(),
  observation_id      uuid not null references science.observation(id),
  trait               text not null,
  value_term          text,
  value_text          text check (char_length(value_text) <= 500),
  observer_confidence text check (observer_confidence in ('high','medium','low')),
  vocab_version       text not null,
  check (value_term is not null or value_text is not null)
);
create index observation_trait_obs_idx on science.observation_trait (observation_id);

-- Photos live in the private storage bucket 'photos'; this row is the scientific record.
create table science.photo (
  id              uuid primary key,                  -- = upload_id chosen by the client
  observation_id  uuid not null references science.observation(id),
  organ           text not null check (organ in ('whole_tree','whole_plant','trunk_at_1_37m','bark','crown','leaf','flower','fruit','base_roots','symptom','fungal_structure','tag','reference_card')),
  object_key      text not null unique,              -- <auth uid>/<upload_id>.<ext>
  sha256          text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  mime_type       text not null check (mime_type in ('image/jpeg','image/png','image/webp','image/heic')),
  created_by      uuid not null references science.app_user(id),
  created_at      timestamptz not null default now()
);
create index photo_obs_idx on science.photo (observation_id);
create index photo_sha_idx on science.photo (sha256);

alter table science.tree add constraint tree_representative_photo_fk
  foreign key (representative_photo_id) references science.photo(id);

-- ---------------------------------------------------------------- measurements (trees only)
create table science.measurement (
  id                     uuid primary key default gen_random_uuid(),
  observation_id         uuid not null references science.observation(id),
  tree_id                uuid references science.tree(id),     -- filled when the observation is linked
  variable               text not null check (variable in ('dbh','circumference','total_height','crown_diameter_1','crown_diameter_2','stem_count')),
  value                  numeric not null check (value >= 0),
  unit_of_measure        text not null check (unit_of_measure in ('cm','m','count')),
  method                 text not null check (method in ('diameter_tape','tape_circumference','phone_clinometer_tangent','instrument_clinometer','laser_hypsometer','paced','taped','map_adjusted')),
  -- Provenance is derived from the method, never from the client: camera/phone-sensor
  -- methods are experimental until validated (G2); tape and instruments are standard.
  provenance             text not null generated always as (
                           case when method in ('phone_clinometer_tangent') then 'experimental_camera_estimate'
                                when method in ('paced','map_adjusted') then 'field_estimate'
                                else 'standard_field_method' end) stored,
  measurement_height_m   numeric check (measurement_height_m between 0 and 5),
  stem_condition         text,
  stem_number            int check (stem_number between 1 and 6),
  crown_axis_bearing_deg numeric check (crown_axis_bearing_deg >= 0 and crown_axis_bearing_deg < 360),
  raw_inputs             jsonb not null,
  quality_class          text check (quality_class in ('A','B','C','D')),
  validation_status      text not null default 'unreviewed' check (validation_status in ('unreviewed','provisional','validated','rejected','superseded')),
  range_flags            text[] not null default '{}',
  measured_by            uuid not null references science.app_user(id),
  measured_at            timestamptz not null,
  created_at             timestamptz not null default now(),
  check (variable not in ('dbh','circumference') or (unit_of_measure = 'cm' and measurement_height_m is not null and stem_condition is not null)),
  check (variable not in ('total_height','crown_diameter_1','crown_diameter_2') or unit_of_measure = 'm'),
  check (variable <> 'stem_count' or unit_of_measure = 'count')
);
create index measurement_tree_idx on science.measurement (tree_id);

create function science.measurement_requires_tree_observation() returns trigger
language plpgsql as $$
begin
  if (select subject_kind from science.observation where id = new.observation_id) <> 'tree' then
    raise exception 'measurements are recorded only for tree observations' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger measurement_tree_only before insert or update on science.measurement
  for each row execute function science.measurement_requires_tree_observation();

-- ---------------------------------------------------------------- identification
create table science.identification (
  id                     uuid primary key default gen_random_uuid(),
  observation_id         uuid not null references science.observation(id),
  taxon_id               uuid references science.taxon(id),
  scientific_name_verbatim text,
  rank                   text not null check (rank in ('infraspecies','species','genus','family','higher','unknown')),
  source_type            text not null check (source_type in ('student','ai_service','reviewer','import')),
  ai_service             text,
  ai_model_version       text,
  candidates             jsonb,
  basis_photo_ids        uuid[],
  status                 text not null default 'proposed' check (status in ('proposed','accepted','superseded','rejected')),
  supersedes_id          uuid references science.identification(id),
  reviewer_note          text,
  created_by             uuid references science.app_user(id),
  created_at             timestamptz not null default now(),
  -- An AI record is never itself accepted; acceptance creates a reviewer record.
  check (source_type <> 'ai_service' or status in ('proposed','superseded','rejected')),
  check (source_type <> 'ai_service' or (ai_service is not null and candidates is not null))
);
create index identification_obs_idx on science.identification (observation_id);

-- ---------------------------------------------------------------- recognition, review, discovery
create table science.match_decision (
  id               uuid primary key default gen_random_uuid(),
  observation_id   uuid not null references science.observation(id),
  decided_by_role  text not null check (decided_by_role in ('student','reviewer')),
  choice           text not null check (choice in ('already_registered','different_tree','not_sure','linked','new_confirmed','duplicate','rejected')),
  chosen_tree_id   uuid references science.tree(id),
  candidates_shown jsonb not null default '[]'::jsonb,   -- tree codes + distances + algorithm version
  rationale        text,
  decided_by       uuid not null references science.app_user(id),
  decided_at       timestamptz not null default now(),
  check (decided_by_role <> 'reviewer' or rationale is not null)
);

create table science.review_task (
  id            uuid primary key default gen_random_uuid(),
  task_type     text not null check (task_type in ('match','identification','measurement','discovery','flag')),
  target_table  text not null,
  target_id     uuid not null,
  reason        text not null,
  submitter_id  uuid references science.app_user(id),
  status        text not null default 'open' check (status in ('open','in_progress','resolved')),
  outcome       text,
  resolver_id   uuid references science.app_user(id),
  resolved_at   timestamptz,
  created_at    timestamptz not null default now(),
  check (resolver_id is null or submitter_id is null or resolver_id <> submitter_id)
);
create index review_task_open_idx on science.review_task (status, task_type);

create table science.discovery_event (
  id                 uuid primary key default gen_random_uuid(),
  discovery_type     text not null check (discovery_type in ('new_individual','new_campus_species')),
  tree_id            uuid references science.tree(id),
  taxon_id           uuid references science.taxon(id),
  claimant_id        uuid not null references science.app_user(id),
  observation_id     uuid not null references science.observation(id),
  server_received_at timestamptz not null,
  status             text not null default 'pending' check (status in ('pending','verified','rejected','superseded')),
  verified_by        uuid references science.app_user(id),
  verified_at        timestamptz,
  resolution_note    text,
  check (discovery_type <> 'new_individual' or tree_id is not null),
  check (discovery_type <> 'new_campus_species' or taxon_id is not null),
  check (verified_by is null or verified_by <> claimant_id)
);
-- Integrity: at most one verified first-record per tree and per taxon.
create unique index discovery_one_verified_tree on science.discovery_event (tree_id)
  where status = 'verified' and discovery_type = 'new_individual';
create unique index discovery_one_verified_taxon on science.discovery_event (taxon_id)
  where status = 'verified' and discovery_type = 'new_campus_species';

-- ---------------------------------------------------------------- audit
create table science.audit_event (
  id          bigserial primary key,
  table_name  text not null,
  row_id      text,
  action      text not null,
  actor_id    uuid,
  at          timestamptz not null default now(),
  before      jsonb,
  after       jsonb
);

-- ---------------------------------------------------------------- game
create table game.season (
  id        uuid primary key default gen_random_uuid(),
  code      text not null unique check (code ~ '^[0-9]{4}(SP|SU|FA)$'),
  starts_on date not null,
  ends_on   date not null,
  -- Configurable game rules (owner clarification 1). Size classes never restrict
  -- scientific recording; they only decide reward eligibility here.
  rules     jsonb not null default '{
    "rule_version": "xp-2027sp-0",
    "xp": {"new_individual": 10, "new_species": 15, "identification": 2},
    "discovery_xp_size_classes": ["sapling", "tree"],
    "species_xp_size_classes": ["sapling", "tree"],
    "sapling_max_dbh_cm": 2.5
  }'::jsonb,
  check (ends_on > starts_on)
);
alter table science.observation add constraint observation_season_fk foreign key (season_id) references game.season(id);

create table game.player_profile (
  user_id                uuid primary key references science.app_user(id),
  handle                 text not null check (handle ~ '^[A-Za-z0-9_-]{3,24}$'),
  leaderboard_visibility text not null default 'campus' check (leaderboard_visibility in ('hidden','course','campus')),
  updated_at             timestamptz not null default now()
);
create unique index player_handle_ci on game.player_profile (lower(handle));

create table game.points_ledger (
  id           bigserial primary key,
  user_id      uuid not null references science.app_user(id),
  season_id    uuid not null references game.season(id),
  amount       int not null,
  reason       text not null check (reason in ('new_individual','new_species','identification','measurement','correction','reversal','adjustment')),
  source_table text not null,
  source_id    uuid not null,
  rule_version text not null,
  reverses_id  bigint references game.points_ledger(id),
  note         text,
  created_by   uuid references science.app_user(id),
  created_at   timestamptz not null default now(),
  check ((reason = 'reversal') = (reverses_id is not null))
);
-- No double awards for the same record; at most one reversal per entry.
create unique index ledger_once on game.points_ledger (user_id, reason, source_id) where reason <> 'reversal';
create unique index ledger_reverse_once on game.points_ledger (reverses_id) where reverses_id is not null;

create table game.achievement_definition (
  code        text primary key check (code ~ '^[a-z_]{3,40}$'),
  name        text not null,
  description text,
  criteria    jsonb not null,           -- e.g. {"reason":"new_individual","min":3}
  active      boolean not null default true
);

create table game.badge_award (
  user_id    uuid not null references science.app_user(id),
  season_id  uuid not null references game.season(id),
  code       text not null references game.achievement_definition(code),
  awarded_at timestamptz not null default now(),
  primary key (user_id, season_id, code)
);

create view game.leaderboard as
  select s.code as season_code, p.handle, p.leaderboard_visibility, l.user_id, sum(l.amount)::int as points
  from game.points_ledger l
  join game.season s on s.id = l.season_id
  join game.player_profile p on p.user_id = l.user_id
  group by s.code, p.handle, p.leaderboard_visibility, l.user_id;

-- ---------------------------------------------------------------- append-only guards + audit
create function science.audit_row() returns trigger
language plpgsql security definer set search_path = science, public, extensions as $$
begin
  insert into science.audit_event (table_name, row_id, action, actor_id, before, after)
  values (tg_table_schema || '.' || tg_table_name,
          coalesce((case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end) ->> 'id',
                   (case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end) ->> 'user_id'),
          lower(tg_op), nullif(current_setting('campus_flora.actor', true), '')::uuid,
          case when tg_op in ('UPDATE','DELETE') then to_jsonb(old) end,
          case when tg_op in ('INSERT','UPDATE') then to_jsonb(new) end);
  return coalesce(new, old);
end $$;

create function science.forbid_delete() returns trigger language plpgsql as $$
begin
  raise exception 'records are retired, never deleted (%.%)', tg_table_schema, tg_table_name using errcode = 'insufficient_privilege';
end $$;

create function game.forbid_update_delete() returns trigger language plpgsql as $$
begin
  raise exception 'the points ledger is append-only; use a reversal entry' using errcode = 'insufficient_privilege';
end $$;

do $$
declare t text;
begin
  foreach t in array array['science.app_user','science.taxon','science.tree','science.observation','science.observation_trait',
    'science.photo','science.measurement','science.identification','science.match_decision','science.review_task',
    'science.discovery_event','game.season','game.player_profile','game.points_ledger','game.badge_award','game.achievement_definition']
  loop
    execute format('create trigger audit after insert or update or delete on %s for each row execute function science.audit_row()', t);
    execute format('create trigger no_delete before delete on %s for each row execute function science.forbid_delete()', t);
  end loop;
end $$;
create trigger ledger_append_only before update on game.points_ledger
  for each row execute function game.forbid_update_delete();
create trigger audit_append_only before update or delete on science.audit_event
  for each row execute function game.forbid_update_delete();

-- ---------------------------------------------------------------- lock down direct access
-- Clients use only the API functions (migration 0003). RLS on, no client policies.
do $$
declare r record;
begin
  for r in select schemaname, tablename from pg_tables where schemaname in ('science','game') loop
    execute format('alter table %I.%I enable row level security', r.schemaname, r.tablename);
  end loop;
end $$;
revoke all on schema science, game from public;
