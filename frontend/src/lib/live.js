import { reactive } from 'vue';
import { setTimeZone } from './ct';

/**
 * Live state pushed from the server over /ws. `rev` counters bump whenever a
 * collection changes (in any browser tab), so views can simply watch them and reload.
 */
export const live = reactive({
  wsConnected: false,
  config: null,
  status: null,
  favStats: {},
  history: [],
  rev: { favorites: 0, schedules: 0, nets: 0, recordings: 0, settings: 0, nodes: 0, streams: 0, announcements: 0, announceSchedules: 0, dvSchedules: 0, tts: 0, backups: 0, pttProfiles: 0, uiPrefs: 0 },
  updateAvailable: false,
});

let retry = 1000;
let firstBuild = null; // build this tab loaded with; a different one after reconnecting means the server was updated

export function connectLive() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = () => {
    live.wsConnected = true;
    retry = 1000;
  };
  ws.onclose = () => {
    live.wsConnected = false;
    setTimeout(connectLive, retry);
    retry = Math.min(retry * 2, 15000);
  };
  ws.onmessage = (e) => {
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }
    const { type, data } = msg;
    if (type === 'hello') {
      const build = data.config?.build;
      if (build && build !== 'dev') {
        firstBuild ??= build;
        if (build !== firstBuild) live.updateAvailable = true;
      }
      setTimeZone(data.config?.timezone);
      live.config = data.config;
      live.status = data.status;
      live.favStats = data.favStats || {};
      live.history = data.history || [];
      for (const k of Object.keys(live.rev)) live.rev[k]++;
    } else if (type === 'status') live.status = data;
    else if (type === 'favstats') live.favStats = data;
    else if (type === 'history') live.history = data;
    else if (type === 'config') {
      setTimeZone(data?.timezone);
      live.config = data;
    }
    else if (type === 'changed' && data in live.rev) live.rev[data]++;
  };
}
