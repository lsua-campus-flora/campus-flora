-- Re-applies what a pg_dump of our schemas does not carry: function privileges,
-- schema usage, the private photo bucket and its storage policies. Idempotent.
set search_path = public, extensions;
revoke all on schema science, game from public;
grant usage on schema science to authenticated;
revoke execute on all functions in schema science, game from public;
grant execute on function science.can_view_photo(text) to authenticated;
grant execute on function science.auth_subject() to authenticated;
do $$
declare f text;
begin
  foreach f in array array['public.nearby_trees(jsonb)','public.submit_observation(jsonb)','public.create_tree_candidate(jsonb)',
    'public.request_identification_mock(jsonb)','public.review_action(jsonb)','public.leaderboard(jsonb)',
    'public.set_player_profile(jsonb)','public.my_progress(jsonb)','public.map_trees()','public.review_queue()'] loop
    execute format('revoke execute on function %s from public', f);
    if exists (select 1 from pg_roles where rolname = 'anon') then execute format('revoke execute on function %s from anon', f); end if;
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') and to_regclass('public._campus_flora_migrations') is not null then
    execute 'revoke all on public._campus_flora_migrations from anon, authenticated';
  end if;
end $$;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('photos', 'photos', false, 8388608, array['image/jpeg','image/png','image/webp','image/heic'])
on conflict (id) do update set public = false;

drop policy if exists "photos: upload into own folder" on storage.objects;
create policy "photos: upload into own folder" on storage.objects for insert to authenticated
  with check (bucket_id = 'photos' and split_part(name, '/', 1) = auth.uid()::text
              and name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}\.(jpg|png|webp|heic)$');
drop policy if exists "photos: read own, reviewer, or public tree representative" on storage.objects;
create policy "photos: read own, reviewer, or public tree representative" on storage.objects for select to authenticated
  using (bucket_id = 'photos' and science.can_view_photo(name));
