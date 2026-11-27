#!/usr/bin/env bash
# Dump everything Campus Flora owns in the database into OUT_DIR:
#   db.dump            pg_dump custom format of schemas science, game, public (ours only)
#   auth_users.csv     id, email, created_at (needed to re-link accounts on restore)
#   photo_objects.csv  storage object keys in bucket 'photos' (+ size, mime)
#   counts.csv         row counts per table, for restore verification
# Usage: DATABASE_URL=... OUT_DIR=... scripts/backup/db-backup.sh
set -euo pipefail
: "${DATABASE_URL:?}"; : "${OUT_DIR:?}"
mkdir -p "$OUT_DIR"
PSQL=(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -X)
pg_dump "$DATABASE_URL" -Fc --no-owner --no-privileges -n science -n game -n public -f "$OUT_DIR/db.dump"
if "${PSQL[@]}" -At -c "select to_regclass('auth.users') is not null" | grep -q t; then
  "${PSQL[@]}" -c "\copy (select id, email, created_at from auth.users order by created_at) to '$OUT_DIR/auth_users.csv' csv header"
fi
"${PSQL[@]}" -c "\copy (select name, coalesce((metadata->>'size')::bigint, 0) as bytes, metadata->>'mimetype' as mime from storage.objects where bucket_id = 'photos' order by name) to '$OUT_DIR/photo_objects.csv' csv header" 2>/dev/null \
  || "${PSQL[@]}" -c "\copy (select name, 0 as bytes, null as mime from storage.objects where bucket_id = 'photos' order by name) to '$OUT_DIR/photo_objects.csv' csv header"
"${PSQL[@]}" -c "\copy (select table_schema || '.' || table_name as tbl, (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I.%I', table_schema, table_name), false, true, '')))[1]::text::bigint as n from information_schema.tables where table_schema in ('science','game') and table_type = 'BASE TABLE' order by 1) to '$OUT_DIR/counts.csv' csv header"
echo "database backup written to $OUT_DIR"
