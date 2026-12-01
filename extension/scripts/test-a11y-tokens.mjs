// UX-07: recompute the WCAG 2.2 contrast of every colour-token pair that result.css / popup.css
// actually use (docs/UX_SPEC.md §6.3, §7) in light and dark, and fail when one drops below its
// threshold. Also guards a few CSS rules that keep the pages accessible (type >= 12 px, no
// hard-coded colours outside the token blocks, focus ring, reduced motion).
// Run: node scripts/test-a11y-tokens.mjs            (prints A11Y_TOKENS_TEST_OK)
//      node scripts/test-a11y-tokens.mjs --table    (also prints the markdown ratio table)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readCss = name => fs.readFileSync(path.join(root, name), 'utf8');
const css = { result: readCss('result.css'), popup: readCss('popup.css') };

// ---------------------------------------------------------------- token parsing
function declarations(block) {
  const out = {};
  for (const m of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) out[m[1]] = m[2].trim();
  return out;
}

/** { light, dark } token maps. Dark = light overridden by the prefers-color-scheme: dark :root block. */
function parseTokens(source) {
  const darkStart = source.search(/@media\s*\(prefers-color-scheme:\s*dark\)\s*{/);
  if (darkStart < 0) throw new Error('missing @media (prefers-color-scheme: dark) block');
  const lightRoot = source.slice(0, darkStart).match(/:root\s*{([^}]*)}/);
  const darkRoot = source.slice(darkStart).match(/:root\s*{([^}]*)}/);
  if (!lightRoot || !darkRoot) throw new Error('missing :root token block');
  const light = declarations(lightRoot[1]);
  const dark = { ...light, ...declarations(darkRoot[1]) };
  const resolve = map => {
    const get = (name, depth = 0) => {
      let v = map[name];
      if (v === undefined || depth > 5) return undefined;
      const ref = v.match(/^var\((--[a-z0-9-]+)\)$/i);
      return ref ? get(ref[1], depth + 1) : v;
    };
    return Object.fromEntries(Object.keys(map).map(k => [k, get(k)]));
  };
  return { light: resolve(light), dark: resolve(dark) };
}

// ---------------------------------------------------------------- WCAG maths
function rgb(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const lin = c => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
const luminance = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const blend = (fg, bg, alpha) => fg.map((c, i) => Math.round(c * alpha + bg[i] * (1 - alpha)));
function ratio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// ---------------------------------------------------------------- the pairs
// kind: text (4.5:1, SC 1.4.3) | ui (3:1, SC 1.4.11). `alpha` blends fg over bg first (translucent marks).
const TEXT = 4.5;
const UI = 3;
const PAIRS = [
  // [label, fg token, bg token, min, files, alpha?]
  ['Body text on card/transport/popup surface', '--text', '--surface', TEXT, ['result', 'popup']],
  ['Body text on page background', '--text', '--bg', TEXT, ['result', 'popup']],
  ['Muted text on surface (legend, hints, disabled controls, summary hint)', '--text-muted', '--surface', TEXT, ['result', 'popup']],
  ['Muted text on page background (header meta, popup status box)', '--text-muted', '--bg', TEXT, ['result', 'popup']],
  ['TAB fret numbers on surface', '--tab-fret', '--surface', TEXT, ['result']],
  ['Low-confidence fret numbers on surface', '--tab-low', '--surface', TEXT, ['result']],
  ['Links, active note, seek buttons on surface', '--accent', '--surface', TEXT, ['result']],
  ['Links on page background (header, hovered table row)', '--accent', '--bg', TEXT, ['result']],
  ['Primary button / checked segment text on accent', '--on-accent', '--accent', TEXT, ['result', 'popup']],
  ['Error text on surface', '--danger', '--surface', TEXT, ['result', 'popup']],
  ['Error text on page background (popup status box)', '--danger', '--bg', TEXT, ['popup']],
  ['Success text on surface (reserved token)', '--success', '--surface', TEXT, ['result']],
  ['Critic badge: neutral', '--badge-neutral-text', '--badge-neutral-bg', TEXT, ['result']],
  ['Critic badge: good (low / promising)', '--badge-good-text', '--badge-good-bg', TEXT, ['result']],
  ['Critic badge: warn (medium / mixed)', '--badge-warn-text', '--badge-warn-bg', TEXT, ['result']],
  ['Critic badge: bad (high / poor)', '--badge-bad-text', '--badge-bad-bg', TEXT, ['result']],
  ['Control and card borders on surface', '--border', '--surface', UI, ['result', 'popup']],
  ['Card and field borders on page background', '--border', '--bg', UI, ['result', 'popup']],
  ['TAB string lines and ticks on surface', '--tab-line', '--surface', UI, ['result']],
  ['TAB bar lines on surface', '--bar', '--surface', UI, ['result']],
  ['Playhead on surface', '--playhead', '--surface', UI, ['result']],
  ['Focus ring on surface', '--focus', '--surface', UI, ['result', 'popup']],
  ['Focus ring on page background', '--focus', '--bg', UI, ['result', 'popup']],
  ['Checked segment fill against surface (state cue)', '--accent', '--surface', UI, ['result', 'popup']],
  ['Inner focus ring on a checked segment', '--on-accent', '--accent', UI, ['result', 'popup']],
  ['Loop handles (accent at 70 % on surface)', '--accent', '--surface', UI, ['result'], 0.7],
  ['Progress bar indicator on its track (surface)', '--accent', '--surface', UI, ['popup']],
];

function evaluate(tokens, file, scheme) {
  const map = tokens[file][scheme];
  const rows = [];
  for (const [label, fgName, bgName, min, files, alpha] of PAIRS) {
    if (!files.includes(file)) continue;
    const fg = rgb(map[fgName]);
    const bg = rgb(map[bgName]);
    if (!fg || !bg) { rows.push({ label, file, scheme, error: `token ${!fg ? fgName : bgName} is missing or not a #RRGGBB colour in ${file}.css (${scheme})` }); continue; }
    rows.push({ label, file, scheme, min, value: ratio(alpha ? blend(fg, bg, alpha) : fg, bg) });
  }
  return rows;
}

const tokens = { result: parseTokens(css.result), popup: parseTokens(css.popup) };
const failures = [];
const all = [];
for (const file of ['result', 'popup']) {
  for (const scheme of ['light', 'dark']) {
    for (const row of evaluate(tokens, file, scheme)) {
      all.push(row);
      if (row.error) failures.push(`${file}.css ${scheme}: ${row.label}: ${row.error}`);
      else if (row.value < row.min) failures.push(`${file}.css ${scheme}: ${row.label}: ${row.value.toFixed(2)}:1 < ${row.min}:1`);
    }
  }
}

// The popup repeats tokens: they must equal result.css so the two pages look and measure the same.
for (const name of ['--bg', '--surface', '--text', '--text-muted', '--accent', '--on-accent', '--danger', '--border']) {
  for (const scheme of ['light', 'dark']) {
    if (tokens.popup[scheme][name] !== tokens.result[scheme][name]) failures.push(`${name} (${scheme}) differs between popup.css and result.css`);
  }
}

// ---------------------------------------------------------------- guard rails on the stylesheets
function stripTokenBlocks(source) {
  return source.replace(/:root\s*{[^}]*}/g, '');
}
for (const [file, source] of Object.entries(css)) {
  const body = stripTokenBlocks(source);
  const sizes = [...body.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/g), ...body.matchAll(/font\s*:[^;}]*?(\d+(?:\.\d+)?)px\s*\//g)];
  for (const m of sizes) if (Number(m[1]) < 12) failures.push(`${file}.css: font size under 12 px: ${m[0].trim()}`);
  const hard = [...body.matchAll(/#[0-9a-f]{3,8}\b/gi)].map(m => m[0]);
  if (hard.length) failures.push(`${file}.css: hard-coded colours outside the token blocks (use tokens so dark mode works): ${[...new Set(hard)].join(', ')}`);
  if (/outline\s*:\s*(none|0)\b/.test(body)) failures.push(`${file}.css: outline none/0 without a replacement`);
  if (!/:focus-visible\s*{[^}]*outline:\s*2px solid var\(--focus\)/.test(body)) failures.push(`${file}.css: missing the 2 px --focus ring on :focus-visible`);
  if (!/@media \(prefers-reduced-motion: reduce\)[^]*transition: none/.test(body)) failures.push(`${file}.css: missing the prefers-reduced-motion rule`);
  if (/opacity\s*:\s*\.?[0-9.]+/.test(body.replace(/opacity:\s*1\b/g, '').replace(/fill-opacity:[^;]*/g, '').replace(/(?:^|[^-])opacity:\s*0\s*;/g, ''))) {
    failures.push(`${file}.css: opacity used on a control or text (spec §6.3 forbids opacity-based disabled states)`);
  }
}

if (process.argv.includes('--table')) {
  const merged = new Map();
  for (const row of all) {
    const key = `${row.label} [${row.file}]`;
    const entry = merged.get(key) || { label: row.label, file: row.file, min: row.min };
    entry[row.scheme] = row.value;
    merged.set(key, entry);
  }
  console.log('| Pair | File | Light | Dark | Min | Pass |');
  console.log('|---|---|---|---|---|---|');
  for (const e of merged.values()) {
    const pass = e.light >= e.min && e.dark >= e.min;
    console.log(`| ${e.label} | ${e.file}.css | ${e.light?.toFixed(2)} | ${e.dark?.toFixed(2)} | ${e.min} | ${pass ? 'yes' : 'NO'} |`);
  }
}

if (failures.length) {
  console.error(`A11Y_TOKENS_TEST_FAILED (${failures.length})`);
  for (const f of failures) console.error(' - ' + f);
  process.exit(1);
}
console.log('A11Y_TOKENS_TEST_OK', { pairs: all.length });
