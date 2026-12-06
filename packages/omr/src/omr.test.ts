import { describe, expect, it } from 'vitest';
import { CorruptSheetError, type Option, QUESTIONS, encodeSheet, readSheet } from './index.ts';

const marks = (fn: (q: number) => Option[]) => Array.from({ length: QUESTIONS }, (_, q) => fn(q));

describe('answer sheet format', () => {
  it('reads back exactly what was marked', () => {
    const m = marks((q) => (q % 7 === 0 ? [] : q % 11 === 0 ? ['A', 'C'] : [(['A', 'B', 'C', 'D'] as const)[q % 4]!]));
    const r = readSheet(encodeSheet({ rollDigits: '0123456789', marks: m }));
    expect(r.rollNumber).toBe('PH0123456789');
    expect(r.confident).toBe(true);
    expect(r.answers).toHaveLength(150);
    expect(r.answers[0]).toBe('-');
    expect(r.answers[11]).toBe('*');
    expect(r.answers[1]).toBe('B');
  });

  it('marks smudged sheets as needing a person', () => {
    const r = readSheet(encodeSheet({ rollDigits: '5555555555', marks: marks(() => ['B']), smudges: [[37, 'C']] }));
    expect(r.confident).toBe(false);
    expect(r.unsure).toEqual([37]);
    expect(r.answers[36]).toBe('B');
  });

  it('rejects images that are not sheets', () => {
    expect(() => readSheet(Buffer.from('definitely not a png'))).toThrow(CorruptSheetError);
  });
});
