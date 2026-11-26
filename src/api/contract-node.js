// Contract v1 validator for Node (tests, CI, and later the server proxy).
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const schemaDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'contracts', 'v1', 'schemas');
export const FUNCTIONS = ['nearby_trees', 'submit_observation', 'create_tree_candidate', 'request_identification', 'review_action', 'leaderboard', 'set_player_profile', 'my_progress'];

export function loadContract() {
  const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, allowUnionTypes: true });
  addFormats(ajv);
  for (const f of readdirSync(schemaDir).filter((n) => n.endsWith('.schema.json'))) {
    ajv.addSchema(JSON.parse(readFileSync(join(schemaDir, f), 'utf8')), f);
  }
  const cache = new Map();
  const get = (fn, part) => {
    const key = `${fn}#${part}`;
    if (!cache.has(key)) {
      const v = ajv.getSchema(`${fn}.schema.json#/$defs/${part}`);
      if (!v) throw new Error(`No schema for ${key}`);
      cache.set(key, v);
    }
    return cache.get(key);
  };
  const isValid = (fn, part, body) => {
    const v = get(fn, part);
    return { ok: v(body), errors: v.errors ?? [] };
  };
  const validate = (fn, part, body) => {
    const { ok, errors } = isValid(fn, part, body);
    if (!ok) {
      const msg = errors.map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ');
      const err = new Error(`contract ${fn}.${part}: ${msg}`);
      err.code = 'invalid_input';
      throw err;
    }
  };
  return { isValid, validate };
}
