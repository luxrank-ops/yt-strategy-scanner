// ==========================================
// [유튜브 매매법 주식 종목 스캐너] Service Worker v8.0
// GoogleChrome/workbox Stale-While-Revalidate 전략 적용:
// 1. 앱 쉘(index.html, manifest.json, 아이콘): 빠른 캐시 응답 + 백그라운드 최신화
// 2. 검증된 CDN 성능 스킬(lightweight-charts, pdf.js, fuse.js, qrcode.js):
//    최초 1회 다운로드 후 캐시 적재 → 재방문 시 0.1초 즉시 구동!
// 3. 실시간 Cloudflare Workers API(/api/, *.workers.dev):
//    오래된 시세가 노출되지 않도록 항상 실시간 네트워크 직결(캐시 제외)
// ==========================================

const CACHE_NAME = 'yt-strategy-scanner-v22.19';
const CDN_CACHE_NAME = 'yt-strategy-scanner-cdn-v21.0';

const APP_SHELL = [
  './',
  './index.html',
  './js/result-jump.js',
  './js/strategy-inputs.js',
  './js/strategy-category.js',
  './js/strategy-duplicates.js',
  './js/strategy-documents.js',
  './js/security-alerts.js',
  './js/backtest-ui.js',
  './js/huggingface-ui.js',
  './js/self-healing-watchdog.js',
  './js/pdf-report-engine.js',
  './js/fvg-smc-ui.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

const ALLOWED_CDN_HOSTS = [
  'unpkg.com',
  'cdnjs.cloudflare.com',
  'cdn.jsdelivr.net'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
      .catch(() => {})
  );
});

self.addEventListener('activate', (event) => {
  const validCaches = [CACHE_NAME, CDN_CACHE_NAME];
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => !validCaches.includes(k)).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // 1. Cloudflare Workers 실시간 시세·AI API는 절대 캐시하지 않음 (항상 최신 데이터)
  if (url.hostname.endsWith('.workers.dev') || url.pathname.includes('/api/')) {
    return;
  }

  // 2. 검증된 외부 CDN 성능 스킬 (Cache-First + 백그라운드 갱신)
  if (ALLOWED_CDN_HOSTS.includes(url.hostname)) {
    event.respondWith(
      caches.open(CDN_CACHE_NAME).then((cache) =>
        cache.match(req).then((cached) => {
          const networkFetch = fetch(req).then((res) => {
            if (res && (res.status === 200 || res.type === 'opaque')) {
              cache.put(req, res.clone()).catch(() => {});
            }
            return res;
          }).catch(() => cached);
          return cached || networkFetch;
        })
      )
    );
    return;
  }

  // 3. 동일 출처 앱 쉘 (Network-First + 오프라인 캐시 폴백)
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.status === 200 && res.type === 'basic') {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(req).then((hit) => hit || caches.match('./index.html')))
    );
  }
});
