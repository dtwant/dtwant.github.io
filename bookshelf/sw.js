// 本棚アプリ Service Worker（ラウンド7: ビルドID方式。ビルドIDと資産一覧は prod/inject-build.mjs が埋め込む）
/* sw.js — ビルド時にビルドIDと資産一覧を注入する */

const BUILD = "20261211093610166-f8f16608";
const CACHE = `bookshelf-shell-${BUILD}`;
const CACHE_PREFIX = "bookshelf-shell-";
const SCOPE = new URL(self.registration.scope);
const SHELL_URL = new URL("index.html", SCOPE).href;
const ASSETS = [new URL("/bookshelf/css/tokens.css?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/css/app.css?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/fixtures.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/app.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/api.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/consult.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/coverlog.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/covers.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/export-pdf.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/fallback-core.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/fallback.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/offline-core.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/offline.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/openlog.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/pages.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/range-doc.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/reader.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/searchlog.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/sheet.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/textindex.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/textsearch-core.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/trim.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/update.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/warm.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/js/zoom.js?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/vendor/pdfjs/pdf.min.mjs?build=20261211093610166-f8f16608", self.location.origin).href,new URL("/bookshelf/vendor/pdfjs/pdf.worker.min.mjs?build=20261211093610166-f8f16608", self.location.origin).href];
const TIMEOUT_MS = 2500;

function withTimeout(promise, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return promise(controller.signal).finally(() => clearTimeout(timer));
}

function isShell(request, url) {
  if (request.mode !== "navigate" || url.origin !== SCOPE.origin) return false;
  const scopePath = SCOPE.pathname;
  return url.pathname === scopePath ||
    url.pathname === new URL("index.html", SCOPE).pathname;
}

function isVersionedAsset(url) {
  return url.origin === SCOPE.origin &&
    url.searchParams.get("build") === BUILD &&
    ASSETS.includes(url.href);
}

async function validShell(response) {
  if (!response || !response.ok) return false;
  const text = await response.clone().text();
  return text.includes(`<meta name="app-build" content="${BUILD}">`);
}

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    try {
      const shell = await fetch(SHELL_URL, { cache: "reload" });
      if (!(await validShell(shell))) throw new Error("Shell build mismatch");
      await cache.put(SHELL_URL, shell);
      await cache.addAll(ASSETS.map(url => new Request(url, { cache: "reload" })));
    } catch (error) {
      await caches.delete(CACHE);
      throw error;
    }
    // 通常は自動 skipWaiting せず、ユーザーが本棚で更新を選択する。
    // ただし旧 SW のキャッシュ全損で資産が一切読めない端末では、アプリ側 JS が
    // 起動できず更新を選択できない。その詰まりを解くため、プリキャッシュが
    // 完了した版は自動で有効化する（2026-12-09 iPad 表示崩れの回復措置）。
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    await self.clients.claim();
    /*
     * 旧タブが旧版の資産を要求する可能性があるため、直前の版までは残す。
     * それより古いビルドのキャッシュは掃除する（統合担当の追加: 蓄積防止）。
     */
    try {
      const keys = (await caches.keys()).filter(k => k.startsWith(CACHE_PREFIX));
      const others = keys.filter(k => k !== CACHE).sort();
      const keep = others.slice(-1);
      await Promise.all(keys.filter(k => k !== CACHE && !keep.includes(k)).map(k => caches.delete(k)));
    } catch (_) {}
  })());
});

self.addEventListener("message", event => {
  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);

  if (isShell(request, url)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const response = await withTimeout(
          signal => fetch(request, { signal, cache: "no-store" }),
          TIMEOUT_MS
        );
        if (await validShell(response)) {
          await cache.put(SHELL_URL, response.clone());
          return response;
        }
      } catch (_) {}
      return (await cache.match(SHELL_URL)) || Response.error();
    })());
    return;
  }

  if (isVersionedAsset(url)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(request);
      if (hit) return hit;
      /*
       * キャッシュが端末側で消えている場合（iOS のストレージ整理など）に
       * 資産が恒久的に読めなくなるのを防ぐ: 同版の資産は不変なので、
       * ミス時はネットワークから取得してキャッシュへ戻す（自己回復）。
       */
      const response = await fetch(request);
      if (response && response.ok) await cache.put(request, response.clone());
      return response;
    })());
    return;
  }

  /*
   * 旧タブが旧版の URL を要求した場合は、その版のキャッシュを優先する。
   * ミス時は同名ファイルがネットワークにある間だけフォールバックする
   * （エラーで画面全体が無表示になるより、現行資産で描画する方がよい）。
   */
  const requestedBuild = url.searchParams.get("build");
  if (url.origin === SCOPE.origin && requestedBuild) {
    event.respondWith((async () => {
      const cache = await caches.open(`${CACHE_PREFIX}${requestedBuild}`);
      return (await cache.match(request)) || fetch(request);
    })());
  }
});
