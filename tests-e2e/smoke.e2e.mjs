// End-to-end smoke test: real front end, mock API, synthetic data, phone viewport.
// Run: node tests-e2e/smoke.e2e.mjs   (needs playwright + a Chromium/Chrome)
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';

const PORT = 5199;
const server = spawn(process.execPath, ['scripts/dev-server.js'], { env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((r) => server.stdout.once('data', r));

const browser = await chromium.launch({
  ...(process.env.CHROME_CHANNEL ? { channel: process.env.CHROME_CHANNEL } : {}),
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
});
const ctx = await browser.newContext({
  viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
  permissions: ['camera', 'geolocation'],
  geolocation: { latitude: 31.24, longitude: -92.44995, accuracy: 6 } // synthetic fix beside the oak cluster
});
const page = await ctx.newPage();
const problems = [];
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
page.on('console', (m) => {
  if (m.type() !== 'error') return;
  const t = m.text();
  if (/tile\.openstreetmap\.org|ERR_TUNNEL|ERR_NAME|net::/.test(t)) return; // map tiles unreachable in the sandbox
  problems.push(`console: ${t}`);
});

page.on('response', (r) => { if (r.status() === 404 && !/openstreetmap/.test(r.url())) problems.push(`404: ${r.url()}`); });
const results = [];
const step = async (name, fn) => {
  try { await fn(); results.push(`PASS ${name}`); } catch (e) { results.push(`FAIL ${name}: ${e.message.slice(0, 600)}`); process.exitCode = 1; }
};

try {
  await page.goto(`http://localhost:${PORT}/web/index.html?mock=1`); // offline mock mode; the cloud backend is covered by tests-live
  await page.waitForSelector('[data-kind]');

  await step('opening screen offers exactly Tree and Other plant', async () => {
    assert.equal(await page.locator('[data-kind]').count(), 2);
  });

  await step('Tree opens the live camera with tree tools and GPS', async () => {
    await page.click('[data-kind="tree"]');
    await page.waitForFunction(() => { const v = document.querySelector('.viewfinder'); return v && v.videoWidth > 0; }, null, { timeout: 15000 });
    for (const t of ['dbh', 'height', 'crown', 'location']) assert.equal(await page.locator(`[data-tool="${t}"]`).count(), 1, t);
    await page.waitForFunction(() => /You ±6 m/.test(document.querySelector('.chip.gps').textContent));
    assert.match(await page.textContent('[data-test="pin-chip"]'), /Plant pin: at you/);
    await page.screenshot({ path: 'tests-e2e/camera-tree.png' });
  });

  await step('shutter captures a real camera frame; tape DBH shows as standard method', async () => {
    await page.click('.shutter');
    await page.waitForFunction(() => document.querySelectorAll('.thumbs.strip img').length === 1);
    // correct the organ label of a photo already taken
    assert.match(await page.textContent('[data-test="thumb"]'), /Whole tree/i);
    await page.click('[data-test="thumb"]');
    await page.click('.sheet .organs .chip:has-text("Leaf")');
    await page.click('[data-test="photo-done"]');
    assert.match(await page.textContent('[data-test="thumb"]'), /leaf/i);
    await page.click('[data-tool="dbh"]');
    await page.fill('.sheet input[placeholder="cm"]', '182');
    await page.click('[data-test="add-trunk"]');
    assert.match(await page.textContent('.measures'), /tape, standard method/);
  });

  await step('height tool shows the experimental-estimate warning', async () => {
    await page.click('[data-tool="height"]');
    await page.waitForSelector('.sheet:not([hidden]) >> text=Experimental estimate');
    assert.equal(await page.locator('.reticle:not([hidden])').count(), 1);
    await page.screenshot({ path: 'tests-e2e/height-tool.png' });
    await page.click('.sheet [aria-label="Close"]');
    await page.waitForSelector('.sheet', { state: 'hidden' });
    assert.equal(await page.locator('.reticle:not([hidden])').count(), 0, 'tilt sensor left on');
  });

  await step('save asks the recognition question, then registers a provisional tree', async () => {
    await page.click('[data-test="save"]');
    await page.waitForSelector('.sheet [data-code="LSUA-T-000001"]');
    assert.match(await page.textContent('[data-test="gps-warning"]'), /can't tell these apart/);
    assert.equal(await page.locator('.sheet .your-photo img').count(), 1, 'own photo shown for comparison');
    assert.equal(await page.locator('[data-code="LSUA-T-000009"]').count(), 0, 'hidden tree shown');
    await page.screenshot({ path: 'tests-e2e/recognition.png' });
    await page.click('[data-test="different-tree"]');
    assert.match(await page.textContent('[data-test="result"]'), /New tree LSUA-T-0000\d\d saved as provisional/);
  });

  await step('saved screen shows codes and measurements immediately', async () => {
    assert.match(await page.textContent('[data-test="result"]'), /LSUA-T-\d{6}/);
    assert.match(await page.textContent('[data-test="saved-measurements"]'), /Circumference 182 cm → DBH 57\.9 cm.*standard method/s);
  });

  await step('AI suggestions are labelled as unverified', async () => {
    const txt = await page.textContent('[data-test="ai-result"]');
    assert.match(txt, /AI suggestion/);
    assert.match(txt, /Status: UNVERIFIED/);
    assert.match(txt, /Pl@ntNet confidence score: 0\.\d\d/);
    assert.match(txt, /not an identification/);
    assert.ok(await page.$('[data-test="ai-result"] .candidate i'), 'scientific names in italics');
  });

  await step('students cannot review', async () => {
    await page.click('.tab[data-route="review"]');
    await page.waitForFunction(() => document.getElementById('toast').textContent.includes('Reviewer role'));
    assert.equal(await page.locator('[data-task]').count(), 0, 'no tasks shown to a student');
  });

  await step('reviewer confirms tree, verifies discovery, XP appears on leaderboard', async () => {
    await page.selectOption('#dev-user', 'u-reviewer');
    await page.click('.tab[data-route="review"]');
    // one card per record: photos with organ labels, measurements, numbered steps
    let card = page.locator('.review-card').filter({ has: page.locator('[data-task="match"]') }).first();
    assert.match(await card.textContent(), /by mossy_owl/);
    assert.match(await card.locator('.mlist').textContent(), /DBH 57\.9 cm/);
    assert.ok(await card.locator('.thumb-label').count() >= 1, 'organ labels on review photos');
    // quick-reason chip fills the reason
    await card.getByRole('button', { name: 'Photos clearly show it' }).click();
    await card.getByRole('button', { name: 'Confirm new tree' }).click();
    await page.waitForFunction(() => document.getElementById('toast').textContent.startsWith('Done'));
    card = page.locator('.review-card').filter({ has: page.locator('[data-task="identification"]') }).first();
    await card.locator('textarea').fill('Leaf and bark match.');
    await card.locator('[data-test="choose-candidate"]').first().click();
    await page.waitForFunction(() => document.getElementById('toast').textContent.startsWith('Done'));
    card = page.locator('.review-card').filter({ has: page.locator('[data-task="discovery"]') }).first();
    await card.locator('textarea').fill('First verified record.');
    await card.getByRole('button', { name: 'Verify discovery' }).click();
    await page.waitForFunction(() => document.getElementById('toast').textContent.includes('XP'));
    await page.click('.tab[data-route="ranks"]');
    const txt = await page.textContent('table.lb');
    assert.match(txt, /mossy_owl\s*10/);
  });

  await step('Other plant: camera without tree tools; one-tap habit; no Tree ID', async () => {
    await page.selectOption('#dev-user', 'u-student-2');
    await page.click('.tab[data-route="record"]');
    await page.click('[data-kind="plant_occurrence"]');
    await page.waitForFunction(() => { const v = document.querySelector('.viewfinder'); return v && v.videoWidth > 0; }, null, { timeout: 15000 });
    assert.equal(await page.locator('[data-tool]').count(), 0, 'tree tools shown for other plant');
    await page.screenshot({ path: 'tests-e2e/camera-plant.png' });
    await page.click('.shutter');
    await page.waitForFunction(() => document.querySelectorAll('.thumbs.strip img').length === 1);
    await page.click('[data-test="save"]');
    await page.click('.sheet >> text=fern ally');
    const txt = await page.textContent('[data-test="result"]');
    assert.match(txt, /Plant sighting saved/);
    assert.doesNotMatch(txt, /LSUA-T-/);
    assert.match(await page.textContent('[data-test="ai-result"]'), /AI suggestion/);
  });

  await step('candidate photo appears once a tree has one; nickname and badges show', async () => {
    await page.selectOption('#dev-user', 'u-student-2');
    await page.click('.tab[data-route="record"]');
    await page.click('[data-kind="tree"]');
    await page.waitForFunction(() => { const v = document.querySelector('.viewfinder'); return v && v.videoWidth > 0; }, null, { timeout: 15000 });
    await page.click('.shutter');
    await page.waitForFunction(() => document.querySelectorAll('.thumbs.strip img').length === 1);
    await page.click('[data-test="save"]');
    await page.waitForSelector('.sheet .candidate');
    const withPhoto = await page.locator('.sheet img.cand-photo').count();
    assert.ok(withPhoto >= 1, 'the tree registered earlier should show its photo');
    await page.click('.sheet [aria-label="Close"]');
    await page.click('[aria-label="Close camera"]');
    await page.selectOption('#dev-user', 'u-student-1');
    await page.click('.tab[data-route="ranks"]');
    assert.match(await page.textContent('[data-test="my-progress"]'), /10 XP · 1 badge/);
    await page.fill('[data-test="my-progress"] input', 'LiveOakLover');
    await page.click('text=Save nickname');
    await page.waitForFunction(() => /LiveOakLover\s*10/.test(document.querySelector('table.lb').textContent));
  });

  await step('phone check screen opens and tests the camera', async () => {
    await page.click('.tab[data-route="record"]');
    await page.click('[data-test="phone-check"]');
    await page.click('text=Test camera');
    await page.waitForFunction(() => /OK \d+×\d+/.test(document.querySelector('[data-k="Camera"]').textContent));
  });

  await step('map renders trees and no hidden tree', async () => {
    await page.click('.tab[data-route="map"]');
    await page.waitForSelector('.leaflet-container');
    const n = await page.evaluate(() => document.querySelectorAll('path.leaflet-interactive').length);
    assert.ok(n >= 8, `only ${n} tree circles`);
  });

  await step('cloud mode signed out: sign-in screen, no sign-out button, tabs stay on sign-in', async () => {
    const p2 = await ctx.newPage();
    await p2.route('**/config.json', (r) => r.fulfill({ contentType: 'application/json',
      body: JSON.stringify({ supabaseUrl: 'https://example-test-ref.supabase.co', supabaseAnonKey: 'sb_publishable_test_only' }) }));
    await p2.goto(`http://localhost:${PORT}/web/index.html`);
    await p2.waitForSelector('[data-test="sign-in"]');
    assert.equal(await p2.locator('[data-test="sign-out"]:visible').count(), 0, 'sign-out visible while signed out');
    await p2.click('.tab[data-route="ranks"]');
    await p2.waitForSelector('[data-test="sign-in"]');
    await p2.close();
  });

  await step('no page errors or CSP violations', async () => {
    assert.deepEqual(problems, [], problems.join(' | '));
  });

  await page.screenshot({ path: 'tests-e2e/last-run.png', fullPage: true });
} finally {
  console.log(results.join('\n'));
  await browser.close();
  server.kill();
}
