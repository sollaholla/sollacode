// Push notifications, plus an offline screen for when the computer running
// Solla Code can't be reached, plus a lasting copy of the app's own files.
//
// Page loads always come from the network, so a release shows up as before.
// The scripts, styles and fonts they name are kept here once downloaded: their
// names change with their content, so a saved copy is never out of date. The
// browser's own cache drops them when a load is cut short or space is tight,
// which made a phone on a weak signal download everything again each time.

// Bump the version after editing offline.html so installed apps fetch it again.
const OFFLINE_CACHE = "solla-offline-v2";
const OFFLINE_PAGE = "/offline.html";
// A dropped tailnet often hangs instead of refusing, and Safari then shows a
// blank page for over a minute. The app's HTML arrives in about 2 s even on
// slow 3G, and the offline screen reloads by itself once the computer
// answers, so a slow link that trips this recovers on its own.
const NAVIGATION_TIMEOUT_MS = 12000;
// What a proxy such as Tailscale Serve answers while the app on the computer
// is down (restarting for an update, say). Solla's own server never sends these
// for a page. offline.html uses the same list to decide it can reload.
const UNREACHABLE_STATUSES = new Set([502, 504]);

const ASSET_CACHE = "solla-assets-v1";
// One load uses about 150 files, so this holds a few releases.
const MAX_SAVED_ASSETS = 500;
const ASSET_PATH = /^\/assets\/[^/]+\.(?:js|css|woff2)$/;

function isAsset(request) {
  if (request.method !== "GET" || request.mode === "navigate") return false;
  const url = new URL(request.url);
  return url.origin === self.location.origin && url.search === "" && ASSET_PATH.test(url.pathname);
}

async function openAssetCache() {
  try {
    return await caches.open(ASSET_CACHE);
  } catch {
    return null;
  }
}

// The saved copy, or the network's, which is saved once it arrived whole. A
// failure to read or save never gets in the way of the file itself.
async function savedOrFetchedAsset(event) {
  const { request } = event;
  const cache = await openAssetCache();
  const saved = await cache?.match(request, { ignoreVary: true }).catch(() => undefined);
  if (saved) return saved;
  const response = await fetch(request);
  const lasting = response.headers.get("cache-control")?.includes("immutable") === true;
  if (cache && lasting && response.status === 200 && response.type === "basic") {
    event.waitUntil(cache.put(request, response.clone()).catch(() => undefined));
  }
  return response;
}

// Drops the files saved longest ago, which older releases used.
async function trimSavedAssets() {
  const cache = await openAssetCache();
  if (!cache) return;
  try {
    const saved = await cache.keys();
    for (const request of saved.slice(0, Math.max(0, saved.length - MAX_SAVED_ASSETS)))
      await cache.delete(request);
  } catch {
    /* Storage unavailable: nothing to trim. */
  }
}

function offlineScreen() {
  return caches.match(OFFLINE_PAGE, { cacheName: OFFLINE_CACHE }).catch(() => undefined);
}

// Never rejects: a failed install would leave push without a worker.
async function saveOfflineScreen() {
  try {
    const cache = await caches.open(OFFLINE_CACHE);
    await cache.add(new Request(OFFLINE_PAGE, { cache: "reload" }));
  } catch {
    /* Offline or evicted: the next page load that succeeds tries again. */
  }
}

async function dropOldOfflineScreens() {
  try {
    for (const name of await caches.keys()) {
      if (name.startsWith("solla-offline-") && name !== OFFLINE_CACHE) await caches.delete(name);
    }
  } catch {
    /* Storage unavailable: nothing to clean. */
  }
}

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(saveOfflineScreen());
});
self.addEventListener("activate", (event) =>
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      dropOldOfflineScreens(),
      // Starts the page request while the worker boots, so it adds no delay.
      Promise.resolve(self.registration.navigationPreload?.enable()).catch(() => undefined),
    ]),
  ),
);

async function pageOrOfflineScreen(event) {
  const network = Promise.resolve(event.preloadResponse).then(
    (preloaded) => preloaded || fetch(event.request),
  );
  // Settles quietly if the timeout wins first.
  network.catch(() => undefined);
  let timer;
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), NAVIGATION_TIMEOUT_MS);
  });
  let response = null;
  try {
    response = await Promise.race([network, timedOut]);
  } catch {
    response = null;
  } finally {
    clearTimeout(timer);
  }
  if (response && !UNREACHABLE_STATUSES.has(response.status)) {
    // Re-save the screen if storage was cleared since install.
    event.waitUntil(offlineScreen().then((saved) => (saved ? undefined : saveOfflineScreen())));
    event.waitUntil(trimSavedAssets());
    return response;
  }
  const saved = await offlineScreen();
  if (saved) return saved;
  // Nothing saved yet: hand back what the network said, or the browser's error.
  return response ?? Response.error();
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (isAsset(request)) {
    event.respondWith(savedOrFetchedAsset(event));
    return;
  }
  // Otherwise only full page loads of this app. Frames (artifacts, file views)
  // are also navigations but must keep their own error, and everything else
  // (API calls, media, the socket) goes straight to the network untouched.
  if (request.method !== "GET" || request.mode !== "navigate") return;
  if (request.destination !== "document") return;
  if (new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(pageOrOfflineScreen(event));
});

function localNotificationUrl(path) {
  try {
    const url = new URL(typeof path === "string" ? path : "/", self.location.origin);
    if (url.origin === self.location.origin && !url.username && !url.password) return url.href;
  } catch (error) {
    // Malformed notification paths fall back safely to the app root.
    console.warn("Ignoring malformed notification path in service worker", error);
  }
  return self.location.origin + "/";
}

// An agent ringing: stays up until handled, alerts again when the same call's
// notification is replaced, and buzzes like a phone where the platform allows.
const CALL_NOTIFICATION_OPTIONS = {
  requireInteraction: true,
  renotify: true,
  vibrate: [500, 250, 500, 250, 500, 250, 500],
};
// A ring that stopped (answered, declined, cancelled) replaces the ringing
// notification under the same tag without a sound. Browsers check what a push
// left on screen once its event settles and penalise one that shows nothing,
// so the event waits only for the notice; clearing it 4 s later is best
// effort, and where the worker is suspended first the quiet notice stays.
const CALL_ENDED_NOTIFICATION_OPTIONS = { silent: true };
// An agent's alerts share one notification slot (`agent-alert:<agent>`), so a
// new alert replaces the last one. Without `renotify` the replacement lands
// silently and every alert after the first would go unnoticed.
const AGENT_ALERT_NOTIFICATION_OPTIONS = { renotify: true };
const CALL_ENDED_LINGER_MS = 4000;

async function closeNotifications(filter, shouldClose) {
  if (typeof self.registration.getNotifications !== "function") return;
  const shown = await self.registration.getNotifications(filter).catch(() => []);
  for (const notification of shown) if (shouldClose(notification)) notification.close();
}

// A ring whose call never reported an ending (the host restarted mid-ring)
// would stay up for good; any later push clears it once its ring is over.
function closeExpiredRings() {
  const now = Date.now();
  return closeNotifications(
    undefined,
    (notification) =>
      notification.data?.kind === "call" && Date.parse(notification.data?.expiresAt) <= now,
  ).catch(() => undefined);
}

self.addEventListener("push", (event) => {
  let data;
  try {
    data = event.data?.json();
  } catch (error) {
    // Push payloads without valid JSON fall back to the generic Solla Code notification copy.
    console.warn("Push payload could not be parsed as JSON", error);
  }
  const title = typeof data?.title === "string" ? data.title.slice(0, 120) : "Solla Code";
  const tag = typeof data?.tag === "string" ? data.tag : "solla-notification";
  const kind = typeof data?.kind === "string" ? data.kind : undefined;
  const expiresAt = typeof data?.expiresAt === "string" ? data.expiresAt : undefined;
  // `kind` lets an open page tell a ring from the missed-call notice that
  // replaces it; `expiresAt` lets a later push clear a stranded ring.
  const showing = closeExpiredRings().then(() =>
    self.registration.showNotification(title, {
      body:
        typeof data?.body === "string"
          ? data.body.slice(0, 300)
          : "Open Solla Code to view your notifications.",
      icon: "/solla-code-mark.png",
      tag,
      data: {
        url: localNotificationUrl(data?.path),
        ...(kind === undefined ? {} : { kind }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
      },
      ...(kind === "call" ? CALL_NOTIFICATION_OPTIONS : {}),
      ...(kind === "call-ended" ? CALL_ENDED_NOTIFICATION_OPTIONS : {}),
      ...(kind === "agent" ? AGENT_ALERT_NOTIFICATION_OPTIONS : {}),
    }),
  );
  event.waitUntil(showing);
  if (kind !== "call-ended") return;
  showing
    .then(() =>
      setTimeout(
        () => void closeNotifications({ tag }, () => true).catch(() => undefined),
        CALL_ENDED_LINGER_MS,
      ),
    )
    .catch(() => undefined);
});

// Same-origin pages the server serves itself (file views, sign-in) do not run
// the app, so nothing there would follow a navigation message.
const SERVER_PAGE_PREFIXES = ["/api/", "/oauth", "/.well-known"];

function runsTheApp(client) {
  const url = new URL(client.url);
  return (
    url.origin === self.location.origin &&
    !SERVER_PAGE_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))
  );
}

// A tap opens the notification's page. An open app window is asked to route
// there itself rather than navigated, which would reload it and drop a live
// call; with none, a new window opens.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = localNotificationUrl(event.notification.data?.url);
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        if (!runsTheApp(client)) continue;
        try {
          // eslint-disable-next-line unicorn/require-post-message-target-origin -- Client.postMessage takes a transfer list, not a target origin.
          client.postMessage({ type: "solla-navigate", url: target });
          await client.focus();
          return;
        } catch {
          /* A closing window may disappear between lookup and focus. */
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
