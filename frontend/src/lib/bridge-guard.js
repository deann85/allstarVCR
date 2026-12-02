import { reactive } from 'vue';

/**
 * Net guard: the server refuses to link a node next to links that are already up (the new node's
 * audio would be heard on them, e.g. on a net in progress) until the operator chooses. `ask` shows
 * the BridgeGuard dialog and resolves to 'local' (local monitor only), 'anyway', or null (cancel).
 */
export const bridgeAsk = reactive({ info: null, message: '', resolve: null });

export function ask(info, message) {
  if (bridgeAsk.resolve) bridgeAsk.resolve(null);
  return new Promise((resolve) => Object.assign(bridgeAsk, { info, message, resolve }));
}

export function answer(choice) {
  const r = bridgeAsk.resolve;
  Object.assign(bridgeAsk, { info: null, message: '', resolve: null });
  if (r) r(choice);
}
