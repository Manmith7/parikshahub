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
    // Inputs to publication (phase P7): recorded here so the gate can check them.
    'evaluation.scoring_run_completed': async ({ envelope, payload }) => {
      logger.info({ examId: envelope.examId, ...payload }, 'scoring run completed');
    },
    'evaluation.normalisation_computed': async ({ envelope, payload }) => {
      logger.info({ examId: envelope.examId, versionNo: payload.versionNo, allFinal: payload.allFinal }, 'normalisation available');
    },
  },
});
