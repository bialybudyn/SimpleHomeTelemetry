import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { VERB_FIX_PY } from '../voice/stt';

const hasPython = spawnSync('python3', ['-c', 'pass']).status === 0;

/** verb_fix z podstawionym rozpoznawaniem: drugi przebieg zwraca `second` i zapisuje gramatykę. */
function run(text: string, second: string): { out: string; grammar: string[] | null } {
  const py = `${VERB_FIX_PY}
import json, sys
seen = []
def rec(audio, words):
    seen.append(words)
    return ${JSON.stringify(second)}
out = verb_fix(b"", ${JSON.stringify(text)}, rec)
print(json.dumps({"out": out, "grammar": seen[0] if seen else None}, ensure_ascii=False))
`;
  const r = spawnSync('python3', ['-I', '-c', py], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

describe.skipIf(!hasPython)('verb_fix (drugi przebieg czasownika)', () => {
  it('rzeczownik zamiast czasownika — drugi przebieg z samymi czasownikami', () => {
    const r = run('wyłączenia kominku', 'wyłącz kominku');
    expect(r.out).toBe('wyłącz kominku');
    expect(r.grammar).toContain('zapal');
    expect(r.grammar).not.toContain('wyłączenia');
  });

  it('„kanapa” na początku bez czasownika to raczej przesłyszane „zapal”', () => {
    const r = run('kanapa światło w kuchni', 'zapal światło w kuchni');
    expect(r.out).toBe('zapal światło w kuchni');
    expect(r.grammar).not.toContain('kanapa');
  });

  it('zdanie o świetle bez czasownika: pierwsze słowo to przesłyszany czasownik („hbo” → „zapal”)', () => {
    const r = run('hbo światło jadalnię', 'zapal światło jadalnię');
    expect(r.out).toBe('zapal światło jadalnię');
    expect(r.grammar).not.toContain('hbo');
    expect(run('włącz hbo', 'x').grammar).toBeNull();
  });

  it('nie rusza poleceń z czasownikiem ani pytań', () => {
    expect(run('włącz gniazdka kanapie', 'x').grammar).toBeNull();
    expect(run('kanapa włącz światło', 'x').grammar).toBeNull();
    expect(run('jaka jest temperatura', 'x').grammar).toBeNull();
  });

  it('drugi przebieg bez czasownika — zostaje pierwsze rozpoznanie', () => {
    expect(run('kanapa światło', 'kanapa światło').out).toBe('kanapa światło');
  });
});
