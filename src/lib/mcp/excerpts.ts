import { chunkMarkdown, type MarkdownChunk } from '@/lib/rag/chunker';
import { rerankDocuments } from '@/lib/models/reranker';

export const MAX_EXCERPTS = 8;
const MAX_EXCERPT_CONTENT_CHARS = 1200;
export const MAX_LINKS = 100;

export type Excerpt = {
  chunkIndex: number;
  headingPath: string;
  score: number;
  content: string;
};

export type ExtractedExcerpts = {
  excerpts: Excerpt[];
  markdown: string;
};

function tokenize(text: string): Set<string> {
  const matches = text.toLowerCase().match(/[a-z0-9\u00c0-\u017f]+/g);
  return new Set(matches ?? []);
}

/**
 * Fail-open lexical scoring: fraction of the query's distinct tokens that
 * appear in each text. Used when the reranker is unavailable or when there
 * are too few chunks to rerank.
 */
export function lexicalOverlapScores(
  query: string,
  texts: string[],
): { index: number; score: number }[] {
  const queryTokens = tokenize(query);
  if (queryTokens.size === 0) {
    return texts.map((_, index) => ({ index, score: 0 }));
  }
  return texts.map((text, index) => {
    const textTokens = tokenize(text);
    let overlap = 0;
    for (const token of queryTokens) {
      if (textTokens.has(token)) overlap += 1;
    }
    return { index, score: overlap / queryTokens.size };
  });
}

/**
 * Chunks in rank order. A chunk the reranker did not score (beyond
 * `RERANK_MAX_DOCS`) comes after every scored one, in page order, with score 0.
 * Rank is the array order: reranker scores may be negative.
 */
export async function rankExcerpts(
  query: string,
  chunks: MarkdownChunk[],
  topN: number,
): Promise<{ index: number; score: number }[]> {
  const contents = chunks.map((c) => c.content);
  const ranked =
    chunks.length <= 3 ? null : await rerankDocuments(query, contents, topN);
  const scored = (ranked ?? lexicalOverlapScores(query, contents)).sort(
    (a, b) => b.score - a.score || a.index - b.index,
  );
  const seen = new Set(scored.map((s) => s.index));
  const unscored = contents.flatMap((_, index) =>
    seen.has(index) ? [] : [{ index, score: 0 }],
  );
  return [...scored, ...unscored];
}

/**
 * Chunk scraped Markdown into sections and return the top-K most relevant
 * excerpts for `query`. Reranker is fail-open: when it is unavailable (or
 * there are <=3 chunks) lexical token-overlap scoring is used instead.
 */
export async function extractExcerpts(
  markdown: string,
  query: string,
  opts?: { topN?: number; maxChars?: number },
): Promise<ExtractedExcerpts> {
  const chunks = chunkMarkdown(markdown || '');
  if (chunks.length === 0) {
    return { excerpts: [], markdown: '' };
  }

  const topN = Math.max(1, Math.min(MAX_EXCERPTS, opts?.topN ?? MAX_EXCERPTS));
  // Never return every chunk: excerpts must be a strict subset of the page.
  const cappedTopN = Math.min(topN, Math.max(1, chunks.length - 1));
  const maxChars = Math.max(200, opts?.maxChars ?? MAX_EXCERPT_CONTENT_CHARS);
  const scored = await rankExcerpts(query, chunks, cappedTopN);
  const top = scored
    .slice(0, cappedTopN)
    .sort((a, b) => a.index - b.index);

  const excerpts: Excerpt[] = top.flatMap((s) => {
    const chunk = chunks[s.index];
    if (!chunk) return [];
    return [
      {
        chunkIndex: chunk.chunkIndex,
        headingPath: chunk.headingPath,
        score: Math.round(s.score * 10000) / 10000,
        content: chunk.content.slice(0, maxChars),
      },
    ];
  });

  // Chunk content normally already begins with its section heading; only add a
  // synthetic heading when a long section was split mid-text.
  const joinedMarkdown = excerpts
    .map((e) =>
      /^#{1,6}\s+\S/.test(e.content)
        ? e.content
        : `## ${e.headingPath || 'Excerpt'}\n\n${e.content}`,
    )
    .join('\n\n');

  return { excerpts, markdown: joinedMarkdown };
}
