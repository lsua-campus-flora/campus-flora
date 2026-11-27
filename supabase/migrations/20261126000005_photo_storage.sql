set search_path = public, extensions;
-- Campus Flora — migration 005: private photo storage (Supabase Storage).
-- Originals are private. Uploads go to <auth uid>/<upload_id>.<ext>; nobody can
-- overwrite or delete them through the API. Reading is allowed for: the uploader,
-- reviewers, and photos chosen as the representative image of a public tree
-- (so students can compare candidates during recognition).

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('photos', 'photos', false, 8388608, array['image/jpeg','image/png','image/webp','image/heic'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

create function science.can_view_photo(p_name text) returns boolean
language sql stable security definer set search_path = science, public, extensions as $$
  select split_part(p_name, '/', 1) = science.auth_subject()
      or exists (select 1 from science.app_user u where u.auth_provider = 'supabase' and u.auth_subject = science.auth_subject()
                 and u.role in ('reviewer','admin') and u.deactivated_at is null)
      or exists (select 1 from science.photo p join science.tree t on t.representative_photo_id = p.id
                 where p.object_key = p_name and t.visibility = 'public'
                   and t.lifecycle_status not in ('merged','removed','archived'))
$$;
revoke execute on function science.can_view_photo(text) from public;
grant usage on schema science to authenticated;
grant execute on function science.can_view_photo(text) to authenticated;
grant execute on function science.auth_subject() to authenticated;

create policy "photos: upload into own folder" on storage.objects for insert to authenticated
  with check (bucket_id = 'photos' and split_part(name, '/', 1) = auth.uid()::text
              and name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}\.(jpg|png|webp|heic)$');

create policy "photos: read own, reviewer, or public tree representative" on storage.objects for select to authenticated
  using (bucket_id = 'photos' and science.can_view_photo(name));
-- No update or delete policies: originals are immutable through the API.
