import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshApi, readFixture } from './helpers.js';
import { mockPlantNetAdapter } from '../src/api/mock.js';

const req = (name) => structuredClone(readFixture(name).request);
const S1 = 'u-student-1';
const S2 = 'u-student-2';
const REV = 'u-reviewer';

test('nearby search returns the oak cluster but never hidden or merged trees', () => {
  const api = freshApi();
  const res = api.nearbyTrees(S1, req('nearby_trees.cluster.json'));
  const codes = res.candidates.map((c) => c.tree_code);
  assert.ok(codes.includes('LSUA-T-000001') && codes.includes('LSUA-T-000002') && codes.includes('LSUA-T-000003'));
  assert.ok(!codes.includes('LSUA-T-000009'), 'hidden tree leaked');
  assert.ok(!codes.includes('LSUA-T-000010'), 'merged tree offered');
  assert.deepEqual(res.candidates.map((c) => c.rank), res.candidates.map((_, i) => i + 1));
  assert.equal(api.nearbyTrees(S1, req('nearby_trees.empty.json')).candidates.length, 0);
});

test('linking to an existing tree creates no tree and no merge', () => {
  const api = freshApi();
  const before = api._science.trees.size;
  const res = api.submitObservation(S1, req('submit_observation.existing.json'));
  assert.equal(res.match_status, 'linked_by_student');
  assert.equal(res.tree_code, 'LSUA-T-000002');
  assert.equal(api._science.trees.size, before);
});

test('resubmitting the same client_submission_id is idempotent', () => {
  const api = freshApi();
  const a = api.submitObservation(S1, req('submit_observation.existing.json'));
  const b = api.submitObservation(S1, req('submit_observation.existing.json'));
  assert.equal(b.replayed, true);
  assert.equal(b.observation_id, a.observation_id);
  assert.equal(api._science.observations.size, 1);
});

test('"not sure" goes to the review queue, never to an automatic link', () => {
  const api = freshApi();
  const res = api.submitObservation(S1, req('submit_observation.unsure.json'));
  assert.equal(res.match_status, 'needs_review');
  assert.equal(res.tree_code, null);
  assert.ok(res.review_task_id);
});

test('full new-tree flow: provisional ID → reviewer confirms → discovery verified → XP', () => {
  const api = freshApi();
  const sub = api.submitObservation(S1, req('submit_observation.new_tree.json'));
  assert.equal(sub.match_status, 'provisional_new');
  const cand = api.createTreeCandidate(S1, { observation_id: sub.observation_id, growth_form: 'single_stem' });
  assert.match(cand.tree_code, /^LSUA-T-0000(1[1-9])$/);
  assert.equal(cand.lifecycle_status, 'provisional');
  assert.equal(api._game.ledger.length, 0, 'no XP before verification');

  // A provisional tree's discovery cannot be verified before the tree is confirmed.
  const discTask = [...api._science.reviewTasks.values()].find((t) => t.task_type === 'discovery');
  assert.throws(() => api.reviewAction(REV, { action: 'verify_discovery', review_task_id: discTask.id, rationale: 'too early' }), /confirmed/);

  const conf = api.reviewAction(REV, { action: 'confirm_new_tree', review_task_id: cand.review_task_id, rationale: 'No registered tree nearby.' });
  assert.equal(conf.lifecycle_status, 'active');
  const ver = api.reviewAction(REV, { action: 'verify_discovery', review_task_id: discTask.id, rationale: 'First record.' });
  assert.equal(ver.points_awarded[0].amount, 10);
  assert.equal(ver.points_awarded[0].handle, 'mossy_owl');

  const lb = api.leaderboard(S2, { season_code: '2027SP', scope: 'campus' });
  assert.deepEqual(lb.entries, [{ rank: 1, handle: 'mossy_owl', points: 10 }]);
});

test('only reviewers review, and never their own submission', () => {
  const api = freshApi();
  const sub = api.submitObservation(S1, req('submit_observation.unsure.json'));
  assert.throws(() => api.reviewAction(S2, { action: 'reject_observation', review_task_id: sub.review_task_id, rationale: 'no' }), /Reviewer role/);
  const api2 = freshApi();
  const own = api2.submitObservation(REV, req('submit_observation.unsure.json'));
  assert.throws(() => api2.reviewAction(REV, { action: 'reject_observation', review_task_id: own.review_task_id, rationale: 'mine' }), /own submissions/);
});

test('plant occurrence: no Tree ID, no recognition, cannot become a tree automatically', () => {
  const api = freshApi();
  const before = api._science.trees.size;
  const res = api.submitObservation(S1, req('submit_observation.plant_occurrence.json'));
  assert.equal(res.subject_kind, 'plant_occurrence');
  assert.equal(res.tree_code, null);
  assert.equal(res.match_status, null);
  assert.equal(api._science.trees.size, before);
  assert.throws(() => api.createTreeCandidate(S1, { observation_id: res.observation_id, growth_form: 'single_stem' }), /never become Tree records/);
});

test('two students recording the same shrub bed make two valid occurrences', () => {
  const api = freshApi();
  const a = req('submit_observation.plant_occurrence.json');
  const b = req('submit_observation.plant_occurrence.json');
  b.client_submission_id = '11111111-1111-4111-a111-111111111111';
  b.photos = b.photos.map((p, i) => ({ ...p, sha256: String(i).repeat(64) }));
  api.submitObservation(S1, a);
  const r2 = api.submitObservation(S2, b);
  assert.equal(r2.replayed, false);
  assert.equal([...api._science.observations.values()].filter((o) => o.subject_kind === 'plant_occurrence').length, 2);
});

test('saplings can be registered as Trees with height only', () => {
  const api = freshApi();
  const sub = api.submitObservation(S1, req('submit_observation.sapling_tree.json'));
  assert.equal(sub.match_status, 'provisional_new');
  const cand = api.createTreeCandidate(S1, { observation_id: sub.observation_id, growth_form: 'single_stem' });
  assert.match(cand.tree_code, /^LSUA-T-\d{6}$/);
});

test('tree health traits are refused on plant occurrences', () => {
  const api = freshApi();
  const r = req('submit_observation.plant_occurrence.json');
  r.traits = [{ trait: 'crown_dieback_class', value_term: 'pct_1_10' }];
  assert.throws(() => api.submitObservation(S1, r), /not allowed/);
});

test('identification is the same flow for all plants and stays a suggestion until reviewed', () => {
  const api = freshApi();
  const occ = api.submitObservation(S1, req('submit_observation.plant_occurrence.json'));
  const id = api.requestIdentification(S1, { observation_id: occ.observation_id, photo_upload_ids: [occ.observation_id] }, mockPlantNetAdapter);
  assert.equal(id.label, 'AI suggestion');
  assert.equal(id.status, 'proposed');
  assert.equal(id.quota_remaining_today, 499);
  const task = [...api._science.reviewTasks.values()].find((t) => t.task_type === 'identification');
  const rev = api.reviewAction(REV, { action: 'accept_identification', review_task_id: task.id, identification_id: id.identification_id, rationale: 'Leaf and bark match.' });
  assert.equal(rev.points_awarded?.[0]?.reason, 'new_species');
  assert.equal(api._science.identifications.get(id.identification_id).status, 'proposed', 'AI record itself is never upgraded');
});

test('reused photos are flagged', () => {
  const api = freshApi();
  api.submitObservation(S1, req('submit_observation.existing.json'));
  const again = req('submit_observation.existing.json');
  again.client_submission_id = '22222222-2222-4222-a222-222222222222';
  const res = api.submitObservation(S2, again);
  assert.ok(res.flags.includes('image_reuse'));
});

test('hidden leaderboard players are not listed', () => {
  const api = freshApi();
  api._game.ledger.push({ user_id: 'u-student-3', amount: 50, reason: 'adjustment', source_id: 'x', season: '2027SP' });
  const lb = api.leaderboard(S1, { season_code: '2027SP', scope: 'campus' });
  assert.equal(lb.entries.length, 0);
});

test('occurrence export is Darwin Core-style and neutralises formula injection', () => {
  const api = freshApi();
  const r = req('submit_observation.plant_occurrence.json');
  api.submitObservation(S1, r);
  const obs = [...api._science.observations.values()][0];
  obs.accepted_taxon = '=HYPERLINK("http://x")';
  const csv = api.exportOccurrencesCsv();
  const [header, row] = csv.trim().split('\n');
  assert.ok(header.startsWith('occurrenceID,basisOfRecord,scientificName'));
  assert.ok(row.includes('HumanObservation'));
  assert.ok(row.includes(`"'=HYPERLINK(""http://x"")"`), row);
});

test('students choose a unique nickname; the leaderboard shows only nicknames', () => {
  const api = freshApi();
  assert.equal(api.setPlayerProfile(S1, { handle: 'LiveOakLover' }).handle, 'LiveOakLover');
  assert.throws(() => api.setPlayerProfile(S2, { handle: 'liveoaklover' }), /taken/);
  assert.throws(() => api.setPlayerProfile(S2, { handle: 'a b' }));
});

test('a reviewer cannot verify their own discovery', () => {
  const api = freshApi();
  const sub = api.submitObservation(REV, req('submit_observation.new_tree.json'));
  const cand = api.createTreeCandidate(REV, { observation_id: sub.observation_id, growth_form: 'single_stem' });
  // A second reviewer is not configured, so the reviewer's own match task is refused as well.
  assert.throws(() => api.reviewAction(REV, { action: 'confirm_new_tree', review_task_id: cand.review_task_id, rationale: 'mine' }), /own submissions/);
});

test('duplicate claims on one tree: earliest wins, later XP is reversed, badges and progress follow the ledger', () => {
  let clock = Date.parse('2027-01-20T15:00:00Z');
  const api = freshApi({ now: () => new Date((clock += 60000)) });
  const claim = (user, suffix) => {
    const r = req('submit_observation.new_tree.json');
    r.client_submission_id = `33333333-3333-4333-a333-33333333333${suffix}`;
    r.photos = r.photos.map((p, i) => ({ ...p, sha256: `${suffix}${i}`.padEnd(64, 'a') }));
    const sub = api.submitObservation(user, r);
    const cand = api.createTreeCandidate(user, { observation_id: sub.observation_id, growth_form: 'single_stem' });
    api.reviewAction(REV, { action: 'confirm_new_tree', review_task_id: cand.review_task_id, rationale: 'looks new' });
    const disc = [...api._science.reviewTasks.values()].find((t) => t.task_type === 'discovery' && t.status === 'open');
    api.reviewAction(REV, { action: 'verify_discovery', review_task_id: disc.id, rationale: 'first record' });
    return cand.tree_code;
  };
  const first = claim(S1, '1');
  const second = claim(S2, '2'); // the same tree, registered again by mistake
  assert.equal(api.myProgress(S2).points, 10);
  // Reviewer merges the duplicate into the first record.
  // A duplicate flag (raised by a reviewer or the nightly proximity check) opens the merge task.
  const flagId = '44444444-4444-4444-a444-444444444444';
  api._science.reviewTasks.set(flagId, { id: flagId, task_type: 'flag', target_id: second, reason: 'possible duplicate', submitter_id: null, status: 'open' });
  api.reviewAction(REV, { action: 'merge_trees', review_task_id: flagId, rationale: 'same trunk', survivor_tree_code: first, retired_tree_code: second });
  assert.equal(api.myProgress(S1).points, 10);
  assert.equal(api.myProgress(S2).points, 0, 'later claim reversed');
  assert.ok(api._game.ledger.some((e) => e.reason === 'reversal' && e.amount === -10));
  assert.deepEqual(api.myProgress(S1).badges.map((b) => b.code), ['first_tree']);
  const lb = api.leaderboard(S1, { season_code: '2027SP', scope: 'campus' });
  assert.deepEqual(lb.entries.map((e) => e.handle), ['mossy_owl']);
});
