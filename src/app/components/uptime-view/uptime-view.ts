import { ChangeDetectionStrategy, Component, DestroyRef, PLATFORM_ID, computed, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';
import { ConfirmDialog } from '../../services/confirm-dialog';
import {
  COMMON_OID_HINTS,
  DNS_TYPES,
  HTTP_METHODS,
  MONITOR_TYPES,
  SNMP_OPERATORS,
  SNMP_COMMUNITY_COUNT,
  newMonitor,
  type Heartbeat,
  type LinkProbe,
  type MonitorStatus,
  type SpeedResult,
  type UptimeMonitor,
  type UptimeOverview,
  type UptimeSettings,
} from '../../models/uptime.models';
import { Hint } from '../../utils/hint';

const W = 600;
const H = 120;

/** Dostępność usług w sieci (na wzór Uptime Kuma), łącze internetowe i pomiar prędkości. */
@Component({
  selector: 'app-uptime-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Hint, Icon],
  template: `
    <div class="space-y-4">
      <!-- Nagłówek -->
      <div class="flex flex-wrap items-center gap-3">
        <mat-icon class="text-2xl !w-7 !h-7 text-emerald-400">monitor_heart</mat-icon>
        <div>
          <h2 class="text-lg font-bold text-white leading-tight">Dostępność usług</h2>
          <p class="text-xs text-slate-400">
            @if (counts(); as c) {
              <span class="text-emerald-400">{{ c.up }} działa</span> ·
              <span [class]="c.down ? 'text-rose-400 font-semibold' : 'text-slate-400'">{{ c.down }} awaria</span>
              @if (c.pending) { · <span class="text-amber-300">{{ c.pending }} sprawdza ponownie</span> }
              @if (c.paused) { · <span class="text-slate-500">{{ c.paused }} wstrzymane</span> }
            }
          </p>
        </div>
        <div class="ml-auto flex gap-2">
          <button (click)="showSettings.set(!showSettings())" class="px-3 py-1.5 rounded-lg border border-slate-700 text-slate-200 text-sm flex items-center gap-1.5 hover:bg-white/5 cursor-pointer">
            <mat-icon class="text-base !w-4 !h-4">tune</mat-icon>Ustawienia
          </button>
          <button (click)="add()" class="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold flex items-center gap-1.5 cursor-pointer">
            <mat-icon class="text-base !w-4 !h-4">add</mat-icon>Dodaj monitor
          </button>
        </div>
      </div>

      @if (msg()) {
        <p class="text-xs px-3 py-2 rounded-lg" [class]="msgErr() ? 'bg-rose-950/50 text-rose-300 border border-rose-900' : 'bg-emerald-950/40 text-emerald-300 border border-emerald-900'">{{ msg() }}</p>
      }

      @if (showSettings() && sDraft(); as s) {
        <div class="p-4 rounded-2xl bg-slate-900 border border-slate-800 space-y-3 text-sm text-slate-200">
          <h3 class="font-bold text-white flex items-center gap-2"><mat-icon class="text-base !w-4 !h-4 text-slate-400">tune</mat-icon>Ustawienia</h3>
          <div class="grid md:grid-cols-2 gap-4">
            <div class="space-y-2">
              <p class="text-xs uppercase tracking-wide text-slate-500 font-bold">Łącze internetowe</p>
              <label class="flex items-center gap-2"><input type="checkbox" class="accent-emerald-500" [checked]="s.linkEnabled" (change)="setS('linkEnabled', $any($event.target).checked)" />Monitoruj łącze i wyjście na świat</label>
              <label class="flex items-center gap-2">Sprawdzaj co
                <input type="number" min="20" max="3600" class="w-20 px-2 py-1 rounded-lg bg-slate-950 border border-slate-700" [value]="s.linkInterval" (change)="setS('linkInterval', +$any($event.target).value)" /> s</label>
              <label class="block">Adresy w internecie do pingowania (po przecinku)
                <input class="w-full mt-1 px-2 py-1 rounded-lg bg-slate-950 border border-slate-700" [value]="s.linkTargets.join(', ')" (change)="setTargets($any($event.target).value)" /></label>
              <label class="block">Nazwa do sprawdzania DNS
                <input class="w-full mt-1 px-2 py-1 rounded-lg bg-slate-950 border border-slate-700" [value]="s.linkDnsName" (change)="setS('linkDnsName', $any($event.target).value)" /></label>
              <label class="flex items-center gap-2"><input type="checkbox" class="accent-cyan-500" [checked]="s.notifyLink" (change)="setS('notifyLink', $any($event.target).checked)" />Powiadom o braku internetu i powrocie</label>
              <label class="flex items-center gap-2"><input type="checkbox" class="accent-cyan-500" [checked]="s.notifyIpChange" (change)="setS('notifyIpChange', $any($event.target).checked)" />Powiadom o zmianie publicznego IP</label>
            </div>
            <div class="space-y-2">
              <p class="text-xs uppercase tracking-wide text-slate-500 font-bold">Pomiar prędkości</p>
              <label class="flex items-center gap-2"><input type="checkbox" class="accent-emerald-500" [checked]="s.speedtestEnabled" (change)="setS('speedtestEnabled', $any($event.target).checked)" />Mierz automatycznie co
                <input type="number" min="1" max="168" class="w-16 px-2 py-1 rounded-lg bg-slate-950 border border-slate-700" [value]="s.speedtestHours" (change)="setS('speedtestHours', +$any($event.target).value)" /> h</label>
              <label class="flex items-center gap-2">Próg pobierania
                <input type="number" min="0" class="w-20 px-2 py-1 rounded-lg bg-slate-950 border border-slate-700" [value]="s.minDownload" (change)="setS('minDownload', +$any($event.target).value)" /> Mb/s</label>
              <label class="flex items-center gap-2">Próg wysyłania
                <input type="number" min="0" class="w-20 px-2 py-1 rounded-lg bg-slate-950 border border-slate-700" [value]="s.minUpload" (change)="setS('minUpload', +$any($event.target).value)" /> Mb/s</label>
              <label class="flex items-center gap-2"><input type="checkbox" class="accent-cyan-500" [checked]="s.notifySpeed" (change)="setS('notifySpeed', $any($event.target).checked)" />Powiadom, gdy wynik spadnie poniżej progu (0 = bez progu)</label>
              <p class="text-xs uppercase tracking-wide text-slate-500 font-bold pt-2">Historia</p>
              <label class="flex items-center gap-2">Trzymaj wyniki sprawdzeń
                <input type="number" min="1" max="365" class="w-16 px-2 py-1 rounded-lg bg-slate-950 border border-slate-700" [value]="s.retentionDays" (change)="setS('retentionDays', +$any($event.target).value)" /> dni</label>
            </div>
          </div>
          <p appHint class="text-[11px] text-slate-500">Powiadomienia idą tymi samymi kanałami co reszta panelu (lista powiadomień, push, e-mail i Telegram z Ustawień serwera). Przy braku internetu e-mail i Telegram nie dojdą od razu — po powrocie łącza przychodzi podsumowanie z długością przerwy.</p>
          <div class="flex gap-2">
            <button (click)="saveSettings()" [disabled]="busy()" class="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold disabled:opacity-50 cursor-pointer">Zapisz</button>
            <button (click)="showSettings.set(false)" class="px-3 py-1.5 rounded-lg border border-slate-700 text-slate-300 text-sm cursor-pointer">Zamknij</button>
          </div>
        </div>
      }

      @if (data(); as d) {
        <div class="grid lg:grid-cols-2 gap-4">
          <!-- Łącze -->
          <div class="p-4 rounded-2xl bg-slate-900 border border-slate-800 space-y-3">
            <div class="flex items-center gap-2">
              <mat-icon class="text-base !w-5 !h-5 text-sky-400">router</mat-icon>
              <h3 class="font-bold text-white">Łącze internetowe</h3>
              @if (!d.link.enabled) {
                <span class="ml-auto text-xs text-slate-500">wyłączone</span>
              } @else {
                <span class="ml-auto px-2 py-0.5 rounded-full text-xs font-bold" [class]="linkBadge(d.link.state)">{{ linkLabel(d.link.state) }}</span>
                <button (click)="checkLink()" [disabled]="busy()" class="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-white/5 cursor-pointer disabled:opacity-50" title="Sprawdź teraz"><mat-icon class="text-base !w-4 !h-4">refresh</mat-icon></button>
              }
            </div>
            @if (d.link.reason) { <p class="text-xs" [class]="d.link.state === 'down' ? 'text-rose-300' : 'text-amber-300'">{{ d.link.reason }}</p> }
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
              @for (p of probes(); track p.name) {
                <div class="p-2 rounded-xl bg-slate-950/60 border" [class]="p.ok ? 'border-slate-800' : 'border-rose-900'" [title]="p.msg">
                  <div class="flex items-center gap-1.5"><span class="w-2 h-2 rounded-full" [class]="p.ok ? 'bg-emerald-400' : 'bg-rose-500'"></span><span class="text-slate-300 truncate">{{ p.name }}</span></div>
                  <div class="text-white font-semibold mt-0.5">{{ p.ok ? (p.ping !== null ? p.ping + ' ms' : 'OK') : 'brak' }}</div>
                  <div class="text-[10px] text-slate-500 truncate">{{ p.host }}</div>
                </div>
              }
            </div>
            <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-400">
              <span>Publiczne IP: <span class="text-white font-mono">{{ d.link.publicIp ?? '—' }}</span></span>
              @if (d.linkUptime24h !== null) { <span>Dostępność 24 h: <span [class]="pctClass(d.linkUptime24h)">{{ d.linkUptime24h }}%</span></span> }
              @if (d.link.since && d.link.state) { <span>{{ d.link.state === 'up' ? 'Działa' : 'Problem' }} od {{ ago(d.link.since) }}</span> }
            </div>
            <div class="space-y-1">
              @for (row of linkRows(); track row.label) {
                <div class="flex items-center gap-2">
                  <span class="w-16 text-[11px] text-slate-500 shrink-0">{{ row.label }}</span>
                  <div class="flex-1 flex gap-[2px] h-4 items-stretch">
                    @for (b of padBeats(row.beats); track $index) {
                      <div class="flex-1 rounded-sm" [class]="beatClass(b)" [title]="beatTitle(b)"></div>
                    }
                  </div>
                </div>
              }
            </div>
            @if (d.outages.length) {
              <details class="text-xs">
                <summary class="cursor-pointer text-slate-400 hover:text-white">Ostatnie przerwy i problemy ({{ d.outages.length }})</summary>
                <ul class="mt-2 space-y-1">
                  @for (o of d.outages; track o.id) {
                    <li class="flex gap-2"><span class="w-2 h-2 mt-1 rounded-full shrink-0" [class]="o.state === 'down' ? 'bg-rose-500' : 'bg-amber-400'"></span>
                      <span class="text-slate-300">{{ when(o.start) }} — {{ o.end ? duration(o.end - o.start) : 'trwa' }}</span>
                      <span class="text-slate-500 truncate" [title]="o.reason">{{ o.reason }}</span></li>
                  }
                </ul>
              </details>
            }
          </div>

          <!-- Prędkość -->
          <div class="p-4 rounded-2xl bg-slate-900 border border-slate-800 space-y-3">
            <div class="flex items-center gap-2">
              <mat-icon class="text-base !w-5 !h-5 text-cyan-400">speed</mat-icon>
              <h3 class="font-bold text-white">Prędkość internetu</h3>
              <button (click)="speedtest()" [disabled]="speedRunning()" class="ml-auto px-3 py-1 rounded-lg bg-cyan-700 hover:bg-cyan-600 text-white text-xs font-semibold flex items-center gap-1 disabled:opacity-60 cursor-pointer">
                <mat-icon class="text-sm !w-4 !h-4" [class.animate-spin]="speedRunning()">{{ speedRunning() ? 'autorenew' : 'play_arrow' }}</mat-icon>{{ speedRunning() ? 'Mierzę… (ok. 25 s)' : 'Zmierz teraz' }}
              </button>
            </div>
            @if (d.speed.last; as l) {
              @if (l.error) {
                <p class="text-xs text-rose-300">Ostatni pomiar ({{ when(l.ts) }}) nieudany: {{ l.error }}</p>
              } @else {
                <div class="grid grid-cols-4 gap-2 text-center">
                  <div><div class="text-[11px] text-slate-400">Pobieranie</div><div class="text-xl font-bold text-cyan-300">{{ l.download }}</div><div class="text-[10px] text-slate-500">Mb/s</div></div>
                  <div><div class="text-[11px] text-slate-400">Wysyłanie</div><div class="text-xl font-bold text-violet-300">{{ l.upload }}</div><div class="text-[10px] text-slate-500">Mb/s</div></div>
                  <div><div class="text-[11px] text-slate-400">Ping</div><div class="text-xl font-bold text-white">{{ l.ping }}</div><div class="text-[10px] text-slate-500">ms</div></div>
                  <div><div class="text-[11px] text-slate-400">Jitter</div><div class="text-xl font-bold text-white">{{ l.jitter }}</div><div class="text-[10px] text-slate-500">ms</div></div>
                </div>
                <p class="text-[11px] text-slate-500">{{ when(l.ts) }} · {{ l.server }}{{ l.manual ? ' · ręcznie' : '' }}</p>
              }
            } @else {
              <p class="text-xs text-slate-500">Jeszcze nie było pomiaru.</p>
            }
            @if (speedChart(); as c) {
              <svg [attr.viewBox]="'0 0 ' + chartW + ' ' + chartH" class="w-full h-28" preserveAspectRatio="none">
                <path [attr.d]="c.down" fill="none" stroke="#22d3ee" stroke-width="2" vector-effect="non-scaling-stroke" />
                <path [attr.d]="c.up" fill="none" stroke="#a78bfa" stroke-width="2" vector-effect="non-scaling-stroke" />
              </svg>
              <div class="flex justify-between text-[10px] text-slate-500">
                <span>{{ c.from }}</span><span><span class="text-cyan-300">■</span> pobieranie · <span class="text-violet-300">■</span> wysyłanie · maks. {{ c.max }} Mb/s</span><span>teraz</span>
              </div>
            }
            <p appHint class="text-[11px] text-slate-500">
              @if (d.speed.next) { Następny automatyczny pomiar: {{ when(d.speed.next) }}. } @else { Automatyczne pomiary wyłączone. }
              Serwer: speed.cloudflare.com, do 8 s na kierunek.
            </p>
          </div>
        </div>

        <!-- Monitory -->
        @if (d.monitors.length === 0) {
          <div class="p-8 text-center text-slate-500 rounded-2xl bg-slate-900 border border-slate-800 text-sm">
            Brak monitorów. Dodaj stronę, serwer, port, ping albo rekord DNS do pilnowania.
          </div>
        }
        <div class="space-y-2">
          @for (m of d.monitors; track m.id) {
            @let st = statusOf(m.id);
            <div class="rounded-2xl bg-slate-900 border transition-colors" [class]="st?.status === 0 && m.enabled ? 'border-rose-900' : 'border-slate-800'" [class.opacity-60]="!m.enabled">
              <div class="p-3 flex flex-wrap items-center gap-3">
                <button (click)="toggleOpen(m.id)" class="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer">
                  <span class="px-2 py-0.5 rounded-full text-xs font-bold w-14 text-center shrink-0" [class]="pillClass(m, st)">{{ pillText(m, st) }}</span>
                  <div class="min-w-0">
                    <div class="font-semibold text-white truncate">{{ m.name }}</div>
                    <div class="text-[11px] text-slate-500 truncate">{{ typeLabel(m) }} · {{ target(m) }}</div>
                  </div>
                </button>
                <div class="hidden md:flex gap-[2px] h-6 w-[300px] items-stretch">
                  @for (b of padBeats(st?.beats ?? [], 40); track $index) {
                    <div class="flex-1 rounded-sm" [class]="beatClass(b)" [title]="beatTitle(b)"></div>
                  }
                </div>
                <div class="text-right text-xs w-24 shrink-0">
                  <div [class]="pctClass(st?.uptime24h ?? null)">{{ st?.uptime24h ?? '—' }}{{ st?.uptime24h !== null && st?.uptime24h !== undefined ? '%' : '' }} <span class="text-slate-500">24 h</span></div>
                  <div class="text-slate-400">{{ st?.ping !== null && st?.ping !== undefined ? st?.ping + ' ms' : '—' }}</div>
                </div>
                <div class="flex gap-1 shrink-0">
                  <button (click)="check(m)" [disabled]="checking() === m.id" class="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/5 cursor-pointer disabled:opacity-50" title="Sprawdź teraz"><mat-icon class="text-base !w-4 !h-4" [class.animate-spin]="checking() === m.id">refresh</mat-icon></button>
                  <button (click)="pause(m)" class="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/5 cursor-pointer" [title]="m.enabled ? 'Wstrzymaj' : 'Wznów'"><mat-icon class="text-base !w-4 !h-4">{{ m.enabled ? 'pause' : 'play_arrow' }}</mat-icon></button>
                  <button (click)="edit(m)" class="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/5 cursor-pointer" title="Edytuj"><mat-icon class="text-base !w-4 !h-4">edit</mat-icon></button>
                  <button (click)="remove(m)" class="p-1.5 rounded-lg text-slate-400 hover:text-rose-300 hover:bg-white/5 cursor-pointer" title="Usuń"><mat-icon class="text-base !w-4 !h-4">delete</mat-icon></button>
                </div>
              </div>
              @if (openId() === m.id) {
                <div class="px-3 pb-3 space-y-2 text-xs text-slate-300 border-t border-slate-800 pt-3">
                  <div class="flex flex-wrap gap-x-5 gap-y-1">
                    <span>Stan: <span class="text-white">{{ st?.msg || '—' }}</span></span>
                    @if (st?.since) { <span>od {{ ago(st!.since!) }}</span> }
                    @if (st?.lastCheck) { <span>Ostatnie sprawdzenie: {{ when(st!.lastCheck!) }}</span> }
                    <span>Dostępność 30 dni: <span [class]="pctClass(st?.uptime30d ?? null)">{{ st?.uptime30d ?? '—' }}%</span></span>
                    @if (st?.avgPing24h !== null && st?.avgPing24h !== undefined) { <span>Średni czas 24 h: {{ st?.avgPing24h }} ms</span> }
                    <span>Co {{ m.interval }} s, ponowne próby: {{ m.retries }}</span>
                    @if (st?.cert; as c) { <span [class]="c.daysLeft <= m.certExpiryDays ? 'text-amber-300' : ''">Certyfikat: {{ c.daysLeft }} dni (do {{ c.validTo.slice(0, 10) }}, {{ c.issuer }})</span> }
                  </div>
                  @if (m.description) { <p class="text-slate-400">{{ m.description }}</p> }
                  @if (m.type === 'push') {
                    <div class="p-2 rounded-lg bg-slate-950 border border-slate-800 space-y-1">
                      <p class="text-slate-400">Adres zgłoszeń (wywołuj co najwyżej co {{ m.interval }} s, np. z crona: <code>curl -fsS "…"</code>). Parametry opcjonalne: <code>status=up|down</code>, <code>msg</code>, <code>ping</code>.</p>
                      <code class="block break-all text-emerald-300 select-all">{{ pushUrl(m) }}</code>
                    </div>
                  }
                  @if (pingChart(); as c) {
                    <svg [attr.viewBox]="'0 0 ' + chartW + ' ' + chartH" class="w-full h-28 bg-slate-950/50 rounded-lg" preserveAspectRatio="none">
                      @for (x of c.downs; track $index) { <rect [attr.x]="x" y="0" width="3" [attr.height]="chartH" fill="#f43f5e" opacity="0.5" /> }
                      <path [attr.d]="c.path" fill="none" stroke="#34d399" stroke-width="1.5" vector-effect="non-scaling-stroke" />
                    </svg>
                    <div class="flex justify-between text-[10px] text-slate-500"><span>24 h temu</span><span>czas odpowiedzi, maks. {{ c.max }} ms</span><span>teraz</span></div>
                  }
                </div>
              }
            </div>
          }
        </div>
      } @else {
        <p class="text-sm text-slate-500">Wczytywanie…</p>
      }

      <!-- Edytor -->
      @if (draft(); as m) {
        <div class="fixed inset-0 z-50 bg-black/60 flex items-start md:items-center justify-center p-3 overflow-y-auto" (click)="draft.set(null)">
          <div class="w-full max-w-2xl rounded-2xl bg-slate-900 border border-slate-700 p-4 space-y-3 text-sm text-slate-200" (click)="$event.stopPropagation()">
            <h3 class="font-bold text-white text-base">{{ m.id ? 'Edytuj monitor' : 'Nowy monitor' }}</h3>
            <div class="grid md:grid-cols-2 gap-3">
              <label class="block">Typ
                <select class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700" (change)="setD('type', $any($event.target).value)">
                  @for (t of types; track t.value) { <option [value]="t.value" [selected]="m.type === t.value">{{ t.label }}</option> }
                </select></label>
              <label class="block">Nazwa
                <input class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700" [value]="m.name" (input)="setD('name', $any($event.target).value)" placeholder="np. NAS, Home Assistant, strona firmy" /></label>
            </div>
            <p class="text-[11px] text-slate-500">{{ typeHint(m) }}</p>

            @if (isHttp(m)) {
              <label class="block">Adres URL
                <input class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700 font-mono" [value]="m.url" (input)="setD('url', $any($event.target).value)" /></label>
              @if (m.type === 'keyword') {
                <div class="grid md:grid-cols-2 gap-3 items-end">
                  <label class="block">Słowo kluczowe (wielkość liter ma znaczenie)
                    <input class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700" [value]="m.keyword" (input)="setD('keyword', $any($event.target).value)" /></label>
                  <label class="flex items-center gap-2 pb-2"><input type="checkbox" [checked]="m.invertKeyword" (change)="setD('invertKeyword', $any($event.target).checked)" />Odwróć — tekstu ma nie być</label>
                </div>
              }
              @if (m.type === 'json') {
                <div class="grid md:grid-cols-2 gap-3">
                  <label class="block">Ścieżka w JSON
                    <input class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700 font-mono" [value]="m.jsonPath" (input)="setD('jsonPath', $any($event.target).value)" placeholder="np. status albo data.items[0].state" /></label>
                  <label class="block">Oczekiwana wartość (puste = dowolna niepusta)
                    <input class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700 font-mono" [value]="m.expectedValue" (input)="setD('expectedValue', $any($event.target).value)" /></label>
                </div>
              }
              <details class="rounded-lg border border-slate-800 p-2">
                <summary class="cursor-pointer text-slate-300">Zaawansowane HTTP</summary>
                <div class="grid md:grid-cols-3 gap-3 mt-2">
                  <label class="block">Metoda
                    <select class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700" (change)="setD('method', $any($event.target).value)">
                      @for (x of methods; track x) { <option [value]="x" [selected]="m.method === x">{{ x }}</option> }
                    </select></label>
                  <label class="block">Poprawne kody
                    <input class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700 font-mono" [value]="m.acceptedStatus" (input)="setD('acceptedStatus', $any($event.target).value)" /></label>
                  <label class="block">Maks. przekierowań
                    <input type="number" min="0" max="20" class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700" [value]="m.maxRedirects" (input)="setD('maxRedirects', +$any($event.target).value)" /></label>
                </div>
                <label class="block mt-2">Nagłówki (JSON)
                  <textarea rows="2" class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700 font-mono text-xs" [value]="m.headers" (input)="setD('headers', $any($event.target).value)" placeholder='{"Authorization": "Bearer …"}'></textarea></label>
                @if (m.method === 'POST' || m.method === 'PUT') {
                  <label class="block mt-2">Treść żądania
                    <textarea rows="3" class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700 font-mono text-xs" [value]="m.body" (input)="setD('body', $any($event.target).value)"></textarea></label>
                }
                <div class="flex flex-wrap gap-4 mt-2 items-center">
                  <label class="flex items-center gap-2"><input type="checkbox" [checked]="m.ignoreTls" (change)="setD('ignoreTls', $any($event.target).checked)" />Ignoruj błędy certyfikatu (np. samopodpisany)</label>
                  <label class="flex items-center gap-2">Ostrzeż o wygaśnięciu certyfikatu na
                    <input type="number" min="0" max="365" class="w-16 px-2 py-1 rounded-lg bg-slate-950 border border-slate-700" [value]="m.certExpiryDays" (input)="setD('certExpiryDays', +$any($event.target).value)" /> dni przed (0 = nie)</label>
                </div>
              </details>
            }
            @if (m.type === 'tcp' || m.type === 'ping' || m.type === 'dns') {
              <div class="grid md:grid-cols-3 gap-3">
                <label class="block md:col-span-2">{{ m.type === 'dns' ? 'Nazwa do rozwiązania' : 'Host lub adres IP' }}
                  <input class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700 font-mono" [value]="m.hostname" (input)="setD('hostname', $any($event.target).value)" [placeholder]="m.type === 'dns' ? 'np. example.com' : 'np. 192.168.1.10 albo nas.lan'" /></label>
                @if (m.type === 'tcp') {
                  <label class="block">Port
                    <input type="number" min="1" max="65535" class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700" [value]="m.port ?? ''" (input)="setD('port', +$any($event.target).value || null)" /></label>
                }
                @if (m.type === 'dns') {
                  <label class="block">Typ rekordu
                    <select class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700" (change)="setD('dnsType', $any($event.target).value)">
                      @for (x of dnsTypes; track x) { <option [value]="x" [selected]="m.dnsType === x">{{ x }}</option> }
                    </select></label>
                  <label class="block md:col-span-3">Serwer DNS (puste = systemowy; można kilka po przecinku)
                    <input class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700 font-mono" [value]="m.dnsServer" (input)="setD('dnsServer', $any($event.target).value)" placeholder="np. 1.1.1.1" /></label>
                }
              </div>
            }
            @if (m.type === 'push' && !m.id) {
              <p class="text-xs text-slate-400">Adres zgłoszeń pojawi się po zapisaniu (rozwiń monitor na liście).</p>
            }

            @if (m.type === 'snmp') {
              <div class="grid md:grid-cols-3 gap-3">
                <label class="block md:col-span-2">Host lub adres IP
                  <input class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700 font-mono" [value]="m.hostname" (input)="setD('hostname', $any($event.target).value)" placeholder="np. 192.168.1.1 albo router.lan" /></label>
                <label class="block">Port
                  <input type="number" min="1" max="65535" class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700" [value]="m.port ?? 161" (input)="setD('port', +$any($event.target).value || 161)" /></label>
                <label class="block">Wersja SNMP
                  <select class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700" (change)="setD('snmpVersion', $any($event.target).value)">
                    <option value="2c" [selected]="m.snmpVersion === '2c'">v2c</option>
                    <option value="1" [selected]="m.snmpVersion === '1'">v1</option>
                  </select></label>
                <label class="block md:col-span-2">Community string
                  <input class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700 font-mono" [value]="m.community" (input)="setD('community', $any($event.target).value)" placeholder="puste = dobierz automatycznie (public, dom…)" />
                  <span appHint class="block text-[11px] text-slate-500 mt-1">Zostaw puste, a panel sam sprawdzi {{ communityCount }} popularnych community stringów i zapamięta ten, na który urządzenie odpowie.</span></label>
                <label class="block md:col-span-3">OID do odczytu
                  <input class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700 font-mono" [value]="m.snmpOid" (input)="setD('snmpOid', $any($event.target).value)" list="snmp-oids" placeholder="1.3.6.1.2.1.1.3.0" />
                  <datalist id="snmp-oids">@for (o of commonOids; track o.oid) { <option [value]="o.oid">{{ o.label }}</option> }</datalist>
                  <span class="block text-[11px] text-slate-500 mt-1">Popularne: @for (o of commonOids; track o.oid) {<button type="button" class="underline hover:text-sky-400 mr-2" (click)="setD('snmpOid', o.oid)">{{ o.label }}</button>}</span></label>
                <label class="block">Warunek
                  <select class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700" (change)="setD('snmpOperator', $any($event.target).value)">
                    @for (o of snmpOperators; track o.value) { <option [value]="o.value" [selected]="m.snmpOperator === o.value">{{ o.label }}</option> }
                  </select></label>
                @if (m.snmpOperator !== 'present') {
                  <label class="block md:col-span-2">Wartość
                    <input class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700 font-mono" [value]="m.expectedValue" (input)="setD('expectedValue', $any($event.target).value)" placeholder="np. 50 albo ok" /></label>
                }
              </div>
            }

            @if (m.type !== 'snmp' && m.type !== 'push') {
              <div class="rounded-lg border border-slate-800 p-3 space-y-3">
                <label class="flex items-center gap-2 font-medium"><input type="checkbox" class="accent-cyan-500" [checked]="m.snmpRead" (change)="setD('snmpRead', $any($event.target).checked)" />Odczytuj też dane po SNMP</label>
                @if (m.snmpRead) {
                  <p class="text-[11px] text-slate-500">Po zwykłym sprawdzeniu panel odczyta z tego samego urządzenia wartość OID i dopisze ją do statusu. Działa, gdy urządzenie ma włączony agent SNMP (np. serwery Proxmox: community „public").</p>
                  <div class="grid md:grid-cols-3 gap-3">
                    <label class="block">Port SNMP
                      <input type="number" min="1" max="65535" class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700" [value]="m.snmpPort" (input)="setD('snmpPort', +$any($event.target).value || 161)" /></label>
                    <label class="block">Wersja SNMP
                      <select class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700" (change)="setD('snmpVersion', $any($event.target).value)">
                        <option value="2c" [selected]="m.snmpVersion === '2c'">v2c</option>
                        <option value="1" [selected]="m.snmpVersion === '1'">v1</option>
                      </select></label>
                    <label class="block">Community string
                      <input class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700 font-mono" [value]="m.community" (input)="setD('community', $any($event.target).value)" placeholder="puste = automatycznie" />
                      <span appHint class="block text-[11px] text-slate-500 mt-1">Puste = panel sprawdzi {{ communityCount }} popularnych stringów i zapamięta trafiony.</span></label>
                    <label class="block md:col-span-3">OID do odczytu
                      <input class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700 font-mono" [value]="m.snmpOid" (input)="setD('snmpOid', $any($event.target).value)" list="snmp-oids-add" placeholder="1.3.6.1.2.1.1.3.0" />
                      <datalist id="snmp-oids-add">@for (o of commonOids; track o.oid) { <option [value]="o.oid">{{ o.label }}</option> }</datalist>
                      <span class="block text-[11px] text-slate-500 mt-1">Popularne: @for (o of commonOids; track o.oid) {<button type="button" class="underline hover:text-sky-400 mr-2" (click)="setD('snmpOid', o.oid)">{{ o.label }}</button>}</span></label>
                    <label class="block">Warunek
                      <select class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700" (change)="setD('snmpOperator', $any($event.target).value)">
                        @for (o of snmpOperators; track o.value) { <option [value]="o.value" [selected]="m.snmpOperator === o.value">{{ o.label }}</option> }
                      </select></label>
                    @if (m.snmpOperator !== 'present') {
                      <label class="block md:col-span-2">Wartość
                        <input class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700 font-mono" [value]="m.snmpExpected" (input)="setD('snmpExpected', $any($event.target).value)" placeholder="np. 50 albo ok" /></label>
                    }
                  </div>
                }
              </div>
            }

            <div class="grid grid-cols-2 md:grid-cols-4 gap-3">
              <label class="block">{{ m.type === 'push' ? 'Oczekuj zgłoszenia co (s)' : 'Sprawdzaj co (s)' }}
                <input type="number" min="20" class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700" [value]="m.interval" (input)="setD('interval', +$any($event.target).value)" /></label>
              <label class="block">Ponowne próby
                <input type="number" min="0" max="10" class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700" [value]="m.retries" (input)="setD('retries', +$any($event.target).value)" /></label>
              <label class="block">Odstęp prób (s)
                <input type="number" min="20" class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700" [value]="m.retryInterval" (input)="setD('retryInterval', +$any($event.target).value)" /></label>
              @if (m.type !== 'push') {
                <label class="block">Limit czasu (s)
                  <input type="number" min="1" max="60" class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700" [value]="m.timeout" (input)="setD('timeout', +$any($event.target).value)" /></label>
              }
            </div>
            <div class="flex flex-wrap gap-4 items-center">
              <label class="flex items-center gap-2"><input type="checkbox" class="accent-cyan-500" [checked]="m.notify" (change)="setD('notify', $any($event.target).checked)" />Powiadamiaj (e-mail, Telegram, push)</label>
              <label class="flex items-center gap-2">Przypominaj o awarii co
                <input type="number" min="0" class="w-16 px-2 py-1 rounded-lg bg-slate-950 border border-slate-700" [value]="m.resendMinutes" (input)="setD('resendMinutes', +$any($event.target).value)" /> min (0 = nie)</label>
              <label class="flex items-center gap-2" title="Np. port, który ma być zamknięty, albo host, który ma nie odpowiadać"><input type="checkbox" [checked]="m.upsideDown" (change)="setD('upsideDown', $any($event.target).checked)" />Odwróć wynik</label>
              <label class="flex items-center gap-2"><input type="checkbox" [checked]="m.enabled" (change)="setD('enabled', $any($event.target).checked)" />Aktywny</label>
            </div>
            <label class="block">Opis (opcjonalnie)
              <input class="w-full mt-1 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700" [value]="m.description" (input)="setD('description', $any($event.target).value)" /></label>
            @if (draftErr()) { <p class="text-xs text-rose-300">{{ draftErr() }}</p> }
            <div class="flex gap-2 justify-end">
              <button (click)="draft.set(null)" class="px-3 py-1.5 rounded-lg border border-slate-700 text-slate-300 cursor-pointer">Anuluj</button>
              <button (click)="saveDraft()" [disabled]="busy()" class="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold disabled:opacity-50 cursor-pointer">Zapisz</button>
            </div>
          </div>
        </div>
      }
    </div>
  `,
})
export class UptimeView {
  private readonly http = inject(HttpClient);
  private readonly confirm = inject(ConfirmDialog);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  private readonly origin = this.browser ? location.origin : '';

  readonly chartW = W;
  readonly chartH = H;
  readonly types = MONITOR_TYPES;
  readonly snmpOperators = SNMP_OPERATORS;
  readonly commonOids = COMMON_OID_HINTS;
  readonly communityCount = SNMP_COMMUNITY_COUNT;
  readonly methods = HTTP_METHODS;
  readonly dnsTypes = DNS_TYPES;

  readonly data = signal<UptimeOverview | null>(null);
  readonly speeds = signal<SpeedResult[]>([]);
  readonly history = signal<Heartbeat[]>([]);
  readonly openId = signal<string | null>(null);
  readonly draft = signal<UptimeMonitor | null>(null);
  readonly draftErr = signal('');
  readonly sDraft = signal<UptimeSettings | null>(null);
  readonly showSettings = signal(false);
  readonly busy = signal(false);
  readonly checking = signal<string | null>(null);
  readonly speedLocal = signal(false);
  readonly msg = signal('');
  readonly msgErr = signal(false);

  readonly speedRunning = computed(() => this.speedLocal() || !!this.data()?.speed.running);

  readonly counts = computed(() => {
    const d = this.data();
    if (!d) return null;
    const c = { up: 0, down: 0, pending: 0, paused: 0 };
    for (const m of d.monitors) {
      if (!m.enabled) {
        c.paused++;
        continue;
      }
      const s = d.statuses.find((x) => x.id === m.id)?.status;
      if (s === 1) c.up++;
      else if (s === 0) c.down++;
      else if (s === 2) c.pending++;
    }
    return c;
  });

  readonly probes = computed<LinkProbe[]>(() => {
    const l = this.data()?.link;
    if (!l) return [];
    return [l.gateway, ...l.targets, l.dns, l.http].filter((p): p is LinkProbe => !!p);
  });

  readonly linkRows = computed(() => {
    const b = this.data()?.linkBeats;
    if (!b) return [];
    return [
      { label: 'Router', beats: b.gateway },
      { label: 'Internet', beats: b.internet },
      { label: 'DNS', beats: b.dns },
    ];
  });

  readonly speedChart = computed(() => {
    const list = this.speeds().filter((s) => s.download !== null && s.upload !== null);
    if (list.length < 2) return null;
    const t0 = list[0].ts;
    const t1 = Date.now();
    const max = Math.max(...list.map((s) => Math.max(s.download!, s.upload!))) * 1.1 || 1;
    const x = (t: number) => ((t - t0) / Math.max(1, t1 - t0)) * W;
    const y = (v: number) => H - (v / max) * (H - 4);
    const path = (k: 'download' | 'upload') => list.map((s, i) => `${i ? 'L' : 'M'}${x(s.ts).toFixed(1)},${y(s[k]!).toFixed(1)}`).join(' ');
    return { down: path('download'), up: path('upload'), max: Math.round(max / 1.1), from: new Date(t0).toLocaleDateString('pl-PL') };
  });

  readonly pingChart = computed(() => {
    const list = this.history();
    if (list.length < 2) return null;
    const t1 = Date.now();
    const t0 = t1 - 24 * 3600_000;
    const pings = list.filter((b) => b.ping !== null && b.status !== 0);
    const max = Math.max(1, ...pings.map((b) => b.ping!)) * 1.1;
    const x = (t: number) => ((t - t0) / (t1 - t0)) * W;
    const y = (v: number) => H - (v / max) * (H - 4);
    let path = '';
    let prev: Heartbeat | null = null;
    for (const b of list) {
      if (b.ping === null || b.status === 0) {
        prev = null;
        continue;
      }
      path += `${prev ? 'L' : 'M'}${x(b.ts).toFixed(1)},${y(b.ping).toFixed(1)} `;
      prev = b;
    }
    return { path, downs: list.filter((b) => b.status === 0).map((b) => x(b.ts)), max: Math.round(max / 1.1) };
  });

  constructor() {
    if (!this.browser) return;
    void this.load();
    void this.loadSpeeds();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void this.load();
    }, 15_000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }

  async load(): Promise<void> {
    try {
      const d = await firstValueFrom(this.http.get<UptimeOverview>('/api/uptime'));
      this.data.set(d);
      if (!this.showSettings()) this.sDraft.set({ ...d.settings, linkTargets: [...d.settings.linkTargets] });
      const open = this.openId();
      if (open) void this.loadHistory(open);
    } catch (err) {
      this.flash(this.errText(err), true);
    }
  }

  private async loadSpeeds(): Promise<void> {
    try {
      const r = await firstValueFrom(this.http.get<{ results: SpeedResult[] }>('/api/uptime/speedtests?days=30'));
      this.speeds.set(r.results);
    } catch {
      /* wykres jest dodatkiem */
    }
  }

  private async loadHistory(id: string): Promise<void> {
    try {
      const r = await firstValueFrom(this.http.get<{ beats: Heartbeat[] }>(`/api/uptime/monitors/${id}/history?hours=24`));
      if (this.openId() === id) this.history.set(r.beats);
    } catch {
      this.history.set([]);
    }
  }

  statusOf(id: string): MonitorStatus | undefined {
    return this.data()?.statuses.find((s) => s.id === id);
  }

  toggleOpen(id: string): void {
    if (this.openId() === id) {
      this.openId.set(null);
      return;
    }
    this.openId.set(id);
    this.history.set([]);
    void this.loadHistory(id);
  }

  // --- monitory ---

  add(): void {
    this.draftErr.set('');
    this.draft.set(newMonitor('http'));
  }

  edit(m: UptimeMonitor): void {
    this.draftErr.set('');
    this.draft.set({ ...m });
  }

  setD<K extends keyof UptimeMonitor>(k: K, v: UptimeMonitor[K]): void {
    const d = this.draft();
    if (!d) return;
    const next = { ...d, [k]: v };
    if (k === 'type' && (v === 'http' || v === 'keyword' || v === 'json') && !next.url) next.url = 'https://';
    this.draft.set(next);
  }

  async saveDraft(): Promise<void> {
    const m = this.draft();
    if (!m) return;
    this.busy.set(true);
    this.draftErr.set('');
    try {
      const req = m.id ? this.http.put(`/api/uptime/monitors/${m.id}`, m) : this.http.post('/api/uptime/monitors', m);
      await firstValueFrom(req);
      this.draft.set(null);
      this.flash(m.id ? `Zapisano „${m.name}”.` : `Dodano „${m.name}” — pierwsze sprawdzenie za chwilę.`);
      setTimeout(() => void this.load(), 1500);
      await this.load();
    } catch (err) {
      this.draftErr.set(this.errText(err));
    } finally {
      this.busy.set(false);
    }
  }

  async check(m: UptimeMonitor): Promise<void> {
    this.checking.set(m.id);
    try {
      await firstValueFrom(this.http.post(`/api/uptime/monitors/${m.id}/check`, {}));
      await this.load();
      if (this.openId() === m.id) void this.loadHistory(m.id);
    } catch (err) {
      this.flash(this.errText(err), true);
    } finally {
      this.checking.set(null);
    }
  }

  async pause(m: UptimeMonitor): Promise<void> {
    try {
      await firstValueFrom(this.http.put(`/api/uptime/monitors/${m.id}`, { ...m, enabled: !m.enabled }));
      await this.load();
    } catch (err) {
      this.flash(this.errText(err), true);
    }
  }

  async remove(m: UptimeMonitor): Promise<void> {
    const ok = await this.confirm.ask({ title: `Usunąć monitor „${m.name}”?`, message: 'Historia sprawdzeń zostanie usunięta.', confirmLabel: 'Usuń', danger: true });
    if (!ok) return;
    try {
      await firstValueFrom(this.http.delete(`/api/uptime/monitors/${m.id}`));
      await this.load();
    } catch (err) {
      this.flash(this.errText(err), true);
    }
  }

  // --- łącze i prędkość ---

  async checkLink(): Promise<void> {
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.post('/api/uptime/link/check', {}));
      await this.load();
    } catch (err) {
      this.flash(this.errText(err), true);
    } finally {
      this.busy.set(false);
    }
  }

  async speedtest(): Promise<void> {
    this.speedLocal.set(true);
    try {
      const r = await firstValueFrom(this.http.post<{ result: SpeedResult }>('/api/uptime/speedtest', {}));
      if (r.result.error) this.flash(`Pomiar nieudany: ${r.result.error}`, true);
      else this.flash(`Pobieranie ${r.result.download} Mb/s, wysyłanie ${r.result.upload} Mb/s, ping ${r.result.ping} ms.`);
      await Promise.all([this.load(), this.loadSpeeds()]);
    } catch (err) {
      this.flash(this.errText(err), true);
    } finally {
      this.speedLocal.set(false);
    }
  }

  // --- ustawienia ---

  setS<K extends keyof UptimeSettings>(k: K, v: UptimeSettings[K]): void {
    const s = this.sDraft();
    if (s) this.sDraft.set({ ...s, [k]: v });
  }

  setTargets(v: string): void {
    this.setS('linkTargets', v.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean));
  }

  async saveSettings(): Promise<void> {
    const s = this.sDraft();
    if (!s) return;
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.put('/api/uptime/settings', s));
      this.showSettings.set(false);
      this.flash('Zapisano ustawienia.');
      await this.load();
    } catch (err) {
      this.flash(this.errText(err), true);
    } finally {
      this.busy.set(false);
    }
  }

  // --- wygląd ---

  padBeats(beats: Heartbeat[], n = 60): (Heartbeat | null)[] {
    const list = beats.slice(-n);
    return [...Array<null>(Math.max(0, n - list.length)).fill(null), ...list];
  }

  beatClass(b: Heartbeat | null): string {
    if (!b) return 'bg-slate-800';
    return b.status === 1 ? 'bg-emerald-500' : b.status === 2 ? 'bg-amber-400' : 'bg-rose-500';
  }

  beatTitle(b: Heartbeat | null): string {
    if (!b) return '';
    return `${this.when(b.ts)} — ${b.msg}${b.ping !== null ? ` (${b.ping} ms)` : ''}`;
  }

  pillText(m: UptimeMonitor, st: MonitorStatus | undefined): string {
    if (!m.enabled) return 'Pauza';
    if (!st || st.status === null) return '…';
    return st.status === 1 ? 'Działa' : st.status === 2 ? 'Próba' : 'Awaria';
  }

  pillClass(m: UptimeMonitor, st: MonitorStatus | undefined): string {
    if (!m.enabled || !st || st.status === null) return 'bg-slate-700 text-slate-300';
    return st.status === 1 ? 'bg-emerald-600 text-white' : st.status === 2 ? 'bg-amber-500 text-slate-900' : 'bg-rose-600 text-white';
  }

  pctClass(v: number | null): string {
    if (v === null) return 'text-slate-500';
    return v >= 99.5 ? 'text-emerald-400' : v >= 95 ? 'text-amber-300' : 'text-rose-400';
  }

  linkLabel(s: string | null): string {
    return s === 'up' ? 'Działa' : s === 'degraded' ? 'Problemy' : s === 'down' ? 'Brak internetu' : 'Sprawdzam…';
  }

  linkBadge(s: string | null): string {
    return s === 'up' ? 'bg-emerald-600 text-white' : s === 'degraded' ? 'bg-amber-500 text-slate-900' : s === 'down' ? 'bg-rose-600 text-white' : 'bg-slate-700 text-slate-300';
  }

  typeLabel(m: UptimeMonitor): string {
    return MONITOR_TYPES.find((t) => t.value === m.type)?.label ?? m.type;
  }

  typeHint(m: UptimeMonitor): string {
    return MONITOR_TYPES.find((t) => t.value === m.type)?.hint ?? '';
  }

  isHttp(m: UptimeMonitor): boolean {
    return m.type === 'http' || m.type === 'keyword' || m.type === 'json';
  }

  target(m: UptimeMonitor): string {
    if (this.isHttp(m)) return m.url;
    if (m.type === 'push') return `zgłoszenie co ≤ ${m.interval} s`;
    if (m.type === 'dns') return `${m.hostname} (${m.dnsType}${m.dnsServer ? ` @ ${m.dnsServer}` : ''})`;
    if (m.type === 'snmp') return `SNMP ${m.hostname} · ${m.snmpOid}`;
    return `${m.hostname}${m.type === 'tcp' && m.port ? `:${m.port}` : ''}`;
  }

  pushUrl(m: UptimeMonitor): string {
    return `${this.origin}/api/uptime/push/${m.pushToken}?status=up&msg=OK&ping=`;
  }

  when(ts: number): string {
    return new Date(ts).toLocaleString('pl-PL', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  duration(ms: number): string {
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s} s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m} min`;
    const h = Math.floor(m / 60);
    return h < 48 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} dni`;
  }

  ago(ts: number): string {
    return `${this.duration(Date.now() - ts)} (${this.when(ts)})`;
  }

  private flash(text: string, err = false): void {
    this.msg.set(text);
    this.msgErr.set(err);
    setTimeout(() => {
      if (this.msg() === text) this.msg.set('');
    }, 6000);
  }

  private errText(err: unknown): string {
    if (err instanceof HttpErrorResponse) {
      const b = err.error as { message?: string; detail?: string } | null;
      return b?.message ?? b?.detail ?? err.message;
    }
    return err instanceof Error ? err.message : String(err);
  }
}

