import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Db } from '../db';
import type { SystemNotification } from '../../app/models/telemetry.models';
import {
  DEFAULT_UPTIME_SETTINGS,
  DNS_TYPES,
  HTTP_METHODS,
  MONITOR_TYPES,
  newMonitor,
  SNMP_OPERATORS,
  validHost,
  type BeatStatus,
  type CertInfo,
  type Heartbeat,
  type LinkOutage,
  type LinkProbe,
  type LinkState,
  type LinkStatus,
  type MonitorStatus,
  type SpeedResult,
  type UptimeMonitor,
  type UptimeOverview,
  type UptimeSettings,
} from '../../app/models/uptime.models';
import { dnsCheck, pingHost, runCheck, type CheckResult } from './checks';
import { cfTrace, runSpeedtest, type SpeedMeasurement } from './speedtest';

type Level = SystemNotification['level'];

export interface UptimeDeps {
  notify: (level: Level, subject: string, message: string) => void;
  check?: (m: UptimeMonitor) => Promise<CheckResult>;
  ping?: (host: string, timeoutSec: number, count?: number) => Promise<CheckResult>;
  dns?: (name: string) => Promise<CheckResult>;
  trace?: () => Promise<{ ip: string | null; colo: string | null; ms: number }>;
  speedtest?: () => Promise<SpeedMeasurement>;
  gateway?: () => string | null;
  now?: () => number;
}

interface Runtime {
  timer: ReturnType<typeof setTimeout> | null;
  fails: number;
  status: BeatStatus | null;
  since: number | null;
  lastCheck: number | null;
  msg: string;
  ping: number | null;
  cert: CertInfo | null;
  lastNotify: number;
  certNotified: string;
  lastPush: number | null;
  startedAt: number;
  running: boolean;
}

const MONITORS_KEY = 'uptime_monitors';
const SETTINGS_KEY = 'uptime_settings';
const LINK_KEY = 'uptime_link';
const LINK_IDS = { gateway: '__gateway', internet: '__internet', dns: '__dns' } as const;
const BEATS_SHOWN = 60;

export class UptimeError extends Error {}

/** Brama domyślna z tablicy routingu (Linux). */
export function defaultGateway(): string | null {
  try {
    for (const line of readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f[1] === '00000000' && f[2] && f[2] !== '00000000') {
        const hex = f[2];
        return [6, 4, 2, 0].map((i) => parseInt(hex.slice(i, i + 2), 16)).join('.');
      }
    }
  } catch {
    /* brak /proc (np. testy na innym systemie) */
  }
  return null;
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min${s % 60 ? ` ${s % 60} s` : ''}`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h${m % 60 ? ` ${m % 60} min` : ''}`;
  return `${Math.floor(h / 24)} dni ${h % 24} h`;
}

const clampInt = (v: unknown, min: number, max: number, def: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function sanitizeMonitor(body: unknown, prev?: UptimeMonitor): UptimeMonitor {
  const b = (body ?? {}) as Record<string, unknown>;
  const type = MONITOR_TYPES.some((t) => t.value === b['type']) ? (b['type'] as UptimeMonitor['type']) : (prev?.type ?? 'http');
  const base = prev ?? newMonitor(type);
  const m: UptimeMonitor = {
    ...base,
    type,
    name: str(b['name'], 80),
    description: str(b['description'], 200),
    enabled: b['enabled'] !== false,
    url: str(b['url'], 2000),
    method: HTTP_METHODS.includes(b['method'] as UptimeMonitor['method']) ? (b['method'] as UptimeMonitor['method']) : 'GET',
    headers: typeof b['headers'] === 'string' ? b['headers'].slice(0, 4000) : '',
    body: typeof b['body'] === 'string' ? b['body'].slice(0, 20000) : '',
    keyword: typeof b['keyword'] === 'string' ? b['keyword'].slice(0, 500) : '',
    invertKeyword: b['invertKeyword'] === true,
    jsonPath: str(b['jsonPath'], 200),
    expectedValue: typeof b['expectedValue'] === 'string' ? b['expectedValue'].slice(0, 500) : '',
    acceptedStatus: str(b['acceptedStatus'], 100) || '200-299',
    maxRedirects: clampInt(b['maxRedirects'], 0, 20, 10),
    ignoreTls: b['ignoreTls'] === true,
    certExpiryDays: clampInt(b['certExpiryDays'], 0, 365, 14),
    hostname: str(b['hostname'], 253),
    port: b['port'] === null || b['port'] === '' || b['port'] === undefined ? null : clampInt(b['port'], 1, 65535, 80),
    dnsType: DNS_TYPES.includes(b['dnsType'] as UptimeMonitor['dnsType']) ? (b['dnsType'] as UptimeMonitor['dnsType']) : 'A',
    dnsServer: str(b['dnsServer'], 200),
    interval: clampInt(b['interval'], 20, 86400, 60),
    retries: clampInt(b['retries'], 0, 10, 1),
    retryInterval: clampInt(b['retryInterval'], 20, 86400, 30),
    timeout: clampInt(b['timeout'], 1, 60, 10),
    upsideDown: b['upsideDown'] === true,
    notify: b['notify'] !== false,
    resendMinutes: clampInt(b['resendMinutes'], 0, 10080, 0),
    pushToken: prev?.pushToken || '',
    snmpVersion: b['snmpVersion'] === '1' ? '1' : '2c',
    community: typeof b['community'] === 'string' ? b['community'].slice(0, 100) : (prev?.community ?? ''),
    snmpOid: str(b['snmpOid'], 200) || '1.3.6.1.2.1.1.3.0',
    snmpOperator: SNMP_OPERATORS.some((o) => o.value === b['snmpOperator']) ? (b['snmpOperator'] as UptimeMonitor['snmpOperator']) : 'present',
    snmpRead: b['snmpRead'] === true,
    snmpPort: clampInt(b['snmpPort'], 1, 65535, 161),
    snmpExpected: typeof b['snmpExpected'] === 'string' ? b['snmpExpected'].slice(0, 500) : '',
  };
  if (!m.name) throw new UptimeError('Podaj nazwę monitora.');
  if (m.timeout >= m.interval) m.timeout = Math.max(1, m.interval - 1);
  if (m.type === 'http' || m.type === 'keyword' || m.type === 'json') {
    let u: URL;
    try {
      u = new URL(m.url);
    } catch {
      throw new UptimeError('Podaj poprawny adres, np. https://example.com.');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new UptimeError('Adres musi zaczynać się od http:// lub https://.');
    if (m.type === 'keyword' && !m.keyword) throw new UptimeError('Podaj słowo kluczowe.');
    if (m.headers.trim()) {
      try {
        const h = JSON.parse(m.headers) as unknown;
        if (!h || typeof h !== 'object' || Array.isArray(h)) throw new Error();
      } catch {
        throw new UptimeError('Nagłówki muszą być obiektem JSON, np. {"Authorization": "Bearer …"}.');
      }
    }
  }
  if (m.type === 'tcp' || m.type === 'ping' || m.type === 'dns' || m.type === 'snmp') {
    if (!validHost(m.hostname)) throw new UptimeError('Podaj poprawną nazwę hosta lub adres IP.');
  }
  if (m.type === 'snmp') {
    if (!m.port) m.port = 161;
    if (!/^\.?\d+(\.\d+)+$/.test(m.snmpOid)) throw new UptimeError('Podaj poprawny OID, np. 1.3.6.1.2.1.1.3.0.');
    if (m.snmpOperator !== 'present' && !m.expectedValue.trim()) throw new UptimeError('Podaj wartość do porównania albo wybierz „tylko odczyt”.');
    if ((m.snmpOperator === 'gt' || m.snmpOperator === 'gte' || m.snmpOperator === 'lt' || m.snmpOperator === 'lte') && !Number.isFinite(Number(m.expectedValue.trim())))
      throw new UptimeError('Dla porównania liczbowego podaj liczbę.');
  }
  if (m.snmpRead && m.type !== 'snmp') {
    if (!/^\.?\d+(\.\d+)+$/.test(m.snmpOid)) throw new UptimeError('Dla odczytu SNMP podaj poprawny OID, np. 1.3.6.1.2.1.1.3.0.');
    if (m.snmpOperator !== 'present' && !m.snmpExpected.trim()) throw new UptimeError('Podaj wartość SNMP do porównania albo wybierz „tylko odczyt”.');
    if ((m.snmpOperator === 'gt' || m.snmpOperator === 'gte' || m.snmpOperator === 'lt' || m.snmpOperator === 'lte') && !Number.isFinite(Number(m.snmpExpected.trim())))
      throw new UptimeError('Dla porównania liczbowego SNMP podaj liczbę.');
  }
  if (m.type === 'tcp' && !m.port) throw new UptimeError('Podaj port.');
  if (m.type === 'dns' && m.dnsServer && !m.dnsServer.split(',').every((s) => validHost(s.trim()))) throw new UptimeError('Nieprawidłowy serwer DNS.');
  if (m.type === 'push' && !m.pushToken) m.pushToken = randomBytes(16).toString('hex');
  return m;
}

export function sanitizeSettings(body: unknown, prev: UptimeSettings): UptimeSettings {
  const b = (body ?? {}) as Record<string, unknown>;
  const bool = (k: keyof UptimeSettings) => (typeof b[k] === 'boolean' ? (b[k] as boolean) : (prev[k] as boolean));
  const num = (k: keyof UptimeSettings, min: number, max: number) => (b[k] === undefined ? (prev[k] as number) : clampInt(b[k], min, max, prev[k] as number));
  const targets = Array.isArray(b['linkTargets'])
    ? (b['linkTargets'] as unknown[]).map((t) => String(t).trim()).filter((t) => validHost(t)).slice(0, 6)
    : prev.linkTargets;
  const dnsName = b['linkDnsName'] === undefined ? prev.linkDnsName : str(b['linkDnsName'], 253);
  if (!validHost(dnsName)) throw new UptimeError('Nieprawidłowa nazwa do sprawdzania DNS.');
  if (targets.length === 0) throw new UptimeError('Podaj co najmniej jeden adres w internecie do pingowania.');
  return {
    speedtestEnabled: bool('speedtestEnabled'),
    speedtestHours: num('speedtestHours', 1, 168),
    minDownload: num('minDownload', 0, 10000),
    minUpload: num('minUpload', 0, 10000),
    notifySpeed: bool('notifySpeed'),
    linkEnabled: bool('linkEnabled'),
    linkInterval: num('linkInterval', 20, 3600),
    linkTargets: targets,
    linkDnsName: dnsName,
    notifyLink: bool('notifyLink'),
    notifyIpChange: bool('notifyIpChange'),
    retentionDays: num('retentionDays', 1, 365),
  };
}

export class UptimeService {
  private readonly rt = new Map<string, Runtime>();
  private readonly now: () => number;
  private started = false;
  private linkTimer: ReturnType<typeof setTimeout> | null = null;
  private speedTimer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private speedRunning = false;
  private link: LinkStatus = { enabled: true, checkedAt: null, state: null, since: null, reason: '', gateway: null, targets: [], dns: null, http: null, publicIp: null, colo: null };
  private linkBad: { state: LinkState; reason: string; count: number; first: number } | null = null;
  private openOutage: number | null = null;

  constructor(
    private readonly db: Db,
    private readonly deps: UptimeDeps,
  ) {
    this.now = deps.now ?? Date.now;
    db.sql.exec(`
      CREATE TABLE IF NOT EXISTS uptime_beats (
        monitor TEXT NOT NULL,
        ts INTEGER NOT NULL,
        status INTEGER NOT NULL,
        ping REAL,
        msg TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS uptime_beats_monitor_ts ON uptime_beats (monitor, ts);
      CREATE TABLE IF NOT EXISTS uptime_speed (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        download REAL,
        upload REAL,
        ping REAL,
        jitter REAL,
        server TEXT NOT NULL DEFAULT '',
        ip TEXT,
        error TEXT,
        manual INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS uptime_outages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        start INTEGER NOT NULL,
        end INTEGER,
        state TEXT NOT NULL,
        reason TEXT NOT NULL
      );
    `);
    const saved = db.getSetting<{ publicIp?: string | null }>(LINK_KEY, {});
    this.link.publicIp = saved.publicIp ?? null;
    const open = db.sql.prepare('SELECT id, start, state, reason FROM uptime_outages WHERE end IS NULL ORDER BY id DESC LIMIT 1').get() as
      | { id: number; start: number; state: LinkState; reason: string }
      | undefined;
    if (open) {
      this.openOutage = open.id;
      this.link.state = open.state;
      this.link.since = open.start;
      this.link.reason = open.reason;
    }
  }

  // --- konfiguracja ---

  settings(): UptimeSettings {
    return { ...DEFAULT_UPTIME_SETTINGS, ...this.db.getSetting<Partial<UptimeSettings>>(SETTINGS_KEY, {}) };
  }

  updateSettings(patch: unknown): UptimeSettings {
    const next = sanitizeSettings(patch, this.settings());
    this.db.setSetting(SETTINGS_KEY, next);
    if (this.started) {
      this.scheduleLink(1000);
    }
    return next;
  }

  monitors(): UptimeMonitor[] {
    return this.db.getSetting<UptimeMonitor[]>(MONITORS_KEY, []).map((m) => ({ ...newMonitor(m.type), ...m }));
  }

  /** Drobna zmiana pól monitora z poziomu sprawdzenia (np. dobrany community SNMP) — bez restartu harmonogramu. */
  private patchMonitor(id: string, patch: Partial<UptimeMonitor>): void {
    const list = this.db.getSetting<UptimeMonitor[]>(MONITORS_KEY, []);
    const i = list.findIndex((m) => m.id === id);
    if (i < 0) return;
    list[i] = { ...list[i], ...patch };
    this.db.setSetting(MONITORS_KEY, list);
  }

  get(id: string): UptimeMonitor | undefined {
    return this.monitors().find((m) => m.id === id);
  }

  create(body: unknown): UptimeMonitor {
    const list = this.monitors();
    if (list.length >= 200) throw new UptimeError('Za dużo monitorów (maks. 200).');
    const m = { ...sanitizeMonitor(body), id: randomUUID() };
    this.db.setSetting(MONITORS_KEY, [...list, m]);
    if (this.started) this.schedule(m.id, 500);
    return m;
  }

  update(id: string, body: unknown): UptimeMonitor {
    const list = this.monitors();
    const i = list.findIndex((m) => m.id === id);
    if (i < 0) throw new UptimeError('Nie ma takiego monitora.');
    const m = { ...sanitizeMonitor(body, list[i]), id };
    list[i] = m;
    this.db.setSetting(MONITORS_KEY, list);
    const st = this.state(id);
    st.fails = 0;
    if (!m.enabled) {
      this.clear(id);
    } else if (this.started) {
      this.schedule(id, 500);
    }
    return m;
  }

  /** Urządzenie zmieniło adres IP: monitory sprawdzające stary adres przechodzą na nowy. Zwraca ich nazwy. */
  retargetHost(oldHost: string, newHost: string): string[] {
    const list = this.monitors();
    const changed: string[] = [];
    const urlRe = new RegExp(`^(\\w+://(?:[^@/]*@)?)${oldHost.replace(/\./g, '\\.')}(?=[:/?#]|$)`);
    for (const m of list) {
      let hit = false;
      if (m.hostname === oldHost) {
        m.hostname = newHost;
        hit = true;
      }
      if (m.url && urlRe.test(m.url)) {
        m.url = m.url.replace(urlRe, `$1${newHost}`);
        hit = true;
      }
      if (hit) changed.push(m.name);
    }
    if (!changed.length) return [];
    this.db.setSetting(MONITORS_KEY, list);
    for (const m of list) if (changed.includes(m.name) && m.enabled && this.started) this.schedule(m.id, 1000);
    return changed;
  }

  remove(id: string): boolean {
    const list = this.monitors();
    if (!list.some((m) => m.id === id)) return false;
    this.db.setSetting(MONITORS_KEY, list.filter((m) => m.id !== id));
    this.clear(id);
    this.rt.delete(id);
    this.db.sql.prepare('DELETE FROM uptime_beats WHERE monitor = ?').run(id);
    return true;
  }

  // --- harmonogram ---

  start(): void {
    this.started = true;
    for (const m of this.monitors()) if (m.enabled) this.schedule(m.id, 2000 + Math.random() * 8000);
    this.scheduleLink(5000);
    this.speedTimer = setInterval(() => void this.maybeSpeedtest(), 60_000);
    this.speedTimer.unref?.();
    this.prune();
    this.pruneTimer = setInterval(() => this.prune(), 6 * 3600_000);
    this.pruneTimer.unref?.();
  }

  stop(): void {
    this.started = false;
    for (const id of this.rt.keys()) this.clear(id);
    if (this.linkTimer) clearTimeout(this.linkTimer);
    if (this.speedTimer) clearInterval(this.speedTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.linkTimer = this.speedTimer = this.pruneTimer = null;
  }

  prune(): void {
    const cutoff = this.now() - this.settings().retentionDays * 86400_000;
    this.db.sql.prepare('DELETE FROM uptime_beats WHERE ts < ?').run(cutoff);
    this.db.sql.prepare('DELETE FROM uptime_speed WHERE ts < ?').run(this.now() - 365 * 86400_000);
    this.db.sql.prepare('DELETE FROM uptime_outages WHERE end IS NOT NULL AND end < ?').run(this.now() - 365 * 86400_000);
  }

  private state(id: string): Runtime {
    let st = this.rt.get(id);
    if (!st) {
      const last = this.db.sql.prepare('SELECT ts, status, ping, msg FROM uptime_beats WHERE monitor = ? ORDER BY ts DESC LIMIT 1').get(id) as
        | { ts: number; status: BeatStatus; ping: number | null; msg: string }
        | undefined;
      let since: number | null = null;
      if (last) {
        const changed = this.db.sql.prepare('SELECT MAX(ts) AS t FROM uptime_beats WHERE monitor = ? AND status != ?').get(id, last.status) as { t: number | null };
        const first = this.db.sql.prepare('SELECT MIN(ts) AS t FROM uptime_beats WHERE monitor = ? AND ts > ?').get(id, changed.t ?? 0) as { t: number | null };
        since = first.t ?? last.ts;
      }
      st = {
        timer: null,
        fails: last && last.status !== 1 ? 1 : 0,
        status: last?.status ?? null,
        since,
        lastCheck: last?.ts ?? null,
        msg: last?.msg ?? '',
        ping: last?.ping ?? null,
        cert: null,
        lastNotify: last?.status === 0 ? this.now() : 0,
        certNotified: '',
        lastPush: null,
        startedAt: this.now(),
        running: false,
      };
      this.rt.set(id, st);
    }
    return st;
  }

  private clear(id: string): void {
    const st = this.rt.get(id);
    if (st?.timer) clearTimeout(st.timer);
    if (st) st.timer = null;
  }

  private schedule(id: string, ms: number): void {
    const st = this.state(id);
    if (st.timer) clearTimeout(st.timer);
    st.timer = setTimeout(() => void this.tick(id), ms);
    st.timer.unref?.();
  }

  private async tick(id: string): Promise<void> {
    const m = this.get(id);
    const st = this.state(id);
    st.timer = null;
    if (!m || !m.enabled || !this.started) return;
    try {
      if (m.type === 'push') {
        const age = this.now() - (st.lastPush ?? st.startedAt);
        if (age > m.interval * 1000) {
          this.apply(m, { ok: false, ping: null, msg: st.lastPush ? `Brak zgłoszenia od ${formatDuration(age)}` : 'Brak zgłoszenia' });
        }
      } else {
        await this.checkNow(m);
      }
    } catch (err) {
      console.warn(`[DOSTĘPNOŚĆ] ${m.name}:`, err);
    }
    if (this.started && this.get(id)?.enabled) {
      const pending = this.state(id).status === 2;
      this.schedule(id, (pending ? m.retryInterval : m.interval) * 1000);
    }
  }

  /** Sprawdzenie od razu (też z panelu). */
  async checkNow(m: UptimeMonitor): Promise<Heartbeat> {
    const st = this.state(m.id);
    if (m.type === 'push') {
      return { ts: st.lastCheck ?? this.now(), status: st.status ?? 2, ping: st.ping, msg: st.msg || 'Monitor pasywny — czeka na zgłoszenie' };
    }
    if (st.running) return { ts: this.now(), status: st.status ?? 2, ping: st.ping, msg: 'Sprawdzanie w toku' };
    st.running = true;
    try {
      const r = await (this.deps.check ?? runCheck)(m);
      if (r.patch) this.patchMonitor(m.id, r.patch);
      return this.apply(m, r);
    } finally {
      st.running = false;
    }
  }

  /** Zgłoszenie monitora push. Zwraca false, gdy token jest nieznany. */
  push(token: string, q: { status?: string; msg?: string; ping?: string }): boolean {
    const m = this.monitors().find((x) => x.type === 'push' && x.pushToken && x.pushToken === token);
    if (!m || !m.enabled) return false;
    const st = this.state(m.id);
    st.lastPush = this.now();
    const ok = q.status !== 'down';
    const ping = q.ping !== undefined && Number.isFinite(Number(q.ping)) ? Number(q.ping) : null;
    this.apply(m, { ok, ping, msg: (q.msg ?? '').slice(0, 200) || (ok ? 'Zgłoszenie' : 'Usługa zgłosiła awarię') });
    return true;
  }

  private apply(m: UptimeMonitor, r: CheckResult): Heartbeat {
    const st = this.state(m.id);
    const now = this.now();
    let ok = r.ok;
    let msg = r.msg;
    if (m.upsideDown) {
      ok = !ok;
      msg = `${ok ? 'Odwrócony: ' : 'Odwrócony — działa: '}${msg}`;
    }
    let status: BeatStatus;
    if (ok) {
      status = 1;
      st.fails = 0;
    } else {
      st.fails++;
      status = st.status !== 0 && st.fails <= m.retries ? 2 : 0;
    }
    const prev = st.status;
    if (status !== prev && !(status === 2 && prev === 1)) st.since = now;
    if (st.since === null) st.since = now;
    st.status = status;
    st.lastCheck = now;
    st.msg = msg;
    st.ping = r.ping;
    if (r.cert !== undefined) st.cert = r.cert ?? null;
    this.db.sql.prepare('INSERT INTO uptime_beats (monitor, ts, status, ping, msg) VALUES (?, ?, ?, ?, ?)').run(m.id, now, status, r.ping, msg.slice(0, 300));

    if (m.notify) {
      const target = m.type === 'http' || m.type === 'keyword' || m.type === 'json' ? m.url : m.type === 'push' ? 'push' : `${m.hostname}${m.port ? `:${m.port}` : ''}`;
      if (status === 0 && prev !== 0) {
        st.lastNotify = now;
        this.deps.notify('critical', `🔴 ${m.name} — niedostępna`, `${m.name} (${target}) nie działa: ${msg}`);
      } else if (status === 1 && prev === 0) {
        const downSince = this.lastStatusChange(m.id, now);
        this.deps.notify('info', `🟢 ${m.name} — działa`, `${m.name} (${target}) znów działa${downSince ? ` po ${formatDuration(now - downSince)} przerwy` : ''}. ${msg}`);
      } else if (status === 0 && prev === 0 && m.resendMinutes > 0 && now - st.lastNotify >= m.resendMinutes * 60_000) {
        st.lastNotify = now;
        this.deps.notify('critical', `🔴 ${m.name} — nadal niedostępna`, `${m.name} nie działa od ${formatDuration(now - (st.since ?? now))}: ${msg}`);
      }
      const cert = st.cert;
      if (ok && cert && m.certExpiryDays > 0 && cert.daysLeft <= m.certExpiryDays) {
        const day = new Date(now).toISOString().slice(0, 10);
        if (st.certNotified !== day) {
          st.certNotified = day;
          this.deps.notify(
            cert.daysLeft <= 3 ? 'critical' : 'warning',
            `🔒 ${m.name} — certyfikat wygasa`,
            `Certyfikat ${cert.subject || m.url} wygasa ${cert.daysLeft <= 0 ? 'dziś' : `za ${cert.daysLeft} dni`} (${cert.validTo.slice(0, 10)}, wystawca ${cert.issuer || '?'}).`,
          );
        }
      }
    }
    return { ts: now, status, ping: r.ping, msg };
  }

  /** Początek ostatniego ciągu wyników „niedostępna” (do opisu długości przerwy). */
  private lastStatusChange(id: string, before: number): number | null {
    const up = this.db.sql.prepare('SELECT MAX(ts) AS t FROM uptime_beats WHERE monitor = ? AND status = 1 AND ts < ?').get(id, before) as { t: number | null };
    const firstBad = this.db.sql.prepare('SELECT MIN(ts) AS t FROM uptime_beats WHERE monitor = ? AND status != 1 AND ts > ? AND ts < ?').get(id, up.t ?? 0, before) as { t: number | null };
    return firstBad.t;
  }

  // --- statystyki ---

  beats(id: string, limit = BEATS_SHOWN): Heartbeat[] {
    const rows = this.db.sql.prepare('SELECT ts, status, ping, msg FROM uptime_beats WHERE monitor = ? ORDER BY ts DESC LIMIT ?').all(id, limit) as unknown as Heartbeat[];
    return rows.reverse().map((r) => ({ ts: r.ts, status: r.status, ping: r.ping, msg: r.msg }));
  }

  history(id: string, hours: number): Heartbeat[] {
    const from = this.now() - Math.min(24 * 365, Math.max(1, hours)) * 3600_000;
    const rows = this.db.sql.prepare('SELECT ts, status, ping, msg FROM uptime_beats WHERE monitor = ? AND ts >= ? ORDER BY ts').all(id, from) as unknown as Heartbeat[];
    // Do wykresu wystarczy ~500 punktów
    if (rows.length <= 500) return rows.map((r) => ({ ts: r.ts, status: r.status, ping: r.ping, msg: r.msg }));
    const step = Math.ceil(rows.length / 500);
    const out: Heartbeat[] = [];
    for (let i = 0; i < rows.length; i += step) {
      const chunk = rows.slice(i, i + step);
      const pings = chunk.map((c) => c.ping).filter((p): p is number => p !== null);
      const worst = chunk.reduce((w, c) => (c.status === 0 ? c : w), chunk[chunk.length - 1]);
      out.push({ ts: chunk[0].ts, status: worst.status, ping: pings.length ? Math.round((pings.reduce((a, b) => a + b, 0) / pings.length) * 10) / 10 : null, msg: worst.msg });
    }
    return out;
  }

  uptime(id: string, hours: number): number | null {
    const r = this.db.sql
      .prepare('SELECT COUNT(*) AS n, SUM(CASE WHEN status = 0 THEN 1 ELSE 0 END) AS down FROM uptime_beats WHERE monitor = ? AND ts >= ?')
      .get(id, this.now() - hours * 3600_000) as { n: number; down: number | null };
    return r.n ? Math.round((1 - (r.down ?? 0) / r.n) * 10000) / 100 : null;
  }

  private avgPing(id: string, hours: number): number | null {
    const r = this.db.sql.prepare('SELECT AVG(ping) AS p FROM uptime_beats WHERE monitor = ? AND status = 1 AND ping IS NOT NULL AND ts >= ?').get(id, this.now() - hours * 3600_000) as { p: number | null };
    return r.p === null ? null : Math.round(r.p * 10) / 10;
  }

  status(m: UptimeMonitor): MonitorStatus {
    const st = this.state(m.id);
    return {
      id: m.id,
      status: st.status,
      since: st.since,
      lastCheck: st.lastCheck,
      msg: st.msg,
      ping: st.ping,
      uptime24h: this.uptime(m.id, 24),
      uptime30d: this.uptime(m.id, 24 * 30),
      avgPing24h: this.avgPing(m.id, 24),
      cert: st.cert,
      beats: this.beats(m.id),
    };
  }

  overview(): UptimeOverview {
    const monitors = this.monitors();
    const s = this.settings();
    const last = this.speedResults(1)[0] ?? null;
    return {
      monitors,
      statuses: monitors.map((m) => this.status(m)),
      link: { ...this.link, enabled: s.linkEnabled },
      linkBeats: { gateway: this.beats(LINK_IDS.gateway), internet: this.beats(LINK_IDS.internet), dns: this.beats(LINK_IDS.dns) },
      linkUptime24h: this.uptime(LINK_IDS.internet, 24),
      outages: this.outages(20),
      speed: { last, running: this.speedRunning, next: s.speedtestEnabled ? (last ? last.ts + s.speedtestHours * 3600_000 : this.now()) : null },
      settings: s,
    };
  }

  linkHistory(hours: number): Record<'gateway' | 'internet' | 'dns', Heartbeat[]> {
    return { gateway: this.history(LINK_IDS.gateway, hours), internet: this.history(LINK_IDS.internet, hours), dns: this.history(LINK_IDS.dns, hours) };
  }

  outages(limit: number): LinkOutage[] {
    return (this.db.sql.prepare('SELECT id, start, end, state, reason FROM uptime_outages ORDER BY start DESC LIMIT ?').all(limit) as unknown as LinkOutage[]).map((o) => ({ ...o }));
  }

  // --- łącze internetowe ---

  private scheduleLink(ms: number): void {
    if (this.linkTimer) clearTimeout(this.linkTimer);
    this.linkTimer = setTimeout(() => void this.linkTick(), ms);
    this.linkTimer.unref?.();
  }

  private async linkTick(): Promise<void> {
    const s = this.settings();
    if (!this.started) return;
    if (s.linkEnabled) {
      try {
        await this.checkLink();
      } catch (err) {
        console.warn('[DOSTĘPNOŚĆ] Łącze:', err);
      }
    }
    if (this.started) this.scheduleLink(s.linkInterval * 1000);
  }

  async checkLink(): Promise<LinkStatus> {
    const s = this.settings();
    const ping = this.deps.ping ?? pingHost;
    const gwIp = (this.deps.gateway ?? defaultGateway)();
    const [gw, targets, dns, http] = await Promise.all([
      gwIp ? ping(gwIp, 2, 2) : Promise.resolve<CheckResult>({ ok: false, ping: null, msg: 'Brak bramy domyślnej' }),
      Promise.all(s.linkTargets.map((t) => ping(t, 2, 2))),
      (this.deps.dns ?? ((n: string) => dnsCheck(n, 'A', '', 3)))(s.linkDnsName),
      (this.deps.trace ?? (() => cfTrace(fetch, 5000)))()
        .then((t) => ({ ok: !!t.ip, ping: t.ms, msg: t.ip ? `IP ${t.ip}` : 'Brak odpowiedzi', ip: t.ip, colo: t.colo }))
        .catch((err: unknown) => ({ ok: false, ping: null, msg: err instanceof Error ? err.message : String(err), ip: null, colo: null })),
    ]);
    const now = this.now();
    const probe = (name: string, host: string, r: CheckResult): LinkProbe => ({ name, host, ok: r.ok, ping: r.ping, msg: r.msg });
    const targetProbes = s.linkTargets.map((t, i) => probe(t, t, targets[i]));
    const anyTarget = targets.some((t) => t.ok);
    const internetOk = anyTarget || http.ok;
    let state: LinkState = 'up';
    let reason = '';
    if (!internetOk) {
      state = 'down';
      reason = gw.ok ? 'Router działa, ale nie ma wyjścia do internetu' : `Brak połączenia z routerem${gwIp ? ` (${gwIp})` : ''}`;
    } else if (!dns.ok) {
      state = 'degraded';
      reason = `DNS nie działa (${dns.msg})`;
    } else if (!http.ok || targets.some((t) => !t.ok)) {
      state = 'degraded';
      const bad = [...targetProbes.filter((t) => !t.ok).map((t) => t.host), ...(http.ok ? [] : ['HTTPS'])];
      reason = `Część adresów nie odpowiada: ${bad.join(', ')}`;
    }

    const okPings = targets.filter((t) => t.ok && t.ping !== null).map((t) => t.ping!);
    const insert = this.db.sql.prepare('INSERT INTO uptime_beats (monitor, ts, status, ping, msg) VALUES (?, ?, ?, ?, ?)');
    insert.run(LINK_IDS.gateway, now, gw.ok ? 1 : 0, gw.ping, gwIp ? `${gwIp}: ${gw.msg}` : gw.msg);
    insert.run(LINK_IDS.internet, now, internetOk ? 1 : 0, okPings.length ? Math.round((okPings.reduce((a, b) => a + b, 0) / okPings.length) * 10) / 10 : null, internetOk ? (reason || 'OK') : reason);
    insert.run(LINK_IDS.dns, now, dns.ok ? 1 : 0, dns.ping, dns.msg.slice(0, 300));

    this.link = {
      ...this.link,
      enabled: s.linkEnabled,
      checkedAt: now,
      gateway: gwIp ? probe('Router', gwIp, gw) : null,
      targets: targetProbes,
      dns: probe('DNS', s.linkDnsName, dns),
      http: probe('HTTPS (Cloudflare)', '1.1.1.1', http),
      colo: http.colo ?? this.link.colo,
    };
    this.applyLinkState(state, reason, now, s);

    if (http.ip && http.ip !== this.link.publicIp) {
      const prev = this.link.publicIp;
      this.link.publicIp = http.ip;
      this.db.setSetting(LINK_KEY, { publicIp: http.ip });
      if (prev && s.notifyIpChange) this.deps.notify('warning', '🌐 Zmiana publicznego IP', `Publiczny adres IP zmienił się: ${prev} → ${http.ip}.`);
    }
    return this.link;
  }

  /** Zmiana stanu łącza dopiero po dwóch złych wynikach z rzędu (bez fałszywych alarmów); powrót od razu. */
  private applyLinkState(state: LinkState, reason: string, now: number, s: UptimeSettings): void {
    if (state === 'up') {
      this.linkBad = null;
      if (this.link.state !== 'up') {
        const was = this.link.state;
        const since = this.link.since;
        this.link.state = 'up';
        this.link.since = now;
        this.link.reason = '';
        if (this.openOutage !== null) {
          this.db.sql.prepare('UPDATE uptime_outages SET end = ? WHERE id = ?').run(now, this.openOutage);
          this.openOutage = null;
          if (s.notifyLink && since) {
            const from = new Date(since).toLocaleTimeString('pl-PL', { timeZone: 'Europe/Warsaw', hour: '2-digit', minute: '2-digit' });
            const to = new Date(now).toLocaleTimeString('pl-PL', { timeZone: 'Europe/Warsaw', hour: '2-digit', minute: '2-digit' });
            this.deps.notify(
              'info',
              was === 'down' ? '🟢 Internet wrócił' : '🟢 Łącze działa poprawnie',
              `${was === 'down' ? 'Przerwa w dostępie do internetu' : 'Problemy z łączem'} trwały ${formatDuration(now - since)} (${from}–${to}).`,
            );
          }
        }
      }
      return;
    }
    if (this.linkBad && this.linkBad.state === state) this.linkBad.count++;
    else this.linkBad = { state, reason, count: 1, first: this.linkBad?.first ?? now };
    this.linkBad.reason = reason;
    if (this.linkBad.count < 2 || this.link.state === state) {
      if (this.link.state === state) this.link.reason = reason;
      return;
    }
    // Przejście „problemy” ↔ „brak internetu” zamyka poprzedni wpis i otwiera nowy od teraz
    const wasBad = this.link.state === 'down' || this.link.state === 'degraded';
    const start = wasBad ? now : this.linkBad.first;
    if (this.openOutage !== null) this.db.sql.prepare('UPDATE uptime_outages SET end = ? WHERE id = ?').run(now, this.openOutage);
    this.openOutage = Number(this.db.sql.prepare('INSERT INTO uptime_outages (start, end, state, reason) VALUES (?, NULL, ?, ?)').run(start, state, reason).lastInsertRowid);
    this.link.state = state;
    if (!wasBad) this.link.since = start;
    this.link.reason = reason;
    if (s.notifyLink) {
      if (state === 'down') this.deps.notify('critical', '🔴 Brak internetu', `${reason}. E-mail i Telegram mogą dotrzeć dopiero po powrocie łącza.`);
      else this.deps.notify('warning', '🟠 Problemy z łączem', reason);
    }
  }

  // --- pomiar prędkości ---

  speedResults(limit: number, days?: number): SpeedResult[] {
    const rows = (days
      ? this.db.sql.prepare('SELECT * FROM uptime_speed WHERE ts >= ? ORDER BY ts DESC LIMIT ?').all(this.now() - days * 86400_000, limit)
      : this.db.sql.prepare('SELECT * FROM uptime_speed ORDER BY ts DESC LIMIT ?').all(limit)) as unknown as (Omit<SpeedResult, 'manual'> & { manual: number })[];
    return rows.map((r) => ({ id: r.id, ts: r.ts, download: r.download, upload: r.upload, ping: r.ping, jitter: r.jitter, server: r.server, ip: r.ip, error: r.error, manual: r.manual === 1 }));
  }

  get speedtestRunning(): boolean {
    return this.speedRunning;
  }

  private async maybeSpeedtest(): Promise<void> {
    const s = this.settings();
    if (!s.speedtestEnabled || this.speedRunning) return;
    if (this.link.state === 'down') return;
    const last = this.speedResults(1)[0];
    if (last && this.now() - last.ts < s.speedtestHours * 3600_000) return;
    await this.speedtest(false).catch(() => undefined);
  }

  async speedtest(manual: boolean): Promise<SpeedResult> {
    if (this.speedRunning) throw new UptimeError('Pomiar już trwa.');
    this.speedRunning = true;
    const ts = this.now();
    try {
      let res: SpeedMeasurement | null = null;
      let error: string | null = null;
      try {
        res = await (this.deps.speedtest ?? (() => runSpeedtest()))();
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      const info = this.db.sql
        .prepare('INSERT INTO uptime_speed (ts, download, upload, ping, jitter, server, ip, error, manual) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(ts, res?.download ?? null, res?.upload ?? null, res?.ping ?? null, res?.jitter ?? null, res?.server ?? '', res?.ip ?? null, error, manual ? 1 : 0);
      const s = this.settings();
      if (res && s.notifySpeed) {
        const low: string[] = [];
        if (s.minDownload > 0 && res.download < s.minDownload) low.push(`pobieranie ${res.download} Mb/s (próg ${s.minDownload})`);
        if (s.minUpload > 0 && res.upload < s.minUpload) low.push(`wysyłanie ${res.upload} Mb/s (próg ${s.minUpload})`);
        if (low.length) this.deps.notify('warning', '🐢 Wolny internet', `Pomiar prędkości: ${low.join(', ')}. Ping ${res.ping} ms.`);
      }
      return this.speedResults(1).find((r) => r.id === Number(info.lastInsertRowid))!;
    } finally {
      this.speedRunning = false;
    }
  }
}
