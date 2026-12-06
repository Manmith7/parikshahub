import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from './api.ts';

/** Load data, optionally refreshing on an interval. `reload` re-runs it. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[], refreshMs?: number) {
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const reload = useCallback(async () => {
    try {
      setData(await fnRef.current());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    setLoading(true);
    void reload();
    if (!refreshMs) return;
    const t = setInterval(() => void reload(), refreshMs);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return { data, error, loading, reload };
}

export function Card({ title, actions, children, wide }: { title: ReactNode; actions?: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <section className={`card${wide ? ' wide' : ''}`}>
      <header>
        <h2>{title}</h2>
        {actions && <div className="actions">{actions}</div>}
      </header>
      {children}
    </section>
  );
}

/** A button that runs an async action, shows progress, and reports the outcome. */
export function Action({
  label,
  run,
  kind = 'primary',
  confirm,
  disabled,
}: {
  label: string;
  run: () => Promise<unknown>;
  kind?: 'primary' | 'secondary' | 'danger';
  confirm?: string;
  disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  return (
    <span className="action">
      <button
        className={kind}
        disabled={busy || disabled}
        onClick={async () => {
          if (confirm && !window.confirm(confirm)) return;
          setBusy(true);
          setMsg(null);
          try {
            const out = await run();
            setMsg({ ok: true, text: typeof out === 'string' ? out : 'Done' });
          } catch (e) {
            setMsg({ ok: false, text: describe(e) });
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? '…' : label}
      </button>
      {msg && <span className={msg.ok ? 'ok' : 'err'}>{msg.text}</span>}
    </span>
  );
}

export function describe(e: unknown): string {
  if (e instanceof ApiError) {
    const d = e.details as { failures?: string[] } | Record<string, unknown> | undefined;
    if (d && 'failures' in d && Array.isArray(d.failures)) return `${e.message}: ${d.failures.join('; ')}`;
    if (d && typeof d === 'object' && Object.keys(d).length) return `${e.message} ${JSON.stringify(d)}`;
    return e.message;
  }
  return e instanceof Error ? e.message : String(e);
}

export function ErrorNote({ error }: { error: string | null | undefined }) {
  return error ? <p className="err block">{error}</p> : null;
}

export function Badge({ value }: { value: string | null | undefined }) {
  const v = value ?? '—';
  const tone = /READY|PAID|WAIVED|SUCCEEDED|CAPTURED|DONE|ACCEPTED|PUBLISHED|VALID$|FINAL|PRESENT|COMPLETE|OK/.test(v)
    ? 'good'
    : /FAIL|CORRUPT|INVALID|SUPERSEDED|FLAGGED|ABSENT|REFUND|CANCEL/.test(v)
      ? 'bad'
      : /PENDING|RUNNING|QUEUED|STAGED|REVIEW|AWAITING|PROVISIONAL|UNKNOWN|OPEN|RECEIVED/.test(v)
        ? 'warn'
        : 'plain';
  return <span className={`badge ${tone}`}>{v}</span>;
}

const isPlain = (v: unknown) => v === null || ['string', 'number', 'boolean'].includes(typeof v);
const cell = (v: unknown): ReactNode => {
  if (v === null || v === undefined) return <span className="muted">—</span>;
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (typeof v === 'string' && /^[A-Z][A-Z_]{2,}$/.test(v)) return <Badge value={v} />;
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)) return new Date(v).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
  if (isPlain(v)) return String(v);
  return <code className="json">{JSON.stringify(v)}</code>;
};

/** Render any JSON: arrays of objects as tables, objects as key/value lists. */
export function DataView({ data, columns, empty = 'Nothing yet' }: { data: unknown; columns?: string[]; empty?: string }) {
  if (data === undefined) return <p className="muted">Loading…</p>;
  if (data === null) return <p className="muted">{empty}</p>;
  if (Array.isArray(data)) {
    if (data.length === 0) return <p className="muted">{empty}</p>;
    if (!data.every((r) => r && typeof r === 'object' && !Array.isArray(r))) return <p>{data.map(String).join(', ')}</p>;
    const cols = columns ?? [...new Set(data.flatMap((r) => Object.keys(r as object)))];
    return (
      <div className="table-wrap">
        <table>
          <thead>
            <tr>{cols.map((c) => <th key={c}>{label(c)}</th>)}</tr>
          </thead>
          <tbody>
            {data.map((r, i) => (
              <tr key={i}>{cols.map((c) => <td key={c}>{cell((r as Record<string, unknown>)[c])}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  if (typeof data === 'object') {
    const entries = Object.entries(data as object).filter(([k]) => !columns || columns.includes(k));
    if (entries.length === 0) return <p className="muted">{empty}</p>;
    return (
      <dl className="kv">
        {entries.map(([k, v]) => (
          <div key={k}>
            <dt>{label(k)}</dt>
            <dd>{cell(v)}</dd>
          </div>
        ))}
      </dl>
    );
  }
  return <p>{String(data)}</p>;
}

/** camelCase / snake_case → "Camel case". */
export function label(key: string): string {
  const s = key.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function Field({ label: text, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="field">
      <span>{text}</span>
      {children}
      {hint && <small className="muted">{hint}</small>}
    </label>
  );
}

export function Stat({ label: text, value, tone }: { label: string; value: ReactNode; tone?: 'good' | 'warn' | 'bad' }) {
  return (
    <div className={`stat ${tone ?? ''}`}>
      <div className="value">{value ?? '—'}</div>
      <div className="label">{text}</div>
    </div>
  );
}
