import * as dgram from 'node:dgram';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import type { TvBrand } from '../../../app/models/telemetry.models';
import { PhilipsClient } from './philips';

/**
 * Wyszukiwanie telewizorów w sieci domowej. Multicast (SSDP/mDNS) nie zawsze dociera do serwera
 * (np. kontener na Proxmoksie), więc sprawdzamy porty API telewizorów w podsieciach /24 serwera,
 * a potem pytamy każdy trafiony adres bezpośrednio (unicast).
 */

export interface DiscoveredTv {
  ip: string;
  brand: TvBrand;
  /** LG: 'ws' | 'wss', Philips: '6' | '5' | '1' */
  api: string;
  name: string;
  model?: string;
  mac?: string;
  /** Philips API 6 i LG wymagają parowania; starsze Philips (1/5) nie. */
  needs_pairing: boolean;
}

const TV_PORTS = [3000, 3001, 1925, 1926, 6466, 6467];

export function tcpOpen(ip: string, port: number, timeoutMs = 600): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host: ip, port });
    const done = (ok: boolean) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/** Podsieci /24 (i węższe) interfejsów serwera — tylko adresy prywatne. */
export function localSubnets(): string[] {
  const out = new Set<string>();
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const prefix = Number(a.cidr?.split('/')[1] ?? 0);
      if (prefix < 24) continue;
      if (!/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) continue;
      out.add(a.address.split('.').slice(0, 3).join('.'));
    }
  }
  return [...out];
}

/** Adres MAC z tablicy ARP jądra (po wcześniejszym połączeniu z urządzeniem). */
export function macFor(ip: string): string | undefined {
  try {
    for (const line of fs.readFileSync('/proc/net/arp', 'utf8').split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols[0] === ip && cols[3] && cols[3] !== '00:00:00:00:00:00') return cols[3].toLowerCase();
    }
  } catch {
    // brak /proc (np. testy)
  }
  return undefined;
}

function httpGet(url: string, timeoutMs = 2500): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        text += c;
        if (text.length > 200_000) req.destroy();
      });
      res.on('end', () => resolve(text));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/** Opis UPnP urządzenia (unicast M-SEARCH na port 1900) — LG podaje tam model. */
interface SsdpInfo {
  friendlyName: string;
  manufacturer: string;
  modelName: string;
  modelNumber: string;
}

export function ssdpDescribe(ip: string, timeoutMs = 2500): Promise<SsdpInfo | null> {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const msg = Buffer.from('M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: upnp:rootdevice\r\n\r\n');
    let settled = false;
    const finish = (v: SsdpInfo | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.close();
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    sock.on('error', () => finish(null));
    sock.on('message', async (data, rinfo) => {
      if (rinfo.address !== ip) return;
      const loc = /location:\s*(\S+)/i.exec(data.toString())?.[1];
      if (!loc) return;
      try {
        const xml = await httpGet(loc);
        const pick = (tag: string) => new RegExp(`<${tag}>([^<]*)</${tag}>`, 'i').exec(xml)?.[1]?.trim() ?? '';
        finish({ friendlyName: pick('friendlyName'), manufacturer: pick('manufacturer'), modelName: pick('modelName'), modelNumber: pick('modelNumber') });
      } catch {
        // czekamy na kolejną odpowiedź
      }
    });
    sock.bind(() => sock.send(msg, 1900, ip));
  });
}

/** Rozpoznaje telewizor pod adresem IP (marka, API, model). */
export async function identifyTv(ip: string): Promise<DiscoveredTv | null> {
  const [p3000, p3001, p1925, p1926, p6466, p6467] = await Promise.all(TV_PORTS.map((p) => tcpOpen(ip, p, 1200)));

  if (p1926 || p1925) {
    const info = await PhilipsClient.probe(ip);
    if (info) {
      return {
        ip,
        brand: 'philips',
        api: info.api,
        name: info.name || 'Philips TV',
        model: info.model,
        mac: macFor(ip),
        needs_pairing: info.api === '6',
      };
    }
  }

  if (p3000 || p3001) {
    const desc = await ssdpDescribe(ip);
    let isLg = /lg/i.test(desc?.manufacturer ?? '') || /webos/i.test(desc?.friendlyName ?? '');
    if (!isLg && p3000) {
      // Serwer SSAP LG na porcie 3000 odpowiada na zwykłe GET tekstem „Hello world”
      isLg = await httpGet(`http://${ip}:3000/`, 1500).then((t) => /hello world/i.test(t)).catch(() => false);
    }
    if (isLg) {
      const model = desc?.modelNumber && desc.modelNumber.toUpperCase() !== 'WEBOS' ? desc.modelNumber : undefined;
      return {
        ip,
        brand: 'lg',
        api: p3000 ? 'ws' : 'wss',
        name: (desc?.friendlyName || 'LG webOS TV').replace(/^\[LG\]\s*/, ''),
        model,
        mac: macFor(ip),
        needs_pairing: true,
      };
    }
  }
  // Android TV / Google TV bez API producenta: protokół pilota Google TV (6466/6467)
  if (p6466 && p6467) {
    const cast = await castInfo(ip);
    return {
      ip,
      brand: 'androidtv',
      api: 'atvremote',
      name: cast?.name || 'Android TV',
      model: cast?.model,
      mac: macFor(ip),
      needs_pairing: true,
    };
  }
  return null;
}

/** Nazwa urządzenia z wbudowanego Chromecasta (Android TV), jeśli jest dostępna. */
async function castInfo(ip: string): Promise<{ name?: string; model?: string } | null> {
  try {
    const text = await httpGet(`http://${ip}:8008/setup/eureka_info?params=name,device_info`, 2000);
    const j = JSON.parse(text) as Record<string, unknown>;
    const info = (j['device_info'] as Record<string, unknown> | undefined) ?? {};
    const maker = typeof info['manufacturer'] === 'string' ? info['manufacturer'] : '';
    const model = typeof info['model_name'] === 'string' ? info['model_name'] : '';
    return { name: typeof j['name'] === 'string' ? j['name'] : undefined, model: [maker, model].filter(Boolean).join(' ') || undefined };
  } catch {
    return null;
  }
}

/** Przegląda podsieci serwera i zwraca rozpoznane telewizory. */
export async function discoverTvs(subnets = localSubnets()): Promise<DiscoveredTv[]> {
  const candidates = new Set<string>();
  const targets: Array<[string, number]> = [];
  for (const net24 of subnets) for (let i = 1; i < 255; i++) for (const p of TV_PORTS) targets.push([`${net24}.${i}`, p]);
  let idx = 0;
  const worker = async () => {
    while (idx < targets.length) {
      const [ip, port] = targets[idx++];
      if (candidates.has(ip)) continue;
      if (await tcpOpen(ip, port, 500)) candidates.add(ip);
    }
  };
  await Promise.all(Array.from({ length: 96 }, worker));
  const found = await Promise.all([...candidates].map((ip) => identifyTv(ip).catch(() => null)));
  return found.filter((t): t is DiscoveredTv => t !== null).sort((a, b) => a.ip.localeCompare(b.ip, undefined, { numeric: true }));
}
