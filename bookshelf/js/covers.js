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
   - 版ずれキャッシュの救済（2026-12-05 追加）: Drive 側の再アップロードで
     content_version が変わると、開く/同期のタイミングで Worker が版を差し替え、
     旧版キーの表紙キャッシュが突然引けなくなる。実表紙は端末生成のみが頼りで
     （Drive サムネイルは大型 PDF で返らないことが多い）、再生成は数分級の
     全ページ走査級リクエストになるため、「最後に開いた本だけ表紙が消える」
     症状になっていた。対策として、現行版キーが外れたら同一 file_id の
     旧版キャッシュを即時表示し、裏で現行版を取り直して差し替える
     （stale-while-revalidate）。取得失敗時はビュー内で最大2回まで再試行する。
   - 不正 blob の回復（2026-12-05 追加）: サーバー表紙は復号できた場合のみ
     IDB へ保存し、表示に失敗した blob はその本のキャッシュを全版削除して
     再試行する。どちらも「壊れた blob が現行キーで残り続け、表紙が永久に
     回復しない」事故（実機で第七王子01〜03 が装丁のまま固まった件）への対策。
   - 生成したページの実アスペクト比でセルの aspect-ratio を DESIGN の
     クリップ範囲（縦長 0.60〜0.85、横長は 1.33 まで）に丸めて更新する。 */
import { api } from "./api.js?build=20261208155448031-f9c16ce4";

const DB_NAME = "bookshelf-covers";
const STORE = "covers";
const LIMIT_BYTES = 200 * 1024 * 1024; // 200MB
const MAX_CONCURRENT = 2;
const COVER_WIDTH = 400; // §8: 解像度は幅400px級に制限する

let pdfjsLibPromise = null;
function loadPdfjs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import("../vendor/pdfjs/pdf.min.mjs?build=20261208155448031-f9c16ce4").then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.mjs?build=20261208155448031-f9c16ce4", import.meta.url).href;
      return lib;
    });
  }
  return pdfjsLibPromise;
}

/* reader.js の pdfjsFontParams と同じ理由（日本語 CID フォントの CMap 必須）。
   表紙生成でも渡さないと日本語タイトル部分が空白の表紙になる。 */
function pdfjsFontParams() {
  return {
    cMapUrl: new URL("../vendor/pdfjs/cmaps/", import.meta.url).href,
    cMapPacked: true,
    standardFontDataUrl: new URL("../vendor/pdfjs/standard_fonts/", import.meta.url).href,
  };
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
async function idbDelete(key) {
  await tx("readwrite", (store) => reqToPromise(store.delete(key)));
}
/* その本のキャッシュを全版まとめて消す（表示できない blob が入った時の回復用）。
   現行キーだけ消しても、旧版救済（stale-while-revalidate）が同じ不正 blob を
   返し続けることがあるため、file_id 単位で消す。 */
async function idbDeleteFileVersions(fileId) {
  const all = await tx("readonly", (store) => reqToPromise(store.getAll()));
  const prefix = `${fileId}@`;
  const keys = (all || []).filter((r) => r && typeof r.key === "string" && r.key.startsWith(prefix)).map((r) => r.key);
  if (keys.length) {
    await tx("readwrite", (store) => Promise.all(keys.map((k) => reqToPromise(store.delete(k)))));
  }
}
/* 同一 file_id の旧版キャッシュを探す（版差し替えで現行キーが外れた時の救済用）。
   last_used が最新のものを返す。該当が無ければ null。 */
async function idbGetAnyVersion(fileId) {
  const all = await tx("readonly", (store) => reqToPromise(store.getAll()));
  const prefix = `${fileId}@`;
  const cands = (all || []).filter((r) => r && r.blob && typeof r.key === "string" && r.key.startsWith(prefix));
  if (!cands.length) return null;
  cands.sort((a, b) => (b.last_used || 0) - (a.last_used || 0));
  return cands[0];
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
    ...pdfjsFontParams(),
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

/* サーバー表紙 → 端末生成 の順で実表紙を取りに行き、取れたら現行キーで保存する */
async function fetchAndCacheCover(book, key) {
  // サーバー表紙（Drive サムネイルの中継。全端末で共有でき、端末生成より速い。
  // 表紙ページが1ページ目の本だけが対象：Drive サムネイルは常に1ページ目）
  if (key && (book.cover_page || 1) === 1) {
    const sb = await api.fetchCoverBlob(book.file_id).catch(() => null);
    if (sb) {
      /* 復号できた場合のみ保存・返却する。復号できない blob を IDB に入れると、
         loadCover がそれを返し続け、その本の表紙が永久に回復しなくなる
         （2026-12-05 実機障害: 第七王子01〜03 が装丁のまま固まった件の対策）。
         復号できないサーバー blob は捨てて、下の端末生成へフォールバックする。 */
      let aspect = null;
      let decodable = false;
      if (typeof createImageBitmap === "function") {
        try {
          const bmp = await createImageBitmap(sb);
          aspect = bmp.width / bmp.height;
          if (bmp.close) bmp.close();
          decodable = true;
        } catch (_) { decodable = false; }
      } else {
        decodable = true; // 検証手段が無い環境では従来どおり受け入れる
      }
      if (decodable) {
        idbPut({ key, blob: sb, size: sb.size, aspect, last_used: Date.now() }).catch(() => {});
        return { blob: sb, aspect };
      }
    }
  }
  // 生成（同時2件まで）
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
}

const revalidating = new Set(); // key: 裏での取り直しが進行中（重複起動防止）

async function loadCover(book) {
  const key = coverKey(book);
  if (key && inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    // 1) IndexedDB キャッシュ（現行版キー）
    //    ここでは blob の復号検証をしない: 全セルで復号を回すコストを避けるためで、
    //    不正 blob は表示側（applyCover の img.onerror）が検知してキャッシュを
    //    消し、再試行で回復する経路に寄せている。
    if (key) {
      try {
        const hit = await idbGet(key);
        if (hit && hit.blob) {
          // last_used を更新する（LRU の鮮度。失敗しても表示は続ける）
          idbPut({ ...hit, last_used: Date.now() }).catch(() => {});
          return { blob: hit.blob, aspect: hit.aspect || null, instant: true };
        }
      } catch (_) { /* キャッシュが使えなければ次へ */ }
    }
    // 1.5) 版ずれ救済: 旧版の表紙が残っていれば即時にそれを返し、現行版は裏で取り直す。
    //      版の差し替え（Drive 再アップロードを開く/同期で検知）直後でも表紙が消えない。
    try {
      const stale = await idbGetAnyVersion(book.file_id);
      if (stale && stale.blob) {
        if (key && !revalidating.has(key)) {
          revalidating.add(key);
          fetchAndCacheCover(book, key)
            .catch(() => {})
            .finally(() => revalidating.delete(key));
        }
        return { blob: stale.blob, aspect: stale.aspect || null, instant: true };
      }
    } catch (_) { /* 救済が使えなければ通常取得へ */ }
    // 2) サーバー表紙 → 3) 生成
    return fetchAndCacheCover(book, key);
  })();
  if (key) {
    inflight.set(key, job);
    job.finally(() => { if (inflight.get(key) === job) inflight.delete(key); });
  }
  return job;
}

/* キャッシュだけを覗く（生成はしない）。読み込み画面の表紙表示用。
   現行版が無ければ旧版でも返す（版差し替え直後の読み込み画面で表紙が消えないように） */
export async function peekCover(book) {
  const key = coverKey(book);
  try {
    if (key) {
      const hit = await idbGet(key);
      if (hit && hit.blob) return { blob: hit.blob, aspect: hit.aspect || null };
    }
    const stale = await idbGetAnyVersion(book.file_id);
    return stale && stale.blob ? { blob: stale.blob, aspect: stale.aspect || null } : null;
  } catch (_) { return null; }
}

/* ---------- セルへの適用 ---------- */
function clipAspect(aspect) {
  if (!aspect || !Number.isFinite(aspect)) return null;
  return aspect <= 1.0 ? Math.min(0.85, Math.max(0.60, aspect)) : Math.min(1.33, aspect);
}

const objectUrls = new WeakMap(); // covEl -> object URL（差し替え時に解放）

async function applyCover(covEl, book, attempt = 0) {
  if (covEl.dataset.coverDone === "1") return;
  covEl.dataset.coverDone = "1";
  try {
    const made = await loadCover(book);
    if (!made || !made.blob) { scheduleCoverRetry(covEl, book, attempt); return; }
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
    img.onerror = () => {
      try { img.remove(); } catch (_) {}
      /* 表示できない blob はキャッシュ側の不良とみなし、その本のキャッシュ
         （現行キー＋旧版）を消してから再試行する。消さずに再試行しても
         loadCover が同じ不正 blob を返し続け、表紙が永久に回復しない。 */
      idbDeleteFileVersions(book.file_id).catch(() => {});
      scheduleCoverRetry(covEl, book, attempt);
    };
    /* 到着の見せ方（ラウンド12、Neon のデザイン推敲を統合）:
       IDB から即時に出た表紙はアニメーションなし（開いた瞬間に並んでいる感覚）。
       非同期に届いた表紙だけ、デコード完了後に 150ms の不透明度フェードで
       定着させる（バラバラに届く表紙のパツ切りが周辺視野で点滅して見えるのを
       防ぐ）。視差効果を減らす設定では即時表示にする。 */
    const reduceMotion = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const useFade = !made.instant && !reduceMotion && typeof img.decode === "function";
    img.classList.toggle("fade", useFade);
    img.classList.remove("on");
    img.src = url;
    if (useFade) {
      img.decode().then(() => img.classList.add("on"), () => img.classList.add("on"));
    }
  } catch (_) {
    // 圏外・版不一致・生成失敗はすべて静かに装丁カバーのままにする（再試行はする）
    scheduleCoverRetry(covEl, book, attempt);
  }
}

/* 取得失敗時のビュー内再試行（最大2回、4秒→12秒）。
   版フリップ直後の 409 や一時的な生成失敗で、その表示中ずっと装丁カバーのまま
   固まらないようにする。再描画を待たずに回復するのが目的。 */
function scheduleCoverRetry(covEl, book, attempt) {
  delete covEl.dataset.coverDone;
  if (attempt >= 2 || !covEl.isConnected) return;
  const delay = attempt === 0 ? 4000 : 12000;
  setTimeout(() => {
    if (covEl.isConnected) applyCover(covEl, book, attempt + 1).catch(() => {});
  }, delay);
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
