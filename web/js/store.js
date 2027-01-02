// Loads the sale records into typed arrays and answers every filter and aggregate
// in the browser, so a filter change never needs a server.

const FLAG_NEW = 1, FLAG_PART = 2, FLAG_BUNDLE = 4, FLAG_NO_PRICE = 32, FLAG_BIG_LAND = 64;

export const MIN_SAMPLE = 5;
const MIN_GROWTH_SAMPLE = 8;   // two small medians make a very noisy ratio
const MIN_PEERS = 3;           // sales needed in one place and size class to compare them
const MIN_PEER_SAMPLE = 10;    // a gap to peers is noisier than a plain median
const USUAL_SALES = 20;        // sales needed before their median says which ratio was usual
const USUAL_PLACES = 12;       // the municipality and its nearest ones, tried until there are enough

export const TYPE_IDS = [1, 2, 3, 4, 5, 6];
export const HOUSE = 2;
const FLAT = 1;

const OLDEST_BUILT = 1900;     // the slider's first stop stands for this year and everything older
const SIZE_CLASSES = [70, 110];   // m2, houses are only compared with houses of similar size

export const KINDS = {
  1: 'Prosti trg',
  2: 'Prostovoljna dražba',
  3: 'Izvršba, stečaj',
  4: 'Povezane osebe',
  5: 'Lizing',
};

export const MARKETS = {
  1: 'Tržen posel',
  2: 'Tržen, neustrezni podatki',
  5: 'V preverjanju',
  3: 'Drug posel',
  4: 'Neopredeljen',
  6: 'Brez oznake (do 2014)',
};

// State of the building when it was sold. ETN records a phase only for unfinished ones.
export const PHASES = {
  1: 'I. faza',
  2: 'II. faza',
  3: 'III. faza',
  4: 'III. podaljšana (3. PGF)',
  5: 'IV. faza',
  6: 'V. faza',
  7: 'dokončano',
};
export const FINISHED = 7;
const EARLY = 3;   // phases I and II are so rare that the filter counts them with III
export const unfinished = (store, i) => store.z[i] > 0 && store.z[i] < FINISHED;

export const LAND_BANDS = [
  { label: 'do 300 m²', hi: 300 },
  { label: '300–600 m²', hi: 600 },
  { label: '600–1.000 m²', hi: 1000 },
  { label: '1.000–2.000 m²', hi: 2000 },
  { label: '2.000–3.000 m²', hi: 3000 },
  { label: 'nad 3.000 m²', hi: Infinity },
];

async function json(url, retries = 2) {
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    return await response.json();
  } catch (error) {
    if (!retries) throw error;
    await new Promise((resolve) => { setTimeout(resolve, 800); });
    return json(url, retries - 1);
  }
}

function mercator(lon, lat) {
  const x = (lon + 180) / 360;
  const y = 0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / (2 * Math.PI);
  return [x, y];
}

export function fromMercator(x, y) {
  return [x * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI];
}

export function median(values) {
  const n = values.length;
  if (!n) return NaN;
  const sorted = Float64Array.from(values).sort();
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

export function quantile(sorted, q) {
  if (!sorted.length) return NaN;
  const at = (sorted.length - 1) * q;
  const low = Math.floor(at);
  const high = Math.min(low + 1, sorted.length - 1);
  return sorted[low] + (sorted[high] - sorted[low]) * (at - low);
}

function salesColumns({ n, degrees = 1e4, cols: c }) {
  const store = {
    t: Uint8Array.from(c.t), m: Uint16Array.from(c.m), o: Uint16Array.from(c.o), k: Uint16Array.from(c.k),
    f: Uint8Array.from(c.f), v: Uint8Array.from(c.v), r: Uint8Array.from(c.r), b: Uint16Array.from(c.b),
    c: Uint8Array.from(c.c), s: Uint8Array.from(c.s), p: Float64Array.from(c.p), a: Float32Array.from(c.a),
    g: Float64Array.from(c.g), l: Float32Array.from(c.l), d: Float32Array.from(c.d), h: Float64Array.from(c.h),
    u: Uint16Array.from(c.u), z: Uint8Array.from(c.z || []),
    lon: new Float32Array(n), lat: new Float32Array(n), mx: new Float32Array(n), my: new Float32Array(n),
    em: new Float32Array(n), bm: new Float32Array(n), ratio: new Float32Array(n),
  };
  for (let i = 0; i < n; i++) {
    const lon = c.x[i] / degrees, lat = c.y[i] / degrees;
    store.lon[i] = lon;
    store.lat[i] = lat;
    if (lon) [store.mx[i], store.my[i]] = mercator(lon, lat);
    store.em[i] = store.f[i] & FLAG_NO_PRICE ? NaN : store.p[i] / store.a[i];
    // The split follows today's values, and those describe an unfinished home as it is now, finished.
    const building = (store.t[i] === HOUSE || store.t[i] === FLAT) && store.g[i] > 0 && !unfinished(store, i);
    store.bm[i] = building ? store.em[i] * (1 - store.h[i] / store.g[i]) : NaN;
    const ratio = store.g[i] > 0 ? store.p[i] / store.g[i] : NaN;
    store.ratio[i] = ratio > 0.1 && ratio < 10 ? ratio : NaN;
  }
  return store;
}

export async function loadStore() {
  const [deals, meta] = await Promise.all([json('data/deals.json'), json('data/meta.json')]);
  const store = { n: deals.n, meta, older: false, ...salesColumns(deals) };
  store.firstYear = meta.firstYear;
  store.lastYear = meta.firstYear + Math.floor(meta.lastMonth / 12);
  store.builtMin = OLDEST_BUILT;
  store.builtMax = store.b.reduce((most, year) => Math.max(most, year), 0);
  store.firstPartialQuarter = findPartialQuarter(store);
  return store;
}

// Most visits never leave the default years, so the older sales only come when asked for.
// They go behind the recent ones, which leaves every index already in use valid.
export async function loadOlder(store) {
  const deals = await json('data/deals-old.json');
  const older = salesColumns(deals);
  for (const [key, values] of Object.entries(older)) {
    const joined = new store[key].constructor(store.n + deals.n);
    joined.set(store[key]);
    joined.set(values, store.n);
    store[key] = joined;
  }
  store.n += deals.n;
  store.older = true;
}

// Sales reach ETN months after signing, so the newest quarters look like a collapse.
// A quarter counts as unfinished while it holds clearly fewer sales than the year before it.
function findPartialQuarter(store) {
  const counts = new Int32Array(Math.floor(store.meta.lastMonth / 3) + 1);
  for (let i = 0; i < store.n; i++) counts[Math.floor(store.m[i] / 3)]++;
  let first = counts.length;
  for (let q = counts.length - 1; q >= 8; q--) {
    if (counts[q] < 0.75 * median(counts.subarray(q - 8, q - 4))) first = q; else break;
  }
  return first;
}

export const quarterLabel = (store, q) => `${store.firstYear + Math.floor(q / 4)} Q${(q % 4) + 1}`;

export function defaultState(store) {
  return {
    types: new Set([1]),
    y0: store.meta.recentFrom,
    y1: store.lastYear,
    fresh: 0,
    kinds: new Set([1]),
    markets: new Set([1, 2, 5, 6]),
    build: 'all',
    phases: new Set(),
    b0: store.builtMin,
    b1: store.builtMax,
    constructions: new Set(),
    buildingTypes: new Set(),
    minArea: null, maxArea: null, minLand: null, maxLand: null, minPrice: null, maxPrice: null,
    includePart: false,
    includeBundle: false,
    area: null,
    mode: 'heat',
    metric: 'em',
    level: 'o',
    base: 'map',
    parcels: true,
  };
}

// base: passes every filter except property type (by-type charts need all six)
// map:  passes every filter except the selected area (the map always shows the country)
// sel:  passes everything
export function select(store, s) {
  const { n, t, m, f, v, r, b, c, s: bt, p, a, o, k, l, u, z } = store;
  const base = new Int32Array(n), map = new Int32Array(n), sel = new Int32Array(n);
  let nBase = 0, nMap = 0, nSel = 0;

  const m0 = (s.y0 - store.firstYear) * 12, m1 = (s.y1 - store.firstYear) * 12 + 11;
  // Asking for a land size means asking for these houses too, even past the default cut.
  const wantsBigLand = s.includeBundle || s.minLand !== null || s.maxLand !== null;
  const blocked = (s.includePart ? 0 : FLAG_PART) | (s.includeBundle ? 0 : FLAG_BUNDLE) | (wantsBigLand ? 0 : FLAG_BIG_LAND);
  const kinds = new Uint8Array(16), markets = new Uint8Array(16), types = new Uint8Array(8);
  s.kinds.forEach((x) => { kinds[x] = 1; });
  s.markets.forEach((x) => { markets[x] = 1; });
  s.types.forEach((x) => { types[x] = 1; });
  const areaKey = s.area ? (s.area.level === 'o' ? o : k) : null;
  const areaId = s.area ? s.area.id : 0;
  const newOnly = s.build === 'new', usedOnly = s.build === 'used';
  // Land has no build year, so any limit on the year leaves it out.
  const builtOn = s.b0 > store.builtMin || s.b1 < store.builtMax;
  const builtLow = s.b0 > store.builtMin ? s.b0 : 1, builtHigh = s.b1 < store.builtMax ? s.b1 : 9999;

  for (let i = 0; i < n; i++) {
    if (m[i] < m0 || m[i] > m1) continue;
    if (s.fresh && u[i] >= s.fresh) continue;
    if (f[i] & blocked) continue;
    if (!kinds[v[i]] || !markets[r[i]]) continue;
    if (newOnly && !(f[i] & FLAG_NEW)) continue;
    if (usedOnly && f[i] & FLAG_NEW) continue;
    if (s.phases.size && !s.phases.has(z[i] ? Math.max(z[i], EARLY) : 0)) continue;
    if (s.constructions.size && !s.constructions.has(c[i])) continue;
    if (s.buildingTypes.size && !s.buildingTypes.has(bt[i])) continue;
    if (builtOn && (b[i] < builtLow || b[i] > builtHigh)) continue;
    if (s.minArea !== null && a[i] < s.minArea) continue;
    if (s.maxArea !== null && a[i] > s.maxArea) continue;
    if (s.minLand !== null && l[i] < s.minLand) continue;
    if (s.maxLand !== null && l[i] > s.maxLand) continue;
    if (s.minPrice !== null && p[i] < s.minPrice) continue;
    if (s.maxPrice !== null && p[i] > s.maxPrice) continue;

    const inArea = !areaKey || areaKey[i] === areaId;
    if (inArea) base[nBase++] = i;
    if (types[t[i]]) {
      map[nMap++] = i;
      if (inArea) sel[nSel++] = i;
    }
  }
  return { base: base.subarray(0, nBase), map: map.subarray(0, nMap), sel: sel.subarray(0, nSel) };
}

const emptyCell = () => ({ n: 0, value: 0, em: [], bm: [], price: [], ratio: [] });

function collect(cell, store, i) {
  cell.n++;
  cell.value += store.p[i];
  cell.price.push(store.p[i]);
  const em = store.em[i], bm = store.bm[i], ratio = store.ratio[i];
  if (em === em) cell.em.push(em);
  if (bm === bm) cell.bm.push(bm);
  if (ratio === ratio) cell.ratio.push(ratio);
}

function summarise(cell) {
  return {
    n: cell.n,
    value: cell.value,
    nEm: cell.em.length,
    nBm: cell.bm.length,
    nRatio: cell.ratio.length,
    em: median(cell.em),
    bm: median(cell.bm),
    price: median(cell.price),
    ratio: median(cell.ratio),
  };
}

export function analyse(store, s, lists) {
  const years = [];
  for (let y = s.y0; y <= s.y1; y++) years.push(y);

  // Year by type, from the list that ignores the type filter.
  const yearType = new Map();
  for (const y of years) for (const t of TYPE_IDS) yearType.set(y * 10 + t, emptyCell());
  for (const i of lists.base) {
    collect(yearType.get((store.firstYear + Math.floor(store.m[i] / 12)) * 10 + store.t[i]), store, i);
  }
  const byYearType = new Map();
  for (const [key, cell] of yearType) byYearType.set(key, summarise(cell));

  // Quarterly price per selected type.
  const q0 = (s.y0 - store.firstYear) * 4;
  const q1 = Math.min((s.y1 - store.firstYear) * 4 + 3, Math.floor(store.meta.lastMonth / 3));
  const quarters = [];
  for (let q = q0; q <= q1; q++) quarters.push(q);
  const quarterType = new Map();
  for (const t of s.types) quarterType.set(t, quarters.map(() => []));
  const total = emptyCell();
  const yearly = years.map(emptyCell);
  const ratioValues = [];
  for (const i of lists.sel) {
    const q = Math.floor(store.m[i] / 3);
    const em = store.em[i];
    if (em === em) quarterType.get(store.t[i])[q - q0].push(em);
    collect(total, store, i);
    collect(yearly[store.firstYear + Math.floor(store.m[i] / 12) - s.y0], store, i);
    if (store.ratio[i] === store.ratio[i]) ratioValues.push(store.ratio[i]);
  }
  const byQuarterType = new Map();
  for (const [t, cells] of quarterType) {
    byQuarterType.set(t, cells.map((values) => ({ n: values.length, em: values.length >= MIN_SAMPLE ? median(values) : NaN })));
  }

  const perYear = yearly.map(summarise);
  const totals = summarise(total);
  const usable = perYear.map((x, i) => ({ ...x, year: years[i] })).filter((x) => x.nEm >= MIN_SAMPLE);
  const last = usable[usable.length - 1], before = usable[usable.length - 2], first = usable[0];
  const usableRatio = perYear.filter((x) => x.nRatio >= MIN_SAMPLE);

  return {
    years, quarters, byYearType, byQuarterType, totals, perYear,
    latest: last || null,
    yoy: last && before ? last.em / before.em - 1 : NaN,
    growth: last && first && last !== first ? last.em / first.em - 1 : NaN,
    growthFrom: first ? first.year : null,
    latestRatio: usableRatio.length ? usableRatio[usableRatio.length - 1].ratio : NaN,
    ratioValues,
  };
}

// Raw prices fall as land grows, because big plots sit in the countryside. Each house is
// therefore also set against houses of similar size in the same cadastral community.
export function housesByLand(store, list) {
  const houses = list.filter((i) => store.t[i] === HOUSE && store.em[i] === store.em[i]);
  const yearOf = (i) => Math.floor(store.m[i] / 12);
  const perYear = new Map();
  for (const i of houses) {
    if (!perYear.has(yearOf(i))) perYear.set(yearOf(i), []);
    perYear.get(yearOf(i)).push(store.em[i]);
  }
  const yearMedian = new Map([...perYear].map(([year, values]) => [year, median(values)]));

  const peers = new Map();
  const sizeClass = (area) => SIZE_CLASSES.filter((edge) => area > edge).length;
  for (const i of houses) {
    const key = store.k[i] * 10 + sizeClass(store.a[i]);
    if (!peers.has(key)) peers.set(key, []);
    peers.get(key).push(i);
  }

  const bands = LAND_BANDS.map(() => ({ all: emptyCell(), peers: [] }));
  const bandOf = (land) => LAND_BANDS.findIndex((band) => land < band.hi);
  for (const i of houses) collect(bands[bandOf(store.l[i])].all, store, i);
  for (const group of peers.values()) {
    if (group.length < MIN_PEERS) continue;
    const logs = group.map((i) => Math.log(store.em[i] / yearMedian.get(yearOf(i))));
    const mean = logs.reduce((sum, v) => sum + v, 0) / logs.length;
    group.forEach((i, at) => bands[bandOf(store.l[i])].peers.push(logs[at] - mean));
  }
  return bands.map(({ all, peers: gaps }, at) => ({
    ...summarise(all),
    label: LAND_BANDS[at].label,
    nPeers: gaps.length,
    peers: gaps.length >= MIN_PEER_SAMPLE ? Math.exp(median(gaps)) - 1 : NaN,
  }));
}

const LAST_MONTHS = -1;   // stands in for a year that has only just begun
const usualKey = (type, period, municipality) => `${type}|${period}|${municipality}`;
let usual = null;

// Ratios of ordinary market sales, the ones the default filters keep, by type, year and municipality.
function usualGroups(store) {
  if (usual?.n === store.n) return usual;
  const { lastMonth, recentFrom } = store.meta;
  const groups = new Map(), centres = new Map();
  const add = (key, ratio) => {
    if (groups.has(key)) groups.get(key).push(ratio); else groups.set(key, [ratio]);
  };
  const { kinds, markets } = defaultState(store);
  for (let i = 0; i < store.n; i++) {
    const month = store.m[i];
    // Only the years that are always loaded, so that loading the older ones moves nothing.
    if (store.lon[i] && month >= (recentFrom - store.firstYear) * 12) {
      const centre = centres.get(store.o[i]) || { x: 0, y: 0, n: 0 };
      centre.x += store.mx[i];
      centre.y += store.my[i];
      centre.n++;
      centres.set(store.o[i], centre);
    }
    const ratio = store.ratio[i];
    if (ratio !== ratio || unfinished(store, i) || store.f[i] & (FLAG_PART | FLAG_BUNDLE | FLAG_BIG_LAND)) continue;
    if (!kinds.has(store.v[i]) || !markets.has(store.r[i])) continue;
    add(usualKey(store.t[i], Math.floor(month / 12), store.o[i]), ratio);
    if (month > lastMonth - 12) add(usualKey(store.t[i], LAST_MONTHS, store.o[i]), ratio);
  }
  for (const centre of centres.values()) {
    centre.x /= centre.n;
    centre.y /= centre.n;
  }
  usual = { n: store.n, groups, centres, found: new Map() };
  return usual;
}

// GURS values are all from one day while prices moved for years, so a ratio alone mostly tells
// when a sale happened. This is the ratio similar sales had in the same year and place.
export function usualRatio(store, i) {
  if (store.ratio[i] !== store.ratio[i] || unfinished(store, i)) return null;
  const { groups, centres, found } = usualGroups(store);
  const { lastMonth } = store.meta;
  const year = Math.floor(store.m[i] / 12);
  const begun = year === Math.floor(lastMonth / 12) && lastMonth % 12 < 11;
  const period = begun ? LAST_MONTHS : year;
  const key = usualKey(store.t[i], period, store.o[i]);
  if (found.has(key)) return found.get(key);

  const home = centres.get(store.o[i]);
  const gap = (centre) => (centre.x - home.x) ** 2 + (centre.y - home.y) ** 2;
  const nearest = home ? [...centres.keys()].sort((a, b) => gap(centres.get(a)) - gap(centres.get(b))) : [store.o[i]];
  let sales = [], places = 0;
  while (sales.length < USUAL_SALES && places < Math.min(USUAL_PLACES, nearest.length)) {
    sales = sales.concat(groups.get(usualKey(store.t[i], period, nearest[places])) || []);
    places++;
  }
  const sorted = Float64Array.from(sales).sort();
  const result = {
    enough: sales.length >= USUAL_SALES,
    n: sales.length,
    places: nearest.slice(0, places),
    year: begun ? null : store.firstYear + year,
    ratio: quantile(sorted, 0.5),
    low: quantile(sorted, 0.25),
    high: quantile(sorted, 0.75),
  };
  found.set(key, result);
  return result;
}

export function regions(store, s, list, level) {
  const key = level === 'o' ? store.o : store.k;
  const groups = new Map();
  const firstMonth = (s.y0 - store.firstYear) * 12, lastYearMonth = (s.y1 - store.firstYear) * 12;
  // Houses have no EUR/m2 before this year, so their growth has to start there.
  const houseStart = Math.max(firstMonth, (store.meta.houseAreaFrom - store.firstYear) * 12);
  for (const i of list) {
    const id = key[i];
    let g = groups.get(id);
    if (!g) groups.set(id, (g = { all: emptyCell(), first: [], last: [] }));
    collect(g.all, store, i);
    const em = store.em[i];
    if (em === em) {
      if (store.m[i] < (store.t[i] === HOUSE ? houseStart : firstMonth) + 12) g.first.push(em);
      if (store.m[i] >= lastYearMonth) g.last.push(em);
    }
  }
  const out = new Map();
  const comparable = s.y1 > s.y0;
  for (const [id, g] of groups) {
    const rec = summarise(g.all);
    rec.growth = comparable && g.first.length >= MIN_GROWTH_SAMPLE && g.last.length >= MIN_GROWTH_SAMPLE
      ? median(g.last) / median(g.first) - 1 : NaN;
    out.set(id, rec);
  }
  return out;
}

export function metricValue(rec, metric) {
  if (!rec) return NaN;
  switch (metric) {
    case 'em': return rec.nEm >= MIN_SAMPLE ? rec.em : NaN;
    case 'bm': return rec.nBm >= MIN_SAMPLE ? rec.bm : NaN;
    case 'price': return rec.n >= MIN_SAMPLE ? rec.price : NaN;
    case 'ratio': return rec.nRatio >= MIN_SAMPLE ? rec.ratio : NaN;
    case 'growth': return rec.growth;
    case 'count': return rec.n;
    default: return NaN;
  }
}

function joinDetails(recent, older) {
  const shift = recent.dict.length;
  return {
    dict: recent.dict.concat(older.dict),
    address: recent.address.concat(older.address.map((at) => at + shift)),
    place: recent.place.concat(older.place.map((at) => at + shift)),
    day: recent.day.concat(older.day),
    id: recent.id.concat(older.id),
    farm: recent.farm.concat(older.farm),
  };
}

let details = null, detailsHaveOlder = false;
export function loadDetails(store) {
  details ||= json('data/details.json');
  if (store.older && !detailsHaveOlder) {
    detailsHaveOlder = true;
    details = Promise.all([details, json('data/details-old.json')]).then(([recent, older]) => joinDetails(recent, older));
  }
  return details;
}

export const PART_TYPES = {
  1: 'hiša', 2: 'stanovanje', 3: 'parkirno mesto', 4: 'garaža', 13: 'kmetijska stavba', 14: 'pomožni prostor', 15: 'drug del stavbe',
};
export const LAND_TYPES = {
  1: 'stavbno zemljišče', 2: 'stavbno zemljišče', 3: 'stavbno zemljišče', 4: 'infrastruktura', 5: 'zemljišče ob stavbi',
  6: 'cesta ali parkirišče', 7: 'kmetijsko zemljišče', 8: 'trajni nasad', 9: 'gozd', 10: 'neplodno zemljišče',
};

const files = new Map();

// The building parts and parcels of one sale. Values already count only the share that was sold.
export async function loadItems(store, i, deal) {
  const home = store.k[i];
  if (!files.has(home)) {
    files.set(home, json(`data/items/${home}.json`).catch((error) => { files.delete(home); throw error; }));
  }
  const [parts, parcels] = (await files.get(home))[deal] || [[], []];
  const place = (x, y) => ({ lon: x / 1e5, lat: y / 1e5 });
  return [
    ...parts.map(([ko, number, unit, type, area, share, value, x, y]) => (
      { kind: 'building', ko: ko || home, number, unit, type, area, share, value, ...place(x, y) })),
    ...parcels.map(([ko, number, type, area, share, value, x, y]) => (
      { kind: 'parcel', ko: ko || home, number, type, area, share, value, ...place(x, y) })),
  ];
}
