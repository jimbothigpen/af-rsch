import { Trash } from 'lucide-react';
import { ConfirmDialog } from '@agent-fabric/core/ui';
import { useState } from 'react';
import { toast } from 'sonner';
import type { Chat } from '@/app/library/page';

const DeleteChat = ({
  chatId,
  chats,
  setChats,
  redirect = false,
}: {
  chatId: string;
  chats: Chat[];
  setChats: (chats: Chat[]) => void;
  redirect?: boolean;
}) => {
  const [confirmationDialogOpen, setConfirmationDialogOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const chatTitle = chats.find((chat) => chat.id === chatId)?.title || chatId;

  const handleDelete = async () => {
    if (loading) return;
    setLoading(true);
    try {
      const res = await fetch(`/api/chats/${chatId}`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
        },
      });

      if (res.status != 200) {
        throw new Error('Failed to delete chat');
      }

      const newChats = chats.filter((chat) => chat.id !== chatId);
      setChats(newChats);

      if (redirect) {
        window.location.href = '/';
      }
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setConfirmationDialogOpen(false);
      setLoading(false);
    }
  };

  return (
    <>
      <button
        aria-label={`Delete chat "${chatTitle}"`}
        onClick={() => setConfirmationDialogOpen(true)}
        className="bg-transparent text-af-status-error hover:scale-105 transition duration-200"
      >
        <Trash size={17} />
      </button>
      <ConfirmDialog
        open={confirmationDialogOpen}
        title={`Delete chat "${chatTitle}"?`}
        confirmLabel="Delete chat"
        destructive
        busy={loading}
        onConfirm={handleDelete}
        onCancel={() => {
          if (!loading) setConfirmationDialogOpen(false);
        }}
      >
        Are you sure you want to delete chat &quot;{chatTitle}&quot;?
      </ConfirmDialog>
    </>
  );
};

export default DeleteChat;
