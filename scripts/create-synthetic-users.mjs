// Creates the synthetic staging accounts in Supabase Auth and their app roles.
// Runs only in the GitHub Action (secrets: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
// TEST_USER_PASSWORD, DATABASE_URL). Never run against production. Idempotent.
import { createClient } from '@supabase/supabase-js';
import { writeFileSync } from 'node:fs';

// Writes role/nickname SQL to tmp/synthetic_roles.sql for psql to apply (psql handles
// the connection string exactly as the migration step does).
const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, TEST_USER_PASSWORD } = process.env;
for (const [k, v] of Object.entries({ SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, TEST_USER_PASSWORD })) {
  if (!v) throw new Error(`${k} is required`);
}
if (TEST_USER_PASSWORD.length < 12) throw new Error('TEST_USER_PASSWORD must be at least 12 characters');

// Synthetic identities only: reserved .test domain, invented nicknames.
const ACCOUNTS = [
  { email: 'student1@campus-flora.test', role: 'student', handle: 'mossy_owl' },
  { email: 'student2@campus-flora.test', role: 'student', handle: 'cypress-kid' },
  { email: 'reviewer1@campus-flora.test', role: 'reviewer', handle: 'reviewer_1' },
  { email: 'reviewer2@campus-flora.test', role: 'reviewer', handle: 'reviewer_2' }
];

if (ACCOUNTS.some((a) => !a.email.endsWith('@campus-flora.test'))) throw new Error('Only synthetic @campus-flora.test accounts may be created');
if (!/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(SUPABASE_URL)) throw new Error('SUPABASE_URL must be the development project URL');

const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const sql = [];
const q = (v) => `'${String(v).replace(/'/g, "''")}'`;

const { data: list, error: listErr } = await admin.auth.admin.listUsers({ perPage: 200 });
if (listErr) throw listErr;

for (const a of ACCOUNTS) {
  let user = list.users.find((u) => u.email === a.email);
  if (!user) {
    const { data, error } = await admin.auth.admin.createUser({ email: a.email, password: TEST_USER_PASSWORD, email_confirm: true, user_metadata: { synthetic: true } });
    if (error) throw error;
    user = data.user;
    console.log(`created ${a.email}`);
  } else {
    const { error } = await admin.auth.admin.updateUserById(user.id, { password: TEST_USER_PASSWORD });
    if (error) throw error;
    console.log(`exists  ${a.email} (password refreshed)`);
  }
  sql.push(`insert into science.app_user (auth_provider, auth_subject, role, is_synthetic) values ('supabase', ${q(user.id)}, ${q(a.role)}, true)
  on conflict (auth_provider, auth_subject) do update set role = excluded.role, is_synthetic = true;`);
  sql.push(`insert into game.player_profile (user_id, handle)
  select id, ${q(a.handle)} from science.app_user where auth_provider = 'supabase' and auth_subject = ${q(user.id)}
  on conflict (user_id) do nothing;`);
}
writeFileSync('synthetic_roles.sql', sql.join('\n') + '\n');
console.log('synthetic accounts ready; roles written to synthetic_roles.sql');
