import { describe, expect, it } from 'vitest';
import { applyOrder, moveWithin } from './order';
import { normalizeLayout } from '../models/dashboard.models';

const id = (s: string) => s;

describe('kolejność na Pulpicie', () => {
  it('bez zapisu nic nie zmienia, nowe elementy trafiają na koniec', () => {
    expect(applyOrder(['a', 'b', 'c'], [], id)).toEqual(['a', 'b', 'c']);
    expect(applyOrder(['a', 'nowy', 'b', 'c'], ['c', 'usuniety', 'a', 'b'], id)).toEqual(['c', 'a', 'b', 'nowy']);
  });

  it('przesunięcie w jednym pokoju nie rusza pozostałych kafelków', () => {
    expect(moveWithin(['s1', 'k1', 's2', 'k2', 's3'], ['s1', 's2', 's3'], 2, 0)).toEqual(['s3', 'k1', 's1', 'k2', 's2']);
  });

  it('zapamiętuje miejsce elementów, których chwilowo nie ma', () => {
    expect(moveWithin(['a', 'b'], ['a', 'b'], 0, 1, ['b', 'offline', 'a'])).toEqual(['b', 'a', 'offline']);
  });

  it('odsiewa śmieci z zapisu', () => {
    expect(normalizeLayout({ sections: ['weather', 'weather', 5, ''], hidden: 'x', tiles: ['y'.repeat(300), '0x1'] })).toEqual({ sections: ['weather'], hidden: [], groups: [], tiles: ['0x1'] });
    expect(normalizeLayout(null)).toEqual({ sections: [], hidden: [], groups: [], tiles: [] });
  });
});
