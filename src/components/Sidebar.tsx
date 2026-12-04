'use client';

import { cn } from '@/lib/utils';
import {
  BookMarked,
  BookOpenText,
  Home,
  LogOut,
  Search,
  Smartphone,
  SquarePen,
  Settings,
  Plus,
  ArrowLeft,
} from 'lucide-react';
import Link from 'next/link';
import { useSelectedLayoutSegments } from 'next/navigation';
import React, { useEffect, useState, type ReactNode } from 'react';
import Layout from './Layout';
import {
  Description,
  Dialog,
  DialogPanel,
  DialogTitle,
} from '@headlessui/react';
import SettingsButton from './Settings/SettingsButton';
import ThemeToggleButton from './theme/ThemeToggleButton';

const VerticalIconContainer = ({ children }: { children: ReactNode }) => {
  return <div className="flex flex-col items-center w-full">{children}</div>;
};

const Sidebar = ({ children }: { children: React.ReactNode }) => {
  const segments = useSelectedLayoutSegments();
  const [isOpen, setIsOpen] = useState<boolean>(true);
  const [authUser, setAuthUser] = useState<{
    username: string;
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

  const navLinks = [
    {
      icon: Home,
      href: '/',
      active: segments.length === 0 || segments.includes('c'),
      label: 'Home',
    },
    {
      icon: Search,
      href: '/search',
      active: segments.includes('search'),
      label: 'Search',
    },
    {
      icon: BookOpenText,
      href: '/library',
      active: segments.includes('library'),
      label: 'Library',
    },
    {
      icon: BookMarked,
      href: '/research',
      active: segments.includes('research'),
      label: 'Research',
    },
  ];

  return (
    <div>
      <div className="hidden lg:fixed lg:inset-y-0 lg:z-50 lg:flex lg:w-[72px] lg:flex-col border-r border-light-200 dark:border-dark-200">
        <div className="flex grow flex-col items-center justify-between gap-y-5 overflow-y-auto bg-light-secondary dark:bg-dark-secondary px-2 py-8 shadow-sm shadow-light-200/10 dark:shadow-black/25">
          <Link
            className="p-2.5 rounded-full bg-light-200 text-black/70 dark:bg-dark-200 dark:text-white/70 hover:opacity-70 hover:scale-105 transition duration-200"
            href="/"
          >
            <Plus size={19} className="cursor-pointer" />
          </Link>
          <VerticalIconContainer>
            {navLinks.map((link, i) => (
              <Link
                key={i}
                href={link.href}
                className={cn(
                  'relative flex flex-col items-center justify-center space-y-0.5 cursor-pointer w-full py-2 rounded-lg',
                  link.active
                    ? 'text-sky-600 dark:text-sky-400'
                    : 'text-black/60 dark:text-white/60',
                )}
              >
                <div
                  className={cn(
                    link.active && 'bg-sky-500/10',
                    'group rounded-lg hover:bg-light-200 hover:dark:bg-dark-200 transition duration-200',
                  )}
                >
                  <link.icon
                    size={22}
                    className={cn(
                      !link.active && 'group-hover:scale-105',
                      'transition duration-200 m-1.5',
                    )}
                  />
                </div>
                <p
                  className={cn(
                    link.active
                      ? 'text-sky-600 dark:text-sky-400 font-medium'
                      : 'text-black/60 dark:text-white/60',
                    'text-[10px]',
                  )}
                >
                  {link.label}
                </p>
              </Link>
            ))}
          </VerticalIconContainer>

          <div className="flex flex-col items-center space-y-3">
            {authUser && (
              <div className="flex flex-col items-center space-y-2">
                <div
                  title={`${authUser.name || authUser.username} (${authUser.role})`}
                  className="h-8 w-8 rounded-full bg-sky-500/20 text-sky-600 dark:text-sky-300 flex items-center justify-center text-xs font-semibold uppercase select-none"
                >
                  {(authUser.name || authUser.username).slice(0, 2)}
                </div>
                <a
                  href="/api/auth/logout"
                  title="Sign out"
                  className="p-1.5 rounded-lg text-black/60 dark:text-white/60 hover:bg-light-200 hover:dark:bg-dark-200 transition"
                >
                  <LogOut size={16} />
                </a>
              </div>
            )}
            <a
              href="/api/downloads/android"
              title="Download Android App (APK)"
              aria-label="Download Android App (APK)"
              className="p-2 rounded-lg text-black/65 dark:text-white/65 hover:text-sky-600 dark:hover:text-sky-400 hover:bg-light-200 hover:dark:bg-dark-200 transition duration-200"
            >
              <Smartphone size={19} />
            </a>
            <ThemeToggleButton size={19} />
            <SettingsButton />
          </div>
        </div>
      </div>

      <div className="fixed bottom-0 w-full z-50 flex flex-row items-center gap-x-6 bg-light-secondary dark:bg-dark-secondary border-t border-light-200 dark:border-dark-200 px-4 py-3 shadow-sm lg:hidden">
        {navLinks.map((link, i) => (
          <Link
            href={link.href}
            key={i}
            className={cn(
              'relative flex flex-col items-center space-y-1 text-center w-full',
              link.active
                ? 'text-sky-600 dark:text-sky-400 font-medium'
                : 'text-black/65 dark:text-white/65',
            )}
          >
            {link.active && (
              <div className="absolute top-0 -mt-3 h-0.5 w-full rounded-b-lg bg-sky-500" />
            )}
            <link.icon size={20} />
            <p className="text-[11px]">{link.label}</p>
          </Link>
        ))}
      </div>

      <Layout>{children}</Layout>
    </div>
  );
};

export default Sidebar;
