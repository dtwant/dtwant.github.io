// 本棚アプリ Service Worker（ラウンド6で通過型からアプリシェルのキャッシュへ格上げ）
// 方針（Codex r6 1周目の指摘を受けて厳格化）:
// - キャッシュ対象は SHELL の許可リストだけ。それ以外の同一オリジン GET（API・PDF・書き出し等）は
//   一切触らない（respondWith しない）。/api/ は特に明示して除外する。
// - インストールは addAll で原子的：必須ファイルが1つでも欠けたら新 SW 自体が入らず、旧版が動き続ける。
// - 更新はキャッシュ名の版単位でのみ行う（ファイル単位の裏更新はしない＝版の混在を作らない）。
//   シェルのファイルや sw.js 自身を変えたら、必ず CACHE の版を上げること（版を上げないと、
//   新 SW のインストールが旧 SW の使っているキャッシュを書き換えてしまう）。skipWaiting はせず、
//   更新は全タブを閉じた後の起動で効く。
// - キャッシュ欠落時はネットワークから返すだけで、キャッシュへは足さない（新しい版のファイルが
//   旧版のキャッシュに混ざるのを防ぐ。キャッシュを満たすのはインストール時の addAll だけ）。
// - 本の PDF 本体はオフライン保存（IndexedDB、front/js/offline.js）が担い、ここでは扱わない。
const CACHE = "bookshelf-shell-r7";
const SHELL = [
  "index.html",
  "css/tokens.css",
  "css/app.css",
  "js/app.js",
  "js/api.js",
  "js/pages.js",
  "js/sheet.js",
  "js/consult.js",
  "js/covers.js",
  "js/reader.js",
  "js/trim.js",
  "js/fixtures.js",
  "js/offline.js",
  "js/offline-core.js",
  "manifest.webmanifest",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "vendor/pdfjs/pdf.min.mjs",
  "vendor/pdfjs/pdf.worker.min.mjs",
];
const SHELL_SET = new Set(SHELL);
const SCOPE_PATH = new URL("./", self.location.href).pathname;

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(SHELL); // 原子的：失敗したらインストール自体が失敗し、旧 SW が残る
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith("bookshelf-shell-") && k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith(SCOPE_PATH + "api/")) return; // API は常にネットワーク
  if (!url.pathname.startsWith(SCOPE_PATH)) return; // スコープ外は触らない
  let rel = url.pathname.slice(SCOPE_PATH.length);
  if (rel === "" || rel === "/") rel = "index.html";
  if (!SHELL_SET.has(rel)) return; // 許可リスト外はキャッシュしない（PDF・書き出し・その他）
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(rel);
    if (cached) return cached;
    try {
      // 欠落時は返すだけでキャッシュへ足さない（版の混在防止。上部コメント参照）
      return await fetch(event.request);
    } catch (err) {
      if (event.request.mode === "navigate") {
        const shell = await cache.match("index.html");
        if (shell) return shell;
      }
      throw err;
    }
  })());
});
