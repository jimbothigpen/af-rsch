import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, test } from 'vitest';
import { NextRequest } from 'next/server';
import { BriefFileSchema } from '@agent-fabric/core/agent';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-run-files-'));
Object.assign(process.env, {
  DATA_DIR: dir,
  DB_BACKEND: 'sqlite',
  REDIS_ENABLED: 'false',
  S3_ENABLED: 'false',
});

type Role = 'user' | 'admin';
const tokens: Record<string, string> = {};

beforeAll(async () => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  await runMigrations();
  const people: [string, string, Role, string][] = [
    ['owner', 'user-owner', 'user', 'tenant-a'],
    ['other', 'user-other', 'user', 'tenant-a'],
    ['admin', 'user-admin', 'admin', 'tenant-a'],
    ['foreign', 'user-owner', 'admin', 'tenant-b'],
  ];
  for (const [name, userId, role, tenantId] of people) {
    const { token } = await createApiKey(
      { name, scopes: ['rsch:search:read'], rateLimitRpm: 1000 },
      { userId, role, tenantId, groups: [], oidcEnabled: true },
    );
    tokens[name] = token;
  }
});

afterAll(async () => {
  const { closeDbConnections } = await import('../src/lib/db/client');
  await closeDbConnections();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function download(who: string | null, jobId: string): Promise<Response> {
  const { GET } = await import('../src/app/api/jobs/[id]/run-files/brief.json/route');
  return GET(
    new NextRequest(`http://localhost:3000/api/jobs/${jobId}/run-files/brief.json`, {
      headers: who ? { authorization: `Bearer ${tokens[who]}` } : {},
    }),
    { params: Promise.resolve({ id: jobId }) },
  );
}

const SECRETS = [
  'sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456', // af-verify-scrub-ignore: synthetic redaction fixture
  'abcdefghij1234567890abcd',
  'hunter2pw',
  'deadbeefdeadbeef12345678',
];

async function startJob(): Promise<string> {
  const { startAsyncResearchJob, waitForResearchJobTerminal } = await import(
    '../src/lib/agents/deep/jobRunner'
  );
  const { jobId } = await startAsyncResearchJob({
    query: `compare heat pumps, key ${SECRETS[0]}`,
    systemInstructions: `Send Bearer ${SECRETS[1]} to https://bob:${SECRETS[2]}@example.com/docs?X-Amz-Signature=${SECRETS[3]}&page=2`,
    ragActor: {
      userId: 'user-owner',
      tenantId: 'tenant-a',
      role: 'user',
      groups: [],
      oidcEnabled: true,
    },
  });
  // No model provider is configured, so the run ends as failed.
  const end = await waitForResearchJobTerminal(jobId, 30_000);
  assert.equal(end?.status, 'failed');
  return jobId;
}

test('the owner downloads the brief and run record in core run-file format', async () => {
  const jobId = await startJob();
  const res = await download('owner', jobId);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition') ?? '', /attachment; filename="brief\.json"/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const text = await res.text();
  const file = BriefFileSchema.parse(JSON.parse(text)) as unknown as {
    brief: string;
    run: { jobId: string; status: string; effort: string; completedAt: string | null };
  };
  assert.match(file.brief, /compare heat pumps/);
  assert.match(file.brief, /page=2/);
  assert.equal(file.run.jobId, jobId);
  assert.equal(file.run.status, 'failed');
  assert.equal(file.run.effort, 'deep');
  assert.ok(file.run.completedAt);
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `record holds ${secret}`);
  for (const token of Object.values(tokens)) assert.ok(!text.includes(token));
});

test('no other user, admin or tenant can download the run files', async () => {
  const jobId = await startJob();
  assert.equal((await download('other', jobId)).status, 403);
  assert.equal((await download('admin', jobId)).status, 403);
  assert.equal((await download('foreign', jobId)).status, 403);
  assert.equal((await download(null, jobId)).status, 401);
  assert.equal((await download('owner', 'job_missing')).status, 404);
});

test('the run file is a database artifact that agent notes and job details cannot reach', async () => {
  const jobId = await startJob();
  const { JobScratchpad } = await import('../src/lib/agents/deep/scratchpad');
  await new JobScratchpad(jobId).writeNote('brief.json', 'overwritten', 'subagent');
  assert.equal(await new JobScratchpad(jobId).readNote('brief.json').then((n) => n?.content), 'overwritten');

  const res = await download('owner', jobId);
  assert.equal(res.status, 200);
  assert.match(((await res.json()) as { brief: string }).brief, /compare heat pumps/);

  const { dbRepo } = await import('../src/lib/db/repository');
  const stored = (await dbRepo.listResearchJobArtifacts(jobId)).filter((a) => a.kind === 'run_file');
  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.s3Key, null);

  const { GET } = await import('../src/app/api/jobs/[id]/route');
  Object.assign(process.env, { AUTH_MODE: 'open-dev', HOSTNAME: '127.0.0.1' });
  const { dbRepo: repo } = await import('../src/lib/db/repository');
  // Open dev signs in as an admin of the default tenant.
  await repo.createResearchJob({
    id: 'job_detail',
    createdBy: 'user-owner',
    status: 'planning',
    effort: 'deep',
    query: 'detail listing',
    configJson: {},
    sourceRegistryJson: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  try {
    const detail = await GET(new NextRequest('http://localhost:3000/api/jobs/job_detail'), {
      params: Promise.resolve({ id: 'job_detail' }),
    });
    assert.equal(detail.status, 200);
    const body = (await detail.json()) as { artifacts: unknown[] };
    assert.deepEqual(body.artifacts, []);
  } finally {
    delete process.env.AUTH_MODE;
    delete process.env.HOSTNAME;
  }

  const onDisk = fs.readdirSync(dir, { recursive: true }).map(String);
  assert.ok(!onDisk.some((f) => f.endsWith('brief.json')), onDisk.join(', '));
});

test('in open dev the operator downloads a job that has no owner', async () => {
  const { dbRepo } = await import('../src/lib/db/repository');
  await dbRepo.createResearchJob({
    id: 'job_ownerless',
    createdBy: '',
    status: 'planning',
    effort: 'deep',
    query: 'ownerless',
    configJson: {},
    sourceRegistryJson: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  assert.equal((await download('other', 'job_ownerless')).status, 403);
  Object.assign(process.env, { AUTH_MODE: 'open-dev', HOSTNAME: '127.0.0.1' });
  try {
    assert.equal((await download(null, 'job_ownerless')).status, 200);
  } finally {
    delete process.env.AUTH_MODE;
    delete process.env.HOSTNAME;
  }
});
