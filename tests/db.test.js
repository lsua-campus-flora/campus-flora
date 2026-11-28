// Database integration tests: real PostgreSQL/PostGIS, all migrations, synthetic users.
// Every API response is validated against contract v1. Skipped when no test database
// is configured (set CF_TEST_DB, e.g. postgres://postgres@localhost:54329/cf_test).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import pg from 'pg';
import { loadContract } from '../src/api/contract-node.js';
import { readFixture } from './helpers.js';

const DB = process.env.CF_TEST_DB;
const skip = !DB && 'set CF_TEST_DB to run database tests';
const { validate } = loadContract();
let client;

const STUDENT_1 = '11111111-0000-4000-a000-000000000001';
const STUDENT_2 = '11111111-0000-4000-a000-000000000002';
const REVIEWER = '11111111-0000-4000-a000-0000000000a1';
const REVIEWER_2 = '11111111-0000-4000-a000-0000000000a2';

// Run fn as a signed-in user, inside a transaction that commits (like one PostgREST request).
async function as(sub, sql, params = []) {
  await client.query('begin');
  try {
    await client.query("select set_config('request.jwt.claim.sub', $1, true)", [sub ?? '']);
    await client.query('set local role authenticated');
    const r = await client.query(sql, params);
    await client.query('commit');
    return r.rows[0] ? Object.values(r.rows[0])[0] : null;
  } catch (e) {
    await client.query('rollback');
    throw e;
  }
}
const rpc = (sub, fn, req) => as(sub, `select public.${fn}($1::jsonb)`, [JSON.stringify(req)]);
const upload = (sub, uploadId) => as(sub, "insert into storage.objects (bucket_id, name) values ('photos', $1) returning name", [`${sub}/${uploadId}.jpg`]);
const sha = (s) => createHash('sha256').update(s).digest('hex');

async function photo(sub, organ = 'whole_tree') {
  const id = randomUUID();
  await upload(sub, id);
  return { upload_id: id, organ, sha256: sha(id), mime_type: 'image/jpeg' };
}

async function treeSubmission(sub, overrides = {}) {
  const base = structuredClone(readFixture('submit_observation.new_tree.json').request);
  base.client_submission_id = randomUUID();
  base.photos = [await photo(sub, 'whole_tree')];
  return { ...base, ...overrides };
}

before(async () => {
  if (skip) return;
  execFileSync('bash', ['scripts/db-local-reset.sh'], { stdio: 'ignore' });
  client = new pg.Client({ connectionString: DB });
  await client.connect();
  await client.query(execFileSync('cat', ['supabase/seed/synthetic_trees.sql']).toString());
  for (const s of [STUDENT_1, STUDENT_2, REVIEWER, REVIEWER_2]) await rpc(s, 'my_progress', {}); // provision
  await client.query("update science.app_user set role = 'reviewer' where auth_subject in ($1, $2)", [REVIEWER, REVIEWER_2]);
});
after(async () => client?.end());

test('anonymous calls are refused', { skip }, async () => {
  await assert.rejects(rpc(null, 'my_progress', {}), /not_authenticated/);
});

test('clients cannot read or write tables directly', { skip }, async () => {
  await assert.rejects(as(STUDENT_1, 'select count(*) from science.tree'), /permission denied/);
  await assert.rejects(as(STUDENT_1, "insert into game.points_ledger (user_id, season_id, amount, reason, source_table, source_id, rule_version) values (gen_random_uuid(), gen_random_uuid(), 999, 'adjustment', 'x', gen_random_uuid(), 'x')"), /permission denied/);
});

test('nearby_trees: oak cluster returned, hidden and merged never; contract-valid', { skip }, async () => {
  const res = await rpc(STUDENT_1, 'nearby_trees', readFixture('nearby_trees.cluster.json').request);
  validate('nearby_trees', 'response', res);
  const codes = res.candidates.map((c) => c.tree_code);
  for (const c of ['LSUA-T-000001', 'LSUA-T-000002', 'LSUA-T-000003']) assert.ok(codes.includes(c), c);
  assert.ok(!codes.includes('LSUA-T-000009') && !codes.includes('LSUA-T-000010'));
});

test('photos: students upload only into their own folder', { skip }, async () => {
  await assert.rejects(as(STUDENT_1, "insert into storage.objects (bucket_id, name) values ('photos', $1)", [`${STUDENT_2}/${randomUUID()}.jpg`]), /row-level security/);
});

test('submit_observation requires an uploaded photo and returns a unique observation code', { skip }, async () => {
  const req = await treeSubmission(STUDENT_1);
  const bad = { ...structuredClone(req), client_submission_id: randomUUID(), photos: [{ ...req.photos[0], upload_id: randomUUID() }] };
  await assert.rejects(rpc(STUDENT_1, 'submit_observation', bad), /Photo not uploaded/);
  const res = await rpc(STUDENT_1, 'submit_observation', req);
  validate('submit_observation', 'response', res);
  assert.match(res.observation_code, /^LSUA-O-\d{6}$/);
  const again = await rpc(STUDENT_1, 'submit_observation', req);
  assert.equal(again.replayed, true);
  assert.equal(again.observation_code, res.observation_code);
});

test('plant occurrence: observation code, no Tree ID, measurements refused', { skip }, async () => {
  const req = structuredClone(readFixture('submit_observation.plant_occurrence.json').request);
  req.client_submission_id = randomUUID();
  req.photos = [await photo(STUDENT_2, 'whole_plant')];
  const res = await rpc(STUDENT_2, 'submit_observation', req);
  validate('submit_observation', 'response', res);
  assert.equal(res.tree_code, null);
  assert.match(res.observation_code, /^LSUA-O-/);
  await assert.rejects(rpc(STUDENT_2, 'create_tree_candidate', { observation_id: res.observation_id, growth_form: 'single_stem' }), /never become Tree records/);
  const withDbh = { ...req, client_submission_id: randomUUID(), measurements: readFixture('submit_observation.existing.json').request.measurements };
  await assert.rejects(rpc(STUDENT_2, 'submit_observation', withDbh), /no measurements/);
});

test('full tree flow: provisional ID → reviewer confirms → discovery verified → XP, badge, leaderboard', { skip }, async () => {
  const req = await treeSubmission(STUDENT_1, {
    measurements: [{ variable: 'circumference', value: 120, unit_of_measure: 'cm', method: 'tape_circumference', measurement_height_m: 1.37, stem_condition: 'single', raw_inputs: { reading: 120 } }]
  });
  const sub = await rpc(STUDENT_1, 'submit_observation', req);
  assert.equal(sub.match_status, 'provisional_new');
  const cand = await rpc(STUDENT_1, 'create_tree_candidate', { observation_id: sub.observation_id, growth_form: 'single_stem' });
  validate('create_tree_candidate', 'response', cand);
  assert.match(cand.tree_code, /^LSUA-T-0000(1[1-9]|[2-9]\d)$/, 'continues after the seeded codes');

  await assert.rejects(rpc(STUDENT_2, 'review_action', { action: 'confirm_new_tree', review_task_id: cand.review_task_id, rationale: 'looks new' }), /Reviewer role/);
  const conf = await rpc(REVIEWER, 'review_action', { action: 'confirm_new_tree', review_task_id: cand.review_task_id, rationale: 'No registered tree nearby.' });
  validate('review_action', 'response', conf);

  const discTask = await as(REVIEWER, `select (select t->>'id' from jsonb_array_elements(public.review_queue()) t where t->>'task_type' = 'discovery' and t->>'tree_code' = $1)`, [cand.tree_code]);
  const ver = await rpc(REVIEWER, 'review_action', { action: 'verify_discovery', review_task_id: discTask, rationale: 'First record.' });
  validate('review_action', 'response', ver);
  assert.equal(ver.size_class, 'tree');
  assert.equal(ver.points_awarded[0].amount, 10);

  const me = await rpc(STUDENT_1, 'my_progress', {});
  validate('my_progress', 'response', me);
  assert.equal(me.points, 10);
  assert.deepEqual(me.badges.map((b) => b.code), ['first_tree']);
  const lb = await rpc(STUDENT_2, 'leaderboard', { season_code: me.season_code, scope: 'campus' });
  validate('leaderboard', 'response', lb);
  assert.equal(lb.entries[0].handle, me.handle);
});

test('size class gates XP only: a seedling is registered and verified, but earns no discovery XP by default', { skip }, async () => {
  const req = await treeSubmission(STUDENT_2, {
    measurements: [{ variable: 'total_height', value: 0.6, unit_of_measure: 'm', method: 'taped', raw_inputs: { reading: 0.6 } }]
  });
  const sub = await rpc(STUDENT_2, 'submit_observation', req);
  const cand = await rpc(STUDENT_2, 'create_tree_candidate', { observation_id: sub.observation_id, growth_form: 'single_stem' });
  await rpc(REVIEWER, 'review_action', { action: 'confirm_new_tree', review_task_id: cand.review_task_id, rationale: 'Seedling, new.' });
  const discTask = await as(REVIEWER, `select (select t->>'id' from jsonb_array_elements(public.review_queue()) t where t->>'task_type' = 'discovery' and t->>'tree_code' = $1)`, [cand.tree_code]);
  const ver = await rpc(REVIEWER, 'review_action', { action: 'verify_discovery', review_task_id: discTask, rationale: 'Verified seedling.' });
  assert.equal(ver.size_class, 'seedling');
  assert.equal(ver.points_awarded, undefined, 'no XP under default season rule');
  const status = await client.query('select lifecycle_status from science.tree where tree_code = $1', [cand.tree_code]);
  assert.equal(status.rows[0].lifecycle_status, 'active', 'the seedling is in the inventory');
});

test('reviewers cannot resolve or verify their own submissions', { skip }, async () => {
  const req = await treeSubmission(REVIEWER);
  const sub = await rpc(REVIEWER, 'submit_observation', req);
  const cand = await rpc(REVIEWER, 'create_tree_candidate', { observation_id: sub.observation_id, growth_form: 'single_stem' });
  await assert.rejects(rpc(REVIEWER, 'review_action', { action: 'confirm_new_tree', review_task_id: cand.review_task_id, rationale: 'mine' }), /own submissions/);
  await rpc(REVIEWER_2, 'review_action', { action: 'confirm_new_tree', review_task_id: cand.review_task_id, rationale: 'checked by second reviewer' });
});

test('AI identification stays a suggestion; acceptance creates a reviewer record and a species discovery', { skip }, async () => {
  const req = structuredClone(readFixture('submit_observation.plant_occurrence.json').request);
  req.client_submission_id = randomUUID();
  req.photos = [await photo(STUDENT_2, 'whole_plant')];
  const sub = await rpc(STUDENT_2, 'submit_observation', req);
  const ai = await rpc(STUDENT_2, 'request_identification_mock', { observation_id: sub.observation_id, photo_upload_ids: [req.photos[0].upload_id] });
  validate('request_identification', 'response', ai);
  const task = await as(REVIEWER, `select (select t->>'id' from jsonb_array_elements(public.review_queue()) t where t->>'task_type' = 'identification' and t->>'target_id' = $1)`, [ai.identification_id]);
  const acc = await rpc(REVIEWER, 'review_action', { action: 'accept_identification', review_task_id: task, identification_id: ai.identification_id, rationale: 'Star-shaped leaves, spiky fruit.' });
  validate('review_action', 'response', acc);
  assert.equal(acc.points_awarded?.[0]?.reason, 'new_species');
  const rows = await client.query("select source_type, status from science.identification where observation_id = $1 order by created_at", [sub.observation_id]);
  assert.deepEqual(rows.rows, [{ source_type: 'ai_service', status: 'proposed' }, { source_type: 'reviewer', status: 'accepted' }]);
});

test('experimental camera heights cannot be promoted to validated', { skip }, async () => {
  const req = await treeSubmission(STUDENT_1, {
    measurements: [{ variable: 'total_height', value: 14.2, unit_of_measure: 'm', method: 'phone_clinometer_tangent',
      raw_inputs: { angle_top_deg: 52, angle_base_deg: -8, baseline_m: 10, baseline_method: 'taped', angle_sigma_source: 'assumed_default_not_calibrated' } }]
  });
  const sub = await rpc(STUDENT_1, 'submit_observation', req);
  const m = await client.query('select id, provenance, validation_status from science.measurement where observation_id = $1', [sub.observation_id]);
  assert.equal(m.rows[0].provenance, 'experimental_camera_estimate');
  assert.equal(m.rows[0].validation_status, 'provisional');
  const flagTask = await client.query("insert into science.review_task (task_type, target_table, target_id, reason) values ('measurement', 'science.measurement', $1, 'check height') returning id", [m.rows[0].id]);
  await rpc(REVIEWER, 'review_action', { action: 'validate_measurement', review_task_id: flagTask.rows[0].id, measurement_id: m.rows[0].id, quality_class: 'B', rationale: 'Angles plausible.' });
  const after = await client.query('select validation_status from science.measurement where id = $1', [m.rows[0].id]);
  assert.equal(after.rows[0].validation_status, 'provisional');
});

test('duplicate claims: merge keeps the earliest, reverses later XP; ledger is append-only', { skip }, async () => {
  const claim = async (sub) => {
    const r = await treeSubmission(sub, { measurements: [{ variable: 'dbh', value: 30, unit_of_measure: 'cm', method: 'diameter_tape', measurement_height_m: 1.37, stem_condition: 'single', raw_inputs: { reading: 30 } }] });
    const s = await rpc(sub, 'submit_observation', r);
    const c = await rpc(sub, 'create_tree_candidate', { observation_id: s.observation_id, growth_form: 'single_stem' });
    await rpc(REVIEWER, 'review_action', { action: 'confirm_new_tree', review_task_id: c.review_task_id, rationale: 'new' });
    const t = await as(REVIEWER, `select (select t->>'id' from jsonb_array_elements(public.review_queue()) t where t->>'task_type' = 'discovery' and t->>'tree_code' = $1)`, [c.tree_code]);
    await rpc(REVIEWER, 'review_action', { action: 'verify_discovery', review_task_id: t, rationale: 'first' });
    return c.tree_code;
  };
  const before2 = (await rpc(STUDENT_2, 'my_progress', {})).points;
  const first = await claim(STUDENT_1);
  const second = await claim(STUDENT_2);
  assert.equal((await rpc(STUDENT_2, 'my_progress', {})).points, before2 + 10);
  const flag = await client.query("insert into science.review_task (task_type, target_table, target_id, reason) values ('flag', 'science.tree', gen_random_uuid(), 'possible duplicate') returning id");
  await rpc(REVIEWER, 'review_action', { action: 'merge_trees', review_task_id: flag.rows[0].id, survivor_tree_code: first, retired_tree_code: second, rationale: 'Same trunk.' });
  assert.equal((await rpc(STUDENT_2, 'my_progress', {})).points, before2, 'later claim reversed');
  await assert.rejects(client.query('update game.points_ledger set amount = 0'), /append-only/);
  await assert.rejects(client.query('delete from science.tree where tree_code = $1', [first]), /never deleted/);
});

test('nicknames: unique, validated, the only public identity', { skip }, async () => {
  const r = await rpc(STUDENT_1, 'set_player_profile', { handle: 'LiveOakLover' });
  validate('set_player_profile', 'response', r);
  await assert.rejects(rpc(STUDENT_2, 'set_player_profile', { handle: 'liveoaklover' }), /taken/);
  await assert.rejects(rpc(STUDENT_2, 'set_player_profile', { handle: 'x' }), /Nickname/);
});

test('every change is audited', { skip }, async () => {
  const n = await client.query("select count(*)::int as n from science.audit_event where table_name in ('science.tree','science.observation','game.points_ledger')");
  assert.ok(n.rows[0].n > 10);
});

test('the anonymous role cannot execute any API function', { skip }, async () => {
  await client.query('begin');
  await client.query('set local role anon');
  await assert.rejects(client.query("select public.map_trees()"), /permission denied/);
  await client.query('rollback');
});

test('Pl@ntNet path: only the owner can target, only the server can record, limits hold', { skip }, async () => {
  const req = await treeSubmission(STUDENT_1);
  const res = await rpc(STUDENT_1, 'submit_observation', req);
  const pid = req.photos[0].upload_id;
  await assert.rejects(rpc(STUDENT_2, 'ai_identification_targets', { observation_id: res.observation_id }), /not_found/);
  const t = await rpc(STUDENT_1, 'ai_identification_targets', { observation_id: res.observation_id, photo_upload_ids: [pid] });
  assert.equal(t.photos.length, 1); assert.equal(t.photos[0].object_key, `${STUDENT_1}/${pid}.jpg`);
  const rec = { observation_id: res.observation_id, actor_id: t.actor_id, photo_ids: [pid], ai_service: 'plantnet', ai_model_version: 'all:test',
    candidates: [{ scientific_name: 'Magnolia grandiflora', rank: 'species', score: 0.81, family: 'Magnoliaceae', genus: 'Magnolia' }] };
  // A student cannot forge an AI record.
  await assert.rejects(rpc(STUDENT_1, 'record_ai_identification_service', rec), /permission denied/);
  const asServer = async (r) => {
    await client.query('begin');
    try { await client.query('set local role service_role'); const q = await client.query('select public.record_ai_identification_service($1::jsonb) as r', [JSON.stringify(r)]); await client.query('commit'); return q.rows[0].r; }
    catch (e) { await client.query('rollback'); throw e; }
  };
  await assert.rejects(asServer({ ...rec, actor_id: (await rpc(STUDENT_2, 'ai_identification_targets', { observation_id: (await rpc(STUDENT_2, 'submit_observation', await treeSubmission(STUDENT_2))).observation_id })).actor_id }), /not_found/);
  await assert.rejects(asServer({ ...rec, photo_ids: [randomUUID()] }), /invalid_input/);
  const out = await asServer(rec);
  validate('request_identification', 'response', out);
  assert.equal(out.status, 'proposed'); assert.equal(out.ai_service, 'plantnet');
  await asServer(rec); await asServer(rec);
  await assert.rejects(rpc(STUDENT_1, 'ai_identification_targets', { observation_id: res.observation_id }), /rate_limited/);
});
