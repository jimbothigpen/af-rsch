import type { Config } from 'tailwindcss';
// Direct ESM entry: the package `exports` map only exposes an `import` condition
// for `./tailwind`, which Next's CJS `require`-based Tailwind loader cannot resolve.
import {
  afColors,
  afPreset,
} from './node_modules/@agent-fabric/core/dist/tailwind/index.js';

const lightScale = {
  50: afColors.light.primary,
  100: afColors.light.secondary,
  200: afColors.light['200'],
  300: afColors.light['300'],
};

const darkScale = {
  50: afColors.dark.primary,
  100: afColors.dark.secondary,
  200: afColors.dark['200'],
  300: afColors.dark['300'],
};

const config: Config = {
  content: [
    './src/pages/**/*.{js,ts,jsx,tsx,mdx}',
    './src/components/**/*.{js,ts,jsx,tsx,mdx}',
    './src/app/**/*.{js,ts,jsx,tsx,mdx}',
    './node_modules/@agent-fabric/core/dist/**/*.{js,mjs,cjs}',
  ],
  darkMode: 'class',
  theme: {
    extend: {
      ...afPreset.theme.extend,
      fontFamily: {
        sans: ['var(--font-montserrat)', 'Arial', 'sans-serif'],
        mono: afPreset.theme.extend.fontFamily.mono,
      },
      borderColor: {
        light: lightScale,
        dark: darkScale,
      },
      colors: {
        ...afPreset.theme.extend.colors,
        dark: {
          primary: afColors.dark.primary,
          secondary: afColors.dark.secondary,
          ...darkScale,
        },
        light: {
          primary: afColors.light.primary,
          secondary: afColors.light.secondary,
          ...lightScale,
        },
      },
    },
  },
  plugins: [
    require('@tailwindcss/typography'),
    require('@headlessui/tailwindcss')({ prefix: 'headless' }),
  ],
};

export default config;