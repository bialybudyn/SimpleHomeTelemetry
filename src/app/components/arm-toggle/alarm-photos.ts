import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { Telemetry } from '../../services/telemetry';

/** Zdjęcia z kamer przy uzbrojonym domu (najnowsze pierwsze); klik otwiera zdjęcie w pełnym rozmiarze. */
@Component({
  selector: 'app-alarm-photos',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (photos().length) {
      <div class="flex gap-2 overflow-x-auto pb-1" [class.justify-center]="center()">
        @for (p of photos(); track p.id) {
          <a [href]="'/api/cctv/snapshots/' + p.id" target="_blank" rel="noopener" class="shrink-0 block w-36 rounded-lg overflow-hidden border text-left"
            [class.border-rose-400]="p.critical" [class.border-slate-700]="!p.critical" [title]="p.camera_name + ': ' + p.label">
            <img [src]="'/api/cctv/snapshots/' + p.id" alt="Zdjęcie z kamery" class="w-36 h-20 object-cover bg-black" loading="lazy" />
            <div class="px-1.5 py-0.5 text-[10px] bg-black/70 text-slate-200 truncate">{{ time(p.ts) }} · {{ p.camera_name }}</div>
          </a>
        }
      </div>
    }
  `,
})
export class AlarmPhotos {
  private readonly telemetry = inject(Telemetry);
  /** Ile ostatnich zdjęć pokazać. */
  readonly limit = input(6);
  /** Tylko z ostatnich tylu minut. */
  readonly minutes = input(30);
  readonly center = input(false);
  readonly photos = computed(() => {
    const since = Date.now() - this.minutes() * 60_000;
    return this.telemetry.alarmPhotos().filter((p) => Date.parse(p.ts) >= since).slice(0, this.limit());
  });
  time(ts: string): string {
    return new Date(ts).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }
}
