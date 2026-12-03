import { useChat } from '@/lib/hooks/useChat';
import {
  Popover,
  PopoverButton,
  PopoverPanel,
  Switch,
} from '@headlessui/react';
import {
  BooksIcon,
  GlobeIcon,
  GraduationCapIcon,
  LockSimpleIcon,
  NetworkIcon,
  PlugsConnectedIcon,
} from '@phosphor-icons/react';
import { AnimatePresence, motion } from 'motion/react';

const sourcesList = [
  {
    name: 'Web',
    key: 'web',
    icon: <GlobeIcon className="h-[16px] w-auto" />,
  },
  {
    name: 'Academic',
    key: 'academic',
    icon: <GraduationCapIcon className="h-[16px] w-auto" />,
  },
  {
    name: 'Social',
    key: 'discussions',
    icon: <NetworkIcon className="h-[16px] w-auto" />,
  },
  {
    name: 'Research KB',
    key: 'research_kb',
    icon: <BooksIcon className="h-[16px] w-auto" />,
  },
];

const Sources = () => {
  const { sources, setSources, mcpServers, mcpServerIds, setMcpServerIds } =
    useChat();

  const toggleMcpServer = (id: string, isRequired: boolean) => {
    if (isRequired) return;
    if (mcpServerIds.includes(id)) {
      const next = mcpServerIds.filter((x) => x !== id);
      setMcpServerIds(next);
      const hasAnyActive =
        next.length > 0 ||
        mcpServers.some((s) => s.scope === 'global_required');
      if (!hasAnyActive && sources.includes('mcp')) {
        setSources(sources.filter((s) => s !== 'mcp'));
      }
    } else {
      setMcpServerIds([...mcpServerIds, id]);
      if (!sources.includes('mcp')) {
        setSources([...sources, 'mcp']);
      }
    }
  };

  const activeMcpCount = mcpServers.filter(
    (s) => s.scope === 'global_required' || mcpServerIds.includes(s.id),
  ).length;

  return (
    <Popover className="relative">
      {({ open }) => (
        <>
          <PopoverButton className="relative flex items-center justify-center active:border-none hover:bg-light-200 hover:dark:bg-dark-200 p-2 rounded-lg focus:outline-none text-black/50 dark:text-white/50 active:scale-95 transition duration-200 hover:text-black dark:hover:text-white">
            <GlobeIcon className="h-[18px] w-auto" />
            {activeMcpCount > 0 && (
              <span
                title={`${activeMcpCount} MCP server${activeMcpCount > 1 ? 's' : ''} attached`}
                className="absolute -top-0.5 -right-0.5 flex h-3.5 min-w-[14px] items-center justify-center rounded-full bg-sky-500 px-1 text-[9px] font-semibold text-white"
              >
                {activeMcpCount}
              </span>
            )}
          </PopoverButton>
          <AnimatePresence>
            {open && (
              <PopoverPanel
                static
                className="absolute z-20 w-72 md:w-[260px] right-0"
              >
                <motion.div
                  initial={{ opacity: 0, scale: 0.9 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.9 }}
                  transition={{ duration: 0.1, ease: 'easeOut' }}
                  className="origin-top-right flex flex-col bg-light-primary dark:bg-dark-primary border rounded-lg border-light-200 dark:border-dark-200 w-full p-1 max-h-[340px] overflow-y-auto shadow-lg"
                >
                  {sourcesList.map((source) => (
                    <div
                      key={source.key}
                      className="flex flex-row justify-between items-center hover:bg-light-100 hover:dark:bg-dark-100 rounded-md py-2.5 px-2 cursor-pointer"
                      onClick={() => {
                        if (!sources.includes(source.key)) {
                          setSources([...sources, source.key]);
                        } else {
                          setSources(sources.filter((s) => s !== source.key));
                        }
                      }}
                    >
                      <div className="flex flex-row items-center space-x-1.5 text-black/80 dark:text-white/80">
                        {source.icon}
                        <p className="text-xs">{source.name}</p>
                      </div>
                      <Switch
                        checked={sources.includes(source.key)}
                        className="group relative flex h-4 w-7 shrink-0 cursor-pointer rounded-full bg-light-200 dark:bg-white/10 p-0.5 duration-200 ease-in-out focus:outline-none transition-colors disabled:opacity-60 disabled:cursor-not-allowed data-[checked]:bg-sky-500 dark:data-[checked]:bg-sky-500"
                      >
                        <span
                          aria-hidden="true"
                          className="pointer-events-none inline-block size-3 translate-x-[1px] group-data-[checked]:translate-x-3 rounded-full bg-white shadow-lg ring-0 transition duration-200 ease-in-out"
                        />
                      </Switch>
                    </div>
                  ))}

                  <div className="my-1 border-t border-light-200 dark:border-dark-200" />
                  <div className="px-2 py-1 flex items-center justify-between">
                    <div className="flex items-center space-x-1 text-[10px] font-medium uppercase tracking-wider text-black/50 dark:text-white/50">
                      <PlugsConnectedIcon className="h-3.5 w-auto" />
                      <span>MCP Servers</span>
                    </div>
                    {activeMcpCount > 0 && (
                      <span className="text-[10px] text-sky-500 font-medium">
                        {activeMcpCount} active
                      </span>
                    )}
                  </div>

                  {mcpServers.length === 0 ? (
                    <p className="px-2 py-2 text-[11px] text-black/45 dark:text-white/45">
                      No MCP servers configured. Add one in Settings → External
                      MCP.
                    </p>
                  ) : (
                    mcpServers.map((srv) => {
                      const isRequired = srv.scope === 'global_required';
                      const isChecked =
                        isRequired || mcpServerIds.includes(srv.id);
                      const badge =
                        srv.scope === 'global_required'
                          ? 'Required'
                          : srv.scope === 'global_optional'
                            ? 'Org'
                            : 'Personal';
                      return (
                        <div
                          key={srv.id}
                          onClick={() => toggleMcpServer(srv.id, isRequired)}
                          className={`flex flex-row justify-between items-center rounded-md py-2 px-2 ${
                            isRequired
                              ? 'opacity-85 cursor-default'
                              : 'hover:bg-light-100 hover:dark:bg-dark-100 cursor-pointer'
                          }`}
                          title={
                            isRequired
                              ? 'Required by administrator for all threads'
                              : `Attach ${srv.name} to this thread`
                          }
                        >
                          <div className="flex flex-col min-w-0 pr-2">
                            <div className="flex items-center space-x-1.5">
                              {isRequired && (
                                <LockSimpleIcon className="h-3 w-3 text-amber-500 shrink-0" />
                              )}
                              <span className="text-xs text-black/85 dark:text-white/85 truncate">
                                {srv.name}
                              </span>
                            </div>
                            <span className="text-[10px] text-black/45 dark:text-white/45">
                              {badge}
                            </span>
                          </div>
                          <Switch
                            checked={isChecked}
                            disabled={isRequired}
                            className="group relative flex h-4 w-7 shrink-0 cursor-pointer rounded-full bg-light-200 dark:bg-white/10 p-0.5 duration-200 ease-in-out focus:outline-none transition-colors disabled:opacity-60 disabled:cursor-not-allowed data-[checked]:bg-sky-500 dark:data-[checked]:bg-sky-500"
                          >
                            <span
                              aria-hidden="true"
                              className="pointer-events-none inline-block size-3 translate-x-[1px] group-data-[checked]:translate-x-3 rounded-full bg-white shadow-lg ring-0 transition duration-200 ease-in-out"
                            />
                          </Switch>
                        </div>
                      );
                    })
                  )}
                </motion.div>
              </PopoverPanel>
            )}
          </AnimatePresence>
        </>
      )}
    </Popover>
  );
};

export default Sources;
