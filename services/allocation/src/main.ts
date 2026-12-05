import { fileURLToPath } from 'node:url';
import { logger, runService } from '@ph/common';

/**
 * allocation: owns centres, seats, allocation runs, seat assignments, centre cancellations.
 * Talks to other services only through events and work queues.
 */
await runService({
  name: 'allocation',
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  events: {
    'platform.ping': async ({ envelope }) => {
      logger.info({ eventId: envelope.eventId }, 'platform ping received');
    },
  },
});
