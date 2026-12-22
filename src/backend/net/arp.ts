import { readFile } from 'node:fs/promises';

/**
 * Tablica ARP jądra (adres IP → MAC) i normalizacja adresu MAC.
 * Używane przy odnajdywaniu urządzeń pod nowym adresem po zaniku prądu / restarcie sieci,
 * gdy router przydzieli z DHCP inny adres (kamery po MAC, zapis MAC urządzeń Wi-Fi).
 */

export const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;

/**
 * Czy tekst jest poprawnym adresem IPv4 (cztery oktety 0–255, bez zer wiodących ani spacji).
 * Używane do walidacji ręcznie wpisanego adresu urządzenia Wi-Fi — literówka nie może cicho
 * zepsuć połączenia.
 */
export function isValidIpv4(v: unknown): boolean {
  const s = String(v ?? '').trim();
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return false;
  return m.slice(1).every((o) => {
    if (o.length > 1 && o[0] === '0') return false; // bez zer wiodących (np. 010)
    const n = Number(o);
    return n >= 0 && n <= 255;
  });
}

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
  const m = String(v ?? '')
    .trim()
    .toLowerCase()
    .replace(/-/g, ':');
  return MAC_RE.test(m) ? m : undefined;
}

/** MAC spod danego adresu IP z tablicy ARP (adres musiał być niedawno odpytany). */
export async function macForIp(ip: string | undefined, arp: () => Promise<Map<string, string>> = () => readArp()): Promise<string | undefined> {
  if (!ip) return undefined;
  return (await arp()).get(ip.split(':')[0]);
}
