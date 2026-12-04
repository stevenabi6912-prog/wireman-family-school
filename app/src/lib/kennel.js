// The bridge to the kennel's own admin (wiremankennels.com). The kennel
// verifies this app's Firebase ID token itself: Layla becomes a kennel
// "student" (she can edit puppies and photos; anything that reaches a buyer or
// the ledger waits for a parent), Steven and Abi become owners. Nothing here
// holds a kennel password or key — the token IS the sign-in.
import { auth } from './firebase';

// Point VITE_KENNEL_SITE at http://localhost:3000 to work against the kennel
// dev server; production is the live site.
export const KENNEL_SITE = (import.meta.env.VITE_KENNEL_SITE || 'https://wiremankennels.com').replace(/\/$/, '');

export class KennelError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status; // 401 = the kennel rejected the token
  }
}

async function freshToken() {
  const user = auth.currentUser;
  if (!user) throw new KennelError('Not signed in', 401);
  return user.getIdToken();
}

// GET /api/school/summary — the whole kennel picture in one call: litter,
// puppies, today's tasks, inquiries, approvals, money and recent activity.
export async function fetchKennelSummary() {
  const token = await freshToken();
  let res;
  try {
    res = await fetch(`${KENNEL_SITE}/api/school/summary`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    });
  } catch (err) {
    throw new KennelError(err?.message || 'Could not reach the kennel', 0);
  }
  if (res.status === 401) throw new KennelError('The kennel did not accept your sign-in', 401);
  if (!res.ok) throw new KennelError(`The kennel answered ${res.status}`, res.status);
  const data = await res.json();
  if (!data?.ok) throw new KennelError(data?.error || 'The kennel sent an unexpected answer', res.status);
  return data;
}

// Absolute URL for a page/admin/href the summary hands back.
export function kennelUrl(href) {
  if (!href) return KENNEL_SITE;
  if (/^https?:\/\//i.test(href)) return href;
  return `${KENNEL_SITE}${href.startsWith('/') ? '' : '/'}${href}`;
}

// The `next` for one-click sign-in: a path under /admin on the kennel site,
// or null when the link is a public page that needs no session.
export function adminPathFor(href) {
  if (!href) return null;
  try {
    const u = new URL(kennelUrl(href));
    if (u.origin !== new URL(KENNEL_SITE).origin) return null;
    if (!u.pathname.startsWith('/admin')) return null;
    return `${u.pathname}${u.search}`;
  } catch {
    return null;
  }
}

// One-click sign-in: a real top-level form POST (not fetch) so the kennel's
// session cookie lands in the new tab.
//
// The tab is opened FIRST, synchronously inside the tap, and the form is aimed
// at it once the token is ready. Safari and iPads block a new tab that is
// opened after an `await`, which left Layla with nothing happening — and then
// at the kennel's password page when she went there by hand. If the browser
// refuses even the plain tab, the sign-in goes through in this tab instead.
export function openKennelAdmin(next) {
  const name = `kennel-${Date.now()}`;
  let win = null;
  try {
    win = window.open('', name);
    win?.document.write('<p style="font:18px system-ui;padding:2rem">🐾 Opening the kennel…</p>');
  } catch { /* fall through to same-tab */ }
  return freshToken().then((token) => {
    const form = document.createElement('form');
    form.method = 'POST';
    form.action = `${KENNEL_SITE}/admin/school`;
    form.target = win ? name : '_self';
    form.style.display = 'none';
    const add = (n, value) => {
      const input = document.createElement('input');
      input.type = 'hidden';
      input.name = n;
      input.value = value;
      form.appendChild(input);
    };
    add('token', token);
    if (next) add('next', next);
    document.body.appendChild(form);
    form.submit();
    setTimeout(() => form.remove(), 1000);
  }).catch((err) => {
    try { win?.close(); } catch { /* ignore */ }
    throw err;
  });
}

// Open any kennel link the right way: admin pages through the sign-in form,
// public pages as a plain new tab.
export function openKennelLink(href) {
  const next = adminPathFor(href);
  if (next) return openKennelAdmin(next);
  window.open(kennelUrl(href), '_blank', 'noopener');
  return undefined;
}
