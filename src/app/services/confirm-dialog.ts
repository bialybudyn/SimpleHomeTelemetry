import { Injectable, signal } from '@angular/core';

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Czerwony przycisk potwierdzenia (wyłączenie zasilania, usuwanie). */
  danger?: boolean;
  icon?: string;
  /** Przycisk potwierdzenia aktywny dopiero po tylu ms (drugie potwierdzenie — bez przeklikania podwójnym kliknięciem). */
  armDelayMs?: number;
}

interface Pending extends ConfirmOptions {
  resolve: (ok: boolean) => void;
}

/** Okienko potwierdzenia w stylu panelu (zamiast systemowego confirm()). Jedno naraz. */
@Injectable({ providedIn: 'root' })
export class ConfirmDialog {
  readonly current = signal<Pending | null>(null);

  ask(options: ConfirmOptions): Promise<boolean> {
    this.current()?.resolve(false);
    return new Promise((resolve) => this.current.set({ ...options, resolve }));
  }

  /**
   * Wyłączenie przekaźnika na szynie DIN: dwa potwierdzenia. Drugie ma przycisk w innym miejscu
   * i aktywny dopiero po chwili, żeby nie dało się go zatwierdzić przypadkiem.
   */
  async confirmDinOff(name: string): Promise<boolean> {
    const first = await this.ask({
      title: 'Czy na pewno chcesz wyłączyć przekaźnik?',
      message: `„${name}” odetnie zasilanie podłączonego obwodu.`,
      confirmLabel: 'Wyłącz przekaźnik',
      danger: true,
    });
    if (!first) return false;
    return this.ask({
      title: 'Potwierdź ponownie',
      message: `Drugie potwierdzenie: wszystko, co jest zasilane przez „${name}”, przestanie działać, dopóki ktoś go nie załączy.`,
      confirmLabel: 'Tak, odetnij zasilanie',
      cancelLabel: 'Nie wyłączaj',
      danger: true,
      icon: 'warning',
      armDelayMs: 1500,
    });
  }

  answer(ok: boolean): void {
    const p = this.current();
    if (!p) return;
    this.current.set(null);
    p.resolve(ok);
  }
}
