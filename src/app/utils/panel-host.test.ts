import { describe, expect, it } from 'vitest';
import { chooseHost, firstReachable, type PanelHosts } from './panel-host';

const LAN = '10.0.0.21';
const ZT = '10.10.8.74';
const hosts: PanelHosts = { local: [LAN], remote: [ZT] };
const up = (...ok: string[]) => async (h: string) => ok.includes(h);

describe('wybór adresu panelu w apce', () => {
  it('w domu zostaje na adresie lokalnym', async () => {
    expect(await chooseHost(LAN, hosts, up(LAN, ZT))).toEqual({ stay: true });
  });
  it('po wyjściu z domu przechodzi na ZeroTier', async () => {
    expect(await chooseHost(LAN, hosts, up(ZT))).toEqual({ host: ZT });
  });
  it('po powrocie do domu wraca na lokalny, poza domem zostaje na ZeroTier', async () => {
    expect(await chooseHost(ZT, hosts, up(LAN, ZT))).toEqual({ host: LAN });
    expect(await chooseHost(ZT, hosts, up(ZT))).toEqual({ stay: true });
  });
  it('gdy nic nie odpowiada (restart serwera, brak sieci), nie przeładowuje', async () => {
    expect(await chooseHost(LAN, hosts, up())).toEqual({ offline: true });
  });
  it('jednorazowe zacięcie Wi-Fi nie przełącza panelu', async () => {
    let n = 0;
    expect(await chooseHost(LAN, hosts, async (h) => h === ZT || n++ > 0)).toEqual({ stay: true });
  });
  it('pyta adresy naraz: martwy nie opóźnia działającego', async () => {
    const t = Date.now();
    const probe = (h: string) => new Promise<boolean>((r) => setTimeout(() => r(h === ZT), h === ZT ? 5 : 1000));
    expect(await firstReachable([LAN, ZT], probe)).toBe(ZT);
    expect(Date.now() - t).toBeLessThan(500);
  });
});
