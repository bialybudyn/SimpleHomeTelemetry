/** Dostępność usług w sieci (na wzór Uptime Kuma): monitory, łącze internetowe, pomiar prędkości. */

export type MonitorType = 'http' | 'keyword' | 'json' | 'tcp' | 'ping' | 'dns' | 'push' | 'snmp';
export type SnmpOperator = 'present' | 'eq' | 'ne' | 'contains' | 'gt' | 'gte' | 'lt' | 'lte';
export type DnsRecordType = 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT' | 'NS';
export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT';

export const MONITOR_TYPES: { value: MonitorType; label: string; hint: string }[] = [
  { value: 'http', label: 'HTTP(s)', hint: 'Strona lub API odpowiada oczekiwanym kodem HTTP. Przy https sprawdza też ważność certyfikatu.' },
  { value: 'keyword', label: 'HTTP(s) — słowo kluczowe', hint: 'Odpowiedź zawiera (albo nie zawiera) podany tekst.' },
  { value: 'json', label: 'HTTP(s) — zapytanie JSON', hint: 'Wartość pola w odpowiedzi JSON równa się oczekiwanej, np. status = ok.' },
  { value: 'tcp', label: 'Port TCP', hint: 'Na hoście da się otworzyć połączenie na wskazanym porcie.' },
  { value: 'ping', label: 'Ping', hint: 'Host odpowiada na ping (ICMP).' },
  { value: 'dns', label: 'DNS', hint: 'Nazwa rozwiązuje się na rekordy danego typu (opcjonalnie przez wybrany serwer DNS).' },
  { value: 'push', label: 'Push (pasywny)', hint: 'Usługa sama zgłasza się na adres panelu. Brak zgłoszenia w odstępie = awaria.' },
  { value: 'snmp', label: 'SNMP', hint: 'Odczyt wartości OID z urządzenia (v1/v2c). Community string można zostawić pusty — panel sam dobierze z listy popularnych.' },
];

export const SNMP_OPERATORS: { value: SnmpOperator; label: string }[] = [
  { value: 'present', label: 'tylko odczyt (bez warunku)' },
  { value: 'eq', label: 'równa się' },
  { value: 'ne', label: 'różna od' },
  { value: 'contains', label: 'zawiera tekst' },
  { value: 'gt', label: 'większa niż' },
  { value: 'gte', label: 'większa lub równa' },
  { value: 'lt', label: 'mniejsza niż' },
  { value: 'lte', label: 'mniejsza lub równa' },
];

export const DNS_TYPES: DnsRecordType[] = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS'];
export const HTTP_METHODS: HttpMethod[] = ['GET', 'HEAD', 'POST', 'PUT'];

export interface UptimeMonitor {
  id: string;
  name: string;
  type: MonitorType;
  enabled: boolean;
  /** HTTP / słowo kluczowe / JSON */
  url: string;
  method: HttpMethod;
  /** Nagłówki jako JSON, np. {"Authorization":"Bearer …"} */
  headers: string;
  body: string;
  keyword: string;
  invertKeyword: boolean;
  /** Ścieżka w JSON, np. data.status albo items[0].name */
  jsonPath: string;
  expectedValue: string;
  /** Kody uznawane za poprawne, np. "200-299" albo "200-299,301" */
  acceptedStatus: string;
  maxRedirects: number;
  ignoreTls: boolean;
  /** Powiadom, gdy certyfikat wygasa za tyle dni lub mniej (0 = nie sprawdzaj) */
  certExpiryDays: number;
  /** Ping / TCP / DNS */
  hostname: string;
  port: number | null;
  dnsType: DnsRecordType;
  /** Pusty = resolver systemowy */
  dnsServer: string;
  /** Push: token w adresie /api/uptime/push/<token> */
  pushToken: string;
  /** SNMP: wersja protokołu. */
  snmpVersion: '1' | '2c';
  /** SNMP: community string. Pusty = panel dobiera z listy popularnych i zapamiętuje dobrany. */
  community: string;
  /** SNMP: odczytywany OID, np. 1.3.6.1.2.1.1.3.0 (sysUpTime). */
  snmpOid: string;
  /** SNMP: warunek poprawności na odczytanej wartości (porównanie z expectedValue). */
  snmpOperator: SnmpOperator;
  /** Dodatkowy odczyt SNMP dołączony do monitora innego typu (ping/HTTP/TCP). */
  snmpRead: boolean;
  /** SNMP (dodatkowy odczyt): port; 161 domyślnie. Osobny od `port`, którego używa TCP. */
  snmpPort: number;
  /** SNMP (dodatkowy odczyt): wartość do porównania. Osobna od `expectedValue`, którego używa JSON/HTTP. */
  snmpExpected: string;
  /** Co ile sekund sprawdzać */
  interval: number;
  /** Ile nieudanych prób z rzędu przed uznaniem za niedostępną (0 = od razu) */
  retries: number;
  /** Odstęp ponownych prób (s) */
  retryInterval: number;
  /** Limit czasu jednego sprawdzenia (s) */
  timeout: number;
  /** Odwrócony wynik: działa = awaria (np. „ten port ma być zamknięty”) */
  upsideDown: boolean;
  /** E-mail / Telegram / push przy awarii i powrocie */
  notify: boolean;
  /** Przypomnienie o trwającej awarii co tyle minut (0 = bez przypomnień) */
  resendMinutes: number;
  /** Opis / grupa na liście */
  description: string;
}

/** 0 = niedostępna, 1 = działa, 2 = oczekuje (nieudane sprawdzenie, trwają ponowne próby) */
export type BeatStatus = 0 | 1 | 2;

export interface Heartbeat {
  ts: number;
  status: BeatStatus;
  /** Czas odpowiedzi w ms */
  ping: number | null;
  msg: string;
}

export interface CertInfo {
  validTo: string;
  daysLeft: number;
  issuer: string;
  subject: string;
}

export interface MonitorStatus {
  id: string;
  status: BeatStatus | null;
  /** Od kiedy trwa obecny stan (ms) */
  since: number | null;
  lastCheck: number | null;
  msg: string;
  ping: number | null;
  uptime24h: number | null;
  uptime30d: number | null;
  avgPing24h: number | null;
  cert: CertInfo | null;
  /** Ostatnie wyniki, od najstarszego */
  beats: Heartbeat[];
}

export interface SpeedResult {
  id: number;
  ts: number;
  /** Mb/s */
  download: number | null;
  upload: number | null;
  /** ms */
  ping: number | null;
  jitter: number | null;
  server: string;
  ip: string | null;
  error: string | null;
  /** Ręczny pomiar z panelu */
  manual: boolean;
}

export type LinkState = 'up' | 'degraded' | 'down';

export interface LinkProbe {
  name: string;
  host: string;
  ok: boolean;
  ping: number | null;
  msg: string;
}

export interface LinkStatus {
  enabled: boolean;
  checkedAt: number | null;
  state: LinkState | null;
  since: number | null;
  reason: string;
  gateway: LinkProbe | null;
  targets: LinkProbe[];
  dns: LinkProbe | null;
  http: LinkProbe | null;
  publicIp: string | null;
  colo: string | null;
}

export interface LinkOutage {
  id: number;
  start: number;
  end: number | null;
  state: LinkState;
  reason: string;
}

export interface UptimeSettings {
  speedtestEnabled: boolean;
  /** Co ile godzin automatyczny pomiar prędkości */
  speedtestHours: number;
  /** Powiadom, gdy pobieranie / wysyłanie spadnie poniżej (Mb/s, 0 = bez progu) */
  minDownload: number;
  minUpload: number;
  notifySpeed: boolean;
  linkEnabled: boolean;
  /** Co ile sekund sprawdzać łącze */
  linkInterval: number;
  /** Adresy w internecie do pingowania */
  linkTargets: string[];
  /** Nazwa do sprawdzenia DNS */
  linkDnsName: string;
  notifyLink: boolean;
  notifyIpChange: boolean;
  /** Ile dni trzymać historię sprawdzeń */
  retentionDays: number;
}

export const DEFAULT_UPTIME_SETTINGS: UptimeSettings = {
  speedtestEnabled: true,
  speedtestHours: 6,
  minDownload: 0,
  minUpload: 0,
  notifySpeed: true,
  linkEnabled: true,
  linkInterval: 60,
  linkTargets: ['1.1.1.1', '8.8.8.8'],
  linkDnsName: 'www.google.com',
  notifyLink: true,
  notifyIpChange: true,
  retentionDays: 30,
};

export interface UptimeOverview {
  monitors: UptimeMonitor[];
  statuses: MonitorStatus[];
  link: LinkStatus;
  linkBeats: Record<'gateway' | 'internet' | 'dns', Heartbeat[]>;
  linkUptime24h: number | null;
  outages: LinkOutage[];
  speed: { last: SpeedResult | null; running: boolean; next: number | null };
  settings: UptimeSettings;
}

export function newMonitor(type: MonitorType = 'http'): UptimeMonitor {
  return {
    id: '',
    name: '',
    type,
    enabled: true,
    url: 'https://',
    method: 'GET',
    headers: '',
    body: '',
    keyword: '',
    invertKeyword: false,
    jsonPath: '',
    expectedValue: '',
    acceptedStatus: '200-299',
    maxRedirects: 10,
    ignoreTls: false,
    certExpiryDays: 14,
    hostname: '',
    port: null,
    dnsType: 'A',
    dnsServer: '',
    pushToken: '',
    snmpVersion: '2c',
    community: '',
    snmpOid: '1.3.6.1.2.1.1.3.0',
    snmpOperator: 'present',
    snmpRead: false,
    snmpPort: 161,
    snmpExpected: '',
    interval: 60,
    retries: 1,
    retryInterval: 30,
    timeout: 10,
    upsideDown: false,
    notify: true,
    resendMinutes: 0,
    description: '',
  };
}

/** Czy kod HTTP mieści się w liście typu "200-299,301,404". */
export function statusAccepted(code: number, spec: string): boolean {
  const parts = (spec || '200-299').split(',').map((s) => s.trim()).filter(Boolean);
  for (const p of parts) {
    const m = /^(\d{3})\s*-\s*(\d{3})$/.exec(p);
    if (m && code >= Number(m[1]) && code <= Number(m[2])) return true;
    if (/^\d{3}$/.test(p) && Number(p) === code) return true;
  }
  return false;
}

/** Wartość z JSON po ścieżce „a.b[0].c” (bez wyrażeń — wystarcza do typowych API zdrowia). */
export function jsonPick(data: unknown, path: string): unknown {
  const tokens = path
    .trim()
    .replace(/^\$\.?/, '')
    .split(/\.|\[(\d+)\]/)
    .filter((t) => t !== undefined && t !== '');
  let cur: unknown = data;
  for (const t of tokens) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(t)) cur = cur[Number(t)];
    else if (typeof cur === 'object') cur = (cur as Record<string, unknown>)[t];
    else return undefined;
  }
  return cur;
}

/** Bezpieczna nazwa hosta do pinga / DNS / TCP (bez spacji i bez myślnika na początku). */
export function validHost(h: string): boolean {
  return /^[A-Za-z0-9_.:%\-\[\]]{1,253}$/.test(h) && !h.startsWith('-');
}

/** Liczba popularnych community stringów, które panel sprawdza przy pustym polu (do podpowiedzi w UI). */
export const SNMP_COMMUNITY_COUNT = 50;

/** Popularne OID-y do podpowiedzi w edytorze monitora SNMP. */
export const COMMON_OID_HINTS: { oid: string; label: string }[] = [
  { oid: '1.3.6.1.2.1.1.3.0', label: 'Czas działania' },
  { oid: '1.3.6.1.2.1.1.1.0', label: 'Opis systemu' },
  { oid: '1.3.6.1.2.1.1.5.0', label: 'Nazwa urządzenia' },
  { oid: '1.3.6.1.4.1.318.1.1.1.2.2.1.0', label: 'Bateria UPS APC (%)' },
];
