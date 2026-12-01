/**
 * One audio player for the whole Recordings page: only one recording plays at a time, and the
 * waveforms, the talker timeline and the transmission list all seek through it.
 *
 * Created per page (useRecPlayer) and torn down when the page closes. Starting a recording stops
 * live Listen, and starting Listen pauses the recording.
 */
import { ref, watch, onUnmounted } from 'vue';
import { listen, stopListening } from './listen';

export const audioUrl = (r) => `/api/recordings/${r.id}/audio`;

export function useRecPlayer({ onTime } = {}) {
  const player = new Audio();
  player.preload = 'none';
  const playingId = ref(null); // the recording loaded in the player
  const paused = ref(true);
  const pos = ref(0);
  const len = ref(0);
  const rate = ref(1);
  const error = ref('');

  player.addEventListener('timeupdate', () => {
    pos.value = player.currentTime;
    onTime?.(player);
  });
  player.addEventListener('durationchange', () => (len.value = Number.isFinite(player.duration) ? player.duration : len.value));
  player.addEventListener('play', () => {
    paused.value = false;
    error.value = '';
    player.playbackRate = rate.value;
    if (listen.on) stopListening();
  });
  player.addEventListener('pause', () => (paused.value = true));
  player.addEventListener('ended', () => (paused.value = true));
  player.addEventListener('error', () => {
    if (player.getAttribute('src')) error.value = 'This recording could not be played.';
  });
  watch(rate, (r) => (player.playbackRate = r));
  // Live Listen started (header button): pause the recording.
  watch(
    () => listen.on,
    (on) => on && !player.paused && player.pause()
  );
  onUnmounted(() => {
    player.pause();
    player.removeAttribute('src');
    player.load();
  });

  function choose(r) {
    if (playingId.value === r.id) return;
    playingId.value = r.id;
    pos.value = 0;
    len.value = r.durationSec || r.wave?.durationSec || 0;
    player.src = audioUrl(r);
  }
  const play = () =>
    player.play().then(
      () => (player.playbackRate = rate.value),
      (e) => e?.name !== 'AbortError' && (error.value = `Can't play: ${e.message}`)
    );
  function toggle(r) {
    if (playingId.value === r.id && !paused.value) return player.pause();
    choose(r);
    play();
  }
  /** Seek recording r to a fraction 0..1 of its length and play from there. */
  function seekFrac(r, frac) {
    choose(r);
    // currentTime only sticks once the metadata is in.
    const go = () => {
      player.currentTime = Math.min(1, Math.max(0, frac)) * (len.value || r.durationSec || 0);
      play();
    };
    if (player.readyState >= 1) return go();
    player.addEventListener('loadedmetadata', go, { once: true });
    player.load();
  }
  /** Seek recording r to `sec` seconds. */
  function seekTo(r, sec) {
    const total = (playingId.value === r.id && len.value) || r.durationSec || 0;
    if (total) seekFrac(r, sec / total);
  }
  /** Stop and unload (the recording was deleted). */
  function unload(id) {
    if (playingId.value !== id) return;
    player.pause();
    player.removeAttribute('src');
    player.load();
    playingId.value = null;
    pos.value = 0;
  }
  const progress = (r) => (playingId.value === r.id && len.value ? Math.min(1, pos.value / len.value) : 0);
  const isPlaying = (r) => playingId.value === r.id && !paused.value;

  return { player, playingId, paused, pos, len, rate, error, choose, play, toggle, seekFrac, seekTo, unload, progress, isPlaying };
}

/** m:ss, or h:mm:ss for an hour or more. */
export function clock(s) {
  s = Math.floor(s || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const x = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`;
}
