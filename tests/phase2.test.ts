import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  generatePkcePair,
  verifyJwtWithJwks,
  extractGroupsClaim,
} from '../src/lib/auth/oidc';
import {
  isGroupAllowed,
  resolveRoleFromGroups,
} from '../src/lib/auth/config';
import { getBootstrapConfig } from '../src/lib/config/bootstrap';
import { closeDbConnections } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import { dbRepo } from '../src/lib/db/repository';

function signRs256Jwt(
  payload: Record<string, unknown>,
  privateKey: crypto.KeyObject,
  kid: string,
): string {
  const header = Buffer.from(
    JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }),
  ).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto
    .sign('RSA-SHA256', Buffer.from(`${header}.${body}`, 'utf8'), privateKey)
    .toString('base64url');
  return `${header}.${body}.${sig}`;
}

test('PKCE S256 pair generates matching verifier and challenge', () => {
  const { codeVerifier, codeChallenge } = generatePkcePair();
  assert.ok(codeVerifier.length >= 40);
  const expected = crypto
    .createHash('sha256')
    .update(codeVerifier)
    .digest('base64url');
  assert.equal(codeChallenge, expected);
});

test('verifyJwtWithJwks validates RS256 ID token and rejects tampered/expired/wrong claims', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const jwk: any = {
    ...(publicKey.export({ format: 'jwk' }) as Record<string, any>),
    kid: 'test-key-1',
    use: 'sig',
    alg: 'RS256',
  };

  const now = Math.floor(Date.now() / 1000);
  const validToken = signRs256Jwt(
    {
      sub: 'user-123',
      iss: 'https://auth.example.com',
      aud: 'af-rsch',
      exp: now + 600,
      nonce: 'nonce-abc',
      preferred_username: 'alice',
      groups: ['admins'],
    },
    privateKey,
    'test-key-1',
  );

  const claims = verifyJwtWithJwks(validToken, [jwk], {
    issuer: 'https://auth.example.com',
    clientId: 'af-rsch',
    nonce: 'nonce-abc',
    nowSeconds: now,
  });
  assert.equal(claims.sub, 'user-123');
  assert.deepEqual(extractGroupsClaim(claims, {}, 'groups'), ['admins']);

  // Expired token rejected
  const expiredToken = signRs256Jwt(
    {
      sub: 'user-123',
      iss: 'https://auth.example.com',
      aud: 'af-rsch',
      exp: now - 300,
      nonce: 'nonce-abc',
    },
    privateKey,
    'test-key-1',
  );
  assert.throws(
    () =>
      verifyJwtWithJwks(expiredToken, [jwk], {
        issuer: 'https://auth.example.com',
        clientId: 'af-rsch',
        nonce: 'nonce-abc',
        nowSeconds: now,
      }),
    /expired/i,
  );

  // Wrong nonce rejected
  assert.throws(
    () =>
      verifyJwtWithJwks(validToken, [jwk], {
        issuer: 'https://auth.example.com',
        clientId: 'af-rsch',
        nonce: 'wrong-nonce',
        nowSeconds: now,
      }),
    /nonce/i,
  );

  // Wrong audience rejected
  assert.throws(
    () =>
      verifyJwtWithJwks(validToken, [jwk], {
        issuer: 'https://auth.example.com',
        clientId: 'other-client',
        nonce: 'nonce-abc',
        nowSeconds: now,
      }),
    /audience/i,
  );
});

test('RBAC role mapping and allowed group filtering work accurately', () => {
  assert.equal(resolveRoleFromGroups(['admins', 'users'], 'admins:admin'), 'admin');
  assert.equal(resolveRoleFromGroups(['users'], 'admins:admin', false), 'user');
  assert.equal(resolveRoleFromGroups(['users'], 'admins:admin', true), 'admin');

  assert.equal(isGroupAllowed(['users'], ''), true);
  assert.equal(isGroupAllowed(['users'], 'admins,users'), true);
  assert.equal(isGroupAllowed(['guests'], 'admins,users'), false);
});

test('dbRepo isolates chats and sessions per OIDC user', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-auth-db-test-'));
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();

  try {
    await runMigrations();

    const alice = await dbRepo.upsertOidcUser({
      oidcSub: 'sub-alice',
      issuer: 'https://auth.example.com',
      username: 'alice',
      email: 'alice@example.com',
      name: 'Alice',
      groups: ['admins'],
      role: 'admin',
    });
    const bob = await dbRepo.upsertOidcUser({
      oidcSub: 'sub-bob',
      issuer: 'https://auth.example.com',
      username: 'bob',
      email: 'bob@example.com',
      name: 'Bob',
      groups: ['users'],
      role: 'user',
    });

    assert.equal(alice.role, 'admin');
    assert.equal(bob.role, 'user');
    assert.equal(await dbRepo.countUsers(), 2);

    await dbRepo.ensureChatExists({
      id: 'alice-chat',
      userId: alice.id,
      title: 'Alice private chat',
      createdAt: '2026-12-01T10:00:00.000Z',
      sources: ['web'],
      files: [],
    });
    await dbRepo.ensureChatExists({
      id: 'bob-chat',
      userId: bob.id,
      title: 'Bob private chat',
      createdAt: '2026-12-01T10:05:00.000Z',
      sources: ['web'],
      files: [],
    });

    const aliceChats = await dbRepo.listChats(alice.id);
    const bobChats = await dbRepo.listChats(bob.id);
    assert.equal(aliceChats.length, 1);
    assert.equal(aliceChats[0].id, 'alice-chat');
    assert.equal(bobChats.length, 1);
    assert.equal(bobChats[0].id, 'bob-chat');

    // Cross-user lookup & delete must fail
    assert.equal(await dbRepo.findChatById('bob-chat', alice.id), null);
    assert.equal(await dbRepo.deleteChatWithMessages('bob-chat', alice.id), false);

    // User preferences persist cleanly
    const updatedAlice = await dbRepo.updateUserSettings(alice.id, {
      preferences: { theme: 'dark' },
      personalization: { systemInstructions: 'Be concise.' },
    });
    assert.equal(updatedAlice?.preferences.theme, 'dark');
    assert.equal(updatedAlice?.personalization.systemInstructions, 'Be concise.');

    // Sessions round-trip
    await dbRepo.createUserSession({
      id: 'sess-hash-1',
      userId: alice.id,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      createdAt: new Date().toISOString(),
    });
    const sess = await dbRepo.getUserSession('sess-hash-1');
    assert.equal(sess?.userId, alice.id);
    await dbRepo.deleteUserSession('sess-hash-1');
    assert.equal(await dbRepo.getUserSession('sess-hash-1'), null);
  } finally {
    await closeDbConnections();
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    delete process.env.DB_BACKEND;
    getBootstrapConfig(true);
    resetMigrationsState();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
