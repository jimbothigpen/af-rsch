'use client';

import { useEffect, useState } from 'react';
import { ConfirmDialog } from '@agent-fabric/core/ui';
import { EmptyState, RequestState } from '@agent-fabric/core/ui';
import {
  BookMarked,
  FileText,
  Globe,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import PageHeader from '@/components/PageHeader';

type Collection = {
  id: string;
  slug: string;
  name: string;
  description: string;
  visibility: 'private' | 'group' | 'shared';
  allowedGroups: string[];
  documentCount?: number;
  updatedAt: string;
};

type DocumentItem = {
  id: string;
  collectionId: string;
  kind: 'report' | 'url' | 'file' | 'note';
  title: string;
  sourceUrl: string | null;
  summary: string | null;
  tags: string[];
  citations: { title: string; url: string }[];
  chunkCount: number;
  refreshIntervalHours: number | null;
  lastCrawledAt: string | null;
  nextCrawlAt: string | null;
  crawlStatus: string;
  crawlError: string | null;
  markdown?: string;
  updatedAt: string;
};

type SearchHit = {
  documentId: string;
  collectionName: string;
  title: string;
  headingPath: string;
  sourceUrl: string | null;
  content: string;
  score: number;
};

const inputCls =
  'w-full rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary px-3 py-2 text-xs text-af-dark-primary dark:text-af-light-primary placeholder:text-af-dark-primary/40 dark:placeholder:text-af-light-primary/40 focus:outline-none focus:border-af-accent-500';

export default function ResearchLibraryPage() {
  const [collections, setCollections] = useState<Collection[]>([]);
  const [selectedCollection, setSelectedCollection] = useState<string>('');
  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [collectionsError, setCollectionsError] = useState<string | null>(null);
  const [documentsError, setDocumentsError] = useState<string | null>(null);
  const [pendingDeletion, setPendingDeletion] = useState<
    { kind: 'collection'; item: Collection } | { kind: 'document'; item: DocumentItem } | null
  >(null);
  const [deleting, setDeleting] = useState(false);

  // Create collection form
  const [showNewCol, setShowNewCol] = useState(false);
  const [newColName, setNewColName] = useState('');
  const [newColDesc, setNewColDesc] = useState('');
  const [newColVis, setNewColVis] = useState<'private' | 'group' | 'shared'>('private');
  const [newColGroups, setNewColGroups] = useState('');

  // Ingest tabs
  const [ingestTab, setIngestTab] = useState<'url' | 'file' | 'note'>('url');
  const [ingesting, setIngesting] = useState(false);
  const [urlInput, setUrlInput] = useState('');
  const [urlTags, setUrlTags] = useState('');
  const [urlRefreshHours, setUrlRefreshHours] = useState('');
  const [noteTitle, setNoteTitle] = useState('');
  const [noteMarkdown, setNoteMarkdown] = useState('');
  const [noteTags, setNoteTags] = useState('');

  // Search KB
  const [searchQuery, setSearchQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchHits, setSearchHits] = useState<SearchHit[] | null>(null);

  // Active document drawer
  const [viewingDoc, setViewingDoc] = useState<DocumentItem | null>(null);
  const [recrawlingId, setRecrawlingId] = useState<string | null>(null);

  const loadCollections = async () => {
    try {
      const res = await fetch('/api/rag/collections');
      if (!res.ok) throw new Error();
      const data = await res.json();
      const cols: Collection[] = data.collections || [];
      setCollections(cols);
      setCollectionsError(null);
      if (!selectedCollection && cols.length > 0) {
        setSelectedCollection(cols[0].id);
      }
      return cols;
    } catch {
      setCollectionsError('Failed to load collections.');
      return [];
    }
  };

  const loadDocuments = async (colId?: string) => {
    const qs = colId ? `?collectionId=${encodeURIComponent(colId)}` : '';
    try {
      const res = await fetch(`/api/rag/documents${qs}`);
      if (!res.ok) throw new Error();
      const data = await res.json();
      setDocuments(data.documents || []);
      setDocumentsError(null);
    } catch {
      setDocumentsError('Failed to load documents.');
    }
  };

  useEffect(() => {
    (async () => {
      try {
        const cols = await loadCollections();
        await loadDocuments(cols[0]?.id);
      } finally {
        setLoading(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!loading) {
      loadDocuments(selectedCollection || undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCollection]);

  const handleCreateCollection = async () => {
    if (!newColName.trim()) return;
    try {
      const res = await fetch('/api/rag/collections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: newColName,
          description: newColDesc,
          visibility: newColVis,
          allowedGroups: newColGroups
            .split(',')
            .map((g) => g.trim())
            .filter(Boolean),
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed');
      setShowNewCol(false);
      setNewColName('');
      setNewColDesc('');
      setNewColGroups('');
      await loadCollections();
      setSelectedCollection(json.collection.id);
      toast.success(`Created collection "${json.collection.name}".`);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to create collection.');
    }
  };

  const handleDeleteCollection = async (col: Collection) => {
    try {
      const res = await fetch(`/api/rag/collections/${col.id}`, {
        method: 'DELETE',
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed');
      const cols = await loadCollections();
      setSelectedCollection(cols[0]?.id || '');
      toast.success(`Deleted "${col.name}".`);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to delete collection.');
    }
  };

  const handleIngestUrl = async () => {
    if (!urlInput.trim()) return;
    setIngesting(true);
    try {
      const res = await fetch('/api/rag/documents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'url',
          collectionId: selectedCollection || undefined,
          url: urlInput.trim(),
          tags: urlTags,
          refreshIntervalHours: urlRefreshHours ? Number(urlRefreshHours) : null,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Ingest failed');
      setUrlInput('');
      setUrlTags('');
      setUrlRefreshHours('');
      await Promise.all([loadCollections(), loadDocuments(selectedCollection)]);
      toast.success(
        json.unchanged
          ? 'URL already up to date in Research KB.'
          : `Indexed "${json.document.title}" (${json.document.chunkCount} chunks).`,
      );
    } catch (err: any) {
      toast.error(err?.message || 'URL crawl & index failed.');
    } finally {
      setIngesting(false);
    }
  };

  const handleIngestNote = async () => {
    if (!noteTitle.trim() || !noteMarkdown.trim()) return;
    setIngesting(true);
    try {
      const res = await fetch('/api/rag/documents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'note',
          collectionId: selectedCollection || undefined,
          title: noteTitle,
          markdown: noteMarkdown,
          tags: noteTags,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Save failed');
      setNoteTitle('');
      setNoteMarkdown('');
      setNoteTags('');
      await Promise.all([loadCollections(), loadDocuments(selectedCollection)]);
      toast.success(`Saved note "${json.document.title}".`);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to save note.');
    } finally {
      setIngesting(false);
    }
  };

  const handleFileUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setIngesting(true);
    try {
      for (const file of Array.from(files)) {
        const fd = new FormData();
        fd.append('file', file);
        if (selectedCollection) fd.append('collectionId', selectedCollection);
        const res = await fetch('/api/rag/documents', {
          method: 'POST',
          body: fd,
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || `Failed on ${file.name}`);
      }
      await Promise.all([loadCollections(), loadDocuments(selectedCollection)]);
      toast.success('Uploaded and indexed file(s).');
    } catch (err: any) {
      toast.error(err?.message || 'File upload failed.');
    } finally {
      setIngesting(false);
    }
  };

  const handleSearch = async () => {
    if (!searchQuery.trim()) {
      setSearchHits(null);
      return;
    }
    setSearching(true);
    try {
      const res = await fetch('/api/rag/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: searchQuery,
          collectionId: selectedCollection || undefined,
          topK: 10,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Search failed');
      setSearchHits(json.hits || []);
    } catch (err: any) {
      toast.error(err?.message || 'Search failed.');
    } finally {
      setSearching(false);
    }
  };

  const handleViewDoc = async (docId: string) => {
    const res = await fetch(`/api/rag/documents/${docId}`);
    if (res.ok) {
      const json = await res.json();
      setViewingDoc(json.document);
    }
  };

  const handleRecrawl = async (docId: string) => {
    setRecrawlingId(docId);
    try {
      const res = await fetch(`/api/rag/documents/${docId}/recrawl`, {
        method: 'POST',
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Recrawl failed');
      await loadDocuments(selectedCollection);
      toast.success(
        json.unchanged ? 'Source unchanged.' : 'Document re-crawled & re-indexed.',
      );
    } catch (err: any) {
      toast.error(err?.message || 'Recrawl failed.');
    } finally {
      setRecrawlingId(null);
    }
  };

  const handleDeleteDoc = async (docId: string) => {
    try {
      const res = await fetch(`/api/rag/documents/${docId}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const json = await res.json();
        throw new Error(json.error || 'Delete failed');
      }
      if (viewingDoc?.id === docId) setViewingDoc(null);
      await Promise.all([loadCollections(), loadDocuments(selectedCollection)]);
      toast.success('Document deleted.');
    } catch (err: any) {
      toast.error(err?.message || 'Failed to delete document.');
    }
  };

  const confirmDeletion = async () => {
    if (!pendingDeletion || deleting) return;
    setDeleting(true);
    try {
      if (pendingDeletion.kind === 'collection') {
        await handleDeleteCollection(pendingDeletion.item);
      } else {
        await handleDeleteDoc(pendingDeletion.item.id);
      }
    } finally {
      setDeleting(false);
      setPendingDeletion(null);
    }
  };

  return (
    <div className="py-8 lg:py-10 pb-28 lg:pb-12 space-y-6">
      <ConfirmDialog
        open={pendingDeletion !== null}
        title={pendingDeletion ? `Delete ${pendingDeletion.kind} "${pendingDeletion.kind === 'collection' ? pendingDeletion.item.name : pendingDeletion.item.title}"?` : 'Delete'}
        confirmLabel={`Delete ${pendingDeletion?.kind || 'item'}`}
        destructive
        busy={deleting}
        onConfirm={confirmDeletion}
        onCancel={() => {
          if (!deleting) setPendingDeletion(null);
        }}
      >
        {pendingDeletion?.kind === 'collection'
          ? `Delete collection "${pendingDeletion.item.name}" and all its documents?`
          : pendingDeletion ? `Delete document "${pendingDeletion.item.title}"?` : null}
      </ConfirmDialog>
      <PageHeader
        icon={BookMarked}
        title="Research Knowledge Base"
        description="Archive reports, crawl URLs with freshness schedules, upload docs, and search them directly from af-rsch or MCP agents."
        actions={
          <button
            type="button"
            onClick={() => setShowNewCol(!showNewCol)}
            className="px-3.5 py-2 rounded-lg text-xs bg-af-accent-500 text-af-light-primary font-medium flex items-center gap-1.5 hover:opacity-90 transition"
          >
            <Plus size={14} />
            New Collection
          </button>
        }
      />

      {showNewCol && (
        <div className="rounded-xl border border-light-200 dark:border-dark-200 bg-light-secondary/60 dark:bg-dark-secondary/60 p-4 grid grid-cols-1 md:grid-cols-4 gap-3">
          <input
            className={inputCls}
            placeholder="Collection name"
            value={newColName}
            onChange={(e) => setNewColName(e.target.value)}
          />
          <input
            className={inputCls}
            placeholder="Description (optional)"
            value={newColDesc}
            onChange={(e) => setNewColDesc(e.target.value)}
          />
          <select
            className={inputCls}
            value={newColVis}
            onChange={(e) => setNewColVis(e.target.value as any)}
          >
            <option value="private">Private (owner only)</option>
            <option value="group">Group (OIDC groups)</option>
            <option value="shared">Shared (all users)</option>
          </select>
          <div className="flex gap-2">
            {newColVis === 'group' && (
              <input
                className={inputCls}
                placeholder="groups (comma-sep)"
                value={newColGroups}
                onChange={(e) => setNewColGroups(e.target.value)}
              />
            )}
            <button
              type="button"
              onClick={handleCreateCollection}
              className="shrink-0 px-3 py-1.5 rounded-lg text-xs bg-af-accent-500 text-af-light-primary font-medium"
            >
              Create
            </button>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-4 gap-6">
        {/* Collections sidebar */}
        <aside className="space-y-2">
          <button
            type="button"
            onClick={() => setSelectedCollection('')}
            className={`w-full text-left px-3 py-2 rounded-lg text-xs transition flex items-center justify-between ${
              selectedCollection === ''
                ? 'bg-af-accent-500/15 text-af-accent-600 dark:text-af-accent-500 font-medium'
                : 'hover:bg-light-200 dark:hover:bg-dark-200 text-af-dark-primary/75 dark:text-af-light-primary/75'
            }`}
          >
            <span>All Collections</span>
          </button>
          {collections.map((col) => (
            <div
              key={col.id}
              onClick={() => setSelectedCollection(col.id)}
              className={`group cursor-pointer px-3 py-2 rounded-lg text-xs transition flex items-center justify-between ${
                selectedCollection === col.id
                  ? 'bg-af-accent-500/15 text-af-accent-600 dark:text-af-accent-500 font-medium'
                  : 'hover:bg-light-200 dark:hover:bg-dark-200 text-af-dark-primary/75 dark:text-af-light-primary/75'
              }`}
            >
              <div className="min-w-0">
                <div className="truncate">{col.name}</div>
                <div className="text-xs opacity-60">
                  {col.visibility} &middot; {col.documentCount ?? 0} docs
                </div>
              </div>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setPendingDeletion({ kind: 'collection', item: col });
                }}
                className="opacity-0 group-hover:opacity-100 p-1 text-af-status-error hover:bg-af-status-error/10 rounded"
                title="Delete collection"
              >
                <Trash2 size={12} />
              </button>
            </div>
          ))}
        </aside>

        {/* Main workspace */}
        <div className="lg:col-span-3 space-y-5">
          {/* Ingest Panel */}
          <div className="rounded-xl border border-light-200 dark:border-dark-200 bg-light-secondary/40 dark:bg-dark-secondary/40 p-4 space-y-3">
            <div className="flex items-center gap-2 border-b border-light-200 dark:border-dark-200 pb-2">
              {(['url', 'file', 'note'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setIngestTab(tab)}
                  className={`px-3 py-1 rounded-md text-xs font-medium transition ${
                    ingestTab === tab
                      ? 'bg-af-accent-500 text-af-light-primary'
                      : 'text-af-dark-primary/60 dark:text-af-light-primary/60 hover:bg-light-200 dark:hover:bg-dark-200'
                  }`}
                >
                  {tab === 'url'
                    ? 'Crawl URL'
                    : tab === 'file'
                      ? 'Upload File'
                      : 'Write Note'}
                </button>
              ))}
            </div>

            {ingestTab === 'url' && (
              <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
                <input
                  className={`${inputCls} md:col-span-2`}
                  placeholder="https://docs.example.com/guide"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                />
                <input
                  className={inputCls}
                  placeholder="Tags (comma-sep)"
                  value={urlTags}
                  onChange={(e) => setUrlTags(e.target.value)}
                />
                <div className="flex gap-2">
                  <input
                    className={inputCls}
                    type="number"
                    min={0}
                    placeholder="Refresh hrs"
                    value={urlRefreshHours}
                    onChange={(e) => setUrlRefreshHours(e.target.value)}
                  />
                  <button
                    type="button"
                    disabled={ingesting}
                    onClick={handleIngestUrl}
                    className="shrink-0 px-3 py-1.5 rounded-lg text-xs bg-af-accent-500 text-af-light-primary font-medium disabled:opacity-70 flex items-center gap-1"
                  >
                    {ingesting && <Loader2 size={12} className="animate-spin" />}
                    Index
                  </button>
                </div>
              </div>
            )}

            {ingestTab === 'file' && (
              <label className="flex flex-col items-center justify-center border border-dashed border-light-200 dark:border-dark-200 rounded-lg p-5 cursor-pointer hover:border-af-accent-500 transition text-xs text-af-dark-primary/60 dark:text-af-light-primary/60">
                <Upload size={18} className="mb-1.5 text-af-accent-500" />
                <span>
                  {ingesting
                    ? 'Indexing file(s)...'
                    : 'Click to upload Markdown, TXT, PDF, DOCX, images (OCR), or audio (STT)'}
                </span>
                <input
                  type="file"
                  multiple
                  className="hidden"
                  accept=".md,.txt,.pdf,.docx,image/*,audio/*"
                  onChange={(e) => handleFileUpload(e.target.files)}
                />
              </label>
            )}

            {ingestTab === 'note' && (
              <div className="space-y-2">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  <input
                    className={inputCls}
                    placeholder="Note title"
                    value={noteTitle}
                    onChange={(e) => setNoteTitle(e.target.value)}
                  />
                  <input
                    className={inputCls}
                    placeholder="Tags (comma-separated)"
                    value={noteTags}
                    onChange={(e) => setNoteTags(e.target.value)}
                  />
                </div>
                <textarea
                  rows={4}
                  className={inputCls}
                  placeholder="# Markdown content..."
                  value={noteMarkdown}
                  onChange={(e) => setNoteMarkdown(e.target.value)}
                />
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={ingesting}
                    onClick={handleIngestNote}
                    className="px-4 py-1.5 rounded-lg text-xs bg-af-accent-500 text-af-light-primary font-medium disabled:opacity-70 flex items-center gap-1.5"
                  >
                    {ingesting && <Loader2 size={12} className="animate-spin" />}
                    Save Note
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Hybrid Search Bar */}
          <div className="flex gap-2">
            <input
              className={inputCls}
              placeholder="Hybrid search across Knowledge Base (vector + lexical + rerank)..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
            />
            <button
              type="button"
              disabled={searching}
              onClick={handleSearch}
              className="shrink-0 px-3.5 py-2 rounded-lg text-xs border border-light-200 dark:border-dark-200 hover:bg-light-200 dark:hover:bg-dark-200 flex items-center gap-1.5"
            >
              {searching ? (
                <Loader2 size={13} className="animate-spin" />
              ) : (
                <Search size={13} />
              )}
              Search
            </button>
            {searchHits !== null && (
              <button
                type="button"
                onClick={() => {
                  setSearchHits(null);
                  setSearchQuery('');
                }}
                className="shrink-0 px-2.5 py-2 rounded-lg text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 hover:bg-light-200 dark:hover:bg-dark-200"
              >
                Clear
              </button>
            )}
          </div>

          {/* Search Hits */}
          {searchHits !== null && (
            <div className="space-y-2">
              <h3 className="text-xs font-medium text-af-dark-primary/70 dark:text-af-light-primary/70">
                Search Results ({searchHits.length})
              </h3>
              {searchHits.length === 0 ? (
                <EmptyState title="No matching passages found." />
              ) : (
                searchHits.map((hit, i) => (
                  <div
                    key={`${hit.documentId}-${i}`}
                    onClick={() => handleViewDoc(hit.documentId)}
                    className="cursor-pointer rounded-lg border border-light-200 dark:border-dark-200 p-3 hover:border-af-accent-500/60 transition space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-af-dark-primary dark:text-af-light-primary">
                        {hit.title}
                        {hit.headingPath ? ` — ${hit.headingPath}` : ''}
                      </span>
                      <span className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
                        {hit.collectionName}
                      </span>
                    </div>
                    <p className="text-xs text-af-dark-primary/70 dark:text-af-light-primary/70 line-clamp-3 whitespace-pre-wrap">
                      {hit.content}
                    </p>
                  </div>
                ))
              )}
            </div>
          )}

          {/* Documents List */}
          <div className="space-y-2">
            <h3 className="text-xs font-medium text-af-dark-primary/70 dark:text-af-light-primary/70">
              Documents ({documents.length})
            </h3>
            {loading || collectionsError || documentsError ? (
              <RequestState
                loading={loading}
                error={collectionsError || documentsError}
                loadingLabel="Loading Research Library..."
              />
            ) : documents.length === 0 ? (
              <EmptyState
                title="No documents yet."
                description="Crawl a URL, upload a file, write a note, or click “Save to Research KB” on any af-rsch answer."
              />
            ) : (
              documents.map((doc) => (
                <div
                  key={doc.id}
                  className="rounded-xl border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary p-3.5 flex items-start justify-between gap-3"
                >
                  <div
                    className="min-w-0 flex-1 cursor-pointer space-y-1"
                    onClick={() => handleViewDoc(doc.id)}
                  >
                    <div className="flex items-center gap-2 flex-wrap">
                      {doc.kind === 'url' ? (
                        <Globe size={13} className="text-af-accent-500 shrink-0" />
                      ) : (
                        <FileText size={13} className="text-af-status-success shrink-0" />
                      )}
                      <span className="text-xs font-medium text-af-dark-primary dark:text-af-light-primary truncate">
                        {doc.title}
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-light-200 dark:bg-dark-200 text-xs uppercase">
                        {doc.kind}
                      </span>
                      <span className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
                        {doc.chunkCount} chunks
                      </span>
                      {doc.refreshIntervalHours && (
                        <span className="text-xs text-af-accent-500">
                          auto-refresh {doc.refreshIntervalHours}h ({doc.crawlStatus})
                        </span>
                      )}
                    </div>
                    {doc.summary && (
                      <p className="text-xs text-af-dark-primary/60 dark:text-af-light-primary/60 line-clamp-2">
                        {doc.summary}
                      </p>
                    )}
                    {doc.tags.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {doc.tags.map((t) => (
                          <span
                            key={t}
                            className="px-1.5 py-0.5 rounded-full bg-af-accent-500/10 text-af-accent-600 dark:text-af-accent-500 text-xs"
                          >
                            #{t}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {doc.kind === 'url' && (
                      <button
                        type="button"
                        disabled={recrawlingId === doc.id}
                        onClick={() => handleRecrawl(doc.id)}
                        title="Re-crawl URL now"
                        className="p-1.5 rounded-lg hover:bg-light-200 dark:hover:bg-dark-200 text-af-dark-primary/70 dark:text-af-light-primary/70"
                      >
                        <RefreshCw
                          size={13}
                          className={
                            recrawlingId === doc.id ? 'animate-spin' : ''
                          }
                        />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setPendingDeletion({ kind: 'document', item: doc })}
                      title="Delete document"
                      className="p-1.5 rounded-lg hover:bg-af-status-error/10 text-af-status-error"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Document Viewer Modal */}
      {viewingDoc && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-af-dark-primary/50 p-4">
          <div className="w-full max-w-3xl max-h-screen flex flex-col rounded-xl border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary shadow-xl">
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-light-200 dark:border-dark-200">
              <div className="min-w-0">
                <h3 className="text-sm font-medium text-af-dark-primary dark:text-af-light-primary truncate">
                  {viewingDoc.title}
                </h3>
                {viewingDoc.sourceUrl && (
                  <a
                    href={viewingDoc.sourceUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs text-af-accent-500 hover:underline break-all"
                  >
                    {viewingDoc.sourceUrl}
                  </a>
                )}
              </div>
              <button
                type="button"
                onClick={() => setViewingDoc(null)}
                className="p-1.5 rounded-lg hover:bg-light-200 dark:hover:bg-dark-200"
              >
                <X size={16} />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              <pre className="text-xs whitespace-pre-wrap font-sans text-af-dark-primary/85 dark:text-af-light-primary/85 leading-relaxed">
                {viewingDoc.markdown || ''}
              </pre>
              {viewingDoc.citations && viewingDoc.citations.length > 0 && (
                <div className="border-t border-light-200 dark:border-dark-200 pt-3 space-y-1">
                  <div className="text-xs font-medium text-af-dark-primary/60 dark:text-af-light-primary/60">
                    Citations
                  </div>
                  {viewingDoc.citations.map((c, idx) => (
                    <a
                      key={idx}
                      href={c.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="block text-xs text-af-accent-500 hover:underline truncate"
                    >
                      [{idx + 1}] {c.title}
                    </a>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
