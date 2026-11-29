-- Review queue v2: enough context per task for a reviewer to decide on a phone.
-- Adds: when submitted, by whom (nickname), what kind of record, photos with their
-- organ label, measurements with method/provenance, AI service + model version,
-- and a flag for records made by the automated live tests. Newest first.
set search_path = public, extensions;

create or replace function public.review_queue() returns jsonb
language plpgsql stable security definer set search_path = science, public, extensions as $$
declare rv science.app_user := science.require_reviewer();
begin
  return coalesce((select jsonb_agg(row order by (row->>'submitted_at') desc, (row->>'step')::int) from (
    select jsonb_build_object(
      'id', k.id, 'task_type', k.task_type, 'reason', k.reason, 'target_id', k.target_id,
      'step', case k.task_type when 'match' then 1 when 'identification' then 2 when 'discovery' then 3 else 4 end,
      'own_submission', k.submitter_id = rv.id,
      'observation_code', ob.observation_code,
      'tree_code', coalesce(t.tree_code, t2.tree_code),
      'subject_kind', ob.subject_kind,
      'submitted_at', coalesce(ob.server_received_at, k.created_at),
      'submitter', coalesce((select pp.handle from game.player_profile pp where pp.user_id = k.submitter_id), 'unknown'),
      'test_record', coalesce(ob.device->>'app_version' = 'live', false),
      'photo_keys', coalesce((select jsonb_agg(p.object_key order by p.created_at) from science.photo p where p.observation_id = ob.id), '[]'),
      'photos', coalesce((select jsonb_agg(jsonb_build_object('key', p.object_key, 'organ', p.organ) order by p.created_at) from science.photo p where p.observation_id = ob.id), '[]'),
      'measurements', coalesce((select jsonb_agg(jsonb_build_object('variable', m.variable, 'value', m.value, 'unit', m.unit_of_measure,
                                  'method', m.method, 'provenance', m.provenance, 'flags', m.range_flags,
                                  'uncertainty', m.raw_inputs->'uncertainty_m') order by m.created_at)
                                from science.measurement m where m.observation_id = ob.id), '[]'),
      'ai_candidates', i.candidates,
      'ai_service', i.ai_service,
      'ai_model_version', i.ai_model_version
    ) as row
    from science.review_task k
    left join science.observation o on k.target_table = 'science.observation' and o.id = k.target_id
    left join science.discovery_event d on k.target_table = 'science.discovery_event' and d.id = k.target_id
    left join science.identification i on k.target_table = 'science.identification' and i.id = k.target_id
    left join science.observation ob on ob.id = coalesce(o.id, i.observation_id, d.observation_id)
    left join science.tree t on t.id = ob.tree_id
    left join science.tree t2 on t2.id = d.tree_id
    where k.status <> 'resolved') q), '[]'::jsonb);
end $$;

revoke execute on function public.review_queue() from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then execute 'revoke execute on function public.review_queue() from anon'; end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then execute 'grant execute on function public.review_queue() to authenticated'; end if;
end $$;
