import { createSocket } from 'node:dgram';
import { isIP } from 'node:net';

/**
 * Minimalny klient SNMP v1/v2c (GET) nad UDP: własne kodowanie BER/ASN.1, bez zewnętrznych bibliotek.
 * Służy modułowi Dostępność do odczytu jednej wartości OID z urządzeń (router, switch, UPS, drukarka, NAS…).
 * Dane są tylko odczytywane (GET); nic nie zapisujemy w urządzeniach.
 */

/** Najczęściej używane community stringi (domyślne u producentów i spotykane w sieciach domowych). */
export const COMMON_COMMUNITIES: string[] = [
  'public',
  'dom',
  'private',
  'admin',
  'community',
  'snmp',
  'snmpd',
  'cisco',
  'default',
  'manager',
  'read',
  'write',
  'readwrite',
  'readonly',
  'monitor',
  'network',
  'router',
  'switch',
  'guest',
  'user',
  'password',
  'secret',
  'access',
  'system',
  'ilmi',
  'security',
  'agent',
  'internal',
  'mngt',
  'netman',
  'openview',
  'proxy',
  'rmon',
  'tivoli',
  'world',
  'test',
  'home',
  'office',
  'net-snmp',
  'enable',
  'field',
  'c',
  'all',
  'solaris',
  'sun',
  'apc',
  'hp_admin',
  'volition',
  'yellow',
  'blue',
];

export type SnmpVersion = '1' | '2c';

export interface SnmpQueryOptions {
  host: string;
  port?: number;
  version?: SnmpVersion;
  oid: string;
  timeoutMs?: number;
}

/** Odczytana wartość: tekst do pokazania, liczba (gdy liczbowa) do porównań progowych i typ ASN.1. */
export interface SnmpValue {
  typeName: string;
  text: string;
  number: number | null;
}

export type SnmpResult = { community: string; value: SnmpValue } | { error: string };

// --- kodowanie BER ---

function encLen(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  let v = n;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encLen(content.length), content]);
}

function encInt(n: number): Buffer {
  const bytes: number[] = [];
  let v = Math.trunc(n);
  if (v === 0) bytes.push(0);
  if (v > 0) {
    while (v > 0) {
      bytes.unshift(v & 0xff);
      v = Math.floor(v / 256);
    }
    if (bytes[0] & 0x80) bytes.unshift(0); // dodatnia liczba, najwyższy bit = 0
  } else {
    // mała ujemna (np. error-status zawsze ≥ 0, ale na wszelki wypadek)
    let x = -v - 1;
    const len = Math.max(1, Math.ceil((x.toString(2).length + 1) / 8));
    for (let i = 0; i < len; i++) {
      bytes.unshift(0xff - (x & 0xff));
      x = Math.floor(x / 256);
    }
  }
  return tlv(0x02, Buffer.from(bytes));
}

function encOid(oid: string): Buffer {
  const parts = oid.replace(/^\./, '').split('.').map(Number);
  if (parts.length < 2 || parts.some((p) => !Number.isInteger(p) || p < 0)) throw new Error('Nieprawidłowy OID');
  const out: number[] = [40 * parts[0] + parts[1]];
  for (const arc of parts.slice(2)) {
    const b: number[] = [arc & 0x7f];
    let v = Math.floor(arc / 128);
    while (v > 0) {
      b.unshift((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    out.push(...b);
  }
  return tlv(0x06, Buffer.from(out));
}

function buildGet(community: string, oid: string, requestId: number, version: SnmpVersion): Buffer {
  const varbind = tlv(0x30, Buffer.concat([encOid(oid), tlv(0x05, Buffer.alloc(0))])); // wartość = NULL
  const pdu = tlv(
    0xa0, // GetRequest
    Buffer.concat([encInt(requestId), encInt(0), encInt(0), tlv(0x30, varbind)]),
  );
  return tlv(0x30, Buffer.concat([encInt(version === '1' ? 0 : 1), tlv(0x04, Buffer.from(community, 'latin1')), pdu]));
}

// --- dekodowanie BER ---

interface Tlv {
  tag: number;
  content: Buffer;
  end: number;
}

function readTlv(buf: Buffer, pos: number): Tlv {
  const tag = buf[pos];
  let len = buf[pos + 1];
  let p = pos + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[p++];
  }
  return { tag, content: buf.subarray(p, p + len), end: p + len };
}

function decUInt(b: Buffer): number {
  let n = 0;
  for (const x of b) n = n * 256 + x;
  return n;
}

function decInt(b: Buffer): number {
  if (!b.length) return 0;
  let n = b[0] & 0x80 ? -1 : 0;
  for (const x of b) n = n * 256 + x;
  return n;
}

function decOid(b: Buffer): string {
  if (!b.length) return '';
  const parts = [Math.floor(b[0] / 40), b[0] % 40];
  let v = 0;
  for (let i = 1; i < b.length; i++) {
    v = v * 128 + (b[i] & 0x7f);
    if (!(b[i] & 0x80)) {
      parts.push(v);
      v = 0;
    }
  }
  return parts.join('.');
}

function formatTicks(n: number): string {
  const cs = n % 100;
  let s = Math.floor(n / 100);
  const d = Math.floor(s / 86400);
  s %= 86400;
  const h = Math.floor(s / 3600);
  s %= 3600;
  const m = Math.floor(s / 60);
  s %= 60;
  const parts = [d ? `${d} d` : '', h || d ? `${h} h` : '', `${m} min`, `${s},${String(cs).padStart(2, '0')} s`].filter(Boolean);
  return parts.join(' ');
}

/** Zamienia wartość z odpowiedzi na tekst do pokazania i (gdy się da) liczbę do porównań. */
export function decodeValue(tag: number, b: Buffer): SnmpValue {
  switch (tag) {
    case 0x02: {
      const n = decInt(b);
      return { typeName: 'INTEGER', text: String(n), number: n };
    }
    case 0x41:
    case 0x42:
    case 0x46: {
      const n = decUInt(b);
      const name = tag === 0x41 ? 'Counter32' : tag === 0x46 ? 'Counter64' : 'Gauge32';
      return { typeName: name, text: String(n), number: n };
    }
    case 0x43: {
      const n = decUInt(b);
      return { typeName: 'TimeTicks', text: formatTicks(n), number: n };
    }
    case 0x40:
      return { typeName: 'IpAddress', text: Array.from(b).join('.'), number: null };
    case 0x06:
      return { typeName: 'OID', text: decOid(b), number: null };
    case 0x05:
      return { typeName: 'NULL', text: '', number: null };
    case 0x80:
      return { typeName: 'error', text: 'noSuchObject', number: null };
    case 0x81:
      return { typeName: 'error', text: 'noSuchInstance', number: null };
    case 0x82:
      return { typeName: 'error', text: 'endOfMibView', number: null };
    case 0x04:
    default: {
      // OCTET STRING: tekst, jeśli drukowalny, inaczej hex (np. adres MAC)
      const printable = b.length > 0 && b.every((x) => x === 9 || x === 10 || x === 13 || (x >= 32 && x < 127));
      const text = printable ? b.toString('latin1') : b.length ? b.toString('hex').match(/../g)!.join(':') : '';
      return { typeName: 'OCTET STRING', text, number: printable ? (/^-?\d+(\.\d+)?$/.test(text.trim()) ? Number(text.trim()) : null) : null };
    }
  }
}

interface ParsedResponse {
  requestId: number;
  errorStatus: number;
  value: SnmpValue | null;
}

function parseResponse(buf: Buffer): ParsedResponse | null {
  try {
    const seq = readTlv(buf, 0);
    if (seq.tag !== 0x30) return null;
    let p = 0;
    const version = readTlv(seq.content, p);
    p = version.end;
    const community = readTlv(seq.content, p);
    p = community.end;
    const pdu = readTlv(seq.content, p); // 0xA2 GetResponse
    let q = 0;
    const reqId = readTlv(pdu.content, q);
    q = reqId.end;
    const errStatus = readTlv(pdu.content, q);
    q = errStatus.end;
    const errIndex = readTlv(pdu.content, q);
    q = errIndex.end;
    const varbinds = readTlv(pdu.content, q); // 0x30
    let value: SnmpValue | null = null;
    if (varbinds.content.length) {
      const vb = readTlv(varbinds.content, 0); // 0x30
      const oid = readTlv(vb.content, 0);
      const val = readTlv(vb.content, oid.end);
      value = decodeValue(val.tag, val.content);
    }
    return { requestId: decUInt(reqId.content), errorStatus: decInt(errStatus.content), value };
  } catch {
    return null;
  }
}

/**
 * Odczyt jednego OID. Próbuje po kolei podanych community stringów (równolegle jednym gniazdem);
 * wygrywa pierwszy, na który urządzenie odpowie — zły community string = brak odpowiedzi (cisza).
 * Zwraca użyty community i wartość, albo błąd (brak odpowiedzi / zły OID).
 */
export function snmpQuery(opts: SnmpQueryOptions, communities: string[]): Promise<SnmpResult> {
  const host = opts.host;
  const port = opts.port ?? 161;
  const version = opts.version ?? '2c';
  const timeoutMs = opts.timeoutMs ?? 4000;
  const list = communities.length ? communities.slice(0, 60) : ['public'];

  return new Promise<SnmpResult>((resolve) => {
    const udp = isIP(host) === 6 ? 'udp6' : 'udp4';
    const sock = createSocket(udp);
    const byReq = new Map<number, string>();
    let done = false;
    const finish = (r: SnmpResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        sock.close();
      } catch {
        /* już zamknięte */
      }
      resolve(r);
    };
    const timer = setTimeout(() => finish({ error: 'Brak odpowiedzi SNMP (zły community string albo urządzenie nie odpowiada)' }), timeoutMs);
    timer.unref?.();

    sock.on('error', (err) => finish({ error: `SNMP: ${err.message}` }));
    sock.on('message', (msg) => {
      const r = parseResponse(msg);
      if (!r || !byReq.has(r.requestId)) return;
      const community = byReq.get(r.requestId)!;
      if (r.errorStatus !== 0) return finish({ error: `Urządzenie zgłosiło błąd SNMP (status ${r.errorStatus})` });
      if (!r.value || r.value.typeName === 'error') return finish({ error: `OID nie istnieje w urządzeniu (${r.value?.text ?? 'brak danych'})` });
      finish({ community, value: r.value });
    });

    try {
      let reqId = (Math.floor(Math.random() * 0x7fff) + 1) << 8;
      for (const community of list) {
        reqId = (reqId + 1) & 0x7fffffff;
        byReq.set(reqId, community);
        const pkt = buildGet(community, opts.oid, reqId, version);
        sock.send(pkt, port, host, (err) => {
          if (err && byReq.size === 1) finish({ error: `SNMP: ${err.message}` });
        });
      }
    } catch (err) {
      finish({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}

/** Powszechnie czytane OID-y — podpowiedzi w panelu. */
export const COMMON_OIDS: { oid: string; label: string }[] = [
  { oid: '1.3.6.1.2.1.1.3.0', label: 'Czas działania (sysUpTime)' },
  { oid: '1.3.6.1.2.1.1.1.0', label: 'Opis systemu (sysDescr)' },
  { oid: '1.3.6.1.2.1.1.5.0', label: 'Nazwa urządzenia (sysName)' },
  { oid: '1.3.6.1.2.1.1.6.0', label: 'Lokalizacja (sysLocation)' },
  { oid: '1.3.6.1.2.1.1.4.0', label: 'Kontakt (sysContact)' },
  { oid: '1.3.6.1.2.1.25.1.1.0', label: 'Czas działania hosta (hrSystemUptime)' },
  { oid: '1.3.6.1.4.1.318.1.1.1.2.2.1.0', label: 'UPS APC — poziom baterii (%)' },
  { oid: '1.3.6.1.2.1.43.11.1.1.9.1.1', label: 'Drukarka — poziom toneru' },
];
