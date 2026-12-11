/* 本文検索の端末内記録（観測専用。ユーザー画面には一切出さない）。
   ラウンド17 §1 の申し送り: 検索まわりの観測（取得の成否・所要・中断理由）を
   最小限残し、再発時に裏取りできるようにする。coverlog.js と同じ規律で、
   保存するのは許可リスト化した経路コード・所要ミリ秒・時刻だけ。
   本の識別は file_id のハッシュ先頭8桁（相関トークン。復元不可）。
   検索語そのものは記録しない。 */
const KEY = "bookshelf.searchLog";
const MAX_EVENTS = 60;

/* 経路コードの許可リスト:
   cache_hit  IDB の版一致キャッシュで即時利用（通信なし）
   fetch_ok   索引を取得・検証して利用開始（ms は取得〜検証の所要）
   empty      サーバーが「文字の情報なし」を返した
   pending    サーバーが「未準備」を返した
   failed     サーバーが「準備失敗」を返した
   net_error  通信エラー／オフラインで取得できなかった
   invalid    検証不合格で索引を捨てた（detail に理由コード）
   refetch    検証不合格後の自動取り直し（同一セッション1回まで）
   search     検索を実行した（ms は実行所要、hits はヒットページ数） */
const ALLOWED = new Set([
  "cache_hit", "fetch_ok", "empty", "pending", "failed",
  "net_error", "invalid", "refetch", "search",
]);
const DETAIL_ALLOWED = new Set([
  "not_object", "bad_v", "bad_file_id", "bad_content_version", "bad_md5", "bad_spec",
  "bad_pages", "bad_texts", "bad_page_text", "bad_sha256", "bad_pages_with_text",
  "bad_pages_failed", "file_id_mismatch", "version_mismatch", "pages_mismatch",
  "sha_mismatch", "text_version_mismatch", "too_large", "bad_json",
]);

/* file_id → 相関トークン（coverlog と同じ FNV-1a 32bit） */
export function searchBookToken(fileId) {
  const s = String(fileId || "");
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function readAll() {
  try {
    const raw = localStorage.getItem(KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch (_) { return []; }
}

export function logSearchEvent(fileId, ev, opts = {}) {
  if (!ALLOWED.has(ev)) return;
  try {
    const arr = readAll();
    const rec = { at: Date.now(), book: searchBookToken(fileId), ev };
    if (Number.isFinite(opts.ms)) rec.ms = Math.round(opts.ms);
    if (Number.isInteger(opts.hits)) rec.hits = opts.hits;
    if (opts.detail && DETAIL_ALLOWED.has(opts.detail)) rec.detail = opts.detail;
    arr.push(rec);
    while (arr.length > MAX_EVENTS) arr.shift();
    localStorage.setItem(KEY, JSON.stringify(arr));
  } catch (_) { /* 記録できなくても検索は止めない */ }
}

/* 直近 withinMs 以内のイベントを新しい順で返す（相談への自動添付用） */
export function recentSearchLog(withinMs) {
  const now = Date.now();
  return readAll().filter((r) => r && now - (r.at || 0) < withinMs).slice().reverse();
}

if (typeof window !== "undefined") {
  try { window.__bookshelfSearchLog = () => recentSearchLog(24 * 60 * 60 * 1000); } catch (_) {}
}
