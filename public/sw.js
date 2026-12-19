/* Service worker SimpleHome — offline (app shell) + instalowalność PWA.
   Nie cache'ujemy API ani WebSocketów; statyki build-a cache-first, nawigacje network-first. */
const CACHE = 'simplehome-v3';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api') || url.pathname.startsWith('/ws')) return; // zawsze z sieci
  if (url.pathname === '/login' || url.pathname === '/logout') return; // logowanie nigdy z pamięci
  if (/\.(js|css|woff2?|png|jpe?g|svg|ico|webmanifest)$/.test(url.pathname)) {
    e.respondWith((async () => {
      const c = await caches.open(CACHE);
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok && !res.redirected) c.put(req, res.clone()); // nie zapisujemy strony logowania jako pliku
      return res;
    })());
    return;
  }
  // nawigacje: sieć, a przy braku — ostatni zapamiętany shell
  e.respondWith(
    // Do pamięci tylko prawdziwy panel — nie przekierowanie na /login ani błąd
    fetch(req).then((res) => { if (res.ok && res.type === 'basic') { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); } return res; })
      .catch(() => caches.match(req).then((hit) => hit || caches.match('/')))
  );
});

// --- Powiadomienia push ---
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { title: 'SimpleHome', body: e.data ? e.data.text() : '' }; }
  const title = d.title || 'SimpleHome';
  e.waitUntil(
    self.registration.showNotification(title, {
      body: d.body || '',
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      vibrate: [300, 120, 300],
      tag: d.tag || 'simplehome',
      renotify: true,
      requireInteraction: d.level === 'critical',
      // zdjęcie z kamery (alarm) — adres w panelu, ładowany z ciasteczkiem sesji
      ...(d.image ? { image: d.image } : {}),
      data: { url: d.url || '/' },
    })
  );
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((ws) => {
      for (const w of ws) { if ('focus' in w) return w.focus(); }
      return clients.openWindow((e.notification.data && e.notification.data.url) || '/');
    })
  );
});
