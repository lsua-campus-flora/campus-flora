set search_path = public, extensions;
-- Campus Flora — migration 003: API functions implementing contract v1.
-- Every client call goes through these SECURITY DEFINER functions; they validate,
-- enforce roles, write audit context and return JSON in the contract shape.
-- Errors: SQLSTATE PTnnn (PostgREST maps to HTTP nnn); message "<contract_code>|<text>".

-- ---------------------------------------------------------------- helpers
create function science.fail(p_code text, p_message text) returns void
language plpgsql as $$
declare st text := case p_code
  when 'invalid_input' then 'PT400' when 'not_authenticated' then 'PT401' when 'forbidden' then 'PT403'
  when 'not_found' then 'PT404' when 'conflict' then 'PT409' when 'duplicate_submission' then 'PT409'
  when 'quota_exceeded' then 'PT429' when 'rate_limited' then 'PT429' else 'PT500' end;
begin
  raise exception using errcode = st, message = p_code || '|' || p_message;
end $$;

-- Supabase seam: the signed-in subject. Replace this one function to change sign-in method.
create function science.auth_subject() returns text
language sql stable as $$ select nullif(auth.uid()::text, '') $$;

-- Resolve (or provision on first use) the app_user for the current session.
-- Real student registration is disabled at the identity provider; only accounts an
-- admin created can reach this function.
create function science.me() returns science.app_user
language plpgsql security definer set search_path = science, game, public, extensions as $$
declare u science.app_user; sub text := science.auth_subject();
begin
  if sub is null then perform science.fail('not_authenticated', 'Sign in required'); end if;
  select * into u from science.app_user where auth_provider = 'supabase' and auth_subject = sub;
  if not found then
    insert into science.app_user (auth_provider, auth_subject, is_synthetic)
    values ('supabase', sub, coalesce(current_setting('campus_flora.synthetic_default', true), 'true')::boolean)
    returning * into u;
    insert into game.player_profile (user_id, handle)
    values (u.id, 'player_' || substr(replace(u.id::text, '-', ''), 1, 8));
  end if;
  if u.deactivated_at is not null then perform science.fail('forbidden', 'Account deactivated'); end if;
  perform set_config('campus_flora.actor', u.id::text, true);
  return u;
end $$;

create function science.require_reviewer() returns science.app_user
language plpgsql security definer set search_path = science, public, extensions as $$
declare u science.app_user := science.me();
begin
  if u.role not in ('reviewer','admin') then perform science.fail('forbidden', 'Reviewer role required'); end if;
  return u;
end $$;

create function science.pt(p jsonb) returns geometry
language plpgsql immutable set search_path = science, public, extensions as $$
begin
  if p is null or jsonb_typeof(p->'lat') <> 'number' or jsonb_typeof(p->'lon') <> 'number'
     or abs((p->>'lat')::numeric) > 90 or abs((p->>'lon')::numeric) > 180 then
    perform science.fail('invalid_input', 'Invalid position');
  end if;
  return st_setsrid(st_makepoint((p->>'lon')::float8, (p->>'lat')::float8), 4326);
end $$;

create function science.current_season() returns game.season
language sql stable security definer set search_path = game, extensions as $$
  select * from game.season where current_date between starts_on and ends_on order by starts_on desc limit 1
$$;

-- Size class is computed from accepted (non-rejected) measurements; never typed, never a gate.
create function science.tree_size_class(p_tree uuid, p_sapling_max_dbh_cm numeric default 2.5) returns text
language sql stable security definer set search_path = science, extensions as $$
  with d as (
    select max(case when variable = 'dbh' then value when variable = 'circumference' then value / pi() end) as max_dbh,
           (array_agg(value order by measured_at desc) filter (where variable = 'total_height'))[1] as height
    from science.measurement where tree_id = p_tree and validation_status <> 'rejected'
  )
  select case when max_dbh is not null and max_dbh >= p_sapling_max_dbh_cm then 'tree'
              when max_dbh is not null then 'sapling'
              when height is not null and height < 1.37 then 'seedling'
              when height is not null then 'sapling'
              else 'unknown' end
  from d
$$;

create function science.vocab_ok(p_vocabulary text, p_code text, p_version text) returns boolean
language sql stable security definer set search_path = science, extensions as $$
  select exists (select 1 from science.vocab_term where vocabulary = p_vocabulary and code = p_code and version = p_version and active)
$$;

-- Supabase seam: object key of an uploaded photo owned by the current subject, or null.
create function science.uploaded_object_key(p_upload_id uuid) returns text
language sql stable security definer set search_path = storage, public, extensions as $$
  select name from storage.objects
  where bucket_id = 'photos' and name like science.auth_subject() || '/' || p_upload_id::text || '.%'
  limit 1
$$;

create function game.evaluate_badges(p_user uuid, p_season uuid) returns void
language plpgsql security definer set search_path = game, public, extensions as $$
declare d game.achievement_definition; n int;
begin
  for d in select * from game.achievement_definition where active loop
    select count(*) into n from game.points_ledger l
      where l.user_id = p_user and l.season_id = p_season and l.reason = d.criteria->>'reason'
        and not exists (select 1 from game.points_ledger r where r.reverses_id = l.id);
    if n >= (d.criteria->>'min')::int then
      insert into game.badge_award (user_id, season_id, code) values (p_user, p_season, d.code) on conflict do nothing;
    end if;
  end loop;
end $$;

-- Award XP once per (user, reason, source); returns the contract's points_awarded item or null.
create function game.award(p_user uuid, p_reason text, p_source_table text, p_source uuid) returns jsonb
language plpgsql security definer set search_path = game, science, public, extensions as $$
declare s game.season := science.current_season(); amt int; lid bigint;
begin
  if s.id is null then return null; end if;
  amt := coalesce((s.rules->'xp'->>p_reason)::int, 0);
  if amt <= 0 then return null; end if;
  insert into game.points_ledger (user_id, season_id, amount, reason, source_table, source_id, rule_version, created_by)
  values (p_user, s.id, amt, p_reason, p_source_table, p_source, s.rules->>'rule_version', nullif(current_setting('campus_flora.actor', true), '')::uuid)
  on conflict do nothing returning id into lid;
  if lid is null then return null; end if;
  perform game.evaluate_badges(p_user, s.id);
  return jsonb_build_object('handle', (select handle from game.player_profile where user_id = p_user),
                            'amount', amt, 'reason', p_reason, 'rule_version', s.rules->>'rule_version');
end $$;

create function game.reverse_awards(p_source uuid, p_note text) returns void
language plpgsql security definer set search_path = game, extensions as $$
begin
  insert into game.points_ledger (user_id, season_id, amount, reason, source_table, source_id, rule_version, reverses_id, note, created_by)
  select l.user_id, l.season_id, -l.amount, 'reversal', l.source_table, l.source_id, l.rule_version, l.id, p_note,
         nullif(current_setting('campus_flora.actor', true), '')::uuid
  from game.points_ledger l
  where l.source_id = p_source and l.reason <> 'reversal'
    and not exists (select 1 from game.points_ledger r where r.reverses_id = l.id);
end $$;

-- ---------------------------------------------------------------- nearby_trees
create function public.nearby_trees(req jsonb) returns jsonb
language plpgsql stable security definer set search_path = science, public, extensions as $$
declare me science.app_user := science.me(); pos geometry := science.pt(req->'position');
        acc numeric := (req->>'accuracy_m')::numeric; res jsonb;
begin
  if acc is null or acc <= 0 or acc > 5000 then perform science.fail('invalid_input', 'accuracy_m required'); end if;
  with c as (
    select t.*, st_distance(t.geom::geography, pos::geography) as dist,
           greatest(8, acc + t.position_uncertainty_m) as cu
    from science.tree t
    where t.visibility <> 'hidden' and t.lifecycle_status not in ('merged','removed','archived')
      and st_dwithin(t.geom::geography, pos::geography, greatest(8, acc + t.position_uncertainty_m))
    order by dist, t.tree_code limit 25
  )
  select jsonb_build_object(
    'algorithm_version', 'nearby-v1.0',
    'search_radius_m', coalesce(max(c.cu), greatest(8, acc)),
    'candidates', coalesce(jsonb_agg(jsonb_build_object(
        'tree_code', c.tree_code,
        'rank', row_number,
        'distance_m', round(c.dist::numeric, 1),
        'combined_uncertainty_m', c.cu,
        'lifecycle_status', c.lifecycle_status,
        'growth_form', c.growth_form,
        'accepted_name', tx.scientific_name,
        'accepted_rank', tx.rank,
        'common_name', null,
        'thumbnail_url', null,
        'thumbnail_key', p.object_key,
        'score_components', jsonb_build_object('distance', round((1 - c.dist / c.cu)::numeric, 3))
      ) order by row_number), '[]'::jsonb))
  into res
  from (select c.*, row_number() over (order by c.dist, c.tree_code) from c) c
  left join science.taxon tx on tx.id = c.accepted_taxon_id
  left join science.photo p on p.id = c.representative_photo_id;
  return res;
end $$;

-- ---------------------------------------------------------------- submit_observation
create function science.observation_response(o science.observation, p_replayed boolean) returns jsonb
language sql stable security definer set search_path = science, extensions as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'subject_kind', o.subject_kind, 'observation_id', o.id, 'observation_code', o.observation_code,
    'server_received_at', to_char(o.server_received_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'replayed', p_replayed,
    'flags', case when cardinality(o.flags) > 0 then to_jsonb(o.flags) end))
  || jsonb_build_object(
    'match_status', o.match_status,
    'tree_code', (select tree_code from science.tree where id = o.tree_id),
    'review_task_id', (select id from science.review_task where target_table = 'science.observation' and target_id = o.id and task_type = 'match' order by created_at limit 1))
$$;

create function public.submit_observation(req jsonb) returns jsonb
language plpgsql security definer set search_path = science, game, public, extensions as $$
declare me science.app_user := science.me();
        o science.observation; existing science.observation;
        kind text := req->>'subject_kind'; vv text := req->>'vocab_version';
        t science.tree; choice text; task uuid; ph jsonb; tr jsonb; m jsonb; key text;
        flags text[] := '{}'; allowed text[]; dbh numeric;
begin
  select * into existing from science.observation where client_submission_id = (req->>'client_submission_id')::uuid;
  if found then
    if existing.observer_id <> me.id then perform science.fail('duplicate_submission', 'Submission id already used'); end if;
    return science.observation_response(existing, true);
  end if;

  if kind not in ('tree','plant_occurrence') then perform science.fail('invalid_input', 'subject_kind'); end if;
  if not exists (select 1 from science.vocab_term where version = vv) then perform science.fail('invalid_input', 'Unknown vocabulary version'); end if;
  if jsonb_array_length(coalesce(req->'photos', '[]')) = 0 then perform science.fail('invalid_input', 'At least one photo is required'); end if;
  if kind = 'plant_occurrence' and jsonb_array_length(coalesce(req->'measurements', '[]')) > 0 then
    perform science.fail('invalid_input', 'Plant occurrences carry no measurements');
  end if;

  allowed := case when kind = 'tree'
    then array['overall_condition','crown_dieback_class','defoliation_class','damage_type','bark_abnormality','pest_sign','disease_symptom','fungal_structure','epiphyte_vine','phenophase','light_exposure','surrounding_land_cover','management_activity']
    else array['phenophase','light_exposure','surrounding_land_cover'] end;
  for tr in select * from jsonb_array_elements(coalesce(req->'traits', '[]')) loop
    if not (tr->>'trait' = any(allowed)) then perform science.fail('invalid_input', 'Trait ' || (tr->>'trait') || ' not allowed for ' || kind); end if;
    if tr ? 'value_term' and not science.vocab_ok(tr->>'trait', tr->>'value_term', vv) then perform science.fail('invalid_input', 'Unknown term ' || (tr->>'value_term')); end if;
  end loop;

  if (req->>'observer_accuracy_m')::numeric > 30 then flags := array_append(flags, 'low_accuracy'); end if;
  if exists (select 1 from science.photo p, jsonb_array_elements(req->'photos') x where p.sha256 = x->>'sha256') then flags := array_append(flags, 'image_reuse'); end if;

  insert into science.observation (client_submission_id, observer_id, subject_kind, observer_geom, observer_accuracy_m, position_source,
      plant_geom, plant_position_method, device_captured_at, growth_habit, abundance_class, establishment_origin_claim,
      notes, course_code, season_id, device, vocab_version, flags, match_status)
  values ((req->>'client_submission_id')::uuid, me.id, kind, science.pt(req->'observer_position'), (req->>'observer_accuracy_m')::numeric,
      req->>'position_source', science.pt(req->'tree_position'), req->>'tree_position_method', (req->>'device_captured_at')::timestamptz,
      case when kind = 'plant_occurrence' then req->'occurrence'->>'growth_habit' end,
      case when kind = 'plant_occurrence' then req->'occurrence'->>'abundance_class' end,
      coalesce(req->>'establishment_origin_claim', 'unknown'), req->>'notes', req->>'course_code', (science.current_season()).id,
      coalesce(req->'device', '{}'), vv, flags, case when kind = 'tree' then 'unmatched' end)
  returning * into o;

  if kind = 'plant_occurrence' then
    if not science.vocab_ok('growth_habit', o.growth_habit, vv) then perform science.fail('invalid_input', 'Unknown growth habit'); end if;
  else
    choice := req->'match'->>'choice';
    if choice = 'already_registered' then
      select * into t from science.tree where tree_code = req->'match'->>'chosen_tree_code';
      if not found or t.visibility = 'hidden' or t.lifecycle_status in ('merged','removed','archived') then
        perform science.fail('not_found', 'Chosen tree is not available');
      end if;
      update science.observation set tree_id = t.id, match_status = 'linked_by_student' where id = o.id;
    elsif choice = 'different_tree' then
      update science.observation set match_status = 'provisional_new' where id = o.id;
      if jsonb_array_length(coalesce(req->'match'->'candidates_shown', '[]')) > 0 then
        insert into science.review_task (task_type, target_table, target_id, reason, submitter_id)
        values ('match', 'science.observation', o.id, 'New tree claimed near registered trees', me.id);
      end if;
    elsif choice = 'not_sure' then
      update science.observation set match_status = 'needs_review' where id = o.id;
      insert into science.review_task (task_type, target_table, target_id, reason, submitter_id)
      values ('match', 'science.observation', o.id, 'Student unsure which tree', me.id);
    else
      perform science.fail('invalid_input', 'match.choice');
    end if;
    insert into science.match_decision (observation_id, decided_by_role, choice, chosen_tree_id, candidates_shown, decided_by)
    values (o.id, 'student', choice, t.id, coalesce(req->'match'->'candidates_shown', '[]'), me.id);
  end if;

  for ph in select * from jsonb_array_elements(req->'photos') loop
    key := science.uploaded_object_key((ph->>'upload_id')::uuid);
    if key is null then perform science.fail('invalid_input', 'Photo not uploaded: ' || (ph->>'upload_id')); end if;
    insert into science.photo (id, observation_id, organ, object_key, sha256, mime_type, created_by)
    values ((ph->>'upload_id')::uuid, o.id, ph->>'organ', key, ph->>'sha256', ph->>'mime_type', me.id);
  end loop;
  if t.id is not null and t.representative_photo_id is null then
    update science.tree set representative_photo_id = (select id from science.photo where observation_id = o.id
      order by (organ = 'whole_tree') desc, created_at limit 1) where id = t.id;
  end if;

  for tr in select * from jsonb_array_elements(coalesce(req->'traits', '[]')) loop
    insert into science.observation_trait (observation_id, trait, value_term, value_text, observer_confidence, vocab_version)
    values (o.id, tr->>'trait', tr->>'value_term', tr->>'value_text', tr->>'observer_confidence', vv);
  end loop;

  if kind = 'tree' then
    for m in select * from jsonb_array_elements(coalesce(req->'measurements', '[]')) loop
      dbh := case m->>'variable' when 'dbh' then (m->>'value')::numeric when 'circumference' then (m->>'value')::numeric / pi() end;
      insert into science.measurement (observation_id, tree_id, variable, value, unit_of_measure, method, measurement_height_m,
          stem_condition, stem_number, crown_axis_bearing_deg, raw_inputs, measured_by, measured_at, range_flags, validation_status)
      values (o.id, t.id, m->>'variable', (m->>'value')::numeric, m->>'unit_of_measure', m->>'method',
          (m->>'measurement_height_m')::numeric, m->>'stem_condition', (m->>'stem_number')::int,
          (m->>'crown_axis_bearing_deg')::numeric, coalesce(m->'raw_inputs', '{}'), me.id, o.device_captured_at,
          array_remove(array[case when dbh > 250 then 'dbh_above_max' end,
                             case when m->>'variable' = 'total_height' and (m->>'value')::numeric > 45 then 'height_above_max' end], null),
          case when m->>'method' = 'phone_clinometer_tangent' then 'provisional' else 'unreviewed' end);
    end loop;
  end if;

  select * into o from science.observation where id = o.id;
  return science.observation_response(o, false);
end $$;

-- ---------------------------------------------------------------- create_tree_candidate
create function public.create_tree_candidate(req jsonb) returns jsonb
language plpgsql security definer set search_path = science, public, extensions as $$
declare me science.app_user := science.me(); o science.observation; t science.tree; d science.discovery_event; task uuid;
begin
  select * into o from science.observation where id = (req->>'observation_id')::uuid and observer_id = me.id;
  if not found then perform science.fail('not_found', 'Observation not found'); end if;
  if o.subject_kind <> 'tree' then perform science.fail('conflict', 'Plant occurrences never become Tree records automatically'); end if;
  if o.match_status <> 'provisional_new' or o.tree_id is not null then perform science.fail('conflict', 'Observation is not a new-tree claim'); end if;
  if req->>'growth_form' not in ('single_stem','multistem','palm') then perform science.fail('invalid_input', 'growth_form'); end if;

  insert into science.tree (geom, position_uncertainty_m, position_method, growth_form, establishment_origin, origin_evidence,
                            first_observation_id, created_by, representative_photo_id)
  values (o.plant_geom, o.observer_accuracy_m, case when o.plant_position_method = 'map_adjusted' then 'gps_map_adjusted' else 'gps_raw' end,
          req->>'growth_form', 'unknown', req->>'origin_evidence', o.id, me.id,
          (select id from science.photo where observation_id = o.id order by (organ = 'whole_tree') desc, created_at limit 1))
  returning * into t;
  update science.observation set tree_id = t.id where id = o.id;
  update science.measurement set tree_id = t.id where observation_id = o.id;

  insert into science.discovery_event (discovery_type, tree_id, claimant_id, observation_id, server_received_at)
  values ('new_individual', t.id, me.id, o.id, o.server_received_at) returning * into d;
  insert into science.review_task (task_type, target_table, target_id, reason, submitter_id)
  values ('match', 'science.observation', o.id, 'Confirm new tree', me.id) returning id into task;
  insert into science.review_task (task_type, target_table, target_id, reason, submitter_id)
  values ('discovery', 'science.discovery_event', d.id, 'Verify first record of this tree', me.id);

  return jsonb_build_object('tree_code', t.tree_code, 'lifecycle_status', 'provisional', 'review_task_id', task,
    'discovery_claim', jsonb_build_object('discovery_event_id', d.id, 'discovery_type', 'new_individual', 'status', 'pending',
      'server_received_at', to_char(d.server_received_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
end $$;

-- ---------------------------------------------------------------- identification
-- Service-side recorder used by the Pl@ntNet proxy (Edge Function) and by the
-- development mock. Never callable by clients directly.
create function science.record_ai_identification(p_observation uuid, p_service text, p_model text, p_candidates jsonb, p_photo_ids uuid[], p_actor uuid)
returns jsonb language plpgsql security definer set search_path = science, public, extensions as $$
declare i science.identification; used int;
begin
  select count(*) into used from science.identification where source_type = 'ai_service' and created_at::date = current_date;
  if used >= 500 then perform science.fail('quota_exceeded', 'Daily identification quota reached; try later'); end if;
  insert into science.identification (observation_id, rank, source_type, ai_service, ai_model_version, candidates, basis_photo_ids,
                                      scientific_name_verbatim, created_by)
  values (p_observation, coalesce(p_candidates->0->>'rank', 'unknown'), 'ai_service', p_service, p_model, p_candidates, p_photo_ids,
          p_candidates->0->>'scientific_name', p_actor)
  returning * into i;
  insert into science.review_task (task_type, target_table, target_id, reason, submitter_id)
  values ('identification', 'science.identification', i.id, 'Verify AI suggestion', p_actor);
  return jsonb_build_object('identification_id', i.id, 'label', 'AI suggestion', 'status', 'proposed', 'source_type', 'ai_service',
    'ai_service', p_service, 'ai_model_version', p_model, 'candidates', p_candidates,
    'quota_remaining_today', 500 - used - 1,
    'attribution', case when p_service like 'mock%' then 'Identification suggestions: Pl@ntNet (mock in development)' else 'Identification suggestions: Pl@ntNet' end);
end $$;
revoke execute on function science.record_ai_identification(uuid, text, text, jsonb, uuid[], uuid) from public;

-- Development only: deterministic mock suggestions so the review flow works before Pl@ntNet.
create function public.request_identification_mock(req jsonb) returns jsonb
language plpgsql security definer set search_path = science, public, extensions as $$
declare me science.app_user := science.me(); o science.observation;
begin
  select * into o from science.observation where id = (req->>'observation_id')::uuid and observer_id = me.id;
  if not found then perform science.fail('not_found', 'Observation not found'); end if;
  return science.record_ai_identification(o.id, 'mock-plantnet', 'mock-0',
    '[{"scientific_name":"Liquidambar styraciflua","authorship":"L.","rank":"species","family":"Altingiaceae","genus":"Liquidambar","score":0.62},
      {"scientific_name":"Acer rubrum","authorship":"L.","rank":"species","family":"Sapindaceae","genus":"Acer","score":0.21}]'::jsonb,
    array(select (x)::uuid from jsonb_array_elements_text(req->'photo_upload_ids') x), me.id);
end $$;

-- ---------------------------------------------------------------- review_action
create function science.upsert_taxon(p jsonb) returns uuid
language plpgsql security definer set search_path = science, extensions as $$
declare tid uuid;
begin
  insert into science.taxon (scientific_name, authorship, rank, family, genus, gbif_key, source)
  values (p->>'scientific_name', p->>'authorship', p->>'rank', p->>'family', p->>'genus', p->>'gbif_key', 'reviewer')
  on conflict (scientific_name, rank) do update set scientific_name = excluded.scientific_name
  returning id into tid;
  return tid;
end $$;

create function public.review_action(req jsonb) returns jsonb
language plpgsql security definer set search_path = science, game, public, extensions as $$
declare rv science.app_user := science.require_reviewer();
        task science.review_task; act text := req->>'action'; why text := req->>'rationale';
        o science.observation; t science.tree; s science.tree; r science.tree; d science.discovery_event;
        i science.identification; ms science.measurement; season game.season := science.current_season();
        res jsonb := '{}'; pts jsonb := '[]'; p jsonb; tax uuid; sz text; first_d record;
begin
  if why is null or char_length(why) < 3 then perform science.fail('invalid_input', 'A rationale is required'); end if;
  select * into task from science.review_task where id = (req->>'review_task_id')::uuid for update;
  if not found or task.status = 'resolved' then perform science.fail('not_found', 'Open review task not found'); end if;
  if task.submitter_id = rv.id then perform science.fail('forbidden', 'Reviewers cannot resolve their own submissions'); end if;

  if act in ('confirm_new_tree','link_observation','mark_duplicate','reject_observation') then
    if task.target_table <> 'science.observation' then perform science.fail('invalid_input', 'Task is not about an observation'); end if;
    select * into o from science.observation where id = task.target_id;
  end if;

  case act
  when 'confirm_new_tree' then
    select * into t from science.tree where id = o.tree_id for update;
    if t.id is null or t.lifecycle_status <> 'provisional' then perform science.fail('conflict', 'No provisional tree for this task'); end if;
    update science.tree set lifecycle_status = 'active', verified_at = now(), verified_by = rv.id where id = t.id;
    update science.observation set match_status = 'confirmed_new' where id = o.id;
    insert into science.match_decision (observation_id, decided_by_role, choice, chosen_tree_id, rationale, decided_by)
    values (o.id, 'reviewer', 'new_confirmed', t.id, why, rv.id);
    res := jsonb_build_object('tree_code', t.tree_code, 'lifecycle_status', 'active');

  when 'link_observation', 'mark_duplicate' then
    if o.subject_kind <> 'tree' then perform science.fail('conflict', 'Only tree observations can be linked'); end if;
    select * into s from science.tree where tree_code = req->>'chosen_tree_code';
    if s.id is null or s.lifecycle_status in ('merged','removed','archived') then perform science.fail('not_found', 'Tree not found'); end if;
    select * into r from science.tree where id = o.tree_id;
    if r.id is not null and r.id <> s.id and r.first_observation_id = o.id and r.lifecycle_status = 'provisional' then
      -- The student's provisional tree was this same tree: retire it into the chosen one.
      update science.tree set lifecycle_status = 'merged', merged_into_id = s.id where id = r.id;
      update science.discovery_event set status = 'superseded', resolution_note = 'duplicate of ' || s.tree_code
        where tree_id = r.id and status = 'pending';
    end if;
    update science.observation set tree_id = s.id, match_status = 'linked_by_reviewer' where id = o.id;
    update science.measurement set tree_id = s.id where observation_id = o.id;
    insert into science.match_decision (observation_id, decided_by_role, choice, chosen_tree_id, rationale, decided_by)
    values (o.id, 'reviewer', case when act = 'mark_duplicate' then 'duplicate' else 'linked' end, s.id, why, rv.id);
    res := jsonb_build_object('tree_code', s.tree_code, 'lifecycle_status', s.lifecycle_status);

  when 'reject_observation' then
    update science.observation set review_status = 'rejected', match_status = case when subject_kind = 'tree' then 'rejected' end where id = o.id;
    update science.tree set lifecycle_status = 'archived' where id = o.tree_id and first_observation_id = o.id and lifecycle_status = 'provisional';
    update science.discovery_event set status = 'rejected', resolution_note = why where observation_id = o.id and status = 'pending';

  when 'verify_discovery', 'reject_discovery' then
    if task.task_type <> 'discovery' then perform science.fail('invalid_input', 'Not a discovery task'); end if;
    select * into d from science.discovery_event where id = task.target_id for update;
    if d.status <> 'pending' then perform science.fail('conflict', 'Discovery is not pending'); end if;
    if d.claimant_id = rv.id then perform science.fail('forbidden', 'Reviewers cannot verify their own discoveries'); end if;
    if act = 'reject_discovery' then
      update science.discovery_event set status = 'rejected', resolution_note = why where id = d.id;
    else
      select * into t from science.tree where id = d.tree_id;
      if t.lifecycle_status <> 'active' then perform science.fail('conflict', 'Tree must be confirmed before its discovery is verified'); end if;
      if exists (select 1 from science.discovery_event x where x.tree_id = d.tree_id and x.status = 'verified' and x.discovery_type = 'new_individual') then
        perform science.fail('conflict', 'This tree already has a verified discovery');
      end if;
      update science.discovery_event set status = 'verified', verified_by = rv.id, verified_at = now() where id = d.id;
      sz := science.tree_size_class(t.id, coalesce((season.rules->>'sapling_max_dbh_cm')::numeric, 2.5));
      -- Reward eligibility is a configurable game rule; the scientific record is verified regardless.
      if season.rules->'discovery_xp_size_classes' ? sz then
        p := game.award(d.claimant_id, 'new_individual', 'science.discovery_event', d.id);
        if p is not null then pts := pts || p; end if;
      end if;
      res := jsonb_build_object('tree_code', t.tree_code, 'size_class', sz);
    end if;

  when 'accept_identification', 'set_identification', 'reject_identification' then
    if act <> 'set_identification' then
      select * into i from science.identification where id = (req->>'identification_id')::uuid;
      if i.id is null then perform science.fail('not_found', 'Identification not found'); end if;
    else
      select * into i from science.identification where id = task.target_id;
    end if;
    if act = 'reject_identification' then
      update science.identification set status = 'rejected', reviewer_note = why where id = i.id;
    else
      p := coalesce(req->'taxon', i.candidates->0);
      if p is null or p->>'scientific_name' is null then perform science.fail('invalid_input', 'No taxon to accept'); end if;
      tax := science.upsert_taxon(p);
      -- The AI record stays 'proposed' forever; acceptance is a new reviewer record.
      insert into science.identification (observation_id, taxon_id, scientific_name_verbatim, rank, source_type, status, supersedes_id, reviewer_note, created_by)
      values (i.observation_id, tax, p->>'scientific_name', p->>'rank', 'reviewer', 'accepted', i.id, why, rv.id);
      update science.observation set accepted_taxon_id = tax, review_status = 'validated' where id = i.observation_id returning * into o;
      if o.tree_id is not null then update science.tree set accepted_taxon_id = tax where id = o.tree_id; end if;
      -- First verified campus record of this taxon (any growth habit).
      if not exists (select 1 from science.discovery_event where taxon_id = tax and status = 'verified' and discovery_type = 'new_campus_species') then
        insert into science.discovery_event (discovery_type, taxon_id, tree_id, claimant_id, observation_id, server_received_at, status, verified_by, verified_at)
        values ('new_campus_species', tax, o.tree_id, o.observer_id, o.id, o.server_received_at,
                case when o.observer_id = rv.id then 'pending' else 'verified' end,
                case when o.observer_id = rv.id then null else rv.id end, case when o.observer_id = rv.id then null else now() end)
        returning * into d;
        sz := case when o.subject_kind = 'tree' then science.tree_size_class(o.tree_id, coalesce((season.rules->>'sapling_max_dbh_cm')::numeric, 2.5)) end;
        if d.status = 'verified' and (o.subject_kind = 'plant_occurrence' or season.rules->'species_xp_size_classes' ? sz) then
          p := game.award(o.observer_id, 'new_species', 'science.discovery_event', d.id);
          if p is not null then pts := pts || p; end if;
        end if;
      end if;
    end if;

  when 'validate_measurement', 'reject_measurement' then
    select * into ms from science.measurement where id = (req->>'measurement_id')::uuid;
    if ms.id is null then perform science.fail('not_found', 'Measurement not found'); end if;
    if act = 'reject_measurement' then
      update science.measurement set validation_status = 'rejected' where id = ms.id;
    else
      -- Experimental camera estimates cannot be promoted to validated until the method is (G2).
      update science.measurement set quality_class = req->>'quality_class',
        validation_status = case when ms.provenance = 'experimental_camera_estimate' then 'provisional' else 'validated' end
      where id = ms.id;
    end if;

  when 'merge_trees' then
    select * into s from science.tree where tree_code = req->>'survivor_tree_code';
    select * into r from science.tree where tree_code = req->>'retired_tree_code';
    if s.id is null or r.id is null or s.id = r.id or r.lifecycle_status = 'merged' then perform science.fail('invalid_input', 'Two different existing trees required'); end if;
    update science.tree set lifecycle_status = 'merged', merged_into_id = s.id where id = r.id;
    update science.observation set tree_id = s.id where tree_id = r.id;
    update science.measurement set tree_id = s.id where tree_id = r.id;
    -- Earliest server receipt keeps the claim (D-22); later claims are superseded, their XP reversed.
    for first_d in
      select x.*, row_number() over (order by x.server_received_at, x.id) as rn
      from science.discovery_event x
      where x.discovery_type = 'new_individual' and x.tree_id in (s.id, r.id) and x.status in ('pending','verified')
    loop
      if first_d.rn > 1 then
        if first_d.status = 'verified' then perform game.reverse_awards(first_d.id, 'duplicate of ' || s.tree_code); end if;
        update science.discovery_event set status = 'superseded', resolution_note = 'duplicate of ' || s.tree_code where id = first_d.id;
      end if;
    end loop;
    update science.discovery_event set tree_id = s.id where tree_id = r.id and status in ('pending','verified');
    res := jsonb_build_object('tree_code', s.tree_code, 'lifecycle_status', s.lifecycle_status);

  else
    perform science.fail('invalid_input', 'Unknown action');
  end case;

  update science.review_task set status = 'resolved', outcome = act || ': ' || why, resolver_id = rv.id, resolved_at = now() where id = task.id;
  res := res || jsonb_build_object('review_task_id', task.id, 'task_status', 'resolved',
                                   'audit_event_id', (select max(id) from science.audit_event));
  if jsonb_array_length(pts) > 0 then res := res || jsonb_build_object('points_awarded', pts); end if;
  return res;
end $$;

-- ---------------------------------------------------------------- game reads
create function public.leaderboard(req jsonb) returns jsonb
language plpgsql stable security definer set search_path = game, science, public, extensions as $$
declare me science.app_user := science.me(); s game.season;
begin
  select * into s from game.season where code = req->>'season_code';
  if not found then perform science.fail('not_found', 'Season not found'); end if;
  return jsonb_build_object('season_code', s.code,
    'generated_at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'rule_version', s.rules->>'rule_version',
    'entries', coalesce((select jsonb_agg(jsonb_build_object('rank', rk, 'handle', handle, 'points', points) order by rk)
      from (select handle, points, rank() over (order by points desc, handle) as rk
            from game.leaderboard where season_code = s.code and leaderboard_visibility <> 'hidden' and points > 0
            order by points desc limit coalesce((req->>'limit')::int, 25)) q), '[]'::jsonb));
end $$;

create function public.set_player_profile(req jsonb) returns jsonb
language plpgsql security definer set search_path = game, science, public, extensions as $$
declare me science.app_user := science.me(); h text := req->>'handle'; p game.player_profile;
begin
  if h is null or h !~ '^[A-Za-z0-9_-]{3,24}$' then perform science.fail('invalid_input', 'Nickname: 3–24 letters, digits, _ or -'); end if;
  if exists (select 1 from game.player_profile where lower(handle) = lower(h) and user_id <> me.id) then
    perform science.fail('conflict', 'That nickname is taken');
  end if;
  update game.player_profile set handle = h,
    leaderboard_visibility = coalesce(req->>'leaderboard_visibility', leaderboard_visibility), updated_at = now()
  where user_id = me.id returning * into p;
  return jsonb_build_object('handle', p.handle, 'leaderboard_visibility', p.leaderboard_visibility);
end $$;

create function public.my_progress(req jsonb default '{}'::jsonb) returns jsonb
language plpgsql stable security definer set search_path = game, science, public, extensions as $$
declare me science.app_user := science.me(); s game.season := science.current_season();
begin
  return jsonb_build_object(
    'handle', (select handle from game.player_profile where user_id = me.id),
    'role', me.role,
    'season_code', coalesce(s.code, '0000SP'),
    'points', coalesce((select sum(amount) from game.points_ledger where user_id = me.id and season_id = s.id), 0),
    'badges', coalesce((select jsonb_agg(jsonb_build_object('code', b.code, 'name', a.name,
                 'awarded_at', to_char(b.awarded_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) order by b.awarded_at)
               from game.badge_award b join game.achievement_definition a using (code)
               where b.user_id = me.id and b.season_id = s.id), '[]'::jsonb),
    'pending_claims', (select count(*) from science.discovery_event where claimant_id = me.id and status = 'pending'));
end $$;

-- ---------------------------------------------------------------- map + review queue (UI reads)
create function public.map_trees() returns jsonb
language plpgsql stable security definer set search_path = science, public, extensions as $$
declare me science.app_user := science.me();
begin
  return coalesce((select jsonb_agg(jsonb_build_object(
      'tree_code', t.tree_code, 'lat', st_y(t.geom), 'lon', st_x(t.geom), 'position_uncertainty_m', t.position_uncertainty_m,
      'lifecycle_status', t.lifecycle_status, 'accepted_name', tx.scientific_name, 'growth_form', t.growth_form,
      'size_class', science.tree_size_class(t.id)))
    from science.tree t left join science.taxon tx on tx.id = t.accepted_taxon_id
    where t.visibility = 'public' and t.lifecycle_status not in ('merged','removed','archived')), '[]'::jsonb);
end $$;

create function public.review_queue() returns jsonb
language plpgsql stable security definer set search_path = science, public, extensions as $$
declare rv science.app_user := science.require_reviewer();
begin
  return coalesce((select jsonb_agg(jsonb_build_object(
      'id', k.id, 'task_type', k.task_type, 'reason', k.reason, 'target_id', k.target_id,
      'own_submission', k.submitter_id = rv.id,
      'observation_code', coalesce(o.observation_code, o2.observation_code),
      'tree_code', coalesce(t.tree_code, t2.tree_code),
      'photo_keys', coalesce((select jsonb_agg(p.object_key) from science.photo p where p.observation_id = coalesce(o.id, o2.id, d.observation_id)), '[]'),
      'ai_candidates', i.candidates) order by k.created_at)
    from science.review_task k
    left join science.observation o on k.target_table = 'science.observation' and o.id = k.target_id
    left join science.tree t on t.id = o.tree_id
    left join science.discovery_event d on k.target_table = 'science.discovery_event' and d.id = k.target_id
    left join science.identification i on k.target_table = 'science.identification' and i.id = k.target_id
    left join science.observation o2 on o2.id = coalesce(i.observation_id, d.observation_id)
    left join science.tree t2 on t2.id = coalesce(d.tree_id, o2.tree_id)
    where k.status <> 'resolved'), '[]'::jsonb);
end $$;

-- ---------------------------------------------------------------- privileges
revoke execute on all functions in schema science, game from public;
do $$
declare f text;
begin
  foreach f in array array['public.nearby_trees(jsonb)','public.submit_observation(jsonb)','public.create_tree_candidate(jsonb)',
    'public.request_identification_mock(jsonb)','public.review_action(jsonb)','public.leaderboard(jsonb)',
    'public.set_player_profile(jsonb)','public.my_progress(jsonb)','public.map_trees()','public.review_queue()'] loop
    execute format('revoke execute on function %s from public', f);
    -- Supabase grants anon execute on new public functions by default; remove it explicitly.
    execute format('revoke execute on function %s from anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
