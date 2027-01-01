import type { Automation } from './automation.models';

/** Modele do wyboru w ustawieniach asystenta. */
export const ASSISTANT_MODELS = [
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', hint: 'najtańszy' },
  { id: 'claude-sonnet-5-6', label: 'Sonnet 5.6', hint: 'pośredni' },
  { id: 'claude-opus-5-6', label: 'Opus 5.6', hint: 'najmądrzejszy' },
] as const;
export type AssistantModel = (typeof ASSISTANT_MODELS)[number]['id'];

export const ASSISTANT_LIMIT_USD = { min: 1, max: 200, default: 5 };
/** Najdłuższe pytanie do asystenta (znaki). */
export const ASSISTANT_MAX_TEXT = 2000;

/** Ustawienia widoczne dla administratora — bez klucza. */
export interface AssistantConfig {
  hasKey: boolean;
  enabled: boolean;
  model: AssistantModel;
  limitUsd: number;
  /** Wydane w tym miesiącu (szacunek panelu według cennika). */
  spentUsd: number;
  questions: number;
  /** Ostatnie użycie wtyczki w aplikacji Claude (ms). */
  pluginUsedAt: number | null;
}

export interface AssistantMessage {
  id: number;
  role: 'user' | 'assistant';
  text: string;
  ts: number;
  error?: boolean;
  /** Szkice automatyzacji przygotowane w tej odpowiedzi. */
  drafts?: { id: string; name: string }[];
}

export interface AssistantThread {
  ready: boolean;
  busy: boolean;
  messages: AssistantMessage[];
}

/** Szkic automatyzacji od AI: nie działa, dopóki ktoś nie zapisze go w edytorze. */
export interface AutomationDraft {
  id: string;
  ts: number;
  source: 'panel' | 'plugin';
  note: string;
  automation: Automation;
}
