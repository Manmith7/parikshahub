import amqp from 'amqplib';
import type { ChannelModel, ConfirmChannel, ConsumeMessage, Options } from 'amqplib';
import type { Redis } from 'ioredis';
import {
  EXCHANGES,
  QUEUES,
  RETRY_TIERS,
  type Envelope,
  type RetryTier,
  deadLetterQueueName,
  envelopeSchema,
  eventQueueBindings,
  retryExchange,
  routingKey,
} from '@ph/contracts';
import { newSpanId, runWithContext } from './context.ts';
import { uuidv7 } from './ids.ts';
import { logger } from './logger.ts';

/** Throw this from a handler when retrying cannot help (bad data, corrupt file). It goes straight to the DLQ. */
export class PermanentError extends Error {
  override name = 'PermanentError';
}

export interface Broker {
  connection: ChannelModel;
  /** Publish one message and wait for the broker's confirm. */
  publish(exchange: string, key: string, content: Buffer, options?: Options.Publish): Promise<void>;
  /** Publish many messages, then wait once for all confirms. */
  publishMany(messages: OutgoingMessage[]): Promise<void>;
  consume(queue: string, handler: MessageHandler, options?: ConsumeOptions): Promise<Consumer>;
  /** Raise an operational alert (best-effort, straight to the events exchange). */
  alert(alert: AlertInput): Promise<void>;
  close(): Promise<void>;
}

export interface OutgoingMessage {
  exchange: string;
  routingKey: string;
  content: Buffer;
  options?: Options.Publish;
}

export interface IncomingMessage {
  envelope: Envelope;
  queue: string;
  /** 0 on the first delivery through the retry tiers, 1 after the first retry, ... */
  attempt: number;
  redelivered: boolean;
  raw: ConsumeMessage;
}

export type MessageHandler = (message: IncomingMessage) => Promise<void>;

export interface ConsumeOptions {
  prefetch?: number;
  /** Delays between attempts. After the last, the message goes to the DLQ. */
  backoff?: readonly RetryTier[];
  /**
   * Crash-loop guard: a message whose processing kills the process is redelivered by the broker
   * without ever reaching our catch block. Count deliveries per message id in Redis and dead-letter
   * after this many, so one poison message cannot stall a queue.
   */
  maxDeliveries?: number;
  redis?: Redis;
}

export interface Consumer {
  queue: string;
  stop(): Promise<void>;
}

const DEFAULT_BACKOFF: readonly RetryTier[] = ['5s', '30s', '2m'];

export async function connectBroker(url: string, opts: { timeoutMs?: number; exitOnClose?: boolean } = {}): Promise<Broker> {
  const deadline = Date.now() + (opts.timeoutMs ?? 90_000);
  let connection: ChannelModel | undefined;
  for (let attempt = 1; !connection; attempt++) {
    try {
      connection = await amqp.connect(url, { clientProperties: { connection_name: process.env.SERVICE_NAME ?? 'ph' } });
    } catch (err) {
      if (Date.now() > deadline) throw err;
      logger.warn({ attempt, err: (err as Error).message }, 'broker not ready, retrying');
      await new Promise((r) => setTimeout(r, Math.min(500 * attempt, 3_000)));
    }
  }

  let closing = false;
  connection.on('error', (err) => logger.error({ err: err.message }, 'broker connection error'));
  connection.on('close', () => {
    if (closing) return;
    // Crash-only recovery: unacked messages return to their queues, the orchestrator restarts us.
    logger.fatal('broker connection lost; exiting so the process is restarted cleanly');
    if (opts.exitOnClose !== false) process.exit(1);
  });

  const publishChannel = await connection.createConfirmChannel();
  publishChannel.on('return', (msg) =>
    logger.error({ exchange: msg.fields.exchange, routingKey: msg.fields.routingKey }, 'unroutable message returned'),
  );
  publishChannel.on('error', (err) => logger.error({ err: err.message }, 'publish channel error'));

  async function write(ch: ConfirmChannel, m: OutgoingMessage): Promise<void> {
    const ok = ch.publish(m.exchange, m.routingKey, m.content, {
      persistent: true,
      contentType: 'application/json',
      mandatory: true,
      ...m.options,
    });
    if (!ok) await new Promise<void>((resolve) => ch.once('drain', () => resolve()));
  }

  const consumers = new Set<{ stop(): Promise<void> }>();

  const broker: Broker = {
    connection,
    async publish(exchange, key, content, options) {
      await write(publishChannel, { exchange, routingKey: key, content, options });
      await publishChannel.waitForConfirms();
    },
    async publishMany(messages) {
      for (const m of messages) await write(publishChannel, m);
      await publishChannel.waitForConfirms();
    },
    async consume(queue, handler, options = {}) {
      const inner = await startConsumer(connection, publishChannel, queue, handler, options);
      const consumer: Consumer = {
        queue,
        stop: async () => {
          await inner.stop();
          consumers.delete(consumer);
        },
      };
      consumers.add(consumer);
      return consumer;
    },
    async alert(alert) {
      await publishAlert(publishChannel, alert);
    },
    async close() {
      closing = true;
      for (const c of consumers) await c.stop().catch(() => undefined);
      await connection.close().catch(() => undefined);
    },
  };
  return broker;
}

/** Declare every exchange and queue in the contracts. Safe to run from every process, every boot. */
export async function declareTopology(broker: Broker): Promise<void> {
  const ch = await broker.connection.createChannel();
  try {
    await ch.assertExchange(EXCHANGES.events, 'topic', { durable: true });
    await ch.assertExchange(EXCHANGES.work, 'direct', { durable: true });
    await ch.assertExchange(EXCHANGES.deadLetter, 'direct', { durable: true });

    for (const [tier, ms] of Object.entries(RETRY_TIERS)) {
      const name = retryExchange(tier as RetryTier);
      await ch.assertExchange(name, 'fanout', { durable: true });
      // Expired messages dead-letter through the default exchange, keyed by their
      // original routing key: the name of the queue they came from.
      await ch.assertQueue(name, {
        durable: true,
        arguments: { 'x-message-ttl': ms, 'x-dead-letter-exchange': '' },
      });
      await ch.bindQueue(name, name, '');
    }

    for (const queue of Object.keys(QUEUES)) {
      await assertConsumerQueue(ch, queue);
      await ch.bindQueue(queue, EXCHANGES.work, queue);
    }

    for (const b of eventQueueBindings()) {
      await assertConsumerQueue(ch, b.queue);
      await ch.bindQueue(b.queue, EXCHANGES.events, b.routingKey);
    }
  } finally {
    await ch.close().catch(() => undefined);
  }
}

/** A quorum queue with its DLQ. Also used by tests for throwaway queues. */
export async function assertConsumerQueue(ch: amqp.Channel, queue: string): Promise<void> {
  const dlq = deadLetterQueueName(queue);
  await ch.assertQueue(dlq, { durable: true, arguments: { 'x-queue-type': 'quorum' } });
  await ch.bindQueue(dlq, EXCHANGES.deadLetter, dlq);
  await ch.assertQueue(queue, {
    durable: true,
    arguments: {
      'x-queue-type': 'quorum',
      // Broker-side backstop for redelivery loops; the Redis guard below is the primary one.
      'x-delivery-limit': 10,
      'x-dead-letter-exchange': EXCHANGES.deadLetter,
      'x-dead-letter-routing-key': dlq,
    },
  });
}

async function startConsumer(
  connection: ChannelModel,
  publishChannel: ConfirmChannel,
  queue: string,
  handler: MessageHandler,
  options: ConsumeOptions,
): Promise<{ stop(): Promise<void> }> {
  const backoff = options.backoff ?? DEFAULT_BACKOFF;
  const maxDeliveries = options.maxDeliveries ?? 5;
  const ch = await connection.createChannel();
  ch.on('error', (err) => logger.error({ err: err.message, queue }, 'consumer channel error'));
  await ch.prefetch(options.prefetch ?? 10);

  let inflight = 0;
  let stopping = false;

  const send = async (exchange: string, key: string, msg: ConsumeMessage, headers: Record<string, unknown>) => {
    const ok = publishChannel.publish(exchange, key, msg.content, {
      persistent: true,
      contentType: msg.properties.contentType ?? 'application/json',
      messageId: msg.properties.messageId,
      type: msg.properties.type,
      headers: { ...msg.properties.headers, ...headers },
    });
    if (!ok) await new Promise<void>((resolve) => publishChannel.once('drain', () => resolve()));
    await publishChannel.waitForConfirms();
  };

  const deadLetter = async (msg: ConsumeMessage, envelope: Envelope | undefined, reason: string, attempt: number) => {
    await send(EXCHANGES.deadLetter, deadLetterQueueName(queue), msg, {
      'x-original-queue': queue,
      'x-error': reason.slice(0, 1000),
      'x-failed-at': new Date().toISOString(),
      'x-attempts': attempt + 1,
    });
    logger.error({ queue, reason, eventId: envelope?.eventId, type: envelope?.type }, 'message dead-lettered');
    await publishAlert(publishChannel, {
      severity: 'warning',
      source: process.env.SERVICE_NAME ?? 'unknown',
      code: 'MESSAGE_DEAD_LETTERED',
      message: `A message on ${queue} was moved to ${deadLetterQueueName(queue)}: ${reason.slice(0, 200)}`,
      details: { queue, eventId: envelope?.eventId, type: envelope?.type },
      traceId: envelope?.traceId,
    }).catch((err) => logger.warn({ err: (err as Error).message }, 'could not publish alert'));
  };

  const processMessage = async (msg: ConsumeMessage) => {
    const attempt = Number(msg.properties.headers?.['x-attempt'] ?? 0);
    let envelope: Envelope | undefined;
    try {
      envelope = envelopeSchema.parse(JSON.parse(msg.content.toString('utf8'))) as Envelope;
    } catch (err) {
      await deadLetter(msg, undefined, `unparseable message: ${(err as Error).message}`, attempt);
      ch.ack(msg);
      return;
    }
    const env = envelope;

    // Only redeliveries are counted: the broker sets `redelivered` when an earlier delivery
    // was never acknowledged, i.e. the consumer died while holding it.
    if (options.redis && msg.fields.redelivered) {
      const key = `redeliveries:${queue}:${env.eventId}:${attempt}`;
      const redeliveries = await options.redis.incr(key);
      if (redeliveries === 1) await options.redis.expire(key, 24 * 3600);
      if (redeliveries >= maxDeliveries) {
        await deadLetter(msg, env, `delivered ${redeliveries + 1} times without completing (crash loop)`, attempt);
        ch.ack(msg);
        return;
      }
    }

    await runWithContext(
      { traceId: env.traceId, spanId: newSpanId(), causationId: env.eventId, examId: env.examId ?? undefined },
      async () => {
        try {
          await handler({ envelope: env, queue, attempt, redelivered: msg.fields.redelivered, raw: msg });
          ch.ack(msg);
        } catch (err) {
          const reason = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
          const tier = backoff[attempt];
          if (!(err instanceof PermanentError) && tier) {
            await send(retryExchange(tier), queue, msg, { 'x-attempt': attempt + 1, 'x-last-error': reason.slice(0, 500) });
            logger.warn({ queue, type: env.type, eventId: env.eventId, attempt: attempt + 1, tier, reason }, 'handler failed, retry scheduled');
          } else {
            await deadLetter(msg, env, reason, attempt);
          }
          ch.ack(msg);
        }
      },
    );
  };

  const { consumerTag } = await ch.consume(
    queue,
    (msg) => {
      if (!msg) return; // consumer cancelled by the broker
      inflight++;
      processMessage(msg)
        .catch((err) => {
          // Could not even retry or dead-letter (broker trouble): leave it unacked;
          // it returns to the queue when the channel closes.
          logger.error({ err: (err as Error).message, queue }, 'message handling failed irrecoverably');
        })
        .finally(() => {
          inflight--;
        });
    },
    { noAck: false },
  );

  return {
    async stop() {
      if (stopping) return;
      stopping = true;
      await ch.cancel(consumerTag).catch(() => undefined);
      const deadline = Date.now() + 30_000;
      while (inflight > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      await ch.close().catch(() => undefined);
    },
  };
}

export interface AlertInput {
  severity: 'info' | 'warning' | 'critical';
  source: string;
  code: string;
  message: string;
  details?: Record<string, unknown>;
  traceId?: string;
}

/**
 * Best-effort alert straight onto the events exchange (not through an outbox):
 * alerts are raised from failure paths where no transaction is open. The DLQ
 * itself remains the durable record of what failed.
 */
export async function publishAlert(ch: ConfirmChannel, alert: AlertInput): Promise<void> {
  const envelope: Envelope = {
    eventId: uuidv7(),
    type: 'ops.alert',
    version: 1,
    occurredAt: new Date().toISOString(),
    producer: process.env.SERVICE_NAME ?? 'unknown',
    traceId: alert.traceId ?? '0'.repeat(32),
    payload: {
      severity: alert.severity,
      source: alert.source,
      code: alert.code,
      message: alert.message,
      details: alert.details,
    },
  };
  ch.publish(EXCHANGES.events, routingKey('ops.alert', 1), Buffer.from(JSON.stringify(envelope)), {
    persistent: true,
    contentType: 'application/json',
    messageId: envelope.eventId,
    type: envelope.type,
  });
  await ch.waitForConfirms();
}
