import { reactive } from 'vue';

/**
 * Overlap guard: the server refuses to save a schedule that would run on the main node at the same time
 * as another one (409 with `overlap`) until the operator says so. api.js asks through this, and resends
 * the save with confirmOverlap: true when the answer is yes.
 */
export const overlapAsk = reactive({ list: null, title: '', resolve: null });

export function askOverlap(list, title) {
  if (overlapAsk.resolve) overlapAsk.resolve(false);
  return new Promise((resolve) => Object.assign(overlapAsk, { list, title, resolve }));
}

export function answerOverlap(yes) {
  const r = overlapAsk.resolve;
  Object.assign(overlapAsk, { list: null, title: '', resolve: null });
  if (r) r(Boolean(yes));
}
