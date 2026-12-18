const TARGET_RATE = 16_000;

/** Próbki z mikrofonu (Float32, np. 48 kHz) → PCM 16 bit 16 kHz mono. */
export function toPcm16(chunks: Float32Array[], rate: number): Int16Array {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const all = new Float32Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.length;
  }
  const ratio = rate / TARGET_RATE;
  const n = Math.floor(total / ratio);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    // średnia z okna (prosty filtr antyaliasingowy)
    const s = Math.floor(i * ratio);
    const e = Math.min(total, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = s; j < e; j++) sum += all[j];
    const v = e > s ? sum / (e - s) : all[s] ?? 0;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
  }
  return out;
}
