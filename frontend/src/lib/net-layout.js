/**
 * The "Web" view of the network map: places every node on rings around this station, for nodes with
 * no known location (private nodes, EchoLink) and for seeing the shape of the network.
 *
 *   ring 1: nodes linked directly to this station
 *   ring 2+: nodes behind them (a link a far node reports to us), each inside its parent's slice
 *   outer: nodes in the network with no known link, in a slice of their own
 *
 * A slice is as wide as the branch is big (square-rooted, so one busy hub doesn't squash the rest).
 * Many children of one node are packed in rows inside the slice.
 */

const TAU = Math.PI * 2;
const START = -Math.PI / 2; // straight up

/**
 * homes: [{ node }], nodes: [{ node }], edges: [{ a, b }], size: { w, h }
 * -> Map(node -> { x, y, depth }) with the homes in the middle.
 */
export function radialLayout({ homes, nodes, edges, size }) {
  const cx = size.w / 2;
  const cy = size.h / 2;
  const R = Math.max(120, Math.min(size.w, size.h) / 2 - 36);
  const pos = new Map();

  // Homes: one in the middle, several on a small circle.
  homes.forEach((h, i) => {
    const r = homes.length > 1 ? R * 0.07 : 0;
    const a = START + (i / Math.max(1, homes.length)) * TAU;
    pos.set(h.node, { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a), depth: 0 });
  });

  // Who hangs off whom: breadth first from the homes along the known links.
  const adj = new Map();
  const add = (a, b) => {
    if (!adj.has(a)) adj.set(a, []);
    adj.get(a).push(b);
  };
  for (const e of edges) {
    add(e.a, e.b);
    add(e.b, e.a);
  }
  for (const list of adj.values()) list.sort((p, q) => Number(p) - Number(q));
  const known = new Set(nodes.map((n) => n.node));
  const depth = new Map(homes.map((h) => [h.node, 0]));
  const kids = new Map();
  const queue = homes.map((h) => h.node);
  for (let i = 0; i < queue.length; i++) {
    const u = queue[i];
    for (const v of adj.get(u) || []) {
      if (depth.has(v) || !known.has(v)) continue;
      depth.set(v, depth.get(u) + 1);
      if (!kids.has(u)) kids.set(u, []);
      kids.get(u).push(v);
      queue.push(v);
    }
  }
  const lost = nodes.map((n) => n.node).filter((n) => !depth.has(n)).sort((a, b) => Number(a) - Number(b));

  const size1 = new Map(); // nodes in a branch, itself included
  const count = (n) => {
    if (size1.has(n)) return size1.get(n);
    let c = 1;
    for (const k of kids.get(n) || []) c += count(k);
    size1.set(n, c);
    return c;
  };
  const weight = (c) => 1 + Math.sqrt(c);
  const ring = (d) => R * [0, 0.3, 0.6, 0.82][Math.min(d, 3)] + Math.max(0, d - 3) * 14;
  const SPACING = 15;

  /** Lays out a group of leaves in rows inside the slice [a0, a1] starting at radius r0. */
  const cloud = (leaves, a0, a1, r0, d) => {
    const mid = (a0 + a1) / 2;
    const span = Math.max(a1 - a0, 0.12);
    let i = 0;
    let row = 0;
    while (i < leaves.length) {
      const r = r0 + row * SPACING * 0.95;
      const cap = Math.max(1, Math.floor((r * span) / SPACING));
      const take = Math.min(cap, leaves.length - i);
      const step = span / take;
      for (let j = 0; j < take; j++) {
        // odd rows are nudged half a step so neighbours don't line up in columns
        const a = mid - span / 2 + step * (j + 0.5) + (row % 2 && take > 1 ? step * 0.25 : 0);
        pos.set(leaves[i + j], { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a), depth: d });
      }
      i += take;
      row++;
    }
  };

  /** Places the children of `parent` inside the slice [a0, a1]; `d` is their depth. */
  const spread = (parent, a0, a1, d) => {
    const list = kids.get(parent) || [];
    if (!list.length) return;
    const branches = list.filter((k) => (kids.get(k) || []).length);
    const leaves = list.filter((k) => !(kids.get(k) || []).length);
    // One slice per branch, one for all the leaves together.
    const items = [...branches.map((k) => ({ k, w: weight(count(k)) })), ...(leaves.length ? [{ leaves, w: weight(leaves.length) }] : [])];
    const total = items.reduce((s, it) => s + it.w, 0);
    let a = a0;
    for (const it of items) {
      const b = a + ((a1 - a0) * it.w) / total;
      if (it.leaves) cloud(it.leaves, a, b, ring(d), d);
      else {
        const m = (a + b) / 2;
        const r = ring(d);
        pos.set(it.k, { x: cx + r * Math.cos(m), y: cy + r * Math.sin(m), depth: d });
        spread(it.k, a, b, d + 1);
      }
      a = b;
    }
  };

  // The homes' children share the whole circle, with a slice kept for nodes with no known link.
  const top = homes.flatMap((h) => kids.get(h.node) || []);
  const items = [...top.map((k) => ({ k, w: weight(count(k)) })), ...(lost.length ? [{ lost: true, w: weight(lost.length) }] : [])];
  const total = items.reduce((s, it) => s + it.w, 0) || 1;
  let a = START - Math.PI / Math.max(1, items.length); // centre the first slice on "up"
  for (const it of items) {
    const b = a + (TAU * it.w) / total;
    if (it.lost) cloud(lost, a, b, ring(3), 3);
    else {
      const m = (a + b) / 2;
      pos.set(it.k, { x: cx + ring(1) * Math.cos(m), y: cy + ring(1) * Math.sin(m), depth: 1 });
      spread(it.k, a, b, 2);
    }
    a = b;
  }
  return pos;
}
