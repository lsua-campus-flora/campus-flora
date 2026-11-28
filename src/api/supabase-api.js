// Supabase implementation of contract v1 (same method names as the mock).
// All scientific rules run in the database functions; this adapter only uploads
// photos to the private bucket, calls the functions, and turns private photo keys
// into short-lived signed URLs for display.

import { ApiError } from './mock.js';

const SIGNED_URL_SECONDS = 600;

function toApiError(error) {
  const msg = error?.message ?? String(error);
  const [code, ...rest] = msg.split('|');
  if (rest.length) return new ApiError(code, rest.join('|'));
  if (/JWT|not authenticated|401/.test(msg)) return new ApiError('not_authenticated', 'Please sign in again');
  return new ApiError('service_unavailable', msg);
}

export function createSupabaseApi(client) {
  const rpc = async (fn, req) => {
    const { data, error } = await client.rpc(fn, req === undefined ? {} : { req });
    if (error) throw toApiError(error);
    return data;
  };
  const uid = async () => {
    const { data } = await client.auth.getSession();
    const id = data.session?.user?.id;
    if (!id) throw new ApiError('not_authenticated', 'Sign in required');
    return id;
  };
  const signed = async (keys) => {
    const list = keys.filter(Boolean);
    if (!list.length) return new Map();
    const { data, error } = await client.storage.from('photos').createSignedUrls(list, SIGNED_URL_SECONDS);
    if (error) return new Map();
    return new Map(data.filter((d) => d.signedUrl).map((d) => [d.path, d.signedUrl]));
  };

  return {
    mode: 'supabase',

    async nearbyTrees(_userId, req) {
      const res = await rpc('nearby_trees', req);
      const urls = await signed(res.candidates.map((c) => c.thumbnail_key));
      res.candidates.forEach((c) => { c.thumbnail_url = urls.get(c.thumbnail_key) ?? null; });
      return res;
    },

    // photos: [{ upload_id, organ, sha256, mime_type, blob }]
    async submitObservation(_userId, req, blobs = new Map()) {
      const me = await uid();
      for (const p of req.photos) {
        const blob = blobs.get(p.upload_id);
        if (!blob) throw new ApiError('invalid_input', 'Photo data missing');
        const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic' }[p.mime_type];
        const { error } = await client.storage.from('photos').upload(`${me}/${p.upload_id}.${ext}`, blob, { contentType: p.mime_type, upsert: false });
        // A retry after a dropped connection finds the object already there; that is fine.
        if (error && !/exists|Duplicate/i.test(error.message)) throw new ApiError('service_unavailable', `Photo upload failed: ${error.message}`);
      }
      return rpc('submit_observation', req);
    },

    createTreeCandidate: (_u, req) => rpc('create_tree_candidate', req),
    // Development: mock suggestions recorded server-side; Pl@ntNet proxy replaces this later.
    // Real Pl@ntNet through the 'identify' Edge Function (keys stay server-side).
    async requestIdentification(_u, req) {
      const { data, error } = await client.functions.invoke('identify', { body: req });
      if (!error) return data;
      let body = null;
      try { body = await error.context?.json?.(); } catch { /* not JSON */ }
      if (body?.error?.code) throw new ApiError(body.error.code, body.error.message);
      throw new ApiError('service_unavailable', 'Identification service unavailable; a reviewer will identify it');
    },
    reviewAction: (_u, req) => rpc('review_action', req),
    leaderboard: (_u, req) => rpc('leaderboard', req),
    setPlayerProfile: (_u, req) => rpc('set_player_profile', req),
    myProgress: () => rpc('my_progress', {}),
    mapTrees: async () => rpc('map_trees'),

    async reviewQueue() {
      const tasks = await rpc('review_queue');
      const urls = await signed(tasks.flatMap((t) => t.photo_keys ?? []));
      tasks.forEach((t) => { t.photo_urls = (t.photo_keys ?? []).map((k) => urls.get(k)).filter(Boolean); });
      return tasks;
    }
  };
}

// Sign-in for synthetic staging accounts (email + password set by the project owner).
// Real student sign-in (LSUA-approved) will be another adapter with the same shape.
export function createSupabaseAuth(client) {
  return {
    provider: 'supabase',
    async getSession() {
      const { data } = await client.auth.getSession();
      const s = data.session;
      return s ? { provider: 'supabase', auth_subject: s.user.id, app_user_id: s.user.id, email: s.user.email } : null;
    },
    async signIn({ email, password }) {
      const { data, error } = await client.auth.signInWithPassword({ email, password });
      if (error) throw new ApiError('not_authenticated', error.message);
      return { provider: 'supabase', auth_subject: data.user.id, app_user_id: data.user.id, email: data.user.email };
    },
    async signOut() { await client.auth.signOut(); },
    onChange(f) { const { data } = client.auth.onAuthStateChange((_e, s) => f(s)); return () => data.subscription.unsubscribe(); }
  };
}
