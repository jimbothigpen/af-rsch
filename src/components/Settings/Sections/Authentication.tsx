'use client';

import { useEffect, useState } from 'react';
import { Loader2, Shield } from 'lucide-react';
import { Switch } from '@headlessui/react';
import { toast } from 'sonner';

type OidcForm = {
  enabled: boolean;
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  groupsClaim: string;
  usernameClaim: string;
  roleMapping: string;
  allowedGroups: string;
  publicUrl: string;
  sessionTtlSeconds: number;
};

const inputCls =
  'w-full rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary px-3 py-2 !text-xs text-af-dark-primary/80 dark:text-af-light-primary/80 placeholder:text-af-dark-primary/40 dark:placeholder:text-af-light-primary/40 focus-visible:outline-none focus-visible:border-light-300 dark:focus-visible:border-dark-300 disabled:cursor-not-allowed disabled:opacity-60';

const Authentication = (_props: { fields?: any; values?: any }) => {
  const [oidc, setOidc] = useState<OidcForm | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    fetch('/api/admin/auth')
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error('Forbidden'))))
      .then((data) => setOidc(data.oidc))
      .catch(() => toast.error('Failed to load OIDC settings.'))
      .finally(() => setLoading(false));
  }, []);

  const handleSave = async () => {
    if (!oidc) return;
    setSaving(true);
    try {
      const res = await fetch('/api/admin/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(oidc),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Save failed');
      setOidc(json.oidc);
      toast.success('OIDC authentication settings saved.');
    } catch (err: any) {
      toast.error(err?.message || 'Failed to save OIDC settings.');
    } finally {
      setSaving(false);
    }
  };

  const handleTestDiscovery = async () => {
    if (!oidc?.issuer) {
      toast.error('Enter an OIDC Issuer URL first.');
      return;
    }
    setTesting(true);
    try {
      const res = await fetch('/api/admin/auth/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ issuer: oidc.issuer }),
      });
      const json = await res.json();
      if (json.ok) {
        toast.success(`OIDC discovery OK (${json.latencyMs}ms): ${json.issuer}`);
      } else {
        toast.error(`OIDC discovery failed: ${json.error}`);
      }
    } catch (err: any) {
      toast.error(err?.message || 'Discovery test failed.');
    } finally {
      setTesting(false);
    }
  };

  if (loading || !oidc) {
    return (
      <div className="flex items-center justify-center p-10 text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
        <Loader2 className="h-4 w-4 animate-spin mr-2" />
        Loading authentication settings...
      </div>
    );
  }

  return (
    <div className="flex-1 space-y-6 overflow-y-auto px-6 py-6">
      <section className="rounded-xl border border-light-200 bg-light-primary/80 p-5 space-y-4 dark:border-dark-200 dark:bg-dark-primary/80">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-af-accent-500" />
            <div>
              <h4 className="text-sm font-medium text-af-dark-primary dark:text-af-light-primary">
                OpenID Connect (OIDC) Multi-User Auth
              </h4>
              <p className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
                Enable multi-user SSO via any OIDC identity provider with
                per-user chat/upload isolation and group-based admin RBAC.
              </p>
            </div>
          </div>
          <Switch
            checked={oidc.enabled}
            onChange={(enabled) => setOidc({ ...oidc, enabled })}
            className="group relative flex h-6 w-12 shrink-0 cursor-pointer rounded-full bg-light-200 dark:bg-af-light-primary/10 p-1 transition-colors data-[checked]:bg-af-accent-500"
          >
            <span className="pointer-events-none inline-block size-4 translate-x-0 rounded-full bg-af-light-primary shadow-lg transition group-data-[checked]:translate-x-6" />
          </Switch>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
          <div className="md:col-span-2">
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              OIDC Issuer URL
            </label>
            <input
              className={inputCls}
              value={oidc.issuer}
              placeholder="https://auth.example.com"
              onChange={(e) => setOidc({ ...oidc, issuer: e.target.value })}
            />
          </div>
          <div>
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Client ID
            </label>
            <input
              className={inputCls}
              value={oidc.clientId}
              placeholder="af-rsch"
              onChange={(e) => setOidc({ ...oidc, clientId: e.target.value })}
            />
          </div>
          <div>
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Client Secret
            </label>
            <input
              className={inputCls}
              type="password"
              autoComplete="off"
              value={oidc.clientSecret}
              onChange={(e) =>
                setOidc({ ...oidc, clientSecret: e.target.value })
              }
            />
          </div>
          <div>
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Public App URL (Callback Base)
            </label>
            <input
              className={inputCls}
              value={oidc.publicUrl}
              placeholder="https://search.example.com"
              onChange={(e) => setOidc({ ...oidc, publicUrl: e.target.value })}
            />
          </div>
          <div>
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Scopes
            </label>
            <input
              className={inputCls}
              value={oidc.scopes}
              placeholder="openid profile groups email offline_access"
              onChange={(e) => setOidc({ ...oidc, scopes: e.target.value })}
            />
          </div>
          <div>
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Groups Claim
            </label>
            <input
              className={inputCls}
              value={oidc.groupsClaim}
              placeholder="groups"
              onChange={(e) =>
                setOidc({ ...oidc, groupsClaim: e.target.value })
              }
            />
          </div>
          <div>
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Role Mapping (group:role, comma-separated)
            </label>
            <input
              className={inputCls}
              value={oidc.roleMapping}
              placeholder="admins:admin"
              onChange={(e) =>
                setOidc({ ...oidc, roleMapping: e.target.value })
              }
            />
          </div>
          <div className="md:col-span-2">
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Allowed Groups (optional, comma-separated; empty = any
              authenticated user)
            </label>
            <input
              className={inputCls}
              value={oidc.allowedGroups}
              placeholder="users,admins"
              onChange={(e) =>
                setOidc({ ...oidc, allowedGroups: e.target.value })
              }
            />
          </div>
        </div>

        <div className="flex items-center justify-between pt-2">
          <button
            type="button"
            disabled={testing}
            onClick={handleTestDiscovery}
            className="px-3 py-1.5 rounded-lg text-xs border border-light-200 dark:border-dark-200 hover:bg-light-200 dark:hover:bg-dark-200 transition flex items-center gap-1.5"
          >
            {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Test OIDC Discovery
          </button>

          <button
            type="button"
            disabled={saving}
            onClick={handleSave}
            className="px-4 py-2 rounded-lg text-xs bg-af-accent-500 text-af-light-primary font-medium disabled:opacity-70 hover:opacity-90 active:scale-95 transition flex items-center gap-1.5"
          >
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Save Authentication Settings
          </button>
        </div>
      </section>
    </div>
  );
};

export default Authentication;
