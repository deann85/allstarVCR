import { askOverlap } from './overlap-guard';

async function request(method, url, body) {
  const res = await fetch(`/api${url}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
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
