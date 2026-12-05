import { fromMin, toMin, addDays } from './ct';

/**
 * The schedule that tunes the node to a Net Guide net (the Net Guide's Auto-Tune button and the
 * Coverage view's Add button). `lead`: minutes early to connect; a negative start wraps to the day before.
 */
export function autoTuneBody(net, { mode = 'transceive', lead = 0, autoDisconnect = true, record = false, localNode = '', recurring = true, onceDate = '' } = {}) {
  let c = toMin(net.start) - lead;
  let shift = 0;
  if (c < 0) {
    c += 1440;
    shift = -1;
  }
  return {
    label: net.name,
    node: net.node,
    mode,
    connect: fromMin(c),
    disconnect: autoDisconnect ? fromMin(toMin(net.start) + net.duration) : '',
    enabled: true,
    netId: net.id,
    netLead: recurring ? lead : null,
    record,
    localNode,
    oneTime: !recurring,
    days: recurring ? net.days.map((d) => (d + 7 + shift) % 7) : [],
    date: recurring ? '' : addDays(onceDate, shift),
  };
}
