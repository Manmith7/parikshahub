import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { createLocalJWKSet, createRemoteJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import { HttpError, forbidden, unauthorized } from './http.ts';

export const ROLES = [
  'candidate',
  'admin',
  'finance',
  'expert',
  'reviewer',
  'helpdesk',
  'department',
  'hub',
  'centre',
] as const;
export type Role = (typeof ROLES)[number];

export interface Principal {
  /** User id; for a candidate this is also their applicant id. */
  sub: string;
  role: Role;
  name?: string;
  deptId?: string;
  hubId?: string;
  centreId?: string;
}

export const JWT_ISSUER = 'parikshahub';
export const JWT_AUDIENCE = 'parikshahub';

type KeySet = ReturnType<typeof createRemoteJWKSet> | ReturnType<typeof createLocalJWKSet>;
let keySet: KeySet | undefined;

/**
 * Services verify tokens themselves (they do not trust the network), with the
 * gateway's public keys fetched from its JWKS endpoint. Only the gateway can sign.
 */
export function configureAuth(source: { jwksUrl: string } | { jwks: JSONWebKeySet }): void {
  keySet =
    'jwksUrl' in source
      ? createRemoteJWKSet(new URL(source.jwksUrl), { cooldownDuration: 30_000, timeoutDuration: 5_000 })
      : createLocalJWKSet(source.jwks);
}

export async function verifyAccessToken(token: string): Promise<Principal> {
  if (!keySet) throw new Error('auth not configured');
  const { payload } = await jwtVerify(token, keySet, { issuer: JWT_ISSUER, audience: JWT_AUDIENCE });
  const role = payload.role;
  if (typeof payload.sub !== 'string' || typeof role !== 'string' || !(ROLES as readonly string[]).includes(role)) {
    throw new Error('token is missing subject or role');
  }
  return {
    sub: payload.sub,
    role: role as Role,
    name: typeof payload.name === 'string' ? payload.name : undefined,
    deptId: typeof payload.deptId === 'string' ? payload.deptId : undefined,
    hubId: typeof payload.hubId === 'string' ? payload.hubId : undefined,
    centreId: typeof payload.centreId === 'string' ? payload.centreId : undefined,
  };
}

/** Attach the caller's principal (if a bearer token is present) to res.locals.principal. */
export function authenticate(): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    const header = req.header('authorization');
    if (!header) return next();
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match?.[1]) return next(unauthorized('Malformed Authorization header'));
    try {
      res.locals.principal = await verifyAccessToken(match[1]);
      next();
    } catch {
      next(unauthorized('Invalid or expired token'));
    }
  };
}

export function requireRole(...roles: Role[]): RequestHandler {
  return (_req: Request, res: Response, next: NextFunction) => {
    const p = res.locals.principal as Principal | undefined;
    if (!p) return next(unauthorized());
    if (!roles.includes(p.role)) return next(forbidden(`Requires role: ${roles.join(' or ')}`));
    next();
  };
}

export function principalOf(res: Response): Principal {
  const p = res.locals.principal as Principal | undefined;
  if (!p) throw unauthorized();
  return p;
}

/** A candidate may only act on their own records; staff roles are checked by requireRole. */
export function assertSelf(res: Response, subjectId: string): void {
  const p = principalOf(res);
  if (p.role === 'candidate' && p.sub !== subjectId) {
    throw new HttpError(403, 'forbidden', 'You can only access your own records');
  }
}
