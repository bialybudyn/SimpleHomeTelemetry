import { Injectable, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import type { AssistantConfig, AssistantMessage, AssistantThread, AutomationDraft } from '../models/assistant.models';

const POLL_MS = 1500;

/** Klient asystenta AI: rozmowa (odpytywana, dopóki asystent pracuje), ustawienia i szkice automatyzacji. */
@Injectable({ providedIn: 'root' })
export class Assistant {
  private readonly http = inject(HttpClient);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  private timer: ReturnType<typeof setTimeout> | null = null;

  readonly ready = signal(false);
  readonly busy = signal(false);
  readonly messages = signal<AssistantMessage[]>([]);
  readonly error = signal('');
  /** Szkic do otwarcia w edytorze automatyzacji. */
  readonly draftToOpen = signal<string | null>(null);

  private apply(t: AssistantThread): void {
    this.ready.set(t.ready);
    this.busy.set(t.busy);
    this.messages.set(t.messages);
    if (this.timer) clearTimeout(this.timer);
    this.timer = t.busy ? setTimeout(() => void this.load(), POLL_MS) : null;
  }

  async load(): Promise<void> {
    if (!this.browser) return;
    try {
      this.apply(await firstValueFrom(this.http.get<AssistantThread>('/api/assistant')));
    } catch {
      // Chwilowy brak sieci w trakcie odpowiedzi: pytamy dalej
      if (this.busy()) this.timer = setTimeout(() => void this.load(), POLL_MS * 2);
    }
  }

  async ask(text: string): Promise<boolean> {
    this.error.set('');
    try {
      this.apply(await firstValueFrom(this.http.post<AssistantThread>('/api/assistant/ask', { text })));
      return true;
    } catch (e) {
      this.error.set(message(e, 'Nie udało się wysłać.'));
      return false;
    }
  }

  async reset(): Promise<void> {
    this.error.set('');
    try {
      this.apply(await firstValueFrom(this.http.delete<AssistantThread>('/api/assistant')));
    } catch (e) {
      this.error.set(message(e, 'Nie udało się wyczyścić.'));
    }
  }

  config(): Promise<AssistantConfig> {
    return firstValueFrom(this.http.get<AssistantConfig>('/api/assistant/config'));
  }
  async save(patch: Partial<Pick<AssistantConfig, 'model' | 'limitUsd' | 'enabled'>> & { apiKey?: string | null }): Promise<{ config?: AssistantConfig; error?: string }> {
    try {
      const config = await firstValueFrom(this.http.put<AssistantConfig>('/api/assistant/config', patch));
      void this.load();
      return { config };
    } catch (e) {
      return { error: message(e, 'Nie udało się zapisać.') };
    }
  }

  async drafts(): Promise<AutomationDraft[]> {
    if (!this.browser) return [];
    try {
      return (await firstValueFrom(this.http.get<{ drafts: AutomationDraft[] }>('/api/automation-drafts'))).drafts;
    } catch {
      return [];
    }
  }
  async dropDraft(id: string): Promise<void> {
    try {
      await firstValueFrom(this.http.delete(`/api/automation-drafts/${encodeURIComponent(id)}`));
    } catch {
      // zostanie na liście
    }
  }
}

const message = (e: unknown, fallback: string): string => ((e as HttpErrorResponse)?.error?.message as string) || fallback;
