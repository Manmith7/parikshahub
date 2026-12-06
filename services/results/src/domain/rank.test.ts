import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { rankMarks } from './rank.ts';

const row = (rollNumber: string, normalised: string, wrong: number, dob: string) => ({ rollNumber, normalised, wrong, dob });

describe('merit ranking', () => {
  it('orders by normalised marks, then fewer wrong answers, then earlier date of birth', () => {
    const ranked = rankMarks([
      row('PH03', '80.50', 5, '2000-01-01'),
      row('PH01', '92.25', 9, '2001-05-05'),
      row('PH04', '80.50', 3, '2002-02-02'),
      row('PH05', '80.50', 3, '1999-12-31'),
      row('PH02', '100.00', 0, '2003-03-03'),
    ]);
    expect(ranked.map((r) => [r.rollNumber, r.rank])).toEqual([
      ['PH02', 1],
      ['PH01', 2],
      ['PH05', 3], // same marks and wrong answers as PH04, born earlier
      ['PH04', 4],
      ['PH03', 5], // more wrong answers
    ]);
  });

  it('gives a shared rank only when marks, wrong answers and date of birth are all equal', () => {
    const ranked = rankMarks([row('PH09', '70.00', 2, '2000-01-01'), row('PH07', '70.00', 2, '2000-01-01'), row('PH08', '69.99', 0, '1990-01-01')]);
    expect(ranked.map((r) => [r.rollNumber, r.rank])).toEqual([
      ['PH07', 1],
      ['PH09', 1],
      ['PH08', 3],
    ]);
  });

  it('compares marks exactly, not as floating point', () => {
    const ranked = rankMarks([row('PH1', '-0.01', 0, '2000-01-01'), row('PH2', '0.00', 9, '2000-01-01'), row('PH3', '-10.50', 0, '2000-01-01')]);
    expect(ranked.map((r) => r.rollNumber)).toEqual(['PH2', 'PH1', 'PH3']);
  });

  it('does not depend on input order', () => {
    const arb = fc.array(
      fc.record({
        rollNumber: fc.stringMatching(/^PH\d{4}$/),
        normalised: fc.integer({ min: -5000, max: 60000 }).map((h) => (h / 100).toFixed(2)),
        wrong: fc.integer({ min: 0, max: 150 }),
        dob: fc.constantFrom('1995-01-01', '1998-06-15', '2000-01-15'),
      }),
      { maxLength: 60 },
    );
    fc.assert(
      fc.property(arb, (rows) => {
        const unique = [...new Map(rows.map((r) => [r.rollNumber, r] as const)).values()];
        expect(rankMarks([...unique].reverse())).toEqual(rankMarks(unique));
      }),
    );
  });
});
