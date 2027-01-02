// What the page takes live from the public GURS map services: imagery, parcel boundaries and
// the outlines of the parcels and buildings in one sale. Everything else works without them.

const HOST = 'https://ipi.eprostor.gov.si';
const TILE = 512;
const TIMEOUT_MS = 8000;
const LOT = 80;          // parcels asked for at once, so the address stays short enough
const MAX_ITEMS = 400;   // a few bulk sales cover thousands of parts

const CREDIT = '© GURS';

export const TOPO_ZOOM = 16;     // a 1:50.000 sheet is only blots from here on, so the base map returns
export const PARCEL_ZOOM = 15;   // GURS draws parcels only from about this scale on

function wms(service, layers, format, size = TILE) {
  return `${HOST}/${service}/wms?service=WMS&version=1.1.1&request=GetMap&srs=EPSG:3857&styles=&transparent=true`
    + `&width=${size}&height=${size}&layers=${layers}&format=${format}&bbox={bbox-epsg-3857}`;
}

const raster = (layer, zooms = {}) => ({
  zooms,
  source: {
    type: 'raster',
    tiles: [wms('wms-si-gurs-dts', layer, 'image/vnd.jpeg-png', TILE * (window.devicePixelRatio > 1 ? 2 : 1))],
    tileSize: TILE,
    attribution: CREDIT,
  },
});

// The detailed orthophoto is a patchwork from afar, so a smoothed overview stands in for it.
export const BASES = {
  map: { label: 'Karta', layers: [] },
  photo: { label: 'Ortofoto', layers: [raster('SI.GURS.ZPDZ:PREGLEDNI_OF_008', { maxzoom: 12 }), raster('SI.GURS.ZPDZ:DOF025_3857', { minzoom: 12 })] },
  topo: { label: 'Topografska', layers: [raster('SI.GURS.DK:DTK50', { maxzoom: TOPO_ZOOM })] },
  relief: { label: 'Relief', layers: [raster('SI.GURS.ZPDZ:LIDAR')] },
};

export const PARCEL_TILES = {
  type: 'vector',
  tiles: [wms('wms-si-gurs-kn', 'SI.GURS.KN:OSNOVNI_PARCELE,SI.GURS.KN:OSNOVNI_PARCELE_CENTROID,SI.GURS.KN:STAVBE_OBRIS', 'application/vnd.mapbox-vector-tile')],
  minzoom: PARCEL_ZOOM,
  maxzoom: PARCEL_ZOOM + 1,
  attribution: CREDIT,
};

async function query(type, filter, properties) {
  const params = new URLSearchParams({
    service: 'WFS', version: '2.0.0', request: 'GetFeature', outputFormat: 'application/json', srsName: 'EPSG:4326',
    typeNames: `SI.GURS.KN:${type}`, cql_filter: filter, propertyName: properties,
  });
  const response = await fetch(`${HOST}/wfs-si-gurs-kn/wfs?${params}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`GURS: HTTP ${response.status}`);
  return (await response.json()).features;
}

// The cadastre keeps its history from May 2022. A parcel divided since is drawn as it was on the
// day of the sale, and an older sale gets the oldest outline there is.
function asOf(versions, date) {
  const sorted = versions.sort((a, b) => (a.properties.DATUM_OD < b.properties.DATUM_OD ? -1 : 1));
  return sorted.filter((v) => v.properties.DATUM_OD.slice(0, 10) <= date).pop() || sorted[0];
}

const LAYERS = {
  parcel: { type: 'PARCELE_H', number: 'ST_PARCELE', shape: 'GEOM', literal: (v) => `'${String(v).replace(/'/g, "''")}'` },
  building: { type: 'STAVBE_H', number: 'ST_STAVBE', shape: 'OBRIS_GEOM', literal: Number },
};

async function outlinesOf(kind, items, date) {
  const { type, number, shape, literal } = LAYERS[kind];
  const byKo = new Map();
  for (const item of items) {
    if (item.kind !== kind || !item.number) continue;
    if (!byKo.has(item.ko)) byKo.set(item.ko, new Set());
    byKo.get(item.ko).add(item.number);
  }
  const requests = [];
  for (const [ko, numbers] of byKo) {
    const all = [...numbers];
    for (let at = 0; at < all.length; at += LOT) {
      const list = all.slice(at, at + LOT).map(literal).join(',');
      requests.push(query(type, `KO_ID=${ko} AND ${number} IN (${list})`, `KO_ID,${number},${shape},DATUM_OD,DATUM_DO`));
    }
  }
  const versions = new Map();
  for (const feature of (await Promise.all(requests)).flat()) {
    if (!feature.geometry) continue;
    const key = `${kind}/${feature.properties.KO_ID}/${feature.properties[number]}`;
    if (!versions.has(key)) versions.set(key, []);
    versions.get(key).push(feature);
  }
  return new Map([...versions].map(([key, list]) => [key, asOf(list, date).geometry]));
}

export const outlineKey = (item) => `${item.kind}/${item.ko}/${item.number}`;

// Geometry by outlineKey for everything in a sale that GURS still knows.
export async function outlines(items, date) {
  const some = items.slice(0, MAX_ITEMS);
  const [parcels, buildings] = await Promise.all([outlinesOf('parcel', some, date), outlinesOf('building', some, date)]);
  return new Map([...parcels, ...buildings]);
}
