import { describe, expect, it } from 'vitest';
import { EVENTS, eventQueueBindings, knownVersions, parsePayload, routingKey } from './index.ts';

describe('contracts', () => {
  it('every event lists only versions it has schemas for', () => {
    for (const [type, def] of Object.entries(EVENTS)) {
      const known = knownVersions(type as keyof typeof EVENTS);
      for (const v of def.publish) expect(known, type).toContain(v);
      expect(known, type).toContain(def.latest);
    }
  });

  it('declares one queue per consumer per event version', () => {
    const queues = eventQueueBindings().map((b) => b.queue);
    expect(new Set(queues).size).toBe(queues.length);
    expect(queues).toContain('payment.application.submitted.v1');
  });

  it('rejects payloads that do not match the schema', () => {
    expect(() => parsePayload('platform.ping', 1, { note: 1 })).toThrow();
    expect(routingKey('platform.ping', 1)).toBe('platform.ping.v1');
  });
});
