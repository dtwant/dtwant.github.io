/* 表紙生成 — ブラウザ生成＋IndexedDB LRU（設計 §8）。
   - pdf.js で本の cover_page を canvas 描画し、JPEG blob 化する。
     取得は api.fileSource(fileId, contentVersion)（fixture モードは sample.pdf）。
     pdf.js の読み込みは reader.js の loadPdfjs と同じ流儀（Range 専用設定）。
   - IndexedDB（bookshelf-covers / covers）に
     { key: `${file_id}@${content_version}`, blob, size, last_used } を保存。
     合計 200MB を上限に last_used の古い順で追い出す（LRU）。
     容量は保存時に全件走査して再計算する簡易方式。
   - セルが IntersectionObserver で可視になったら非同期で生成/取得する。
     同時生成は最大2件。失敗（圏外・版不一致など）は静かに CSS 装丁カバーへ
     フォールバックする（エラー表示は出さない）。
   - 生成したページの実アスペクト比でセルの aspect-ratio を DESIGN の
     クリップ範囲（縦長 0.60〜0.85、横長は 1.33 まで）に丸めて更新する。 */
import { api } from "./api.js?build=20261204174624589-ff897379";

const DB_NAME = "bookshelf-covers";
const STORE = "covers";
const LIMIT_BYTES = 200 * 1024 * 1024; // 200MB
const MAX_CONCURRENT = 2;
const COVER_WIDTH = 400; // §8: 解像度は幅400px級に制限する

let pdfjsLibPromise = null;
function loadPdfjs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import("../vendor/pdfjs/pdf.min.mjs?build=20261204174624589-ff897379").then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.mjs?build=20261204174624589-ff897379", import.meta.url).href;
      return lib;
    });
  }
  return pdfjsLibPromise;
}

/* ---------- IndexedDB ---------- */
let dbPromise = null;
function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "key" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}
function tx(mode, fn) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    let result;
    Promise.resolve(fn(store)).then((r) => { result = r; }, reject);
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error("idb abort"));
  }));
}
function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, "readonly").objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}
async function idbPut(rec) {
  await tx("readwrite", (store) => reqToPromise(store.put(rec)));
  await evictIfNeeded();
}
async function evictIfNeeded() {
  // 保存時に全件を再計算し、上限超過分を last_used の古い順に追い出す
  const all = await tx("readonly", (store) => reqToPromise(store.getAll()));
  let total = all.reduce((s, r) => s + (r.size || 0), 0);
  if (total <= LIMIT_BYTES) return;
  const sorted = [...all].sort((a, b) => (a.last_used || 0) - (b.last_used || 0));
  const victims = [];
  for (const rec of sorted) {
    if (total <= LIMIT_BYTES) break;
    victims.push(rec.key);
    total -= rec.size || 0;
  }
  if (victims.length) {
    await tx("readwrite", (store) => Promise.all(victims.map((k) => reqToPromise(store.delete(k)))));
  }
}

/* ---------- 同時生成セマフォ（最大2件） ---------- */
let active = 0;
const waiters = [];
function acquire() {
  if (active < MAX_CONCURRENT) { active += 1; return Promise.resolve(); }
  return new Promise((resolve) => waiters.push(resolve));
}
function release() {
  active -= 1;
  const next = waiters.shift();
  if (next) { active += 1; next(); }
}

/* ---------- 表紙生成 ---------- */
const inflight = new Map(); // key -> Promise<{blob, aspect} | null>

function coverKey(book) {
  const v = book.content_version || (api.mode === "fixture" ? "fixture-v1" : null);
  return v ? `${book.file_id}@${v}` : null;
}

async function generateCover(book) {
  const pdfjsLib = await loadPdfjs();
  const version = book.content_version || (api.mode === "fixture" ? "fixture-v1" : "");
  const src = api.fileSource(book.file_id, version);
  const task = pdfjsLib.getDocument({
    url: src.url,
    httpHeaders: src.httpHeaders,
    disableStream: true,      // Range 専用（reader.js と同じ流儀）
    disableAutoFetch: true,
    rangeChunkSize: 65536,
  });
  const pdf = await task.promise;
  try {
    const pageNo = Math.min(Math.max(1, book.cover_page || 1), pdf.numPages);
    const page = await pdf.getPage(pageNo);
    const base = page.getViewport({ scale: 1 });
    const scale = COVER_WIDTH / base.width;
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
    if (!blob) return null;
    return { blob, aspect: base.width / base.height };
  } finally {
    // この版の pdf.js では document 側に destroy が無いため、loading task 側で破棄する
    if (typeof task.destroy === "function") task.destroy().catch(() => {});
    else if (typeof pdf.destroy === "function") pdf.destroy().catch(() => {});
  }
}

async function loadCover(book) {
  const key = coverKey(book);
  if (key && inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    // 1) IndexedDB キャッシュ
    if (key) {
      try {
        const hit = await idbGet(key);
        if (hit && hit.blob) {
          // last_used を更新する（LRU の鮮度。失敗しても表示は続ける）
          idbPut({ ...hit, last_used: Date.now() }).catch(() => {});
          return { blob: hit.blob, aspect: hit.aspect || null };
        }
      } catch (_) { /* キャッシュが使えなければ生成へ */ }
    }
    // 2) サーバー表紙（Drive サムネイルの中継。全端末で共有でき、端末生成より速い。
    //    表紙ページが1ページ目の本だけが対象：Drive サムネイルは常に1ページ目）
    if (key && (book.cover_page || 1) === 1) {
      const sb = await api.fetchCoverBlob(book.file_id).catch(() => null);
      if (sb) {
        let aspect = null;
        try {
          const bmp = await createImageBitmap(sb);
          aspect = bmp.width / bmp.height;
          if (bmp.close) bmp.close();
        } catch (_) { /* 比率が取れなくても表示は続ける */ }
        idbPut({ key, blob: sb, size: sb.size, aspect, last_used: Date.now() }).catch(() => {});
        return { blob: sb, aspect };
      }
    }
    // 3) 生成（同時2件まで）
    await acquire();
    try {
      const made = await generateCover(book);
      if (made && key) {
        idbPut({ key, blob: made.blob, size: made.blob.size, aspect: made.aspect, last_used: Date.now() }).catch(() => {});
      }
      return made;
    } finally {
      release();
    }
  })();
  if (key) {
    inflight.set(key, job);
    job.finally(() => { if (inflight.get(key) === job) inflight.delete(key); });
  }
  return job;
}

/* キャッシュだけを覗く（生成はしない）。読み込み画面の表紙表示用 */
export async function peekCover(book) {
  const key = coverKey(book);
  if (!key) return null;
  try {
    const hit = await idbGet(key);
    return hit && hit.blob ? { blob: hit.blob, aspect: hit.aspect || null } : null;
  } catch (_) { return null; }
}

/* ---------- セルへの適用 ---------- */
function clipAspect(aspect) {
  if (!aspect || !Number.isFinite(aspect)) return null;
  return aspect <= 1.0 ? Math.min(0.85, Math.max(0.60, aspect)) : Math.min(1.33, aspect);
}

const objectUrls = new WeakMap(); // covEl -> object URL（差し替え時に解放）

async function applyCover(covEl, book) {
  if (covEl.dataset.coverDone === "1") return;
  covEl.dataset.coverDone = "1";
  try {
    const made = await loadCover(book);
    if (!made || !made.blob) return; // 静かに CSS カバーへフォールバック
    if (!covEl.isConnected) return;
    const clipped = clipAspect(made.aspect);
    if (clipped) covEl.style.aspectRatio = String(clipped);
    const old = objectUrls.get(covEl);
    if (old) URL.revokeObjectURL(old);
    const url = URL.createObjectURL(made.blob);
    objectUrls.set(covEl, url);
    let img = covEl.querySelector("img.cov-img");
    if (!img) {
      img = document.createElement("img");
      img.className = "cov-img";
      img.alt = "";
      img.setAttribute("aria-hidden", "true");
      covEl.appendChild(img);
    }
    img.onerror = () => { try { img.remove(); } catch (_) {} delete covEl.dataset.coverDone; };
    img.src = url;
  } catch (_) {
    // 圏外・版不一致・生成失敗はすべて静かに装丁カバーのままにする
    delete covEl.dataset.coverDone;
  }
}

let observer = null;
function getObserver() {
  if (!observer) {
    observer = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const el = e.target;
        observer.unobserve(el);
        const book = pendingBooks.get(el);
        pendingBooks.delete(el);
        if (book) applyCover(el, book);
      }
    }, { rootMargin: "240px" }); // 画面内＋近傍だけ生成する（§8）
  }
  return observer;
}
const pendingBooks = new WeakMap(); // covEl -> book

/* coverEl で作った表紙要素に実表紙生成をフックする。
   ヒーロー・フォルダ代表サムネも coverEl 経由なので同じ仕組みが効く。 */
export function watchCover(covEl, book) {
  if (!covEl || !book || !book.file_id) return;
  if (typeof IntersectionObserver === "undefined") { applyCover(covEl, book); return; }
  pendingBooks.set(covEl, book);
  getObserver().observe(covEl);
}
