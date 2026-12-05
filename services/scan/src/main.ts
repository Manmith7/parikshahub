import { fileURLToPath } from 'node:url';
import { logger, runService } from '@ph/common';

/**
 * scan: owns hub batches, answer-sheet images, OMR reading, manual review, attendance.
 * Talks to other services only through events and work queues.
 */
await runService({
  name: 'scan',
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  events: {
    'platform.ping': async ({ envelope }) => {
      logger.info({ eventId: envelope.eventId }, 'platform ping received');
    },
  },
});
