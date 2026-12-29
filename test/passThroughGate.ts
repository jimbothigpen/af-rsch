import type { ReactNode } from 'react';

/**
 * Stands in for `@/components/Auth/PageGate` where a test renders a page's own
 * content; `page-gate.test.ts` covers the gate.
 */
export const PAGE_GATE = '@/components/Auth/PageGate';
export const passThroughGate = {
  __esModule: true,
  default: ({ children }: { children?: ReactNode }) => children,
};
