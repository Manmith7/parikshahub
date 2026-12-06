import { useState } from 'react';
import { api, maybe, when } from '../api.ts';
import { useApp } from '../context.ts';
import { Action, Badge, Card, DataView, ErrorNote, Field, Stat, useLoad } from '../ui.tsx';

interface AllocSummary {
  applications: number;
  eligible: number;
  activeCentres: number;
  standbyCentres: number;
  activeSeats: number;
  assigned: number;
}
interface CardProgress {
  released: boolean;
  seatHolders: number;
  pending: number;
  ready: number;
  superseded: number;
  perMinute: number;
  faultArmed: boolean;
}
interface ScanSummary {
  sheets: number;
  byStatus: Record<string, number>;
  duplicateUploads: number;
  batches: Record<string, number>;
}
interface EvalSummary {
  totalResponses: number;
  responses: Record<string, number>;
  normalisation: { versionNo: number; allFinal: boolean; count: number; reason: string; stats: unknown } | null;
}
interface Gate {
  ok: boolean;
  failures: string[];
  normVersionNo: number | null;
  shifts: { shift: number; keyStage: string | null; scored: number | null; accepted: number | null }[];
}
interface Revision {
  revNo: number;
  status: string;
  publishAt: string;
  publishedAt: string | null;
  reason: string;
  count: number;
  normVersionNo: number;
}

const n = (v: number | undefined | null) => (v == null ? '—' : v.toLocaleString('en-IN'));

/** The exam pipeline on one page: each stage's state, and the action that moves it forward. */
export function AdminPage() {
  const { examId } = useApp();
  const ex = `/admin/exams/${examId}`;
  const refresh = 4_000;
  const alloc = useLoad(() => api<AllocSummary>('GET', `/api/allocation${ex}/allocation/summary`), [examId], refresh);
  const runs = useLoad(() => api<Record<string, unknown>[]>('GET', `/api/allocation${ex}/allocation/runs`), [examId], refresh);
  const ledger = useLoad(() => api<{ kind: string; count: number; totalPaise: number }[]>('GET', `/api/payment${ex}/ledger/summary`), [examId], 10_000);
  const cards = useLoad(() => api<CardProgress>('GET', `/api/admitcard${ex}/admitcards/progress`), [examId], refresh);
  const scan = useLoad(() => api<ScanSummary>('GET', `/api/scan${ex}/scan/summary`), [examId], refresh);
  const evals = useLoad(() => api<EvalSummary>('GET', `/api/evaluation${ex}/evaluation/summary`), [examId], refresh);
  const gate = useLoad(() => api<Gate>('GET', `/api/results${ex}/results/gate`), [examId], refresh);
  const revs = useLoad(() => api<Revision[]>('GET', `/api/results${ex}/results/revisions`), [examId], refresh);
  const clock = useLoad(() => api<{ now: string; offsetMs: number }>('GET', `/api/admin/clock/${examId}`), [examId], 1_000);
  const notes = useLoad(
    () => api<{ notifications: { kind: string; status: string; via: string | null; count: number }[]; deliveries: { channel: string; status: string; count: number }[] }>('GET', `/api/notification${ex}/notifications/summary`),
    [examId],
    refresh,
  );
  const [publishAt, setPublishAt] = useState('');

  const a = alloc.data;
  const c = cards.data;
  const s = scan.data;
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Exam control · {examId}</h1>
          <p className="muted">
            Exam clock <strong className="mono">{clock.data ? when(clock.data.now) : '…'}</strong>
            {clock.data && clock.data.offsetMs !== 0 && <> (offset {Math.round(clock.data.offsetMs / 1000).toLocaleString('en-IN')} s from real time)</>}
          </p>
        </div>
      </div>

      <div className="stats">
        <Stat label="applications" value={n(a?.applications)} />
        <Stat label="fee cleared" value={n(a?.eligible)} />
        <Stat label="seats assigned" value={n(a?.assigned)} tone={a && a.assigned === a.eligible && a.eligible > 0 ? 'good' : undefined} />
        <Stat label="admit cards ready" value={n(c?.ready)} tone={c && c.pending === 0 && c.ready > 0 ? 'good' : c?.pending ? 'warn' : undefined} />
        <Stat label="sheets accepted" value={n(s?.byStatus.ACCEPTED)} />
        <Stat label="normalised marks" value={n(evals.data?.normalisation?.count)} />
        <Stat label="result revisions" value={n(revs.data?.length)} tone={revs.data?.some((r) => r.status === 'PUBLISHED') ? 'good' : undefined} />
      </div>

      <div className="grid">
        <Card
          title="Seat allocation"
          actions={
            <>
              <Action kind="secondary" label="Dry run" run={async () => `Run ${(await api<{ runId: string }>('POST', `/api/allocation${ex}/allocation/runs`, { body: { mode: 'DRY_RUN' } })).runId.slice(0, 8)} queued`} />
              <Action
                label="Commit allocation"
                confirm="Commit seat allocation? Seats become final and admit cards can be released."
                run={async () => `Run ${(await api<{ runId: string }>('POST', `/api/allocation${ex}/allocation/runs`, { body: { mode: 'COMMIT' } })).runId.slice(0, 8)} queued`}
              />
            </>
          }
        >
          <ErrorNote error={alloc.error} />
          <DataView data={a} />
          <h3>Runs</h3>
          <DataView data={runs.data?.slice(-5).reverse()} columns={['mode', 'status', 'attempts', 'matchesCommitted', 'outputHash', 'createdAt', 'error']} empty="No runs yet" />
        </Card>

        <Card
          title="Admit cards"
          actions={<Action label="Release admit cards" confirm="Release admit cards for every seat holder?" run={async () => `${(await api<{ created: number }>('POST', `/api/admitcard${ex}/admitcards/release`, { body: {} })).created} cards queued`} />}
        >
          <ErrorNote error={cards.error} />
          {c && (
            <>
              <Progress value={c.ready} total={c.seatHolders} />
              <DataView data={{ released: c.released, seatHolders: c.seatHolders, pending: c.pending, ready: c.ready, superseded: c.superseded, readyLastMinute: c.perMinute }} />
            </>
          )}
        </Card>

        <Card
          title="Scanning"
          actions={[1, 2, 3].map((shift) => (
            <Action key={shift} kind="secondary" label={`Close shift ${shift}`} run={async () => {
              const r = await api<{ acceptedCount: number; alreadyClosed: boolean }>('POST', `/api/scan${ex}/shifts/${shift}/close`);
              return `${r.alreadyClosed ? 'Already closed' : 'Closed'}: ${r.acceptedCount} sheets`;
            }} />
          ))}
        >
          <ErrorNote error={scan.error} />
          {s && <DataView data={{ sheets: s.sheets, ...s.byStatus, duplicateUploads: s.duplicateUploads, batches: s.batches }} />}
        </Card>

        <Card title="Scoring & normalisation">
          <ErrorNote error={evals.error} />
          {evals.data && (
            <DataView
              data={{
                responses: evals.data.totalResponses,
                byShift: evals.data.responses,
                normalisationVersion: evals.data.normalisation?.versionNo ?? null,
                allFinalKeys: evals.data.normalisation?.allFinal ?? null,
                reason: evals.data.normalisation?.reason ?? null,
              }}
            />
          )}
        </Card>

        <Card title="Publication gate" wide>
          <ErrorNote error={gate.error} />
          {gate.data && (
            <>
              <p>{gate.data.ok ? <Badge value="OK" /> : <Badge value="BLOCKED" />} {gate.data.ok ? 'Every shift is closed and scored against a FINAL key.' : 'Results cannot be staged yet:'}</p>
              {!gate.data.ok && (
                <ul className="failures">
                  {gate.data.failures.map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
              )}
              <DataView data={gate.data.shifts} />
            </>
          )}
          <div className="row end">
            <Field label="Publish at (exam clock)" hint="At least a minute ahead. Nobody sees the result before this instant; everybody sees it at once.">
              <input type="datetime-local" step={1} value={publishAt} onChange={(e) => setPublishAt(e.target.value)} />
            </Field>
            <Action
              label="Stage result revision"
              disabled={!publishAt}
              confirm="Stage this result revision? It will go live at the chosen time."
              run={async () => {
                const r = await api<{ revNo: number; count: number }>('POST', `/api/results${ex}/results/revisions`, {
                  body: { publishAt: new Date(publishAt).toISOString(), reason: revs.data?.length ? 'Revised result' : 'Final result' },
                });
                revs.reload();
                return `Revision ${r.revNo} staged for ${r.count.toLocaleString('en-IN')} candidates`;
              }}
            />
          </div>
          <h3>Revisions</h3>
          <DataView data={revs.data} columns={['revNo', 'status', 'publishAt', 'publishedAt', 'reason', 'count', 'normVersionNo']} empty="No revisions yet" />
        </Card>

        <Card title="Notifications">
          <ErrorNote error={notes.error} />
          <DataView data={notes.data?.notifications} columns={['kind', 'status', 'via', 'count']} empty="No notifications yet" />
          <h3>Sends by channel</h3>
          <DataView data={notes.data?.deliveries} columns={['channel', 'status', 'count']} empty="Nothing sent yet" />
          <p className="muted small">SMS without a receipt in time is presumed dropped and the candidate is reached on WhatsApp; nobody gets the same notification twice on a channel.</p>
        </Card>

        <Card title="Fee ledger">
          <ErrorNote error={ledger.error} />
          <DataView data={ledger.data?.map((l) => ({ ...l, total: `₹${(Number(l.totalPaise) / 100).toLocaleString('en-IN')}` }))} columns={['kind', 'count', 'total']} empty="No ledger entries" />
        </Card>
      </div>
    </div>
  );
}

function Progress({ value, total }: { value: number; total: number }) {
  const pct = total ? Math.min(100, (value / total) * 100) : 0;
  return (
    <div className="progress" title={`${value} of ${total}`}>
      <div style={{ width: `${pct}%` }} />
      <span>
        {value.toLocaleString('en-IN')} / {total.toLocaleString('en-IN')}
      </span>
    </div>
  );
}

interface Queue {
  name: string;
  messages: number;
  messages_ready: number;
  messages_unacknowledged: number;
  consumers: number;
}
interface TraceResult {
  traceId: string;
  services: string[];
  unreachable: string[];
  entries: { at: string; service: string; kind: string; type: string; id: string }[];
}

/** Platform operations: exam clock, queues, alerts, and end-to-end traces. */
export function OpsPage() {
  const { examId } = useApp();
  const queues = useLoad(() => api<Queue[]>('GET', '/api/admin/queues'), [], 2_000);
  const alerts = useLoad(() => api<Record<string, unknown>[]>('GET', '/api/notification/alerts?open=true'), [], 5_000);
  const clock = useLoad(() => api<{ now: string; offsetMs: number }>('GET', `/api/admin/clock/${examId}`), [examId], 1_000);
  const lookup = useLoad(() => maybe<{ now: string; revisions: unknown[] }>(`/api/lookup/admin/results/${examId}`), [examId], 5_000);
  const [traceId, setTraceId] = useState('');
  const [trace, setTrace] = useState<TraceResult | null>(null);
  const [traceErr, setTraceErr] = useState<string | null>(null);
  const [setTo, setSetTo] = useState('');

  const loadTrace = async (id: string) => {
    setTraceErr(null);
    try {
      setTrace(await api<TraceResult>('GET', `/api/admin/trace/${id}`));
    } catch (e) {
      setTraceErr(e instanceof Error ? e.message : String(e));
    }
  };
  const busy = queues.data?.filter((q) => q.messages > 0) ?? [];

  return (
    <div className="page">
      <h1>Operations</h1>
      <div className="grid">
        <Card title={`Exam clock · ${examId}`}>
          <p className="big mono">{clock.data ? when(clock.data.now) : '…'}</p>
          <p className="muted small">Each exam has its own clock so scenarios (and demos) can move time without touching real time. Disabled unless ALLOW_CLOCK_CONTROL=true.</p>
          <div className="row">
            <Action kind="secondary" label="+1 min" run={async () => void (await api('PUT', `/api/admin/clock/${examId}`, { body: { advanceMs: 60_000 } }))} />
            <Action kind="secondary" label="+1 hour" run={async () => void (await api('PUT', `/api/admin/clock/${examId}`, { body: { advanceMs: 3_600_000 } }))} />
            <Action kind="secondary" label="Reset to real time" run={async () => void (await api('PUT', `/api/admin/clock/${examId}`, { body: { reset: true } }))} />
          </div>
          <div className="row end">
            <Field label="Set to">
              <input type="datetime-local" step={1} value={setTo} onChange={(e) => setSetTo(e.target.value)} />
            </Field>
            <Action kind="secondary" label="Set clock" disabled={!setTo} run={async () => void (await api('PUT', `/api/admin/clock/${examId}`, { body: { now: new Date(setTo).toISOString() } }))} />
          </div>
        </Card>

        <Card title="Result read model (lookup)">
          <ErrorNote error={lookup.error} />
          <DataView data={lookup.data?.revisions} empty="No revision loaded" />
        </Card>

        <Card title="Open alerts">
          <ErrorNote error={alerts.error} />
          {alerts.data?.length ? (
            <div className="stack">
              {alerts.data.map((a) => (
                <div key={String(a.eventId)} className="alert">
                  <div>
                    <Badge value={String(a.severity).toUpperCase()} /> <strong>{String(a.code)}</strong> · {String(a.source)} · {when(String(a.raisedAt))}
                  </div>
                  <div>{String(a.message)}</div>
                  <Action kind="secondary" label="Acknowledge" run={async () => {
                    await api('POST', `/api/notification/alerts/${String(a.eventId)}/ack`);
                    alerts.reload();
                  }} />
                </div>
              ))}
            </div>
          ) : (
            <p className="muted">No open alerts.</p>
          )}
        </Card>

        <Card
          title="Trace a request end to end"
          actions={
            <Action
              kind="secondary"
              label="Run self-test"
              run={async () => {
                const r = await api<{ traceId: string }>('POST', '/api/admin/selftest', { body: { note: 'ops page self-test' } });
                setTraceId(r.traceId);
                await new Promise((ok) => setTimeout(ok, 1_500));
                await loadTrace(r.traceId);
                return 'Ping sent to every service';
              }}
            />
          }
        >
          <form
            className="row end"
            onSubmit={(e) => {
              e.preventDefault();
              void loadTrace(traceId.trim());
            }}
          >
            <Field label="Trace id" hint="From any response's x-trace-id header or a log line">
              <input className="mono" value={traceId} onChange={(e) => setTraceId(e.target.value)} />
            </Field>
            <button className="secondary">Show</button>
          </form>
          <ErrorNote error={traceErr} />
          {trace && (
            <>
              <p className="muted small">
                {trace.entries.length} steps across {trace.services.join(', ')}
                {trace.unreachable.length > 0 && <> · unreachable: {trace.unreachable.join(', ')}</>}
              </p>
              <DataView data={trace.entries} columns={['at', 'service', 'kind', 'type']} />
            </>
          )}
        </Card>

        <Card title="Queues" wide>
          <ErrorNote error={queues.error} />
          <p className="muted small">Showing queues that hold messages (work waiting, or anything in a dead-letter queue). {queues.data?.length ?? 0} queues in total.</p>
          <DataView data={busy} columns={['name', 'messages', 'messages_ready', 'messages_unacknowledged', 'consumers']} empty="All queues are empty" />
        </Card>
      </div>
    </div>
  );
}
