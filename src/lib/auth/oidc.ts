import crypto from 'node:crypto';
import { createPkcePair, extractGroups } from '@agent-fabric/core/auth';
import { safeFetch } from '@agent-fabric/core/net';
import { cacheGetOrSet } from '../cache';
import { safeFetchService } from '../utils/urlSecurity';
import { OidcRuntimeConfig } from './config';

export interface OidcDiscoveryDocument {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint?: string;
  jwks_uri: string;
  end_session_endpoint?: string;
}

export interface VerifiedIdTokenClaims {
  sub: string;
  iss: string;
  aud: string | string[];
  exp: number;
  nonce?: string;
  email?: string;
  name?: string;
  preferred_username?: string;
  [key: string]: unknown;
}

export function generatePkcePair(): {
  codeVerifier: string;
  codeChallenge: string;
} {
  return createPkcePair();
}

export async function fetchOidcDiscovery(
  issuer: string,
  skipCache = false,
  opts?: { blockPrivate?: boolean },
): Promise<OidcDiscoveryDocument> {
  const cleanIssuer = issuer.replace(/\/+$/, '');
  const discoveryUrl = `${cleanIssuer}/.well-known/openid-configuration`;

  const loader = async () => {
    const res = opts?.blockPrivate
      ? await safeFetch(discoveryUrl, {
          headers: { Accept: 'application/json' },
          timeoutMs: 8000,
          allowPrivate: false,
        })
      : await safeFetchService(discoveryUrl, {
          headers: { Accept: 'application/json' },
          timeoutMs: 8000,
        });
    if (!res.ok) {
      throw new Error(
        `OIDC discovery failed at ${discoveryUrl}: HTTP ${res.status}`,
      );
    }
    const doc = (await res.json()) as OidcDiscoveryDocument;
    if (!doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) {
      throw new Error('OIDC discovery document missing required endpoints');
    }
    return doc;
  };

  if (skipCache) return loader();
  return cacheGetOrSet(`oidc:discovery:${cleanIssuer}`, 900, loader);
}

interface JwkKey {
  kid?: string;
  kty: string;
  alg?: string;
  use?: string;
  [key: string]: any;
}

async function fetchJwks(jwksUri: string): Promise<JwkKey[]> {
  return cacheGetOrSet(`oidc:jwks:${jwksUri}`, 900, async () => {
    const res = await safeFetchService(jwksUri, {
      headers: { Accept: 'application/json' },
      timeoutMs: 8000,
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch JWKS from ${jwksUri}: HTTP ${res.status}`);
    }
    const json = await res.json();
    if (!Array.isArray(json?.keys)) {
      throw new Error('Malformed JWKS response');
    }
    return json.keys as JwkKey[];
  });
}

function mapJwtAlgToNodeAlg(alg: string): {
  hashAlg: string;
  dsaEncoding?: 'ieee-p1363';
} {
  switch (alg) {
    case 'RS256':
      return { hashAlg: 'RSA-SHA256' };
    case 'RS384':
      return { hashAlg: 'RSA-SHA384' };
    case 'RS512':
      return { hashAlg: 'RSA-SHA512' };
    case 'ES256':
      return { hashAlg: 'SHA256', dsaEncoding: 'ieee-p1363' };
    case 'ES384':
      return { hashAlg: 'SHA384', dsaEncoding: 'ieee-p1363' };
    case 'ES512':
      return { hashAlg: 'SHA512', dsaEncoding: 'ieee-p1363' };
    default:
      throw new Error(`Unsupported JWT signing algorithm: ${alg}`);
  }
}

export function verifyJwtWithJwks(
  jwt: string,
  jwks: JwkKey[],
  expected: {
    issuer: string;
    clientId: string;
    nonce?: string;
    nowSeconds?: number;
  },
): VerifiedIdTokenClaims {
  const parts = jwt.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed JWT');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(
    Buffer.from(headerB64, 'base64url').toString('utf8'),
  ) as { alg?: string; kid?: string };
  const payload = JSON.parse(
    Buffer.from(payloadB64, 'base64url').toString('utf8'),
  ) as VerifiedIdTokenClaims;

  if (!header.alg) {
    throw new Error('JWT missing alg header');
  }

  const candidateKeys = jwks.filter((k) => {
    if (k.use && k.use !== 'sig') return false;
    if (header.kid && k.kid) return k.kid === header.kid;
    return true;
  });

  if (candidateKeys.length === 0) {
    throw new Error('No matching JWK found to verify ID token');
  }

  const { hashAlg, dsaEncoding } = mapJwtAlgToNodeAlg(header.alg);
  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
  const signature = Buffer.from(sigB64, 'base64url');

  let signatureValid = false;
  for (const jwk of candidateKeys) {
    try {
      const pubKey = crypto.createPublicKey({
        key: jwk as any,
        format: 'jwk',
      });
      const verified = dsaEncoding
        ? crypto.verify(
            hashAlg,
            signingInput,
            { key: pubKey, dsaEncoding },
            signature,
          )
        : crypto.verify(hashAlg, signingInput, pubKey, signature);
      if (verified) {
        signatureValid = true;
        break;
      }
    } catch {
      // try next candidate JWK
    }
  }

  if (!signatureValid) {
    throw new Error('Invalid ID token signature');
  }

  const now = expected.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp < now - 60) {
    throw new Error('ID token has expired');
  }

  const normIss = (s: string) => s.replace(/\/+$/, '');
  if (!payload.iss || normIss(payload.iss) !== normIss(expected.issuer)) {
    throw new Error(`ID token issuer mismatch: got "${payload.iss}"`);
  }

  const audList = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audList.includes(expected.clientId)) {
    throw new Error('ID token audience mismatch');
  }

  if (expected.nonce && payload.nonce !== expected.nonce) {
    throw new Error('ID token nonce mismatch');
  }

  if (!payload.sub) {
    throw new Error('ID token missing sub claim');
  }

  return payload;
}

export async function exchangeCodeAndVerify(input: {
  cfg: OidcRuntimeConfig;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  expectedNonce: string;
}): Promise<{
  claims: VerifiedIdTokenClaims;
  userinfo: Record<string, unknown>;
  idToken: string;
}> {
  const discovery = await fetchOidcDiscovery(input.cfg.issuer);

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier,
    client_id: input.cfg.clientId,
  });

  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  };

  if (input.cfg.clientSecret) {
    const basic = Buffer.from(
      `${input.cfg.clientId}:${input.cfg.clientSecret}`,
    ).toString('base64');
    headers['Authorization'] = `Basic ${basic}`;
  }

  const tokenRes = await safeFetchService(discovery.token_endpoint, {
    method: 'POST',
    headers,
    body: form.toString(),
    timeoutMs: 10000,
  });

  if (!tokenRes.ok) {
    const errBody = await tokenRes.text().catch(() => '');
    throw new Error(
      `OIDC token exchange failed (HTTP ${tokenRes.status}): ${errBody.slice(0, 200)}`,
    );
  }

  const tokens = (await tokenRes.json()) as {
    id_token?: string;
    access_token?: string;
  };

  if (!tokens.id_token) {
    throw new Error('OIDC token response did not include id_token');
  }

  const jwks = await fetchJwks(discovery.jwks_uri);
  const claims = verifyJwtWithJwks(tokens.id_token, jwks, {
    issuer: discovery.issuer || input.cfg.issuer,
    clientId: input.cfg.clientId,
    nonce: input.expectedNonce,
  });

  let userinfo: Record<string, unknown> = {};
  if (discovery.userinfo_endpoint && tokens.access_token) {
    try {
      const uiRes = await safeFetchService(discovery.userinfo_endpoint, {
        headers: {
          Authorization: `Bearer ${tokens.access_token}`,
          Accept: 'application/json',
        },
        timeoutMs: 8000,
      });
      if (uiRes.ok) {
        userinfo = (await uiRes.json()) as Record<string, unknown>;
      }
    } catch (err) {
      console.warn(
        'OIDC userinfo fetch failed, using ID token claims only:',
        err instanceof Error ? err.message : err,
      );
    }
  }

  return { claims, userinfo, idToken: tokens.id_token };
}

export function extractGroupsClaim(
  claims: Record<string, unknown>,
  userinfo: Record<string, unknown>,
  groupsClaim: string,
): string[] {
  // af-rsch keeps the userinfo claim authoritative when present; parsing
  // (array or comma/space-separated string) is delegated to core.
  const merged = { ...claims };
  if (userinfo[groupsClaim] !== undefined) {
    merged[groupsClaim] = userinfo[groupsClaim];
  }
  return extractGroups(merged, groupsClaim);
}
