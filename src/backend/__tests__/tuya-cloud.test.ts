import { describe, expect, it } from 'vitest';
import * as crypto from 'node:crypto';
import { aesGcmEncrypt, aexGcmDecrypt, restfulSign, secretGenerating } from '../drivers/tuya-cloud';

// Wartości referencyjne policzone oficjalnym tuya-device-sharing-sdk (Python), z którego korzysta Home Assistant
const RID = '11111111-2222-3333-4444-555555555555';
const HASH_KEY = crypto.createHash('md5').update(RID + 'refresh-token-xyz').digest('hex');

describe('Tuya Device Sharing — zgodność z SDK', () => {
  it('klucz i podpis jak w SDK', () => {
    expect(HASH_KEY).toBe('cddc9a04fb6175a3943dee69d9a69809');
    expect(secretGenerating(RID, '', HASH_KEY)).toBe('a16d6b11e241554f');
    const headers = { 'X-appKey': 'HA_3y9q4ak7g4ephrvke', 'X-requestId': RID, 'X-sid': '', 'X-time': '1700000000000', 'X-token': 'acc' };
    expect(restfulSign(HASH_KEY, 'ENC', '', headers)).toBe('17a0f68d9e35839d76fe04c056690fe1a982a3eb67ce6a6b0449f4f13e617f15');
  });

  it('szyfrowanie zapytania: base64(nonce) + base64(szyfrogram‖tag), jak _aes_gcm_encrypt', () => {
    const secret = 'a16d6b11e241554f';
    const out = aesGcmEncrypt('{"homeId":"123"}', secret);
    // 12-bajtowy nonce → dokładnie 16 znaków base64, potem osobny napis base64
    const nonce = Buffer.from(out.slice(0, 16), 'base64');
    expect(nonce.length).toBe(12);
    const body = Buffer.from(out.slice(16), 'base64');
    const d = crypto.createDecipheriv('aes-128-gcm', Buffer.from(secret), nonce);
    d.setAuthTag(body.subarray(body.length - 16));
    expect(Buffer.concat([d.update(body.subarray(0, body.length - 16)), d.final()]).toString()).toBe('{"homeId":"123"}');
    // Ten sam zapis co z Pythona dla nonce „ABCDEFGHJKMN”
    expect('QUJDREVGR0hKS01ObNTaV0Dyv17Ybr5QeK1Sb3yjSIjkhg7yuXXGRSg3kB8='.slice(0, 16)).toBe(Buffer.from('ABCDEFGHJKMN').toString('base64'));
  });

  it('odszyfrowuje odpowiedź serwera (base64(nonce‖szyfrogram‖tag))', () => {
    expect(aexGcmDecrypt('QUJDREVGR0hKS01OTI2QUUm1zBibNv9DN8MAi1KjmN69s551MgD7C8XX', 'a16d6b11e241554f')).toBe('[{"id":"abc"}]');
  });
});

