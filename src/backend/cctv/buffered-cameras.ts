import type { Automation } from '../../app/models/automation.models';
import { sensorCameraWhen, type Device } from '../../app/models/telemetry.models';
import { activeWindowAllows } from '../rules/engine';
import { WARM_START_MS } from './frame-buffer';

/**
 * Kamery, których obraz musi być w buforze, zanim coś się wydarzy: zdjęcie ustawione przed wyzwoleniem
 * albo tuż po nim (nowe połączenie z kamerą trwa 1–3 s). Tylko wtedy, gdy zdjęcie może teraz powstać.
 */
export function bufferedCameras(devices: Device[], automations: Automation[], armed: boolean, now: Date): Set<string> {
  const out = new Set<string>();
  const soon = (ms: unknown) => typeof ms === 'number' && ms < WARM_START_MS;
  for (const d of devices) {
    if (!d.is_deleted && d.motion_camera_id && soon(d.motion_camera_offset_ms) && sensorCameraWhen(d, armed, now)) out.add(d.motion_camera_id);
  }
  for (const a of automations) {
    if (!a.enabled || (a.armedOnly && !armed) || !activeWindowAllows(a.active, now)) continue;
    for (const act of a.actions) {
      if (act.kind === 'telegram_photo') {
        for (const id of act.cameraIds) if (soon(act.offsets?.[id])) out.add(id);
      } else if (act.kind === 'cctv_ptz' && act.op === 'preset' && act.snapshot && soon(act.snapshotOffsetMs)) out.add(act.cameraId);
    }
  }
  return out;
}
