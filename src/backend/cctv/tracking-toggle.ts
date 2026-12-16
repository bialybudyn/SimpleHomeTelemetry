import type { CctvService } from './service';
import { CctvValidationError } from './errors';
import type { MotionTracker } from './motion-tracker';

/**
 * Śledzenie ruchu kamery PTZ: jeden przełącznik, dwa mechanizmy (wbudowane śledzenie człowieka kamery
 * Sonoff albo śledzenie panelu). Wspólne dla panelu i sterowania głosem.
 */

/** Czy śledzenie jest włączone i który mechanizm działa. */
export async function trackingState(cctv: CctvService, id: string): Promise<{ enabled: boolean; mode: 'camera' | 'panel'; cameraAvailable: boolean }> {
  const cam = cctv.configsWithSecrets().find((c) => c.id === id);
  const cameraTrace = await cctv.sonoffSmartTrace(id);
  const cameraAvailable = cameraTrace !== null;
  const mode = cameraAvailable && cam?.track_mode !== 'panel' ? 'camera' : 'panel';
  return { enabled: mode === 'camera' ? cameraTrace === true : cam?.track_motion === true, mode, cameraAvailable };
}

/** Zmiana ustawień śledzenia (pola jak w PUT /api/cctv/cameras/:id/ptz/tracking). */
export async function applyTracking(cctv: CctvService, tracker: MotionTracker, id: string, input: Record<string, unknown>): Promise<void> {
  const body = { ...input };
  const state = await cctv.ptzState(id);
  if (state.mode !== 'absolute') throw new CctvValidationError('Śledzenie wymaga kamery z obrotem na współrzędne.');
  const cam = cctv.configsWithSecrets().find((c) => c.id === id);
  const cameraTrace = await cctv.sonoffSmartTrace(id);
  const cameraAvailable = cameraTrace !== null;
  const reqMode = body['mode'] === 'camera' || body['mode'] === 'panel' ? (body['mode'] as 'camera' | 'panel') : undefined;
  if (reqMode === 'camera' && !cameraAvailable) throw new CctvValidationError('Kamera nie ma śledzenia dostępnego przez API (podaj hasło panelu kamery Sonoff).');
  if (cameraAvailable) {
    // Działa tylko wybrany tryb
    const prevMode = cam?.track_mode === 'panel' ? 'panel' : 'camera';
    const mode = reqMode ?? prevMode;
    const wasOn = prevMode === 'camera' ? cameraTrace === true : cam?.track_motion === true;
    const on = typeof body['enabled'] === 'boolean' ? body['enabled'] : wasOn;
    await cctv.sonoffSetSmartTrace(id, on && mode === 'camera');
    cctv.update(id, { track_mode: mode, track_motion: on && mode === 'panel' });
    delete body['enabled'];
  }
  cctv.update(id, {
    ...(typeof body['enabled'] === 'boolean' ? { track_motion: body['enabled'] } : {}),
    ...(body['sensitivity'] !== undefined ? { track_sensitivity: body['sensitivity'] as never } : {}),
    ...(body['returnSec'] !== undefined ? { track_return_sec: Number(body['returnSec']) } : {}),
    ...(body['returnTo'] !== undefined ? { track_return_to: String(body['returnTo']) } : {}),
    ...(body['tourResumeSec'] !== undefined ? { track_tour_resume_sec: Number(body['tourResumeSec']) } : {}),
  });
  tracker.sync();
}
