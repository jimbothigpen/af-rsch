'use client';

import { useState } from 'react';
import { BookmarkPlus, Check, Loader2, X } from 'lucide-react';
import { toast } from 'sonner';
import { Section } from '@/lib/hooks/useChat';
import { SourceBlock } from '@/lib/types';

type CollectionOption = {
  id: string;
  slug: string;
  name: string;
  visibility: string;
};

const SaveToResearchKB = ({
  initialMessage,
  section,
}: {
  initialMessage: string;
  section: Section;
}) => {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadingCols, setLoadingCols] = useState(false);
  const [collections, setCollections] = useState<CollectionOption[]>([]);
  const [collectionId, setCollectionId] = useState('');
  const [title, setTitle] = useState(
    (section.message?.query || 'Saved Research Report').slice(0, 140),
  );
  const [tags, setTags] = useState('');

  const handleOpen = async () => {
    setOpen(true);
    setLoadingCols(true);
    try {
      const res = await fetch('/api/rag/collections');
      if (res.ok) {
        const data = await res.json();
        const cols: CollectionOption[] = data.collections || [];
        setCollections(cols);
        if (cols.length > 0 && !collectionId) {
          setCollectionId(cols[0].id);
        }
      }
    } catch {
      toast.error('Failed to load Research KB collections.');
    } finally {
      setLoadingCols(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const sourceBlocks = (section.message?.responseBlocks || []).filter(
        (b) => b.type === 'source' && b.data.length > 0,
      ) as SourceBlock[];
      const citations = sourceBlocks
        .flatMap((b) => b.data || [])
        .filter((s) => s?.metadata?.url)
        .map((s) => ({
          title: s.metadata.title || s.metadata.url,
          url: s.metadata.url,
        }));

      const res = await fetch('/api/rag/documents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'report',
          collectionId: collectionId || undefined,
          title: title.trim() || section.message?.query || 'Saved Report',
          query: section.message?.query,
          markdown: initialMessage,
          citations,
          tags,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Save failed');

      setSaved(true);
      setOpen(false);
      toast.success(
        json.deduplicated
          ? 'Already archived in Research KB.'
          : 'Saved report to Research KB.',
      );
      setTimeout(() => setSaved(false), 3000);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to save to Research KB.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="relative">
      <button
        type="button"
        title="Save answer to Research KB"
        onClick={handleOpen}
        className="p-2 text-black/70 dark:text-white/70 rounded-full hover:bg-light-secondary dark:hover:bg-dark-secondary transition duration-200 hover:text-black dark:hover:text-white"
      >
        {saved ? (
          <Check size={16} className="text-emerald-500" />
        ) : (
          <BookmarkPlus size={16} />
        )}
      </button>

      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md rounded-xl border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary p-5 shadow-xl space-y-4">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-medium text-black dark:text-white">
                Save to Research KB
              </h4>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="p-1 rounded-md hover:bg-light-200 dark:hover:bg-dark-200 text-black/60 dark:text-white/60"
              >
                <X size={15} />
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-[11px] text-black/60 dark:text-white/60 mb-1">
                  Collection
                </label>
                {loadingCols ? (
                  <div className="text-xs text-black/50 dark:text-white/50 flex items-center gap-1.5 py-2">
                    <Loader2 size={13} className="animate-spin" />
                    Loading collections...
                  </div>
                ) : (
                  <select
                    value={collectionId}
                    onChange={(e) => setCollectionId(e.target.value)}
                    className="w-full rounded-lg border border-light-200 dark:border-dark-200 bg-light-secondary dark:bg-dark-secondary px-3 py-2 text-xs text-black dark:text-white"
                  >
                    {collections.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.visibility})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div>
                <label className="block text-[11px] text-black/60 dark:text-white/60 mb-1">
                  Title
                </label>
                <input
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="w-full rounded-lg border border-light-200 dark:border-dark-200 bg-light-secondary dark:bg-dark-secondary px-3 py-2 text-xs text-black dark:text-white"
                />
              </div>

              <div>
                <label className="block text-[11px] text-black/60 dark:text-white/60 mb-1">
                  Tags (comma-separated, optional)
                </label>
                <input
                  value={tags}
                  placeholder="architecture, benchmarks, notes"
                  onChange={(e) => setTags(e.target.value)}
                  className="w-full rounded-lg border border-light-200 dark:border-dark-200 bg-light-secondary dark:bg-dark-secondary px-3 py-2 text-xs text-black dark:text-white"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="px-3 py-1.5 rounded-lg text-xs border border-light-200 dark:border-dark-200 hover:bg-light-200 dark:hover:bg-dark-200"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={handleSave}
                className="px-4 py-1.5 rounded-lg text-xs bg-sky-500 text-white font-medium disabled:opacity-70 flex items-center gap-1.5"
              >
                {saving && <Loader2 size={13} className="animate-spin" />}
                Save Report
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default SaveToResearchKB;
