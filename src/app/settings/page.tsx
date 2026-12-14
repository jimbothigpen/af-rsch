'use client';

import { useRouter } from 'next/navigation';
import SettingsDialogue from '@/components/Settings/SettingsDialogue';

export default function SettingsPage() {
  const router = useRouter();

  return (
    <SettingsDialogue
      isOpen={true}
      setIsOpen={(open) => {
        if (!open) {
          router.push('/');
        }
      }}
    />
  );
}
