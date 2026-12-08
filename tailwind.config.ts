import type { Config } from 'tailwindcss';
import { afColors, afPreset } from '@agent-fabric/core/tailwind';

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
  // af-core types its theme colors as `Record<string, unknown>`, which Tailwind's
  // stricter `ResolvableTo<RecursiveKeyValuePair>` preset type rejects.
  presets: [afPreset as unknown as Partial<Config>],
  content: [
    './src/pages/**/*.{js,ts,jsx,tsx,mdx}',
    './src/components/**/*.{js,ts,jsx,tsx,mdx}',
    './src/app/**/*.{js,ts,jsx,tsx,mdx}',
    './node_modules/@agent-fabric/core/dist/**/*.{js,mjs,cjs}',
  ],
  darkMode: 'class',
  theme: {
    extend: {
      borderColor: {
        light: lightScale,
        dark: darkScale,
      },
      colors: {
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