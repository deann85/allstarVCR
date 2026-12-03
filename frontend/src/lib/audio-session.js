/**
 * Phones treat a page that has the microphone open like a phone call: sound comes out of the
 * earpiece, quietly, instead of the loudspeaker. Some (iPhone Safari 16.4+) stay that way after the
 * microphone is closed unless told otherwise. This tells the browser when the microphone is in use
 * (the Audio Session API, where there is one) and switches back to media playback afterwards.
 *
 * Every getUserMedia user calls micOpened() before opening it and micClosed() once its tracks are
 * stopped (exactly once each).
 */
const session = typeof navigator !== 'undefined' ? navigator.audioSession : null;
let users = 0;

const setType = (t) => {
  try {
    if (session && session.type !== t) session.type = t;
  } catch {
    /* not supported here */
  }
};

export function micOpened() {
  users++;
  setType('play-and-record');
}

export function micClosed() {
  users = Math.max(0, users - 1);
  if (!users) setType('playback');
}

/** True while some part of the page has the microphone open (sound may go to a phone's earpiece). */
export const micInUse = () => users > 0;

/** Phones and tablets: a coarse pointer and no hover. */
export const isPhone = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse) and (hover: none)').matches;
