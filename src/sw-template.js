/* Service worker template. Copy it to the app's public folder (for example public/sw.js) and serve it at the URL passed
 * to createOfflineKit({ serviceWorker: { url } }). The kit passes the app id in the script URL (?appId=...), so the
 * cache names here match the names the kit clears on sign-out.
 *
 * Caches the app shell (hashed build assets, icons, manifest) and the HTML of signed-in pages the user has opened, so
 * the app opens offline after one online visit.
 *
 * Never cached: server-function calls and API responses. Offline data comes from the persisted collections in the
 * kit, not from HTTP caching. Page HTML is user-specific: the kit deletes the page cache on sign-out and on session
 * expiry, and the name here must stay the same as `${appId}-pages`.
 *
 * Edit the three constants below for the app's own paths. */

/** Paths that are never cached because they carry live data. */
const NEVER_CACHED_PREFIXES = ["/_serverFn", "/api/"];
/** Paths served cache-first: build assets, icons and the manifest. */
const STATIC_PREFIXES = ["/assets/", "/icons/"];
const STATIC_EXACT = ["/manifest.webmanifest"];

const APP_ID = new URL(self.location.href).searchParams.get("appId");
if (APP_ID === null || !/^[a-z0-9-]+$/.test(APP_ID)) {
  throw new Error(`offline service worker needs ?appId=<app id> in its URL; got ${JSON.stringify(APP_ID)}`);
}
const ASSET_CACHE = `${APP_ID}-assets-v1`;
const PAGE_CACHE = `${APP_ID}-pages`;
const KEEP = [ASSET_CACHE, PAGE_CACHE];

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (!KEEP.includes(name)) await caches.delete(name);
      }
      await self.clients.claim();
    })(),
  );
});

function isStaticAsset(url) {
  return STATIC_PREFIXES.some((prefix) => url.pathname.startsWith(prefix)) || STATIC_EXACT.includes(url.pathname);
}

async function cacheFirst(request) {
  const cache = await caches.open(ASSET_CACHE);
  const hit = await cache.match(request);
  if (hit !== undefined) return hit;
  const response = await fetch(request);
  if (response.ok) await cache.put(request, response.clone());
  return response;
}

/** A signed-in page: a 200 HTML document that was not redirected to the sign-in page. A signed-out visit to a protected
 *  URL is redirected to the sign-in page; that page must not be stored under the protected URL. Set SIGN_IN_PATH to
 *  the app's sign-in path. */
const SIGN_IN_PATH = "/login";

function isSignedInPage(response) {
  return new URL(response.url).pathname !== SIGN_IN_PATH && (response.headers.get("content-type") || "").startsWith("text/html");
}

async function networkFirstPage(request) {
  try {
    const response = await fetch(request);
    // Stored only when there is something to store, so a cache wiped on sign-out is not recreated by a sign-in visit.
    if (response.ok && isSignedInPage(response)) {
      const cache = await caches.open(PAGE_CACHE);
      await cache.put(request, response.clone());
    }
    return response;
  } catch (err) {
    // ignoreSearch: a redirect such as /items to /items?page=1 can change the query of the cached key.
    const hit = await caches.match(request, { cacheName: PAGE_CACHE, ignoreSearch: true });
    if (hit === undefined) throw err;
    return hit;
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (NEVER_CACHED_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) return;
  if (isStaticAsset(url)) {
    event.respondWith(cacheFirst(request));
    return;
  }
  if (request.mode === "navigate") event.respondWith(networkFirstPage(request));
});
