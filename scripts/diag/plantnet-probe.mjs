// Diagnose identification for the latest observation(s): photo sizes and a timed direct
// Pl@ntNet call with the same photos. Server-side only (service key + Pl@ntNet key).
import pg from 'pg';
import { createClient } from '@supabase/supabase-js';
const { DATABASE_URL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, PLANTNET_API_KEY } = process.env;
const db = new pg.Client({ connectionString: DATABASE_URL }); await db.connect();
const { rows } = await db.query(`
  select o.observation_code, o.subject_kind, o.created_at, p.id, p.object_key, p.organ, p.mime_type,
         (select coalesce((metadata->>'size')::bigint,0) from storage.objects s where s.bucket_id='photos' and s.name=p.object_key) as bytes,
         (select count(*) from science.identification i where i.observation_id=o.id and i.source_type='ai_service') as ai_records
    from science.observation o join science.photo p on p.observation_id=o.id
   where o.created_at > now() - interval '24 hours' order by o.created_at desc, p.created_at`);
for (const r of rows) console.log(`${r.observation_code} ${r.subject_kind} ${r.created_at.toISOString()} ${r.organ} ${r.mime_type} ${(r.bytes/1e6).toFixed(2)} MB ai_records=${r.ai_records}`);
await db.end();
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
