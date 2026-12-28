'use client';

import { useEffect, useState } from 'react';
import { Loader2, Shield } from 'lucide-react';
import { Button, FormField, Input, Switch } from '@agent-fabric/core/ui';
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

const Authentication = (_props: { fields?: any; values?: any }) => {
  const [oidc, setOidc] = useState<OidcForm | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    fetch('/api/admin/auth')
      .then((res) =>
        res.ok ? res.json() : Promise.reject(new Error('Forbidden')),
      )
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
        toast.success(
          `OIDC discovery OK (${json.latencyMs}ms): ${json.issuer}`,
        );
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
          <FormField label="Enable OIDC" htmlFor="authentication-enabled">
            <Switch
              id="authentication-enabled"
              checked={oidc.enabled}
              onCheckedChange={(enabled) => setOidc({ ...oidc, enabled })}
            />
          </FormField>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
          <div className="md:col-span-2">
            <Input
              id="authentication-issuer"
              label="OIDC Issuer URL"
              value={oidc.issuer}
              placeholder="https://auth.example.com"
              onChange={(e) => setOidc({ ...oidc, issuer: e.target.value })}
            />
          </div>
          <div>
            <Input
              id="authentication-clientId"
              label="Client ID"
              value={oidc.clientId}
              placeholder="af-rsch"
              onChange={(e) => setOidc({ ...oidc, clientId: e.target.value })}
            />
          </div>
          <div>
            <Input
              id="authentication-clientSecret"
              label="Client Secret"
              type="password"
              autoComplete="off"
              value={oidc.clientSecret}
              onChange={(e) =>
                setOidc({ ...oidc, clientSecret: e.target.value })
              }
            />
          </div>
          <div>
            <Input
              id="authentication-publicUrl"
              label="Public App URL (Callback Base)"
              value={oidc.publicUrl}
              placeholder="https://search.example.com"
              onChange={(e) => setOidc({ ...oidc, publicUrl: e.target.value })}
            />
          </div>
          <div>
            <Input
              id="authentication-scopes"
              label="Scopes"
              value={oidc.scopes}
              placeholder="openid profile groups email offline_access"
              onChange={(e) => setOidc({ ...oidc, scopes: e.target.value })}
            />
          </div>
          <div>
            <Input
              id="authentication-groupsClaim"
              label="Groups Claim"
              value={oidc.groupsClaim}
              placeholder="groups"
              onChange={(e) =>
                setOidc({ ...oidc, groupsClaim: e.target.value })
              }
            />
          </div>
          <div>
            <Input
              id="authentication-roleMapping"
              label="Role Mapping (group:role, comma-separated)"
              value={oidc.roleMapping}
              placeholder="admins:admin"
              onChange={(e) =>
                setOidc({ ...oidc, roleMapping: e.target.value })
              }
            />
          </div>
          <div className="md:col-span-2">
            <Input
              id="authentication-allowedGroups"
              label="Allowed Groups (optional, comma-separated; empty = any authenticated user)"
              value={oidc.allowedGroups}
              placeholder="users,admins"
              onChange={(e) =>
                setOidc({ ...oidc, allowedGroups: e.target.value })
              }
            />
          </div>
        </div>

        <div className="flex items-center justify-between pt-2">
          <Button
            type="button"
            disabled={testing}
            onClick={handleTestDiscovery}
            variant="secondary"
            size="sm"
          >
            {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Test OIDC Discovery
          </Button>

          <Button
            type="button"
            disabled={saving}
            onClick={handleSave}
            size="sm"
          >
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Save Authentication Settings
          </Button>
        </div>
      </section>
    </div>
  );
};

export default Authentication;
