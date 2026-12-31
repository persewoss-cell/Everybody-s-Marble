// 앱 설치(크롬 '앱 설치' / 홈 화면에 추가)와 오프라인 열기용 서비스 워커.
// 늘 인터넷에서 최신 파일을 먼저 받고, 연결이 안 될 때만 저장해 둔 파일로 엶 (업데이트가 바로 반영되게)
const CACHE = 'marble-v1';
const SHELL = [
  './', 'index.html', 'style.css', 'app.js', 'game.js', 'bot.js', 'net.js', 'vendor/mqtt.min.js',
  'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'favicon-32.png', 'favicon-64.png', 'apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return; // 중계 서버 등 다른 곳은 그대로
  e.respondWith(fetch(req).then((res) => {
    if (res.ok) {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(req, copy));
    }
    return res;
  }).catch(() => caches.match(req, { ignoreSearch: true }).then((hit) => hit || caches.match('index.html'))));
});
