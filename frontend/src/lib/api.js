import { askOverlap } from './overlap-guard';

// The Scene page (the stream/TV picture) has no login. If a request there is ever refused with a 401,
// the browser must NOT pop its native sign-in box over the stream, so send no credentials from it: a
// refused request just fails quietly. The Scene's own data uses a key in the URL, not the login.
const sceneNoAuth = typeof location !== 'undefined' && location.pathname === '/scene';

async function request(method, url, body) {
  const res = await fetch(`/api${url}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    ...(sceneNoAuth ? { credentials: 'omit' } : {}),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  // A schedule that clashes with another: ask first, then send it again with the operator's OK.
  if (res.status === 409 && data?.overlap && /^\/schedules(\/|$)/.test(url) && body && !body.confirmOverlap) {
    if (await askOverlap(data.overlap, body.label)) return request(method, url, { ...body, confirmOverlap: true });
    const e = new Error('Not added: it would overlap another scheduled net.');
    e.status = 409;
    e.cancelled = true;
    throw e;
  }
  // Logged out (maybe in another tab): leave the dashboard for the logged-out page instead of erroring.
  if (res.status === 401 && data?.error === 'logged_out' && !sceneNoAuth && typeof location !== 'undefined') {
    location.assign('/');
  }
  if (!res.ok) {
    const e = new Error(data?.error || `${res.status} ${res.statusText}`);
    e.status = res.status;
    e.data = data && typeof data === 'object' ? data : null;
    throw e;
  }
  return data;
}

export const api = {
  get: (u) => request('GET', u),
  post: (u, b = {}) => request('POST', u, b),
  put: (u, b = {}) => request('PUT', u, b),
  del: (u) => request('DELETE', u),
};
