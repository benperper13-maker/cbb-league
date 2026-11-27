// Lets the installed app open with a weak or no connection. It always asks the network first, so
// an update shows up right away; the saved copy is only used when the network can't be reached.
// Only the app's own files are saved: ESPN scores, Firebase and fonts are never cached here.
const CACHE = "cbb-app-v1";
const APP_FILES = [
  "./", "index.html", "styles.css", "app.js", "scoring.js", "espn.js", "picks.js", "transactions.js",
  "firebase-db.js", "firebase-config.js", "data/rosters.json", "manifest.json", "icons/icon-192.png"
];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(APP_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", event => {
  event.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  event.respondWith(fetch(event.request)
    .then(response => {
      if (response.ok) {
        const copy = response.clone();
        caches.open(CACHE).then(cache => cache.put(event.request, copy));
      }
      return response;
    })
    .catch(() => caches.match(event.request, { ignoreSearch: true })));
});
