import { fileURLToPath } from 'node:url';
import { logger, runService } from '@ph/common';

/**
 * results: owns merit lists, selections, result revisions, publication, department feeds.
 * Talks to other services only through events and work queues.
 */
await runService({
  name: 'results',
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  events: {
    'platform.ping': async ({ envelope }) => {
      logger.info({ eventId: envelope.eventId }, 'platform ping received');
    },
  },
});
