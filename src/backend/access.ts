import { canUse, deviceAllowed, type AccessSection, type AccountAccess } from '../app/models/access.models';
import type { Device } from '../app/models/telemetry.models';

/**
 * Konto ograniczone do pomieszczeń: serwer przepuszcza tylko zapytania z listy poniżej.
 * Wszystko spoza listy (ustawienia, automatyzacje, kopie zapasowe, konfiguracja kamer…) dostaje 403,
 * więc nowe funkcje panelu są dla takiego konta domyślnie zamknięte.
 */

type Rule = { method: 'GET' | 'POST' | 'DELETE' | 'PUT'; path: RegExp; section?: AccessSection; device?: true };

const ID = '[^/]+';
const re = (s: string) => new RegExp(`^${s}$`);

const RULES: Rule[] = [
  // Własne konto
  { method: 'GET', path: re('/api/auth/me') },
  { method: 'POST', path: re('/api/auth/logout') },
  { method: 'POST', path: re('/api/auth/password') },
  { method: 'GET', path: re('/api/auth/sessions') },
  { method: 'DELETE', path: re(`/api/auth/sessions/${ID}`) },
  { method: 'GET', path: re('/api/auth/tokens') },
  { method: 'POST', path: re('/api/auth/tokens') },
  { method: 'DELETE', path: re(`/api/auth/tokens/${ID}`) },
  // Stan panelu (bez szczegółów urządzeń)
  { method: 'GET', path: re('/api/health') },
  { method: 'GET', path: re('/api/net/lan-ips') },
  // Aplikacja mobilna: sprawdzenie wersji i pobranie APK (plik jawnie nietajny) — dla każdego domownika
  { method: 'GET', path: re('/api/app/latest') },
  { method: 'GET', path: re('/api/app/download') },
  { method: 'GET', path: re('/api/system/version') },
  { method: 'GET', path: re('/api/system/status') },
  { method: 'GET', path: re('/api/mqtt/status') },
  { method: 'GET', path: re('/api/events') },
  { method: 'GET', path: re('/api/notifications') },
  { method: 'POST', path: re(`/api/notifications/${ID}/acknowledge`) },
  // Komunikator rodzinny: wątki i wiadomości (grupa „wszyscy" + czaty 1:1) — dla każdego domownika.
  { method: 'GET', path: re('/api/chat/threads') },
  { method: 'GET', path: re('/api/chat/messages') },
  { method: 'POST', path: re('/api/chat/send') },
  { method: 'POST', path: re('/api/chat/read') },
  { method: 'GET', path: re('/api/chat/usage') },
  { method: 'POST', path: re('/api/chat/upload') },
  { method: 'GET', path: re(`/api/chat/media/${ID}`) },
  // Asystent AI: własna rozmowa; dane filtruje HouseTools według pomieszczeń i działów konta
  { method: 'GET', path: re('/api/assistant') },
  { method: 'POST', path: re('/api/assistant/ask') },
  { method: 'DELETE', path: re('/api/assistant') },
  // Własny układ Pulpitu
  { method: 'GET', path: re('/api/dashboard/layout') },
  { method: 'PUT', path: re('/api/dashboard/layout') },
  // Sterowanie głosem: polecenia działają tylko na pomieszczenia/sekcje, do których konto ma dostęp
  // (filtr w VoiceService). Edycja pomieszczeń i konfiguracja nasłuchu kamer zostają adminowi.
  { method: 'GET', path: re('/api/voice') },
  { method: 'POST', path: re('/api/voice/warmup') },
  { method: 'POST', path: re('/api/voice/listen') },
  { method: 'POST', path: re('/api/voice/command') },
  { method: 'POST', path: re('/api/voice/log') },
  // Urządzenia z przypisanych pomieszczeń (lista filtrowana w trasie)
  { method: 'GET', path: re('/api/devices') },
  { method: 'GET', path: re('/api/rooms') },
  // Plan domu (rysunek pomieszczeń) — tylko odczyt; zmiany admina propagują się na wszystkie konta.
  // Urządzenia/kamery na planie są i tak filtrowane per dostęp (lista z /api/devices, /api/cctv).
  { method: 'GET', path: re('/api/floorplan') },
  { method: 'GET', path: re(`/api/devices/(${ID})`), device: true },
  { method: 'GET', path: re(`/api/devices/(${ID})/history`), device: true },
  { method: 'GET', path: re(`/api/devices/(${ID})/daily-energy`), device: true },
  { method: 'GET', path: re(`/api/devices/(${ID})/vacuum-runs`), device: true },
  { method: 'POST', path: re(`/api/devices/(${ID})/set`), device: true },
  { method: 'POST', path: re(`/api/devices/(${ID})/refresh`), device: true },
  // Kamery: oglądanie i obracanie, bez konfiguracji
  { method: 'GET', path: re('/api/cctv'), section: 'cctv' },
  { method: 'GET', path: re('/api/cctv/(snapshots|motion-snapshots|recordings)'), section: 'cctv' },
  { method: 'GET', path: re(`/api/cctv/snapshots/${ID}`), section: 'cctv' },
  { method: 'GET', path: re(`/api/cctv/cameras/${ID}/(snapshot|motion-snapshot|person-snapshot|ptz/state|recordings)`), section: 'cctv' },
  { method: 'GET', path: re(`/api/cctv/cameras/${ID}/recordings/${ID}`), section: 'cctv' },
  { method: 'POST', path: re(`/api/cctv/cameras/${ID}/ptz`), section: 'cctv' },
  // Alarm: uzbrajanie, rozbrajanie, wyciszenie (bez ustawień i PIN-u)
  { method: 'GET', path: re('/api/alarm/(status|arm)'), section: 'alarm' },
  { method: 'POST', path: re('/api/alarm/(arm|silence)'), section: 'alarm' },
  // Ogrzewanie: tylko ODCZYT (podgląd nastawy/pieca). Zmiana (control, konfiguracja, głowice)
  // wyłącznie dla admina — nastawę wybiera admin, pozostali ją tylko widzą.
  { method: 'GET', path: re('/api/heating'), section: 'heating' },
  { method: 'GET', path: re(`/api/heating/${ID}/(stats|target-history)`), section: 'heating' },
  { method: 'GET', path: re('/api/heating/fireplace'), section: 'heating' },
  { method: 'GET', path: re('/api/home-temperature'), section: 'heating' },
  // Energia (falownik): tylko odczyt
  { method: 'GET', path: re('/api/inverter(/history|/daily)?'), section: 'energy' },
  // Pogoda: tylko odczyt
  { method: 'GET', path: /^\/api\/weather\/[^]*$/, section: 'weather' },
  { method: 'GET', path: re('/api/storm(/map)?'), section: 'weather' },
  { method: 'GET', path: re('/api/weather-alerts(/powiaty)?'), section: 'weather' },
  { method: 'GET', path: re('/api/home-temperature'), section: 'weather' },
];

/**
 * Czy konto ograniczone widzi/steruje urządzeniem: musi być z przypisanego pomieszczenia
 * ORAZ nie być głowicą/termostatem (kategoria 'climate') — te są wyłącznie dla admina
 * (ustawianie i podgląd termostatów schowane przed kontami nieadministracyjnymi).
 * Pełny dostęp (admin, access = null) widzi wszystko.
 */
export function restrictedSeesDevice(
  access: AccountAccess | null | undefined,
  d: Pick<Device, 'room' | 'category'> | null | undefined,
): boolean {
  if (!access) return true;
  return deviceAllowed(access, d) && d?.category !== 'climate';
}

/**
 * Czy konto ograniczone może wykonać to zapytanie. `deviceRoom` zwraca urządzenie po identyfikatorze
 * (pomieszczenie bierzemy zawsze aktualne — przeniesienie urządzenia od razu zmienia dostęp).
 */
export function restrictedAllows(
  access: AccountAccess,
  method: string,
  path: string,
  device: (id: string) => Pick<Device, 'room' | 'category'> | null | undefined,
): boolean {
  const m = method === 'HEAD' ? 'GET' : method;
  for (const r of RULES) {
    if (r.method !== m) continue;
    const hit = r.path.exec(path);
    if (!hit) continue;
    if (r.section && !canUse(access, r.section)) continue;
    if (r.device) {
      let id: string;
      try {
        id = decodeURIComponent(hit[1]);
      } catch {
        return false;
      }
      if (!restrictedSeesDevice(access, device(id))) return false;
    }
    return true;
  }
  return false;
}

/**
 * Filtr zdarzeń na żywo (WebSocket/SSE) dla konta ograniczonego: zwraca zdarzenie do wysłania
 * (czasem okrojone) albo null. Nieznane typy zdarzeń nie wychodzą.
 */
export function filterEvent(
  access: AccountAccess,
  event: Record<string, unknown>,
  device: (id: string) => Pick<Device, 'room' | 'category'> | null | undefined,
): Record<string, unknown> | null {
  const byId = (id: unknown) => typeof id === 'string' && restrictedSeesDevice(access, device(id));
  switch (event['type']) {
    case 'system_hello':
    case 'pong':
    case 'data_reset':
    case 'mqtt_status':
      return event;
    case 'telemetry':
    case 'device_action':
    case 'battery_alert':
    case 'device_alarm':
      return byId(event['device_ieee']) ? event : null;
    case 'device_deleted':
    case 'device_permanently_deleted':
    case 'device_renamed':
      return byId(event['ieee_address']) || byId(event['device_ieee']) ? event : null;
    case 'device_updated': {
      const d = event['device'] as Pick<Device, 'room' | 'category'> | undefined;
      return restrictedSeesDevice(access, d) ? event : null;
    }
    case 'devices_updated': {
      const list = Array.isArray(event['devices']) ? (event['devices'] as Pick<Device, 'room' | 'category'>[]) : [];
      return { ...event, devices: list.filter((d) => restrictedSeesDevice(access, d)) };
    }
    case 'arm_state':
    case 'alarm_status':
    case 'alarm_photo':
      return canUse(access, 'alarm') ? event : null;
    case 'motion_snapshot':
      return canUse(access, 'cctv') ? event : null;
    default:
      return null;
  }
}
