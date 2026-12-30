import { Injectable, signal } from '@angular/core';
import type { CalibrationRequest } from '../models/snapshot-calibration.models';

export interface CalibratorOptions {
  request: CalibrationRequest;
  /** Nazwa kamery w nagłówku. */
  cameraName: string;
  /** Na co czekamy, np. „Drzwi Wejściowe”. */
  triggerName: string;
  /** Moment ustawiony dotąd (ms) albo null. */
  current: number | null;
}

interface Pending extends CalibratorOptions {
  /** ms = wybrany moment, null = z powrotem domyślny, undefined = bez zmian. */
  resolve: (ms: number | null | undefined) => void;
}

/** Okno kalibracji momentu zdjęcia (umieszczone raz w app.html). Jedno naraz. */
@Injectable({ providedIn: 'root' })
export class SnapshotCalibrator {
  readonly current = signal<Pending | null>(null);

  open(options: CalibratorOptions): Promise<number | null | undefined> {
    this.current()?.resolve(undefined);
    return new Promise((resolve) => this.current.set({ ...options, resolve }));
  }

  answer(ms: number | null | undefined): void {
    const p = this.current();
    if (!p) return;
    this.current.set(null);
    p.resolve(ms);
  }
}
