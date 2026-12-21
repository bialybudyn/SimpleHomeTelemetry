import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect } from 'node:net';
import { Resolver } from 'node:dns/promises';
import { spawn } from 'node:child_process';
import type { TLSSocket } from 'node:tls';
import { jsonPick, statusAccepted, validHost, type CertInfo, type UptimeMonitor } from '../../app/models/uptime.models';
import { COMMON_COMMUNITIES, snmpQuery, type SnmpValue } from './snmp';

export interface CheckResult {
  ok: boolean;
  ping: number | null;
  msg: string;
  cert?: CertInfo | null;
  /** Zmiana do zapisania w monitorze (np. dobrany automatycznie community string SNMP). */
  patch?: Partial<UptimeMonitor>;
}

const MAX_BODY = 1024 * 1024;

interface HttpResponse {
  status: number;
  body: string;
  ms: number;
  cert: CertInfo | null;
}

function certOf(res: IncomingMessage): CertInfo | null {
  const sock = res.socket as TLSSocket | null;
  if (!sock || typeof sock.getPeerCertificate !== 'function') return null;
  const c = sock.getPeerCertificate();
  if (!c || !c.valid_to) return null;
  const to = new Date(c.valid_to);
  const flat = (v: unknown) => (Array.isArray(v) ? v.join(', ') : typeof v === 'string' ? v : '');
  return {
    validTo: to.toISOString(),
    daysLeft: Math.floor((to.getTime() - Date.now()) / 86400_000),
    issuer: flat(c.issuer?.O) || flat(c.issuer?.CN),
    subject: flat(c.subject?.CN),
  };
}

function parseHeaders(raw: string): Record<string, string> {
  if (!raw.trim()) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Nagłówki muszą być obiektem JSON.');
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) out[k] = String(v);
  return out;
}

/** Jedno żądanie HTTP(S) z ręcznym podążaniem za przekierowaniami (żeby odczytać certyfikat końcowego serwera). */
export async function httpFetch(m: Pick<UptimeMonitor, 'url' | 'method' | 'headers' | 'body' | 'maxRedirects' | 'ignoreTls' | 'timeout'>, needBody: boolean): Promise<HttpResponse> {
  const started = performance.now();
  const headers = { 'user-agent': 'SimpleHome-Uptime/1.0', accept: '*/*', ...parseHeaders(m.headers) };
  let url = new URL(m.url);
  let method = m.method;
  for (let hop = 0; ; hop++) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Nieobsługiwany adres: ${url.protocol}`);
    const res = await new Promise<{ status: number; location?: string; body: string; cert: CertInfo | null }>((resolve, reject) => {
      const fn = url.protocol === 'https:' ? httpsRequest : httpRequest;
      const sendBody = (method === 'POST' || method === 'PUT') && m.body ? m.body : null;
      const req = fn(
        url,
        {
          method,
          headers: sendBody && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-type') ? { ...headers, 'content-type': 'application/json' } : headers,
          rejectUnauthorized: !m.ignoreTls,
          timeout: m.timeout * 1000,
          agent: false,
        },
        (r) => {
          const cert = url.protocol === 'https:' ? certOf(r) : null;
          const chunks: Buffer[] = [];
          let size = 0;
          r.on('data', (c: Buffer) => {
            if (!needBody) return;
            size += c.length;
            if (size <= MAX_BODY) chunks.push(c);
          });
          r.on('end', () => resolve({ status: r.statusCode ?? 0, location: r.headers.location, body: Buffer.concat(chunks).toString('utf8'), cert }));
          r.on('error', reject);
          if (!needBody) r.resume();
        },
      );
      req.on('timeout', () => req.destroy(new Error(`Przekroczono czas (${m.timeout} s)`)));
      req.on('error', reject);
      if (sendBody) req.write(sendBody);
      req.end();
    });
    if (res.status >= 300 && res.status < 400 && res.location && hop < m.maxRedirects) {
      url = new URL(res.location, url);
      if (res.status === 303) method = 'GET';
      continue;
    }
    return { status: res.status, body: res.body, cert: res.cert, ms: Math.round(performance.now() - started) };
  }
}

function errText(err: unknown): string {
  const e = err as NodeJS.ErrnoException & { cause?: unknown };
  const code = e?.code;
  const known: Record<string, string> = {
    ECONNREFUSED: 'Połączenie odrzucone',
    ENOTFOUND: 'Nie znaleziono hosta (DNS)',
    EAI_AGAIN: 'Błąd DNS (spróbuj ponownie)',
    EHOSTUNREACH: 'Host nieosiągalny',
    ENETUNREACH: 'Sieć nieosiągalna',
    ECONNRESET: 'Połączenie zerwane',
    ETIMEDOUT: 'Przekroczono czas',
    CERT_HAS_EXPIRED: 'Certyfikat wygasł',
    DEPTH_ZERO_SELF_SIGNED_CERT: 'Certyfikat samopodpisany',
    SELF_SIGNED_CERT_IN_CHAIN: 'Certyfikat samopodpisany w łańcuchu',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'Nie można zweryfikować certyfikatu',
    ERR_TLS_CERT_ALTNAME_INVALID: 'Certyfikat dla innej nazwy',
  };
  if (code && known[code]) return `${known[code]} (${code})`;
  return e instanceof Error ? e.message : String(err);
}

async function checkHttp(m: UptimeMonitor): Promise<CheckResult> {
  const needBody = m.type !== 'http';
  const r = await httpFetch(m, needBody);
  if (!statusAccepted(r.status, m.acceptedStatus)) return { ok: false, ping: r.ms, msg: `Kod HTTP ${r.status}`, cert: r.cert };
  if (m.type === 'keyword') {
    const found = r.body.includes(m.keyword);
    const ok = m.invertKeyword ? !found : found;
    const shown = m.keyword.length > 40 ? `${m.keyword.slice(0, 40)}…` : m.keyword;
    return {
      ok,
      ping: r.ms,
      cert: r.cert,
      msg: ok ? `${r.status}, ${m.invertKeyword ? 'brak' : 'jest'} „${shown}”` : `${m.invertKeyword ? 'Znaleziono' : 'Brak'} „${shown}” w odpowiedzi`,
    };
  }
  if (m.type === 'json') {
    let data: unknown;
    try {
      data = JSON.parse(r.body);
    } catch {
      return { ok: false, ping: r.ms, msg: 'Odpowiedź nie jest JSON-em', cert: r.cert };
    }
    const v = jsonPick(data, m.jsonPath);
    const shown = typeof v === 'object' ? JSON.stringify(v) : String(v);
    const ok = m.expectedValue === '' ? !!v : shown === m.expectedValue;
    return { ok, ping: r.ms, cert: r.cert, msg: `${m.jsonPath || '(całość)'} = ${shown.slice(0, 80)}${ok ? '' : ` (oczekiwano ${m.expectedValue || 'wartości'})`}` };
  }
  return { ok: true, ping: r.ms, msg: `${r.status}`, cert: r.cert };
}

export function tcpCheck(host: string, port: number, timeoutSec: number): Promise<CheckResult> {
  return new Promise((resolve) => {
    const started = performance.now();
    const sock = connect({ host, port });
    const done = (r: CheckResult) => {
      sock.destroy();
      resolve(r);
    };
    sock.setTimeout(timeoutSec * 1000, () => done({ ok: false, ping: null, msg: `Przekroczono czas (${timeoutSec} s)` }));
    sock.once('connect', () => done({ ok: true, ping: Math.round(performance.now() - started), msg: `Port ${port} otwarty` }));
    sock.once('error', (err) => done({ ok: false, ping: null, msg: errText(err) }));
  });
}

/** Ping systemowy (ICMP, gniazdo nieuprzywilejowane). */
export function pingHost(host: string, timeoutSec: number, count = 1): Promise<CheckResult> {
  if (!validHost(host)) return Promise.resolve({ ok: false, ping: null, msg: 'Nieprawidłowa nazwa hosta' });
  return new Promise((resolve) => {
    const args = ['-n', '-c', String(count), '-W', String(Math.max(1, Math.round(timeoutSec))), ...(count > 1 ? ['-i', '0.3'] : []), '--', host];
    let out = '';
    let p: ReturnType<typeof spawn>;
    try {
      p = spawn('ping', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      return resolve({ ok: false, ping: null, msg: errText(err) });
    }
    const kill = setTimeout(() => p.kill('SIGKILL'), (timeoutSec * count + 3) * 1000);
    p.stdout?.on('data', (c: Buffer) => (out += c.toString()));
    p.stderr?.on('data', (c: Buffer) => (out += c.toString()));
    p.on('error', (err) => {
      clearTimeout(kill);
      resolve({ ok: false, ping: null, msg: errText(err) });
    });
    p.on('close', (code) => {
      clearTimeout(kill);
      const times = [...out.matchAll(/time[=<]([\d.]+)\s*ms/g)].map((x) => Number(x[1]));
      if (code === 0 && times.length) {
        const avg = times.reduce((a, b) => a + b, 0) / times.length;
        const loss = count > 1 ? `, odpowiedzi ${times.length}/${count}` : '';
        return resolve({ ok: true, ping: Math.round(avg * 10) / 10, msg: `${avg.toFixed(1)} ms${loss}` });
      }
      if (/Operation not permitted|cap_net_raw/i.test(out)) return resolve({ ok: false, ping: null, msg: 'Brak uprawnień do pinga (net.ipv4.ping_group_range)' });
      const unknown = /Name or service not known|Temporary failure|unknown host/i.test(out);
      resolve({ ok: false, ping: null, msg: unknown ? 'Nie znaleziono hosta (DNS)' : 'Brak odpowiedzi' });
    });
  });
}

export async function dnsCheck(host: string, type: UptimeMonitor['dnsType'], server: string, timeoutSec: number): Promise<CheckResult> {
  const resolver = new Resolver({ timeout: timeoutSec * 1000, tries: 1 });
  if (server.trim()) resolver.setServers(server.split(',').map((s) => s.trim()).filter(Boolean));
  const started = performance.now();
  try {
    let records: string[];
    switch (type) {
      case 'A':
        records = await resolver.resolve4(host);
        break;
      case 'AAAA':
        records = await resolver.resolve6(host);
        break;
      case 'CNAME':
        records = await resolver.resolveCname(host);
        break;
      case 'MX':
        records = (await resolver.resolveMx(host)).sort((a, b) => a.priority - b.priority).map((r) => `${r.priority} ${r.exchange}`);
        break;
      case 'TXT':
        records = (await resolver.resolveTxt(host)).map((r) => r.join(''));
        break;
      case 'NS':
        records = await resolver.resolveNs(host);
        break;
    }
    const ms = Math.round(performance.now() - started);
    if (!records.length) return { ok: false, ping: ms, msg: `Brak rekordów ${type}` };
    const list = records.join(', ');
    return { ok: true, ping: ms, msg: list.length > 120 ? `${list.slice(0, 120)}…` : list };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const msg = code === 'ENOTFOUND' || code === 'ENODATA' ? `Brak rekordów ${type} (${code})` : code === 'ETIMEOUT' ? 'Serwer DNS nie odpowiada' : errText(err);
    return { ok: false, ping: null, msg };
  }
}

/** Jedno sprawdzenie monitora (bez push — ten liczy się z czasu ostatniego zgłoszenia). */
export async function runCheck(m: UptimeMonitor): Promise<CheckResult> {
  try {
    const base = await primaryCheck(m);
    // Dodatkowy odczyt SNMP dopinamy tylko do innych typów (typ „snmp" sam już czyta OID).
    if (m.snmpRead && m.type !== 'snmp' && m.type !== 'push') return await augmentWithSnmp(m, base);
    return base;
  } catch (err) {
    return { ok: false, ping: null, msg: errText(err) };
  }
}

async function primaryCheck(m: UptimeMonitor): Promise<CheckResult> {
  switch (m.type) {
    case 'http':
    case 'keyword':
    case 'json':
      return await checkHttp(m);
    case 'tcp':
      if (!validHost(m.hostname) || !m.port) return { ok: false, ping: null, msg: 'Podaj host i port' };
      return await tcpCheck(m.hostname, m.port, m.timeout);
    case 'ping':
      return await pingHost(m.hostname, m.timeout);
    case 'dns':
      if (!validHost(m.hostname)) return { ok: false, ping: null, msg: 'Nieprawidłowa nazwa' };
      return await dnsCheck(m.hostname, m.dnsType, m.dnsServer, m.timeout);
    case 'snmp':
      if (!validHost(m.hostname)) return { ok: false, ping: null, msg: 'Nieprawidłowa nazwa hosta' };
      return await snmpCheck(m);
    case 'push':
      return { ok: false, ping: null, msg: 'Monitor pasywny' };
  }
}

/** Porównanie odczytanej wartości z oczekiwaną wg operatora. */
function snmpCompare(op: UptimeMonitor['snmpOperator'], value: SnmpValue, expected: string): { ok: boolean; how: string } {
  const exp = expected.trim();
  if (op === 'present') return { ok: true, how: '' };
  if (op === 'contains') return { ok: value.text.toLowerCase().includes(exp.toLowerCase()), how: `zawiera „${exp}”` };
  if (op === 'eq') return { ok: value.text.trim() === exp, how: `= ${exp}` };
  if (op === 'ne') return { ok: value.text.trim() !== exp, how: `≠ ${exp}` };
  const a = value.number;
  const b = Number(exp);
  if (a === null || !Number.isFinite(b)) return { ok: false, how: 'wartość nie jest liczbą' };
  const map = { gt: [a > b, '>'], gte: [a >= b, '≥'], lt: [a < b, '<'], lte: [a <= b, '≤'] } as const;
  const [ok, sign] = map[op];
  return { ok: ok as boolean, how: `${sign} ${exp}` };
}

/** Odczyt jednego OID: przy pustym community próbuje po kolei popularne stringi. */
async function querySnmp(host: string, port: number, version: UptimeMonitor['snmpVersion'], oid: string, communityField: string, timeoutSec: number): Promise<{ auto: boolean; res: Awaited<ReturnType<typeof snmpQuery>> }> {
  const auto = !communityField.trim();
  const communities = auto ? COMMON_COMMUNITIES : [communityField.trim()];
  const res = await snmpQuery({ host, port, version, oid, timeoutMs: timeoutSec * 1000 }, communities);
  return { auto, res };
}

export async function snmpCheck(m: UptimeMonitor): Promise<CheckResult> {
  const t0 = Date.now();
  const { auto, res } = await querySnmp(m.hostname, m.port ?? 161, m.snmpVersion, m.snmpOid, m.community, m.timeout);
  const ping = Date.now() - t0;
  if ('error' in res) return { ok: false, ping, msg: res.error };
  const patch = auto && res.community !== m.community ? { community: res.community } : undefined;
  const cmp = snmpCompare(m.snmpOperator, res.value, m.expectedValue);
  const shown = res.value.text || '(pusto)';
  const via = auto ? ` [community: ${res.community}]` : '';
  if (!cmp.ok) return { ok: false, ping, msg: `${shown} — nie spełnia warunku (${cmp.how})${via}`, patch };
  return { ok: true, ping, msg: `${shown}${cmp.how ? ` (${cmp.how})` : ''}${via}`, patch };
}

/** Host do odczytu SNMP dla monitora innego typu: pole hostname, a dla HTTP — host z adresu URL. */
function snmpHostOf(m: UptimeMonitor): string {
  if (validHost(m.hostname)) return m.hostname;
  try {
    return new URL(m.url).hostname;
  } catch {
    return '';
  }
}

/**
 * Dokłada do wyniku monitora (ping/HTTP/TCP…) odczyt SNMP, gdy włączono „Odczytuj też dane po SNMP".
 * Wartość dopisuje do komunikatu; błąd odczytu tylko sygnalizuje (nie wywraca głównego sprawdzenia),
 * a warunek (gdy ustawiony i niespełniony) oznacza monitor jako niedostępny.
 */
export async function augmentWithSnmp(m: UptimeMonitor, base: CheckResult): Promise<CheckResult> {
  const host = snmpHostOf(m);
  if (!validHost(host)) return { ...base, msg: `${base.msg} · SNMP: brak hosta` };
  const { auto, res } = await querySnmp(host, m.snmpPort || 161, m.snmpVersion, m.snmpOid, m.community, m.timeout);
  if ('error' in res) return { ...base, msg: `${base.msg} · SNMP: ${res.error}` };
  const patch = auto && res.community !== m.community ? { ...base.patch, community: res.community } : base.patch;
  const cmp = snmpCompare(m.snmpOperator, res.value, m.snmpExpected);
  const shown = res.value.text || '(pusto)';
  const via = auto ? ` [community: ${res.community}]` : '';
  if (!cmp.ok) return { ...base, ok: false, patch, msg: `${base.msg} · SNMP ${shown} — nie spełnia warunku (${cmp.how})${via}` };
  return { ...base, patch, msg: `${base.msg} · SNMP ${shown}${cmp.how ? ` (${cmp.how})` : ''}${via}` };
}
