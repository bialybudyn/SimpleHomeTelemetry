import type { Response } from 'express';
import { WebSocket, type WebSocketServer } from 'ws';

/**
 * Rozgłaszanie zdarzeń na żywo do przeglądarek (WebSocket /ws, fallback SSE /api/events).
 */
/** Filtr zdarzeń jednego połączenia (konto ograniczone do pomieszczeń): zdarzenie do wysłania albo null. */
export type EventFilter = (event: Record<string, unknown>) => Record<string, unknown> | null;

export class EventBus {
  private sseClients = new Set<Response>();
  private readonly filters = new WeakMap<object, EventFilter>();
  private wss: WebSocketServer | null = null;
  private listeners = new Set<(event: Record<string, unknown>) => void>();

  attachWebSocketServer(wss: WebSocketServer): void {
    this.wss = wss;
  }

  /** Połączenie WebSocket z filtrem — dostaje tylko zdarzenia, które filtr przepuści. */
  setClientFilter(client: WebSocket, filter: EventFilter): void {
    this.filters.set(client, filter);
  }

  addSseClient(res: Response, filter?: EventFilter): void {
    if (filter) this.filters.set(res, filter);
    this.sseClients.add(res);
    res.on('close', () => this.sseClients.delete(res));
  }

  /** Lokalni słuchacze (np. automatyki, testy). */
  subscribe(listener: (event: Record<string, unknown>) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  broadcast(event: Record<string, unknown>): void {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch (err) {
        console.warn('[EVENTS] Błąd słuchacza:', err);
      }
    }
    if (this.sseClients.size === 0 && !this.wss) return;
    const json = JSON.stringify(event);
    const payload = (client: object): string | null => {
      const f = this.filters.get(client);
      if (!f) return json;
      try {
        const out = f(event);
        return out === null ? null : out === event ? json : JSON.stringify(out);
      } catch {
        return null;
      }
    };
    for (const res of this.sseClients) {
      const data = payload(res);
      if (data === null) continue;
      try {
        res.write(`data: ${data}\n\n`);
      } catch {
        this.sseClients.delete(res);
      }
    }
    this.wss?.clients.forEach((client) => {
      if (client.readyState !== WebSocket.OPEN) return;
      const data = payload(client);
      if (data !== null) client.send(data);
    });
  }
}
