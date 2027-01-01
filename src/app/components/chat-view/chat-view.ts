import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, PLATFORM_ID, computed, inject, signal, viewChild } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { Icon } from '../../utils/icon';
import { Chat } from '../../services/chat';
import { Assistant } from '../../services/assistant';
import { AssistantView } from './assistant-view';
import { compressImage } from '../../utils/image-compress';
import type { ChatMediaKind, ChatMessage, ChatThread } from '../../models/chat.models';

/**
 * Komunikator rodzinny: po lewej lista rozmów (grupa „wszyscy" + czaty 1:1),
 * po prawej wybrana rozmowa z polem pisania. Live = odpytywanie (lista 10 s, otwarty wątek 4 s).
 */
@Component({
  selector: 'app-chat-view',
  standalone: true,
  imports: [FormsModule, Icon, AssistantView],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (threads().length === 0) {
      <div class="flex h-full min-h-[320px] flex-col items-center justify-center gap-3 text-center text-slate-400">
        <mat-icon class="!w-10 !h-10 text-4xl text-slate-600">forum</mat-icon>
        <p class="text-sm">Czat rodzinny wymaga zalogowanego konta.</p>
      </div>
    } @else {
      <div class="@container/chat h-full min-h-0">
      <div class="flex flex-col @2xl:flex-row gap-3 h-full min-h-0">
        <!-- Lista rozmów -->
        <div class="@2xl:w-64 shrink-0 flex @2xl:flex-col gap-2 overflow-x-auto @2xl:overflow-y-auto pb-1 @2xl:pb-0 @2xl:pr-1">
          @for (t of threads(); track t.thread) {
            <button
              type="button"
              (click)="open(t.thread)"
              class="shrink-0 @2xl:w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl border text-left transition-colors cursor-pointer"
              [class.bg-slate-800]="selected() === t.thread"
              [class.border-slate-600]="selected() === t.thread"
              [class.border-transparent]="selected() !== t.thread"
              [class.bg-slate-900]="selected() !== t.thread"
              [class.hover:bg-slate-800]="selected() !== t.thread"
            >
              <span
                class="w-8 h-8 shrink-0 rounded-full flex items-center justify-center"
                [class.bg-sky-500]="t.kind === 'group'"
                [class.bg-slate-700]="t.kind !== 'group'"
              >
                <mat-icon class="text-base !w-[18px] !h-[18px] text-white">{{ t.kind === 'group' ? 'groups' : 'person' }}</mat-icon>
              </span>
              <span class="min-w-0 flex-1 hidden @2xl:block">
                <span class="flex items-center gap-1">
                  <span class="font-semibold text-sm text-slate-100 truncate">{{ t.title }}</span>
                  @if (t.unread > 0) {
                    <span class="ml-auto shrink-0 min-w-[18px] h-[18px] px-1 rounded-full bg-rose-500 text-white text-[10px] font-bold flex items-center justify-center">{{ t.unread }}</span>
                  }
                </span>
                <span class="block text-[11px] text-slate-400 truncate">{{ t.lastBody ? (t.lastFromName + ': ' + t.lastBody) : 'Brak wiadomości' }}</span>
              </span>
              <!-- wąski kontener: tylko tytuł + odznaka -->
              <span class="@2xl:hidden flex items-center gap-1 pr-1">
                <span class="font-semibold text-sm text-slate-100 whitespace-nowrap">{{ t.title }}</span>
                @if (t.unread > 0) {
                  <span class="min-w-[18px] h-[18px] px-1 rounded-full bg-rose-500 text-white text-[10px] font-bold flex items-center justify-center">{{ t.unread }}</span>
                }
              </span>
            </button>
          }
          @if (assistant.ready()) {
            <button
              type="button"
              (click)="selected.set(AI)"
              class="shrink-0 @2xl:w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl border text-left transition-colors cursor-pointer"
              [class.bg-slate-800]="selected() === AI"
              [class.border-slate-600]="selected() === AI"
              [class.border-transparent]="selected() !== AI"
              [class.bg-slate-900]="selected() !== AI"
              [class.hover:bg-slate-800]="selected() !== AI"
            >
              <span class="w-8 h-8 shrink-0 rounded-full flex items-center justify-center bg-violet-600">
                <mat-icon class="text-base !w-[18px] !h-[18px] text-white">smart_toy</mat-icon>
              </span>
              <span class="font-semibold text-sm text-slate-100 whitespace-nowrap">Asystent</span>
            </button>
          }
        </div>

        @if (selected() === AI) {
          <app-assistant-view class="flex-1 min-w-0 min-h-0 flex flex-col" />
        } @else {
        <!-- Rozmowa -->
        <div class="flex-1 min-w-0 flex flex-col rounded-2xl border border-slate-800 bg-slate-900/60 overflow-hidden">
          <div class="flex items-center gap-2 px-4 py-3 border-b border-slate-800">
            <mat-icon class="text-base !w-5 !h-5 text-sky-400">{{ activeThread()?.kind === 'group' ? 'groups' : 'person' }}</mat-icon>
            <span class="font-bold text-slate-100">{{ activeThread()?.title ?? 'Czat' }}</span>
            @if (activeThread()?.kind === 'group') {
              <span class="text-[11px] text-slate-500">— wszyscy domownicy</span>
            }
            @if (usage(); as u) {
              <span class="ml-auto text-[11px] text-slate-500 shrink-0" title="Twoje miejsce na przesłane zdjęcia, audio i wideo">
                <mat-icon class="!text-[13px] !w-3.5 !h-3.5 align-middle">sd_storage</mat-icon> {{ fmtBytes(u.used) }} / {{ fmtBytes(u.quota) }}
              </span>
            }
          </div>

          <div #scroller class="flex-1 overflow-y-auto px-4 py-3 space-y-2">
            @for (m of messages(); track m.id) {
              <div class="flex" [class.justify-end]="m.mine">
                <div
                  class="max-w-[78%] rounded-2xl px-3 py-2 shadow-sm"
                  [class.bg-emerald-600]="m.mine"
                  [class.text-white]="m.mine"
                  [class.bg-slate-800]="!m.mine"
                  [class.text-slate-100]="!m.mine"
                >
                  @if (!m.mine && activeThread()?.kind === 'group') {
                    <div class="text-[11px] font-semibold text-sky-300 mb-0.5">{{ m.fromName }}</div>
                  }
                  @if (m.media; as md) {
                    @switch (md.kind) {
                      @case ('image') {
                        <a [href]="mediaUrl(md.id)" target="_blank" rel="noopener" class="block">
                          <img [src]="mediaUrl(md.id)" [alt]="md.name" loading="lazy" class="rounded-lg max-h-72 max-w-full object-contain bg-black/20 cursor-zoom-in" />
                        </a>
                      }
                      @case ('audio') {
                        <audio controls preload="metadata" [src]="mediaUrl(md.id)" class="w-full min-w-[12rem] max-w-[16rem]"></audio>
                      }
                      @case ('video') {
                        <video controls preload="metadata" [src]="mediaUrl(md.id)" class="rounded-lg max-h-72 max-w-full"></video>
                      }
                    }
                  }
                  @if (m.body) {
                    <div class="whitespace-pre-wrap break-words text-sm leading-snug" [class.mt-1]="m.media">{{ m.body }}</div>
                  }
                  <div class="text-[10px] opacity-60 text-right mt-1">{{ timeLabel(m.ts) }}</div>
                </div>
              </div>
            } @empty {
              @if (!loading()) {
                <div class="h-full flex items-center justify-center text-center text-sm text-slate-500">Brak wiadomości. Napisz pierwszą!</div>
              }
            }
          </div>

          @if (uploadError()) {
            <div class="px-3 pt-2 -mb-1 text-[11px] text-rose-300 flex items-center gap-1">
              <mat-icon class="!text-[13px] !w-3.5 !h-3.5">error</mat-icon>{{ uploadError() }}
            </div>
          }
          <div class="flex items-end gap-2 px-3 py-3 border-t border-slate-800">
            <input #fileInput type="file" accept="image/*,audio/*,video/*" class="hidden" (change)="onFile($event)" />
            <button
              type="button"
              (click)="fileInput.click()"
              [disabled]="uploading()"
              class="shrink-0 w-10 h-10 rounded-full bg-slate-800 hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center cursor-pointer transition-colors"
              [title]="uploading() ? 'Wysyłanie…' : 'Dodaj zdjęcie, audio lub wideo'"
              aria-label="Załącz plik"
            >
              <mat-icon class="text-base !w-5 !h-5 text-slate-300" [class.animate-spin]="uploading()">{{ uploading() ? 'progress_activity' : 'attach_file' }}</mat-icon>
            </button>
            <textarea
              rows="1"
              [ngModel]="draft()"
              (ngModelChange)="draft.set($event)"
              (keydown)="onKey($event)"
              placeholder="Napisz wiadomość…"
              title="Enter wysyła, Shift+Enter — nowa linia"
              class="flex-1 resize-none max-h-32 rounded-xl bg-slate-800 border border-slate-700 px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-sky-500"
            ></textarea>
            <button
              type="button"
              (click)="send()"
              [disabled]="!draft().trim() || sending()"
              class="shrink-0 w-10 h-10 rounded-full bg-sky-600 hover:bg-sky-500 disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center cursor-pointer transition-colors"
              aria-label="Wyślij"
            >
              <mat-icon class="text-base !w-5 !h-5 text-white">send</mat-icon>
            </button>
          </div>
        </div>
        }
      </div>
      </div>
    }
  `,
})
export class ChatView {
  private readonly chat = inject(Chat);
  readonly assistant = inject(Assistant);
  /** Wybrana rozmowa z asystentem AI — nie jest wątkiem czatu rodzinnego. */
  readonly AI = '__ai';
  private readonly platformId = inject(PLATFORM_ID);
  private readonly destroyRef = inject(DestroyRef);

  readonly threads = this.chat.threads;
  readonly selected = signal<string>(this.chat.GROUP);
  readonly messages = signal<ChatMessage[]>([]);
  readonly draft = signal<string>('');
  readonly loading = signal<boolean>(false);
  readonly sending = signal<boolean>(false);
  readonly uploading = signal<boolean>(false);
  readonly uploadError = signal<string>('');
  /** Zajęte miejsce na media tego konta (z serwisu). */
  readonly usage = this.chat.usage;

  mediaUrl(id: number): string {
    return this.chat.mediaUrl(id);
  }

  /** Czytelny rozmiar (B/KB/MB/GB). */
  fmtBytes(n: number): string {
    if (n < 1024) return `${n} B`;
    const kb = n / 1024;
    if (kb < 1024) return `${Math.round(kb)} KB`;
    const mb = kb / 1024;
    if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
    return `${(mb / 1024).toFixed(2)} GB`;
  }

  readonly activeThread = computed<ChatThread | null>(() => this.threads().find((t) => t.thread === this.selected()) ?? null);

  private readonly scroller = viewChild<ElementRef<HTMLElement>>('scroller');

  constructor() {
    if (isPlatformBrowser(this.platformId)) {
      void this.chat.loadThreads();
      void this.chat.loadUsage();
      void this.assistant.load();
      void this.open(this.selected());
      const listTimer = setInterval(() => void this.chat.loadThreads(), 10_000);
      const openTimer = setInterval(() => void this.refreshOpen(), 4_000);
      this.destroyRef.onDestroy(() => {
        clearInterval(listTimer);
        clearInterval(openTimer);
      });
    }
  }

  /** Otwórz wątek: wczytaj wiadomości, oznacz jako przeczytane, przewiń na dół. */
  async open(thread: string): Promise<void> {
    this.selected.set(thread);
    this.loading.set(true);
    const msgs = await this.chat.messages(thread);
    if (this.selected() === thread) this.messages.set(msgs);
    this.loading.set(false);
    void this.chat.markRead(thread);
    this.scrollSoon();
  }

  /** Cykliczne odświeżenie otwartego wątku (bez migotania — podmiana listy). */
  private async refreshOpen(): Promise<void> {
    const thread = this.selected();
    if (thread === this.AI) return;
    const msgs = await this.chat.messages(thread);
    if (this.selected() !== thread) return;
    const prevLast = this.messages().at(-1)?.id ?? 0;
    const newLast = msgs.at(-1)?.id ?? 0;
    if (newLast === prevLast && msgs.length === this.messages().length) return;
    this.messages.set(msgs);
    if (newLast > prevLast) {
      this.scrollSoon();
      if (msgs.some((m) => m.id > prevLast && !m.mine)) void this.chat.markRead(thread);
    }
  }

  async send(): Promise<void> {
    const text = this.draft().trim();
    if (!text || this.sending()) return;
    this.sending.set(true);
    const thread = this.selected();
    const msg = await this.chat.send(thread, text);
    if (msg) {
      this.draft.set('');
      if (this.selected() === thread) this.messages.update((m) => [...m, msg]);
      void this.chat.loadThreads();
      this.scrollSoon();
    }
    this.sending.set(false);
  }

  onKey(e: Event): void {
    const ke = e as KeyboardEvent;
    if (ke.key === 'Enter' && !ke.shiftKey) {
      e.preventDefault();
      void this.send();
    }
  }

  /** Wybrano plik: rozpoznaj rodzaj, skompresuj zdjęcie i wyślij jako załącznik. */
  async onFile(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = ''; // pozwól wybrać ten sam plik ponownie
    if (!file || this.uploading()) return;
    const kind: ChatMediaKind | null = file.type.startsWith('image/')
      ? 'image'
      : file.type.startsWith('audio/')
        ? 'audio'
        : file.type.startsWith('video/')
          ? 'video'
          : null;
    if (!kind) {
      this.uploadError.set('Nieobsługiwany typ pliku — wyślij zdjęcie, audio albo wideo.');
      return;
    }
    this.uploadError.set('');
    this.uploading.set(true);
    const thread = this.selected();
    try {
      let blob: Blob = file;
      let name = file.name;
      let mime = file.type || 'application/octet-stream';
      if (kind === 'image') {
        const c = await compressImage(file);
        blob = c.blob;
        name = c.name;
        mime = c.mime;
      }
      const msg = await this.chat.upload(thread, kind, blob, name, mime);
      if (msg && this.selected() === thread) {
        this.messages.update((m) => [...m, msg]);
        this.scrollSoon();
        void this.chat.loadThreads();
      }
    } catch (err) {
      const he = err as HttpErrorResponse;
      this.uploadError.set((he?.error?.error as string) || 'Nie udało się wysłać pliku.');
    } finally {
      this.uploading.set(false);
    }
  }

  private scrollSoon(): void {
    if (!isPlatformBrowser(this.platformId)) return;
    setTimeout(() => {
      const el = this.scroller()?.nativeElement;
      if (el) el.scrollTop = el.scrollHeight;
    }, 40);
  }

  /** Godzina dla dzisiejszych wiadomości, data+godzina dla starszych. */
  timeLabel(ts: number): string {
    const d = new Date(ts);
    const sameDay = d.toDateString() === new Date().toDateString();
    return sameDay
      ? d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleString('pl-PL', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }
}
