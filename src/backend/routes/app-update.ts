import { Router } from 'express';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config';

/**
 * Samo-aktualizacja aplikacji mobilnej: panel serwuje najnowszy APK zbudowany na serwerze,
 * a apka pyta o wersję i (gdy nowsza) pobiera plik i uruchamia instalatora Androida.
 *
 * Pliki leżą w <dataDir>/app: `latest.json` ({versionCode, versionName, notes?}) i `simplehome.apk`.
 * Trasy są publiczne (bez logowania) — skorupa apki sprawdza wersję przed zalogowaniem do panelu,
 * a APK nie jest tajny (zawiera tylko publiczny cert CA, nie klucze).
 */
export interface AppRelease {
  versionCode: number;
  versionName: string;
  notes?: string;
}

function readRelease(dir: string): (AppRelease & { size: number }) | null {
  const metaFile = join(dir, 'latest.json');
  const apk = join(dir, 'simplehome.apk');
  if (!existsSync(metaFile) || !existsSync(apk)) return null;
  try {
    const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as Partial<AppRelease>;
    if (typeof meta.versionCode !== 'number' || !meta.versionName) return null;
    return { versionCode: meta.versionCode, versionName: meta.versionName, notes: meta.notes ?? '', size: statSync(apk).size };
  } catch {
    return null;
  }
}

export function appUpdateRouter(dir: string = join(config.dataDir, 'app')): Router {
  const r = Router();

  r.get('/api/app/latest', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    // Skorupa apki (origin https://localhost) czyta tę odpowiedź z innego originu — pozwalamy odczytać.
    // Tylko numer wersji (publiczny), bez ciasteczek, więc gwiazdka jest bezpieczna.
    res.setHeader('Access-Control-Allow-Origin', '*');
    const rel = readRelease(dir);
    if (!rel) return void res.json({ available: false });
    res.json({ available: true, ...rel });
  });

  r.get('/api/app/download', (_req, res) => {
    const rel = readRelease(dir);
    const apk = join(dir, 'simplehome.apk');
    if (!rel) return void res.status(404).json({ detail: 'Brak opublikowanej aplikacji.' });
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Content-Disposition', `attachment; filename="simplehome-${rel.versionName}.apk"`);
    res.setHeader('Content-Length', String(rel.size));
    res.setHeader('Cache-Control', 'no-store');
    createReadStream(apk).pipe(res);
  });

  return r;
}
