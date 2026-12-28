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

const Infrastructure = (_props: { fields?: any; values?: any }) => {
  const [data, setData] = useState<InfraResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [restartNeeded, setRestartNeeded] = useState(false);

  const loadInfra = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/admin/infra');
      if (!res.ok) throw new Error('Failed to fetch infrastructure status');
      const json: InfraResponse = await res.json();
      setData(json);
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
    if (!data) return;
    setSaving(true);
    try {
      const res = await fetch('/api/admin/infra', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data.config),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(
          json.message || 'Failed to save infrastructure settings',
        );
      }
      setData((prev) => (prev ? { ...prev, config: json.config } : prev));
      setRestartNeeded(Boolean(json.restartRequired));
      toast.success(json.message || 'Infrastructure configuration saved.');
    } catch (err: any) {
      toast.error(
        err?.message || 'Failed to save infrastructure configuration.',
      );
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (target: 'postgres' | 'redis' | 's3') => {
    if (!data) return;
    setTesting(target);
    try {
      const payload =
        target === 'postgres'
          ? data.config.postgres
          : target === 'redis'
            ? data.config.redis
            : data.config.s3;
      const res = await fetch('/api/admin/infra/test', {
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
    } catch (err: any) {
      toast.error(err?.message || `Failed to test ${target}`);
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

        <FormField label="Database Backend" htmlFor="infrastructure-dbBackend">
          <Select
            id="infrastructure-dbBackend"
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
            <div>
              <Input
                id="infrastructure-postgres-host"
                label="Host (HAProxy / Primary VIP)"
                disabled={locked}
                value={data.config.postgres.host}
                placeholder="postgres.example.com"
                onChange={(e) =>
                  setData({
                    ...data,
                    config: {
                      ...data.config,
                      postgres: {
                        ...data.config.postgres,
                        host: e.target.value,
                      },
                    },
                  })
                }
              />
            </div>
            <div>
              <Input
                id="infrastructure-postgres-port"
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
            </div>
            <div>
              <Input
                id="infrastructure-postgres-database"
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
            </div>
            <div>
              <Input
                id="infrastructure-postgres-user"
                label="Username"
                disabled={locked}
                value={data.config.postgres.user}
                onChange={(e) =>
                  setData({
                    ...data,
                    config: {
                      ...data.config,
                      postgres: {
                        ...data.config.postgres,
                        user: e.target.value,
                      },
                    },
                  })
                }
              />
            </div>
            <div>
              <Input
                id="infrastructure-postgres-password"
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
            </div>
            <div>
              <Select
                id="infrastructure-postgres-sslMode"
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
                        sslMode: e.target.value as any,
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
            </div>
            <div className="md:col-span-2 flex justify-end">
              <Button
                type="button"
                disabled={testing === 'postgres'}
                onClick={() => handleTest('postgres')}
                variant="secondary"
                size="sm"
              >
                {testing === 'postgres' && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                )}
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

        <FormField label="Redis Backend" htmlFor="infrastructure-redis-backend">
          <Select
            id="infrastructure-redis-backend"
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
                <div className="md:col-span-2">
                  <Input
                    id="infrastructure-redis-sentinelHosts"
                    label="Sentinel Hosts (comma-separated host:port)"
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
                </div>
                <div>
                  <Input
                    id="infrastructure-redis-sentinelMaster"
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
                </div>
                <div>
                  <Input
                    id="infrastructure-redis-sentinelUsername"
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
                </div>
                <div>
                  <Input
                    id="infrastructure-redis-sentinelPassword"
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
                </div>
              </>
            ) : (
              <div className="md:col-span-2">
                <Input
                  id="infrastructure-redis-url"
                  label="Redis URL"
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
              </div>
            )}

            <div>
              <Input
                id="infrastructure-redis-username"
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
            </div>
            <div>
              <Input
                id="infrastructure-redis-password"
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
            </div>
            <div>
              <Input
                id="infrastructure-redis-keyPrefix"
                label="Key Prefix"
                disabled={locked}
                value={data.config.redis.keyPrefix}
                placeholder="af_rsch:"
                onChange={(e) =>
                  setData({
                    ...data,
                    config: {
                      ...data.config,
                      redis: {
                        ...data.config.redis,
                        keyPrefix: e.target.value,
                      },
                    },
                  })
                }
              />
            </div>
            <div className="md:col-span-2 flex justify-end">
              <Button
                type="button"
                disabled={testing === 'redis'}
                onClick={() => handleTest('redis')}
                variant="secondary"
                size="sm"
              >
                {testing === 'redis' && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                )}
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
            <FormField label="Enable S3" htmlFor="infrastructure-s3-enabled">
              <Switch
                id="infrastructure-s3-enabled"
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
            </FormField>
          </div>
        </div>

        {data.config.s3.enabled && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
            <div>
              <Input
                id="infrastructure-s3-endpoint"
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
            </div>
            <div>
              <Input
                id="infrastructure-s3-bucket"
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
            </div>
            <div>
              <Input
                id="infrastructure-s3-accessKey"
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
            </div>
            <div>
              <Input
                id="infrastructure-s3-secretKey"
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
            </div>
            <div className="md:col-span-2 flex justify-end">
              <Button
                type="button"
                disabled={testing === 's3'}
                onClick={() => handleTest('s3')}
                variant="secondary"
                size="sm"
              >
                {testing === 's3' && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                )}
                Test S3 Bucket
              </Button>
            </div>
          </div>
        )}
      </section>

      <div className="flex items-center justify-between pt-2">
        <Button type="button" onClick={loadInfra} variant="secondary" size="sm">
          <RefreshCw className="h-3.5 w-3.5" />
          Refresh Status
        </Button>

        {!locked && (
          <Button
            type="button"
            disabled={saving}
            onClick={handleSave}
            size="sm"
          >
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Save Infrastructure Settings
          </Button>
        )}
      </div>
    </div>
  );
};

export default Infrastructure;
