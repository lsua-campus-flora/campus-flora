#!/usr/bin/env bash
# Apply supabase/migrations/*.sql in order, each in its own transaction, recording
# what was applied (with a checksum) so re-runs are safe and edits to an applied
# migration are refused. Usage: DATABASE_URL=postgres://... scripts/db-migrate.sh
set -euo pipefail
: "${DATABASE_URL:?DATABASE_URL is required}"
PSQL=(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -X)

"${PSQL[@]}" -c "create table if not exists public._campus_flora_migrations (
  filename text primary key, sha256 text not null, applied_at timestamptz not null default now())"
"${PSQL[@]}" -c "alter table public._campus_flora_migrations enable row level security"
# Supabase grants API roles on new public tables by default; this bookkeeping table is not for clients.
"${PSQL[@]}" -c "do \$\$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then execute 'revoke all on public._campus_flora_migrations from anon, authenticated'; end if;
end \$\$"

for f in supabase/migrations/*.sql; do
  name=$(basename "$f")
  sum=$(sha256sum "$f" | cut -d' ' -f1)
  applied=$("${PSQL[@]}" -At -c "select sha256 from public._campus_flora_migrations where filename = '$name'")
  if [[ -n "$applied" ]]; then
    if [[ "$applied" != "$sum" ]]; then
      echo "REFUSING: $name was already applied with different contents. Write a new migration instead." >&2
      exit 1
    fi
    echo "skip   $name (already applied)"
    continue
  fi
  echo "apply  $name"
  "${PSQL[@]}" -1 -f "$f" -c "insert into public._campus_flora_migrations (filename, sha256) values ('$name', '$sum')"
done
echo "migrations up to date"
