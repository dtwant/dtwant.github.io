/* 本文検索の索引の調達（ラウンド17 Phase 2、design-final.md §3／§5／§6）。
   IndexedDB キャッシュ → サーバー取得の順で、検証に合格した索引だけを返す。
   開封・描画の経路からは呼ばない（呼び出しは検索シートを開いた時だけ。
   reader.js の openTextSearch からのみ使うこと）。

   版の結び付け（§5 の厳格ルール）: キャッシュは「開いている本の現在の
   content_version と一致し、sha256 の再照合と text_version の導出照合を
   通ったもの」だけを使う。ページ数だけの一致では使わない。
   検証不合格のキャッシュ・索引は破棄し、自動の取り直しは同一セッション
   （このページの生存期間）で1回まで。それでも合わなければ failed 表示に倒す。 */
import { api, ApiError } from "./api.js?build=20261211093610166-f8f16608";
import {
  TEXT_SPEC, validateFetchedIndex, validateIndexShape, sha256HexOfTexts,
  deriveTextVersion, buildNormPages,
} from "./textsearch-core.js?build=20261211093610166-f8f16608";
import { logSearchEvent } from "./searchlog.js?build=20261211093610166-f8f16608";

const DB_NAME = "bookshelf-texts";
const DB_VERSION = 1;
const STORE = "indexes";

/* ---------- 停止フラグ（ロールバックの既定 = 検索のみ停止。§10） ----------
   端末ローカル。'off' の間は検索シートが停止表示に倒れ、読書は無影響。
   コンソール救済: window.__bookshelfTextSearch.stop() / .start() */
const STOP_KEY = "bookshelf.textSearchMode";
export function textSearchStopped() {
  try { return localStorage.getItem(STOP_KEY) === "off"; } catch (_) { return false; }
}
function setTextSearchStopped(off) {
  try {
    if (off) localStorage.setItem(STOP_KEY, "off");
    else localStorage.removeItem(STOP_KEY);
  } catch (_) {}
}
if (typeof window !== "undefined") {
  try {
    window.__bookshelfTextSearch = {
      stop: () => setTextSearchStopped(true),
      start: () => setTextSearchStopped(false),
      stopped: () => textSearchStopped(),
    };
  } catch (_) {}
}

/* ---------- IndexedDB ---------- */
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "fileId" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function tx(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    let out;
    t.oncomplete = () => { try { db.close(); } catch (_) {} resolve(out); };
    t.onerror = () => { try { db.close(); } catch (_) {} reject(t.error); };
    t.onabort = () => { try { db.close(); } catch (_) {} reject(t.error || new Error("idb aborted")); };
    out = fn(store);
  });
}
const idbGet = async (fileId) => {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const t = db.transaction(STORE, "readonly");
      const r = t.objectStore(STORE).get(fileId);
      r.onsuccess = () => { try { db.close(); } catch (_) {} resolve(r.result || null); };
      r.onerror = () => { try { db.close(); } catch (_) {} resolve(null); };
    });
  } catch (_) { return null; }
};
const idbPut = (record) => tx("readwrite", (s) => { s.put(record); return null; }).catch(() => {});
const idbDelete = (fileId) => tx("readwrite", (s) => { s.delete(fileId); return null; }).catch(() => {});

/* ---------- セッション内メモリ（ページ生存期間だけ） ---------- */
let mem = null; // { fileId, contentVersion, textVersion, normPages, meta }
const sessionEmpty = new Set(); // `${fileId}|${contentVersion}`（empty は版に対して最終状態）
const refetchUsed = new Set(); // 自動取り直しを使い切ったキー
const inFlight = new Map(); // fileId -> Promise（同時 ensure の合流）

const keyOf = (fileId, contentVersion) => `${fileId}|${contentVersion}`;

async function adoptReady(fileId, idx, textVersion, fromCache) {
  const normPages = buildNormPages(idx.texts);
  const meta = { pages: idx.pages, pagesWithText: idx.pages_with_text, pagesFailed: idx.pages_failed, textVersion };
  mem = { fileId, contentVersion: idx.content_version, textVersion, normPages, meta };
  return { state: "ready", normPages, meta, fromCache };
}

/* IDB レコードの検証（§5: 版一致＋完全ハッシュ再照合＋導出照合を通ったものだけ使う） */
async function validateRecord(rec, fileId, contentVersion, totalPages) {
  if (!rec) return "no_record";
  if (rec.contentVersion !== contentVersion) return "version_mismatch";
  if (rec.spec !== TEXT_SPEC) return "bad_spec";
  if (rec.pages !== totalPages) return "pages_mismatch";
  const shape = validateIndexShape({
    v: 1, file_id: rec.fileId, content_version: rec.contentVersion, source_md5: rec.sourceMd5,
    spec: rec.spec, pages: rec.pages, pages_with_text: rec.pagesWithText,
    pages_failed: rec.pagesFailed, sha256: rec.sha256, texts: rec.texts,
  });
  if (shape) return shape;
  const sha = await sha256HexOfTexts(rec.texts);
  if (sha !== rec.sha256) return "sha_mismatch";
  const tv = await deriveTextVersion(rec.contentVersion, rec.sourceMd5, rec.spec);
  if (tv !== rec.textVersion) return "text_version_mismatch";
  return null;
}

async function saveRecord(fileId, idx, textVersion) {
  await idbPut({
    fileId, textVersion, contentVersion: idx.content_version, sourceMd5: idx.source_md5,
    spec: idx.spec, generation: idx.generation ?? null, pages: idx.pages,
    pagesWithText: idx.pages_with_text, pagesFailed: idx.pages_failed,
    sha256: idx.sha256, texts: idx.texts, savedAt: Date.now(),
  });
}

/* 取得→検証。invalid の場合は自動で1回だけ取り直す（allowRefetch の範囲で）。
   戻り値: ensureTextIndex と同じ形 */
async function fetchAndAdopt(fileId, contentVersion, totalPages, allowRefetch) {
  const t0 = performance.now();
  let noStore = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    let res = null;
    let fetchInvalid = null; // 取得はできたが中身が検証に耐えない（サイズ超過・JSON破損）
    try {
      res = await api.fetchBookText(fileId, { noStore });
    } catch (e) {
      if (e instanceof ApiError && (e.code === "TEXT_TOO_LARGE" || e.code === "TEXT_BAD_JSON")) {
        fetchInvalid = e.code === "TEXT_TOO_LARGE" ? "too_large" : "bad_json";
      } else {
        logSearchEvent(fileId, "net_error", {});
        return { state: "error", error: e };
      }
    }
    if (fetchInvalid) {
      logSearchEvent(fileId, "invalid", { detail: fetchInvalid });
      await idbDelete(fileId);
      const key = keyOf(fileId, contentVersion);
      if (attempt === 0 && allowRefetch && !refetchUsed.has(key)) {
        refetchUsed.add(key);
        logSearchEvent(fileId, "refetch");
        noStore = true;
        continue;
      }
      return { state: "failed", reason: "invalid" };
    }
    if (res.kind === "empty") {
      logSearchEvent(fileId, "empty");
      sessionEmpty.add(keyOf(fileId, contentVersion)); // empty は版に対して最終状態（セッション内は再確認しない）
      return { state: "empty" };
    }
    if (res.kind === "pending") { logSearchEvent(fileId, "pending"); return { state: "pending" }; }
    if (res.kind === "failed") { logSearchEvent(fileId, "failed"); return { state: "failed" }; }
    // res.kind === "ready"
    const bad = await validateFetchedIndex(res.index, {
      fileId, contentVersion, totalPages, headerTextVersion: res.headerTextVersion || null,
    });
    if (!bad) {
      const tv = await deriveTextVersion(res.index.content_version, res.index.source_md5, res.index.spec);
      await saveRecord(fileId, res.index, tv);
      logSearchEvent(fileId, "fetch_ok", { ms: performance.now() - t0 });
      return adoptReady(fileId, res.index, tv, false);
    }
    logSearchEvent(fileId, "invalid", { detail: bad });
    await idbDelete(fileId);
    const key = keyOf(fileId, contentVersion);
    if (attempt === 0 && allowRefetch && !refetchUsed.has(key)) {
      refetchUsed.add(key);
      logSearchEvent(fileId, "refetch");
      noStore = true; // HTTP キャッシュの同じバイトを掴み直さない
      continue;
    }
    return { state: "failed", reason: "invalid" };
  }
  return { state: "failed", reason: "invalid" };
}

/* 索引の調達。opts: { fileId, contentVersion, totalPages, force }
   force は [もう一度確認する]／[もう一度試す] 用（キャッシュを飛ばして最新確認）。
   戻り値: { state: "ready", normPages, meta, fromCache }
         | { state: "empty" | "pending" | "failed", reason? }
         | { state: "error", error } */
export function ensureTextIndex(opts) {
  const { fileId, contentVersion, totalPages } = opts;
  const force = !!opts.force;
  if (!force && inFlight.has(fileId)) return inFlight.get(fileId);
  const p = (async () => {
    try {
      // 1) メモリ（同一セッションで検証済みのもの）
      if (!force && mem && mem.fileId === fileId && mem.contentVersion === contentVersion && mem.meta.pages === totalPages) {
        logSearchEvent(fileId, "cache_hit");
        return { state: "ready", normPages: mem.normPages, meta: mem.meta, fromCache: true };
      }
      // 2) empty のセッション内確定
      if (!force && sessionEmpty.has(keyOf(fileId, contentVersion))) return { state: "empty" };
      // 3) IndexedDB
      if (!force) {
        const rec = await idbGet(fileId).catch(() => null);
        if (rec) {
          const bad = await validateRecord(rec, fileId, contentVersion, totalPages);
          if (!bad) {
            logSearchEvent(fileId, "cache_hit");
            return adoptReady(fileId, {
              content_version: rec.contentVersion, pages: rec.pages,
              pages_with_text: rec.pagesWithText, pages_failed: rec.pagesFailed, texts: rec.texts,
            }, rec.textVersion, true);
          }
          // 壊れた／版の合わないキャッシュは捨てて取得に進む（この取得が回復そのもの）
          logSearchEvent(fileId, "invalid", { detail: bad === "no_record" ? "bad_v" : bad });
          await idbDelete(fileId);
          return await fetchAndAdopt(fileId, contentVersion, totalPages, false);
        }
      }
      // 4) サーバー取得
      return await fetchAndAdopt(fileId, contentVersion, totalPages, true);
    } finally {
      inFlight.delete(fileId);
    }
  })();
  inFlight.set(fileId, p);
  return p;
}
