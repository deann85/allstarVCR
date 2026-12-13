'use strict';
/**
 * Regions for the Scene's regional weather map and the national radar (lower 48 states): the map's
 * centre and zoom, and the cities shown on it, each with the NWS observation station (an airport)
 * whose latest report gives the temperature now. The most important cities come first: the map
 * leaves out the later ones when their labels would collide.
 */
const c = (name, st, lat, lon, side = 'r') => ({ name, st, lat, lon, side });

const REGIONS = [
  {
    id: 'northeast',
    name: 'Northeast',
    center: { lat: 42.6, lon: -74.2 },
    zoom: 6,
    cities: [c('Boston', 'KBOS', 42.36, -71.01), c('New York', 'KNYC', 40.78, -73.97), c('Philadelphia', 'KPHL', 39.87, -75.24, 'l'), c('Albany', 'KALB', 42.75, -73.8), c('Hartford', 'KBDL', 41.94, -72.68), c('Portland ME', 'KPWM', 43.65, -70.31), c('Burlington', 'KBTV', 44.47, -73.15, 'l'), c('Buffalo', 'KBUF', 42.94, -78.74), c('Pittsburgh', 'KPIT', 40.49, -80.23)],
  },
  {
    id: 'midatlantic',
    name: 'Mid-Atlantic',
    center: { lat: 38.4, lon: -77.6 },
    zoom: 6,
    cities: [c('Washington', 'KDCA', 38.85, -77.04, 'l'), c('Baltimore', 'KBWI', 39.18, -76.67), c('Richmond', 'KRIC', 37.51, -77.32), c('Norfolk', 'KORF', 36.9, -76.19), c('Philadelphia', 'KPHL', 39.87, -75.24), c('Roanoke', 'KROA', 37.32, -79.97), c('Charleston WV', 'KCRW', 38.37, -81.59, 'l'), c('Harrisburg', 'KMDT', 40.19, -76.76, 'l'), c('Raleigh', 'KRDU', 35.88, -78.79)],
  },
  {
    id: 'southeast',
    name: 'Southeast',
    center: { lat: 33.4, lon: -82.8 },
    zoom: 6,
    cities: [c('Atlanta', 'KATL', 33.63, -84.44), c('Charlotte', 'KCLT', 35.21, -80.94), c('Raleigh', 'KRDU', 35.88, -78.79), c('Columbia', 'KCAE', 33.94, -81.12), c('Savannah', 'KSAV', 32.13, -81.2), c('Jacksonville', 'KJAX', 30.49, -81.69), c('Birmingham', 'KBHM', 33.56, -86.75, 'l'), c('Tallahassee', 'KTLH', 30.39, -84.35, 'l'), c('Charleston SC', 'KCHS', 32.9, -80.04)],
  },
  {
    id: 'florida',
    name: 'Florida',
    center: { lat: 27.9, lon: -83.2 },
    zoom: 6,
    cities: [c('Miami', 'KMIA', 25.79, -80.29), c('Orlando', 'KMCO', 28.43, -81.31), c('Tampa', 'KTPA', 27.96, -82.54, 'l'), c('Jacksonville', 'KJAX', 30.49, -81.69), c('Tallahassee', 'KTLH', 30.39, -84.35, 'l'), c('Key West', 'KEYW', 24.56, -81.76, 'l'), c('Fort Myers', 'KRSW', 26.54, -81.76, 'l'), c('Pensacola', 'KPNS', 30.47, -87.19)],
  },
  {
    id: 'tnvalley',
    name: 'Tennessee & Ohio Valleys',
    center: { lat: 36.6, lon: -86.6 },
    zoom: 6,
    cities: [c('Nashville', 'KBNA', 36.12, -86.68), c('Memphis', 'KMEM', 35.04, -89.98), c('Knoxville', 'KTYS', 35.81, -83.99), c('Chattanooga', 'KCHA', 35.04, -85.2, 'l'), c('Huntsville', 'KHSV', 34.64, -86.77), c('Louisville', 'KSDF', 38.17, -85.73), c('Lexington', 'KLEX', 38.04, -84.61), c('Cincinnati', 'KCVG', 39.04, -84.67), c('Little Rock', 'KLIT', 34.73, -92.23), c('Asheville', 'KAVL', 35.43, -82.54)],
  },
  {
    id: 'greatlakes',
    name: 'Great Lakes & Midwest',
    center: { lat: 41.9, lon: -87.4 },
    zoom: 6,
    cities: [c('Chicago', 'KORD', 41.98, -87.9, 'l'), c('Detroit', 'KDTW', 42.21, -83.35), c('Indianapolis', 'KIND', 39.72, -86.29), c('Milwaukee', 'KMKE', 42.95, -87.9), c('Columbus', 'KCMH', 40.0, -82.88), c('Cleveland', 'KCLE', 41.41, -81.85), c('Grand Rapids', 'KGRR', 42.88, -85.52), c('St. Louis', 'KSTL', 38.75, -90.37), c('Des Moines', 'KDSM', 41.53, -93.66), c('Green Bay', 'KGRB', 44.48, -88.13)],
  },
  {
    id: 'southplains',
    name: 'Southern Plains & Gulf Coast',
    center: { lat: 32.0, lon: -95.2 },
    zoom: 6,
    cities: [c('Dallas', 'KDFW', 32.9, -97.04), c('Houston', 'KIAH', 29.98, -95.34), c('San Antonio', 'KSAT', 29.53, -98.47, 'l'), c('Austin', 'KAUS', 30.19, -97.67), c('Oklahoma City', 'KOKC', 35.39, -97.6), c('Tulsa', 'KTUL', 36.2, -95.89), c('Shreveport', 'KSHV', 32.45, -93.82), c('New Orleans', 'KMSY', 29.99, -90.25), c('Jackson', 'KJAN', 32.32, -90.08), c('Lubbock', 'KLBB', 33.66, -101.82)],
  },
  {
    id: 'northplains',
    name: 'Plains',
    center: { lat: 42.8, lon: -98.5 },
    zoom: 6,
    cities: [c('Minneapolis', 'KMSP', 44.88, -93.23), c('Fargo', 'KFAR', 46.93, -96.81), c('Bismarck', 'KBIS', 46.77, -100.75), c('Sioux Falls', 'KFSD', 43.58, -96.74), c('Rapid City', 'KRAP', 44.04, -103.05), c('Omaha', 'KOMA', 41.3, -95.89), c('Kansas City', 'KMCI', 39.3, -94.71), c('Wichita', 'KICT', 37.65, -97.43), c('North Platte', 'KLBF', 41.12, -100.68)],
  },
  {
    id: 'rockies',
    name: 'Rockies & Southwest',
    center: { lat: 36.8, lon: -109.2 },
    zoom: 6,
    cities: [c('Denver', 'KDEN', 39.85, -104.66), c('Salt Lake City', 'KSLC', 40.79, -111.97), c('Albuquerque', 'KABQ', 35.04, -106.61), c('Phoenix', 'KPHX', 33.43, -112.02, 'l'), c('Tucson', 'KTUS', 32.13, -110.96), c('Las Vegas', 'KLAS', 36.08, -115.15, 'l'), c('El Paso', 'KELP', 31.81, -106.38), c('Flagstaff', 'KFLG', 35.14, -111.67), c('Grand Junction', 'KGJT', 39.12, -108.53), c('Cheyenne', 'KCYS', 41.16, -104.81)],
  },
  {
    id: 'california',
    name: 'California & Nevada',
    center: { lat: 36.8, lon: -119.4 },
    zoom: 6,
    cities: [c('Los Angeles', 'KLAX', 33.94, -118.41, 'l'), c('San Diego', 'KSAN', 32.73, -117.18), c('San Francisco', 'KSFO', 37.62, -122.37, 'l'), c('Sacramento', 'KSAC', 38.51, -121.49), c('Fresno', 'KFAT', 36.78, -119.72), c('Reno', 'KRNO', 39.5, -119.77), c('Las Vegas', 'KLAS', 36.08, -115.15), c('Redding', 'KRDD', 40.51, -122.29), c('Bakersfield', 'KBFL', 35.43, -119.06)],
  },
  {
    id: 'northwest',
    name: 'Pacific Northwest',
    center: { lat: 45.4, lon: -119.6 },
    zoom: 6,
    cities: [c('Seattle', 'KSEA', 47.45, -122.31), c('Portland', 'KPDX', 45.59, -122.6), c('Spokane', 'KGEG', 47.62, -117.53), c('Boise', 'KBOI', 43.56, -116.22), c('Eugene', 'KEUG', 44.12, -123.21), c('Medford', 'KMFR', 42.37, -122.87), c('Yakima', 'KYKM', 46.57, -120.54), c('Bend', 'KRDM', 44.25, -121.15), c('Missoula', 'KMSO', 46.92, -114.09)],
  },
];

const NATIONAL = {
  id: 'national',
  name: 'United States',
  center: { lat: 37.6, lon: -96.2 },
  zoom: 5,
  scale: 0.84, // zoom 5 is a little too big for the lower 48 on 1280x720; drawn at 84 %
  // Most important first: when labels would collide, the ones later in the list are left out.
  cities: [c('New York', 'KNYC', 40.78, -73.97), c('Los Angeles', 'KLAX', 33.94, -118.41), c('Chicago', 'KORD', 41.98, -87.9), c('Dallas', 'KDFW', 32.9, -97.04), c('Miami', 'KMIA', 25.79, -80.29, 'l'), c('Atlanta', 'KATL', 33.63, -84.44), c('Denver', 'KDEN', 39.85, -104.66), c('Seattle', 'KSEA', 47.45, -122.31), c('Houston', 'KIAH', 29.98, -95.34), c('Washington', 'KDCA', 38.85, -77.04), c('Phoenix', 'KPHX', 33.43, -112.02), c('San Francisco', 'KSFO', 37.62, -122.37), c('Minneapolis', 'KMSP', 44.88, -93.23), c('Boston', 'KBOS', 42.36, -71.01), c('Nashville', 'KBNA', 36.12, -86.68), c('Kansas City', 'KMCI', 39.3, -94.71), c('Salt Lake City', 'KSLC', 40.79, -111.97), c('Billings', 'KBIL', 45.81, -108.54)],
};

const REGION_IDS = REGIONS.map((r) => r.id);
const byId = (id) => REGIONS.find((r) => r.id === id) || null;

/** The region whose cities are closest to a place (the node's location), or null for no place. */
function nearestRegion(loc) {
  if (!loc || !Number.isFinite(loc.lat) || !Number.isFinite(loc.lon)) return null;
  const d2 = (a, b) => (a.lat - b.lat) ** 2 + ((a.lon - b.lon) * Math.cos((a.lat * Math.PI) / 180)) ** 2;
  let best = null;
  let bestD = Infinity;
  for (const r of REGIONS) {
    // Distance to the nearest of its cities (a better fit than the centre for odd-shaped regions).
    const d = Math.min(...r.cities.map((x) => d2(loc, x)));
    if (d < bestD) [best, bestD] = [r, d];
  }
  // Outside the lower 48 (Alaska, Hawaii, abroad): no region.
  return bestD < 6 ** 2 ? best : null;
}

module.exports = { REGIONS, NATIONAL, REGION_IDS, byId, nearestRegion };
