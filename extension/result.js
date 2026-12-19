const NS = 'http://www.w3.org/2000/svg';
const DB_NAME = 'youtube-music-notes-extension';
const STORE_NAME = 'analysis';

let result;
// Detected-notes voice state (§3.6 "the guitar voice wraps scheduleGuitarNote / scheduleFluteNote").
// The transport sets these before each render; the synthesis code below reads them as before.
let audioContext = null;
let masterGain = null;
let playbackRate = 1;
let guitarWave = null;
let pluckNoiseBuffer = null;
let voiceSourceSink = null; // array that registerSource() fills during one voice render
let detectedVoiceDestination = null; // the transport bus the current masterGain feeds
let detectedVoiceContext = null;

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) request.result.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function loadLatestResult() {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const request = tx.objectStore(STORE_NAME).get('latest');
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

// UX-05 (§8): the result is read from IndexedDB once. critic.js, original-audio.js and
// clean-playback.js call this instead of opening their own copy (same object, same Blob).
let sharedResultPromise = null;
function loadSharedResult() {
  if (!sharedResultPromise) sharedResultPromise = loadLatestResult();
  return sharedResultPromise;
}
window.loadSharedResult = loadSharedResult;

function el(tag, attrs = {}) {
  const node = document.createElementNS(NS, tag);
  Object.entries(attrs).forEach(([k,v]) => node.setAttribute(k, v));
  return node;
}

function downloadData(name, dataUrl) {
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = name;
  a.click();
}

function b64ToBlobUrl(b64, type) {
  const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  return URL.createObjectURL(new Blob([bytes], { type }));
}

function midiToFrequency(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

// ---------------------------------------------------------------------------
// TAB / Melody card (UX-03, docs/UX_SPEC.md §1 and §2). Layout maths live in
// tab-layout.js (window.TabLayout); this part only turns a layout into DOM.
// ---------------------------------------------------------------------------

const TAB_RESIZE_DEBOUNCE_MS = 150; // §2.10
let tabLayout = null;
let tabRenderedWidth = 0;
let tabResizeTimer = null;
let tabEventNodes = []; // event index -> <g class="tabEvent">
let tabEventList = []; // event index -> layout event
let tabNoteNodes = []; // [{ node, start, activeEnd }] for §2.8 highlight
let tabActiveNodes = new Set();
let tabLastHighlightT = null;
let tabCursorIndex = -1;
let tabHoverIndex = -1;
let tabUiWired = false;
let tabTooltipHideTimer = null;
let tabLoopAnchorT = null; // §7.2 Shift + arrows: the event time the loop selection started from

const tabRound = v => Math.round(v * 100) / 100;

function tabSvgText(attrs, text) {
  const node = el('text', attrs);
  node.textContent = text;
  return node;
}

function tabAnnounce(message) {
  const live = document.querySelector('#liveStatus');
  if (!live) return;
  live.textContent = '';
  // a fresh text node so repeated identical reads are still announced
  requestAnimationFrame(() => { live.textContent = message; });
}

/** §1 header (title + meta line) and notice. */
function renderResultHeader(header) {
  document.querySelector('#title').textContent = header.title;
  document.title = `${header.title} – Music Note Chart`; // UX-07 (2.4.2): the page name stays in the tab title
  const meta = document.querySelector('#meta');
  meta.textContent = '';
  header.meta.forEach((item, i) => {
    if (i > 0) meta.append(document.createTextNode(' · '));
    let node;
    if (item.kind === 'link') {
      node = document.createElement('a');
      node.href = item.href;
      node.target = '_blank';
      node.rel = 'noopener noreferrer';
    } else {
      node = document.createElement('span');
    }
    node.textContent = item.text;
    if (item.title) node.title = item.title;
    node.className = `meta-${item.kind}`;
    meta.append(node);
  });
  const notice = document.querySelector('#notice');
  notice.textContent = header.notice || '';
  notice.title = header.notice || ''; // §1 one line; the full text stays reachable
  notice.hidden = !header.notice;
}

/** §1 empty and error states replace the TAB card body. */
function renderTabMessage(message, title, { alert = false } = {}) {
  if (title) document.querySelector('#tabTitle').textContent = title;
  const msg = document.querySelector('#tabMessage');
  // UX-07 (4.1.3): a load error is announced at once (role=alert); "no result yet" and "no notes" are plain text
  if (alert) msg.setAttribute('role', 'alert'); else msg.removeAttribute('role');
  msg.textContent = message;
  msg.hidden = false;
  document.querySelector('#tabLegend').hidden = true;
  const lines = document.querySelector('#tabLines');
  lines.hidden = true;
  lines.textContent = '';
  lines.removeAttribute('tabindex');
  hideTabTooltip();
}

function measureTabWidth() {
  const card = document.querySelector('#tabCard');
  if (!card) return TabLayout.contentWidthForViewport(window.innerWidth);
  const style = getComputedStyle(card);
  const inner = card.clientWidth - parseFloat(style.paddingLeft || 0) - parseFloat(style.paddingRight || 0);
  return inner > 0 ? Math.floor(inner) : TabLayout.contentWidthForViewport(window.innerWidth); // §2.1.2
}

function renderTabLegend(legend) {
  const node = document.querySelector('#tabLegend');
  node.textContent = '';
  legend.items.forEach((item, i) => {
    if (i > 0) node.append(document.createTextNode(' · '));
    if (item.sample) {
      const sample = document.createElement('span');
      sample.className = `tabLegendSample tabLegend-${item.kind}`;
      sample.textContent = item.sample;
      sample.setAttribute('aria-hidden', 'true');
      node.append(sample, document.createTextNode(' '));
    }
    const text = document.createElement('span');
    text.textContent = item.text;
    node.append(text);
  });
  node.hidden = false;
}

function renderTabNote(group, layout, n) {
  const noteG = el('g', { class: `tabNote${n.low ? ' low' : ''}`, 'data-start': n.start, 'data-end': n.end });
  if (layout.kind === 'guitar') {
    const w = n.right - n.left;
    // §2.4.2 knockout behind the digits (also the §2.8 active box)
    noteG.append(el('rect', {
      class: 'tabKnock', x: tabRound(n.left - 2), y: tabRound(n.y - TabLayout.CONSTANTS.KNOCKOUT_HEIGHT / 2),
      width: tabRound(w + TabLayout.CONSTANTS.KNOCKOUT_PAD_X), height: TabLayout.CONSTANTS.KNOCKOUT_HEIGHT,
    }));
    const text = el('text', { class: 'tabFret', x: tabRound(n.left), y: tabRound(n.y + 4.5) });
    text.append(document.createTextNode(String(n.fret)));
    if (n.bend) {
      const b = el('tspan', { class: 'tabBend' }); // §2.4.3
      b.textContent = 'b';
      text.append(b);
    }
    noteG.append(text);
    if (n.low) { // §2.6 dotted underline 2 px below the digits
      noteG.append(el('line', { class: 'tabUnderline', x1: tabRound(n.left), x2: tabRound(n.left + n.digitsWidth), y1: tabRound(n.y + 6.5), y2: tabRound(n.y + 6.5) }));
    }
  } else {
    const C = TabLayout.CONSTANTS;
    for (const y of n.ledgers || []) { // §2.9 ledger lines
      noteG.append(el('line', { class: 'tabLedger', x1: tabRound(n.x - C.FLUTE_LEDGER_WIDTH / 2), x2: tabRound(n.x + C.FLUTE_LEDGER_WIDTH / 2), y1: y, y2: y }));
    }
    noteG.append(el('rect', { class: 'tabKnock tabKnockFlute', x: tabRound(n.x - 8), y: tabRound(n.y - 6.5), width: 16, height: 13 }));
    noteG.append(el('ellipse', {
      class: 'tabHead', cx: tabRound(n.x), cy: tabRound(n.y), rx: C.FLUTE_HEAD_RX, ry: C.FLUTE_HEAD_RY,
      transform: `rotate(${C.FLUTE_HEAD_ROTATE} ${tabRound(n.x)} ${tabRound(n.y)})`,
    }));
    if (n.sharp) noteG.append(tabSvgText({ class: 'tabSharp', x: tabRound(n.x - C.FLUTE_SHARP_OFFSET), y: tabRound(n.y + 4.5), 'text-anchor': 'middle' }, '♯'));
    if (n.low) noteG.append(el('line', { class: 'tabUnderline', x1: tabRound(n.x - 6), x2: tabRound(n.x + 6), y1: tabRound(n.y + 7), y2: tabRound(n.y + 7) }));
  }
  group.append(noteG);
  tabNoteNodes.push({ node: noteG, start: n.start, activeEnd: n.activeEnd });
}

function renderTabLine(layout, line) {
  const g = layout.geometry;
  const W = layout.width;
  const svg = el('svg', {
    class: 'tabLine', width: W, height: tabRound(g.height), viewBox: `0 0 ${W} ${tabRound(g.height)}`,
    role: 'group', 'aria-label': line.label, // §2.10
    'data-line': line.index, 'data-start': line.start, 'data-end': line.end,
  });
  svg.style.marginBottom = `${g.lineGap}px`;
  const endX = tabRound(line.endX); // §2.1.5 the last line is not stretched

  for (const s of g.staffLines) { // §2.2 strings / §2.9 staff
    svg.append(el('line', { class: 'tabString', x1: layout.gutter, x2: endX, y1: s.y, y2: s.y }));
    if (s.label) svg.append(tabSvgText({ class: 'tabStringLabel', x: g.stringLabelX, y: s.y + 4, 'text-anchor': 'end' }, s.label));
  }
  for (const bar of line.bars) { // §2.7 bar lines
    svg.append(el('line', { class: 'tabBar', x1: tabRound(bar.x), x2: tabRound(bar.x), y1: g.barY1, y2: g.barY2 }));
  }
  for (const tick of line.beatTicks) { // §2.7 beat / half-beat / second ticks rising from string 1
    svg.append(el('line', { class: `tabTick tabTick-${tick.kind}`, x1: tabRound(tick.x), x2: tabRound(tick.x), y1: g.tickBaseY, y2: g.tickBaseY - tick.h }));
  }
  for (const label of line.topLabels) {
    svg.append(tabSvgText({ class: 'tabTopLabel', x: tabRound(label.x), y: g.topLabelY, 'text-anchor': label.anchor }, label.text));
  }

  // §2.5 sustain bars first, so knockouts and heads sit on top
  for (const c of line.carrySustains) {
    svg.append(el('rect', { class: `tabSustain${c.low ? ' low' : ''}`, x: tabRound(c.x1), y: tabRound(c.y - 1), width: tabRound(c.x2 - c.x1), height: 2 }));
  }
  for (const ev of line.events) for (const n of ev.notes) {
    if (n.sustainX2 === null) continue;
    svg.append(el('rect', { class: `tabSustain${n.low ? ' low' : ''}`, x: tabRound(n.sustainX1), y: tabRound(n.y - 1), width: tabRound(n.sustainX2 - n.sustainX1), height: 2 }));
  }

  for (const ev of line.events) {
    // §2.10 each event is a <g data-t>; click-to-seek / drag-to-loop are delegated on #tabLines (wireTabPointer)
    const group = el('g', { class: 'tabEvent', 'data-t': ev.t, 'data-index': ev.index });
    group.append(el('rect', {
      class: 'tabHit', x: tabRound(ev.colLeft - 2), y: tabRound(g.staffTop - 10),
      width: tabRound(ev.colRight - ev.colLeft + 4), height: tabRound(g.rhythmY2 - g.staffTop + 10),
    }));
    for (const n of ev.notes) renderTabNote(group, layout, n);
    // §2.3.5 rhythm stem
    group.append(el('line', { class: `tabStem${ev.stemLow ? ' low' : ''}`, x1: tabRound(ev.x), x2: tabRound(ev.x), y1: g.rhythmY1, y2: g.rhythmY2 }));
    svg.append(group);
    tabEventNodes[ev.index] = group;
    tabEventList[ev.index] = ev;
  }
  return svg;
}

/** Lays out and draws the TAB card for the current `result` at the card's current width. */
function renderTab() {
  const previousT = tabCursorIndex >= 0 ? tabEventList[tabCursorIndex]?.t : null;
  const width = measureTabWidth();
  tabLayout = TabLayout.layoutTab(result, width);
  tabRenderedWidth = width;
  tabEventNodes = [];
  tabEventList = [];
  tabNoteNodes = [];
  tabActiveNodes = new Set();
  hideTabTooltip();

  document.querySelector('#tabTitle').textContent = tabLayout.title; // §1 "TAB" or "Melody"
  if (tabLayout.kind === 'empty') {
    renderTabMessage(tabLayout.message);
    return;
  }
  document.querySelector('#tabMessage').hidden = true;
  renderTabLegend(tabLayout.legend);

  const container = document.querySelector('#tabLines');
  container.textContent = '';
  const frag = document.createDocumentFragment();
  tabLayout.lines.forEach(line => frag.append(renderTabLine(tabLayout, line)));
  container.append(frag);
  container.hidden = false;
  // §7.2 one tab stop with a roving cursor
  container.setAttribute('tabindex', '0');
  container.setAttribute('role', 'group');
  container.setAttribute('aria-label', TabLayout.tabAriaLabel(tabLayout));
  wireTabUi(container);

  tabCursorIndex = -1;
  if (previousT !== null && previousT !== undefined && tabEventList.length) {
    let best = 0;
    tabEventList.forEach((ev, i) => { if (Math.abs(ev.t - previousT) < Math.abs(tabEventList[best].t - previousT)) best = i; });
    setTabCursor(best, { announce: false, tooltip: document.activeElement === container });
  }
  if (tabLastHighlightT !== null) tabHighlightAt(tabLastHighlightT);
  transportOnTabRendered(); // UX-04: loop bands and playhead live in the line SVGs
}

function scheduleTabRelayout() {
  clearTimeout(tabResizeTimer);
  tabResizeTimer = setTimeout(() => { // §2.10 debounced 150 ms
    if (!result || measureTabWidth() === tabRenderedWidth) return;
    renderTab();
  }, TAB_RESIZE_DEBOUNCE_MS);
}

/**
 * §2.8 active notes: start <= t < max(end, start + 0.15) get the .active class
 * (--accent, weight 700, 1 px box). t is capture time in seconds; null clears.
 * The transport (transportFrame) calls it every animation frame while playing.
 */
// CHORD-01: chord timeline above the TAB. Each chip seeks the transport; the chip under the
// playhead is marked active from tabHighlightAt.
let chordChips = [];
let chordActive = null;
function renderChords(res) {
  const card = document.querySelector('#chordCard');
  const list = document.querySelector('#chordList');
  if (!card || !list) return;
  const chords = Array.isArray(res?.chords) ? res.chords.filter(c => c && c.label && c.label !== 'N') : [];
  list.replaceChildren();
  chordChips = [];
  card.hidden = chords.length === 0;
  for (const c of chords) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'chordChip';
    const name = document.createElement('span');
    name.className = 'chordName';
    name.textContent = c.label;
    const time = document.createElement('span');
    time.className = 'chordTime';
    time.textContent = TabLayout.formatClock(Number(c.start) || 0);
    button.append(name, time);
    button.setAttribute('aria-label', `${c.label} at ${TabLayout.formatClock(Number(c.start) || 0)}`);
    button.addEventListener('click', () => transportSeek(Number(c.start) || 0));
    li.append(button);
    list.append(li);
    chordChips.push({ start: Number(c.start), end: Number(c.end), node: button });
  }
}
function chordHighlightAt(seconds) {
  const hit = Number.isFinite(seconds) ? chordChips.find(c => c.start <= seconds && seconds < c.end) : null;
  const node = hit?.node || null;
  if (node === chordActive) return;
  chordActive?.classList.remove('active');
  node?.classList.add('active');
  chordActive = node;
}

function tabHighlightAt(seconds) {
  chordHighlightAt(seconds);
  tabLastHighlightT = Number.isFinite(seconds) ? seconds : null;
  const next = new Set();
  if (tabLastHighlightT !== null) {
    for (const item of tabNoteNodes) {
      if (item.start <= tabLastHighlightT && tabLastHighlightT < item.activeEnd) next.add(item.node);
    }
  }
  for (const node of tabActiveNodes) if (!next.has(node)) node.classList.remove('active');
  for (const node of next) if (!tabActiveNodes.has(node)) node.classList.add('active');
  tabActiveNodes = next;
}

function showTabTooltip(index) {
  clearTimeout(tabTooltipHideTimer);
  const tooltip = document.querySelector('#tabTooltip');
  const ev = tabEventList[index];
  const node = tabEventNodes[index];
  const card = document.querySelector('#tabCard');
  if (!tooltip || !ev || !node || !card) return;
  tooltip.textContent = '';
  for (const line of ev.tooltip) { // §2.8 one line per note
    const row = document.createElement('div');
    row.textContent = line;
    tooltip.append(row);
  }
  tooltip.hidden = false;
  const anchor = (node.querySelector('.tabHit') || node).getBoundingClientRect();
  const cardRect = card.getBoundingClientRect();
  const width = tooltip.offsetWidth;
  const centre = anchor.left - cardRect.left + anchor.width / 2;
  const left = Math.max(0, Math.min(card.clientWidth - width, centre - width / 2));
  tooltip.style.left = `${Math.round(left)}px`;
  tooltip.style.top = `${Math.round(anchor.bottom - cardRect.top + 4)}px`;
}

function hideTabTooltip() {
  clearTimeout(tabTooltipHideTimer);
  const tooltip = document.querySelector('#tabTooltip');
  if (tooltip) tooltip.hidden = true;
}

/** WCAG 1.4.13 hoverable: leaving the TAB for the tooltip itself must not close it, so close after a short grace period. */
function hideTabTooltipSoon() {
  clearTimeout(tabTooltipHideTimer);
  tabTooltipHideTimer = setTimeout(() => {
    if (document.activeElement === document.querySelector('#tabLines') && tabCursorIndex >= 0) showTabTooltip(tabCursorIndex);
    else hideTabTooltip();
  }, 250);
}

function setTabCursor(index, { announce = true, tooltip = true } = {}) {
  if (!tabEventList.length) return;
  const i = Math.max(0, Math.min(tabEventList.length - 1, index));
  document.querySelectorAll('#tabLines .tabCursor').forEach(node => node.remove());
  tabCursorIndex = i;
  const ev = tabEventList[i];
  const group = tabEventNodes[i];
  // §7.2 roving cursor, 2 px --focus box (shown only while the TAB has focus, see result.css)
  group.append(el('rect', {
    class: 'tabCursor', x: tabRound(ev.colLeft - 3), y: tabRound(tabLayout.geometry.staffTop - 11),
    width: tabRound(ev.colRight - ev.colLeft + 6), height: tabRound(tabLayout.geometry.rhythmY2 - tabLayout.geometry.staffTop + 12),
    rx: 3,
  }));
  group.closest('svg')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  if (tooltip) showTabTooltip(i);
  if (announce) tabAnnounce(ev.speech); // §7.2 live read
}

function wireTabUi(container) {
  if (tabUiWired) return;
  tabUiWired = true;

  // §2.8 hover tooltip (event delegation; the <g> nodes are rebuilt on every relayout)
  container.addEventListener('mouseover', event => {
    const group = event.target.closest?.('.tabEvent');
    if (!group) return;
    const index = Number(group.dataset.index);
    if (index === tabHoverIndex) return;
    tabHoverIndex = index;
    showTabTooltip(index);
  });
  container.addEventListener('mouseleave', () => {
    tabHoverIndex = -1;
    hideTabTooltipSoon();
  });
  const tooltipNode = document.querySelector('#tabTooltip');
  tooltipNode?.addEventListener('mouseenter', () => clearTimeout(tabTooltipHideTimer));
  tooltipNode?.addEventListener('mouseleave', () => { tabHoverIndex = -1; hideTabTooltipSoon(); });

  // §7.2 keyboard model (focus shows the tooltip too, §7.5)
  container.addEventListener('focus', () => {
    if (!tabEventList.length) return;
    // keyboard focus shows the cursor tooltip; a mouse click that focuses the TAB does not
    const keyboard = container.matches(':focus-visible');
    setTabCursor(tabCursorIndex >= 0 ? tabCursorIndex : 0, { announce: false, tooltip: keyboard });
  });
  container.addEventListener('blur', () => hideTabTooltip());
  container.addEventListener('keydown', event => {
    if (!tabEventList.length) return;
    let next = null;
    if (!(event.shiftKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight'))) tabLoopAnchorT = null;
    switch (event.key) {
      case 'ArrowLeft': next = tabCursorIndex - 1; break;
      case 'ArrowRight': next = tabCursorIndex + 1; break;
      case 'Home': next = 0; break;
      case 'End': next = tabEventList.length - 1; break;
      case 'Escape': {
        // §7.5 Esc closes the tooltip first; with no tooltip open it reaches the transport (§3.5 clear loop)
        const tooltip = document.querySelector('#tabTooltip');
        if (tooltip && !tooltip.hidden) { hideTabTooltip(); event.preventDefault(); }
        return;
      }
      case 'Enter': {
        // UX-04 hook: the transport listens for `tabseek` and seeks to detail.t (capture seconds)
        const ev = tabEventList[tabCursorIndex];
        if (ev) container.dispatchEvent(new CustomEvent('tabseek', { bubbles: true, detail: { t: ev.t, index: ev.index } }));
        event.preventDefault();
        return;
      }
      default: return;
    }
    event.preventDefault();
    const from = tabCursorIndex;
    const to = Math.max(0, Math.min(tabEventList.length - 1, next));
    setTabCursor(to);
    if (event.shiftKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) extendTabLoop(from, to); // §7.2
  });
  container.addEventListener('blur', () => { tabLoopAnchorT = null; });
}

/** §4 part 4: the full text version of the TAB. A row seeks the transport to the note's start. */
function renderTable(notes, instrument) {
  const body = document.querySelector('#notesBody');
  body.innerHTML = '';
  document.querySelector('#extraHead').textContent = instrument === 'guitar' ? 'String / fret' : 'MIDI';
  const cell = (tr, text) => { const td = document.createElement('td'); td.textContent = text; tr.append(td); return td; };
  const dash = v => (v === undefined || v === null || v === '' ? '–' : String(v));
  notes.forEach(n => {
    const tr = document.createElement('tr');
    const pos = instrument === 'guitar' && n.guitar ? `String ${n.guitar.string}, fret ${n.guitar.fret}` : n.midi;
    tr.dataset.start = n.start;
    const timeCell = document.createElement('td');
    const seek = document.createElement('button'); // native control: keyboard users reach the row through it
    seek.type = 'button';
    seek.className = 'noteSeek';
    seek.textContent = `${n.start.toFixed(2)}s`;
    seek.setAttribute('aria-label', `Move the transport to ${n.start.toFixed(2)} seconds, ${n.name}`);
    timeCell.append(seek);
    tr.append(timeCell);
    cell(tr, n.name);
    cell(tr, `${(n.end - n.start).toFixed(2)}s`);
    cell(tr, `${Math.round(n.confidence * 100)}%`);
    cell(tr, pos);
    cell(tr, dash(n.chordId));
    cell(tr, dash(n.musicalRole));
    cell(tr, dash(n.guitarEarSupport));
    body.append(tr);
  });
  if (!body.dataset.wired) {
    body.dataset.wired = '1';
    body.addEventListener('click', event => {
      const tr = event.target.closest('tr');
      if (!tr || !body.contains(tr)) return;
      transportSeek(Number(tr.dataset.start));
    });
  }
}

/** §4 part 1: key/value list. Fields that the engine did not produce are left out, not guessed. */
function renderRunSummary(res) {
  const list = document.querySelector('#runSummary');
  if (!list) return;
  const summary = res.summary || {};
  const bench = res.benchmark || null;
  const clock = TabLayout.formatClock;
  const rows = [];
  const add = (label, value) => { if (value !== undefined && value !== null && value !== '') rows.push([label, String(value)]); };
  const pct = v => (Number.isFinite(Number(v)) ? `${Math.round(Number(v) * 100)} %` : null);

  add('Engine', res.engine);
  const ear = summary.guitarEar;
  if (ear) {
    add('Guitar Ear', [
      ear.model, ear.phase ? `phase ${ear.phase}` : null, ear.device ? `device ${ear.device}` : null,
      ear.available === undefined ? null : (ear.available ? 'available' : 'not available'),
      ear.modelFallbackReason ? `fallback: ${ear.modelFallbackReason}` : null,
      ear.error ? `error: ${ear.error}` : null
    ].filter(Boolean).join(' · '));
  }
  const tempo = summary.tempo;
  if (tempo && tempo.available) {
    add('Tempo', [
      Number.isFinite(Number(tempo.bpm)) ? `${Math.round(tempo.bpm)} BPM` : null,
      Number.isFinite(Number(tempo.pulseBpm)) ? `pulse ${Math.round(tempo.pulseBpm)} BPM` : null,
      pct(tempo.confidence) ? `confidence ${pct(tempo.confidence)}` : null,
      tempo.metricalMode ? `mode ${tempo.metricalMode}` : null,
      tempo.method ? String(tempo.method) : null,
      TabLayout.tempoKnown(res) ? null : 'below the 25 % confidence the engine needs, so not used'
    ].filter(Boolean).join(' · '));
  } else {
    add('Tempo', 'not detected');
  }
  if (summary.rhythm) add('Rhythm grid', [summary.rhythm.enabled ? 'enabled' : 'disabled', summary.rhythm.mode].filter(Boolean).join(' · '));
  add('Notes', [
    `${(res.notes || []).length} notes`,
    Number.isFinite(Number(summary.highConfidence)) ? `${summary.highConfidence} high confidence` : null,
    Number.isFinite(Number(summary.uncertain)) ? `${summary.uncertain} uncertain` : null,
    pct(summary.averageConfidence) ? `average ${pct(summary.averageConfidence)}` : null
  ].filter(Boolean).join(' · '));
  const size = Number(res.captured_audio_size_bytes) > 0 ? `${(Number(res.captured_audio_size_bytes) / 1024 / 1024).toFixed(2)} MB` : null;
  add('Capture', [
    bench?.mode,
    bench && Number.isFinite(Number(bench.startSeconds)) && Number.isFinite(Number(bench.endSeconds)) ? `video ${clock(bench.startSeconds)}–${clock(bench.endSeconds)}` : null,
    Number.isFinite(Number(bench?.requestedDurationSeconds)) ? `requested ${bench.requestedDurationSeconds} s` : null,
    Number.isFinite(Number(res.duration_seconds)) ? `${Number(res.duration_seconds).toFixed(1)} s captured` : null,
    size, res.captured_audio_mime_type
  ].filter(Boolean).join(' · '));
  add('Mode', res.mode);
  if (Array.isArray(res.warnings) && res.warnings.length) add('Warnings', res.warnings.join(' '));
  if (res.diagnostic) add('Diagnostic upload', [res.diagnostic.supabase_status, res.diagnostic.supabase_error].filter(Boolean).join(' · '));

  list.textContent = '';
  rows.forEach(([label, value]) => {
    const row = document.createElement('div');
    const dt = document.createElement('dt'); dt.textContent = label;
    const dd = document.createElement('dd'); dd.textContent = value;
    row.append(dt, dd);
    list.append(row);
  });
}

function buildGuitarWave(ctx) {
  const real = new Float32Array(10);
  const imag = new Float32Array(10);
  imag[1] = 1.00;
  imag[2] = 0.58;
  imag[3] = 0.34;
  imag[4] = 0.23;
  imag[5] = 0.15;
  imag[6] = 0.10;
  imag[7] = 0.065;
  imag[8] = 0.04;
  imag[9] = 0.025;
  return ctx.createPeriodicWave(real, imag, { disableNormalization: false });
}

function buildPluckNoise(ctx) {
  const length = Math.max(64, Math.floor(ctx.sampleRate * 0.035));
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) {
    const decay = Math.pow(1 - i / length, 2.2);
    data[i] = (Math.random() * 2 - 1) * decay;
  }
  return buffer;
}

/** Collects a scheduled node for the transport, tagged with its start time (see trackVoiceSource). */
function registerSource(source, when) {
  trackVoiceSource(voiceSourceSink, source, when);
}

function scheduleGuitarNote(note, when, sourceWindowEndSeconds) {
  if (!audioContext || !masterGain) return;

  const frequency = midiToFrequency(note.midi);
  const sourceRemaining = Math.max(0.04, sourceWindowEndSeconds - note.start);
  const musicalRole = note.musicalRole || 'unknown';
  const maxSourceDuration = musicalRole === 'lead' ? 1.10 : musicalRole === 'double-stop' ? 0.52 : 0.38;
  const sourceDuration = Math.max(0.05, Math.min(note.end - note.start, sourceRemaining, maxSourceDuration));
  const wallDuration = sourceDuration / playbackRate;
  const releaseTail = musicalRole === 'lead'
    ? Math.min(0.12 / playbackRate, 0.18)
    : Math.min(0.045 / playbackRate, 0.07);
  const maxAudibleDuration = musicalRole === 'lead' ? 1.20 : musicalRole === 'double-stop' ? 0.58 : 0.44;
  const audibleDuration = Math.max(0.12, Math.min(wallDuration + releaseTail, maxAudibleDuration));
  const confidence = Math.max(0, Math.min(1, note.confidence ?? 0.5));
  const stringNumber = Number(note.guitar?.string || 3.5);
  const stringBrightness = 0.78 + (6 - stringNumber) * 0.065;

  const oscillator = audioContext.createOscillator();
  oscillator.setPeriodicWave(guitarWave || buildGuitarWave(audioContext));
  oscillator.frequency.setValueAtTime(frequency, when);

  const filter = audioContext.createBiquadFilter();
  filter.type = 'lowpass';
  const cutoff = Math.max(1300, Math.min(5200, frequency * 8.5 * stringBrightness));
  filter.frequency.setValueAtTime(cutoff, when);
  filter.frequency.exponentialRampToValueAtTime(Math.max(850, cutoff * 0.58), when + Math.min(0.28, audibleDuration * 0.55));
  filter.Q.setValueAtTime(0.72, when);

  const body = audioContext.createBiquadFilter();
  body.type = 'peaking';
  body.frequency.setValueAtTime(190 + (6 - stringNumber) * 18, when);
  body.Q.setValueAtTime(1.1, when);
  body.gain.setValueAtTime(2.4, when);

  const gain = audioContext.createGain();
  const peak = 0.032 + confidence * 0.045;
  const sustain = Math.max(0.0035, peak * 0.22);
  const releaseStart = Math.max(when + 0.055, when + Math.min(wallDuration, audibleDuration - 0.08));
  gain.gain.setValueAtTime(0.0001, when);
  gain.gain.exponentialRampToValueAtTime(peak, when + 0.004);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.006, peak * 0.42), when + Math.min(0.075, audibleDuration * 0.35));
  gain.gain.exponentialRampToValueAtTime(sustain, releaseStart);
  gain.gain.exponentialRampToValueAtTime(0.0001, when + audibleDuration);

  const panner = audioContext.createStereoPanner();
  panner.pan.setValueAtTime(Math.max(-0.22, Math.min(0.22, (3.5 - stringNumber) * 0.075)), when);

  oscillator.connect(filter);
  filter.connect(body);
  body.connect(gain);
  gain.connect(panner);
  panner.connect(masterGain);

  oscillator.start(when);
  oscillator.stop(when + audibleDuration + 0.02);
  registerSource(oscillator, when);

  if (pluckNoiseBuffer) {
    const noise = audioContext.createBufferSource();
    noise.buffer = pluckNoiseBuffer;
    const noiseFilter = audioContext.createBiquadFilter();
    noiseFilter.type = 'bandpass';
    noiseFilter.frequency.setValueAtTime(Math.max(900, Math.min(5200, frequency * 7)), when);
    noiseFilter.Q.setValueAtTime(0.9, when);
    const noiseGain = audioContext.createGain();
    const noisePeak = 0.010 + confidence * 0.014;
    noiseGain.gain.setValueAtTime(noisePeak, when);
    noiseGain.gain.exponentialRampToValueAtTime(0.0001, when + 0.03 / playbackRate);
    noise.connect(noiseFilter);
    noiseFilter.connect(noiseGain);
    noiseGain.connect(panner);
    noise.start(when);
    noise.stop(when + 0.04 / playbackRate);
    registerSource(noise, when);
  }
}

function scheduleFluteNote(note, when, sourceWindowEndSeconds) {
  if (!audioContext || !masterGain) return;
  const frequency = midiToFrequency(note.midi);
  const sourceRemaining = Math.max(0.05, sourceWindowEndSeconds - note.start);
  const sourceDuration = Math.max(0.08, Math.min(note.end - note.start, sourceRemaining, 2.4));
  const audibleDuration = Math.max(0.12, Math.min(sourceDuration / playbackRate, 2.6));
  const confidence = Math.max(0, Math.min(1, note.confidence ?? 0.5));

  const oscillator = audioContext.createOscillator();
  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(frequency, when);
  const gain = audioContext.createGain();
  const peak = 0.025 + confidence * 0.03;
  gain.gain.setValueAtTime(0.0001, when);
  gain.gain.exponentialRampToValueAtTime(peak, when + 0.012);
  gain.gain.setValueAtTime(Math.max(0.008, peak * 0.6), when + Math.min(0.08, audibleDuration * 0.4));
  gain.gain.exponentialRampToValueAtTime(0.0001, when + audibleDuration);
  oscillator.connect(gain);
  gain.connect(masterGain);
  oscillator.start(when);
  oscillator.stop(when + audibleDuration + 0.02);
  registerSource(oscillator, when);
}

function scheduleSynthNote(note, when, sourceWindowEndSeconds) {
  if (result?.instrument === 'guitar') scheduleGuitarNote(note, when, sourceWindowEndSeconds);
  else scheduleFluteNote(note, when, sourceWindowEndSeconds);
}


// ---------------------------------------------------------------------------
// Transcription voices (§3.6 / §4.2). One interface:
//   render(ctx, destination, notes, fromSec, toSec, rate, ctxStartTime, options) -> AudioScheduledSourceNode[]
// Each note in [fromSec, toSec) plays at ctxStartTime + (note.start - fromSec) / rate.
// `notes` is the transport's sorted list of playable notes. Every returned node carries
// `ymnStartAt` (its ctx start time) so a drift re-schedule can keep notes that already sound.
//   chunked: the transport calls render for successive look-ahead windows (cheap per call).
//   continuous: one long node (violin legato); a re-schedule restarts it instead of splicing.
// clean-playback.js registers the test voices; the select lives in the "Test playback" panel.
// ---------------------------------------------------------------------------

const transcriptionVoices = new Map();

function trackVoiceSource(list, node, when) {
  if (!node) return;
  node.ymnStartAt = when;
  if (Array.isArray(list)) list.push(node);
}

function registerTranscriptionVoice(voice) {
  if (!voice?.id || typeof voice.render !== 'function') return;
  transcriptionVoices.set(voice.id, voice);
  refreshVoiceSelect();
}

/** Default voice: the detected-notes guitar (or flute) synth, scheduled in look-ahead chunks. */
function renderDetectedVoice(ctx, destination, notes, fromSec, toSec, rate, ctxStartTime, options = {}) {
  audioContext = ctx;
  playbackRate = rate;
  if (detectedVoiceContext !== ctx) {
    detectedVoiceContext = ctx;
    guitarWave = result?.instrument === 'guitar' ? buildGuitarWave(ctx) : null;
    pluckNoiseBuffer = result?.instrument === 'guitar' ? buildPluckNoise(ctx) : null;
  }
  if (detectedVoiceDestination !== destination) {
    detectedVoiceDestination = destination;
    masterGain = audioContext.createGain();
    masterGain.gain.setValueAtTime(result?.instrument === 'guitar' ? 1.28 : 1.12, audioContext.currentTime);
    const playbackCompressor = audioContext.createDynamicsCompressor();
    playbackCompressor.threshold.setValueAtTime(-16, audioContext.currentTime);
    playbackCompressor.knee.setValueAtTime(18, audioContext.currentTime);
    playbackCompressor.ratio.setValueAtTime(4, audioContext.currentTime);
    playbackCompressor.attack.setValueAtTime(0.003, audioContext.currentTime);
    playbackCompressor.release.setValueAtTime(0.18, audioContext.currentTime);
    masterGain.connect(playbackCompressor);
    playbackCompressor.connect(destination);
  }
  const out = [];
  voiceSourceSink = out;
  const windowEnd = Number.isFinite(options.playEnd) ? options.playEnd : toSec;
  const now = ctx.currentTime;
  try {
    for (let i = TransportCore.lowerBound(notes, fromSec); i < notes.length; i++) {
      const note = notes[i];
      if (note.start >= toSec) break;
      const when = ctxStartTime + (note.start - fromSec) / rate;
      if (when >= now - TransportCore.CONSTANTS.LATE_NOTE_SKIP_SECONDS) scheduleSynthNote(note, Math.max(when, now), windowEnd);
    }
  } finally {
    voiceSourceSink = null;
  }
  return out;
}


// ---------------------------------------------------------------------------
// Transport (UX-04, docs/UX_SPEC.md §3). Maths in transport-core.js (window.TransportCore).
//
// Sync design (§3.6): one AudioContext. The captured audio plays through an HTMLAudioElement
// (blob URL, preservesPitch) -> MediaElementSource -> gainOriginal -> destination and is the
// master clock whenever it plays (Original / Both). After play() + seek settle, the pair
// (ctx.currentTime, audio.currentTime) is the anchor; every synth note is scheduled at
// anchor.ctxT + (note.start - anchor.mediaT) / rate. Every 250 ms the drift between the media
// clock and the anchor's projection is measured; over 30 ms (5 ms on the first check after a new
// anchor, to absorb a stale currentTime read right after play()) the not-yet-started synth notes
// are dropped and re-scheduled against a fresh anchor (notes already sounding ring on).
// Transcription only: no media element, the ctx clock is the master (mediaT = t0).
// ---------------------------------------------------------------------------

const TC = TransportCore;
const TRANSPORT_LOOKAHEAD_SECONDS = 1.5; // ctx seconds scheduled ahead for chunked voices (survives 1 s background timer throttling)
const TRANSPORT_TICK_MS = 100;
const TRANSPORT_START_LATENCY = 0.03; // ctx-clock start offset so the first notes are not late
const RATE_ANNOUNCE_DELAY_MS = 450; // UX-07: speed changes are read once, after they settle
const TRANSPORT_RETIRE_MS = 3000; // a bus replaced by a drift re-schedule is detached after its tails ring out
const SYNC_CHECK = (() => {
  try {
    const q = new URLSearchParams(location.search);
    return q.get('synccheck') === '1' || q.get('syncdebug') === '1';
  } catch { return false; }
})();

const transport = {
  wired: false,
  state: 'loading', // loading | ready | playing | paused | ended
  duration: 0,
  position: 0,
  rate: TC.CONSTANTS.SPEED_DEFAULT,
  source: null,
  voiceId: 'guitar',
  loop: null,
  pendingLoopStart: null,
  hasAudio: false,
  hasNotes: false,
  notes: [],
  beatTimes: null,
  quarterTimes: null,
  ctx: null,
  gainOriginal: null,
  gainTranscription: null,
  audio: null,
  audioUrl: null,
  mediaNode: null,
  clock: 'ctx', // 'media' | 'ctx'
  anchor: null, // { ctxT, mediaT, rate } while playing; null while a start is settling
  epoch: null, // { bus, sources, voice, playEnd, scheduledUntil }
  startToken: 0,
  lastPos: 0,
  tickTimer: null,
  driftTimer: null,
  raf: 0,
  playheadLine: -1,
  followPausedUntil: 0,
  programmaticScrollUntil: 0,
  sync: null,
};

const $ = sel => document.querySelector(sel);

// Default voice (§4.2 "Guitar (default)"); registered here, after `transport` exists, because
// registering refreshes the select, which reads transport.voiceId.
registerTranscriptionVoice({ id: 'guitar', label: 'Guitar', chunked: true, render: renderDetectedVoice });

function transportNow() {
  if (transport.state !== 'playing' || !transport.anchor || !transport.ctx) return transport.position;
  return Math.max(0, TC.mediaAt(transport.anchor, transport.ctx.currentTime));
}

function transportVoice() {
  return transcriptionVoices.get(transport.voiceId) || transcriptionVoices.get('guitar');
}

// ------------------------------------------------------------------ audio graph

function ensureAudioGraph() {
  if (!transport.ctx) {
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    transport.ctx = ctx;
    transport.gainTranscription = ctx.createGain();
    transport.gainTranscription.connect(ctx.destination);
    if (transport.audio) {
      transport.mediaNode = ctx.createMediaElementSource(transport.audio); // §3.6.1
      transport.gainOriginal = ctx.createGain();
      transport.mediaNode.connect(transport.gainOriginal);
      transport.gainOriginal.connect(ctx.destination);
    }
  }
  if (transport.ctx.state === 'suspended') void transport.ctx.resume();
  return transport.ctx;
}

function waitForMediaEvent(audio, type, timeoutMs) {
  return new Promise(resolve => {
    const done = ok => { clearTimeout(timer); audio.removeEventListener(type, onEvent); resolve(ok); };
    const onEvent = () => done(true);
    const timer = setTimeout(() => done(false), timeoutMs);
    audio.addEventListener(type, onEvent);
  });
}

/** Drops every synth node of the current pass. immediate: also silence notes that already sound. */
function stopSynth({ immediate = true } = {}) {
  const epoch = transport.epoch;
  transport.epoch = null;
  if (!epoch) return;
  const now = transport.ctx ? transport.ctx.currentTime : 0;
  for (const node of epoch.sources) {
    if (!immediate && node.ymnStartAt <= now + 0.002) continue; // already sounding: let it ring
    try { node.stop(); } catch {}
  }
  if (transport.sync) transport.sync.pending = transport.sync.pending.filter(p => p.epoch !== epoch);
  retireBus(epoch.bus, immediate ? 40 : TRANSPORT_RETIRE_MS);
}

function retireBus(bus, afterMs) {
  if (!bus || !transport.ctx) return;
  try {
    const t = transport.ctx.currentTime;
    if (afterMs <= 100) { bus.gain.setValueAtTime(bus.gain.value, t); bus.gain.linearRampToValueAtTime(0, t + 0.01); }
  } catch {}
  setTimeout(() => { try { bus.disconnect(); } catch {} }, afterMs);
}

/** Starts scheduling the selected voice from media time `from` under the current anchor. */
function beginSynthEpoch(from) {
  if (!TC.sourceUsesSynth(transport.source) || !transport.hasNotes || !transport.anchor) return;
  const ctx = transport.ctx;
  const bus = ctx.createGain();
  bus.connect(transport.gainTranscription);
  const voice = transportVoice();
  transport.epoch = {
    bus, voice, sources: [],
    anchor: transport.anchor,
    playEnd: TC.playWindowEnd(from, transport.loop, transport.duration),
    scheduledUntil: from,
  };
  if (voice.chunked) scheduleAhead();
  else renderWindow(from, transport.epoch.playEnd);
}

function renderWindow(from, to) {
  const epoch = transport.epoch;
  if (!epoch || to <= from) return;
  const ctx = transport.ctx;
  const ctxStartTime = TC.noteWhen(epoch.anchor, from);
  let nodes = [];
  try {
    nodes = epoch.voice.render(ctx, epoch.bus, transport.notes, from, to, epoch.anchor.rate, ctxStartTime, {
      playEnd: epoch.playEnd, instrument: result?.instrument,
    }) || [];
  } catch (error) {
    console.warn('Transcription voice failed', epoch.voice.id, error);
  }
  epoch.sources.push(...nodes);
  epoch.scheduledUntil = Math.max(epoch.scheduledUntil, to);
  if (transport.sync && transport.clock === 'media') {
    for (const item of TC.scheduleWindow(transport.notes, from, to, epoch.anchor, ctx.currentTime)) {
      transport.sync.pending.push({ epoch, start: item.note.start, when: item.when });
    }
    transport.sync.pending.sort((a, b) => a.when - b.when);
  }
}

/** Chunked voices: keep TRANSPORT_LOOKAHEAD_SECONDS of ctx time scheduled. */
function scheduleAhead() {
  const epoch = transport.epoch;
  if (!epoch || !epoch.voice.chunked || !transport.ctx) return;
  const horizon = TC.mediaAt(epoch.anchor, transport.ctx.currentTime + TRANSPORT_LOOKAHEAD_SECONDS);
  const to = Math.min(epoch.playEnd, horizon);
  if (to > epoch.scheduledUntil + 1e-6) renderWindow(epoch.scheduledUntil, to);
}

// ------------------------------------------------------------------ play / pause / seek

/**
 * §3.6.2 / §3.6.5: (re)start playback at capture time t with the current source, rate and voice.
 * Every seek, source change and loop wrap goes through here.
 */
async function transportPlayFrom(t) {
  if (!transport.source) return;
  const token = ++transport.startToken;
  stopSynth({ immediate: true });
  const ctx = ensureAudioGraph();
  let from = TC.clampSeek(t, transport.duration);
  if (from >= transport.duration - 0.01) from = TC.restartPosition(transport.loop);
  transport.position = from;
  transport.lastPos = from;
  transport.anchor = null;
  const wasPlaying = transport.state === 'playing';
  setTransportState('playing', { announce: !wasPlaying });
  const rate = transport.rate;

  if (TC.sourceUsesMedia(transport.source) && transport.audio) {
    const audio = transport.audio;
    audio.preservesPitch = true;
    audio.playbackRate = rate;
    if (transport.gainOriginal) transport.gainOriginal.gain.value = 1;
    // a source / rate change while the media plays keeps its clock: no seek, no gap
    const continuing = !audio.paused && Math.abs(audio.currentTime - from) < 0.05;
    if (!continuing) {
      if (Math.abs(audio.currentTime - from) > 0.002) {
        const seeked = waitForMediaEvent(audio, 'seeked', 2000);
        audio.currentTime = from;
        await seeked;
      }
      if (token !== transport.startToken) return;
      if (audio.paused) {
        try { await audio.play(); } catch (error) {
          if (token !== transport.startToken) return;
          console.warn('Original audio could not start', error);
          transport.position = from;
          setTransportState('paused', { announce: false });
          tabAnnounce(`Could not play the captured audio: ${error?.message || error}`);
          return;
        }
      }
    }
    if (ctx.state !== 'running') { try { await ctx.resume(); } catch {} }
    if (token !== transport.startToken) return;
    transport.clock = 'media';
    transport.anchor = { ctxT: ctx.currentTime, mediaT: audio.currentTime, rate }; // §3.6.2 the pair
  } else {
    if (transport.audio && !transport.audio.paused) transport.audio.pause();
    if (ctx.state !== 'running') { try { await ctx.resume(); } catch {} }
    if (token !== transport.startToken) return;
    transport.clock = 'ctx'; // §3.6.4
    transport.anchor = { ctxT: ctx.currentTime + TRANSPORT_START_LATENCY, mediaT: from, rate };
  }
  transport.lastPos = transport.anchor.mediaT;
  beginSynthEpoch(transport.anchor.mediaT);
  startTransportTimers();
  if (transport.sync && !wasPlaying) transport.sync.runStartedAt = performance.now();
}

function transportPause({ announce = true } = {}) {
  if (transport.state !== 'playing') return;
  transport.position = transportNow();
  transport.startToken++;
  stopTransportTimers();
  stopSynth({ immediate: true });
  if (transport.audio && !transport.audio.paused) transport.audio.pause();
  transport.anchor = null;
  reportSync('pause');
  setTransportState('paused', { announce });
}

function transportFinish() {
  transport.startToken++;
  stopTransportTimers();
  stopSynth({ immediate: false });
  if (transport.audio && !transport.audio.paused) transport.audio.pause();
  transport.anchor = null;
  transport.position = transport.duration;
  reportSync('finished');
  setTransportState('ended');
}

function transportTogglePlay() {
  if (!transport.source || transport.state === 'loading') return;
  if (transport.state === 'playing') { transportPause(); return; }
  // §3.2 Ended: next Play starts at 0 or the loop start
  const from = transport.state === 'ended' ? TC.restartPosition(transport.loop) : transport.position;
  if (transport.sync) resetSyncRun();
  void transportPlayFrom(from);
}

/** §3.1 Stop: pause and go back to the loop start (or 0:00). */
function transportStop() {
  const target = TC.restartPosition(transport.loop);
  if (transport.state === 'playing') transportPause({ announce: false });
  transport.position = target;
  tabHighlightAt(null);
  setTransportState(transport.state === 'loading' ? 'loading' : target > 0 ? 'paused' : 'ready', { announce: false });
  tabAnnounce(`Stopped at ${TC.formatClock(target)}`);
}

function transportSeek(t) {
  if (transport.state === 'loading' || !transport.source) return;
  const target = TC.clampSeek(t, transport.duration);
  if (transport.state === 'playing') { void transportPlayFrom(target); return; }
  transport.position = target;
  if (transport.state === 'ended' || transport.state === 'ready') setTransportState(target > 0 ? 'paused' : 'ready', { announce: false });
  else renderTransport();
  tabHighlightAt(target);
  updatePlayhead(target, { follow: false });
}

function transportSetRate(rate) {
  const r = TC.clampSpeed(rate);
  if (r === transport.rate) { renderTransport(); return; }
  transport.rate = r;
  if (transport.state === 'playing' && transport.anchor) {
    // §3.2 a change applies within 100 ms without stopping: re-anchor at the current position
    const ctx = transport.ctx;
    stopSynth({ immediate: true });
    if (transport.clock === 'media' && transport.audio) {
      transport.audio.playbackRate = r;
      transport.anchor = { ctxT: ctx.currentTime, mediaT: transport.audio.currentTime, rate: r };
    } else {
      const pos = transportNow();
      transport.anchor = { ctxT: ctx.currentTime + 0.005, mediaT: pos, rate: r };
    }
    beginSynthEpoch(transport.anchor.mediaT);
  }
  renderTransport();
  // UX-07 (§7.3): dragging the slider or holding - / = fires many changes; announce only the value it settles on
  clearTimeout(transport.rateAnnounceTimer);
  transport.rateAnnounceTimer = setTimeout(() => {
    if (transport.state === 'playing') announcePlaying();
    else tabAnnounce(`Speed ${TC.formatRate(transport.rate)}`);
  }, RATE_ANNOUNCE_DELAY_MS);
}

function transportSetSource(source) {
  const avail = TC.sourceAvailability(transport.hasAudio, transport.hasNotes);
  if (!avail[source] || source === transport.source) { renderTransport(); return; }
  transport.source = source;
  if (transport.state === 'playing') {
    void transportPlayFrom(transportNow());
    announcePlaying();
  } else {
    tabAnnounce(`Source: ${TC.SOURCE_LABELS[source]}`);
  }
  renderTransport();
}

function transportSetVoice(id) {
  if (!transcriptionVoices.has(id)) return;
  transport.voiceId = id;
  if (transport.state === 'playing' && transport.anchor && TC.sourceUsesSynth(transport.source)) {
    const pos = transportNow();
    stopSynth({ immediate: true });
    beginSynthEpoch(pos);
  }
}

/** §3.4 set / change / clear the loop. A new or re-enabled loop outside the playhead jumps to its start. */
function transportSetLoop(loop, { announce = true, jump = true } = {}) {
  transport.loop = loop ? TC.clampLoop(loop, transport.duration) : null;
  transport.pendingLoopStart = null;
  renderLoopBands();
  if (transport.state === 'playing' && transport.anchor) {
    const pos = transportNow();
    const target = jump ? TC.seekForLoop(pos, transport.loop) : null;
    if (target !== null) void transportPlayFrom(target);
    else if (transport.epoch) { // the new loop end bounds the schedule
      stopSynth({ immediate: !!transport.epoch.voice.continuous });
      beginSynthEpoch(pos);
    }
  } else if (jump) {
    const target = TC.seekForLoop(transport.position, transport.loop);
    if (target !== null) transportSeek(target);
  }
  renderTransport();
  if (!announce) return;
  if (!transport.loop) tabAnnounce('Loop cleared');
  else tabAnnounce(`Loop ${transport.loop.on ? 'on' : 'off'}, ${TC.formatLoop(transport.loop)}`);
}

function transportToggleLoop() {
  if (!transport.loop) return;
  transportSetLoop({ ...transport.loop, on: !transport.loop.on });
}

function transportLoopPoint(which) {
  const next = TC.setLoopPoint({ loop: transport.loop, pendingStart: transport.pendingLoopStart }, which, transportNow(), transport.duration);
  if (next.loop) transportSetLoop(next.loop, { jump: false });
  else {
    transport.pendingLoopStart = next.pendingStart;
    tabAnnounce(`Loop start set at ${TC.formatTime(next.pendingStart)}. Press B to set the end.`);
  }
}

// ------------------------------------------------------------------ timers, drift, frame loop

function startTransportTimers() {
  stopTransportTimers();
  transport.tickTimer = setInterval(transportTick, TRANSPORT_TICK_MS);
  if (transport.clock === 'media') transport.driftTimer = setInterval(checkDrift, TC.CONSTANTS.DRIFT_CHECK_MS);
  if (transport.sync && transport.clock === 'media') transport.sync.timer = setInterval(sampleSync, 5);
  transport.raf = requestAnimationFrame(transportFrame);
}

function stopTransportTimers() {
  clearInterval(transport.tickTimer);
  clearInterval(transport.driftTimer);
  if (transport.sync) clearInterval(transport.sync.timer);
  cancelAnimationFrame(transport.raf);
  transport.tickTimer = transport.driftTimer = null;
  transport.raf = 0;
}

/** Background-safe tick: scheduling plus the wrap / end checks (rAF stops in hidden tabs). */
function transportTick() {
  scheduleAhead();
  checkWrapOrEnd();
}

function transportFrame() {
  if (transport.state !== 'playing') return;
  checkWrapOrEnd();
  if (transport.state !== 'playing') return;
  const pos = transportNow();
  renderTime(pos);
  tabHighlightAt(pos); // §2.8
  updatePlayhead(pos, { follow: true });
  transport.raf = requestAnimationFrame(transportFrame);
}

function checkWrapOrEnd() {
  if (transport.state !== 'playing' || !transport.anchor) return;
  const pos = transportNow();
  if (TC.shouldWrap(transport.lastPos, pos, transport.loop)) { // §3.4 loop wrap
    transport.lastPos = transport.loop.start;
    if (transport.sync) reportSync('loop wrap', { quiet: true });
    void transportPlayFrom(transport.loop.start);
    return;
  }
  transport.lastPos = pos;
  if (pos >= transport.duration - 0.005) transportFinish();
}

/** §3.6.3 every 250 ms: media clock vs the anchor's projection; re-schedule over 30 ms. */
function checkDrift() {
  if (transport.state !== 'playing' || transport.clock !== 'media' || !transport.anchor || !transport.audio) return;
  const ctx = transport.ctx;
  const mediaNow = transport.audio.currentTime;
  const ctxNow = ctx.currentTime;
  const drift = TC.driftOf(transport.anchor, mediaNow, ctxNow);
  if (transport.sync) transport.sync.drifts.push(drift);
  const limit = TC.driftLimit(transport.anchor.settled);
  transport.anchor.settled = true;
  if (!TC.needsReschedule(drift, limit)) return;
  // Small drift: notes the old anchor already started (media time < its view of now) ring on and
  // the rest move to the new anchor, so nothing is cut or played twice. Large drift (a media
  // stall or jump) or a continuous voice: restart the synth at the media position.
  const cursor = TC.mediaAt(transport.anchor, ctxNow);
  const voice = transport.epoch?.voice;
  const restart = !!voice?.continuous || Math.abs(drift) > 0.5;
  stopSynth({ immediate: restart });
  transport.anchor = { ctxT: ctxNow, mediaT: mediaNow, rate: transport.anchor.rate, settled: true };
  if (transport.sync) transport.sync.reschedules += 1;
  beginSynthEpoch(restart ? mediaNow : cursor);
}

// ------------------------------------------------------------------ ?synccheck=1 (§3.6.6)

function resetSyncRun() {
  if (!transport.sync) return;
  Object.assign(transport.sync, { errors: [], drifts: [], reschedules: 0, pending: [], lastReport: performance.now() });
}

/** For each scheduled note: note.start − audio.currentTime, measured at its `when` (late sampling compensated). */
function sampleSync() {
  const s = transport.sync;
  if (!s || transport.state !== 'playing' || transport.clock !== 'media' || !transport.audio) return;
  const ctxNow = transport.ctx.currentTime;
  const mediaNow = transport.audio.currentTime;
  const rate = transport.anchor?.rate || transport.rate;
  let n = 0;
  while (n < s.pending.length && s.pending[n].when <= ctxNow) {
    const p = s.pending[n++];
    const late = ctxNow - p.when;
    if (late > 0.05) continue; // sampled too late (timer throttled): not a fair measurement
    s.errors.push(p.start - (mediaNow - late * rate));
  }
  if (n) s.pending.splice(0, n);
  if (performance.now() - s.lastReport > 10000) reportSync('progress', { quiet: true });
}

function reportSync(reason, { quiet = false } = {}) {
  const s = transport.sync;
  if (!s) return;
  s.lastReport = performance.now();
  const notes = TC.syncStats(s.errors);
  const drift = TC.syncStats(s.drifts);
  const report = {
    reason, source: transport.source, voice: transport.voiceId, rate: transport.rate,
    notes: notes.n, noteErrorP50Ms: notes.p50Ms, noteErrorP95Ms: notes.p95Ms, noteErrorMaxMs: notes.maxMs,
    targetP95Under50ms: notes.within50msP95, targetMaxUnder80ms: notes.within80msMax,
    driftChecks: drift.n, driftP50Ms: drift.p50Ms, driftP95Ms: drift.p95Ms, driftMaxMs: drift.maxMs,
    reschedules: s.reschedules,
  };
  s.last = report;
  (quiet ? console.debug : console.info)('[synccheck]', JSON.stringify(report));
}

if (SYNC_CHECK) {
  transport.sync = { errors: [], drifts: [], reschedules: 0, pending: [], timer: null, lastReport: 0, last: null };
  window.transportSyncReport = () => { reportSync('manual'); return transport.sync.last; };
}

// ------------------------------------------------------------------ rendering

function setTransportState(state, { announce = true } = {}) {
  transport.state = state;
  renderTransport();
  if (state !== 'playing') {
    renderTime(transport.position);
    updatePlayhead(transport.position, { follow: false });
    if (state === 'ready') tabHighlightAt(null);
  }
  if (!announce) return;
  if (state === 'playing') announcePlaying();
  else if (state === 'paused') tabAnnounce(`Paused at ${TC.formatClock(transport.position)}`);
  else if (state === 'ended') tabAnnounce('Finished');
}

function announcePlaying() {
  tabAnnounce(`Playing ${TC.SOURCE_LABELS[transport.source] || ''} at ${TC.formatRate(transport.rate)}`);
}

function renderTime(pos) {
  const out = $('#transportTime');
  if (out) out.textContent = TC.formatReadout(pos, transport.duration);
}

function renderTransport() {
  const loading = transport.state === 'loading' || !transport.source;
  const playing = transport.state === 'playing';
  const play = $('#transportPlay');
  if (!play) return;
  play.disabled = loading;
  play.setAttribute('aria-label', playing ? 'Pause' : 'Play'); // §3.1
  play.querySelector('.transportIcon').textContent = playing ? '❚❚' : '▶';
  $('#transportStop').disabled = loading || TC.stopDisabled(playing, transport.position, transport.loop);

  const avail = TC.sourceAvailability(transport.hasAudio, transport.hasNotes);
  document.querySelectorAll('input[name="transportSource"]').forEach(input => {
    const enabled = !loading && avail[input.value];
    input.disabled = !enabled;
    input.checked = input.value === transport.source;
    const label = input.closest('label');
    const why = input.value !== 'transcription' && !transport.hasAudio ? TC.NO_AUDIO_TITLE
      : input.value !== 'original' && !transport.hasNotes ? 'No notes were detected in this capture.' : '';
    if (label) label.title = enabled ? '' : why;
  });

  const speed = $('#transportSpeed');
  speed.disabled = loading;
  speed.value = String(transport.rate);
  speed.setAttribute('aria-valuetext', TC.formatRate(transport.rate));
  $('#transportSpeedText').textContent = TC.formatRate(transport.rate);

  const loopBtn = $('#transportLoop');
  const hasLoop = !!transport.loop;
  loopBtn.disabled = loading || !hasLoop;
  loopBtn.setAttribute('aria-pressed', hasLoop && transport.loop.on ? 'true' : 'false');
  $('#transportLoopClear').disabled = loading || !hasLoop;
  $('#transportLoopText').textContent = hasLoop ? TC.formatLoop(transport.loop) : 'Drag on the TAB';
  $('#transport').dataset.state = transport.state;
}

// ------------------------------------------------------------------ TAB: playhead, loop bands, follow (§3.3, §3.4)

function lineIndexAt(t) {
  const lines = tabLayout?.lines || [];
  if (!lines.length) return -1;
  let lo = 0; let hi = lines.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lines[mid].start <= t + 1e-9) lo = mid; else hi = mid - 1; }
  return lo;
}

function lineSvg(index) {
  return document.querySelector(`#tabLines svg.tabLine[data-line="${index}"]`);
}

function updatePlayhead(t, { follow }) {
  const lines = tabLayout?.lines || [];
  const old = document.querySelector('#tabLines .tabPlayhead');
  const visible = lines.length && (transport.state === 'playing' || transport.state === 'paused' || transport.state === 'ended' || t > 0);
  if (!visible) { old?.remove(); transport.playheadLine = -1; return; }
  const index = lineIndexAt(t);
  const line = lines[index];
  const svg = lineSvg(index);
  if (!line || !svg) return;
  const g = tabLayout.geometry;
  const x = Math.round(TabLayout.timeToX(line, Math.min(t, line.end), tabLayout) * 10) / 10;
  let node = old;
  if (!node) node = el('line', { class: 'tabPlayhead', 'aria-hidden': 'true' });
  if (node.parentNode !== svg) svg.append(node);
  node.setAttribute('x1', x); node.setAttribute('x2', x);
  node.setAttribute('y1', g.staffTop - 6); node.setAttribute('y2', g.rhythmY2); // §3.3 6 px above string 1 to the rhythm row bottom
  if (index !== transport.playheadLine) {
    transport.playheadLine = index;
    if (follow) followLine(svg);
  }
}

/** §3.3 scroll a line that is not fully visible above the transport bar to 96 px from the top. */
function followLine(svg) {
  if (performance.now() < transport.followPausedUntil) return;
  const rect = svg.getBoundingClientRect();
  const bar = $('#transport')?.getBoundingClientRect();
  const bottomLimit = bar && getComputedStyle($('#transport')).position === 'fixed' ? bar.top : window.innerHeight; // a static bar (very short window) does not cover the page
  if (rect.top >= 0 && rect.bottom <= bottomLimit) return;
  const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  transport.programmaticScrollUntil = performance.now() + (reduce ? 150 : 1000);
  window.scrollTo({ top: window.scrollY + rect.top - TC.CONSTANTS.FOLLOW_TOP_PX, behavior: reduce ? 'auto' : 'smooth' });
}

function pauseFollow() {
  transport.followPausedUntil = performance.now() + TC.CONSTANTS.FOLLOW_PAUSE_MS;
}

function renderLoopBands(loop = transport.loop) {
  document.querySelectorAll('#tabLines .tabLoop').forEach(node => node.remove());
  if (!loop || !tabLayout?.lines?.length) return;
  const g = tabLayout.geometry;
  const y1 = g.staffTop - 6;
  const h = g.rhythmY2 - y1;
  for (const line of tabLayout.lines) {
    if (loop.end <= line.start || loop.start >= line.end) continue;
    const svg = lineSvg(line.index);
    if (!svg) continue;
    const x1 = TabLayout.timeToX(line, Math.max(loop.start, line.start), tabLayout);
    const x2 = TabLayout.timeToX(line, Math.min(loop.end, line.end), tabLayout);
    const band = el('rect', { class: `tabLoop tabLoopBand${loop.on ? '' : ' off'}`, x: tabRound(x1), y: y1, width: tabRound(Math.max(1, x2 - x1)), height: h, 'aria-hidden': 'true' });
    // behind the sustains, knockouts and glyphs; above the strings
    svg.insertBefore(band, svg.querySelector('.tabSustain, .tabEvent') || null);
    const handles = el('g', { class: 'tabLoop', 'aria-hidden': 'true' });
    if (loop.start >= line.start && loop.start < line.end) handles.append(el('rect', { class: 'tabLoopHandle', 'data-handle': 'start', x: tabRound(x1 - 4), y: y1, width: 8, height: h, rx: 2 }));
    if (loop.end > line.start && loop.end <= line.end + 1e-6) handles.append(el('rect', { class: 'tabLoopHandle', 'data-handle': 'end', x: tabRound(x2 - 4), y: y1, width: 8, height: h, rx: 2 }));
    if (handles.childNodes.length) svg.append(handles);
  }
}

/** Called by renderTab after every (re)layout: the line SVGs are new. */
function transportOnTabRendered() {
  if (!transport.wired) return;
  transport.playheadLine = -1;
  renderLoopBands();
  updatePlayhead(transportNow(), { follow: false });
}

function pointerTime(svg, clientX) {
  const line = tabLayout?.lines?.[Number(svg?.dataset?.line)];
  if (!line) return null;
  const rect = svg.getBoundingClientRect();
  const scale = rect.width > 0 ? tabLayout.width / rect.width : 1;
  return TabLayout.xToTime(line, (clientX - rect.left) * scale, tabLayout);
}

function svgAtPoint(x, y) {
  return document.elementFromPoint(x, y)?.closest?.('#tabLines svg.tabLine') || null;
}

function dragLoop(drag, t) {
  const opts = { beatTimes: transport.beatTimes, duration: transport.duration };
  if (drag.handle && transport.loop) {
    const fixed = drag.handle === 'start' ? transport.loop.end : transport.loop.start;
    return TC.loopFromDrag(fixed, t, opts);
  }
  return TC.loopFromDrag(drag.t0, t, opts);
}

/** §2.8 click (< 6 px) seeks; drag (>= 6 px) sets a loop, may cross lines; handles move one end. */
function wireTabPointer(container) {
  let drag = null;
  container.addEventListener('pointerdown', event => {
    if (event.button !== 0 || transport.state === 'loading' || !transport.source) return;
    const svg = event.target.closest?.('svg.tabLine');
    const t0 = pointerTime(svg, event.clientX);
    if (t0 === null) return;
    const handle = event.target.closest?.('.tabLoopHandle')?.dataset.handle || null;
    drag = { id: event.pointerId, x0: event.clientX, y0: event.clientY, t0, handle, moved: false, svg, preview: null };
    try { container.setPointerCapture(event.pointerId); } catch {}
  });
  container.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.x0, event.clientY - drag.y0) < TC.CONSTANTS.DRAG_THRESHOLD_PX) return;
    drag.moved = true;
    drag.svg = svgAtPoint(event.clientX, event.clientY) || drag.svg;
    const t = pointerTime(drag.svg, event.clientX);
    if (t === null) return;
    drag.preview = dragLoop(drag, t);
    if (drag.preview) renderLoopBands(drag.preview);
  });
  const end = (event, cancelled) => {
    if (!drag || event.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    try { container.releasePointerCapture(event.pointerId); } catch {}
    if (cancelled) { renderLoopBands(); return; }
    if (!d.moved) { transportSeek(d.t0); return; }
    const svg = svgAtPoint(event.clientX, event.clientY) || d.svg;
    const t = pointerTime(svg, event.clientX);
    const loop = t === null ? d.preview : dragLoop(d, t);
    if (loop) transportSetLoop(loop); // §3.4 setting a loop turns Loop on
    else renderLoopBands();
  };
  container.addEventListener('pointerup', event => end(event, false));
  container.addEventListener('pointercancel', event => end(event, true));
  container.addEventListener('tabseek', event => transportSeek(event.detail?.t)); // §7.5 Enter on the TAB cursor
}

/** §7.2 Shift + ← / → in the TAB: extend a loop selection from the cursor (snapped like a drag). */
function extendTabLoop(fromIndex, toIndex) {
  const from = tabEventList[fromIndex];
  const to = tabEventList[toIndex];
  if (!from || !to || transport.state === 'loading') return;
  if (tabLoopAnchorT === null) tabLoopAnchorT = from.t;
  const loop = TC.loopFromDrag(tabLoopAnchorT, to.t, { beatTimes: transport.beatTimes, duration: transport.duration });
  if (loop) transportSetLoop(loop, { announce: false, jump: false });
}

// ------------------------------------------------------------------ keyboard (§3.5)

const SHORTCUT_ACTIONS = {
  togglePlay: () => transportTogglePlay(),
  seekBack: () => transportSeek(TC.stepSeekTarget(transportNow(), -1, transport.duration)),
  seekForward: () => transportSeek(TC.stepSeekTarget(transportNow(), +1, transport.duration)),
  seekBarBack: () => transportSeek(TC.barSeekTarget(transportNow(), -1, transport.quarterTimes, transport.duration)),
  seekBarForward: () => transportSeek(TC.barSeekTarget(transportNow(), +1, transport.quarterTimes, transport.duration)),
  home: () => transportSeek(TC.restartPosition(transport.loop)),
  sourceOriginal: () => transportSetSource('original'),
  sourceTranscription: () => transportSetSource('transcription'),
  sourceBoth: () => transportSetSource('both'),
  speedDown: () => transportSetRate(TC.stepSpeed(transport.rate, -1)),
  speedUp: () => transportSetRate(TC.stepSpeed(transport.rate, +1)),
  loopStart: () => transportLoopPoint('A'),
  loopEnd: () => transportLoopPoint('B'),
  loopToggle: () => transportToggleLoop(),
  loopClear: () => {
    if (transport.loop || transport.pendingLoopStart !== null) transportSetLoop(null, { jump: false });
  },
  help: () => {
    const dialog = $('#shortcutsDialog');
    if (dialog && !dialog.open) dialog.showModal();
  },
};

function onTransportKeydown(event) {
  const target = event.target instanceof Element ? event.target : document.body;
  // UX-07 (1.4.13 / §7.5): Esc first closes an open TAB tooltip, including one opened by hover; only then it clears the loop.
  if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('dialog[open]')) {
    const tooltip = $('#tabTooltip');
    if (tooltip && !tooltip.hidden) { hideTabTooltip(); event.preventDefault(); return; }
  }
  const action = TC.keyAction({
    key: event.key, shiftKey: event.shiftKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey,
    targetTag: target.tagName, targetEditable: target.isContentEditable,
    inTab: !!target.closest?.('#tabLines'),
    dialogOpen: !!document.querySelector('dialog[open]'),
    defaultPrevented: event.defaultPrevented,
  });
  if (!action) return;
  if (action !== 'help' && (transport.state === 'loading' || !transport.source)) return;
  event.preventDefault();
  SHORTCUT_ACTIONS[action]();
}

// ------------------------------------------------------------------ voice select (Diagnostics → Test playback)

function refreshVoiceSelect() {
  const select = document.querySelector('#transcriptionVoice');
  if (!select) return;
  const current = transport.voiceId;
  select.textContent = '';
  for (const voice of transcriptionVoices.values()) {
    const option = document.createElement('option');
    option.value = voice.id;
    option.textContent = voice.id === 'guitar' && result?.instrument === 'flute' ? 'Flute' : voice.label;
    if (voice.title) option.title = voice.title;
    select.append(option);
  }
  select.value = transcriptionVoices.has(current) ? current : 'guitar';
}

// ------------------------------------------------------------------ init

function initTransport(res) {
  const blob = res?.captured_audio_blob;
  transport.hasAudio = blob instanceof Blob && blob.size > 0;
  transport.notes = (Array.isArray(res?.notes) ? res.notes : [])
    .filter(n => Number.isFinite(Number(n?.start)) && Number.isFinite(Number(n?.midi)))
    .map(n => (typeof n.start === 'number' ? n : { ...n, start: Number(n.start), end: Number(n.end) }))
    .sort((a, b) => a.start - b.start || a.midi - b.midi);
  transport.hasNotes = transport.notes.length > 0;
  const lastEnd = transport.notes.reduce((m, n) => Math.max(m, Number(n.end) || n.start), 0);
  transport.duration = Number(res?.duration_seconds) > 0 ? Number(res.duration_seconds) : lastEnd;
  transport.beatTimes = TabLayout.tempoKnown(res) && res.instrument !== 'flute' ? res.summary.tempo.beatTimes.map(Number).filter(Number.isFinite) : null;
  transport.quarterTimes = tabLayout?.tempo?.quarterTimes || null;
  transport.source = TC.defaultSource(transport.hasAudio, transport.hasNotes); // Q3: Both when audio exists
  transport.voiceId = 'guitar'; // §4.2 reset to Guitar on reload

  if (transport.hasAudio) {
    const audio = new Audio();
    audio.preload = 'auto';
    audio.preservesPitch = true; // §3.6.1
    transport.audioUrl = URL.createObjectURL(blob);
    audio.src = transport.audioUrl;
    audio.addEventListener('ended', () => {
      if (transport.state === 'playing' && transport.clock === 'media' && !TC.loopActive(transport.loop)) transportFinish();
    });
    audio.addEventListener('error', () => {
      // unplayable blob: fall back to the transcription only
      transport.hasAudio = false;
      if (TC.sourceUsesMedia(transport.source)) {
        if (transport.state === 'playing') transportPause({ announce: false });
        transport.source = TC.defaultSource(false, transport.hasNotes);
      }
      renderTransport();
      tabAnnounce('The captured audio could not be decoded; playing the transcription only.');
    });
    transport.audio = audio;
    window.addEventListener('beforeunload', () => URL.revokeObjectURL(transport.audioUrl));
    initIsolatedTrack(res, audio);
  }

  if (!transport.wired) {
    transport.wired = true;
    $('#transportPlay').addEventListener('click', transportTogglePlay);
    $('#transportStop').addEventListener('click', transportStop);
    document.querySelectorAll('input[name="transportSource"]').forEach(input => {
      input.addEventListener('change', () => { if (input.checked) transportSetSource(input.value); });
    });
    $('#transportSpeed').addEventListener('input', event => transportSetRate(Number(event.target.value)));
    $('#transportLoop').addEventListener('click', transportToggleLoop);
    $('#transportLoopClear').addEventListener('click', () => transportSetLoop(null, { jump: false }));
    $('#transcriptionVoice')?.addEventListener('change', event => transportSetVoice(event.target.value));
    document.addEventListener('keydown', onTransportKeydown);
    // §3.3 a manual wheel, touch or scrollbar scroll pauses follow for 5 s
    window.addEventListener('wheel', pauseFollow, { passive: true });
    window.addEventListener('touchmove', pauseFollow, { passive: true });
    window.addEventListener('scroll', () => { if (performance.now() > transport.programmaticScrollUntil) pauseFollow(); }, { passive: true });
    window.addEventListener('scrollend', () => { transport.programmaticScrollUntil = 0; });
    const lines = $('#tabLines');
    if (lines) wireTabPointer(lines);
  }
  refreshVoiceSelect();
  transport.position = 0;
  setTransportState(transport.source ? 'ready' : 'loading', { announce: false });
  renderTime(0);
  transportOnTabRendered();
}

// Guitar isolation (beta): when the capture was analysed with "Isolate guitar" on, the result also
// holds the separator's guitar estimate (isolated_audio_blob, WAV, same timeline as the capture).
// The "Original audio" choice swaps what Original/Both play, keeping the position; switching while
// playing pauses first. Downloads offers the WAV.
function initIsolatedTrack(res, audio) {
  const blob = res?.isolated_audio_blob;
  const field = $('#transportTrackField');
  const select = $('#transportTrack');
  const download = $('#downloadIsolatedAudio');
  if (!(blob instanceof Blob) || blob.size === 0 || !field || !select) return;
  const capturedUrl = transport.audioUrl;
  const isolatedUrl = URL.createObjectURL(blob);
  window.addEventListener('beforeunload', () => URL.revokeObjectURL(isolatedUrl));
  field.hidden = false;
  select.value = 'captured';
  select.addEventListener('change', () => {
    if (transport.state === 'playing') transportPause({ announce: false });
    const at = Number(transport.position) || 0;
    const url = select.value === 'isolated' ? isolatedUrl : capturedUrl;
    if (audio.src === url) return;
    audio.addEventListener('loadedmetadata', () => { try { audio.currentTime = at; } catch { /* keep 0 */ } }, { once: true });
    audio.src = url;
    audio.load();
    tabAnnounce(select.value === 'isolated' ? 'Original now plays the isolated guitar.' : 'Original now plays the captured mix.');
  });
  if (download) {
    download.hidden = false;
    download.addEventListener('click', () => {
      const a = document.createElement('a');
      a.href = isolatedUrl;
      a.download = `${String(res.benchmark?.videoId || 'capture').replace(/[^a-z0-9-_]+/gi, '-')}-isolated-guitar.wav`;
      a.click();
    });
  }
}

/** No result: keep Diagnostics honest and the buttons that need data disabled. */
function diagnosticsUnavailable(message) {
  const list = document.querySelector('#runSummary');
  if (list) { list.textContent = ''; const row = document.createElement('div'); const dd = document.createElement('dd'); dd.textContent = message; row.append(dd); list.append(row); }
  document.querySelectorAll('#diagnostics button').forEach(b => { b.disabled = true; });
  const voice = document.querySelector('#transcriptionVoice');
  if (voice) voice.disabled = true;
}

function transportUnavailable(message) {
  transport.state = 'loading';
  transport.source = null;
  renderTransport();
  const time = $('#transportTime');
  if (time) time.textContent = TC.formatReadout(0, 0);
  if (message) tabAnnounce(message);
}

// UX-07 (2.4.11): the fixed transport can wrap at zoom / text spacing; CSS reads its real height
// for the bottom spacer and scroll-padding, so a focused control is never hidden under it.
(() => {
  const bar = document.querySelector('#transport');
  if (!bar) return;
  const publish = () => document.documentElement.style.setProperty('--transport-h', `${Math.ceil(bar.getBoundingClientRect().height)}px`);
  publish();
  if (typeof ResizeObserver === 'function') new ResizeObserver(publish).observe(bar);
  else window.addEventListener('resize', publish);
})();

(async () => {
  renderTransport(); // §3.2 Loading: everything disabled
  try {
    result = await loadSharedResult();
  } catch (error) {
    renderTabMessage(TabLayout.MESSAGES.loadError.replace('{message}', error?.message || String(error)), null, { alert: true }); // §1
    diagnosticsUnavailable(`Could not load the result: ${error?.message || String(error)}`);
    transportUnavailable();
    return;
  }

  if (!result) {
    renderTabMessage(TabLayout.MESSAGES.noResult); // §1
    diagnosticsUnavailable(TabLayout.MESSAGES.noResult);
    transportUnavailable();
    return;
  }

  renderResultHeader(TabLayout.buildHeader(result)); // §1 header + notice
  renderChords(result); // CHORD-01
  renderTab(); // §2
  window.addEventListener('resize', scheduleTabRelayout); // §2.10
  renderTable(result.notes || [], result.instrument);
  initTransport(result); // §3
  renderRunSummary(result); // §4
  document.querySelector('#downloadJson').disabled = false;
  const critic = document.querySelector('#criticPart');
  if (critic) critic.hidden = result.instrument !== 'guitar'; // §4 part 3: hidden for flute
  const midiButton = document.querySelector('#downloadMidi');
  midiButton.hidden = !result.midi_base64; // §4 part 5: only if midi_base64 is not null

  document.querySelector('#downloadJson').addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' }));
    downloadData('music-notes.json', url);
  });

  document.querySelector('#downloadMidi').addEventListener('click', () => {
    if (!result.midi_base64) return;
    downloadData('music-notes.mid', b64ToBlobUrl(result.midi_base64, 'audio/midi'));
  });
})();
