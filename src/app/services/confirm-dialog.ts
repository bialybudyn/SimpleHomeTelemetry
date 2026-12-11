import { Injectable, signal } from '@angular/core';

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Czerwony przycisk potwierdzenia (wyłączenie zasilania, usuwanie). */
  danger?: boolean;
  icon?: string;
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

  answer(ok: boolean): void {
    const p = this.current();
    if (!p) return;
    this.current.set(null);
    p.resolve(ok);
  }
}
