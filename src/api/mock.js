// In-memory mock of contract v1. Development and tests only.
//
// It mirrors the server rules the real PostgreSQL functions will enforce, so
// the frontend (W-A) and game rules (W-C) can be built before migration 001:
//   - the server issues Tree IDs; the client never does
//   - recognition never merges or links automatically
//   - plant occurrences carry no Tree ID, no recognition, no measurements
//   - AI results are always "AI suggestion" / proposed
//   - only a reviewer changes validation state; never on their own submission
//   - game state is written only as a consequence of a verified science record,
//     through a separate store; game code never writes science
//
// It is NOT the backend: no persistence, no auth, no RLS. Synthetic data only.

import { rankCandidates, NEARBY_ALGORITHM_VERSION, pointInPolygon } from '../lib/geo.js';

export class ApiError extends Error {
  constructor(code, message, field) {
    super(message);
    this.code = code;
    this.field = field;
  }
  toJSON() {
    return { error: { code: this.code, message: this.message, ...(this.field ? { field: this.field } : {}) } };
  }
}

const AI_DAILY_QUOTA = 500;
const XP_RULE_VERSION = 'xp-draft-0';
const XP = Object.freeze({ new_individual: 10, new_species: 15, identification: 2 });

let counter = 0;
const defaultIds = () => {
  counter += 1;
  const hex = counter.toString(16).padStart(12, '0');
  return `00000000-0000-4000-a000-${hex}`;
};

export const BADGES = Object.freeze([
  { code: 'first_tree', name: 'First tree', rule: (s) => s.new_individual >= 1 },
  { code: 'tree_tracker', name: 'Tree tracker (3 verified trees)', rule: (s) => s.new_individual >= 3 },
  { code: 'species_scout', name: 'Species scout', rule: (s) => s.new_species >= 1 }
]);
const HANDLE_RE = /^[A-Za-z0-9_-]{3,24}$/;

export function createMockApi({ seedTrees, vocab, boundary, users, now = () => new Date(), newId = defaultIds, validate = null, photoUrlFor = () => null, season = '2027SP' }) {
  // ---- science store (authoritative) ----
  const science = {
    trees: new Map(seedTrees.map((t) => [t.tree_code, structuredClone(t)])),
    observations: new Map(), // id -> record
    bySubmission: new Map(), // client_submission_id -> response
    identifications: new Map(),
    reviewTasks: new Map(),
    discoveries: new Map(),
    audit: [],
    seenPhotoHashes: new Set(),
    verifiedTaxa: new Set(seedTrees.filter((t) => t.lifecycle_status === 'active' && t.accepted_name).map((t) => t.accepted_name))
  };
  // ---- game store (reads science, never writes it) ----
  const game = { ledger: [], badges: [], profiles: new Map(users.map((u) => [u.id, { handle: u.handle, leaderboard_visibility: u.leaderboard_visibility ?? 'campus' }])) };
  let aiUsedToday = 0;
  let nextTreeNumber = Math.max(...seedTrees.map((t) => Number(t.tree_code.slice(-6)))) + 1;

  const userById = new Map(users.map((u) => [u.id, u]));
  const ts = () => now().toISOString();
  const boundaryPolygon = boundary.features[0].geometry.coordinates;

  const check = (fn, part, body) => {
    if (validate) validate(fn, part, body); // throws on contract violation
  };
  const requireUser = (userId) => {
    const u = userById.get(userId);
    if (!u) throw new ApiError('not_authenticated', 'Sign in required');
    return u;
  };
  const requireReviewer = (userId) => {
    const u = requireUser(userId);
    if (u.role !== 'reviewer' && u.role !== 'admin') throw new ApiError('forbidden', 'Reviewer role required');
    return u;
  };
  const audit = (action, row, actor, detail) => {
    const id = newId();
    science.audit.push({ id, action, row, actor, at: ts(), detail });
    return id;
  };
  const openTask = (task_type, target_id, reason, submitter_id) => {
    const id = newId();
    science.reviewTasks.set(id, { id, task_type, target_id, reason, submitter_id, status: 'open' });
    return id;
  };
  const pickTreePhoto = (photos) => (photos.find((p) => p.organ === 'whole_tree') ?? photos[0])?.upload_id;
  const vocabHas = (vocabulary, code) => (vocab.vocabularies[vocabulary] || []).includes(code);

  function nearbyTrees(userId, req) {
    requireUser(userId);
    check('nearby_trees', 'request', req);
    const ranked = rankCandidates(req.position, req.accuracy_m, [...science.trees.values()]);
    const res = {
      algorithm_version: NEARBY_ALGORITHM_VERSION,
      search_radius_m: ranked.reduce((m, r) => Math.max(m, r.combined_uncertainty_m), 0) || Math.max(8, req.accuracy_m),
      candidates: ranked.map((r, i) => ({
        tree_code: r.tree.tree_code,
        rank: i + 1,
        distance_m: Math.round(r.distance_m * 10) / 10,
        combined_uncertainty_m: r.combined_uncertainty_m,
        lifecycle_status: r.tree.lifecycle_status,
        growth_form: r.tree.growth_form,
        accepted_name: r.tree.accepted_name ?? null,
        accepted_rank: r.tree.accepted_rank ?? null,
        common_name: r.tree.common_name ?? null,
        thumbnail_url: photoUrlFor(r.tree.photo_upload_id) ?? null,
        thumbnail_key: null,
        score_components: { distance: Math.round(r.distanceScore * 1000) / 1000 }
      }))
    };
    check('nearby_trees', 'response', res);
    return res;
  }

  function submitObservation(userId, req) {
    const user = requireUser(userId);
    check('submit_observation', 'request', req);

    const replay = science.bySubmission.get(req.client_submission_id);
    if (replay) return { ...replay, replayed: true };

    if (req.vocab_version !== vocab.version) throw new ApiError('invalid_input', 'Unknown vocabulary version', 'vocab_version');
    const allowedTraits = req.subject_kind === 'tree' ? vocab.student_traits : vocab.occurrence_traits;
    for (const t of req.traits ?? []) {
      if (!allowedTraits.includes(t.trait)) throw new ApiError('invalid_input', `Trait ${t.trait} not allowed for ${req.subject_kind}`, 'traits');
      if (t.value_term && !vocabHas(t.trait, t.value_term)) throw new ApiError('invalid_input', `Unknown term ${t.value_term}`, 'traits');
      if (vocab.traits_requiring_photo.includes(t.trait) && !req.photos.some((p) => p.organ === 'symptom' || p.organ === 'fungal_structure' || p.organ === 'bark')) {
        throw new ApiError('invalid_input', `${t.trait} needs a close-up photo`, 'photos');
      }
    }

    const flags = [];
    if (req.photos.some((p) => science.seenPhotoHashes.has(p.sha256))) flags.push('image_reuse');
    if (!pointInPolygon(req.tree_position, boundaryPolygon)) flags.push('outside_boundary');
    if (req.observer_accuracy_m > 30) flags.push('low_accuracy');

    const id = newId();
    const record = { id, observer_id: user.id, subject_kind: req.subject_kind, server_received_at: ts(), request: structuredClone(req) };
    let match_status = null;
    let tree_code = null;
    let review_task_id = null;

    if (req.subject_kind === 'tree') {
      const { choice, chosen_tree_code } = req.match;
      if (choice === 'already_registered') {
        const t = science.trees.get(chosen_tree_code);
        if (!t || t.visibility === 'hidden' || ['merged', 'removed', 'archived'].includes(t.lifecycle_status)) {
          throw new ApiError('not_found', 'Chosen tree is not available', 'match.chosen_tree_code');
        }
        match_status = 'linked_by_student';
        tree_code = t.tree_code;
        t.photo_upload_id ??= pickTreePhoto(req.photos);
      } else if (choice === 'different_tree') {
        match_status = 'provisional_new';
      } else {
        match_status = 'needs_review';
        review_task_id = openTask('match', id, 'Student unsure which tree', user.id);
      }
      if (req.match.candidates_shown.length > 0 && choice === 'different_tree') {
        review_task_id = openTask('match', id, 'New tree claimed near registered trees', user.id);
      }
    } else {
      if (!vocabHas('growth_habit', req.occurrence.growth_habit)) throw new ApiError('invalid_input', 'Unknown growth habit', 'occurrence.growth_habit');
    }

    req.photos.forEach((p) => science.seenPhotoHashes.add(p.sha256));
    Object.assign(record, { match_status, tree_code });
    science.observations.set(id, record);
    audit('insert', `observation/${id}`, user.id, { subject_kind: req.subject_kind });

    const observation_code = `LSUA-O-${String(science.observations.size).padStart(6, '0')}`;
    record.observation_code = observation_code;
    const res = { subject_kind: req.subject_kind, observation_id: id, observation_code, server_received_at: record.server_received_at, match_status, tree_code, review_task_id, replayed: false };
    if (flags.length) res.flags = flags;
    science.bySubmission.set(req.client_submission_id, res);
    check('submit_observation', 'response', res);
    return res;
  }

  function createTreeCandidate(userId, req) {
    const user = requireUser(userId);
    check('create_tree_candidate', 'request', req);
    const obs = science.observations.get(req.observation_id);
    if (!obs || obs.observer_id !== user.id) throw new ApiError('not_found', 'Observation not found', 'observation_id');
    if (obs.subject_kind !== 'tree') throw new ApiError('conflict', 'Plant occurrences never become Tree records automatically');
    if (obs.match_status !== 'provisional_new' || obs.tree_code) throw new ApiError('conflict', 'Observation is not a new-tree claim');
    if (!vocabHas('growth_form', req.growth_form)) throw new ApiError('invalid_input', 'Unknown growth form', 'growth_form');

    const tree_code = `LSUA-T-${String(nextTreeNumber++).padStart(6, '0')}`;
    const tree = {
      tree_id: newId(), tree_code, position: obs.request.tree_position,
      position_uncertainty_m: obs.request.observer_accuracy_m, visibility: 'public', lifecycle_status: 'provisional',
      growth_form: req.growth_form, establishment_origin: 'unknown', accepted_name: null, accepted_rank: null, common_name: null,
      first_observation_id: obs.id, photo_upload_id: pickTreePhoto(obs.request.photos)
    };
    science.trees.set(tree_code, tree);
    obs.tree_code = tree_code;
    const discovery_event_id = newId();
    science.discoveries.set(discovery_event_id, { id: discovery_event_id, discovery_type: 'new_individual', tree_code, claimant_id: user.id, observation_id: obs.id, status: 'pending', server_received_at: obs.server_received_at });
    const review_task_id = openTask('match', obs.id, 'Confirm new tree', user.id);
    openTask('discovery', discovery_event_id, 'Verify first record of this tree', user.id);
    audit('insert', `tree/${tree_code}`, user.id, { lifecycle_status: 'provisional' });

    const res = { tree_code, lifecycle_status: 'provisional', review_task_id, discovery_claim: { discovery_event_id, discovery_type: 'new_individual', status: 'pending', server_received_at: obs.server_received_at } };
    check('create_tree_candidate', 'response', res);
    return res;
  }

  function requestIdentification(userId, req, adapter) {
    const user = requireUser(userId);
    check('request_identification', 'request', req);
    const obs = science.observations.get(req.observation_id);
    if (!obs || obs.observer_id !== user.id) throw new ApiError('not_found', 'Observation not found', 'observation_id');
    if (aiUsedToday >= AI_DAILY_QUOTA) throw new ApiError('quota_exceeded', 'Daily identification quota reached; try later');
    aiUsedToday += 1;
    const result = adapter(req); // mock or live adapter returns { ai_service, ai_model_version, candidates, attribution }
    const identification_id = newId();
    const res = {
      identification_id, label: 'AI suggestion', status: 'proposed', source_type: 'ai_service',
      ai_service: result.ai_service, ai_model_version: result.ai_model_version, candidates: result.candidates,
      quota_remaining_today: AI_DAILY_QUOTA - aiUsedToday, attribution: result.attribution
    };
    science.identifications.set(identification_id, { ...res, observation_id: obs.id });
    openTask('identification', identification_id, 'Verify AI suggestion', user.id);
    check('request_identification', 'response', res);
    return res;
  }

  function award(handleOwnerId, amount, reason, sourceId) {
    // Ledger is append-only; one award per (user, reason, source).
    if (game.ledger.some((e) => e.user_id === handleOwnerId && e.reason === reason && e.source_id === sourceId)) return null;
    const entry = { user_id: handleOwnerId, amount, reason, source_id: sourceId, rule_version: XP_RULE_VERSION, season, at: ts() };
    game.ledger.push(entry);
    evaluateBadges(handleOwnerId);
    return { handle: game.profiles.get(handleOwnerId).handle, amount, reason, rule_version: XP_RULE_VERSION };
  }

  function evaluateBadges(uid) {
    const counts = { new_individual: 0, new_species: 0 };
    for (const e of game.ledger) if (e.user_id === uid && e.season === season && counts[e.reason] != null) counts[e.reason] += Math.sign(e.amount);
    for (const b of BADGES) {
      if (b.rule(counts) && !game.badges.some((x) => x.user_id === uid && x.code === b.code)) game.badges.push({ user_id: uid, code: b.code, name: b.name, awarded_at: ts() });
    }
  }

  // Ledger reversal: never edits or deletes an entry; appends a negative one.
  function reverse(entry, why) {
    if (game.ledger.some((e) => e.reverses === entry)) return;
    game.ledger.push({ ...entry, amount: -entry.amount, reason: 'reversal', reverses: entry, note: why, at: ts() });
  }

  function reviewAction(userId, req) {
    const reviewer = requireReviewer(userId);
    check('review_action', 'request', req);
    const task = science.reviewTasks.get(req.review_task_id);
    if (!task || task.status === 'resolved') throw new ApiError('not_found', 'Open review task not found', 'review_task_id');
    if (task.submitter_id === reviewer.id) throw new ApiError('forbidden', 'Reviewers cannot resolve their own submissions');

    const res = { review_task_id: task.id, task_status: 'resolved' };
    const points = [];

    switch (req.action) {
      case 'confirm_new_tree': {
        const obs = science.observations.get(task.target_id);
        const tree = obs && science.trees.get(obs.tree_code);
        if (!tree || tree.lifecycle_status !== 'provisional') throw new ApiError('conflict', 'No provisional tree for this task');
        tree.lifecycle_status = 'active';
        Object.assign(res, { tree_code: tree.tree_code, lifecycle_status: 'active' });
        break;
      }
      case 'verify_discovery': {
        const disc = task.task_type === 'discovery' ? science.discoveries.get(task.target_id) : null;
        if (!disc || disc.status !== 'pending') throw new ApiError('conflict', 'No pending discovery for that tree');
        const tree = science.trees.get(disc.tree_code);
        if (tree.lifecycle_status !== 'active') throw new ApiError('conflict', 'Tree must be confirmed before its discovery is verified');
        if ([...science.discoveries.values()].some((d) => d !== disc && d.tree_code === disc.tree_code && d.status === 'verified')) {
          throw new ApiError('conflict', 'This tree already has a verified discovery');
        }
        if (disc.claimant_id === reviewer.id) throw new ApiError('forbidden', 'Reviewers cannot verify their own discoveries');
        disc.status = 'verified';
        const p = award(disc.claimant_id, XP.new_individual, 'new_individual', disc.id);
        if (p) points.push(p);
        res.tree_code = tree.tree_code;
        break;
      }
      case 'merge_trees': {
        const survivor = science.trees.get(req.survivor_tree_code);
        const retired = science.trees.get(req.retired_tree_code);
        if (!survivor || !retired || survivor === retired) throw new ApiError('invalid_input', 'Two different existing trees required');
        retired.lifecycle_status = 'merged';
        retired.merged_into = survivor.tree_code;
        // Two claims on what is now one tree: the earliest server receipt wins (D-22);
        // later claims are superseded and any XP they earned is reversed.
        const claims = [...science.discoveries.values()]
          .filter((d) => d.discovery_type === 'new_individual' && (d.tree_code === survivor.tree_code || d.tree_code === retired.tree_code) && d.status !== 'rejected')
          .sort((a, b) => a.server_received_at.localeCompare(b.server_received_at));
        for (const d of claims.slice(1)) {
          if (d.status === 'verified') {
            const e = game.ledger.find((x) => x.source_id === d.id && x.reason === 'new_individual');
            if (e) reverse(e, `duplicate of ${survivor.tree_code}`);
          }
          d.status = 'superseded';
        }
        Object.assign(res, { tree_code: survivor.tree_code, lifecycle_status: survivor.lifecycle_status });
        break;
      }
      case 'link_observation':
      case 'mark_duplicate': {
        const obs = science.observations.get(task.target_id);
        if (!obs || obs.subject_kind !== 'tree') throw new ApiError('conflict', 'Only tree observations can be linked');
        if (!science.trees.has(req.chosen_tree_code)) throw new ApiError('not_found', 'Tree not found', 'chosen_tree_code');
        obs.tree_code = req.chosen_tree_code;
        obs.match_status = 'linked_by_reviewer';
        res.tree_code = req.chosen_tree_code;
        break;
      }
      case 'accept_identification': {
        const ident = science.identifications.get(req.identification_id);
        if (!ident) throw new ApiError('not_found', 'Identification not found');
        // Accepting creates a reviewer identification; the AI record stays "proposed" forever.
        const obs = science.observations.get(ident.observation_id);
        obs.accepted_taxon = ident.candidates[0]?.scientific_name ?? null;
        if (obs.accepted_taxon && !science.verifiedTaxa.has(obs.accepted_taxon)) {
          science.verifiedTaxa.add(obs.accepted_taxon);
          const p = award(obs.observer_id, XP.new_species, 'new_species', obs.accepted_taxon);
          if (p) points.push(p);
        }
        break;
      }
      default:
        // Remaining actions are accepted and audited without further mock side effects.
        break;
    }
    task.status = 'resolved';
    res.audit_event_id = audit(req.action, `review_task/${task.id}`, reviewer.id, { rationale: req.rationale });
    if (points.length) res.points_awarded = points;
    check('review_action', 'response', res);
    return res;
  }

  function leaderboard(userId, req) {
    requireUser(userId);
    check('leaderboard', 'request', req);
    const totals = new Map();
    for (const e of game.ledger.filter((x) => x.season === req.season_code)) totals.set(e.user_id, (totals.get(e.user_id) ?? 0) + e.amount);
    const entries = [...totals.entries()]
      .filter(([uid]) => game.profiles.get(uid).leaderboard_visibility !== 'hidden')
      .sort((a, b) => b[1] - a[1])
      .slice(0, req.limit ?? 25)
      .filter(([, points]) => points > 0)
      .map(([uid, points], i) => ({ rank: i + 1, handle: game.profiles.get(uid).handle, points }));
    const res = { season_code: req.season_code, generated_at: ts(), rule_version: XP_RULE_VERSION, entries };
    check('leaderboard', 'response', res);
    return res;
  }

  // Students choose their public nickname; real names and emails never reach the game schema.
  function setPlayerProfile(userId, req) {
    const user = requireUser(userId);
    check('set_player_profile', 'request', req);
    if (!HANDLE_RE.test(req.handle)) throw new ApiError('invalid_input', 'Nickname: 3–24 letters, digits, _ or -', 'handle');
    const taken = [...game.profiles.entries()].some(([uid, p]) => uid !== user.id && p.handle.toLowerCase() === req.handle.toLowerCase());
    if (taken) throw new ApiError('conflict', 'That nickname is taken', 'handle');
    const p = game.profiles.get(user.id);
    p.handle = req.handle;
    if (req.leaderboard_visibility) p.leaderboard_visibility = req.leaderboard_visibility;
    audit('update', `player_profile/${user.id}`, user.id, { handle: p.handle });
    const res = { handle: p.handle, leaderboard_visibility: p.leaderboard_visibility };
    check('set_player_profile', 'response', res);
    return res;
  }

  function myProgress(userId) {
    const user = requireUser(userId);
    const mine = game.ledger.filter((e) => e.user_id === user.id && e.season === season);
    const res = {
      handle: game.profiles.get(user.id).handle,
      role: user.role,
      season_code: season,
      points: mine.reduce((s, e) => s + e.amount, 0),
      badges: game.badges.filter((b) => b.user_id === user.id).map(({ code, name, awarded_at }) => ({ code, name, awarded_at })),
      pending_claims: [...science.discoveries.values()].filter((d) => d.claimant_id === user.id && d.status === 'pending').length
    };
    check('my_progress', 'response', res);
    return res;
  }

  function mapTrees(userId) {
    requireUser(userId);
    return [...science.trees.values()]
      .filter((t) => t.visibility === 'public' && !['merged', 'removed', 'archived'].includes(t.lifecycle_status))
      .map((t) => ({ tree_code: t.tree_code, lat: t.position.lat, lon: t.position.lon, position_uncertainty_m: t.position_uncertainty_m,
        lifecycle_status: t.lifecycle_status, accepted_name: t.accepted_name ?? null, growth_form: t.growth_form }));
  }

  function reviewQueue(userId) {
    const rv = requireReviewer(userId);
    return [...science.reviewTasks.values()].filter((t) => t.status !== 'resolved').map((t) => {
      const obs = science.observations.get(t.target_id) ?? (science.discoveries.get(t.target_id) && science.observations.get(science.discoveries.get(t.target_id).observation_id))
        ?? (science.identifications.get(t.target_id) && science.observations.get(science.identifications.get(t.target_id).observation_id));
      const ident = science.identifications.get(t.target_id);
      const photos = obs?.request.photos ?? [];
      return {
        id: t.id, task_type: t.task_type, reason: t.reason, target_id: t.target_id, own_submission: t.submitter_id === rv.id,
        step: { match: 1, identification: 2, discovery: 3 }[t.task_type] ?? 4,
        observation_code: obs?.observation_code ?? null, tree_code: obs?.tree_code ?? science.discoveries.get(t.target_id)?.tree_code ?? null,
        subject_kind: obs?.subject_kind ?? null, submitted_at: obs?.server_received_at ?? null,
        submitter: obs ? game.profiles.get(obs.observer_id)?.handle ?? 'unknown' : 'unknown',
        test_record: obs?.request.device?.app_version === 'live',
        photos: photos.map((p) => ({ key: p.upload_id, organ: p.organ })),
        photo_urls: photos.map((p) => photoUrlFor(p.upload_id) ?? null),
        measurements: (obs?.request.measurements ?? []).map((m) => ({ variable: m.variable, value: m.value, unit: m.unit_of_measure, method: m.method, flags: [], uncertainty: m.raw_inputs?.uncertainty_m ?? null })),
        ai_candidates: ident?.candidates ?? null, ai_service: ident?.ai_service ?? null, ai_model_version: ident?.ai_model_version ?? null
      };
    }).sort((a, b) => String(b.submitted_at).localeCompare(String(a.submitted_at)) || a.step - b.step);
  }

  function exportOccurrencesCsv() {
    // Darwin Core-style export of non-tree plant occurrences (D-30). Values are
    // neutralised against spreadsheet formula injection (lesson from S-3).
    const safe = (v) => {
      let s = v == null ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const header = ['occurrenceID', 'basisOfRecord', 'scientificName', 'eventDate', 'decimalLatitude', 'decimalLongitude', 'coordinateUncertaintyInMeters', 'identificationVerificationStatus'];
    const rows = [...science.observations.values()]
      .filter((o) => o.subject_kind === 'plant_occurrence')
      .map((o) => [o.id, 'HumanObservation', o.accepted_taxon ?? '', o.request.device_captured_at.slice(0, 10), o.request.tree_position.lat, o.request.tree_position.lon, o.request.observer_accuracy_m, o.accepted_taxon ? 'verified by reviewer' : 'unverified']);
    return [header, ...rows].map((r) => r.map(safe).join(',')).join('\n') + '\n';
  }

  return {
    mode: 'mock',
    nearbyTrees, submitObservation, createTreeCandidate, requestIdentification, reviewAction, leaderboard, setPlayerProfile, myProgress,
    mapTrees, reviewQueue, exportOccurrencesCsv,
    // read-only views for tests
    _science: science, _game: game
  };
}

/** Deterministic mock identification adapter (no network, invented scores). */
export function mockPlantNetAdapter() {
  return {
    ai_service: 'mock-plantnet',
    ai_model_version: 'mock-0',
    attribution: 'Identification suggestions: Pl@ntNet (mock in development)',
    candidates: [
      { scientific_name: 'Liquidambar styraciflua', authorship: 'L.', rank: 'species', family: 'Altingiaceae', genus: 'Liquidambar', score: 0.62 },
      { scientific_name: 'Acer rubrum', authorship: 'L.', rank: 'species', family: 'Sapindaceae', genus: 'Acer', score: 0.21 }
    ]
  };
}
