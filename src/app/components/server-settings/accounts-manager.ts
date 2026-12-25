import { ChangeDetectionStrategy, Component, PLATFORM_ID, computed, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { Icon } from '../../utils/icon';
import { Auth, type AccountRole, type ApiToken, type PanelAccount, type PanelSession } from '../../services/auth';
import { ConfirmDialog } from '../../services/confirm-dialog';
import { formatEuropeanDateTime } from '../../utils/date-format';
import { Rooms } from '../../services/rooms';
import { ACCESS_SECTIONS, ACCESS_SECTION_LABELS, type AccessSection, type AccountAccess } from '../../models/access.models';
import { HelpIcon } from '../help-icon/help-icon';

/** Rola w formularzu: użytkownik z ograniczeniem to osobna pozycja („wybrane pomieszczenia”). */
type NewRole = AccountRole | 'restricted';

/** Konta panelu: własne hasło i sesje, a dla administratora — lista kont. */
@Component({
  selector: 'app-accounts-manager',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, HelpIcon],
  styles: [
    `
      .inp {
        width: 100%;
        padding: 0.5rem 0.75rem;
        border-radius: 0.6rem;
        background: #020617;
        border: 1px solid #334155;
        color: #fff;
        font-size: 0.8rem;
        outline: none;
      }
      .inp:focus {
        border-color: #06b6d4;
      }
      .lbl {
        display: block;
        font-size: 0.68rem;
        font-weight: 600;
        color: #94a3b8;
        margin-bottom: 0.25rem;
      }
    `,
  ],
  template: `
    <div class="space-y-5">
      @if (msg(); as m) {
        <div
          class="p-3 rounded-xl text-xs border flex items-center gap-2"
          [class]="m.ok ? 'bg-emerald-950/40 border-emerald-800/60 text-emerald-200' : 'bg-rose-950/40 border-rose-800/60 text-rose-200'"
        >
          <mat-icon class="!text-base !w-4 !h-4 shrink-0">{{ m.ok ? 'check_circle' : 'error' }}</mat-icon>{{ m.text }}
        </div>
      }

      @if (!auth.enabled()) {
        <!-- Panel bez kont: każdy w sieci ma pełny dostęp -->
        <section class="p-5 rounded-2xl bg-amber-950/30 border border-amber-700/50 space-y-4">
          <div class="flex items-start gap-3">
            <mat-icon class="text-amber-400 shrink-0">lock_open</mat-icon>
            <div>
              <h3 class="text-sm font-bold text-white">Logowanie jest wyłączone</h3>
              <p class="text-xs text-amber-200/80 mt-1 leading-relaxed">
                Panel jest otwarty dla każdego w sieci, łącznie z kopią zapasową z kluczami urządzeń. Utwórz konto
                administratora — od tej chwili panel będzie wymagał zalogowania (Ty zostaniesz zalogowany od razu).
              </p>
            </div>
          </div>
          <div class="grid sm:grid-cols-3 gap-3">
            <div><span class="lbl">Login</span><input class="inp" autocomplete="username" [value]="newName()" (input)="newName.set($any($event.target).value)" /></div>
            <div><span class="lbl">Hasło (min. {{ auth.minPassword() }} znaków)</span><input class="inp" type="password" autocomplete="new-password" [value]="newPass()" (input)="newPass.set($any($event.target).value)" /></div>
            <div><span class="lbl">Powtórz hasło</span><input class="inp" type="password" autocomplete="new-password" [value]="newPass2()" (input)="newPass2.set($any($event.target).value)" /></div>
          </div>
          <button (click)="createUser('admin')" [disabled]="busy()" class="px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-slate-950 text-xs font-bold cursor-pointer">
            Utwórz administratora i włącz logowanie
          </button>
        </section>
      } @else {
        <!-- Moje konto -->
        <section class="p-5 rounded-2xl bg-slate-900/80 border border-slate-800 space-y-4">
          <div class="flex items-center justify-between gap-3 flex-wrap">
            <div class="flex items-center gap-3">
              <span class="w-10 h-10 rounded-xl bg-cyan-950 border border-cyan-800 flex items-center justify-center text-cyan-300 font-black uppercase">
                {{ (auth.user()?.username || '?').slice(0, 1) }}
              </span>
              <div>
                <div class="text-sm font-bold text-white">{{ auth.user()?.username }}</div>
                <div class="text-[11px] text-slate-400">{{ auth.user()?.role === 'admin' ? 'Administrator' : auth.user()?.access ? 'Wybrane pomieszczenia: ' + accessSummary(auth.user()?.access) : 'Użytkownik' }}</div>
              </div>
            </div>
            <button (click)="auth.logout()" class="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-slate-200 cursor-pointer">
              <mat-icon class="!text-base !w-4 !h-4">logout</mat-icon>Wyloguj
            </button>
          </div>

          <div class="border-t border-slate-800 pt-4">
            <h4 class="text-xs font-bold text-slate-200 mb-3">Zmiana hasła</h4>
            <div class="grid sm:grid-cols-3 gap-3">
              <div><span class="lbl">Obecne hasło</span><input class="inp" type="password" autocomplete="current-password" [value]="curPass()" (input)="curPass.set($any($event.target).value)" /></div>
              <div><span class="lbl">Nowe hasło (min. {{ auth.minPassword() }})</span><input class="inp" type="password" autocomplete="new-password" [value]="myPass()" (input)="myPass.set($any($event.target).value)" /></div>
              <div><span class="lbl">Powtórz nowe hasło</span><input class="inp" type="password" autocomplete="new-password" [value]="myPass2()" (input)="myPass2.set($any($event.target).value)" /></div>
            </div>
            <div class="flex items-center gap-3 mt-3 flex-wrap">
              <button (click)="changeMyPassword()" [disabled]="busy()" class="px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white text-xs font-bold cursor-pointer">Zmień hasło</button>
              <span class="text-[11px] text-slate-500">Pozostałe urządzenia zostaną wylogowane.</span>
            </div>
          </div>

          <div class="border-t border-slate-800 pt-4">
            <h4 class="text-xs font-bold text-slate-200 mb-2">Zalogowane urządzenia</h4>
            <div class="space-y-1.5">
              @for (s of sessions(); track s.id) {
                <div class="flex items-center gap-3 p-2.5 rounded-xl bg-slate-950/70 border border-slate-800 text-xs">
                  <mat-icon class="!text-base !w-4 !h-4 text-slate-400 shrink-0">{{ deviceIcon(s.user_agent) }}</mat-icon>
                  <div class="min-w-0 flex-1">
                    <div class="text-slate-200 font-semibold truncate">
                      {{ describeAgent(s.user_agent) }}
                      @if (s.current) {
                        <span class="ml-1 px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 text-[10px]">to urządzenie</span>
                      }
                    </div>
                    <div class="text-[10px] text-slate-500 truncate">{{ s.ip || 'nieznany adres' }} · aktywne {{ fmt(s.last_seen) }}</div>
                  </div>
                  @if (!s.current) {
                    <button (click)="revoke(s)" class="px-2 py-1 rounded-lg bg-slate-800 hover:bg-rose-900/50 border border-slate-700 text-[11px] text-slate-300 cursor-pointer shrink-0">Wyloguj</button>
                  }
                </div>
              } @empty {
                <div class="text-[11px] text-slate-500">Zalogowano nagłówkiem (skrypt) — brak sesji przeglądarki.</div>
              }
            </div>
          </div>

          <div class="border-t border-slate-800 pt-4">
            <h4 class="text-xs font-bold text-slate-200 mb-3 flex items-center gap-1.5"><mat-icon class="!text-base !w-4 !h-4 text-cyan-400">key</mat-icon>Tokeny API<app-help-icon topic="accounts" /></h4>

            @if (freshToken(); as t) {
              <div class="p-3 mb-3 rounded-xl bg-emerald-950/40 border border-emerald-700/50">
                <div class="text-[11px] text-emerald-300 font-semibold mb-1.5">Nowy token — skopiuj teraz, później już go nie zobaczysz:</div>
                <div class="flex items-center gap-2">
                  <code class="flex-1 min-w-0 px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-700 text-[11px] text-emerald-200 font-mono break-all">{{ t }}</code>
                  <button (click)="copyToken(t)" class="shrink-0 px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-bold cursor-pointer flex items-center gap-1">
                    <mat-icon class="!text-sm !w-3.5 !h-3.5">{{ copied() ? 'check' : 'content_copy' }}</mat-icon>{{ copied() ? 'Skopiowano' : 'Kopiuj' }}
                  </button>
                </div>
              </div>
            }

            <div class="space-y-1.5 mb-3">
              @for (t of tokens(); track t.id) {
                <div class="flex items-center gap-3 p-2.5 rounded-xl bg-slate-950/70 border border-slate-800 text-xs">
                  <mat-icon class="!text-base !w-4 !h-4 text-slate-400 shrink-0">key</mat-icon>
                  <div class="min-w-0 flex-1">
                    <div class="text-slate-200 font-semibold truncate">{{ t.name }} <span class="text-slate-500 font-mono font-normal">{{ t.prefix }}…</span></div>
                    <div class="text-[10px] text-slate-500 truncate">utworzony {{ fmt(t.created_at) }} · {{ t.last_used ? 'użyty ' + fmt(t.last_used) : 'jeszcze nieużyty' }}</div>
                  </div>
                  <button (click)="revokeToken(t)" class="px-2 py-1 rounded-lg bg-slate-800 hover:bg-rose-900/50 border border-slate-700 text-[11px] text-slate-300 cursor-pointer shrink-0">Usuń</button>
                </div>
              } @empty {
                <div class="text-[11px] text-slate-500">Brak tokenów.</div>
              }
            </div>

            <div class="flex items-end gap-2 flex-wrap">
              <div class="flex-1 min-w-[12rem]"><span class="lbl">Nazwa (np. „Telefon Emila”)</span><input class="inp" [value]="newTokenName()" (input)="newTokenName.set($any($event.target).value)" (keydown.enter)="createToken()" /></div>
              <button (click)="createToken()" [disabled]="busy()" class="px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white text-xs font-bold cursor-pointer">Utwórz token</button>
            </div>
          </div>
        </section>

        @if (auth.user()?.role === 'admin') {
          <!-- Konta (administrator) -->
          <section class="p-5 rounded-2xl bg-slate-900/80 border border-slate-800 space-y-4">
            <h3 class="text-sm font-bold text-white flex items-center gap-2"><mat-icon class="!text-base !w-5 !h-5 text-cyan-400">group</mat-icon>Konta panelu<app-help-icon topic="accounts" /></h3>
            <div class="space-y-2">
              @for (u of users(); track u.id) {
                <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800 text-xs space-y-2">
                  <div class="flex items-center gap-3 flex-wrap">
                    <div class="min-w-0 flex-1">
                      <div class="text-sm font-bold text-white">
                        {{ u.username }}
                        @if (u.id === auth.user()?.id) {
                          <span class="ml-1 text-[10px] text-slate-500 font-normal">(Ty)</span>
                        }
                      </div>
                      <div class="text-[10px] text-slate-500">ostatnie logowanie: {{ u.last_login ? fmt(u.last_login) : 'nigdy' }}</div>
                      @if (u.role !== 'admin') {
                        <div class="text-[10px] mt-0.5" [class]="u.access ? 'text-amber-300' : 'text-slate-500'">
                          {{ u.access ? 'Dostęp: ' + accessSummary(u.access) : 'Dostęp: cały dom' }}
                        </div>
                      }
                    </div>
                    <select
                      class="inp !w-auto !py-1.5"
                      [value]="u.role"
                      (change)="setRole(u, $any($event.target).value)"
                      aria-label="Rola"
                    >
                      <option value="admin">Administrator</option>
                      <option value="user">Użytkownik</option>
                    </select>
                    @if (u.role !== 'admin') {
                      <button (click)="toggleAccess(u)" class="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] text-slate-200 cursor-pointer flex items-center gap-1">
                        <mat-icon class="!text-sm !w-3.5 !h-3.5">meeting_room</mat-icon>Dostęp
                      </button>
                    }
                    <button (click)="startRename(u)" class="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] text-slate-200 cursor-pointer">Zmień login</button>
                    <button (click)="resetFor.set(resetFor() === u.id ? null : u.id)" class="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] text-slate-200 cursor-pointer">Nowe hasło</button>
                    @if (u.id !== auth.user()?.id) {
                      <button (click)="remove(u)" class="p-1.5 rounded-lg bg-slate-800 hover:bg-rose-900/60 border border-slate-700 text-rose-300 cursor-pointer" title="Usuń konto">
                        <mat-icon class="!text-base !w-4 !h-4">delete</mat-icon>
                      </button>
                    }
                  </div>
                  @if (accessFor()?.id === u.id) {
                    @let ed = accessFor()!;
                    <div class="pt-2 space-y-3 border-t border-slate-800">
                      <div class="flex gap-2 flex-wrap">
                        <button (click)="setLimited(false)" class="px-3 py-1.5 rounded-lg border text-[11px] font-semibold cursor-pointer" [class]="!ed.limited ? 'bg-cyan-600 border-cyan-500 text-white' : 'bg-slate-800 border-slate-700 text-slate-300'">Cały dom</button>
                        <button (click)="setLimited(true)" class="px-3 py-1.5 rounded-lg border text-[11px] font-semibold cursor-pointer" [class]="ed.limited ? 'bg-amber-500 border-amber-400 text-slate-950' : 'bg-slate-800 border-slate-700 text-slate-300'">Tylko wybrane pomieszczenia</button>
                      </div>
                      @if (ed.limited) {
                        <div>
                          <span class="lbl">Pomieszczenia — widzi i steruje tylko urządzeniami z zaznaczonych</span>
                          <div class="flex flex-wrap gap-1.5">
                            @for (r of rooms.list(); track r) {
                              <label class="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border cursor-pointer text-[11px]" [class]="ed.rooms.includes(r) ? 'bg-cyan-950/60 border-cyan-700 text-cyan-100' : 'bg-slate-900 border-slate-700 text-slate-300'">
                                <input type="checkbox" class="accent-cyan-500" [checked]="ed.rooms.includes(r)" (change)="toggleRoom(r)" />{{ r }}
                              </label>
                            } @empty {
                              <span class="text-[11px] text-slate-500">Brak pomieszczeń — dodaj je w Ustawienia serwera → Pomieszczenia.</span>
                            }
                          </div>
                        </div>
                        <div>
                          <span class="lbl">Dodatkowo</span>
                          <div class="grid sm:grid-cols-2 gap-1.5">
                            @for (sec of sections; track sec) {
                              <label class="flex items-start gap-2 p-2 rounded-lg bg-slate-900 border border-slate-700 cursor-pointer text-[11px]">
                                <input type="checkbox" class="accent-cyan-500 mt-0.5" [checked]="ed.sections.includes(sec)" (change)="toggleSection(sec)" />
                                <span><span class="text-slate-100 font-semibold">{{ sectionLabels[sec].label }}</span> <span class="text-slate-500">— {{ sectionLabels[sec].hint }}</span></span>
                              </label>
                            }
                          </div>
                        </div>
                      }
                      <div class="flex gap-2">
                        <button (click)="saveAccess(u)" [disabled]="busy()" class="px-3 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white text-xs font-bold cursor-pointer">Zapisz dostęp</button>
                        <button (click)="accessFor.set(null)" class="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-300 cursor-pointer">Anuluj</button>
                      </div>
                    </div>
                  }
                  @if (resetFor() === u.id) {
                    <div class="flex items-end gap-2 flex-wrap pt-1">
                      <div class="flex-1 min-w-[12rem]"><span class="lbl">Nowe hasło dla {{ u.username }} (min. {{ auth.minPassword() }})</span><input class="inp" type="password" autocomplete="new-password" [value]="resetPass()" (input)="resetPass.set($any($event.target).value)" /></div>
                      <button (click)="resetPassword(u)" [disabled]="busy()" class="px-3 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white text-xs font-bold cursor-pointer">Ustaw</button>
                    </div>
                  }
                  @if (renameFor() === u.id) {
                    <div class="flex items-end gap-2 flex-wrap pt-1">
                      <div class="flex-1 min-w-[12rem]"><span class="lbl">Nowy login dla „{{ u.username }}” (2–32 znaki: litery, cyfry, . _ -)</span><input class="inp" autocomplete="off" [value]="renameVal()" (input)="renameVal.set($any($event.target).value)" (keydown.enter)="rename(u)" /></div>
                      <button (click)="rename(u)" [disabled]="busy()" class="px-3 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white text-xs font-bold cursor-pointer">Zapisz login</button>
                    </div>
                  }
                </div>
              }
            </div>

            <div class="border-t border-slate-800 pt-4">
              <h4 class="text-xs font-bold text-slate-200 mb-3">Dodaj konto</h4>
              <div class="grid sm:grid-cols-4 gap-3">
                <div><span class="lbl">Login</span><input class="inp" autocomplete="off" [value]="newName()" (input)="newName.set($any($event.target).value)" /></div>
                <div><span class="lbl">Hasło (min. {{ auth.minPassword() }})</span><input class="inp" type="password" autocomplete="new-password" [value]="newPass()" (input)="newPass.set($any($event.target).value)" /></div>
                <div><span class="lbl">Powtórz hasło</span><input class="inp" type="password" autocomplete="new-password" [value]="newPass2()" (input)="newPass2.set($any($event.target).value)" /></div>
                <div>
                  <span class="lbl">Rola</span>
                  <select class="inp" [value]="newRole()" (change)="newRole.set($any($event.target).value)">
                    <option value="user">Użytkownik — cały dom</option>
                    <option value="restricted">Użytkownik — wybrane pomieszczenia</option>
                    <option value="admin">Administrator</option>
                  </select>
                </div>
              </div>
              <div class="flex items-center gap-3 mt-3 flex-wrap">
                <button (click)="createUser(newRole())" [disabled]="busy()" class="px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white text-xs font-bold cursor-pointer">Dodaj konto</button>
                <span class="text-[11px] text-slate-500">
                  @if (newRole() === 'restricted') {
                    Po dodaniu wybierzesz pomieszczenia i działy, które konto zobaczy (np. dla dzieci).
                  } @else {
                    Użytkownik steruje domem; konta, kopie zapasowe i aktualizacje zostają dla administratora.
                  }
                </span>
              </div>
            </div>
          </section>
        }
      }
    </div>
  `,
})
export class AccountsManager {
  readonly auth = inject(Auth);
  private readonly confirm = inject(ConfirmDialog);

  readonly users = signal<PanelAccount[]>([]);
  readonly sessions = signal<PanelSession[]>([]);
  readonly tokens = signal<ApiToken[]>([]);
  readonly newTokenName = signal('');
  readonly freshToken = signal<string | null>(null);
  readonly copied = signal(false);
  readonly busy = signal(false);
  readonly msg = signal<{ ok: boolean; text: string } | null>(null);

  readonly newName = signal('');
  readonly newPass = signal('');
  readonly newPass2 = signal('');
  readonly newRole = signal<NewRole>('user');
  readonly rooms = inject(Rooms);
  readonly sections = ACCESS_SECTIONS;
  readonly sectionLabels = ACCESS_SECTION_LABELS;
  /** Edytowany dostęp jednego konta. */
  readonly accessFor = signal<{ id: number; limited: boolean; rooms: string[]; sections: AccessSection[] } | null>(null);
  readonly curPass = signal('');
  readonly myPass = signal('');
  readonly myPass2 = signal('');
  readonly resetFor = signal<number | null>(null);
  readonly resetPass = signal('');
  readonly renameFor = signal<number | null>(null);
  readonly renameVal = signal('');

  readonly isAdmin = computed(() => this.auth.user()?.role === 'admin');

  constructor() {
    if (isPlatformBrowser(inject(PLATFORM_ID))) void this.reload();
  }

  async reload(): Promise<void> {
    await this.auth.refresh();
    if (!this.auth.enabled()) return;
    this.sessions.set(await this.auth.sessions().catch(() => []));
    this.tokens.set(await this.auth.tokens().catch(() => []));
    if (this.isAdmin()) this.users.set(await this.auth.users().catch(() => []));
  }

  fmt(ts: number): string {
    return formatEuropeanDateTime(new Date(ts).toISOString());
  }

  describeAgent(ua: string | null): string {
    if (!ua) return 'Nieznane urządzenie';
    const os = /Android/i.test(ua) ? 'Android' : /iPhone|iPad/i.test(ua) ? 'iOS' : /Windows/i.test(ua) ? 'Windows' : /Mac OS/i.test(ua) ? 'macOS' : /Linux/i.test(ua) ? 'Linux' : '';
    const br = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /curl|python|node/i.test(ua) ? 'Skrypt' : 'Przeglądarka';
    return os ? `${br} · ${os}` : br;
  }

  deviceIcon(ua: string | null): string {
    return ua && /Android|iPhone|Mobile/i.test(ua) ? 'smartphone' : 'computer';
  }

  private say(ok: boolean, text: string): void {
    this.msg.set({ ok, text });
  }

  private async run(fn: () => Promise<{ success: boolean; message?: string }>, okText: string): Promise<boolean> {
    this.busy.set(true);
    try {
      const res = await fn();
      this.say(res.success, res.success ? okText : res.message || 'Nie udało się.');
      return res.success;
    } finally {
      this.busy.set(false);
    }
  }

  async createUser(role: NewRole): Promise<void> {
    if (this.newPass() !== this.newPass2()) return this.say(false, 'Hasła nie są takie same.');
    const first = !this.auth.enabled();
    const limited = role === 'restricted';
    let created: PanelAccount | undefined;
    const ok = await this.run(
      async () => {
        const res = await this.auth.createUser(this.newName(), this.newPass(), limited ? 'user' : role, limited ? { rooms: [], sections: [] } : null);
        created = (res as { user?: PanelAccount }).user;
        return res;
      },
      first ? 'Logowanie włączone — jesteś zalogowany jako administrator.' : limited ? `Dodano konto „${this.newName()}” — zaznacz pomieszczenia, które ma widzieć.` : `Dodano konto „${this.newName()}”.`,
    );
    if (!ok) return;
    this.newName.set('');
    this.newPass.set('');
    this.newPass2.set('');
    await this.reload();
    if (limited && created) this.toggleAccess(created);
  }

  /** Krótki opis dostępu: „Pokój Oli, Łazienka · Pogoda”. */
  accessSummary(a: AccountAccess | null | undefined): string {
    if (!a) return 'cały dom';
    const rooms = a.rooms.length ? a.rooms.join(', ') : 'żadne pomieszczenie';
    const extra = a.sections.map((s) => ACCESS_SECTION_LABELS[s].label);
    return extra.length ? `${rooms} · ${extra.join(', ')}` : rooms;
  }

  toggleAccess(u: PanelAccount): void {
    if (this.accessFor()?.id === u.id) return this.accessFor.set(null);
    void this.rooms.load();
    this.accessFor.set({ id: u.id, limited: !!u.access, rooms: [...(u.access?.rooms ?? [])], sections: [...(u.access?.sections ?? [])] });
  }

  setLimited(limited: boolean): void {
    this.accessFor.update((e) => (e ? { ...e, limited } : e));
  }

  toggleRoom(room: string): void {
    this.accessFor.update((e) => (e ? { ...e, rooms: e.rooms.includes(room) ? e.rooms.filter((r) => r !== room) : [...e.rooms, room] } : e));
  }

  toggleSection(sec: AccessSection): void {
    this.accessFor.update((e) => (e ? { ...e, sections: e.sections.includes(sec) ? e.sections.filter((s) => s !== sec) : [...e.sections, sec] } : e));
  }

  async saveAccess(u: PanelAccount): Promise<void> {
    const ed = this.accessFor();
    if (!ed) return;
    const access: AccountAccess | null = ed.limited ? { rooms: ed.rooms, sections: ed.sections } : null;
    const ok = await this.run(
      () => this.auth.updateUser(u.id, { access }),
      access ? `„${u.username}” widzi teraz: ${this.accessSummary(access)}.` : `„${u.username}” ma dostęp do całego domu.`,
    );
    if (ok) this.accessFor.set(null);
    await this.reload();
  }

  async changeMyPassword(): Promise<void> {
    if (this.myPass() !== this.myPass2()) return this.say(false, 'Nowe hasła nie są takie same.');
    const ok = await this.run(() => this.auth.changePassword(this.curPass(), this.myPass()), 'Hasło zmienione. Inne urządzenia zostały wylogowane.');
    if (!ok) return;
    this.curPass.set('');
    this.myPass.set('');
    this.myPass2.set('');
    await this.reload();
  }

  async setRole(u: PanelAccount, role: AccountRole): Promise<void> {
    const ok = await this.run(() => this.auth.updateUser(u.id, { role }), `„${u.username}” ma teraz rolę: ${role === 'admin' ? 'administrator' : 'użytkownik'}.`);
    await this.reload();
    if (ok && u.id === this.auth.user()?.id && role !== 'admin') this.users.set([]);
  }

  async resetPassword(u: PanelAccount): Promise<void> {
    const ok = await this.run(() => this.auth.updateUser(u.id, { password: this.resetPass() }), `Ustawiono nowe hasło dla „${u.username}”. Jego urządzenia zostały wylogowane.`);
    if (!ok) return;
    this.resetPass.set('');
    this.resetFor.set(null);
    await this.reload();
  }

  startRename(u: PanelAccount): void {
    if (this.renameFor() === u.id) return this.renameFor.set(null);
    this.renameVal.set(u.username);
    this.renameFor.set(u.id);
  }

  async rename(u: PanelAccount): Promise<void> {
    const name = this.renameVal().trim();
    if (!name || name === u.username) return this.renameFor.set(null);
    const ok = await this.run(() => this.auth.updateUser(u.id, { username: name }), `Login „${u.username}” zmieniony na „${name}”.`);
    if (!ok) return;
    this.renameFor.set(null);
    await this.reload();
  }

  async remove(u: PanelAccount): Promise<void> {
    const sure = await this.confirm.ask({
      title: `Usunąć konto „${u.username}”?`,
      message: 'Wszystkie jego urządzenia zostaną wylogowane.',
      confirmLabel: 'Usuń konto',
      danger: true,
    });
    if (!sure) return;
    await this.run(() => this.auth.deleteUser(u.id), `Usunięto konto „${u.username}”.`);
    await this.reload();
  }

  async revoke(s: PanelSession): Promise<void> {
    await this.run(() => this.auth.revokeSession(s.id), 'Urządzenie wylogowane.');
    await this.reload();
  }

  async createToken(): Promise<void> {
    this.busy.set(true);
    try {
      const res = await this.auth.createToken(this.newTokenName());
      if (res.success && res.token) {
        this.freshToken.set(res.token);
        this.copied.set(false);
        this.newTokenName.set('');
        this.say(true, 'Token utworzony — skopiuj go teraz, bo później go nie zobaczysz.');
        this.tokens.set(await this.auth.tokens().catch(() => []));
      } else {
        this.say(false, res.message || 'Nie udało się utworzyć tokenu.');
      }
    } finally {
      this.busy.set(false);
    }
  }

  async revokeToken(t: ApiToken): Promise<void> {
    const sure = await this.confirm.ask({
      title: `Usunąć token „${t.name}”?`,
      message: 'Urządzenia używające tego tokenu natychmiast stracą dostęp.',
      confirmLabel: 'Usuń token',
      danger: true,
    });
    if (!sure) return;
    this.freshToken.set(null);
    await this.run(() => this.auth.revokeToken(t.id), `Token „${t.name}” usunięty.`);
    this.tokens.set(await this.auth.tokens().catch(() => []));
  }

  async copyToken(token: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(token);
      this.copied.set(true);
    } catch {
      this.say(false, 'Nie udało się skopiować — zaznacz token i skopiuj ręcznie.');
    }
  }
}
