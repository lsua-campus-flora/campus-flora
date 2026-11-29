// identify: send an observation's private photos to Pl@ntNet and record the answer as an
// unverified AI suggestion. The Pl@ntNet key and the server key stay here (Supabase secrets).
//   POST { observation_id, photo_upload_ids? }  with the signed-in user's Authorization header.
// Secrets: PLANTNET_API_KEY, CF_SERVICE_KEY (server key), CF_PUBLISHABLE_KEY; optional
// PLANTNET_PROJECT (default "all"), ALLOWED_ORIGINS (comma list).
import { createClient } from 'npm:@supabase/supabase-js@2.119.2';
import { plantnetOrgan, toCandidates } from './plantnet.js';

const URL_ = Deno.env.get('SUPABASE_URL')!;
const SERVICE = Deno.env.get('CF_SERVICE_KEY')!;
const PUBLISHABLE = Deno.env.get('CF_PUBLISHABLE_KEY')!;
const PLANTNET = Deno.env.get('PLANTNET_API_KEY')!;
const PROJECT = Deno.env.get('PLANTNET_PROJECT') ?? 'all';
const ORIGINS = (Deno.env.get('ALLOWED_ORIGINS') ?? 'https://lsua-campus-flora.github.io,http://localhost:8787').split(',');
const ATTRIBUTION = 'Identification suggestions: Pl@ntNet (my.plantnet.org)';

function cors(origin: string | null) {
  const allow = origin && ORIGINS.includes(origin) ? origin : ORIGINS[0];
  return { 'Access-Control-Allow-Origin': allow, 'Access-Control-Allow-Headers': 'authorization, content-type, apikey, x-client-info',
           'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Vary': 'Origin' };
}
const reply = (origin: string | null, status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors(origin), 'Content-Type': 'application/json' } });
const fail = (origin: string | null, status: number, code: string, message: string) => reply(origin, status, { error: { code, message } });

function dbError(e: { message?: string }) {
  const [code, message] = String(e?.message ?? '').split('|');
  const status = { not_found: 404, invalid_input: 400, rate_limited: 429, quota_exceeded: 429, not_authenticated: 401, forbidden: 403 }[code] ?? 500;
  return { status, code: message ? code : 'service_unavailable', message: message ?? 'Database error' };
}

Deno.serve(async (req) => {
  const origin = req.headers.get('Origin');
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors(origin) });
  if (req.method !== 'POST') return fail(origin, 405, 'invalid_input', 'POST only');
  const auth = req.headers.get('Authorization') ?? '';
  if (!auth.startsWith('Bearer ')) return fail(origin, 401, 'not_authenticated', 'Sign in required');

  let input: { observation_id?: string; photo_upload_ids?: string[] };
  try { input = await req.json(); } catch { return fail(origin, 400, 'invalid_input', 'JSON body required'); }

  // 1. As the student: ownership, photo membership, limits.
  const asUser = createClient(URL_, PUBLISHABLE, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
  const { data: user, error: uErr } = await asUser.auth.getUser(auth.slice(7));
  if (uErr || !user?.user) return fail(origin, 401, 'not_authenticated', 'Sign in required');
  const t = await asUser.rpc('ai_identification_targets', { req: { observation_id: input.observation_id, photo_upload_ids: input.photo_upload_ids ?? [] } });
  if (t.error) { const d = dbError(t.error); return fail(origin, d.status, d.code, d.message); }
  const target = t.data as { observation_id: string; actor_id: string; photos: { id: string; object_key: string; mime_type: string; organ: string }[] };

  // 2. As the server: fetch the private photos and ask Pl@ntNet.
  const server = createClient(URL_, SERVICE, { auth: { persistSession: false } });
  const form = new FormData();
  for (const p of target.photos) {
    const { data, error } = await server.storage.from('photos').download(p.object_key);
    if (error || !data) return fail(origin, 502, 'service_unavailable', 'Could not read a photo');
    form.append('organs', plantnetOrgan(p.organ));
    form.append('images', new File([data], p.object_key.split('/').pop()!, { type: p.mime_type }));
  }
  const pnUrl = `https://my-api.plantnet.org/v2/identify/${encodeURIComponent(PROJECT)}?include-related-images=false&no-reject=false&nb-results=10&lang=en&api-key=${encodeURIComponent(PLANTNET)}`;
  let pn: Response;
  const t0 = Date.now();
  const bytes = target.photos.length;
  try { pn = await fetch(pnUrl, { method: 'POST', body: form, signal: AbortSignal.timeout(45000) }); }
  catch (e) {
    const why = `${(e as Error)?.name ?? 'Error'}: ${String((e as Error)?.message ?? e).replaceAll(PLANTNET, '***').slice(0, 160)}`;
    console.error(`plantnet fetch failed after ${Date.now() - t0} ms, ${bytes} photos: ${why}`);
    return fail(origin, 504, 'service_unavailable', `Pl@ntNet did not answer (${why}); try again later`);
  }
  console.log(`plantnet ${pn.status} in ${Date.now() - t0} ms, ${bytes} photos`);
  if (pn.status === 429) return fail(origin, 429, 'quota_exceeded', 'Pl@ntNet daily quota reached; a reviewer will identify it');
  let body: Record<string, unknown> = {};
  if (pn.status === 404) body = { results: [] }; // "Species not found": record an empty suggestion
  else if (!pn.ok) return fail(origin, 502, 'service_unavailable', `Pl@ntNet error ${pn.status}`);
  else body = await pn.json();

  // 3. As the server: record the unverified suggestion (students cannot call this).
  const rec = await server.rpc('record_ai_identification_service', { req: {
    observation_id: target.observation_id, actor_id: target.actor_id, photo_ids: target.photos.map((p) => p.id),
    ai_service: 'plantnet', ai_model_version: `${PROJECT}:${String(body.version ?? 'unknown')}`,
    candidates: toCandidates(body)
  } });
  if (rec.error) { const d = dbError(rec.error); return fail(origin, d.status, d.code, d.message); }
  return reply(origin, 200, { ...rec.data, attribution: ATTRIBUTION });
});
