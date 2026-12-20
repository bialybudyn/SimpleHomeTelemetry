/**
 * Pomiar prędkości łącza przez speed.cloudflare.com (bez dodatkowych programów).
 * Ograniczony czasem i ilością danych, żeby automatyczne pomiary nie zjadały transferu.
 */

const BASE = 'https://speed.cloudflare.com';
const STREAMS = 4;
const PHASE_MS = 8000;
const WARMUP_MS = 1000;
const MAX_DOWN_BYTES = 300 * 1024 * 1024;
const MAX_UP_BYTES = 100 * 1024 * 1024;
const UP_CHUNK = 4 * 1024 * 1024;

export interface SpeedMeasurement {
  download: number;
  upload: number;
  ping: number;
  jitter: number;
  server: string;
  ip: string | null;
}

type Fetch = typeof fetch;

/** Publiczny adres IP i lokalizacja serwera Cloudflare (np. WAW). */
export async function cfTrace(f: Fetch = fetch, timeoutMs = 5000): Promise<{ ip: string | null; colo: string | null; ms: number }> {
  const started = performance.now();
  const res = await f('https://1.1.1.1/cdn-cgi/trace', { signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  const get = (k: string) => new RegExp(`^${k}=(.+)$`, 'm').exec(text)?.[1]?.trim() ?? null;
  return { ip: get('ip'), colo: get('colo'), ms: Math.round(performance.now() - started) };
}

async function latency(f: Fetch): Promise<{ ping: number; jitter: number }> {
  const times: number[] = [];
  for (let i = 0; i < 12; i++) {
    const t = performance.now();
    const res = await f(`${BASE}/__down?bytes=0`, { signal: AbortSignal.timeout(5000), cache: 'no-store' });
    await res.arrayBuffer();
    times.push(performance.now() - t);
  }
  const warm = times.slice(2);
  const sorted = [...warm].sort((a, b) => a - b);
  const ping = sorted[Math.floor(sorted.length / 2)];
  let jitter = 0;
  for (let i = 1; i < warm.length; i++) jitter += Math.abs(warm[i] - warm[i - 1]);
  jitter /= Math.max(1, warm.length - 1);
  return { ping: Math.round(ping * 10) / 10, jitter: Math.round(jitter * 10) / 10 };
}

async function download(f: Fetch): Promise<number> {
  const start = performance.now();
  const deadline = start + PHASE_MS;
  const ctrl = new AbortController();
  let total = 0;
  let counted = 0;
  const stream = async () => {
    while (performance.now() < deadline && total < MAX_DOWN_BYTES && !ctrl.signal.aborted) {
      const res = await f(`${BASE}/__down?bytes=25000000`, { signal: ctrl.signal, cache: 'no-store' });
      const reader = res.body!.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (performance.now() - start >= WARMUP_MS) counted += value.length;
        if (performance.now() >= deadline || total >= MAX_DOWN_BYTES) {
          ctrl.abort();
          break;
        }
      }
    }
  };
  await Promise.allSettled(Array.from({ length: STREAMS }, stream));
  const secs = (Math.min(performance.now(), deadline) - start - WARMUP_MS) / 1000;
  if (counted === 0 || secs <= 0) throw new Error('Pobieranie nie powiodło się');
  return Math.round(((counted * 8) / secs / 1e6) * 10) / 10;
}

async function upload(f: Fetch): Promise<number> {
  const payload = new Uint8Array(UP_CHUNK);
  const start = performance.now();
  const deadline = start + PHASE_MS;
  let sent = 0;
  let lastDone = start;
  const stream = async () => {
    while (performance.now() < deadline && sent < MAX_UP_BYTES) {
      const res = await f(`${BASE}/__up`, { method: 'POST', body: payload, signal: AbortSignal.timeout(PHASE_MS + 5000), cache: 'no-store' });
      await res.arrayBuffer();
      sent += UP_CHUNK;
      lastDone = performance.now();
    }
  };
  await Promise.allSettled(Array.from({ length: STREAMS }, stream));
  const secs = (lastDone - start) / 1000;
  if (sent === 0 || secs <= 0) throw new Error('Wysyłanie nie powiodło się');
  return Math.round(((sent * 8) / secs / 1e6) * 10) / 10;
}

export async function runSpeedtest(f: Fetch = fetch): Promise<SpeedMeasurement> {
  const trace = await cfTrace(f).catch(() => ({ ip: null, colo: null, ms: 0 }));
  const lat = await latency(f);
  const down = await download(f);
  const up = await upload(f);
  return { download: down, upload: up, ping: lat.ping, jitter: lat.jitter, server: trace.colo ? `Cloudflare ${trace.colo}` : 'Cloudflare', ip: trace.ip };
}
