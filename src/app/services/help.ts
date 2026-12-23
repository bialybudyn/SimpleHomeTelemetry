import { Injectable, signal } from '@angular/core';

/**
 * Centralna pomoc: ikona „i" przy kafelku woła open(topic), a panel przechodzi do
 * Ustawienia → Instrukcja obsługi i przewija do danego tematu. Opisy nie zaśmiecają kafelków —
 * pełne wyjaśnienia są w jednym miejscu (instrukcji), a kafelki mają co najwyżej krótki podpis.
 */
@Injectable({ providedIn: 'root' })
export class Help {
  /** Temat, do którego otwarto instrukcję (do podświetlenia i przewinięcia); null = brak. */
  readonly topic = signal<string | null>(null);

  private nav: ((topic: string) => void) | null = null;

  /** app.ts rejestruje tu nawigację do Ustawień → Instrukcja (żeby serwis nie znał zakładek). */
  registerNav(fn: (topic: string) => void): void {
    this.nav = fn;
  }

  open(topic: string): void {
    this.topic.set(topic);
    if (this.nav) this.nav(topic);
  }

  clear(): void {
    this.topic.set(null);
  }
}
