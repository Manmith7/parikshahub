import { describe, expect, it } from 'vitest';
import { EVENTS, convertPayload, eventQueueBindings, knownVersions, parsePayload, routingKey } from './index.ts';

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

  it('seat_assignment_changed v1 and v2 convert both ways without loss', () => {
    const seat = { centreId: 'D01-C01', centreName: 'Centre 1', district: 'D01', shift: 2, seatNo: 7, groundFloor: true, scribeRoom: false };
    const v1 = { candidateId: '01890000-0000-7000-8000-000000000001', assignmentVersion: 2, seat, reason: 'CENTRE_CANCELLED' as const, urgent: true };
    const v2 = parsePayload('allocation.seat_assignment_changed', 2, convertPayload('allocation.seat_assignment_changed', v1, 1, 2));
    expect(v2).toEqual({ candidateId: v1.candidateId, assignmentVersion: 2, seat, reason: 'CENTRE_CANCELLED', priority: 'URGENT' });
    const back = parsePayload('allocation.seat_assignment_changed', 1, convertPayload('allocation.seat_assignment_changed', v2, 2, 1));
    expect(back).toEqual(v1);
    expect(() => parsePayload('allocation.seat_assignment_changed', 2, v1)).toThrow();
    expect(EVENTS['allocation.seat_assignment_changed'].publish).toEqual([1, 2]);
  });
});
