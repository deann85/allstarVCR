import { reactive } from 'vue';

export const toasts = reactive([]);
let seq = 0;

export function toast(msg, kind = 'info', ms = 4000) {
  const id = ++seq;
  toasts.push({ id, msg, kind });
  setTimeout(() => {
    const i = toasts.findIndex((t) => t.id === id);
    if (i >= 0) toasts.splice(i, 1);
  }, ms);
}

/** Runs an async call, toasts success/warning/error, and returns the result (or undefined on error). */
export async function attempt(fn, okMsg) {
  try {
    const r = await fn();
    if (r?.warning) toast(r.warning, 'warn', 8000);
    else if (okMsg) toast(okMsg, 'ok');
    return r ?? true;
  } catch (e) {
    toast(e.message, e.cancelled ? 'info' : 'error', e.cancelled ? 4000 : 7000);
    return undefined;
  }
}
