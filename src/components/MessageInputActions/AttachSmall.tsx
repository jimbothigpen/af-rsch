import { Button, DataTable, Input } from '@agent-fabric/core/ui';
import { Popover, PopoverButton, PopoverPanel } from '@headlessui/react';
import { File, LoaderCircle, Paperclip, Plus, Trash } from 'lucide-react';
import { useId, useState } from 'react';
import { useChat, type File as ChatFile } from '@/lib/hooks/useChat';
import { AnimatePresence } from 'motion/react';
import { motion } from 'framer-motion';
import { toast } from 'sonner';

const AttachSmall = () => {
  const { files, setFiles, setFileIds, fileIds } = useChat();

  const [loading, setLoading] = useState(false);
  const fileId = useId();

  const handleChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selectedFiles = e.target.files;

    if (!selectedFiles?.length) {
      return;
    }

    setLoading(true);

    try {
      const data = new FormData();

      for (let i = 0; i < selectedFiles.length; i++) {
        data.append('files', selectedFiles[i]);
      }

      const embeddingModelProvider = localStorage.getItem(
        'embeddingModelProviderId',
      );
      const embeddingModel = localStorage.getItem('embeddingModelKey');

      if (!embeddingModelProvider || !embeddingModel) {
        throw new Error('Please select an embedding model before uploading.');
      }

      data.append('embedding_model_provider_id', embeddingModelProvider);
      data.append('embedding_model_key', embeddingModel);

      const res = await fetch(`/api/uploads`, {
        method: 'POST',
        body: data,
      });

      const resData = await res.json().catch(() => ({}));

      if (!res.ok) {
        throw new Error(resData.message || 'Failed to upload file(s).');
      }

      if (!Array.isArray(resData.files)) {
        throw new Error('Invalid upload response from server.');
      }

      setFiles([...files, ...resData.files]);
      setFileIds([
        ...fileIds,
        ...resData.files.map((file: any) => file.fileId),
      ]);
    } catch (err: any) {
      toast(err?.message || 'Failed to upload file(s).');
    } finally {
      setLoading(false);
      e.target.value = '';
    }
  };

  const columns = [
    {
      key: 'fileName',
      header: 'File',
      render: (file: ChatFile) => (
        <p className="text-af-dark-primary/70 dark:text-af-light-primary/70 text-xs">
          {file.fileName.length > 25
            ? file.fileName.replace(/\.\w+$/, '').substring(0, 25) +
              '...' +
              file.fileExtension
            : file.fileName}
        </p>
      ),
    },
  ];

  return loading ? (
    <div className="flex flex-row items-center justify-between space-x-1 p-1 ">
      <LoaderCircle size={20} className="animate-spin" />
    </div>
  ) : files.length > 0 ? (
    <Popover className="max-w-60 md:max-w-md lg:max-w-lg">
      {({ open }) => (
        <>
          <PopoverButton
            as={Button}
            variant="secondary"
            type="button"
            aria-label="Attached files"
            className="p-2"
          >
            <File size={16} />
          </PopoverButton>
          <AnimatePresence>
            {open && (
              <PopoverPanel
                className="absolute z-10 w-64 md:w-80 bottom-14"
                static
              >
                <motion.div
                  initial={{ opacity: 0, scale: 0.9 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.9 }}
                  transition={{ duration: 0.1, ease: 'easeOut' }}
                  className="origin-bottom-left bg-light-primary dark:bg-dark-primary border rounded-md border-light-200 dark:border-dark-200 w-full max-h-52 md:max-h-none overflow-y-auto flex flex-col"
                >
                  <div className="flex flex-row items-center justify-between px-3 py-2">
                    <h4 className="text-af-dark-primary/70 dark:text-af-light-primary/70 font-medium text-sm">
                      Attached files
                    </h4>
                    <div className="flex flex-row items-center space-x-4">
                      <Input
                        id={fileId}
                        type="file"
                        wrapperClassName="hidden"
                        aria-label="Attach files"
                        onChange={handleChange}
                        accept=".pdf,.docx,.txt,.mp3,.wav,.m4a,.ogg,.webm"
                        multiple
                      />
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => (document.getElementById(fileId) as HTMLInputElement | null)?.click()}
                      >
                        <Plus size={16} />
                        <p className="text-xs">Add</p>
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          setFiles([]);
                          setFileIds([]);
                        }}
                      >
                        <Trash size={13} />
                        <p className="text-xs">Clear</p>
                      </Button>
                    </div>
                  </div>
                  <div className="h-px mx-2 bg-af-light-primary/10" />
                  <DataTable columns={columns} rows={files} />
                </motion.div>
              </PopoverPanel>
            )}
          </AnimatePresence>
        </>
      )}
    </Popover>
  ) : (
    <>
      <Input
        id={fileId}
        type="file"
        wrapperClassName="hidden"
        aria-label="Attach files"
        onChange={handleChange}
        accept=".pdf,.docx,.txt,.mp3,.wav,.m4a,.ogg,.webm"
        multiple
      />
      <Button
        type="button"
        variant="secondary"
        aria-label="Attach files"
        onClick={() => (document.getElementById(fileId) as HTMLInputElement | null)?.click()}
        className="p-2"
      >
        <Paperclip size={16} />
      </Button>
    </>
  );
};

export default AttachSmall;
