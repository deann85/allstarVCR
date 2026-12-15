/**
 * One place that decides who gets a Media Session action (play, pause, stop, hang up, mute...).
 * Listen uses them for the lock-screen controls on phones; a paired speakerphone PTT button
 * (lib/ptt-button.js) can take them over while Talk is on. Kept separate so neither module imports
 * the other.
 */
let hook = null;

/** fn(action) returns true when it used the action. Pass null to stop. */
export function setMediaHook(fn) {
  hook = fn;
}

/** Listen calls this first: true = the PTT button took it, don't play/pause. */
export function mediaHooked(action) {
  try {
    return Boolean(hook && hook(action));
  } catch {
    return false;
  }
}
