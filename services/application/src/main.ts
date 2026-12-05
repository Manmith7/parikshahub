import { fileURLToPath } from 'node:url';
import { logger, runService } from '@ph/common';

/**
 * application: owns applicants, photos, district and department preferences, accessibility needs, contacts.
 * Talks to other services only through events and work queues.
 */
await runService({
  name: 'application',
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  events: {
    'platform.ping': async ({ envelope }) => {
      logger.info({ eventId: envelope.eventId }, 'platform ping received');
    },
  },
});
