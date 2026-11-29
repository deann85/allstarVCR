/**
 * DVR-style "record" actions for Net Guide listings.
 *
 *  - live airing     -> record now (links in monitor mode first if not linked), stops at the net's end
 *  - upcoming airing -> one-time recording schedule for that airing; click again to cancel
 *  - series          -> weekly recording schedule (from the details drawer)
 *
 * If another schedule already tunes the net, the recording schedule is "recordOnly" (it never sends
 * its own connect, so the node doesn't announce "already connected" on the air).
 */
import { api } from './api';
import { live } from './live';
import { attempt, toast } from './toast';
import { spareNodes, linkedOn } from './node-actions';
import { ctParts, toMin, fromMin, dayIndex, fmtDate, netWhen } from './ct';

const endOf = (net) => fromMin(toMin(net.start) + net.duration);
const shortDate = (d) => fmtDate(d, { weekday: 'short', month: 'short', day: 'numeric' });

const forNet = (schedules, net) => schedules.filter((s) => s.enabled && s.netId === net.id);
const onceFor = (schedules, block) => forNet(schedules, block.net).filter((s) => s.oneTime && s.date === block.occDate);
const seriesFor = (schedules, net) => forNet(schedules, net).filter((s) => !s.oneTime);

/** 'recording' | 'once' | 'series' | null */
export function recordState(block, schedules, recordings) {
  const net = block.net;
  if (block.state === 'live' && recordings.some((r) => r.status === 'recording' && r.netId === net.id)) return 'recording';
  if (onceFor(schedules, block).some((s) => s.record)) return 'once';
  if (seriesFor(schedules, net).some((s) => s.record)) return 'series';
  return null;
}

export function recordTitle(block, state) {
  if (state === 'recording') return 'Recording now: click to stop';
  if (state === 'once') return `Recording ${shortDate(block.occDate)}: click to cancel`;
  if (state === 'series') return 'Recorded every week (change it in the drawer or Scheduler)';
  if (block.state === 'live') return 'Record now, until the net ends';
  if (block.state === 'past') return 'Already ended';
  return `Record this airing (${shortDate(block.occDate)})`;
}

async function recordNow(block) {
  const net = block.net;
  const now = ctParts();
  const nowAbs = dayIndex(now.date) * 1440 + now.h * 60 + now.mi;
  const endAbs = dayIndex(block.occDate) * 1440 + toMin(net.start) + net.duration;
  const maxMinutes = Math.min(720, Math.max(1, Math.ceil(endAbs - nowAbs) + 2));
  // link: the server records from the node that already has the net, or links one in monitor mode
  // first: a free recording node if this station has any (busy: it says so), else the main node.
  const wasLinked = linkedOn(net.node);
  const r = await attempt(
    () => api.post('/recordings/start', { label: `${net.name} · ${shortDate(block.occDate)}`, maxMinutes, netId: net.id, targetNode: net.node, link: true }),
    null
  );
  if (r) toast(`Recording ${net.name} until it ends${!wasLinked && r.node !== String(live.config?.localNode) ? ` (on recording node ${r.node})` : ''}`, 'ok');
  return r;
}

/**
 * Which local node a new recording schedule uses: with recording nodes, "any free recording node"
 * (so it can record while the main node is busy); without, the main node as before.
 */
const recordingNode = () => (spareNodes().length ? 'spare' : '');

/** The ● button on a listing. */
export async function toggleRecord(block, schedules, recordings) {
  const net = block.net;
  const state = recordState(block, schedules, recordings);

  if (state === 'recording') {
    const r = recordings.find((x) => x.status === 'recording' && x.netId === net.id);
    return attempt(() => api.post(`/recordings/${r.id}/stop`), 'Recording saved');
  }
  if (block.state === 'live') return recordNow(block);
  if (block.state === 'past') return;
  if (state === 'series') {
    toast('This net is recorded every week. Open it to change that.', 'info');
    return;
  }
  if (state === 'once') {
    const s = onceFor(schedules, block).find((x) => x.record);
    return s.fromRecordButton
      ? attempt(() => api.del(`/schedules/${s.id}`), 'Recording cancelled')
      : attempt(() => api.put(`/schedules/${s.id}`, { record: false }), 'Recording cancelled (Auto-Tune kept)');
  }

  // Upcoming, not yet recorded: turn on recording for an existing one-time Auto-Tune of this airing...
  const once = onceFor(schedules, block)[0];
  if (once) return attempt(() => api.put(`/schedules/${once.id}`, { record: true }), `Will record ${net.name} on ${shortDate(block.occDate)}`);
  // ...or add a schedule for it (record-only if a weekly Auto-Tune already connects to the net).
  const tunedWeekly = seriesFor(schedules, net).length > 0;
  return attempt(
    () =>
      api.post('/schedules', {
        label: net.name,
        node: net.node,
        mode: 'monitor',
        connect: net.start,
        disconnect: endOf(net),
        oneTime: true,
        date: block.occDate,
        days: [],
        enabled: true,
        netId: net.id,
        record: true,
        recordOnly: tunedWeekly,
        localNode: tunedWeekly ? '' : recordingNode(),
        fromRecordButton: true,
      }),
    `Will record ${net.name} on ${shortDate(block.occDate)}${tunedWeekly ? '' : spareNodes().length ? ' (on a free recording node)' : ' (connects in monitor mode)'}`
  );
}

/** "Record every week" in the details drawer. Toggles. */
export async function toggleSeries(net, schedules) {
  const series = seriesFor(schedules, net);
  const recording = series.find((s) => s.record);
  if (recording) {
    return recording.fromRecordButton
      ? attempt(() => api.del(`/schedules/${recording.id}`), 'Weekly recording cancelled')
      : attempt(() => api.put(`/schedules/${recording.id}`, { record: false }), 'Weekly recording off (Auto-Tune kept)');
  }
  if (series[0]) return attempt(() => api.put(`/schedules/${series[0].id}`, { record: true }), `Recording ${net.name} every ${netWhen(net)}`);
  return attempt(
    () =>
      api.post('/schedules', {
        label: net.name,
        node: net.node,
        mode: 'monitor',
        connect: net.start,
        disconnect: endOf(net),
        oneTime: false,
        days: net.days,
        enabled: true,
        netId: net.id,
        netLead: 0,
        record: true,
        localNode: recordingNode(),
        fromRecordButton: true,
      }),
    `Recording ${net.name} every ${netWhen(net)} (${spareNodes().length ? 'on a free recording node' : 'connects in monitor mode'})`
  );
}
