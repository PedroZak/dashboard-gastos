// sw.js — gerado por gerar_app.py. Deixa o app abrir sem internet.
// Estratégia: responde do cache na hora e atualiza o cache em segundo plano
// (a versão nova aparece na próxima abertura). Não há dados aqui: os dados
// ficam no IndexedDB do aparelho, fora do cache.
const CACHE = 'gastos-app-1a297ab113';
const ARQUIVOS = ['index.html', 'etl.js', 'app.js', 'manifest.json', 'icon-192.png', 'icon-512.png'];
const CDN = ['https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js'];
const BASE = new URL('./', self.location).href;

// Só os arquivos do app (e o Chart.js) passam pelo cache — qualquer outra coisa
// vai direto pra rede, sem ser guardada.
function chaveDoCache(req) {
    if (CDN.indexOf(req.url) !== -1) return req.url;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return null;
    if (req.mode === 'navigate') return new URL('index.html', BASE).href;
    const relativo = (url.origin + url.pathname).slice(BASE.length);
    return ARQUIVOS.indexOf(relativo) !== -1 ? new URL(relativo, BASE).href : null;
}

self.addEventListener('install', function (e) {
    e.waitUntil(caches.open(CACHE).then(function (c) {
        return c.addAll(ARQUIVOS).then(function () {
            return Promise.all(CDN.map(function (u) { return c.add(u).catch(function () {}); }));
        });
    }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
    e.waitUntil(caches.keys().then(function (nomes) {
        return Promise.all(nomes.filter(function (n) { return n.startsWith('gastos-app-') && n !== CACHE; })
            .map(function (n) { return caches.delete(n); }));
    }).then(function () { return self.clients.claim(); }));
});

self.addEventListener('fetch', function (e) {
    const req = e.request;
    if (req.method !== 'GET') return;
    const chave = chaveDoCache(req);
    if (!chave) return;
    e.respondWith(caches.open(CACHE).then(function (cache) {
        return cache.match(chave).then(function (emCache) {
            const daRede = fetch(req).then(function (resp) {
                if (resp && (resp.ok || resp.type === 'opaque')) cache.put(chave, resp.clone());
                return resp;
            }).catch(function () { return emCache; });
            return emCache || daRede;
        });
    }));
});
