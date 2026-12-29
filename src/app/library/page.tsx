'use client';

import DeleteChat from '@/components/DeleteChat';
import { EmptyState, PageHeader, RequestState, SearchField } from '@agent-fabric/core/ui';
import { formatTimeDifference } from '@/lib/utils';
import { BookOpenText, ClockIcon, FileText, Globe2Icon } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import PageGate from '@/components/Auth/PageGate';

export interface Chat {
  id: string;
  title: string;
  createdAt: string;
  sources: string[];
  files: { fileId: string; name: string }[];
}

const Page = () => {
  const [chats, setChats] = useState<Chat[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const term = searchQuery.trim().toLowerCase();
  const filteredChats = term
    ? chats.filter(
        (chat) =>
          chat.title.toLowerCase().includes(term) ||
          chat.sources.some((s) => s.toLowerCase().includes(term)) ||
          chat.files.some((f) => f.name.toLowerCase().includes(term)),
      )
    : chats;

  useEffect(() => {
    const fetchChats = async () => {
      setLoading(true);

      try {
        const res = await fetch(`/api/chats`, {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
          },
        });
        if (!res.ok) throw new Error();

        const data = await res.json();

        setChats(data.chats);
      } catch {
        setError('Failed to load chats.');
      } finally {
        setLoading(false);
      }
    };

    fetchChats();
  }, []);

  return (
    <div className="py-8 lg:py-10 pb-28 lg:pb-12 space-y-6">
      <PageHeader
        title="Library"
        description="Past chats, sources, and uploads."
        actions={
          !loading &&
          !error && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-light-200 dark:border-dark-200 bg-light-secondary/60 dark:bg-dark-secondary/60 px-3 py-1 text-xs font-medium text-af-dark-primary/70 dark:text-af-light-primary/70">
              <BookOpenText size={13} className="text-af-accent-500" />
              {`${filteredChats.length} ${filteredChats.length === 1 ? 'chat' : 'chats'}`}
            </span>
          )
        }
      />

      <SearchField
        label="Search chats"
        placeholder="Search chats..."
        onSearch={(value) => setSearchQuery(value)}
        resultCount={term ? filteredChats.length : undefined}
      />

      {loading || error ? (
        <RequestState loading={loading} error={error} />
      ) : chats.length === 0 ? (
        <EmptyState
          icon={<BookOpenText />}
          title="No chats found."
          action={
            <p className="text-sm">
              <Link
                href="/"
                className="text-af-accent-600 dark:text-af-accent-500 hover:underline"
              >
                Start a new chat
              </Link>{' '}
              to see it listed here.
            </p>
          }
        />
      ) : filteredChats.length === 0 ? (
        <EmptyState icon={<BookOpenText />} title="No matching chats." />
      ) : (
        <div>
          <div className="rounded-xl border border-light-200 dark:border-dark-200 overflow-hidden bg-light-primary dark:bg-dark-primary">
            {filteredChats.map((chat, index) => {
              const sourcesLabel =
                chat.sources.length === 0
                  ? null
                  : chat.sources.length <= 2
                    ? chat.sources
                        .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
                        .join(', ')
                    : `${chat.sources
                        .slice(0, 2)
                        .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
                        .join(', ')} + ${chat.sources.length - 2}`;

              return (
                <div
                  key={chat.id}
                  className={
                    'group flex flex-col gap-2 p-4 hover:bg-light-secondary dark:hover:bg-dark-secondary transition-colors duration-200 ' +
                    (index !== filteredChats.length - 1
                      ? 'border-b border-light-200 dark:border-dark-200'
                      : '')
                  }
                >
                  <div className="flex items-start justify-between gap-3">
                    <Link
                      href={`/c/${chat.id}`}
                      className="flex-1 text-af-dark-primary dark:text-af-light-primary text-base font-medium leading-snug line-clamp-2 group-hover:text-af-accent-600 dark:group-hover:text-af-accent-500 transition duration-200"
                      title={chat.title}
                    >
                      {chat.title}
                    </Link>
                    <div className="pt-0.5 shrink-0">
                      <DeleteChat
                        chatId={chat.id}
                        chats={chats}
                        setChats={setChats}
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-af-dark-primary/70 dark:text-af-light-primary/70">
                    <span className="inline-flex items-center gap-1 text-xs">
                      <ClockIcon size={14} />
                      {formatTimeDifference(new Date(), chat.createdAt)} Ago
                    </span>

                    {sourcesLabel && (
                      <span className="inline-flex items-center gap-1 text-xs border border-light-200 dark:border-dark-200 bg-light-secondary/60 dark:bg-dark-secondary/60 rounded-full px-2 py-0.5">
                        <Globe2Icon size={13} />
                        {sourcesLabel}
                      </span>
                    )}
                    {chat.files.length > 0 && (
                      <span className="inline-flex items-center gap-1 text-xs border border-light-200 dark:border-dark-200 bg-light-secondary/60 dark:bg-dark-secondary/60 rounded-full px-2 py-0.5">
                        <FileText size={13} />
                        {chat.files.length}{' '}
                        {chat.files.length === 1 ? 'file' : 'files'}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

export default function GatedPage() {
  return (
    <PageGate>
      <Page />
    </PageGate>
  );
}
