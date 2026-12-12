import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

/**
 * Klient LG webOS (protokół SSAP po WebSocket). Działa z webOS 1–2 (2014–2015, ws://:3000)
 * i nowszymi (wss://:3001 z certyfikatem samopodpisanym — od webOS 2022 port 3000 bywa zamknięty).
 *
 * Parowanie: pierwsze `register` bez klucza wyświetla na ekranie pytanie o zgodę; po akceptacji
 * telewizor zwraca `client-key`, z którym kolejne połączenia przechodzą bez pytania.
 */

export const LG_PERMISSIONS = [
  'LAUNCH',
  'LAUNCH_WEBAPP',
  'APP_TO_APP',
  'CLOSE',
  'TEST_OPEN',
  'TEST_PROTECTED',
  'CONTROL_AUDIO',
  'CONTROL_DISPLAY',
  'CONTROL_INPUT_JOYSTICK',
  'CONTROL_INPUT_MEDIA_RECORDING',
  'CONTROL_INPUT_MEDIA_PLAYBACK',
  'CONTROL_INPUT_TV',
  'CONTROL_POWER',
  'CONTROL_TV_SCREEN',
  'READ_APP_STATUS',
  'READ_CURRENT_CHANNEL',
  'READ_INPUT_DEVICE_LIST',
  'READ_NETWORK_STATE',
  'READ_RUNNING_APPS',
  'READ_TV_CHANNEL_LIST',
  'WRITE_NOTIFICATION_TOAST',
  'READ_POWER_STATE',
  'READ_COUNTRY_INFO',
  'READ_INSTALLED_APPS',
  'READ_LGE_SDX',
  'READ_NOTIFICATIONS',
  'SEARCH',
  'WRITE_SETTINGS',
  'WRITE_NOTIFICATION_ALERT',
  'CONTROL_INPUT_TEXT',
  'CONTROL_MOUSE_AND_KEYBOARD',
  'READ_LGE_TV_INPUT_EVENTS',
  'READ_TV_CURRENT_TIME',
];

export interface LgMessage {
  id?: string;
  type: string;
  payload?: Record<string, unknown>;
  error?: string;
}

export interface LgConnectOptions {
  ip: string;
  clientKey?: string | null;
  /** Wymuszony transport; domyślnie najpierw ws://:3000, potem wss://:3001. */
  transport?: 'ws' | 'wss' | null;
  /** Jak długo czekać na akceptację na ekranie (tylko przy parowaniu). */
  pairTimeoutMs?: number;
  connectTimeoutMs?: number;
  /** Porty SSAP (testy); domyślnie 3000 i 3001. */
  ports?: { ws: number; wss: number };
}

/** Przyciski pilota obsługiwane przez gniazdo wskaźnika (networkinput). */
export const LG_BUTTONS = new Set([
  'UP', 'DOWN', 'LEFT', 'RIGHT', 'ENTER', 'BACK', 'HOME', 'MENU', 'INFO', 'EXIT', 'DASH', 'GUIDE', 'QMENU',
  'RED', 'GREEN', 'YELLOW', 'BLUE', 'PLAY', 'PAUSE', 'STOP', 'REWIND', 'FASTFORWARD', 'VOLUMEUP', 'VOLUMEDOWN',
  'CHANNELUP', 'CHANNELDOWN', 'MUTE', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'LIST', 'AD', 'SAP', '3D_MODE',
]);

export class LgWebosClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private pointer: WebSocket | null = null;
  private seq = 0;
  private pending = new Map<string, { resolve: (m: LgMessage) => void; timer: ReturnType<typeof setTimeout> }>();
  private subs = new Map<string, (payload: Record<string, unknown>) => void>();
  transport: 'ws' | 'wss' | null = null;
  clientKey: string | null = null;

  constructor(private readonly opts: LgConnectOptions) {
    super();
    this.clientKey = opts.clientKey ?? null;
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /**
   * Łączy się i rejestruje. Bez klucza telewizor pokaże pytanie o zgodę — wtedy `onPrompt` zostanie
   * wywołane, a obietnica rozwiąże się dopiero po akceptacji (albo po `pairTimeoutMs`).
   */
  async connect(onPrompt?: () => void): Promise<void> {
    const order: Array<'ws' | 'wss'> = this.opts.transport ? [this.opts.transport] : ['ws', 'wss'];
    let lastErr: unknown;
    for (const t of order) {
      try {
        await this.open(t);
        this.transport = t;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!this.connected) throw lastErr instanceof Error ? lastErr : new Error('Telewizor nie odpowiada na portach 3000/3001.');
    await this.register(onPrompt);
  }

  private open(t: 'ws' | 'wss'): Promise<void> {
    const ports = this.opts.ports ?? { ws: 3000, wss: 3001 };
    const url = t === 'ws' ? `ws://${this.opts.ip}:${ports.ws}` : `wss://${this.opts.ip}:${ports.wss}`;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { rejectUnauthorized: false, handshakeTimeout: this.opts.connectTimeoutMs ?? 5000 });
      const fail = (err: Error) => {
        ws.removeAllListeners();
        ws.terminate();
        reject(err);
      };
      ws.once('open', () => {
        ws.removeAllListeners('error');
        this.ws = ws;
        ws.on('message', (data) => this.onMessage(String(data)));
        ws.on('close', () => this.onClose());
        ws.on('error', (err) => this.emit('error', err));
        resolve();
      });
      ws.once('error', fail);
    });
  }

  private register(onPrompt?: () => void): Promise<void> {
    const id = `reg_${++this.seq}`;
    const payload: Record<string, unknown> = {
      forcePairing: false,
      pairingType: 'PROMPT',
      manifest: { manifestVersion: 1, appVersion: '1.1', permissions: LG_PERMISSIONS },
    };
    if (this.clientKey) payload['client-key'] = this.clientKey;
    return new Promise((resolve, reject) => {
      const timeout = this.clientKey ? 10_000 : (this.opts.pairTimeoutMs ?? 60_000);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(this.clientKey ? 'Telewizor nie potwierdził rejestracji.' : 'Nie zaakceptowano parowania na ekranie telewizora.'));
      }, timeout);
      // Odpowiedź "response" z pairingType = prompt oznacza, że na ekranie jest pytanie — czekamy dalej
      const handler = (m: LgMessage) => {
        if (m.type === 'response' && m.payload?.['pairingType'] === 'PROMPT') {
          onPrompt?.();
          this.pending.set(id, { resolve: handler, timer });
          return;
        }
        clearTimeout(timer);
        if (m.type === 'registered') {
          this.clientKey = String(m.payload?.['client-key'] ?? this.clientKey ?? '');
          resolve();
        } else {
          reject(new Error(m.error || 'Telewizor odrzucił rejestrację.'));
        }
      };
      this.pending.set(id, { resolve: handler, timer });
      this.ws?.send(JSON.stringify({ id, type: 'register', payload }));
    });
  }

  private onMessage(raw: string): void {
    let m: LgMessage;
    try {
      m = JSON.parse(raw) as LgMessage;
    } catch {
      return;
    }
    if (!m.id) return;
    const sub = this.subs.get(m.id);
    if (sub && m.payload) sub(m.payload);
    const p = this.pending.get(m.id);
    if (p) {
      this.pending.delete(m.id);
      if (!m.id.startsWith('reg_')) clearTimeout(p.timer);
      p.resolve(m);
    }
  }

  private onClose(): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({ type: 'error', error: 'Połączenie zamknięte' });
    }
    this.pending.clear();
    this.subs.clear();
    this.ws = null;
    this.pointer?.terminate();
    this.pointer = null;
    this.emit('close');
  }

  /** Zapytanie SSAP. Zwraca payload albo rzuca błąd z komunikatem telewizora. */
  async request(uri: string, payload?: Record<string, unknown>, timeoutMs = 6000): Promise<Record<string, unknown>> {
    if (!this.connected) throw new Error('Brak połączenia z telewizorem.');
    const id = `q_${++this.seq}`;
    const m = await new Promise<LgMessage>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ type: 'error', error: 'Brak odpowiedzi telewizora.' });
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      this.ws!.send(JSON.stringify({ id, type: 'request', uri, payload: payload ?? {} }));
    });
    if (m.type === 'error' || m.payload?.['returnValue'] === false) {
      throw new Error(String(m.error || m.payload?.['errorText'] || 'Telewizor odrzucił polecenie.'));
    }
    return m.payload ?? {};
  }

  /** Subskrypcja — telewizor sam przysyła zmiany (głośność, aplikacja, kanał). */
  subscribe(uri: string, onData: (payload: Record<string, unknown>) => void): void {
    if (!this.connected) return;
    const id = `s_${++this.seq}`;
    this.subs.set(id, onData);
    this.ws!.send(JSON.stringify({ id, type: 'subscribe', uri, payload: {} }));
  }

  /** Naciśnięcie przycisku pilota (strzałki, OK, Wstecz, Home…) przez gniazdo wskaźnika. */
  async button(name: string): Promise<void> {
    const key = name.toUpperCase();
    if (!LG_BUTTONS.has(key)) throw new Error(`Nieznany przycisk pilota: ${name}`);
    const sock = await this.pointerSocket();
    sock.send(`type:button\nname:${key}\n\n`);
  }

  private async pointerSocket(): Promise<WebSocket> {
    if (this.pointer?.readyState === WebSocket.OPEN) return this.pointer;
    const res = await this.request('ssap://com.webos.service.networkinput/getPointerInputSocket');
    let path = String(res['socketPath'] ?? '');
    if (!path) throw new Error('Telewizor nie udostępnił gniazda pilota.');
    // Przy wss telewizor podaje ws://…:3000 — przechodzimy na port szyfrowany
    if (this.transport === 'wss') path = path.replace(/^ws:\/\/([^:/]+):3000/, 'wss://$1:3001');
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(path, { rejectUnauthorized: false, handshakeTimeout: 5000 });
      ws.once('open', () => {
        this.pointer = ws;
        ws.on('close', () => {
          if (this.pointer === ws) this.pointer = null;
        });
        ws.on('error', () => undefined);
        resolve(ws);
      });
      ws.once('error', reject);
    });
  }

  close(): void {
    this.pointer?.terminate();
    this.pointer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.removeAllListeners();
      ws.on('error', () => undefined);
      ws.terminate();
    }
    this.subs.clear();
  }
}
