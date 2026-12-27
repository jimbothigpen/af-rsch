import { Dialog, DialogPanel } from '@headlessui/react';
import { LocalUsersPanel } from '@agent-fabric/core/ui';
import {
  ArrowLeft,
  Bot,
  BrainCog,
  ChevronLeft,
  Database,
  GitBranch,
  Globe,
  KeyRound,
  Plug,
  Search,
  Shield,
  Sliders,
  ToggleRight,
  Users,
} from 'lucide-react';
import Preferences from './Sections/Preferences';
import { motion } from 'framer-motion';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import Loader from '../ui/Loader';
import { cn } from '@/lib/utils';
import Models from './Sections/Models/Section';
import ModelRoles from './Sections/ModelRoles';
import SearchSection from './Sections/Search';
import Scraping from './Sections/Scraping';
import Infrastructure from './Sections/Infrastructure';
import Authentication from './Sections/Authentication';
import ApiKeys from './Sections/ApiKeys';
import ExternalMcp from './Sections/ExternalMcp';
import Select from '@/components/ui/Select';
import Personalization from './Sections/Personalization';
import ConfigAssistantSection from './ConfigAssistantSection';

const sections = [
  {
    key: 'preferences',
    name: 'Preferences',
    description: 'Customize your application preferences.',
    icon: Sliders,
    component: Preferences,
    dataAdd: 'preferences',
    adminOnly: false,
  },
  {
    key: 'personalization',
    name: 'Personalization',
    description: 'Customize the behavior and tone of the model.',
    icon: ToggleRight,
    component: Personalization,
    dataAdd: 'personalization',
    adminOnly: false,
  },
  {
    key: 'apiKeys',
    name: 'API Keys & MCP',
    description: 'Create scoped API keys and connect external MCP clients.',
    icon: KeyRound,
    component: ApiKeys,
    dataAdd: 'apiKeys',
    adminOnly: false,
  },
  {
    key: 'models',
    name: 'Models',
    description: 'Connect to AI services and manage connections.',
    icon: BrainCog,
    component: Models,
    dataAdd: 'modelProviders',
    adminOnly: true,
  },
  {
    key: 'modelRoles',
    name: 'Model Roles',
    description: 'Assign specialist models and ordered fallback chains per pipeline role.',
    icon: GitBranch,
    component: ModelRoles,
    dataAdd: 'modelRoles',
    adminOnly: true,
  },
  {
    key: 'search',
    name: 'Search',
    description: 'Manage search settings.',
    icon: Search,
    component: SearchSection,
    dataAdd: 'search',
    adminOnly: true,
  },
  {
    key: 'scraping',
    name: 'Scraping / Crawl4AI',
    description: 'Configure Crawl4AI or fallback web scraping backends.',
    icon: Globe,
    component: Scraping,
    dataAdd: 'scraping',
    adminOnly: true,
  },
  {
    key: 'externalMcp',
    name: 'External MCP',
    description: 'Configure global and personal MCP servers and default tools.',
    icon: Plug,
    component: ExternalMcp,
    dataAdd: 'externalMcp',
    adminOnly: false,
  },
  {
    key: 'infrastructure',
    name: 'Infrastructure',
    description: 'Configure PostgreSQL, Redis Sentinel, and S3 object storage.',
    icon: Database,
    component: Infrastructure,
    dataAdd: 'infrastructure',
    adminOnly: true,
  },
  {
    key: 'authentication',
    name: 'Authentication',
    description: 'Configure OIDC single sign-on and role-based access control.',
    icon: Shield,
    component: Authentication,
    dataAdd: 'authentication',
    adminOnly: true,
  },
  {
    key: 'localUsers',
    name: 'Local Users',
    description: 'Manage local user accounts, roles, and passwords.',
    icon: Users,
    component: null,
    dataAdd: 'localUsers',
    adminOnly: true,
    requiresLocalAuth: true,
  },
  {
    key: 'configAssistant',
    name: 'Config Assistant',
    description: 'Describe a settings change and confirm the exact diff before applying.',
    icon: Bot,
    component: ConfigAssistantSection,
    dataAdd: 'configAssistant',
    adminOnly: true,
  },
];

const SettingsDialogue = ({
  isOpen,
  setIsOpen,
}: {
  isOpen: boolean;
  setIsOpen: (active: boolean) => void;
}) => {
  const [isLoading, setIsLoading] = useState(true);
  const [config, setConfig] = useState<any>(null);
  const [localEnabled, setLocalEnabled] = useState(false);
  const [currentUserId, setCurrentUserId] = useState<string | undefined>(
    undefined,
  );
  const [meRole, setMeRole] = useState<string | undefined>(undefined);
  const [activeSection, setActiveSection] = useState<string>(sections[0].key);
  const [selectedSection, setSelectedSection] = useState(sections[0]);

  const isAdmin =
    meRole !== undefined
      ? meRole === 'admin'
      : !config?.oidcEnabled || config?.role === 'admin';
  const visibleSections = useMemo(
    () =>
      sections.filter(
        (s) =>
          (!s.adminOnly || isAdmin) &&
          (!s.requiresLocalAuth || localEnabled),
      ),
    [isAdmin, localEnabled],
  );

  useEffect(() => {
    setSelectedSection(
      visibleSections.find((s) => s.key === activeSection) ||
        visibleSections[0],
    );
  }, [activeSection, visibleSections]);

  useEffect(() => {
    if (isOpen) {
      const fetchConfig = async () => {
        try {
          const [cfgRes, capRes, meRes] = await Promise.all([
            fetch('/api/config', {
              method: 'GET',
              headers: {
                'Content-Type': 'application/json',
              },
            }),
            fetch('/api/auth/capabilities', { cache: 'no-store' }).catch(
              () => null,
            ),
            fetch('/api/auth/me', { cache: 'no-store' }).catch(() => null),
          ]);

          const data = await cfgRes.json();
          setConfig(data);

          if (capRes?.ok) {
            const cap = await capRes.json().catch(() => null);
            setLocalEnabled(Boolean(cap?.localEnabled));
          }
          if (meRes?.ok) {
            const me = await meRes.json().catch(() => null);
            if (me?.openDev) {
              setMeRole('admin');
            } else if (me?.authenticated && me?.user) {
              setCurrentUserId(me.user.id || me.user.username);
              setMeRole(me.user.role);
            }
          }
        } catch (error) {
          console.error('Error fetching config:', error);
          toast.error('Failed to load configuration.');
        } finally {
          setIsLoading(false);
        }
      };

      fetchConfig();
    }
  }, [isOpen]);

  return (
    <Dialog
      open={isOpen}
      onClose={() => setIsOpen(false)}
      className="relative z-50"
    >
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.1 }}
        className="fixed inset-0 flex w-screen items-center justify-center p-4 bg-af-dark-primary/30 backdrop-blur-sm h-screen"
      >
        <DialogPanel className="space-y-4 border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary backdrop-blur-lg rounded-xl h-full w-full md:h-5/6 md:w-11/12 lg:h-4/5 lg:w-3/4 overflow-hidden flex flex-col">
          {isLoading ? (
            <div className="flex items-center justify-center h-full w-full">
              <Loader />
            </div>
          ) : (
            <div className="flex flex-1 inset-0 h-full overflow-hidden">
              <div className="hidden lg:flex flex-col justify-between w-60 border-r border-light-200 dark:border-dark-200 h-full px-3 pt-3 overflow-y-auto">
                <div className="flex flex-col">
                  <button
                    onClick={() => setIsOpen(false)}
                    className="group flex flex-row items-center hover:bg-light-200 hover:dark:bg-dark-200 p-2 rounded-lg"
                  >
                    <ChevronLeft
                      size={18}
                      className="text-af-dark-primary/50 dark:text-af-light-primary/50 group-hover:text-af-dark-primary/70 group-hover:dark:text-af-light-primary/70"
                    />
                    <p className="text-af-dark-primary/50 dark:text-af-light-primary/50 group-hover:text-af-dark-primary/70 group-hover:dark:text-af-light-primary/70 text-sm">
                      Back
                    </p>
                  </button>

                  <div className="flex flex-col items-start space-y-1 mt-8">
                    {visibleSections.map((section) => (
                      <button
                        key={section.dataAdd}
                        className={cn(
                          `flex flex-row items-center space-x-2 px-2 py-1.5 rounded-lg w-full text-sm hover:bg-light-200 hover:dark:bg-dark-200 transition duration-200 active:scale-95`,
                          activeSection === section.key
                            ? 'bg-light-200 dark:bg-dark-200 text-af-dark-primary/90 dark:text-af-light-primary/90'
                            : ' text-af-dark-primary/70 dark:text-af-light-primary/70',
                        )}
                        onClick={() => setActiveSection(section.key)}
                      >
                        <section.icon size={17} />
                        <p>{section.name}</p>
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex flex-col space-y-1 py-4 px-2">
                  <p className="text-xs text-af-dark-primary/70 dark:text-af-light-primary/70">
                    Version: {process.env.NEXT_PUBLIC_VERSION}
                  </p>
                </div>
              </div>
              <div className="w-full flex flex-col overflow-hidden">
                <div className="flex flex-row lg:hidden w-full justify-between px-5 my-4 flex-shrink-0">
                  <button
                    onClick={() => setIsOpen(false)}
                    className="group flex flex-row items-center hover:bg-light-200 hover:dark:bg-dark-200 rounded-lg mr-auto"
                  >
                    <ArrowLeft
                      size={18}
                      className="text-af-dark-primary/50 dark:text-af-light-primary/50 group-hover:text-af-dark-primary/70 group-hover:dark:text-af-light-primary/70"
                    />
                  </button>
                  <Select
                    options={visibleSections.map((section) => {
                      return {
                        value: section.key,
                        key: section.key,
                        label: section.name,
                      };
                    })}
                    value={activeSection}
                    onChange={(e) => {
                      setActiveSection(e.target.value);
                    }}
                    className="!text-xs lg:!text-sm"
                  />
                </div>
                {(selectedSection.component ||
                  selectedSection.key === 'localUsers') && (
                  <div className="flex flex-1 flex-col overflow-hidden">
                    <div className="border-b border-light-200/60 px-6 pb-6 lg:pt-6 dark:border-dark-200/60 flex-shrink-0">
                      <div className="flex flex-col">
                        <h4 className="font-medium text-af-dark-primary dark:text-af-light-primary text-sm lg:text-sm">
                          {selectedSection.name}
                        </h4>
                        <p className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
                          {selectedSection.description}
                        </p>
                      </div>
                    </div>
                    <div className="flex-1 overflow-y-auto">
                      {selectedSection.key === 'localUsers' ? (
                        <div className="p-6">
                          <LocalUsersPanel
                            localEnabled={localEnabled}
                            isAdmin={isAdmin}
                            canChangeOwnPassword
                            currentUserId={currentUserId}
                            baseUrl="/api/auth/local-users"
                          />
                        </div>
                      ) : (
                        selectedSection.component && (
                          <selectedSection.component
                            fields={config.fields[selectedSection.dataAdd]}
                            values={
                              selectedSection.key === 'configAssistant'
                                ? config.values
                                : config.values[selectedSection.dataAdd]
                            }
                          />
                        )
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </DialogPanel>
      </motion.div>
    </Dialog>
  );
};

export default SettingsDialogue;
