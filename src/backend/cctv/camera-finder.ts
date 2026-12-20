import { readFile } from 'node:fs/promises';
import { candidateHosts, scanPort } from '../inverter/service';

/**
 * Kamera pod nowym adresem (np. router po zaniku prądu dał inny adres z DHCP).
 * Panel zapamiętuje adres MAC kamery, gdy ta działa. Gdy przestaje odpowiadać, przeszukuje
 * podsieć /24 (port RTSP) i porównuje adresy MAC z tablicy ARP — ta sama kamera = ten sam MAC.
 * mDNS się do tego nie nadaje: kamery Sonoff ogłaszają tylko typ usługi, bez nazwy i adresu.
 */

export interface FinderCamera {
  id: string;
  name: string;
  host: string;
  port: number;
  mac?: string;
  /** false = użytkownik wyłączył szukanie dla tej kamery. */
  find: boolean;
}

export interface CameraFinderDeps {
  cameras: () => FinderCamera[];
  /** Zapamiętaj MAC kamery. */
  setMac: (id: string, mac: string) => void;
  /** Kamera znaleziona pod nowym adresem: przepisz adres (strumienie, monitory, powiadomienie). */
  relocate: (id: string, oldHost: string, newHost: string) => void;
  /** Tablica ARP: adres IP → MAC (tylko kompletne wpisy). */
  arp?: () => Promise<Map<string, string>>;
  reachable?: (host: string, port: number) => Promise<boolean>;
  scan?: (hosts: string[], port: number) => Promise<string[]>;
  candidates?: (lastHost: string) => string[];
  now?: () => number;
}

const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
/** Tyle kolejnych nieudanych sprawdzeń (co minutę), zanim zaczniemy szukać. */
const FAILS_BEFORE_SCAN = 2;
/** Najwyżej jedno przeszukanie sieci na kamerę w tym czasie. */
const SCAN_COOLDOWN_MS = 10 * 60_000;

export async function readArp(path = '/proc/net/arp'): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const text = await readFile(path, 'utf8').catch(() => '');
  for (const line of text.split('\n').slice(1)) {
    const [ip, , flags, mac] = line.trim().split(/\s+/);
    // 0x2 = wpis kompletny; 00:00:… = brak odpowiedzi. Flaga ma zapis „0x2”, więc Number, nie parseInt(…,16)
    if (ip && mac && (Number(flags) & 0x2) && MAC_RE.test(mac.toLowerCase()) && mac !== '00:00:00:00:00:00') out.set(ip, mac.toLowerCase());
  }
  return out;
}

export function normalizeMac(v: unknown): string | undefined {
  const m = String(v ?? '').trim().toLowerCase().replace(/-/g, ':');
  return MAC_RE.test(m) ? m : undefined;
}

export class CameraFinder {
  private readonly fails = new Map<string, number>();
  private readonly lastScan = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private readonly arp: () => Promise<Map<string, string>>;
  private readonly reachable: (host: string, port: number) => Promise<boolean>;
  private readonly scan: (hosts: string[], port: number) => Promise<string[]>;
  private readonly candidates: (lastHost: string) => string[];
  private readonly now: () => number;

  constructor(private readonly deps: CameraFinderDeps) {
    this.arp = deps.arp ?? (() => readArp());
    this.scan = deps.scan ?? ((hosts, port) => scanPort(hosts, port));
    this.reachable = deps.reachable ?? (async (host, port) => (await scanPort([host], port, 1500)).length > 0);
    this.candidates = deps.candidates ?? candidateHosts;
    this.now = deps.now ?? Date.now;
  }

  start(intervalMs = 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick().catch((err: unknown) => console.warn('[CCTV] Szukanie kamer:', err)), intervalMs);
    this.timer.unref?.();
    setTimeout(() => void this.tick().catch(() => undefined), 20_000).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Jedno sprawdzenie wszystkich kamer (publiczne dla testów). */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const cam of this.deps.cameras()) {
        if (!/^\d+\.\d+\.\d+\.\d+$/.test(cam.host)) continue; // nazwa hosta — DNS sam ją rozwiąże
        if (await this.reachable(cam.host, cam.port)) {
          this.fails.delete(cam.id);
          const mac = (await this.arp()).get(cam.host);
          if (mac && mac !== cam.mac) this.deps.setMac(cam.id, mac);
          continue;
        }
        const n = (this.fails.get(cam.id) ?? 0) + 1;
        this.fails.set(cam.id, n);
        if (!cam.find || !cam.mac || n < FAILS_BEFORE_SCAN) continue;
        if (this.now() - (this.lastScan.get(cam.id) ?? -Infinity) < SCAN_COOLDOWN_MS) continue;
        await this.find(cam);
      }
    } finally {
      this.busy = false;
    }
  }

  /** Szuka kamery po MAC; zwraca nowy adres albo null. */
  async find(cam: FinderCamera): Promise<string | null> {
    this.lastScan.set(cam.id, this.now());
    if (!cam.mac) return null;
    const hosts = this.candidates(cam.host).filter((h) => h !== cam.host);
    // Najpierw tablica ARP (bez skanowania), potem port RTSP w podsieci — skan odświeża ARP
    let found = [...(await this.arp())].find(([ip, mac]) => mac === cam.mac && ip !== cam.host)?.[0];
    if (!found) {
      const open = await this.scan(hosts, cam.port);
      const arp = await this.arp();
      found = open.find((h) => arp.get(h) === cam.mac);
    }
    if (!found || !(await this.reachable(found, cam.port))) {
      console.warn(`[CCTV] Kamera „${cam.name}” nie odpowiada pod ${cam.host} i nie ma jej pod innym adresem w sieci.`);
      return null;
    }
    this.fails.delete(cam.id);
    this.deps.relocate(cam.id, cam.host, found);
    return found;
  }
}
