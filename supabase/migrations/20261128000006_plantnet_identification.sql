-- Real Pl@ntNet identification through the 'identify' Edge Function.
--
-- Two steps so that a student can never write an "AI said..." record themselves:
--   1. public.ai_identification_targets(req)   called WITH THE STUDENT'S JWT by the
--      Edge Function: checks ownership, photo membership and limits; returns the
--      private object keys to send and the caller's app_user id.
--   2. public.record_ai_identification_service(req)   executable ONLY by service_role
--      (the Edge Function's server key): stores the service's answer as a proposed,
--      unverified identification and opens a review task.
set search_path = public, extensions;

-- Limits (development values; Pl@ntNet free plan is 500 identifications/day in total,
-- also enforced in science.record_ai_identification).
create function science.ai_limits() returns jsonb language sql immutable as $$
  select '{"per_observation": 3, "per_user_per_day": 40}'::jsonb
$$;

create function public.ai_identification_targets(req jsonb) returns jsonb
language plpgsql security definer set search_path = science, public, extensions as $$
declare me science.app_user := science.me(); o science.observation; ids uuid[]; photos jsonb;
        n_obs int; n_user int; lim jsonb := science.ai_limits();
begin
  select * into o from science.observation where id = (req->>'observation_id')::uuid and observer_id = me.id;
  if not found then perform science.fail('not_found', 'Observation not found'); end if;
  ids := array(select (x)::uuid from jsonb_array_elements_text(coalesce(req->'photo_upload_ids', '[]')) x);
  if cardinality(ids) = 0 then
    ids := array(select id from science.photo where observation_id = o.id order by created_at);
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'object_key', p.object_key, 'mime_type', p.mime_type, 'organ', p.organ)
                            order by p.created_at), '[]')
    into photos
    from science.photo p
   where p.observation_id = o.id and p.id = any(ids)
     and p.organ not in ('symptom', 'fungal_structure', 'tag', 'reference_card');
  if jsonb_array_length(photos) = 0 then perform science.fail('invalid_input', 'No plant photos on this observation to identify'); end if;
  if jsonb_array_length(photos) > 5 then photos := (select jsonb_agg(e) from (select e from jsonb_array_elements(photos) e limit 5) s); end if;
  select count(*) into n_obs from science.identification where observation_id = o.id and source_type = 'ai_service' and ai_service not like 'mock%';
  if n_obs >= (lim->>'per_observation')::int then perform science.fail('rate_limited', 'This observation already has AI suggestions'); end if;
  select count(*) into n_user from science.identification
   where created_by = me.id and source_type = 'ai_service' and ai_service not like 'mock%' and created_at >= date_trunc('day', now());
  if n_user >= (lim->>'per_user_per_day')::int then perform science.fail('rate_limited', 'Daily AI identification limit reached; a reviewer will identify it'); end if;
  return jsonb_build_object('observation_id', o.id, 'actor_id', me.id, 'subject_kind', o.subject_kind, 'photos', photos);
end $$;

create function public.record_ai_identification_service(req jsonb) returns jsonb
language plpgsql security definer set search_path = science, public, extensions as $$
declare o science.observation; ids uuid[]; actor uuid := (req->>'actor_id')::uuid; cands jsonb := coalesce(req->'candidates', '[]');
begin
  select * into o from science.observation where id = (req->>'observation_id')::uuid;
  if not found or o.observer_id <> actor then perform science.fail('not_found', 'Observation not found'); end if;
  ids := array(select (x)::uuid from jsonb_array_elements_text(coalesce(req->'photo_ids', '[]')) x);
  if exists (select 1 from unnest(ids) i where not exists (select 1 from science.photo p where p.id = i and p.observation_id = o.id)) then
    perform science.fail('invalid_input', 'Photo does not belong to this observation');
  end if;
  if jsonb_typeof(cands) <> 'array' or jsonb_array_length(cands) > 10 then perform science.fail('invalid_input', 'Bad candidates'); end if;
  if coalesce(req->>'ai_service', '') not in ('plantnet') then perform science.fail('invalid_input', 'Unknown AI service'); end if;
  return science.record_ai_identification(o.id, req->>'ai_service', left(coalesce(req->>'ai_model_version', 'unknown'), 100), cands, ids, actor);
end $$;

revoke execute on function science.ai_limits() from public;
revoke execute on function public.ai_identification_targets(jsonb) from public;
revoke execute on function public.record_ai_identification_service(jsonb) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke execute on function public.ai_identification_targets(jsonb) from anon';
    execute 'revoke execute on function public.record_ai_identification_service(jsonb) from anon, authenticated';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'grant execute on function public.ai_identification_targets(jsonb) to authenticated';
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.record_ai_identification_service(jsonb) to service_role';
  end if;
end $$;
