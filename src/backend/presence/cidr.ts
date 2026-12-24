/**
 * Dopasowanie adresu IPv4 do podsieci (CIDR) — bez zależności, do klasyfikacji obecności.
 * IPv6 i mapowane ::ffff: są ściągane do IPv4; cokolwiek innego nie pasuje do żadnej podsieci.
 */

/** Adres IPv4 jako liczba bez znaku (0..2^32-1) albo null, gdy to nie jest IPv4. */
export function ipToInt(ip: string): number | null {
  const bare = String(ip).trim().replace(/^::ffff:/i, '');
  const m = bare.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const p = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (p.some((n) => n > 255)) return null;
  // mnożenie zamiast przesunięć bitowych — unikamy znaku przy 32. bicie
  return p[0] * 16_777_216 + p[1] * 65_536 + p[2] * 256 + p[3];
}

/** Czy IPv4 `ip` należy do `cidr` (np. „10.0.0.0/24”, albo samo „10.0.0.5” = /32). */
export function ipInCidr(ip: string, cidr: string): boolean {
  const c = String(cidr).trim();
  if (!c) return false;
  const slash = c.indexOf('/');
  const net = slash < 0 ? c : c.slice(0, slash);
  const bits = slash < 0 ? 32 : Number(c.slice(slash + 1));
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const ni = ipToInt(net);
  const ii = ipToInt(ip);
  if (ni === null || ii === null) return false;
  if (bits === 0) return true;
  // Porównujemy część sieciową: dzielenie całkowite przez rozmiar bloku (bez operacji bitowych).
  const blockSize = 2 ** (32 - bits);
  return Math.floor(ii / blockSize) === Math.floor(ni / blockSize);
}
