import { ensureNetworkUrlStringNormalizers } from './lib/networkUrlNormalizer';
import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';

ensureNetworkUrlStringNormalizers();

if (typeof window !== 'undefined') {
  const EXTENSION_PROTOCOLS = [
    'chrome-extension://',
    'moz-extension://',
    'safari-extension://',
    'safari-web-extension://',
    'edge-extension://',
  ];

  const isKnownWalletInjection = (text: string): boolean =>
    text.includes('Failed to connect to MetaMask') ||
    text.includes('MetaMask extension not found') ||
    text.includes('nkbihfbeogaeaoehlefnkodbefgpgknn') ||
    (text.includes('MetaMask') && text.includes('inpage.js'));

  const hasAppOriginFrame = (text: string): boolean => {
    const origin = window.location?.origin;
    return Boolean(origin && origin !== 'null' && text.includes(`${origin}/`));
  };

  const isPureExtensionValue = (val: unknown): boolean => {
    if (!val) return false;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (EXTENSION_PROTOCOLS.some((p) => trimmed.startsWith(p))) return true;
      if (isKnownWalletInjection(trimmed)) return true;
      return EXTENSION_PROTOCOLS.some((p) => trimmed.includes(p)) && !hasAppOriginFrame(trimmed);
    }
    if (typeof val === 'object') {
      const rec = val as { filename?: string; message?: string; stack?: string };
      if (typeof rec.filename === 'string' && EXTENSION_PROTOCOLS.some((p) => rec.filename!.startsWith(p))) {
        return true;
      }
      if (typeof rec.message === 'string' && isKnownWalletInjection(rec.message)) {
        return true;
      }
      if (
        typeof rec.stack === 'string' &&
        (isKnownWalletInjection(rec.stack) ||
          (EXTENSION_PROTOCOLS.some((p) => rec.stack!.includes(p)) && !hasAppOriginFrame(rec.stack)))
      ) {
        return true;
      }
    }
    return false;
  };

  window.addEventListener(
    'error',
    (event) => {
      if (
        event.filename &&
        hasAppOriginFrame(event.filename) &&
        !isKnownWalletInjection(event.message || '')
      ) {
        return;
      }
      if (
        isPureExtensionValue(event.filename) ||
        isPureExtensionValue(event.error) ||
        isPureExtensionValue(event.message)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    },
    true
  );

  window.addEventListener(
    'unhandledrejection',
    (event) => {
      if (isPureExtensionValue(event.reason)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    },
    true
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
