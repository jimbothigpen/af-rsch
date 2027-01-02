import crypto from 'crypto';
import dbRepo from '@/lib/db/repository';
import { errorFields, logger } from '@/lib/logger';
import { getBlobStorage } from '@/lib/storage';
import { BRIEF_FILE } from './runFiles';
import type { ScratchpadEntry } from './types';

const INLINE_MAX_BYTES = 64 * 1024; // 64KB inline in Postgres/SQLite; overflow to Ceph S3 / blob store

/**
 * Per-job virtual workspace ("scratchpad") allowing subagents and the Lead Orchestrator
 * to share distilled notes without stuffing raw scraped HTML into LLM context windows.
 */
export class JobScratchpad {
  private readonly entries = new Map<string, ScratchpadEntry>();
  private readonly persistToDb: boolean;

  constructor(
    private readonly jobId: string,
    opts?: { persistToDb?: boolean },
  ) {
    this.persistToDb = opts?.persistToDb ?? true;
  }

  private sanitizeKey(key: string): string {
    const clean = key
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'note';
    // The job's own run file holds this key; a note of that name is kept apart.
    return clean === BRIEF_FILE ? `note-${clean}` : clean;
  }

  async writeNote(
    rawKey: string,
    content: string,
    createdBy: string,
    kind: ScratchpadEntry['kind'] = 'note',
  ): Promise<ScratchpadEntry> {
    const key = this.sanitizeKey(rawKey);
    const createdAt = new Date().toISOString();
    const byteLen = Buffer.byteLength(content, 'utf8');
    let s3Key: string | null = null;
    let storedText: string | null = content;

    if (this.persistToDb && byteLen > INLINE_MAX_BYTES) {
      try {
        const storage = getBlobStorage();
        s3Key = `research-jobs/${this.jobId}/${key}.txt`;
        await storage.putObject(
          s3Key,
          Buffer.from(content, 'utf8'),
          'text/plain; charset=utf-8',
        );
        storedText = content.slice(0, 4096) + '\n...[truncated; full payload in blob storage]';
      } catch (err) {
        logger.warn('job scratchpad blob overflow failed; keeping inline', {
          jobId: this.jobId,
          key,
          ...errorFields(err),
        });
        s3Key = null;
        storedText = content.slice(0, INLINE_MAX_BYTES);
      }
    }

    const entry: ScratchpadEntry = {
      key,
      kind,
      content,
      createdBy,
      createdAt,
      s3Key,
    };
    this.entries.set(key, entry);

    if (this.persistToDb) {
      const artifactId = crypto
        .createHash('sha1')
        .update(`${this.jobId}:${key}`)
        .digest('hex')
        .slice(0, 24);
      await dbRepo
        .putResearchJobArtifact({
          id: artifactId,
          jobId: this.jobId,
          key,
          kind,
          contentText: storedText,
          s3Key,
          createdBy,
          createdAt,
        })
        .catch((err) => {
          logger.warn('job scratchpad DB persist failed', {
            jobId: this.jobId,
            key,
            ...errorFields(err),
          });
        });
    }

    return entry;
  }

  async appendFinding(
    rawKey: string,
    finding: string,
    createdBy: string,
  ): Promise<ScratchpadEntry> {
    const key = this.sanitizeKey(rawKey);
    const existing = this.entries.get(key);
    const nextContent = existing
      ? `${existing.content}\n\n---\n${finding}`
      : finding;
    return this.writeNote(key, nextContent, createdBy, existing?.kind || 'note');
  }

  async readNote(rawKey: string): Promise<ScratchpadEntry | null> {
    const key = this.sanitizeKey(rawKey);
    const cached = this.entries.get(key);
    if (cached) return cached;

    if (!this.persistToDb) return null;
    try {
      const rows = await dbRepo.listResearchJobArtifacts(this.jobId);
      const row = rows.find((r) => r.key === key);
      if (!row) return null;
      let content = row.contentText || '';
      if (row.s3Key) {
        const blob = await getBlobStorage().getObject(row.s3Key);
        if (blob) {
          content = blob.toString('utf8');
        }
      }
      const hydrated: ScratchpadEntry = {
        key: row.key,
        kind: (row.kind as ScratchpadEntry['kind']) || 'note',
        content,
        createdBy: row.createdBy,
        createdAt: row.createdAt,
        s3Key: row.s3Key,
      };
      this.entries.set(key, hydrated);
      return hydrated;
    } catch {
      return null;
    }
  }

  listNotes(): {
    key: string;
    kind: string;
    createdBy: string;
    chars: number;
    preview: string;
  }[] {
    return Array.from(this.entries.values()).map((e) => ({
      key: e.key,
      kind: e.kind,
      createdBy: e.createdBy,
      chars: e.content.length,
      preview: e.content.replace(/\s+/g, ' ').slice(0, 180),
    }));
  }

  getAll(): ScratchpadEntry[] {
    return Array.from(this.entries.values());
  }
}
