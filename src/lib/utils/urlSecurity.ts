import dns from 'node:dns/promises';
import net from 'node:net';
import { getEnvBool, getEnvOrFile } from '../config/env';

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

export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();

  // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1
  if (normalized.startsWith('::ffff:')) {
    const v4Part = normalized.slice(7);
    if (net.isIPv4(v4Part)) {
      return isPrivateOrReservedIp(v4Part);
    }
  }

  if (net.isIPv4(normalized)) {
    const parts = normalized.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;

    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
    if (a >= 224) return true; // multicast & reserved
    return false;
  }

  if (net.isIPv6(normalized)) {
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // fc00::/7 ULA
    if (
      normalized.startsWith('fe8') ||
      normalized.startsWith('fe9') ||
      normalized.startsWith('fea') ||
      normalized.startsWith('feb')
    ) {
      return true; // fe80::/10 link-local
    }
    if (normalized.startsWith('ff')) return true; // multicast
    return false;
  }

  return true;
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
