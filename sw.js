/* Service Worker PhysioPulse Telemetry - Network-First App Shell (zero cache API externe) */
const CACHE_NAME = "physiopulse-v20261227-pack-complet-2";
const ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./vault.js",
  "./intervals_client.js",
  "./physio_engine.js",
  "./gemini_client.js",
  "./gemini-help-widget.js",
  "./debrief-tier.js",
  "./debrief-storage.js",
  "./debrief-ai.js",
  "./debrief-sync.js",
  "./debrief-ui.js",
  "./export-day-gemini.js",
  "./day-pack.js",
  "./app.js",
  "./manifest.webmanifest",
  "./icon-192.png",
  "./icon-512.png",
  "./icon.svg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then(async (cache) => {
        await Promise.allSettled(
          ASSETS.map(async (assetUrl) => {
            const response = await fetch(assetUrl, { cache: "no-cache" });
            if (response.ok) {
              await cache.put(assetUrl, response);
            }
          })
        );
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            // Le cache est commun a toutes les applis de cette origine : ne purger que les notres
            .filter((key) => key.startsWith("physiopulse-") && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  if (url.hostname.includes("intervals.icu") || url.hostname.includes("googleapis.com")) {
    return;
  }

  if (event.request.method !== "GET" || url.origin !== self.location.origin) {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response && response.ok && response.type === "basic") {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});
