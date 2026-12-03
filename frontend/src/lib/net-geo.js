/**
 * Map drawing for the network map (views/NetMap.vue): the world outline and the projection that turns
 * latitude/longitude into x/y. The libraries and the outline data are loaded only when the map page
 * is opened (separate files), so the rest of the dashboard doesn't carry them. The coarse outline
 * (110 m) comes first; a finer one (50 m) is fetched when someone zooms in far enough to need it.
 */
let libs = null;
const worlds = {};

export function loadGeo() {
  libs ??= Promise.all([import('d3-geo'), import('topojson-client'), import('world-atlas/countries-110m.json')]).then(([d3, topo, w]) => {
    worlds.lo = w.default;
    return { d3, topo };
  });
  return libs;
}

/** The finer outline, or null if it can't be loaded. */
export async function loadDetail() {
  if (worlds.hi) return worlds.hi;
  try {
    worlds.hi = (await import('world-atlas/countries-50m.json')).default;
  } catch {
    worlds.hi = null;
  }
  return worlds.hi;
}

/** A Natural Earth projection with the whole world fitted into w x h. */
export function makeProjection(d3, w, h) {
  return d3.geoNaturalEarth1().fitExtent(
    [
      [8, 8],
      [Math.max(9, w - 8), Math.max(9, h - 8)],
    ],
    { type: 'Sphere' }
  );
}

/** SVG path strings for the backdrop: { sphere, graticule, land, borders }. */
export function backdrop({ d3, topo }, projection, detail = false) {
  const world = detail && worlds.hi ? worlds.hi : worlds.lo;
  const path = d3.geoPath(projection);
  return {
    sphere: path({ type: 'Sphere' }),
    graticule: path(d3.geoGraticule10()),
    land: path(topo.feature(world, world.objects.land)),
    borders: path(topo.mesh(world, world.objects.countries, (a, b) => a !== b)),
  };
}

/**
 * A great-circle line between two [lon, lat] points as an SVG path. Sampled every ~1.5 degrees so it
 * stays smooth when zoomed in; a line that crosses the edge of the map is split instead of drawn across it.
 */
export function arc({ d3 }, projection, a, b, width = 1000) {
  const along = d3.geoInterpolate(a, b);
  const steps = Math.min(160, Math.max(2, Math.ceil(((d3.geoDistance(a, b) * 180) / Math.PI) / 1.5)));
  let d = '';
  let prev = null;
  for (let i = 0; i <= steps; i++) {
    const p = projection(along(i / steps));
    if (!p) continue;
    const jump = prev && Math.abs(p[0] - prev[0]) > width * 0.5;
    d += `${!prev || jump ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`;
    prev = p;
  }
  return d;
}
