import { afterEach, describe, expect, it, vi } from 'vitest';
import { Db } from '../db';
import { EventBus } from '../events';
import { Notifier, ntfyPrecheck } from '../notifications';
import { PushService } from '../push';

function notifier(): Notifier {
  const db = new Db(':memory:');
  return new Notifier(db, new EventBus(), new PushService(db));
}

/** Zbiera wywołania fetch i zwraca ok. */
function stubFetch(): { calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(new Response('1', { status: 200 }));
  });
  return { calls };
}

afterEach(() => vi.unstubAllGlobals());

describe('ntfy — precheck', () => {
  it('wymaga adresu i tematu', () => {
    expect(() => ntfyPrecheck({ ntfy_url: '', ntfy_topic: 'x' })).toThrow(/adresu serwera ntfy lub tematu/);
    expect(() => ntfyPrecheck({ ntfy_url: 'https://ntfy.sh', ntfy_topic: '' })).toThrow(/adresu serwera ntfy lub tematu/);
  });
  it('wymaga schematu http(s)', () => {
    expect(() => ntfyPrecheck({ ntfy_url: 'ntfy.sh', ntfy_topic: 'x' })).toThrow(/http/);
    expect(() => ntfyPrecheck({ ntfy_url: 'https://ntfy.sh', ntfy_topic: 'x' })).not.toThrow();
  });
});

describe('ntfy — konfiguracja', () => {
  it('domyślnie wyłączone, token maskowany w konfiguracji publicznej', () => {
    const n = notifier();
    expect(n.getConfig()).toMatchObject({ ntfy_enabled: false, ntfy_url: '', ntfy_topic: '', ntfy_token: '' });
    n.updateConfig({ ntfy_enabled: true, ntfy_url: 'https://ntfy.sh', ntfy_topic: 'dom', ntfy_token: 'tk_secret' } as never);
    expect(n.getConfig()).toMatchObject({ ntfy_enabled: true, ntfy_token: 'tk_secret' });
    expect(n.getPublicConfig().ntfy_token).toBe('********');
  });
});

describe('ntfy — wysyłka', () => {
  it('publikuje JSON na adres bazowy (bez ukośnika), z priorytetem/tagami i tokenem', async () => {
    const n = notifier();
    n.updateConfig({ ntfy_enabled: true, ntfy_url: 'https://ntfy.sh/', ntfy_topic: 'dom', ntfy_token: 'tk_secret' } as never);
    const { calls } = stubFetch();
    await n.sendNtfy(n.getConfig(), 'Treść powiadomienia', 'Tytuł', 'critical');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://ntfy.sh');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer tk_secret');
    const body = JSON.parse(String(calls[0].init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ topic: 'dom', title: 'Tytuł', message: 'Treść powiadomienia', priority: 5 });
    expect(body['tags']).toEqual(['rotating_light']);
  });

  it('bez tokenu nie wysyła nagłówka Authorization; priorytet maleje z poziomem', async () => {
    const n = notifier();
    n.updateConfig({ ntfy_enabled: true, ntfy_url: 'https://ntfy.sh', ntfy_topic: 'dom' } as never);
    const { calls } = stubFetch();
    await n.sendNtfy(n.getConfig(), 'x', 'y', 'info');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['Authorization']).toBeUndefined();
    expect((JSON.parse(String(calls[0].init.body)) as { priority: number }).priority).toBe(3);
  });

  it('sendExternal publikuje na ntfy, gdy włączone', async () => {
    const n = notifier();
    n.updateConfig({ ntfy_enabled: true, ntfy_url: 'https://ntfy.sh', ntfy_topic: 'dom' } as never);
    const { calls } = stubFetch();
    await n.sendExternal('Alarm w kuchni', 'Alarm', 'critical');
    expect(calls.some((c) => c.url === 'https://ntfy.sh')).toBe(true);
  });

  it('sendExternal nie dotyka ntfy, gdy wyłączone', async () => {
    const n = notifier();
    const { calls } = stubFetch();
    await n.sendExternal('x', 'y', 'critical');
    expect(calls).toHaveLength(0);
  });
});
