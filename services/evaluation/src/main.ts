import { fileURLToPath } from 'node:url';
import { logger, runService } from '@ph/common';

/**
 * evaluation: owns answer keys, objections, scoring runs, normalisation versions.
 * Talks to other services only through events and work queues.
 */
await runService({
  name: 'evaluation',
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  events: {
    'platform.ping': async ({ envelope }) => {
      logger.info({ eventId: envelope.eventId }, 'platform ping received');
    },
  },
});
