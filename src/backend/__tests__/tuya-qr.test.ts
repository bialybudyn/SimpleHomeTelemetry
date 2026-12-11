import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

// Podstawiony serwer Tuya: zapamiętuje zapytania i odpowiada jak prawdziwa bramka
const calls: { hostname: string; path: string; method: string; headers: Record<string, string> }[] = [];
vi.mock('https', () => ({
  request: (opts: (typeof calls)[number], cb: (res: unknown) => void) => {
    calls.push(opts);
    const req = Object.assign(new EventEmitter(), {
      write: () => undefined,
      destroy: () => undefined,
      end: () => {
        const res = Object.assign(new EventEmitter(), { statusCode: 200 });
        cb(res);
        res.emit('data', JSON.stringify({ success: true, result: { qrcode: 'TOKEN123' }, t: 1 }));
        res.emit('end');
      },
    });
    return req;
  },
}));

describe('Tuya QR — generowanie', () => {
  it('wysyła zapytanie jak Home Assistant i zwraca kod rozpoznawany przez aplikację', async () => {
    const { generateTuyaQrCode } = await import('../drivers/tuya-cloud');
    const out = await generateTuyaQrCode(' Cxk8Tnx ');
    expect(out.success).toBe(true);
    expect(out.qr_string).toBe('tuyaSmart--qrLogin?token=TOKEN123');
    expect(out.qr_data_url?.startsWith('data:image/png;base64,')).toBe(true);
    expect(calls[0].hostname).toBe('apigw.iotbing.com');
    expect(calls[0].method).toBe('POST');
    expect(calls[0].path).toBe('/v1.0/m/life/home-assistant/qrcode/tokens?clientid=HA_3y9q4ak7g4ephrvke&usercode=Cxk8Tnx&schema=haauthorize');
    expect(calls[0].headers['Content-Length']).toBe('0');
  });
});
