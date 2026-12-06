import { type EventType, knownVersions, routingKey } from './events.ts';
import { SERVICES, type ServiceName } from './services.ts';

/**
 * Broker topology as code. Every process declares all of it at boot (idempotently),
 * so a producer can never publish into a queue that does not exist yet.
 *
 *   events  (topic)   routing key <type>.v<N>   → <service>.<type>.v<N>    (one queue per consumer per version)
 *   work    (direct)  routing key <queue name>  → <queue name>             (competing workers)
 *   retry.<tier> (fanout) → queue retry.<tier> (TTL) → dead-letters via the default exchange
 *                          back to the original queue (routing key = queue name)
 *   dlx     (direct)  routing key <queue>.dlq   → <queue>.dlq              (inspect, then replay or discard)
 */
export const EXCHANGES = {
  events: 'events',
  work: 'work',
  deadLetter: 'dlx',
} as const;

export const RETRY_TIERS = {
  '1s': 1_000,
  '5s': 5_000,
  '30s': 30_000,
  '2m': 120_000,
  '5m': 300_000,
} as const;

export type RetryTier = keyof typeof RETRY_TIERS;

export function retryExchange(tier: RetryTier): string {
  return `retry.${tier}`;
}

/** Each service lists the events it consumes. */
export const SUBSCRIPTIONS: Record<ServiceName, readonly EventType[]> = {
  gateway: [],
  application: ['platform.ping'],
  payment: ['platform.ping', 'application.submitted', 'evaluation.objection_created', 'evaluation.objection_decided'],
  allocation: ['platform.ping', 'application.submitted', 'payment.fee_cleared'],
  admitcard: ['platform.ping', 'application.submitted', 'application.photo_updated', 'allocation.seat_assignment_changed'],
  scan: ['platform.ping', 'allocation.seat_assignment_changed'],
  evaluation: ['platform.ping', 'scan.sheet_accepted', 'payment.objection_fee_paid'],
  results: ['platform.ping', 'application.submitted', 'scan.shift_closed', 'evaluation.scoring_run_completed', 'evaluation.normalisation_computed'],
  notification: ['platform.ping', 'ops.alert', 'application.submitted', 'admitcard.reissued', 'results.revision_staged', 'results.revision_published'],
  lookup: ['platform.ping', 'admitcard.status_changed', 'results.revision_staged'],
};

export interface QueueDefinition {
  /** Service whose worker process consumes the queue. */
  consumer: ServiceName;
  description: string;
  /** Delays between attempts; after the last one the message goes to the DLQ. */
  backoff: readonly RetryTier[];
  /** Messages in flight per consumer; defaults to the process's PREFETCH. */
  prefetch?: number;
}

/**
 * Work queues. Urgent and bulk admit-card work are separate queues, so a reissue
 * never waits behind a 9-lakh bulk run.
 */
export const QUEUES = {
  'allocation.run': {
    consumer: 'allocation',
    description: 'Compute a deterministic seat allocation and commit it.',
    backoff: ['5s', '30s', '2m'],
  },
  'admitcard.generate.urgent': {
    consumer: 'admitcard',
    description: 'Generate one admit card ahead of bulk work (photo change, centre reissue).',
    backoff: ['1s', '5s', '30s'],
  },
  'admitcard.generate.bulk': {
    consumer: 'admitcard',
    description: 'Generate a chunk of admit cards for a release run.',
    backoff: ['5s', '30s', '2m'],
    prefetch: 1,
  },
  'scan.read': {
    consumer: 'scan',
    description: 'Read one uploaded answer-sheet image (OMR).',
    backoff: ['5s', '30s', '2m'],
  },
  'scoring.chunk': {
    consumer: 'evaluation',
    description: 'Score a chunk of sheets against one answer-key version.',
    backoff: ['5s', '30s', '2m'],
  },
  'scoring.sheet': {
    consumer: 'evaluation',
    description: 'Score one late-accepted sheet into the current scoring run.',
    backoff: ['5s', '30s', '2m'],
  },
  'payment.refund': {
    consumer: 'payment',
    description: 'Refund an upheld objection fee through the gateway (idempotency key = refund id).',
    backoff: ['5s', '30s', '2m', '5m'],
  },
  'notify.sms': {
    consumer: 'notification',
    description: 'Send notifications through the SMS vendor under the global rate limit.',
    backoff: ['5s', '30s', '2m'],
  },
  'notify.whatsapp': {
    consumer: 'notification',
    description: 'Send notifications through the WhatsApp vendor.',
    backoff: ['5s', '30s', '2m'],
  },
  'results.webhook.deliver': {
    consumer: 'results',
    description: 'Deliver pending signed notifications to one department, in sequence order.',
    backoff: ['5s', '30s'],
  },
} as const satisfies Record<string, QueueDefinition>;

export type QueueName = keyof typeof QUEUES;

export function isQueueName(value: string): value is QueueName {
  return Object.hasOwn(QUEUES, value);
}

export function eventQueueName(service: ServiceName, type: EventType, version: number): string {
  return `${service}.${type}.v${version}`;
}

export function deadLetterQueueName(queue: string): string {
  return `${queue}.dlq`;
}

export interface EventQueueBinding {
  queue: string;
  service: ServiceName;
  type: EventType;
  version: number;
  routingKey: string;
}

/** One queue per (consumer service, event type, version). */
export function eventQueueBindings(): EventQueueBinding[] {
  const out: EventQueueBinding[] = [];
  for (const service of SERVICES) {
    for (const type of SUBSCRIPTIONS[service]) {
      for (const version of knownVersions(type)) {
        out.push({
          queue: eventQueueName(service, type, version),
          service,
          type,
          version,
          routingKey: routingKey(type, version),
        });
      }
    }
  }
  return out;
}
