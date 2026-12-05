import { fileURLToPath } from 'node:url';
import { logger, runService } from '@ph/common';

/**
 * payment: owns exam-fee accounts, gateway orders and callbacks, the ledger, objection fees and refunds.
 * Talks to other services only through events and work queues.
 */
await runService({
  name: 'payment',
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  events: {
    'platform.ping': async ({ envelope }) => {
      logger.info({ eventId: envelope.eventId }, 'platform ping received');
    },
  },
});
