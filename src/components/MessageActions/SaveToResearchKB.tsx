'use client';

import { useState } from 'react';
import { Button, Dialog, Input, Select } from '@agent-fabric/core/ui';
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
        const [firstCol] = cols;
        if (firstCol && !collectionId) {
          setCollectionId(firstCol.id);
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
    } catch (err) {
      toast.error((err as Error)?.message || 'Failed to save to Research KB.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="relative">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        title="Save answer to Research KB"
        aria-label="Save answer to Research KB"
        onClick={handleOpen}
        className="p-2 rounded-full"
      >
        {saved ? (
          <Check size={16} className="text-af-status-success" />
        ) : (
          <BookmarkPlus size={16} />
        )}
      </Button>

      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        ariaLabel="Save to Research KB"
        className="space-y-4"
      >
        <div className="flex items-center justify-between">
          <h4 className="text-sm font-medium text-af-dark-primary dark:text-af-light-primary">
            Save to Research KB
          </h4>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => setOpen(false)}
            aria-label="Close dialog"
            title="Close"
            className="p-1"
          >
            <X size={15} />
          </Button>
        </div>

        <div className="space-y-3">
          <div>
            {loadingCols ? (
              <div className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50 flex items-center gap-1.5 py-2">
                <Loader2 size={13} className="animate-spin" />
                Loading collections...
              </div>
            ) : (
              <Select
                label="Collection"
                value={collectionId}
                onChange={(e) => setCollectionId(e.target.value)}
                options={collections.map((c) => ({
                  value: c.id,
                  label: `${c.name} (${c.visibility})`,
                }))}
              />
            )}
          </div>

          <Input
            label="Title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />

          <Input
            label="Tags (comma-separated, optional)"
            value={tags}
            placeholder="architecture, benchmarks, notes"
            onChange={(e) => setTags(e.target.value)}
          />
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => setOpen(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            busy={saving}
            onClick={handleSave}
          >
            Save Report
          </Button>
        </div>
      </Dialog>
    </div>
  );
};

export default SaveToResearchKB;
