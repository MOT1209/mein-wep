// Calculator Vault Service Worker
// Network first: a calculator that keeps serving an old JS file after a fix
// is worse than a short wait. Cached files cover offline use.
const CACHE_NAME = 'calculator-app-v6';
const STATIC_ASSETS = [
    './',
    './index.html',
    './css/style.css',
    './js/app.js',
    './manifest.json'
];

const OFFLINE_HTML = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>غير متصل — الخزنة الذكية</title></head>
<body style="text-align:center;font-family:sans-serif;padding:50px;background:#0a0a1a;color:#f1f7fc;">
    <h1>🔒 أنت في وضع عدم الاتصال</h1>
    <p>افتح التطبيق مرة واحدة وأنت متصل ليُحفظ للعمل دون إنترنت.</p>
</body>
</html>`;

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => cache.addAll(STATIC_ASSETS))
            .catch((error) => console.error('[Vault SW] Cache failed:', error))
    );
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((names) => Promise.all(
            names
                // Only this app's old caches: the other apps on this site keep theirs.
                .filter((name) => name.startsWith('calculator-app-') && name !== CACHE_NAME)
                .map((name) => caches.delete(name))
        ))
    );
    self.clients.claim();
});

self.addEventListener('fetch', (event) => {
    if (event.request.method !== 'GET') return;
    const url = new URL(event.request.url);
    // Fonts, ads and analytics are not ours to cache.
    if (url.origin !== self.location.origin) return;

    event.respondWith((async () => {
        try {
            const response = await fetch(event.request);
            if (response && response.status === 200 && response.type === 'basic') {
                const copy = response.clone();
                caches.open(CACHE_NAME)
                    .then((cache) => cache.put(event.request, copy))
                    .catch(() => { /* quota */ });
            }
            return response;
        } catch {
            const cached = await caches.match(event.request);
            if (cached) return cached;
            if (event.request.mode === 'navigate') {
                const shell = await caches.match('./index.html');
                if (shell) return shell;
                return new Response(OFFLINE_HTML, {
                    headers: { 'Content-Type': 'text/html; charset=utf-8' }
                });
            }
            return Response.error();
        }
    })());
});
