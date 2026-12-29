import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createBackend, type Backend } from '../context';
import { dashboardRouter } from '../routes/dashboard';
import { restrictedAllows } from '../access';

describe('układ Pulpitu per konto', () => {
  let b: Backend;
  let srv: Server;
  let account: number | undefined;
  const call = async (method: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/dashboard/layout`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    });
    return ((await r.json()) as { layout: any }).layout;
  };

  beforeEach(async () => {
    account = undefined;
    b = createBackend(':memory:', { fetchOutdoor: async () => null });
    const app = express().use(express.json()).use((req, _res, next) => {
      if (account) (req as any).account = { id: account };
      next();
    }).use(dashboardRouter(b));
    await new Promise<void>((r) => (srv = app.listen(0, '127.0.0.1', () => r())));
  });
  afterEach(() => {
    srv.close();
    b.stop();
    b.db.close();
  });

  it('każde konto ma własny układ', async () => {
    account = 1;
    expect(await call('GET')).toBeNull();
    await call('PUT', { sections: ['weather', 'devices'], hidden: ['house'] });
    account = 2;
    expect(await call('GET')).toBeNull();
    await call('PUT', { tiles: ['0x2', '0x1'] });
    account = 1;
    expect(await call('GET')).toEqual({ sections: ['weather', 'devices'], hidden: ['house'], groups: [], tiles: [] });
    account = 2;
    expect((await call('GET')).tiles).toEqual(['0x2', '0x1']);
  });

  it('konto ograniczone do pomieszczeń też układa swój Pulpit', () => {
    const access = { rooms: ['Pokój'], sections: [] } as any;
    for (const m of ['GET', 'PUT']) expect(restrictedAllows(access, m, '/api/dashboard/layout', () => null)).toBe(true);
  });
});
