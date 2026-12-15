import { ChangeDetectionStrategy, Component, OnDestroy, PLATFORM_ID, inject, input, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';

type State = 'idle' | 'connecting' | 'connected' | 'error';

/**
 * Dźwięk z kamerą Sonoff: odsłuch mikrofonu kamery (i mówienie, gdy kamera je obsługuje). Połączenie WebRTC
 * idzie wprost z przeglądarki do kamery (G.711, jak w aplikacji eWeLink); panel tylko przekazuje
 * ofertę i kandydatów do lokalnego API kamery. Działa w sieci domowej (albo przez VPN do niej).
 * Sonoff CAM-PT2 (fw 1.2.x) przyjmuje dźwięk w ofercie, ale go nie odtwarza (brak raportów RTCP,
 * rozmowa idzie tylko przez chmurę eWeLink) — dlatego „Mów” jest domyślnie ukryte (`talk`).
 */
@Component({
  selector: 'app-camera-audio',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  template: `
    <div class="flex items-center gap-1">
      <button (click)="toggleListen()" [disabled]="state() === 'connecting'"
        class="px-2 py-1.5 rounded-lg hover:bg-white/10 text-xs flex items-center gap-1 cursor-pointer disabled:opacity-50"
        [class]="listening() ? 'text-emerald-300' : 'text-slate-300'" [title]="listening() ? 'Wycisz kamerę' : 'Słuchaj, co słychać przy kamerze'">
        <mat-icon class="text-lg !w-5 !h-5">{{ listening() ? 'volume_up' : 'volume_off' }}</mat-icon>
        <span class="hidden sm:inline">Słuchaj</span>
      </button>
      @if (talk()) {
      <button (click)="toggleTalk()" [disabled]="state() === 'connecting'"
        class="px-2 py-1.5 rounded-lg text-xs flex items-center gap-1 cursor-pointer disabled:opacity-50"
        [class]="talking() ? 'bg-rose-600 text-white animate-pulse' : 'hover:bg-white/10 text-slate-300'" [title]="talking() ? 'Skończ mówić' : 'Mów przez głośnik kamery'">
        <mat-icon class="text-lg !w-5 !h-5">{{ talking() ? 'mic' : 'mic_none' }}</mat-icon>
        <span class="hidden sm:inline">{{ talking() ? 'Mówisz…' : 'Mów' }}</span>
      </button>
      }
      @if (error(); as e) { <span class="text-[11px] text-amber-300 max-w-[14rem] truncate" [title]="e">{{ e }}</span> }
      @if (state() === 'connecting') { <span class="text-[11px] text-slate-400">łączę…</span> }
    </div>
  `,
})
export class CameraAudio implements OnDestroy {
  private readonly http = inject(HttpClient);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  readonly cameraId = input.required<string>();
  /** Pokaż „Mów” (kamera odtwarza dźwięk z WebRTC). */
  readonly talk = input<boolean>(false);

  readonly state = signal<State>('idle');
  readonly listening = signal(false);
  readonly talking = signal(false);
  readonly error = signal<string | null>(null);

  private pc: RTCPeerConnection | null = null;
  private sender: RTCRtpSender | null = null;
  private mic: MediaStream | null = null;
  private audio: HTMLAudioElement | null = null;
  private sessionId = '';
  private ping: ReturnType<typeof setInterval> | null = null;
  private connecting: Promise<void> | null = null;

  async toggleListen(): Promise<void> {
    const on = !this.listening();
    try {
      await this.ensure();
      if (this.audio) {
        this.audio.muted = !on;
        if (on) await this.audio.play().catch(() => undefined);
      }
      await this.call('action', { action: on ? 'unmute' : 'mute' }).catch(() => undefined);
      this.listening.set(on);
      this.maybeClose();
    } catch (err) {
      this.fail(err);
    }
  }

  async toggleTalk(): Promise<void> {
    if (this.talking()) {
      await this.sender?.replaceTrack(null).catch(() => undefined);
      this.mic?.getTracks().forEach((t) => t.stop());
      this.mic = null;
      this.talking.set(false);
      this.maybeClose();
      return;
    }
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Przeglądarka nie daje dostępu do mikrofonu (potrzebny HTTPS).');
      this.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      await this.ensure();
      await this.sender?.replaceTrack(this.mic.getAudioTracks()[0] ?? null);
      this.talking.set(true);
    } catch (err) {
      this.mic?.getTracks().forEach((t) => t.stop());
      this.mic = null;
      this.fail(err instanceof DOMException && err.name === 'NotAllowedError' ? new Error('Brak zgody na mikrofon.') : err);
    }
  }

  /** Jedno połączenie na oba kierunki; zestawiane przy pierwszym użyciu. */
  private ensure(): Promise<void> {
    if (!this.browser) return Promise.reject(new Error('Niedostępne.'));
    if (this.pc && this.state() === 'connected') return Promise.resolve();
    this.connecting ??= this.connect().finally(() => (this.connecting = null));
    return this.connecting;
  }

  private async connect(): Promise<void> {
    this.error.set(null);
    this.state.set('connecting');
    this.sessionId = `local_${Math.random().toString(36).slice(2, 12)}`;
    const pc = new RTCPeerConnection();
    this.pc = pc;
    pc.addTransceiver('video', { direction: 'recvonly' });
    const tx = pc.addTransceiver('audio', { direction: this.talk() ? 'sendrecv' : 'recvonly' });
    this.sender = tx.sender;
    this.audio = new Audio();
    this.audio.autoplay = true;
    this.audio.muted = true;
    const audio = this.audio;
    pc.ontrack = (e) => {
      if (e.track.kind !== 'audio') return;
      audio.srcObject = e.streams[0] ?? new MediaStream([e.track]);
      if (!audio.muted) void audio.play().catch(() => undefined);
    };
    pc.onicecandidate = (e) => {
      if (!e.candidate) return;
      void this.call('ice', { candidate: e.candidate.candidate, sdpMid: e.candidate.sdpMid ?? '0', sdpMLineIndex: e.candidate.sdpMLineIndex ?? 0 }).catch(() => undefined);
    };
    const connected = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Brak połączenia z kamerą — dźwięk działa w sieci domowej (albo przez VPN).')), 15_000);
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected') {
          clearTimeout(t);
          resolve();
        } else if (pc.connectionState === 'failed') {
          clearTimeout(t);
          reject(new Error('Połączenie z kamerą nieudane — dźwięk działa w sieci domowej (albo przez VPN).'));
          if (this.pc === pc) this.teardown('Połączenie dźwięku zerwane.');
        }
      };
    });
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const res = (await this.call('sdp', { type: 'offer', sdp: offer.sdp ?? '' })) as { data?: { type?: string; sdp?: string } } | null;
      if (res?.data?.type !== 'answer' || !res.data.sdp) throw new Error('Kamera nie przyjęła połączenia dźwięku (może za dużo oglądających).');
      await pc.setRemoteDescription({ type: 'answer', sdp: res.data.sdp });
      await connected;
      await this.call('action', { action: 'playMedia' });
      this.ping = setInterval(() => void this.call('action', { action: 'pingRTC' }).catch(() => undefined), 120_000);
      this.state.set('connected');
    } catch (err) {
      this.teardown(null);
      throw err;
    }
  }

  private async call(kind: string, data: Record<string, unknown>): Promise<unknown> {
    const r = await firstValueFrom(
      this.http.post<{ state: unknown }>(`/api/cctv/cameras/${encodeURIComponent(this.cameraId())}/talk`, { sessionId: this.sessionId, kind, data }),
    );
    return r.state;
  }

  /** Bez słuchania i mówienia połączenie nie jest potrzebne. */
  private maybeClose(): void {
    if (!this.listening() && !this.talking()) this.teardown(null);
  }

  private teardown(error: string | null): void {
    if (this.ping) clearInterval(this.ping);
    this.ping = null;
    this.mic?.getTracks().forEach((t) => t.stop());
    this.mic = null;
    this.pc?.close();
    this.pc = null;
    this.sender = null;
    if (this.audio) {
      this.audio.pause();
      this.audio.srcObject = null;
    }
    this.audio = null;
    this.listening.set(false);
    this.talking.set(false);
    this.state.set(error ? 'error' : 'idle');
    if (error) this.error.set(error);
  }

  private fail(err: unknown): void {
    const msg =
      err instanceof HttpErrorResponse
        ? ((err.error as { message?: string } | null)?.message ?? `Błąd serwera (${err.status}).`)
        : err instanceof Error
          ? err.message
          : String(err);
    this.teardown(null);
    this.error.set(msg);
    this.state.set('error');
  }

  ngOnDestroy(): void {
    this.teardown(null);
  }
}
