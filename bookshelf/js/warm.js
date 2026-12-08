/* 棚での温め（ラウンド12 Phase 3 項目8 / B+C）
   棚表示後のアイドル時間に「続きを読む」候補1冊だけを裏で getDocument まで
   済ませて保持し、実際に開く時に openBook の版と完全一致すれば再取得せず採用する。

   ガード（計画書 Phase 3 項目8＋B-1）:
   - 同時に1冊だけ。保持する解析済み文書は1冊分だけ。
   - 開始は画面が visible の間だけ。TTL 10分で破棄する。
   - リーダーを開く時（takeWarm が所有権移転／対象外は破棄）・読み手切替時・
     別候補への切替時に破棄する。破棄時は task.destroy() / transport.abort()
     （handle.destroy が両方を行う）を確実に呼ぶ。
   - 版は棚データの content_version で固定する。採用条件は openBook 応答の
     content_version との完全一致のみ（描画の公開は従来どおり openBook 後）。
   - 温めの取得はファイル取得だけであり、履歴・進捗には一切触れない。
   - 3AI推敲の追加ガード: hidden / pagehide で実行中の温めも abort する。
     累計転送 2MB 上限と、200 全量応答の即時打ち切りは range-doc.js 側で実施する。
   - 温め進行中にその本がタップされた場合は、破棄・再開せず進行中の ready
     Promise をそのまま採用側（reader.js）へ引き継ぐ（takeWarm の所有権移転）。

   観測用: window.__bookshelfWarmState に状態文字列（none / warming:<id> /
   ready:<id> / failed:<id>）を出す（openlog の __bookshelfLastError と同じ流儀。
   テストと端末コンソールでの確認用で、画面には出さない）。 */
import { api } from "./api.js?build=20261208163856164-b4a17afe";
import { startRangeDocument } from "./range-doc.js?build=20261208163856164-b4a17afe";

const TTL_MS = 10 * 60 * 1000;
const WARM_BYTE_BUDGET = 2 * 1024 * 1024; // 温めの累計転送上限（未変換本で 12〜16MB 流れるのを防ぐ）
const WARM_START_DELAY_MS = 3000; // 棚表示直後の読み込み競合を避ける最小遅延（アイドル開始と併用）

let entry = null; // { fileId, contentVersion, handle, ready, timer, dead }
let generation = 0; // schedule / discard のたびに進める（古いアイドル開始を無効化）

function setState(s) {
  try { window.__bookshelfWarmState = s; } catch (_) {}
}
setState("none");

async function loadLib() {
  const m = await import("./reader.js?build=20261208163856164-b4a17afe"); // loadPdfjs のキャッシュを reader と共有する
  return m.loadPdfjs();
}

function destroyEntry(e) {
  if (!e) return;
  e.dead = true;
  if (e.timer) { clearTimeout(e.timer); e.timer = null; }
  if (e.handle) {
    e.handle.destroy();
  } else if (e.ready) {
    // プローブ中など handle 未確定の間は、届き次第すぐ破棄する
    e.ready.then(({ handle }) => { try { handle.destroy(); } catch (_) {} }).catch(() => {});
  }
}

/* 温めを破棄する（読み手切替・候補切替・リーダー開封時の対象外破棄から呼ばれる） */
export function discardWarm() {
  generation += 1;
  const e = entry;
  entry = null;
  destroyEntry(e);
  setState("none");
}

/* 温め候補の選定: shelf 応答の resume（無ければ my_progress の last_read_at が
   最新の未読了の本）。版が無い本は候補にしない（版固定できないため）。 */
function pickCandidate(shelf) {
  if (!shelf || !Array.isArray(shelf.books)) return null;
  const byId = new Map(shelf.books.map((b) => [b.file_id, b]));
  if (shelf.resume && shelf.resume.file_id && byId.has(shelf.resume.file_id)) {
    const b = byId.get(shelf.resume.file_id);
    if (b && b.content_version) return b;
  }
  let best = null;
  for (const b of shelf.books) {
    const p = b.my_progress;
    if (!p || p.is_finished || !p.last_read_at || !b.content_version) continue;
    if (!best || p.last_read_at > best.my_progress.last_read_at) best = b;
  }
  return best;
}

/* 棚表示後に呼ぶ。アイドル時間に候補1冊の温めを開始する（開始時点で visible 必須）。 */
export function scheduleWarm(shelf) {
  const cand = pickCandidate(shelf);
  if (!cand) { discardWarm(); return; }
  if (entry && entry.fileId === cand.file_id && entry.contentVersion === cand.content_version) return; // 同じ候補は温め直さない
  discardWarm();
  if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
  const gen = generation;
  const start = () => {
    if (gen !== generation || entry) return; // その後スケジュールが変わっていたら開始しない
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    beginWarm(cand);
  };
  // 最小遅延＋アイドル時間の二段構え（ページ読み込み直後の帯域・CPU 競合を避ける）
  setTimeout(() => {
    if (gen !== generation) return;
    if (typeof requestIdleCallback === "function") requestIdleCallback(start, { timeout: 5000 });
    else start();
  }, WARM_START_DELAY_MS);
}

function beginWarm(book) {
  const e = {
    fileId: book.file_id,
    contentVersion: book.content_version,
    handle: null,
    ready: null,
    timer: null,
    dead: false,
  };
  entry = e;
  setState("warming:" + e.fileId);
  e.timer = setTimeout(() => { if (entry === e) discardWarm(); }, TTL_MS);
  e.ready = (async () => {
    const lib = await loadLib();
    if (e.dead) throw new Error("warm discarded");
    const src = api.fileSource(e.fileId, e.contentVersion);
    // 温め専用ガード: Range を無視する 200 応答は理由を問わず打ち切り、
    // 累計転送が予算を超えたら打ち切る（range-doc.js 側で実施）
    const handle = await startRangeDocument(lib, src, { allowFullFallback: false, byteBudget: WARM_BYTE_BUDGET });
    e.handle = handle;
    if (e.dead) { handle.destroy(); throw new Error("warm discarded"); }
    const pdf = await handle.promise;
    if (e.dead) throw new Error("warm discarded");
    if (entry === e) setState("ready:" + e.fileId);
    return { handle, pdf };
  })();
  e.ready.catch(() => {
    // 温めの失敗は静かに破棄する（開く時に通常経路で開き直される）
    if (entry === e) { entry = null; destroyEntry(e); setState("failed:" + e.fileId); }
  });
}

/* リーダーを開く時に呼ぶ。対象の本の温めがあれば所有権を呼び出し側へ移し
   （TTL タイマーは解除）、対象外の温めは破棄する。戻り値の entry は
   { fileId, contentVersion, ready } で、ready は { handle, pdf } に解決する。 */
export function takeWarm(fileId) {
  const e = entry;
  if (!e) return null;
  if (e.fileId !== fileId) { discardWarm(); return null; }
  entry = null;
  if (e.timer) { clearTimeout(e.timer); e.timer = null; }
  setState("none");
  return e;
}

/* takeWarm で引き取ったエントリを破棄する（版不一致・開封失敗時の後片付け用） */
export function discardWarmEntry(e) {
  destroyEntry(e);
}

/* 現在の温めエントリを破棄せずに覗く（テスト・診断用） */
export function peekWarm() {
  return entry ? { fileId: entry.fileId, contentVersion: entry.contentVersion } : null;
}

// 読み手切替（他タブ含む）では温めを破棄する。切替は app.js が
// bookshelf:reader-changed を発火させる（同一タブ・他タブ共通の合図）。
if (typeof window !== "undefined") {
  window.addEventListener("bookshelf:reader-changed", () => discardWarm());
  // 画面が隠れたら実行中の温めも abort して破棄する（開始抑止だけでなく実取得も止める）
  window.addEventListener("pagehide", () => discardWarm());
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") discardWarm();
    });
  }
}
