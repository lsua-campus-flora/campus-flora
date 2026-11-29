// Diagnose identification for the latest observation(s): photo sizes and a timed direct
// Pl@ntNet call with the same photos. Server-side only (service key + Pl@ntNet key).
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, PLANTNET_API_KEY } = process.env;
// rows come from psql (node-pg cannot parse this project's pooler connection string)
const rows = JSON.parse(readFileSync(process.argv[2], 'utf8') || '[]') ?? [];
for (const r of rows) console.log(`${r.observation_code} ${r.subject_kind} ${r.created_at} ${r.organ} ${r.mime_type} ${(r.bytes / 1e6).toFixed(2)} MB ai_records=${r.ai_records}`);
const latest = rows.filter((r) => r.observation_code === rows[0]?.observation_code);
if (!latest.length) process.exit(0);
const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } }).storage.from('photos');
const organ = (o) => ({ leaf: 'leaf', flower: 'flower', fruit: 'fruit', bark: 'bark', trunk_at_1_37m: 'bark' }[o] ?? 'auto');
const form = new FormData();
for (const p of latest) {
  const t = Date.now(); const { data, error } = await sb.download(p.object_key);
  if (error) throw error;
  console.log(`download ${p.organ}: ${Date.now() - t} ms, ${(data.size/1e6).toFixed(2)} MB`);
  form.append('organs', organ(p.organ)); form.append('images', new File([data], 'p.jpg', { type: p.mime_type }));
}
const t0 = Date.now();
const res = await fetch(`https://my-api.plantnet.org/v2/identify/all?include-related-images=false&nb-results=5&lang=en&api-key=${encodeURIComponent(PLANTNET_API_KEY)}`, { method: 'POST', body: form, signal: AbortSignal.timeout(90000) }).catch((e) => ({ status: 'ERR ' + e.name + ' ' + e.message }));
console.log(`Pl@ntNet status ${res.status} after ${Date.now() - t0} ms`);
if (res.json) { const b = await res.json().catch(() => ({})); console.log(JSON.stringify({ version: b.version, remaining: b.remainingIdentificationRequests, top: (b.results ?? []).slice(0, 3).map((r) => [r.species?.scientificNameWithoutAuthor, r.score]), msg: b.message })); }

// Optional: retry the real path (Edge Function) as the observation's owner.
if (process.env.RETRY_AS_EMAIL && process.env.TEST_USER_PASSWORD && process.env.OBSERVATION_ID) {
  const user = createClient(SUPABASE_URL, process.env.SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: false } });
  const { error: sErr } = await user.auth.signInWithPassword({ email: process.env.RETRY_AS_EMAIL, password: process.env.TEST_USER_PASSWORD });
  if (sErr) throw sErr;
  const t1 = Date.now();
  const { data, error } = await user.functions.invoke('identify', { body: { observation_id: process.env.OBSERVATION_ID } });
  console.log(`identify via Edge Function after ${Date.now() - t1} ms:`, error ? JSON.stringify(await error.context?.json?.().catch(() => String(error))) : JSON.stringify({ status: data.status, version: data.ai_model_version, top: data.candidates.slice(0, 3).map((c) => [c.scientific_name, c.rank, c.score]) }));
}
