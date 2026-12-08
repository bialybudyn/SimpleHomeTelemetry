import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UpdateService, parseGithubRepo } from '../update';

const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('Aktualizacja panelu', () => {
  let dir: string;
  let versionFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sh-update-'));
    versionFile = join(dir, 'version.json');
    writeFileSync(versionFile, JSON.stringify({
      version: '1.2.3', commit: OLD, branch: 'main', remote: 'https://github.com/owner/repo.git', updater: true,
    }));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('rozpoznaje repozytorium GitHuba z adresu https i ssh', () => {
    expect(parseGithubRepo('https://github.com/bialybudyn/SimpleHomeTelemetry')).toBe('bialybudyn/SimpleHomeTelemetry');
    expect(parseGithubRepo('git@github.com:owner/repo.git')).toBe('owner/repo');
    expect(parseGithubRepo('https://gitlab.com/owner/repo')).toBeNull();
  });

  it('czyta wersję z pliku od instalatora', async () => {
    const u = new UpdateService({ versionFile, dataDir: dir });
    const v = await u.version();
    expect(v).toMatchObject({ version: '1.2.3', commit: OLD, branch: 'main', repo: 'owner/repo', updater: true, source: 'install' });
  });

  it('wykrywa nowe commity na GitHubie', async () => {
    const fetch = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith('/repos/owner/repo/commits/main')) {
        return jsonResponse({ sha: NEW, commit: { message: 'Nowość\n\nopis', author: { name: 'x', date: '2026-01-02T00:00:00Z' } } });
      }
      if (u.endsWith(`/repos/owner/repo/compare/${OLD}...main`)) {
        return jsonResponse({
          status: 'ahead',
          ahead_by: 2,
          commits: [
            { sha: 'c'.repeat(40), commit: { message: 'Pierwsza' } },
            { sha: NEW, commit: { message: 'Nowość\n\nopis' } },
          ],
        });
      }
      return jsonResponse({}, 404);
    });
    const u = new UpdateService({ versionFile, dataDir: dir, fetch: fetch as unknown as typeof globalThis.fetch });
    const r = await u.check();
    expect(r.error).toBeNull();
    expect(r.update_available).toBe(true);
    expect(r.behind_by).toBe(2);
    expect(r.latest?.message).toBe('Nowość');
    expect(r.commits.map((c) => c.message)).toEqual(['Nowość', 'Pierwsza']);
    // drugi raz z pamięci podręcznej
    await u.check();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('zgłasza aktualną wersję, gdy commit się zgadza', async () => {
    const fetch = vi.fn(async () => jsonResponse({ sha: OLD, commit: { message: 'm' } }));
    const u = new UpdateService({ versionFile, dataDir: dir, fetch: fetch as unknown as typeof globalThis.fetch });
    const r = await u.check();
    expect(r.update_available).toBe(false);
    expect(r.behind_by).toBe(0);
  });

  it('opisuje błąd GitHuba zamiast wyrzucać wyjątek', async () => {
    const fetch = vi.fn(async () => new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }));
    const u = new UpdateService({ versionFile, dataDir: dir, fetch: fetch as unknown as typeof globalThis.fetch });
    const r = await u.check();
    expect(r.update_available).toBe(false);
    expect(r.error).toMatch(/ogranicza/);
  });

  it('zleca aktualizację plikiem i nie dubluje żądań', () => {
    let now = Date.parse('2026-01-01T00:00:00Z');
    const u = new UpdateService({ versionFile, dataDir: dir, now: () => now });
    expect(u.status().state).toBe('idle');
    expect(u.request().success).toBe(true);
    expect(existsSync(join(dir, 'update.request'))).toBe(true);
    expect(u.status()).toMatchObject({ state: 'requested', stale: false });
    expect(u.request().success).toBe(false);
    now += 5 * 60_000;
    expect(u.status().stale).toBe(true);
  });

  it('pokazuje status i log aktualizatora bez kodów kolorów', () => {
    writeFileSync(join(dir, 'update.status'), JSON.stringify({ state: 'failed', started_at: 's', finished_at: 'f', exit_code: 1 }));
    writeFileSync(join(dir, 'update.log'), '\x1b[0;32m[OK]\x1b[0m zbudowano\n');
    const u = new UpdateService({ versionFile, dataDir: dir });
    expect(u.status()).toMatchObject({ state: 'failed', exit_code: 1, log: '[OK] zbudowano\n' });
  });
});
