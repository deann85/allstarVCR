/**
 * The user guide (src/help/user-guide.md) is one Markdown file with two readers: the Help page in the
 * dashboard and the guide page on allstarvcr.com (tools/build-guide-page.mjs). Both read it through this
 * file, so the two stay in step. Plain ESM with no imports: the backend tests load it too.
 *
 * The Markdown it understands is the little the guide uses: # ## ### headings, paragraphs, "- " and
 * "1. " lists, | tables |, **bold** and `code`. Three comments steer it:
 *   <!-- web-only --> … <!-- /web-only -->   only on the website (the install steps)
 *   <!-- app-only --> … <!-- /app-only -->   only in the dashboard
 *   <!-- index: Term; Main, sub -->          extra index entries for the heading above
 *   <!-- index-only: … -->                   the same, and the heading itself stays out of the index
 */
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`(.+?)`/g, '<code>$1</code>');
const plain = (s) => String(s).replace(/\*\*|`/g, '');
export const slug = (s) => plain(s).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const cells = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

/** audience: 'app' (the Help page) or 'web' (allstarvcr.com). */
export function parseGuide(md, audience = 'app') {
  const guide = { title: '', intro: '', sections: [] };
  const other = audience === 'app' ? 'web-only' : 'app-only';
  let skipping = false;
  let cur = null; // the section being filled; null = the introduction
  let parent = null;
  let para = [];
  let list = null; // { tag, items }
  let table = null; // { head, rows }
  const html = [];
  const text = [];
  const flushBlock = () => {
    if (para.length) {
      html.push(`<p>${inline(para.join(' '))}</p>`);
      text.push(plain(para.join(' ')));
      para = [];
    }
    if (list) {
      html.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`);
      text.push(...list.items.map(plain));
      list = null;
    }
    if (table) {
      const head = table.head.map((c) => `<th>${inline(c)}</th>`).join('');
      const rows = table.rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('');
      html.push(`<div class="help-table"><table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`);
      text.push(...table.head.map(plain), ...table.rows.flat().map(plain));
      table = null;
    }
  };
  const flushSection = () => {
    flushBlock();
    if (cur) {
      cur.html = html.join('\n');
      cur.text = text.join(' ').toLowerCase();
    } else guide.intro = html.join('\n');
    html.length = 0;
    text.length = 0;
  };

  for (const raw of md.split(/\r?\n/)) {
    const line = raw.trimEnd();
    const mark = /^<!--\s*(\/?)(web-only|app-only)\s*-->$/.exec(line);
    if (mark) {
      if (mark[2] === other) skipping = !mark[1];
      continue;
    }
    if (skipping) continue;
    const idx = /^<!--\s*index(-only)?:\s*(.*?)\s*-->$/.exec(line);
    if (idx) {
      if (cur) {
        cur.terms.push(...idx[2].split(';').map((t) => t.trim()).filter(Boolean));
        if (idx[1]) cur.indexTitle = false;
      }
      continue;
    }
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1].length;
      const title = plain(h[2]);
      if (level === 1) {
        guide.title = title;
        continue;
      }
      flushSection();
      const own = slug(title);
      cur = { id: level === 3 && parent ? `${parent.id}--${own}` : own, title, level, parent: level === 3 && parent ? parent.id : null, terms: [], indexTitle: true, html: '', text: '' };
      if (level === 2) parent = cur;
      guide.sections.push(cur);
      continue;
    }
    if (!line.trim()) {
      flushBlock();
      continue;
    }
    const ul = /^- (.*)$/.exec(line);
    const ol = /^\d+\. (.*)$/.exec(line);
    if (ul || ol) {
      const tag = ul ? 'ul' : 'ol';
      if (!list || list.tag !== tag) {
        flushBlock();
        list = { tag, items: [] };
      }
      list.items.push((ul || ol)[1]);
      continue;
    }
    if (line.startsWith('|')) {
      if (!table) {
        flushBlock();
        table = { head: cells(line), rows: [] };
      } else if (!/^\|[\s|:-]+\|$/.test(line)) table.rows.push(cells(line));
      continue;
    }
    if (list || table) flushBlock();
    para.push(line.trim());
  }
  flushSection();
  // A chapter (##) with sections under it: its children, for the contents list.
  for (const s of guide.sections) if (s.level === 2) s.children = guide.sections.filter((c) => c.parent === s.id);
  return guide;
}

/** "Streaming (beta)" → "Streaming": the index lists the thing, not its label. */
const indexTitle = (t) => t.replace(/\s*\((beta|add-on)\)\s*$/i, '').replace(/^The\s+/i, '');

/**
 * The index, like the one at the back of a printed manual: every heading and every `index:` term, A to Z.
 * "Recording, right now" files "right now" under "Recording". Returns
 * [{ letter, entries: [{ term, id, subs: [{ sub, id }] }] }]; an entry with subs may have no id of its own.
 */
export function buildIndex(sections) {
  const byId = new Map(sections.map((s) => [s.id, s]));
  const entries = new Map();
  const add = (term, sub, id) => {
    const key = term.toLowerCase();
    if (!entries.has(key)) entries.set(key, { term, targets: [] });
    const e = entries.get(key);
    if (!e.targets.some((t) => t.id === id && t.sub === sub)) e.targets.push({ sub, id });
  };
  for (const s of sections) {
    if (s.indexTitle) add(indexTitle(s.title), '', s.id);
    for (const t of s.terms) {
      const comma = t.indexOf(', ');
      if (comma > 0) add(t.slice(0, comma), t.slice(comma + 2), s.id);
      else add(t, '', s.id);
    }
  }
  const sortKey = (s) => s.toLowerCase().replace(/^[^a-z0-9]+/, '');
  const cmp = (a, b) => sortKey(a).localeCompare(sortKey(b), 'en', { numeric: true });
  const list = [...entries.values()].map((e) => {
    const bare = e.targets.filter((t) => !t.sub);
    const subs = e.targets.filter((t) => t.sub);
    // The same word pointing at two sections: tell them apart by the section's name.
    if (bare.length > 1) {
      for (const t of bare) subs.push({ sub: byId.get(t.id)?.title || t.id, id: t.id });
      return { term: e.term, id: null, subs: subs.sort((a, b) => cmp(a.sub, b.sub)) };
    }
    return { term: e.term, id: bare[0]?.id || null, subs: subs.sort((a, b) => cmp(a.sub, b.sub)) };
  });
  list.sort((a, b) => cmp(a.term, b.term));
  const groups = [];
  for (const e of list) {
    const c = sortKey(e.term)[0] || '#';
    const letter = /[a-z]/.test(c) ? c.toUpperCase() : '0–9';
    if (!groups.length || groups[groups.length - 1].letter !== letter) groups.push({ letter, entries: [] });
    groups[groups.length - 1].entries.push(e);
  }
  return groups;
}

/** Sections whose title or text holds every word typed. Title matches first. */
export function searchGuide(sections, query) {
  const words = String(query || '').toLowerCase().split(/\s+/).filter((w) => w.length > 1);
  if (!words.length) return [];
  const hits = [];
  for (const s of sections) {
    const title = s.title.toLowerCase();
    const hay = `${title} ${s.terms.join(' ').toLowerCase()} ${s.text}`;
    if (!words.every((w) => hay.includes(w))) continue;
    hits.push({ section: s, rank: words.every((w) => title.includes(w)) ? 0 : words.every((w) => `${title} ${s.terms.join(' ').toLowerCase()}`.includes(w)) ? 1 : 2 });
  }
  return hits.sort((a, b) => a.rank - b.rank).map((h) => h.section);
}
