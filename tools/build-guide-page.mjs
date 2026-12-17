#!/usr/bin/env node
/**
 * Makes the user guide page for allstarvcr.com from the same file the dashboard's Help page shows
 * (frontend/src/help/user-guide.md), so the two never drift apart. The website copy keeps the install
 * steps; the dashboard leaves them out.
 *
 *   node tools/build-guide-page.mjs [out.html]        a whole page, ready to serve (default: guide.html)
 *   node tools/build-guide-page.mjs --fragment [out]  only what goes inside <main>, for a site with its
 *                                                     own header, footer and style sheet
 *
 * Needs nothing but Node. The page carries its own small style sheet (light and dark) and no scripts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGuide, buildIndex } from '../frontend/src/lib/guide.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const fragment = args.includes('--fragment');
const out = args.find((a) => !a.startsWith('--')) || 'guide.html';

const md = fs.readFileSync(path.join(root, 'frontend/src/help/user-guide.md'), 'utf8');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'backend/package.json'), 'utf8'));
const guide = parseGuide(md, 'web');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const chapters = guide.sections.filter((s) => s.level === 2);
const contents = chapters
  .map((c) => {
    const kids = c.children.length ? `<ul>${c.children.map((s) => `<li><a href="#${s.id}">${esc(s.title)}</a></li>`).join('')}</ul>` : '';
    return `<li><a href="#${c.id}">${esc(c.title)}</a>${kids}</li>`;
  })
  .join('\n');
const body = guide.sections
  .map((s) => (s.level === 2 ? `<h2 id="${s.id}">${esc(s.title)} <a class="top" href="#contents">↑ Contents</a></h2>` : `<h3 id="${s.id}">${esc(s.title)}</h3>`) + '\n' + s.html)
  .join('\n');
const index = buildIndex(guide.sections)
  .map((g) => {
    const items = g.entries
      .map((e) => {
        const subs = e.subs.length ? `<ul>${e.subs.map((s) => `<li><a href="#${s.id}">${esc(s.sub)}</a></li>`).join('')}</ul>` : '';
        return `<li>${e.id ? `<a href="#${e.id}">${esc(e.term)}</a>` : esc(e.term)}${subs}</li>`;
      })
      .join('');
    return `<section><h3>${g.letter}</h3><ul>${items}</ul></section>`;
  })
  .join('\n');

const main = `<article class="avcr-guide">
<h1>${esc(guide.title)}</h1>
<p class="for">For allstarVCR ${esc(version)}. The same guide is inside the dashboard, under Help.</p>
${guide.intro}
<nav id="contents" aria-label="Contents">
<h2>Contents</h2>
<ol>
${contents}
<li><a href="#index">Index</a></li>
</ol>
</nav>
${body}
<h2 id="index">Index <a class="top" href="#contents">↑ Contents</a></h2>
<div class="index">
${index}
</div>
</article>`;

const css = `
:root{color-scheme:light dark;--bg:#fafafa;--fg:#27272a;--dim:#71717a;--line:#e4e4e7;--head:#18181b;--accent:#b45309;--code:#f4f4f5}
@media (prefers-color-scheme:dark){:root{--bg:#09090b;--fg:#d4d4d8;--dim:#a1a1aa;--line:#27272a;--head:#fafafa;--accent:#fbbf24;--code:#27272a}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.avcr-guide{max-width:52rem;margin:0 auto;padding:1.5rem 1rem 4rem}
.avcr-guide h1{color:var(--head);font-size:1.9rem;margin:.5rem 0 0}
.avcr-guide h2{color:var(--accent);font-size:1.35rem;margin:2.5rem 0 .5rem;padding-bottom:.25rem;border-bottom:1px solid var(--line);scroll-margin-top:1rem}
.avcr-guide h3{color:var(--head);font-size:1.08rem;margin:1.6rem 0 .4rem;scroll-margin-top:1rem}
.avcr-guide .for{color:var(--dim);font-size:.9rem;margin-top:.2rem}
.avcr-guide a{color:var(--accent)}
.avcr-guide .top{float:right;font-size:.75rem;font-weight:400;text-decoration:none;color:var(--dim)}
.avcr-guide strong{color:var(--head)}
.avcr-guide code{background:var(--code);border-radius:.25rem;padding:.1rem .3rem;font-size:.9em}
.avcr-guide li{margin:.25rem 0}
.avcr-guide .help-table{overflow-x:auto;margin:1rem 0}
.avcr-guide table{border-collapse:collapse;width:100%;font-size:.95rem}
.avcr-guide th,.avcr-guide td{text-align:left;vertical-align:top;padding:.45rem .6rem;border-bottom:1px solid var(--line)}
.avcr-guide th{color:var(--dim);font-size:.75rem;text-transform:uppercase;letter-spacing:.06em}
.avcr-guide nav ol{columns:2;column-gap:2rem;padding-left:1.2rem}
.avcr-guide nav li{break-inside:avoid}
.avcr-guide nav ul{list-style:none;padding-left:.9rem;font-size:.92rem}
.avcr-guide .index{columns:3 12rem;column-gap:2rem;font-size:.92rem}
.avcr-guide .index section{break-inside:avoid-column}
.avcr-guide .index h3{margin:.8rem 0 .2rem;color:var(--accent)}
.avcr-guide .index ul{list-style:none;margin:0;padding-left:0}
.avcr-guide .index ul ul{padding-left:1rem}
@media (max-width:40rem){.avcr-guide nav ol{columns:1}}
@media print{.avcr-guide .top{display:none}}
`;

const page = fragment
  ? `<style>${css}</style>\n${main}\n`
  : `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(guide.title)}</title>
<meta name="description" content="How to use allstarVCR, the web dashboard for AllStarLink 3 nodes: connecting, listening and talking, the Net Guide, scheduling, recordings and more.">
<style>${css}</style>
</head>
<body>
<p style="max-width:52rem;margin:0 auto;padding:1rem 1rem 0"><a href="/" style="color:inherit">← allstarVCR home</a></p>
${main}
</body>
</html>
`;
fs.writeFileSync(out, page);
console.log(`${out}: ${chapters.length} chapters, ${guide.sections.length} sections, ${page.length} bytes${fragment ? ' (fragment)' : ''}`);
