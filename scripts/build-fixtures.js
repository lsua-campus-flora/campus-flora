// Generates the synthetic fixture set deterministically.
// Run: node scripts/build-fixtures.js
//
// EVERYTHING HERE IS SYNTHETIC. Coordinates are offsets from an arbitrary
// development origin; they are not surveyed LSUA tree positions. Handles are
// invented; there are no real people, names or emails.

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'fixtures', 'synthetic');
mkdirSync(outDir, { recursive: true });

// Arbitrary development origin (Alexandria, LA area). DEV-ONLY.
const ORIGIN = { lat: 31.24, lon: -92.45 };
const M_PER_DEG_LAT = 110_852; // ≈ at 31° N
const M_PER_DEG_LON = 95_220; // ≈ cos(31.24°) × 111,320

const at = (eastM, northM) => ({
  lat: +(ORIGIN.lat + northM / M_PER_DEG_LAT).toFixed(7),
  lon: +(ORIGIN.lon + eastM / M_PER_DEG_LON).toFixed(7)
});

// Deterministic UUIDs (v4-shaped) from a label so fixtures never churn.
const uuid = (label) => {
  const h = createHash('sha256').update(`campus-flora-fixture:${label}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const sha = (label) => createHash('sha256').update(`photo:${label}`).digest('hex');

const VOCAB_VERSION = 'v1-draft';

// --- Boundary (DEV-ONLY, not verified; D-8 pending) -------------------------
const ring = [at(-300, -250), at(300, -250), at(300, 250), at(-300, 250), at(-300, -250)].map((p) => [p.lon, p.lat]);
const boundary = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { version: 'dev-0', source: 'DEV-ONLY, not verified — synthetic rectangle', approved_by: null },
      geometry: { type: 'Polygon', coordinates: [ring] }
    }
  ]
};

// --- Seed trees (mock store shape, not a contract shape) --------------------
const tree = (n, e, nM, extra) => ({
  tree_id: uuid(`tree-${n}`),
  tree_code: `LSUA-T-${String(n).padStart(6, '0')}`,
  position: at(e, nM),
  position_uncertainty_m: 4,
  visibility: 'public',
  lifecycle_status: 'active',
  growth_form: 'single_stem',
  ...extra
});

const trees = [
  // Same-species cluster: three live oaks 6–7 m apart (the hard recognition case).
  tree(1, 0, 0, { accepted_name: 'Quercus virginiana', accepted_rank: 'species', common_name: 'live oak' }),
  tree(2, 6, 0, { accepted_name: 'Quercus virginiana', accepted_rank: 'species', common_name: 'live oak' }),
  tree(3, 12, 1, { accepted_name: 'Quercus virginiana', accepted_rank: 'species', common_name: 'live oak' }),
  tree(4, -40, 30, { accepted_name: 'Lagerstroemia indica', accepted_rank: 'species', common_name: 'crape myrtle', growth_form: 'multistem' }),
  tree(5, 80, -60, { accepted_name: 'Sabal palmetto', accepted_rank: 'species', common_name: 'cabbage palm', growth_form: 'palm' }),
  tree(6, -120, -90, { accepted_name: 'Pinus taeda', accepted_rank: 'species', common_name: 'loblolly pine', position_uncertainty_m: 10 }),
  tree(7, 150, 120, { accepted_name: 'Magnolia', accepted_rank: 'genus', common_name: null, lifecycle_status: 'provisional' }),
  tree(8, 3, -4, { accepted_name: null, accepted_rank: null, common_name: null, lifecycle_status: 'provisional' }),
  // Sensitive tree near the cluster: must never be returned (visibility hidden).
  tree(9, 2, 2, { accepted_name: 'Taxodium distichum', accepted_rank: 'species', common_name: 'bald cypress', visibility: 'hidden' }),
  // Retired by a merge into tree 2; its code still resolves but it is not a candidate.
  tree(10, 7, 1, { accepted_name: 'Quercus virginiana', accepted_rank: 'species', common_name: 'live oak', lifecycle_status: 'merged', merged_into: 'LSUA-T-000002' })
];

// --- Vocabulary v1 draft (D-10, D-27, D-28, D-9 defaults from the G0 brief) --
const vocab = {
  version: VOCAB_VERSION,
  status: 'draft — pending G0 approval',
  vocabularies: {
    growth_form: ['single_stem', 'multistem', 'palm'],
    stem_condition: ['single', 'forked_below_bh', 'leaning', 'buttressed', 'multistem', 'irregular'],
    establishment_origin: ['planted', 'spontaneous', 'unknown'],
    management_status: ['landscape_bed', 'lawn', 'hardscape', 'naturalized', 'unmanaged_woodland'],
    overall_condition: ['good', 'fair', 'poor', 'dying', 'dead'],
    crown_dieback_class: ['pct_0', 'pct_1_10', 'pct_11_25', 'pct_26_50', 'pct_51_75', 'pct_76_99', 'pct_100'],
    defoliation_class: ['none', 'light', 'moderate', 'severe'],
    damage_type: ['mower_trimmer_wound', 'vehicle', 'storm_breakage', 'lightning', 'fire', 'root_disturbance', 'vandalism', 'girdling_roots'],
    bark_abnormality: ['cracks_seams', 'canker', 'missing_bark', 'bleeding_ooze', 'cavity', 'included_bark'],
    pest_sign: ['exit_holes', 'frass', 'galls', 'webbing', 'scale', 'insect_defoliation'],
    disease_symptom: ['leaf_spots', 'wilting', 'dieback', 'canker', 'abnormal_growth'],
    fungal_structure: ['conk_bracket', 'mushrooms_at_base', 'mycelial_fan'],
    epiphyte_vine: ['spanish_moss', 'ball_moss', 'resurrection_fern', 'lichens', 'mosses', 'vines'],
    phenophase: ['leaf_out', 'full_leaf', 'flowering', 'fruiting', 'leaf_color_change', 'leaf_drop', 'dormant'],
    light_exposure: ['full_sun', 'partial_shade', 'shade'],
    surrounding_land_cover: ['lawn', 'mulched_bed', 'pavement', 'parking', 'woodland', 'woodland_edge', 'water_edge'],
    management_activity: ['pruned', 'mulched', 'irrigated', 'staked_cabled', 'root_zone_disturbed', 'recently_planted'],
    // Non-tree plant occurrences (D-30)
    growth_habit: ['shrub', 'subshrub', 'herb_forb', 'graminoid', 'vine_liana', 'fern_ally', 'other_vascular'],
    abundance_class: ['single', 'few_2_10', 'many_over_10']
  },
  // Traits allowed on a plant occurrence (no health workflow, no measurements).
  occurrence_traits: ['phenophase', 'light_exposure', 'surrounding_land_cover'],
  // Traits a student may record. Diagnosis is not a student trait (D-10).
  student_traits: [
    'overall_condition', 'crown_dieback_class', 'defoliation_class', 'damage_type', 'bark_abnormality',
    'pest_sign', 'disease_symptom', 'fungal_structure', 'epiphyte_vine', 'phenophase', 'light_exposure',
    'surrounding_land_cover', 'management_activity'
  ],
  traits_requiring_photo: ['damage_type', 'bark_abnormality', 'pest_sign', 'disease_symptom', 'fungal_structure']
};

// --- Contract example pairs -----------------------------------------------
const device = { model: 'SyntheticPhone 1', os_version: 'test-os 1.0', app_version: '0.1.0' };
const photo = (label, organ) => ({ upload_id: uuid(`upload-${label}`), organ, sha256: sha(label), mime_type: 'image/jpeg' });

const examples = {
  'nearby_trees.cluster': {
    description: 'Fix beside the live-oak cluster; hidden and merged trees must not appear.',
    request: { position: at(5, 0), accuracy_m: 6 }
  },
  'nearby_trees.empty': {
    description: 'Fix in open ground with no registered tree in range.',
    request: { position: at(-250, 200), accuracy_m: 5 }
  },
  'submit_observation.existing': {
    description: 'Student confirms an already registered tree and records a tape DBH and two traits.',
    request: {
      subject_kind: 'tree',
      client_submission_id: uuid('sub-existing'),
      device_captured_at: '2027-01-20T15:04:05Z',
      observer_position: at(4, -3),
      observer_accuracy_m: 6,
      position_source: 'gps',
      tree_position: at(6, 0),
      tree_position_method: 'map_adjusted',
      match: { choice: 'already_registered', chosen_tree_code: 'LSUA-T-000002', candidates_shown: ['LSUA-T-000001', 'LSUA-T-000002', 'LSUA-T-000003'] },
      photos: [photo('existing-whole', 'whole_tree'), photo('existing-bark', 'bark')],
      traits: [
        { trait: 'overall_condition', value_term: 'good', observer_confidence: 'medium' },
        { trait: 'epiphyte_vine', value_term: 'spanish_moss' }
      ],
      measurements: [
        {
          variable: 'circumference', value: 182.0, unit_of_measure: 'cm', method: 'tape_circumference',
          measurement_height_m: 1.37, stem_condition: 'single', raw_inputs: { tape_type: 'circumference', reading: 182.0 }
        }
      ],
      vocab_version: VOCAB_VERSION,
      course_code: 'BIOL 3160',
      device
    }
  },
  'submit_observation.new_tree': {
    description: 'Student says this is a different tree; server answers provisional_new.',
    request: {
      subject_kind: 'tree',
      client_submission_id: uuid('sub-new'),
      device_captured_at: '2027-01-20T15:20:00Z',
      observer_position: at(-200, 150),
      observer_accuracy_m: 5,
      position_source: 'gps',
      tree_position: at(-198, 152),
      tree_position_method: 'offset_estimated',
      match: { choice: 'different_tree', candidates_shown: [] },
      photos: [photo('new-whole', 'whole_tree'), photo('new-leaf', 'leaf')],
      traits: [{ trait: 'phenophase', value_term: 'dormant' }],
      measurements: [
        {
          variable: 'total_height', value: 14.6, unit_of_measure: 'm', method: 'phone_clinometer_tangent',
          raw_inputs: { angle_top_deg: 52.0, angle_base_deg: -8.0, baseline_m: 10.0, baseline_method: 'taped', slope_deg: 0, angle_sigma_deg: 1.0, baseline_sigma_m: 0.1 }
        }
      ],
      vocab_version: VOCAB_VERSION,
      device
    }
  },
  'submit_observation.unsure': {
    description: 'Student cannot tell which oak it is; goes to the review queue.',
    request: {
      subject_kind: 'tree',
      client_submission_id: uuid('sub-unsure'),
      device_captured_at: '2027-01-21T10:00:00Z',
      observer_position: at(9, 2),
      observer_accuracy_m: 12,
      position_source: 'gps',
      tree_position: at(9, 0),
      tree_position_method: 'same_as_observer',
      match: { choice: 'not_sure', candidates_shown: ['LSUA-T-000002', 'LSUA-T-000003'] },
      photos: [photo('unsure-whole', 'whole_tree')],
      vocab_version: VOCAB_VERSION,
      device
    }
  },
  'submit_observation.plant_occurrence': {
    description: 'Non-tree vascular plant: a fern patch seen at one place and time. No Tree ID, no recognition, no measurements.',
    request: {
      subject_kind: 'plant_occurrence',
      client_submission_id: uuid('sub-occ-fern'),
      device_captured_at: '2027-01-22T14:10:00Z',
      observer_position: at(-60, 40),
      observer_accuracy_m: 7,
      position_source: 'gps',
      tree_position: at(-61, 41),
      tree_position_method: 'offset_estimated',
      establishment_origin_claim: 'spontaneous',
      occurrence: { growth_habit: 'fern_ally', abundance_class: 'many_over_10' },
      photos: [photo('occ-fern-whole', 'whole_plant'), photo('occ-fern-leaf', 'leaf')],
      traits: [{ trait: 'light_exposure', value_term: 'shade' }],
      vocab_version: VOCAB_VERSION,
      course_code: 'BIOL 3160',
      device
    }
  },
  'submit_observation.sapling_tree': {
    description: 'A sapling recorded as a Tree (D-27 rev.: no size gate). Shorter than 1.37 m, so height only, no DBH.',
    request: {
      subject_kind: 'tree',
      client_submission_id: uuid('sub-sapling'),
      device_captured_at: '2027-01-22T14:30:00Z',
      observer_position: at(40, -20),
      observer_accuracy_m: 6,
      position_source: 'gps',
      tree_position: at(40, -20),
      tree_position_method: 'same_as_observer',
      match: { choice: 'different_tree', candidates_shown: [] },
      photos: [photo('sapling-whole', 'whole_tree'), photo('sapling-leaf', 'leaf')],
      measurements: [{ variable: 'total_height', value: 0.9, unit_of_measure: 'm', method: 'taped', raw_inputs: { reading: 0.9 } }],
      vocab_version: VOCAB_VERSION,
      device
    }
  },
  'create_tree_candidate.basic': {
    description: 'Provisional tree created from the new_tree observation.',
    request: { observation_id: uuid('obs-new'), growth_form: 'single_stem', establishment_origin_claim: 'unknown' },
    response: {
      tree_code: 'LSUA-T-000011',
      lifecycle_status: 'provisional',
      review_task_id: uuid('task-new'),
      discovery_claim: { discovery_event_id: uuid('disc-new'), discovery_type: 'new_individual', status: 'pending', server_received_at: '2027-01-20T15:21:02Z' }
    }
  },
  'request_identification.basic': {
    description: 'Mocked Pl@ntNet-style ranked suggestions (scores invented for testing, not real model output).',
    request: { observation_id: uuid('obs-new'), photo_upload_ids: [uuid('upload-new-leaf'), uuid('upload-new-whole')] },
    response: {
      identification_id: uuid('ident-new'),
      label: 'AI suggestion',
      status: 'proposed',
      source_type: 'ai_service',
      ai_service: 'mock-plantnet',
      ai_model_version: 'mock-0',
      candidates: [
        { scientific_name: 'Liquidambar styraciflua', authorship: 'L.', rank: 'species', family: 'Altingiaceae', genus: 'Liquidambar', score: 0.62 },
        { scientific_name: 'Acer rubrum', authorship: 'L.', rank: 'species', family: 'Sapindaceae', genus: 'Acer', score: 0.21 },
        { scientific_name: 'Platanus occidentalis', authorship: 'L.', rank: 'species', family: 'Platanaceae', genus: 'Platanus', score: 0.07 }
      ],
      quota_remaining_today: 499,
      attribution: 'Identification suggestions: Pl@ntNet (mock in development)'
    }
  },
  'review_action.confirm_new_tree': {
    description: 'Reviewer confirms the provisional tree is new; verifies the discovery separately.',
    request: { action: 'confirm_new_tree', review_task_id: uuid('task-new'), rationale: 'Photos and position show no registered tree within 40 m.' },
    response: { review_task_id: uuid('task-new'), task_status: 'resolved', audit_event_id: uuid('audit-1'), tree_code: 'LSUA-T-000011', lifecycle_status: 'active' }
  },
  'review_action.verify_discovery': {
    description: 'Discovery verified; the ledger entry is a consequence, written by the server.',
    request: { action: 'verify_discovery', review_task_id: uuid('task-disc'), rationale: 'Tree confirmed new; first verified record.' },
    response: {
      review_task_id: uuid('task-disc'), task_status: 'resolved', audit_event_id: uuid('audit-2'), tree_code: 'LSUA-T-000011',
      points_awarded: [{ handle: 'mossy_owl', amount: 10, reason: 'new_individual', rule_version: 'xp-draft-0' }]
    }
  },
  'review_action.merge_trees': {
    description: 'Reviewer merges a duplicate; the retired code still resolves.',
    request: { action: 'merge_trees', review_task_id: uuid('task-merge'), rationale: 'Same trunk photographed twice; tag-free cluster.', survivor_tree_code: 'LSUA-T-000002', retired_tree_code: 'LSUA-T-000010' },
    response: { review_task_id: uuid('task-merge'), task_status: 'resolved', audit_event_id: uuid('audit-3'), tree_code: 'LSUA-T-000002', lifecycle_status: 'active' }
  },
  'leaderboard.campus': {
    description: 'Semester leaderboard by invented handles.',
    request: { season_code: '2027SP', scope: 'campus', limit: 10 },
    response: {
      season_code: '2027SP', generated_at: '2027-02-01T00:00:00Z', rule_version: 'xp-draft-0',
      entries: [
        { rank: 1, handle: 'mossy_owl', points: 40, verified_trees: 3 },
        { rank: 2, handle: 'cypress-kid', points: 25, verified_trees: 2 },
        { rank: 3, handle: 'bark_reader', points: 10, verified_trees: 1 }
      ]
    }
  }
};

const write = (name, data) => writeFileSync(join(outDir, name), JSON.stringify(data, null, 2) + '\n');

write('_README.json', {
  synthetic: true,
  note: 'Synthetic development data only. Positions are offsets from an arbitrary origin, not surveyed trees. No real people.',
  origin: ORIGIN,
  generated_by: 'scripts/build-fixtures.js'
});
write('dev-boundary.geojson', boundary);
write('trees.seed.json', trees);
write('vocab-v1-draft.json', vocab);
for (const [name, ex] of Object.entries(examples)) write(`${name}.json`, { synthetic: true, ...ex });

console.log(`wrote ${Object.keys(examples).length + 4} fixture files to fixtures/synthetic/`);
