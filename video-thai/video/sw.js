// Service worker de « Vidéo thaï » : garde l'outil ouvrable hors ligne. Réseau d'abord (mises à jour), cache en secours.
// Les vidéos YouTube, elles, demandent toujours une connexion. Changer le nom du cache à chaque nouvelle version.
const CACHE = "thai-video-v1";
const PAGE = "index.html";
const FILES = [PAGE, "app.js", "manifest.webmanifest", "icon-192.png", "icon-512.png"];
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET" || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(
    fetch(e.request).then(r => { if (r.status === 200) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)).catch(() => {}); } return r; })
      .catch(() => caches.match(e.request).then(r => r || (e.request.mode === "navigate" ? caches.match(PAGE) : Response.error())))
  );
});
