'use client';

import { UIConfigSections } from '@/lib/config/types';
import {
  Button,
  ModelRolesPanel,
  modelRolesApi,
  ProvidersPanel,
  providersApi,
  type ProvidersPanelProps,
  toast,
} from '@agent-fabric/core/ui';
import { motion } from 'framer-motion';
import { ArrowRight, Check } from 'lucide-react';
import Link from 'next/link';
import { useMemo, useState } from 'react';

type ProviderList = Awaited<ReturnType<ProvidersPanelProps['api']['list']>>;

const SetupConfig = ({
  setupState,
  setSetupState,
}: {
  configSections: UIConfigSections;
  setupState: number;
  setSetupState: (state: number) => void;
}) => {
  const [providers, setProviders] = useState<ProviderList | null>(null);
  const [isFinishing, setIsFinishing] = useState(false);

  // The panel reads the list again after each change, which gates the buttons.
  const api = useMemo(() => {
    const base = providersApi();
    return {
      ...base,
      list: async () => {
        const list = await base.list();
        setProviders(list);
        return list;
      },
    };
  }, []);
  const rolesApi = useMemo(() => modelRolesApi(), []);

  const completeSetup = async (destination?: string) => {
    try {
      setIsFinishing(true);
      const res = await fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ setupComplete: { value: true } }),
      });

      if (!res.ok) throw new Error('Failed to complete setup');

      if (destination) {
        window.location.assign(destination);
      } else {
        window.location.reload();
      }
    } catch (error) {
      console.error('Error completing setup:', error);
      toast.error('Failed to complete setup');
      setIsFinishing(false);
    }
  };

  const hasProviders = Boolean(
    providers?.some((provider) => provider.chatModels?.length),
  );

  return (
    <div className="w-11/12 md:w-4/5 lg:w-2/3 mx-auto px-2 sm:px-4 md:px-6 flex flex-col space-y-6">
      {setupState === 2 && (
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{
            opacity: 1,
            y: 0,
            transition: { duration: 0.5, delay: 0.1 },
          }}
          className="w-full h-5/6 bg-light-primary dark:bg-dark-primary border border-light-200 dark:border-dark-200 rounded-xl shadow-sm flex flex-col overflow-hidden"
        >
          <div className="flex-1 overflow-y-auto px-3 sm:px-4 md:px-6 py-4 md:py-6">
            <ProvidersPanel api={api} />
          </div>
        </motion.div>
      )}

      {setupState === 3 && (
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{
            opacity: 1,
            y: 0,
            transition: { duration: 0.5, delay: 0.1 },
          }}
          className="w-full h-5/6 bg-light-primary dark:bg-dark-primary border border-light-200 dark:border-dark-200 rounded-xl shadow-sm flex flex-col overflow-hidden"
        >
          <div className="flex-1 overflow-y-auto px-3 sm:px-4 md:px-6 py-4 md:py-6">
            <ModelRolesPanel api={rolesApi} providersApi={api} />
          </div>
        </motion.div>
      )}

      <div className="flex flex-row items-center justify-between gap-2 pt-2">
        {setupState === 2 && !hasProviders ? (
          <div className="flex items-center gap-3">
            <Button
              type="button"
              variant="secondary"
              onClick={() => void completeSetup()}
              disabled={isFinishing}
            >
              Skip
            </Button>
            <Link
              href="/settings"
              onClick={(e) => {
                e.preventDefault();
                void completeSetup('/settings');
              }}
              className="text-sm font-medium text-af-dark-primary/70 dark:text-af-light-primary/70 hover:text-af-dark-primary dark:hover:text-af-light-primary underline underline-offset-4"
            >
              Settings
            </Link>
          </div>
        ) : (
          <span />
        )}
        {setupState === 2 && (
          <motion.div
            initial={{ opacity: 0, x: 10 }}
            animate={{
              opacity: 1,
              x: 0,
              transition: { duration: 0.5 },
            }}
          >
            <Button
              type="button"
              variant="primary"
              onClick={() => {
                setSetupState(3);
              }}
              disabled={!hasProviders}
              className="gap-1.5 md:gap-2"
            >
              <span>Next</span>
              <ArrowRight className="w-4 h-4 md:w-5 md:h-5" />
            </Button>
          </motion.div>
        )}
        {setupState === 3 && (
          <motion.div
            initial={{ opacity: 0, x: 10 }}
            animate={{
              opacity: 1,
              x: 0,
              transition: { duration: 0.5 },
            }}
          >
            <Button
              type="button"
              variant="primary"
              onClick={() => void completeSetup()}
              disabled={!hasProviders || isFinishing}
              busy={isFinishing}
              className="gap-1.5 md:gap-2"
            >
              <span>{isFinishing ? 'Finishing...' : 'Finish'}</span>
              <Check className="w-4 h-4 md:w-5 md:h-5" />
            </Button>
          </motion.div>
        )}
      </div>
    </div>
  );
};

export default SetupConfig;
