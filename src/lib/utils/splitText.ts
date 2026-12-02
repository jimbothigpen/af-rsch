import { getEncoding } from 'js-tiktoken';

const splitRegex = /(?<=\. |\n|! |\? |; |:\s|\d+\.\s|- |\* )/g;

const enc = getEncoding('cl100k_base');

export const getTokenCount = (text: string): number => {
  try {
    return enc.encode(text).length;
  } catch {
    return Math.ceil(text.length / 4);
  }
};

function splitOversizedSegment(segment: string, maxTokens: number): string[] {
  if (maxTokens <= 0) return [segment];
  try {
    const tokens = enc.encode(segment);
    if (tokens.length <= maxTokens) return [segment];
    const parts: string[] = [];
    for (let i = 0; i < tokens.length; i += maxTokens) {
      parts.push(enc.decode(tokens.slice(i, i + maxTokens)));
    }
    return parts.filter(Boolean);
  } catch {
    const approxChars = Math.max(1, maxTokens * 4);
    const parts: string[] = [];
    for (let i = 0; i < segment.length; i += approxChars) {
      parts.push(segment.slice(i, i + approxChars));
    }
    return parts.filter(Boolean);
  }
}

export const splitText = (
  text: string,
  maxTokens = 512,
  overlapTokens = 64,
): string[] => {
  const safeMaxTokens = Math.max(1, maxTokens);
  const safeOverlapTokens = Math.max(0, Math.min(overlapTokens, safeMaxTokens - 1));

  const rawSegments = text.split(splitRegex).filter(Boolean);

  if (rawSegments.length === 0) {
    return [];
  }

  // Break any oversized segment so the chunking loop is guaranteed to advance
  const segments: string[] = [];
  for (const seg of rawSegments) {
    if (getTokenCount(seg) > safeMaxTokens) {
      segments.push(...splitOversizedSegment(seg, safeMaxTokens));
    } else {
      segments.push(seg);
    }
  }

  const segmentTokenCounts = segments.map(getTokenCount);

  const result: string[] = [];

  let chunkStart = 0;

  while (chunkStart < segments.length) {
    let chunkEnd = chunkStart;
    let currentTokenCount = 0;

    while (chunkEnd < segments.length && currentTokenCount < safeMaxTokens) {
      if (
        chunkEnd > chunkStart &&
        currentTokenCount + segmentTokenCounts[chunkEnd] > safeMaxTokens
      ) {
        break;
      }

      currentTokenCount += segmentTokenCounts[chunkEnd];
      chunkEnd++;
    }

    // Defensive guarantee of forward progress
    if (chunkEnd === chunkStart) {
      chunkEnd = chunkStart + 1;
    }

    let overlapBeforeStart = Math.max(0, chunkStart - 1);
    let overlapBeforeTokenCount = 0;

    while (
      overlapBeforeStart >= 0 &&
      overlapBeforeTokenCount < safeOverlapTokens
    ) {
      if (
        overlapBeforeTokenCount + segmentTokenCounts[overlapBeforeStart] >
        safeOverlapTokens
      ) {
        break;
      }

      overlapBeforeTokenCount += segmentTokenCounts[overlapBeforeStart];
      overlapBeforeStart--;
    }

    const overlapStartIndex = Math.max(0, overlapBeforeStart + 1);

    const overlapBeforeContent = segments
      .slice(overlapStartIndex, chunkStart)
      .join('');

    const chunkContent = segments.slice(chunkStart, chunkEnd).join('');

    result.push(overlapBeforeContent + chunkContent);

    chunkStart = chunkEnd;
  }

  return result;
};
