#!/usr/bin/env bash
# Restore a Campus Flora database backup into an EMPTY target database (a new Supabase
# project, or a local Postgres with the Supabase stand-ins). Never run against a live
# project that already holds data. Usage:
#   TARGET_DATABASE_URL=... BACKUP_DIR=... scripts/backup/db-restore.sh
set -euo pipefail
: "${TARGET_DATABASE_URL:?}"; : "${BACKUP_DIR:?}"
PSQL=(psql "$TARGET_DATABASE_URL" -v ON_ERROR_STOP=1 -q -X)
existing=$("${PSQL[@]}" -At -c "select count(*) from information_schema.schemata where schema_name in ('science','game')")
if [[ "$existing" != "0" ]]; then echo "REFUSING: target already has Campus Flora schemas" >&2; exit 1; fi
"${PSQL[@]}" -c "create schema science; create schema game; create schema if not exists extensions; create extension if not exists postgis with schema extensions; create extension if not exists pgcrypto with schema extensions;"
# Tables, data, then functions/triggers/policies-on-our-tables (pg_restore loads data before triggers).
pg_restore -d "$TARGET_DATABASE_URL" --no-owner --no-privileges --exit-on-error -n science -n game "$BACKUP_DIR/db.dump"
pg_restore -d "$TARGET_DATABASE_URL" --no-owner --no-privileges -n public "$BACKUP_DIR/db.dump" || true  # public already exists on targets
# Re-apply privileges and storage rules (not part of the dump).
"${PSQL[@]}" -f supabase/restore/post_restore.sql
# Verify row counts against the backup.
tmp=$(mktemp)
"${PSQL[@]}" -c "\copy (select table_schema || '.' || table_name as tbl, (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I.%I', table_schema, table_name), false, true, '')))[1]::text::bigint as n from information_schema.tables where table_schema in ('science','game') and table_type = 'BASE TABLE' order by 1) to '$tmp' csv header"
if diff -u "$BACKUP_DIR/counts.csv" "$tmp"; then echo "restore verified: row counts match backup"; else echo "ROW COUNT MISMATCH" >&2; exit 1; fi
