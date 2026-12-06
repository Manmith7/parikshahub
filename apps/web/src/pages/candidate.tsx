import { useState } from 'react';
import { api, maybe, rollNumber, rupees, when } from '../api.ts';
import { useApp } from '../context.ts';
import { Action, Badge, Card, DataView, ErrorNote, Field, useLoad } from '../ui.tsx';
import { ResultView, type LookupResponse } from './public.tsx';

interface Application {
  candidateId: string;
  name: string;
  dob: string;
  phone: string;
  districtPrefs: string[];
  accessibility: { groundFloor: boolean; scribe: boolean };
  feeWaiver: boolean;
  submittedAt: string;
  version: number;
  photo: { version: number; sha256: string } | null;
}
interface Fee {
  status: string;
  orders: { orderId: string; status: string; amountPaise: number; payUrl: string | null; createdAt: string }[];
}
interface Seat {
  centreId: string;
  centreName: string;
  district: string;
  shift: number;
  seatNo: number;
  groundFloor: boolean;
  scribeRoom: boolean;
  assignmentVersion: number;
  reason: string;
  preferenceRank: number | null;
}
interface CardStatus {
  status: 'NOT_RELEASED' | 'NOT_ELIGIBLE' | 'PENDING' | 'READY';
  version?: number;
  readyAt?: string;
  position?: number;
  etaSeconds?: number | null;
}

const DISTRICTS = Array.from({ length: 30 }, (_, i) => `D${String(i + 1).padStart(2, '0')}`);
const SHIFT_TIMES: Record<number, string> = { 1: '09:00–11:30', 2: '13:00–15:30', 3: '17:00–19:30' };

export function CandidatePage() {
  const { examId, session } = useApp();
  const base = `/exams/${examId}`;
  const app = useLoad(() => maybe<Application>(`/api/application${base}/application`), [examId]);
  const fee = useLoad(() => (app.data ? maybe<Fee>(`/api/payment${base}/fee`) : Promise.resolve(null)), [examId, app.data?.version], 4_000);
  const seat = useLoad(() => maybe<Seat>(`/api/allocation${base}/seat`), [examId], 10_000);
  const card = useLoad(() => api<CardStatus>('GET', `/api/admitcard${base}/admitcard`), [examId], 3_000);

  const roll = session ? rollNumber(session.user.sub) : '';
  const a = app.data;
  const steps = [
    { name: 'Application', done: !!a },
    { name: 'Photo', done: !!a?.photo },
    { name: 'Fee', done: fee.data?.status === 'PAID' || fee.data?.status === 'WAIVED' },
    { name: 'Seat', done: !!seat.data },
    { name: 'Admit card', done: card.data?.status === 'READY' },
  ];

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>My exam · {examId}</h1>
          <p className="muted">
            Roll number <strong className="mono">{roll}</strong> — use it with your date of birth to look up your result.
          </p>
        </div>
        <ol className="steps">
          {steps.map((s) => (
            <li key={s.name} className={s.done ? 'done' : ''}>
              {s.name}
            </li>
          ))}
        </ol>
      </div>

      <div className="grid">
        <Card title="1 · Application">
          <ErrorNote error={app.error} />
          {app.loading && !a ? <p className="muted">Loading…</p> : a ? <ApplicationSummary a={a} /> : <ApplicationForm onDone={app.reload} />}
        </Card>

        <Card title="2 · Photograph">
          {!a ? (
            <p className="muted">Apply first.</p>
          ) : (
            <PhotoUpload version={a.photo?.version ?? 0} onDone={app.reload} />
          )}
        </Card>

        <Card title="3 · Exam fee">
          <ErrorNote error={fee.error} />
          {!a ? <p className="muted">Apply first.</p> : !fee.data ? <p className="muted">Opening your fee account…</p> : <FeePanel fee={fee.data} onPaid={fee.reload} />}
        </Card>

        <Card title="4 · Seat">
          <ErrorNote error={seat.error} />
          {seat.data ? (
            <div className="seat">
              <div className="seat-no">
                Seat <strong>{seat.data.seatNo}</strong>
              </div>
              <DataView
                data={{
                  centre: `${seat.data.centreName} (${seat.data.centreId})`,
                  district: seat.data.district,
                  shift: `Shift ${seat.data.shift}, ${SHIFT_TIMES[seat.data.shift] ?? ''}`,
                  groundFloor: seat.data.groundFloor,
                  scribeRoom: seat.data.scribeRoom,
                  yourPreference: seat.data.preferenceRank ? `choice ${seat.data.preferenceRank}` : 'fallback',
                  version: seat.data.assignmentVersion,
                }}
              />
              {seat.data.reason !== 'INITIAL' && <p className="warn block">Your centre was changed ({seat.data.reason}); a new admit card is issued automatically.</p>}
            </div>
          ) : (
            <p className="muted">Seats are allocated after the application window closes and your fee is cleared.</p>
          )}
        </Card>

        <Card title="5 · Admit card">
          <ErrorNote error={card.error} />
          <AdmitCard status={card.data} />
        </Card>

        <Card title="6 · Result">
          <OwnResult examId={examId} roll={roll} dob={a?.dob} />
        </Card>
      </div>
    </div>
  );
}

function ApplicationSummary({ a }: { a: Application }) {
  return (
    <>
      <p>
        <Badge value="SUBMITTED" /> on {when(a.submittedAt)}
      </p>
      <DataView
        data={{
          name: a.name,
          dateOfBirth: a.dob,
          phone: a.phone,
          districtPreferences: a.districtPrefs.join(' → '),
          groundFloorSeat: a.accessibility.groundFloor,
          scribe: a.accessibility.scribe,
          feeWaiver: a.feeWaiver,
        }}
      />
    </>
  );
}

function ApplicationForm({ onDone }: { onDone: () => void }) {
  const { examId, session } = useApp();
  const [f, setF] = useState({ name: session?.user.name ?? '', dob: '', phone: '', whatsappOptIn: true, d1: 'D01', d2: 'D02', d3: 'D03', groundFloor: false, scribe: false, feeWaiver: false });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setF({ ...f, [k]: e.target instanceof HTMLInputElement && e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const pick = (k: 'd1' | 'd2' | 'd3') => (
    <select value={f[k]} onChange={set(k)}>
      {DISTRICTS.map((d) => (
        <option key={d}>{d}</option>
      ))}
    </select>
  );
  return (
    <div className="stack">
      <Field label="Full name (as on ID)">
        <input value={f.name} onChange={set('name')} />
      </Field>
      <div className="row">
        <Field label="Date of birth">
          <input type="date" value={f.dob} onChange={set('dob')} />
        </Field>
        <Field label="Mobile">
          <input value={f.phone} onChange={set('phone')} placeholder="+91…" />
        </Field>
      </div>
      <Field label="Exam districts, in order of preference">
        <div className="row">
          {pick('d1')}
          {pick('d2')}
          {pick('d3')}
        </div>
      </Field>
      <div className="checks">
        <label>
          <input type="checkbox" checked={f.whatsappOptIn} onChange={set('whatsappOptIn')} /> WhatsApp updates
        </label>
        <label>
          <input type="checkbox" checked={f.groundFloor} onChange={set('groundFloor')} /> Needs a ground-floor seat
        </label>
        <label>
          <input type="checkbox" checked={f.scribe} onChange={set('scribe')} /> Needs a scribe
        </label>
        <label>
          <input type="checkbox" checked={f.feeWaiver} onChange={set('feeWaiver')} /> Fee waiver category
        </label>
      </div>
      <Action
        label="Submit application"
        run={async () => {
          await api('POST', `/api/application/exams/${examId}/application`, {
            body: {
              name: f.name,
              dob: f.dob,
              phone: f.phone,
              whatsappOptIn: f.whatsappOptIn,
              districtPrefs: [f.d1, f.d2, f.d3],
              accessibility: { groundFloor: f.groundFloor, scribe: f.scribe },
              deptPrefs: [],
              feeWaiver: f.feeWaiver,
            },
          });
          onDone();
          return 'Submitted';
        }}
      />
    </div>
  );
}

function PhotoUpload({ version, onDone }: { version: number; onDone: () => void }) {
  const { examId } = useApp();
  const [file, setFile] = useState<File | null>(null);
  return (
    <div className="stack">
      <p>{version ? <>Photo on file: version {version}. Uploading a new one reissues your admit card.</> : <span className="muted">No photo yet.</span>}</p>
      <input type="file" accept="image/png,image/jpeg" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      <Action
        label={version ? 'Replace photo' : 'Upload photo'}
        disabled={!file}
        run={async () => {
          await api('PUT', `/api/application/exams/${examId}/application/photo`, { raw: file!, contentType: file!.type });
          onDone();
          return 'Uploaded';
        }}
      />
    </div>
  );
}

function FeePanel({ fee, onPaid }: { fee: Fee; onPaid: () => void }) {
  const { examId } = useApp();
  const done = fee.status === 'PAID' || fee.status === 'WAIVED';
  return (
    <div className="stack">
      <p>
        Status <Badge value={fee.status} />
      </p>
      {!done && (
        <Action
          label="Pay exam fee"
          run={async () => {
            const o = await api<{ payUrl: string | null; status: string }>('POST', `/api/payment/exams/${examId}/fee/checkout`);
            if (o.payUrl) window.open(o.payUrl, '_blank', 'noopener');
            onPaid();
            return o.payUrl ? 'Payment page opened in a new tab' : `Order ${o.status}`;
          }}
        />
      )}
      {fee.orders.length > 0 && (
        <DataView data={fee.orders.map((o) => ({ order: o.orderId.slice(0, 8), amount: rupees(o.amountPaise), status: o.status, created: o.createdAt }))} />
      )}
    </div>
  );
}

function AdmitCard({ status }: { status: CardStatus | undefined }) {
  const { examId } = useApp();
  if (!status) return <p className="muted">Loading…</p>;
  if (status.status === 'NOT_RELEASED') return <p className="muted">Admit cards have not been released yet.</p>;
  if (status.status === 'NOT_ELIGIBLE') return <p className="muted">No admit card: you have no seat for this exam.</p>;
  if (status.status === 'PENDING')
    return (
      <div className="stack">
        <p>
          <Badge value="PENDING" /> Version {status.version} is being generated.
        </p>
        <p>
          Position in queue: <strong>{status.position?.toLocaleString('en-IN')}</strong>
          {status.etaSeconds != null && <> · about {status.etaSeconds < 90 ? `${status.etaSeconds} s` : `${Math.ceil(status.etaSeconds / 60)} min`}</>}
        </p>
      </div>
    );
  return (
    <div className="stack">
      <p>
        <Badge value="READY" /> Version {status.version}, issued {when(status.readyAt)}
      </p>
      <Action
        label="Download admit card (PDF)"
        run={async () => {
          const r = await api<{ url: string }>('GET', `/api/admitcard/exams/${examId}/admitcard/download`);
          window.open(r.url, '_blank', 'noopener');
          return 'Opened';
        }}
      />
      <p className="muted small">Only the latest version is valid at the centre; its QR code shows VALID when scanned.</p>
    </div>
  );
}

function OwnResult({ examId, roll, dob }: { examId: string; roll: string; dob?: string }) {
  const [result, setResult] = useState<LookupResponse | null>(null);
  if (!dob) return <p className="muted">Apply first.</p>;
  return (
    <div className="stack">
      <Action
        label="Check my result"
        kind="secondary"
        run={async () => {
          setResult(await api<LookupResponse>('POST', `/api/lookup/results/${examId}`, { body: { rollNumber: roll, dob } }));
          return '';
        }}
      />
      {result && <ResultView r={result} />}
    </div>
  );
}
