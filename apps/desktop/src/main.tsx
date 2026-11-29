import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import './styles.css';
import { cleanupDevServiceWorkers } from './utils/serviceWorker';

if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  if (import.meta.env.PROD && !('__TAURI_INTERNALS__' in window)) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => {
        // Service worker registration is optional in non-secure environments
      });
    });
  } else if (import.meta.env.DEV) {
    void cleanupDevServiceWorkers();
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
