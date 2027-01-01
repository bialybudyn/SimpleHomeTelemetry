/**
 * Połączenie włącznika ze sterownikiem dopuszkowym (np. SONOFF SNZB-01P / włącznik ścienny → ZBMINIL2).
 */

/** Zdarzenie źródła, na które reagujemy. */
export type SwitchLinkTrigger =
  /** Przycisk bezprzewodowy: wartość `action` (single, double, long…). */
  | { kind: 'action'; action: string }
  /** Włącznik z własnym stanem (przekaźnik, włącznik ścienny): zmiana `state`. */
  | { kind: 'state' };

/** Co zrobić ze sterownikiem. `follow` = ten sam stan co źródło, `mirror` = w obie strony. */
export type SwitchLinkMode = 'toggle' | 'on' | 'off' | 'follow' | 'mirror';

export interface SwitchLinkRule {
  trigger: SwitchLinkTrigger;
  mode: SwitchLinkMode;
}

export interface SwitchLink {
  id: string;
  name: string;
  enabled: boolean;
  sourceId: string;
  targetIds: string[];
  rules: SwitchLinkRule[];
  /** Ustawione, gdy połączenie zostało też zapisane bezpośrednio w sieci Zigbee (bind). */
  zigbeeBound?: boolean;
  lastRun?: string | null;
  lastResult?: string | null;
}

/**
 * Czy kliknięcie obsługuje panel. Po połączeniu w sieci Zigbee robi to sama sieć: w starszych przyciskach
 * dotyczy to wszystkich kliknięć, a w SNZB-01P od 2.2.2 (pole `switch_actions`) tylko pojedynczego.
 */
export function panelHandles(l: Pick<SwitchLink, 'zigbeeBound'>, action: string, exposes: { property?: string }[] | undefined): boolean {
  if (!l.zigbeeBound) return true;
  return action !== 'single' && (exposes ?? []).some((e) => e.property === 'switch_actions');
}

export const ACTION_LABELS: Record<string, string> = {
  single: 'pojedyncze kliknięcie',
  double: 'podwójne kliknięcie',
  long: 'długie przytrzymanie',
  hold: 'przytrzymanie',
  release: 'puszczenie',
  double_click: 'podwójne kliknięcie',
  long_press: 'długie przytrzymanie',
  switch_on: 'włącznik włączony',
  switch_off: 'włącznik wyłączony',
  toggle: 'przełącz',
  on: 'włącz',
  off: 'wyłącz',
};

export const MODE_LABELS: Record<SwitchLinkMode, string> = {
  toggle: 'przełącz sterownik',
  on: 'włącz sterownik',
  off: 'wyłącz sterownik',
  follow: 'sterownik w tym samym stanie co włącznik',
  mirror: 'lustro: oba zawsze w tym samym stanie',
};
