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
