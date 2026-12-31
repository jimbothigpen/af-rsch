import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';

afterEach(() => {
  vi.restoreAllMocks();
});

const MASK = '********';

const health = { backend: 'x', ok: true, latencyMs: 1 };

// What GET answers: stored passwords are masked, the access key is not.
const stored = (redisBackend: 'sentinel' | 'standalone') => ({
  version: 1,
  locked: false,
  dbBackend: 'postgres',
  postgres: {
    url: '',
    readUrl: '',
    host: 'db.test',
    port: 5432,
    database: 'rsch',
    user: 'rsch',
    password: MASK,
    sslMode: 'require',
    poolMax: 10,
  },
  redis: {
    backend: redisBackend,
    url: 'redis://cache.test:6379/0',
    sentinelHosts: 'a.test:26379',
    sentinelMaster: 'mymaster',
    username: 'rsch',
    password: MASK,
    sentinelUsername: 'watcher',
    sentinelPassword: MASK,
    db: 0,
    tls: false,
    keyPrefix: 'af_rsch:',
  },
  s3: {
    enabled: true,
    endpoint: 'https://s3.test',
    bucket: 'rsch',
    region: 'us-east-1',
    forcePathStyle: true,
    accessKey: 'stored-access-key',
    secretKey: MASK,
  },
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

type Page = {
  control: (label: string) => HTMLInputElement | HTMLSelectElement;
  click: (button: string) => Promise<void>;
  type: (label: string, value: string) => Promise<void>;
  sent: () => [string, { redis: Record<string, unknown> }][];
};

async function onSection(
  redisBackend: 'sentinel' | 'standalone',
  check: (page: Page) => Promise<void>,
) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: 'http://localhost/settings',
  });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const document = dom.window.document;
  const posts: [string, { redis: Record<string, unknown> }][] = [];
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((async (url: string, init: RequestInit = {}) => {
      if (init.method === 'POST') {
        posts.push([url, JSON.parse(init.body as string)]);
      }
      return Response.json({
        config: stored(redisBackend),
        status: { database: health, redis: health, storage: health },
        ok: true,
      });
    }) as never);
  const { createRoot } = await import('react-dom/client');
  const { default: Section } =
    await import('../src/components/Settings/Sections/Infrastructure');
  const root = createRoot(document.getElementById('root')!);
  const control = (text: string): HTMLInputElement | HTMLSelectElement => {
    const label = [...document.querySelectorAll('label')].find(
      (l) => l.textContent === text,
    );
    assert.ok(label, `missing label "${text}"`);
    const found = document.getElementById(label.htmlFor);
    assert.ok(found, `label "${text}" is not tied to a field`);
    return found as HTMLInputElement | HTMLSelectElement;
  };
  try {
    await act(async () => root.render(React.createElement(Section)));
    await settle();
    await check({
      control,
      sent: () => posts,
      async click(name) {
        const button = [...document.querySelectorAll('button')].find(
          (b) => b.textContent === name,
        );
        assert.ok(button, `missing button "${name}"`);
        await act(async () => button.click());
        await settle();
      },
      async type(label, value) {
        const element = control(label);
        await act(async () => {
          const proto = Object.getPrototypeOf(element);
          Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(
            element,
            value,
          );
          const kind = element.tagName === 'SELECT' ? 'change' : 'input';
          element.dispatchEvent(new dom.window.Event(kind, { bubbles: true }));
        });
      },
    });
  } finally {
    await act(async () => root.unmount());
    fetchMock.mockRestore();
    dom.window.close();
  }
}

const HIDDEN = {
  postgres: ['password'],
  redis: ['password', 'sentinelPassword'],
  s3: ['accessKey', 'secretKey'],
} as const;

/** The stored config without the hidden values. */
const withoutHidden = () => {
  const config = stored('sentinel') as { [K in keyof ReturnType<typeof stored>]: K extends 'postgres' | 'redis' | 's3' ? Partial<ReturnType<typeof stored>[K]> : ReturnType<typeof stored>[K] };
  for (const section of Object.keys(HIDDEN) as (keyof typeof HIDDEN)[]) {
    const keys = HIDDEN[section];
    for (const key of keys) delete (config[section] as Record<string, unknown>)[key];
  }
  return config;
};

test('every field is found by its label', async () => {
  await onSection('sentinel', async ({ control }) => {
    for (const label of [
      'Database Backend',
      'Host (HAProxy / Primary VIP)',
      'Port',
      'Database Name',
      'Username',
      'Password',
      'SSL Mode',
      'Redis Backend',
      'Sentinel Hosts (comma-separated host:port)',
      'Sentinel Master Name',
      'Sentinel Username',
      'Sentinel Password',
      'Redis ACL Username',
      'Redis Password',
      'Key Prefix',
      'S3 Storage Enabled',
      'Endpoint URL',
      'Bucket',
      'Access Key',
      'Secret Key',
    ]) {
      control(label);
    }
    for (const label of [
      'Password',
      'Sentinel Password',
      'Redis Password',
      'Access Key',
      'Secret Key',
    ]) {
      assert.equal(control(label).type, 'password', label);
    }
  });
  await onSection('standalone', async ({ control }) => {
    assert.equal(control('Redis URL').value, 'redis://cache.test:6379/0');
  });
});

test('untouched hidden values are not sent on save', async () => {
  await onSection('sentinel', async ({ click, sent }) => {
    await click('Save Infrastructure Settings');
    await click('Save Infrastructure Settings');
    const expected = ['/api/infra-settings', withoutHidden()];
    assert.deepEqual(sent(), [expected, expected]);
  });
});

test('changes are sent under the same names', async () => {
  await onSection('sentinel', async ({ control, type, click, sent }) => {
    await type('Host (HAProxy / Primary VIP)', 'other.test');
    await type('SSL Mode', 'verify-full');
    await type('Redis Password', 'new-redis-password');
    await type('Secret Key', '');
    await act(async () => control('S3 Storage Enabled').click());
    await click('Save Infrastructure Settings');

    const expected = withoutHidden();
    expected.postgres.host = 'other.test';
    expected.postgres.sslMode = 'verify-full';
    expected.redis.password = 'new-redis-password';
    expected.s3.secretKey = '';
    expected.s3.enabled = false;
    assert.deepEqual(sent()[0], ['/api/infra-settings', expected]);

    // The answer masks what was saved, so it is not sent a second time.
    await click('Save Infrastructure Settings');
    const [, resent] = sent();
    assert.ok(resent);
    assert.equal('password' in resent[1].redis, false);
  });
});

test('connection tests leave untouched hidden values out', async () => {
  await onSection('sentinel', async ({ type, click, sent }) => {
    await click('Test PostgreSQL Connection');
    await type('Sentinel Password', 'new-sentinel-password');
    await click('Test Redis Connection');
    await click('Test S3 Bucket');

    const { postgres, redis, s3 } = withoutHidden();
    assert.deepEqual(sent(), [
      ['/api/infra-settings/test', { target: 'postgres', config: postgres }],
      [
        '/api/infra-settings/test',
        {
          target: 'redis',
          config: { ...redis, sentinelPassword: 'new-sentinel-password' },
        },
      ],
      ['/api/infra-settings/test', { target: 's3', config: s3 }],
    ]);
  });
});
