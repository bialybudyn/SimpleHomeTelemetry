import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OneShotScheduler, type OneShotAction, type OneShotJob } from '../telegram/one-shot';

function store(initial: OneShotJob[] = []) {
  let jobs = initial;
  return {
    load: () => jobs,
    save: (j: OneShotJob[]) => {
      jobs = j;
    },
    current: () => jobs,
  };
}

describe('OneShotScheduler', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-12-20T12:00:00Z') }));
  afterEach(() => vi.useRealTimers());

  it('odpala zlecenie o czasie i kasuje je z pamięci', async () => {
    const execs: OneShotAction[] = [];
    const notes: string[] = [];
    const s = store();
    const sched = new OneShotScheduler({
      load: s.load,
      save: s.save,
      exec: async (a) => (execs.push(a), 'włączone'),
      notify: (t) => notes.push(t),
    });
    sched.add(Date.now() + 60_000, 'Ganek: włącz', { kind: 'power', deviceId: 'g', on: true });
    expect(s.current()).toHaveLength(1);
    expect(execs).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(execs).toEqual([{ kind: 'power', deviceId: 'g', on: true }]);
    expect(notes[0]).toContain('Ganek: włącz');
    expect(s.current()).toHaveLength(0);
  });

  it('zlecenie w przeszłości odpala od razu', async () => {
    const execs: OneShotAction[] = [];
    const s = store();
    const sched = new OneShotScheduler({ load: s.load, save: s.save, exec: async (a) => (execs.push(a), 'ok'), notify: () => undefined });
    sched.add(Date.now() - 1000, 'Taras: syrena', { kind: 'siren', cameraId: 'a', on: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(execs).toHaveLength(1);
  });

  it('start(): przyszłe uzbraja, przegapione w oknie łaski odpala, stare porzuca', async () => {
    const now = Date.now();
    const execs: string[] = [];
    const s = store([
      { id: 'future', at: now + 30_000, label: 'przyszłe', action: { kind: 'power', deviceId: 'g', on: true } },
      { id: 'missed', at: now - 30_000, label: 'przegapione', action: { kind: 'power', deviceId: 'g', on: false } },
      { id: 'stale', at: now - 10 * 60_000, label: 'stare', action: { kind: 'power', deviceId: 'g', on: true } },
    ]);
    const sched = new OneShotScheduler({ load: s.load, save: s.save, exec: async (a) => (execs.push(`${a.kind}:${(a as { on: boolean }).on}`), 'ok'), notify: () => undefined });
    sched.start();
    await vi.advanceTimersByTimeAsync(0);
    // przegapione odpalone, stare porzucone, przyszłe czeka
    expect(execs).toEqual(['power:false']);
    expect(s.current().map((j) => j.id)).toEqual(['future']);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(execs).toEqual(['power:false', 'power:true']);
    expect(s.current()).toHaveLength(0);
  });

  it('pending() sortuje, cancelAll() czyści przyszłe', async () => {
    const s = store();
    const sched = new OneShotScheduler({ load: s.load, save: s.save, exec: async () => 'ok', notify: () => undefined });
    sched.add(Date.now() + 120_000, 'drugie', { kind: 'power', deviceId: 'g', on: true });
    sched.add(Date.now() + 60_000, 'pierwsze', { kind: 'power', deviceId: 'g', on: true });
    expect(sched.pending().map((j) => j.label)).toEqual(['pierwsze', 'drugie']);
    expect(sched.cancelAll()).toBe(2);
    expect(sched.pending()).toHaveLength(0);
  });

  it('codzienne zlecenie po odpaleniu przestawia się na następny dzień', async () => {
    const execs: OneShotAction[] = [];
    const s = store();
    const sched = new OneShotScheduler({ load: s.load, save: s.save, exec: async (a) => (execs.push(a), 'ok'), notify: () => undefined });
    const at = Date.now() + 60_000;
    sched.add(at, 'Ganek: włącz', { kind: 'power', deviceId: 'g', on: true }, 'daily');

    await vi.advanceTimersByTimeAsync(60_000);
    expect(execs).toHaveLength(1);
    // nie skasowane — przestawione o ~dobę
    expect(s.current()).toHaveLength(1);
    const next = s.current()[0];
    expect(next.repeat).toBe('daily');
    expect(next.at).toBeGreaterThan(at + 23 * 3600_000);

    await vi.advanceTimersByTimeAsync(24 * 3600_000);
    expect(execs).toHaveLength(2);
  });

  it('start(): przegapione codzienne nie odpala wstecz, tylko przestawia w przyszłość', async () => {
    const now = Date.now();
    const execs: OneShotAction[] = [];
    const s = store([{ id: 'd', at: now - 3 * 3600_000, label: 'ranek', action: { kind: 'power', deviceId: 'g', on: true }, repeat: 'daily' }]);
    const sched = new OneShotScheduler({ load: s.load, save: s.save, exec: async (a) => (execs.push(a), 'ok'), notify: () => undefined });
    sched.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(execs).toHaveLength(0);
    expect(s.current()[0].at).toBeGreaterThan(now);
  });

  it('akcje announce i photo przechodzą do exec', async () => {
    const execs: OneShotAction[] = [];
    const s = store();
    const sched = new OneShotScheduler({ load: s.load, save: s.save, exec: async (a) => (execs.push(a), 'ok'), notify: () => undefined });
    sched.add(Date.now() - 1, 'powiedz', { kind: 'announce', text: 'Pobudka' });
    sched.add(Date.now() - 1, 'foto', { kind: 'photo', cameraIds: ['a', 'b'] });
    await vi.advanceTimersByTimeAsync(0);
    expect(execs).toEqual([
      { kind: 'announce', text: 'Pobudka' },
      { kind: 'photo', cameraIds: ['a', 'b'] },
    ]);
  });
});
