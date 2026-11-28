import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dbhFromCircumference, equivalentStemDiameter, clinometerHeight, pitchFromBeta, rangeFlags, sizeClass } from '../src/lib/measure.js';

test('DBH from circumference is C/π to 0.1 cm and keeps the raw reading', () => {
  const r = dbhFromCircumference(182.0);
  assert.equal(r.value, 57.9); // 182 / π = 57.93
  assert.equal(r.raw_inputs.reading, 182.0);
  assert.throws(() => dbhFromCircumference(0), RangeError);
  assert.throws(() => dbhFromCircumference(NaN), TypeError);
});

test('equivalent multistem diameter is √Σd² and labelled computed', () => {
  const r = equivalentStemDiameter([3, 4]);
  assert.equal(r.value, 5);
  assert.equal(r.provenance, 'C');
  assert.throws(() => equivalentStemDiameter([]), TypeError);
});

test('tangent height on level ground: 45° top, eye-level base, 10 m baseline = 10 m', () => {
  const r = clinometerHeight({ angleTopDeg: 45, angleBaseDeg: 0, baselineM: 10, baselineMethod: 'taped', angleSigmaDeg: 0, baselineSigmaM: 0 });
  assert.equal(r.value, 10);
  assert.equal(r.uncertainty, 0);
  assert.equal(r.label, 'estimate');
});

test('tangent height adds the part below eye level', () => {
  // d=10: tan52°=1.2799, tan(-8°)=-0.1405 → 14.2 m
  const r = clinometerHeight({ angleTopDeg: 52, angleBaseDeg: -8, baselineM: 10, baselineMethod: 'taped', angleSigmaDeg: 1, baselineSigmaM: 0.1 });
  assert.equal(r.value, 14.2);
  assert.ok(r.uncertainty > 0.3 && r.uncertainty < 0.6, `σ=${r.uncertainty}`);
  assert.equal(r.quality_class_suggested, 'B');
});

test('slope distance is converted to horizontal distance', () => {
  const r = clinometerHeight({ angleTopDeg: 45, angleBaseDeg: 0, baselineM: 10, baselineMethod: 'slope_corrected', slopeDeg: 60 - 0.0001, angleSigmaDeg: 0, baselineSigmaM: 0 }).value;
  assert.ok(Math.abs(r - 5) < 0.1);
});

test('steep top angles and paced baselines are flagged and downgraded', () => {
  const r = clinometerHeight({ angleTopDeg: 70, angleBaseDeg: -5, baselineM: 8, baselineMethod: 'paced', angleSigmaDeg: 1, baselineSigmaM: 0.5 });
  assert.deepEqual(r.flags.sort(), ['paced_baseline', 'steep_top_angle']);
  assert.equal(r.quality_class_suggested, 'C');
});

test('uncertainty grows sharply at steep angles (why the 60° flag exists)', () => {
  const at = (top) => clinometerHeight({ angleTopDeg: top, angleBaseDeg: 0, baselineM: 10, baselineMethod: 'taped', angleSigmaDeg: 1, baselineSigmaM: 0 }).uncertainty;
  assert.ok(at(75) > 4 * at(40));
});

test('clinometer refuses impossible or uncalibrated input', () => {
  const ok = { angleTopDeg: 40, angleBaseDeg: -5, baselineM: 10, baselineMethod: 'taped', angleSigmaDeg: 1, baselineSigmaM: 0.1 };
  assert.throws(() => clinometerHeight({ ...ok, angleTopDeg: -10 }), RangeError);
  assert.throws(() => clinometerHeight({ ...ok, baselineM: 0 }), RangeError);
  assert.throws(() => clinometerHeight({ ...ok, baselineMethod: 'guessed' }), RangeError);
  const { angleSigmaDeg, ...missing } = ok;
  assert.throws(() => clinometerHeight(missing), TypeError);
});

test('portrait pitch from DeviceOrientation beta', () => {
  assert.equal(pitchFromBeta(90), 0);
  assert.equal(pitchFromBeta(135), 45);
  assert.equal(pitchFromBeta(null), null);
  assert.equal(pitchFromBeta(180), null);
});

test('range flags are flags, using the G0 defaults', () => {
  assert.deepEqual(rangeFlags({ dbhCm: 300, heightM: 50 }).sort(), ['dbh_above_max', 'height_above_max']);
  assert.deepEqual(rangeFlags({ dbhCm: 2 }), [], 'small trees are not flagged; size is a class, not an error');
  assert.deepEqual(rangeFlags({ dbhCm: 40, previousDbhCm: 43 }), ['dbh_decreased']);
  assert.deepEqual(rangeFlags({ dbhCm: 40, previousDbhCm: 41 }), []);
});

test('size class is computed, never a gate (D-27 revision)', () => {
  assert.equal(sizeClass({ heightM: 0.9 }), 'seedling');
  assert.equal(sizeClass({ heightM: 2.0, maxDbhCm: 1.8 }), 'sapling');
  assert.equal(sizeClass({ maxDbhCm: 2.5 }), 'tree');
  assert.equal(sizeClass({ maxDbhCm: 4 }, 5), 'sapling', 'cutoff is a parameter');
  assert.equal(sizeClass({}), 'unknown');
});

test('camera pitch is roll-invariant and continuous through the iOS gamma flip', async () => {
  const { cameraPitch, steadyPitch } = await import('../src/lib/measure.js');
  assert.equal(cameraPitch(90, 0), 0);
  assert.ok(Math.abs(cameraPitch(135, 0) - 45) < 1e-6);
  // same 45° upward aim with the phone rolled 60° sideways: old beta-90 formula would say 45°, wrong roll handling elsewhere
  assert.ok(Math.abs(cameraPitch(135, 60) - Math.asin(Math.cos(Math.PI / 4) * 0.5) * 180 / Math.PI) < 1e-6);
  // real iPhone samples either side of the flip (beta 92.29/gamma -89.99 then 87.74/89.02): both ~0°, no 4.5° jump
  assert.ok(Math.abs(cameraPitch(92.285, -89.994)) < 0.1);
  assert.ok(Math.abs(cameraPitch(87.736, 89.023)) < 0.1);
  const s = steadyPitch([10, 10.2, 9.9, 30, 10.1]);
  assert.equal(s.pitch, 10.1); assert.equal(s.n, 5);
  assert.equal(steadyPitch([1, 2]), null);
});

test('Pl@ntNet response maps to contract candidates, with genus fallback', async () => {
  const { toCandidates, plantnetOrgan } = await import('../supabase/functions/identify/plantnet.js');
  const { loadContract } = await import('../src/api/contract-node.js');
  const sp = (name, genus, score) => ({ score, species: { scientificNameWithoutAuthor: name, scientificNameAuthorship: 'L.',
    genus: { scientificNameWithoutAuthor: genus }, family: { scientificNameWithoutAuthor: 'Magnoliaceae' }, commonNames: ['southern magnolia'] }, gbif: { id: 3153780 } });
  const strong = toCandidates({ results: [sp('Magnolia grandiflora', 'Magnolia', 0.81), sp('Magnolia virginiana', 'Magnolia', 0.05)] });
  assert.equal(strong.length, 2); assert.equal(strong[0].rank, 'species'); assert.equal(strong[0].gbif_key, '3153780');
  const weak = toCandidates({ results: [sp('Magnolia grandiflora', 'Magnolia', 0.31), sp('Magnolia virginiana', 'Magnolia', 0.29), sp('Ilex opaca', 'Ilex', 0.1)] });
  assert.deepEqual(weak[0], { scientific_name: 'Magnolia', rank: 'genus', score: 0.6, family: 'Magnoliaceae' });
  assert.deepEqual(toCandidates({ results: [] }), []);
  assert.equal(plantnetOrgan('trunk_at_1_37m'), 'bark'); assert.equal(plantnetOrgan('whole_tree'), 'auto');
  const { validate } = loadContract();
  const resp = { identification_id: '5f0c1a2b-1111-4111-8111-111111111111', label: 'AI suggestion', status: 'proposed', source_type: 'ai_service',
    ai_service: 'plantnet', ai_model_version: 'all:2026-11-01', candidates: weak, attribution: 'Identification suggestions: Pl@ntNet (my.plantnet.org)', quota_remaining_today: 3 };
  validate('request_identification', 'response', resp);
});
