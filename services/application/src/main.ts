import { fileURLToPath } from 'node:url';
import express, { type Express, type Request, type Response } from 'express';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  BUCKETS,
  badRequest,
  type DbOrTx,
  type ServiceContext,
  clock,
  conflict,
  type EmitInput,
  emitEvent,
  emitEvents,
  logger,
  notFound,
  parseInput,
  principalOf,
  requireDb,
  requireRole,
  runService,
  uuidv7,
} from '@ph/common';
import { applications } from './db/schema.ts';

/**
 * application: owns applicants' applications, photos, district and department
 * preferences, accessibility needs and contacts. Announces every change as a
 * state-based event so downstream services keep their own copies.
 */

const applicationBody = z.object({
  name: z.string().trim().min(2).max(120),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  phone: z.string().regex(/^\+?\d{10,13}$/),
  whatsappOptIn: z.boolean().default(false),
  districtPrefs: z.array(z.string().min(1)).length(3).refine((d) => new Set(d).size === 3, 'Districts must differ'),
  accessibility: z.object({ groundFloor: z.boolean(), scribe: z.boolean() }).default({ groundFloor: false, scribe: false }),
  deptPrefs: z.array(z.string().min(1)).max(40).default([]),
  feeWaiver: z.boolean().default(false),
});

/** Bulk import used by the seed tool and scenarios: explicit ids and application times. */
const bulkBody = z.object({
  applications: z
    .array(applicationBody.extend({ candidateId: z.string().uuid(), submittedAt: z.iso.datetime({ offset: true }) }))
    .min(1)
    .max(5_000),
});

type Row = typeof applications.$inferSelect;

function toView(r: Row) {
  return {
    examId: r.examId,
    applicationId: r.applicationId,
    candidateId: r.candidateId,
    name: r.name,
    dob: r.dob,
    phone: r.phone,
    whatsappOptIn: r.whatsappOptIn,
    districtPrefs: r.districtPrefs,
    accessibility: { groundFloor: r.needsGroundFloor, scribe: r.needsScribe },
    deptPrefs: r.deptPrefs,
    feeWaiver: r.feeWaiver,
    submittedAt: r.submittedAt,
    version: r.version,
    photo: r.photoKey ? { version: r.photoVersion, sha256: r.photoSha256 } : null,
  };
}

function submittedEvent(r: Row): EmitInput<'application.submitted'> {
  return {
    type: 'application.submitted',
    examId: r.examId,
    aggregateId: r.candidateId,
    aggregateVersion: r.version,
    payload: {
      applicationId: r.applicationId,
      candidateId: r.candidateId,
      name: r.name,
      dob: r.dob,
      phone: r.phone,
      whatsappOptIn: r.whatsappOptIn,
      districtPrefs: r.districtPrefs,
      accessibility: { groundFloor: r.needsGroundFloor, scribe: r.needsScribe },
      deptPrefs: r.deptPrefs,
      feeWaiver: r.feeWaiver,
      submittedAt: new Date(r.submittedAt).toISOString(),
      version: r.version,
    },
  };
}

async function emitSubmitted(tx: DbOrTx, r: Row): Promise<void> {
  await emitEvent(tx, submittedEvent(r));
}

function registerRoutes(app: Express, svc: ServiceContext): void {
  const db = requireDb(svc);

  app.post('/exams/:examId/application', requireRole('candidate'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const body = parseInput(applicationBody, req.body);
    const candidateId = principalOf(res).sub;
    const row = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(applications)
        .values({
          examId,
          candidateId,
          applicationId: uuidv7(),
          name: body.name,
          dob: body.dob,
          phone: body.phone,
          whatsappOptIn: body.whatsappOptIn,
          districtPrefs: body.districtPrefs,
          needsGroundFloor: body.accessibility.groundFloor,
          needsScribe: body.accessibility.scribe,
          deptPrefs: body.deptPrefs,
          feeWaiver: body.feeWaiver,
          submittedAt: clock.now(examId).toISOString(),
        })
        .onConflictDoNothing()
        .returning();
      if (!created) throw conflict('You have already applied for this exam');
      await emitSubmitted(tx, created);
      return created;
    });
    res.status(201).json(toView(row));
  });

  app.get('/exams/:examId/application', requireRole('candidate'), async (req: Request, res: Response) => {
    const [row] = await db
      .select()
      .from(applications)
      .where(and(eq(applications.examId, String(req.params.examId)), eq(applications.candidateId, principalOf(res).sub)));
    if (!row) throw notFound('No application for this exam');
    res.json(toView(row));
  });

  // Photo upload: the image goes to object storage; the database keeps only its key, hash and version.
  app.put(
    '/exams/:examId/application/photo',
    requireRole('candidate'),
    express.raw({ type: ['image/jpeg', 'image/png'], limit: '2mb' }),
    async (req: Request, res: Response) => {
      const examId = String(req.params.examId);
      const candidateId = principalOf(res).sub;
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        throw badRequest('Send the photo as image/jpeg or image/png');
      }
      const ext = req.header('content-type') === 'image/png' ? 'png' : 'jpg';
      // The bytes must really be the declared image type: a card is rendered from them later.
      const body = req.body as Buffer;
      const looksPng = body.length > 8 && body.readUInt32BE(0) === 0x89504e47;
      const looksJpeg = body.length > 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff;
      if ((ext === 'png' && !looksPng) || (ext === 'jpg' && !looksJpeg)) throw badRequest('The file is not a valid PNG or JPEG image');
      const row = await db.transaction(async (tx) => {
        // Row lock: concurrent uploads get consecutive versions, never the same one.
        const [current] = await tx
          .select()
          .from(applications)
          .where(and(eq(applications.examId, examId), eq(applications.candidateId, candidateId)))
          .for('update');
        if (!current) throw notFound('Apply before uploading a photo');
        const photoVersion = current.photoVersion + 1;
        const key = `${examId}/${candidateId}/v${photoVersion}.${ext}`;
        const put = await svc.storage.put(BUCKETS.photos, key, req.body as Buffer, `image/${ext === 'png' ? 'png' : 'jpeg'}`);
        const [updated] = await tx
          .update(applications)
          .set({ photoKey: key, photoSha256: put.sha256, photoVersion })
          .where(and(eq(applications.examId, examId), eq(applications.candidateId, candidateId)))
          .returning();
        await emitEvent(tx, {
          type: 'application.photo_updated',
          examId,
          aggregateId: candidateId,
          aggregateVersion: photoVersion,
          payload: { applicationId: current.applicationId, candidateId, photoKey: key, photoSha256: put.sha256, photoVersion },
        });
        return updated!;
      });
      res.json(toView(row));
    },
  );

  app.post('/admin/exams/:examId/applications/bulk', requireRole('admin'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const body = parseInput(bulkBody, req.body);
    const inserted = await db.transaction(async (tx) => {
      const rows = await tx
        .insert(applications)
        .values(
          body.applications.map((a) => ({
            examId,
            candidateId: a.candidateId,
            applicationId: uuidv7(),
            name: a.name,
            dob: a.dob,
            phone: a.phone,
            whatsappOptIn: a.whatsappOptIn,
            districtPrefs: a.districtPrefs,
            needsGroundFloor: a.accessibility.groundFloor,
            needsScribe: a.accessibility.scribe,
            deptPrefs: a.deptPrefs,
            feeWaiver: a.feeWaiver,
            submittedAt: a.submittedAt,
          })),
        )
        .onConflictDoNothing()
        .returning();
      await emitEvents(tx, rows.map(submittedEvent));
      return rows.length;
    });
    logger.info({ examId, inserted }, 'bulk applications imported');
    res.status(201).json({ inserted, skipped: body.applications.length - inserted });
  });

  app.get('/admin/exams/:examId/applications/count', requireRole('admin', 'helpdesk'), async (req: Request, res: Response) => {
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(applications)
      .where(eq(applications.examId, String(req.params.examId)));
    res.json({ count: row?.n ?? 0 });
  });
}

await runService({
  name: 'application',
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  buckets: [BUCKETS.photos],
  routes: registerRoutes,
  events: {
    'platform.ping': async ({ envelope }) => {
      logger.info({ eventId: envelope.eventId }, 'platform ping received');
    },
  },
});
