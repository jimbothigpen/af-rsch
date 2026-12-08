'use client';

import { AppShell } from '@agent-fabric/core/ui';
import type { NavItem } from '@agent-fabric/core/ui';
import {
  BookMarked,
  BookOpenText,
  Home,
  Plus,
  Search,
  Smartphone,
} from 'lucide-react';
import Link from 'next/link';
import { useSelectedLayoutSegments } from 'next/navigation';
import React, { useEffect, useState } from 'react';
import SettingsDialogue from './Settings/SettingsDialogue';
import ThemeToggleButton from './theme/ThemeToggleButton';

const Sidebar = ({ children }: { children: React.ReactNode }) => {
  const segments = useSelectedLayoutSegments();
  const [collapsed, setCollapsed] = useState<boolean>(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState<boolean>(false);
  const [authUser, setAuthUser] = useState<{
    username: string;
    email?: string | null;
    name: string | null;
    role: string;
  } | null>(null);

  useEffect(() => {
    fetch('/api/auth/me')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.oidcEnabled && data?.authenticated && data?.user) {
          setAuthUser(data.user);
        }
      })
      .catch(() => undefined);
  }, []);

  const items: NavItem[] = [
    {
      id: 'home',
      label: 'Home',
      href: '/',
      icon: <Home size={18} />,
    },
    {
      id: 'search',
      label: 'Search',
      href: '/search',
      icon: <Search size={18} />,
    },
    {
      id: 'library',
      label: 'Library',
      href: '/library',
      icon: <BookOpenText size={18} />,
    },
    {
      id: 'research',
      label: 'Research',
      href: '/research',
      icon: <BookMarked size={18} />,
    },
  ];

  const activeId = segments.includes('search')
    ? 'search'
    : segments.includes('library')
      ? 'library'
      : segments.includes('research')
        ? 'research'
        : 'home';

  const handleLogout = () => {
    fetch('/api/auth/logout', { method: 'POST' }).then(() => {
      window.location.href = '/';
    });
  };

  const controls = (
    <div className="flex items-center gap-1">
      <ThemeToggleButton size={18} />
      <a
        href="/api/downloads/android"
        title="Download Android App (APK)"
        aria-label="Download Android App (APK)"
        className="p-2 rounded-lg text-black/65 dark:text-white/65 hover:text-sky-600 dark:hover:text-sky-400 hover:bg-light-200 hover:dark:bg-dark-200 transition duration-200"
      >
        <Smartphone size={18} />
      </a>
    </div>
  );

  return (
    <>
      <AppShell
        items={items}
        activeId={activeId}
        collapsed={collapsed}
        onToggleSidebar={() => setCollapsed((c) => !c)}
        sidebarHeader={
          <Link
            href="/"
            aria-label="New chat"
            title="New chat"
            className="inline-flex items-center gap-1.5 rounded-af bg-light-200 px-2.5 py-1.5 text-sm text-black/70 hover:bg-light-300 dark:bg-dark-200 dark:text-white/70 dark:hover:bg-dark-300 transition"
          >
            <Plus size={16} />
            {!collapsed && <span className="truncate">New chat</span>}
          </Link>
        }
        topbar={controls}
        sidebarFooter={controls}
        userLabel={
          authUser
            ? authUser.name || authUser.email || authUser.username
            : undefined
        }
        onLogout={handleLogout}
        onOpenSettings={() => setIsSettingsOpen(true)}
      >
        <div className="max-w-screen-lg lg:mx-auto mx-4">{children}</div>
      </AppShell>

      {isSettingsOpen && (
        <SettingsDialogue
          isOpen={isSettingsOpen}
          setIsOpen={setIsSettingsOpen}
        />
      )}
    </>
  );
};

export default Sidebar;