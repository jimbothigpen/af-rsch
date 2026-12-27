import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import { PDFParse } from 'pdf-parse';
import { CanvasFactory } from 'pdf-parse/worker';
import { extractTextWithOcr } from '../models/specialists';
import { getScrapingConfig } from './config';
import { fetchWithUrlValidation } from '../utils/urlSecurity';
import {
  getPdfMaxBytes,
  getTextMaxBytes,
  readBufferCapped,
  readTextCapped,
} from '../utils/httpBody';
import { ScrapeOptions, ScraperProvider, ScrapeResult } from './types';

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

export function formatScrapedContent(
  title: string,
  url: string,
  body: string,
): string {
  const safeTitle = (title || 'No title').trim();
  const safeBody = (body || 'No content available').trim();
  return `# ${safeTitle} - ${url}\n\n${safeBody}`;
}

export function extractLinksFromHtml(html: string, baseUrl: string): string[] {
  try {
    const dom = new JSDOM(html, { url: baseUrl });
    const anchors = Array.from(
      dom.window.document.querySelectorAll('a[href]'),
    );
    const seen = new Set<string>();
    const links: string[] = [];
    for (const a of anchors) {
      const href = a.getAttribute('href');
      if (!href) continue;
      try {
        const resolved = new URL(href, baseUrl);
        if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
          const s = resolved.toString();
          if (!seen.has(s)) {
            seen.add(s);
            links.push(s);
          }
        }
      } catch {
        // ignore invalid href
      }
      if (links.length >= 100) break;
    }
    return links;
  } catch {
    return [];
  }
}

export async function extractPdfFromBuffer(
  buffer: Buffer,
  url: string,
): Promise<{ title: string; text: string }> {
  let text = '';
  try {
    const pdf = new PDFParse({ data: buffer, CanvasFactory });
    const parsed = await pdf.getText();
    text = (parsed.text || '').trim();
  } catch (err) {
    console.warn(
      `PDF text extraction failed for ${url}:`,
      err instanceof Error ? err.message : err,
    );
  }

  if (text.length < 20) {
    const ocr = await extractTextWithOcr(buffer, 'application/pdf');
    if (ocr && ocr.trim().length > text.length) {
      text = ocr.trim();
    }
  }

  const pathname = (() => {
    try {
      return new URL(url).pathname.split('/').pop() || 'PDF Document';
    } catch {
      return 'PDF Document';
    }
  })();

  return {
    title: decodeURIComponent(pathname),
    text: text || 'No extractable text found in PDF.',
  };
}

export class FetchScraper implements ScraperProvider {
  readonly name = 'fetch' as const;

  async scrape(url: string, opts?: ScrapeOptions): Promise<ScrapeResult> {
    const started = Date.now();
    const timeoutMs = opts?.timeoutMs ?? getScrapingConfig().timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetchWithUrlValidation(
        url,
        {
          method: 'GET',
          signal: controller.signal,
          headers: {
            'User-Agent': DEFAULT_USER_AGENT,
            Accept:
              'text/html,application/xhtml+xml,text/markdown,text/plain,application/pdf;q=0.9,*/*;q=0.8',
          },
        },
        { timeoutMs },
      );

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      const canonicalUrl = res.url || url;

      if (
        contentType.includes('application/pdf') ||
        url.toLowerCase().split('?')[0].endsWith('.pdf')
      ) {
        const pdfBuffer = await readBufferCapped(res, getPdfMaxBytes(), 'PDF');
        const { title, text } = await extractPdfFromBuffer(pdfBuffer, canonicalUrl);
        return {
          title,
          markdown: text,
          text,
          content: formatScrapedContent(title, canonicalUrl, text),
          pdfBuffer,
          backend: 'fetch',
          metadata: {
            url,
            canonicalUrl,
            contentType: contentType || 'application/pdf',
            statusCode: res.status,
            latencyMs: Date.now() - started,
          },
        };
      }

      if (
        contentType.includes('text/markdown') ||
        contentType.includes('text/plain') ||
        contentType.includes('application/json')
      ) {
        const { text: readText } = await readTextCapped(
          res,
          getTextMaxBytes(),
          'Scraped text',
        );
        const rawText = readText.trim();
        const title =
          rawText.match(/^#\s+(.+)$/m)?.[1]?.trim() ||
          new URL(canonicalUrl).hostname;
        return {
          title,
          markdown: rawText,
          text: rawText,
          content: formatScrapedContent(title, canonicalUrl, rawText),
          backend: 'fetch',
          metadata: {
            url,
            canonicalUrl,
            contentType,
            statusCode: res.status,
            latencyMs: Date.now() - started,
          },
        };
      }

      const { text: html } = await readTextCapped(
        res,
        getTextMaxBytes(),
        'Scraped HTML',
      );
      const dom = new JSDOM(html, { url: canonicalUrl });
      const docTitle = dom.window.document.title?.trim() || '';
      const parsed = new Readability(dom.window.document).parse();
      const title = parsed?.title?.trim() || docTitle || new URL(canonicalUrl).hostname;
      const text = (parsed?.textContent || dom.window.document.body?.textContent || '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      const links = extractLinksFromHtml(html, canonicalUrl);

      return {
        title,
        markdown: text,
        text,
        content: formatScrapedContent(title, canonicalUrl, text),
        rawHtml: html,
        links,
        backend: 'fetch',
        metadata: {
          url,
          canonicalUrl,
          contentType: contentType || 'text/html',
          statusCode: res.status,
          latencyMs: Date.now() - started,
        },
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
