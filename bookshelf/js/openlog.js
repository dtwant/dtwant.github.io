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

/* ================= ラウンド12 Phase 1: 開封計時（成功時も記録する） =================
   開封ごとの相関 ID と単調時計の区間記録。保存するのは相関 ID・成否・構造化
   エラーコードと数値だけ（file_id / URL / 例外 message は失敗記録と同じく保存しない）。
   許可リストの考え方は src/error-log.js と同じで、front は静的配信のため定義を複製する。
   保持方針: 直近 MAX_TIMING_RECORDS 件だけを localStorage に残し、同一相関 ID は
   上書き（初回描画→最終密度のように後から区間が増えるため）。古い記録は相談の
   自動添付（直近30分）でも使わない。閲覧経路: 相談送信時の context.open_timing
   自動添付（consult.js）と、端末コンソールでの listOpenTimings() 相当
   （localStorage の bookshelf.openTimings）。 */
const TIMING_KEY = "bookshelf.openTimings";
const MAX_TIMING_RECORDS = 20;
const CORR_RE = /^[A-Za-z0-9-]{8,64}$/;
/* 保存してよい数値フィールド（クライアント区間＋Worker 区間 srv_*）。これ以外は落とす */
const TIMING_NUMERIC_FIELDS = [
  "t_open_ms", "t_pdfjs_ms", "t_getdoc_ms", "t_first_render_ms", "t_final_density_ms",
  "total_ms", "range_requests", "range_bytes", "get_requests", "get_bytes",
  // ラウンド12 Phase 3 (B+C): 専用 Range トランスポート自身の計数（range_* は
  // Resource Timing 由来の旧計数。ワーカー内 fetch が取れない環境では 0 になる）と、
  // 温め採用の有無（warm_hit: 0/1）
  "range_doc_requests", "range_doc_bytes", "warm_hit",
  // 初回描画完了時点のトランスポート計数スナップショットと、ファイル応答の
  // Server-Timing 要約（サーバー内訳の合計 ms とキャッシュヒット数）
  "range_doc_first_requests", "range_doc_first_bytes",
  "srv_file_timing_ms", "srv_file_cache_hits",
  "srv_auth_d1_ms", "srv_drive_revalidate_ms", "srv_cache_hit", "srv_version_ms",
  "srv_payload_ms", "srv_history_ms", "srv_total_ms",
];

export function newCorrelationId() {
  try {
    if (crypto.randomUUID) return crypto.randomUUID();
  } catch (_) { /* fall through */ }
  return "corr-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
}

function sanitizeOpenTiming(rec = {}) {
  if (!rec || typeof rec !== "object" || !CORR_RE.test(String(rec.corr || ""))) return null;
  const clean = {
    corr: String(rec.corr),
    outcome: rec.outcome === "failure" ? "failure" : "success",
    at: Number.isFinite(rec.at) ? rec.at : Date.now(),
  };
  if (clean.outcome === "failure") clean.code = sanitizeOpenFailure(rec).code;
  for (const k of TIMING_NUMERIC_FIELDS) {
    const v = rec[k];
    if (Number.isFinite(v) && v >= 0) clean[k] = Math.round(v);
  }
  return clean;
}

function loadTimings() {
  try {
    const v = JSON.parse(localStorage.getItem(TIMING_KEY) || "[]");
    if (!Array.isArray(v)) return [];
    return v.map(sanitizeOpenTiming).filter(Boolean).slice(-MAX_TIMING_RECORDS);
  } catch (_) { return []; }
}

/* 計時を1件記録する（同一相関 ID は置き換え＝区間の追記に使う）。保存に失敗しても開封は止めない。 */
export function recordOpenTiming(rec) {
  const clean = sanitizeOpenTiming(rec || {});
  if (!clean) return null;
  try {
    const list = loadTimings().filter((r) => r.corr !== clean.corr);
    list.push(clean);
    while (list.length > MAX_TIMING_RECORDS) list.shift();
    localStorage.setItem(TIMING_KEY, JSON.stringify(list));
  } catch (_) { /* 保存できなくても開封フローは止めない */ }
  return clean;
}

export function listOpenTimings() {
  return loadTimings();
}

export function latestOpenTiming() {
  const list = loadTimings();
  return list.length ? list[list.length - 1] : null;
}

/* 直近の失敗記録。S-5 以降は file_id を保存しないため、fileId 引数は互換のため
   残すだけで絞り込みには使わない（全体の直近を返す）。 */
export function latestOpenFailure(fileId) {
  void fileId;
  const list = load();
  return list.length ? list[list.length - 1] : null;
}

/* ================= ラウンド15: 縦スクロールの白ページ計時 =================
   スクロール読書1セッション分の集計（ページが画面に入ってから最初に描画される
   までの待ち時間の中央値・p90・最大、2秒超の件数、取得温めで先行取得した
   ページ数など）。開封計時と同じ方針で、保存するのは数値だけ
   （file_id / URL は保存しない）。相談送信時に直近分が自動添付され、
   実機での裏取りに使う（consult.js の context.scroll_timing）。 */
const SCROLL_KEY = "bookshelf.scrollTimings";
const MAX_SCROLL_RECORDS = 20;
const SCROLL_NUMERIC_FIELDS = [
  "pages_visible", "pages_drawn", "wait_med_ms", "wait_p90_ms", "wait_max_ms",
  "waits_over_2000", "warm_hit", "fetch_warm_pages",
  "range_doc_requests", "range_doc_bytes",
];

function sanitizeScrollTiming(rec = {}) {
  if (!rec || typeof rec !== "object") return null;
  const clean = { at: Number.isFinite(rec.at) ? rec.at : Date.now() };
  for (const k of SCROLL_NUMERIC_FIELDS) {
    const v = rec[k];
    if (Number.isFinite(v) && v >= 0) clean[k] = Math.round(v);
  }
  return clean.pages_visible > 0 ? clean : null;
}

function loadScrollTimings() {
  try {
    const v = JSON.parse(localStorage.getItem(SCROLL_KEY) || "[]");
    if (!Array.isArray(v)) return [];
    return v.map(sanitizeScrollTiming).filter(Boolean).slice(-MAX_SCROLL_RECORDS);
  } catch (_) { return []; }
}

export function recordScrollTiming(rec) {
  const clean = sanitizeScrollTiming(rec || {});
  if (!clean) return null;
  try {
    const list = loadScrollTimings();
    list.push(clean);
    while (list.length > MAX_SCROLL_RECORDS) list.shift();
    localStorage.setItem(SCROLL_KEY, JSON.stringify(list));
  } catch (_) { /* 保存できなくても読書フローは止めない */ }
  return clean;
}

export function latestScrollTiming() {
  const list = loadScrollTimings();
  return list.length ? list[list.length - 1] : null;
}
