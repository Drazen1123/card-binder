// Service worker: makes the app open instantly and work offline.
//
//  - App files (HTML/CSS/JS/icons): served from cache, refreshed in the background
//    (stale-while-revalidate). Bump VERSION to force a clean update.
//  - data/*.json from Pages: network first, cache as a fallback for offline.
//  - Card images and the OCR engine from CDNs: cache first. They never change, and the
//    ~5 MB OCR download should happen once, not on every scan.
//  - GitHub API and price APIs: never cached here (always need fresh answers).

const VERSION = 'v8';
const SHELL = `binder-shell-${VERSION}`;
const RUNTIME = `binder-runtime-${VERSION}`;
const SHELL_FILES = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'js/app.js',
  'js/config.js',
  'js/add.js',
  'js/scan.js',
  'js/vision.js',
  'js/fingerprint.js',
  'js/sets.js',
  'js/charts.js',
  'js/github.js',
  'js/image.js',
  'js/ocr.js',
  'js/pricing.js',
  'js/mtg.js',
  'js/game.js',
  'js/store.js',
  'js/util.js',
  'assets/card-names.json',
  'icons/icon-192.png',
  'icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  // cache: 'reload' skips the browser's HTTP cache, so a new version never mixes in old files.
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('binder-') && ![SHELL, RUNTIME].includes(k) && !k.startsWith('binder-photos')).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

const CACHE_FIRST_HOSTS = ['assets.tcgdex.net', 'images.pokemontcg.io', 'cdn.jsdelivr.net', 'tessdata.projectnaptha.com'];

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (CACHE_FIRST_HOSTS.includes(url.hostname)) {
    e.respondWith(
      caches.open(RUNTIME).then(async (c) => {
        const hit = await c.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok || res.type === 'opaque') c.put(req, res.clone());
        return res;
      }),
    );
    return;
  }

  if (url.origin !== location.origin) return; // APIs: straight to the network

  if (url.pathname.includes('/data/')) {
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) caches.open(RUNTIME).then((c) => c.put(url.pathname, res.clone()));
          return res;
        })
        .catch(() => caches.match(url.pathname)),
    );
    return;
  }

  e.respondWith(
    caches.open(SHELL).then(async (c) => {
      const hit = await c.match(req, { ignoreSearch: true });
      const fresh = fetch(req)
        .then((res) => {
          if (res.ok) c.put(req, res.clone());
          return res;
        })
        .catch(() => hit);
      return hit || fresh;
    }),
  );
});
