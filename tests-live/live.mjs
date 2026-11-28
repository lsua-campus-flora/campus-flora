// LIVE checks against the development Supabase project (synthetic accounts only).
// Runs in GitHub Actions (workflow dev-live-test) with SUPABASE_URL + TEST_USER_PASSWORD
// from the protected 'development' environment. Uses only the PUBLIC anon key, exactly
// like the website, so every check is what a browser (or an attacker with the anon
// key) could do through the public API.
import { createClient } from '@supabase/supabase-js';
import { readFileSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { loadContract } from '../src/api/contract-node.js';

const { SUPABASE_URL, TEST_USER_PASSWORD } = process.env;
const { supabaseAnonKey } = JSON.parse(readFileSync('web/config.json', 'utf8'));
if (!SUPABASE_URL || !TEST_USER_PASSWORD || !supabaseAnonKey) throw new Error('SUPABASE_URL, TEST_USER_PASSWORD and web/config.json anon key are required');
const { validate } = loadContract();

// 1×1 synthetic JPEG (not a real photograph).
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==', 'base64');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(`PASS ${name}`); } catch (e) { results.push(`FAIL ${name}: ${e.message}`); process.exitCode = 1; }
}
const client = () => createClient(SUPABASE_URL, supabaseAnonKey, { auth: { persistSession: false, autoRefreshToken: false } });
async function signIn(email) {
  const c = client();
  const { data, error } = await c.auth.signInWithPassword({ email, password: TEST_USER_PASSWORD });
  if (error) throw new Error(`sign-in ${email}: ${error.message}`);
  return { c, uid: data.user.id };
}
const rpc = async (c, fn, req) => {
  const { data, error } = await c.rpc(fn, req === undefined ? {} : { req });
  if (error) throw new Error(error.message);
  return data;
};
const refused = async (promise, re) => {
  try { await promise; } catch (e) { if (re && !re.test(e.message)) throw new Error(`refused for the wrong reason: ${e.message}`); return; }
  throw new Error('expected refusal, but the call succeeded');
};
async function upload(s, organ) {
  const id = randomUUID();
  const { error } = await s.c.storage.from('photos').upload(`${s.uid}/${id}.jpg`, JPEG, { contentType: 'image/jpeg', upsert: false });
  if (error) throw new Error(`upload: ${error.message}`);
  return { upload_id: id, organ, sha256: createHash('sha256').update(id).digest('hex'), mime_type: 'image/jpeg' };
}
// Synthetic position far from the seeded cluster, jittered so runs don't collide.
const spot = () => ({ lat: 31.2385 + Math.random() * 0.0008, lon: -92.4525 + Math.random() * 0.0008 });
async function newTree(s, measurements) {
  const pos = spot();
  const whole = await upload(s, 'whole_tree');
  const leaf = await upload(s, 'leaf');
  const sub = await rpc(s.c, 'submit_observation', {
    subject_kind: 'tree', client_submission_id: randomUUID(), device_captured_at: new Date().toISOString(),
    observer_position: pos, observer_accuracy_m: 5, position_source: 'gps', tree_position: pos, tree_position_method: 'same_as_observer',
    match: { choice: 'different_tree', candidates_shown: [] }, photos: [whole, leaf], measurements,
    vocab_version: 'v1-draft', device: { model: 'live-test', os_version: 'ci', app_version: 'live' }
  });
  validate('submit_observation', 'response', sub);
  const cand = await rpc(s.c, 'create_tree_candidate', { observation_id: sub.observation_id, growth_form: 'single_stem' });
  validate('create_tree_candidate', 'response', cand);
  return { sub, cand, whole, leaf };
}
const taskFor = async (rv, type, treeCode) => (await rpc(rv.c, 'review_queue')).find((t) => t.task_type === type && t.tree_code === treeCode)?.id;

const s1 = await signIn('student1@campus-flora.test');
const s2 = await signIn('student2@campus-flora.test');
const r1 = await signIn('reviewer1@campus-flora.test');
const r2 = await signIn('reviewer2@campus-flora.test');
const DBH = [{ variable: 'circumference', value: 95, unit_of_measure: 'cm', method: 'tape_circumference', measurement_height_m: 1.37, stem_condition: 'single', raw_inputs: { reading: 95 } }];

let flow;
await check('anonymous: no API functions, no tables, no photos', async () => {
  const a = client();
  await refused(rpc(a, 'my_progress', {}));
  await refused(rpc(a, 'map_trees'));
  const t = await a.schema('science').from('tree').select('*').limit(1);
  assert.ok(t.error, 'science.tree must not be reachable');
  const l = await a.schema('game').from('points_ledger').select('*').limit(1);
  assert.ok(l.error, 'game.points_ledger must not be reachable');
  const { error } = await a.storage.from('photos').list(s1.uid);
  const listed = await a.storage.from('photos').list(s1.uid);
  assert.ok(error || (listed.data ?? []).length === 0, 'anonymous storage listing must be empty or refused');
});

await check('signed-in students cannot reach tables directly', async () => {
  for (const [schema, table] of [['science', 'tree'], ['science', 'app_user'], ['game', 'points_ledger'], ['public', '_campus_flora_migrations']]) {
    const r = await s1.c.schema(schema).from(table).select('*').limit(1);
    assert.ok(r.error || (r.data ?? []).length === 0, `${schema}.${table} readable`);
  }
  const ins = await s1.c.schema('game').from('points_ledger').insert({ amount: 1000 });
  assert.ok(ins.error, 'direct ledger insert must fail');
});

await check('photos: own-folder uploads only; private photos hidden from other students', async () => {
  const id = randomUUID();
  const { error } = await s2.c.storage.from('photos').upload(`${s1.uid}/${id}.jpg`, JPEG, { contentType: 'image/jpeg' });
  assert.ok(error, 'uploading into another student\'s folder must fail');
  flow = await newTree(s1, DBH);
  const own = await s1.c.storage.from('photos').download(`${s1.uid}/${flow.leaf.upload_id}.jpg`);
  assert.ok(!own.error, `owner can read own photo: ${own.error?.message}`);
  const other = await s2.c.storage.from('photos').download(`${s1.uid}/${flow.leaf.upload_id}.jpg`);
  assert.ok(other.error, 'another student must not read a non-representative photo');
  const rep = await s2.c.storage.from('photos').download(`${s1.uid}/${flow.whole.upload_id}.jpg`);
  assert.ok(!rep.error, 'the representative photo of a registered tree is visible for recognition');
  const rev = await r1.c.storage.from('photos').download(`${s1.uid}/${flow.leaf.upload_id}.jpg`);
  assert.ok(!rev.error, 'reviewers can read submitted photos');
  const overwrite = await s1.c.storage.from('photos').upload(`${s1.uid}/${flow.leaf.upload_id}.jpg`, JPEG, { contentType: 'image/jpeg', upsert: true });
  assert.ok(overwrite.error, 'originals cannot be overwritten');
  const del = await s1.c.storage.from('photos').remove([`${s1.uid}/${flow.leaf.upload_id}.jpg`]);
  const still = await s1.c.storage.from('photos').download(`${s1.uid}/${flow.leaf.upload_id}.jpg`);
  assert.ok(!still.error, `originals cannot be deleted (${del.error?.message ?? 'delete silently ignored'})`);
});

await check('students cannot review; reviewers cannot review their own records', async () => {
  await refused(rpc(s2.c, 'review_action', { action: 'confirm_new_tree', review_task_id: flow.cand.review_task_id, rationale: 'me' }), /Reviewer role/);
  await refused(rpc(s2.c, 'review_queue'), /Reviewer role/);
  const own = await newTree(r1, DBH);
  await refused(rpc(r1.c, 'review_action', { action: 'confirm_new_tree', review_task_id: own.cand.review_task_id, rationale: 'mine' }), /own submissions/);
  await rpc(r2.c, 'review_action', { action: 'confirm_new_tree', review_task_id: own.cand.review_task_id, rationale: 'Second reviewer confirms.' });
});

let before;
await check('verified-only XP, badge and leaderboard', async () => {
  before = await rpc(s1.c, 'my_progress', {});
  assert.equal(before.pending_claims >= 1, true, 'claim pending before review');
  const conf = await rpc(r1.c, 'review_action', { action: 'confirm_new_tree', review_task_id: flow.cand.review_task_id, rationale: 'No registered tree here.' });
  validate('review_action', 'response', conf);
  const mid = await rpc(s1.c, 'my_progress', {});
  assert.equal(mid.points, before.points, 'no XP before the discovery is verified');
  const ver = await rpc(r1.c, 'review_action', { action: 'verify_discovery', review_task_id: await taskFor(r1, 'discovery', flow.cand.tree_code), rationale: 'First record.' });
  validate('review_action', 'response', ver);
  assert.equal(ver.size_class, 'tree');
  assert.equal(ver.points_awarded?.[0]?.amount, 10);
  const lb = await rpc(s2.c, 'leaderboard', { season_code: mid.season_code, scope: 'campus' });
  validate('leaderboard', 'response', lb);
  assert.ok(lb.entries.some((e) => e.handle === mid.handle), 'student appears on leaderboard by nickname');
  assert.ok(!JSON.stringify(lb).includes('@'), 'no emails on the leaderboard');
});

await check('persistence: a fresh session sees the saved tree, XP and badge', async () => {
  const again = await signIn('student1@campus-flora.test');
  const me = await rpc(again.c, 'my_progress', {});
  validate('my_progress', 'response', me);
  assert.equal(me.points, before.points + 10);
  assert.ok(me.badges.some((b) => b.code === 'first_tree'));
  const map = await rpc(again.c, 'map_trees');
  assert.ok(map.some((t) => t.tree_code === flow.cand.tree_code && t.lifecycle_status === 'active'));
  const near = await rpc(again.c, 'nearby_trees', { position: map.find((t) => t.tree_code === flow.cand.tree_code), accuracy_m: 5 });
  validate('nearby_trees', 'response', { ...near });
  assert.ok(near.candidates.some((c) => c.tree_code === flow.cand.tree_code && c.thumbnail_key), 'saved tree found again, with its photo');
});

await check('plant occurrences keep a unique observation code and no Tree ID', async () => {
  const pos = spot();
  const p = await upload(s2, 'whole_plant');
  const r = await rpc(s2.c, 'submit_observation', {
    subject_kind: 'plant_occurrence', client_submission_id: randomUUID(), device_captured_at: new Date().toISOString(),
    observer_position: pos, observer_accuracy_m: 6, position_source: 'gps', tree_position: pos, tree_position_method: 'same_as_observer',
    establishment_origin_claim: 'spontaneous', occurrence: { growth_habit: 'fern_ally' }, photos: [p],
    vocab_version: 'v1-draft', device: { model: 'live-test', os_version: 'ci', app_version: 'live' }
  });
  validate('submit_observation', 'response', r);
  assert.match(r.observation_code, /^LSUA-O-\d{6}$/);
  assert.equal(r.tree_code, null);
});

await check('Pl@ntNet: real identification via the server; students cannot forge AI records', async () => {
  const img = process.env.LIVE_TEST_IMAGE ? readFileSync(process.env.LIVE_TEST_IMAGE) : null;
  if (!img) throw new Error('LIVE_TEST_IMAGE not set');
  const id = randomUUID();
  const up = await s2.c.storage.from('photos').upload(`${s2.uid}/${id}.jpg`, img, { contentType: 'image/jpeg' });
  if (up.error) throw up.error;
  const p = { upload_id: id, organ: 'leaf', sha256: createHash('sha256').update(img).digest('hex'), mime_type: 'image/jpeg' };
  const pos = spot();
  const r = await rpc(s2.c, 'submit_observation', {
    subject_kind: 'plant_occurrence', client_submission_id: randomUUID(), device_captured_at: new Date().toISOString(),
    observer_position: pos, observer_accuracy_m: 6, position_source: 'gps', tree_position: pos, tree_position_method: 'same_as_observer',
    establishment_origin_claim: 'planted', occurrence: { growth_habit: 'shrub' }, photos: [p],
    vocab_version: 'v1-draft', device: { model: 'live-test', os_version: 'ci', app_version: 'live' }
  });
  const anon = await client().functions.invoke('identify', { body: { observation_id: r.observation_id } });
  assert.ok(anon.error, 'anonymous identify must be refused');
  await refused(rpc(s2.c, 'record_ai_identification_service', { observation_id: r.observation_id }), /permission denied/);
  const { data, error } = await s2.c.functions.invoke('identify', { body: { observation_id: r.observation_id, photo_upload_ids: [id] } });
  if (error) throw new Error(`identify failed: ${JSON.stringify(await error.context?.json?.().catch(() => null))}`);
  validate('request_identification', 'response', data);
  assert.equal(data.ai_service, 'plantnet'); assert.equal(data.status, 'proposed');
  console.log(`  Pl@ntNet ${data.ai_model_version}: ${data.candidates.slice(0, 3).map((c) => `${c.scientific_name} ${c.score}`).join('; ') || 'no match'}`);
});

console.log(results.join('\n'));
console.log(process.exitCode ? 'LIVE CHECKS FAILED' : 'ALL LIVE CHECKS PASSED');
