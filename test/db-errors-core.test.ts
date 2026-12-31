import { redactDbError } from '@agent-fabric/core/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as client from '../src/lib/db/client';
import { dbRepo } from '../src/lib/db/repository';
import { logger } from '../src/lib/logger';

vi.mock('../src/lib/db/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/db/client')>()),
  connectDb: vi.fn(),
  getDbBackend: vi.fn(),
  getPgPool: vi.fn(),
  getSqliteInstance: vi.fn(),
}));

const SECRET = 'postgres://admin:pass@db.invalid:5432/rsch';
const dbError = (code: string) =>
  Object.assign(new Error(`failed for ${SECRET}`), { code });

const useBackend = (backend: 'sqlite' | 'postgres') =>
  vi.mocked(client.getDbBackend).mockReturnValue(backend);
const usePool = (query: unknown) =>
  vi.mocked(client.getPgPool).mockReturnValue({ query } as never);
const useSqlite = (prepare: unknown) =>
  vi.mocked(client.getSqliteInstance).mockReturnValue({ prepare } as never);

afterEach(() => vi.restoreAllMocks());

describe('repository database errors go through core', () => {
  it.each([
    ['postgres', 'ECONNREFUSED', 'Database connection failed (ECONNREFUSED)'],
    ['postgres', '28P01', 'Database authentication failed (28P01)'],
    ['sqlite', 'SQLITE_CANTOPEN', 'Database error (SQLITE_CANTOPEN)'],
  ] as const)('%s health check failure %s', async (backend, code, text) => {
    const err = dbError(code);
    const fail = () => {
      throw err;
    };
    useBackend(backend);
    usePool(vi.fn(fail));
    useSqlite(fail);

    const health = await dbRepo.healthCheck();

    expect(health).toEqual({
      backend,
      ok: false,
      latencyMs: expect.any(Number),
      error: text,
    });
    expect(text).toBe(redactDbError(err));
  });

  it('keeps the healthy postgres result', async () => {
    useBackend('postgres');
    usePool(
      vi
        .fn()
        .mockResolvedValueOnce({ rows: [{ version: 'PostgreSQL 17.1' }] })
        .mockResolvedValueOnce({ rows: [{ extversion: '0.8.0' }] }),
    );

    expect(await dbRepo.healthCheck()).toEqual({
      backend: 'postgres',
      ok: true,
      latencyMs: expect.any(Number),
      version: 'PostgreSQL 17.1',
      pgvectorVersion: '0.8.0',
    });
  });

  it('keeps the healthy sqlite result', async () => {
    useBackend('sqlite');
    useSqlite(() => ({ get: () => ({ version: '3.50.0' }) }));

    expect(await dbRepo.healthCheck()).toEqual({
      backend: 'sqlite',
      ok: true,
      latencyMs: expect.any(Number),
      version: 'SQLite 3.50.0',
    });
  });

  it('logs a failed pgvector search with the core text only', async () => {
    useBackend('postgres');
    usePool(vi.fn().mockRejectedValue(dbError('57014')));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const result = await dbRepo.searchUploadChunksPgVector(
      ['file'],
      new Array(2560).fill(0),
      1,
    );

    expect(result).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      'pgvector upload search failed, falling back to in-memory similarity',
      {
        errorKind: 'Error',
        errorCode: '57014',
        error: redactDbError(dbError('57014')),
      },
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('admin:pass');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('db.invalid');
  });
});
