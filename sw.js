// Keeps a copy of the app so it opens without internet. Fresh files win when online.
const CACHE = "clip-stretcher-2";
const FILES = ["./", "index.html", "app.js", "effect.js", "motion.js", "slow.js", "sound.js", "style.css", "vendor/mediabunny.min.mjs",
               "manifest.webmanifest", "icon-180.png", "icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)));
});

self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET" || !e.request.url.startsWith(self.registration.scope)) return;
  e.respondWith(
    fetch(e.request).then((response) => {
      if (response.ok) {
        const copy = response.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
      }
      return response;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }))
  );
});
