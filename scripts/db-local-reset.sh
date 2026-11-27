#!/usr/bin/env bash
# Recreate the local test database from scratch: Supabase stand-ins + all migrations.
set -euo pipefail
P="psql -h ${PGHOST:-/tmp/pg} -p ${PGPORT:-54329} -U postgres -v ON_ERROR_STOP=1 -q"
$P -c "drop database if exists ${PGDATABASE_TEST:-cf_test}" -c "create database ${PGDATABASE_TEST:-cf_test}"
for f in supabase/tests/00_local_supabase_stubs.sql supabase/migrations/*.sql; do
  $P -d "${PGDATABASE_TEST:-cf_test}" -f "$f"
done
echo "local database ready"
