/**
 * Installable app (PWA): service worker registration and the install prompt.
 *
 * The service worker is src/sw.ts, built by vite-plugin-pwa into /sw.js. It's
 * registered only in the published app: not in development, and not inside the
 * Lovable editor's preview iframe, where a cached app would hide new edits.
 */
import { useEffect, useState } from "react";

const PREVIEW_HOST = /lovableproject\.com$|^id-preview--/;

export function shouldRegisterServiceWorker(): boolean {
  if (!import.meta.env.PROD || typeof window === "undefined") return false;
  if (!("serviceWorker" in navigator)) return false;
  if (window.self !== window.top) return false;
  return !PREVIEW_HOST.test(window.location.hostname);
}

export function registerServiceWorker(): void {
  if (!shouldRegisterServiceWorker()) return;
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {
      // The app works the same without it; only install and push need it
    });
  });
  listenForInstallPrompt();
}

/** The service worker, if this page has one (null in dev and in previews). */
export async function getServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!shouldRegisterServiceWorker()) return null;
  return (await navigator.serviceWorker.getRegistration("/")) ?? null;
}

// ── Install prompt ─────────────────────────────────────────────

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

function listenForInstallPrompt() {
  // Chrome and Android fire this when the app can be installed; Safari never does
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    notify();
  });
  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    notify();
  });
}

/** Running as the installed app, not in a browser tab. */
export function isStandalone(): boolean {
  if (typeof window === "undefined") return false;
  return (
    window.matchMedia?.("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

/** iPhone or iPad, where apps are installed from Safari's Share menu. */
export function isIOS(): boolean {
  if (typeof navigator === "undefined") return false;
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

export function useInstallPrompt() {
  const [, setVersion] = useState(0);
  useEffect(() => {
    const listener = () => setVersion((v) => v + 1);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  return {
    installed: isStandalone(),
    canPrompt: deferredPrompt !== null,
    ios: isIOS(),
    async install(): Promise<boolean> {
      const prompt = deferredPrompt;
      if (!prompt) return false;
      await prompt.prompt();
      const { outcome } = await prompt.userChoice;
      deferredPrompt = null;
      notify();
      return outcome === "accepted";
    },
  };
}
