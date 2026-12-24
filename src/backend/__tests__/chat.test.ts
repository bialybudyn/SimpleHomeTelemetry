import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBackend, type Backend } from '../context';
import { dmThread, GROUP_THREAD } from '../chat';

describe('Komunikator rodzinny', () => {
  let b: Backend;
  let alice: number;
  let bob: number;
  let carol: number;

  beforeEach(async () => {
    b = createBackend(':memory:');
    alice = (await b.accounts.create('alice', 'haslo-alice-1', 'user')).id;
    bob = (await b.accounts.create('bob', 'haslo-bob-12', 'user')).id;
    carol = (await b.accounts.create('carol', 'haslo-carol-1', 'admin')).id;
  });
  afterEach(() => {
    b?.stop();
    b?.db.close();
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
});
