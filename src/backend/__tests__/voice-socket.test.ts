import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { handleVoiceSocket } from '../voice/socket';
import type { BrowserListen, CameraListener } from '../voice/camera-listener';

class FakeWs extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  sent: Record<string, unknown>[] = [];
  closed: number | null = null;
  send(d: string) {
    this.sent.push(JSON.parse(d));
  }
  close(code = 1000) {
    this.closed = code;
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }
}

type On = Parameters<CameraListener['openBrowser']>[2];

function setup(open?: () => never) {
  const ws = new FakeWs();
  let on: On | null = null;
  const pushed: Buffer[] = [];
  const session: BrowserListen = { push: (b) => pushed.push(b), close: vi.fn() };
  const listener = {
    openBrowser: vi.fn((_name: string, _access: unknown, o: On) => {
      if (open) open();
      on = o;
      return session;
    }),
  } as unknown as CameraListener;
  const synth = vi.fn(async (t: string) => Buffer.from(`mp3:${t}`));
  handleVoiceSocket(ws as unknown as WebSocket, { listener, synth });
  return { ws, on: () => on!, pushed, session, listener, synth };
}

describe('/ws/voice — „hej dom” z przeglądarki', () => {
  it('start → dźwięk do rozpoznawania → wynik z odpowiedzią głosem', async () => {
    const t = setup();
    t.ws.emit('message', Buffer.from(JSON.stringify({ type: 'start', name: 'Telefon', speak: true })), false);
    expect(t.listener.openBrowser).toHaveBeenCalledWith('Telefon', null, expect.anything(), { command: false });
    t.ws.emit('message', Buffer.alloc(640), true);
    expect(t.pushed).toHaveLength(1);
    t.on().ready();
    t.on().wake();
    t.on().result({ heard: 'zgaś światło', reply: 'Wyłączam.', ok: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(t.ws.sent.map((m) => m['type'])).toEqual(['ready', 'wake', 'result']);
    expect(t.ws.sent[2]).toMatchObject({ heard: 'zgaś światło', reply: 'Wyłączam.', ok: true, audio: Buffer.from('mp3:Wyłączam.').toString('base64') });
    // drugi start w tym samym połączeniu nie otwiera drugiego procesu
    t.ws.emit('message', Buffer.from(JSON.stringify({ type: 'start' })), false);
    expect(t.listener.openBrowser).toHaveBeenCalledTimes(1);
    t.ws.close();
    expect(t.session.close).toHaveBeenCalled();
  });

  it('bez głosu i przy powtórzeniu z kamery — bez syntezy; błąd zamyka połączenie', async () => {
    const t = setup();
    t.ws.emit('message', Buffer.from(JSON.stringify({ type: 'start', speak: false })), false);
    t.on().result({ heard: 'x', reply: 'y', ok: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(t.synth).not.toHaveBeenCalled();
    expect(t.listener.openBrowser).toHaveBeenCalledWith('Przeglądarka', null, expect.anything(), { command: false });

    const e = setup(() => {
      throw new Error('Naraz może słuchać najwyżej 3');
    });
    e.ws.emit('message', Buffer.from(JSON.stringify({ type: 'start' })), false);
    expect(e.ws.sent).toEqual([{ type: 'error', message: 'Naraz może słuchać najwyżej 3' }]);
    expect(e.ws.closed).toBe(1011);
  });

  it('„naciśnij i mów" (mode:command) — otwiera nasłuch od razu w trybie polecenia', () => {
    const t = setup();
    t.ws.emit('message', Buffer.from(JSON.stringify({ type: 'start', name: 'Telefon', speak: true, mode: 'command' })), false);
    expect(t.listener.openBrowser).toHaveBeenCalledWith('Telefon', null, expect.anything(), { command: true });
  });
});
