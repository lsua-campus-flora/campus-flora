// Authentication seam.
//
// The database and game never depend on HOW someone signed in. Every sign-in
// method resolves to { provider, auth_subject }, and the server maps that pair
// to one science.app_user row (role, private name/email) and one
// game.player_profile row (public nickname). Swapping the development adapter
// for an LSUA-approved method (SSO via SAML/OIDC, or an @lsua.edu email link)
// replaces only this file and the server's identity-mapping function; no table,
// contract or game rule changes.
//
// Interface every adapter implements:
//   provider:            string, e.g. 'dev-synthetic', 'lsua-sso', 'email-link'
//   getSession():        Promise<{ provider, auth_subject, app_user_id } | null>
//   signIn(hint?):       Promise<session>
//   signOut():           Promise<void>
//   onChange(callback):  unsubscribe function
//
// Rules:
//   - The client never sends a role; roles come from the server's app_user row.
//   - Names and emails are never sent to the game schema or shown publicly.
//   - Real student registration stays disabled until institutional approval;
//     the development adapter refuses to run outside a dev/staging build.

export function createDevAuth({ users, allowed = true }) {
  if (!allowed) throw new Error('Development sign-in is disabled in this build');
  let session = null;
  const listeners = new Set();
  const emit = () => listeners.forEach((f) => f(session));
  return {
    provider: 'dev-synthetic',
    async getSession() { return session; },
    async signIn(appUserId) {
      const u = users.find((x) => x.id === appUserId);
      if (!u) throw new Error('Unknown synthetic user');
      session = { provider: 'dev-synthetic', auth_subject: `synthetic:${u.id}`, app_user_id: u.id };
      emit();
      return session;
    },
    async signOut() { session = null; emit(); },
    onChange(f) { listeners.add(f); return () => listeners.delete(f); }
  };
}
