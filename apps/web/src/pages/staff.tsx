import { useState } from 'react';
import { api, maybe, rupees, when } from '../api.ts';
import { useApp } from '../context.ts';
import { Action, Badge, Card, DataView, ErrorNote, Field, describe, useLoad } from '../ui.tsx';

// ---------- subject expert: answer keys ----------

interface Key {
  id: string;
  shift: number;
  version: number;
  stage: string;
  reason: string;
  createdAt: string;
}

export function ExpertPage() {
  const { examId } = useApp();
  const ex = `/api/evaluation/admin/exams/${examId}`;
  const keys = useLoad(() => api<Key[]>('GET', `${ex}/keys`), [examId], 5_000);
  const runs = useLoad(() => api<Record<string, unknown>[]>('GET', `${ex}/scoring/runs`), [examId], 3_000);
  const [f, setF] = useState({ shift: '1', stage: 'PROVISIONAL', answers: '', dropped: '', alsoAccept: '', reason: '' });
  const answers = f.answers.toUpperCase().replace(/[^ABCD]/g, '');

  return (
    <div className="page">
      <h1>Answer keys · {examId}</h1>
      <div className="grid">
        <Card title="Publish a key version" wide>
          <p className="muted small">
            Keys are append-only: every change is a new version with a reason. Publishing re-scores every sheet of that shift from stored responses and recomputes normalisation; a
            FINAL key for all three shifts is required before results can be staged.
          </p>
          <div className="row">
            <Field label="Shift">
              <select value={f.shift} onChange={(e) => setF({ ...f, shift: e.target.value })}>
                <option>1</option>
                <option>2</option>
                <option>3</option>
              </select>
            </Field>
            <Field label="Stage">
              <select value={f.stage} onChange={(e) => setF({ ...f, stage: e.target.value })}>
                <option>PROVISIONAL</option>
                <option>FINAL</option>
              </select>
            </Field>
            <Field label="Dropped questions" hint="e.g. 17, 88">
              <input value={f.dropped} onChange={(e) => setF({ ...f, dropped: e.target.value })} />
            </Field>
            <Field label="Also accept" hint='e.g. 12:C, 40:AB'>
              <input value={f.alsoAccept} onChange={(e) => setF({ ...f, alsoAccept: e.target.value })} />
            </Field>
          </div>
          <Field label={`Answers (${answers.length}/150)`} hint="150 letters A–D, question 1 first; spaces and line breaks are ignored">
            <textarea className="mono" rows={4} value={f.answers} onChange={(e) => setF({ ...f, answers: e.target.value })} />
          </Field>
          <Field label="Reason (shown to helpdesk and candidates)">
            <input value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} placeholder="e.g. Final key after objections window" />
          </Field>
          <Action
            label="Publish key"
            disabled={answers.length !== 150 || !f.reason}
            confirm="Publish this key version? All sheets of the shift will be re-scored."
            run={async () => {
              const dropped = f.dropped.split(/[,\s]+/).filter(Boolean).map(Number);
              const alsoAccept = Object.fromEntries(
                f.alsoAccept
                  .split(',')
                  .map((p) => p.trim())
                  .filter(Boolean)
                  .map((p) => {
                    const [q, opts] = p.split(':');
                    return [String(Number(q)), (opts ?? '').toUpperCase().split('').filter((c) => 'ABCD'.includes(c))];
                  }),
              );
              const r = await api<{ version: number; runId: string }>('POST', `${ex}/keys`, {
                body: { shift: Number(f.shift), stage: f.stage, answers, dropped, alsoAccept, reason: f.reason },
              });
              keys.reload();
              return `Key v${r.version} published; scoring run started`;
            }}
          />
        </Card>
        <Card title="Key versions">
          <ErrorNote error={keys.error} />
          <DataView data={keys.data} columns={['shift', 'version', 'stage', 'reason', 'createdAt']} empty="No keys yet" />
        </Card>
        <Card title="Scoring runs">
          <ErrorNote error={runs.error} />
          <DataView data={runs.data?.slice().reverse()} columns={['shift', 'keyVersion', 'keyStage', 'status', 'scored', 'sheets', 'createdAt']} empty="No runs yet" />
        </Card>
      </div>
    </div>
  );
}

// ---------- reviewer: sheets the machine could not read ----------

interface Claim {
  sheetId: string;
  imageUrl: string;
  machineReading: { rollNumber: string | null; answers: string; unsureQuestions: number[] };
}

export function ReviewerPage() {
  const { examId } = useApp();
  const [claim, setClaim] = useState<Claim | null | undefined>(undefined);
  const [roll, setRoll] = useState('');
  const [answers, setAnswers] = useState('');
  const [error, setError] = useState<string | null>(null);

  const next = async () => {
    setError(null);
    try {
      const c = await api<Claim | undefined>('POST', `/api/scan/review/exams/${examId}/claim`);
      setClaim(c ?? null);
      setRoll(c?.machineReading.rollNumber ?? 'PH');
      setAnswers(c?.machineReading.answers ?? '');
    } catch (e) {
      setError(describe(e));
    }
  };

  return (
    <div className="page">
      <h1>Sheet review · {examId}</h1>
      <ErrorNote error={error} />
      {claim === undefined && (
        <Card title="Review queue">
          <p>Sheets the reader was not sure about wait here. Claiming one reserves it for you for five minutes.</p>
          <button className="primary" onClick={() => void next()}>
            Claim next sheet
          </button>
        </Card>
      )}
      {claim === null && (
        <Card title="Review queue">
          <p className="muted">Nothing to review right now.</p>
          <button className="secondary" onClick={() => void next()}>
            Check again
          </button>
        </Card>
      )}
      {claim && (
        <div className="review">
          <Card title={`Sheet ${claim.sheetId}`}>
            <img className="sheet" src={claim.imageUrl} alt="Scanned answer sheet" />
          </Card>
          <Card title="Your reading">
            <p className="muted small">
              The reader was unsure about question{claim.machineReading.unsureQuestions.length === 1 ? '' : 's'}{' '}
              <strong>{claim.machineReading.unsureQuestions.join(', ') || '—'}</strong>
              {!claim.machineReading.rollNumber && ' and could not read the roll number'}. Correct what the image shows: A–D, “-” for blank, “*” for more than one mark.
            </p>
            <Field label="Roll number">
              <input className="mono" value={roll} onChange={(e) => setRoll(e.target.value.toUpperCase())} />
            </Field>
            <Field label={`Answers (${answers.length}/150)`}>
              <textarea className="mono" rows={6} value={answers} onChange={(e) => setAnswers(e.target.value.toUpperCase().replace(/[^ABCD*-]/g, ''))} />
            </Field>
            <div className="qgrid">
              {claim.machineReading.unsureQuestions.map((q) => (
                <label key={q}>
                  Q{q}
                  <select
                    value={answers[q - 1] ?? '-'}
                    onChange={(e) => setAnswers(answers.slice(0, q - 1) + e.target.value + answers.slice(q))}
                  >
                    {['A', 'B', 'C', 'D', '-', '*'].map((o) => (
                      <option key={o}>{o}</option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
            <div className="row">
              <Action
                label="Submit reading"
                disabled={answers.length !== 150 || !/^PH\d{10}$/.test(roll)}
                run={async () => {
                  const r = await api<{ status: string }>('POST', `/api/scan/review/exams/${examId}/sheets/${claim.sheetId}`, { body: { rollNumber: roll, answers } });
                  await next();
                  return `Previous sheet ${r.status}`;
                }}
              />
              <button className="secondary" onClick={() => setClaim(undefined)}>
                Stop reviewing
              </button>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}

// ---------- helpdesk: one candidate, every service ----------

interface ByRoll {
  candidateId: string;
  rollNumber: string;
  name: string;
}

export function HelpdeskPage() {
  const { examId } = useApp();
  const [roll, setRoll] = useState('');
  const [who, setWho] = useState<ByRoll | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ex = `/admin/exams/${examId}`;
  const id = who?.candidateId;
  const seat = useLoad(() => (id ? maybe(`/api/allocation${ex}/candidates/${id}/seat`) : Promise.resolve(null)), [id, examId]);
  const fee = useLoad(() => (id ? maybe<{ account: Record<string, unknown> | null; orders: unknown[] }>(`/api/payment${ex}/candidates/${id}/fee`) : Promise.resolve(null)), [id, examId]);
  const cards = useLoad(() => (id ? maybe<Record<string, unknown>[]>(`/api/admitcard${ex}/candidates/${id}/admitcards`) : Promise.resolve(null)), [id, examId]);
  const marks = useLoad(() => (id ? maybe<Explain>(`/api/evaluation${ex}/candidates/${id}/marks`) : Promise.resolve(null)), [id, examId]);
  const notes = useLoad(() => (id ? maybe<Record<string, unknown>[]>(`/api/notification${ex}/candidates/${id}/notifications`) : Promise.resolve(null)), [id, examId]);

  return (
    <div className="page">
      <h1>Helpdesk · {examId}</h1>
      <form
        className="row end search"
        onSubmit={async (e) => {
          e.preventDefault();
          setError(null);
          setWho(null);
          try {
            setWho(await api<ByRoll>('GET', `/api/results${ex}/candidates/by-roll/${encodeURIComponent(roll.trim().toUpperCase())}`));
          } catch (err) {
            setError(describe(err));
          }
        }}
      >
        <Field label="Candidate roll number">
          <input className="mono" value={roll} onChange={(e) => setRoll(e.target.value)} placeholder="PH0123456789" />
        </Field>
        <button className="primary">Look up</button>
      </form>
      <ErrorNote error={error} />
      {who && (
        <>
          <p>
            <strong>{who.name}</strong> · <span className="mono">{who.rollNumber}</span> · <span className="muted mono small">{who.candidateId}</span>
          </p>
          <div className="grid">
            <Card title="Fee">
              <ErrorNote error={fee.error} />
              {fee.data && (
                <>
                  <p>
                    <Badge value={String(fee.data.account?.status ?? 'NO_ACCOUNT')} />
                  </p>
                  <DataView data={fee.data.orders} columns={['orderId', 'status', 'amountPaise', 'createdAt']} empty="No payment attempts" />
                </>
              )}
            </Card>
            <Card title="Seat">
              <ErrorNote error={seat.error} />
              <DataView data={seat.data} empty="No seat assigned" />
            </Card>
            <Card title="Admit card versions" wide>
              <ErrorNote error={cards.error} />
              <DataView data={cards.data?.map((c) => ({ version: c.version, status: c.status, reason: c.reason, priority: c.priority, createdAt: c.createdAt, readyAt: c.readyAt, verify: c.verifyUrl }))} empty="No admit cards" />
            </Card>
            <Card title="Notifications sent" wide>
              <ErrorNote error={notes.error} />
              <DataView data={notes.data?.map((x) => ({ kind: x.kind, status: x.status, deliveredVia: x.deliveredVia, deliveredAt: x.deliveredAt, sends: (x.sends as { channel: string; status: string }[]).map((s) => `${s.channel} ${s.status}`).join(' → ') }))} empty="No notifications" />
            </Card>
            <Card title="Marks and why they changed" wide>
              <ErrorNote error={marks.error} />
              {marks.data ? <MarksExplain e={marks.data} /> : <p className="muted">No marks yet.</p>}
            </Card>
          </div>
        </>
      )}
    </div>
  );
}

interface Explain {
  shift: number;
  current: { normalisationVersion: number; keyVersion: number; keyStage: string; raw: string; normalised: string; keyReason: string };
  previous: Explain['current'] | null;
  rawChange: string | null;
  normalisedChange: string | null;
  questions: { question: number; yourAnswer: string; keyBefore: string; keyAfter: string; marksBefore: string; marksAfter: string; why: string }[];
  provenance: { sheetId: string; imageSha256: string } | null;
}

function MarksExplain({ e }: { e: Explain }) {
  const row = (x: Explain['current']) => ({ key: `v${x.keyVersion} ${x.keyStage}`, keyReason: x.keyReason, raw: x.raw, normalised: x.normalised, normalisation: `v${x.normalisationVersion}` });
  return (
    <div className="stack">
      <DataView data={[...(e.previous ? [{ when: 'Before', ...row(e.previous) }] : []), { when: 'Now', ...row(e.current) }]} />
      {e.previous && (
        <p>
          Raw marks changed by <strong>{e.rawChange}</strong>, normalised by <strong>{e.normalisedChange}</strong>
          {e.questions.length ? `, because of ${e.questions.length} question${e.questions.length === 1 ? '' : 's'}:` : '.'}
        </p>
      )}
      {e.questions.length > 0 && <DataView data={e.questions} columns={['question', 'yourAnswer', 'keyBefore', 'keyAfter', 'marksBefore', 'marksAfter', 'why']} />}
      {e.provenance && (
        <p className="muted small">
          Scored from sheet {e.provenance.sheetId} (image sha256 {e.provenance.imageSha256.slice(0, 16)}…), shift {e.shift}.
        </p>
      )}
    </div>
  );
}

// ---------- finance ----------

export function FinancePage() {
  const { examId } = useApp();
  const ex = `/admin/exams/${examId}`;
  const ledger = useLoad(() => api<{ kind: string; count: number; totalPaise: number }[]>('GET', `/api/payment${ex}/ledger/summary`), [examId], 5_000);
  const [roll, setRoll] = useState('');
  const [detail, setDetail] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="page">
      <h1>Fees · {examId}</h1>
      <div className="grid">
        <Card title="Ledger">
          <ErrorNote error={ledger.error} />
          <DataView data={ledger.data?.map((l) => ({ kind: l.kind, entries: l.count, total: rupees(l.totalPaise) }))} empty="No ledger entries" />
          <p className="muted small">Every capture and refund is a ledger line; a second capture for the same candidate raises a FEE_DOUBLE_CAPTURE alert and is refunded.</p>
        </Card>
        <Card title="A candidate's payments" wide>
          <form
            className="row end"
            onSubmit={async (e) => {
              e.preventDefault();
              setError(null);
              setDetail(null);
              try {
                const who = await api<ByRoll>('GET', `/api/results${ex}/candidates/by-roll/${encodeURIComponent(roll.trim().toUpperCase())}`);
                setDetail(await api('GET', `/api/payment${ex}/candidates/${who.candidateId}/fee`));
              } catch (err) {
                setError(describe(err));
              }
            }}
          >
            <Field label="Roll number">
              <input className="mono" value={roll} onChange={(e) => setRoll(e.target.value)} />
            </Field>
            <button className="primary">Look up</button>
          </form>
          <ErrorNote error={error} />
          {detail && (
            <>
              <h3>Account</h3>
              <DataView data={detail.account} />
              <h3>Orders</h3>
              <DataView data={detail.orders} />
              <h3>Ledger</h3>
              <DataView data={detail.ledger} />
              <h3>Gateway events</h3>
              <DataView data={detail.gatewayEvents} />
            </>
          )}
        </Card>
      </div>
    </div>
  );
}

// ---------- centre superintendent: attendance ----------

interface RosterRow {
  rollNumber: string;
  centreId: string;
  district: string;
  shift: number;
  seatNo: number;
}

export function CentrePage() {
  const { examId, session } = useApp();
  const [centreId, setCentreId] = useState(session?.user.centreId ?? 'D01-C01');
  const [shift, setShift] = useState(1);
  const district = centreId.split('-')[0] ?? '';
  const roster = useLoad(() => api<RosterRow[]>('GET', `/api/scan/hub/exams/${examId}/roster?district=${district}&shift=${shift}`), [examId, district, shift]);
  const mine = (roster.data ?? []).filter((r) => r.centreId === centreId);
  const [absent, setAbsent] = useState<Set<string>>(new Set());

  return (
    <div className="page">
      <h1>Attendance · {examId}</h1>
      <Card
        title={`Centre ${centreId}, shift ${shift} · ${mine.length} candidates`}
        actions={
          <Action
            label="Submit attendance"
            disabled={mine.length === 0}
            run={async () => {
              const now = new Date().toISOString();
              const r = await api<{ changed: number; redecided: number; duplicate: boolean }>('POST', `/api/scan/attendance/exams/${examId}`, {
                body: {
                  centreId,
                  shift,
                  deviceSeq: Math.floor(Date.now() / 1000),
                  marks: mine.map((m) => ({ rollNumber: m.rollNumber, status: absent.has(m.rollNumber) ? 'ABSENT' : 'PRESENT', markedAt: now })),
                },
              });
              return r.duplicate ? 'Already received' : `${r.changed} marks recorded; ${r.redecided} waiting sheets re-checked`;
            }}
          />
        }
      >
        <div className="row">
          {session?.user.role === 'admin' && (
            <Field label="Centre">
              <input value={centreId} onChange={(e) => setCentreId(e.target.value.toUpperCase())} />
            </Field>
          )}
          <Field label="Shift">
            <select value={shift} onChange={(e) => setShift(Number(e.target.value))}>
              <option value={1}>1</option>
              <option value={2}>2</option>
              <option value={3}>3</option>
            </select>
          </Field>
        </div>
        <ErrorNote error={roster.error} />
        <p className="muted small">Everyone is marked present unless you tick them absent. Resubmitting is safe: the latest submission wins for each candidate.</p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Seat</th>
                <th>Roll number</th>
                <th>Absent</th>
              </tr>
            </thead>
            <tbody>
              {mine.map((r) => (
                <tr key={r.rollNumber}>
                  <td>{r.seatNo}</td>
                  <td className="mono">{r.rollNumber}</td>
                  <td>
                    <input
                      type="checkbox"
                      checked={absent.has(r.rollNumber)}
                      onChange={(e) => {
                        const next = new Set(absent);
                        if (e.target.checked) next.add(r.rollNumber);
                        else next.delete(r.rollNumber);
                        setAbsent(next);
                      }}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

// ---------- scanning hub ----------

export function HubPage() {
  const { examId, session } = useApp();
  const roster = useLoad(() => api<RosterRow[]>('GET', `/api/scan/hub/exams/${examId}/roster`), [examId]);
  const [batchId, setBatchId] = useState('');
  const [batch, setBatch] = useState<unknown>(null);
  const [error, setError] = useState<string | null>(null);
  const byCentre = Object.entries(
    (roster.data ?? []).reduce<Record<string, number>>((acc, r) => {
      const k = `${r.centreId} · shift ${r.shift}`;
      acc[k] = (acc[k] ?? 0) + 1;
      return acc;
    }, {}),
  ).map(([slot, candidates]) => ({ slot, candidates }));

  return (
    <div className="page">
      <h1>
        Scanning hub {session?.user.hubId ?? ''} · {examId}
      </h1>
      <div className="grid">
        <Card title="Uploading sheets">
          <p>
            Sheets are uploaded by the hub's scanning station, not from this page: it opens a batch with a manifest (sheet id + SHA-256 of each image), uploads each image, and
            completes the batch. Interrupted uploads resume from the missing list; re-sending a sheet is harmless.
          </p>
          <pre className="code">docker compose --profile tools run --rm --entrypoint node runner simulators/scanning-hub/src/cli.ts --exam {examId} --hub {Number((session?.user.hubId ?? 'H01').slice(1))} --shift 1</pre>
        </Card>
        <Card title="Batch status">
          <form
            className="row end"
            onSubmit={async (e) => {
              e.preventDefault();
              setError(null);
              try {
                setBatch(await api('GET', `/api/scan/hub/exams/${examId}/batches/${encodeURIComponent(batchId.trim())}`));
              } catch (err) {
                setError(describe(err));
              }
            }}
          >
            <Field label="Batch id">
              <input value={batchId} onChange={(e) => setBatchId(e.target.value)} />
            </Field>
            <button className="secondary">Show</button>
          </form>
          <ErrorNote error={error} />
          {batch !== null && <DataView data={batch} />}
        </Card>
        <Card title={`Roster · ${roster.data?.length ?? 0} candidates`} wide>
          <ErrorNote error={roster.error} />
          <DataView data={byCentre} empty="No roster yet (seats not allocated)" />
        </Card>
      </div>
      <p className="muted small">Updated {when(new Date().toISOString())}</p>
    </div>
  );
}
