/* 開封失敗の端末内記録（観測専用。ユーザー画面には一切出さない）。
   本を開く処理が失敗した時に reader.js がここへ残し、相談送信時に直近の記録が
   技術情報として自動添付される（consult.js）。

   S-5（ラウンド11）: 保存形式を構造化した。生の例外 message には URL・識別子・
   本文断片が混入し得るため、保存するのは許可リスト化したエラーコード・処理段階・
   HTTP ステータス・時刻（数値）だけとする。name / message / file_id /
   content_version は保存しない（呼び出し側が渡してきても落とす）。
   許可リストの正本は Worker 側 src/error-log.js。front は静的配信で src/ を
   import できないため、同じ定義をここへ複製している。リストを変更する時は
   必ず src/error-log.js と両方を揃えること。 */
const KEY = "bookshelf.openFailures";
const MAX_RECORDS = 10;

/* ---- src/error-log.js と同一の許可リスト（正本は src 側） ---- */
const ALLOWED_ERROR_CODES = new Set([
  'UPSTREAM_ERROR', 'NOT_FOUND', 'GONE', 'OUT_OF_SHELF', 'VERSION_CHANGED',
  'VERSION_MOVED', 'VALIDATION_ERROR', 'UNAUTHENTICATED', 'READER_NOT_SELECTED',
  'READER_MISMATCH', 'REVISION_CONFLICT', 'EVENT_CONFLICT', 'RANGE_NOT_SATISFIABLE',
  'NO_COVER', 'DISPATCH_TIMEOUT', 'DISPATCH_FAILED', 'RECEIVER_REJECTED',
  'NETWORK_ERROR', 'SYNC_FAILED', 'COVER_TOO_LARGE', 'COVER_INVALID',
  'PDF_BROKEN', 'UNKNOWN_ERROR',
]);

const ALLOWED_STAGES = new Set([
  'authorize', 'open', 'file', 'range', 'cover', 'cover_put', 'sync_scan',
  'sync_persist', 'dispatch', 'patrol_dispatch', 'session', 'progress', 'unknown',
]);

/* 例外オブジェクト → 許可リスト内のコード（src/error-log.js の structuredErrorCode と同一ロジック） */
function structuredErrorCode(e, fallback = 'UNKNOWN_ERROR') {
  const code = e && typeof e === 'object' ? e.code : null;
  if (typeof code === 'string' && ALLOWED_ERROR_CODES.has(code)) return code;
  const name = e && typeof e === 'object' ? e.name : null;
  if (e && (e.message === 'DISPATCH_TIMEOUT' || e.message === 'dispatch timeout')) return 'DISPATCH_TIMEOUT';
  if (name === 'TypeError') return 'NETWORK_ERROR';
  if (name === 'AbortError' || name === 'TimeoutError') return 'DISPATCH_TIMEOUT';
  if (typeof e === 'string' && ALLOWED_ERROR_CODES.has(e)) return e;
  return ALLOWED_ERROR_CODES.has(fallback) ? fallback : 'UNKNOWN_ERROR';
}

function structuredStage(stage) {
  return ALLOWED_STAGES.has(stage) ? stage : 'unknown';
}

/* 開封失敗レコードの構造化（src/error-log.js の sanitizeOpenFailure と同一仕様）。
   返すのは code / stage / status のみ。 */
function sanitizeOpenFailure(rec = {}) {
  const code = typeof rec.code === 'string' && ALLOWED_ERROR_CODES.has(rec.code)
    ? rec.code
    : structuredErrorCode({ name: rec.name, code: rec.code });
  return {
    code,
    stage: structuredStage(rec.stage || 'open'),
    status: Number.isInteger(rec.status) ? rec.status : null,
  };
}

/* 保存レコードの正規形: 構造化3項目＋時刻（数値。相談の「直近30分」判定に使う）。
   旧形式（name/message/file_id 等を含む）で保存済みのレコードも、読み込み時に
   この形へ移行し、生 message を端末内からも消す。 */
function normalizeRecord(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const clean = sanitizeOpenFailure(rec);
  clean.at = Number.isFinite(rec.at) ? rec.at : Date.now();
  return clean;
}

function load() {
  let raw;
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "[]");
    raw = Array.isArray(v) ? v : [];
  } catch (_) {
    return [];
  }
  const list = raw.map(normalizeRecord).filter(Boolean).slice(-MAX_RECORDS);
  // 移行で形が変わった場合は保存し直す（旧形式の生文字列を残さない）
  try {
    const migrated = JSON.stringify(list);
    if (migrated !== JSON.stringify(raw)) localStorage.setItem(KEY, migrated);
  } catch (_) { /* 保存できなくても読み出しは続ける */ }
  return list;
}

/* 失敗を1件記録する。戻り値は保存したレコード（構造化済み）。 */
export function recordOpenFailure(rec) {
  const clean = sanitizeOpenFailure(rec || {});
  clean.at = rec && Number.isFinite(rec.at) ? rec.at : Date.now();
  try {
    const list = load();
    list.push(clean);
    while (list.length > MAX_RECORDS) list.shift();
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch (_) { /* 保存できなくても開封フローは止めない */ }
  // 互換: 従来の window.__bookshelfLastError（相談の last_error）も構造化コードで更新する
  try { window.__bookshelfLastError = { code: clean.code, at: clean.at }; } catch (_) {}
  return clean;
}

export function listOpenFailures() {
  return load();
}

/* 直近の失敗記録。S-5 以降は file_id を保存しないため、fileId 引数は互換のため
   残すだけで絞り込みには使わない（全体の直近を返す）。 */
export function latestOpenFailure(fileId) {
  void fileId;
  const list = load();
  return list.length ? list[list.length - 1] : null;
}
