import { useCallback, useEffect, useState } from 'react';

import {
  applyTheme,
  readThemePreference,
  THEME_STORAGE_KEY,
  themePreference,
} from './theme.ts';
import type { ThemePreference } from './theme.ts';

export function useTheme() {
  const [preference, setPreference] = useState(readThemePreference);
  useEffect(() => {
    const followStorage = (event: StorageEvent) => {
      if (event.key !== THEME_STORAGE_KEY && event.key !== null) {
        return;
      }
      const next = readThemePreference();
      applyTheme(next);
      setPreference(next);
    };
    window.addEventListener('storage', followStorage);
    return () => window.removeEventListener('storage', followStorage);
  }, []);
  const change = useCallback((value: ThemePreference) => {
    const next = themePreference(value);
    applyTheme(next);
    setPreference(next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {}
  }, []);
  return { preference, change };
}
