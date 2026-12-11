// オフライン保存の実働（ラウンド6、design-v3 §37）
// 保存先は IndexedDB「bookshelf-offline」：
//   meta  … 完成した本のメタ＋スナップショット（manifest 全体）
//   data  … 完成した PDF 本体（Blob）
//   parts … 取得途中のチャンク（再開用。完成時に消す）
// サーバー側に状態は持たない。版の確認はダウンロード開始時の manifest と、
// 取得中の file エンドポイントの 409（版変更）で行う。
// 完成処理（data＋meta＋parts 後片付け）と削除は単一トランザクションで原子的に行う
// （片方だけ書けて版と本体がずれる事故を防ぐ。Codex r6 1周目・致命的指摘への対応）。
import { api } from "./api.js?build=20261211093610166-f8f16608";
import { planChunks, missingChunks, OFFLINE_LIMIT_BYTES, createSaveJobTracker } from "./offline-core.js?build=20261211093610166-f8f16608";

const DB_NAME = "bookshelf-offline";
const DB_VERSION = 1;

let dbPromise = null;
function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "file_id" });
        if (!db.objectStoreNames.contains("data")) db.createObjectStore("data", { keyPath: "file_id" });
        if (!db.objectStoreNames.contains("parts")) db.createObjectStore("parts", { keyPath: "key" });
      };
      req.onsuccess = () => {
        const db = req.result;
        // 将来の DB 版上げを妨げないよう、版変更が来たら接続を手放す
        db.onversionchange = () => { db.close(); dbPromise = null; };
        resolve(db);
      };
      req.onerror = () => { dbPromise = null; reject(req.error); };
    });
  }
  return dbPromise;
}
function tx(db, store, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    const req = fn(s);
    t.oncomplete = () => resolve(req?.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error("idb aborted"));
  });
}
// 複数ストアを1トランザクションで触る版（完成・削除の原子性のため）
function txMulti(db, stores, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    const map = {};
    for (const name of stores) map[name] = t.objectStore(name);
    fn(map);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error("idb aborted"));
  });
}
const idbGet = async (store, key) => tx(await openDb(), store, "readonly", (s) => s.get(key));
const idbGetAll = async (store) => tx(await openDb(), store, "readonly", (s) => s.getAll());
const idbPut = async (store, value) => tx(await openDb(), store, "readwrite", (s) => s.put(value));

const partKey = (fileId, version, index) => `${fileId}@${version}#${index}`;
const partPrefix = (fileId, version) => `${fileId}@${version}#`;

async function listParts(fileId, version) {
  const all = await idbGetAll("parts");
  const prefix = partPrefix(fileId, version);
  return all.filter((p) => p.key.startsWith(prefix));
}
async function listPartKeys(fileId, version = null) {
  const all = await idbGetAll("parts");
  return all.map((p) => p.key).filter((k) => version == null ? k.startsWith(`${fileId}@`) : k.startsWith(partPrefix(fileId, version)));
}
async function deletePartKeys(keys) {
  if (!keys.length) return;
  const db = await openDb();
  await txMulti(db, ["parts"], "readwrite", (s) => { for (const k of keys) s.parts.delete(k); });
}
// 指定版以外の途中チャンクは再開に使えないため回収する（容量の無駄を残さない）
async function deleteStaleParts(fileId, keepVersion) {
  const keys = (await listPartKeys(fileId)).filter((k) => !k.startsWith(partPrefix(fileId, keepVersion)));
  await deletePartKeys(keys);
}

/* 同一書籍に対する保存・削除の直列化（複数タブ内・連打での交錯防止） */
const locks = new Map();
function withLock(fileId, fn) {
  const prev = locks.get(fileId) || Promise.resolve();
  const run = prev.then(fn, fn);
  locks.set(fileId, run.catch(() => {}));
  return run;
}

/* 保存ジョブの状態（ラウンド18）。ジョブはシートの開閉・本の開閉から切り離して保持する：
   シートを閉じても、本を閉じて棚に戻っても、アプリが生きている限り裏で続く。
   進捗・完了・失敗はここを正として、シートは開くたびに読み直し＋購読で追う。 */
const jobTracker = createSaveJobTracker();
export function getSaveJob(fileId) { return jobTracker.get(fileId); }
export function subscribeSaveJob(fileId, cb) { return jobTracker.subscribe(fileId, cb); }
export function onSaveSettled(cb) { return jobTracker.onSettled(cb); }

/* 描画側との帯域調整ゲート（ラウンド18）。リーダーが「描画が落ち着くまで待つ」関数を
   差し込むと、保存側はチャンク取得の前にそれを待つ（読書中のページ取得・描画を優先する）。
   ゲート未設定の環境では何もしない。ゲートの失敗で保存自体は止めない。 */
let fetchGate = null;
export function setOfflineFetchGate(fn) { fetchGate = typeof fn === "function" ? fn : null; }
async function passFetchGate() {
  if (!fetchGate) return;
  try { await fetchGate(); } catch { /* ゲートの失敗で保存を止めない */ }
}

/* 同一書籍の保存の二重起動防止（裏で実行中なら同じ Promise を返す。
   「続きを保存」の再押下やシート開き直しで二重に走らせないため） */
const inflight = new Map();

// ---- 公開 API ----
export async function listSaved() {
  const metas = await idbGetAll("meta");
  return metas.sort((a, b) => (b.saved_at || 0) - (a.saved_at || 0));
}
export async function getSaved(fileId) {
  return (await idbGet("meta", fileId)) || null;
}
export async function getBlob(fileId) {
  const row = await idbGet("data", fileId);
  return row?.blob || null;
}
export function removeBook(fileId) {
  return withLock(fileId, async () => {
    const keys = await listPartKeys(fileId);
    const db = await openDb();
    await txMulti(db, ["meta", "data", "parts"], "readwrite", (s) => {
      s.meta.delete(fileId);
      s.data.delete(fileId);
      for (const k of keys) s.parts.delete(k);
    });
  });
}
// 途中まで取得した分の進捗（再開表示用）。完成レコードがある場合は null。
// size が分からない呼び出しでは percent/total を null にして、受信バイト数だけを返す。
export async function partialInfo(fileId, version, size = null) {
  if (!version) return null;
  const parts = await listParts(fileId, version);
  if (!parts.length) return null;
  const bytes = parts.reduce((sum, p) => sum + (p.blob?.size || 0), 0);
  return {
    received: parts.length,
    total: size ? planChunks(size).length : null,
    bytes,
    percent: size ? Math.min(99, Math.floor((bytes / size) * 100)) : null,
  };
}
export async function storageEstimate() {
  try {
    if (navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      return { usage: est.usage ?? null, quota: est.quota ?? null };
    }
  } catch { /* 目安が取れない端末では無しでよい */ }
  return { usage: null, quota: null };
}

// 本を端末に保存する。onProgress(percent) を進捗のたびに呼ぶ。
// 失敗時は parts を残して投げる（呼び出し側は再開できる旨を表示する）。
// エラーの code: SIZE_LIMIT / SIZE_UNKNOWN / VERSION_CHANGED / RANGE_MISMATCH / NETWORK
// ジョブの成否・進捗は jobTracker にも記録される（シートを閉じていても追える。ラウンド18）。
export function saveBook(fileId, { onProgress } = {}) {
  const existing = inflight.get(fileId);
  if (existing) return existing;
  const p = withLock(fileId, () => saveBookInner(fileId, onProgress));
  inflight.set(fileId, p);
  const clear = () => { if (inflight.get(fileId) === p) inflight.delete(fileId); };
  p.then(clear, clear);
  return p;
}
async function saveBookInner(fileId, onProgress) {
  try {
    return await saveBookInnerImpl(fileId, onProgress);
  } catch (e) {
    jobTracker.fail(fileId, (e && e.code) || "NETWORK");
    throw e;
  }
}
async function saveBookInnerImpl(fileId, onProgress) {
  const manifest = await api.getOfflineManifest(fileId);
  const size = manifest.file_size;
  if (!Number.isSafeInteger(size) || size <= 0) { const e = new Error("file size unknown"); e.code = "SIZE_UNKNOWN"; throw e; }
  if (size > OFFLINE_LIMIT_BYTES) { const e = new Error("file too large"); e.code = "SIZE_LIMIT"; throw e; }
  const version = manifest.content_version;
  await deleteStaleParts(fileId, version);
  const plan = planChunks(size);
  const planByIndex = new Map(plan.map((c) => [c.index, c]));

  // 再開時は既存チャンクを計画と照合し、サイズの合わないものは捨てて取り直す
  const stored = await listParts(fileId, version);
  const done = new Set();
  const invalidKeys = [];
  for (const p of stored) {
    const idx = Number(p.key.split("#")[1]);
    const expect = planByIndex.get(idx);
    if (expect && p.blob && p.blob.size === expect.end - expect.start + 1) done.add(idx);
    else invalidKeys.push(p.key);
  }
  await deletePartKeys(invalidKeys);
  let receivedBytes = 0;
  for (const idx of done) { const c = planByIndex.get(idx); receivedBytes += c.end - c.start + 1; }
  // ジョブ記録を開始する（再開時は既存の受信量を引き継ぐ）。以降の進捗はシート無しでも追える
  jobTracker.start(fileId, { size, version, title: manifest.book?.title || null, receivedBytes });
  const report = () => {
    onProgress?.(Math.min(100, Math.floor((receivedBytes / size) * 100)));
    jobTracker.progress(fileId, receivedBytes, size);
  };
  report();

  const url = api.fileSource(fileId, version).url;
  for (const chunk of missingChunks(plan, done)) {
    // 描画が活発な間はチャンク取得を譲る（読書中のページ取得・描画を優先。ラウンド18）
    await passFetchGate();
    const headers = { ...api.authHeaders(), "X-Content-Version": version, Range: `bytes=${chunk.start}-${chunk.end}` };
    let res;
    try { res = await fetch(url, { headers }); }
    catch (cause) { const e = new Error("network error"); e.code = "NETWORK"; e.cause = cause; throw e; }
    if (res.status === 409) {
      // 版が動いた：この版の途中分はもう使えないため回収してから知らせる
      await deletePartKeys(await listPartKeys(fileId, version));
      const e = new Error("version changed"); e.code = "VERSION_CHANGED"; throw e;
    }
    if (res.status === 200) {
      // Range を無視する配信（フィクスチャ等）：本体全体が返る。サイズ一致なら一括で完成させる
      const blob = await res.blob();
      if (blob.size !== size) { const e = new Error("range ignored with unexpected size"); e.code = "RANGE_MISMATCH"; throw e; }
      await completeSave(fileId, manifest, blob);
      onProgress?.(100);
      jobTracker.done(fileId);
      return manifest;
    }
    if (res.status !== 206 || !res.ok) { const e = new Error(`download failed: ${res.status}`); e.code = "NETWORK"; throw e; }
    // 206 は Content-Range で位置と総量を照合する（同じ長さの別範囲を掴まないため）
    const cr = res.headers.get("Content-Range");
    if (cr) {
      const m = cr.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
      if (!m || Number(m[1]) !== chunk.start || Number(m[2]) !== chunk.end || Number(m[3]) !== size) {
        const e = new Error("content-range mismatch"); e.code = "RANGE_MISMATCH"; throw e;
      }
    }
    const blob = await res.blob();
    const expected = chunk.end - chunk.start + 1;
    if (blob.size !== expected) { const e = new Error("short chunk"); e.code = "RANGE_MISMATCH"; throw e; }
    await idbPut("parts", { key: partKey(fileId, version, chunk.index), blob });
    receivedBytes += blob.size;
    report();
  }
  // 全チャンクがそろった：順番に結合し、サイズ一致を確かめてから完成扱いにする
  const parts = await listParts(fileId, version);
  parts.sort((a, b) => Number(a.key.split("#")[1]) - Number(b.key.split("#")[1]));
  const blob = new Blob(parts.map((p) => p.blob), { type: "application/pdf" });
  if (blob.size !== size) { const e = new Error("assembled size mismatch"); e.code = "RANGE_MISMATCH"; throw e; }
  await completeSave(fileId, manifest, blob);
  onProgress?.(100);
  jobTracker.done(fileId);
  return manifest;
}

async function completeSave(fileId, manifest, blob) {
  const partKeys = await listPartKeys(fileId, manifest.content_version);
  const db = await openDb();
  // 本体・メタ・途中分の後片付けを1トランザクションで確定する（版と本体のずれを作らない）
  await txMulti(db, ["data", "meta", "parts"], "readwrite", (s) => {
    s.data.put({ file_id: fileId, blob });
    s.meta.put({
      file_id: fileId,
      title: manifest.book?.title || fileId,
      content_version: manifest.content_version,
      file_size: manifest.file_size,
      saved_at: Math.floor(Date.now() / 1000),
      snapshot: manifest,
    });
    for (const k of partKeys) s.parts.delete(k);
  });
}
