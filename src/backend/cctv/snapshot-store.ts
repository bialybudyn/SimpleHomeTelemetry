import { mkdirSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../db';
import type { SnapshotEntry } from '../../app/models/cctv-recording.models';

export type { SnapshotEntry };

/** Jak długo trzymamy zdjęcia z kamer (ruch, otwarcie, osoba, automatyzacja). */
export const SNAPSHOT_KEEP_MS = 48 * 3600_000;
/** Najwięcej zdjęć w rejestrze naraz (zabezpieczenie dysku przy burzy zdarzeń). */
export const MAX_SNAPSHOTS = 3000;

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Rejestr zdjęć z kamer z ostatnich 48 h: pliki JPEG w katalogu danych (podkatalog na kamerę),
 * opis w tabeli cctv_snapshots. Starsze znikają przy każdym dopisaniu i co godzinę.
 */
export class SnapshotStore {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly db: Db,
    private readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {
    this.db.sql.exec(`
      CREATE TABLE IF NOT EXISTS cctv_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        camera_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL,
        label TEXT NOT NULL,
        file TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS cctv_snapshots_ts ON cctv_snapshots (ts);
    `);
  }

  start(): void {
    if (this.timer) return;
    this.prune();
    this.timer = setInterval(() => this.prune(), 3600_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Dopisuje zdjęcie; zwraca jego numer albo null (zła kamera / błąd zapisu). */
  add(cameraId: string, kind: SnapshotEntry['kind'], label: string, jpeg: Buffer, ts = this.now()): number | null {
    if (!SAFE_ID.test(cameraId) || !jpeg.length) return null;
    try {
      const camDir = join(this.dir, cameraId);
      mkdirSync(camDir, { recursive: true });
      const name = `${ts}-${Math.random().toString(36).slice(2, 8)}.jpg`;
      writeFileSync(join(camDir, name), jpeg);
      const r = this.db.sql
        .prepare('INSERT INTO cctv_snapshots (camera_id, ts, kind, label, file) VALUES (?, ?, ?, ?, ?)')
        .run(cameraId, ts, kind, label.slice(0, 160), name);
      this.prune();
      return Number(r.lastInsertRowid);
    } catch (err) {
      console.warn('[CCTV] Nie zapisałem zdjęcia do rejestru:', err instanceof Error ? err.message : err);
      return null;
    }
  }

  /** Zdjęcia od najnowszego; opcjonalnie jednej kamery. */
  list(cameraId?: string, limit = 500): SnapshotEntry[] {
    const since = this.now() - SNAPSHOT_KEEP_MS;
    const lim = Math.max(1, Math.min(MAX_SNAPSHOTS, Math.floor(limit)));
    const rows = cameraId
      ? this.db.sql.prepare('SELECT id, camera_id, ts, kind, label FROM cctv_snapshots WHERE camera_id = ? AND ts >= ? ORDER BY ts DESC, id DESC LIMIT ?').all(cameraId, since, lim)
      : this.db.sql.prepare('SELECT id, camera_id, ts, kind, label FROM cctv_snapshots WHERE ts >= ? ORDER BY ts DESC, id DESC LIMIT ?').all(since, lim);
    return rows as unknown as SnapshotEntry[];
  }

  /** Ścieżka pliku zdjęcia o tym numerze (null — brak albo już usunięte). */
  filePath(id: number): string | null {
    const row = this.db.sql.prepare('SELECT camera_id, ts, file FROM cctv_snapshots WHERE id = ?').get(id) as { camera_id: string; ts: number; file: string } | undefined;
    if (!row || row.ts < this.now() - SNAPSHOT_KEEP_MS || !SAFE_ID.test(row.camera_id) || !/^[\w-]+\.jpg$/.test(row.file)) return null;
    return join(this.dir, row.camera_id, row.file);
  }

  /** Usuwa wszystkie zdjęcia kamery (kamera usunięta z panelu). */
  forget(cameraId: string): void {
    if (!SAFE_ID.test(cameraId)) return;
    this.db.sql.prepare('DELETE FROM cctv_snapshots WHERE camera_id = ?').run(cameraId);
    rmSync(join(this.dir, cameraId), { recursive: true, force: true });
  }

  /** Kasuje starsze niż 48 h i nadmiar ponad limit (najstarsze). */
  prune(): void {
    const cut = this.now() - SNAPSHOT_KEEP_MS;
    const old = this.db.sql.prepare('SELECT id, camera_id, file FROM cctv_snapshots WHERE ts < ? OR id NOT IN (SELECT id FROM cctv_snapshots ORDER BY ts DESC, id DESC LIMIT ?)').all(cut, MAX_SNAPSHOTS) as { id: number; camera_id: string; file: string }[];
    for (const r of old) {
      if (SAFE_ID.test(r.camera_id) && /^[\w-]+\.jpg$/.test(r.file)) {
        try {
          unlinkSync(join(this.dir, r.camera_id, r.file));
        } catch {
          // plik mógł już zniknąć
        }
      }
      this.db.sql.prepare('DELETE FROM cctv_snapshots WHERE id = ?').run(r.id);
    }
    // pliki bez wpisu w bazie (np. po przerwanym zapisie) starsze niż 48 h
    try {
      for (const cam of readdirSync(this.dir)) {
        if (!SAFE_ID.test(cam)) continue;
        for (const f of readdirSync(join(this.dir, cam))) {
          const ts = Number(f.split('-')[0]);
          if (Number.isFinite(ts) && ts < cut) rmSync(join(this.dir, cam, f), { force: true });
        }
      }
    } catch {
      // katalogu jeszcze nie ma
    }
  }
}
