import {
  FINISHED, HOUSE, KINDS, LAND_TYPES, MARKETS, MIN_SAMPLE, PART_TYPES, PHASES, TYPE_IDS, analyse, defaultState, housesByLand, loadDetails,
  loadItems, loadOlder, loadStore, median, metricValue, quarterLabel, regions, select, unfinished, usualRatio,
} from './store.js';
import { METRICS, count, dealWord, euros, money, percent, perM2, ratio } from './scale.js';
import { BASES } from './cadastre.js';
import { SalesMap } from './map.js';
import { hideTip, histogram, lineChart, showTip, stackedColumns, table } from './charts.js';

const $ = (id) => document.getElementById(id);
const seriesColor = (t) => `var(--s${t})`;
const LAND_GROUPS = new Set([3, 4, 5, 6]);
const TIP_DEALS = 5;   // sales listed in the tooltip of a shared point
const TIP_FACTS = 7;   // facts about a single sale; its panel shows them all
const MAX_ROWS = 200;  // parcels and parts listed for one sale

let store, state, map, lists, stats, analysis;
let stackBy = 'n';
let rankBy = 'em';
let playTimer = null;

const themeNow = () => {
  const explicit = document.documentElement.dataset.theme;
  if (explicit) return explicit;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
};

function formatDate(stamp) {
  return `${Number(stamp.slice(6, 8))}. ${Number(stamp.slice(4, 6))}. ${stamp.slice(0, 4)}`;
}

// The date a sale reached ETN, kept as days before the newest entry.
function entryDate(age) {
  const stamp = store.meta.lastEntry;
  const day = new Date(Date.UTC(Number(stamp.slice(0, 4)), Number(stamp.slice(4, 6)) - 1, Number(stamp.slice(6, 8)) - age));
  return `${day.getUTCDate()}. ${day.getUTCMonth() + 1}. ${day.getUTCFullYear()}`;
}

const yearLabel = (y) => {
  const partial = y === store.lastYear && (store.meta.lastMonth % 12 !== 11 || store.firstPartialQuarter <= (y - store.firstYear) * 4 + 3);
  return `${y}${partial ? '*' : ''}`;
};

const typeName = (t) => store.meta.types[t];

function areaName(area) {
  if (!area) return 'Slovenija';
  if (area.level === 'o') return store.meta.municipalities[area.id];
  const home = store.meta.municipalities[store.meta.cadastralMunicipality[area.id]];
  return `${home ? `${home}, ` : ''}k. o. ${store.meta.cadastral[area.id]}`;
}

/* URL ------------------------------------------------------------------ */

const SETS = { t: 'types', k: 'kinds', r: 'markets', f: 'phases', c: 'constructions', b: 'buildingTypes' };
const NUMS = { a0: 'minArea', a1: 'maxArea', z0: 'minLand', z1: 'maxLand', p0: 'minPrice', p1: 'maxPrice' };

function writeHash() {
  const d = defaultState(store);
  const q = new URLSearchParams();
  for (const [key, name] of Object.entries(SETS)) {
    const now = [...state[name]].sort().join(','), base = [...d[name]].sort().join(',');
    if (now !== base) q.set(key, now);
  }
  if (state.y0 !== d.y0 || state.y1 !== d.y1) q.set('y', `${state.y0}-${state.y1}`);
  if (state.b0 !== d.b0 || state.b1 !== d.b1) q.set('i', `${state.b0}-${state.b1}`);
  if (state.fresh) q.set('n', state.fresh);
  for (const [key, name] of Object.entries(NUMS)) if (state[name] !== null) q.set(key, state[name]);
  if (state.build !== 'all') q.set('g', state.build);
  if (state.includePart) q.set('dp', 1);
  if (state.includeBundle) q.set('pk', 1);
  if (state.area) q.set('a', `${state.area.level}${state.area.id}`);
  if (state.mode !== 'heat') q.set('m', state.mode);
  if (state.metric !== 'em') q.set('x', state.metric);
  if (state.level !== 'o') q.set('l', state.level);
  if (state.base !== 'map') q.set('s', state.base);
  if (!state.parcels) q.set('bp', 1);
  const hash = q.toString();
  history.replaceState(null, '', hash ? `#${hash}` : location.pathname + location.search);
}

function readHash() {
  const q = new URLSearchParams(location.hash.slice(1));
  const numbers = (text) => text.split(',').filter(Boolean).map(Number).filter(Number.isFinite);
  for (const [key, name] of Object.entries(SETS)) if (q.has(key)) state[name] = new Set(numbers(q.get(key)));
  if (q.has('y')) {
    const [a, b] = q.get('y').split('-').map(Number);
    if (a >= store.firstYear && b <= store.lastYear && a <= b) { state.y0 = a; state.y1 = b; }
  }
  if (q.has('i')) {
    const [a, b] = q.get('i').split('-').map(Number);
    if (a >= store.builtMin && b <= store.builtMax && a <= b) { state.b0 = a; state.b1 = b; }
  }
  if (['7', '30'].includes(q.get('n'))) state.fresh = Number(q.get('n'));
  for (const [key, name] of Object.entries(NUMS)) if (q.has(key)) state[name] = Number(q.get(key));
  if (['new', 'used'].includes(q.get('g'))) state.build = q.get('g');
  state.includePart = q.has('dp');
  state.includeBundle = q.has('pk');
  const area = /^([ok])(\d+)$/.exec(q.get('a') || '');
  if (area) state.area = { level: area[1], id: Number(area[2]) };
  if (['areas', 'points'].includes(q.get('m'))) state.mode = q.get('m');
  if (METRICS[q.get('x')]) state.metric = q.get('x');
  if (q.get('l') === 'k') state.level = 'k';
  if (Object.hasOwn(BASES, q.get('s'))) state.base = q.get('s');
  state.parcels = !q.has('bp');
}

/* Filter controls ------------------------------------------------------- */

function chipGroup(host, options, set, withColor = false) {
  host.innerHTML = options.map(([id, label]) => `
    <button class="chip" type="button" data-id="${id}">${withColor ? `<i style="background:${seriesColor(id)}"></i>` : ''}${label}</button>`).join('');
  host.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    stopPlay();
    const id = Number(chip.dataset.id);
    if (!set().delete(id)) set().add(id);
    changed();
  });
}

function checkGroup(host, options, set) {
  host.innerHTML = options.map(([id, label]) => `
    <label class="check"><input type="checkbox" data-id="${id}"><span>${label}</span></label>`).join('');
  host.addEventListener('change', (e) => {
    const id = Number(e.target.dataset.id);
    if (e.target.checked) set().add(id); else set().delete(id);
    changed();
  });
}

function segment(host, get, put) {
  host.addEventListener('click', (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    put(button.dataset.v);
    changed();
  });
  host.sync = () => host.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.v === get()));
}

function rangePair(lowId, highId, min, max, put) {
  for (const id of [lowId, highId]) {
    const input = $(id);
    input.min = min;
    input.max = max;
    input.addEventListener('input', () => {
      stopPlay();
      const a = Number($(lowId).value), b = Number($(highId).value);
      put(Math.min(a, b), Math.max(a, b));
      changed();
    });
  }
}

function syncRange(trackId, lowId, highId, low, high, min, max) {
  $(lowId).value = low;
  $(highId).value = high;
  const span = max - min || 1;
  const track = $(trackId);
  track.style.setProperty('--from', `${((low - min) / span) * 100}%`);
  track.style.setProperty('--to', `${((high - min) / span) * 100}%`);
}

function builtLabel() {
  const from = state.b0 > store.builtMin, to = state.b1 < store.builtMax;
  if (from && to) return state.b0 === state.b1 ? `${state.b0}` : `${state.b0}–${state.b1}`;
  if (from) return `od ${state.b0}`;
  return to ? `do ${state.b1}` : 'vsa leta';
}

function openMethod(sectionId) {
  $('method').showModal();
  if (sectionId) $(sectionId).scrollIntoView();
}

function buildControls() {
  const { meta } = store;
  chipGroup($('f-types'), TYPE_IDS.map((t) => [t, typeName(t)]), () => state.types, true);
  const construction = Object.entries(meta.construction).filter(([id]) => Number(id) > 0);
  chipGroup($('f-constructions'), construction, () => state.constructions);
  chipGroup($('f-phases'), [[3, 'do III. faze'], [4, '3. PGF'], [5, 'IV. faza'], [6, 'V. faza'], [7, 'dokončano']], () => state.phases);
  const buildingTypes = Object.entries(meta.buildingTypes).filter(([id]) => Number(id) > 0);
  chipGroup($('f-building-types'), buildingTypes, () => state.buildingTypes);
  checkGroup($('f-kinds'), Object.entries(KINDS), () => state.kinds);
  checkGroup($('f-markets'), Object.entries(MARKETS), () => state.markets);

  segment($('f-build'), () => state.build, (v) => { state.build = v; });
  segment($('f-fresh'), () => String(state.fresh), (v) => {
    stopPlay();
    state.fresh = Number(v);
    // A heat surface needs neighbours, and a few new sales would leave the map blank.
    if (state.fresh && state.mode === 'heat') state.mode = 'points';
  });
  $('f-metric').innerHTML = Object.entries(METRICS).map(([id, m]) => `<button type="button" data-v="${id}">${m.label}</button>`).join('');
  segment($('f-mode'), () => state.mode, (v) => { state.mode = v; if (v === 'heat' && !METRICS[state.metric].heat) state.metric = 'em'; });
  segment($('f-metric'), () => state.metric, (v) => { state.metric = v; if (!METRICS[v].heat && state.mode === 'heat') state.mode = 'areas'; });
  segment($('f-level'), () => state.level, (v) => { state.level = v; });
  $('f-base').innerHTML = Object.entries(BASES).map(([id, base]) => `<button type="button" data-v="${id}">${base.label}</button>`).join('');
  segment($('f-base'), () => state.base, (v) => { state.base = v; });
  $('show-parcels').addEventListener('click', () => { state.parcels = !state.parcels; changed(); });
  $('layers-toggle').addEventListener('click', () => {
    const open = $('layers').classList.toggle('is-open');
    $('layers-toggle').setAttribute('aria-expanded', open);
  });
  segment($('stack-by'), () => stackBy, (v) => { stackBy = v; });

  rangePair('y0', 'y1', store.firstYear, store.lastYear, (low, high) => { state.y0 = low; state.y1 = high; });
  rangePair('b0', 'b1', store.builtMin, store.builtMax, (low, high) => { state.b0 = low; state.b1 = high; });
  // Every second year fits the track, counted back so the newest always has its label.
  $('year-marks').innerHTML = Array.from({ length: store.lastYear - store.firstYear + 1 }, (_, i) => {
    const year = store.firstYear + i;
    return `<span>${(store.lastYear - year) % 2 ? '' : String(year).slice(2)}</span>`;
  }).join('');
  $('built-marks').innerHTML = `<span>do ${store.builtMin}</span><span>${store.builtMax}</span>`;
  $('play').addEventListener('click', togglePlay);

  const names = new Map();
  for (const [id, name] of Object.entries(meta.municipalities)) names.set(name, { level: 'o', id: Number(id) });
  for (const [id, name] of Object.entries(meta.cadastral)) {
    const home = meta.municipalities[meta.cadastralMunicipality[id]];
    names.set(`${home ? `${home}, ` : ''}${name} (k. o.)`, { level: 'k', id: Number(id) });
  }
  $('area-list').innerHTML = [...names.keys()].sort((a, b) => a.localeCompare(b, 'sl')).map((n) => `<option value="${n.replace(/"/g, '&quot;')}">`).join('');
  $('f-area').addEventListener('change', (e) => {
    const area = names.get(e.target.value);
    if (area) setArea(area, true);
    e.target.value = '';
  });
  $('area-chip').addEventListener('click', () => setArea(null, true));

  const bindNumber = (id, name) => $(id).addEventListener('change', (e) => {
    state[name] = e.target.value === '' ? null : Number(e.target.value);
    changed();
  });
  bindNumber('min-area', 'minArea');
  bindNumber('max-area', 'maxArea');
  bindNumber('min-land', 'minLand');
  bindNumber('max-land', 'maxLand');
  bindNumber('min-price', 'minPrice');
  bindNumber('max-price', 'maxPrice');
  $('include-part').addEventListener('change', (e) => { state.includePart = e.target.checked; changed(); });
  $('include-bundle').addEventListener('change', (e) => { state.includeBundle = e.target.checked; changed(); });
  $('reset').addEventListener('click', () => {
    stopPlay();
    const { mode, metric, level, base, parcels } = state;
    state = { ...defaultState(store), mode, metric, level, base, parcels };
    map.resetView();
    changed();
  });

  document.querySelectorAll('.card .view').forEach((button) => button.addEventListener('click', () => {
    const card = button.closest('.card');
    const showing = card.classList.toggle('show-table');
    button.textContent = showing ? 'Graf' : 'Tabela';
    card.querySelectorAll('.tabular').forEach((t) => { t.hidden = !showing; });
  }));

  $('open-method').addEventListener('click', () => openMethod());
  $('market-help').addEventListener('click', () => openMethod('m-market'));
  $('fresh-banner').addEventListener('click', (e) => {
    if (!e.target.closest('button')) return;
    state.fresh = 0;
    changed();
  });
  $('toggle-theme').addEventListener('click', () => {
    const next = themeNow() === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('theme', next); } catch { /* storage may be blocked */ }
    map.setTheme(next);
  });
  $('download').addEventListener('click', downloadCsv);

  document.querySelector('.tabs').addEventListener('click', (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    document.body.dataset.tab = button.dataset.tab;
    syncTabs();
    if (button.dataset.tab === 'map') requestAnimationFrame(() => map.resize());
    else if (button.dataset.tab === 'analysis') requestAnimationFrame(renderCharts);
  });
}

function syncTabs() {
  document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-current', b.dataset.tab === document.body.dataset.tab));
}

function syncControls() {
  const mark = (host, set) => host.querySelectorAll('.chip').forEach((c) => c.setAttribute('aria-pressed', set.has(Number(c.dataset.id))));
  mark($('f-types'), state.types);
  mark($('f-phases'), state.phases);
  mark($('f-constructions'), state.constructions);
  mark($('f-building-types'), state.buildingTypes);
  const tick = (host, set) => host.querySelectorAll('input').forEach((c) => { c.checked = set.has(Number(c.dataset.id)); });
  tick($('f-kinds'), state.kinds);
  tick($('f-markets'), state.markets);
  ['f-build', 'f-fresh', 'f-mode', 'f-metric', 'f-level', 'f-base', 'stack-by'].forEach((id) => $(id).sync());
  $('fresh-note').textContent = state.fresh
    ? `Vpisano v ETN od ${entryDate(state.fresh - 1)} do ${entryDate(0)}.`
    : `Zadnji vpis v ETN: ${entryDate(0)}.`;

  syncRange('year-range', 'y0', 'y1', state.y0, state.y1, store.firstYear, store.lastYear);
  syncRange('built-range', 'b0', 'b1', state.b0, state.b1, store.builtMin, store.builtMax);
  $('year-label').textContent = state.y0 === state.y1 ? `${state.y0}` : `${state.y0}–${state.y1}`;
  $('built-label').textContent = builtLabel();

  $('min-area').value = state.minArea ?? '';
  $('max-area').value = state.maxArea ?? '';
  $('min-land').value = state.minLand ?? '';
  $('max-land').value = state.maxLand ?? '';
  $('min-price').value = state.minPrice ?? '';
  $('max-price').value = state.maxPrice ?? '';
  $('include-part').checked = state.includePart;
  $('include-bundle').checked = state.includeBundle;

  const chip = $('area-chip');
  chip.hidden = !state.area;
  chip.textContent = state.area ? `${areaName(state.area)} ×` : '';

  $('show-parcels').setAttribute('aria-pressed', state.parcels);
  const classesChosen = new Set([...state.types].map((t) => (LAND_GROUPS.has(t) ? t : 0)));
  const perArea = ['em', 'bm', 'growth'].includes(state.metric);
  const mixed = perArea && classesChosen.size > 1;
  const hint = $('map-hint');
  hint.hidden = !mixed && !(perArea && housesBeforeArea());
  hint.textContent = mixed
    ? 'Izbrani tipi imajo različne cenovne ravni. €/m² primerjajte znotraj enega tipa.'
    : `Hiše imajo €/m² šele od leta ${store.meta.houseAreaFrom}. Za starejša leta izberite kazalnik Cena.`;
}

const housesBeforeArea = () => state.types.has(HOUSE) && state.y0 < store.meta.houseAreaFrom;

function setArea(area, focus) {
  const same = state.area && area && state.area.level === area.level && state.area.id === area.id;
  state.area = same ? null : area;
  if (focus) {
    if (state.area) map.focusArea(state.area);
    else map.resetView();
  }
  changed();
}

function stopPlay() {
  if (!playTimer) return;
  clearInterval(playTimer);
  playTimer = null;
  const button = $('play');
  button.setAttribute('aria-pressed', 'false');
  button.querySelector('span').textContent = 'Predvajaj po letih';
}

function togglePlay() {
  if (playTimer) { stopPlay(); return; }
  const button = $('play');
  button.setAttribute('aria-pressed', 'true');
  button.querySelector('span').textContent = 'Ustavi';
  let year = state.y0 === state.y1 ? state.y0 : store.firstYear - 1;
  const step = () => {
    year = year >= store.lastYear ? store.firstYear : year + 1;
    state.y0 = state.y1 = year;
    changed();
  };
  step();
  playTimer = setInterval(step, 1500);
}

/* Rendering ------------------------------------------------------------- */

let queued = false;
function changed() {
  if (queued) return;
  queued = true;
  setTimeout(() => {
    queued = false;
    render();
  });
}

let olderLoading = false;

async function ensureOlder() {
  if (store.older || olderLoading || state.y0 >= store.meta.recentFrom) return;
  olderLoading = true;
  const overlay = $('loading');
  overlay.querySelector('span').textContent = 'Nalagam starejše posle';
  overlay.hidden = false;
  try {
    await loadOlder(store);
    overlay.hidden = true;
    changed();
  } catch (error) {
    console.error(error);
    overlay.querySelector('span').textContent = 'Starejših poslov ni bilo mogoče naložiti. Osvežite stran.';
  } finally {
    olderLoading = false;
  }
}

function render() {
  ensureOlder();
  lists = select(store, state);
  analysis = analyse(store, state, lists);
  stats = regions(store, state, lists.map, state.level);
  syncControls();
  if (state.mode !== 'points') closeDeal();
  map.update({ state, list: lists.map, stats });
  renderKpis();
  renderCharts();
  renderLand();
  renderAreas();
  writeHash();
}

function renderKpis() {
  const a = analysis;
  const typesText = state.types.size === TYPE_IDS.length ? 'Vse nepremičnine'
    : state.types.size === 0 ? 'Brez izbranega tipa'
      : TYPE_IDS.filter((t) => state.types.has(t)).map(typeName).join(', ');
  $('scope').textContent = `${typesText} · ${areaName(state.area)} · ${state.y0 === state.y1 ? state.y0 : `${state.y0}–${state.y1}`}`;

  // Recently entered sales are nearly all from this year, so their years cannot be compared.
  const comparable = !state.fresh;
  const banner = $('fresh-banner');
  banner.hidden = comparable;
  banner.innerHTML = comparable ? '' : `Prikazani so le posli, vpisani v ETN od ${entryDate(state.fresh - 1)} do ${entryDate(0)}, zato primerjave po letih niso prikazane. <button class="link" type="button">Pokaži vse posle</button>`;

  const latest = a.latest;
  const change = comparable && Number.isFinite(a.yoy)
    ? `<i aria-hidden="true">${a.yoy >= 0 ? '▲' : '▼'}</i> ${percent(a.yoy)} glede na prejšnje leto · ` : '';
  const delta = latest ? `<span class="delta">${change}${count(latest.nEm)} poslov</span>` : '';
  const withoutLand = state.types.has(HOUSE) && latest?.nBm >= MIN_SAMPLE
    ? `<span class="delta">Brez zemljišča približno ${perM2(latest.bm)}</span>` : '';
  const tile = (label, value, note = '') => `<div class="tile"><span>${label}</span><strong>${value}</strong>${note ? `<small>${note}</small>` : ''}</div>`;
  $('kpis').innerHTML = `
    <div class="hero">
      <span>Mediana cene na m²${latest ? `, ${yearLabel(latest.year)}` : ''}</span>
      <strong>${latest ? perM2(latest.em) : '–'}</strong>
      ${delta}${withoutLand}
    </div>
    ${tile('Posli', count(a.totals.n))}
    ${tile('Promet', money(a.totals.value))}
    ${tile('Rast', comparable ? percent(a.growth) : '–', comparable && a.growthFrom && Number.isFinite(a.growth) ? `od ${a.growthFrom}` : '')}
    ${tile('Cena/GURS', ratio(a.latestRatio), latest ? `${yearLabel(latest.year)}` : '')}`;
}

function renderCharts() {
  if (!analysis) return;
  const a = analysis;
  const chosen = TYPE_IDS.filter((t) => state.types.has(t));
  const partialIndex = a.quarters.indexOf(store.firstPartialQuarter);
  const partialFrom = partialIndex > 0 ? partialIndex - 1 : Infinity;
  const quarterNames = a.quarters.map((q) => quarterLabel(store, q));
  const yearNames = a.years.map(yearLabel);

  // Small multiples: land and flats live on different scales, so never one axis.
  const host = $('c-trend');
  const many = chosen.length > 1;
  host.classList.toggle('grid-2', many);
  host.innerHTML = chosen.length
    ? chosen.map((t) => `<div class="mini"><h4><i style="background:${seriesColor(t)}"></i>${typeName(t)}</h4><div id="mini-${t}"></div></div>`).join('')
    : '<p class="empty">Izberite vsaj en tip nepremičnine.</p>';
  for (const t of chosen) {
    const cells = a.byQuarterType.get(t) || [];
    // A small area rarely fills a quarter, so its line falls back to whole years.
    const sparse = cells.filter((c) => Number.isFinite(c.em)).length < cells.length / 2;
    const years = a.years.map((y) => a.byYearType.get(y * 10 + t));
    lineChart($(`mini-${t}`), {
      x: sparse ? yearNames : quarterNames,
      series: [{
        label: typeName(t),
        color: seriesColor(t),
        values: sparse ? years.map((c) => (c.nEm >= MIN_SAMPLE ? c.em : NaN)) : cells.map((c) => c.em),
        notes: (sparse ? years.map((c) => c.nEm) : cells.map((c) => c.n)).map((n) => `${count(n)} poslov`),
      }],
      format: perM2,
      formatAxis: compactAxis,
      partialFrom: sparse ? Infinity : partialFrom,
      height: many ? 140 : 190,
      label: `Mediana cene na m² po četrtletjih, ${typeName(t)}`,
    });
  }
  document.querySelector('#card-trend .tabular').innerHTML = table(
    ['Četrtletje', ...chosen.map(typeName)],
    quarterNames.map((q, i) => [q, ...chosen.map((t) => perM2(a.byQuarterType.get(t)?.[i]?.em))]),
  );

  // Index
  const indexSeries = TYPE_IDS.map((t) => {
    const raw = a.years.map((y) => {
      const cell = a.byYearType.get(y * 10 + t);
      return cell.nEm >= MIN_SAMPLE ? cell.em : NaN;
    });
    const base = raw.find(Number.isFinite);
    return { label: typeName(t), color: seriesColor(t), values: raw.map((v) => (v / base) * 100), dim: !state.types.has(t) };
  }).filter((s) => s.values.some(Number.isFinite));
  $('index-sub').textContent = `Mediana €/m², prvo leto izbora = 100. ${state.types.size < TYPE_IDS.length ? 'Neizbrani tipi so zbledeli.' : ''}${state.y0 < store.meta.houseAreaFrom ? ` Hiše se začnejo z letom ${store.meta.houseAreaFrom}.` : ''}`;
  const indexFormat = (v) => Math.round(v).toLocaleString('sl-SI');
  lineChart($('c-index'), { x: yearNames, series: indexSeries, format: indexFormat, baseline: 100, height: 200, label: 'Indeks cen po tipih' });
  document.querySelector('#card-index .tabular').innerHTML = table(
    ['Tip', ...yearNames],
    indexSeries.map((s) => [s.label, ...s.values.map((v) => (Number.isFinite(v) ? indexFormat(v) : '–'))]),
  );

  renderYoy();

  // Deals by type
  const value = (t, y) => {
    const cell = a.byYearType.get(y * 10 + t);
    return stackBy === 'n' ? cell.n : cell.value;
  };
  const stackSeries = TYPE_IDS.map((t) => ({ label: typeName(t), color: seriesColor(t), values: a.years.map((y) => value(t, y)) }));
  const stackFormat = stackBy === 'n' ? count : money;
  stackedColumns($('c-deals'), {
    x: yearNames, series: stackSeries, format: stackFormat, formatAxis: stackBy === 'n' ? compactAxis : moneyAxis, label: 'Posli po tipih in letih',
  });
  document.querySelector('#card-deals .tabular').innerHTML = table(
    ['Tip', ...yearNames],
    stackSeries.map((s) => [s.label, ...s.values.map(stackFormat)]),
  );

  // Price against valuation
  const ratioSeries = TYPE_IDS.map((t) => ({
    label: typeName(t),
    color: seriesColor(t),
    dim: !state.types.has(t),
    values: a.years.map((y) => {
      const cell = a.byYearType.get(y * 10 + t);
      return cell.nRatio >= MIN_SAMPLE ? cell.ratio : NaN;
    }),
  })).filter((s) => s.values.some(Number.isFinite));
  lineChart($('c-ratio'), { x: yearNames, series: ratioSeries, format: ratio, baseline: 1, height: 190, label: 'Razmerje pogodbene cene in vrednosti GURS' });
  document.querySelector('#card-ratio .tabular').innerHTML = table(
    ['Tip', ...yearNames],
    ratioSeries.map((s) => [s.label, ...s.values.map(ratio)]),
  );
  const mid = median(a.ratioValues);
  histogram($('c-hist'), {
    values: a.ratioValues, from: 0, to: 3, step: 0.1, color: 'var(--s1)',
    marker: { value: mid, label: `mediana ${ratio(mid)}` },
    reference: { value: 1, label: 'vrednost GURS' },
    format: (v) => v.toLocaleString('sl-SI', { maximumFractionDigits: 1 }),
    label: 'Porazdelitev razmerja pogodbene cene in vrednosti GURS',
  });
}

const compactAxis = (v) => {
  if (Math.abs(v) >= 100000) return `${Math.round(v / 1000).toLocaleString('sl-SI')} tis.`;
  return v.toLocaleString('sl-SI', { maximumFractionDigits: 2, useGrouping: 'always' });
};
const moneyAxis = (v) => (v >= 1e9 ? `${(v / 1e9).toLocaleString('sl-SI', { maximumFractionDigits: 1 })} mrd` : `${Math.round(v / 1e6).toLocaleString('sl-SI')} mio`);

function changeCell(change) {
  if (!Number.isFinite(change)) return '<td class="num">–</td>';
  const strength = Math.min(1, Math.abs(change) / 0.25);
  const tone = change >= 0 ? 'var(--up)' : 'var(--down)';
  return `<td class="num heat" style="--tone:${tone};--strength:${Math.round(strength * 62)}%">${percent(change)}</td>`;
}

function renderYoy() {
  const a = analysis;
  const years = a.years.slice(1);
  if (state.fresh) {
    $('c-yoy').innerHTML = '<p class="empty">Filter Novo v evidenci izbere skoraj samo letošnje posle, zato rasti po letih ni mogoče izračunati.</p>';
    return;
  }
  if (!years.length) {
    $('c-yoy').innerHTML = '<p class="empty">Izberite vsaj dve leti.</p>';
    return;
  }
  const cell = (t, y) => {
    const now = a.byYearType.get(y * 10 + t), prev = a.byYearType.get((y - 1) * 10 + t);
    return changeCell(now.nEm < 10 || prev.nEm < 10 ? NaN : now.em / prev.em - 1);
  };
  $('c-yoy').innerHTML = `<table class="data yoy">
    <thead><tr><th>Tip</th>${years.map((y) => `<th class="num">${yearLabel(y)}</th>`).join('')}</tr></thead>
    <tbody>${TYPE_IDS.map((t) => `<tr class="${state.types.has(t) ? '' : 'is-dim'}"><td><i style="background:${seriesColor(t)}"></i>${typeName(t)}</td>${years.map((y) => cell(t, y)).join('')}</tr>`).join('')}</tbody>
  </table>`;
}

function renderLand() {
  const bands = housesByLand(store, lists.base);
  const rows = bands.filter((band) => band.n);
  // With a land filter on, the peers would all have about the same land.
  const landFiltered = state.minLand !== null || state.maxLand !== null;
  $('c-land').innerHTML = rows.length ? `<table class="data">
    <thead><tr><th>Zemljišče</th><th class="num">Posli</th><th class="num">Cena</th><th class="num">€/m²</th><th class="num">Proti podobnim</th></tr></thead>
    <tbody>${rows.map((band) => `<tr><td>${band.label}</td><td class="num">${count(band.n)}</td><td class="num">${money(band.price)}</td><td class="num">${perM2(band.em).replace(' €/m²', '')}</td>${changeCell(landFiltered ? NaN : band.peers)}</tr>`).join('')}</tbody>
  </table>` : '<p class="empty">V izboru ni hiš.</p>';
  $('land-note').hidden = !rows.length || bands[bands.length - 1].n > 0;
}

function renderAreas() {
  const { municipalities, cadastral, cadastralMunicipality } = store.meta;
  const names = state.level === 'o' ? municipalities : cadastral;
  // With a municipality or one of its parts chosen, the list shows that municipality's parts.
  const within = state.level === 'k' && state.area
    ? (state.area.level === 'o' ? state.area.id : cadastralMunicipality[state.area.id]) : null;
  $('areas-title').textContent = state.level === 'o' ? 'Občine' : `Katastrske občine${within ? `, ${municipalities[within]}` : ''}`;
  const columns = [
    ['n', 'Posli', count],
    ['em', '€/m²', (v) => perM2(v).replace(' €/m²', '')],
    ['growth', 'Rast', percent],
    ['ratio', 'Cena/GURS', ratio],
  ];
  const rows = [];
  for (const [id, rec] of stats) {
    if (!names[id] || rec.n < MIN_SAMPLE) continue;
    if (within && cadastralMunicipality[id] !== within) continue;
    rows.push({ id, name: names[id], rec });
  }
  const score = (r) => {
    const v = rankBy === 'n' ? r.rec.n : metricValue(r.rec, rankBy);
    return Number.isFinite(v) ? v : -Infinity;
  };
  rows.sort((a, b) => score(b) - score(a));
  const selected = (r) => state.area && state.area.level === state.level && state.area.id === r.id;
  const value = (r, key) => (key === 'n' ? r.rec.n : metricValue(r.rec, key));
  $('c-areas').innerHTML = `<table class="data ranks">
    <thead><tr><th>Območje</th>${columns.map(([key, label]) => `<th class="num"><button type="button" data-sort="${key}" aria-pressed="${rankBy === key}">${label}${rankBy === key ? ' ↓' : ''}</button></th>`).join('')}</tr></thead>
    <tbody>${rows.slice(0, 60).map((r) => `<tr data-id="${r.id}" tabindex="0" class="${selected(r) ? 'is-picked' : ''}"><td>${r.name}</td>${columns.map(([key, , format]) => `<td class="num">${format(value(r, key))}</td>`).join('')}</tr>`).join('')}</tbody>
  </table>${rows.length ? '' : '<p class="empty">Nobeno območje nima vsaj 5 poslov.</p>'}`;
}

function bindAreas() {
  const host = $('c-areas');
  const pick = (row) => setArea({ level: state.level, id: Number(row.dataset.id) }, true);
  host.addEventListener('click', (e) => {
    const sort = e.target.closest('[data-sort]');
    if (sort) {
      rankBy = sort.dataset.sort;
      renderAreas();
      return;
    }
    const row = e.target.closest('tr[data-id]');
    if (row) pick(row);
  });
  host.addEventListener('keydown', (e) => {
    const row = e.target.closest('tr[data-id]');
    if (row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); pick(row); }
  });
}

/* Map callbacks --------------------------------------------------------- */

const tipRow = (label, value) => `<div class="tip-row"><span>${label}</span><b>${value}</b></div>`;

function hoverArea(level, id, event) {
  if (!level) { hideTip(); return; }
  // The numbers in stats belong to the level on show, which can lag a zoom by one render.
  const rec = level === state.level ? stats?.get(id) : null;
  const body = rec ? [
    tipRow('Posli', count(rec.n)),
    tipRow('Mediana €/m²', perM2(metricValue(rec, 'em'))),
    state.types.has(HOUSE) ? tipRow('Brez zemljišča', perM2(metricValue(rec, 'bm'))) : '',
    tipRow('Mediana cene', money(metricValue(rec, 'price'))),
    tipRow('Rast', percent(rec.growth)),
    tipRow('Cena / GURS', ratio(metricValue(rec, 'ratio'))),
  ].join('') : tipRow('Posli', '0');
  showTip(`<div class="tip-title">${areaName({ level, id }) || ''}</div>${body}`, event.clientX, event.clientY);
}

const dealDate = (d, i) => `${d.day[i]}. ${(store.m[i] % 12) + 1}. ${store.firstYear + Math.floor(store.m[i] / 12)}`;

function dealPlace(d, i) {
  const place = d.dict[d.place[i]], address = d.dict[d.address[i]];
  return [address, place && !address.startsWith(place) ? place : ''].filter(Boolean).join(', ') || store.meta.municipalities[store.o[i]] || '';
}

const squareMetres = (v) => `${v.toLocaleString('sl-SI', { maximumFractionDigits: 1, useGrouping: 'always' })} m²`;

function dealFacts(d, i) {
  const isLand = LAND_GROUPS.has(store.t[i]);
  const farm = d.farm[i] ? `, od tega ${squareMetres(d.farm[i])} kmetijsko in gozd` : '';
  const soldAreaOnly = store.t[i] === HOUSE && store.firstYear + Math.floor(store.m[i] / 12) < store.meta.houseAreaFrom;
  // A finished used home is the normal case and not worth a line.
  const phase = store.f[i] & 1 || store.z[i] < FINISHED ? PHASES[store.z[i]] : '';
  const areaLabel = isLand ? 'Površina' : soldAreaOnly ? 'Prodana površina' : 'Uporabna površina';
  const facts = [
    ['Pogodba', dealDate(d, i)],
    ['Cena', euros(store.p[i])],
    [areaLabel, store.a[i] ? squareMetres(store.a[i]) : ''],
    ['Skupna površina', store.d[i] > store.a[i] ? squareMetres(store.d[i]) : ''],
    ['Zemljišče', store.l[i] && !isLand ? squareMetres(store.l[i]) + farm : ''],
    ['Cena na m²', Number.isFinite(store.em[i]) ? perM2(store.em[i]) : ''],
    ['Ob prodaji', phase],
    ['Brez zemljišča', store.t[i] === HOUSE && Number.isFinite(store.bm[i]) ? `približno ${perM2(store.bm[i])}` : ''],
    ['Leto izgradnje', store.b[i] || ''],
    ['Konstrukcija', store.c[i] ? store.meta.construction[store.c[i]] : ''],
    ['Posel', KINDS[store.v[i]]],
    ['Tržnost', MARKETS[store.r[i]]],
    ['Vpis v ETN', entryDate(store.u[i])],
  ];
  return facts.filter(([, value]) => value);
}

let hoveredSpot = null;

async function hoverSpot(list, event) {
  hoveredSpot = list;
  if (!list) { hideTip(); return; }
  const d = await loadDetails(store);
  if (hoveredSpot !== list) return;
  const [i] = list;
  // A building can have several house numbers, and all its sales share one dot.
  const oneAddress = new Set(list.map((sale) => dealPlace(d, sale).toLowerCase())).size === 1;
  const title = `<div class="tip-title">${oneAddress ? dealPlace(d, i) : store.meta.municipalities[store.o[i]]}</div>`;
  if (list.length === 1) {
    showTip(title + dealFacts(d, i).slice(0, TIP_FACTS).map(([label, value]) => tipRow(label, value)).join(''), event.clientX, event.clientY);
    return;
  }
  const rows = list.slice(0, TIP_DEALS).map((sale) => tipRow(
    [dealDate(d, sale), oneAddress ? '' : d.dict[d.address[sale]]].filter(Boolean).join(', '),
    money(store.p[sale]),
  ));
  if (list.length > TIP_DEALS) rows.push(tipRow('Starejši', `še ${count(list.length - TIP_DEALS)}`));
  const sub = `<div class="tip-sub">${count(list.length)} ${dealWord(list.length)} na tej točki. Kliknite za podrobnosti.</div>`;
  showTip(title + sub + rows.join(''), event.clientX, event.clientY);
}

function renderLegend(legend) {
  const host = $('legend');
  if (legend.empty) {
    host.innerHTML = `<h4>${legend.title}</h4><p>Ni dovolj podatkov.</p>`;
    return;
  }
  const scale = legend.gradient
    ? `<div class="gradient" style="background:linear-gradient(90deg,${legend.gradient.join(',')})"></div>
       <div class="ends"><span>${legend.low}</span><span>${legend.high}</span></div>`
    : `<div class="steps">${legend.bins.map((c) => `<i style="background:${c}"></i>`).join('')}</div>
       <div class="ends"><span>&lt; ${legend.labels[0]}</span><span>&ge; ${legend.labels[legend.labels.length - 1]}</span></div>`;
  host.innerHTML = `<h4>${legend.title}</h4>${scale}${legend.note ? `<p>${legend.note}</p>` : ''}`;
}

function hoverParcel(parcel, event) {
  const name = store.meta.cadastral[parcel.KO_ID];
  showTip(`<div class="tip-title">Parcela ${parcel.KO_ID} ${parcel.ST_PARCELE}</div>`
    + (name ? tipRow('Katastrska občina', name) : '') + tipRow('Površina', squareMetres(parcel.POVRSINA)), event.clientX, event.clientY);
}

/* One sale -------------------------------------------------------------- */

let openDeal = null;   // the request in progress or on show, so a late answer cannot replace a newer one

const itemName = (item) => {
  if (!item.number) return 'Ni v katastru';
  return item.kind === 'parcel' ? `${item.ko} ${item.number}` : `${item.ko}-${item.number}-${item.unit}`;
};

function itemRow(item, at) {
  const kind = item.kind === 'parcel' ? LAND_TYPES[item.type] : PART_TYPES[item.type];
  const share = item.share < 1 ? `delež ${(item.share * 100).toLocaleString('sl-SI', { maximumFractionDigits: 2 })} %` : '';
  return `<tr data-at="${at}" tabindex="0">
    <td><b>${itemName(item)}</b><small>${[kind, share].filter(Boolean).join(', ')}</small></td>
    <td class="num">${item.area ? squareMetres(item.area) : '–'}</td>
    <td class="num">${item.value ? euros(item.value) : '–'}</td></tr>`;
}

// When GURS set these values decides whether they already held on the day of the sale.
function valueNote(i, date, items) {
  const { modelFrom } = store.meta;
  const notes = [];
  if (modelFrom && date.replaceAll('-', '') >= modelFrom) notes.push(`GURS je te vrednosti pripisal ${formatDate(modelFrom)}, zato so praviloma veljale tudi ob prodaji.`);
  else {
    notes.push(`To so današnje vrednosti${modelFrom ? `, pripisane ${formatDate(modelFrom)}` : ''}. Ob prodaji so veljale druge, ki jih GURS v odprtih podatkih ne objavlja.`);
    if (usualRatio(store, i)?.enough) notes.push('Ali je bila cena za tisti čas visoka ali nizka, zato bolje pokaže odstopanje od običajnega razmerja.');
  }
  if (unfinished(store, i)) notes.push('Stavba je bila prodana nedokončana, vrednost pa velja za današnje stanje.');
  if (items.some((item) => !item.value)) notes.push('Kjer vrednosti ni, se je nepremičnina po prodaji spremenila ali je GURS ne vrednoti, zato skupna vrednost ni popolna.');
  return notes.join(' ');
}

function placesName(ids) {
  const names = ids.map((id) => store.meta.municipalities[id]);
  const others = ids.length - 1;
  if (others > 2) return `${names[0]} in ${others} ${others < 5 ? 'najbližje občine' : 'najbližjih občin'}`;
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} in ${names[others]}` : names[0];
}

// The ratio against today's value, then against what similar sales reached in the same year.
function ratioRows(i) {
  if (!Number.isFinite(store.ratio[i])) return '';
  const row = (label, note, value) => `<tr><th scope="row" colspan="2">${label}${note ? `<small>${note}</small>` : ''}</th><td class="num">${value}</td></tr>`;
  const own = row('Pogodbena cena / vrednost GURS', '', ratio(store.ratio[i]));
  const usual = usualRatio(store, i);
  if (!usual) return own;
  if (!usual.enough) return own + row('Običajno razmerje', 'Premalo podobnih poslov.', '–');
  const when = usual.year || 'zadnjih 12 mesecev';
  return own
    + row('Običajno razmerje', `${typeName(store.t[i])}, ${placesName(usual.places)}, ${when}: ${count(usual.n)} ${dealWord(usual.n)}, polovica med ${ratio(usual.low)} in ${ratio(usual.high)}`, ratio(usual.ratio))
    + row('Odstopanje od običajnega', '', percent(store.ratio[i] / usual.ratio - 1)).replace('<tr>', '<tr class="gap">');
}

function itemsTable(i, date, items) {
  const groups = [['building', 'Stavbe'], ['parcel', 'Zemljišča']]
    .map(([kind, label]) => ({ label, rows: items.filter((item) => item.kind === kind) })).filter((group) => group.rows.length);
  const sum = (rows) => rows.reduce((total, item) => total + item.value, 0);
  const total = sum(items);
  const complete = items.every((item) => item.value);
  let left = MAX_ROWS;
  const body = groups.map(({ label, rows }) => {
    const shown = rows.slice(0, left);
    left -= shown.length;
    const share = complete && groups.length > 1 ? ` · ${Math.round((sum(rows) / total) * 100)} %` : '';
    const hidden = rows.length > shown.length ? `<tr><td colspan="3"><small>in še ${count(rows.length - shown.length)}</small></td></tr>` : '';
    return `<tbody><tr class="group-row"><th scope="rowgroup" colspan="2">${label}${share}</th><td class="num">${sum(rows) ? euros(sum(rows)) : '–'}</td></tr>
      ${shown.map((item) => itemRow(item, items.indexOf(item))).join('')}${hidden}</tbody>`;
  }).join('');
  return `<section class="sold"><h4>Kaj je bilo prodano</h4>
    <table><thead><tr><th>Oznaka v katastru</th><th class="num">Površina</th><th class="num">Vrednost GURS</th></tr></thead>${body}
      <tfoot><tr class="total"><th scope="row" colspan="2">${complete ? 'Skupaj' : 'Skupaj, nepopolno'}</th><td class="num">${total ? euros(total) : '–'}</td></tr>${ratioRows(i)}</tfoot></table>
    <p class="sold-note">${valueNote(i, date, items)}</p><p class="sold-note" id="outline-note" hidden></p></section>`;
}

function outlineNote({ reachable, missing }) {
  if (!reachable) return 'Katastrska storitev GURS se ne odziva, zato obrisi niso izrisani. Krogi kažejo lego nepremičnin po ETN.';
  if (!missing.length) return '';
  const names = missing.slice(0, 6).map((group) => (group.number ? `${group.ko} ${group.number}` : 'stavba brez številke')).join(', ');
  return `Obrisa nima: ${names}${missing.length > 6 ? ` in še ${count(missing.length - 6)}` : ''}. Nepremičnina še ni v katastru ali pa je pred letom 2022 dobila drugo oznako. Krog kaže lego po ETN.`;
}

const onPhone = () => matchMedia('(max-width: 1000px)').matches;

async function showDeal(list, at = 0) {
  const request = openDeal = {};
  const d = await loadDetails(store);
  const i = list[at];
  const items = await loadItems(store, i, d.id[i]).catch((error) => { console.error(error); return null; });
  if (openDeal !== request) return;

  const date = `${store.firstYear + Math.floor(store.m[i] / 12)}-${String((store.m[i] % 12) + 1).padStart(2, '0')}-${String(d.day[i]).padStart(2, '0')}`;
  const facts = dealFacts(d, i).map(([label, value]) => `<dt>${label}</dt><dd>${value}</dd>`);
  const newBuild = store.f[i] & 1 ? ' · novogradnja' : '';
  const pager = list.length > 1 ? `<div class="deal-pager">
    <button type="button" data-step="-1" aria-label="Prejšnji posel">‹</button>
    <span>${at + 1} od ${count(list.length)} na tej točki</span>
    <button type="button" data-step="1" aria-label="Naslednji posel">›</button></div>` : '';
  const box = $('deal');
  box.innerHTML = `<header>
      <div><p class="eyebrow">${typeName(store.t[i])}${newBuild}</p>
      <h3>${dealPlace(d, i)}</h3>
      <p class="deal-sub">${store.meta.municipalities[store.o[i]] || ''}${store.meta.cadastral[store.k[i]] ? ` · k. o. ${store.k[i]} ${store.meta.cadastral[store.k[i]]}` : ''}</p></div>
      <button class="ghost" type="button" data-close>Zapri</button>
    </header>${pager}
    <dl>${facts.join('')}</dl>
    ${items ? itemsTable(i, date, items) : '<p class="sold-note">Seznama parcel in stavb ni bilo mogoče naložiti.</p>'}
    <button class="link" id="deal-back" type="button" hidden>Nazaj na prejšnji pogled zemljevida</button>`;
  box.hidden = false;
  box.scrollTop = 0;

  for (const button of box.querySelectorAll('[data-step]')) {
    button.addEventListener('click', () => showDeal(list, (at + Number(button.dataset.step) + list.length) % list.length));
  }
  box.querySelector('[data-close]').addEventListener('click', () => closeDeal());
  $('deal-back').addEventListener('click', () => closeDeal(true));
  for (const row of box.querySelectorAll('[data-at]')) {
    const item = items[row.dataset.at];
    for (const type of ['mouseenter', 'focus', 'click']) row.addEventListener(type, () => map.pickItem(item));
    for (const type of ['mouseleave', 'blur']) row.addEventListener(type, () => map.pickItem(null));
  }

  const drawn = await map.showSale(items || [], date, onPhone() ? box.offsetHeight : 0);
  if (openDeal !== request || !drawn) return;
  $('deal-back').hidden = !map.returnTo;
  const note = $('outline-note');
  if (note) {
    note.textContent = outlineNote(drawn);
    note.hidden = !note.textContent;
  }
}

function closeDeal(goBack = false) {
  if (!openDeal) return;
  openDeal = null;
  $('deal').hidden = true;
  map.closeSale(goBack);
}

async function downloadCsv() {
  const button = $('download');
  button.disabled = true;
  button.textContent = 'Pripravljam';
  const d = await loadDetails(store);
  const quote = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = ['id_posla;datum;tip;obcina;ko;naselje;naslov;cena_eur;povrsina_m2;skupna_povrsina_m2;zemljisce_m2;kmetijsko_gozd_m2;eur_m2;eur_m2_brez_zemljisca;vrednost_gurs_eur;vrednost_zemljisca_gurs_eur;cena_gurs;leto_izgradnje;stanje_ob_prodaji;vrsta_posla;trznost;vpis_etn;obicajno_cena_gurs;odstopanje_od_obicajnega_pct'];
  for (const i of lists.sel) {
    const month = String((store.m[i] % 12) + 1).padStart(2, '0');
    const day = String(d.day[i]).padStart(2, '0');
    const usual = usualRatio(store, i);
    rows.push([
      d.id[i], `${store.firstYear + Math.floor(store.m[i] / 12)}-${month}-${day}`, typeName(store.t[i]),
      quote(store.meta.municipalities[store.o[i]]), quote(store.meta.cadastral[store.k[i]]),
      quote(d.dict[d.place[i]]), quote(d.dict[d.address[i]]), store.p[i], store.a[i] ? store.a[i].toFixed(1) : '',
      store.d[i] ? store.d[i].toFixed(1) : '', store.l[i] || '', d.farm[i] || '',
      Number.isFinite(store.em[i]) ? store.em[i].toFixed(2) : '',
      Number.isFinite(store.bm[i]) ? store.bm[i].toFixed(2) : '', store.g[i] || '', store.g[i] ? store.h[i] : '',
      Number.isFinite(store.ratio[i]) ? store.ratio[i].toFixed(3) : '', store.b[i] || '',
      quote(PHASES[store.z[i]]), quote(KINDS[store.v[i]]), quote(MARKETS[store.r[i]]), entryDate(store.u[i]),
      usual?.enough ? usual.ratio.toFixed(3) : '', usual?.enough ? ((store.ratio[i] / usual.ratio - 1) * 100).toFixed(1) : '',
    ].join(';'));
  }
  const url = URL.createObjectURL(new Blob([`﻿${rows.join('\n')}`], { type: 'text/csv;charset=utf-8' }));
  const link = Object.assign(document.createElement('a'), { href: url, download: 'kataster-cen-posli.csv' });
  link.click();
  URL.revokeObjectURL(url);
  button.disabled = false;
  button.textContent = 'Prenesi CSV';
}

/* Start ----------------------------------------------------------------- */

async function start() {
  store = await loadStore();
  state = defaultState(store);
  readHash();
  const { meta } = store;
  $('stamp').textContent = `Stanje ETN ${formatDate(meta.etnDate)}`;
  $('source').innerHTML = `Vir: Geodetska uprava Republike Slovenije, Evidenca trga nepremičnin (kupoprodajni posli), stanje ${formatDate(meta.etnDate)}; Evidenca vrednotenja, stanje ${formatDate(meta.evDate)}; Register prostorskih enot in kataster nepremičnin. Licenca <a href="https://creativecommons.org/licenses/by/4.0/deed.sl" rel="noopener">CC BY 4.0</a>. Neuradni prikaz, ni cenitev.`;

  buildControls();
  bindAreas();
  syncTabs();
  map = new SalesMap('map', store, {
    theme: themeNow(),
    onHover: hoverArea,
    onSpot: hoverSpot,
    onLegend: renderLegend,
    onLevel: (level) => { state.level = level; changed(); },
    onArea: (level, id) => {
      setArea({ level, id }, false);
      if (state.area) map.focusArea(state.area);   // a second click clears the choice and stays put
    },
    onDeal: showDeal,
    onParcel: hoverParcel,
    onZoom: (near) => { $('parcels-note').hidden = near || !state.parcels; },
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('method').open) closeDeal(); });
  render();
  $('loading').hidden = true;
  if (state.area) map.focusArea(state.area);

  let resizeQueued = false;
  new ResizeObserver(() => {
    if (resizeQueued) return;
    resizeQueued = true;
    requestAnimationFrame(() => { resizeQueued = false; renderCharts(); });
  }).observe(document.querySelector('.rail'));
}

start().catch((error) => {
  console.error(error);
  $('loading').innerHTML = '<span>Podatkov ni bilo mogoče naložiti. Osvežite stran.</span>';
});
