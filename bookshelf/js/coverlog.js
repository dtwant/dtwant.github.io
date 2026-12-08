/* 表紙経路の端末内記録（観測専用。ユーザー画面には一切出さない）。
   「決まった本だけ表紙が遅い」症状が、端末側のどの分岐（メモリ／IDB 現行キー／
   旧版救済／サーバー取得／端末生成／表示エラー→全版削除）を通ったのかを
   後から確定するための記録。covers.js が書き、相談送信時に直近分が技術情報
   として自動添付される（consult.js）。

   S-5（openlog.js）と同じ規律: 保存するのは許可リスト化した経路コード・
   所要ミリ秒・時刻だけ。本の識別は file_id そのものではなく、そのハッシュ
   先頭8桁（相関トークン。元の ID は復元できない）で持つ。同じ本の連続
   イベントをひも付ける用途に限る。 */
const KEY = "bookshelf.coverLog";
const MAX_EVENTS = 120;

/* 経路コードの許可リスト:
   mem      メモリキャッシュ（セッション内）から即時表示
   hit      IDB の現行キーにヒットして即時表示
   stale    IDB の旧版を即時表示（裏で現行版を取り直し中）
   fetch    サーバー表紙の取得で表示（ms は取得〜検証の所要）
   gen      端末生成で表示（ms は生成の所要）
   fetch_bad サーバー表紙が復号できず捨てた
   gen_bad  端末生成の blob が復号できず保存しなかった
   img_err  表示側（<img>）でエラーになり、その本のキャッシュを全版削除した
   retry    取得失敗でビュー内再試行を予約した */
const ALLOWED = new Set([
  "mem", "hit", "stale", "fetch", "gen",
  "fetch_bad", "gen_bad", "img_err", "retry",
]);

/* file_id → 相関トークン（FNV-1a 32bit の hex 先頭8桁。復元不可） */
export function coverBookToken(fileId) {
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

export function logCoverEvent(fileId, ev, ms) {
  if (!ALLOWED.has(ev)) return;
  try {
    const arr = readAll();
    const rec = { at: Date.now(), book: coverBookToken(fileId), ev };
    if (Number.isFinite(ms)) rec.ms = Math.round(ms);
    arr.push(rec);
    while (arr.length > MAX_EVENTS) arr.shift();
    localStorage.setItem(KEY, JSON.stringify(arr));
  } catch (_) { /* 記録できなくても表示は止めない */ }
}

/* 直近 withinMs 以内のイベントを新しい順で返す（相談への自動添付用） */
export function recentCoverLog(withinMs) {
  const now = Date.now();
  return readAll().filter((r) => r && now - (r.at || 0) < withinMs).slice().reverse();
}

/* 端末コンソールでの診断用（warm.js の __bookshelfWarmState と同じ流儀。
   画面には出さない） */
if (typeof window !== "undefined") {
  try { window.__bookshelfCoverLog = () => recentCoverLog(24 * 60 * 60 * 1000); } catch (_) {}
}
