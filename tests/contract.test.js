import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadContract, FUNCTIONS } from '../src/api/contract-node.js';
import { exampleFixtures, readFixture } from './helpers.js';

const { isValid } = loadContract();
const clone = (x) => structuredClone(x);

test('every function has request and response schemas', () => {
  for (const fn of FUNCTIONS) {
    for (const part of ['request', 'response']) assert.doesNotThrow(() => isValid(fn, part, {}), `${fn}.${part}`);
  }
});

test('every synthetic example fixture matches contract v1', () => {
  const fixtures = exampleFixtures();
  assert.ok(fixtures.length >= 12);
  for (const f of fixtures) {
    assert.equal(f.synthetic, true, `${f.name} must be marked synthetic`);
    for (const part of ['request', 'response']) {
      if (!f[part]) continue;
      const r = isValid(f.fn, part, f[part]);
      assert.ok(r.ok, `${f.name} ${part}: ${JSON.stringify(r.errors)}`);
    }
  }
});

test('client cannot set validation or quality fields on a submission', () => {
  const req = clone(readFixture('submit_observation.existing.json').request);
  req.measurements[0].validation_status = 'validated';
  assert.equal(isValid('submit_observation', 'request', req).ok, false);
  const req2 = clone(readFixture('submit_observation.existing.json').request);
  req2.review_status = 'validated';
  assert.equal(isValid('submit_observation', 'request', req2).ok, false);
});

test('client cannot supply a tree code for a new tree', () => {
  const req = clone(readFixture('submit_observation.new_tree.json').request);
  req.match.chosen_tree_code = 'LSUA-T-000999';
  assert.equal(isValid('submit_observation', 'request', req).ok, false);
});

test('tree observations require the recognition answer', () => {
  const req = clone(readFixture('submit_observation.existing.json').request);
  delete req.match;
  assert.equal(isValid('submit_observation', 'request', req).ok, false);
});

test('plant occurrences forbid recognition and measurements (D-30)', () => {
  const base = readFixture('submit_observation.plant_occurrence.json').request;
  const withMatch = clone(base);
  withMatch.match = { choice: 'not_sure', candidates_shown: [] };
  assert.equal(isValid('submit_observation', 'request', withMatch).ok, false);

  const withDbh = clone(base);
  withDbh.measurements = [readFixture('submit_observation.existing.json').request.measurements[0]];
  assert.equal(isValid('submit_observation', 'request', withDbh).ok, false);

  const noHabit = clone(base);
  delete noHabit.occurrence;
  assert.equal(isValid('submit_observation', 'request', noHabit).ok, false);
});

test('a plant-occurrence response can never carry a Tree ID', () => {
  const res = {
    subject_kind: 'plant_occurrence', observation_id: '00000000-0000-4000-a000-000000000001',
    server_received_at: '2027-01-22T14:10:00Z', match_status: null, tree_code: 'LSUA-T-000001', review_task_id: null, replayed: false
  };
  assert.equal(isValid('submit_observation', 'response', res).ok, false);
  res.tree_code = null;
  assert.equal(isValid('submit_observation', 'response', res).ok, true);
});

test('DBH must be in cm and record measurement height and stem condition', () => {
  const req = clone(readFixture('submit_observation.existing.json').request);
  req.measurements[0].unit_of_measure = 'm';
  assert.equal(isValid('submit_observation', 'request', req).ok, false);
  const req2 = clone(readFixture('submit_observation.existing.json').request);
  delete req2.measurements[0].measurement_height_m;
  assert.equal(isValid('submit_observation', 'request', req2).ok, false);
});

test('AI identification responses are always unverified suggestions', () => {
  const res = clone(readFixture('request_identification.basic.json').response);
  for (const [k, v] of [['label', 'Verified'], ['status', 'accepted'], ['source_type', 'reviewer']]) {
    const bad = clone(res);
    bad[k] = v;
    assert.equal(isValid('request_identification', 'response', bad).ok, false, k);
  }
});

test('merges and links need the trees named, and every review needs a rationale', () => {
  const merge = clone(readFixture('review_action.merge_trees.json').request);
  delete merge.retired_tree_code;
  assert.equal(isValid('review_action', 'request', merge).ok, false);
  const noWhy = clone(readFixture('review_action.confirm_new_tree.json').request);
  delete noWhy.rationale;
  assert.equal(isValid('review_action', 'request', noWhy).ok, false);
});

test('leaderboard entries cannot carry names or emails', () => {
  const res = clone(readFixture('leaderboard.campus.json').response);
  res.entries[0].email = 'someone@example.edu';
  assert.equal(isValid('leaderboard', 'response', res).ok, false);
  const res2 = clone(readFixture('leaderboard.campus.json').response);
  res2.entries[0].display_name = 'Real Name';
  assert.equal(isValid('leaderboard', 'response', res2).ok, false);
});

test('tree codes follow LSUA-T-NNNNNN', () => {
  const res = clone(readFixture('create_tree_candidate.basic.json').response);
  res.tree_code = 'LSUA-T-12';
  assert.equal(isValid('create_tree_candidate', 'response', res).ok, false);
});
