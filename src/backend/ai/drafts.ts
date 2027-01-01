import { randomUUID } from 'node:crypto';
import type { Db } from '../db';
import type { Automation } from '../../app/models/automation.models';
import type { AutomationDraft } from '../../app/models/assistant.models';

const KEY = 'ai.drafts';
const MAX_DRAFTS = 20;

/** Szkice automatyzacji od AI. Trzymane osobno od automatyzacji, więc nic ich nie uruchomi. */
export class DraftStore {
  constructor(private readonly db: Db) {}

  list(): AutomationDraft[] {
    return this.db.getSetting<AutomationDraft[]>(KEY, []);
  }

  add(automation: Omit<Automation, 'id'>, note: string, source: AutomationDraft['source']): AutomationDraft {
    const draft: AutomationDraft = { id: randomUUID(), ts: Date.now(), source, note: note.trim().slice(0, 300), automation: { id: '', ...automation } };
    this.db.setSetting(KEY, [draft, ...this.list()].slice(0, MAX_DRAFTS));
    return draft;
  }

  remove(id: string): boolean {
    const all = this.list();
    const rest = all.filter((d) => d.id !== id);
    if (rest.length === all.length) return false;
    this.db.setSetting(KEY, rest);
    return true;
  }
}
