import type { MetadataRoute } from 'next';
import { createManifest } from '@agent-fabric/core/icons';

export default function manifest(): MetadataRoute.Manifest {
  const base = createManifest('af-rsch', {
    name: 'af-rsch - Agent Fabric Research',
    shortName: 'af-rsch',
    startUrl: '/',
  }) as MetadataRoute.Manifest;

  return {
    ...base,
    description: 'af-rsch is an AI-powered research and answering engine.',
    screenshots: [
      {
        src: '/screenshots/p1.png',
        form_factor: 'wide',
        sizes: '2560x1600',
      },
      {
        src: '/screenshots/p2.png',
        form_factor: 'wide',
        sizes: '2560x1600',
      },
      {
        src: '/screenshots/p1_small.png',
        form_factor: 'narrow',
        sizes: '828x1792',
      },
      {
        src: '/screenshots/p2_small.png',
        form_factor: 'narrow',
        sizes: '828x1792',
      },
    ],
    icons: [
      {
        src: '/favicon.svg',
        sizes: 'any',
        type: 'image/svg+xml',
        purpose: 'any',
      },
      {
        src: '/icons/icon-192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'maskable',
      },
      {
        src: '/icons/icon-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}
