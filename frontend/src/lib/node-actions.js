import { api } from './api';
import { attempt, toast } from './toast';
import { ask } from './bridge-guard';
import { live } from './live';

// `localNode`: which of this station's nodes links (empty = the main node).
const on = (localNode) => (localNode && String(localNode) !== String(live.config?.localNode) ? ` on ${localNode}` : '');

const connectMsg = (node, mode, localNode) =>
  `${mode === 'localMonitor' ? 'Local monitoring' : mode === 'monitor' || on(localNode) ? 'Monitoring' : 'Connecting to'} ${node}${on(localNode)}`;

/** Connects, asking first (net guard) when the server says the new link would join links already up. */
async function connect(node, mode = 'transceive', localNode = '') {
  try {
    const r = await api.post('/node/connect', { node, mode, localNode });
    toast(connectMsg(node, mode, localNode), 'ok');
    return r;
  } catch (e) {
    if (e.status !== 409 || !e.data?.bridge) {
      toast(e.message, 'error', 7000);
      return undefined;
    }
    const choice = await ask(e.data.bridge, e.message);
    if (choice === 'local') {
      return attempt(() => api.post('/node/connect', { node, mode: 'localMonitor', localNode }), connectMsg(node, 'localMonitor', localNode));
    }
    if (choice === 'anyway') {
      return attempt(() => api.post('/node/connect', { node, mode, localNode, confirmBridge: true }), connectMsg(node, mode, localNode));
    }
    toast(`Not linked: ${node}`, 'info');
    return undefined;
  }
}

export const nodeActions = {
  connect,
  disconnect: (node, localNode = '') => attempt(() => api.post('/node/disconnect', { node, localNode }), `Disconnecting ${node}${on(localNode)}`),
  disconnectAll: (localNode = '') => attempt(() => api.post('/node/disconnect-all', { localNode }), `Disconnecting all links${on(localNode)}`),
};

/** This station's spare (recording) nodes, from the server config. */
export const spareNodes = () => (live.config?.nodes || []).filter((n) => !n.main);

/** Status of one local node (the main node's when `n` is empty). */
export const statusOf = (n) => (n ? live.status?.nodes?.[String(n)] : null) || (!n || String(n) === String(live.config?.localNode) ? live.status : null);

/** The local node that has `target` linked, or null. */
export function linkedOn(target) {
  target = String(target);
  const all = live.status?.nodes || (live.status ? { [live.config?.localNode]: live.status } : {});
  for (const [n, st] of Object.entries(all)) if ((st?.connections || []).some((c) => String(c.node) === target)) return n;
  return null;
}
