import { Button } from '@agent-fabric/core/ui';
import { Repeat } from 'lucide-react';

const Rewrite = ({
  rewrite,
  messageId,
}: {
  rewrite: (messageId: string) => void;
  messageId: string;
}) => {
  return (
    <Button
      type="button"
      variant="secondary"
      size="sm"
      aria-label="Rewrite answer"
      title="Rewrite answer"
      onClick={() => rewrite(messageId)}
      className="rounded-full p-2"
    >
      <Repeat size={16} aria-hidden="true" />
    </Button>
  );
};
export default Rewrite;
