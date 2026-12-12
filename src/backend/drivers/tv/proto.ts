/**
 * Minimalny protobuf (proto2/proto3, wire types 0 i 2) — wystarcza dla protokołu Android TV Remote v2,
 * bez generowania kodu i zależności.
 */

export function varint(n: number): Buffer {
  const out: number[] = [];
  let v = n; // tylko liczby nieujemne
  do {
    let byte = v & 0x7f;
    v = Math.floor(v / 128);
    if (v > 0) byte |= 0x80;
    out.push(byte);
  } while (v > 0);
  return Buffer.from(out);
}

export function readVarint(buf: Buffer, pos: number): { value: number; next: number } | null {
  let result = 0;
  let mul = 1;
  for (let i = pos; i < buf.length && i < pos + 10; i++) {
    const b = buf[i];
    result += (b & 0x7f) * mul;
    mul *= 128;
    if ((b & 0x80) === 0) return { value: result, next: i + 1 };
  }
  return null;
}

/** Pole liczbowe (wire type 0). */
export function fInt(field: number, value: number | boolean): Buffer {
  return Buffer.concat([varint((field << 3) | 0), varint(typeof value === 'boolean' ? (value ? 1 : 0) : value)]);
}

/** Pole bajtowe / tekst / zagnieżdżona wiadomość (wire type 2). */
export function fBytes(field: number, value: Buffer | string): Buffer {
  const b = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  return Buffer.concat([varint((field << 3) | 2), varint(b.length), b]);
}

export function msg(...parts: Buffer[]): Buffer {
  return Buffer.concat(parts);
}

export type Fields = Map<number, Array<number | Buffer>>;

/** Dekoduje wiadomość do mapy pole -> wartości (liczby albo bufory). Nieznane typy są pomijane. */
export function decode(buf: Buffer): Fields {
  const out: Fields = new Map();
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    if (!tag) break;
    pos = tag.next;
    const field = Math.floor(tag.value / 8);
    const type = tag.value & 7;
    let value: number | Buffer;
    if (type === 0) {
      const v = readVarint(buf, pos);
      if (!v) break;
      value = v.value;
      pos = v.next;
    } else if (type === 2) {
      const len = readVarint(buf, pos);
      if (!len) break;
      value = buf.subarray(len.next, len.next + len.value);
      pos = len.next + len.value;
    } else if (type === 5) {
      value = buf.readUInt32LE(pos);
      pos += 4;
    } else if (type === 1) {
      value = Number(buf.readBigUInt64LE(pos));
      pos += 8;
    } else {
      break;
    }
    const list = out.get(field) ?? [];
    list.push(value);
    out.set(field, list);
  }
  return out;
}

export function getInt(f: Fields, field: number): number | undefined {
  const v = f.get(field)?.[0];
  return typeof v === 'number' ? v : undefined;
}

export function getMsg(f: Fields, field: number): Fields | undefined {
  const v = f.get(field)?.[0];
  return Buffer.isBuffer(v) ? decode(v) : undefined;
}

export function getStr(f: Fields, field: number): string | undefined {
  const v = f.get(field)?.[0];
  return Buffer.isBuffer(v) ? v.toString('utf8') : undefined;
}

/** Ramkowanie strumienia: każda wiadomość poprzedzona długością (varint). */
export class Framer {
  private buf = Buffer.alloc(0);

  push(chunk: Buffer): Buffer[] {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out: Buffer[] = [];
    for (;;) {
      const len = readVarint(this.buf, 0);
      if (!len || this.buf.length < len.next + len.value) break;
      out.push(this.buf.subarray(len.next, len.next + len.value));
      this.buf = this.buf.subarray(len.next + len.value);
    }
    return out;
  }
}

export function frame(m: Buffer): Buffer {
  return Buffer.concat([varint(m.length), m]);
}
