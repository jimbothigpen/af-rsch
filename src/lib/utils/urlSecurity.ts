import dns from 'node:dns/promises';
import net from 'node:net';
import { getEnvBool, getEnvOrFile } from '../config/env';

/**
 * SSRF protections — scope and known interim limits.
 *
 * Guards are enforced in two places:
 * 1. `validateScrapeUrl` — one-time per-target checks at the ingestion/search
 *    boundary: protocol allowlist (http/https), hostname/DNS resolution against
 *    private/loopback/link-local/metadata ranges (IPv4 and IPv6, including
 *    IPv4-mapped/`::ffff:`, IPv4-compatible `::`, NAT64 `64:ff9b::/96`
 *    (embedded IPv4 unwrapped and re-checked; `64:ff9b:1::/48` and other
 *    `64:ff9b::/32` ranges blocked outright), and 6to4
 *    `2002::/16`), plus an explicit internal
 *    allowlist (`SCRAPER_ALLOW_INTERNAL_URLS` / `SCRAPER_ALLOWED_INTERNAL_HOSTS`).
 * 2. `fetchWithUrlValidation` — the built-in fetch path validates the start URL
 *    and every redirect hop (max 5) before following it.
 *
 * Known interim limits (not fixed here by design):
 * - DNS-rebinding / TOCTOU: `validateScrapeUrl` resolves a hostname and then the
 *   fetch re-resolves independently, so an attacker-controlled DNS answer could
 *   change between the check and the connect. Deferred to
 *   `@agent-fabric/core` `safeFetch` (0.1.11).
 * - Crawl4AI (`/md` and `/crawl`) performs its own redirect following inside the
 *   Crawl4AI service; only the start URL is validated, not Crawl4AI-internal hops.
 * - Playwright `page.goto` redirects and subresource loads are not validated;
 *   only the start URL is checked.
 * The built-in-fetch path is being promoted to the default scraper backend, which
 * narrows the Crawl4AI/Playwright exposure over time.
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

function parseIpv4(ip: string): [number, number, number, number] | null {
  if (!net.isIPv4(ip)) return null;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [parts[0], parts[1], parts[2], parts[3]];
}

function isPrivateIpv4([a, b, c, d]: [number, number, number, number]): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // RFC 1918 /8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918 /12
  if (a === 192 && b === 168) return true; // RFC 1918 /16
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IANA special-use
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a === 100 && b >= 64 && b <= 127) return true; // RFC 6598 /10 CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a >= 224) return true; // multicast & reserved
  return false;
}

/**
 * Parses an IPv6 literal into 16 bytes. Handles `::` compression, bracketed
 * hosts, zone ids (`%eth0`), and embedded dotted-quad tails.
 * Returns `null` when the input is not a valid IPv6 literal.
 */
function parseIpv6(ip: string): number[] | null {
  let s = ip.trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  if (!s.includes(':')) return null;

  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    const high = ((v4[0] << 8) | v4[1]).toString(16);
    const low = ((v4[2] << 8) | v4[3]).toString(16);
    s = `${s.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const total = head.length + rest.length;
  if (halves.length === 1 ? total !== 8 : total > 8) return null;

  const groups = [
    ...head,
    ...Array<string>(8 - total).fill('0'),
    ...rest,
  ];
  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const value = Number.parseInt(group, 16);
    bytes.push((value >> 8) & 0xff, value & 0xff);
  }
  return bytes;
}

function allZero(bytes: number[]): boolean {
  return bytes.every((b) => b === 0);
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = String(ip ?? '').trim().toLowerCase();

  const v4 = parseIpv4(normalized);
  if (v4) return isPrivateIpv4(v4);

  const bytes = parseIpv6(normalized);
  if (!bytes) return true; // unparseable address: fail closed

  if (allZero(bytes)) return true; // :: unspecified
  if (allZero(bytes.slice(0, 15)) && bytes[15] === 1) return true; // ::1 loopback

  // IPv4-mapped ::ffff:0:0/96 — byte check, covers both dotted and hex forms
  // after normalization.
  if (allZero(bytes.slice(0, 10)) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return isPrivateIpv4(bytes.slice(12) as [number, number, number, number]);
  }

  // IPv4-compatible ::/96 (:: and ::1 already handled above)
  if (allZero(bytes.slice(0, 12))) {
    return isPrivateIpv4(bytes.slice(12) as [number, number, number, number]);
  }

  // IPv4-translated ::ffff:0:0:0/96 — ffff at bytes 8..9, IPv4 in the last 32 bits
  if (allZero(bytes.slice(0, 8)) && bytes[8] === 0xff && bytes[9] === 0xff) {
    return isPrivateIpv4(bytes.slice(12) as [number, number, number, number]);
  }

  // NAT64: 64:ff9b::/96 well-known prefix (IPv4 in last 32 bits). Unwrap and
  // run the IPv4 private/reserved check; 64:ff9b:1::/48 local-use and any
  // other 64:ff9b::/32 range block outright (RFC 6052 embeds the IPv4 at a
  // prefix-length-dependent offset, so unwrapping is unsafe there).
  const nat64 =
    bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b;
  if (nat64) {
    if (allZero(bytes.slice(4, 12))) {
      return isPrivateIpv4(bytes.slice(12) as [number, number, number, number]);
    }
    return true; // all of 64:ff9b:1::/48 and other 64:ff9b::/32: block outright
  }

  // 6to4 2002::/16 embeds the IPv4 address in bits 16..47
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    return isPrivateIpv4(bytes.slice(2, 6) as [number, number, number, number]);
  }

  if ((bytes[0] & 0xfe) === 0xfc) return true; // fc00::/7 unique local
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return true; // fec0::/10 site-local
  if (bytes[0] === 0xff) return true; // ff00::/8 multicast
  if (bytes[0] === 0x01 && bytes[1] === 0x00 && allZero(bytes.slice(2, 8))) {
    return true; // 100::/64 discard-only
  }
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && allZero(bytes.slice(2, 4))) {
    return true; // 2001::/32 Teredo
  }

  return false;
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

  // Strip IPv6 brackets when checking literal IP
  const bareHost =
    hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname;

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

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Fetches `rawUrl` with `redirect: 'manual'` and re-validates every hop through
 * {@link validateScrapeUrl} before following it. Blocks redirects that point at
 * private, loopback, link-local, or cloud-metadata ranges (SSRF via redirect),
 * and refuses chains longer than `maxRedirects`.
 *
 * Every call validates the start URL too, so callers must not rely on any
 * earlier one-time validation remaining valid.
 */
export async function fetchWithUrlValidation(
  rawUrl: string,
  init: RequestInit = {},
  opts: { maxRedirects?: number } = {},
): Promise<Response> {
  const maxRedirects = opts.maxRedirects ?? MAX_REDIRECT_HOPS;
  let currentUrl = rawUrl;

  for (let hop = 0; ; hop += 1) {
    const check = await validateScrapeUrl(currentUrl);
    if (!check.allowed) {
      throw new Error(
        `Blocked URL "${currentUrl}": ${check.reason ?? 'destination not allowed'}`,
      );
    }

    const res = await fetch(check.normalizedUrl ?? currentUrl, {
      ...init,
      redirect: 'manual',
    });

    if (!REDIRECT_STATUSES.has(res.status)) return res;

    const location = res.headers.get('location');
    if (!location) return res;

    try {
      await res.body?.cancel();
    } catch {
      // body already consumed or unsupported
    }

    if (hop >= maxRedirects) {
      throw new Error(
        `Blocked redirect chain: more than ${maxRedirects} hops from "${rawUrl}"`,
      );
    }

    currentUrl = new URL(location, currentUrl).toString();
  }
}
