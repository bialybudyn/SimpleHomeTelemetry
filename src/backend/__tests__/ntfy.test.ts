import { afterEach, describe, expect, it, vi } from 'vitest';
import { Db } from '../db';
import { EventBus } from '../events';
import { Notifier, buildNtfyActions, categoryOf, ntfyPrecheck, rfc2047 } from '../notifications';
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

describe('kategorie powiadomień (główne wyłączniki)', () => {
  it('categoryOf mapuje typy na kategorie', () => {
    expect(categoryOf('alarm')).toBe('alarm');
    expect(categoryOf('uptime')).toBe('uptime');
    expect(categoryOf('inverter_offline')).toBe('inverter');
    expect(categoryOf('bridge_offline')).toBe('system');
    expect(categoryOf('devices_online')).toBe('system');
    expect(categoryOf('weather_warning')).toBe('weather');
    expect(categoryOf('storm')).toBe('weather');
    expect(categoryOf('voice_reminder')).toBe('voice');
    expect(categoryOf('heating')).toBe('heating');
    expect(categoryOf('vacuum_stranded')).toBe('vacuum');
    expect(categoryOf('cokolwiek')).toBe('system');
  });

  it('wyłączona kategoria wstrzymuje wysyłkę ntfy, włączona przepuszcza', async () => {
    const { calls } = stubFetch();
    const n = notifier();
    n.updateConfig({ ntfy_enabled: true, ntfy_url: 'https://ntfy.sh', ntfy_topic: 'dom' } as never);

    n.updateConfig({ categories: { uptime: false } } as never);
    n.system('uptime', 'critical', 'Monitor', 'padł');
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.length).toBe(0);

    n.updateConfig({ categories: { uptime: true } } as never);
    n.system('uptime', 'critical', 'Monitor', 'padł');
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.length).toBe(1);
  });

  it('wyłączenie jednej kategorii nie rusza innych', async () => {
    const { calls } = stubFetch();
    const n = notifier();
    n.updateConfig({ ntfy_enabled: true, ntfy_url: 'https://ntfy.sh', ntfy_topic: 'dom', categories: { uptime: false } } as never);
    n.system('heating', 'warning', 'Piec', 'coś');
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.length).toBe(1);
  });
});

describe('kanały per rodzaj (co gdzie idzie)', () => {
  const base = { ntfy_enabled: true, ntfy_url: 'https://ntfy.sh', ntfy_topic: 'dom', telegram_enabled: true, telegram_token: '1:AA', telegram_chat_id: '42' };
  const isNtfy = (u: string) => u === 'https://ntfy.sh';
  const isTg = (u: string) => u.includes('api.telegram.org');

  it('wyłączony Telegram dla rodzaju: idzie ntfy, nie idzie Telegram', async () => {
    const n = notifier();
    n.updateConfig({ ...base, channels: { alarm: { telegram: false } } } as never);
    const { calls } = stubFetch();
    await n.sendExternal('Ruch', 'Alarm', 'critical', undefined, { category: 'alarm' });
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.some((c) => isNtfy(c.url))).toBe(true);
    expect(calls.some((c) => isTg(c.url))).toBe(false);
  });

  it('wyłączona „apka" dla rodzaju: idzie Telegram, nie idzie ntfy', async () => {
    const n = notifier();
    n.updateConfig({ ...base, channels: { uptime: { app: false } } } as never);
    const { calls } = stubFetch();
    await n.sendExternal('padł', 'Monitor', 'warning', undefined, { category: 'uptime' });
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.some((c) => isTg(c.url))).toBe(true);
    expect(calls.some((c) => isNtfy(c.url))).toBe(false);
  });

  it('ustawienie kanałów jednego rodzaju nie rusza innego', async () => {
    const n = notifier();
    n.updateConfig({ ...base, channels: { uptime: { app: false, telegram: false, email: false } } } as never);
    const { calls } = stubFetch();
    await n.sendExternal('coś', 'Piec', 'warning', undefined, { category: 'heating' });
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.some((c) => isNtfy(c.url))).toBe(true);
    expect(calls.some((c) => isTg(c.url))).toBe(true);
  });

  it('cameraPhoto respektuje kanały rodzaju „camera" (Telegram wyłączony → tylko ntfy)', async () => {
    const n = notifier();
    n.updateConfig({ ...base, channels: { camera: { telegram: false } } } as never);
    const { calls } = stubFetch();
    await n.cameraPhoto('Salon', 'Ruch', Buffer.from('J'));
    expect(calls.some((c) => c.url === 'https://ntfy.sh/dom')).toBe(true);
    expect(calls.some((c) => isTg(c.url))).toBe(false);
  });
});

describe('ntfy — przyciski akcji', () => {
  const panel = { ntfy_panel_url: 'https://dom.local/', ntfy_action_token: 'sht_tok' };

  it('bez adresu panelu (lub z niepoprawnym) brak przycisków', () => {
    expect(buildNtfyActions({ ntfy_panel_url: '', ntfy_action_token: 'sht_tok' }, { alarm: true, pinSet: false })).toEqual([]);
    expect(buildNtfyActions({ ntfy_panel_url: 'dom.local', ntfy_action_token: '' }, { alarm: true, pinSet: false })).toEqual([]);
  });

  it('„Otwórz panel" zawsze; przy alarmie prosto na kamery, ukośnik na końcu obcięty', () => {
    const normal = buildNtfyActions(panel, { alarm: false, pinSet: false });
    expect(normal).toEqual([{ action: 'view', label: 'Otwórz panel', url: 'https://dom.local/', clear: false }]);
    const alarm = buildNtfyActions({ ...panel, ntfy_action_token: '' }, { alarm: true, pinSet: false });
    expect(alarm).toEqual([{ action: 'view', label: 'Otwórz panel', url: 'https://dom.local/?tab=cctv', clear: false }]);
  });

  it('„Wycisz alarm" tylko dla alarmu, z tokenem i bez PIN-u', () => {
    const full = buildNtfyActions(panel, { alarm: true, pinSet: false });
    expect(full).toHaveLength(2);
    expect(full[1]).toEqual({
      action: 'http',
      label: 'Wycisz alarm',
      method: 'POST',
      url: 'https://dom.local/api/alarm/silence',
      headers: { Authorization: 'Bearer sht_tok' },
      body: '{}',
      clear: true,
    });
    // PIN ustawiony → tylko „Otwórz panel" (wyciszenie z PIN-em robi się w panelu)
    expect(buildNtfyActions(panel, { alarm: true, pinSet: true })).toHaveLength(1);
    // nie-alarm → bez przycisku sterującego, nawet z tokenem
    expect(buildNtfyActions(panel, { alarm: false, pinSet: false })).toHaveLength(1);
  });

  it('sendNtfy dokłada przyciski do treści; token akcji maskowany w konfiguracji publicznej', async () => {
    const n = notifier();
    n.updateConfig({ ntfy_enabled: true, ntfy_url: 'https://ntfy.sh', ntfy_topic: 'dom', ntfy_panel_url: 'https://dom.local', ntfy_action_token: 'sht_tok' } as never);
    expect(n.getPublicConfig().ntfy_action_token).toBe('********');
    const { calls } = stubFetch();
    await n.sendNtfy(n.getConfig(), 'Ruch w salonie', 'Alarm', 'critical', { alarm: true });
    const body = JSON.parse(String(calls[0].init.body)) as { actions: { label: string }[] };
    expect(body.actions.map((a) => a.label)).toEqual(['Otwórz panel', 'Wycisz alarm']);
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

describe('ntfy — nagłówki RFC 2047', () => {
  it('czysty ASCII bez zmian, polskie znaki kodowane base64 (ntfy to zdekoduje)', () => {
    expect(rfc2047('Salon')).toBe('Salon');
    expect(rfc2047('Łóżko · ruch')).toBe(`=?UTF-8?B?${Buffer.from('Łóżko · ruch', 'utf8').toString('base64')}?=`);
  });
});

describe('ntfy — zdjęcie z kamery', () => {
  it('sendNtfyPhoto publikuje załącznik na temat w URL, metadane w nagłówkach, obraz w ciele', async () => {
    const n = notifier();
    n.updateConfig({ ntfy_enabled: true, ntfy_url: 'https://ntfy.sh/', ntfy_topic: 'dom', ntfy_token: 'tk_secret' } as never);
    const { calls } = stubFetch();
    await n.sendNtfyPhoto(n.getConfig(), 'Salon', 'Ruch · 20:00', 'warning', Buffer.from('JPEGDATA'));
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://ntfy.sh/dom');
    const h = calls[0].init.headers as Record<string, string>;
    expect(h['Filename']).toBe('kamera.jpg');
    expect(h['Title']).toBe('Salon');
    expect(h['Priority']).toBe('4');
    expect(h['Tags']).toBe('camera');
    expect(h['Authorization']).toBe('Bearer tk_secret');
    expect(Buffer.from(calls[0].init.body as Uint8Array).toString()).toBe('JPEGDATA');
  });

  it('alarm=true dokłada tagi alarmu; polski tytuł kodowany, priorytet 5', async () => {
    const n = notifier();
    n.updateConfig({ ntfy_enabled: true, ntfy_url: 'https://ntfy.sh', ntfy_topic: 'dom' } as never);
    const { calls } = stubFetch();
    await n.sendNtfyPhoto(n.getConfig(), 'Łazienka', 'x', 'critical', Buffer.from('J'), { alarm: true });
    const h = calls[0].init.headers as Record<string, string>;
    expect(h['Tags']).toBe('rotating_light,alarm,camera');
    expect(h['Title']).toBe(`=?UTF-8?B?${Buffer.from('Łazienka', 'utf8').toString('base64')}?=`);
    expect(h['Priority']).toBe('5');
    expect(h['Authorization']).toBeUndefined();
  });

  it('sendExternal ze zdjęciem publikuje na ntfy jako załącznik, bez wersji tekstowej JSON', async () => {
    const n = notifier();
    n.updateConfig({ ntfy_enabled: true, ntfy_url: 'https://ntfy.sh', ntfy_topic: 'dom' } as never);
    const { calls } = stubFetch();
    await n.sendExternal('Zdjęcie alarmowe', 'ALARM — Salon', 'critical', { url: '/api/x', jpeg: Buffer.from('J') });
    expect(calls.some((c) => c.url === 'https://ntfy.sh/dom')).toBe(true);
    expect(calls.some((c) => c.url === 'https://ntfy.sh')).toBe(false);
  });

  it('cameraPhoto wysyła na oba kanały, gdy ntfy i Telegram włączone', async () => {
    const n = notifier();
    n.updateConfig({
      ntfy_enabled: true,
      ntfy_url: 'https://ntfy.sh',
      ntfy_topic: 'dom',
      telegram_enabled: true,
      telegram_token: '1:AA',
      telegram_chat_id: '42',
    } as never);
    const { calls } = stubFetch();
    await n.cameraPhoto('Salon', 'Ruch', Buffer.from('J'));
    expect(calls.some((c) => c.url === 'https://ntfy.sh/dom')).toBe(true);
    expect(calls.some((c) => String(c.url).includes('api.telegram.org') && String(c.url).includes('sendDocument'))).toBe(true);
  });
});
