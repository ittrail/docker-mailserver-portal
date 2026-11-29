#!/usr/bin/env node
// Checks README.md and docs/ against the code. No dependency; Node 22 or newer.
//
//   node scripts/check-docs.mjs
//
// 1 settings  every setting the portal and the worker read (their config.ts) stands in a
//             table of docs/configuration.md, and every setting in a table there is one
//             they read. Tables under "## Portal…" are compared with the portal, tables
//             under "## Worker…" with the worker.
// 2 links     every relative link and picture in README.md, the other root documents,
//             docs/*.md and the package READMEs leads to a file in the tree, and every
//             "#anchor" to a heading. A page under docs/ links only inside docs/, because
//             the site holds nothing else.
// 3 liquid    no "{{" and no "{%" outside a raw block in docs/ (the site would swallow it).
// 4 pictures  every picture under docs/assets/screenshots/ is used, shown or linked, and is
//             an English one (<name>-en-1280.png, <name>-en-1280-top.png, <name>-en-360.png);
//             a document that shows the top of a page (-1280-top) also leads to the whole
//             page; every page that must show a picture does; scripts/screenshots.txt lists
//             exactly the pictures used. Pictures that are named but not there yet are
//             reported as a group of their own.
// 5 pointers  every docs/<name>.md that a file under packages/, vendor/, tests/, deploy/ or
//             scripts/ names exists, and every "docs/dms-notes.md F<n>" is a heading there.
// 6 site      docs/_config.yml and the front matter of every page; the pages of the site
//             and the root documents exist; the image tags and the download addresses in
//             the texts carry the version of package.json, the downloaded files are in the
//             tree, and CHANGELOG.md has its section.
//
// Exit 0: all pass. Exit 1: something fails. Exit 3: the only failure is pictures that are
// named and not yet in docs/assets/screenshots/ (they come from the browser tests, see
// scripts/update-screenshots.sh).

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'https://github.com/ittrail/docker-mailserver-portal';
const IMAGE = 'ghcr.io/ittrail/docker-mailserver-portal';
const SHOTS = 'docs/assets/screenshots';
const SITE_PAGES = [
  'index', 'install', 'configuration', 'sign-in', 'domains-and-mailboxes', 'quota', 'dns-and-dkim',
  'fail2ban', 'mail-clients', 'operations', 'upgrading', 'security', 'dms-notes', 'development',
];
const PAGES_WITH_PICTURE = ['install', 'sign-in', 'domains-and-mailboxes', 'quota', 'dns-and-dkim', 'fail2ban', 'mail-clients'];
const ROOT_DOCS = ['README.md', 'CHANGELOG.md', 'SECURITY.md', 'CONTRIBUTING.md'];
const OTHER_DOCS = ['packages/portal/README.md', 'packages/worker/README.md', 'tests/README.md'];
const CODE_DIRS = ['packages', 'vendor', 'tests', 'deploy', 'scripts'];

const abs = (rel) => join(ROOT, ...rel.split('/'));
const has = (rel) => existsSync(abs(rel));
const read = (rel) => readFileSync(abs(rel), 'utf8');
const lineOf = (text, index) => text.slice(0, index).split('\n').length;
/** The text as a pattern that matches exactly itself. */
const literal = (text) => text.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');

/** name → { problems: string[], note: string } in the order of the checks. */
const checks = new Map();
function check(name) {
  if (!checks.has(name)) checks.set(name, { problems: [], note: '' });
  return checks.get(name);
}
const fail = (name, where, message) => check(name).problems.push(where ? `${where}: ${message}` : message);

function docsPages() {
  if (!has('docs')) return [];
  return readdirSync(abs('docs')).filter((f) => f.endsWith('.md')).sort().map((f) => `docs/${f}`);
}

/** The text with fenced code blocks and code spans blanked out; every line keeps its number. */
function withoutCode(text) {
  const lines = text.split('\n');
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(lines[i]);
    if (fence === null && m) {
      fence = m[1][0];
      lines[i] = '';
    } else if (fence !== null) {
      if (m && m[1][0] === fence && lines[i].trim().replace(/[`~]/g, '') === '') fence = null;
      lines[i] = '';
    } else {
      lines[i] = lines[i].replace(/(`+)(.+?)\1/g, (s) => ' '.repeat(s.length));
    }
  }
  return lines.join('\n');
}

/** The anchors of a Markdown file, as GitHub and kramdown (GFM input) both make them. */
const anchorCache = new Map();
function anchorsOf(rel) {
  if (anchorCache.has(rel)) return anchorCache.get(rel);
  const seen = new Map();
  const anchors = new Set();
  const text = read(rel);
  const plain = withoutCode(text).split('\n');
  const raw = text.split('\n');
  for (let i = 0; i < plain.length; i++) {
    if (!/^#{1,6}\s+\S/.test(plain[i])) continue;
    const title = raw[i].replace(/^#{1,6}\s+/, '').replace(/\s+#+\s*$/, '').trim();
    const slug = title.toLowerCase().replace(/[^\p{L}\p{N}_\- ]/gu, '').replace(/ /g, '-');
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    anchors.add(n === 0 ? slug : `${slug}-${n}`);
  }
  anchorCache.set(rel, anchors);
  return anchors;
}

// ---------------------------------------------------------------- 1 settings

function settingsRead() {
  const portalSource = read('packages/portal/src/config.ts');
  const workerSource = read('packages/worker/src/config.ts');
  const portal = new Set([...portalSource.matchAll(/\(\s*env\s*,\s*'([A-Z][A-Z0-9_]*)'/g)].map((m) => m[1]));
  const worker = new Set([
    ...[...workerSource.matchAll(/\benv\.([A-Z][A-Z0-9_]*)\b/g)].map((m) => m[1]),
    ...[...workerSource.matchAll(/\(\s*env\s*,\s*problems\s*,\s*'([A-Z][A-Z0-9_]*)'/g)].map((m) => m[1]),
  ]);
  return { portal, worker };
}

function checkSettings() {
  const name = '1 settings';
  const { portal, worker } = settingsRead();
  // a guard for this script: a rewritten config.ts must not make the check pass on nothing
  if (portal.size < 40 || !portal.has('PUBLIC_URL')) fail(name, 'packages/portal/src/config.ts', `only ${portal.size} settings found; this script no longer understands the file`);
  if (worker.size < 8 || !worker.has('WORKER_TOKEN')) fail(name, 'packages/worker/src/config.ts', `only ${worker.size} settings found; this script no longer understands the file`);
  check(name).note = `portal ${portal.size}, worker ${worker.size}`;
  const page = 'docs/configuration.md';
  if (!has(page)) return fail(name, page, 'is missing');

  const named = { portal: new Map(), worker: new Map(), other: new Map() };
  let section = 'other';
  const lines = withoutFences(read(page)).split('\n');
  lines.forEach((line, i) => {
    const h = /^##\s+(.*)$/.exec(line);
    if (h) section = /\bportal\b/i.test(h[1]) ? 'portal' : /\bworker\b/i.test(h[1]) ? 'worker' : 'other';
    if (!/^\s*\|/.test(line)) return;
    const first = line.replace(/^\s*\|/, '').split('|')[0];
    for (const m of first.matchAll(/`([A-Z][A-Z0-9_]{2,})`/g)) if (!named[section].has(m[1])) named[section].set(m[1], i + 1);
  });
  for (const [program, set] of [['portal', portal], ['worker', worker]]) {
    for (const s of set) if (!named[program].has(s)) fail(name, page, `${s} is read by the ${program} and stands in no table under "## ${program[0].toUpperCase()}${program.slice(1)}…"`);
    for (const [s, line] of named[program]) if (!set.has(s)) fail(name, `${page}:${line}`, `${s} stands in a table of the ${program}, which does not read it`);
  }
  for (const [s, line] of named.other) if (!portal.has(s) && !worker.has(s)) fail(name, `${page}:${line}`, `${s} stands in a table, and neither program reads it`);
}

/** Like withoutCode, but code spans stay: the tables of settings name them in code spans. */
function withoutFences(text) {
  const lines = text.split('\n');
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(lines[i]);
    if (fence === null && m) {
      fence = m[1][0];
      lines[i] = '';
    } else if (fence !== null) {
      if (m && m[1][0] === fence && lines[i].trim().replace(/[`~]/g, '') === '') fence = null;
      lines[i] = '';
    }
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------- 2 links, 4 pictures

/** Every link target of a Markdown file: { target, line, image, alt }. */
function linksOf(rel) {
  const plain = withoutCode(read(rel));
  const out = [];
  const add = (m, target, image, alt) => out.push({ target, line: lineOf(plain, m.index), image, alt });
  for (const m of plain.matchAll(/(!?)\[((?:[^\[\]]|\[[^\]]*\])*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    add(m, m[3], m[1] === '!', m[2]);
    // a picture inside a link: [![alt](picture)](target)
    for (const inner of m[2].matchAll(/!\[([^\]]*)\]\(\s*([^)\s]+)\s*\)/g)) out.push({ target: inner[2], line: lineOf(plain, m.index), image: true, alt: inner[1] });
  }
  for (const m of plain.matchAll(/^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/gm)) add(m, m[1], false, '');
  for (const m of plain.matchAll(/<img\b[^>]*?\bsrc="([^"]+)"[^>]*>/g)) add(m, m[1], true, /\balt="([^"]*)"/.exec(m[0])?.[1] ?? '');
  for (const m of plain.matchAll(/<a\b[^>]*?\bhref="([^"]+)"/g)) add(m, m[1], false, '');
  return out;
}

/** file under docs/assets/screenshots → the places that show it. */
const pictureUses = new Map();

function checkLinks() {
  const name = '2 links';
  let count = 0;
  for (const rel of [...ROOT_DOCS, ...docsPages(), ...OTHER_DOCS]) {
    if (!has(rel)) continue;
    const inSite = rel.startsWith('docs/');
    for (const link of linksOf(rel)) {
      const where = `${rel}:${link.line}`;
      let target = link.target;
      count++;
      if (target.startsWith(`${REPO}/blob/`) || target.startsWith(`${REPO}/tree/`)) {
        // a link to a file of this repository by its full address: the file must exist
        const path = decodeURI(target.slice(REPO.length).replace(/^\/(blob|tree)\/[^/]+\/?/, '').split(/[?#]/)[0]);
        if (path !== '' && !has(path)) fail(name, where, `${target} names ${path}, which is not in the tree`);
        continue;
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) continue;
      if (target.startsWith('/')) {
        fail(name, where, `${target} starts at the root; that works neither on GitHub nor on the site`);
        continue;
      }
      const [pathPart, anchor] = target.split('#');
      const path = decodeURI(pathPart.split('?')[0]);
      const file = path === '' ? rel : posix.normalize(posix.join(posix.dirname(rel), path));
      if (file.startsWith('..')) {
        fail(name, where, `${target} leaves the repository`);
        continue;
      }
      if (inSite && !file.startsWith('docs/')) {
        fail(name, where, `${target} leaves docs/, so it is dead on the site; use ${REPO}/blob/main/${file}`);
        continue;
      }
      if (file.startsWith(`${SHOTS}/`)) {
        if (!pictureUses.has(file)) pictureUses.set(file, []);
        if (!pictureUses.get(file).includes(where)) pictureUses.get(file).push(where);
        if (link.image && link.alt.trim() === '') fail('4 pictures', where, `${target} has no text for people who cannot see it`);
        continue; // whether the file is there is the business of check 4
      }
      if (!has(file)) {
        fail(name, where, `${target} leads to ${file}, which is not in the tree`);
        continue;
      }
      if (anchor !== undefined && anchor !== '' && file.endsWith('.md') && !anchorsOf(file).has(anchor.toLowerCase())) {
        fail(name, where, `${target}: ${file} has no heading with the anchor #${anchor}`);
      }
    }
  }
  // a link inside a heading gives different anchors on GitHub and on the site
  for (const rel of docsPages()) {
    withoutCode(read(rel)).split('\n').forEach((line, i) => {
      if (/^#{1,6}\s/.test(line) && line.includes('](')) fail(name, `${rel}:${i + 1}`, 'a heading holds a link; its anchor then differs between GitHub and the site');
    });
  }
  check(name).note = `${count} links`;
}

function checkPictures() {
  const name = '4 pictures';
  const missing = check('pictures not yet produced');
  const onDisk = has(SHOTS) ? readdirSync(abs(SHOTS)).filter((f) => !f.startsWith('.')).map((f) => `${SHOTS}/${f}`) : [];
  for (const file of onDisk) if (!pictureUses.has(file)) fail(name, file, 'is shown by no page; remove it from scripts/screenshots.txt and from the folder');
  const pageOf = (use) => use.slice(0, use.lastIndexOf(':'));
  for (const [file, uses] of pictureUses) {
    if (!/^[a-z0-9-]+-en-(1280|1280-top|360)\.png$/.test(posix.basename(file))) {
      fail(name, uses[0], `${file} is not named <name>-en-<1280|1280-top|360>.png (English pictures only)`);
    }
    if (!onDisk.includes(file)) missing.problems.push(`${file}  (${uses.join(', ')})`);
    // the top of a page stands for the whole page: the same document must lead to it
    if (file.endsWith('-en-1280-top.png')) {
      const whole = file.replace(/-top\.png$/, '.png');
      const wholeIn = new Set((pictureUses.get(whole) ?? []).map(pageOf));
      for (const use of uses) {
        if (!wholeIn.has(pageOf(use))) fail(name, use, `${file} is the top of a page; link to the whole page, ${whole}, next to it`);
      }
    }
  }
  for (const page of PAGES_WITH_PICTURE) {
    const rel = `docs/${page}.md`;
    if (has(rel) && ![...pictureUses.values()].some((uses) => uses.some((u) => u.startsWith(`${rel}:`)))) fail(name, rel, 'shows no screenshot');
  }
  const list = 'scripts/screenshots.txt';
  if (!has(list)) fail(name, list, 'is missing');
  else {
    const listed = read(list).split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'));
    const used = [...pictureUses.keys()].map((f) => posix.basename(f, '.png'));
    for (const n of listed) if (!used.includes(n)) fail(name, list, `${n} is listed and shown by no page`);
    for (const n of used) if (!listed.includes(n)) fail(name, list, `${n} is shown by a page and not listed`);
    if (new Set(listed).size !== listed.length) fail(name, list, 'lists a name twice');
  }
  check(name).note = `${pictureUses.size} pictures used, ${onDisk.length} in ${SHOTS}/`;
  missing.note = 'named in the pages, made by the browser tests, copied by scripts/update-screenshots.sh';
}

// ---------------------------------------------------------------- 3 liquid

function checkLiquid() {
  const name = '3 liquid';
  for (const rel of docsPages()) {
    let raw = false;
    read(rel).split('\n').forEach((line, i) => {
      // walk the line tag by tag, so that a raw block may open and close on one line
      for (const m of line.matchAll(/\{%-?\s*(\w+)[^%]*%\}|\{\{|\{%/g)) {
        if (m[1] === 'raw' && !raw) raw = true;
        else if (m[1] === 'endraw' && raw) raw = false;
        else if (!raw) fail(name, `${rel}:${i + 1}`, `${m[0].slice(0, 2)} outside a raw block; wrap the example in <!-- {% raw %} --> … <!-- {% endraw %} -->`);
      }
    });
    if (raw) fail(name, rel, 'a raw block is never closed');
  }
}

// ---------------------------------------------------------------- 5 pointers

function* textFiles(rel) {
  if (!has(rel)) return;
  for (const entry of readdirSync(abs(rel), { withFileTypes: true })) {
    const child = `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!['node_modules', 'dist', '.artifacts', '.git'].includes(entry.name)) yield* textFiles(child);
    } else if (entry.isFile() && !/\.(png|ico|woff2|sqlite|gz|zip)$/.test(entry.name) && statSync(abs(child)).size < 2_000_000) {
      yield child;
    }
  }
}

function checkPointers() {
  const name = '5 pointers';
  const self = relative(ROOT, fileURLToPath(import.meta.url)).split(sep).join('/');
  const findings = new Set();
  if (has('docs/dms-notes.md')) {
    const seen = new Set();
    withoutCode(read('docs/dms-notes.md')).split('\n').forEach((line, i) => {
      const m = /^##\s+(F\d+)\b/.exec(line);
      if (!m) return;
      if (seen.has(m[1])) fail(name, `docs/dms-notes.md:${i + 1}`, `${m[1]} is a heading twice`);
      seen.add(m[1]);
      findings.add(m[1]);
    });
  }
  let pointers = 0;
  for (const dir of CODE_DIRS) {
    for (const rel of textFiles(dir)) {
      if (rel === self) continue;
      const text = read(rel);
      for (const m of text.matchAll(/\bdocs\/([A-Za-z0-9_.\/-]+?\.md)\b/g)) {
        pointers++;
        const where = `${rel}:${lineOf(text, m.index)}`;
        if (!has(`docs/${m[1]}`)) {
          fail(name, where, `names docs/${m[1]}, which is not in the tree`);
          continue;
        }
        if (m[1] !== 'dms-notes.md') continue;
        // "docs/dms-notes.md F5", "… F2/F9", "… F16, F17", "… F5 and F11", "`docs/dms-notes.md` F15"
        const after = /^[`'"]?[\s,(:]*((?:F\d+)(?:\s*(?:,|\/|and|&)\s*F\d+)*)/.exec(text.slice(m.index + m[0].length, m.index + m[0].length + 60));
        for (const f of after ? after[1].match(/F\d+/g) : []) {
          if (!findings.has(f)) fail(name, where, `names docs/dms-notes.md ${f}, and that page has no heading "## ${f} …"`);
        }
      }
    }
  }
  check(name).note = `${pointers} pointers, ${findings.size} findings`;
}

// ---------------------------------------------------------------- 6 site

function frontMatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!m) return null;
  const out = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z_]+):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].trim();
  }
  return out;
}

function checkSite() {
  const name = '6 site';
  for (const rel of ROOT_DOCS) if (!has(rel)) fail(name, rel, 'is missing');
  for (const page of SITE_PAGES) if (!has(`docs/${page}.md`)) fail(name, `docs/${page}.md`, 'is missing');

  const config = 'docs/_config.yml';
  if (!has(config)) fail(name, config, 'is missing');
  else {
    const text = read(config);
    if (!/^remote_theme:\s*just-the-docs\/just-the-docs@v\d+\.\d+\.\d+\s*$/m.test(text)) fail(name, config, 'remote_theme must name just-the-docs/just-the-docs@v<x.y.z>, a released version');
    if (!/^baseurl:\s*["']?\/docker-mailserver-portal["']?\s*$/m.test(text)) fail(name, config, 'baseurl must be /docker-mailserver-portal');
    for (const key of ['title', 'description']) if (!new RegExp(`^${key}:\\s*\\S`, 'm').test(text)) fail(name, config, `${key} is missing`);
    if (!text.includes(REPO)) fail(name, config, `has no link to ${REPO}`);
  }

  const orders = new Map();
  for (const rel of docsPages()) {
    const text = read(rel);
    if (text.includes('\r')) fail(name, rel, 'has CRLF line ends');
    const fm = frontMatter(text);
    if (fm === null) {
      fail(name, rel, 'has no front matter');
      continue;
    }
    if (!fm.title) fail(name, rel, 'front matter has no title');
    if (!/^\d+$/.test(fm.nav_order ?? '')) fail(name, rel, 'front matter has no nav_order (a whole number)');
    else if (orders.has(fm.nav_order)) fail(name, rel, `nav_order ${fm.nav_order} is also that of ${orders.get(fm.nav_order)}`);
    else orders.set(fm.nav_order, rel);
    if (!/^#\s+\S/m.test(withoutCode(text))) fail(name, rel, 'has no "# heading"; GitHub\'s file view shows no title otherwise');
  }

  // the version the texts name is the version of the programs
  const versions = ['portal', 'worker'].map((p) => JSON.parse(read(`packages/${p}/package.json`)).version);
  if (versions[0] !== versions[1]) fail(name, 'packages/*/package.json', `portal ${versions[0]} and worker ${versions[1]} differ`);
  const version = versions[0];
  for (const rel of [...ROOT_DOCS, ...docsPages()]) {
    if (!has(rel)) continue;
    const text = read(rel);
    for (const m of text.matchAll(new RegExp(`${literal(IMAGE)}(?:-worker)?:([A-Za-z0-9._-]+)`, 'g'))) {
      if (text[m.index + m[0].length] === '<') continue; // a placeholder such as :v<x.y.z>
      if (m[1] !== `v${version}`) fail(name, `${rel}:${lineOf(text, m.index)}`, `${m[0]} is not the version of package.json (v${version})`);
    }
  }
  // the addresses the texts download the example stack from: the tag of this version, a file in the tree
  for (const rel of [...ROOT_DOCS, ...docsPages()]) {
    if (!has(rel)) continue;
    const text = read(rel);
    for (const m of text.matchAll(new RegExp(`${literal(REPO)}/raw/([^/\\s]+)/([^\\s)"'\`]+)`, 'g'))) {
      const where = `${rel}:${lineOf(text, m.index)}`;
      if (m[1] !== `v${version}`) fail(name, where, `${m[0]} does not name the tag v${version}`);
      if (!has(m[2])) fail(name, where, `${m[0]} names ${m[2]}, which is not in the tree`);
    }
  }
  if (has('CHANGELOG.md') && !new RegExp(`^## ${version.replace(/\./g, '\\.')}\\b`, 'm').test(read('CHANGELOG.md'))) fail(name, 'CHANGELOG.md', `has no section "## ${version}"`);
  check(name).note = `${docsPages().length} pages, version ${version}`;
}

// ---------------------------------------------------------------- run

for (const name of ['1 settings', '2 links', '3 liquid', '4 pictures', '5 pointers', '6 site', 'pictures not yet produced']) check(name);
checkSettings();
checkLinks();
checkLiquid();
checkPictures();
checkPointers();
checkSite();

let failed = 0;
let picturesOnly = 0;
for (const [name, { problems, note }] of checks) {
  const separate = name === 'pictures not yet produced';
  if (separate && problems.length === 0) continue;
  if (separate) console.log('');
  console.log(`${problems.length === 0 ? 'ok  ' : 'FAIL'}  ${name}${note ? `  (${note})` : ''}${problems.length ? `: ${problems.length}` : ''}`);
  for (const p of problems) console.log(`      ${p}`);
  if (separate) picturesOnly = problems.length;
  else failed += problems.length;
}
console.log('');
if (failed === 0 && picturesOnly === 0) {
  console.log('check-docs: all checks pass');
} else if (failed === 0) {
  console.log(`check-docs: ${picturesOnly} pictures are named and not yet in ${SHOTS}/; nothing else fails`);
  process.exitCode = 3;
} else {
  console.log(`check-docs: ${failed} problems${picturesOnly ? `, and ${picturesOnly} pictures not yet produced` : ''}`);
  process.exitCode = 1;
}
