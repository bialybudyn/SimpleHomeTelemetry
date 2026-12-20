import { describe, expect, it } from 'vitest';
import { telegramError, telegramPrecheck } from '../notifications';

describe('Telegram — konfiguracja', () => {
  it('odrzuca Chat ID równy ID bota', () => {
    expect(() => telegramPrecheck({ telegram_token: '123456:ABC', telegram_chat_id: ' 123456 ' })).toThrow(/identyfikator samego bota/);
    expect(() => telegramPrecheck({ telegram_token: '123456:ABC', telegram_chat_id: '987' })).not.toThrow();
  });
  it('tłumaczy typowe błędy', () => {
    expect(telegramError(403, '{"ok":false,"description":"Forbidden: the bot can\'t send messages to the bot"}')).toMatch(/^Chat ID wskazuje na bota/);
    expect(telegramError(403, '{"description":"Forbidden: bot was blocked by the user"}')).toMatch(/zablokowany/);
    expect(telegramError(401, '{"description":"Unauthorized"}')).toMatch(/token/);
  });
});

import { Db } from '../db';
import { EventBus } from '../events';
import { Notifier } from '../notifications';
import { PushService } from '../push';

describe('Telegram — zdjęcia z czujników (ustawienia)', () => {
  it('domyślnie wyłączone, limit przycinany do 0–3600 s', () => {
    const db = new Db(':memory:');
    const n = new Notifier(db, new EventBus(), new PushService(db));
    expect(n.getConfig()).toMatchObject({ telegram_sensor_photos: false, telegram_sensor_cooldown_sec: 60 });
    n.updateConfig({ telegram_sensor_photos: true, telegram_sensor_cooldown_sec: 99999 } as never);
    expect(n.getConfig()).toMatchObject({ telegram_sensor_photos: true, telegram_sensor_cooldown_sec: 3600 });
  });
});
