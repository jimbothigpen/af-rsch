'use client';

import { useEffect, useState } from 'react';
import { Globe, Loader2 } from 'lucide-react';
import { Switch } from '@headlessui/react';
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

const inputCls =
  'w-full rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary px-3 py-2 !text-xs text-af-dark-primary/80 dark:text-af-light-primary/80 placeholder:text-af-dark-primary/40 dark:placeholder:text-af-light-primary/40 focus-visible:outline-none focus-visible:border-light-300 dark:focus-visible:border-dark-300 disabled:cursor-not-allowed disabled:opacity-60';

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
          <div>
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Primary Scraper Backend
            </label>
            <select
              className={inputCls}
              value={cfg.backend}
              onChange={(e) =>
                setCfg({
                  ...cfg,
                  backend: e.target.value as ScrapingForm['backend'],
                })
              }
            >
              <option value="crawl4ai">Crawl4AI (external service)</option>
              <option value="playwright">Playwright (local Chromium)</option>
              <option value="fetch">HTTP Fetch + Readability (minimal)</option>
            </select>
          </div>

          <div>
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Crawl4AI Markdown Mode
            </label>
            <select
              className={inputCls}
              value={cfg.markdownMode}
              onChange={(e) =>
                setCfg({
                  ...cfg,
                  markdownMode: e.target.value as ScrapingForm['markdownMode'],
                })
              }
            >
              <option value="fit">fit_markdown (pruned main content)</option>
              <option value="raw">raw_markdown (full page)</option>
            </select>
          </div>

          <div className="md:col-span-2">
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Crawl4AI Base URL
            </label>
            <input
              className={inputCls}
              value={cfg.crawl4aiUrl}
              placeholder="https://crawl4ai.example.com"
              onChange={(e) => setCfg({ ...cfg, crawl4aiUrl: e.target.value })}
            />
          </div>

          <div className="md:col-span-2">
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Crawl4AI API Token (optional Bearer token)
            </label>
            <input
              className={inputCls}
              type="password"
              autoComplete="off"
              value={cfg.crawl4aiApiToken}
              onChange={(e) =>
                setCfg({ ...cfg, crawl4aiApiToken: e.target.value })
              }
            />
          </div>

          <div>
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Request Timeout (ms)
            </label>
            <input
              className={inputCls}
              type="number"
              min={3000}
              max={120000}
              value={cfg.timeoutMs}
              onChange={(e) =>
                setCfg({
                  ...cfg,
                  timeoutMs: Number(e.target.value) || 30000,
                })
              }
            />
          </div>

          <div>
            <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 mb-1">
              Redis Scrape Cache TTL (seconds, 0 disables)
            </label>
            <input
              className={inputCls}
              type="number"
              min={0}
              max={86400}
              value={cfg.cacheTtlSeconds}
              onChange={(e) =>
                setCfg({
                  ...cfg,
                  cacheTtlSeconds: Number(e.target.value) || 0,
                })
              }
            />
          </div>
        </div>

        <div className="flex items-center justify-between pt-1">
          <div>
            <div className="text-xs font-medium text-af-dark-primary/80 dark:text-af-light-primary/80">
              Fail-open fallback chain
            </div>
            <div className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
              Fall back to local Playwright or HTTP Fetch if Crawl4AI is
              unreachable.
            </div>
          </div>
          <Switch
            checked={cfg.failOpenFallback}
            onChange={(failOpenFallback) =>
              setCfg({ ...cfg, failOpenFallback })
            }
            className="group relative flex h-6 w-12 shrink-0 cursor-pointer rounded-full bg-light-200 dark:bg-af-light-primary/10 p-1 transition-colors data-[checked]:bg-af-accent-500"
          >
            <span className="pointer-events-none inline-block size-4 translate-x-0 rounded-full bg-af-light-primary shadow-lg transition group-data-[checked]:translate-x-6" />
          </Switch>
        </div>

        <div className="border-t border-light-200 dark:border-dark-200 pt-4 space-y-2">
          <label className="block text-xs text-af-dark-primary/60 dark:text-af-light-primary/60">
            Test Scrape URL
          </label>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              className={inputCls}
              value={testUrl}
              placeholder="https://example.com"
              onChange={(e) => setTestUrl(e.target.value)}
            />
            <button
              type="button"
              disabled={testing}
              onClick={() => handleTest(testUrl)}
              className="shrink-0 px-3 py-1.5 rounded-lg text-xs border border-light-200 dark:border-dark-200 hover:bg-light-200 dark:hover:bg-dark-200 transition flex items-center justify-center gap-1.5"
            >
              {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Test URL
            </button>
            {cfg.backend === 'crawl4ai' && (
              <button
                type="button"
                disabled={testing || !cfg.crawl4aiUrl}
                onClick={() => handleTest('')}
                className="shrink-0 px-3 py-1.5 rounded-lg text-xs border border-light-200 dark:border-dark-200 hover:bg-light-200 dark:hover:bg-dark-200 transition"
              >
                Health Check
              </button>
            )}
          </div>
          {testOutput && (
            <pre className="text-xs p-3 rounded-lg bg-light-secondary dark:bg-dark-secondary border border-light-200 dark:border-dark-200 overflow-x-auto whitespace-pre-wrap max-h-48 text-af-dark-primary/80 dark:text-af-light-primary/80">
              {testOutput}
            </pre>
          )}
        </div>

        <div className="flex justify-end pt-2">
          <button
            type="button"
            disabled={saving}
            onClick={handleSave}
            className="px-4 py-2 rounded-lg text-xs bg-af-accent-500 text-af-light-primary font-medium disabled:opacity-70 hover:opacity-90 active:scale-95 transition flex items-center gap-1.5"
          >
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Save Scraping Settings
          </button>
        </div>
      </section>
    </div>
  );
};

export default Scraping;
