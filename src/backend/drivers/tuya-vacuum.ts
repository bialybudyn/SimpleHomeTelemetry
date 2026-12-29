import type { TuyaDpSpec } from '../../app/models/telemetry.models';
import { VACUUM_MODE_LABELS, VACUUM_PARTS } from '../../app/models/vacuum.models';

/**
 * Roboty odkurzające Tuya (kategoria „sd”). Osobno od reszty DP, bo te same kody znaczą tu co innego
 * (`mode` to tryb sprzątania, nie nawiewu), a część wartości lokalnie ma inną postać niż w chmurze.
 */

type DpMap = Record<string, TuyaDpSpec>;

const CODE_TO_ATTR: Record<string, string> = {
  power_go: 'state',
  mode: 'vacuum_mode',
  status: 'vacuum_status',
  electricity_left: 'battery',
  edge_brush: 'vacuum_edge_brush',
  roll_brush: 'vacuum_roll_brush',
  filter: 'vacuum_filter',
  suction: 'vacuum_suction',
  clean_time: 'vacuum_time',
  clean_area: 'vacuum_area',
  fault: 'vacuum_fault',
};

const range = (...v: string[]) => ({ range: v });

/** Standardowy układ DP robota Tuya — gdy chmura nie podała mapy. */
export const DEFAULT_VACUUM_DP_MAP: DpMap = {
  '2': { code: 'power_go', type: 'Boolean' },
  '3': { code: 'mode', type: 'Enum', values: range('standby', 'smart', 'wall_follow', 'spiral', 'chargego') },
  '5': { code: 'status', type: 'Enum' },
  '6': { code: 'electricity_left', type: 'Integer', values: { scale: 0, unit: '%' } },
  '7': { code: 'edge_brush', type: 'Integer', values: { scale: 0, unit: '%' } },
  '8': { code: 'roll_brush', type: 'Integer', values: { scale: 0, unit: '%' } },
  '9': { code: 'filter', type: 'Integer', values: { scale: 0, unit: '%' } },
  '10': { code: 'reset_edge_brush', type: 'Boolean' },
  '11': { code: 'reset_roll_brush', type: 'Boolean' },
  '12': { code: 'reset_filter', type: 'Boolean' },
  '13': { code: 'seek', type: 'Boolean' },
  '14': { code: 'suction', type: 'Enum', values: range('strong', 'normal', 'quiet', 'gentle', 'closed') },
  '16': { code: 'clean_area', type: 'Integer' },
  '17': { code: 'clean_time', type: 'Integer', values: { scale: 0, unit: 'min' } },
  '18': { code: 'fault', type: 'Bitmap' },
};

/** Mapa z chmury uzupełniona o błędy: chmura ich nie wymienia, a robot zgłasza je w DP 18. */
export function vacuumDpMap(map: DpMap | null): DpMap {
  if (!map) return DEFAULT_VACUUM_DP_MAP;
  const standard = map['2']?.code === 'power_go' && !map['18'] && !Object.values(map).some((s) => s.code === 'fault');
  return standard ? { ...map, '18': DEFAULT_VACUUM_DP_MAP['18'] } : map;
}

export function isVacuumMap(map: DpMap | null | undefined): boolean {
  return !!map && Object.values(map).some((s) => s.code === 'power_go' || s.code === 'electricity_left');
}

const rangeOf = (spec: TuyaDpSpec | undefined): string[] => {
  const r = (spec?.values as { range?: unknown } | undefined)?.range;
  return Array.isArray(r) ? r.map(String) : [];
};

export function normalizeVacuumDps(dps: Record<string, unknown>, map: DpMap): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [dpId, raw] of Object.entries(dps)) {
    out[`dp_${dpId}`] = raw;
    const spec = map[dpId];
    const attr = spec && CODE_TO_ATTR[spec.code];
    if (!attr) continue;
    if (attr === 'state') out[attr] = raw === true ? 'ON' : 'OFF';
    // E30 liczy metraż w dziesiątych częściach m² (82 = 8,2 m² w aplikacji), choć chmura podaje jednostkę m²
    else if (attr === 'vacuum_area') out[attr] = Number(raw) / 10;
    else if (attr === 'vacuum_status') out[attr] = String(raw).toLowerCase();
    // E30 podaje siłę ssania numerem pozycji z listy („3” = gentle), nie nazwą
    else if (attr === 'vacuum_suction') out[attr] = /^\d+$/.test(String(raw)) ? (rangeOf(spec)[Number(raw)] ?? String(raw)) : raw;
    else out[attr] = raw;
  }
  return out;
}

/**
 * Polecenia kafelka: `state` ON/OFF (sprzątaj / wróć do bazy — dla automatyzacji i głosu),
 * `vacuum_action` start | pause | dock | locate, `vacuum_mode`, `vacuum_suction`,
 * `vacuum_reset` edge_brush | roll_brush | filter (licznik zużycia po wymianie części).
 * `rawState` mówi, w jakiej postaci robot podaje siłę ssania (nazwa czy numer) — tak samo ją wysyłamy.
 */
export function vacuumCommandToDps(command: Record<string, unknown>, map: DpMap, rawState?: Record<string, unknown> | null): Record<string, unknown> {
  const dps: Record<string, unknown> = {};
  const find = (code: string) => Object.entries(map).find(([, s]) => s.code === code);
  const put = (code: string, value: unknown) => {
    const hit = find(code);
    if (hit) dps[hit[0]] = value;
  };

  let action = command['vacuum_action'];
  if (action === undefined && command['state'] !== undefined) {
    const s = command['state'];
    action = s === true || String(s).toUpperCase() === 'ON' ? 'start' : 'dock';
  }
  if (action === 'start') put('power_go', true);
  else if (action === 'pause') put('power_go', false);
  else if (action === 'locate') put('seek', true);
  else if (action === 'dock') {
    if (rangeOf(find('mode')?.[1]).includes('chargego')) put('mode', 'chargego');
    else put('switch_charge', true);
  }

  const mode = command['vacuum_mode'];
  if (typeof mode === 'string' && rangeOf(find('mode')?.[1]).includes(mode)) put('mode', mode);

  const part = command['vacuum_reset'];
  if (typeof part === 'string' && (VACUUM_PARTS as readonly string[]).includes(part)) put(`reset_${part}`, true);

  const suction = command['vacuum_suction'];
  const suctionDp = find('suction');
  if (typeof suction === 'string' && suctionDp) {
    const idx = rangeOf(suctionDp[1]).indexOf(suction);
    if (idx >= 0) dps[suctionDp[0]] = /^\d+$/.test(String(rawState?.[`dp_${suctionDp[0]}`] ?? '')) ? String(idx) : suction;
  }

  const raw = command['dps'];
  if (raw && typeof raw === 'object') Object.assign(dps, raw as Record<string, unknown>);
  return dps;
}

/** Co kafelek może pokazać dla tego robota. */
export function vacuumCapabilities(map: DpMap | null | undefined): { modes: string[]; suction: string[]; locate: boolean; reset: string[] } | undefined {
  if (!map || !isVacuumMap(map)) return undefined;
  const byCode = (code: string) => Object.values(map).find((s) => s.code === code);
  return {
    modes: rangeOf(byCode('mode')).filter((m) => m in VACUUM_MODE_LABELS),
    suction: rangeOf(byCode('suction')).filter((s) => s !== 'closed'),
    locate: !!byCode('seek'),
    reset: VACUUM_PARTS.filter((p) => !!byCode(`reset_${p}`)),
  };
}
