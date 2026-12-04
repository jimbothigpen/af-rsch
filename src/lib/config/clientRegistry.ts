'use client';

import { normalizeMeasurementUnits } from './measurementUnits';

const getClientConfig = (key: string, defaultVal?: any) => {
  return localStorage.getItem(key) ?? defaultVal ?? undefined;
};

export const getTheme = () => getClientConfig('theme', 'dark');

export const getAutoMediaSearch = () =>
  getClientConfig('autoMediaSearch', 'true') === 'true';

export const getMeasurementUnits = () =>
  normalizeMeasurementUnits(getClientConfig('measurementUnits', 'auto'));

export const getSystemInstructions = () =>
  getClientConfig('systemInstructions', '');
