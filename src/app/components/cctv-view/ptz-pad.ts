import { ChangeDetectionStrategy, Component, HostListener, OnDestroy, effect, inject, input, signal, untracked } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';

interface Preset {
  token: string;
  name: string;
}

type Dir = 'up' | 'down' | 'left' | 'right';

const VECTORS: Record<Dir, { pan: number; tilt: number }> = {
  up: { pan: 0, tilt: 1 },
  down: { pan: 0, tilt: -1 },
  left: { pan: -1, tilt: 0 },
  right: { pan: 1, tilt: 0 },
};

const KEY_DIRS: Record<string, Dir> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };

/** Co ile ponawiać ruch przy wciśniętym przycisku (serwer zatrzymuje kamerę po 2,5 s bez potwierdzenia). */
const REPEAT_MS = 1000;

/**
 * Sterowanie obrotem kamery (ONVIF PTZ) w powiększonym podglądzie: krzyżak „trzymaj, żeby obracać”
 * (mysz, dotyk, strzałki na klawiaturze), pozycja domowa, prędkość i zapamiętane pozycje.
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-ptz-pad',
  imports: [Icon],
  template: `
    <div class="flex flex-col items-center gap-2 select-none" (click)="$event.stopPropagation()">
      <div class="relative w-36 h-36 rounded-full bg-black/55 border border-white/15 backdrop-blur-sm touch-none" role="group" aria-label="Obrót kamery">
        @for (d of dirs; track d.dir) {
          <button
            type="button"
            [class]="'absolute w-12 h-12 rounded-full flex items-center justify-center text-white hover:bg-white/15 cursor-pointer transition-colors ' + d.pos"
            [class.bg-rose-600]="active() === d.dir"
            (pointerdown)="press(d.dir, $event)"
            (pointerup)="release()"
            (pointercancel)="release()"
            (lostpointercapture)="release()"
            (contextmenu)="$event.preventDefault()"
            [attr.aria-label]="d.label"
            [title]="d.label + ' (przytrzymaj)'"
          >
            <mat-icon class="text-3xl !w-8 !h-8">{{ d.icon }}</mat-icon>
          </button>
        }
        <button
          type="button"
          (click)="home()"
          class="absolute inset-0 m-auto w-11 h-11 rounded-full bg-white/10 hover:bg-white/25 text-white flex items-center justify-center cursor-pointer"
          title="Pozycja domowa"
          aria-label="Pozycja domowa"
        >
          <mat-icon class="text-xl !w-5 !h-5">home</mat-icon>
        </button>
      </div>

      <div class="flex items-center gap-1 text-[11px] font-mono">
        @for (s of speeds; track s.value) {
          <button type="button" (click)="speed.set(s.value)"
            class="px-2 py-1 rounded-md border cursor-pointer"
            [class.bg-white/20]="speed() === s.value" [class.border-white/40]="speed() === s.value" [class.text-white]="speed() === s.value"
            [class.border-white/10]="speed() !== s.value" [class.text-slate-400]="speed() !== s.value">
            {{ s.label }}
          </button>
        }
      </div>

      <div class="w-56 max-w-full rounded-xl bg-black/55 border border-white/10 p-2 text-xs space-y-1.5">
        <div class="flex items-center justify-between text-slate-300">
          <span class="font-bold flex items-center gap-1"><mat-icon class="text-sm !w-4 !h-4">bookmark</mat-icon>Pozycje</span>
          <button type="button" (click)="savePreset()" [disabled]="busy()" class="flex items-center gap-0.5 text-rose-300 hover:text-rose-200 cursor-pointer disabled:opacity-40" title="Zapamiętaj bieżący widok">
            <mat-icon class="text-sm !w-4 !h-4">bookmark_add</mat-icon>Zapisz
          </button>
        </div>
        @for (p of presets(); track p.token) {
          <div class="flex items-center gap-1">
            <button type="button" (click)="gotoPreset(p)" class="flex-1 min-w-0 text-left px-2 py-1 rounded-md bg-white/5 hover:bg-white/15 text-white truncate cursor-pointer">{{ p.name }}</button>
            <button type="button" (click)="removePreset(p)" class="p-1 rounded-md text-slate-500 hover:text-rose-300 cursor-pointer" [attr.aria-label]="'Usuń pozycję ' + p.name" title="Usuń">
              <mat-icon class="text-sm !w-4 !h-4">delete</mat-icon>
            </button>
          </div>
        } @empty {
          <div class="text-slate-500 text-[11px]">Brak zapisanych pozycji. Ustaw widok i kliknij „Zapisz”.</div>
        }
      </div>

      @if (error(); as e) {
        <div class="max-w-56 text-[11px] text-rose-300 bg-rose-950/80 rounded-lg px-2 py-1 text-center">{{ e }}</div>
      }
      <div class="text-[10px] text-slate-500 text-center">Strzałki na klawiaturze też obracają kamerę</div>
    </div>
  `,
})
export class PtzPad implements OnDestroy {
  private readonly http = inject(HttpClient);

  readonly cameraId = input.required<string>();

  readonly dirs: { dir: Dir; icon: string; label: string; pos: string }[] = [
    { dir: 'up', icon: 'keyboard_arrow_up', label: 'Obróć w górę', pos: 'top-0 left-1/2 -translate-x-1/2' },
    { dir: 'down', icon: 'keyboard_arrow_down', label: 'Obróć w dół', pos: 'bottom-0 left-1/2 -translate-x-1/2' },
    { dir: 'left', icon: 'keyboard_arrow_left', label: 'Obróć w lewo', pos: 'left-0 top-1/2 -translate-y-1/2' },
    { dir: 'right', icon: 'keyboard_arrow_right', label: 'Obróć w prawo', pos: 'right-0 top-1/2 -translate-y-1/2' },
  ];
  readonly speeds = [
    { value: 0.25, label: 'wolno' },
    { value: 0.6, label: 'średnio' },
    { value: 1, label: 'szybko' },
  ];

  readonly speed = signal(0.6);
  readonly active = signal<Dir | null>(null);
  readonly presets = signal<Preset[]>([]);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);

  private repeat: ReturnType<typeof setInterval> | null = null;
  private errorTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    effect(() => {
      const id = this.cameraId();
      untracked(() => {
        this.release();
        this.presets.set([]);
        void this.loadPresets(id);
      });
    });
  }

  ngOnDestroy(): void {
    this.release();
    if (this.errorTimer) clearTimeout(this.errorTimer);
  }

  @HostListener('document:keydown', ['$event'])
  onKeyDown(e: KeyboardEvent): void {
    const dir = KEY_DIRS[e.key];
    if (!dir || isTyping(e)) return;
    e.preventDefault();
    if (!e.repeat && this.active() !== dir) this.start(dir);
  }

  @HostListener('document:keyup', ['$event'])
  onKeyUp(e: KeyboardEvent): void {
    if (KEY_DIRS[e.key] && this.active() === KEY_DIRS[e.key]) this.release();
  }

  @HostListener('window:blur')
  onBlur(): void {
    this.release();
  }

  press(dir: Dir, e: PointerEvent): void {
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    this.start(dir);
  }

  private start(dir: Dir): void {
    this.stopRepeat();
    this.active.set(dir);
    const send = () => this.command({ action: 'move', pan: VECTORS[dir].pan * this.speed(), tilt: VECTORS[dir].tilt * this.speed() });
    void send();
    this.repeat = setInterval(() => void send(), REPEAT_MS);
  }

  release(): void {
    if (!this.active()) return;
    this.active.set(null);
    this.stopRepeat();
    void this.command({ action: 'stop' });
  }

  private stopRepeat(): void {
    if (this.repeat) clearInterval(this.repeat);
    this.repeat = null;
  }

  home(): void {
    void this.command({ action: 'home' });
  }

  gotoPreset(p: Preset): void {
    void this.command({ action: 'goto', preset: p.token });
  }

  async savePreset(): Promise<void> {
    const name = prompt('Nazwa pozycji (np. Wejście, Ogród):', `Pozycja ${this.presets().length + 1}`);
    if (!name?.trim()) return;
    await this.presetRequest(this.http.post<{ presets: Preset[] }>(this.url('/ptz/presets'), { name: name.trim() }));
  }

  async removePreset(p: Preset): Promise<void> {
    if (!confirm(`Usunąć pozycję „${p.name}”?`)) return;
    await this.presetRequest(this.http.delete<{ presets: Preset[] }>(this.url(`/ptz/presets/${encodeURIComponent(p.token)}`)));
  }

  private async presetRequest(req: ReturnType<HttpClient['get']>): Promise<void> {
    this.busy.set(true);
    try {
      const res = (await firstValueFrom(req)) as { presets: Preset[] };
      this.presets.set(res.presets ?? []);
    } catch (err) {
      this.showError(err);
    } finally {
      this.busy.set(false);
    }
  }

  private async loadPresets(id: string): Promise<void> {
    try {
      const res = await firstValueFrom(this.http.get<{ presets: Preset[] }>(`/api/cctv/cameras/${encodeURIComponent(id)}/ptz/presets`));
      if (this.cameraId() === id) this.presets.set(res.presets ?? []);
    } catch {
      // brak listy pozycji nie blokuje obracania
    }
  }

  private url(path: string): string {
    return `/api/cctv/cameras/${encodeURIComponent(this.cameraId())}${path}`;
  }

  private async command(body: Record<string, unknown>): Promise<void> {
    try {
      await firstValueFrom(this.http.post(this.url('/ptz'), body));
    } catch (err) {
      this.showError(err);
      if (body['action'] === 'move') {
        this.active.set(null);
        this.stopRepeat();
      }
    }
  }

  private showError(err: unknown): void {
    const e = err as { error?: { message?: string } };
    this.error.set(e?.error?.message || 'Kamera nie przyjęła polecenia.');
    if (this.errorTimer) clearTimeout(this.errorTimer);
    this.errorTimer = setTimeout(() => this.error.set(null), 5000);
  }
}

function isTyping(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
}
