// Network-first for the app's own files (so updates arrive immediately), cache as offline fallback.
// Supabase calls are cross-origin and are never touched.
const CACHE = 'life-admin-v20';
const SHELL = ['./', 'index.html', 'app.js', 'app.css', 'manifest.webmanifest', 'vendor/preact-htm.js', 'vendor/supabase.js', 'icons/icon-192.png', 'icons/apple-touch-icon.png', 'fonts/schibsted-grotesk-latin-wght-normal.woff2'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' }).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
      return res;
    }).catch(() => caches.match(e.request).then((r) => r || caches.match('index.html')))
  );
});
