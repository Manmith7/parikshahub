import { describe, expect, it } from 'vitest';
import { traceIdFromHeaders } from './context.ts';
import { uuidv7 } from './ids.ts';

describe('ids and trace headers', () => {
  it('uuidv7 is a valid, time-ordered UUID', () => {
    const a = uuidv7();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const ids = Array.from({ length: 50 }, () => uuidv7());
    expect(ids.map((i) => i.slice(0, 13))).toEqual([...ids].map((i) => i.slice(0, 13)).sort());
  });

  it('continues an incoming W3C traceparent and rejects junk', () => {
    const id = 'a'.repeat(32);
    expect(traceIdFromHeaders(`00-${id}-${'b'.repeat(16)}-01`)).toBe(id);
    expect(traceIdFromHeaders(undefined, id)).toBe(id);
    expect(traceIdFromHeaders('garbage', 'nope')).toBeUndefined();
  });
});
