/**
 * Wykrywanie ruchu w małych klatkach w odcieniach szarości (np. 160×90 z ffmpeg -pix_fmt gray).
 * Bez sieci neuronowej: tło jako średnia krocząca, różnica z tłem, siatka komórek, największa
 * spójna plama zmian. Reaguje na każdy ruch (człowiek, pies), więc odrzuca zmiany całego kadru
 * (światło, przełączenie na podczerwień) i zmieniający się zegar w rogu obrazu.
 */

export type MotionSensitivity = 'low' | 'medium' | 'high';

export interface MotionBlob {
  /** Środek ruchu: −1 (lewa krawędź) … 1 (prawa). */
  x: number;
  /** Środek ruchu: −1 (dół) … 1 (góra). */
  y: number;
  /** Część kadru zajęta przez ruch (0…1). */
  area: number;
}

export type MotionResult = { kind: 'none' } | { kind: 'warmup' } | { kind: 'lighting' } | { kind: 'motion'; blob: MotionBlob };

interface Params {
  /** Różnica jasności piksela uznana za zmianę. */
  pixel: number;
  /** Najmniejsza plama (komórki siatki). */
  minCells: number;
}

const PARAMS: Record<MotionSensitivity, Params> = {
  // Komórka 10×10 px przy 160×90 = ok. 0,7% kadru. Pies w pokoju zajmuje kilka–kilkanaście komórek,
  // firanka nad grzejnikiem czy dioda 1–4.
  high: { pixel: 18, minCells: 3 },
  medium: { pixel: 26, minCells: 5 },
  low: { pixel: 36, minCells: 8 },
};

export interface MotionDetectorOptions {
  width: number;
  height: number;
  sensitivity?: MotionSensitivity;
  /** Bok komórki siatki (px). */
  cell?: number;
  /** Komórka „rusza się”, gdy zmienił się taki ułamek jej pikseli. */
  cellShare?: number;
  /** Ruch na większej części kadru to zmiana światła, nie obiekt. */
  lightingShare?: number;
  /** Pominięte wiersze u góry (zegar i logo w obrazie kamery), jako ułamek wysokości. */
  ignoreTop?: number;
  /** Tempo uczenia tła (0…1 na klatkę). */
  learn?: number;
  /** Klatki po resecie, zanim tło jest wiarygodne. */
  warmup?: number;
}

export class MotionDetector {
  readonly width: number;
  readonly height: number;
  private readonly p: Params;
  private readonly cell: number;
  private readonly cellShare: number;
  private readonly lightingShare: number;
  private readonly top: number;
  private readonly learn: number;
  private readonly warmupFrames: number;
  private readonly cols: number;
  private readonly rows: number;
  private bg: Float32Array | null = null;
  private seen = 0;

  constructor(o: MotionDetectorOptions) {
    this.width = o.width;
    this.height = o.height;
    this.p = PARAMS[o.sensitivity ?? 'medium'];
    this.cell = o.cell ?? 10;
    this.cellShare = o.cellShare ?? 0.25;
    this.lightingShare = o.lightingShare ?? 0.45;
    this.top = Math.round((o.ignoreTop ?? 0.1) * o.height);
    this.learn = o.learn ?? 0.08;
    this.warmupFrames = o.warmup ?? 3;
    this.cols = Math.ceil(o.width / this.cell);
    this.rows = Math.ceil((o.height - this.top) / this.cell);
  }

  get frameSize(): number {
    return this.width * this.height;
  }

  /** Kamera się ruszyła albo zmieniło się światło: tło od nowa. */
  reset(): void {
    this.bg = null;
    this.seen = 0;
  }

  feed(frame: Uint8Array): MotionResult {
    if (frame.length < this.frameSize) return { kind: 'none' };
    if (!this.bg) {
      this.bg = Float32Array.from(frame.subarray(0, this.frameSize));
      this.seen = 1;
      return { kind: 'warmup' };
    }
    const bg = this.bg;
    const { width: w, height: h, cell, cols, rows, top } = this;
    const counts = new Uint16Array(cols * rows);
    const totals = new Uint16Array(cols * rows);
    for (let y = top; y < h; y++) {
      const r = Math.floor((y - top) / cell) * cols;
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const c = r + Math.floor(x / cell);
        totals[c]++;
        if (Math.abs(frame[i] - bg[i]) > this.p.pixel) counts[c]++;
      }
    }
    // Tło uczy się zawsze — powolne zmiany (słońce) wsiąkają, szybki ruch zostaje widoczny
    const k = this.seen < this.warmupFrames ? 0.5 : this.learn;
    for (let i = 0; i < this.frameSize; i++) bg[i] += (frame[i] - bg[i]) * k;
    this.seen++;
    if (this.seen <= this.warmupFrames) return { kind: 'warmup' };

    const active = new Uint8Array(cols * rows);
    let activeCount = 0;
    for (let c = 0; c < active.length; c++) {
      if (totals[c] > 0 && counts[c] / totals[c] >= this.cellShare) {
        active[c] = 1;
        activeCount++;
      }
    }
    if (activeCount === 0) return { kind: 'none' };
    if (activeCount / active.length >= this.lightingShare) {
      this.reset();
      return { kind: 'lighting' };
    }

    // Największa spójna plama (sąsiedztwo 8-kierunkowe), środek ważony liczbą zmienionych pikseli
    const seen = new Uint8Array(active.length);
    let best: { cells: number; weight: number; sx: number; sy: number } | null = null;
    for (let start = 0; start < active.length; start++) {
      if (!active[start] || seen[start]) continue;
      const stack = [start];
      seen[start] = 1;
      let cells = 0, weight = 0, sx = 0, sy = 0;
      while (stack.length) {
        const c = stack.pop()!;
        const cx = c % cols, cy = Math.floor(c / cols);
        const wgt = counts[c];
        cells++;
        weight += wgt;
        sx += (cx + 0.5) * wgt;
        sy += (cy + 0.5) * wgt;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = cx + dx, ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
            const n = ny * cols + nx;
            if (active[n] && !seen[n]) {
              seen[n] = 1;
              stack.push(n);
            }
          }
        }
      }
      if (!best || weight > best.weight) best = { cells, weight, sx, sy };
    }
    if (!best || best.cells < this.p.minCells) return { kind: 'none' };
    const px = (best.sx / best.weight) * cell;
    const py = top + (best.sy / best.weight) * cell;
    return {
      kind: 'motion',
      blob: {
        x: Math.max(-1, Math.min(1, (px / w) * 2 - 1)),
        y: Math.max(-1, Math.min(1, 1 - (py / h) * 2)),
        area: best.cells / active.length,
      },
    };
  }
}

/**
 * Jaka część kadru zmieniła się między dwiema kolejnymi klatkami (ułamek komórek 10×10 px).
 * Gdy kamera się obraca, zmienia się prawie wszystko; gdy stoi, zmienia się najwyżej to, co się rusza.
 */
export function frameChange(a: Uint8Array, b: Uint8Array, width: number, height: number, ignoreTop = 0.1, cell = 10, pixel = 20): number {
  const top = Math.round(ignoreTop * height);
  const cols = Math.ceil(width / cell);
  const rows = Math.ceil((height - top) / cell);
  const counts = new Uint16Array(cols * rows);
  const totals = new Uint16Array(cols * rows);
  for (let y = top; y < height; y++) {
    const r = Math.floor((y - top) / cell) * cols;
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const c = r + Math.floor(x / cell);
      totals[c]++;
      if (Math.abs(a[i] - b[i]) > pixel) counts[c]++;
    }
  }
  let changed = 0;
  for (let c = 0; c < counts.length; c++) if (totals[c] && counts[c] / totals[c] >= 0.25) changed++;
  return changed / counts.length;
}
