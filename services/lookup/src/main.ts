import { logger, runService } from '@ph/common';

/**
 * lookup: the public read models (result lookups, admit-card status, QR checks).
 * No database of its own: it serves from Redis, filled from events and rebuildable
 * from the producers' history, so it keeps answering when the services behind it are down.
 * Run several replicas; each is stateless.
 */
await runService({
  name: 'lookup',
  readModelEvents: {
    'platform.ping': async ({ envelope }) => {
      logger.info({ eventId: envelope.eventId }, 'platform ping received');
    },
  },
});
