import { ref, watch, onMounted, onUnmounted } from 'vue';
import { api } from './api';
import { live } from './live';

/** Shared loader for the recordings list, refreshed whenever the server reports a change. */
export function useRecordings() {
  const recordings = ref([]);
  const settings = ref({ keepDays: 0 });
  const storage = ref(null);
  const folderInfo = ref({}); // folder name -> { category, art }
  const now = ref(Date.now());
  let t;
  const load = async () => {
    try {
      const r = await api.get('/recordings');
      recordings.value = r.recordings;
      settings.value = r.settings;
      storage.value = r.storage || null;
      folderInfo.value = r.folders || {};
    } catch {
      /* keep last */
    }
  };
  onMounted(() => {
    load();
    t = setInterval(() => (now.value = Date.now()), 1000);
  });
  onUnmounted(() => clearInterval(t));
  watch(() => live.rev.recordings, load);
  return { recordings, settings, storage, folderInfo, now, load };
}

export const elapsed = (rec, now) => Math.max(0, Math.floor((now - Date.parse(rec.startedAt)) / 1000));

export function fmtBytes(n) {
  if (!n) return '—';
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(n < 10 * 1024 ** 3 ? 1 : 0)} GB`;
}

/** Stable color per node for talker segments. */
const PALETTE = ['bg-sky-400', 'bg-emerald-400', 'bg-amber-400', 'bg-violet-400', 'bg-pink-400', 'bg-cyan-400', 'bg-lime-400', 'bg-orange-400'];
export function nodeColor(node) {
  let h = 0;
  for (const c of String(node)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}
