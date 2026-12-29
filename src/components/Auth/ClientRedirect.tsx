'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

/** A redirect that waits for the gate around it. */
export default function ClientRedirect({ to }: { to: string }) {
  const router = useRouter();
  useEffect(() => router.replace(to), [router, to]);
  return null;
}
