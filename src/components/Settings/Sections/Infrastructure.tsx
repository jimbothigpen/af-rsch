'use client';

import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Database,
  HardDrive,
  Loader2,
  Lock,
  RefreshCw,
  Server,
  XCircle,
} from 'lucide-react';
import {
  Button,
  FormField,
  Input,
  Select,
  Switch,
} from '@agent-fabric/core/ui';
import { toast } from 'sonner';

type InfraResponse = {
  config: {
    version: number;
    locked: boolean;
    dbBackend: 'sqlite' | 'postgres';
    postgres: {
      url: string;
      readUrl: string;
      host: string;
      port: number;
      database: string;
      user: string;
      password: string;
      sslMode: 'disable' | 'require' | 'verify-ca' | 'verify-full';
      poolMax: number;
    };
    redis: {
      backend: 'memory' | 'standalone' | 'sentinel';
      url: string;
      sentinelHosts: string;
      sentinelMaster: string;
      username: string;
      password: string;
      sentinelUsername: string;
      sentinelPassword: string;
      db: number;
      tls: boolean;
      keyPrefix: string;
    };
    s3: {
      enabled: boolean;
      endpoint: string;
      bucket: string;
      region: string;
      forcePathStyle: boolean;
      accessKey: string;
      secretKey: string;
    };
  };
  status: {
    database: {
      backend: string;
      ok: boolean;
      latencyMs: number;
      version?: string;
      pgvectorVersion?: string | null;
      error?: string;
    };
    redis: {
      backend: string;
      ok: boolean;
      latencyMs: number;
      masterName?: string;
      error?: string;
    };
    storage: {
      backend: string;
      ok: boolean;
      latencyMs: number;
      bucket?: string;
      endpoint?: string;
      error?: string;
    };
  };
};

/** The inputs that hide what they hold. */
const HIDDEN_KEYS = {
  postgres: ['password'],
  redis: ['password', 'sentinelPassword'],
  s3: ['accessKey', 'secretKey'],
} as const;

type Target = keyof typeof HIDDEN_KEYS;

/**
 * One part of the config without its untouched hidden values. The server keeps
 * what it has stored for a value it is not sent.
 */
function changedOnly(
  target: Target,
  part: Record<string, unknown>,
  loaded: Record<string, unknown>,
) {
  const out = { ...part };
  for (const key of HIDDEN_KEYS[target]) {
    if (out[key] === loaded[key]) delete out[key];
  }
  return out;
}

const StatusBadge = ({ ok, label }: { ok: boolean; label: string }) => (
  <span
    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${
      ok
        ? 'bg-af-status-success/15 text-af-status-success dark:text-af-status-success'
        : 'bg-af-status-error/15 text-af-status-error dark:text-af-status-error'
    }`}
  >
    {ok ? (
      <CheckCircle2 className="h-3 w-3" />
    ) : (
      <XCircle className="h-3 w-3" />
    )}
    {label}
  </span>
);

const Infrastructure = () => {
  const [data, setData] = useState<InfraResponse | null>(null);
  // The config as the server last answered it, to tell what was changed.
  const [loaded, setLoaded] = useState<InfraResponse['config'] | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [restartNeeded, setRestartNeeded] = useState(false);

  const loadInfra = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/infra-settings');
      if (!res.ok) throw new Error('Failed to fetch infrastructure status');
      const json: InfraResponse = await res.json();
      setData(json);
      setLoaded(json.config);
    } catch (err) {
      console.error(err);
      toast.error('Failed to load infrastructure settings.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadInfra();
  }, []);

  const handleSave = async () => {
    if (!data || !loaded) return;
    setSaving(true);
    try {
      const res = await fetch('/api/infra-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...data.config,
          postgres: changedOnly(
            'postgres',
            data.config.postgres,
            loaded.postgres,
          ),
          redis: changedOnly('redis', data.config.redis, loaded.redis),
          s3: changedOnly('s3', data.config.s3, loaded.s3),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(
          json.message || 'Failed to save infrastructure settings',
        );
      }
      setData((prev) => (prev ? { ...prev, config: json.config } : prev));
      setLoaded(json.config);
      setRestartNeeded(Boolean(json.restartRequired));
      toast.success(json.message || 'Infrastructure configuration saved.');
    } catch (err) {
      toast.error(
        (err as Error)?.message || 'Failed to save infrastructure configuration.',
      );
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (target: 'postgres' | 'redis' | 's3') => {
    if (!data || !loaded) return;
    setTesting(target);
    try {
      const payload = changedOnly(target, data.config[target], loaded[target]);
      const res = await fetch('/api/infra-settings/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target, config: payload }),
      });
      const json = await res.json();
      if (json.ok) {
        const extra =
          target === 'postgres' && json.extensions?.vector
            ? ` (pgvector ${json.extensions.vector})`
            : '';
        toast.success(
          `${target.toUpperCase()} connection OK in ${json.latencyMs}ms${extra}`,
        );
      } else {
        toast.error(
          `${target.toUpperCase()} connection failed: ${json.error || 'Unknown error'}`,
        );
      }
    } catch (err) {
      toast.error((err as Error)?.message || `Failed to test ${target}`);
    } finally {
      setTesting(null);
    }
  };

  if (loading || !data) {
    return (
      <div className="flex items-center justify-center p-10 text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
        <Loader2 className="h-4 w-4 animate-spin mr-2" />
        Loading infrastructure status...
      </div>
    );
  }

  const locked = data.config.locked;

  return (
    <div className="flex-1 space-y-6 overflow-y-auto px-6 py-6">
      {locked && (
        <div className="flex items-center gap-2 rounded-lg border border-af-status-warning/30 bg-af-status-warning/10 p-3 text-xs text-af-status-warning dark:text-af-status-warning">
          <Lock className="h-4 w-4 shrink-0" />
          <span>
            Bootstrap DB/Redis/S3 fields are read-only because{' '}
            <code>INFRA_CONFIG_LOCKED=true</code>. Live status checks and
            connection tests remain available.
          </span>
        </div>
      )}

      {restartNeeded && (
        <div className="rounded-lg border border-af-accent-500/30 bg-af-accent-500/10 p-3 text-xs text-af-accent-600 dark:text-af-accent-500">
          Bootstrap settings saved. Restart or roll the af-rsch service for
          database/Redis backend changes to take effect.
        </div>
      )}

      {/* Database Card */}
      <section className="rounded-xl border border-light-200 bg-light-primary/80 p-5 space-y-4 dark:border-dark-200 dark:bg-dark-primary/80">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Database className="h-4 w-4 text-af-accent-500" />
            <div>
              <h4 className="text-sm font-medium text-af-dark-primary dark:text-af-light-primary">
                Database Backend
              </h4>
              <p className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
                Default SQLite for single-node installs, or PostgreSQL (Patroni
                + pgvector) for clustered multi-replica deployments.
              </p>
            </div>
          </div>
          <StatusBadge
            ok={data.status.database.ok}
            label={`${data.status.database.backend} (${data.status.database.latencyMs}ms)`}
          />
        </div>

        <FormField label="Database Backend">
          <Select
            value={data.config.dbBackend}
            disabled={locked}
            onChange={(e) =>
              setData({
                ...data,
                config: {
                  ...data.config,
                  dbBackend: e.target.value as 'sqlite' | 'postgres',
                },
              })
            }
            options={[
              { label: 'SQLite (Default Local)', value: 'sqlite' },
              { label: 'PostgreSQL (Patroni / pgvector)', value: 'postgres' },
            ]}
          />
        </FormField>

        {data.config.dbBackend === 'postgres' && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
            <Input
              label="Host (HAProxy / Primary VIP)"
              disabled={locked}
              value={data.config.postgres.host}
              placeholder="postgres.example.com"
              onChange={(e) =>
                setData({
                  ...data,
                  config: {
                    ...data.config,
                    postgres: { ...data.config.postgres, host: e.target.value },
                  },
                })
              }
            />
            <Input
              label="Port"
              disabled={locked}
              type="number"
              value={data.config.postgres.port}
              onChange={(e) =>
                setData({
                  ...data,
                  config: {
                    ...data.config,
                    postgres: {
                      ...data.config.postgres,
                      port: Number(e.target.value) || 5432,
                    },
                  },
                })
              }
            />
            <Input
              label="Database Name"
              disabled={locked}
              value={data.config.postgres.database}
              onChange={(e) =>
                setData({
                  ...data,
                  config: {
                    ...data.config,
                    postgres: {
                      ...data.config.postgres,
                      database: e.target.value,
                    },
                  },
                })
              }
            />
            <Input
              label="Username"
              disabled={locked}
              value={data.config.postgres.user}
              onChange={(e) =>
                setData({
                  ...data,
                  config: {
                    ...data.config,
                    postgres: { ...data.config.postgres, user: e.target.value },
                  },
                })
              }
            />
            <Input
              label="Password"
              disabled={locked}
              type="password"
              autoComplete="off"
              value={data.config.postgres.password}
              onChange={(e) =>
                setData({
                  ...data,
                  config: {
                    ...data.config,
                    postgres: {
                      ...data.config.postgres,
                      password: e.target.value,
                    },
                  },
                })
              }
            />
            <Select
              label="SSL Mode"
              value={data.config.postgres.sslMode}
              disabled={locked}
              onChange={(e) =>
                setData({
                  ...data,
                  config: {
                    ...data.config,
                    postgres: {
                      ...data.config.postgres,
                      sslMode: e.target
                        .value as typeof data.config.postgres.sslMode,
                    },
                  },
                })
              }
              options={[
                { label: 'require', value: 'require' },
                { label: 'disable', value: 'disable' },
                { label: 'verify-ca', value: 'verify-ca' },
                { label: 'verify-full', value: 'verify-full' },
              ]}
            />
            <div className="md:col-span-2 flex justify-end">
              <Button
                variant="secondary"
                size="sm"
                busy={testing === 'postgres'}
                onClick={() => handleTest('postgres')}
              >
                Test PostgreSQL Connection
              </Button>
            </div>
          </div>
        )}
      </section>

      {/* Redis Card */}
      <section className="rounded-xl border border-light-200 bg-light-primary/80 p-5 space-y-4 dark:border-dark-200 dark:bg-dark-primary/80">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Server className="h-4 w-4 text-af-status-error" />
            <div>
              <h4 className="text-sm font-medium text-af-dark-primary dark:text-af-light-primary">
                Redis / Session &amp; Cache Backend
              </h4>
              <p className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
                Optional Redis Sentinel or standalone Redis for multi-replica
                SSE reconnects, OIDC sessions, caching, and rate limits (fails
                open).
              </p>
            </div>
          </div>
          <StatusBadge
            ok={data.status.redis.ok}
            label={`${data.status.redis.backend}${data.status.redis.backend !== 'memory' ? ` (${data.status.redis.latencyMs}ms)` : ''}`}
          />
        </div>

        <FormField label="Redis Backend">
          <Select
            value={data.config.redis.backend}
            disabled={locked}
            onChange={(e) =>
              setData({
                ...data,
                config: {
                  ...data.config,
                  redis: {
                    ...data.config.redis,
                    backend: e.target.value as
                      | 'memory'
                      | 'standalone'
                      | 'sentinel',
                  },
                },
              })
            }
            options={[
              { label: 'In-Memory (Default Single-Node)', value: 'memory' },
              { label: 'Redis Sentinel Cluster', value: 'sentinel' },
              { label: 'Redis Standalone', value: 'standalone' },
            ]}
          />
        </FormField>

        {data.config.redis.backend !== 'memory' && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
            {data.config.redis.backend === 'sentinel' ? (
              <>
                <Input
                  label="Sentinel Hosts (comma-separated host:port)"
                  wrapperClassName="md:col-span-2"
                  disabled={locked}
                  value={data.config.redis.sentinelHosts}
                  placeholder="redis0.example.com:26379,redis1.example.com:26379,redis2.example.com:26379"
                  onChange={(e) =>
                    setData({
                      ...data,
                      config: {
                        ...data.config,
                        redis: {
                          ...data.config.redis,
                          sentinelHosts: e.target.value,
                        },
                      },
                    })
                  }
                />
                <Input
                  label="Sentinel Master Name"
                  disabled={locked}
                  value={data.config.redis.sentinelMaster}
                  placeholder="mymaster"
                  onChange={(e) =>
                    setData({
                      ...data,
                      config: {
                        ...data.config,
                        redis: {
                          ...data.config.redis,
                          sentinelMaster: e.target.value,
                        },
                      },
                    })
                  }
                />
                <Input
                  label="Sentinel Username"
                  disabled={locked}
                  value={data.config.redis.sentinelUsername}
                  placeholder="sentinel-user"
                  onChange={(e) =>
                    setData({
                      ...data,
                      config: {
                        ...data.config,
                        redis: {
                          ...data.config.redis,
                          sentinelUsername: e.target.value,
                        },
                      },
                    })
                  }
                />
                <Input
                  label="Sentinel Password"
                  disabled={locked}
                  type="password"
                  autoComplete="off"
                  value={data.config.redis.sentinelPassword}
                  onChange={(e) =>
                    setData({
                      ...data,
                      config: {
                        ...data.config,
                        redis: {
                          ...data.config.redis,
                          sentinelPassword: e.target.value,
                        },
                      },
                    })
                  }
                />
              </>
            ) : (
              <Input
                label="Redis URL"
                wrapperClassName="md:col-span-2"
                disabled={locked}
                value={data.config.redis.url}
                placeholder="redis://localhost:6379/0"
                onChange={(e) =>
                  setData({
                    ...data,
                    config: {
                      ...data.config,
                      redis: { ...data.config.redis, url: e.target.value },
                    },
                  })
                }
              />
            )}

            <Input
              label="Redis ACL Username"
              disabled={locked}
              value={data.config.redis.username}
              placeholder="af-rsch"
              onChange={(e) =>
                setData({
                  ...data,
                  config: {
                    ...data.config,
                    redis: { ...data.config.redis, username: e.target.value },
                  },
                })
              }
            />
            <Input
              label="Redis Password"
              disabled={locked}
              type="password"
              autoComplete="off"
              value={data.config.redis.password}
              onChange={(e) =>
                setData({
                  ...data,
                  config: {
                    ...data.config,
                    redis: { ...data.config.redis, password: e.target.value },
                  },
                })
              }
            />
            <Input
              label="Key Prefix"
              disabled={locked}
              value={data.config.redis.keyPrefix}
              placeholder="af_rsch:"
              onChange={(e) =>
                setData({
                  ...data,
                  config: {
                    ...data.config,
                    redis: { ...data.config.redis, keyPrefix: e.target.value },
                  },
                })
              }
            />
            <div className="md:col-span-2 flex justify-end">
              <Button
                variant="secondary"
                size="sm"
                busy={testing === 'redis'}
                onClick={() => handleTest('redis')}
              >
                Test Redis Connection
              </Button>
            </div>
          </div>
        )}
      </section>

      {/* S3 / Ceph RGW Card */}
      <section className="rounded-xl border border-light-200 bg-light-primary/80 p-5 space-y-4 dark:border-dark-200 dark:bg-dark-primary/80">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <HardDrive className="h-4 w-4 text-af-status-warning" />
            <div>
              <h4 className="text-sm font-medium text-af-dark-primary dark:text-af-light-primary">
                S3 / Ceph RGW Object Storage
              </h4>
              <p className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
                Optional S3-compatible bucket for raw uploaded files and
                archived research snapshots (fails open on archival errors).
              </p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <StatusBadge
              ok={data.status.storage.ok}
              label={`${data.status.storage.backend}`}
            />
            <Switch
              label="S3 Storage Enabled"
              checked={data.config.s3.enabled}
              disabled={locked}
              onCheckedChange={(enabled) =>
                setData({
                  ...data,
                  config: {
                    ...data.config,
                    s3: { ...data.config.s3, enabled },
                  },
                })
              }
            />
          </div>
        </div>

        {data.config.s3.enabled && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
            <Input
              label="Endpoint URL"
              disabled={locked}
              value={data.config.s3.endpoint}
              placeholder="https://s3.example.com"
              onChange={(e) =>
                setData({
                  ...data,
                  config: {
                    ...data.config,
                    s3: { ...data.config.s3, endpoint: e.target.value },
                  },
                })
              }
            />
            <Input
              label="Bucket"
              disabled={locked}
              value={data.config.s3.bucket}
              placeholder="af-rsch"
              onChange={(e) =>
                setData({
                  ...data,
                  config: {
                    ...data.config,
                    s3: { ...data.config.s3, bucket: e.target.value },
                  },
                })
              }
            />
            <Input
              label="Access Key"
              disabled={locked}
              type="password"
              autoComplete="off"
              value={data.config.s3.accessKey}
              onChange={(e) =>
                setData({
                  ...data,
                  config: {
                    ...data.config,
                    s3: { ...data.config.s3, accessKey: e.target.value },
                  },
                })
              }
            />
            <Input
              label="Secret Key"
              disabled={locked}
              type="password"
              autoComplete="off"
              value={data.config.s3.secretKey}
              onChange={(e) =>
                setData({
                  ...data,
                  config: {
                    ...data.config,
                    s3: { ...data.config.s3, secretKey: e.target.value },
                  },
                })
              }
            />
            <div className="md:col-span-2 flex justify-end">
              <Button
                variant="secondary"
                size="sm"
                busy={testing === 's3'}
                onClick={() => handleTest('s3')}
              >
                Test S3 Bucket
              </Button>
            </div>
          </div>
        )}
      </section>

      <div className="flex items-center justify-between pt-2">
        <Button variant="secondary" size="sm" onClick={loadInfra}>
          <RefreshCw className="h-3.5 w-3.5" />
          Refresh Status
        </Button>

        {!locked && (
          <Button size="sm" busy={saving} onClick={handleSave}>
            Save Infrastructure Settings
          </Button>
        )}
      </div>
    </div>
  );
};

export default Infrastructure;
