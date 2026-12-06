import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { normalise } from './normalise.ts';
import { type KeyEntry, explainKeyChange, scoreSheet } from './score.ts';

const key = (s: string, dropped: number[] = [], extra: Record<number, string> = {}): KeyEntry[] =>
  [...s].map((c, i) => ({ accepted: extra[i + 1] ? [c, extra[i + 1]!] : [c], dropped: dropped.includes(i + 1) }));

describe('scoring', () => {
  it('+1 correct, −0.25 wrong, 0 blank, 0 for more than one mark', () => {
    const s = scoreSheet('AB-*', key('ACCC'));
    expect(s).toMatchObject({ quarters: 4 - 1 + 0 + 0, correct: 1, wrong: 1, blank: 1, invalid: 1, outcome: 'CWBM' });
  });

  it('a dropped question gives everyone the mark; a two-answer question accepts either', () => {
    expect(scoreSheet('B', key('A', [1])).quarters).toBe(4);
    expect(scoreSheet('-', key('A', [1])).quarters).toBe(4);
    expect(scoreSheet('C', key('A', [], { 1: 'C' })).quarters).toBe(4);
  });

  it('explains every question whose key changed, and the explained deltas add up to the raw change', () => {
    fc.assert(
      fc.property(
        fc.string({ unit: fc.constantFrom('A', 'B', 'C', 'D', '-', '*'), minLength: 20, maxLength: 20 }),
        fc.string({ unit: fc.constantFrom('A', 'B', 'C', 'D'), minLength: 20, maxLength: 20 }),
        fc.string({ unit: fc.constantFrom('A', 'B', 'C', 'D'), minLength: 20, maxLength: 20 }),
        fc.integer({ min: 1, max: 20 }),
        (answers, k1, k2, drop) => {
          const before = key(k1);
          const after = key(k2, [drop]);
          const changes = explainKeyChange(answers, before, after);
          const delta = changes.reduce((a, c) => a + (Number(c.marksAfter) - Number(c.marksBefore)), 0);
          const raw = (scoreSheet(answers, after).quarters - scoreSheet(answers, before).quarters) / 4;
          expect(delta).toBeCloseTo(raw, 10);
        },
      ),
    );
  });
});

describe('normalisation', () => {
  it('maps every shift onto the overall mean and spread, deterministically', () => {
    const marks = [
      ...[40, 80, 120].map((q, i) => ({ candidateId: `a${i}`, shift: 1, quarters: q })),
      ...[200, 240, 280].map((q, i) => ({ candidateId: `b${i}`, shift: 2, quarters: q })),
    ];
    const n = normalise(marks);
    const byId = Object.fromEntries(n.marks.map((m) => [m.candidateId, m.normalised]));
    // Same rank within the shift → same normalised mark across shifts.
    expect(byId.a0).toBe(byId.b0);
    expect(byId.a2).toBe(byId.b2);
    expect(n.overall.n).toBe(6);
    expect(normalise([...marks].reverse())).toEqual(n);
  });
});
