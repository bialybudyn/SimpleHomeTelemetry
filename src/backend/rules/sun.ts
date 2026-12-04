/**
 * Obliczenie wschodu i zachodu słońca (algorytm SunCalc / równanie wschodu słońca).
 * Zwraca chwile UTC (Date); dokładność rzędu minuty — wystarcza do automatyzacji.
 */
const dayMs = 86_400_000;
const J1970 = 2440588;
const J2000 = 2451545;
const rad = Math.PI / 180;
const e = rad * 23.4397; // nachylenie ekliptyki
const J0 = 0.0009;

const toJulian = (d: Date): number => d.valueOf() / dayMs - 0.5 + J1970;
const fromJulian = (j: number): Date => new Date((j + 0.5 - J1970) * dayMs);
const toDays = (d: Date): number => toJulian(d) - J2000;

const solarMeanAnomaly = (d: number): number => rad * (357.5291 + 0.98560028 * d);
const eclipticLongitude = (M: number): number =>
  M + rad * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M)) + rad * 102.9372 + Math.PI;
const declination = (L: number): number => Math.asin(Math.sin(e) * Math.sin(L));
const julianCycle = (d: number, lw: number): number => Math.round(d - J0 - lw / (2 * Math.PI));
const approxTransit = (Ht: number, lw: number, n: number): number => J0 + (Ht + lw) / (2 * Math.PI) + n;
const solarTransitJ = (ds: number, M: number, L: number): number => J2000 + ds + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
const hourAngle = (h: number, phi: number, d: number): number =>
  Math.acos((Math.sin(h) - Math.sin(phi) * Math.sin(d)) / (Math.cos(phi) * Math.cos(d)));

/** Wschód i zachód słońca dla daty i współrzędnych. null gdy słońce nie wschodzi/zachodzi (dalekie szerokości). */
export function sunTimes(date: Date, lat: number, lon: number): { sunrise: Date | null; sunset: Date | null } {
  const lw = rad * -lon;
  const phi = rad * lat;
  const d = toDays(date);
  const n = julianCycle(d, lw);
  const ds = approxTransit(0, lw, n);
  const M = solarMeanAnomaly(ds);
  const L = eclipticLongitude(M);
  const dec = declination(L);
  const Jnoon = solarTransitJ(ds, M, L);
  const h0 = -0.833 * rad; // standardowy kąt wschodu/zachodu (z refrakcją)
  const cosH = (Math.sin(h0) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec));
  if (cosH > 1 || cosH < -1) return { sunrise: null, sunset: null };
  const w0 = hourAngle(h0, phi, dec);
  const Jset = solarTransitJ(approxTransit(w0, lw, n), M, L);
  const Jrise = Jnoon - (Jset - Jnoon);
  return { sunrise: fromJulian(Jrise), sunset: fromJulian(Jset) };
}
