import { and, asc, eq, sql } from 'drizzle-orm';
import { BUCKETS, type ServiceContext, logger, requireDb, sha256Hex } from '@ph/common';
import { rollNumber } from '@ph/contracts';
import { inbox, meritEntries, revisions } from './db/schema.ts';
import { type NormLine, type Person, insertMerit, renderRevision } from './publication.ts';

export interface RebuiltRevision {
  revNo: number;
  status: string;
  count: number;
  publishedHash: string;
  rebuiltHash: string;
  matches: boolean;
  restored: boolean;
}

/**
 * Rebuild the merit list of every revision of an exam from this service's own history only
 * (scenario 18): the events it consumed, as kept in its inbox (applications, normalisation
 * announcements), and the normalisation files they point to, verified by checksum. It does
 * not read the projections it is rebuilding (merit_entries, result_candidates, norm_versions).
 *
 * Each rebuilt revision is rendered with the same pure function that staged it and compared,
 * byte for byte through its hash, with the published content hash. Only a revision that
 * matches is written back; a mismatch is reported and nothing is written for it.
 */
export async function rebuildMerit(svc: ServiceContext, examId: string): Promise<RebuiltRevision[]> {
  const db = requireDb(svc);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(727500, hashtext(${examId}))`);
    const history = await tx
      .select({ type: inbox.type, payload: inbox.payload })
      .from(inbox)
      .where(and(eq(inbox.consumer, 'results'), eq(inbox.examId, examId), sql`${inbox.type} in ('application.submitted', 'evaluation.normalisation_computed')`))
      .orderBy(asc(inbox.receivedAt));

    // Candidates as their applications last said (highest application version wins).
    const people = new Map<string, Person & { version: number }>();
    const norms = new Map<string, { objectKey: string; sha256: string; count: number; versionNo: number }>();
    for (const h of history) {
      const p = h.payload as Record<string, unknown>;
      if (h.type === 'application.submitted') {
        const id = String(p.candidateId);
        const version = Number(p.version ?? 1);
        if ((people.get(id)?.version ?? 0) < version) people.set(id, { rollNumber: rollNumber(id), name: String(p.name), dob: String(p.dob), version });
      } else {
        norms.set(String(p.versionId), { objectKey: String(p.objectKey), sha256: String(p.sha256), count: Number(p.count), versionNo: Number(p.versionNo) });
      }
    }

    const revs = await tx.select().from(revisions).where(eq(revisions.examId, examId)).orderBy(asc(revisions.revNo));
    const out: RebuiltRevision[] = [];
    for (const rev of revs) {
      const norm = norms.get(rev.normVersionId);
      if (!norm) throw new Error(`revision ${rev.revNo}: normalisation ${rev.normVersionId} is not in this service's history`);
      const file = await svc.storage.getBytes(BUCKETS.exports, norm.objectKey);
      if (sha256Hex(file) !== norm.sha256) throw new Error(`revision ${rev.revNo}: normalisation file does not match the checksum announced for it`);
      const lines = file.toString('utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as NormLine);
      const missing = lines.filter((l) => !people.has(l.candidateId)).length;
      if (missing) throw new Error(`revision ${rev.revNo}: ${missing} marked candidates have no application in history`);
      const { ranked, contentHash, count } = renderRevision(examId, lines, people, {
        revNo: rev.revNo,
        publishAt: rev.publishAt.toISOString(),
        reason: rev.reason,
        normVersionNo: norm.versionNo,
      });
      const matches = contentHash === rev.contentHash && count === rev.count;
      if (matches) {
        await tx.delete(meritEntries).where(and(eq(meritEntries.examId, examId), eq(meritEntries.revNo, rev.revNo)));
        await insertMerit(tx, examId, rev.revNo, ranked);
      }
      out.push({ revNo: rev.revNo, status: rev.status, count, publishedHash: rev.contentHash, rebuiltHash: contentHash, matches, restored: matches });
    }
    logger.info({ examId, revisions: out.map((r) => ({ revNo: r.revNo, matches: r.matches })) }, 'merit list rebuilt from history');
    return out;
  });
}
