// Campus Flora development shell (W-A). Vanilla JS, no framework.
// Runs entirely against the in-memory mock of contract v1 with synthetic data.
// Security: all user and server text goes through textContent / DOM building,
// never innerHTML (lesson from Moss Hunt S-1).

import { createMockApi, mockPlantNetAdapter, ApiError } from '../../src/api/mock.js';
import { createDevAuth } from '../../src/auth/adapter.js';
import { createSupabaseApi, createSupabaseAuth } from '../../src/api/supabase-api.js';
import { dbhFromCircumference, clinometerHeight, cameraPitch, steadyPitch, rangeFlags, BREAST_HEIGHT_M } from '../../src/lib/measure.js';
const CAMERA_CONSTRAINTS = { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1440 } };
const STEADY_WINDOW_MS = 400; // readings before the tap; the tap itself jolts the phone
const MAX_SPREAD_DEG = 3;

const APP_VERSION = '0.1.0-dev';
const FIXTURES = '../fixtures/synthetic/'; // relative to web/index.html, works locally and on Pages
const VOCAB_URL = `${FIXTURES}vocab-v1-draft.json`;
const SYNTHETIC_FIX = { position: { lat: 31.24, lon: -92.44995 }, accuracy_m: 6 }; // beside the synthetic oak cluster

// ---------- tiny DOM helpers (textContent only) ----------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else if (k === 'style') el.style.cssText = v; // CSSOM, allowed under the strict CSP
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
const view = document.getElementById('view');
function render(...nodes) { view.replaceChildren(...nodes.flat().filter((n) => n != null && n !== false)); view.focus({ preventScroll: true }); window.scrollTo(0, 0); }
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), 3200);
}
const uuid = () => crypto.randomUUID();
async function sha256Hex(file) {
  const buf = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function seg(options, current, onPick, labelFn = (o) => o.replace(/_/g, ' ')) {
  return h('div', { class: 'seg', role: 'group' }, options.map((o) =>
    h('button', { type: 'button', 'aria-pressed': String(o === current), onclick: () => onPick(o) }, labelFn(o))));
}
let auth, session;
const photoUrls = new Map(); // upload_id -> local object URL (preview before/without upload)
const photoBlobs = new Map(); // upload_id -> Blob, uploaded to private storage on save
const userId = () => session?.app_user_id;
async function acall(fn) {
  try { return await fn(); } catch (e) {
    if (e instanceof ApiError) { toast(e.message); return null; }
    toast(`Error: ${e.message}`);
    console.error(e);
    return null;
  }
}
function call(fn) {
  try { return fn(); } catch (e) {
    if (e instanceof ApiError) { toast(e.message); return null; } // expected refusal, shown to the user
    toast(`Error: ${e.message}`);
    console.error(e);
    return null;
  }
}

// ---------- boot ----------
let api, vocab;
async function boot() {
  const [seedTrees, v, boundary] = await Promise.all([
    fetch(`${FIXTURES}trees.seed.json`).then((r) => r.json()),
    fetch(VOCAB_URL).then((r) => r.json()),
    fetch(`${FIXTURES}dev-boundary.geojson`).then((r) => r.json())
  ]);
  vocab = v;
  const cfg = await fetch('config.json').then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => go(b.dataset.route)));
  if (cfg.supabaseUrl && cfg.supabaseAnonKey && window.supabase && !location.search.includes('mock=1')) {
    // Cloud test database (synthetic accounts only).
    const client = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, { auth: { persistSession: true } });
    api = createSupabaseApi(client);
    auth = createSupabaseAuth(client);
    document.querySelector('.dev-banner').textContent = 'DEV · synthetic test accounts · cloud test database';
    document.querySelector('.dev-user').replaceChildren(
      h('span', { class: 'who', 'data-test': 'who', hidden: true }),
      h('button', { type: 'button', class: 'chip', 'data-test': 'sign-out', hidden: true, onclick: async () => { await auth.signOut(); session = null; showSignIn(); } }, 'Sign out'));
    session = await auth.getSession();
    window.__campusFlora = { api };
    updateAccountUi();
    return session ? go(location.hash.slice(1) || 'record') : showSignIn();
  }
  const users = [
    { id: 'u-student-1', role: 'student', handle: 'mossy_owl', leaderboard_visibility: 'campus' },
    { id: 'u-student-2', role: 'student', handle: 'cypress-kid', leaderboard_visibility: 'campus' },
    { id: 'u-reviewer', role: 'reviewer', handle: 'reviewer_1', leaderboard_visibility: 'hidden' }
  ];
  api = createMockApi({ seedTrees, vocab, boundary, users, newId: uuid, photoUrlFor: (id) => photoUrls.get(id) ?? null });
  // Synthetic sign-in only. A real LSUA sign-in replaces this adapter, nothing else.
  auth = createDevAuth({ users });
  const sel = document.getElementById('dev-user');
  session = await auth.signIn(sel.value);
  sel.addEventListener('change', async () => { session = await auth.signIn(sel.value); go(location.hash.slice(1) || 'record'); });
  window.__campusFlora = { api }; // dev/test hook only
  go(location.hash.slice(1) || 'record');
}

// Account controls appear only while someone is signed in.
function updateAccountUi() {
  const out = document.querySelector('[data-test="sign-out"]');
  const who = document.querySelector('[data-test="who"]');
  if (!out) return;
  out.hidden = !session;
  if (who) { who.hidden = !session; who.textContent = session?.email ? session.email.replace(/@.*/, '') : ''; }
}

function showSignIn() {
  updateAccountUi();
  const email = h('input', { type: 'email', autocomplete: 'username', placeholder: 'test account email', 'aria-label': 'Email' });
  const pw = h('input', { type: 'password', autocomplete: 'current-password', placeholder: 'password', 'aria-label': 'Password' });
  render(
    h('h2', {}, 'Sign in (test accounts)'),
    h('p', { class: 'muted' }, 'This development build uses synthetic test accounts only. Student sign-in is not enabled.'),
    h('div', { class: 'card stack' }, h('label', { class: 'field' }, 'Email', email), h('label', { class: 'field' }, 'Password', pw),
      h('button', { type: 'button', class: 'primary', 'data-test': 'sign-in', onclick: async () => {
        const s = await acall(() => auth.signIn({ email: email.value.trim(), password: pw.value }));
        if (s) { session = s; pw.value = ''; updateAccountUi(); go('record'); }
      } }, 'Sign in')));
}

const routes = { map: showMap, record: startRecord, review: showReview, ranks: showRanks, check: showPhoneCheck };
function go(route) {
  if (!routes[route]) route = 'record';
  if (api?.mode === 'supabase' && !session) return showSignIn();
  stopCamera();
  document.body.classList.remove('camera-mode');
  location.hash = route;
  document.querySelectorAll('.tab').forEach((b) => {
    if (b.dataset.route === route) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  routes[route]();
}

// ---------- Record flow: camera-first ----------
// Opening screen: Tree | Other plant. Either choice opens the camera at once.
// Tree camera carries the tree tools (DBH/circumference, height, crown,
// location). Other-plant camera carries only photography + identification.
// Measurement provenance is always visible: tape entries are the standard
// field method (still unreviewed); phone-tilt heights are experimental
// estimates. The camera never measures DBH.

const TREE_ORGANS = ['whole_tree', 'bark', 'leaf', 'flower', 'fruit', 'trunk_at_1_37m', 'symptom'];
const PLANT_ORGANS = ['whole_plant', 'leaf', 'flower', 'fruit'];
const label = (s) => (s === 'trunk_at_1_37m' ? 'trunk at 1.37 m' : s.replace(/_/g, ' '));

let draft;
let cam = { stream: null, watchId: null };

function stopCamera() {
  cam.stream?.getTracks().forEach((t) => t.stop());
  cam.stream = null;
  if (cam.watchId != null && navigator.geolocation) navigator.geolocation.clearWatch(cam.watchId);
  cam.watchId = null;
  window.removeEventListener('deviceorientation', onOrient);
}

function startRecord() {
  stopCamera();
  draft = {
    kind: null, fix: null, treePos: null, treePosMethod: 'same_as_observer', match: null, growthForm: 'single_stem',
    organ: null, photos: [], traits: {}, measurements: [], occurrence: { growth_habit: null }, origin: 'unknown',
    clino: { on: false, pitch: null, base: null, top: null, recent: [], spread: {} }
  };
  document.body.classList.remove('camera-mode');
  render(
    h('div', { class: 'start' },
      h('h2', {}, 'What are you photographing?'),
      h('button', { type: 'button', class: 'start-btn tree', 'data-kind': 'tree', onclick: () => openCamera('tree') },
        h('span', { class: 'big' }, 'Tree'), h('span', {}, 'Photos, ID, trunk, height, crown')),
      h('button', { type: 'button', class: 'start-btn plant', 'data-kind': 'plant_occurrence', onclick: () => openCamera('plant_occurrence') },
        h('span', { class: 'big' }, 'Other plant'), h('span', {}, 'Photos and identification')),
      h('p', { class: 'muted' }, 'Any tree can be recorded, saplings included. Shrubs, herbs, grasses, vines and ferns are "Other plant".'),
      h('button', { type: 'button', class: 'link', 'data-test': 'phone-check', onclick: () => go('check') }, 'Phone check: camera, GPS and tilt sensor')));
}

// ----- location (runs in the background while the camera is open) -----
function gpsQuality(acc) { return acc <= 8 ? 'good' : acc <= 20 ? 'fair' : 'poor'; }
function setFix(fix, source) {
  draft.fix = { ...fix, source };
  if (draft.treePosMethod !== 'map_adjusted') draft.treePos = { ...fix.position };
  updateChips();
}
function startLocation() {
  if (!navigator.geolocation) return;
  cam.watchId = navigator.geolocation.watchPosition(
    (p) => { if (draft.fix?.source !== 'synthetic') setFix({ position: { lat: p.coords.latitude, lon: p.coords.longitude }, accuracy_m: p.coords.accuracy }, 'gps'); },
    () => updateChips(), { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
}

// ----- the camera screen -----
let ui = {};
async function openCamera(kind) {
  document.getElementById('toast').classList.remove('show');
  draft.kind = kind;
  draft.organ = kind === 'tree' ? 'whole_tree' : 'whole_plant';
  document.body.classList.add('camera-mode');

  const video = h('video', { class: 'viewfinder', autoplay: true, playsinline: true, muted: true });
  const reticle = h('div', { class: 'reticle', hidden: true }, h('div', { class: 'cross' }), h('div', { class: 'angle', text: '—' }));
  const noCam = h('div', { class: 'nocam', hidden: true },
    h('p', {}, 'Camera unavailable here.'),
    h('button', { type: 'button', onclick: pickFile }, 'Choose a photo'));
  ui = {
    video, reticle, noCam,
    gps: h('button', { type: 'button', class: 'chip gps', onclick: openLocationSheet, 'aria-label': 'Your GPS position' }, h('span', { class: 'dot' }), h('span', { text: 'You: locating…' })),
    pin: h('button', { type: 'button', class: 'chip pin', onclick: openLocationSheet, 'data-test': 'pin-chip' }, 'Plant pin: —'),
    count: h('span', { class: 'chip', text: '0 photos' }),
    organs: h('div', { class: 'organs' }),
    thumbs: h('div', { class: 'thumbs strip' }),
    tools: kind === 'tree' ? h('div', { class: 'tools' },
      h('button', { type: 'button', class: 'tool', 'data-tool': 'dbh', onclick: openTrunkSheet }, 'Trunk'),
      h('button', { type: 'button', class: 'tool', 'data-tool': 'height', onclick: toggleClinometer }, 'Height'),
      h('button', { type: 'button', class: 'tool', 'data-tool': 'crown', onclick: openCrownSheet }, 'Crown'),
      h('button', { type: 'button', class: 'tool', 'data-tool': 'location', onclick: openLocationSheet }, 'Location')) : null,
    measures: h('div', { class: 'measures' }),
    sheet: h('div', { class: 'sheet', hidden: true }),
    shutter: h('button', { type: 'button', class: 'shutter', 'aria-label': 'Take photo', onclick: takePhoto }),
    save: h('button', { type: 'button', class: 'primary save', 'data-test': 'save', onclick: onSave }, 'Save & identify')
  };

  render(h('section', { class: 'camera', 'data-camera': kind },
    h('div', { class: 'stage' }, video, reticle, noCam,
      h('div', { class: 'top-row' },
        h('button', { type: 'button', class: 'chip', onclick: startRecord, 'aria-label': 'Close camera' }, '✕'),
        h('span', { class: 'chip kind' }, kind === 'tree' ? 'Tree' : 'Other plant'), ui.gps, ui.pin, ui.count),
      ui.measures),
    ui.organs, ui.tools,
    h('div', { class: 'bottom-row' }, ui.thumbs, ui.shutter, ui.save),
    h('div', { class: 'dev-row' },
      h('button', { type: 'button', 'data-test': 'synthetic-fix', onclick: () => { setFix(SYNTHETIC_FIX, 'synthetic'); toast('Synthetic test position set'); } }, 'Synthetic position'),
      h('button', { type: 'button', 'data-test': 'synthetic-photo', onclick: addSyntheticPhoto }, 'Synthetic photo')),
    ui.sheet));
  renderOrgans(); updateChips();
  startLocation();

  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('no camera API');
    cam.stream = await navigator.mediaDevices.getUserMedia({ video: CAMERA_CONSTRAINTS, audio: false });
    video.srcObject = cam.stream;
  } catch {
    video.hidden = true; noCam.hidden = false;
  }
}

// Review / correct the organ label of a photo already taken, or remove it, before saving.
function editPhoto(p) {
  const list = draft.kind === 'tree' ? TREE_ORGANS : PLANT_ORGANS;
  const chips = h('div', { class: 'organs' });
  const paint = () => chips.replaceChildren(...list.map((o) => h('button', { type: 'button', class: 'chip', 'aria-pressed': String(o === p.organ),
    onclick: () => { p.organ = o; paint(); updateChips(); } }, label(o))));
  paint();
  openSheet('What does this photo show?',
    h('img', { class: 'photo-preview', src: p.url, alt: 'Photo being labelled' }),
    h('div', { class: 'muted' }, 'Pl@ntNet uses this label. Pick the part that fills most of the photo.'),
    chips,
    h('div', { class: 'row' },
      h('button', { type: 'button', class: 'primary', 'data-test': 'photo-done', onclick: closeSheet }, 'Done'),
      h('button', { type: 'button', class: 'danger', 'data-test': 'photo-remove', onclick: () => {
        draft.photos = draft.photos.filter((x) => x !== p);
        URL.revokeObjectURL(p.url); photoUrls.delete(p.upload_id); photoBlobs.delete(p.upload_id);
        closeSheet(); updateChips();
      } }, 'Remove photo')));
}

function renderOrgans() {
  const list = draft.kind === 'tree' ? TREE_ORGANS : PLANT_ORGANS;
  ui.organs.replaceChildren(...list.map((o) => h('button', { type: 'button', class: 'chip', 'aria-pressed': String(o === draft.organ), onclick: () => { draft.organ = o; renderOrgans(); } }, label(o))));
}

function updateChips() {
  if (!ui.gps) return;
  const f = draft.fix;
  ui.gps.className = `chip gps ${f ? gpsQuality(f.accuracy_m) : ''}`;
  ui.gps.lastChild.textContent = f ? `You ±${Math.round(f.accuracy_m)} m${f.source === 'synthetic' ? ' (test)' : ''}` : 'You: locating…';
  ui.pin.textContent = !f ? 'Plant pin: —' : draft.treePosMethod === 'map_adjusted' ? 'Plant pin: placed ✓' : 'Plant pin: at you (tap to place)';
  ui.pin.classList.toggle('placed', draft.treePosMethod === 'map_adjusted');
  ui.count.textContent = `${draft.photos.length} photo${draft.photos.length === 1 ? '' : 's'}`;
  ui.thumbs.replaceChildren(...draft.photos.map((p, i) => h('button', { type: 'button', class: 'thumb', 'data-test': 'thumb', 'aria-label': `Photo ${i + 1}: ${label(p.organ)}. Tap to change label`, onclick: () => editPhoto(p) },
    h('img', { src: p.url, alt: '' }), h('span', { class: 'thumb-label' }, label(p.organ)))));
  ui.measures.replaceChildren(...draft.measurements.map((m) => h('div', { class: `mchip ${m.method === 'phone_clinometer_tangent' ? 'experimental' : 'standard'}` },
    `${label(m.variable)} ${m.value} ${m.unit_of_measure} · ${m.method === 'phone_clinometer_tangent' ? 'experimental estimate' : 'tape, standard method'}`)));
}

// ----- photos -----
async function addPhotoBlob(blob, mime) {
  const upload_id = uuid();
  const url = URL.createObjectURL(blob);
  photoUrls.set(upload_id, url);
  photoBlobs.set(upload_id, blob);
  draft.photos.push({ upload_id, organ: draft.organ, sha256: await sha256Hex(blob), mime_type: mime, url, blob });
  updateChips();
}
async function takePhoto() {
  const v = ui.video;
  if (!cam.stream || !v.videoWidth) return pickFile();
  const scale = Math.min(1, 1600 / Math.max(v.videoWidth, v.videoHeight)); // Moss Hunt-style downscale
  const c = document.createElement('canvas');
  c.width = Math.round(v.videoWidth * scale); c.height = Math.round(v.videoHeight * scale);
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
  ui.shutter.classList.add('flash'); setTimeout(() => ui.shutter.classList.remove('flash'), 150);
  await addPhotoBlob(blob, 'image/jpeg');
}
function pickFile() {
  const input = h('input', { type: 'file', accept: 'image/*', capture: 'environment', style: 'display:none' });
  input.addEventListener('change', async () => {
    const f = input.files[0];
    if (f && f.type.startsWith('image/')) await addPhotoBlob(f, ['image/png', 'image/webp', 'image/heic'].includes(f.type) ? f.type : 'image/jpeg');
    input.remove();
  });
  document.body.append(input); input.click();
}
async function addSyntheticPhoto() {
  const c = document.createElement('canvas'); c.width = 64; c.height = 64;
  const g = c.getContext('2d'); g.fillStyle = `hsl(${(draft.photos.length * 47) % 360} 40% 45%)`; g.fillRect(0, 0, 64, 64);
  g.fillStyle = '#fff'; g.fillText(String(draft.photos.length + 1), 28, 36);
  await addPhotoBlob(await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.8)), 'image/jpeg');
}

// ----- bottom sheets -----
function openSheet(title, ...body) {
  ui.sheet.replaceChildren(h('div', { class: 'sheet-head' }, h('h3', {}, title), h('button', { type: 'button', class: 'chip', onclick: closeSheet, 'aria-label': 'Close' }, '✕')), ...body);
  ui.sheet.hidden = false;
}
function closeSheet() {
  ui.sheet.hidden = true; ui.sheet.replaceChildren(); ui.sheet.classList.remove('compact');
  if (draft?.clino.on) { draft.clino.on = false; ui.reticle.hidden = true; window.removeEventListener('deviceorientation', onOrient); }
}
const num = (ph) => h('input', { type: 'number', inputmode: 'decimal', step: '0.1', min: '0', placeholder: ph });

function openTrunkSheet() {
  const mode = { v: 'tape_circumference' };
  const reading = num('cm');
  const stem = h('select', { 'aria-label': 'Stem' }, [1, 2, 3, 4, 5, 6].map((n) => h('option', { value: n }, `stem ${n}`)));
  const cond = h('select', { 'aria-label': 'Stem condition' }, vocab.vocabularies.stem_condition.map((c) => h('option', { value: c }, label(c))));
  const modeSeg = h('div');
  const drawSeg = () => modeSeg.replaceChildren(seg(['tape_circumference', 'diameter_tape'], mode.v, (x) => { mode.v = x; drawSeg(); }, (x) => (x === 'tape_circumference' ? 'circumference tape' : 'diameter tape')));
  drawSeg();
  openSheet('Trunk at 1.37 m (4.5 ft)',
    h('p', { class: 'muted' }, 'Wrap a tape around the trunk at 1.37 m. For a sapling shorter than 1.37 m, skip this and record height only.'),
    modeSeg, h('label', { class: 'field' }, 'Tape reading (cm)', reading),
    h('div', { class: 'row' }, cond, stem),
    h('button', { type: 'button', class: 'primary', 'data-test': 'add-trunk', onclick: () => {
      const raw = Number(reading.value);
      if (!(raw > 0)) return toast('Enter the tape reading in cm');
      const circ = mode.v === 'tape_circumference';
      const dbh = circ ? dbhFromCircumference(raw).value : raw;
      draft.measurements.push({
        variable: circ ? 'circumference' : 'dbh', value: raw, unit_of_measure: 'cm', method: circ ? 'tape_circumference' : 'diameter_tape',
        measurement_height_m: BREAST_HEIGHT_M, stem_condition: cond.value, stem_number: Number(stem.value),
        raw_inputs: { tape_type: circ ? 'circumference' : 'diameter', reading: raw }
      });
      if (cond.value !== 'single') draft.growthForm = cond.value === 'multistem' || cond.value === 'forked_below_bh' ? 'multistem' : draft.growthForm;
      const flags = rangeFlags({ dbhCm: dbh });
      toast(`DBH ${dbh} cm${flags.length ? ` · check: ${flags.join(', ')}` : ''}`);
      closeSheet(); updateChips();
    } }, 'Add'));
}

function openCrownSheet() {
  const ns = num('m'); const ew = num('m');
  const method = { v: 'taped' };
  const mSeg = h('div');
  const draw = () => mSeg.replaceChildren(seg(['taped', 'paced'], method.v, (x) => { method.v = x; draw(); }));
  draw();
  openSheet('Crown spread',
    h('p', { class: 'muted' }, 'Measure drip line to drip line along north–south, then east–west.'),
    h('label', { class: 'field' }, 'North–south (m)', ns), h('label', { class: 'field' }, 'East–west (m)', ew), mSeg,
    h('button', { type: 'button', class: 'primary', onclick: () => {
      const a = Number(ns.value), b = Number(ew.value);
      if (!(a > 0 && b > 0)) return toast('Enter both diameters');
      draft.measurements.push(
        { variable: 'crown_diameter_1', value: a, unit_of_measure: 'm', method: method.v, crown_axis_bearing_deg: 0, raw_inputs: { axis: 'N-S', reading: a } },
        { variable: 'crown_diameter_2', value: b, unit_of_measure: 'm', method: method.v, crown_axis_bearing_deg: 90, raw_inputs: { axis: 'E-W', reading: b } });
      closeSheet(); updateChips();
    } }, 'Add'));
}

function openLocationSheet() {
  if (!draft.fix) return toast('Waiting for a position');
  const mapEl = h('div', { id: 'pinmap' });
  openSheet('Place the plant pin', mapEl,
    h('ul', { class: 'legend' },
      h('li', {}, h('span', { class: 'sw you' }), `Blue circle: where your phone thinks YOU are (±${Math.round(draft.fix.accuracy_m)} m). Stored for science, never shown on public maps.`),
      h('li', {}, h('span', { class: 'sw pin' }), 'Pin: the PLANT. Drag it onto the trunk using the map and buildings around you. This is the position the inventory uses.')),
    h('button', { type: 'button', class: 'primary', onclick: closeSheet }, 'Done'));
  if (!window.L) return;
  const p = draft.treePos;
  const map = L.map(mapEl).setView([p.lat, p.lon], 19);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 20, attribution: '© OpenStreetMap contributors' }).addTo(map);
  L.circle([draft.fix.position.lat, draft.fix.position.lon], { radius: draft.fix.accuracy_m, weight: 1, color: '#1a5fd0', fillOpacity: 0.12 }).addTo(map);
  L.circleMarker([draft.fix.position.lat, draft.fix.position.lon], { radius: 5, color: '#1a5fd0', fillOpacity: 1 }).addTo(map);
  const marker = L.marker([p.lat, p.lon], { draggable: true }).addTo(map);
  marker.on('dragend', () => { const q = marker.getLatLng(); draft.treePos = { lat: +q.lat.toFixed(7), lon: +q.lng.toFixed(7) }; draft.treePosMethod = 'map_adjusted'; updateChips(); });
}

// ----- height: camera clinometer (experimental) -----
function onOrient(e) {
  const c = draft.clino;
  c.pitch = cameraPitch(e.beta, e.gamma);
  const now = performance.now();
  c.recent.push({ t: now, p: c.pitch });
  while (c.recent.length && now - c.recent[0].t > STEADY_WINDOW_MS) c.recent.shift();
  if (ui.reticle) ui.reticle.lastChild.textContent = draft.clino.pitch == null ? '—' : `${draft.clino.pitch.toFixed(1)}°`;
}
async function toggleClinometer() {
  const c = draft.clino;
  if (c.on) { closeSheet(); return; }
  try {
    if (typeof DeviceOrientationEvent?.requestPermission === 'function' && (await DeviceOrientationEvent.requestPermission()) !== 'granted') {
      toast('Motion access denied: enter height by hand');
    }
  } catch { /* not iOS */ }
  window.addEventListener('deviceorientation', onOrient);
  c.on = true; c.base = null; c.top = null; c.recent = []; c.spread = {}; ui.reticle.hidden = false;
  const baseline = num('m');
  const method = { v: 'taped' };
  const angles = h('div', { class: 'muted', text: 'Base: —  ·  Top: —' });
  const show = () => { angles.textContent = `Base: ${c.base ?? '—'}°  ·  Top: ${c.top ?? '—'}°`; };
  const grab = (which) => {
    const s = steadyPitch(c.recent.map((r) => r.p));
    if (!s) return toast(c.pitch == null ? 'No tilt reading on this device' : 'Hold the phone still for a moment, then tap again');
    if (s.spread_deg > MAX_SPREAD_DEG) return toast(`Phone moving (${s.spread_deg.toFixed(1)}°): brace it and tap again`);
    c[which] = +s.pitch.toFixed(1); c.spread[which] = s.spread_deg; show();
  };
  const manual = num('m');
  const mSeg = h('div');
  const draw = () => mSeg.replaceChildren(seg(['taped', 'paced'], method.v, (x) => { method.v = x; draw(); }));
  draw();
  openSheet('Height',
    h('div', { class: 'badge estimate' }, 'Experimental estimate: phone tilt is not yet calibrated or field-validated'),
    h('p', { class: 'muted' }, 'Aim the crosshair at the trunk base, tap Base; at the highest point, tap Top.'),
    h('div', { class: 'row' }, h('button', { type: 'button', onclick: () => grab('base') }, 'Base'), h('button', { type: 'button', onclick: () => grab('top') }, 'Top')), angles,
    h('label', { class: 'field' }, 'Horizontal distance to trunk (m)', baseline), mSeg,
    h('button', { type: 'button', class: 'primary', onclick: () => {
      const r = call(() => clinometerHeight({ angleTopDeg: c.top, angleBaseDeg: c.base, baselineM: Number(baseline.value), baselineMethod: method.v, angleSigmaDeg: 2, baselineSigmaM: method.v === 'paced' ? 0.5 : 0.1 }));
      if (!r) return;
      draft.measurements.push({ variable: 'total_height', value: r.value, unit_of_measure: 'm', method: r.method, raw_inputs: { ...r.raw_inputs, uncertainty_m: r.uncertainty, angle_sigma_source: 'assumed_default_not_calibrated', calibration_id: null, pitch_formula: 'asin(-cos(beta)cos(gamma))', steady_window_ms: STEADY_WINDOW_MS, angle_spread_deg: { ...c.spread } } });
      toast(`Height ≈ ${r.value} m (experimental; ±${r.uncertainty} m assumes 2° sensor error, not calibrated)`);
      closeSheet(); updateChips();
    } }, 'Save estimate'),
    h('h3', {}, 'Or enter a height measured another way'),
    h('label', { class: 'field' }, 'Height (m) by tape or instrument', manual),
    h('button', { type: 'button', onclick: () => {
      const v = Number(manual.value);
      if (!(v > 0)) return toast('Enter a height in m');
      draft.measurements.push({ variable: 'total_height', value: v, unit_of_measure: 'm', method: 'taped', raw_inputs: { reading: v } });
      closeSheet(); updateChips();
    } }, 'Add measured height'));
  ui.sheet.classList.add('compact');
}

// ----- save: recognition (tree) or habit (plant), then identify -----
function onSave() {
  if (!draft.photos.length) return toast('Take at least one photo');
  if (!draft.fix) return toast('Waiting for a position');
  if (draft.kind === 'tree') return recognitionSheet();
  const pick = (x) => { draft.occurrence.growth_habit = x; submit(); };
  openSheet('What kind of plant?', h('div', { class: 'seg big' }, vocab.vocabularies.growth_habit.map((x) => h('button', { type: 'button', onclick: () => pick(x) }, label(x)))),
    h('p', { class: 'muted' }, 'One tap. Identification comes next.'));
}

async function recognitionSheet() {
  const res = await acall(() => api.nearbyTrees(userId(), { position: draft.treePos, accuracy_m: draft.fix.accuracy_m }));
  if (!res) return;
  const shown = res.candidates.map((c) => c.tree_code);
  const choose = (choice, code) => { draft.match = { choice, candidates_shown: shown, ...(code ? { chosen_tree_code: code } : {}) }; submit(); };
  const acc = Math.round(draft.fix.accuracy_m);
  const spread = Math.round(res.search_radius_m);
  const own = draft.photos.find((p) => p.organ === 'whole_tree') ?? draft.photos[0];
  openSheet(res.candidates.length ? 'Is it one of these registered trees?' : 'No registered tree here',
    res.candidates.length ? h('div', { class: 'gps-warning', 'data-test': 'gps-warning' },
      h('strong', {}, `GPS can't tell these apart.`),
      ` Your phone is accurate to about ±${acc} m, so any tree within roughly ${spread} m could be the one in front of you. Match by photo, trunk shape, bark and neighbours, not by distance.`) : null,
    own ? h('div', { class: 'row your-photo' }, h('img', { src: own.url, alt: 'Your photo' }), h('span', { class: 'muted' }, 'Your photo')) : null,
    ...res.candidates.map((c) => h('div', { class: 'candidate', 'data-code': c.tree_code },
      c.thumbnail_url ? h('img', { class: 'cand-photo', src: c.thumbnail_url, alt: `Photo of ${c.tree_code}` }) : h('div', { class: 'cand-photo none' }, 'no photo yet'),
      h('div', { class: 'cand-text' }, h('div', { class: 'code' }, c.tree_code),
        h('div', {}, c.common_name ?? c.accepted_name ?? 'Unidentified', c.lifecycle_status === 'provisional' ? ' · provisional' : ''),
        h('div', { class: 'muted' }, `about ${Math.round(c.distance_m)} m from your pin (±${Math.round(c.combined_uncertainty_m)} m)`)),
      h('button', { type: 'button', onclick: () => choose('already_registered', c.tree_code) }, 'This one'))),
    h('div', { class: 'row' },
      h('button', { type: 'button', class: 'primary', 'data-test': 'different-tree', onclick: () => choose('different_tree') }, res.candidates.length ? 'A different tree' : 'Register new tree'),
      res.candidates.length ? h('button', { type: 'button', onclick: () => choose('not_sure') }, 'Not sure') : null),
    h('p', { class: 'muted' }, 'Trees are never merged automatically. "Not sure" goes to a reviewer.'));
}

async function submit() {
  const base = {
    subject_kind: draft.kind,
    client_submission_id: uuid(),
    device_captured_at: new Date().toISOString(),
    observer_position: draft.fix.position,
    observer_accuracy_m: Math.max(0.1, draft.fix.accuracy_m),
    position_source: draft.fix.source === 'gps' ? 'gps' : 'manual',
    tree_position: draft.treePos,
    tree_position_method: draft.treePosMethod,
    photos: draft.photos.slice(0, 8).map(({ upload_id, organ, sha256, mime_type }) => ({ upload_id, organ, sha256, mime_type })),
    vocab_version: vocab.version,
    device: { model: navigator.platform || 'unknown', os_version: 'n/a', app_version: APP_VERSION }
  };
  const req = draft.kind === 'tree'
    ? { ...base, match: draft.match, ...(draft.measurements.length ? { measurements: draft.measurements } : {}) }
    : { ...base, establishment_origin_claim: draft.origin, occurrence: { growth_habit: draft.occurrence.growth_habit } };
  if (ui.save) { ui.save.disabled = true; ui.save.textContent = 'Saving…'; }
  closeSheet();
  const res = await acall(() => api.submitObservation(userId(), req, photoBlobs));
  if (!res) { if (ui.save) { ui.save.disabled = false; ui.save.textContent = 'Save & identify'; } return; }
  let created = null;
  if (res.match_status === 'provisional_new') created = await acall(() => api.createTreeCandidate(userId(), { observation_id: res.observation_id, growth_form: draft.growthForm }));
  let identError = null;
  // All photos of this one plant go together in a single Pl@ntNet request (max 5),
  // diagnostic organs first so a leaf/bark/flower close-up is never crowded out.
  const ORGAN_PRIORITY = ['leaf', 'flower', 'fruit', 'bark', 'trunk_at_1_37m', 'whole_tree', 'whole_plant', 'crown'];
  const idPhotos = base.photos.filter((p) => ORGAN_PRIORITY.includes(p.organ))
    .sort((a, b) => ORGAN_PRIORITY.indexOf(a.organ) - ORGAN_PRIORITY.indexOf(b.organ)).slice(0, 5);
  const identify = async () => {
    let err = null;
    const r = await Promise.resolve().then(() => api.requestIdentification(userId(), { observation_id: res.observation_id, photo_upload_ids: idPhotos.map((p) => p.upload_id) }, mockPlantNetAdapter))
      .catch((e) => { err = e; return null; });
    if (r) r.basis_organs = idPhotos.map((p) => label(p.organ).toLowerCase());
    return { ident: r, identError: err ? (err instanceof ApiError ? err.message : 'Identification service unavailable') : null,
             retryable: !!err && !(err instanceof ApiError && ['rate_limited', 'not_found', 'invalid_input', 'forbidden'].includes(err.code)) };
  };
  // Show the saved record, its codes and measurements immediately; the AI card fills in when Pl@ntNet answers.
  const saved = draft.measurements.slice();
  stopCamera();
  document.body.classList.remove('camera-mode');
  showResult(res, created, null, null, null, saved, idPhotos.length > 0);
  const first = idPhotos.length ? await identify() : { ident: null, identError: 'no plant photos to identify', retryable: false };
  // only if the student is still looking at this result (not already recording the next plant)
  if (document.querySelector('[data-test="ai-pending"]')) showResult(res, created, first.ident, first.identError, first.retryable ? identify : null, saved);
}

function candidateLine(c, i) {
  return h('li', { class: 'candidate' },
    h('div', {}, h('i', {}, c.scientific_name), c.authorship && c.rank === 'species' ? ` ${c.authorship}` : '', c.rank === 'genus' ? ' (genus level)' : ''),
    h('div', { class: 'muted' }, [c.common_names?.[0], c.family].filter(Boolean).join(' · ') || c.rank),
    h('div', {}, `Pl@ntNet confidence score: ${c.score.toFixed(2)}`));
}

function showResult(res, created, ident, identError = null, retry = null, measurements = [], pending = false) {
  const lines = res.subject_kind === 'plant_occurrence'
    ? ['Plant sighting saved.', `Observation ${res.observation_code}`]
    : created
      ? [`New tree ${created.tree_code} saved as provisional.`, 'It becomes active, and the discovery counts, only after a reviewer confirms it.', `Observation ${res.observation_code}`]
      : res.match_status === 'linked_by_student' ? [`Observation added to ${res.tree_code}.`] : ['Saved. A reviewer will decide which tree this is.'];
  render(
    h('h2', {}, 'Saved'),
    h('div', { class: 'card stack', 'data-test': 'result' }, lines.map((l) => h('div', {}, l)),
      res.flags?.length ? h('div', { class: 'muted' }, `Flags for review: ${res.flags.join(', ')}`) : null),
    measurements.length ? h('div', { class: 'card stack', 'data-test': 'saved-measurements' }, h('strong', {}, 'Measurements saved'),
      h('ul', { class: 'mlist' }, measurements.map(measurementLine)),
      h('div', { class: 'muted' }, 'Measurements stay unvalidated until a reviewer checks them.')) : null,
    pending ? h('div', { class: 'card stack', 'data-test': 'ai-pending' }, h('div', {}, h('span', { class: 'badge ai' }, 'AI suggestion'), ' Identifying with Pl@ntNet…'),
      h('div', { class: 'muted' }, 'Your record is already saved. This usually takes a few seconds.'))
    : ident ? h('div', { class: 'card stack', 'data-test': 'ai-result' },
      h('div', {}, h('span', { class: 'badge ai' }, ident.label), ' ', h('strong', { 'data-test': 'ai-status' }, 'Status: UNVERIFIED')),
      h('div', { class: 'muted' }, `Pl@ntNet answered using ${ident.basis_organs?.length ?? 'your'} photo${ident.basis_organs?.length === 1 ? '' : 's'} of this plant${ident.basis_organs?.length ? ` (${ident.basis_organs.join(', ')})` : ''}. A response is not an identification: it becomes one only when a reviewer confirms it.`),
      ident.candidates.length ? h('ol', { class: 'candidates' }, ident.candidates.map(candidateLine))
        : h('div', {}, 'No match found. A sharp close-up of one leaf, plus bark or a flower, usually helps.'),
      ident.candidates.length && ident.candidates[0].score < 0.3 ? h('div', { class: 'muted' }, 'Low scores: the suggestion is uncertain.') : null,
      h('div', { class: 'muted' }, 'Scores are Pl@ntNet\'s own ranking (0–1), not the probability that a name is correct.'),
      h('div', { class: 'muted' }, ident.attribution))
      : h('div', { class: 'card stack', 'data-test': 'ai-result' }, h('div', {}, `No AI suggestion: ${identError ?? 'service unavailable'}. Your record is saved and a reviewer will identify it.`),
          retry ? h('button', { type: 'button', class: 'primary', 'data-test': 'ai-retry', onclick: async (e) => {
            e.target.disabled = true; e.target.textContent = 'Identifying…';
            const again = await retry();
            showResult(res, created, again.ident, again.identError, again.retryable ? retry : null, measurements);
          } }, 'Try identification again') : null),
    h('button', { type: 'button', class: 'primary', onclick: startRecord, style: 'margin-top:12px' }, 'Record another'));
}

const MEASURE_LABEL = { dbh: 'DBH', circumference: 'Circumference', total_height: 'Height', crown_diameter: 'Crown spread' };
const METHOD_LABEL = { diameter_tape: 'diameter tape', tape_circumference: 'tape around trunk', phone_clinometer_tangent: 'phone tilt',
  taped: 'tape/instrument', paced: 'paced', map_adjusted: 'map' };
function measurementLine(m) {
  const exp = m.method === 'phone_clinometer_tangent';
  const unc = m.uncertainty ?? m.raw_inputs?.uncertainty_m;
  return h('li', { class: exp ? 'experimental' : '' },
    h('strong', {}, `${MEASURE_LABEL[m.variable] ?? m.variable} ${exp ? '≈ ' : ''}${Number(m.value)} ${m.unit ?? m.unit_of_measure}`),
    unc ? ` ±${unc} ${m.unit ?? m.unit_of_measure}` : '',
    m.variable === 'circumference' ? ` → DBH ${(Number(m.value) / Math.PI).toFixed(1)} cm` : '',
    ` · ${METHOD_LABEL[m.method] ?? m.method}`,
    h('span', { class: 'muted' }, exp ? ' · experimental estimate' : ' · standard method'),
    m.flags?.length ? h('span', { class: 'warn' }, ` · check: ${m.flags.join(', ')}`) : null);
}

// ---------- Review (reviewer role) ----------
const QUICK_REASONS = {
  ok: ['Photos clearly show it', 'Checked in the field', 'Matches leaf, bark and form'],
  no: ['Photos insufficient', 'Wrong plant in photos', 'Duplicate of an existing tree', 'Test record']
};
const ACTION_LABEL = {
  confirm_new_tree: 'Confirm new tree', reject_observation: 'Reject record',
  verify_discovery: 'Verify discovery', reject_discovery: 'Reject discovery',
  accept_identification: 'Accept top suggestion', reject_identification: 'Reject AI suggestion'
};
const STEP_TITLE = { match: 'Is this a new tree?', identification: 'Which plant is it?', discovery: 'Count the discovery?' };

async function showReview() {
  render(h('p', { class: 'muted loading' }, 'Loading review queue…'));
  const tasks = (await acall(() => api.reviewQueue(userId()))) ?? [];
  // One card per observation, newest first; its tasks shown as numbered steps.
  const groups = new Map();
  for (const t of tasks) {
    const k = t.observation_code ?? t.id;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(t);
  }
  const all = [...groups.values()].map((ts) => ts.sort((a, b) => (a.step ?? 9) - (b.step ?? 9)));
  const real = all.filter((ts) => !ts[0].test_record);
  const tests = all.filter((ts) => ts[0].test_record);
  const act = async (t, req, why) => {
    req.rationale = why.value.trim();
    if (req.rationale.length < 3) { why.focus(); return toast('Pick or type a reason first'); }
    const r = await acall(() => api.reviewAction(userId(), req));
    if (r) { toast(`Done${r.points_awarded?.length ? ` · +${r.points_awarded[0].amount} XP to ${r.points_awarded[0].handle}` : ''}`); showReview(); }
  };
  const card = (ts) => {
    const o = ts[0];
    const own = ts.every((t) => t.own_submission);
    const why = h('textarea', { rows: 2, placeholder: 'Reason (required): tap a chip or type', 'aria-label': 'Reason for decision' });
    const chips = (list) => h('div', { class: 'seg' }, list.map((r) => h('button', { type: 'button', class: 'chip', onclick: () => { why.value = r; } }, r)));
    const photos = (o.photos?.length ? o.photos : (o.photo_keys ?? []).map((key) => ({ key }))).map((p, i) => ({ ...p, url: o.photo_urls?.[i] }));
    const when = o.submitted_at ? new Date(o.submitted_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
    return h('div', { class: 'card stack review-card', 'data-obs': o.observation_code ?? '' },
      h('div', {}, h('strong', {}, o.tree_code ?? (o.subject_kind === 'plant_occurrence' ? 'Plant sighting' : 'Tree')), ` · ${o.observation_code ?? ''}`,
        o.test_record ? h('span', { class: 'badge estimate' }, ' automated test ') : null),
      h('div', { class: 'muted' }, `by ${o.submitter ?? '?'}${when ? ` · ${when}` : ''}`),
      photos.length ? h('div', { class: 'thumbs review-photos' }, photos.map((p) => p.url
        ? h('a', { href: p.url, target: '_blank', rel: 'noopener', class: 'thumb', 'aria-label': `Open ${label(p.organ ?? 'photo')} photo full size` },
            h('img', { src: p.url, alt: '' }), p.organ ? h('span', { class: 'thumb-label' }, label(p.organ)) : null)
        : h('span', { class: 'thumb missing' }, 'no image'))) : h('div', { class: 'muted' }, 'No photos'),
      o.measurements?.length ? h('ul', { class: 'mlist' }, o.measurements.map(measurementLine)) : null,
      own ? h('div', { class: 'muted' }, 'Your own submission: another reviewer must decide.') : null,
      why, chips(QUICK_REASONS.ok), chips(QUICK_REASONS.no),
      ts.map((t, i) => h('div', { class: 'step stack', 'data-task': t.task_type },
        h('div', {}, h('strong', {}, `${i + 1}. ${STEP_TITLE[t.task_type] ?? t.reason}`)),
        t.task_type === 'identification' && t.ai_candidates ? h('div', { class: 'stack' },
          h('div', { class: 'muted' }, `${t.ai_service === 'plantnet' ? 'Pl@ntNet' : t.ai_service ?? 'AI'} suggestions (unverified${t.ai_model_version ? `, ${t.ai_model_version}` : ''}):`),
          t.ai_candidates.length ? h('ol', { class: 'candidates' }, t.ai_candidates.map((c) => h('li', { class: 'candidate' },
            h('div', {}, h('i', {}, c.scientific_name), c.rank === 'genus' ? ' (genus)' : '', ` · score ${Number(c.score).toFixed(2)}`, c.common_names?.[0] ? h('span', { class: 'muted' }, ` · ${c.common_names[0]}`) : null),
            h('button', { type: 'button', disabled: t.own_submission, 'data-test': 'choose-candidate',
              onclick: () => act(t, { action: 'set_identification', review_task_id: t.id, taxon: { scientific_name: c.scientific_name, rank: c.rank } }, why) }, 'Choose this')))) : h('div', {}, 'No candidates returned.'),
          (() => {
            const name = h('input', { type: 'text', placeholder: 'Or type a name (e.g. Magnolia grandiflora)', autocapitalize: 'off', spellcheck: 'false', 'aria-label': 'Scientific name' });
            const rank = h('select', { 'aria-label': 'Rank' }, ['species', 'genus', 'family'].map((r) => h('option', { value: r }, r)));
            return h('div', { class: 'row' }, name, rank, h('button', { type: 'button', disabled: t.own_submission, onclick: () => {
              if (name.value.trim().length < 2) return toast('Type a scientific name');
              act(t, { action: 'set_identification', review_task_id: t.id, taxon: { scientific_name: name.value.trim(), rank: rank.value } }, why);
            } }, 'Use typed name'));
          })()) : null,
        h('div', { class: 'row' }, ({
          match: t.reason === 'Confirm new tree' ? ['confirm_new_tree', 'reject_observation'] : ['reject_observation'],
          discovery: ['verify_discovery', 'reject_discovery'],
          identification: ['reject_identification']
        }[t.task_type] ?? []).map((a) => h('button', { type: 'button', class: a.startsWith('reject') ? 'danger' : 'primary', disabled: t.own_submission,
          onclick: () => act(t, { action: a, review_task_id: t.id, ...(a.endsWith('_identification') ? { identification_id: t.target_id } : {}) }, why) }, ACTION_LABEL[a] ?? a.replace(/_/g, ' '))))
      )));
  };
  render(
    h('h2', {}, `Review queue (${real.length} record${real.length === 1 ? '' : 's'})`),
    h('p', { class: 'muted' }, 'Newest first. Every decision needs a reason and is logged. Tap a photo to see it full size.'),
    real.length ? real.map(card) : h('p', {}, 'Nothing waiting for review.'),
    tests.length ? h('details', { class: 'card' }, h('summary', {}, `Automated test records (${tests.length})`), tests.map(card)) : null);
}

// ---------- Ranks ----------
async function showRanks() {
  const me = await acall(() => api.myProgress(userId()));
  const lb = await acall(() => api.leaderboard(userId(), { season_code: me?.season_code ?? '2027SP', scope: 'campus' }));
  if (!lb) return;
  const nick = h('input', { type: 'text', value: me?.handle ?? '', 'aria-label': 'Nickname', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
  render(
    me ? h('div', { class: 'card stack', 'data-test': 'my-progress' },
      h('div', { class: 'row' }, h('strong', {}, me.handle), h('span', { class: 'muted' }, `${me.points} XP · ${me.badges.length} badge(s)${me.pending_claims ? ` · ${me.pending_claims} claim(s) waiting for review` : ''}`)),
      me.badges.length ? h('div', { class: 'seg' }, me.badges.map((b) => h('span', { class: 'badge-pill' }, b.name))) : null,
      h('label', { class: 'field' }, 'Public nickname (no real names)', nick),
      h('button', { type: 'button', onclick: async () => { const r = await acall(() => api.setPlayerProfile(userId(), { handle: nick.value.trim() })); if (r) { toast(`Nickname set: ${r.handle}`); showRanks(); } } }, 'Save nickname')) : null,
    h('h2', {}, `Season ${lb.season_code} (synthetic)`),
    h('p', { class: 'muted' }, 'Official XP comes only from records a reviewer has verified. Duplicate claims are reversed.'),
    lb.entries.length
      ? h('table', { class: 'lb' }, h('thead', {}, h('tr', {}, h('th', {}, '#'), h('th', {}, 'Player'), h('th', {}, 'XP'))),
        h('tbody', {}, lb.entries.map((e) => h('tr', {}, h('td', {}, e.rank), h('td', {}, e.handle), h('td', {}, e.points)))))
      : h('div', { class: 'card muted' }, 'No verified points yet.'));
}

// ---------- Phone check (real-hardware test of camera, GPS, tilt) ----------
function showPhoneCheck() {
  const report = { user_agent: navigator.userAgent, secure_context: window.isSecureContext, at: new Date().toISOString() };
  const line = (k) => h('div', { 'data-k': k }, h('strong', {}, `${k}: `), h('span', { text: '—' }));
  const rows = { camera: line('Camera'), gps: line('GPS'), tilt: line('Tilt sensor'), orientation: line('Screen') };
  const set = (k, v) => { rows[k].lastChild.textContent = v; report[k] = v; };
  const samples = [];
  set('orientation', screen.orientation ? `${screen.orientation.type} (${screen.orientation.angle}°)` : 'unknown');
  const onTilt = (e) => {
    samples.push({ t: Math.round(performance.now()), beta: e.beta, gamma: e.gamma });
    const p = cameraPitch(e.beta, e.gamma);
    const recent = samples.slice(-60).map((x) => cameraPitch(x.beta, x.gamma));
    const st = steadyPitch(recent);
    set('tilt', `camera aim ${p == null ? '—' : p.toFixed(1) + '°'} (beta ${e.beta?.toFixed(1)}°, gamma ${e.gamma?.toFixed(1)}°) · last-second spread ${st ? st.spread_deg.toFixed(2) + '°' : '—'} · ${samples.length} readings`);
  };
  const testCamera = async () => {
    try {
      const st = await navigator.mediaDevices.getUserMedia({ video: CAMERA_CONSTRAINTS, audio: false });
      const s0 = st.getVideoTracks()[0].getSettings();
      set('camera', `OK ${s0.width}×${s0.height} ${s0.facingMode ?? ''}`.trim());
      st.getTracks().forEach((t) => t.stop());
    } catch (e) { set('camera', `FAILED: ${e.name}`); }
  };
  const testGps = () => {
    if (!navigator.geolocation) return set('gps', 'no geolocation API');
    set('gps', 'waiting…');
    navigator.geolocation.getCurrentPosition(
      (p) => set('gps', `±${Math.round(p.coords.accuracy)} m (lat/lon hidden here for privacy)`),
      (e) => set('gps', `FAILED: ${e.message}`), { enableHighAccuracy: true, timeout: 30000, maximumAge: 0 });
  };
  const testTilt = async () => {
    try {
      if (typeof DeviceOrientationEvent?.requestPermission === 'function') {
        const r = await DeviceOrientationEvent.requestPermission();
        if (r !== 'granted') return set('tilt', `permission ${r}`);
      }
      window.addEventListener('deviceorientation', onTilt);
      set('tilt', 'listening… tilt the phone');
    } catch (e) { set('tilt', `FAILED: ${e.message}`); }
  };
  const copy = async () => {
    window.removeEventListener('deviceorientation', onTilt);
    report.tilt_samples = samples.slice(-200);
    const text = JSON.stringify(report, null, 1);
    try { await navigator.clipboard.writeText(text); toast('Report copied — paste it into our chat'); } catch { toast('Copy failed; take a screenshot instead'); }
  };
  render(
    h('h2', {}, 'Phone check'),
    h('p', { class: 'muted' }, 'Tests what this phone allows. Nothing is uploaded. Precise coordinates are not shown or copied.'),
    h('div', { class: 'card stack' }, rows.camera, h('button', { type: 'button', onclick: testCamera }, 'Test camera'),
      rows.gps, h('button', { type: 'button', onclick: testGps }, 'Test GPS'),
      rows.tilt, h('button', { type: 'button', onclick: testTilt }, 'Test tilt sensor'), rows.orientation),
    h('div', { class: 'card stack' },
      h('strong', {}, 'Tilt reality check (2 minutes)'),
      h('ol', {},
        h('li', {}, 'Hold the phone upright against a door frame: pitch should read close to 0°.'),
        h('li', {}, 'Lay its long edge along a stair rail or a book propped at a known angle and note the reading.'),
        h('li', {}, 'Hold still for 5 seconds: watch how much the reading wanders.')),
      h('p', { class: 'muted' }, 'This shows whether the sensor works and how noisy it is. It is not a calibration; that needs a reference instrument (G2).')),
    h('button', { type: 'button', class: 'primary', onclick: copy }, 'Copy report for Claude'),
    h('button', { type: 'button', onclick: () => { window.removeEventListener('deviceorientation', onTilt); go('record'); }, style: 'margin-top:8px' }, 'Back'));
}

// ---------- Map ----------
async function showMap() {
  const el = h('div', { id: 'map' });
  render(h('h2', {}, 'Registered trees (synthetic)'), el, h('p', { class: 'muted' }, 'Circles show position uncertainty. Dashed = provisional. The map shows trees, never people.'));
  if (!window.L) return toast('Map library not loaded');
  const trees = (await acall(() => api.mapTrees(userId()))) ?? [];
  const map = L.map(el).setView([31.24, -92.45], 17);
  if (trees.length) map.fitBounds(trees.map((t) => [t.lat, t.lon]), { maxZoom: 19, padding: [30, 30] });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 20, attribution: '© OpenStreetMap contributors' }).addTo(map);
  for (const t of trees) {
    const c = L.circle([t.lat, t.lon], { radius: t.position_uncertainty_m, weight: 2, dashArray: t.lifecycle_status === 'provisional' ? '4 4' : null }).addTo(map);
    const label = document.createElement('div');
    label.append(h('strong', {}, t.tree_code), h('br'), t.accepted_name ?? 'Unidentified', t.size_class ? ` · ${t.size_class}` : '');
    c.bindPopup(label);
  }
}

boot().catch((e) => { render(h('div', { class: 'card' }, `Could not start: ${e.message}`)); console.error(e); });
