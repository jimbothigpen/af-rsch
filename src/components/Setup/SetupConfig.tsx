import { UIConfigSections } from '@/lib/config/types';
import {
  ModelRolesPanel,
  modelRolesApi,
  ProvidersPanel,
  providersApi,
  type ProvidersPanelProps,
} from '@agent-fabric/core/ui';
import { motion } from 'framer-motion';
import { ArrowRight, Check } from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';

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

  const handleFinish = async () => {
    try {
      setIsFinishing(true);
      const res = await fetch('/api/config/setup-complete', {
        method: 'POST',
      });

      if (!res.ok) throw new Error('Failed to complete setup');

      window.location.reload();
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

      <div className="flex flex-row items-center justify-between pt-2">
        <a></a>
        {setupState === 2 && (
          <motion.button
            initial={{ opacity: 0, x: 10 }}
            animate={{
              opacity: 1,
              x: 0,
              transition: { duration: 0.5 },
            }}
            onClick={() => {
              setSetupState(3);
            }}
            disabled={!hasProviders}
            className="flex flex-row items-center gap-1.5 md:gap-2 px-3 md:px-5 py-2 md:py-2.5 rounded-lg bg-af-accent-500 text-af-light-primary hover:bg-af-accent-600 active:scale-95 transition-all duration-200 font-medium text-xs sm:text-sm disabled:bg-light-200 dark:disabled:bg-dark-200 disabled:text-af-dark-primary/40 dark:disabled:text-af-light-primary/40 disabled:cursor-not-allowed disabled:active:scale-100"
          >
            <span>Next</span>
            <ArrowRight className="w-4 h-4 md:w-5 md:h-5" />
          </motion.button>
        )}
        {setupState === 3 && (
          <motion.button
            initial={{ opacity: 0, x: 10 }}
            animate={{
              opacity: 1,
              x: 0,
              transition: { duration: 0.5 },
            }}
            onClick={handleFinish}
            disabled={!hasProviders || isFinishing}
            className="flex flex-row items-center gap-1.5 md:gap-2 px-3 md:px-5 py-2 md:py-2.5 rounded-lg bg-af-accent-500 text-af-light-primary hover:bg-af-accent-600 active:scale-95 transition-all duration-200 font-medium text-xs sm:text-sm disabled:bg-light-200 dark:disabled:bg-dark-200 disabled:text-af-dark-primary/40 dark:disabled:text-af-light-primary/40 disabled:cursor-not-allowed disabled:active:scale-100"
          >
            <span>{isFinishing ? 'Finishing...' : 'Finish'}</span>
            <Check className="w-4 h-4 md:w-5 md:h-5" />
          </motion.button>
        )}
      </div>
    </div>
  );
};

export default SetupConfig;
