import { z } from 'zod';
import type { ServiceName } from './services.ts';

/**
 * Event catalogue. Each event type has numbered versions; each version has a schema.
 *
 * Versioning rules (docs/events.md):
 * - Additive change (new optional field): same version. Readers ignore unknown fields.
 * - Breaking change: a new version. During the migration window the producer publishes
 *   every version listed in `publish` (built with `downcast`), each on its own routing key
 *   `<type>.v<N>`. Old consumers read vN, new consumers read vN+1 and upcast older copies.
 *   Every copy shares one eventId, so each consumer's inbox applies the event once.
 */
export interface EventDefinition<V extends Record<number, z.ZodType>, L extends number> {
  producer: ServiceName | 'any';
  description: string;
  versions: V;
  latest: L;
  /** Versions currently published. */
  publish: readonly (keyof V & number)[];
  /** upcast[n] turns a vN payload into vN+1. */
  upcast?: Partial<Record<number, (payload: never) => unknown>>;
  /** downcast[n] turns a vN payload into vN-1. */
  downcast?: Partial<Record<number, (payload: never) => unknown>>;
}

export function defineEvent<const V extends Record<number, z.ZodType>, const L extends keyof V & number>(
  def: EventDefinition<V, L>,
): EventDefinition<V, L> {
  return def;
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const seatChangedV1 = z.object({
  candidateId: z.string().uuid(),
  assignmentVersion: z.number().int().positive(),
  seat: z.object({
    centreId: z.string(),
    centreName: z.string(),
    district: z.string(),
    shift: z.number().int().min(1).max(3),
    seatNo: z.number().int().positive(),
    groundFloor: z.boolean(),
    scribeRoom: z.boolean(),
  }),
  reason: z.enum(['INITIAL', 'CENTRE_CANCELLED']),
  /** Reissues must not wait behind bulk work. */
  urgent: z.boolean(),
});

export const EVENTS = {
  'application.submitted': defineEvent({
    producer: 'application',
    description: 'A candidate submitted their application. State-based: carries the full application and its version.',
    versions: {
      1: z.object({
        applicationId: z.string().uuid(),
        candidateId: z.string().uuid(),
        name: z.string(),
        dob: isoDate,
        phone: z.string(),
        whatsappOptIn: z.boolean(),
        districtPrefs: z.array(z.string()).length(3),
        accessibility: z.object({ groundFloor: z.boolean(), scribe: z.boolean() }),
        deptPrefs: z.array(z.string()),
        feeWaiver: z.boolean(),
        submittedAt: z.string(),
        version: z.number().int().positive(),
      }),
    },
    latest: 1,
    publish: [1],
  }),
  'application.photo_updated': defineEvent({
    producer: 'application',
    description: 'A candidate uploaded a new photo. photoVersion only increases; consumers keep the highest.',
    versions: {
      1: z.object({
        applicationId: z.string().uuid(),
        candidateId: z.string().uuid(),
        photoKey: z.string(),
        photoSha256: z.string(),
        photoVersion: z.number().int().positive(),
      }),
    },
    latest: 1,
    publish: [1],
  }),
  'payment.fee_cleared': defineEvent({
    producer: 'payment',
    description: 'The exam fee is settled for a candidate: paid exactly once, or waived. Emitted once per candidate.',
    versions: {
      1: z.object({
        candidateId: z.string().uuid(),
        applicationId: z.string().uuid(),
        mode: z.enum(['PAID', 'WAIVED']),
        orderId: z.string().uuid().nullable(),
        amountPaise: z.number().int().nonnegative(),
        clearedAt: z.string(),
      }),
    },
    latest: 1,
    publish: [1],
  }),
  'payment.objection_fee_paid': defineEvent({
    producer: 'payment',
    description: 'The ₹100 fee for one answer-key objection was captured. Emitted once per objection.',
    versions: {
      1: z.object({
        objectionId: z.string().uuid(),
        candidateId: z.string().uuid(),
        orderId: z.string().uuid(),
        amountPaise: z.number().int().positive(),
        /** When the order was opened, on the exam clock: an order opened in the window counts. */
        orderedAt: z.string(),
        paidAt: z.string(),
      }),
    },
    latest: 1,
    publish: [1],
  }),
  'payment.refund_completed': defineEvent({
    producer: 'payment',
    description: 'An upheld objection\'s fee was refunded by the gateway. Emitted once per objection.',
    versions: {
      1: z.object({
        objectionId: z.string().uuid(),
        candidateId: z.string().uuid(),
        refundId: z.string().uuid(),
        gatewayRefundId: z.string(),
        amountPaise: z.number().int().positive(),
      }),
    },
    latest: 1,
    publish: [1],
  }),
  'allocation.seat_assignment_changed': defineEvent({
    producer: 'allocation',
    description:
      'A candidate\'s seat was assigned or moved. State-based: assignmentVersion only increases; consumers keep the highest. ' +
      'v2 (breaking) replaced the boolean `urgent` with `priority`; during the migration window both versions are published under one eventId.',
    versions: {
      1: seatChangedV1,
      2: seatChangedV1.omit({ urgent: true }).extend({
        /** Reissues (URGENT) must not wait behind bulk work (NORMAL). */
        priority: z.enum(['URGENT', 'NORMAL']),
      }),
    },
    latest: 2,
    publish: [1, 2],
    upcast: { 1: (p: z.output<typeof seatChangedV1>) => { const { urgent, ...rest } = p; return { ...rest, priority: urgent ? 'URGENT' : 'NORMAL' }; } },
    downcast: { 2: (p: Omit<z.output<typeof seatChangedV1>, 'urgent'> & { priority: 'URGENT' | 'NORMAL' }) => { const { priority, ...rest } = p; return { ...rest, urgent: priority === 'URGENT' }; } },
  }),
  'allocation.run_committed': defineEvent({
    producer: 'allocation',
    description: 'An allocation run was committed: every eligible candidate now holds exactly one seat.',
    versions: {
      1: z.object({
        runId: z.string().uuid(),
        candidates: z.number().int().nonnegative(),
        inputHash: z.string(),
        outputHash: z.string(),
      }),
    },
    latest: 1,
    publish: [1],
  }),
  'admitcard.status_changed': defineEvent({
    producer: 'admitcard',
    description: 'A card version changed status. State-based: (version, status) only moves forward; consumers keep the latest.',
    versions: {
      1: z.object({
        cardId: z.string().uuid(),
        candidateId: z.string().uuid(),
        version: z.number().int().positive(),
        status: z.enum(['PENDING', 'READY', 'SUPERSEDED']),
        centreId: z.string().nullable(),
        shift: z.number().int().nullable(),
      }),
    },
    latest: 1,
    publish: [1],
  }),
  'admitcard.reissued': defineEvent({
    producer: 'admitcard',
    description: 'A new card version replaced one the candidate already had (photo change, centre move). Notify once per version.',
    versions: {
      1: z.object({
        cardId: z.string().uuid(),
        candidateId: z.string().uuid(),
        version: z.number().int().positive(),
        reason: z.enum(['PHOTO_CHANGED', 'SEAT_CHANGED', 'DETAILS_CHANGED']),
      }),
    },
    latest: 1,
    publish: [1],
  }),
  'scan.sheet_accepted': defineEvent({
    producer: 'scan',
    description:
      'An answer sheet was read (or reviewed by a person), matched to a seated candidate who was present, and accepted for scoring. Once per sheet.',
    versions: {
      1: z.object({
        sheetId: z.string(),
        candidateId: z.string().uuid(),
        rollNumber: z.string(),
        centreId: z.string(),
        shift: z.number().int().min(1).max(3),
        /** 150 chars: A-D, '-' blank, '*' more than one mark. */
        answers: z.string().length(150),
        /** Claim check: the image itself stays in the object store. */
        imageKey: z.string(),
        imageSha256: z.string(),
        reviewed: z.boolean(),
      }),
    },
    latest: 1,
    publish: [1],
  }),
  'scan.shift_closed': defineEvent({
    producer: 'scan',
    description: 'Every sheet of a shift is decided (none received-but-unread, under review or awaiting attendance). Carries the accepted count the publication gate checks against.',
    versions: {
      1: z.object({
        shift: z.number().int().min(1).max(3),
        acceptedCount: z.number().int().nonnegative(),
        closedAt: z.string(),
      }),
    },
    latest: 1,
    publish: [1],
  }),
  'results.revision_staged': defineEvent({
    producer: 'results',
    description: 'A result revision passed the publication gate and is staged with its publish time. The entries are a file in the object store (claim check); lookup loads it and serves it from publishAt.',
    versions: {
      1: z.object({
        revNo: z.number().int().positive(),
        publishAt: z.string(),
        objectKey: z.string(),
        sha256: z.string(),
        count: z.number().int().nonnegative(),
        reason: z.string(),
      }),
    },
    latest: 1,
    publish: [1],
  }),
  'results.revision_published': defineEvent({
    producer: 'results',
    description: 'A staged revision reached its publish time.',
    versions: {
      1: z.object({ revNo: z.number().int().positive(), publishAt: z.string(), count: z.number().int().nonnegative() }),
    },
    latest: 1,
    publish: [1],
  }),
  'evaluation.scoring_run_completed': defineEvent({
    producer: 'evaluation',
    description: 'Every accepted sheet of a shift was scored against one answer-key version.',
    versions: {
      1: z.object({
        runId: z.string().uuid(),
        shift: z.number().int(),
        keyVersion: z.number().int().positive(),
        keyStage: z.enum(['PROVISIONAL', 'FINAL']),
        sheets: z.number().int().nonnegative(),
      }),
    },
    latest: 1,
    publish: [1],
  }),
  'evaluation.objection_created': defineEvent({
    producer: 'evaluation',
    description: 'A candidate objected to one question of the provisional key; it counts once its fee is paid.',
    versions: {
      1: z.object({
        objectionId: z.string().uuid(),
        candidateId: z.string().uuid(),
        shift: z.number().int(),
        question: z.number().int().min(1).max(150),
        claimed: z.enum(['A', 'B', 'C', 'D']),
        amountPaise: z.number().int().positive(),
      }),
    },
    latest: 1,
    publish: [1],
  }),
  'evaluation.objection_decided': defineEvent({
    producer: 'evaluation',
    description: 'A paid objection was judged against the final key. UPHELD is final; a REJECTED one can still become UPHELD under a later final key.',
    versions: {
      1: z.object({
        objectionId: z.string().uuid(),
        candidateId: z.string().uuid(),
        shift: z.number().int(),
        question: z.number().int(),
        outcome: z.enum(['UPHELD', 'REJECTED']),
        keyVersion: z.number().int().positive(),
        amountPaise: z.number().int().positive(),
      }),
    },
    latest: 1,
    publish: [1],
  }),
  'evaluation.normalisation_computed': defineEvent({
    producer: 'evaluation',
    description: 'A new normalisation version over the latest scoring run of every shift. The marks file is in the object store (claim check).',
    versions: {
      1: z.object({
        versionId: z.string().uuid(),
        versionNo: z.number().int().positive(),
        runIds: z.array(z.string().uuid()),
        objectKey: z.string(),
        sha256: z.string(),
        count: z.number().int().nonnegative(),
        allFinal: z.boolean(),
        reason: z.string(),
      }),
    },
    latest: 1,
    publish: [1],
  }),
  'platform.ping': defineEvent({
    producer: 'gateway',
    description: 'Self-test broadcast: every subscribed service records it, proving outbox → broker → inbox and tracing.',
    versions: {
      1: z.object({ note: z.string(), requestedBy: z.string() }),
    },
    latest: 1,
    publish: [1],
  }),
  'ops.alert': defineEvent({
    producer: 'any',
    description: 'Something needs a person: a message went to a dead-letter queue, a gate failed, a vendor is down.',
    versions: {
      1: z.object({
        severity: z.enum(['info', 'warning', 'critical']),
        source: z.string(),
        code: z.string(),
        message: z.string(),
        details: z.record(z.string(), z.unknown()).optional(),
      }),
    },
    latest: 1,
    publish: [1],
  }),
};

export type EventType = keyof typeof EVENTS;
type Def<E extends EventType> = (typeof EVENTS)[E];
export type EventVersion<E extends EventType> = keyof Def<E>['versions'] & number;
export type PayloadOf<E extends EventType, V extends EventVersion<E> = Extract<Def<E>['latest'], EventVersion<E>>> = z.output<
  Def<E>['versions'][V]
>;

export function isEventType(type: string): type is EventType {
  return Object.hasOwn(EVENTS, type);
}

export function eventDefinition(type: EventType): EventDefinition<Record<number, z.ZodType>, number> {
  return EVENTS[type] as unknown as EventDefinition<Record<number, z.ZodType>, number>;
}

export function knownVersions(type: EventType): number[] {
  return Object.keys(eventDefinition(type).versions)
    .map(Number)
    .sort((a, b) => a - b);
}

export function routingKey(type: string, version: number): string {
  return `${type}.v${version}`;
}

/** Validate a payload against one version's schema. Throws a ZodError on mismatch. */
export function parsePayload(type: EventType, version: number, payload: unknown): unknown {
  const schema = eventDefinition(type).versions[version];
  if (!schema) throw new Error(`Unknown version ${version} of ${type}`);
  return schema.parse(payload);
}

/** Convert a payload between versions, one step at a time, with the registered casters. */
export function convertPayload(type: EventType, payload: unknown, from: number, to: number): unknown {
  const def = eventDefinition(type);
  let current = payload;
  for (let v = from; v < to; v++) {
    const up = def.upcast?.[v];
    if (!up) throw new Error(`No upcaster ${type} v${v} → v${v + 1}`);
    current = (up as (p: unknown) => unknown)(current);
  }
  for (let v = from; v > to; v--) {
    const down = def.downcast?.[v];
    if (!down) throw new Error(`No downcaster ${type} v${v} → v${v - 1}`);
    current = (down as (p: unknown) => unknown)(current);
  }
  return current;
}
