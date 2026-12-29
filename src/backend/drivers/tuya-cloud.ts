/**
 * Import urządzeń z chmury Tuya przez logowanie kodem QR w aplikacji Smart Life / Tuya Smart
 * (ten sam mechanizm "Device Sharing", z którego korzysta integracja Tuya w Home Assistant).
 * Pobiera Device ID, Local Key oraz mapę DP każdego urządzenia — dalsze sterowanie jest lokalne.
 */

import * as https from 'https';
import * as crypto from 'crypto';
import QRCode from 'qrcode';
import { dpMapFromCloud, dpMapFromSpecification, hasDpMap } from './tuya-protocol';
import type { TuyaDpSpec, DeviceCategory } from '../../app/models/telemetry.models';

const URL_PATH = 'apigw.iotbing.com';
const CONF_CLIENT_ID = 'HA_3y9q4ak7g4ephrvke';
const CONF_SCHEMA = 'haauthorize';
// Dokładnie jak w integracji Tuya w Home Assistant — z ukośnikiem przed „?” aplikacja nie rozpoznaje kodu
const APP_QR_CODE_HEADER = 'tuyaSmart--qrLogin?token=';

export interface TuyaDeviceExtracted {
  id: string;
  name: string;
  local_key: string;
  category: string;
  product_name: string;
  product_id?: string;
  ip?: string;
  online?: boolean;
  dp_map?: Record<string, TuyaDpSpec>;
}

/**
 * Zapisane w panelu logowanie do chmury Tuya (SEKRET) — pozwala odświeżać Local Key
 * bez ponownego skanu kodu QR. Trzymane w ustawieniach panelu, nigdy nie wysyłane do przeglądarki.
 */
export interface TuyaAuth {
  endpoint?: string;
  access_token: string;
  refresh_token: string;
  uid?: string;
  username?: string;
  /** Epoch ms wygaśnięcia access_token (0/undefined = nieznane — odświeżymy leniwie przy błędzie). */
  expire_at?: number;
  [k: string]: unknown;
}

/** Kategoria Tuya (z chmury) -> kafelek panelu. */
export function tuyaCategory(cat: string | undefined): DeviceCategory {
  switch (cat) {
    case 'cz':
    case 'pc':
      return 'plug';
    case 'kg':
    case 'tdq':
      return 'switch';
    case 'fs':
    case 'fsd':
      return 'fan';
    case 'sd':
      return 'vacuum';
    case 'ywbj':
      return 'smoke';
    case 'wsdcg':
    case 'wk':
      return 'sensor';
    case 'mcs':
      return 'contact';
    case 'pir':
      return 'occupancy';
    case 'sj':
      return 'water_leak';
    default:
      return 'switch';
  }
}

export interface PendingQrSession {
  token: string;
  user_code: string;
  client_id: string;
  created_at: number;
}

const pendingSessions = new Map<string, PendingQrSession>();

// Pomocnicze funkcje kryptograficzne specyficzne dla protokołu Tuya Device Sharing SDK
function randomNonce(e = 32): string {
  const t = 'ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678';
  let n = '';
  for (let i = 0; i < e; i++) {
    n += t[Math.floor(Math.random() * t.length)];
  }
  return n;
}

/**
 * Format z tuya-device-sharing-sdk: base64(nonce) + base64(szyfrogram‖tag) — DWA sklejone napisy base64,
 * nie jeden. Serwer odrzuca inny zapis, więc pobranie urządzeń po zeskanowaniu QR się nie udawało.
 */
export function aesGcmEncrypt(rawData: string, secret: string): string {
  const nonce = Buffer.from(randomNonce(12), 'utf8');
  const cipher = crypto.createCipheriv('aes-128-gcm', Buffer.from(secret, 'utf8'), nonce);
  const enc = Buffer.concat([cipher.update(rawData, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return nonce.toString('base64') + Buffer.concat([enc, tag]).toString('base64');
}

/** Odpowiedź serwera: base64(nonce‖szyfrogram‖tag) — jeden napis (tak dekoduje SDK). */
export function aexGcmDecrypt(cipherDataB64: string, secret: string): string {
  const buf = Buffer.from(cipherDataB64, 'base64');
  const nonce = buf.subarray(0, 12);
  const tag = buf.subarray(buf.length - 16);
  const ciphertext = buf.subarray(12, buf.length - 16);
  const decipher = crypto.createDecipheriv('aes-128-gcm', Buffer.from(secret, 'utf8'), nonce);
  decipher.setAuthTag(tag);
  let decrypted = decipher.update(ciphertext, undefined, 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

export function secretGenerating(rid: string, sid: string, hashKey: string): string {
  let message = hashKey;
  const mod = 16;
  if (sid) {
    const len = Math.min(sid.length, mod);
    let ecode = '';
    for (let i = 0; i < len; i++) {
      const idx = sid.charCodeAt(i) % mod;
      ecode += sid[idx] || '';
    }
    message += '_' + ecode;
  }
  const hmac = crypto.createHmac('sha256', rid);
  hmac.update(message, 'utf8');
  return hmac.digest('hex').substring(0, 16);
}

export function restfulSign(
  hashKey: string,
  queryEncdata: string,
  bodyEncdata: string,
  headers: Record<string, string>,
): string {
  const headerKeys = ['X-appKey', 'X-requestId', 'X-sid', 'X-time', 'X-token'];
  let headerSignStr = '';
  for (const k of headerKeys) {
    const v = headers[k] || '';
    if (v) headerSignStr += k + '=' + v + '||';
  }
  let signStr = headerSignStr.slice(0, -2);
  if (queryEncdata) signStr += queryEncdata;
  if (bodyEncdata) signStr += bodyEncdata;
  const hmac = crypto.createHmac('sha256', hashKey);
  hmac.update(signStr, 'utf8');
  return hmac.digest('hex');
}

/** JSON z odpowiedzi Tuya albo czytelny błąd (np. strona HTML zamiast JSON-a przy blokadzie sieci). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseTuyaJson(res: { status: number; data: string }): any {
  try {
    return JSON.parse(res.data);
  } catch {
    throw new Error(`serwer Tuya odpowiedział HTTP ${res.status}: ${res.data.replace(/\s+/g, ' ').slice(0, 120) || '(pusto)'}`);
  }
}

function tuyaError(parsed: Record<string, any>, fallback: string): string {
  const msg = parsed['msg'] || parsed['errorMsg'] || fallback;
  const code = parsed['code'] ?? parsed['errorCode'];
  return code !== undefined && code !== null && code !== '' ? `${msg} (kod ${code})` : msg;
}

function makeHttpRequest(
  urlStr: string,
  method = 'GET',
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; data: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const options: https.RequestOptions = {
      hostname: url.hostname,
      port: 443,
      path: url.pathname + url.search,
      method,
      headers: {
        'User-Agent': 'python-requests/2.32.3',
        Accept: '*/*',
        // POST bez treści też musi mieć Content-Length: 0 (bramka Tuya nie lubi „chunked”)
        'Content-Length': String(body ? Buffer.byteLength(body) : 0),
        ...headers,
      },
      timeout: 10000,
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => resolve({ status: res.statusCode || 200, data }));
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Limit czasu żądania do serwera Tuya'));
    });

    req.on('error', (err) => reject(err));

    if (body) {
      req.write(body);
    }
    req.end();
  });
}

/**
 * Generowanie tokenu i obrazu QR kodu dla podanego User Code z aplikacji Tuya/Smart Life
 */
export async function generateTuyaQrCode(userCode: string): Promise<{
  success: boolean;
  token?: string;
  qr_data_url?: string;
  qr_string?: string;
  expires_in?: number;
  error?: string;
}> {
  const cleanedCode = String(userCode || '').trim();
  if (!cleanedCode) {
    return {
      success: false,
      error: 'Proszę podać Kod Użytkownika (User Code) z aplikacji Tuya Smart / Smart Life.',
    };
  }

  const endpoint = `https://${URL_PATH}/v1.0/m/life/home-assistant/qrcode/tokens?clientid=${CONF_CLIENT_ID}&usercode=${encodeURIComponent(
    cleanedCode,
  )}&schema=${CONF_SCHEMA}`;

  try {
    const res = await makeHttpRequest(endpoint, 'POST');
    const parsed = parseTuyaJson(res);

    if (!parsed['success']) {
      const msg = tuyaError(parsed, 'Błędny kod użytkownika lub błąd Tuya API');
      console.warn('[TUYA] Kod QR odrzucony:', msg);
      return { success: false, error: `Tuya odrzuciła kod użytkownika: ${msg}. Sprawdź kod w aplikacji (Ja → ⚙ → Konto i bezpieczeństwo → Kod użytkownika).` };
    }

    const token = parsed.result?.qrcode;
    if (!token) {
      return { success: false, error: 'Serwer Tuya nie zwrócił tokenu QR' };
    }

    const qrContent = APP_QR_CODE_HEADER + token;
    const qrDataUrl = await QRCode.toDataURL(qrContent, {
      errorCorrectionLevel: 'Q',
      width: 320,
      margin: 2,
      color: {
        dark: '#0f172a',
        light: '#ffffff',
      },
    });

    pendingSessions.set(token, {
      token,
      user_code: cleanedCode,
      client_id: CONF_CLIENT_ID,
      created_at: Date.now(),
    });

    return {
      success: true,
      token,
      qr_data_url: qrDataUrl,
      qr_string: qrContent,
      expires_in: 180,
    };
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.warn('[TUYA] Generowanie kodu QR:', errorMsg);
    return {
      success: false,
      error: `Nie udało się połączyć z serwerem Tuya (${URL_PATH}): ${errorMsg}. Serwer panelu musi mieć dostęp do internetu.`,
    };
  }
}

/**
 * Sprawdzenie statusu autoryzacji tokenu QR i pobranie urządzeń po zatwierdzeniu w telefonie
 */
export async function checkTuyaQrStatus(
  token: string,
  userCode: string,
): Promise<{
  status: 'waiting' | 'authorized' | 'expired' | 'error';
  message: string;
  username?: string;
  devices?: TuyaDeviceExtracted[];
  /** Surowe logowanie do chmury (TYLKO po stronie serwera — NIE wysyłać do przeglądarki). */
  auth?: Record<string, unknown>;
}> {
  const session = pendingSessions.get(token);
  const activeUserCode = userCode || session?.user_code;
  if (!activeUserCode) {
    return {
      status: 'error',
      message: 'Brak aktywnej sesji QR lub kodu użytkownika',
    };
  }

  // Weryfikacja czasu życia (3 minuty)
  if (session && Date.now() - session.created_at > 185000) {
    pendingSessions.delete(token);
    return {
      status: 'expired',
      message: 'Kod QR wygasł. Proszę wygenerować nowy kod.',
    };
  }

  const endpoint = `https://${URL_PATH}/v1.0/m/life/home-assistant/qrcode/tokens/${encodeURIComponent(
    token,
  )}?clientid=${CONF_CLIENT_ID}&usercode=${encodeURIComponent(activeUserCode)}`;

  try {
    const res = await makeHttpRequest(endpoint, 'GET');
    const parsed = parseTuyaJson(res);

    if (!parsed['success']) {
      return {
        status: 'waiting',
        message: 'Oczekiwanie na zeskanowanie kodu QR i zatwierdzenie w aplikacji Tuya...',
      };
    }

    const authResult = parsed.result;
    if (!authResult || !authResult.access_token) {
      return {
        status: 'waiting',
        message: 'Sesja w toku autoryzacji...',
      };
    }

    // Użytkownik zatwierdził logowanie!
    pendingSessions.delete(token);

    // Pobranie listy urządzeń i Local Key
    const { devices: extractedDevices, error: fetchError } = await fetchTuyaDevices(authResult);
    if (fetchError && extractedDevices.length === 0) {
      return { status: 'error', message: `Konto Tuya zalogowane, ale nie udało się pobrać urządzeń: ${fetchError}` };
    }
    const withoutKey = extractedDevices.filter((d) => !d.local_key).length;

    return {
      status: 'authorized',
      message:
        `Zalogowano konto Tuya (${authResult.username || 'Użytkownik'}). Zaimportowano urządzeń: ${extractedDevices.length - withoutKey}` +
        (withoutKey ? `, pominięto ${withoutKey} bez klucza lokalnego (np. urządzenia podrzędne bramki)` : '') +
        (fetchError ? `. Część danych nie dotarła: ${fetchError}` : '.'),
      username: authResult.username,
      devices: extractedDevices,
      auth: authResult,
    };
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    return {
      status: 'error',
      message: `Błąd weryfikacji Tuya: ${errorMsg}`,
    };
  }
}

/**
 * Klient API Tuya Customer OpenAPI z autoryzacją AES-GCM
 */
async function customerApiRequest(
  authResult: Record<string, unknown>,
  path: string,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const host = String(authResult['endpoint'] || 'https://apigw.iotbing.com').replace(/\/$/, '');
  const accessToken = String(authResult['access_token'] || '');
  const refreshToken = String(authResult['refresh_token'] || '');

  const rid = crypto.randomUUID();
  const sid = '';

  const md5 = crypto.createHash('md5');
  md5.update(rid + refreshToken, 'utf8');
  const hashKey = md5.digest('hex');

  const secret = secretGenerating(rid, sid, hashKey);

  let queryEncdata = '';
  let urlParams = '';

  if (Object.keys(params).length > 0) {
    const formJson = JSON.stringify(params);
    queryEncdata = aesGcmEncrypt(formJson, secret);
    urlParams = `?encdata=${encodeURIComponent(queryEncdata)}`;
  }

  const t = Date.now().toString();
  const headers: Record<string, string> = {
    'X-appKey': CONF_CLIENT_ID,
    'X-requestId': rid,
    'X-sid': sid,
    'X-time': t,
    'X-token': accessToken,
  };

  const sign = restfulSign(hashKey, queryEncdata, '', headers);
  headers['X-sign'] = sign;

  const fullUrl = `${host}${path}${urlParams}`;
  const response = await makeHttpRequest(fullUrl, 'GET', headers);
  const parsed = parseTuyaJson(response);

  if (!parsed['success']) {
    console.warn(`[TUYA] ${path}: ${tuyaError(parsed, 'błąd API')}`);
    return parsed;
  }

  if (parsed.result) {
    try {
      const decrypted = aexGcmDecrypt(parsed.result, secret);
      parsed.result = JSON.parse(decrypted);
    } catch {
      // Ignoruj błąd jeśli odpowiedź była już zdekodowana
    }
  }

  return parsed;
}

/**
 * Odświeża wygasły access_token: GET /v1.0/m/token/{refresh_token}. Używa dokładnie tego samego
 * podpisu AES-GCM co pozostałe wywołania Customer API (hashKey = md5(rid + refresh_token)), więc
 * reużywa customerApiRequest. Zwraca NOWY obiekt auth albo null, gdy refresh_token też wygasł
 * (wtedy trzeba ponownie zalogować się kodem QR). Zgodne z tuya-device-sharing-sdk.
 */
export async function refreshTuyaToken(auth: TuyaAuth): Promise<TuyaAuth | null> {
  const refreshToken = String(auth?.refresh_token || '');
  if (!refreshToken) return null;
  try {
    const resp = await customerApiRequest(auth, `/v1.0/m/token/${encodeURIComponent(refreshToken)}`);
    if (!resp?.['success']) {
      console.warn('[TUYA] Odświeżenie tokenu nieudane:', tuyaError(resp ?? {}, 'brak szczegółów'));
      return null;
    }
    const result = (resp['result'] ?? {}) as Record<string, unknown>;
    const serverT = Number(resp['t']) || Date.now();
    const expSec = Number(result['expireTime'] ?? result['expire_time'] ?? 0);
    const access = String(result['accessToken'] ?? result['access_token'] ?? '');
    const refresh = String(result['refreshToken'] ?? result['refresh_token'] ?? refreshToken);
    if (!access) return null;
    return {
      ...auth,
      access_token: access,
      refresh_token: refresh,
      uid: result['uid'] != null ? String(result['uid']) : auth.uid,
      // expireTime jest w SEKUNDACH, t to czas serwera w ms -> bezwzględny epoch ms
      expire_at: expSec ? serverT + expSec * 1000 : auth.expire_at,
    };
  } catch (err) {
    console.warn('[TUYA] Błąd odświeżania tokenu:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

/**
 * Mapa DP urządzenia (dpId -> kod funkcji, typ, zakres/skala) — dzięki niej wiadomo np.,
 * który DP wentylatora to prędkość, a który oscylacja.
 */
async function fetchDpMap(authResult: Record<string, unknown>, deviceId: string): Promise<Record<string, TuyaDpSpec> | undefined> {
  try {
    const resp = await customerApiRequest(authResult, `/v1.0/m/life/devices/${encodeURIComponent(deviceId)}/status`);
    const result = resp?.['result'] as Record<string, unknown> | undefined;
    const relations = result?.['dpStatusRelationDTOS'];
    if (Array.isArray(relations)) {
      const map = dpMapFromCloud(relations as Array<Record<string, unknown>>);
      if (hasDpMap(map)) return map;
    }
  } catch (err) {
    console.warn(`[TUYA] Nie udało się pobrać statusu DP dla ${deviceId}:`, err);
  }
  // Nietypowe urządzenia (np. wentylatory z grzaniem/UV) nie mają kodów w /status — próbujemy specyfikacji
  try {
    const resp = await customerApiRequest(authResult, `/v1.1/m/life/${encodeURIComponent(deviceId)}/specifications`);
    const map = dpMapFromSpecification(resp?.['result'] as Record<string, unknown> | undefined);
    if (hasDpMap(map)) return map;
  } catch (err) {
    console.warn(`[TUYA] Nie udało się pobrać specyfikacji DP dla ${deviceId}:`, err);
  }
  console.warn(`[TUYA] Chmura nie podała mapy DP dla ${deviceId} — włącznik zadziała na DP 1, resztę uzupełnij ręcznie.`);
  return undefined;
}

/**
 * Pobranie urządzeń i wyciągnięcie Local Key z zarejestrowanych domów w Tuya
 */
export async function fetchTuyaDevices(
  authResult: Record<string, unknown>,
): Promise<{ devices: TuyaDeviceExtracted[]; error?: string }> {
  const devicesList: TuyaDeviceExtracted[] = [];

  try {
    const homesResp = await customerApiRequest(authResult, '/v1.0/m/life/users/homes');
    if (!homesResp?.['success']) return { devices: [], error: tuyaError(homesResp ?? {}, 'nie udało się pobrać listy domów') };
    const rawHomes = homesResp?.['result'];
    const homes = Array.isArray(rawHomes) ? (rawHomes as Record<string, unknown>[]) : [];

    for (const home of homes) {
      const homeId = home['ownerId'] || home['id'];
      if (!homeId) continue;

      const devResp = await customerApiRequest(authResult, '/v1.0/m/life/ha/home/devices', {
        homeId: String(homeId),
      });

      if (!devResp?.['success']) return { devices: devicesList, error: tuyaError(devResp ?? {}, 'nie udało się pobrać urządzeń') };
      const rawDevs = devResp?.['result'];
      const devicesArr = Array.isArray(rawDevs) ? (rawDevs as Record<string, unknown>[]) : [];
      for (const d of devicesArr) {
        if (!d['id']) continue;
        devicesList.push({
          id: String(d['id']),
          name: String(d['name'] || d['product_name'] || 'Urządzenie Tuya'),
          local_key: String(d['local_key'] || ''),
          category: String(d['category'] || ''),
          product_name: String(d['product_name'] || ''),
          product_id: d['product_id'] ? String(d['product_id']) : undefined,
          // Chmura zwraca publiczny adres IP — lokalny zostanie ustalony z rozgłoszeń UDP urządzenia
          online: Boolean(d['online']),
          dp_map: await fetchDpMap(authResult, String(d['id'])),
        });
      }
    }
  } catch (err) {
    console.warn('[TUYA FETCH] Błąd podczas pobierania domów/urządzeń Tuya:', err);
    return { devices: devicesList, error: err instanceof Error ? err.message : String(err) };
  }

  return { devices: devicesList };
}
