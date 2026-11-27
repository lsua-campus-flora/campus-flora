// Back up or restore the private 'photos' bucket. Server-side only (service key).
//   node scripts/backup/photos.mjs backup  <dir>   download every object + manifest.csv (key, bytes, sha256)
//   node scripts/backup/photos.mjs restore <dir>   upload every object under the same key (never overwrites)
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (the restore target's, for restore).
import { createClient } from '@supabase/supabase-js';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';

const [mode, dir] = process.argv.slice(2);
const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
if (!['backup', 'restore'].includes(mode) || !dir) throw new Error('usage: photos.mjs backup|restore <dir>');
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } }).storage.from('photos');
const sha = (buf) => createHash('sha256').update(buf).digest('hex');

async function listAll(prefix = '') {
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await sb.list(prefix, { limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } });
    if (error) throw error;
    for (const e of data) {
      const path = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.id === null) out.push(...(await listAll(path))); // folder
      else out.push(path);
    }
    if (data.length < 1000) return out;
  }
}

if (mode === 'backup') {
  const keys = await listAll();
  const rows = ['key,bytes,sha256'];
  for (const key of keys) {
    const { data, error } = await sb.download(key);
    if (error) throw new Error(`download ${key}: ${error.message}`);
    const buf = Buffer.from(await data.arrayBuffer());
    const file = join(dir, 'photos', key);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, buf);
    rows.push(`${key},${buf.length},${sha(buf)}`);
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'photo_manifest.csv'), rows.join('\n') + '\n');
  console.log(`backed up ${keys.length} photos`);
} else {
  const lines = readFileSync(join(dir, 'photo_manifest.csv'), 'utf8').trim().split('\n').slice(1);
  let uploaded = 0, skipped = 0;
  for (const line of lines) {
    const [key, , hash] = line.split(',');
    const file = join(dir, 'photos', key);
    if (!existsSync(file)) throw new Error(`missing file for ${key}`);
    const buf = readFileSync(file);
    if (sha(buf) !== hash) throw new Error(`checksum mismatch for ${key}`);
    const ext = key.split('.').pop();
    const type = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic' }[ext];
    const { error } = await sb.upload(key, buf, { contentType: type, upsert: false });
    if (error && /exists|Duplicate/i.test(error.message)) skipped += 1;
    else if (error) throw new Error(`upload ${key}: ${error.message}`);
    else uploaded += 1;
  }
  console.log(`restored ${uploaded} photos (${skipped} already present)`);
}
