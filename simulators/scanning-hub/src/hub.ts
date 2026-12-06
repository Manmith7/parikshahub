import { createHash } from 'node:crypto';
import { type Option, encodeSheet } from '@ph/omr';

/**
 * Scanning-hub simulator. Generates answer-sheet images and uploads them the way a district
 * hub does, over a bad network, using the platform's batch protocol:
 *   open batch (manifest) → PUT each sheet → (break) → GET status → PUT missing → complete.
 *
 * Fault switches (per upload): abort part-way, cut one transfer off mid-body, upload the same
 * batch again under the same or a new batch id, smudged sheets, corrupt images.
 */

export interface SheetSpec {
  sheetId: string;
  rollNumber: string;
  centreId: string;
  shift: number;
  marks: readonly (readonly Option[])[];
  smudges?: readonly [number, Option][];
  /** Upload bytes that are not a sheet at all (a scanner fault). */
  corrupt?: boolean;
}

export interface PreparedSheet {
  spec: SheetSpec;
  png: Buffer;
  sha256: string;
}

export function prepareSheet(spec: SheetSpec): PreparedSheet {
  const png = spec.corrupt
    ? Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), createHash('sha256').update(spec.sheetId).digest(), Buffer.alloc(64, 7)])
    : encodeSheet({ rollDigits: spec.rollNumber.slice(2), marks: spec.marks, smudges: spec.smudges });
  return { spec, png, sha256: createHash('sha256').update(png).digest('hex') };
}

export interface UploadFaults {
  /** Stop (as if the connection died) after this share of the sheets, 0..1. */
  abortAfter?: number;
  /** Send this sheet index with only half its bytes before the abort. */
  truncateIndex?: number;
}

export interface UploadResult {
  batchId: string;
  sent: number;
  rejected: number;
  duplicates: number;
  aborted: boolean;
}

export interface BatchStatus {
  batchId: string;
  status: string;
  expected: number;
  received: number;
  missing: string[];
}

export class HubClient {
  readonly baseUrl: string;
  readonly token: string;
  readonly concurrency: number;

  constructor(opts: { baseUrl: string; token: string; concurrency?: number }) {
    this.baseUrl = opts.baseUrl;
    this.token = opts.token;
    this.concurrency = opts.concurrency ?? 8;
  }

  private async req(method: string, path: string, body?: unknown, raw?: Buffer): Promise<{ status: number; body: any }> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}` };
    let payload: string | Uint8Array | undefined;
    if (raw) {
      headers['content-type'] = 'image/png';
      payload = new Uint8Array(raw);
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const r = await fetch(`${this.baseUrl}${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(60_000) });
    const text = await r.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    return { status: r.status, body: parsed };
  }

  async openBatch(examId: string, batchId: string, sheets: readonly PreparedSheet[]): Promise<number> {
    const manifest = sheets.map((s) => ({ sheetId: s.spec.sheetId, sha256: s.sha256, bytes: s.png.length, centreId: s.spec.centreId, shift: s.spec.shift }));
    const r = await this.req('POST', `/api/scan/hub/exams/${examId}/batches`, { batchId, manifest });
    if (r.status !== 201 && r.status !== 200) throw new Error(`open batch ${batchId}: HTTP ${r.status} ${JSON.stringify(r.body)}`);
    return r.status;
  }

  async putSheet(examId: string, batchId: string, s: PreparedSheet, opts: { truncate?: boolean } = {}): Promise<{ status: number; duplicate: boolean }> {
    const bytes = opts.truncate ? s.png.subarray(0, Math.floor(s.png.length / 2)) : s.png;
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await this.req('PUT', `/api/scan/hub/exams/${examId}/batches/${batchId}/sheets/${encodeURIComponent(s.spec.sheetId)}`, undefined, bytes);
        if (r.status >= 500 && attempt < 5) throw new Error(`HTTP ${r.status}`);
        return { status: r.status, duplicate: Boolean(r.body?.duplicate) };
      } catch (err) {
        if (attempt >= 5) throw err;
        await new Promise((res) => setTimeout(res, 200 * attempt));
      }
    }
  }

  async status(examId: string, batchId: string): Promise<BatchStatus> {
    const r = await this.req('GET', `/api/scan/hub/exams/${examId}/batches/${batchId}`);
    if (r.status !== 200) throw new Error(`batch status ${batchId}: HTTP ${r.status}`);
    return r.body as BatchStatus;
  }

  async complete(examId: string, batchId: string): Promise<{ status: number; body: any }> {
    return this.req('POST', `/api/scan/hub/exams/${examId}/batches/${batchId}/complete`);
  }

  async roster(examId: string, shift?: number): Promise<{ rollNumber: string; centreId: string; district: string; shift: number; seatNo: number }[]> {
    const r = await this.req('GET', `/api/scan/hub/exams/${examId}/roster${shift ? `?shift=${shift}` : ''}`);
    if (r.status !== 200) throw new Error(`roster: HTTP ${r.status}`);
    return r.body;
  }

  /** Upload sheets into a batch, with the given faults. Does not complete the batch. */
  async upload(examId: string, batchId: string, sheets: readonly PreparedSheet[], faults: UploadFaults = {}): Promise<UploadResult> {
    await this.openBatch(examId, batchId, sheets);
    const limit = faults.abortAfter === undefined ? sheets.length : Math.floor(sheets.length * faults.abortAfter);
    const result: UploadResult = { batchId, sent: 0, rejected: 0, duplicates: 0, aborted: limit < sheets.length };
    let next = 0;
    const worker = async () => {
      while (next < limit) {
        const i = next++;
        const r = await this.putSheet(examId, batchId, sheets[i]!, { truncate: i === faults.truncateIndex });
        if (r.status === 201 || r.status === 200) {
          result.sent++;
          if (r.duplicate) result.duplicates++;
        } else {
          result.rejected++;
        }
      }
    };
    await Promise.all(Array.from({ length: this.concurrency }, worker));
    return result;
  }

  /** Resume an interrupted batch: ask what is missing, send only that, then complete. */
  async resume(examId: string, batchId: string, sheets: readonly PreparedSheet[]): Promise<{ resent: number; completed: boolean }> {
    const st = await this.status(examId, batchId);
    const byId = new Map(sheets.map((s) => [s.spec.sheetId, s]));
    const missing = st.missing.map((id) => byId.get(id)).filter((s): s is PreparedSheet => !!s);
    let next = 0;
    const worker = async () => {
      while (next < missing.length) await this.putSheet(examId, batchId, missing[next++]!);
    };
    await Promise.all(Array.from({ length: this.concurrency }, worker));
    const done = await this.complete(examId, batchId);
    return { resent: missing.length, completed: done.status === 200 };
  }
}
