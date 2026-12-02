import React from 'react';
import ReactDOM from 'react-dom/client';
import './index.css';
import App from './App';
import { AuthProvider } from './context/AuthContext';
import { PluginProvider } from './context/PluginContext';

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error("Could not find root element");

// PWA: the service worker shows push notifications and opens the chat they belong to
if ('serviceWorker' in navigator && window.isSecureContext) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((e) => console.warn('[PWA] service worker:', e));
  });
}

const root = ReactDOM.createRoot(rootElement);
root.render(
  <React.StrictMode>
    <AuthProvider>
      <PluginProvider>
        <App />
      </PluginProvider>
    </AuthProvider>
  </React.StrictMode>
);
