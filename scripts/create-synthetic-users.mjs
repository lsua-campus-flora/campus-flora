// Creates the synthetic staging accounts in Supabase Auth and their app roles.
// Runs only in the GitHub Action (secrets: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
// TEST_USER_PASSWORD, DATABASE_URL). Never run against production. Idempotent.
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, TEST_USER_PASSWORD, DATABASE_URL } = process.env;
for (const [k, v] of Object.entries({ SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, TEST_USER_PASSWORD, DATABASE_URL })) {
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
const db = new pg.Client({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });
await db.connect();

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
  await db.query(
    `insert into science.app_user (auth_provider, auth_subject, role, is_synthetic) values ('supabase', $1, $2, true)
     on conflict (auth_provider, auth_subject) do update set role = excluded.role, is_synthetic = true`, [user.id, a.role]);
  await db.query(
    `insert into game.player_profile (user_id, handle)
     select id, $2 from science.app_user where auth_provider = 'supabase' and auth_subject = $1
     on conflict (user_id) do nothing`, [user.id, a.handle]);
}
await db.end();
console.log('synthetic accounts ready');
