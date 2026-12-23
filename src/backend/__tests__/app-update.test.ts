import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appUpdateRouter, type NotifyConfigSource } from '../routes/app-update';
import type { NotificationConfig } from '../notifications';

/** Uruchamia router na katalogu `dir` i zwraca adres bazowy + funkcję zamykającą. */
function serve(dir: string, notifier?: NotifyConfigSource): Promise<{ base: string; close: () => Promise<void> }> {
  const app = express();
  app.use(appUpdateRouter(dir, notifier));
  return new Promise((resolve) => {
    const server: Server = app.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({ base: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

describe('samo-aktualizacja aplikacji', () => {
  let full: { base: string; close: () => Promise<void> };
  let empty: { base: string; close: () => Promise<void> };
  const dir = mkdtempSync(join(tmpdir(), 'shm-app-'));
  const emptyDir = mkdtempSync(join(tmpdir(), 'shm-app-empty-'));
  const apkBytes = Buffer.from('PK\u0003\u0004 to niby APK');

  beforeAll(async () => {
    writeFileSync(join(dir, 'latest.json'), JSON.stringify({ versionCode: 5, versionName: '0.5.0', notes: 'test' }));
    writeFileSync(join(dir, 'simplehome.apk'), apkBytes);
    full = await serve(dir);
    empty = await serve(emptyDir);
  });
  afterAll(async () => {
    await full.close();
    await empty.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(emptyDir, { recursive: true, force: true });
  });

  it('zgłasza najnowszą wersję, gdy APK i manifest są na miejscu', async () => {
    const res = await fetch(`${full.base}/api/app/latest`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(await res.json()).toEqual({ available: true, versionCode: 5, versionName: '0.5.0', notes: 'test', size: apkBytes.length });
  });

  it('serwuje plik APK z właściwym typem', async () => {
    const res = await fetch(`${full.base}/api/app/download`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/vnd.android.package-archive');
    expect(res.headers.get('content-disposition')).toContain('simplehome-0.5.0.apk');
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.equals(apkBytes)).toBe(true);
  });

  it('bez opublikowanego APK: available=false i 404 na pobieranie', async () => {
    expect(await (await fetch(`${empty.base}/api/app/latest`)).json()).toEqual({ available: false });
    expect((await fetch(`${empty.base}/api/app/download`)).status).toBe(404);
  });
});

describe('push-config (dane ntfy dla aplikacji)', () => {
  const fakeNotifier = (over: Partial<NotificationConfig>): NotifyConfigSource => ({
    getConfig: () => ({ ntfy_enabled: true, ntfy_url: 'http://127.0.0.1:8090', ntfy_topic: 'alarm', ntfy_token: 'tk_test', ...over }) as NotificationConfig,
  });

  it('zwraca URL ntfy z hosta żądania + port z configu, temat i token', async () => {
    const s = await serve(mkdtempSync(join(tmpdir(), 'shm-pc-')), fakeNotifier({}));
    const res = await fetch(`${s.base}/api/app/push-config`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: true, url: 'http://127.0.0.1:8090', topic: 'alarm', token: 'tk_test' });
    await s.close();
  });

  it('ntfy wyłączone → enabled:false (bez tokenu)', async () => {
    const s = await serve(mkdtempSync(join(tmpdir(), 'shm-pc-')), fakeNotifier({ ntfy_enabled: false }));
    expect(await (await fetch(`${s.base}/api/app/push-config`)).json()).toEqual({ enabled: false });
    await s.close();
  });

  it('bez źródła konfiguracji → 503', async () => {
    const s = await serve(mkdtempSync(join(tmpdir(), 'shm-pc-')));
    expect((await fetch(`${s.base}/api/app/push-config`)).status).toBe(503);
    await s.close();
  });
});
