import { env } from './env.ts';
import { type HttpResult, call, expectStatus } from './http.ts';
import { rng, seededUuid } from './util.ts';

/** A handle on the running platform, through its documented public interfaces only. */
export class System {
  readonly gateway = env.gatewayUrl;
  readonly simGateway = env.simGatewayUrl;
  private adminToken: string | undefined;

  api<T = unknown>(method: string, path: string, opts: Parameters<typeof call>[3] = {}): Promise<HttpResult<T>> {
    return call<T>(this.gateway, method, path, opts);
  }

  async admin(): Promise<string> {
    if (!this.adminToken) {
      const res = await this.api<{ token: string }>('POST', '/api/auth/login', {
        body: { email: 'admin@parikshahub.test', password: env.demoPassword },
      });
      this.adminToken = expectStatus(res, 200).token;
    }
    return this.adminToken;
  }

  /** Register a fresh candidate account; returns its token and id. */
  async signupCandidate(seed: number, label: string): Promise<{ token: string; candidateId: string; email: string }> {
    const r = rng(seed);
    const email = `cand-${label}-${seededUuid(r).slice(0, 8)}-${Date.now().toString(36)}@example.test`;
    const res = await this.api<{ token: string; user: { sub: string } }>('POST', '/api/auth/signup', {
      body: { email, password: 'candidate-pass-1', name: `Candidate ${label}` },
    });
    const body = expectStatus(res, 201);
    return { token: body.token, candidateId: body.user.sub, email };
  }

  async setClock(examId: string, change: { now?: string; advanceMs?: number; reset?: boolean }): Promise<{ now: string }> {
    return expectStatus(await this.api<{ now: string }>('PUT', `/api/admin/clock/${encodeURIComponent(examId)}`, { token: await this.admin(), body: change }), 200);
  }

  sim<T = unknown>(method: string, path: string, body?: unknown): Promise<HttpResult<T>> {
    return call<T>(this.simGateway, method, path, { body });
  }

  /** The SMS or WhatsApp vendor simulator's control plane. */
  vendor<T = unknown>(channel: 'sms' | 'whatsapp', method: string, path: string, body?: unknown): Promise<HttpResult<T>> {
    return call<T>(channel === 'sms' ? env.simSmsUrl : env.simWhatsappUrl, method, path, { body, timeoutMs: 60_000 });
  }
}

/** A fresh exam id per run, so scenarios never collide with each other or with demo data. */
export function newExamId(scenario: string, seed: number): string {
  return `${scenario}-s${seed}-${Date.now().toString(36)}`;
}
