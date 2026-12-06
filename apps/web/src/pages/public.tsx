import { useState } from 'react';
import { useParams } from 'react-router';
import { api, when } from '../api.ts';
import { useApp } from '../context.ts';
import { Badge, Card, DataView, ErrorNote, Field, describe, useLoad } from '../ui.tsx';

export interface LookupResponse {
  status: 'NOT_YET_PUBLISHED' | 'PUBLISHED';
  publishAt?: string | null;
  result?: { rollNumber: string; name: string; shift: number; raw: string; normalised: string; wrong?: number; rank: number; of: number; revNo: number; publishAt: string; reason: string };
  history?: { revNo: number; publishAt: string; raw: string; normalised: string; rank: number; reason: string }[];
}

export function ResultView({ r }: { r: LookupResponse }) {
  if (r.status === 'NOT_YET_PUBLISHED')
    return (
      <p>
        <Badge value="NOT_YET_PUBLISHED" /> {r.publishAt ? <>Results will be published at {when(r.publishAt)}.</> : 'No publication date has been announced yet.'}
      </p>
    );
  const x = r.result!;
  return (
    <div className="stack">
      <div className="result-hero">
        <div>
          <div className="big">{x.rank.toLocaleString('en-IN')}</div>
          <div className="muted">rank of {x.of.toLocaleString('en-IN')}</div>
        </div>
        <div>
          <div className="big">{x.normalised}</div>
          <div className="muted">normalised marks</div>
        </div>
        <div>
          <div className="big">{x.raw}</div>
          <div className="muted">raw marks (shift {x.shift})</div>
        </div>
      </div>
      <DataView data={{ name: x.name, rollNumber: x.rollNumber, wrongAnswers: x.wrong ?? null, revision: `${x.revNo} · ${x.reason}`, publishedAt: when(x.publishAt) }} />
      {r.history && r.history.length > 0 && (
        <>
          <h3>Earlier revisions</h3>
          <DataView data={r.history.map((h) => ({ revision: h.revNo, reason: h.reason, raw: h.raw, normalised: h.normalised, rank: h.rank, published: h.publishAt }))} />
        </>
      )}
    </div>
  );
}

export function PublicResultPage() {
  const { examId } = useApp();
  const [roll, setRoll] = useState('');
  const [dob, setDob] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<LookupResponse | null>(null);
  return (
    <div className="page narrow">
      <h1>Result lookup · {examId}</h1>
      <Card title="Find your result">
        <form
          className="stack"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError(null);
            setResult(null);
            try {
              setResult(await api<LookupResponse>('POST', `/api/lookup/results/${examId}`, { body: { rollNumber: roll.trim().toUpperCase(), dob } }));
            } catch (err) {
              setError(describe(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          <div className="row">
            <Field label="Roll number" hint="As printed on your admit card, e.g. PH0123456789">
              <input value={roll} onChange={(e) => setRoll(e.target.value)} pattern="[Pp][Hh]\d{10}" required className="mono" />
            </Field>
            <Field label="Date of birth">
              <input type="date" value={dob} onChange={(e) => setDob(e.target.value)} required />
            </Field>
          </div>
          <button className="primary" disabled={busy}>
            {busy ? '…' : 'Show result'}
          </button>
        </form>
        <ErrorNote error={error} />
        {result && <ResultView r={result} />}
      </Card>
    </div>
  );
}

interface Verify {
  valid: boolean;
  status?: 'VALID' | 'INVALID_REPLACED' | 'NOT_YET_ISSUED';
  reason?: string;
  examId?: string;
  version?: number;
  [k: string]: unknown;
}

/** Where an admit card's QR code points: what a centre invigilator sees when scanning it. */
export function VerifyPage() {
  const { token } = useParams();
  const v = useLoad(async () => {
    const r = await fetch(`/api/admitcard/public/verify/${encodeURIComponent(token ?? '')}`);
    return (await r.json()) as Verify;
  }, [token]);
  const d = v.data;
  return (
    <div className="page narrow">
      <h1>Admit card check</h1>
      <ErrorNote error={v.error} />
      {d && (
        <section className={`verdict ${d.valid ? 'good' : 'bad'}`}>
          <div className="big">{d.valid ? '✓ VALID' : d.status === 'INVALID_REPLACED' ? '✗ REPLACED' : '✗ NOT VALID'}</div>
          <p>
            {d.valid
              ? 'This is the current admit card for this candidate.'
              : d.status === 'INVALID_REPLACED'
                ? 'This card has been replaced by a newer version. Ask the candidate for the latest card.'
                : d.status === 'NOT_YET_ISSUED'
                  ? 'This card version has not been issued.'
                  : 'This code does not belong to any admit card.'}
          </p>
          <DataView data={Object.fromEntries(Object.entries(d).filter(([k]) => !['valid', 'reason'].includes(k)))} />
        </section>
      )}
    </div>
  );
}
