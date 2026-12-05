import { fileURLToPath } from 'node:url';
import { logger, runService } from '@ph/common';

/**
 * admitcard: owns admit-card versions and release runs; generates PDFs in its worker.
 * Talks to other services only through events and work queues.
 */
await runService({
  name: 'admitcard',
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  events: {
    'platform.ping': async ({ envelope }) => {
      logger.info({ eventId: envelope.eventId }, 'platform ping received');
    },
  },
});
