/** Thin client for the gateway: /api/<service>/<path>, bearer token from the login. */

export type Role = 'candidate' | 'admin' | 'finance' | 'expert' | 'reviewer' | 'helpdesk' | 'centre' | 'hub';

export interface User {
  sub: string;
  role: Role;
  name: string;
  hubId?: string;
  centreId?: string;
}

export interface Session {
  token: string;
  user: User;
}

const KEY = 'ph.session';

export function loadSession(): Session | null {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    return null;
  }
}

export function saveSession(s: Session | null): void {
  if (s) localStorage.setItem(KEY, JSON.stringify(s));
  else localStorage.removeItem(KEY);
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export interface Options {
  body?: unknown;
  raw?: Blob | ArrayBuffer;
  contentType?: string;
}

export async function api<T = unknown>(method: string, path: string, opts: Options = {}): Promise<T> {
  const headers: Record<string, string> = {};
  const session = loadSession();
  if (session) headers.authorization = `Bearer ${session.token}`;
  let body: BodyInit | undefined;
  if (opts.raw) {
    body = opts.raw;
    headers['content-type'] = opts.contentType ?? 'application/octet-stream';
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers['content-type'] = 'application/json';
  }
  const res = await fetch(path, { method, headers, body });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  const data = text ? (JSON.parse(text) as unknown) : undefined;
  if (!res.ok) {
    const err = (data ?? {}) as { error?: string; message?: string; details?: unknown };
    if (res.status === 401 && session && !path.startsWith('/api/auth/')) {
      saveSession(null);
      window.location.assign('/login');
    }
    throw new ApiError(res.status, err.error ?? 'error', err.message ?? `Request failed (${res.status})`, err.details);
  }
  return data as T;
}

/** GET that maps 404 to null: "not there yet" is a normal state in this app. */
export async function maybe<T>(path: string): Promise<T | null> {
  try {
    return await api<T>('GET', path);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  }
}

/** The roll number printed on the admit card; derived from the candidate id (same as @ph/contracts). */
export function rollNumber(candidateId: string): string {
  const n = BigInt(`0x${candidateId.replace(/-/g, '').slice(0, 12)}`);
  return `PH${n.toString().padStart(15, '0').slice(-10)}`;
}

export const rupees = (paise: number | string) => `₹${(Number(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;

export const when = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Kolkata' }) + ' IST' : '—';
