import { createRoot } from 'react-dom/client';
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import './styles.css';
import { bootstrapSession } from './api.ts';
import { App } from './App';
import { applyTheme, readThemePreference } from './theme.ts';

applyTheme(readThemePreference());
// Consume the fragment synchronously, before any request or React work.
const session = bootstrapSession();
createRoot(document.getElementById('root')!).render(<App session={session} />);
