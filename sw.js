// TechBooks.cz PWA – service worker
// Aplikace (shell) se ukládá do mezipaměti, katalog se vždy zkouší stáhnout čerstvý.
const VERSION = 'tb-v5';
const SHELL = ['./', './index.html', './manifest.json', './logo.png', './icons/icon-192.png', './icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

// Klíč bez parametrů (?v=…), aby mezipaměť nebobtnala; ukládají se jen úspěšné odpovědi stejné domény.
const keyOf = url => { const u = new URL(url); u.search = ''; u.hash = ''; return u.href; };
const keep = (key, r) => { if (r && r.ok && r.type === 'basic') { const c = r.clone(); caches.open(VERSION).then(x => x.put(key, c)); } return r; };

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // obrázky a web e-shopu jdou přímo
  if (!url.pathname.startsWith(new URL('./', location.href).pathname)) return;
  const key = keyOf(e.request.url);
  if (url.pathname.endsWith('.json')) {
    // network-first: aktuální ceny, offline záloha z cache
    e.respondWith(fetch(e.request).then(r => keep(key, r)).catch(() => caches.match(key)));
    return;
  }
  // stránka aplikace: vždy nejnovější verze z webu, offline záloha z mezipaměti
  if (e.request.mode === 'navigate' || url.pathname.endsWith('.html') || url.pathname.endsWith('/')) {
    e.respondWith(fetch(e.request).then(r => keep(key, r))
      .catch(() => caches.match(key).then(hit => hit || caches.match(new URL('./index.html', location.href).href))));
    return;
  }
  e.respondWith(caches.match(key).then(hit => hit || fetch(e.request).then(r => keep(key, r))));
});
