'use client';
import { ThemeProvider } from '@agent-fabric/core/ui';

const ThemeProviderComponent = ({
  children,
}: {
  children: React.ReactNode;
}) => {
  return (
    <ThemeProvider darkMode="class" defaultMode="dark">
      {children}
    </ThemeProvider>
  );
};

export default ThemeProviderComponent;
