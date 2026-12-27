import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBackend, type Backend } from '../context';
import { ChatService, dmThread, GROUP_THREAD } from '../chat';

describe('Komunikator rodzinny', () => {
  let b: Backend;
  let alice: number;
  let bob: number;
  let carol: number;
  let mediaDir: string;

  beforeEach(async () => {
    mediaDir = mkdtempSync(join(tmpdir(), 'shometel-chat-'));
    b = createBackend(':memory:', { chatMediaDir: mediaDir });
    alice = (await b.accounts.create('alice', 'haslo-alice-1', 'user')).id;
    bob = (await b.accounts.create('bob', 'haslo-bob-12', 'user')).id;
    carol = (await b.accounts.create('carol', 'haslo-carol-1', 'admin')).id;
  });
  afterEach(() => {
    b?.stop();
    b?.db.close();
    rmSync(mediaDir, { recursive: true, force: true });
  });

  it('grupa „wszyscy": każdy pisze i czyta; mine zależy od konta', () => {
    b.chat.send(alice, GROUP_THREAD, 'Cześć wszystkim');
    const forBob = b.chat.messages(bob, GROUP_THREAD, null);
    expect(forBob).toHaveLength(1);
    expect(forBob[0]).toMatchObject({ from: alice, fromName: 'alice', body: 'Cześć wszystkim', mine: false });
    expect(b.chat.messages(alice, GROUP_THREAD, null)[0].mine).toBe(true);
  });

  it('DM 1:1: ten sam klucz z obu stron, dostęp tylko dla uczestników', () => {
    const t = dmThread(alice, bob);
    expect(t).toBe(dmThread(bob, alice));
    b.chat.send(alice, t, 'Tylko do Ciebie');
    expect(b.chat.messages(bob, t, null)).toHaveLength(1);
    // carol nie jest uczestnikiem tego DM — brak dostępu do odczytu i wysyłki
    expect(b.chat.canAccess(carol, t)).toBe(false);
    expect(() => b.chat.messages(carol, t, null)).toThrow();
    expect(() => b.chat.send(carol, t, 'wtręt')).toThrow();
  });

  it('nieprzeczytane: odbiorca liczy, nadawca nie; markRead zeruje', () => {
    const t = dmThread(alice, bob);
    b.chat.send(alice, t, 'jeden');
    b.chat.send(alice, t, 'dwa');
    const dmBob = b.chat.threads(bob).find((x) => x.thread === t)!;
    expect(dmBob.unread).toBe(2);
    expect(dmBob.title).toBe('alice');
    expect(b.chat.threads(alice).find((x) => x.thread === t)!.unread).toBe(0);
    b.chat.markRead(bob, t);
    expect(b.chat.threads(bob).find((x) => x.thread === t)!.unread).toBe(0);
  });

  it('threads: grupa pierwsza + po jednym DM na pozostałe konta (bez DM sam ze sobą)', () => {
    const list = b.chat.threads(alice);
    expect(list[0].thread).toBe(GROUP_THREAD);
    expect(list.filter((x) => x.kind === 'dm').map((x) => x.title).sort()).toEqual(['bob', 'carol']);
    expect(list.some((x) => x.otherAccount === alice)).toBe(false);
  });

  it('odrzuca pustą i zbyt długą wiadomość', () => {
    expect(() => b.chat.send(alice, GROUP_THREAD, '   ')).toThrow();
    expect(() => b.chat.send(alice, GROUP_THREAD, 'x'.repeat(4001))).toThrow();
  });

  it('media: zapisuje plik, dołącza do wiadomości, liczy miejsce i pilnuje dostępu', () => {
    const bytes = Buffer.from('xxxxxxxxxx'); // 10 B
    const msg = b.chat.addMedia(alice, GROUP_THREAD, 'image', 'image/jpeg', 'foto.jpg', bytes, 'podpis');
    expect(msg.media).toMatchObject({ kind: 'image', mime: 'image/jpeg', name: 'foto.jpg', size: 10 });
    expect(msg.body).toBe('podpis');
    expect(b.chat.usage(alice)).toBe(10);
    // plik leży na dysku i jest zgodny
    const dl = b.chat.mediaForDownload(bob, msg.media!.id);
    expect(dl).not.toBeNull();
    expect(readFileSync(dl!.path).toString()).toBe('xxxxxxxxxx');
    // media widać w liście wiadomości innego domownika
    const forBob = b.chat.messages(bob, GROUP_THREAD, null);
    expect(forBob.at(-1)!.media).toMatchObject({ id: msg.media!.id, kind: 'image' });
    // DM: osoba spoza wątku nie pobierze załącznika
    const t = dmThread(alice, bob);
    const dm = b.chat.addMedia(alice, t, 'image', 'image/jpeg', 'tajne.jpg', bytes);
    expect(b.chat.mediaForDownload(carol, dm.media!.id)).toBeNull();
    expect(b.chat.mediaForDownload(bob, dm.media!.id)).not.toBeNull();
  });

  it('media: rotacja kasuje najstarsze po przekroczeniu limitu konta', () => {
    // Osobny serwis z małym limitem (50 B) na tej samej bazie i katalogu.
    const chat = new ChatService(b.db, b.accounts, mediaDir, 50);
    const put = (n: number, tag: string) => chat.addMedia(alice, GROUP_THREAD, 'image', 'image/jpeg', `${tag}.jpg`, Buffer.alloc(n, 'a'));
    const m1 = put(20, 'a');
    const m2 = put(20, 'b');
    expect(chat.usage(alice)).toBe(40);
    // trzeci plik (20 B) przekracza 50 B → kasowany najstarszy (m1)
    const m3 = put(20, 'c');
    expect(chat.usage(alice)).toBeLessThanOrEqual(50);
    expect(chat.usage(alice)).toBe(40);
    expect(chat.mediaForDownload(alice, m1.media!.id)).toBeNull();
    expect(existsSync(join(mediaDir, String(m1.media!.id)))).toBe(false);
    expect(chat.mediaForDownload(alice, m2.media!.id)).not.toBeNull();
    expect(chat.mediaForDownload(alice, m3.media!.id)).not.toBeNull();
    // limit konta nie dotyka drugiego konta
    expect(chat.usage(bob)).toBe(0);
  });

  it('media: odrzuca nieznany rodzaj i plik większy niż limit', () => {
    const chat = new ChatService(b.db, b.accounts, mediaDir, 50);
    expect(() => chat.addMedia(alice, GROUP_THREAD, 'plik' as never, 'x', 'x', Buffer.from('a'))).toThrow();
    expect(() => chat.addMedia(alice, GROUP_THREAD, 'image', 'image/jpeg', 'duze.jpg', Buffer.alloc(51, 'a'))).toThrow();
  });
});
