/**
 * Ostatnie sekundy strumienia kamery w pamięci, bez dekodowania. ffmpeg przepisuje obraz (-c copy)
 * do MPEG-TS, a tu pakiety są dzielone na grupy od klatki kluczowej do następnej, z czasem przyjścia
 * każdej klatki. Dzięki temu da się wyciągnąć klatkę sprzed zdarzenia prawie bez obciążania procesora.
 */

const PACKET = 188;
/** Pierwszy strumień w MPEG-TS z ffmpeg. */
const VIDEO_PID = 0x100;
const PAT_PID = 0;
/** PMT pierwszego programu w MPEG-TS z ffmpeg. */
const PMT_PID = 0x1000;

export interface TsFrame {
  /** Znacznik czasu obrazu (s, jak w strumieniu). */
  pts: number;
  /** Czas przyjścia do serwera (ms epoki). */
  arrived: number;
}

interface Gop {
  packets: Buffer[];
  bytes: number;
  frames: TsFrame[];
}

/** Wycinek strumienia gotowy do dekodowania; `at` = chwila klatki na zegarze serwera (ms). */
export interface TsClip {
  data: Buffer;
  frames: { pts: number; at: number }[];
}

export class TsRing {
  private rest: Buffer = Buffer.alloc(0);
  private gops: Gop[] = [];
  private pat: Buffer | null = null;
  private pmt: Buffer | null = null;
  private bytes = 0;

  constructor(
    /** Ile obrazu wstecz trzymać (ms). */
    public keepMs: number,
    private readonly maxBytes = 64 * 1024 * 1024,
  ) {}

  push(chunk: Buffer, now: number): void {
    const buf = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    let i = 0;
    while (i + PACKET <= buf.length) {
      if (buf[i] !== 0x47) {
        i++; // zgubiona synchronizacja — szukamy początku pakietu
        continue;
      }
      this.packet(buf.subarray(i, i + PACKET), now);
      i += PACKET;
    }
    this.rest = Buffer.from(buf.subarray(i));
    this.trim(now);
  }

  private packet(p: Buffer, now: number): void {
    const pid = ((p[1] & 0x1f) << 8) | p[2];
    if (pid === PAT_PID) this.pat = p;
    else if (pid === PMT_PID) this.pmt = p;
    if (pid !== VIDEO_PID) return;
    if (p[1] & 0x40) {
      const h = pesHeader(p);
      if (h?.key) this.gops.push({ packets: [], bytes: 0, frames: [] });
      const gop = this.gops.at(-1);
      // drugi pakiet z tym samym czasem (nagłówki obrazu) to wciąż ta sama klatka
      if (gop && h && gop.frames.at(-1)?.pts !== h.pts) gop.frames.push({ pts: h.pts, arrived: now });
    }
    const gop = this.gops.at(-1);
    if (!gop) return; // przed pierwszą klatką kluczową nic nie da się zdekodować
    gop.packets.push(p);
    gop.bytes += PACKET;
    this.bytes += PACKET;
  }

  private trim(now: number): void {
    while (this.gops.length > 1 && ((this.gops[1].frames[0]?.arrived ?? now) < now - this.keepMs || this.bytes > this.maxBytes)) {
      this.bytes -= this.gops.shift()!.bytes;
    }
  }

  /**
   * Zegar kamery → zegar serwera. Klatka dociera z opóźnieniem, które skacze; najmniejsze z ostatnich
   * sekund jest najbliższe prawdy (a okno sprawia, że dryf zegara kamery się nie kumuluje).
   */
  private clockOffset(): number {
    let min = Infinity;
    for (const g of this.gops) for (const f of g.frames) min = Math.min(min, f.arrived - f.pts * 1000);
    return min;
  }

  /** Chwila najstarszej i najnowszej klatki (ms) albo null, gdy bufor pusty. */
  span(): { from: number; to: number } | null {
    const first = this.gops[0]?.frames[0];
    const last = this.gops.at(-1)?.frames.at(-1);
    if (!first || !last) return null;
    const off = this.clockOffset();
    return { from: first.pts * 1000 + off, to: last.pts * 1000 + off };
  }

  /** Wycinek obejmujący chwile od–do (od poprzedzającej klatki kluczowej). */
  clip(from: number, to: number): TsClip | null {
    if (!this.gops.length || !this.pat || !this.pmt) return null;
    const off = this.clockOffset();
    const start = (g: Gop) => (g.frames[0] ? g.frames[0].pts * 1000 + off : Infinity);
    let a = 0;
    while (a + 1 < this.gops.length && start(this.gops[a + 1]) <= from) a++;
    let b = a;
    while (b + 1 < this.gops.length && start(this.gops[b + 1]) <= to) b++;
    const part = this.gops.slice(a, b + 1);
    return {
      data: Buffer.concat([this.pat, this.pmt, ...part.flatMap((g) => g.packets)]),
      frames: part.flatMap((g) => g.frames.map((f) => ({ pts: f.pts, at: f.pts * 1000 + off }))),
    };
  }
}

/** Początek klatki: znacznik czasu i czy to klatka kluczowa (random_access_indicator). */
function pesHeader(p: Buffer): { pts: number; key: boolean } | null {
  let o = 4;
  let key = false;
  if (p[3] & 0x20) {
    key = p[4] > 0 && (p[5] & 0x40) !== 0;
    o += 1 + p[4];
  }
  if (o + 14 > p.length || p[o] !== 0 || p[o + 1] !== 0 || p[o + 2] !== 1 || !(p[o + 7] & 0x80)) return null;
  const q = o + 9;
  const pts = ((p[q] >> 1) & 7) * 2 ** 30 + (((p[q + 1] << 8) | p[q + 2]) >> 1) * 2 ** 15 + (((p[q + 3] << 8) | p[q + 4]) >> 1);
  return { pts: pts / 90_000, key };
}

/** Klatka najbliższa podanej chwili. */
export function nearestFrame<T extends { at: number }>(frames: T[], at: number): T | null {
  let best: T | null = null;
  for (const f of frames) if (!best || Math.abs(f.at - at) < Math.abs(best.at - at)) best = f;
  return best;
}
