import { Player } from './player';
import { createRoot } from 'react-dom/client';
import { App } from './app';
import { applyTheme } from './theme';
import './style.css';
import './preview.css';

// Until the header says the person's look, the device's (light or dark) with YouEye's colours.
applyTheme(null);

createRoot(document.getElementById('root')!).render(<Player><App /></Player>);

// The installed app's worker (it keeps only the files that are the same for everyone; see pwa-cache-policy.ts).
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {}); });
}
