import dns from 'node:dns/promises';
import net from 'node:net';
import {
  isBlockedAddress,
  metadataHosts,
  resolveTarget,
  SafeFetchError,
  safeFetch,
  type SafeFetchOptions,
} from '@agent-fabric/core/net';
import { getEnvBool, getEnvOrFile } from '../config/env';
import { getPdfMaxBytes } from './httpBody';

/**
 * SSRF protections backed by `@agent-fabric/core/net` (`safeFetch` and
 * `isBlockedAddress`).
 *
 * - User-supplied URLs (`fetchWithUrlValidation`, `validateScrapeUrl`) block
 *   all private, loopback, link-local, metadata, and reserved IP ranges
 *   (unless explicitly allowlisted via `SCRAPER_ALLOW_INTERNAL_URLS` or
 *   `SCRAPER_ALLOWED_INTERNAL_HOSTS`).
 * - Cloud metadata and link-local destinations are refused on every path; no
 *   flag or allowlist admits them.
 * - Operator-configured backend services (`safeFetchService`) use core's
 *   `egress: 'private'` mode to allow loopback (`127.0.0.0/8`, `::1`,
 *   `localhost`) and RFC 1918 / ULA internal networks while still strictly
 *   blocking link-local / cloud metadata on every hop.
 */

const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'igshid',
  'ref_src',
]);

export function normalizeUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    parsed.hash = '';
    parsed.hostname = parsed.hostname.toLowerCase();

    if (
      (parsed.protocol === 'http:' && parsed.port === '80') ||
      (parsed.protocol === 'https:' && parsed.port === '443')
    ) {
      parsed.port = '';
    }

    for (const key of Array.from(parsed.searchParams.keys())) {
      const lower = key.toLowerCase();
      if (lower.startsWith('utm_') || TRACKING_PARAMS.has(lower)) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.searchParams.sort();

    if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, '');
    }

    return parsed.toString();
  } catch {
    return rawUrl.trim();
  }
}

export function isSafeHrefProtocol(href: string): boolean {
  if (!href || typeof href !== 'string') return false;
  const trimmed = href.trim();
  if (trimmed.startsWith('file_id://')) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function stripBrackets(ip: string): string {
  const trimmed = String(ip ?? '').trim();
  return trimmed.startsWith('[') && trimmed.endsWith(']')
    ? trimmed.slice(1, -1)
    : trimmed;
}

/**
 * Residual IPv6 hardening that `@agent-fabric/core/net` `isBlockedAddress()`
 * (0.2.1) does not cover. Core already blocks site-local `fec0::/10`, Teredo
 * `2001::/32`, IPv4-translated `::ffff:0:0:0/96`, and the RFC 6052 NAT64
 * prefixes `64:ff9b::/96` and `64:ff9b:1::/48`; the remaining `64:ff9b::/32`
 * prefixes embed IPv4 at a prefix-length-dependent offset, so they cannot be
 * unwrapped safely and are blanket-blocked.
 */
function hasUncoveredNat64Prefix(bare: string): boolean {
  if (!net.isIPv6(bare)) return false;
  const [lower = ''] = bare.toLowerCase().split('%');
  return (
    lower.startsWith('64:ff9b:') &&
    !lower.startsWith('64:ff9b::') &&
    !lower.startsWith('64:ff9b:1:')
  );
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const bare = stripBrackets(ip);
  return isBlockedAddress(bare) || hasUncoveredNat64Prefix(bare);
}

function getAllowedInternalHosts(): Set<string> {
  const raw = getEnvOrFile('SCRAPER_ALLOWED_INTERNAL_HOSTS', '') || '';
  return new Set(
    raw
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
}

type Address = { address: string; family: number };

/**
 * Whether core refuses the destination even for a trusted host: metadata names
 * and addresses and link-local, in any of their IPv6 forms.
 */
async function isNeverAllowed(url: URL, records: Address[]): Promise<boolean> {
  try {
    await resolveTarget(url, {
      egress: 'any',
      allowedHosts: [],
      resolve: async () => records,
    });
  } catch (err) {
    if (err instanceof SafeFetchError && err.code === 'blocked_address') {
      return true;
    }
    throw err;
  }
  return records.some((r) => hasUncoveredNat64Prefix(r.address));
}

export async function validateScrapeUrl(rawUrl: string): Promise<{
  allowed: boolean;
  reason?: string;
  normalizedUrl?: string;
}> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { allowed: false, reason: 'Invalid URL format.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      allowed: false,
      reason: `Disallowed URL protocol "${parsed.protocol}". Only http(s) is allowed.`,
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) {
    return { allowed: false, reason: 'Missing URL hostname.' };
  }

  const trusted =
    getEnvBool('SCRAPER_ALLOW_INTERNAL_URLS', false) ||
    getAllowedInternalHosts().has(hostname);
  const bareHost = stripBrackets(hostname).replace(/\.$/, '');
  const neverAllowed = {
    allowed: false,
    reason: `Cloud metadata or link-local destination "${bareHost}" is not allowed.`,
  };
  if (metadataHosts.includes(bareHost)) return neverAllowed;

  if (
    !trusted &&
    (bareHost === 'localhost' ||
      bareHost.endsWith('.localhost') ||
      bareHost.endsWith('.internal'))
  ) {
    return {
      allowed: false,
      reason: `Private or internal destination "${bareHost}" is not allowed.`,
    };
  }

  const family = net.isIP(bareHost);
  let records: Address[];
  if (family) {
    records = [{ address: bareHost, family }];
  } else {
    try {
      records = await dns.lookup(bareHost, { all: true });
    } catch {
      return { allowed: false, reason: `DNS lookup failed for "${bareHost}".` };
    }
    if (!records || records.length === 0) {
      return {
        allowed: false,
        reason: `Could not resolve hostname "${bareHost}".`,
      };
    }
  }

  // The public rules below cover everything `isNeverAllowed` does.
  if (trusted) {
    if (await isNeverAllowed(parsed, records)) return neverAllowed;
  } else {
    const blocked = records.find((r) => isPrivateOrReservedIp(r.address));
    if (blocked) {
      return {
        allowed: false,
        reason: family
          ? `Private or reserved IP "${bareHost}" is not allowed.`
          : `Hostname "${bareHost}" resolves to private/reserved IP "${blocked.address}".`,
      };
    }
  }

  return { allowed: true, normalizedUrl: parsed.toString() };
}

/** Maximum redirect hops followed by {@link fetchWithUrlValidation}. */
export const MAX_REDIRECT_HOPS = 5;

function toHeaderRecord(
  headers?: HeadersInit,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  if (headers instanceof Headers) {
    const out: Record<string, string> = {};
    headers.forEach((v, k) => {
      out[k] = v;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    return Object.fromEntries(headers);
  }
  return { ...headers };
}

/**
 * Fetches `rawUrl` via `@agent-fabric/core/net` `safeFetch` with DNS pinning,
 * private/loopback/link-local IP blocking, and per-hop redirect validation.
 */
export async function fetchWithUrlValidation(
  rawUrl: string,
  init: RequestInit = {},
  opts: {
    maxRedirects?: number;
    maxBytes?: number;
    timeoutMs?: number;
    egress?: 'public' | 'private' | 'any';
    allowPrivate?: boolean;
    allowedPorts?: Iterable<number | string>;
  } = {},
): Promise<Response> {
  return safeFetch(rawUrl, {
    method: init.method,
    headers: toHeaderRecord(init.headers),
    body: init.body as string | Uint8Array | undefined,
    signal: init.signal ?? undefined,
    maxRedirects: opts.maxRedirects ?? MAX_REDIRECT_HOPS,
    maxBytes: opts.maxBytes ?? getPdfMaxBytes(),
    timeoutMs: opts.timeoutMs,
    egress: opts.egress ?? (opts.allowPrivate ? 'private' : 'public'),
    allowedPorts: opts.allowedPorts,
  });
}

/**
 * `safeFetch` wrapper for operator-configured internal services (SearXNG,
 * Crawl4AI, OIDC, local embeddings/reranker). Uses core's `egress: 'private'`
 * mode to allow loopback and RFC 1918 / ULA destinations with explicit service
 * ports while strictly blocking link-local / cloud metadata on every hop.
 */
export async function safeFetchService(
  rawUrl: string,
  options: SafeFetchOptions = {},
): Promise<Response> {
  let port: string | undefined;
  try {
    port = new URL(rawUrl).port || undefined;
  } catch {
    port = undefined;
  }

  const allowedPorts = new Set([
    ...(options.allowedPorts ?? []),
    ...(port ? [port] : []),
  ]);

  return safeFetch(rawUrl, {
    ...options,
    egress:
      options.egress ?? (options.allowPrivate === false ? 'public' : 'private'),
    allowedPorts: allowedPorts.size > 0 ? allowedPorts : undefined,
  });
}
