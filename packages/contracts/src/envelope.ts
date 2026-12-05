import { z } from 'zod';

/**
 * The one message shape on the broker, for events and for jobs.
 * - eventId: unique per logical message; the same across the copies of a
 *   dual-published event, so a consumer's inbox applies it once whichever copy arrives first.
 * - aggregateVersion: lets consumers apply state-based events last-writer-wins,
 *   which tolerates late, duplicated and reordered delivery.
 */
export const envelopeSchema = z.object({
  eventId: z.string().uuid(),
  type: z.string().min(1),
  version: z.number().int().positive(),
  examId: z.string().nullish(),
  aggregateId: z.string().nullish(),
  aggregateVersion: z.number().int().nullish(),
  occurredAt: z.string(),
  producer: z.string(),
  traceId: z.string(),
  causationId: z.string().nullish(),
  payload: z.unknown(),
});

export type Envelope<P = unknown> = Omit<z.infer<typeof envelopeSchema>, 'payload'> & { payload: P };
