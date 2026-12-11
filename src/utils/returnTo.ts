// Remembers where a signed-out visitor was heading (e.g. a lesson link from
// an email) so sign-in can send them straight back there instead of to the
// dashboard. localStorage rather than sessionStorage: email-confirmation and
// some sign-in flows finish in a different tab.
const KEY = 'kfa_return_to';
const MAX_AGE_MS = 2 * 60 * 60 * 1000;
const ALLOWED = /^\/lesson\/[A-Za-z0-9-]+$/;

export function rememberReturnTo(path: string): void {
  if (!ALLOWED.test(path)) return;
  try { localStorage.setItem(KEY, JSON.stringify({ path, at: Date.now() })); } catch { /* storage blocked */ }
}

export function consumeReturnTo(): string | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    localStorage.removeItem(KEY);
    const { path, at } = JSON.parse(raw);
    return typeof path === 'string' && ALLOWED.test(path) && Date.now() - at < MAX_AGE_MS ? path : null;
  } catch {
    return null;
  }
}
