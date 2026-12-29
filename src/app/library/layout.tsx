import type { Metadata } from 'next';
import React from 'react';
import { pageMetadata } from '@agent-fabric/core/icons';

export const metadata: Metadata = pageMetadata('Library');

const Layout = ({ children }: { children: React.ReactNode }) => {
  return <div>{children}</div>;
};

export default Layout;
