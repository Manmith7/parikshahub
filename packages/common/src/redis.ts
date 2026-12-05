import { Redis } from 'ioredis';
import { logger } from './logger.ts';

export type { Redis } from 'ioredis';

export function createRedis(url: string, name: string): Redis {
  const client = new Redis(url, {
    connectionName: `${process.env.SERVICE_NAME ?? 'ph'}:${name}`,
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
  });
  client.on('error', (err) => logger.warn({ err: err.message, name }, 'redis error'));
  return client;
}
