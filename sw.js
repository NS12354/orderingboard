// Minimal service worker so Android Chrome offers "Install app" (full screen, no browser bar).
// Network-only: always serves the latest deploy, never a stale cached copy.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => e.respondWith(fetch(e.request)));
