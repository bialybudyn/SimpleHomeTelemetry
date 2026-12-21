import { afterEach, describe, expect, it } from 'vitest';
import { createSocket, type Socket } from 'node:dgram';
import { COMMON_COMMUNITIES, decodeValue, snmpQuery } from '../uptime/snmp';
import { augmentWithSnmp, snmpCheck } from '../uptime/checks';
import { newMonitor } from '../../app/models/uptime.models';

// --- maleńki agent SNMP do testów: odpowiada tylko na wskazany community string ---

function readTlv(b: Buffer, pos: number) {
  const tag = b[pos];
  let len = b[pos + 1];
  let p = pos + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + b[p++];
  }
  return { tag, content: b.subarray(p, p + len), end: p + len };
}
function encLen(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const by: number[] = [];
  let v = n;
  while (v > 0) (by.unshift(v & 0xff), (v >>>= 8));
  return Buffer.from([0x80 | by.length, ...by]);
}
const tlv = (tag: number, c: Buffer) => Buffer.concat([Buffer.from([tag]), encLen(c.length), c]);

function fakeAgent(onReady: (port: number, sock: Socket) => void, opts: { community?: string; value?: Buffer; valueTag?: number; silentWrong?: boolean } = {}) {
  const want = opts.community ?? 'dom';
  const sock = createSocket('udp4');
  sock.on('message', (msg, rinfo) => {
    const seq = readTlv(msg, 0);
    let p = 0;
    const ver = readTlv(seq.content, p);
    p = ver.end;
    const comm = readTlv(seq.content, p);
    p = comm.end;
    const community = comm.content.toString('latin1');
    const pdu = readTlv(seq.content, p);
    const reqId = readTlv(pdu.content, 0);
    const vbs = readTlv(pdu.content, readTlv(pdu.content, reqId.end).end /*errStatus*/);
    // zbuduj varbinds z OID z zapytania i wartością testową
    const oid = readTlv(readTlv(vbs.content, 0).content, 0);
    if (community !== want) return; // zły community: cisza (jak prawdziwy agent)
    const value = tlv(opts.valueTag ?? 0x42, opts.value ?? Buffer.from([0x2a])); // Gauge32 = 42
    const varbind = tlv(0x30, Buffer.concat([tlv(0x06, oid.content), value]));
    const resp = tlv(
      0x30,
      Buffer.concat([tlv(0x02, ver.content), tlv(0x04, comm.content), tlv(0xa2, Buffer.concat([tlv(0x02, reqId.content), tlv(0x02, Buffer.from([0])), tlv(0x02, Buffer.from([0])), tlv(0x30, varbind)]))]),
    );
    sock.send(resp, rinfo.port, rinfo.address);
  });
  sock.bind(0, '127.0.0.1', () => onReady((sock.address() as { port: number }).port, sock));
  return sock;
}

describe('SNMP', () => {
  let agent: Socket | null = null;
  afterEach(() => agent?.close());

  it('ma co najmniej 40 community stringów, public pierwszy', () => {
    expect(COMMON_COMMUNITIES.length).toBeGreaterThanOrEqual(40);
    expect(COMMON_COMMUNITIES[0]).toBe('public');
    expect(COMMON_COMMUNITIES).toContain('dom');
    expect(new Set(COMMON_COMMUNITIES).size).toBe(COMMON_COMMUNITIES.length);
  });

  it('dekoduje typy wartości', () => {
    expect(decodeValue(0x42, Buffer.from([0x2a]))).toMatchObject({ typeName: 'Gauge32', number: 42, text: '42' });
    expect(decodeValue(0x43, Buffer.from([0x00, 0x00, 0x27, 0x10]))).toMatchObject({ typeName: 'TimeTicks', number: 10000 });
    expect(decodeValue(0x04, Buffer.from('router', 'latin1'))).toMatchObject({ typeName: 'OCTET STRING', text: 'router' });
    expect(decodeValue(0x40, Buffer.from([10, 0, 0, 1]))).toMatchObject({ text: '10.0.0.1' });
    expect(decodeValue(0x80, Buffer.alloc(0)).typeName).toBe('error');
  });

  it('odczytuje wartość z właściwym community', async () => {
    const port = await new Promise<number>((res) => (agent = fakeAgent((p) => res(p), { community: 'public' })));
    const r = await snmpQuery({ host: '127.0.0.1', port, oid: '1.3.6.1.2.1.1.3.0', timeoutMs: 1000 }, ['public']);
    expect(r).toMatchObject({ community: 'public', value: { number: 42 } });
  });

  it('zły community = brak odpowiedzi (błąd)', async () => {
    const port = await new Promise<number>((res) => (agent = fakeAgent((p) => res(p), { community: 'tajne' })));
    const r = await snmpQuery({ host: '127.0.0.1', port, oid: '1.3.6.1.2.1.1.3.0', timeoutMs: 400 }, ['public', 'private']);
    expect('error' in r).toBe(true);
  });

  it('auto-wykrywanie: dobiera community z listy i zwraca patch', async () => {
    const port = await new Promise<number>((res) => (agent = fakeAgent((p) => res(p), { community: 'dom' })));
    const m = { ...newMonitor('snmp'), hostname: '127.0.0.1', port, community: '', snmpOid: '1.3.6.1.2.1.1.3.0', timeout: 2 };
    const r = await snmpCheck(m);
    expect(r.ok).toBe(true);
    expect(r.patch).toEqual({ community: 'dom' });
    expect(r.msg).toContain('community: dom');
  });

  it('warunek liczbowy: 42 > 50 to awaria', async () => {
    const port = await new Promise<number>((res) => (agent = fakeAgent((p) => res(p), { community: 'public' })));
    const m = { ...newMonitor('snmp'), hostname: '127.0.0.1', port, community: 'public', snmpOperator: 'gt' as const, expectedValue: '50', timeout: 2 };
    const r = await snmpCheck(m);
    expect(r.ok).toBe(false);
    expect(r.msg).toContain('nie spełnia');
  });

  it('dodatkowy odczyt: dopina wartość SNMP do wyniku monitora innego typu', async () => {
    const port = await new Promise<number>((res) => (agent = fakeAgent((p) => res(p), { community: 'public' })));
    const m = { ...newMonitor('ping'), hostname: '127.0.0.1', snmpRead: true, snmpPort: port, community: 'public', snmpOid: '1.3.6.1.2.1.1.3.0', timeout: 2 };
    const r = await augmentWithSnmp(m, { ok: true, ping: 5, msg: '5.0 ms' });
    expect(r.ok).toBe(true);
    expect(r.msg).toContain('5.0 ms');
    expect(r.msg).toContain('SNMP 42');
  });

  it('dodatkowy odczyt: niespełniony warunek wywraca monitor na niedostępny', async () => {
    const port = await new Promise<number>((res) => (agent = fakeAgent((p) => res(p), { community: 'public' })));
    const m = { ...newMonitor('tcp'), hostname: '127.0.0.1', port: 80, snmpRead: true, snmpPort: port, community: 'public', snmpOperator: 'lt' as const, snmpExpected: '10', timeout: 2 };
    const r = await augmentWithSnmp(m, { ok: true, ping: 3, msg: 'Port 80 otwarty' });
    expect(r.ok).toBe(false);
    expect(r.msg).toContain('nie spełnia');
  });

  it('dodatkowy odczyt: błąd SNMP nie wywraca głównego sprawdzenia', async () => {
    const port = await new Promise<number>((res) => (agent = fakeAgent((p) => res(p), { community: 'inne' })));
    const m = { ...newMonitor('ping'), hostname: '127.0.0.1', snmpRead: true, snmpPort: port, community: 'public', timeout: 1 };
    const r = await augmentWithSnmp(m, { ok: true, ping: 5, msg: '5.0 ms' });
    expect(r.ok).toBe(true);
    expect(r.msg).toContain('SNMP:');
  });
});
