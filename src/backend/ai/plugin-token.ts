import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

/**
 * Token wtyczki do aplikacji Claude. Plik w katalogu danych (600) czyta tylko panel i root na tym serwerze.
 * Otwiera wyłącznie funkcje AI (odczyt i szkice), a nie resztę panelu.
 */
export class PluginToken {
  private token = '';

  constructor(private readonly file: string) {}

  load(): void {
    try {
      if (existsSync(this.file)) this.token = readFileSync(this.file, 'utf8').trim();
      if (this.token.length < 40) {
        this.token = randomBytes(32).toString('base64url');
        writeFileSync(this.file, `${this.token}\n`, { mode: 0o600 });
      }
      chmodSync(this.file, 0o600);
    } catch (err) {
      this.token = '';
      console.warn('[AI] Wtyczka wyłączona, nie mogę zapisać tokenu:', err instanceof Error ? err.message : String(err));
    }
  }

  matches(header: string | undefined): boolean {
    if (!this.token || !header?.startsWith('Bearer ')) return false;
    const got = Buffer.from(header.slice(7).trim());
    const want = Buffer.from(this.token);
    return got.length === want.length && timingSafeEqual(got, want);
  }
}
