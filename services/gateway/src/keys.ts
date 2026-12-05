import { asc, sql } from 'drizzle-orm';
import { exportJWK, generateKeyPair, importJWK, SignJWT, type CryptoKey, type JSONWebKeySet, type JWK } from 'jose';
import { type Database, JWT_AUDIENCE, JWT_ISSUER, type Principal, uuidv7 } from '@ph/common';
import { signingKeys } from './db/schema.ts';

const ALG = 'EdDSA';
const TOKEN_TTL = '12h';
const KEY_LOCK = 727_101;

export interface KeyRing {
  jwks: JSONWebKeySet;
  sign(principal: Principal): Promise<string>;
}

/** Load the signing key, creating it on first boot (under a lock, so replicas agree on one key). */
export async function loadKeyRing(db: Database): Promise<KeyRing> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${KEY_LOCK})`);
    const existing = await tx.select({ kid: signingKeys.kid }).from(signingKeys).limit(1);
    if (existing.length > 0) return;
    const { privateKey, publicKey } = await generateKeyPair(ALG, { crv: 'Ed25519', extractable: true });
    const kid = uuidv7();
    await tx.insert(signingKeys).values({
      kid,
      privateJwk: { ...(await exportJWK(privateKey)), kid, alg: ALG },
      publicJwk: { ...(await exportJWK(publicKey)), kid, alg: ALG, use: 'sig' },
    });
  });

  const rows = await db.select().from(signingKeys).orderBy(asc(signingKeys.createdAt));
  const active = rows[0];
  if (!active) throw new Error('no signing key');
  const privateKey = (await importJWK(active.privateJwk as JWK, ALG)) as CryptoKey;

  return {
    jwks: { keys: rows.map((r) => r.publicJwk as JWK) },
    async sign(principal) {
      const claims: Record<string, string> = { role: principal.role };
      if (principal.name) claims.name = principal.name;
      if (principal.deptId) claims.deptId = principal.deptId;
      if (principal.hubId) claims.hubId = principal.hubId;
      if (principal.centreId) claims.centreId = principal.centreId;
      return new SignJWT(claims)
        .setProtectedHeader({ alg: ALG, kid: active.kid })
        .setSubject(principal.sub)
        .setIssuer(JWT_ISSUER)
        .setAudience(JWT_AUDIENCE)
        .setIssuedAt()
        .setExpirationTime(TOKEN_TTL)
        .sign(privateKey);
    },
  };
}
