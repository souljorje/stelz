export type ThemePreference = 'system' | 'light' | 'dark';
export const THEME_STORAGE_KEY = 'stelz.ui.theme';

export function themePreference(value: unknown): ThemePreference {
  return value === 'light' || value === 'dark' ? value : 'system';
}

export function readThemePreference(): ThemePreference {
  try {
    return themePreference(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'system';
  }
}

// The stylesheet resolves the system theme and shows the app after this call.
export function applyTheme(preference: ThemePreference) {
  document.documentElement.dataset.theme = preference;
}
