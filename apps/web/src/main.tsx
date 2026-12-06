import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, NavLink, Navigate, Route, Routes, useNavigate } from 'react-router';
import { ApiError, type Role, type Session, api, loadSession, saveSession } from './api.ts';
import { AdminPage, OpsPage } from './pages/admin.tsx';
import { CandidatePage } from './pages/candidate.tsx';
import { PublicResultPage, VerifyPage } from './pages/public.tsx';
import { CentrePage, ExpertPage, FinancePage, HelpdeskPage, HubPage, ReviewerPage } from './pages/staff.tsx';
import './styles.css';

import { AppContext, type AppState, useApp } from './context.ts';

const HOME: Record<Role, string> = {
  candidate: '/candidate',
  admin: '/admin',
  finance: '/finance',
  expert: '/expert',
  reviewer: '/review',
  helpdesk: '/helpdesk',
  centre: '/centre',
  hub: '/hub',
};

const NAV: Record<Role, [string, string][]> = {
  candidate: [['/candidate', 'My exam'], ['/results', 'Result lookup']],
  admin: [['/admin', 'Exam control'], ['/ops', 'Operations'], ['/helpdesk', 'Helpdesk'], ['/expert', 'Answer keys'], ['/review', 'Review'], ['/results', 'Result lookup']],
  finance: [['/finance', 'Fees']],
  expert: [['/expert', 'Answer keys']],
  reviewer: [['/review', 'Review sheets']],
  helpdesk: [['/helpdesk', 'Helpdesk'], ['/results', 'Result lookup']],
  centre: [['/centre', 'Attendance']],
  hub: [['/hub', 'Scanning hub']],
};

/** Demo accounts, one per role (fictional .test addresses, shared demo password). */
const DEMO: [string, string][] = [
  ['Candidate', 'candidate@parikshahub.test'],
  ['Admin', 'admin@parikshahub.test'],
  ['Finance', 'finance@parikshahub.test'],
  ['Subject expert', 'expert@parikshahub.test'],
  ['Sheet reviewer', 'reviewer@parikshahub.test'],
  ['Helpdesk', 'helpdesk@parikshahub.test'],
  ['Centre', 'centre@parikshahub.test'],
  ['Scanning hub', 'hub01@parikshahub.test'],
];

function Shell({ children }: { children: React.ReactNode }) {
  const { session, setSession, examId, setExamId } = useApp();
  const navigate = useNavigate();
  return (
    <>
      <header className="top">
        <Link to={session ? HOME[session.user.role] : '/'} className="brand">
          <span className="logo">प</span> ParikshaHub
        </Link>
        <nav>
          {(session ? NAV[session.user.role] : [['/results', 'Result lookup'] as [string, string]]).map(([to, text]) => (
            <NavLink key={to} to={to}>
              {text}
            </NavLink>
          ))}
        </nav>
        <div className="who">
          <label className="exam">
            Exam
            <input value={examId} onChange={(e) => setExamId(e.target.value.trim())} spellCheck={false} />
          </label>
          {session ? (
            <>
              <span className="muted">
                {session.user.role}
              </span>
              <button
                className="secondary"
                onClick={() => {
                  setSession(null);
                  navigate('/login');
                }}
              >
                Sign out
              </button>
            </>
          ) : (
            <Link to="/login">Sign in</Link>
          )}
        </div>
      </header>
      <main>{children}</main>
    </>
  );
}

function LoginPage() {
  const { setSession } = useApp();
  const navigate = useNavigate();
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e?: React.FormEvent, as?: { email: string; password: string }) => {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const creds = as ?? { email, password };
      const s =
        mode === 'signup' && !as
          ? await api<Session>('POST', '/api/auth/signup', { body: { ...creds, name } })
          : await api<Session>('POST', '/api/auth/login', { body: creds });
      setSession(s);
      navigate(HOME[s.user.role]);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <section className="card">
        <header>
          <h2>{mode === 'login' ? 'Sign in' : 'Create a candidate account'}</h2>
        </header>
        <form onSubmit={submit} className="stack">
          {mode === 'signup' && (
            <label className="field">
              <span>Full name</span>
              <input value={name} onChange={(e) => setName(e.target.value)} required minLength={2} />
            </label>
          )}
          <label className="field">
            <span>Email</span>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="username" />
          </label>
          <label className="field">
            <span>Password</span>
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={mode === 'signup' ? 8 : 1} autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} />
          </label>
          {error && <p className="err block">{error}</p>}
          <button className="primary" disabled={busy}>
            {busy ? '…' : mode === 'login' ? 'Sign in' : 'Create account'}
          </button>
          <button type="button" className="link" onClick={() => setMode(mode === 'login' ? 'signup' : 'login')}>
            {mode === 'login' ? 'New candidate? Create an account' : 'Have an account? Sign in'}
          </button>
        </form>
      </section>
      <section className="card">
        <header>
          <h2>Demo accounts</h2>
        </header>
        <p className="muted">
          One login per role on the demo exam <code>demo-2026</code>. Password for all: <code>demo-pass-2026</code> (unless this deployment set another).
        </p>
        <div className="demo-grid">
          {DEMO.map(([role, addr]) => (
            <button key={addr} className="secondary" disabled={busy} onClick={() => void submit(undefined, { email: addr, password: password || 'demo-pass-2026' })}>
              <strong>{role}</strong>
              <small>{addr}</small>
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}

function RequireRole({ roles, children }: { roles: Role[]; children: React.ReactNode }) {
  const { session } = useApp();
  if (!session) return <Navigate to="/login" replace />;
  if (!roles.includes(session.user.role)) return <Navigate to={HOME[session.user.role]} replace />;
  return <>{children}</>;
}

function Home() {
  const { session } = useApp();
  return <Navigate to={session ? HOME[session.user.role] : '/login'} replace />;
}

function App() {
  const [session, setSessionState] = useState<Session | null>(loadSession);
  const [examId, setExamIdState] = useState(() => localStorage.getItem('ph.exam') ?? 'demo-2026');
  const state: AppState = {
    session,
    setSession: (s) => {
      saveSession(s);
      setSessionState(s);
    },
    examId,
    setExamId: (id) => {
      localStorage.setItem('ph.exam', id);
      setExamIdState(id);
    },
  };
  return (
    <AppContext.Provider value={state}>
      <BrowserRouter>
        <Shell>
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/login" element={<LoginPage />} />
            <Route path="/results" element={<PublicResultPage />} />
            <Route path="/verify/:token" element={<VerifyPage />} />
            <Route path="/candidate" element={<RequireRole roles={['candidate']}><CandidatePage /></RequireRole>} />
            <Route path="/admin" element={<RequireRole roles={['admin']}><AdminPage /></RequireRole>} />
            <Route path="/ops" element={<RequireRole roles={['admin']}><OpsPage /></RequireRole>} />
            <Route path="/finance" element={<RequireRole roles={['finance', 'admin']}><FinancePage /></RequireRole>} />
            <Route path="/expert" element={<RequireRole roles={['expert', 'admin']}><ExpertPage /></RequireRole>} />
            <Route path="/review" element={<RequireRole roles={['reviewer', 'admin']}><ReviewerPage /></RequireRole>} />
            <Route path="/helpdesk" element={<RequireRole roles={['helpdesk', 'admin']}><HelpdeskPage /></RequireRole>} />
            <Route path="/centre" element={<RequireRole roles={['centre', 'admin']}><CentrePage /></RequireRole>} />
            <Route path="/hub" element={<RequireRole roles={['hub', 'admin']}><HubPage /></RequireRole>} />
            <Route path="*" element={<Home />} />
          </Routes>
        </Shell>
      </BrowserRouter>
    </AppContext.Provider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
