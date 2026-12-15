/* 表紙生成 — ブラウザ生成＋IndexedDB LRU（設計 §8）。
   - pdf.js で本の cover_page を canvas 描画し、JPEG blob 化する。
     取得は api.fileSource(fileId, contentVersion)（fixture モードは sample.pdf）。
     pdf.js の読み込みは reader.js の loadPdfjs と同じ流儀（Range 専用設定）。
   - IndexedDB（bookshelf-covers）は DB v2 で2ストアに分離した:
       covers: blob 本体 { key, blob }
       meta:   { key, file_id, size, aspect, last_used }（file_id インデックスつき）
     キーは `${file_id}@${content_version}`。合計 200MB を上限に last_used の
     古い順で追い出す（LRU）。v1 では単一ストアに blob とメタを同居させ、
     ヒットのたびに「last_used 更新の put（blob ごと再書き込み）」と
     「evictIfNeeded の getAll()（全 blob のメモリ展開）」が走っていた。
     v2 では旧版検索・LRU・全版削除がメタだけで完結し、ヒット時の
     last_used 更新はメタのみ（1時間にスロットル）になった。
     v1→v2 移行は onupgradeneeded でメタだけを書き写す（blob はコピー
     しないので quota の一時増が無い）。キャッシュなので、移行に失敗した
     レコードは再取得で回復する。
   - セッション内のメモリキャッシュ（上限48件）を最前面に置く。フォルダの
     行き来では IDB を介さず即時に出る。キーが版を含むため古い版を
     掴み続けることはない。表示エラー時の全版削除ではメモリ側も必ず消す。
   - セルが IntersectionObserver で可視になったら非同期で生成/取得する。
     同時生成は最大2件。失敗（圏外・版不一致など）は静かに CSS 装丁カバーへ
     フォールバックする（エラー表示は出さない）。
   - 版ずれキャッシュの救済（2026-12-05 追加）: Drive 側の再アップロードで
     content_version が変わると、開く/同期のタイミングで Worker が版を差し替え、
     旧版キーの表紙キャッシュが突然引けなくなる。対策として、現行版キーが
     外れたら同一 file_id の旧版キャッシュを即時表示し、裏で現行版を
     取り直して差し替える（stale-while-revalidate）。取得失敗時は
     ビュー内で最大2回まで再試行する。
   - 不正 blob の回復（2026-12-05 追加）: サーバー表紙は復号できた場合のみ
     IDB へ保存し、表示に失敗した blob はその本のキャッシュを全版削除して
     再試行する。どちらも「壊れた blob が現行キーで残り続け、表紙が永久に
     回復しない」事故（実機で第七王子01〜03 が装丁のまま固まった件）への対策。
     端末生成の blob も無検証で保存していた穴を v2 で塞ぎ、生成側も同じ
     復号検証を通った場合のみ保存する（復号できない生成物は保存せず、
     経路ログに gen_bad を残す）。
   - 認証回復（2026-12-14 追加）: 表紙・ファイル取得が認証なし／401 の間は
     取得を開始せず、セッション再発行後に1回だけ再試行する。確立できない
     セルは認証待ちに駐車し、セッション回復の合図で再描画なしに再開する
     （認証なしで端末生成へ進み 401 を連打する事故の対策）。
   - 経路ログ（coverlog.js）: どの分岐で表示されたか／どこで失敗したかを
     端末内に構造化して残し、相談送信時に自動添付する。「決まった本だけ
     遅い」の次回発生時に、端末の IDB を外から観測できないままでも
     経路だけは確定できるようにするための観測基盤。
   - 生成したページの実アスペクト比でセルの aspect-ratio を DESIGN の
     クリップ範囲（縦長 0.60〜0.85、横長は 1.33 まで）に丸めて更新する。 */
import { api } from "./api.js?build=20261215111545351-22592d6f";
import { logCoverEvent } from "./coverlog.js?build=20261215111545351-22592d6f";

const DB_NAME = "bookshelf-covers";
const STORE = "covers"; // blob 本体 { key, blob }
const META = "meta";    // { key, file_id, size, aspect, last_used }
const DB_VERSION = 2;
const LIMIT_BYTES = 200 * 1024 * 1024; // 200MB
const TOUCH_INTERVAL_MS = 60 * 60 * 1000; // last_used 更新の最小間隔（メタのみ書く）
const MAX_CONCURRENT = 2;
const COVER_WIDTH = 400; // §8: 解像度は幅400px級に制限する
const MEM_MAX = 48; // セッション内メモリキャッシュの上限（件数）

let pdfjsLibPromise = null;
function loadPdfjs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import("../vendor/pdfjs/pdf.min.mjs?build=20261215111545351-22592d6f").then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.mjs?build=20261215111545351-22592d6f", import.meta.url).href;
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

/* ---------- メモリキャッシュ（セッション内、キー＝版つき） ---------- */
const memCache = new Map(); // key -> { blob, aspect }（挿入順＝LRU）
function memGet(key) {
  const v = memCache.get(key);
  if (!v) return null;
  memCache.delete(key);
  memCache.set(key, v);
  return v;
}
function memSet(key, v) {
  memCache.delete(key);
  memCache.set(key, v);
  while (memCache.size > MEM_MAX) memCache.delete(memCache.keys().next().value);
}
function memDeleteFile(fileId) {
  const prefix = `${fileId}@`;
  for (const k of [...memCache.keys()]) if (k.startsWith(prefix)) memCache.delete(k);
}

/* ---------- IndexedDB（v2: blob とメタの分離） ---------- */
function fileIdOfKey(key) {
  const i = typeof key === "string" ? key.indexOf("@") : -1;
  return i > 0 ? key.slice(0, i) : String(key || "");
}

let dbPromise = null;
function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (ev) => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "key" });
        if (!db.objectStoreNames.contains(META)) {
          const meta = db.createObjectStore(META, { keyPath: "key" });
          meta.createIndex("by_file", "file_id", { unique: false });
        }
        if (ev.oldVersion >= 1 && ev.oldVersion < 2) {
          /* v1→v2 移行: 既存レコードからメタだけを書き写す。blob は
             コピーしない（容量の一時増や移行失敗の範囲を最小にする）。
             書き写し漏れがあっても、その本は再取得で回復する。 */
          const t = ev.target.transaction;
          const covers = t.objectStore(STORE);
          const meta = t.objectStore(META);
          const cur = covers.openCursor();
          cur.onsuccess = () => {
            const c = cur.result;
            if (!c) return;
            const rec = c.value;
            if (rec && typeof rec.key === "string" && rec.blob) {
              try {
                meta.put({
                  key: rec.key,
                  file_id: fileIdOfKey(rec.key),
                  size: rec.size || rec.blob.size || 0,
                  aspect: rec.aspect ?? null,
                  last_used: rec.last_used || 0,
                });
              } catch (_) { /* 1件の失敗で移行全体は止めない */ }
            }
            c.continue();
          };
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        /* 他タブ・他画面が版を上げたら、この接続は閉じて次回開き直す
           （upgrade が旧接続にブロックされ続けるのを防ぐ） */
        db.onversionchange = () => {
          try { db.close(); } catch (_) {}
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => reject(req.error);
    });
    dbPromise.catch(() => { dbPromise = null; }); // 失敗時は次回再試行できるようにする
  }
  return dbPromise;
}
function reqP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
/* covers と meta の両ストアにまたがるトランザクション */
function tx(mode, fn) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction([STORE, META], mode);
    let result;
    Promise.resolve(fn(t.objectStore(STORE), t.objectStore(META))).then((r) => { result = r; }, reject);
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error("idb abort"));
  }));
}

/* 現行キーのエントリを読む（blob は covers、付随情報は meta。
   移行漏れ等で meta が無い場合は v1 レコードの同梱フィールドで補う） */
async function idbGetEntry(key) {
  return tx("readonly", async (covers, meta) => {
    const [b, m] = await Promise.all([reqP(covers.get(key)), reqP(meta.get(key))]);
    if (!b || !b.blob) return null;
    return {
      blob: b.blob,
      aspect: (m && m.aspect != null) ? m.aspect : (b.aspect ?? null),
      size: (m && m.size) || b.size || b.blob.size,
      last_used: (m && m.last_used) || b.last_used || 0,
    };
  });
}

/* blob とメタを同一トランザクションで保存し、上限超過分を追い出す */
async function idbPutEntry({ key, fileId, blob, aspect }) {
  await tx("readwrite", async (covers, meta) => {
    await reqP(covers.put({ key, blob }));
    await reqP(meta.put({
      key, file_id: fileId, size: blob.size,
      aspect: aspect ?? null, last_used: Date.now(),
    }));
  });
  await evictIfNeeded();
}

/* ヒット時の last_used 更新（メタのみ・1時間にスロットル。
   v1 では blob ごと再書き込み＋全件走査が表示のたびに走っていた） */
function touchMeta(key, lastUsed) {
  if (Date.now() - (lastUsed || 0) < TOUCH_INTERVAL_MS) return;
  tx("readwrite", async (_covers, meta) => {
    const cur = await reqP(meta.get(key));
    if (cur) await reqP(meta.put({ ...cur, last_used: Date.now() }));
  }).catch(() => {});
}

/* 同一 file_id の旧版を探す（メタのインデックスだけで完結し、
   blob は当選した1件だけを読む。v1 は全 blob を展開して探していた） */
async function idbGetAnyVersionEntry(fileId) {
  const metas = await tx("readonly", (_c, meta) => reqP(meta.index("by_file").getAll(fileId)));
  const cands = (metas || []).filter((m) => m && typeof m.key === "string");
  if (!cands.length) return null;
  cands.sort((a, b) => (b.last_used || 0) - (a.last_used || 0));
  for (const m of cands) {
    const entry = await idbGetEntry(m.key).catch(() => null);
    if (entry && entry.blob) return entry;
  }
  return null;
}

/* その本のキャッシュを全版まとめて消す（表示できない blob が入った時の回復用）。
   現行キーだけ消しても、旧版救済（stale-while-revalidate）が同じ不正 blob を
   返し続けることがあるため、file_id 単位で消す。 */
async function idbDeleteFileVersions(fileId) {
  const metas = await tx("readonly", (_c, meta) => reqP(meta.index("by_file").getAll(fileId)));
  const keys = (metas || []).map((m) => m && m.key).filter((k) => typeof k === "string");
  if (!keys.length) return;
  await tx("readwrite", async (covers, meta) => {
    await Promise.all(keys.flatMap((k) => [reqP(covers.delete(k)), reqP(meta.delete(k))]));
  });
}

async function evictIfNeeded() {
  /* 総量計算と候補選定はメタだけで完結する（blob は一切展開しない）。
     新規保存のときだけ呼ばれる（ヒット時の更新からは呼ばない）。 */
  const metas = await tx("readonly", (_c, meta) => reqP(meta.getAll()));
  let total = (metas || []).reduce((s, m) => s + (m.size || 0), 0);
  if (total <= LIMIT_BYTES) return;
  const sorted = [...metas].sort((a, b) => (a.last_used || 0) - (b.last_used || 0));
  const victims = [];
  for (const m of sorted) {
    if (total <= LIMIT_BYTES) break;
    victims.push(m.key);
    total -= m.size || 0;
  }
  if (victims.length) {
    await tx("readwrite", async (covers, meta) => {
      await Promise.all(victims.flatMap((k) => [reqP(covers.delete(k)), reqP(meta.delete(k))]));
    });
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
  const openTask = () => {
    const src = api.fileSource(book.file_id, version);
    return pdfjsLib.getDocument({
      url: src.url,
      httpHeaders: src.httpHeaders,
      disableStream: true,      // Range 専用（reader.js と同じ流儀）
      disableAutoFetch: true,
      rangeChunkSize: 65536,
      ...pdfjsFontParams(),
    });
  };
  let task = openTask();
  let pdf;
  try {
    pdf = await task.promise;
  } catch (e) {
    /* ファイル取得が 401（固定ヘッダのトークンが失効）: セッションを再発行し、
       ヘッダを取り直して1回だけ再試行する。再発行できなければ authBlocked を
       伝播させ、呼び出し側で認証待ちに回す（2026-12-14 表紙事故対策）。
       pdf.js の HTTP エラーは UnexpectedResponseException で status を持つ。 */
    if (api.mode === "fixture" || !e || e.status !== 401) throw e;
    const ok = await api.recoverSession().catch(() => false);
    if (!ok) {
      const err = new Error("cover file auth");
      err.authBlocked = true;
      throw err;
    }
    task = openTask();
    pdf = await task.promise;
  }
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

/* blob が画像として復号できるかの検証（サーバー表紙・端末生成の共通）。
   復号できない blob を IDB に入れると、それが返され続け、その本の表紙が
   永久に回復しなくなる（2026-12-05 実機障害の対策）。検証手段が無い環境
   では従来どおり受け入れる。戻り値: { ok, aspect|null } */
async function decodeCheck(blob) {
  if (typeof createImageBitmap !== "function") return { ok: true, aspect: null };
  try {
    const bmp = await createImageBitmap(blob);
    const aspect = bmp.width / bmp.height;
    if (bmp.close) bmp.close();
    return { ok: true, aspect };
  } catch (_) {
    return { ok: false, aspect: null };
  }
}

/* サーバー表紙 → 端末生成 の順で実表紙を取りに行き、取れたら現行キーで保存する。
   認証が確立できない間はどちらの経路も開始せず { authBlocked: true } を返す
   （2026-12-14 事故対策: 認証なしの表紙・ファイル取得が全件 401 になり、
   セルがプレースホルダに固まった。無駄な連打も同夜だけで766件あった）。 */
async function fetchAndCacheCover(book, key) {
  if (api.mode !== "fixture" && !api.hasToken()) {
    const ok = await api.ensureSession().catch(() => false);
    if (!ok) {
      logCoverEvent(book.file_id, "auth_blocked");
      return { authBlocked: true };
    }
  }
  // サーバー表紙（Drive サムネイルの中継。全端末で共有でき、端末生成より速い。
  // 表紙ページが1ページ目の本だけが対象：Drive サムネイルは常に1ページ目）
  if (key && (book.cover_page || 1) === 1) {
    const t0 = performance.now();
    const r = await api.fetchCoverBlobEx(book.file_id).catch(() => ({ blob: null, auth: "ok" }));
    if (r.auth === "unauthenticated") {
      logCoverEvent(book.file_id, "auth_blocked");
      return { authBlocked: true };
    }
    const sb = r.blob;
    if (sb) {
      const chk = await decodeCheck(sb);
      if (chk.ok) {
        memSet(key, { blob: sb, aspect: chk.aspect });
        idbPutEntry({ key, fileId: book.file_id, blob: sb, aspect: chk.aspect }).catch(() => {});
        logCoverEvent(book.file_id, "fetch", performance.now() - t0);
        return { blob: sb, aspect: chk.aspect };
      }
      /* 復号できないサーバー blob は捨てて、下の端末生成へフォールバックする */
      logCoverEvent(book.file_id, "fetch_bad", performance.now() - t0);
    }
  }
  // 生成（同時2件まで）。生成物も復号検証を通った場合のみ保存する
  await acquire();
  try {
    const t0 = performance.now();
    let made;
    try {
      made = await generateCover(book);
    } catch (e) {
      if (e && e.authBlocked) {
        logCoverEvent(book.file_id, "auth_blocked");
        return { authBlocked: true };
      }
      throw e;
    }
    if (!made) return null;
    const chk = await decodeCheck(made.blob);
    if (!chk.ok) {
      /* 復号できない生成物を保存すると、表示エラー→全版削除→再生成の
         循環になる。保存せず、経路ログに痕跡だけ残す（Codex Q3 指摘） */
      logCoverEvent(book.file_id, "gen_bad", performance.now() - t0);
      return null;
    }
    if (key) {
      memSet(key, { blob: made.blob, aspect: made.aspect });
      idbPutEntry({ key, fileId: book.file_id, blob: made.blob, aspect: made.aspect }).catch(() => {});
    }
    logCoverEvent(book.file_id, "gen", performance.now() - t0);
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
    // 0) メモリキャッシュ（セッション内。フォルダの行き来はここで即時）
    if (key) {
      const m = memGet(key);
      if (m) {
        logCoverEvent(book.file_id, "mem");
        return { blob: m.blob, aspect: m.aspect, instant: true };
      }
    }
    // 1) IndexedDB キャッシュ（現行版キー）
    //    ここでは blob の復号検証をしない: 全セルで復号を回すコストを避けるためで、
    //    不正 blob は表示側（applyCover の img.onerror）が検知してキャッシュを
    //    消し、再試行で回復する経路に寄せている。
    if (key) {
      try {
        const hit = await idbGetEntry(key);
        if (hit && hit.blob) {
          memSet(key, { blob: hit.blob, aspect: hit.aspect });
          touchMeta(key, hit.last_used); // メタのみ・スロットルつき（失敗しても表示は続ける）
          logCoverEvent(book.file_id, "hit");
          return { blob: hit.blob, aspect: hit.aspect || null, instant: true };
        }
      } catch (_) { /* キャッシュが使えなければ次へ */ }
    }
    // 1.5) 版ずれ救済: 旧版の表紙が残っていれば即時にそれを返し、現行版は裏で取り直す。
    //      版の差し替え（Drive 再アップロードを開く/同期で検知）直後でも表紙が消えない。
    try {
      const stale = await idbGetAnyVersionEntry(book.file_id);
      if (stale && stale.blob) {
        if (key) {
          memSet(key, { blob: stale.blob, aspect: stale.aspect });
          if (!revalidating.has(key)) {
            revalidating.add(key);
            fetchAndCacheCover(book, key)
              .catch(() => {})
              .finally(() => revalidating.delete(key));
          }
        }
        logCoverEvent(book.file_id, "stale");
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
      const m = memGet(key);
      if (m) return { blob: m.blob, aspect: m.aspect };
      const hit = await idbGetEntry(key);
      if (hit && hit.blob) return { blob: hit.blob, aspect: hit.aspect || null };
    }
    const stale = await idbGetAnyVersionEntry(book.file_id);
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
    if (made && made.authBlocked) { parkCoverForAuth(covEl, book); return; }
    if (!made || !made.blob) { scheduleCoverRetry(covEl, book, attempt); return; }
    authParked.delete(covEl);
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
         loadCover が同じ不正 blob を返し続け、表紙が永久に回復しない。
         メモリキャッシュ側も必ず消す（v2 で追加した層が同じ blob を
         返し続ける事故を防ぐ）。 */
      logCoverEvent(book.file_id, "img_err");
      memDeleteFile(book.file_id);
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

/* 認証待ちのセル置き場（2026-12-14 追加）: 認証が確立できない間は再試行の
   回数を消費せず、ここに駐車する。セッションが回復した合図（api の
   onSessionReady）で、画面の再描画なしに全セルが再試行を再開する。 */
const authParked = new Map(); // covEl -> book
function parkCoverForAuth(covEl, book) {
  delete covEl.dataset.coverDone;
  authParked.set(covEl, book);
  logCoverEvent(book.file_id, "auth_park");
}
if (typeof api.onSessionReady === "function") {
  api.onSessionReady(() => {
    if (!authParked.size) return;
    const cells = [...authParked.entries()];
    authParked.clear();
    for (const [el, book] of cells) {
      if (el.isConnected) applyCover(el, book, 0).catch(() => {});
    }
  });
}

/* 取得失敗時のビュー内再試行（最大2回、4秒→12秒）。
   版フリップ直後の 409 や一時的な生成失敗で、その表示中ずっと装丁カバーのまま
   固まらないようにする。再描画を待たずに回復するのが目的。 */
function scheduleCoverRetry(covEl, book, attempt) {
  delete covEl.dataset.coverDone;
  if (attempt >= 2 || !covEl.isConnected) return;
  logCoverEvent(book.file_id, "retry");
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
