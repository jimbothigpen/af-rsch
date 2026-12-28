'use client';

import { useEffect, useState } from 'react';
import { Globe, Loader2 } from 'lucide-react';
import { Button, Input, Select, Switch } from '@agent-fabric/core/ui';
import { toast } from 'sonner';

type ScrapingForm = {
  backend: 'crawl4ai' | 'playwright' | 'fetch';
  crawl4aiUrl: string;
  crawl4aiApiToken: string;
  markdownMode: 'fit' | 'raw';
  timeoutMs: number;
  cacheTtlSeconds: number;
  failOpenFallback: boolean;
};

const Scraping = (_props: { fields?: any; values?: any }) => {
  const [cfg, setCfg] = useState<ScrapingForm | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testUrl, setTestUrl] = useState('https://example.com');
  const [testOutput, setTestOutput] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/admin/scraping')
      .then((res) =>
        res.ok ? res.json() : Promise.reject(new Error('Forbidden')),
      )
      .then((data) => setCfg(data.scraping))
      .catch(() => toast.error('Failed to load scraping settings.'))
      .finally(() => setLoading(false));
  }, []);

  const handleSave = async () => {
    if (!cfg) return;
    setSaving(true);
    try {
      const res = await fetch('/api/admin/scraping', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cfg),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Save failed');
      setCfg(json.scraping);
      toast.success('Scraping settings saved.');
    } catch (err: any) {
      toast.error(err?.message || 'Failed to save scraping settings.');
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (urlToTest?: string) => {
    if (!cfg) return;
    setTesting(true);
    setTestOutput(null);
    try {
      const res = await fetch('/api/admin/scraping/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          testUrl: urlToTest ?? '',
          config: cfg,
        }),
      });
      const json = await res.json();
      if (json.ok) {
        if (urlToTest) {
          toast.success(
            `Scraped via ${json.backend} (${json.chars} chars, ${json.latencyMs}ms)`,
          );
          setTestOutput(
            `Title: ${json.title}\nBackend: ${json.backend}${json.fallbackReason ? ` (fallback: ${json.fallbackReason})` : ''}\n\n${json.preview}`,
          );
        } else {
          toast.success(`Crawl4AI /health OK (${json.latencyMs}ms)`);
        }
      } else {
        toast.error(json.error || 'Test failed');
        setTestOutput(`Error: ${json.error || 'Test failed'}`);
      }
    } catch (err: any) {
      toast.error(err?.message || 'Test request failed.');
    } finally {
      setTesting(false);
    }
  };

  if (loading || !cfg) {
    return (
      <div className="flex items-center justify-center p-10 text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
        <Loader2 className="h-4 w-4 animate-spin mr-2" />
        Loading scraping settings...
      </div>
    );
  }

  return (
    <div className="flex-1 space-y-6 overflow-y-auto px-6 py-6">
      <section className="rounded-xl border border-light-200 bg-light-primary/80 p-5 space-y-4 dark:border-dark-200 dark:bg-dark-primary/80">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Globe className="h-4 w-4 text-af-accent-500" />
            <div>
              <h4 className="text-sm font-medium text-af-dark-primary dark:text-af-light-primary">
                Web Scraping &amp; Crawl4AI
              </h4>
              <p className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
                Choose between external Crawl4AI (recommended for lean
                deployments), local Playwright, or lightweight HTTP fetch.
              </p>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
          <Select
            label="Primary Scraper Backend"
            value={cfg.backend}
            onChange={(e) =>
              setCfg({
                ...cfg,
                backend: e.target.value as ScrapingForm['backend'],
              })
            }
            options={[
              { value: 'crawl4ai', label: 'Crawl4AI (external service)' },
              { value: 'playwright', label: 'Playwright (local Chromium)' },
              { value: 'fetch', label: 'HTTP Fetch + Readability (minimal)' },
            ]}
          />

          <Select
            label="Crawl4AI Markdown Mode"
            value={cfg.markdownMode}
            onChange={(e) =>
              setCfg({
                ...cfg,
                markdownMode: e.target.value as ScrapingForm['markdownMode'],
              })
            }
            options={[
              { value: 'fit', label: 'fit_markdown (pruned main content)' },
              { value: 'raw', label: 'raw_markdown (full page)' },
            ]}
          />

          <Input
            label="Crawl4AI Base URL"
            wrapperClassName="md:col-span-2"
            value={cfg.crawl4aiUrl}
            placeholder="https://crawl4ai.example.com"
            onChange={(e) => setCfg({ ...cfg, crawl4aiUrl: e.target.value })}
          />

          <Input
            label="Crawl4AI API Token (optional Bearer token)"
            wrapperClassName="md:col-span-2"
            type="password"
            autoComplete="off"
            value={cfg.crawl4aiApiToken}
            onChange={(e) =>
              setCfg({ ...cfg, crawl4aiApiToken: e.target.value })
            }
          />

          <Input
            label="Request Timeout (ms)"
            type="number"
            min={3000}
            max={120000}
            value={cfg.timeoutMs}
            onChange={(e) =>
              setCfg({ ...cfg, timeoutMs: Number(e.target.value) || 30000 })
            }
          />

          <Input
            label="Redis Scrape Cache TTL (seconds, 0 disables)"
            type="number"
            min={0}
            max={86400}
            value={cfg.cacheTtlSeconds}
            onChange={(e) =>
              setCfg({ ...cfg, cacheTtlSeconds: Number(e.target.value) || 0 })
            }
          />
        </div>

        <Switch
          label="Fail-open fallback chain"
          hint="Fall back to local Playwright or HTTP Fetch if Crawl4AI is unreachable."
          checked={cfg.failOpenFallback}
          onCheckedChange={(failOpenFallback) =>
            setCfg({ ...cfg, failOpenFallback })
          }
        />

        <div className="border-t border-light-200 dark:border-dark-200 pt-4 space-y-2">
          <div className="flex flex-col sm:flex-row sm:items-end gap-2">
            <Input
              label="Test Scrape URL"
              wrapperClassName="flex-1"
              value={testUrl}
              placeholder="https://example.com"
              onChange={(e) => setTestUrl(e.target.value)}
            />
            <Button
              variant="secondary"
              busy={testing}
              onClick={() => handleTest(testUrl)}
            >
              Test URL
            </Button>
            {cfg.backend === 'crawl4ai' && (
              <Button
                variant="secondary"
                disabled={testing || !cfg.crawl4aiUrl}
                onClick={() => handleTest('')}
              >
                Health Check
              </Button>
            )}
          </div>
          {testOutput && (
            <pre className="text-xs p-3 rounded-lg bg-light-secondary dark:bg-dark-secondary border border-light-200 dark:border-dark-200 overflow-x-auto whitespace-pre-wrap max-h-48 text-af-dark-primary/80 dark:text-af-light-primary/80">
              {testOutput}
            </pre>
          )}
        </div>

        <div className="flex justify-end pt-2">
          <Button busy={saving} onClick={handleSave}>
            Save Scraping Settings
          </Button>
        </div>
      </section>
    </div>
  );
};

export default Scraping;
