import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMockApi } from '../src/api/mock.js';
import { loadContract, FUNCTIONS } from '../src/api/contract-node.js';

export const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'synthetic');
export const readFixture = (name) => JSON.parse(readFileSync(join(fixtureDir, name), 'utf8'));
export const exampleFixtures = () =>
  readdirSync(fixtureDir)
    .filter((n) => FUNCTIONS.includes(n.split('.')[0]) && n.endsWith('.json'))
    .map((n) => ({ name: n, fn: n.split('.')[0], ...readFixture(n) }));

export const USERS = [
  { id: 'u-student-1', role: 'student', handle: 'mossy_owl', leaderboard_visibility: 'campus' },
  { id: 'u-student-2', role: 'student', handle: 'cypress-kid', leaderboard_visibility: 'campus' },
  { id: 'u-student-3', role: 'student', handle: 'shy_fern', leaderboard_visibility: 'hidden' },
  { id: 'u-reviewer', role: 'reviewer', handle: 'reviewer_1', leaderboard_visibility: 'hidden' }
];

export function freshApi(opts = {}) {
  const contract = loadContract();
  let n = 0;
  return createMockApi({
    seedTrees: readFixture('trees.seed.json'),
    vocab: readFixture('vocab-v1-draft.json'),
    boundary: readFixture('dev-boundary.geojson'),
    users: USERS,
    now: () => new Date('2027-01-20T15:00:00Z'),
    newId: () => `00000000-0000-4000-a000-${(++n).toString(16).padStart(12, '0')}`,
    validate: contract.validate,
    ...opts
  });
}
