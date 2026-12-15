// 受け皿（ローカルモード／write-ahead キュー）の純関数 — DOM・IDB・通信に触れない部分。
// 設計の正本: hidden_files/fallback-design/fallback-design-final.md（確定版）
// Kaneko 判断（2026-12-09）: 認可フォールバック B は不採用（純ローカルモード D のみ）、
// 書き込み保持の対象は読書進捗のみ、自動オフライン保存はしない。
// node テスト対象（offline-core.js と同じ流儀）。

/* ---------- エラー分類（§3.1／§3.3） ----------
   失敗理由を潰さず、種別として保持するための分類。
   input: { status, code } | { network: true } | Error っぽいオブジェクト
   output kind: quota_read / quota_write / offline / timeout / server_error /
                auth / conflict / validation / unknown
   判別できない失敗は unknown とし、動作は劣化側に倒す（確定版 §3.1）。 */
export function classifyFailure(e) {
  if (!e) return "unknown";
  if (e.network || e.code === "NETWORK") return "offline";
  const code = e.code || null;
  if (code === "DB_READ_QUOTA_EXCEEDED") return "quota_read";
  if (code === "DB_WRITE_QUOTA_EXCEEDED") return "quota_write";
  if (code === "UNAUTHENTICATED") return "auth";
  // 読み手未選択は競合でもサーバーエラーでもない独立した理由として扱う
  // （status 409 の一律「conflict」→「原因不明」表示になるのを防ぐ。レビュー r2 指摘）
  if (code === "READER_NOT_SELECTED") return "reader_not_selected";
  if (code === "REVISION_CONFLICT" || code === "VERSION_CHANGED" || code === "READER_MISMATCH" || code === "OP_PAYLOAD_MISMATCH") return "conflict";
  if (code === "VALIDATION_ERROR" || code === "BAD_REQUEST") return "validation";
  // 構造化コードが無い経路でも、本文メッセージから枠枯渇だけは拾う（理由を潰さない。§3.1）
  const msg = `${e.message || ""} ${e.data?.error?.message || ""}`;
  if (/rows read/i.test(msg) && /(limit|exceeded|quota|7500)/i.test(msg)) return "quota_read";
  if (/rows written/i.test(msg) && /(limit|exceeded|quota|7500)/i.test(msg)) return "quota_write";
  const st = e.status;
  if (st === 401 || st === 403) return "auth";
  if (st === 409) return "conflict";
  if (st === 400 || st === 422) return "validation";
  if (st === 408 || st === 504) return "timeout";
  if (typeof st === "number" && st >= 500) return "server_error";
  if (st === 0) return "offline";
  return "unknown";
}

/* 読み取り軸への写像（§3.2）。書き込み系の失敗でも読み取りが生きている場合があるため、
   呼び出し側は「どの操作で失敗したか」とセットで使う。 */
export function axisStatus(kind) {
  switch (kind) {
    case "quota_read": return "quota";
    case "quota_write": return "quota";
    case "offline": return "offline";
    case "timeout": return "unknown"; // 表示文言は「応答なし」として kind で書き分ける
    case "server_error": return "server_error";
    case "auth": return "unknown"; // auth 軸で扱う。read/write は落とさない
    default: return "unknown";
  }
}

/* ---------- 進捗 op の意味的ペイロードと同一性（§5.3） ----------
   op の同一性は「意味的ペイロード」で決める。base_revision は CAS のヒントであり
   再送時に差し替わりうるため、同一性には含めない（Worker 側も同じ規則で hash を計算する）。 */
export function progressSemantic(snap) {
  return {
    reader_id: snap.reader_id ?? null,
    book_id: snap.file_id ?? snap.book_id ?? null,
    page: snap.page ?? null,
    through_page: snap.through_page ?? snap.page ?? null,
    prev_page: snap.prev_page ?? null,
    content_version: snap.content_version ?? null,
    device_label: snap.device_label ?? null,
  };
}
// キー順固定の正準文字列（Worker 側 progressOpHash と一致させること）
export function progressSemanticString(sem) {
  return JSON.stringify([sem.reader_id, sem.book_id, sem.page, sem.through_page, sem.prev_page, sem.content_version, sem.device_label]);
}
export function fnv1aHex(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}
export function progressPayloadHash(snap) {
  return fnv1aHex(progressSemanticString(progressSemantic(snap)));
}
/* サーバー側の保存済み進捗が op の位置をカバーしているか（現在位置・到達位置とも
   op 以上に進んでいる）。カバーしていれば op の情報はサーバー側に含まれており、
   その op は「解消済み」として安全に消せる（進捗を捨てることにはならない）。
   カバーしていない op は現在版への付け替え再送が必要で、ここでは true にしない。
   server: { page, through_page } / op: { page, through_page }（through_page 欠落時は page で代用） */
export function progressCovers(server, op) {
  if (!server || !op) return false;
  const sp = server.page, st = server.through_page ?? server.page;
  const opPage = op.page, ot = op.through_page ?? op.page;
  if (!Number.isFinite(sp) || !Number.isFinite(st) || !Number.isFinite(opPage) || !Number.isFinite(ot)) return false;
  return sp >= opPage && st >= ot;
}
/* 移行 op の op_id は退避内容（端末・読み手・本・版・位置）から決定的に導出する（§5.1）。
   移行を再実行しても同じ op_id になり、二重化しない。 */
export function deriveMigrationOpId(snap, deviceScope) {
  const sem = progressSemantic(snap);
  return "mig-" + fnv1aHex(progressSemanticString(sem) + "|" + (deviceScope || ""));
}

/* ---------- キューの圧縮と flush 計画（§5.2／§5.3） ---------- */
export const OP_STATES = ["queued", "sending", "unknown", "held", "attribution"];
export const OP_HOLD_AGE_SEC = 90 * 86400; // 受理記録の保持期間と同じ物差し（§5.3）

/* 圧縮: 「まだ送信を開始していない（queued）」op だけ、同一集約（読み手×本）の
   最新位置への置換を許す。送信開始済み・結果不明の op の内容は固定する。 */
export function compactOps(ops) {
  const byAgg = new Map();
  const out = [];
  for (const op of [...ops].sort((a, b) => a.seq - b.seq)) {
    const agg = `${op.reader_id}|${op.file_id}`;
    if (op.state !== "queued") {
      // 送信開始済み・結果不明・保留の op は圧縮の境界になる（レビュー r1 指摘）:
      // これをまたいで後続 queued を先行 queued へ取り込むと、古い結果不明 op より
      // 先に新しい内容が送られ、後から古い op が再送されて進捗が巻き戻る。
      byAgg.delete(agg);
      out.push(op);
      continue;
    }
    const prev = byAgg.get(agg);
    if (prev) {
      // 先行する queued op の op_id と seq を引き継ぎ、内容だけ最新へ差し替える
      prev.page = op.page; prev.through_page = op.through_page;
      prev.prev_page = op.prev_page ?? prev.prev_page ?? null;
      prev.content_version = op.content_version; prev.device_label = op.device_label ?? prev.device_label ?? null;
      // hash は圧縮後の実際の内容から再計算する（取り込んだ op の hash のコピーは、
      // prev_page 等のフォールバックで内容と食い違うため。レビュー r1 指摘）
      prev.payload_hash = progressPayloadHash(prev);
      prev.updated_at = op.updated_at;
      // 取り込まれた op の id を代表 op に記録する。flush 成功時に代表と一緒に
      // 実レコードも消すため（表示上の圧縮と実レコードの乖離防止。レビュー r1 指摘）
      // 取り込まれた op 自身が持つ merged_ids も引き継ぐ（レビュー r2 指摘）:
      // 圧縮済みレコードが再圧縮される経路で子 ID が落ちると、flush 成功後も
      // 実レコードが残り、次回に古い進捗が再出現しうる
      prev.merged_ids = [...(prev.merged_ids || []), op.op_id, ...(op.merged_ids || [])];
    } else {
      const copy = { ...op };
      byAgg.set(agg, copy);
      out.push(copy);
    }
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/* flush 計画: 送ってよい op と、送らない op（理由つき）を分ける。
   - attribution（帰属未確定）は送らない
   - held（依存・競合で保留）は送らない
   - 保持期間（90日）を超えた未送信 op は自動再送せず「要確認」（§5.3）
   - 同一集約では seq の若い op が片付くまで後続を送らない（順序保証）
   now は秒。created_at も秒。 */
export function planFlush(ops, nowSec) {
  const sorted = [...ops].sort((a, b) => a.seq - b.seq);
  const sendable = [];
  const skipped = [];
  const blockedAgg = new Set();
  for (const op of sorted) {
    const agg = `${op.reader_id}|${op.file_id}`;
    if (op.state === "attribution") { skipped.push({ op, reason: "attribution" }); blockedAgg.add(agg); continue; }
    if (op.state === "held") { skipped.push({ op, reason: op.hold_reason || "held" }); blockedAgg.add(agg); continue; }
    // created_at が欠落・不正な op は経過時間を 0 とみなさず「要確認」側に倒す
    // （受理記録が prune 済みの古い op を自動再送して二重適用する事故を防ぐ。レビュー r1 指摘）
    if (!Number.isFinite(op.created_at) || op.created_at <= 0 || nowSec - op.created_at > OP_HOLD_AGE_SEC) { skipped.push({ op, reason: "aged" }); blockedAgg.add(agg); continue; }
    if (blockedAgg.has(agg)) { skipped.push({ op, reason: "blocked_by_prior" }); continue; }
    if (op.state === "queued" || op.state === "unknown") {
      sendable.push(op);
      blockedAgg.add(agg); // 同一集約の後続はこの op の結果を見てから
    } else {
      skipped.push({ op, reason: "state_" + op.state });
      blockedAgg.add(agg);
    }
  }
  return { sendable, skipped };
}

/* ---------- 状態バッジ（§6.2 の優先順位） ----------
   health: { mode: 'online'|'local', read, write, auth, pending: {queued, unknown, held, attribution},
             conflict: 件数, storageFailed: bool, syncing: bool, justSent: 件数|null,
             readAt/writeAt: 最終成功時刻（秒） }
   戻り値: { key, label, tone: 'ok'|'amber'|'red'|'busy' } */
export function badgeFor(health) {
  const p = health.pending || { queued: 0, unknown: 0, held: 0, attribution: 0 };
  const pendingTotal = (p.queued || 0) + (p.unknown || 0) + (p.held || 0) + (p.attribution || 0);
  if (health.storageFailed) return { key: "storage_failed", label: "保存できません", tone: "red" };
  if ((health.conflict || 0) > 0) return { key: "conflict", label: `競合 ${health.conflict}件`, tone: "red" };
  if ((p.attribution || 0) > 0) return { key: "attribution", label: "確認待ち（帰属）", tone: "amber" };
  if ((p.unknown || 0) > 0) return { key: "unknown_result", label: `確認待ち ${p.unknown}件`, tone: "amber" };
  if (health.mode === "local") return { key: "local", label: "端末データで表示中", tone: "amber" };
  if (health.read === "quota") return { key: "quota", label: pendingTotal ? `上限待機 · 未送信${pendingTotal}` : "上限待機", tone: "amber" };
  if (health.read === "offline") return { key: "offline", label: "オフライン", tone: "amber" };
  if (health.read === "timeout") return { key: "timeout", label: "応答なし", tone: "amber" };
  if (health.read === "server_error") return { key: "server_error", label: "サーバーエラー", tone: "amber" };
  if (health.auth === "expired") {
    // 障害に起因して今は解消できない失効はアンバー、オンラインで解消できる失効は赤（§6.1）
    return health.read === "online"
      ? { key: "auth_expired", label: "要再ログイン", tone: "red" }
      : { key: "auth_after_recovery", label: "復旧後に再ログイン", tone: "amber" };
  }
  if (health.syncing) return { key: "syncing", label: "同期中…", tone: "busy" };
  // 未送信が残る間は「送信済み（正常トーン）」を出さない（レビュー r1 指摘）:
  // 一部だけ送れた状態を正常に見せないため、保存待ちを justSent より先に判定する
  if (pendingTotal > 0) return { key: "saving", label: `保存待ち ${pendingTotal}件`, tone: "amber" };
  // 書き込み軸だけの劣化（read は正常）でも「同期済み」とは言わない（レビュー r1 指摘）
  if (health.write === "quota" || health.write === "offline" || health.write === "server_error" || health.write === "timeout") {
    return { key: "saving", label: "保存待ち", tone: "amber" };
  }
  if (health.justSent) return { key: "sent", label: `${health.justSent}件送信済み`, tone: "ok" };
  if (health.read === "unknown" || health.write === "unknown") return { key: "unknown", label: "同期エラー", tone: "amber" };
  return { key: "synced", label: "同期済み", tone: "ok" };
}

/* ---------- 文言（§6.2 パネル補足） ---------- */
export function fmtDayTime(epochSec) {
  if (!epochSec) return "";
  const d = new Date(epochSec * 1000);
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const y = new Date(now); y.setDate(y.getDate() - 1);
  const isYesterday = d.getFullYear() === y.getFullYear() && d.getMonth() === y.getMonth() && d.getDate() === y.getDate();
  if (sameDay) return `今日 ${hm}`;
  if (isYesterday) return `昨日 ${hm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}
/* quota の回復見込み: 「明日/今日 09:00 ごろにリセットされる予定」の形にする。
   retry_after は次回リセット epoch（Worker が返す）。無ければ断定しない。 */
export function quotaOutlookText(retryAfterSec) {
  // 「自動で再開します」とだけ書くと、アプリを閉じたまま裏で送られると誤解される。
  // 約束は正確に: 開いた時に試みる、と分かる言い方にする（レビュー r1 指摘）
  if (!retryAfterSec) return "上限がリセットされた後にこの端末で開くと、自動で再開を試みます";
  return `${fmtDayTime(retryAfterSec)} ごろにリセットされる予定です`;
}
export function reasonPanelText(kind, ctx = {}) {
  // ctx.noData: 端末に表示できるデータが無い文脈（入場不可画面）では、「表示中: 端末データ」
  // 「変更はこの端末に保存されます」を付けない（同じ画面で「データが保存されていません」と
  // 矛盾するため。レビュー r1 指摘）
  const showing = ctx.noData ? "" : `表示中: ${ctx.dataAt ? fmtDayTime(ctx.dataAt) + " 時点の" : ""}端末データ`;
  const keepNote = ctx.noData ? "" : "変更はこの端末に保存されます";
  switch (kind) {
    case "quota_read":
      return `サーバーの読み取り上限に達しています。${quotaOutlookText(ctx.retryAfter)}。${showing}`;
    case "quota_write":
      return `サーバーの書き込み上限に達しています。${quotaOutlookText(ctx.retryAfter)}。${keepNote}`;
    case "offline":
      return `インターネットに接続されていません。${showing}${showing && keepNote ? "。" : ""}${keepNote}`;
    case "timeout":
      return `サーバーからの応答が時間切れになりました。${showing}${showing && keepNote ? "。" : ""}${keepNote}`;
    case "server_error":
      return `サーバーからエラー応答${ctx.status ? `（HTTP ${ctx.status}）` : ""}が返っています。${showing}${showing && keepNote ? "。" : ""}${keepNote}`;
    case "auth":
      return "ログインの有効期限が切れました";
    case "reader_not_selected":
      return "読み手が選ばれていません";
    default:
      return `原因不明のエラーで同期できません${ctx.code ? `（${ctx.code}）` : ""}`;
  }
}
