'use client';

import { useEffect } from 'react';

/**
 * Registers the lightweight `/sw.js` Service Worker so Android/iOS/Desktop browsers
 * offer native "Install App" / "Add to Home Screen" PWA support with standalone chrome
 * and Web Share Target routing.
 */
export default function PwaRegistrar() {
  useEffect(() => {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
      return;
    }
    const register = () => {
      navigator.serviceWorker
        .register('/sw.js', { scope: '/' })
        .catch(() => undefined);
    };
    if (document.readyState === 'complete') {
      register();
    } else {
      window.addEventListener('load', register, { once: true });
      return () => window.removeEventListener('load', register);
    }
  }, []);

  return null;
}
