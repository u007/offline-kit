/* Service worker registration. Browser only. The worker itself is sw-template.js, served from the app's origin. */
import { errorText } from "./errors";

export type ServiceWorkerOptions = {
  /** Where the app serves the worker script, for example "/sw.js". */
  url: string;
  /** Registration scope. Defaults to "/". */
  scope?: string;
  /** Set to false to skip registration. Vite apps pass `import.meta.env.PROD`: a dev server changes modules on every
   *  save, and a cached worker would serve stale code. */
  enabled?: boolean;
};

/** Registers the worker. The app id is passed in the script URL as `?appId=`, so the worker names its caches the
 *  same way the kit does. */
export function registerServiceWorker(appId: string, options: ServiceWorkerOptions): void {
  if (options.enabled === false) return;
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  const scriptUrl = new URL(options.url, window.location.href);
  scriptUrl.searchParams.set("appId", appId);
  navigator.serviceWorker.register(scriptUrl.href, { scope: options.scope ?? "/" }).catch((err: unknown) => {
    console.warn("service worker registration failed", { url: scriptUrl.href, error: errorText(err) });
  });
}
