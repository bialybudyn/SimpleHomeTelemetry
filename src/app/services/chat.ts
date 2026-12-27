import { Injectable, PLATFORM_ID, computed, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { GROUP_THREAD, type ChatMediaKind, type ChatMessage, type ChatThread } from '../models/chat.models';

/**
 * Klient komunikatora rodzinnego. Live = odpytywanie (MVP, bez push na żywo).
 * Lista wątków trzymana w sygnale, by nawigacja mogła pokazać odznakę nieprzeczytanych.
 */
@Injectable({ providedIn: 'root' })
export class Chat {
  private readonly http = inject(HttpClient);
  private readonly platformId = inject(PLATFORM_ID);

  readonly GROUP = GROUP_THREAD;
  readonly threads = signal<ChatThread[]>([]);
  /** Zajęte miejsce na media przez to konto (bajty) i limit — pasek w panelu czatu. */
  readonly usage = signal<{ used: number; quota: number } | null>(null);
  /** Łączna liczba nieprzeczytanych — odznaka w nawigacji. */
  readonly totalUnread = computed(() => this.threads().reduce((n, t) => n + t.unread, 0));

  async loadThreads(): Promise<void> {
    if (!isPlatformBrowser(this.platformId)) return;
    try {
      const r = await firstValueFrom(this.http.get<{ threads: ChatThread[] }>('/api/chat/threads'));
      this.threads.set(r?.threads ?? []);
    } catch {
      /* nie zalogowany / sieć — zostaw poprzedni stan */
    }
  }

  async messages(thread: string, before?: number): Promise<ChatMessage[]> {
    if (!isPlatformBrowser(this.platformId)) return [];
    let url = `/api/chat/messages?thread=${encodeURIComponent(thread)}`;
    if (before && before > 0) url += `&before=${before}`;
    try {
      const r = await firstValueFrom(this.http.get<{ messages: ChatMessage[] }>(url));
      return r?.messages ?? [];
    } catch {
      return [];
    }
  }

  async send(thread: string, body: string): Promise<ChatMessage | null> {
    const text = body.trim();
    if (!text) return null;
    try {
      const r = await firstValueFrom(this.http.post<{ message: ChatMessage }>('/api/chat/send', { thread, body: text }));
      return r?.message ?? null;
    } catch {
      return null;
    }
  }

  /** Adres do pobrania/wyświetlenia załącznika. */
  mediaUrl(id: number): string {
    return `/api/chat/media/${id}`;
  }

  async loadUsage(): Promise<void> {
    if (!isPlatformBrowser(this.platformId)) return;
    try {
      const r = await firstValueFrom(this.http.get<{ used: number; quota: number }>('/api/chat/usage'));
      if (r) this.usage.set(r);
    } catch {
      /* ignore */
    }
  }

  /** Wyślij załącznik (bajty w ciele, metadane w query). Rzuca błąd z komunikatem serwera. */
  async upload(thread: string, kind: ChatMediaKind, blob: Blob, name: string, mime: string, caption = ''): Promise<ChatMessage | null> {
    if (!isPlatformBrowser(this.platformId)) return null;
    const qs = new URLSearchParams({ thread, kind, name, mime });
    if (caption.trim()) qs.set('caption', caption.trim());
    const buf = await blob.arrayBuffer();
    const r = await firstValueFrom(
      this.http.post<{ message: ChatMessage }>(`/api/chat/upload?${qs.toString()}`, buf, { headers: { 'Content-Type': 'application/octet-stream' } }),
    );
    void this.loadUsage();
    return r?.message ?? null;
  }

  async markRead(thread: string): Promise<void> {
    // optymistycznie zeruj licznik lokalnie, zanim serwer potwierdzi
    this.threads.update((ts) => ts.map((t) => (t.thread === thread ? { ...t, unread: 0 } : t)));
    if (!isPlatformBrowser(this.platformId)) return;
    try {
      await firstValueFrom(this.http.post('/api/chat/read', { thread }));
    } catch {
      /* ignore */
    }
  }
}
