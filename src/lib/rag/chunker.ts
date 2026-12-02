import crypto from 'node:crypto';

export type MarkdownChunk = {
  chunkIndex: number;
  headingPath: string;
  content: string;
};

const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
  'ref',
  'ref_src',
]);

export function canonicalizeUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl.trim());
    u.hash = '';
    u.hostname = u.hostname.toLowerCase();
    for (const key of Array.from(u.searchParams.keys())) {
      if (TRACKING_PARAMS.has(key.toLowerCase())) {
        u.searchParams.delete(key);
      }
    }
    u.searchParams.sort();
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
      u.pathname = u.pathname.replace(/\/+$/, '');
    }
    return u.toString();
  } catch {
    return rawUrl.trim();
  }
}

export function hashContent(markdown: string): string {
  const normalized = markdown.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').trim();
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export function slugifyCollectionName(name: string): string {
  const base = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || `collection-${crypto.randomBytes(3).toString('hex')}`;
}

function splitLongText(
  text: string,
  maxChars: number,
  overlapChars: number,
): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];

  const chunks: string[] = [];
  const step = Math.max(1, maxChars - Math.min(overlapChars, Math.floor(maxChars / 2)));
  let pos = 0;

  while (pos < trimmed.length) {
    let end = Math.min(trimmed.length, pos + maxChars);
    if (end < trimmed.length) {
      // Prefer breaking on paragraph or sentence boundary
      const paraBreak = trimmed.lastIndexOf('\n\n', end);
      if (paraBreak > pos + Math.floor(maxChars * 0.4)) {
        end = paraBreak;
      } else {
        const lineBreak = trimmed.lastIndexOf('\n', end);
        if (lineBreak > pos + Math.floor(maxChars * 0.5)) {
          end = lineBreak;
        } else {
          const spaceBreak = trimmed.lastIndexOf(' ', end);
          if (spaceBreak > pos + Math.floor(maxChars * 0.6)) {
            end = spaceBreak;
          }
        }
      }
    }

    const slice = trimmed.slice(pos, end).trim();
    if (slice) chunks.push(slice);
    if (end >= trimmed.length) break;
    const nextPos = Math.max(pos + 1, end - overlapChars);
    pos = nextPos > pos ? nextPos : pos + step;
  }

  return chunks;
}

export function chunkMarkdown(
  markdown: string,
  opts?: { maxChars?: number; overlapChars?: number },
): MarkdownChunk[] {
  const maxChars = Math.max(300, opts?.maxChars ?? 1600);
  const overlapChars = Math.max(0, Math.min(maxChars / 2, opts?.overlapChars ?? 200));
  const normalized = (markdown || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  const lines = normalized.split('\n');
  const headingStack: { level: number; text: string }[] = [];
  const sections: { headingPath: string; body: string }[] = [];

  let currentLines: string[] = [];
  let inFence = false;

  const flush = () => {
    const body = currentLines.join('\n').trim();
    if (body) {
      sections.push({
        headingPath: headingStack.map((h) => h.text).join(' > '),
        body,
      });
    }
    currentLines = [];
  };

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      currentLines.push(line);
      continue;
    }

    if (!inFence) {
      const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
      if (headingMatch) {
        flush();
        const level = headingMatch[1].length;
        const text = headingMatch[2].trim();
        while (
          headingStack.length > 0 &&
          headingStack[headingStack.length - 1].level >= level
        ) {
          headingStack.pop();
        }
        headingStack.push({ level, text });
        currentLines.push(line);
        continue;
      }
    }

    currentLines.push(line);
  }
  flush();

  const output: MarkdownChunk[] = [];
  let idx = 0;

  for (const sec of sections) {
    const parts = splitLongText(sec.body, maxChars, overlapChars);
    for (const part of parts) {
      output.push({
        chunkIndex: idx++,
        headingPath: sec.headingPath,
        content: part,
      });
    }
  }

  return output;
}
