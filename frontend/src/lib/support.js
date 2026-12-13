import { reactive } from 'vue';
import { api } from './api';

/**
 * "Get remote help" state, shared by Settings -> Remote help and the banner shown on every page while
 * a session is open. Polled: every 3 s while the helper is working, 10 s while a session is open,
 * otherwise once a minute.
 */
export const support = reactive({ v: null });

let timer = null;
export async function loadSupport() {
  try {
    support.v = await api.get('/support');
  } catch {
    /* keep the last state */
  }
  clearTimeout(timer);
  timer = setTimeout(loadSupport, support.v?.busy ? 3000 : support.v?.active ? 10000 : 60000);
  return support.v;
}
export function setSupport(v) {
  support.v = v;
  clearTimeout(timer);
  timer = setTimeout(loadSupport, 1500);
}
