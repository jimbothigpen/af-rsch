import dns from 'node:dns/promises';
import net from 'node:net';
import {
  SafeFetchError,
  isBlockedAddress,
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
 * - Operator-configured backend services (`safeFetchService`) allow RFC 1918 /
 *   ULA internal networks while still blocking loopback (`127.0.0.0/8`, `::1`)
 *   and link-local (`169.254.0.0/16`, `fe80::/10`) on every hop.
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

function hasExtraBlockedIpv6Prefix(bare: string): boolean {
  if (!net.isIPv6(bare)) return false;
  const lower = bare.toLowerCase().split('%')[0];
  // Site-local fec0::/10 (fec0..feff)
  if (/^fe[c-f][0-9a-f]:/.test(lower)) return true;
  // Teredo 2001::/32 (2001:0:...)
  if (lower === '2001::1' || lower.startsWith('2001:0:') || lower.startsWith('2001:0000:')) {
    return true;
  }
  // Non-well-known NAT64 64:ff9b::/32 (e.g. 64:ff9b:1::/48, 64:ff9b:2::)
  if (lower.startsWith('64:ff9b:') && !lower.startsWith('64:ff9b::')) {
    return true;
  }
  // IPv4-translated ::ffff:0:0:0/96
  if (lower.startsWith('::ffff:0:')) {
    const rest = lower.slice('::ffff:0:'.length);
    if (net.isIPv4(rest)) return isBlockedAddress(rest);
    const parts = rest.split(':');
    if (parts.length === 2 && parts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) {
      const hi = Number.parseInt(parts[0], 16);
      const lo = Number.parseInt(parts[1], 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedAddress(v4);
    }
    if (rest === '0:0') return true;
  }
  return false;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const bare = stripBrackets(ip);
  return isBlockedAddress(bare) || hasExtraBlockedIpv6Prefix(bare);
}

function isRfc1918OrUla(bare: string): boolean {
  if (net.isIPv4(bare)) {
    const [a, b] = bare.split('.').map(Number);
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  if (net.isIPv6(bare)) {
    const lower = bare.toLowerCase();
    return (
      (lower.startsWith('fc') || lower.startsWith('fd')) &&
      !lower.includes('.')
    );
  }
  return false;
}

/**
 * True when `ip` is loopback, link-local (`169.254.0.0/16`, `fe80::/10`),
 * unspecified, or another non-RFC1918/ULA blocked address.
 */
export function isLoopbackOrLinkLocalIp(ip: string): boolean {
  const bare = stripBrackets(ip);
  if (!isBlockedAddress(bare)) return false;
  return !isRfc1918OrUla(bare);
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

  const allowAllInternal = getEnvBool('SCRAPER_ALLOW_INTERNAL_URLS', false);
  const allowedHosts = getAllowedInternalHosts();
  if (allowAllInternal || allowedHosts.has(hostname)) {
    return { allowed: true, normalizedUrl: parsed.toString() };
  }

  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.internal')
  ) {
    return {
      allowed: false,
      reason: `Private or internal destination "${hostname}" is not allowed.`,
    };
  }

  const bareHost = stripBrackets(hostname);

  if (net.isIP(bareHost)) {
    if (isPrivateOrReservedIp(bareHost)) {
      return {
        allowed: false,
        reason: `Private or reserved IP "${bareHost}" is not allowed.`,
      };
    }
    return { allowed: true, normalizedUrl: parsed.toString() };
  }

  try {
    const records = await dns.lookup(bareHost, { all: true });
    if (!records || records.length === 0) {
      return {
        allowed: false,
        reason: `Could not resolve hostname "${bareHost}".`,
      };
    }
    for (const record of records) {
      if (isPrivateOrReservedIp(record.address)) {
        return {
          allowed: false,
          reason: `Hostname "${bareHost}" resolves to private/reserved IP "${record.address}".`,
        };
      }
    }
  } catch {
    return {
      allowed: false,
      reason: `DNS lookup failed for "${bareHost}".`,
    };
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
    allowPrivate: opts.allowPrivate,
    allowedPorts: opts.allowedPorts,
  });
}

/**
 * `safeFetch` wrapper for operator-configured internal services (SearXNG,
 * Crawl4AI, OIDC). Allows RFC 1918 / ULA destinations and explicit service
 * ports while still blocking loopback (`127.0.0.0/8`, `::1`) and link-local
 * (`169.254.0.0/16`, `fe80::/10`) on every hop.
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

  const defaultResolve = async (hostname: string) => {
    const family = net.isIP(hostname);
    if (family !== 0) {
      return [{ address: hostname, family }];
    }
    const records = await dns.lookup(hostname, { all: true, verbatim: true });
    return records.map((r) => ({ address: r.address, family: r.family }));
  };

  const baseResolve = options.resolve ?? defaultResolve;

  return safeFetch(rawUrl, {
    ...options,
    allowPrivate: options.allowPrivate ?? true,
    allowedPorts: allowedPorts.size > 0 ? allowedPorts : undefined,
    resolve: async (hostname: string) => {
      const records = await baseResolve(hostname);
      for (const r of records) {
        if (isLoopbackOrLinkLocalIp(r.address)) {
          throw new SafeFetchError(
            'blocked_address',
            `Refusing to fetch ${hostname}: resolves to loopback or link-local address`,
          );
        }
      }
      return records;
    },
  });
}
