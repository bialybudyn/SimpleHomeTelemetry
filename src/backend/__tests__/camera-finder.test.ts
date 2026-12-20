import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CameraFinder, readArp, type FinderCamera } from '../cctv/camera-finder';
import { replaceRtspHost } from '../cctv/service';
import { createBackend } from '../context';

const MAC = '48:d0:1c:c4:3e:75';

describe('kamera pod nowym adresem', () => {
  it('czyta tylko kompletne wpisy ARP', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'arp-'));
    const p = join(dir, 'arp');
    writeFileSync(
      p,
      'IP address       HW type     Flags       HW address            Mask     Device\n' +
        `10.0.0.26        0x1         0x2         ${MAC.toUpperCase()}     *        eth0\n` +
        '10.0.0.39        0x1         0x0         00:00:00:00:00:00     *        eth0\n',
    );
    expect([...(await readArp(p))]).toEqual([['10.0.0.26', MAC]]);
  });

  it('podmienia host w RTSP, zostawiając login, hasło, port i ścieżkę', () => {
    expect(replaceRtspHost('rtsp://u:p%40ss@10.0.0.39:554/av_stream/ch0', '10.0.0.39', '10.0.0.26')).toBe('rtsp://u:p%40ss@10.0.0.26:554/av_stream/ch0');
    expect(replaceRtspHost('rtsp://10.0.0.39/x', '10.0.0.39', '10.0.0.26')).toBe('rtsp://10.0.0.26/x');
    expect(replaceRtspHost('rtsp://u:p@10.0.0.3:554/', '10.0.0.39', '10.0.0.26')).toBe('rtsp://u:p@10.0.0.3:554/');
    expect(replaceRtspHost('', '10.0.0.39', '10.0.0.26')).toBe('');
  });

  function finder(cam: Partial<FinderCamera>, net: { up: string[]; arp: Record<string, string> }) {
    const relocate = vi.fn();
    const setMac = vi.fn();
    const scan = vi.fn(async (hosts: string[]) => hosts.filter((h) => net.up.includes(h)));
    const f = new CameraFinder({
      cameras: () => [{ id: 'c', name: 'PTZ', host: '10.0.0.39', port: 554, find: true, ...cam }],
      setMac,
      relocate,
      arp: async () => new Map(Object.entries(net.arp)),
      reachable: async (h) => net.up.includes(h),
      scan,
      candidates: () => ['10.0.0.39', '10.0.0.25', '10.0.0.26', '10.0.0.27'],
    });
    return { f, relocate, setMac, scan };
  }

  it('działająca kamera: zapamiętuje MAC', async () => {
    const { f, setMac, relocate } = finder({}, { up: ['10.0.0.39'], arp: { '10.0.0.39': MAC } });
    await f.tick();
    expect(setMac).toHaveBeenCalledWith('c', MAC);
    expect(relocate).not.toHaveBeenCalled();
  });

  it('po dwóch nieudanych sprawdzeniach znajduje kamerę po MAC (obca kamera z RTSP pominięta)', async () => {
    const net = { up: ['10.0.0.25', '10.0.0.26'], arp: {} as Record<string, string> };
    const { f, relocate, scan } = finder({ mac: MAC }, net);
    await f.tick();
    expect(scan).not.toHaveBeenCalled(); // jedno potknięcie to jeszcze nie przeprowadzka
    net.arp = { '10.0.0.25': 'aa:bb:cc:dd:ee:ff', '10.0.0.26': MAC };
    await f.tick();
    expect(relocate).toHaveBeenCalledWith('c', '10.0.0.39', '10.0.0.26');
  });

  it('bez MAC albo z wyłączonym szukaniem nie skanuje sieci', async () => {
    for (const cam of [{}, { mac: MAC, find: false }]) {
      const { f, scan } = finder(cam, { up: [], arp: {} });
      await f.tick();
      await f.tick();
      expect(scan).not.toHaveBeenCalled();
    }
  });

  it('przeprowadzka przepisuje adres kamery i monitora, bez kasowania wykrytego obrotu', () => {
    const b = createBackend(':memory:');
    try {
      b.db.setSetting('cctv_cameras', [{ id: 'c', name: 'PTZ', url: 'rtsp://u:p@10.0.0.39:554/a', sub_url: '', enabled: true, ptz: true, onvif_port: 80, mac: MAC }]);
      const mon = b.uptime.create({ name: 'Kamera PTZ', type: 'tcp', hostname: '10.0.0.39', port: 554 });
      const other = b.uptime.create({ name: 'Inny', type: 'ping', hostname: '10.0.0.3' });
      expect(b.uptime.retargetHost('10.0.0.39', '10.0.0.26')).toEqual(['Kamera PTZ']);
      b.cctv.relocate('c', '10.0.0.39', '10.0.0.26');
      const cam = b.cctv.configsWithSecrets()[0];
      expect(cam).toMatchObject({ url: 'rtsp://u:p@10.0.0.26:554/a', ptz: true, onvif_port: 80, mac: MAC });
      expect(b.uptime.get(mon.id)?.hostname).toBe('10.0.0.26');
      expect(b.uptime.get(other.id)?.hostname).toBe('10.0.0.3');
    } finally {
      b.stop();
      b.db.close();
    }
  });
});
