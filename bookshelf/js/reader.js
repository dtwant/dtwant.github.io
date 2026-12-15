/* リーダー — pdf.js 単ページ表示。
   Phase 0 の結論: 既定設定では全件取得になるため、Range 専用設定
   （disableStream / disableAutoFetch）を明示する。開封の文書取得は専用 Range
   トランスポート（range-doc.js、rangeChunkSize 256K＝round12 A/B 実測の
   バランス点）が担い、再読み込み（reloadPdf）の URL 経路も 256K に揃える。
   位置は物理ページで保存し、論理ページ・ラベル・進捗率は pages.js で導出する。
   競合（409 REVISION_CONFLICT）時は現在位置を自動で動かさず、ピルで利用者が選ぶ。

   ラウンド3後半改訂（Neon / Codex front 1周目の致命的・重要への対応）:
   - 保存はリーダー単位で直列化する（同時実行は最大1本。送信中の変更は最新スナップショットとして保持）。
   - 開いた直後の無条件保存はしない（保存済み物理ページを寄せ先で上書きしない）。
   - 閉じる時は、先に未保存分をローカル退避＋送信開始してから閉じる（flush の空振り解消）。
   - 退避キーは読み手×本で分離し、成功した要求と一致する退避だけを消す。
   - prev_page はジャンプ時の1回だけ送る（pendingPrevToSend を送信成功でクリア）。
   - 読み手 ID は開いた時点のものを R に固定する。他タブで切り替わったら無言で混ぜず、
     バナーで知らせて安全に閉じる。READER_MISMATCH は退避せず専用に扱う。
   - スクラブバー・ティックは開き方向（RTL）で反転する。
   - 競合ピル／リターンピルは紙面を押し下げないオーバーレイ配置。
   - 描画は前タスクをキャンセルしてから行う。HUD は中央タップで収納できる。 */
import { api, ApiError, apiUrl, deviceId } from "./api.js?build=20261215032920793-a5c18d31";
import * as fb from "./fallback.js?build=20261215032920793-a5c18d31";
import { classifyFailure, planFlush, progressCovers, progressPayloadHash } from "./fallback-core.js?build=20261215032920793-a5c18d31";
import * as pages from "./pages.js?build=20261215032920793-a5c18d31";
import { openSheet, toast } from "./sheet.js?build=20261215032920793-a5c18d31";
import { deviceLabel, openConsultSheet } from "./consult.js?build=20261215032920793-a5c18d31";
import { detectFrac, cropToFrac } from "./trim.js?build=20261215032920793-a5c18d31";
import {
  assembleImagePdf, canvasToBlobChecked, isAbortError, isToBlobNullError,
  isVersionChangedError, throwIfAborted,
} from "./export-pdf.js?build=20261215032920793-a5c18d31";
import { recordOpenFailure, recordOpenTiming, recordScrollTiming, newCorrelationId } from "./openlog.js?build=20261215032920793-a5c18d31";
import { ensureTextIndex, textSearchStopped } from "./textindex.js?build=20261215032920793-a5c18d31";
import { normQuery, searchPages } from "./textsearch-core.js?build=20261215032920793-a5c18d31";
import { logSearchEvent } from "./searchlog.js?build=20261215032920793-a5c18d31";
import { startRangeDocument } from "./range-doc.js?build=20261215032920793-a5c18d31";
import { takeWarm, discardWarmEntry } from "./warm.js?build=20261215032920793-a5c18d31";
import {
  ACTUAL_SCALE, MIN_PCT, MAX_PCT, pctOfScale, scaleOfPct, fitScale, maxScaleForPages,
  outputDensity, clampManualScale, clampPan, zoomStorageKey, parseZoomPref,
  serializeZoomPref, effectiveMode as effectiveZoomMode, zoomAfterStep, zoomCacheKey, fracSignature,
  FIT_LABELS, FIT_SHORT,
} from "./zoom.js?build=20261215032920793-a5c18d31";

const PENDING_PREFIX = "bookshelf.pendingProgress."; // + readerId + "." + fileId
const RESUME_CONFIRM_DAYS = 30;

/* pdf.js 6.x では文書プロキシに destroy メソッドが無い（破棄は loading task 側、後片付けは cleanup()）。
   ラウンド6で実測発見：プロキシの destroy 呼び出しが TypeError になり closeReader が途中終了し、
   リーダーが閉じ切れない不具合があった。版差異はこの関数で吸収する。 */
async function destroyPdfDoc(task, pdf) {
  // 破棄の完了を待ってから後片付けする（順序の保証はこの関数の中に閉じる。呼び出し側は待たなくてよい）
  try { if (task && typeof task.destroy === "function") await task.destroy(); } catch (_) {}
  try { if (pdf && typeof pdf.cleanup === "function") pdf.cleanup(); } catch (_) {}
}

let pdfjsLibPromise = null;
export function loadPdfjs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import("../vendor/pdfjs/pdf.min.mjs?build=20261215032920793-a5c18d31").then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.mjs?build=20261215032920793-a5c18d31", import.meta.url).href;
      return lib;
    });
  }
  return pdfjsLibPromise;
}

/* ラウンド12 Phase 1: 棚表示中のアイドル時間に pdf.js 資産を先読みする。
   読書・棚操作を妨げないよう requestIdleCallback（無ければ遅延タイマー）で開始し、
   失敗は静かに諦める（開封時に通常経路で読み直す）。 */
let pdfjsPrewarmScheduled = false;
export function prewarmPdfjs() {
  if (pdfjsLibPromise || pdfjsPrewarmScheduled) return;
  pdfjsPrewarmScheduled = true;
  const start = () => { loadPdfjs().catch(() => {}); };
  if (typeof requestIdleCallback === "function") requestIdleCallback(start, { timeout: 4000 });
  else setTimeout(start, 1500);
}

/* TeX 組版（dvipdfmx 系）の本が使う日本語 CID フォントは定義済み CMap を参照するだけで
   埋め込まれていないため、pdf.js には CMap と標準フォントの場所を必ず渡す。
   渡さないとフォント読み込みが例外で失敗し、日本語の字だけが空白になる（ラウンド10 追記）。
   URL はモジュール相対（workerSrc と同じ流儀）なので Pages / Worker どちらの配信元でも
   同一オリジンに解決される。版パラメータは付けない（pdf.js がファイル名を後ろに足すため）。 */
function pdfjsFontParams() {
  return {
    cMapUrl: new URL("../vendor/pdfjs/cmaps/", import.meta.url).href,
    cMapPacked: true,
    standardFontDataUrl: new URL("../vendor/pdfjs/standard_fonts/", import.meta.url).href,
  };
}

/* ---------- ローカル退避（読み手×本で分離） ---------- */
function pendingKey(readerId, fileId) { return PENDING_PREFIX + readerId + "." + fileId; }
function stashPending(snap) {
  // 成否を返す: 退避できたことを確認してから元レコードを消す経路があるため
  // （レビュー r3 指摘。失敗を握りつぶすだけだと、消去側が成功前提で進んでしまう）
  try { localStorage.setItem(pendingKey(snap.reader_id, snap.file_id), JSON.stringify(snap)); return true; } catch (_) { return false; }
}
function clearPending(readerId, fileId, snap) {
  const key = pendingKey(readerId, fileId);
  const raw = localStorage.getItem(key);
  if (!raw) return;
  try {
    const p = JSON.parse(raw);
    // 成功した要求と一致する退避だけを消す（新しい未送信位置を消さない）
    if (!snap || (p.page === snap.page && (p.through_page ?? p.page) === (snap.through_page ?? snap.page))) localStorage.removeItem(key);
  } catch (_) { localStorage.removeItem(key); }
}
export function listPending() {
  const out = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith(PENDING_PREFIX)) {
      try { out.push(JSON.parse(localStorage.getItem(k))); } catch (_) {}
    }
  }
  return out;
}

/* 起動時の未送信進捗の再送（復帰時: セッション確認 → 再送 → open の順。受け皿 §5／§8）。
   正は IndexedDB の write-ahead キュー（fallback.js）。localStorage 退避は
   pagehide の着地と表示オーバーレイ用に残し、ここで決定的 op_id でキューへ移行してから送る
   （移行の再実行で二重化しない。§5.1）。版が変わっている op は現在版へ付け替えて送り、
   サーバー進捗が op の位置をカバーしていれば解消済みとして消す（§8-19／2026-12-15 改修）。
   競合時も同じカバー判定で解消する。付け替え先の版が取れない・カバーも判定できない
   op は held のまま残し、設定タブの内訳に理由つきで残す（無言で捨てない）。
   本自体が恒久的に存在しない（open が 404／410）op は一過性の失敗と区別し、
   同一タイトルの現行本への付け替え・解消を試み、できなければ理由
   「本が見つからない」の保留として設定タブから本人が破棄できるようにする（§8-21）。
   戻り値: { sent, remaining, skipped }（バッジの「n件送信済み」表示に使う） */
export async function flushPendingProgress() {
  const result = { sent: 0, remaining: 0, skipped: 0 };
  if (!api.readerId) return result;
  const legacy = listPending().filter((p) => p.reader_id === api.readerId);
  try { await fb.migrateLegacyPending(legacy, deviceId()); } catch (_) { /* 移行できなくても旧経路の退避は残る */ }
  let flushFailKind = null; // この flush 内で最後に観測した書き込み失敗の種別
  const lock = await fb.withSendLock(async () => {
    let ops = [];
    try { ops = await fb.listProgressOps(api.readerId); } catch (_) { return; }
    // 状態の回収（レビュー r1 指摘）: sending のまま残った op は「送信途中で終了した」
    // ものとして結果不明（unknown）に倒す。同じ op_id の再送はサーバー側の重複排除で
    // 二重適用されない。blocked_by_prior の held は、先行 op が片付いていれば queued へ
    // 解放する（解放しなければ後続の進捗が永久に送れない）。attribution は、現在の
    // 読み手と帰属が一致するものだけ queued へ戻す。
    const rawOps = ops;
    for (const op of rawOps) {
      if (op.state === "sending") { await fb.updateProgressOp(op.op_id, { state: "unknown", last_error_kind: "interrupted" }).catch(() => {}); op.state = "unknown"; }
    }
    // 恒久的に存在しない本（open が 404 NOT_FOUND／410 GONE）の切り分け（2026-12-15）。
    // 一過性の通信失敗と違い、待っても本は戻らないため、「判定不能として触らない」
    // のままだと op が永久に残りバッジが消えなかった（§8-21 で確定した設計の穴）。
    const isMissingBookError = (e) => e instanceof ApiError
      && ((e.status === 404 && (e.code === "NOT_FOUND" || !e.code)) || (e.status === 410 && (e.code === "GONE" || !e.code)));
    const removeOpFully = async (op) => {
      await fb.removeProgressOp(op.op_id).catch(() => {});
      for (const mid of op.merged_ids || []) await fb.removeProgressOp(mid).catch(() => {});
      clearPending(op.reader_id, op.file_id, op);
    };
    // 本カタログ（missing の本も含む）は export から取る。重いので flush 内で最初に
    // 必要になった時だけ1回引き、結果（失敗含む）は flush の間だけ保持する。
    let catalogCache;
    const loadCatalog = async () => {
      if (catalogCache !== undefined) return catalogCache;
      try {
        const ex = await api.getExport();
        const books = ex && ex.shared && Array.isArray(ex.shared.books) ? ex.shared.books : null;
        catalogCache = books ? new Map(books.map((b) => [b.file_id, b])) : null;
      } catch (_) { catalogCache = null; }
      return catalogCache;
    };
    /* 存在しない本の op の解決: 同一タイトルの現行本（live）が1冊だけあれば、その本の
       サーバー進捗が op の位置をカバーしていれば解消済みとして消し、カバーして
       いなければ、ガード（タイトル完全一致＝候補選定の条件そのもの／op の位置が
       現行本の総ページ以内）を満たす場合に限り現行本の ID・現在版へ付け替えて
       queued へ戻す（この後の送信で通常どおり送られる）。
       候補が無い・複数ある・現行本が引けない・ガードを満たさない場合は
       held（book_not_found）にし、理由と本のタイトルを設定タブの内訳へ残す
       （無言の自動削除はしない。破棄は設定タブで本人が行う）。
       戻り値: "resolved" | "rebound" | "held" */
    const resolveMissingBookOp = async (op) => {
      const catalog = await loadCatalog();
      const oldRow = catalog ? catalog.get(op.file_id) : null;
      const title = (oldRow && oldRow.title) || op.book_title || null;
      let candidate = null;
      if (catalog && title) {
        const cands = [...catalog.values()].filter((b) => b.file_id !== op.file_id && !b.missing_at && b.title === title);
        if (cands.length === 1) candidate = cands[0];
      }
      if (candidate) {
        let cand = null;
        try { cand = await api.getBook(candidate.file_id); } catch (_) { cand = null; }
        if (cand && cand.content_version) {
          if (progressCovers(cand.my_progress, op)) {
            await removeOpFully(op);
            op.state = "__resolved"; // held 回収側の後段から外す目印（送信側では未使用）
            result.sent += 1;
            return "resolved";
          }
          const total = cand.total_pages ?? cand.book?.total_pages ?? null;
          const opMax = Math.max(op.page ?? 0, op.through_page ?? op.page ?? 0);
          if (total != null && opMax >= 1 && opMax <= total) {
            const oldFileId = op.file_id;
            const rebound = await fb.rebindProgressOp(op.op_id, {
              file_id: candidate.file_id, content_version: cand.content_version,
              base_revision: cand.my_progress?.revision ?? 0,
            }).catch(() => null);
            if (rebound) {
              clearPending(op.reader_id, oldFileId, op); // 旧 ID 側の退避も（位置が一致する場合だけ）片付ける
              Object.assign(op, rebound);
              return "rebound";
            }
          }
        }
      }
      const patch = { state: "held", hold_reason: "book_not_found" };
      if (title) patch.book_title = title;
      await fb.updateProgressOp(op.op_id, patch).catch(() => {});
      Object.assign(op, patch);
      return "held";
    };
    // held（版変化・内容不一致）の解消（2026-12-15 改修）: 従来 held は送信対象に
    // 二度と戻らず、版が進んだ本の古い進捗が1件残るだけで「未送信あり」が永久に
    // 消えなかった。本ごとに現在版とサーバー進捗を引き、判定できるものだけ処理する:
    //  - サーバーが op の位置をカバーしている → 解消済みとして消す（情報はサーバーにある）
    //  - version_changed でカバーされていない → 現在版へ付け替えて queued へ戻す
    //    （ページ位置などの進捗内容は保持する。この後の planFlush で通常どおり送られる）
    //  - payload_mismatch でカバーされていない → op_id が別の内容で受理済みの異常系。
    //    付け替え再送は二重適用と切り分けられないため触らず、held のまま内訳表示に残す
    // open が一過性に引けない（通信失敗等）場合は判定不能として触らない。
    // 404／410（本が恒久的に存在しない）は一過性と区別し、resolveMissingBookOp で
    // 現行本への付け替え等を試みる（解消できなければ book_not_found として残す）。
    // book_not_found の op も open だけは毎回試す: 本が同じ ID で戻ってきた場合は
    // 通常の回収（カバー判定・現在版への付け替え）で自己回復できるようにするため。
    const heldOps = rawOps.filter((o) => o.state === "held" && (o.hold_reason === "version_changed" || o.hold_reason === "payload_mismatch" || o.hold_reason === "book_not_found"));
    if (heldOps.length) {
      const openByFile = new Map();
      for (const op of heldOps) {
        if (!openByFile.has(op.file_id)) {
          try { openByFile.set(op.file_id, { open: await api.openBook(op.file_id) }); }
          catch (e) { openByFile.set(op.file_id, { missing: isMissingBookError(e) }); }
        }
        const entry = openByFile.get(op.file_id);
        if (entry.missing) {
          // 既に book_not_found でタイトルも判明している op は、カタログを引き直さず
          // 保留のままにする（出口は設定タブからの本人破棄）。タイトル未判明の
          // ものだけ解決を再試行する（前回カタログ取得に失敗していた場合の回復）
          if (op.hold_reason !== "book_not_found" || !op.book_title) await resolveMissingBookOp(op);
          continue;
        }
        const open = entry.open;
        if (!open) continue;
        if (progressCovers(open.my_progress, op)) {
          await removeOpFully(op);
          op.state = "__resolved"; // 後段（順序判定・planFlush）の対象から外す目印
          result.sent += 1;
          continue;
        }
        if (op.hold_reason === "version_changed" || op.hold_reason === "book_not_found") {
          const patch = {
            state: "queued", hold_reason: null,
            content_version: open.content_version,
            base_revision: open.my_progress?.revision ?? op.base_revision ?? 0,
          };
          patch.payload_hash = progressPayloadHash({ ...op, content_version: patch.content_version });
          try {
            await fb.updateProgressOp(op.op_id, patch);
            Object.assign(op, patch);
          } catch (_) { /* 書けなければ held のまま残す（次の flush で再試行する） */ }
        }
      }
      for (let i = ops.length - 1; i >= 0; i--) if (ops[i].state === "__resolved") ops.splice(i, 1);
    }
    for (const op of rawOps) {
      const priorBlocking = rawOps.some((o) => o.seq < op.seq && o.reader_id === op.reader_id && o.file_id === op.file_id
        && (o.state === "unknown" || o.state === "sending" || o.state === "attribution" || o.state === "held"));
      if (op.state === "held" && op.hold_reason === "blocked_by_prior" && !priorBlocking) {
        await fb.updateProgressOp(op.op_id, { state: "queued", hold_reason: null }).catch(() => {}); op.state = "queued"; op.hold_reason = null;
      }
      if (op.state === "attribution" && op.reader_id === api.readerId) {
        await fb.updateProgressOp(op.op_id, { state: "queued" }).catch(() => {}); op.state = "queued";
      }
    }
    const { sendable, skipped } = planFlush(ops, Math.floor(Date.now() / 1000));
    result.skipped += skipped.length;
    /* 1件の送信試行。戻り値: "sent" | "resolved" | "kept" | "missing" | "auth"。
       "missing" は open／PUT が 404 NOT_FOUND／410 GONE を返した（本が恒久的に
       存在しない）場合で、この時点では op の状態をまだ動かしていない
       （呼び出し側の resolveMissingBookOp で付け替え・解消・保留を決める）。
       それ以外の失敗は従来どおり、ここで種別を記録して op を残す。 */
    const attemptSendOp = async (op) => {
      try {
        const open = await api.openBook(op.file_id);
        if (open.content_version !== op.content_version) {
          // 版が進んでいる op（2026-12-15 改修）: 以前は即 held にして二度と送らなかった。
          // サーバー進捗が op の位置をカバーしていれば解消済みとして消し、そうでなければ
          // 現在版へ付け替えて（ページ位置は保持）このまま送る。付け替え後の送信が
          // OP_PAYLOAD_MISMATCH になった場合は従来どおり held（payload_mismatch）に倒れ、
          // 次回 flush の回収でカバー判定だけ再試行される（無言で捨てない）。
          if (progressCovers(open.my_progress, op)) {
            await removeOpFully(op);
            result.sent += 1;
            return "resolved";
          }
          const patch = {
            content_version: open.content_version,
            base_revision: open.my_progress?.revision ?? op.base_revision ?? 0,
          };
          patch.payload_hash = progressPayloadHash({ ...op, content_version: patch.content_version });
          await fb.updateProgressOp(op.op_id, patch).catch(() => {});
          Object.assign(op, patch);
        }
        // 土台の revision は open で得た最新のものを使う（退避時点の値は古くなっていることがある）
        const payload = { page: op.page, through_page: op.through_page, base_revision: open.my_progress?.revision ?? op.base_revision ?? 0, content_version: op.content_version, device_label: op.device_label, op_id: op.op_id };
        if (op.prev_page != null) payload.prev_page = op.prev_page;
        await fb.updateProgressOp(op.op_id, { state: "sending", attempts: (op.attempts || 0) + 1 });
        await api.saveProgress(op.file_id, payload, { "X-Expected-Reader-Id": op.reader_id });
        await fb.removeProgressOp(op.op_id);
        fb.markWriteHealthy();
        // 圧縮で取り込まれた実レコードも一緒に消す（代表だけ消すと隠れていた
        // 古い op が次回再出現して巻き戻しを送る。レビュー r1 指摘）
        for (const mid of op.merged_ids || []) await fb.removeProgressOp(mid).catch(() => {});
        clearPending(op.reader_id, op.file_id, op);
        result.sent += 1;
        return "sent";
      } catch (err) {
        // 本が恒久的に存在しない場合は、書き込み失敗として観測せず呼び出し側へ返す
        if (isMissingBookError(err)) return "missing";
        if (err instanceof ApiError && err.code === "OP_PAYLOAD_MISMATCH") {
          // 同じ op_id で内容が違う＝再送しても永遠に受理されない。queued に戻すと
          // 起動のたびに再送を繰り返すため、終端の保留にする（レビュー r1 指摘）
          await fb.updateProgressOp(op.op_id, { state: "held", hold_reason: "payload_mismatch" }).catch(() => {});
          result.skipped += 1;
          return "kept";
        }
        if (err instanceof ApiError && err.code === "REVISION_CONFLICT" && err.server && progressCovers(err.server, op)) {
          await removeOpFully(op); // サーバーが同位置か先まで保存済みなら解消済み（従来は完全一致のみだった）
          result.sent += 1;
          return "resolved";
        }
        const kind = classifyFailure(err);
        flushFailKind = kind;
        fb.markWriteUnhealthy(kind); // 書き込み失敗も観測に残す（成功だけ残すと表示が逆に嘘になる。レビュー r5 指摘）
        // 構造化 401 は認証失効として送信を止める（§3.3）。それ以外は種別を記録して次へ
        const nextState = (kind === "offline" || kind === "timeout") ? "unknown" : "queued";
        await fb.updateProgressOp(op.op_id, { state: nextState, last_error_kind: kind }).catch(() => {});
        return kind === "auth" ? "auth" : "kept";
      }
    };
    for (const op of sendable) {
      let outcome = await attemptSendOp(op);
      if (outcome === "missing") {
        const r = await resolveMissingBookOp(op);
        if (r === "rebound") {
          // 付け替え先の現行本へ、この flush の中で再送する
          outcome = await attemptSendOp(op);
          if (outcome === "missing") {
            // 付け替え先でも本が引けない異常系: 保留にして理由を残す
            const patch = { state: "held", hold_reason: "book_not_found" };
            await fb.updateProgressOp(op.op_id, patch).catch(() => {});
            Object.assign(op, patch);
            result.skipped += 1;
          }
        } else if (r === "held") {
          result.skipped += 1;
        }
      }
      if (outcome === "auth") break;
    }
  });
  if (lock.skipped) result.skipped += 1; // 他タブが送信中。そのタブの結果に委ねる
  // 件数が取れなかった場合は remaining=0 とみなさない（レビュー r2 指摘）:
  // 呼び出し側が「未送信なし」と誤認して「同期しました」と出すのを防ぐため、
  // 未確認の間は保守的に残件ありとして返す
  try { result.remaining = (await fb.pendingCounts(api.readerId)).total; }
  catch (_) { result.remaining = Math.max(1, result.skipped); }
  // flush 内で失敗と成功が混ざった場合、逐次の markWriteHealthy が失敗記録を
  // 上書きして「書き込み: 正常」に戻してしまうため、未送信が残る間は最後の
  // 失敗で締める（レビュー r7 指摘）
  if (flushFailKind && result.remaining > 0) fb.markWriteUnhealthy(flushFailKind);
  return result;
}

/* 保留 op の本人破棄（2026-12-15）: 設定タブの「見つからない本」導線からのみ呼ばれる。
   対象 op と、圧縮で取り込まれた実レコードを一緒に消し、同じ位置の端末退避も
   （位置が一致する場合だけ）消す。サーバー保存済みの進捗には触れないため、
   破棄で失われるのは端末に残っていた未送信の位置だけ。 */
export async function discardProgressOp(opId) {
  const ops = await fb.listProgressOps(null).catch(() => []);
  const op = ops.find((o) => o.op_id === opId);
  if (!op) return false;
  await fb.removeProgressOp(op.op_id).catch(() => {});
  for (const mid of op.merged_ids || []) await fb.removeProgressOp(mid).catch(() => {});
  clearPending(op.reader_id, op.file_id, op);
  return true;
}

/* 端末保存（オフライン）から open ペイロード相当を組み立てる（ラウンド6、design-v3 §37）。
   スナップショットは保存時点のもので、設定・進捗・しおりはそこから復元する。
   同じ版のローカル退避（サーバー未送信の位置）があれば、そちらを優先して失わない。 */
async function buildOfflineOpen(meta) {
  const offline = await import("./offline.js?build=20261215032920793-a5c18d31");
  const blob = await offline.getBlob(meta.file_id);
  if (!blob) return null;
  const man = meta.snapshot || {};
  const snap = man.snapshot || {};
  const book = { ...(man.book || {}) };
  const open = {
    content_version: meta.content_version,
    book,
    resolved_settings: {
      direction: snap.direction ?? book.direction ?? "rtl",
      start_page: snap.start_page ?? null,
      hidden_pages: snap.hidden_pages ?? [],
      cover_page: snap.cover_page ?? null,
      spread_shift: book.spread_shift ?? 0,
    },
    total_pages: man.total_pages ?? book.total_pages ?? null,
    my_progress: snap.my_progress || null,
    my_bookmarks: snap.my_bookmarks || [],
  };
  const readerId = snap.reader_id || null;
  try {
    const raw = readerId ? localStorage.getItem(pendingKey(readerId, meta.file_id)) : null;
    if (raw) {
      const p = JSON.parse(raw);
      if (p && p.content_version === meta.content_version && p.page != null) {
        const base = open.my_progress || {};
        open.my_progress = {
          ...base,
          page: p.page,
          through_page: p.through_page ?? p.page,
          revision: p.base_revision ?? base.revision ?? 0,
          prev_page: p.prev_page ?? base.prev_page ?? null,
        };
      }
    }
  } catch (_) { /* 退避が壊れていてもスナップショット側で開ける */ }
  return { open, blob, readerId };
}


/* ---------- 読み込み画面（ラウンド9: 暗室に光が満ちる） ----------
   設計は Neon モック（UI Moments の 03 Hue Orbit / 15 Quarter Ring /
   36 Eclipse / 25 Breath Orb / 20 Sweep Lines / 18 Pull Cord Lamp を
   「暗室の1冊に光が満ち、点灯し、開く予感で終わる」単一の流れに統合）。
   実装方針は Codex レビュー（round9）に従う：進捗の弧は SVG の
   stroke-dashoffset、表紙の明瞭化は暗幕の opacity（画像への filter は
   毎フレーム変更しない）、blur は弧の bloom と光点だけ、表示進捗は
   時定数 380ms の指数平滑で後戻りしない。状態は世代つきで管理し、
   disposeLoad が rAF・タイマー・表紙の object URL を一括で止める。 */
/* 読み込み画面の閾値。
   LOAD_GATE_MS: ローダー表示の遅延ゲート（速く開けた時のちらつき防止）。
   WAIT_NOTICE_MS / WAIT_STALL_MS: 「最後の進展からの無進展時間」に対する閾値。
   開始からの総経過では判定しない（ラウンド12 追記で是正: 総経過の OR 条件が、
   遅い回線で進展し続ける正常な開封まで「停滞」と誤表示した。2026-12-08 の
   倫理の教科書の実例を受け、Kaneko 承認で進展ベースのみに変更）。
   進展の定義は noteLoadProgress のコメント参照。WAIT_STALL_MS=10秒の根拠:
   進展の合間にあり得る無音は、逐次依存の Range 往復（端末→Worker→Drive。
   Drive 側だけで1往復 約0.9秒、2026-12-08 診断の実測）が数回続く分で、
   4G でも数秒に収まる。10秒間バイトも段階も一切動かなければ、実質止まって
   いるとみなしてよい。実機計時（openlog）が溜まったら実測へ寄せて再調整する。 */
const LOAD_GATE_MS = 300;
const WAIT_NOTICE_MS = 3000;
const WAIT_STALL_MS = 10000;

function initLoadOverlay(R, root, hooks) {
  const el = root.querySelector("[data-load]");
  if (!el) return;
  const L = {
    el,
    gen: (R.loadGen = (R.loadGen || 0) + 1),
    arc: el.querySelector(".rl-arc-line"),
    arcBloom: el.querySelector(".rl-arc-bloom"),
    tip: el.querySelector(".rl-tip"),
    veil: el.querySelector(".rl-veil"),
    rim: el.querySelector(".rl-rim"),
    pctEl: el.querySelector("[data-pct]"),
    pctWrap: el.querySelector(".rl-pct"),
    progEl: el.querySelector(".rl-sr"),
    beaconRotor: el.querySelector(".rl-beacon-rotor"),
    nodes: [],
    target: 4, shown: 0, lastT: performance.now(), t0: performance.now(),
    raf: 0, timers: [], coverUrl: null, finishing: false, unknown: false,
    lastPct: -1, lastArc: -1, lastNodeDeg: -999, orbitR: 0,
    // ラウンド10: 長時間待ち（Neon 設計）。lastProgressAt は最後に進展を観測した時刻
    // （更新経路は noteLoadProgress に一本化。停滞判定はこの時刻からの無進展だけで決まる）。
    lastProgressAt: performance.now(), waitStage: 0, errorShown: false,
    orbitPeriod: 2600, beaconDeg: 0, waitTimer: 0,
    shimmer: el.querySelector(".rl-shimmer"),
    // ラウンド12 Phase 1: 段階表示（観測できる境界だけで進む）と 300ms 遅延表示ゲート。
    stage: 0, stageLabelEl: el.querySelector("[data-stage-label]"), revealed: false,
  };
  R.loadEl = el;
  R.load = L;
  // Hue Orbit の衛星ドット12個を、ステージ実測サイズから置く
  const stage = el.querySelector(".rl-stage");
  const orbit = el.querySelector(".rl-orbit");
  if (stage && orbit) {
    L.orbitR = Math.round((stage.clientWidth || 344) * 0.452);
    for (let i = 0; i < 12; i++) {
      const d = document.createElement("i");
      d.className = "rl-node";
      const a = i * 30;
      d.style.transform = `rotate(${a}deg) translateY(${-L.orbitR}px)`;
      orbit.appendChild(d);
      L.nodes.push({ el: d, angle: a });
    }
  }
  const back = el.querySelector("[data-load-back]");
  if (back) back.addEventListener("click", () => closeReader(R, hooks));
  // 300ms の遅延表示ゲート: 速く開けた時にローダーがちらつかないよう、表示は
  // 300ms 経ってからにする（DOM 自体は最初からあるので計測・操作は通常どおり）。
  L.timers.push(setTimeout(() => {
    if (R.load !== L || R.closed) return;
    L.revealed = true;
    el.classList.add("rl-revealed");
  }, LOAD_GATE_MS));
  // 停滞時の再試行（待機パネル内。出すのは停滞が確定してからだけ）
  const waitRetry = el.querySelector("[data-wait-retry]");
  if (waitRetry) waitRetry.addEventListener("click", () => {
    const o = { ...(R.openOpts || {}) };
    delete o._versionRetried;
    teardownAttempt(R);
    openReader(R.fileId, hooks, o);
  });
  const reduced = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const loop = (now) => {
    if (R.load !== L || R.closed) return;
    const dt = Math.min(80, now - L.lastT);
    L.lastT = now;
    const tau = L.finishing ? 80 : 380;
    const k = 1 - Math.exp(-dt / tau);
    L.shown += (L.target - L.shown) * k;
    if (Math.abs(L.target - L.shown) < 0.05) L.shown = L.target;
    const p = L.shown / 100;
    if (Math.abs(L.shown - L.lastArc) > 0.05) {
      L.lastArc = L.shown;
      const off = (100 - L.shown).toFixed(2);
      if (L.arc) L.arc.style.strokeDashoffset = off;
      if (L.arcBloom) L.arcBloom.style.strokeDashoffset = off;
      if (L.tip) {
        L.tip.style.transform = `rotate(${(p * 360).toFixed(1)}deg)`;
        L.tip.style.opacity = L.shown <= 0.5 ? "0" : String(Math.min(1, 0.35 + p * 0.65));
      }
      if (L.veil) L.veil.style.opacity = (0.78 * (1 - p)).toFixed(3);
      if (L.rim) L.rim.style.opacity = (0.14 + p * 0.42).toFixed(3);
    }
    const pct = Math.floor(L.shown);
    if (pct !== L.lastPct) {
      L.lastPct = pct;
      if (L.pctEl) L.pctEl.textContent = String(pct);
      if (L.progEl) L.progEl.value = pct;
    }
    if (!reduced && L.beaconRotor) {
      // 回転は累積で持つ（長時間待ちで周期を延ばした時に角度が跳ばないように）
      L.beaconDeg = (L.beaconDeg + (dt * 360) / L.orbitPeriod) % 360;
      const deg = L.beaconDeg;
      L.beaconRotor.style.transform = `rotate(${deg.toFixed(1)}deg)`;
      if (Math.abs(deg - L.lastNodeDeg) > 2) {
        L.lastNodeDeg = deg;
        const head = p * 360;
        for (const n of L.nodes) {
          const dist = Math.abs(((deg - n.angle + 540) % 360) - 180);
          const prox = Math.max(0, 1 - dist / 62);
          const passed = n.angle <= head ? 0.14 : 0;
          n.el.style.opacity = (0.12 + passed + prox * 0.72).toFixed(3);
          n.el.style.transform = `rotate(${n.angle}deg) translateY(${-L.orbitR}px) scale(${(1 + prox * 0.75).toFixed(3)})`;
        }
      }
    }
    // 長時間待ちの間だけ、満ちた弧の内側を微かな光が往復する（進捗の数字は実測のまま止める）
    if (L.shimmer) {
      if (L.waitStage > 0 && !reduced && !L.finishing) {
        const span = Math.max(0, L.shown) * 3.6;
        const a = span * (0.5 - 0.5 * Math.cos(((now - L.t0) / 2100) * Math.PI));
        L.shimmer.style.transform = `rotate(${a.toFixed(1)}deg)`;
        L.shimmer.style.opacity = "0.8";
      } else {
        L.shimmer.style.opacity = "0";
      }
    }
    if (L.finishing && L.shown >= 99.9) { startLit(R, L); return; }
    L.raf = requestAnimationFrame(loop);
  };
  L.raf = requestAnimationFrame(loop);
  // 待ちの監視: 無進展が WAIT_NOTICE_MS 続いたら待機の案内を出し、WAIT_STALL_MS
  // 続いたら「停滞」とみなして再試行を出す。開始からの総経過では判定しない
  // （進展し続ける開封は、どれだけ長くても停滞ではない）。文言は観測事実の
  // 範囲に限る（原因は断定しない）。
  L.waitTimer = setInterval(() => {
    if (R.load !== L || R.closed || L.finishing || L.errorShown) return;
    const idle = performance.now() - L.lastProgressAt;
    if (L.waitStage === 0 && idle >= WAIT_NOTICE_MS) enterLongWait(R, hooks, L);
    else if (L.waitStage === 1 && idle >= WAIT_STALL_MS) extendLongWait(L);
  }, 400);
}

/* 長時間待ち 第1段階: 光の動きを落とし、「本棚へ戻る」を穏やかに出す（左上の戻るは譲る） */
function enterLongWait(R, hooks, L) {
  L.waitStage = 1;
  L.orbitPeriod = 5400;
  L.el.classList.add("rl-longwait");
  const w = L.el.querySelector(".rl-wait");
  if (!w) return;
  w.hidden = false;
  const back = w.querySelector("[data-wait-back]");
  if (back) back.addEventListener("click", () => closeReader(R, hooks));
}

/* 停滞段階（WAIT_STALL_MS）: 文言を差し替え、再試行をここで初めて出す。
   残り時間の推測や経過秒数、原因の断定は出さない */
function extendLongWait(L) {
  L.waitStage = 2;
  const w = L.el.querySelector(".rl-wait");
  if (!w) return;
  const h = w.querySelector(".rl-wait-heading");
  const s = w.querySelector(".rl-wait-sub");
  if (h) h.textContent = "読み込みが進んでいません";
  if (s) s.textContent = "そのまま待つか、もう一度試すことができます";
  const retry = w.querySelector("[data-wait-retry]");
  if (retry) retry.hidden = false;
}

/* 完了の点灯シーケンス（renderPage 成功後にだけ finishLoad 経由で入る） */
function startLit(R, L) {
  if (R.load !== L) return;
  L.el.classList.add("rl-lit");
  L.timers.push(setTimeout(() => { if (R.load === L) L.el.classList.add("rl-done"); }, 520));
  L.timers.push(setTimeout(() => { disposeLoad(R); }, 950));
}

/* 読み込み画面の後始末を一本化する（キャンセル・完了・終了の全経路） */
function disposeLoad(R) {
  const L = R.load;
  if (!L) return;
  R.load = null;
  if (R.loadEl === L.el) R.loadEl = null;
  if (L.raf) cancelAnimationFrame(L.raf);
  for (const t of L.timers) clearTimeout(t);
  if (L.waitTimer) { clearInterval(L.waitTimer); L.waitTimer = 0; }
  if (L.coverUrl) { URL.revokeObjectURL(L.coverUrl); L.coverUrl = null; }
  L.el.remove();
}

/* 進展の観測（停滞判定の唯一の入力）。次のいずれかが起きたら「進展あり」として
   lastProgressAt を現在時刻へ進める:
   - 段階の前進（setStage: openBook 応答の到着、getDocument の解決、描画開始）
   - pdf.js の読み込みタスクのバイト進展（task.onProgress: Range 応答の受信が続く間）
   - ファイル要求（Range）の応答完了（Resource Timing の集計コールバックから）
   これ以外の「時間の経過」だけでは停滞と判定しない。 */
function noteLoadProgress(R) {
  const L = R.load;
  if (L) L.lastProgressAt = performance.now();
}

/* ラウンド12 Phase 1: 段階表示。進みは観測できる境界だけで決まる:
   0=開封を要求した / 1=応答が返り文書を開いている / 2=文書が開き描画している。
   バイト由来の % は廃止した（pdf.js の onProgress の loaded/total は段階の判定に
   使わず、区間計時の Range 集計にだけ使う）。弧の目標は段階ごとの固定値で、
   「全体の何割終わったか」の含意は持たせない。進まない区間は下部の低速周回
   スピナー（indeterminate）が担う。 */
const LOAD_STAGES = [
  { target: 16, label: "本を開いています" },
  { target: 44, label: "文書を開いています" },
  { target: 74, label: "ページを描いています" },
];
function setStage(R, stage, label) {
  const L = R.load;
  if (!L) return;
  const s = LOAD_STAGES[Math.max(0, Math.min(LOAD_STAGES.length - 1, stage))];
  if (stage > L.stage || (stage === L.stage && label)) {
    if (stage > L.stage) { L.stage = stage; noteLoadProgress(R); }
    if (L.target < s.target) L.target = s.target;
    if (L.stageLabelEl) L.stageLabelEl.textContent = label || s.label;
  }
  if (L.progEl) L.progEl.value = L.target; // SR 向け progress は段階値（バイト率ではない）
}

/* 互換ラッパ: 旧来の pct 呼び出しは段階へ写す（12未満=0、12〜89=1、90以上=2） */
function setLoad(R, pct, label) {
  setStage(R, pct >= 90 ? 2 : pct >= 12 ? 1 : 0, label);
}

/* 総量が分からない間も段階は変えない（indeterminate のスピナーが担う） */
function setLoadUnknown(R) {
  setStage(R, 1);
}

function finishLoad(R) {
  const L = R.load;
  if (!L || L.finishing) return;
  L.finishing = true;
  L.target = 100;
  // ゲート（300ms）より速く開けた場合は点灯シーケンスごと省き、即座に片付ける
  if (!L.revealed) { disposeLoad(R); return; }
  if (L.stageLabelEl) L.stageLabelEl.textContent = "開きました";
}

/* ---------- 開封エラー（ラウンド10: Neon 設計。内部例外名は画面に出さない） ----------
   種別は status から判定する: ステータス無し=通信、5xx=サーバー側のデータ、
   409 の自動回復も失敗した時だけ=更新、その他=原因不明。
   エラー表示は読み込み画面そのものを凍結して変形させる（別画面に差し替えない）。 */
/* isVersionChangedError は export-pdf.js の共通判定を使う（409 の識別を全経路で統一、B-2） */

const OPEN_ERROR_COPY = {
  network: { heading: "通信が途切れました", body: "通信が不安定なため、本を開けませんでした。接続を確かめて、もう一度お試しください。" },
  data: { heading: "本のデータを読み込めませんでした", body: "この本のデータに不具合があるようです。試しても開けないときは、ご相談ください。" },
  updated: { heading: "本が更新されました", body: "この本が最新の状態へ切り替わっていました。もう一度試すか、本棚から開き直してください。" },
  unknown: { heading: "本を開けませんでした", body: "予期しない中断が起きました。もう一度試すか、時間をおいて開き直してください。" },
};

function openErrorKind(err) {
  if (isVersionChangedError(err)) return "updated";
  const status = err && Number.isInteger(err.status) ? err.status : null;
  if (status == null) return "network";
  if (status >= 500) return "data";
  return "unknown";
}

function openErrorPanelHtml() {
  return `<div class="rl-error" hidden role="alert">
      <div class="rl-err-cue" aria-hidden="true"><i class="rl-err-tick"></i></div>
      <h2 class="rl-err-heading"></h2>
      <p class="rl-err-body"></p>
      <div class="rl-err-actions">
        <button type="button" class="rl-btn-primary" data-err-retry>もう一度試す</button>
        <button type="button" class="rl-btn-secondary" data-err-back>本棚へ戻る</button>
        <button type="button" class="rl-btn-quiet" data-err-consult>この本について相談する</button>
      </div>
      <p class="rl-err-note">開けなかったときの状況は、相談に自動で添えられます。</p>
    </div>`;
}

/* 読み込みループとタイマーを止める（要素は残し、disposeLoad で後始末できる状態にする） */
function freezeLoad(R) {
  const L = R.load;
  if (!L) return;
  L.errorShown = true;
  if (L.raf) { cancelAnimationFrame(L.raf); L.raf = 0; }
  for (const t of L.timers) clearTimeout(t);
  L.timers = [];
  if (L.waitTimer) { clearInterval(L.waitTimer); L.waitTimer = 0; }
}

/* 開き直し前の後片付け。closeReader と違い、履歴・タブバー・onClose には触らない
   （読み位置はサーバー保存済み／未保存分は開き直し側が通常経路で扱う） */
function teardownAttempt(R) {
  R.closed = true;
  if (R.warmStash) { discardWarmEntry(R.warmStash); R.warmStash = null; } // 引き取った温めの残り
  disposeLoad(R);
  if (R.gestCleanup) { try { R.gestCleanup(); } catch (_) {} R.gestCleanup = null; }
  if (R.zoomPillTimer) { clearTimeout(R.zoomPillTimer); R.zoomPillTimer = null; }
  if (R.saveTimer) { clearTimeout(R.saveTimer); R.saveTimer = null; }
  if (R.hudTimer) { clearTimeout(R.hudTimer); R.hudTimer = null; }
  if (R.onPageHide) window.removeEventListener("pagehide", R.onPageHide);
  if (R.onVis) document.removeEventListener("visibilitychange", R.onVis);
  if (R.onKey) document.removeEventListener("keydown", R.onKey);
  if (R.onNavClose) window.removeEventListener("bookshelf:nav-close-reader", R.onNavClose);
  if (R.onReaderChanged) window.removeEventListener("bookshelf:reader-changed", R.onReaderChanged);
  if (R.resizeObs) R.resizeObs.disconnect();
  R.prefetchToken = (R.prefetchToken || 0) + 1;
  if (R.objectUrl) { URL.revokeObjectURL(R.objectUrl); R.objectUrl = null; }
  destroyPdfDoc(R.pdfTask, R.pdf);
}

function wireOpenErrorPanel(R, hooks, panel, opts) {
  if (!panel) return;
  const retry = panel.querySelector("[data-err-retry]");
  if (retry) retry.addEventListener("click", () => {
    const o = { ...opts };
    delete o._versionRetried; // 利用者の明示的な再試行は、新しい試行として数える
    teardownAttempt(R);
    openReader(R.fileId, hooks, o);
  });
  const back = panel.querySelector("[data-err-back]");
  if (back) back.addEventListener("click", () => closeReader(R, hooks));
  const consult = panel.querySelector("[data-err-consult]");
  if (consult) consult.addEventListener("click", () => openConsultSheet({ screen: "reader", fileId: R.fileId, contentVersion: R.contentVersion, readerName: hooks.readerName || "" }));
}

/* 開封後に起きた致命的な取得失敗（ラウンド15）。この文書では描画が二度と
   進まないため、スケジューラを止め、開封エラーと同じ画面で再試行できるように
   する。開封フロー側で表面化する失敗（読み込み画面が生きている間）は対象外で、
   そちらは openBook の失敗処理に任せる。 */
function handleFetchFatal(R, hooks, err, opts) {
  if (R.closed || R.fetchFatal) return;
  if (!R.pdf || R.load) return;
  R.fetchFatal = true;
  if (R.sched) { R.sched.gen++; R.sched.want = new Map(); R.sched.warmWant = new Set(); }
  try {
    recordOpenFailure({
      name: err && err.name, code: err && err.code, stage: "range",
      status: err && Number.isInteger(err.status) ? err.status : null,
    });
  } catch (_) { /* 記録の失敗はエラー表示を妨げない */ }
  showOpenError(R, hooks, err, opts);
}

/* 縦スクロールの白ページ計時を端末内記録へ残す（ラウンド15。数値のみ）。
   閉じる時とスクロール画面の再構築時に呼ばれる。 */
function saveScrollTiming(R) {
  const waits = R.scrollWaits || [];
  if (waits.length >= 3) {
    const sorted = [...waits].sort((a, b) => a - b);
    const snap = R.docCounters ? (R.docCounters() || {}) : {};
    try {
      recordScrollTiming({
        pages_visible: R.scrollVisCount || waits.length,
        pages_drawn: waits.length,
        wait_med_ms: sorted[Math.floor(sorted.length / 2)],
        wait_p90_ms: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))],
        wait_max_ms: sorted[sorted.length - 1],
        waits_over_2000: waits.filter((w) => w > 2000).length,
        warm_hit: R.warmHitFlag ? 1 : 0,
        fetch_warm_pages: R.fetchWarmPages || 0,
        range_doc_requests: snap.range_doc_requests || 0,
        range_doc_bytes: snap.range_doc_bytes || 0,
      });
    } catch (_) { /* 記録の失敗は読書フローに影響させない */ }
  }
  R.scrollWaits = [];
  R.scrollVisCount = 0;
  R.fetchWarmPages = 0;
}

function showOpenError(R, hooks, err, opts) {
  const copy = OPEN_ERROR_COPY[openErrorKind(err)];
  const L = R.load;
  const root = document.getElementById("reader");
  if (!L || !root || !root.contains(L.el)) {
    // 読み込み画面が無い稀な経路: 最小の静的エラー表示に落とす
    if (root) {
      root.innerHTML = `<div class="reader-loading rl-error-state rl-static">${openErrorPanelHtml()}</div>`;
      const panel = root.querySelector(".rl-error");
      if (panel) {
        panel.querySelector(".rl-err-heading").textContent = copy.heading;
        panel.querySelector(".rl-err-body").textContent = copy.body;
        panel.hidden = false;
        wireOpenErrorPanel(R, hooks, panel, opts);
      }
    }
    return;
  }
  freezeLoad(R);
  const el = L.el;
  // エラーはゲート（300ms）より速く確定することもある。その場合は表示ゲートを
  // 強制的に開ける（freezeLoad でゲートタイマーも止まるため、ここで開けないと
  // エラーパネルが透明なまま操作できなくなる）
  L.revealed = true;
  el.classList.add("rl-revealed");
  el.classList.add("rl-error-state");
  el.setAttribute("aria-busy", "false");
  // エラーが確定したら長時間待ちのパネルは畳む（待機とエラーは代替状態で、積み重ねない。
  // 積み重なると縦に溢れて最下部の注記が画面外に切れ、「本棚へ戻る」も重複する。
  // 2026-12-05 Kaneko 実機指摘）
  const waitPanel = el.querySelector(".rl-wait");
  if (waitPanel) waitPanel.hidden = true;
  el.classList.remove("rl-longwait");
  // 中断点: 満ちていた弧の先端位置に、余燼色の光点をひとつだけ残す
  const ember = el.querySelector(".rl-ember");
  if (ember) {
    ember.style.transform = `rotate(${(L.shown * 3.6).toFixed(1)}deg)`;
    ember.hidden = false;
  }
  if (L.veil) L.veil.style.opacity = "0.86";
  const panel = el.querySelector(".rl-error");
  if (panel) {
    panel.querySelector(".rl-err-heading").textContent = copy.heading;
    panel.querySelector(".rl-err-body").textContent = copy.body;
    panel.hidden = false;
    wireOpenErrorPanel(R, hooks, panel, opts);
  }
}

/* ---------- リーダー本体 ---------- */
export async function openReader(fileId, hooks, opts = {}) {
  const root = document.getElementById("reader");
  root.hidden = false;
  root.classList.remove("hud-hidden");
  root.innerHTML = `<div class="reader-loading rl-gated" data-load>
      <progress class="rl-sr" max="100" value="0" aria-label="本の読み込み進捗"></progress>
      <div class="rl-lamp" aria-hidden="true"><i class="rl-filament"></i><i class="rl-cone"></i><i class="rl-pool"></i></div>
      <button type="button" class="rl-back" data-load-back><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.25 3.5L5.75 8L10.25 12.5" stroke-linecap="round" stroke-linejoin="round"/></svg><span>本棚へ戻る</span></button>
      <div class="rl-main">
        <div class="rl-stage">
          <div class="rl-breath" aria-hidden="true"><i class="rl-halo"></i><i class="rl-ringline rl-ringline-in"></i><i class="rl-ringline rl-ringline-out"></i></div>
          <svg class="rl-arc" viewBox="0 0 300 300" aria-hidden="true">
            <defs>
              <linearGradient id="rl-eclipse-grad" x1="1" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="#FAF8F4" stop-opacity="1"/>
                <stop offset="45%" stop-color="#FAF8F4" stop-opacity="0.48"/>
                <stop offset="100%" stop-color="#FAF8F4" stop-opacity="0"/>
              </linearGradient>
              <radialGradient id="rl-tip-bloom" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.95"/>
                <stop offset="40%" stop-color="#FAF8F4" stop-opacity="0.32"/>
                <stop offset="100%" stop-color="#FAF8F4" stop-opacity="0"/>
              </radialGradient>
              <radialGradient id="rl-ember-bloom" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stop-color="#D4846A" stop-opacity="0.55"/>
                <stop offset="45%" stop-color="#D4846A" stop-opacity="0.16"/>
                <stop offset="100%" stop-color="#D4846A" stop-opacity="0"/>
              </radialGradient>
            </defs>
            <circle class="rl-arc-track" cx="150" cy="150" r="148.5"/>
            <circle class="rl-arc-bloom" cx="150" cy="150" r="148.5" pathLength="100"/>
            <circle class="rl-arc-line" cx="150" cy="150" r="148.5" pathLength="100"/>
            <g class="rl-tip">
              <path d="M 96 11 A 149 149 0 0 1 150 1" fill="none" stroke="url(#rl-eclipse-grad)" stroke-width="2.2" stroke-linecap="round"/>
              <circle cx="150" cy="1" r="7.5" fill="url(#rl-tip-bloom)"/>
              <circle cx="150" cy="1" r="1.7" fill="#FFFFFF"/>
            </g>
            <g class="rl-shimmer" aria-hidden="true"><circle cx="150" cy="1" r="5" fill="url(#rl-tip-bloom)"/></g>
            <g class="rl-ember" hidden aria-hidden="true">
              <circle cx="150" cy="1" r="7.5" fill="url(#rl-ember-bloom)"/>
              <circle cx="150" cy="1" r="1.7" fill="#D4846A"/>
            </g>
          </svg>
          <div class="rl-orbit" aria-hidden="true"><div class="rl-beacon-rotor"><i class="rl-beacon"></i></div></div>
          <div class="rl-book"><div class="rl-assembly">
            <div class="rl-pages" aria-hidden="true"></div>
            <div class="rl-cover">
              <div class="rl-cloth"><span class="rl-cloth-title"></span></div>
              <img class="rl-img" alt="" hidden>
              <div class="rl-veil" aria-hidden="true"></div>
              <div class="rl-crease" aria-hidden="true"></div>
              <div class="rl-sweeps" aria-hidden="true"><i class="rl-sweep rl-sweep-a"></i><i class="rl-sweep rl-sweep-b"></i></div>
              <div class="rl-rim" aria-hidden="true"></div>
            </div>
          </div></div>
        </div>
        <div class="rl-meta"><i class="rl-tick" aria-hidden="true"></i><div class="rl-stage-label" data-stage-label>本を開いています</div><i class="rl-spinner" aria-hidden="true"></i><span class="rl-sr" data-pct>0</span></div>
        <div class="rl-wait" hidden>
          <p class="rl-wait-heading">読み込みに時間がかかっています</p>
          <p class="rl-wait-sub">そのままお待ちいただくか、いつでも本棚へ戻れます</p>
          <div class="rl-wait-actions"><button type="button" class="rl-btn-secondary" data-wait-retry hidden>もう一度試す</button><button type="button" class="rl-btn-secondary" data-wait-back>本棚へ戻る</button></div>
        </div>
        ${openErrorPanelHtml()}
      </div>
    </div>`;

  const R = {
    fileId, book: null, ctx: null, pdf: null, contentVersion: null,
    readerId: api.readerId, // 開いた時点の読み手に固定する
    revision: 0, current: null, bookmarks: [], isFinished: false,
    saveTimer: null, saveInFlight: false, pendingSnap: null, dirty: false,
    conflict: null, turnsWhilePill: 0, returnJump: null,
    openedPos: null, renderSeq: 0, renderTask: null, closed: false,
    hooksRef: hooks, prevPage: null, pendingPrevToSend: null, lastError: null,
    // ラウンド5: Slot／見開き／トリミング／先読み
    slots: [], slotIdx: -1, aspects: new Map(), pageCache: new Map(), cacheBucket: null,
    fracMemo: new Map(), activePairFrac: null,
    prefetchToken: 0, slotsDirty: true,
    // ラウンド5: 没入モード（§38-補足2）
    hudTimer: null, fsTried: false, fsOwned: false,
    // ラウンド10 追記: ズーム（本ごとの端末ローカル設定・表示面・パン・ジェスチャー）
    zoom: loadZoomPref(fileId), zoomPlan: null, pan: null,
    pendingFocal: null, panOverride: null, pageDims: new Map(), surface: null,
    gestCleanup: null, zoomPillTimer: null, suppressTapUntil: 0, scrollFitWidthS: null,
  };

  R.openOpts = opts;
  /* ラウンド12 Phase 3（B+C）: 棚の温めはリーダーを開くこの時点で引き取る
     （対象の本なら所有権移転、対象外の温めは takeWarm が破棄する）。
     採用可否は openBook の版が確定してから getdoc 側で決める（B-1）。
     オフライン開封では温めは使わないため、その場で破棄する。 */
  R.warmStash = takeWarm(fileId);
  if (opts.offlineManifest && R.warmStash) { discardWarmEntry(R.warmStash); R.warmStash = null; }
  let earlyDocPromise = null; // タップ時先行開始（getdoc 側で採用判定、catch 側で後片付け）
  /* ラウンド12 Phase 1: 開封計時。相関 ID を付け、単調時計（performance.now）で
     区間を記録して openlog に成功時も載せる。Range/GET の件数と受信量は
     Resource Timing から /api/file/ とフィクスチャ PDF への要求だけを集計する
     （取れない環境では 0 のまま＝未計測として扱う）。 */
  const T = {
    corr: newCorrelationId(), t0: performance.now(), marks: {}, server: null, done: false,
    perfObs: null, warmHit: 0, docSnapshot: null, firstSnapshot: null,
  };
  R.openTiming = T;
  const mark = (name) => { if (T.marks[name] == null) T.marks[name] = performance.now(); };
  mark("tap");
  T.rangeReq = 0; T.rangeBytes = 0;
  try {
    if (typeof PerformanceObserver === "function") {
      // 資源タイミングの既定バッファ（約150件）は約200回の Range で溢れるため、
      // 観測コールバックで逐次集計する（エントリ自体は保持しない）
      T.perfObs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (e.startTime < T.t0 - 5) continue;
          if (!(e.name.includes("/api/file/") || /\/fixtures\/[^/]+\.pdf(\?|$)/.test(e.name))) continue;
          T.rangeReq += 1;
          T.rangeBytes += e.transferSize || e.encodedBodySize || 0;
          noteLoadProgress(R); // Range 応答の受信も進展（停滞判定の入力）
        }
      });
      T.perfObs.observe({ type: "resource", buffered: true });
    }
  } catch (_) { T.perfObs = null; }
  const collectRanges = () => {
    // Resource Timing では Range か全文 GET かを判別できないため、ファイル要求の
    // 件数・受信量は range_* に合算する（get_* は将来の判別用に 0 で残す）
    let req = T.rangeReq, bytes = T.rangeBytes;
    if (!T.perfObs) {
      try {
        for (const e of performance.getEntriesByType("resource")) {
          if (e.startTime < T.t0 - 5) continue;
          if (!(e.name.includes("/api/file/") || /\/fixtures\/[^/]+\.pdf(\?|$)/.test(e.name))) continue;
          req += 1; bytes += e.transferSize || e.encodedBodySize || 0;
        }
      } catch (_) { /* 取れない環境では 0 のまま */ }
    }
    return { range_requests: req, range_bytes: bytes, get_requests: 0, get_bytes: 0 };
  };
  const flushTiming = (outcome, code) => {
    const m = T.marks;
    const dur = (a, b) => (m[a] != null && m[b] != null ? Math.max(0, m[b] - m[a]) : undefined);
    const rec = {
      corr: T.corr, outcome, at: Date.now(),
      t_open_ms: dur("open_start", "open_end"),
      t_pdfjs_ms: dur("pdfjs_start", "pdfjs_end"),
      t_getdoc_ms: dur("getdoc_start", "getdoc_end"),
      t_first_render_ms: dur("tap", "first_render"),
      t_final_density_ms: dur("tap", "final_density"),
      total_ms: Math.max(0, performance.now() - T.t0),
      ...collectRanges(),
      // 専用 Range トランスポート自身の計数（B+C）: getDocument 解決時点の
      // スナップショットを優先し、失敗時はその時点の現在値を取る
      ...(T.docSnapshot || (R.docCounters ? R.docCounters() : {})),
      // 初回描画完了時点のスナップショット（描画フェーズの往復を見るため）
      ...(T.firstSnapshot ? {
        range_doc_first_requests: T.firstSnapshot.range_doc_requests,
        range_doc_first_bytes: T.firstSnapshot.range_doc_bytes,
      } : {}),
      warm_hit: T.warmHit || 0,
      ...(T.server || {}),
    };
    if (code) rec.code = code;
    for (const k of Object.keys(rec)) if (rec[k] === undefined) delete rec[k];
    recordOpenTiming(rec);
  };
  R.flushOpenTiming = flushTiming;
  // 最終密度（段階的精細化の本描画）が終わった時点で計時を更新する（renderPageCanvas から呼ばれる）
  R.timingFinalDensity = () => { mark("final_density"); if (T.done) flushTiming("success"); };

  // 読み手切替の監視は読込開始時点から（読込中の切替を逃さない。Codex front r2 #8）
  R.onReaderChanged = () => {
    if (R.closed || api.readerId === R.readerId) return;
    if (R.book && (R.dirty || R.pendingSnap)) stashPending(R.pendingSnap || snapshot(R));
    toast("別タブで読み手が切り替わりました。本を閉じます");
    closeReader(R, hooks);
  };
  initLoadOverlay(R, root, hooks);
  window.addEventListener("bookshelf:reader-changed", R.onReaderChanged);
  // 履歴は app.js の nav 層が一元管理する（#7）。リーダーは自前の pushState／popstate を
  // 持たず、nav 層からの閉鎖依頼に応じるだけにする
  R.onNavClose = () => { if (!R.closed) closeReader(R, hooks); };
  window.addEventListener("bookshelf:nav-close-reader", R.onNavClose);

  try {
    // 開く経路は3通り（ラウンド6）：保存一覧からの明示起動（スナップショット）／通常の open／
    // open が通信エラーで落ちた時の端末保存へのフォールバック。スナップショット経路では
    // サーバーに触れないため、読み手照合（直下）も読み手はスナップショット側を正とする。
    let open = null;
    let offlineBlob = null;
    /* ラウンド12 Phase 1: 開封シーケンスの並列化。openBook と pdf.js 読込は独立なので
       同時に始める（従来は openBook → pdf.js 読込 → getDocument の直列だった）。
       スナップショット経路（offlineManifest）ではサーバーへ触れない従来仕様を守り、
       openBook はそちらが失敗した時だけ遅延開始する。 */
    mark("open_start"); mark("pdfjs_start");
    const pdfjsPromise = loadPdfjs().then((lib) => { mark("pdfjs_end"); return lib; });
    pdfjsPromise.catch(() => {}); // 先行開始した失敗は後段の await で改めて扱う
    let openPromise = null;
    const startOpen = () => {
      if (!openPromise) {
        openPromise = api.openBook(fileId, { corr: T.corr }).then((o) => { mark("open_end"); if (o && o.open_timing) T.server = o.open_timing; return o; });
        openPromise.catch(() => {}); // 同上（実処理は await 側）
      }
      return openPromise;
    };
    /* ラウンド12 Phase 3 項目7: 先行開始。棚データの版（opts.expectedVersion）が
       判明していて温めが無い場合だけ、openBook の応答を待たずに文書取得を始める。
       描画の公開は openBook の版一致が確定した後だけ（B-1）。不一致なら破棄して
       通常経路で開き直す。先行開始の失敗は握りつぶさず通常経路で再現させる。 */
    if (!opts.offlineManifest && !R.warmStash && typeof opts.expectedVersion === "string" && opts.expectedVersion) {
      const expectedVersion = opts.expectedVersion;
      earlyDocPromise = (async () => {
        const lib = await pdfjsPromise;
        const src = api.fileSource(fileId, expectedVersion);
        const handle = await startRangeDocument(lib, src, { onProgress: () => noteLoadProgress(R) });
        return { handle, contentVersion: expectedVersion };
      })();
      earlyDocPromise.catch(() => {}); // 実処理は getdoc 側の await で扱う
    }
    if (!opts.offlineManifest) startOpen();
    if (opts.offlineManifest) {
      const built = await buildOfflineOpen(opts.offlineManifest).catch(() => null);
      if (built) { open = built.open; offlineBlob = built.blob; if (built.readerId) R.readerId = built.readerId; }
    }
    if (!open) {
      try {
        open = await startOpen();
      } catch (openErr) {
        // 認可・版などの確定エラーは保存で誤魔化さない。通信不達（NETWORK）は端末保存へ落とす
        if (openErr instanceof ApiError && openErr.code !== "NETWORK") throw openErr;
        const saved = await import("./offline.js?build=20261215032920793-a5c18d31").then((m) => m.getSaved(fileId)).catch(() => null);
        const built = saved ? await buildOfflineOpen(saved).catch(() => null) : null;
        if (!built) throw openErr;
        open = built.open; offlineBlob = built.blob; if (built.readerId) R.readerId = built.readerId;
      }
    }
    R.offline = !!offlineBlob;
    if (R.closed) return R;
    if (!R.offline && api.readerId !== R.readerId) { R.onReaderChanged(); return R; }
    R.contentVersion = open.content_version;
    setLoad(R, 12, "文書を開いています"); // 応答が返った境界（段階1）
    if (R.load) {
      const loadGen = R.load.gen;
      R.load.el.setAttribute("aria-label", pages.displayTitle(open.book) + " を読み込み中");
      const clothT = R.load.el.querySelector(".rl-cloth-title");
      if (clothT) clothT.textContent = pages.displayTitle(open.book);
      import("./covers.js?build=20261215032920793-a5c18d31").then((m) => m.peekCover({ file_id: fileId, content_version: open.content_version, cover_page: open.book.cover_page })).then((hit) => {
        if (!hit) return;
        const L = R.load;
        if (!L || L.gen !== loadGen) return; // 閉じた／開き直した後の遅延到着は捨てる
        const url = URL.createObjectURL(hit.blob);
        L.coverUrl = url;
        const img = L.el.querySelector(".rl-img");
        if (img) { img.src = url; img.hidden = false; }
        const cloth = L.el.querySelector(".rl-cloth");
        if (cloth) cloth.style.visibility = "hidden";
      }).catch(() => {});
    }
    R.book = { ...open.book, ...(open.resolved_settings || {}) };
    if (open.total_pages != null) R.book.total_pages = open.total_pages;
    const prog = open.my_progress;
    if (prog) { R.revision = prog.revision || 0; R.isFinished = !!prog.is_finished; R.prevPage = prog.prev_page ?? null; }
    R.bookmarks = open.my_bookmarks || [];

    const pdfjsLib = await pdfjsPromise;
    mark("getdoc_start");
    let task;
    let docPromise;
    if (offlineBlob) {
      // 端末保存は Blob から直接読む（Range 設定なし＝全件が手元にある）
      R.objectUrl = URL.createObjectURL(offlineBlob);
      task = pdfjsLib.getDocument({ url: R.objectUrl, ...pdfjsFontParams() });
      docPromise = task.promise;
    } else {
      /* ライブ経路は専用 Range トランスポートで取得する（range-doc.js。取得の
         計数はトランスポート自身が行う）。先行分（温め／タップ時先行開始）の
         採用は、openBook の版（R.contentVersion）と完全一致した場合だけ（B-1）。
         不一致なら破棄して現在の版で開き直す。 */
      let handle = null;
      if (R.warmStash) {
        const stash = R.warmStash;
        R.warmStash = null;
        if (stash.contentVersion === R.contentVersion) {
          try {
            const w = await stash.ready;
            // ラウンド15: 採用は「温め専用ガードの解除」まで含む状態遷移として扱う。
            // 解除できない（転送量上限で失敗済み・破棄済み）ハンドルは復活できない
            // ため、破棄して通常経路へ落とす。解除しないまま使うと、読み進めて
            // 上限を超えた瞬間に全リクエストが無言で落ち、描画が永久に止まる。
            if (w.handle && typeof w.handle.adopt === "function" && w.handle.adopt()) {
              handle = w.handle;
              T.warmHit = 1;
              R.warmHitFlag = 1;
            } else if (w.handle) {
              try { w.handle.destroy(); } catch (_) {}
            }
          } catch (_) { /* 温めが失敗していたら通常経路へ */ }
        } else {
          discardWarmEntry(stash);
        }
      }
      if (!handle && earlyDocPromise) {
        try {
          const early = await earlyDocPromise;
          if (early && early.contentVersion === R.contentVersion) handle = early.handle;
          else if (early) early.handle.destroy();
        } catch (_) { /* 先行開始の失敗は通常経路で開き直す（409 等はそちらで表面化する） */ }
        earlyDocPromise = null;
      }
      if (!handle) {
        const src = api.fileSource(fileId, R.contentVersion);
        handle = await startRangeDocument(pdfjsLib, src, { onProgress: () => noteLoadProgress(R) });
      }
      R.rangeDoc = handle;
      // ラウンド15: 開封後の致命的な取得失敗を表面化させる購読
      // （handle.promise は解決後の失敗を伝えないため、従来は無言で描画が止まった）
      if (typeof handle.onFatal === "function") {
        handle.onFatal((err) => { handleFetchFatal(R, hooks, err, opts); });
      }
      R.docCounters = () => handle.snapshot();
      task = handle.task;
      docPromise = handle.promise;
    }
    if (typeof task === "object" && task) {
      // onProgress のバイト量は段階表示には使わない（ラウンド12 Phase 1: 嘘%の廃止）。
      // 進展があった事実だけを停滞判定へ伝える
      task.onProgress = () => noteLoadProgress(R);
    }
    R.pdfTask = task;
    R.pdf = await docPromise;
    mark("getdoc_end");
    if (R.docCounters) T.docSnapshot = R.docCounters(); // getDocument 解決時点のスナップショット
    setLoad(R, 92, "ページを描いています");
    if (R.closed) { destroyPdfDoc(task, R.pdf); if (R.objectUrl) { URL.revokeObjectURL(R.objectUrl); R.objectUrl = null; } return R; }

    // 総ページ数が未登録／版で変わっていたら pdf.js の実測を登録する（オフライン時は送れないので省く）
    if (!R.offline && (!R.book.total_pages || R.book.total_pages !== R.pdf.numPages)) {
      R.book.total_pages = R.pdf.numPages;
      api.putTotalPages(fileId, R.pdf.numPages, R.contentVersion).catch(() => {});
    }
    R.ctx = pages.bookContext(R.book);

    // 開始位置の決定：しおり等からの指定 > 前回位置（要確認条件なら確認） > 先頭
    let start = R.ctx.V[0];
    if (opts.initialPhysPage != null) {
      start = pages.resolveDisplayPage(opts.initialPhysPage, R.ctx.V);
    } else if (prog && prog.page) {
      const resolved = pages.resolveDisplayPage(prog.page, R.ctx.V);
      const stale = prog.last_read_at && (Date.now() / 1000 - prog.last_read_at) > RESUME_CONFIRM_DAYS * 86400;
      if ((prog.is_finished || stale) && resolved !== R.ctx.V[0]) {
        const choice = await askResume(R, prog);
        if (R.closed) return R;
        start = choice === "start" ? R.ctx.V[0] : resolved;
        if (choice === "start") { R.pendingPrevToSend = prog.page; R.prevPage = prog.page; }
      } else {
        start = resolved;
      }
    }
    // しおり等から開いた場合も、元の読書位置を「直前位置」として戻れるようにしておく
    if (opts.initialPhysPage != null && prog && prog.page) R.prevPage = prog.page;
    R.openedPos = prog ? prog.page : null;
    R.current = start;
    buildChrome(R, root, hooks);
    if (R.loadEl) root.appendChild(R.loadEl); // buildChrome の innerHTML で消えた読み込み画面を戻す
    await renderPage(R);
    mark("first_render");
    if (R.docCounters) T.firstSnapshot = R.docCounters(); // 初回描画完了時点の計数
    // 最終密度がプレビュー密度と同一（段階的精細化が走らない）場合はここで確定する
    if (T.marks.final_density == null && !(R.zoomPlan && R.zoomPlan.D > 1.5)) mark("final_density");
    T.done = true;
    flushTiming("success");
    if (T.perfObs) { try { T.perfObs.disconnect(); } catch (_) {} T.perfObs = null; }
    finishLoad(R);
    const readerName = hooks.readerName || "";
    if (R.offline) toast("端末に保存したコピーから開いています");
    else if (readerName) toast(`${readerName} として開きました`);
    // 履歴エントリは app.js の nav 層が開封時に積んでいる（#7。一元化のためここでは触らない）
  } catch (err) {
    R.lastError = err;
    // 先行分（温めの引き取り・タップ時先行開始）が残っていたら破棄する
    if (R.warmStash) { discardWarmEntry(R.warmStash); R.warmStash = null; }
    if (earlyDocPromise) {
      const p = earlyDocPromise;
      earlyDocPromise = null;
      p.then((e) => { if (e) e.handle.destroy(); }).catch(() => {});
    }
    if (R.objectUrl) { URL.revokeObjectURL(R.objectUrl); R.objectUrl = null; } // 失敗時に Blob URL を残さない
    // 観測: 失敗を端末内に記録する（画面には出さない。相談送信時に自動添付される）。
    // S-5: 生の例外 message や file_id は渡さない。openlog 側で許可リスト化した
    // コード＋処理段階＋ステータスだけが保存される（src/error-log.js が正本）
    recordOpenFailure({
      name: (err && err.name) || "Error",
      status: err && Number.isInteger(err.status) ? err.status : null,
      code: (err && err.code) || null,
      stage: "open",
    });
    // ラウンド12 Phase 1: 失敗時も同じ相関 ID で計時を残す（区間のどこで止まったかを見るため）
    try { R.flushOpenTiming && R.flushOpenTiming("failure", (err && err.code) || null); } catch (_) {}
    if (T.perfObs) { try { T.perfObs.disconnect(); } catch (_) {} T.perfObs = null; }
    // 409 VERSION_CHANGED: 版が切り替わっていただけなら、最新の本情報を取り直して
    // 1回だけ自動で開き直す（利用者にエラーを見せない）。オフライン開封では版の概念が無いので対象外。
    // 読み位置はサーバー保存済みが正で、開き直し側が通常経路で復元する（この試行ではまだ保存していない）。
    if (isVersionChangedError(err) && !opts._versionRetried && !R.offline) {
      teardownAttempt(R);
      return openReader(fileId, hooks, { ...opts, _versionRetried: true });
    }
    showOpenError(R, hooks, err, opts);
  }
  return R;
}

/* 読了済み／長期間未読の本の再開確認（design-v3 §4） */
function askResume(R, prog) {
  return new Promise((resolve) => {
    const d = pages.pageDisplay(R.book, pages.resolveDisplayPage(prog.page, R.ctx.V), R.ctx.V, R.ctx.S);
    const { el, close } = openSheet(`
      <h3>前回の続きから読みますか</h3>
      <p class="sheet-sub">${prog.is_finished ? "この本は読了済みです。" : "しばらく開いていませんでした。"}</p>
      <div class="reader-options">
        <button type="button" class="reader-option" data-rs="resume"><span class="ro-name">${d.text} から読む</span></button>
        <button type="button" class="reader-option" data-rs="start"><span class="ro-name">最初から読む</span></button>
      </div>
    `, "前回の続きから読みますか");
    let done = false;
    const finish = (v) => { if (!done) { done = true; observer.disconnect(); close(); resolve(v); } };
    el.querySelectorAll("[data-rs]").forEach((b) => b.addEventListener("click", () => finish(b.dataset.rs)));
    // ×・背景・Esc など、どの経路で閉じられても Promise を解決する（「続きから」を既定にする）
    const observer = new MutationObserver(() => {
      if (!document.body.contains(el)) finish("resume");
    });
    observer.observe(document.getElementById("sheetRoot"), { childList: true });
  });
}

/* タップゾーンの左右配置を開き方向に合わせる。
   開く時だけでなく、表示設定シートで方向を切り替えた時にも即時に再配置する（D4） */
function layoutTapZones(root, dir) {
  const tzPrev = root.querySelector(".tapzone.prev");
  const tzNext = root.querySelector(".tapzone.next");
  if (!tzPrev || !tzNext) return;
  if (dir === "rtl") {
    // 右開き本は「次へ」が左側ゾーン
    tzPrev.style.left = "auto"; tzPrev.style.right = "0";
    tzNext.style.left = "0"; tzNext.style.right = "auto";
  } else {
    tzPrev.style.left = ""; tzPrev.style.right = "";
    tzNext.style.left = ""; tzNext.style.right = "";
  }
}

function buildChrome(R, root, hooks) {
  const dir = R.book.direction || "ltr";
  root.dataset.paper = readerPaperMode();
  const title = pages.displayTitle(R.book);
  root.innerHTML = `
    <div class="reader-bar">
      <button type="button" class="rbtn" data-act="close" aria-label="本棚へ戻る"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 5.5L8 12l6.5 6.5"/></svg></button>
      <div class="r-title">
        <span class="r-title-main">${escapeHtml(title)}</span>
      </div>
      <button type="button" class="rbtn bm-toggle" data-act="bookmark" aria-pressed="false" aria-label="このページにしおりを打つ"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3.5h10V21l-5-3.6L7 21z"/></svg></button>
      <button type="button" class="rbtn" data-act="more" aria-label="その他の操作" aria-expanded="false"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg></button>
    </div>
    <div class="more-popover" hidden>
      <button type="button" class="more-item" data-act="reload">再読み込み</button>
      <button type="button" class="more-item" data-act="whoami">読み手<span>${escapeHtml(hooks.readerName || "未選択")}</span></button>
      <button type="button" class="more-item" data-act="display">表示設定</button>
    </div>
    <div class="reader-stage">
      <div class="slot-wrap"></div>
      <div class="scroll-view" hidden></div>
      <button type="button" class="tapzone prev" data-act="tz-prev" aria-label="前へ"></button>
      <button type="button" class="tapzone center" data-act="tz-center" aria-label="バーの表示切替"></button>
      <button type="button" class="tapzone next" data-act="tz-next" aria-label="次へ"></button>
    </div>
    <div class="finish-cta" hidden></div>
    <div class="pill-layer">
      <div class="pill-slot conflict-slot"></div>
      <div class="pill-slot return-slot"></div>
    </div>
    <div class="zoom-scrim" hidden></div>
    <div class="zoom-pill num" hidden><span class="zpil-val"></span><span class="zpil-sep" hidden></span><span class="zpil-mode" hidden></span></div>
    <div class="reader-foot">
      <div class="foot-toprow"></div>
      <div class="foot-capsule foot-nav">
        <button type="button" class="rbtn" data-act="sheet" aria-label="ページ・しおり・目次を開く"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h7v7H4zM13 5h7v7h-7zM4 14h7v7H4zM13 14h7v7h-7z"/></svg></button>
        <button type="button" class="foot-pageno page-display num" data-act="pageinput" aria-label="ページ番号で移動"></button>
        <div class="scrub">
          <div class="ticks"></div>
          <input type="range" class="scrub-input" min="0" step="1" value="0" aria-label="ページ移動">
          <div class="scrub-live num" hidden></div>
          <div class="scrub-preview" hidden><span class="sp-img"></span><span class="sp-label num"></span></div>
        </div>
      </div>
      <div class="foot-capsule foot-zoom">
        <div class="zoom-group">
          <button type="button" class="zbtn fit-toggle" data-act="fit-toggle" aria-pressed="false" aria-label="ページ幅とページ全体を切り替える"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5v14M20 5v14M8 12h8M10 9l-3 3 3 3M14 9l3 3-3 3"/></svg></button>
          <button type="button" class="zbtn" data-act="zoom-out" aria-label="縮小"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14"/></svg></button>
          <button type="button" class="zbtn zoom-pct num" data-act="zoom-menu" aria-haspopup="true" aria-expanded="false" aria-label="表示倍率のプリセットを開く"><span class="zp-label">100%</span><svg class="zp-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m18 15-6-6-6 6"/></svg></button>
          <button type="button" class="zbtn" data-act="zoom-in" aria-label="拡大"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>
        </div>
        <span class="foot-sep" aria-hidden="true"></span>
        <button type="button" class="rbtn foot-aa" data-act="display" aria-label="表示設定を開く">Aa</button>
      </div>
      <div class="zoom-menu" hidden role="group" aria-label="表示倍率のプリセット">
        <div class="zm-list">
          <button type="button" class="zm-row" data-zfit="fit-width" aria-pressed="false"><span class="zm-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5v14M20 5v14M8 12h8M10 9l-3 3 3 3M14 9l3 3-3 3"/></svg></span><span class="zm-label">ページ幅</span><span class="zm-meta num" data-zmeta="fit-width"></span><svg class="zm-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg></button>
          <button type="button" class="zm-row" data-zfit="fit-page" aria-pressed="false"><span class="zm-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 8h6M9 12h6M9 16h4"/></svg></span><span class="zm-label">ページ全体</span><span class="zm-meta num" data-zmeta="fit-page"></span><svg class="zm-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg></button>
          <button type="button" class="zm-row" data-zfit="actual" aria-pressed="false"><span class="zm-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2.5"/><path d="M9 9.5v5M15 9.5v5"/></svg></span><span class="zm-label">実寸</span><span class="zm-meta num">100%</span><svg class="zm-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg></button>
        </div>
        <div class="zm-divider"></div>
        <div class="zm-grid">
          <button type="button" class="zm-chip num" data-zpct="50">50%</button>
          <button type="button" class="zm-chip num" data-zpct="100">100%</button>
          <button type="button" class="zm-chip num" data-zpct="150">150%</button>
          <button type="button" class="zm-chip num" data-zpct="200">200%</button>
          <button type="button" class="zm-chip num" data-zpct="300">300%</button>
        </div>
      </div>
    </div>`;

  // 開き方向に合わせてタップゾーンを配置する
  layoutTapZones(root, dir);
  const goPrev = (e) => step(R, -1, e);
  const goNext = (e) => step(R, +1, e);
  // ページをめくったら操作 UI は即座に引っ込める（読み始めを待たせない。Neon r5 指摘）。
  // ただし没入「表示したまま」設定の時は隠さない（D10: pokeHud と同じ条件で判定する）
  const turnAndHide = (fn) => (e) => { tryImmersiveFullscreen(R); fn(e); if (hudAutoHideEnabled() && !root.classList.contains("hud-hidden")) hideHud(R, root); };
  // タップは click を待たず pointerup で即応する（Kaneko 指摘 2026-12-04：中央タップの感度）。
  // 指が動いた場合（ドラッグ／カール操作）はタップとして扱わない。click はキーボード操作用に残し、
  // pointerup で処理済みのものは二重に発火させない。
  const uiOpen = () => {
    if (document.querySelector(".more-popover:not([hidden])")) return true;
    const bd = document.querySelector(".sheet-backdrop");
    // iPad 横向きのドック表示では backdrop が display:none のまま DOM に残る。
    // 実際に画面に出ている時だけ「UI表示中」と判定する（I4: ドック時はタップ送りを止めない）
    return !!bd && bd.getClientRects().length > 0;
  };
  const bindTap = (el, fn) => {
    let sx = 0, sy = 0, st = 0, handled = false;
    el.addEventListener("pointerdown", (e) => {
      // 主ポインタの左ボタン/タッチだけをタップ候補にする（ピンチや右クリックの誤爆防止）
      if (!e.isPrimary || e.button !== 0) { st = 0; return; }
      sx = e.clientX; sy = e.clientY; st = Date.now();
    });
    el.addEventListener("pointerup", (e) => {
      if (!e.isPrimary) { st = 0; return; }
      if (st && Math.hypot(e.clientX - sx, e.clientY - sy) < 14 && Date.now() - st < 600) {
        if (uiOpen()) { st = 0; return; } // 設定やシートが開いている間はページをめくらない
        // パン／ピンチ直後のタップは送りにしない。拡大中はタップゾーン自体を無効化する（パン優先）
        if (performance.now() < (R.suppressTapUntil || 0) || isZoomed(R)) { st = 0; return; }
        handled = true;
        fn(e);
        setTimeout(() => { handled = false; }, 350);
      }
      st = 0;
    });
    el.addEventListener("pointercancel", () => { st = 0; });
    el.addEventListener("click", (e) => { if (handled || uiOpen()) return; if (performance.now() < (R.suppressTapUntil || 0) || isZoomed(R)) return; fn(e); });
  };
  bindTap(root.querySelector(".tapzone.prev"), turnAndHide(goPrev));
  bindTap(root.querySelector(".tapzone.next"), turnAndHide(goNext));
  // 中央タップ: 没入中なら操作 UI を一時的に呼び出し、表示中なら即座に没入へ戻る（§38-補足2）。
  // ダブルタップ（ページ全体⇄ページ幅）と競合するため、単タップの確定だけを短時間保留する
  {
    const centerZone = root.querySelector(".tapzone.center");
    let sx = 0, sy = 0, st = 0, handled = false, pendingTimer = null;
    const toggleHud = () => {
      if (root.classList.contains("hud-hidden")) showHud(R, root);
      else hideHud(R, root);
    };
    centerZone.addEventListener("pointerdown", (e) => {
      if (!e.isPrimary || e.button !== 0) { st = 0; return; }
      sx = e.clientX; sy = e.clientY; st = Date.now();
    });
    centerZone.addEventListener("pointerup", (e) => {
      if (!e.isPrimary) { st = 0; return; }
      if (st && Math.hypot(e.clientX - sx, e.clientY - sy) < 14 && Date.now() - st < 600) {
        if (uiOpen()) { st = 0; return; }
        handled = true;
        setTimeout(() => { handled = false; }, 350);
        if (pendingTimer) {
          clearTimeout(pendingTimer); pendingTimer = null;
          toggleFitByDoubleTap(R);
        } else {
          pendingTimer = setTimeout(() => { pendingTimer = null; toggleHud(); }, 260);
        }
      }
      st = 0;
    });
    centerZone.addEventListener("pointercancel", () => { st = 0; });
    centerZone.addEventListener("click", () => { if (handled || uiOpen()) return; toggleHud(); });
  }
  // 操作 UI への接触は自動非表示のタイマーを仕切り直す
  root.querySelector(".reader-bar").addEventListener("pointerdown", () => pokeHud(R, root));
  root.querySelector(".reader-foot").addEventListener("pointerdown", () => pokeHud(R, root));
  const btnPrev = root.querySelector("[data-act=btn-prev]");
  const btnNext = root.querySelector("[data-act=btn-next]");
  // ページ送りはタップゾーン／スワイプ／カールに集約したため、下部に前へ/次へボタンは置かない。
  // （要素が残る場合のみ配線する）
  if (btnPrev && btnNext) {
    if (dir === "rtl") { btnPrev.setAttribute("aria-label", "次のページ"); btnNext.setAttribute("aria-label", "前のページ"); btnPrev.addEventListener("click", goNext); btnNext.addEventListener("click", goPrev); }
    else { btnPrev.addEventListener("click", goPrev); btnNext.addEventListener("click", goNext); }
  }

  root.querySelector("[data-act=close]").addEventListener("click", () => closeReader(R, hooks));
  root.querySelector("[data-act=whoami]").addEventListener("click", () => toast(`現在の読み手：${hooks.readerName || "未選択"}（切替は本棚のバッジから）`));
  root.querySelector("[data-act=reload]").addEventListener("click", () => reloadPdf(R));
  root.querySelector("[data-act=bookmark]").addEventListener("click", () => toggleBookmark(R));
  root.querySelector("[data-act=sheet]").addEventListener("click", () => openReaderSheet(R));
  // [data-act=display] はポップオーバー側が先にマッチするため、フッターの Aa は専用セレクタで拾う
  // （従来は Aa にリスナーが付いておらず押しても開かなかった。ポップオーバー側は下の popDisplay が担当）
  const footAa = root.querySelector(".foot-aa");
  if (footAa) footAa.addEventListener("click", () => openReaderSheet(R, "toc", "display"));
  const pop = root.querySelector(".more-popover");
  const moreBtn = root.querySelector("[data-act=more]");
  const closePop = () => { if (pop) pop.hidden = true; if (moreBtn) moreBtn.setAttribute("aria-expanded", "false"); };
  if (pop && moreBtn) {
    moreBtn.addEventListener("click", () => {
      const open = pop.hidden;
      pop.hidden = !open;
      moreBtn.setAttribute("aria-expanded", String(open));
      if (open) pokeHud(R, root);
    });
    pop.querySelectorAll(".more-item").forEach((it) => it.addEventListener("click", closePop));
    root.querySelector(".reader-stage").addEventListener("pointerdown", closePop);
  }
  const popDisplay = pop && pop.querySelector("[data-act=display]");
  if (popDisplay) popDisplay.addEventListener("click", () => openReaderSheet(R, "toc", "display"));
  ensureOutline(R); // 章見出しの自動紐付け用にアウトラインを先読みする（失敗しても打刻はできる）
  // 読了は案A（§38）: 上部バーに常設せず、巻末到達時のみ finish-cta に出す
  root.querySelector(".finish-cta").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-finish]");
    if (!btn || btn.disabled) return;
    if (btn.dataset.finish === "dismiss") {
      // 閉じたらこのセッションでは再表示しない。消え方は 15 Toast 型の静かなフェード
      R.finishCtaDismissed = true;
      const cta = root.querySelector(".finish-cta");
      cta.classList.add("fc-out");
      setTimeout(() => updateFinishCta(R, root), 300);
      return;
    }
    btn.disabled = true;
    try {
      if (R.isFinished) { await api.unfinish(R.fileId); R.isFinished = false; }
      else { await api.finish(R.fileId); R.isFinished = true; }
      hooks.setSync("synced");
      updateFinishCta(R, root);
    } catch (_) { hooks.setSync("failed"); btn.disabled = false; }
  });
  // タップ範囲のプリセット（端末ローカル）をステージへ反映する
  applyTapZonePreset(root);
  // ジェスチャー一元管理（ドラッグカール／パン／ピンチ／ダブルタップ。pointerId を照合する）
  bindGestures(R, root);
  root.querySelector("[data-act=pageinput]").addEventListener("click", () => openPageInput(R));

  // ズーム操作（統合下部バー）: フィット切替／−／＋／%メニュー
  const fitToggleBtn = root.querySelector("[data-act=fit-toggle]");
  if (fitToggleBtn) fitToggleBtn.addEventListener("click", () => {
    const mode = R.zoomPlan ? R.zoomPlan.mode : effectiveZoomMode(R.zoom, window.innerWidth > window.innerHeight);
    applyZoomIntent(R, { mode: mode === "fit-width" ? "fit-page" : "fit-width", scale: null });
  });
  const zoomOutBtn = root.querySelector("[data-act=zoom-out]");
  if (zoomOutBtn) zoomOutBtn.addEventListener("click", () => zoomStep(R, -1));
  const zoomInBtn = root.querySelector("[data-act=zoom-in]");
  if (zoomInBtn) zoomInBtn.addEventListener("click", () => zoomStep(R, +1));
  const zoomPctBtn = root.querySelector("[data-act=zoom-menu]");
  if (zoomPctBtn) zoomPctBtn.addEventListener("click", () => toggleZoomMenu(R, root));
  root.querySelectorAll("[data-zfit]").forEach((b) => b.addEventListener("click", () => {
    applyZoomIntent(R, { mode: b.dataset.zfit, scale: null });
  }));
  root.querySelectorAll("[data-zpct]").forEach((b) => b.addEventListener("click", () => {
    const plan = R.zoomPlan;
    applyZoomIntent(R, { mode: "manual", scale: clampManualScale(scaleOfPct(Number(b.dataset.zpct)), plan ? plan.budgetMax : undefined) }, { keepCenter: true });
  }));
  const zoomScrim = root.querySelector(".zoom-scrim");
  if (zoomScrim) zoomScrim.addEventListener("click", () => closeZoomMenu(R));
  // バーの向き別配置（横=1段ツインカプセル常駐／縦=2段ドック）
  layoutFootBar(R, root);

  // スクラブバー（開き方向で座標を反転する）
  const input = root.querySelector(".scrub-input");
  const live = root.querySelector(".scrub-live");
  const preview = root.querySelector(".scrub-preview");
  input.max = String(Math.max(0, R.ctx.V.length - 1));
  input.addEventListener("input", () => {
    if (R.hudTimer) { clearTimeout(R.hudTimer); R.hudTimer = null; } // スクラブ中は消さない
    const phys = physAtSliderIndex(R, Number(input.value));
    if (phys == null) return;
    const d = pages.pageDisplay(R.book, phys, R.ctx.V, R.ctx.S);
    live.hidden = false;
    live.textContent = d.text;
    const ratio = R.ctx.V.length > 1 ? Number(input.value) / (R.ctx.V.length - 1) : 0;
    live.style.left = `clamp(28px, ${ratio * 100}%, calc(100% - 28px))`;
    showScrubPreview(R, preview, phys, ratio);
  });
  const hideScrubFloats = () => { live.hidden = true; if (preview) preview.hidden = true; };
  input.addEventListener("change", () => {
    hideScrubFloats();
    pokeHud(R, root); // スクラブが終わったら自動非表示を再開する
    const phys = physAtSliderIndex(R, Number(input.value));
    if (phys != null && phys !== R.current) goTo(R, phys, { explicit: true });
  });
  // スクラブの終了は全経路で共通化する: 吹き出しを消し、自動非表示タイマーを再開する。
  // 元の値に戻して離すと change が発火せず、pointerup/blur だけではタイマーが
  // 再開されないままバーが出続ける不具合があった（2026-12-09 修正）。
  // iOS で割り込み時に飛ぶ pointercancel でも同じ終了処理を行う。
  const endScrub = () => { hideScrubFloats(); pokeHud(R, root); };
  input.addEventListener("pointerup", endScrub);
  input.addEventListener("pointercancel", endScrub);
  input.addEventListener("blur", endScrub);

  renderTicks(R, root);
  updateDisplay(R, root);

  // キーボード操作（PC・開き方向連動。方向は切替に追従するよう毎回 R.book から読む: D4）
  R.onKey = (e) => {
    if (R.closed || /INPUT|TEXTAREA/.test(document.activeElement?.tagName || "")) return;
    if (e.key === "Escape") {
      const zm = root.querySelector(".zoom-menu");
      if (zm && !zm.hidden) { closeZoomMenu(R); return; }
    }
    // 拡大中は矢印キーをパンに使う（ページ送りはしない）
    if (isZoomed(R) && R.zoomPlan && R.pan) {
      const stepPx = 90;
      let dx = 0, dy = 0;
      if (e.key === "ArrowLeft") dx = stepPx;
      else if (e.key === "ArrowRight") dx = -stepPx;
      else if (e.key === "ArrowUp") dy = stepPx;
      else if (e.key === "ArrowDown") dy = -stepPx;
      if (dx || dy) {
        R.pan = clampPan(R.zoomPlan.vp, { w: R.zoomPlan.contentW, h: R.zoomPlan.contentH }, R.pan.x + dx, R.pan.y + dy);
        applySurfaceTransform(R);
        return;
      }
    }
    const d = R.book.direction || "ltr";
    const hideAfter = () => { if (hudAutoHideEnabled() && !root.classList.contains("hud-hidden")) hideHud(R, root); };
    if (e.key === "ArrowLeft") { (d === "rtl" ? goNext : goPrev)(); hideAfter(); }
    else if (e.key === "ArrowRight") { (d === "rtl" ? goPrev : goNext)(); hideAfter(); }
  };
  document.addEventListener("keydown", R.onKey);

  // 回転・リサイズで再描画
  const stage = root.querySelector(".reader-stage");
  let resizeTimer = null;
  R.resizeObs = new ResizeObserver(() => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (!R.closed && R.pdf) {
        layoutFootBar(R, root);
        if (R.scrollMode) buildScrollPages(R, root);
        else { preserveCenter(R); renderPage(R, { keepPan: true }); }
      }
    }, 200);
  });
  R.resizeObs.observe(stage);

  // 離脱時フラッシュ（pagehide は補完。主経路は直列化された通常保存）
  R.onPageHide = () => pageHideFlush(R);
  window.addEventListener("pagehide", R.onPageHide);
  // 復帰時同期: サーバーの revision が新しく page が違えばピルを出す
  R.onVis = async () => {
    if (document.visibilityState !== "visible" || R.closed || R.conflict) return;
    try {
      const latest = await api.openBook(R.fileId);
      const p = latest.my_progress;
      if (p && p.revision > R.revision && p.page !== R.current) {
        showConflictPill(R, { page: p.page, through_page: p.through_page, revision: p.revision, device_label: p.device_label, updated_at: p.last_read_at }, true);
      }
    } catch (_) { /* 静かに失敗 */ }
  };
  document.addEventListener("visibilitychange", R.onVis);
  // 他タブでの読み手切替リスナーは openReader の冒頭で登録済み（読込中の切替を逃さないため）

  if (readMode() === "scroll") enterScrollMode(R, root);
  // 没入モード: 開いた直後は操作 UI を見せ、無操作が続いたら自動で紙面だけにする
  pokeHud(R, root);
}

/* ---------- 没入モード（§38-補足2） ----------
   読書中はアプリ内 UI（上部バー／スクラブバー）を全て消し、紙面だけを表示する。
   UI は中央タップで一時的に呼び出し、操作が終われば自動で消える。
   §38-補足の原則（読書に関係ない機能を常駐させない）の実装形。
   Fullscreen API が使える環境では併用を試みるが、iPhone のブラウザでは使えないため
   「アプリ内 UI の全消去」が本線（PWA standalone ではブラウザ側の枠も無い）。 */
const HUD_AUTOHIDE_MS = 4500;
function hudAutoHideEnabled() {
  try { return localStorage.getItem("bookshelf.hudAutoHide") !== "off"; } catch (_) { return true; }
}
function showHud(R, root) {
  root.classList.remove("hud-hidden");
  pokeHud(R, root);
}
function hideHud(R, root, viaAuto = false) {
  if (R.hudTimer) { clearTimeout(R.hudTimer); R.hudTimer = null; }
  // 消え方を使い分ける: 自動消去は静かに霧散（opacity のみ）、明示操作は短く応答する（CSS 側で切替）
  root.dataset.hudAnim = viaAuto ? "auto" : "tap";
  root.classList.add("hud-hidden");
}
function pokeHud(R, root) {
  if (R.hudTimer) clearTimeout(R.hudTimer);
  R.hudTimer = null;
  if (R.closed || !hudAutoHideEnabled()) return;
  R.hudTimer = setTimeout(() => {
    R.hudTimer = null;
    if (R.closed) return;
    // メニュー（シート）表示中・スクラブのプレビュー表示中・ズームメニュー表示中は消さず、間隔を置いて再確認する
    const sheetOpen = (document.getElementById("sheetRoot")?.childElementCount || 0) > 0;
    const pv = root.querySelector(".scrub-preview");
    const scrubbing = !!pv && !pv.hidden;
    const zm = root.querySelector(".zoom-menu");
    const zoomMenuOpen = !!zm && !zm.hidden;
    if (sheetOpen || scrubbing || zoomMenuOpen) { pokeHud(R, root); return; }
    hideHud(R, root, true);
  }, HUD_AUTOHIDE_MS);
}
function tryImmersiveFullscreen(R) {
  if (R.fsTried) return;
  R.fsTried = true;
  if (document.fullscreenElement) return; // 既に全画面（向き固定など）なら何もしない
  try {
    const p = document.documentElement.requestFullscreen && document.documentElement.requestFullscreen({ navigationUI: "hide" });
    if (p && typeof p.then === "function") p.then(() => {
      R.fsOwned = !!document.fullscreenElement;
      // 要求の解決前に本を閉じていた場合は、自分で入った全画面をその場で戻す（所有権の取り残し防止）
      if (R.closed && R.fsOwned) { try { Promise.resolve(document.exitFullscreen()).catch(() => {}); } catch (_) {} }
    }).catch(() => {});
  } catch (_) { /* 使えない環境では UI 全消去のみで没入する */ }
}

function prevPageOf(R) {
  return R.prevPage ?? null;
}

/* ---------- しおり打刻（冪等 PUT / 解除 DELETE、設計 §4・§9） ---------- */
async function ensureOutline(R) {
  if (R.outline !== undefined) return R.outline;
  R.outline = null;
  try {
    const outline = await R.pdf.getOutline();
    if (!outline || !outline.length) return null;
    const flat = [];
    const walk = async (items, depth) => {
      for (const it of items) {
        let page = null;
        try {
          const dest = typeof it.dest === "string" ? await R.pdf.getDestination(it.dest) : it.dest;
          if (dest && dest[0]) page = (await R.pdf.getPageIndex(dest[0])) + 1; // 物理ページ（アウトラインも物理）
        } catch (_) { /* 宛先が解決できない見出しは飛ばす */ }
        if (page != null && it.title) flat.push({ title: it.title, page, depth: Math.min(depth, 2) });
        if (it.items && it.items.length) await walk(it.items, depth + 1);
      }
    };
    await walk(outline, 0);
    flat.sort((a, b) => a.page - b.page);
    R.outline = flat;
    return flat;
  } catch (_) { return null; }
}

function chapterTitleAt(R) {
  if (!R.outline) return null;
  let title = null;
  for (const ch of R.outline) { if (ch.page <= R.current) title = ch.title; else break; }
  return title;
}

function updateBookmarkButton(R, root) {
  const btn = root.querySelector("[data-act=bookmark]");
  if (!btn) return;
  const on = R.bookmarks.some((bm) => bm.page === R.current);
  btn.setAttribute("aria-pressed", on ? "true" : "false");
  btn.setAttribute("aria-label", on ? "このページのしおりを外す" : "このページにしおりを打つ");
}

async function toggleBookmark(R) {
  const root = document.getElementById("reader");
  const btn = root.querySelector("[data-act=bookmark]");
  if (!btn || btn.disabled) return;
  const existing = R.bookmarks.find((bm) => bm.page === R.current);
  btn.disabled = true;
  try {
    if (existing) {
      await api.removeBookmark(R.fileId, R.current);
      R.bookmarks = R.bookmarks.filter((bm) => bm.page !== R.current);
      toast("しおりを外しました");
    } else {
      await ensureOutline(R);
      const chapter = chapterTitleAt(R);
      const payload = { page: R.current, content_version: R.contentVersion };
      if (chapter) payload.chapter_title = chapter;
      const res = await api.addBookmark(R.fileId, payload);
      R.bookmarks = [...R.bookmarks.filter((bm) => bm.page !== R.current), {
        bookmark_id: (res && res.bookmark_id) || null,
        page: R.current,
        chapter_title: (res && res.chapter_title) ?? chapter ?? null,
        memo: (res && res.memo) ?? null,
        created_at: (res && res.created_at) ?? Math.floor(Date.now() / 1000),
      }];
      toast("しおりを打ちました");
    }
    renderTicks(R, root);
    updateBookmarkButton(R, root);
  } catch (err) {
    if (err instanceof ApiError && err.code === "VERSION_CHANGED") {
      toast("内容が更新されています。棚に戻って開き直してください");
    } else {
      toast("しおりの保存に失敗しました");
    }
  } finally {
    btn.disabled = false;
  }
}

/* スライダー座標 ⇔ 物理ページ（RTL では反転） */
function sliderIndexOf(R, phys) {
  const { V } = R.ctx;
  const pos = pages.posInV(pages.resolveDisplayPage(phys, V), V);
  if (pos == null) return 0;
  return (R.book.direction || "ltr") === "rtl" ? V.length - pos : pos - 1;
}
function physAtSliderIndex(R, idx) {
  const { V } = R.ctx;
  if (idx < 0 || idx >= V.length) return null;
  return (R.book.direction || "ltr") === "rtl" ? V[V.length - 1 - idx] : V[idx];
}

function renderTicks(R, root) {
  const ticks = root.querySelector(".ticks");
  if (!ticks) return;
  const { V } = R.ctx;
  const pos = (phys) => (V.length > 1 ? (sliderIndexOf(R, phys) / (V.length - 1)) * 100 : 0).toFixed(2) + "%";
  let html = "";
  html += `<span class="tick start" style="left:${pos(R.ctx.S)}" title="本文開始"></span>`;
  for (const bm of R.bookmarks) html += `<span class="tick bm" style="left:${pos(bm.page)}" title="しおり"></span>`;
  if (R.openedPos != null) html += `<span class="tick prev" style="left:${pos(R.openedPos)}" title="前回閉じた位置"></span>`;
  ticks.innerHTML = html;
}

async function reloadPdf(R) {
  try {
    const pdfjsLib = await loadPdfjs();
    const task = (R.offline && R.objectUrl)
      ? pdfjsLib.getDocument({ url: R.objectUrl, ...pdfjsFontParams() })
      : (() => { const src = api.fileSource(R.fileId, R.contentVersion); return pdfjsLib.getDocument({ url: src.url, httpHeaders: src.httpHeaders, disableStream: true, disableAutoFetch: true, rangeChunkSize: 262144, ...pdfjsFontParams() }); })();
    const old = R.pdf;
    const oldTask = R.pdfTask;
    if (typeof task === "object" && task) {
      task.onProgress = ({ loaded, total }) => {
        if (total > 0) setLoad(R, 12 + 76 * Math.min(1, loaded / total), "本を読み込んでいます");
        else setLoadUnknown(R);
      };
    }
    R.pdfTask = task;
    R.pdf = await task.promise;
    setLoad(R, 92, "ページを広げています");
    destroyPdfDoc(oldTask, old);
    await renderPage(R);
    toast("再読み込みしました");
  } catch (_) { toast("再読み込みに失敗しました"); }
}

/* 紙面の隅の色を拾い、ステージの余白へ薄く反映する（余白を紙色で埋める作法の適応。
   暗いテーマでは眩しさを避けて薄く、紙テーマでは強めに混ぜる。混ぜ率は CSS 側） */
function samplePaperColor(canvas, stage) {
  try {
    const w = canvas.width, h = canvas.height;
    if (!w || !h || w < 16 || h < 16) return;
    const ctx = canvas.getContext("2d");
    const pts = [[2, 2], [w - 10, 2], [2, h - 10], [w - 10, h - 10]];
    let r = 0, g = 0, b = 0, n = 0;
    for (const [x, y] of pts) {
      const d = ctx.getImageData(x, y, 8, 8).data;
      for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; }
    }
    if (n) {
      let pr = r / n, pg = g / n, pb = b / n;
      // 夜間モードでは余白側も暗く抑え、紙面だけが浮いて光る破綻を防ぐ（Neon r4 5-5）
      if (canvas.closest(".reader")?.dataset.paper === "night") { pr *= 0.55; pg *= 0.55; pb *= 0.55; }
      stage.style.setProperty("--page-paper", `rgb(${Math.round(pr)},${Math.round(pg)},${Math.round(pb)})`);
    }
  } catch (_) { /* 読めない時はテーマ既定のまま */ }
}

/* ---------- Slot 描画（ラウンド5：見開き本実装） ----------
   現在位置は常に物理ページ（R.current = Slot の若い方）で維持し、Slot は都度引き直す。
   見開きの配置規則（design-v3 §6-5）: 高さ基準で揃え、ノド側へ密着（隙間0、中央に極細のノド陰影）。 */
function stageDims(R) {
  const stage = document.querySelector(".reader-stage");
  let w = stage?.clientWidth || 393, h = stage?.clientHeight || 600;
  // 「表示したまま」（没入オフ）の時は、バーに紙面の天地が被らないよう内側に収める（Neon r5 指摘）。
  // 自動で隠す時は従来どおり紙面は全面・バーは重ね表示（§35-4）。
  if (!hudAutoHideEnabled()) {
    const bar = document.querySelector(".reader-bar")?.offsetHeight || 0;
    const foot = document.querySelector(".reader-foot")?.offsetHeight || 0;
    h = Math.max(240, h - bar - foot);
  }
  return { w, h };
}

/* 見開きは手動指定どおり（自動判定は廃止、Kaneko 指示 2026-12-04）。
   見開き指定なら画面の向き・大きさに関係なく2ページ並べる */
function effectiveMode(R) {
  return spreadPref(R.fileId) === "spread" ? "spread" : "single";
}

function rebuildSlots(R) {
  const mode = effectiveMode(R);
  R.mode = mode;
  R.slots = pages.buildSlots(R.ctx.V, {
    mode, coverStandalone: true,
    shift: R.book.spread_shift || 0, aspects: R.aspects,
  });
  R.slotIdx = pages.slotIndexOf(R.slots, R.current, R.ctx.V);
  R.slotsDirty = false;
  // Slot 構成が変わったら計画キャッシュの対応がずれるため破棄する
  const sig = mode + "|" + R.slots.length + "|" + (R.slots[0]?.page ?? 0);
  if (R.slotPlanSig !== sig) { R.slotPlanSig = sig; if (R.slotPlans) R.slotPlans.clear(); }
  return mode;
}

function currentSlot(R) {
  if (R.slotsDirty || !R.slots.length) rebuildSlots(R);
  return R.slots[R.slotIdx] || null;
}

function cellDims(R) {
  const { w, h } = stageDims(R);
  return R.mode === "spread" ? { w: Math.floor(w / 2), h } : { w, h };
}

function trimSetting() {
  try { return localStorage.getItem("bookshelf.trim") || "weak"; } catch (_) { return "weak"; }
}
function spreadPref(fileId) {
  // 自動判定は廃止（Kaneko 指示 2026-12-04: 見開きにするかは自分で決める）。
  // 旧 "auto" の保存値は単ページとして扱う。
  try { return localStorage.getItem("bookshelf.spread." + fileId) === "spread" ? "spread" : "single"; } catch (_) { return "single"; }
}

/* 描画解像度の上限: 見開きは各ページが小さい分だけ上限を上げて粗さを消す（ラウンド8） */
function renderCap(R) {
  const dpr = window.devicePixelRatio || 1;
  if (R.scrollMode) return Math.min(dpr, 2);
  return R.mode === "spread" ? Math.min(dpr, 3) : Math.min(dpr, 2);
}

/* トリミング範囲は倍率計算より先に確定させる（Codex の罠: 現行 renderPageCanvas は
   ステージ全体フィット→トリミングの順で、トリミング後領域が指定寸法にフィットしなかった）。
   検出は小さなプローブ描画で行い、ページごとにメモ化する（ラウンド8: サイズ差・精細化不一致の解消） */
async function ensureFrac(R, phys) {
  const trim = trimSetting();
  if (trim === "off") return null;
  const mk = phys + "|" + trim;
  if (R.fracMemo.has(mk)) return R.fracMemo.get(mk);
  let f = null;
  try {
    const probe = await renderPageCanvas(R, phys, { widthCss: 200, plain: true });
    if (probe) f = detectFrac(probe, trim);
  } catch (_) { /* 検出できないページは切らない */ }
  R.fracMemo.set(mk, f);
  return f;
}

/* 見開きペア共有の切り取り範囲（和集合）: 両ページを同じ箱で切り、寸法と天地を一致させる */
async function pairFracFor(R, pages2) {
  if (trimSetting() === "off" || !pages2 || pages2.length !== 2) return null;
  const a = await ensureFrac(R, pages2[0]);
  const b = await ensureFrac(R, pages2[1]);
  if (a && b) return { l: Math.min(a.l, b.l), t: Math.min(a.t, b.t), r: Math.min(a.r, b.r), b: Math.min(a.b, b.b) };
  return a || b || null;
}

/* ページの素寸法（scale:1。回転反映済み）をメモ化して返す */
async function pageBaseDims(R, phys) {
  if (R.pageDims && R.pageDims.has(phys)) return R.pageDims.get(phys);
  const page = await R.pdf.getPage(phys);
  const vp = page.getViewport({ scale: 1 });
  const d = { w: vp.width, h: vp.height };
  if (!R.pageDims) R.pageDims = new Map();
  R.pageDims.set(phys, d);
  const aspect = d.w / d.h;
  if (R.aspects.get(phys) !== aspect) { R.aspects.set(phys, aspect); R.slotsDirty = true; }
  return d;
}

/* ズームのビューポート（フィット計算とパンの基準矩形）。
   バーが重なる通常時はステージ全面、没入オフ（常時表示）ではバーの内側、
   横画面の常駐モードでは下部バーの分だけ下を空ける。 */
function zoomViewport(R) {
  const root = document.getElementById("reader");
  const stage = root.querySelector(".reader-stage");
  const sw = stage?.clientWidth || window.innerWidth || 393;
  const sh = stage?.clientHeight || window.innerHeight || 600;
  let top = 0, bottom = 0;
  if (!hudAutoHideEnabled()) {
    top = root.querySelector(".reader-bar")?.offsetHeight || 0;
    bottom = root.querySelector(".reader-foot")?.offsetHeight || 0;
  } else if (root.classList.contains("bar-resident")) {
    bottom = (root.querySelector(".reader-foot")?.offsetHeight || 46) + 20;
  }
  return { x: 0, y: top, w: sw, h: Math.max(200, sh - top - bottom) };
}

/* Slot に対するズーム計画: トリミング後領域→フィット倍率 S→出力密度 D を一括で決める。
   見開きはペアを1つの表示面として扱い（ページ幅は結合幅基準）、D はペアで揃える。 */
async function computeZoomPlan(R, slot) {
  const vp = zoomViewport(R);
  const pairFrac = slot.pages.length === 2 ? await pairFracFor(R, slot.pages) : null;
  const pages = [];
  for (const phys of slot.pages) {
    const base = await pageBaseDims(R, phys);
    const frac = slot.pages.length === 2 ? pairFrac : await ensureFrac(R, phys);
    const rw = base.w * (frac ? 1 - frac.l - frac.r : 1);
    const rh = base.h * (frac ? 1 - frac.t - frac.b : 1);
    pages.push({ phys, base, frac, rw, rh, fullW: 0, fullH: 0 });
  }
  const regionW0 = pages.reduce((s, p) => s + p.rw, 0);
  const regionH0 = Math.max(...pages.map((p) => p.rh));
  const mode = effectiveZoomMode(R.zoom, vp.w > vp.h);
  let S;
  if (mode === "manual") S = R.zoom.scale ?? fitScale("fit-page", { w: regionW0, h: regionH0 }, vp);
  else S = fitScale(mode, { w: regionW0, h: regionH0 }, vp);
  const budgetMax = maxScaleForPages(pages.map((p) => p.base));
  let atMax = false;
  if (S > budgetMax) { S = budgetMax; atMax = true; }
  let D = renderCap(R);
  for (const p of pages) D = Math.min(D, outputDensity(S, p.base, renderCap(R)));
  for (const p of pages) {
    p.fullW = Math.max(1, Math.floor(p.base.w * S * D));
    p.fullH = Math.max(1, Math.floor(p.base.h * S * D));
  }
  const plan = {
    S, D, mode, vp, pages, regionW0, regionH0,
    contentW: regionW0 * S, contentH: regionH0 * S, budgetMax, atMax,
  };
  // Slot 位置に対する計画を覚える（キャッシュ破棄時に隣接 Slot を守るため）
  const ix = R.slots ? R.slots.indexOf(slot) : -1;
  if (ix >= 0) {
    if (!R.slotPlans) R.slotPlans = new Map();
    R.slotPlans.set(ix, plan);
  }
  return plan;
}

function planKey(R, plan, pp) {
  return zoomCacheKey(pp.phys, plan, { w: pp.fullW, h: pp.fullH }, trimSetting(), fracSignature(pp.frac));
}

/* 描画済みページ canvas のキャッシュ（ピクセル予算＋枚数で管理。§6-4）。
   キーには倍率と出力寸法を含める（別倍率の画像を誤用しない。Codex の罠） */
function cacheGet(R, phys, plan) {
  if (!plan) return null;
  const pp = plan.pages.find((p) => p.phys === phys);
  if (!pp) return null;
  return R.pageCache.get(planKey(R, plan, pp)) || null;
}
function cachePut(R, phys, canvas, plan) {
  if (!plan) return;
  const pp = plan.pages.find((p) => p.phys === phys);
  if (!pp) return;
  const key = planKey(R, plan, pp);
  R.pageCache.set(key, canvas);
  let pixels = 0;
  for (const c of R.pageCache.values()) pixels += c.width * c.height;
  const keep = new Set();
  for (const pl of [plan, R.zoomPlan]) {
    if (pl) for (const p of pl.pages) keep.add(planKey(R, pl, p));
  }
  // 隣接 Slot（前後1つ）の計画も守る: ページ幅フィットの大判 canvas は予算が
  // 厳しく、遠方 Slot の投入で「次のページ」が破棄されると送りが毎回再描画になる
  if (R.slotPlans) {
    for (const ix of [R.slotIdx - 1, R.slotIdx, R.slotIdx + 1]) {
      const pl = R.slotPlans.get(ix);
      if (pl) for (const p of pl.pages) keep.add(planKey(R, pl, p));
    }
  }
  for (const [k, c] of R.pageCache) {
    if (R.pageCache.size <= 10 && pixels <= 26_000_000) break;
    if (keep.has(k)) continue;
    if (c._inUse) continue; // 送りアニメーションが使用中（ゼロ化すると drawImage が例外になり送りが壊れる）
    R.pageCache.delete(k);
    pixels -= c.width * c.height;
    try { c.width = 0; } catch (_) {} // 明示破棄（§6-4）
  }
}

async function renderPage(R, opts = {}) { return renderSlot(R, opts); }

/* ページの読み始め位置（パン初期値）: 横は開き方向の開始側、縦は上端。
   内容がビューポートより小さい軸は clampPan が中央寄せにする */
function startPan(R, plan) {
  const vp = plan.vp;
  let tx = vp.x;
  if ((R.book.direction || "ltr") === "rtl") tx = vp.x + vp.w - plan.contentW;
  return clampPan(vp, { w: plan.contentW, h: plan.contentH }, tx, vp.y);
}

function applySurfaceTransform(R) {
  const s = R.surface;
  if (!s || !R.pan) return;
  s.style.transformOrigin = "0 0";
  s.style.transform = `translate(${R.pan.x}px, ${R.pan.y}px)`;
}

/* 拡大状態かどうか。手動倍率（ピンチ／−＋／プリセットで利用者が選んだ倍率）で
   内容がビューポートをはみ出す時だけを「拡大中」とする。拡大中はカールと
   タップゾーンを止めてパンを優先し、ページ移動はバーの操作に寄せる（Codex 仕様）。
   フィット（ページ幅／ページ全体）は通常倍率として扱う: 横画面のページ幅は
   構造的に縦へはみ出すが、そこでもタップ送りとカールが生きていないと
   横画面の通常読書が成立しない（I4 の実挙動とも整合させる） */
function isZoomed(R) {
  const p = R.zoomPlan;
  if (!p || R.scrollMode) return false;
  if (p.mode !== "manual") return false;
  return p.contentW > p.vp.w + 1 || p.contentH > p.vp.h + 1;
}

/* 現在の中心にある PDF 点を保ったまま再描画させるための焦点指定 */
function preserveCenter(R) {
  const plan = R.zoomPlan;
  if (!plan || !R.pan) return;
  const cx = plan.vp.x + plan.vp.w / 2, cy = plan.vp.y + plan.vp.h / 2;
  R.pendingFocal = { x: (cx - R.pan.x) / plan.S, y: (cy - R.pan.y) / plan.S, atX: cx, atY: cy };
}

async function renderSlot(R, opts = {}) {
  if (R.scrollMode) return; // 縦スクロール中はスロット描画をしない
  const root = document.getElementById("reader");
  const stage = root.querySelector(".reader-stage");
  const wrap = root.querySelector(".slot-wrap");
  if (!wrap || !R.pdf) return;
  stage.querySelectorAll(".page-error").forEach((e) => e.remove());
  if (R.renderTask) { try { R.renderTask.cancel(); } catch (_) {} R.renderTask = null; }
  const seq = ++R.renderSeq;
  rebuildSlots(R);
  const slot = R.slots[R.slotIdx];
  if (!slot) return;
  R.current = slot.page;
  // ズーム計画（トリミング確定→倍率→密度）。非同期の結果は世代で破棄する
  const plan = await computeZoomPlan(R, slot);
  if (seq !== R.renderSeq || R.closed) return;
  R.zoomPlan = plan;
  // パンの決定: 明示の上書き > 焦点保持 > 前回パンの維持 > 読み始め位置
  const content = { w: plan.contentW, h: plan.contentH };
  if (R.panOverride) { R.pan = clampPan(plan.vp, content, R.panOverride.x, R.panOverride.y); R.panOverride = null; }
  else if (R.pendingFocal) {
    const f = R.pendingFocal;
    R.pan = clampPan(plan.vp, content, f.atX - f.x * plan.S, f.atY - f.y * plan.S);
    R.pendingFocal = null;
  } else if (opts.keepPan && R.pan) R.pan = clampPan(plan.vp, content, R.pan.x, R.pan.y);
  else R.pan = startPan(R, plan);

  const dir = R.book.direction || "ltr";
  wrap.dataset.mode = R.mode;
  wrap.innerHTML = "";
  wrap.style.transform = "";
  // 表示面（surface）: 内容の CSS 寸法を持ち、パンとピンチの transform はここへ集約する
  const surface = document.createElement("div");
  surface.className = "zoom-surface";
  surface.style.width = plan.contentW + "px";
  surface.style.height = plan.contentH + "px";
  wrap.appendChild(surface);
  R.surface = surface;
  applySurfaceTransform(R);
  // 表示順: 左開きは若いページが左、右開きは若いページが右（物理ページ自体は反転しない）
  const displayPages = dir === "rtl" ? [...slot.pages].reverse() : [...slot.pages];
  let firstCanvas = null;
  for (const phys of displayPages) {
    const pp = plan.pages.find((p) => p.phys === phys);
    const cell = document.createElement("div");
    cell.className = "slot-page";
    cell.dataset.phys = String(phys);
    cell.style.width = (pp.rw * plan.S) + "px";
    cell.style.height = (pp.rh * plan.S) + "px";
    surface.appendChild(cell);
    let canvas = null;
    if (R.preCanvas && R.preCanvas.page === phys && slot.pages.length === 1) {
      canvas = R.preCanvas.canvas; R.preCanvas = null;
      cachePut(R, phys, canvas, plan);
    } else {
      canvas = cacheGet(R, phys, plan);
    }
    if (!canvas) {
      try {
        canvas = await renderPageCanvas(R, phys, { fitScale: plan.S, density: plan.D, frac: pp.frac });
      } catch (err) {
        if (seq !== R.renderSeq) return;
        R.lastError = err;
        const errBox = document.createElement("div");
        errBox.className = "page-error";
        errBox.innerHTML = `このページを表示できませんでした。<br><button type="button">再試行</button>`;
        errBox.querySelector("button").addEventListener("click", () => { errBox.remove(); renderSlot(R); });
        stage.appendChild(errBox);
        continue;
      }
      if (canvas) cachePut(R, phys, canvas, plan); // 精細化の再描画に割り込まれても成果を残す（先にキャッシュへ）
      if (seq !== R.renderSeq) return;
    }
    if (!canvas) continue;
    const shown = document.createElement("canvas");
    shown.width = canvas.width; shown.height = canvas.height;
    const dpr = canvas._cap || plan.D; // 描画時の密度と一致させる
    shown.style.width = Math.floor(canvas.width / dpr) + "px";
    shown.style.height = Math.floor(canvas.height / dpr) + "px";
    if (slot.pages.length === 1) shown.id = "pageCanvas";
    shown.getContext("2d").drawImage(canvas, 0, 0);
    cell.appendChild(shown);
    if (!firstCanvas) firstCanvas = shown;
  }
  // 背の陰影は表示面の中に置き、パンに追従させる（Neon r5 指摘 #1/#2 の実寸合わせも維持）
  if (R.mode === "spread" && slot.pages.length === 2) {
    const cells = surface.querySelectorAll(".slot-page");
    if (cells.length === 2) {
      const spine = document.createElement("div");
      spine.className = "slot-spine";
      spine.setAttribute("aria-hidden", "true");
      spine.style.left = ((cells[0].offsetLeft + cells[0].offsetWidth + cells[1].offsetLeft) / 2) + "px";
      spine.style.top = Math.min(cells[0].offsetTop, cells[1].offsetTop) + "px";
      spine.style.height = Math.max(cells[0].offsetHeight, cells[1].offsetHeight) + "px";
      surface.appendChild(spine);
    }
  }
  if (firstCanvas) samplePaperColor(firstCanvas, stage);
  updateDisplay(R, root);
  updateZoomUi(R, root);
  schedulePrefetch(R);
}

/* 先読みの常時化: 進み +3 Slot / 戻し -1 Slot をアイドル時に描画してキャッシュへ入れる。
   送り時の待ち時間をゼロに寄せるためのもの（ベンチマーク「当たり前の水準」）。
   ズーム時は各 Slot の計画（倍率・寸法）で描く（キーに倍率を含むため計画単位で揃える） */
function schedulePrefetch(R) {
  const token = ++R.prefetchToken;
  const run = async () => {
    if (R.closed || token !== R.prefetchToken) return;
    const idxs = [R.slotIdx + 1, R.slotIdx + 2, R.slotIdx + 3, R.slotIdx - 1];
    for (const ix of idxs) {
      if (R.closed || token !== R.prefetchToken) return;
      const slot = R.slots[ix];
      if (!slot) continue;
      const plan = await computeZoomPlan(R, slot);
      if (R.closed || token !== R.prefetchToken) return;
      for (const pp of plan.pages) {
        if (cacheGet(R, pp.phys, plan)) continue;
        try {
          const c = await renderPageCanvas(R, pp.phys, { fitScale: plan.S, density: plan.D, frac: pp.frac });
          if (R.closed || token !== R.prefetchToken) return;
          if (c) cachePut(R, pp.phys, c, plan);
        } catch (_) { /* 先読みの失敗は静かに諦める */ }
      }
    }
  };
  if (typeof requestIdleCallback === "function") requestIdleCallback(() => run(), { timeout: 1200 });
  else setTimeout(run, 350);
}

/* ---------- ズーム UI（ラウンド10: 統合下部バー／プリセットメニュー／倍率ピル） ---------- */
function loadZoomPref(fileId) {
  try { return parseZoomPref(localStorage.getItem(zoomStorageKey(fileId))); } catch (_) { return { mode: null, scale: null }; }
}
function saveZoomPref(R) {
  try { localStorage.setItem(zoomStorageKey(R.fileId), serializeZoomPref(R.zoom)); } catch (_) {}
}

/* バーの向き別配置: 横（600px以上）は1段ツインカプセル、
   縦は上段（ページ位置＋ズーム）／下段（グリッド＋スライダー＋Aa）の2段ドック。
   要素の実物をカプセル間で移動させる（リスナーは要素と一緒に移る）。
   bar-resident（hud-hidden でも下部バーを残し、描画領域もバーの内側に空ける）は
   「表示したまま」（自動非表示オフ）のときだけ付ける。自動で隠す設定では
   向き・見開き・端末を問わず上下バーとも隠す（2026-12-09 Kaneko 指摘
   「横画面で下のバーが消えない・見開きがもったいない」を受けて方針変更。
   旧仕様は横画面・iPad で下部バーを常駐させていた）。3AI推敲の統合判断は
   round12/hud-integration.md。 */
function layoutFootBar(R, root) {
  const wide = window.matchMedia("(min-width: 600px)").matches;
  root.classList.toggle("foot-wide", wide);
  root.classList.toggle("foot-narrow", !wide);
  root.classList.toggle("bar-resident", wide && !hudAutoHideEnabled());
  const nav = root.querySelector(".foot-nav");
  const zoomC = root.querySelector(".foot-zoom");
  const toprow = root.querySelector(".foot-toprow");
  const pageno = root.querySelector(".foot-pageno");
  const aa = root.querySelector(".foot-aa");
  const scrub = root.querySelector(".scrub");
  if (!nav || !zoomC || !toprow || !pageno || !aa) return;
  if (wide) {
    if (pageno.parentElement !== nav) nav.insertBefore(pageno, scrub);
    if (zoomC.parentElement !== root.querySelector(".reader-foot")) root.querySelector(".reader-foot").insertBefore(zoomC, root.querySelector(".zoom-menu"));
    if (aa.parentElement !== zoomC) zoomC.appendChild(aa);
  } else {
    // 縦は Neon モック準拠（ラウンド11 U-1）: 上段カプセル＝ズーム系＋Aa、
    // 下段カプセル＝グリッド＋ページバッジ＋スライダー（実効 214〜218px を狙う）
    if (pageno.parentElement !== nav) nav.insertBefore(pageno, scrub);
    if (zoomC.parentElement !== toprow) toprow.appendChild(zoomC);
    if (aa.parentElement !== zoomC) zoomC.appendChild(aa);
  }
}

function updateZoomUi(R, root) {
  root = root || document.getElementById("reader");
  const plan = R.zoomPlan;
  const pctBtn = root.querySelector(".zoom-pct");
  if (!pctBtn || !plan) return;
  const pct = Math.round(pctOfScale(plan.S));
  const label = pctBtn.querySelector(".zp-label");
  if (label) label.textContent = plan.mode === "manual" ? `${pct}%` : `${FIT_SHORT[plan.mode]} ${pct}%`;
  pctBtn.classList.toggle("is-zoomed", plan.mode === "manual");
  const fitBtn = root.querySelector(".fit-toggle");
  if (fitBtn) fitBtn.setAttribute("aria-pressed", String(plan.mode === "fit-width"));
  const maxPct = Math.min(MAX_PCT, Math.floor(pctOfScale(plan.budgetMax)));
  const outBtn = root.querySelector("[data-act=zoom-out]");
  const inBtn = root.querySelector("[data-act=zoom-in]");
  if (outBtn) outBtn.disabled = pct <= MIN_PCT;
  if (inBtn) inBtn.disabled = pct >= maxPct;
  // プリセットメニューの実効倍率と現在値ハイライト
  const region = { w: plan.regionW0, h: plan.regionH0 };
  const metaW = root.querySelector('[data-zmeta="fit-width"]');
  const metaP = root.querySelector('[data-zmeta="fit-page"]');
  if (metaW) metaW.textContent = `${Math.round(pctOfScale(fitScale("fit-width", region, plan.vp)))}%`;
  if (metaP) metaP.textContent = `${Math.round(pctOfScale(fitScale("fit-page", region, plan.vp)))}%`;
  root.querySelectorAll("[data-zfit]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.zfit === plan.mode)));
  root.querySelectorAll("[data-zpct]").forEach((b) => b.setAttribute("aria-pressed", String(plan.mode === "manual" && pct === Number(b.dataset.zpct))));
}

/* ズーム意図の適用: 状態を保存し、モードに応じて再描画する。
   フィット選択は読み始め位置へ戻し、手動倍率は中心（または指定焦点）を保つ */
function applyZoomIntent(R, next, opts = {}) {
  R.zoom = next;
  saveZoomPref(R);
  closeZoomMenu(R);
  if (R.scrollMode) {
    refreshScrollZoomPlan(R).then(() => {
      if (R.closed || !R.scrollMode) return;
      const root = document.getElementById("reader");
      buildScrollPages(R, root);
      updateZoomUi(R, root);
      showZoomPill(R);
    });
    return;
  }
  if (opts.focal) R.pendingFocal = opts.focal;
  else if (opts.keepCenter) preserveCenter(R);
  renderSlot(R, { keepPan: true });
  showZoomPill(R);
}

function zoomStep(R, dir) {
  const plan = R.zoomPlan;
  if (!plan) return;
  const next = zoomAfterStep(R.zoom, dir, { pct: pctOfScale(plan.S), budgetMax: plan.budgetMax });
  applyZoomIntent(R, next, { keepCenter: true });
}

function toggleFitByDoubleTap(R) {
  const plan = R.zoomPlan;
  if (!plan || R.scrollMode) return;
  applyZoomIntent(R, { mode: plan.mode === "fit-width" ? "fit-page" : "fit-width", scale: null });
}

function openZoomMenu(R, root) {
  const m = root.querySelector(".zoom-menu");
  if (!m) return;
  updateZoomUi(R, root);
  m.hidden = false;
  const s = root.querySelector(".zoom-scrim");
  if (s) s.hidden = false;
  const b = root.querySelector(".zoom-pct");
  if (b) b.setAttribute("aria-expanded", "true");
  pokeHud(R, root); // メニュー表示中はバーを消さない
}
function closeZoomMenu(R) {
  const root = document.getElementById("reader");
  if (!root) return;
  const m = root.querySelector(".zoom-menu");
  if (m) m.hidden = true;
  const s = root.querySelector(".zoom-scrim");
  if (s) s.hidden = true;
  const b = root.querySelector(".zoom-pct");
  if (b) b.setAttribute("aria-expanded", "false");
}
function toggleZoomMenu(R, root) {
  const m = root.querySelector(".zoom-menu");
  if (m && !m.hidden) closeZoomMenu(R);
  else openZoomMenu(R, root);
}

/* バーが見えない時だけ出す一時的な倍率ピル（上端中央。バーが見える時はバーの % が担う） */
function showZoomPill(R, holdMs = 1200, live = null) {
  const root = document.getElementById("reader");
  const pill = root?.querySelector(".zoom-pill");
  if (!pill) return;
  if (R.zoomPillTimer) { clearTimeout(R.zoomPillTimer); R.zoomPillTimer = null; }
  const plan = R.zoomPlan;
  if (!plan && !live) return;
  const barVisible = !root.classList.contains("hud-hidden") || root.classList.contains("bar-resident");
  if (barVisible) { pill.hidden = true; pill.classList.remove("is-visible"); return; }
  const pct = live ? live.pct : Math.round(pctOfScale(plan.S));
  const mode = live ? live.mode : plan.mode;
  pill.querySelector(".zpil-val").textContent = `${pct}%`;
  const modeEl = pill.querySelector(".zpil-mode");
  const sep = pill.querySelector(".zpil-sep");
  let modeText = "";
  if (mode && mode !== "manual") modeText = FIT_LABELS[mode];
  else if (!live && plan.atMax) modeText = "最大";
  modeEl.textContent = modeText;
  sep.hidden = !modeText;
  modeEl.hidden = !modeText;
  pill.hidden = false;
  pill.classList.add("is-visible");
  R.zoomPillTimer = setTimeout(() => {
    R.zoomPillTimer = null;
    pill.classList.remove("is-visible");
    pill.hidden = true;
  }, holdMs);
}

/* ピンチ中のライブ表示: バーの % をその場で更新し、バーが隠れている時だけピルも出す */
function zoomLiveLabel(R, S, mode) {
  const root = document.getElementById("reader");
  if (!root) return;
  const pct = Math.round(pctOfScale(S));
  const label = root.querySelector(".zp-label");
  if (label) label.textContent = mode === "manual" ? `${pct}%` : `${FIT_SHORT[mode]} ${pct}%`;
  showZoomPill(R, 1200, { pct, mode });
}

function updateDisplay(R, root) {
  const disp = root.querySelector(".page-display");
  if (!disp) return;
  const { V, S } = R.ctx;
  const slot = currentSlot(R);
  // 進捗表記は単一フォーマッタ（pages.formatReadingPosition）に統一する（ラウンド11 U-6）。
  // 分子・分母とも論理ページ。表紙・前付はその旨を表示する。
  const fmt = pages.formatReadingPosition(R.book, R.current, V, S,
    slot && slot.pages.length === 2 ? { through: slot.through } : {});
  // ページ位置は下部バーの1か所だけに出す（上部バーは書名のみ。読了率 % は倍率 % と
  // 紛らわしいためバーには出さない。ラウンド10 ズーム統合）。
  // 物理ページは利用者向け表示に出さない（内部概念）
  disp.innerHTML = fmt.kind === "page"
    ? `<span>${escapeHtml(fmt.main)}</span> <span class="page-count-total">/ ${fmt.denom}</span>`
    : `<span>${escapeHtml(fmt.main)}</span>`;
  disp.setAttribute("aria-label", `${fmt.text}、ページ番号で移動`);
  const input = root.querySelector(".scrub-input");
  if (input && document.activeElement !== input) {
    input.value = String(sliderIndexOf(R, R.current));
  }
  updateBookmarkButton(R, root);
  updateFinishCta(R, root);
}

/* 読了 CTA（案A・§38）: 巻末の Slot にいる時だけ出す。上部バーには常設しない。
   Kaneko FB（2026-12-08）: 最終ページに常駐し続けるのが邪魔。×で閉じたら
   その本のそのセッションでは再表示しない（再描画・ズーム・回転・ページの行き来でも）。
   没入（HUD 非表示）中はバーと一緒に隠れる（CSS 側 .reader.hud-hidden .finish-cta）。 */
function updateFinishCta(R, root) {
  const cta = root.querySelector(".finish-cta");
  if (!cta) return;
  const slot = currentSlot(R);
  const atEnd = !!slot && R.slotIdx >= R.slots.length - 1;
  if (!atEnd || R.finishCtaDismissed) { cta.hidden = true; cta.innerHTML = ""; cta.classList.remove("fc-out"); return; }
  cta.hidden = false;
  cta.innerHTML = (R.isFinished
    ? `<span class="fc-text">読了済みです</span><button type="button" class="fc-btn" data-finish="unfinish">読了を取消</button>`
    : `<span class="fc-text">最後のページです</span><button type="button" class="fc-btn primary" data-finish="finish">読了にする</button>`)
    + `<button type="button" class="fc-close" data-finish="dismiss" aria-label="閉じる">×</button>`;
}

function step(R, delta, e) {
  if (R.scrollMode) {
    if (effectiveMode(R) === "spread") {
      currentSlot(R);
      const t = R.slots[R.slotIdx + delta];
      if (t) scrollToPhys(R, t.page);
      return;
    }
    const idx = R.ctx.V.indexOf(R.current);
    const n = R.ctx.V[idx + delta];
    if (n != null) scrollToPhys(R, n);
    return;
  }
  if (performance.now() < (R.suppressStepUntil || 0)) return; // ドラッグ送りの直後の click を抑止
  if (R.turnAnim) R.turnAnim.finish(); // 進行中の送りを先に確定させ、確定後の現在位置から次を決める（Codex r4 #7）
  currentSlot(R);
  const nextIdx = R.slotIdx + delta;
  if (nextIdx < 0 || nextIdx >= R.slots.length) return;
  const target = R.slots[nextIdx];
  const mode = pageTurnMode();
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (mode === "none" || reduce || !R.pdf) { goToSlot(R, nextIdx, { explicit: true }); return; }
  // 連続タップの数え方: 2回目までは短縮した送り、3回目以降は即時切替に落とす（Neon r4-2 3-2）
  const nowMs = performance.now();
  if (R.lastTurnAt && nowMs - R.lastTurnAt < 450) R.rapidCount = (R.rapidCount || 0) + 1;
  else R.rapidCount = 0;
  R.lastTurnAt = nowMs;
  if (R.rapidCount >= 2) { goToSlot(R, nextIdx, { explicit: true }); return; }
  if (R.mode === "spread") {
    // 見開き: カール設定なら葉めくり、そうでなければスライド（ラウンド8）
    if (mode === "curl") { animateSpreadTurn(R, nextIdx, delta, R.rapidCount === 1); return; }
    animateSlotSlide(R, nextIdx, delta, R.rapidCount === 1);
    return;
  }
  let tap = null;
  const stage = document.querySelector(".reader-stage");
  if (e && stage && typeof e.clientX === "number") {
    const sr = stage.getBoundingClientRect();
    tap = { x: e.clientX - sr.left, y: e.clientY - sr.top, w: sr.width, h: sr.height };
  }
  const gen = R.turnGen || 0;
  animateTurn(R, target.page, delta, tap, mode, R.rapidCount === 1).then((ok) => {
    // 世代が進んでいたら新しい操作に任せる（古い操作の巻き戻し防止。Codex r4 #8）
    if (ok === false && (R.turnGen || 0) === gen + 1) goTo(R, target.page, { explicit: true });
  });
}

/* ---------- ページ送りの見え方（カール／スライド） ----------
   カールの幾何はラウンド1で検証済みの斜め折り（角の垂直二等分線で鏡像反転、
   スライス方式を使わないため段差が出ない）を移植したもの。
   タップ位置連動: 角はタップの上下、継続時間は端タップ=260ms／内側=440ms。 */
function pageTurnMode() {
  try { return localStorage.getItem("bookshelf.pageTurn") || "curl"; } catch (_) { return "curl"; }
}
function readerPaperMode() {
  try { return localStorage.getItem("bookshelf.readerPaper") || "plain"; } catch (_) { return "plain"; }
}

function readMode() {
  try { return localStorage.getItem("bookshelf.readMode") || "page"; } catch (_) { return "page"; }
}

/* ---------- 縦スクロール読み（ラウンド7 追加機能） ----------
   ページを縦に連ね、スクロールで読み進める。現在ページはスクロール位置から
   同期し、進捗保存・表示更新は横めくりと同じ経路（R.dirty → 通常保存）に乗せる。 */
/* 縦スクロール用のズーム計画: 現在ページ基準で計画を作り直し、
   「ページ幅フィット時の倍率」を 1.0 として保持する（行幅の拡縮率の基準） */
async function refreshScrollZoomPlan(R) {
  const slot = currentSlot(R);
  if (!slot || !R.pdf) return;
  const plan = await computeZoomPlan(R, slot);
  R.zoomPlan = plan;
  const base = await pageBaseDims(R, slot.page);
  const frac = await ensureFrac(R, slot.page);
  const rw = base.w * (frac ? 1 - frac.l - frac.r : 1);
  R.scrollFitWidthS = plan.vp.w / rw;
}

function enterScrollMode(R, root) {
  R.scrollMode = true;
  root.classList.add("mode-scroll");
  const view = root.querySelector(".scroll-view");
  if (view) view.hidden = false;
  refreshScrollZoomPlan(R).then(() => {
    if (R.closed || !R.scrollMode) return;
    buildScrollPages(R, root);
    updateZoomUi(R, root);
  });
}

function exitScrollMode(R, root) {
  R.scrollMode = false;
  root.classList.remove("mode-scroll");
  const view = root.querySelector(".scroll-view");
  if (view) { view.hidden = true; view.innerHTML = ""; }
  if (R.sched) { R.sched.gen++; clearTimeout(R.sched.settleTimer); R.sched.want = new Map(); }
  if (R.scrollObs) { R.scrollObs.disconnect(); R.scrollObs = null; }
  goTo(R, R.current, { explicit: true, force: true });
}

/* ---------- 縦スクロール描画スケジューラ（ラウンド14: 白ページ削減） ----------
   従来は IntersectionObserver の入域で各ホルダーが無制限・無優先に描画を始め、
   フリック時に通過ページの描画が着地ページを塞いで白い時間が伸びていた。
   ここでは描画要求を一元化する:
   - 2段描画: まず低密度プレビュー（SCROLL_PREVIEW_DENSITY）で白を消し、
     近傍のものから最終密度（renderCap = min(dpr,2)、確定値）へ精細化する。
   - 同時実行は 1（pdf.js ワーカーは直列。並行投入は順序を乱すだけ）。
   - 未開始ジョブはウィンドウ外に出たら破棄。実行中の描画は完走させる（スラッシング防止）。
   - 保持ウィンドウ（現在ページ基準・DOM順）: 前進時 [−4, +6]／後退時 [−6, +4]、
     合計最大 11 枚。ウィンドウ外の canvas は外すが、ホルダーの高さは
     minHeight（描画時に実アスペクトへ更新済み）で維持し、レイアウトを動かさない。
   - 高速スクロール中（|速度| > SCROLL_FAST_V）は精細化を止め、可視±3 のプレビューのみ。
     停止 200ms で速度 0 に戻し、着地ページから精細化を再開する。 */
const SCROLL_PREVIEW_DENSITY = 1.25;
const SCROLL_KEEP_BACK = 4, SCROLL_KEEP_FWD = 6;
const SCROLL_FAST_V = 1500; // px/s
/* ラウンド15: 取得温め（描画ウィンドウの外側のページのバイトと operator list を
   先にキャッシュへ載せる）。深さはホルダー数、転送量はアンカーからの累計で制限 */
const SCROLL_WARM_AHEAD = 4;
const SCROLL_WARM_BUDGET = 5 * 1000 * 1000;

function scrollMarkWaiting(R, holder) {
  holder.classList.add("waiting");
  const s = document.createElement("span");
  s.className = "scroll-wait-num";
  s.textContent = pages.labelOf(R.book, Number(holder.dataset.phys), R.ctx.V, R.ctx.S);
  holder.appendChild(s);
}

function scrollCurIdx(R, view) {
  const holders = R.schedHolders || [];
  if (!holders.length) return 0;
  const mid = view.scrollTop + view.clientHeight * 0.4;
  let idx = 0;
  for (let i = 0; i < holders.length; i++) { if (holders[i].offsetTop <= mid) idx = i; else break; }
  return idx;
}

function scrollEvict(R, holder) {
  holder.replaceChildren();
  delete holder.dataset.done;
  delete holder.dataset.level;
  scrollMarkWaiting(R, holder);
}

/* 保持ウィンドウ外の canvas を外す＋ハードキャップ 11 枚 */
function scrollSweep(R, cur) {
  const S = R.sched;
  if (!S) return;
  const holders = R.schedHolders || [];
  const fwd = S.dir >= 0;
  const lo = fwd ? cur - SCROLL_KEEP_BACK : cur - SCROLL_KEEP_FWD;
  const hi = fwd ? cur + SCROLL_KEEP_FWD : cur + SCROLL_KEEP_BACK;
  const withCanvas = [];
  for (const h of holders) {
    if (!h.querySelector("canvas.scroll-canvas")) continue;
    if (h._sidx < lo || h._sidx > hi) scrollEvict(R, h);
    else withCanvas.push(h);
  }
  if (withCanvas.length > 11) {
    withCanvas.sort((a, b) => Math.abs(b._sidx - cur) - Math.abs(a._sidx - cur));
    for (const h of withCanvas.slice(0, withCanvas.length - 11)) scrollEvict(R, h);
  }
}

/* 現在位置から「要る仕事」を組み直し、掃引とポンプを回す */
function scrollSchedKick(R) {
  const S = R.sched;
  if (!S || R.closed || !R.scrollMode || R.fetchFatal) return;
  const view = S.view;
  if (!view || !view.isConnected) return;
  const holders = R.schedHolders || [];
  const cur = scrollCurIdx(R, view);
  S.cur = cur;
  const fwd = S.dir >= 0;
  const pLo = fwd ? cur - SCROLL_KEEP_BACK : cur - SCROLL_KEEP_FWD;
  const pHi = fwd ? cur + SCROLL_KEEP_FWD : cur + SCROLL_KEEP_BACK;
  const rLo = fwd ? cur - 2 : cur - 5, rHi = fwd ? cur + 5 : cur + 2;
  const want = new Map();
  for (let i = Math.max(0, pLo); i <= Math.min(holders.length - 1, pHi); i++) {
    const h = holders[i];
    if (!h.dataset.busy && !h.querySelector("canvas.scroll-canvas")) want.set(h, "preview");
  }
  for (let i = Math.max(0, rLo); i <= Math.min(holders.length - 1, rHi); i++) {
    const h = holders[i];
    if (!h.dataset.busy && h.dataset.level === "preview" && !want.has(h)) want.set(h, "refine");
  }
  S.want = want;
  // 取得温め候補: 描画ウィンドウの外側・進行方向へ SCROLL_WARM_AHEAD ホルダー分。
  // 描画ジョブが空の時だけ pump が最低優先で流す（ラウンド15）
  const warmWant = new Set();
  {
    const wLo = fwd ? pHi + 1 : pLo - SCROLL_WARM_AHEAD;
    const wHi = fwd ? pHi + SCROLL_WARM_AHEAD : pLo - 1;
    for (let i = Math.max(0, wLo); i <= Math.min(holders.length - 1, wHi); i++) {
      const h = holders[i];
      if (!h.dataset.done && !h.dataset.busy) warmWant.add(h);
    }
  }
  S.warmWant = warmWant;
  scrollSweep(R, cur);
  scrollSchedPump(R);
}

function scrollSchedPump(R) {
  const S = R.sched;
  if (!S || R.fetchFatal || !S.want) return;
  const view = S.view;
  const fast = Math.abs(S.vel) > SCROLL_FAST_V && performance.now() - S.lastTs < 300;
  const vTop = view.scrollTop, vBot = vTop + view.clientHeight;
  // 同時実行は最大2。ただし2枠目はプレビュー専用で、精細化は常に単独実行
  // （取得待ちの重なりだけを作り、描画の競合は増やさない。ラウンド15）
  while (S.active < 2 && S.want.size) {
    let best = null, bestKind = null, bestScore = Infinity;
    for (const [h, kind] of S.want) {
      if (h.dataset.busy) continue;
      if (S.active >= 1 && kind !== "preview") continue;
      const top = h.offsetTop, bot = top + h.offsetHeight;
      const visible = bot > vTop && top < vBot;
      const idxDist = Math.abs(h._sidx - S.cur);
      if (fast && (kind === "refine" || (!visible && idxDist > 3))) continue;
      // 高速移動中は、可視プレビューも「一瞬見えただけ」の通過ページでは始めない
      // （着地ページは減速した瞬間に fast が外れて即始まる。ラウンド15）
      if (fast && kind === "preview" && visible && (h._visAt == null || performance.now() - h._visAt < 120)) continue;
      let cls;
      if (kind === "preview") cls = visible ? 0 : ((h._sidx - S.cur) * (S.dir >= 0 ? 1 : -1) >= 0 ? 2 : 4);
      else cls = visible ? 1 : 3;
      const score = cls * 100000 + idxDist * 100 + Math.min(9999, Math.abs(top + h.offsetHeight / 2 - (vTop + view.clientHeight / 2)));
      if (score < bestScore) { bestScore = score; best = h; bestKind = kind; }
    }
    if (!best) break;
    S.want.delete(best);
    scrollSchedRun(R, best, bestKind, S.gen);
  }
  // 描画の仕事が残っていない時だけ、取得温めを最低優先で1本流す
  if (!S.want.size && S.active === 0 && !S.warmActive) scrollWarmKick(R, fast);
}

/* 取得温めの開始判定（ラウンド15）: 高速スクロール中・非表示・致命的失敗時は
   始めない。転送量はアンカー（現在位置が2ホルダー以上進んだら張り直す）からの
   累計が SCROLL_WARM_BUDGET を超えたら止める。閲覧自体に必要な取得は制限しない。 */
function scrollWarmKick(R, fast) {
  const S = R.sched;
  if (!S || R.closed || R.fetchFatal || fast) return;
  if (Math.abs(S.vel) > SCROLL_FAST_V) return;
  if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
  const fetcher = R.rangeDoc && R.rangeDoc.fetcher;
  if (!fetcher || !R.pdf) return;
  if (!S.warmAnchor || Math.abs(S.cur - S.warmAnchor.cur) >= 2) {
    S.warmAnchor = { bytes: fetcher.bytes, cur: S.cur };
  }
  if (fetcher.bytes - S.warmAnchor.bytes > SCROLL_WARM_BUDGET) return;
  for (const h of S.warmWant || []) {
    if (h.dataset.done || h.dataset.busy) continue;
    const pages = (h.dataset.pages || h.dataset.phys || "").split(",").map(Number).filter((n) => n > 0);
    const targets = pages.filter((p) => !S.warmed.has(p));
    if (!targets.length) continue;
    scrollWarmRun(R, targets, S.gen);
    return;
  }
}

/* 取得温めの実体: getOperatorList でバイトと operator list をワーカー側
   キャッシュへ先に載せる（描画はしない）。後続の render は operator list を
   再ポンプするが、取得済みバイトの再取得は起きない。失敗は最善努力として
   握り、描画側が通常どおり取り直す。 */
async function scrollWarmRun(R, pages, gen) {
  const S = R.sched;
  S.warmActive = 1;
  try {
    for (const phys of pages) {
      if (R.closed || R.fetchFatal || !R.sched || R.sched.gen !== gen) return;
      const page = await R.pdf.getPage(phys);
      await page.getOperatorList();
      S.warmed.add(phys);
      R.fetchWarmPages = (R.fetchWarmPages || 0) + 1;
    }
  } catch (_) { /* 取得温めの失敗は読書に影響させない */ }
  finally {
    if (R.sched && R.sched.gen === gen) {
      S.warmActive = 0;
      scrollSchedKick(R);
    }
  }
}

async function scrollSchedRun(R, holder, kind, gen) {
  const S = R.sched;
  S.active++;
  holder.dataset.busy = "1";
  const phys = Number(holder.dataset.phys);
  try {
    // 見開き行はペア共有トリミングで描く（めくり見開きと揃え、左右の溝を消す）。
    // pairFracFor は R.fracMemo でメモ化されるので追加コストはペアあたり probe 最大2回。
    const pairPages = (holder.dataset.pages || "").split(",").map(Number).filter((n) => n > 0);
    const cropFrac = pairPages.length === 2 ? await pairFracFor(R, pairPages) : null;
    const widthCss = holder.clientWidth || 360;
    let canvas, level;
    if (kind === "preview") {
      const finalD = renderCap(R);
      const pd = Math.min(SCROLL_PREVIEW_DENSITY, finalD);
      canvas = await renderPageCanvas(R, phys, { widthCss, plain: true, cropFrac, densityCap: pd });
      level = pd >= finalD ? "final" : "preview";
    } else {
      canvas = await renderPageCanvas(R, phys, { widthCss, plain: true, cropFrac });
      level = "final";
    }
    if (R.closed || !R.scrollMode || !holder.isConnected || !R.sched || R.sched.gen !== gen) return;
    canvas.className = "scroll-canvas";
    holder.replaceChildren(canvas);
    holder.classList.remove("waiting");
    // 白ページ計時（ラウンド15）: 画面に入ってから最初に描画されるまでの待ちを記録
    if (holder._visAt != null && !holder._waitRecorded) {
      holder._waitRecorded = 1;
      const waits = R.scrollWaits || (R.scrollWaits = []);
      waits.push(performance.now() - holder._visAt);
      if (waits.length > 400) waits.shift();
    }
    // 高さは実描画アスペクトで minHeight を更新して固定する（canvas を外しても崩れない）
    if (canvas.width > 0) holder.style.minHeight = Math.round((holder.clientWidth || canvas.width) * canvas.height / canvas.width) + "px";
    holder.dataset.level = level;
    holder.dataset.done = "1";
  } catch (_) {
    /* 失敗時は waiting のまま。次の kick で再投入される */
  } finally {
    delete holder.dataset.busy;
    if (R.sched && R.sched.gen === gen) {
      R.sched.active--;
      scrollSchedKick(R);
    }
  }
}

function buildScrollPages(R, root) {
  const view = root.querySelector(".scroll-view");
  if (!view || !R.pdf) return;
  saveScrollTiming(R); // 再構築前のセッション分を先に記録へ残す（ラウンド15）
  view.innerHTML = "";
  if (R.scrollObs) R.scrollObs.disconnect();
  if (R.scrollVisObs) R.scrollVisObs.disconnect();
  // ズーム: ページ幅フィットを 1.0 とした拡縮率で行幅を広げる（拡大時は横スクロール可）
  const plan = R.zoomPlan;
  const factor = plan && R.scrollFitWidthS ? plan.S / R.scrollFitWidthS : 1;
  view.classList.toggle("scroll-zoomed", factor > 1.01);
  const W = Math.round(((view.clientWidth || 360) - 20) * factor); // 左右 padding 10px×2 を引いた内容幅が基準
  // 見開き設定の本は、見開き（2ページ1行）のまま縦に流す（Kaneko 指示 2026-12-04）
  const spread = effectiveMode(R) === "spread";
  if (spread) rebuildSlots(R);
  // スケジューラ初期化（世代を進め、旧世代の完了結果は DOM に入れない）
  R.sched = {
    gen: (R.sched ? R.sched.gen : 0) + 1, active: 0, vel: 0, dir: 1,
    lastTop: view.scrollTop || 0, lastTs: 0, cur: 0, want: new Map(), view,
    settleTimer: 0,
    warmed: new Set(), warmActive: 0, warmAnchor: null, warmWant: new Set(),
  };
  if (!Array.isArray(R.scrollWaits)) R.scrollWaits = [];
  // IO は候補の通知専用（優先順位と保持の正本はスケジューラ側）
  R.scrollObs = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (en.isIntersecting) { scrollSchedKick(R); return; }
    }
  }, { root: view, rootMargin: "1600px 0px" });
  // 白ページ計時専用の IO（余白なし＝実際に画面へ入った時刻を取る。ラウンド15）
  R.scrollVisObs = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      const h = en.target;
      if (h._visAt == null && !h.dataset.done) {
        h._visAt = performance.now();
        R.scrollVisCount = (R.scrollVisCount || 0) + 1;
      }
    }
  }, { root: view, rootMargin: "0px 0px" });
  const mkHolder = (phys, wCss, slotPages) => {
    const holder = document.createElement("div");
    holder.className = "scroll-page";
    holder.dataset.phys = String(phys);
    if (slotPages) holder.dataset.pages = slotPages.join(",");
    const aspect = R.aspects.get(phys) || 0.7071;
    holder.style.width = wCss + "px";
    holder.style.minHeight = Math.round(wCss / aspect) + "px";
    scrollMarkWaiting(R, holder);
    R.scrollObs.observe(holder);
    if (R.scrollVisObs) R.scrollVisObs.observe(holder);
    return holder;
  };
  if (spread) {
    const dir = R.book.direction || "ltr";
    for (const slot of R.slots) {
      const row = document.createElement("div");
      row.className = "scroll-row";
      row.dataset.phys = String(slot.page);
      row.dataset.pages = slot.pages.join(",");
      const displayPages = dir === "rtl" ? [...slot.pages].reverse() : [...slot.pages];
      const share = Math.floor((W - 20) / displayPages.length);
      for (const phys of displayPages) row.appendChild(mkHolder(phys, share, slot.pages));
      view.appendChild(row);
    }
  } else {
    for (const phys of R.ctx.V) view.appendChild(mkHolder(phys, W));
  }
  R.schedHolders = [...view.querySelectorAll(".scroll-page")];
  R.schedHolders.forEach((h, i) => { h._sidx = i; });
  requestAnimationFrame(() => { scrollToPhys(R, R.current); scrollSchedKick(R); });
  scrollSchedKick(R);
  if (!view.dataset.bound) {
    view.dataset.bound = "1";
    let tick = false;
    view.addEventListener("scroll", () => {
      if (tick) return;
      tick = true;
      requestAnimationFrame(() => {
        tick = false;
        syncScrollCurrent(R, root);
        const S = R.sched;
        if (S) {
          const now = performance.now();
          if (S.lastTs) {
            const dt = now - S.lastTs;
            if (dt > 0) {
              const v = (view.scrollTop - S.lastTop) / dt * 1000;
              S.vel = S.vel * 0.6 + v * 0.4;
              if (Math.abs(S.vel) > 30) S.dir = S.vel >= 0 ? 1 : -1;
            }
          }
          S.lastTop = view.scrollTop;
          S.lastTs = now;
          // 停止したら速度を 0 に戻し、着地ページの精細化を始める
          clearTimeout(S.settleTimer);
          S.settleTimer = setTimeout(() => { if (R.sched === S) { S.vel = 0; scrollSchedKick(R); } }, 200);
        }
        scrollSchedKick(R);
      });
    }, { passive: true });
  }
}

function syncScrollCurrent(R, root) {
  const view = root.querySelector(".scroll-view");
  if (!view || R.closed || !R.scrollMode) return;
  const mid = view.scrollTop + view.clientHeight * 0.4;
  let best = null;
  for (const h of view.children) { if (h.offsetTop <= mid) best = h; else break; }
  if (!best) return;
  const phys = Number(best.dataset.phys);
  if (phys && phys !== R.current) {
    R.current = phys;
    const idx = pages.slotIndexOf(R.slots, phys, R.ctx.V);
    if (idx >= 0) R.slotIdx = idx;
    R.dirty = true;
    updateDisplay(R, root);
  }
}

function scrollToPhys(R, phys) {
  const root = document.getElementById("reader");
  const view = root && root.querySelector(".scroll-view");
  if (!view) return;
  let h = null;
  for (const r of view.querySelectorAll(".scroll-row")) {
    if ((r.dataset.pages || "").split(",").map(Number).includes(phys)) { h = r; break; }
  }
  if (!h) h = view.querySelector(`.scroll-page[data-phys="${phys}"]`);
  if (!h) return;
  view.scrollTop = Math.max(0, h.offsetTop - 10);
  if (phys !== R.current) {
    R.current = phys;
    const idx = pages.slotIndexOf(R.slots, phys, R.ctx.V);
    if (idx >= 0) R.slotIdx = idx;
    R.dirty = true;
  }
  updateDisplay(R, root);
}

/* ---------- 本文検索（ラウンド17 Phase 2 で差し替え、design-final.md §7） ----------
   索引はサーバー側で事前に抽出され、検索シートを開いた時だけ1回取得して
   IndexedDB に確定する（textindex.js）。端末での全ページ走査は廃止したため、
   旧実装の「8ページずつ数分待つ」「途中で検索画面が消える」経路は構造的に無い。
   開封・描画の経路には一切載せない（この関数と textindex.js 以外から索引取得を
   呼ばない）。状態の文言・出し分けは §7 の表が正本。 */
const SEARCH_PAGE_SIZE = 60;
let searchSheetGen = 0; // シート世代（古いシートの非同期結果が新しい表示を上書きしない）

function openTextSearch(R) {
  const gen = ++searchSheetGen;
  /* ロールバックの既定（§10）: 停止フラグの間は検索のみ停止し、読書は無影響 */
  if (textSearchStopped()) {
    const { el, close } = openSheet(`
      <div class="rsheet-head"><h3>本文を検索</h3></div>
      <div class="search-state">
        <p class="search-state-msg">本文検索は現在停止しています。</p>
        <button type="button" class="seg-btn seg-wide" data-act="back">読書に戻る</button>
      </div>
    `, "本文を検索");
    el.querySelector('[data-act="back"]').addEventListener("click", () => close());
    return;
  }

  const saved = R.searchUi || null; // { inputValue, query, shown, scrollTop, tapped:Set }
  const tapped = new Set(saved && saved.tapped ? [...saved.tapped] : []);
  const visible = new Set(R.ctx.V);
  const totalPages = R.pdf ? R.pdf.numPages : (R.book.total_pages || 0);
  const contentVersion = R.contentVersion || (R.book && R.book.content_version) || null;

  const { el, close } = openSheet(`
    <div class="rsheet-head"><h3>本文を検索</h3></div>
    <div class="search-bar">
      <div class="search-input-wrap">
        <input type="search" class="search-input" placeholder="この本の中を検索…" aria-label="この本の中を検索">
        <button type="button" class="search-clear" aria-label="入力を消す" hidden>×</button>
      </div>
      <button type="button" class="seg-btn search-go">検索</button>
    </div>
    <p class="search-prep" hidden>検索の準備をしています…</p>
    <div class="search-errline" hidden>
      <p class="search-state-msg">通信できなかったため、検索の準備ができませんでした</p>
      <button type="button" class="seg-btn seg-wide" data-act="retry">もう一度試す</button>
    </div>
    <div class="search-state" hidden></div>
    <p class="search-status" role="status"></p>
    <p class="search-note" hidden>一部のページは文字が読み取れず、検索に含まれていません</p>
    <div class="search-results"></div>
  `, "本文を検索");

  const bar = el.querySelector(".search-bar");
  const input = el.querySelector(".search-input");
  const clearBtn = el.querySelector(".search-clear");
  const prepLine = el.querySelector(".search-prep");
  const errLine = el.querySelector(".search-errline");
  const statePanel = el.querySelector(".search-state");
  const status = el.querySelector(".search-status");
  const note = el.querySelector(".search-note");
  const results = el.querySelector(".search-results");

  let alive = true;
  let phase = "loading"; // loading | ready | empty | pending | failed | error
  let normPages = null;
  let meta = null;
  let hits = null; // 実行済み検索の結果（未検索は null）
  let totalOcc = 0;
  let curQuery = ""; // 最後に実行した検索語（入力原文）
  let shown = SEARCH_PAGE_SIZE;
  let renderedCount = 0; // 描画済みのヒット行数（divider は数えない）
  let wantSearch = false; // 準備完了と同時に検索する予約
  let composing = false;
  let debounceTimer = null;
  let prepTimer = null;

  /* openSheet が先行フォーカスするが、状態が確定するまではキーボードを上げない
     （§7 のフリッカー対策）。フォーカスはこの関数が状態を見て自分で行う */
  if (document.activeElement === input) { try { input.blur(); } catch (_) {} }

  const isCurrent = () => alive && gen === searchSheetGen && !R.closed;
  function closeSearch() {
    if (!alive) return;
    alive = false;
    persist();
    close();
  }
  /* バックドロップ／×／Esc で閉じられた場合の検知（状態保持のため） */
  {
    const sheetRoot = document.getElementById("sheetRoot");
    if (sheetRoot) {
      const observer = new MutationObserver(() => {
        if (!el.isConnected) { alive = false; observer.disconnect(); }
      });
      observer.observe(sheetRoot, { childList: true });
    }
  }
  function persist() {
    if (gen !== searchSheetGen) return;
    R.searchUi = {
      inputValue: input.value, query: curQuery, shown,
      scrollTop: el.scrollTop || 0, tapped,
    };
  }

  /* ---------- 結果リストの描画 ---------- */
  function dividerIndex() {
    // 現在ページがヒットに無い場合に区切りを入れる位置（ヒット列への挿入位置）
    if (!hits) return -1;
    if (hits.some((h) => h.page === R.current)) return -1;
    let i = 0;
    while (i < hits.length && hits[i].page < R.current) i++;
    return i;
  }
  function makeDivider() {
    const d = pages.pageDisplay(R.book, R.current, R.ctx.V, R.ctx.S);
    const div = document.createElement("div");
    div.className = "search-divider";
    div.textContent = `── いま読んでいるページ（${d.text}） ──`;
    return div;
  }
  function makeHitRow(h) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "search-hit";
    const d = pages.pageDisplay(R.book, h.page, R.ctx.V, R.ctx.S);
    const pageSpan = document.createElement("span");
    pageSpan.className = "search-hit-page num";
    pageSpan.textContent = d.text;
    btn.appendChild(pageSpan);
    const main = document.createElement("span");
    main.className = "search-hit-main";
    const txt = document.createElement("span");
    txt.className = "search-hit-text";
    txt.appendChild(document.createTextNode(h.snippet.pre));
    const b = document.createElement("b");
    b.className = "search-hl";
    b.textContent = h.snippet.hit;
    txt.appendChild(b);
    txt.appendChild(document.createTextNode(h.snippet.post));
    main.appendChild(txt);
    const metaBits = [];
    if (h.count > 1) metaBits.push(`<span class="search-hit-count">ほか${h.count - 1}か所</span>`);
    if (h.page === R.current) metaBits.push(`<span class="search-hit-current">いま読んでいるページ</span>`);
    if (tapped.has(h.page)) metaBits.push(`<span class="search-hit-seen">✓ 閲覧済み</span>`);
    if (metaBits.length) {
      const meta = document.createElement("span");
      meta.className = "search-hit-meta";
      meta.innerHTML = metaBits.join("");
      main.appendChild(meta);
    }
    btn.appendChild(main);
    btn.addEventListener("click", () => {
      tapped.add(h.page);
      persist();
      closeSearch();
      goTo(R, h.page, { explicit: true });
    });
    return btn;
  }
  function renderRows(to) {
    // hits の [renderedCount, to) を追記する（divider の挿入位置を跨ぐ場合は併せて出す）
    const di = dividerIndex();
    const frag = document.createDocumentFragment();
    let moreBtn = results.querySelector(".search-more");
    if (moreBtn) moreBtn.remove();
    for (let i = renderedCount; i < to && i < hits.length; i++) {
      if (i === di) frag.appendChild(makeDivider());
      frag.appendChild(makeHitRow(hits[i]));
    }
    renderedCount = Math.min(to, hits.length);
    if (di === hits.length && renderedCount >= hits.length && hits.length > 0) {
      frag.appendChild(makeDivider()); // 現在ページが全ヒットより後ろにある場合の末尾区切り
    }
    results.appendChild(frag);
    if (renderedCount < hits.length) {
      moreBtn = document.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "seg-btn seg-wide search-more";
      moreBtn.textContent = `さらに${SEARCH_PAGE_SIZE}ページを表示（残り${hits.length - renderedCount}ページ）`;
      moreBtn.addEventListener("click", () => {
        shown = Math.min(hits.length, shown + SEARCH_PAGE_SIZE);
        renderRows(shown);
        persist();
      });
      results.appendChild(moreBtn);
    }
  }
  function renderResults() {
    results.innerHTML = "";
    renderedCount = 0;
    if (!hits) { status.textContent = ""; note.hidden = true; return; }
    const partial = meta && (meta.pagesFailed > 0 || meta.pagesWithText < meta.pages);
    note.hidden = !partial;
    if (!hits.length) {
      status.innerHTML = "";
      const main = document.createElement("span");
      main.textContent = `『${curQuery}』は見つかりませんでした`;
      const sub = document.createElement("span");
      sub.className = "search-status-sub";
      sub.textContent = "別の言い回しや短い言葉でも試してみてください";
      status.append(main, document.createElement("br"), sub);
      return;
    }
    status.textContent = `${hits.length}ページ（計${totalOcc}か所）`;
    renderRows(shown);
  }

  /* ---------- 状態パネル（入力欄を出さない状態） ---------- */
  function showStatePanel(html) {
    bar.hidden = true;
    prepLine.hidden = true;
    errLine.hidden = true;
    status.textContent = "";
    note.hidden = true;
    results.innerHTML = "";
    renderedCount = 0;
    statePanel.innerHTML = html;
    statePanel.hidden = false;
    const back = statePanel.querySelector('[data-act="back"]');
    if (back) back.addEventListener("click", () => closeSearch());
    const recheck = statePanel.querySelector('[data-act="recheck"]');
    if (recheck) recheck.addEventListener("click", () => { statePanel.hidden = true; bar.hidden = false; ensure(true); });
  }
  function renderPending() {
    showStatePanel(`
      <p class="search-state-msg">この本はまだ検索の準備ができていません。新しく追加した本は、通常しばらくすると（目安：最大1時間ほどで）検索できるようになります。</p>
      <button type="button" class="seg-btn seg-wide" data-act="recheck">もう一度確認する</button>
      <button type="button" class="seg-btn seg-wide" data-act="back">読書に戻る</button>
    `);
  }
  function renderFailed() {
    showStatePanel(`
      <p class="search-state-msg">この本は検索の準備に失敗したため、現在検索できません</p>
      <button type="button" class="seg-btn seg-wide" data-act="back">読書に戻る</button>
    `);
  }
  function renderEmpty() {
    showStatePanel(`
      <h4 class="search-state-head">この本は本文検索ができません</h4>
      <p class="search-state-msg">検索できる文字の情報が含まれていないため、キーワードで探すことができません。</p>
      <button type="button" class="seg-btn seg-wide" data-act="back">読書に戻る</button>
    `);
  }

  /* ---------- 検索の実行 ---------- */
  function runSearch(isRestore = false, queryOverride = null) {
    if (phase !== "ready" || !normPages) { wantSearch = true; return; }
    const rawQuery = queryOverride != null ? queryOverride : input.value;
    const q = normQuery(rawQuery);
    if (!q) return;
    const t0 = performance.now();
    const out = searchPages(normPages, q, visible);
    logSearchEvent(R.fileId, "search", { ms: performance.now() - t0, hits: out.hits.length });
    hits = out.hits;
    totalOcc = out.totalOccurrences;
    curQuery = rawQuery;
    shown = isRestore && saved && saved.shown ? Math.max(SEARCH_PAGE_SIZE, saved.shown) : SEARCH_PAGE_SIZE;
    renderResults();
    persist();
    if (isRestore && saved && saved.scrollTop) {
      requestAnimationFrame(() => { if (isCurrent()) el.scrollTop = saved.scrollTop; });
    }
  }

  /* ---------- 索引の調達 ---------- */
  async function ensure(force) {
    phase = "loading";
    errLine.hidden = true;
    clearTimeout(prepTimer);
    prepTimer = setTimeout(() => { if (isCurrent() && phase === "loading") prepLine.hidden = false; }, 300);
    const res = await ensureTextIndex({ fileId: R.fileId, contentVersion, totalPages, force });
    clearTimeout(prepTimer);
    if (!isCurrent()) return;
    prepLine.hidden = true;
    if (res.state === "ready") {
      normPages = res.normPages;
      meta = res.meta;
      phase = "ready";
      statePanel.hidden = true;
      bar.hidden = false;
      // 復元時（前回の結果がある時）は自動フォーカスしない（§7）。
      // 検索結果なし／入力が空の初回だけキーボードを開く
      const hasRestore = !!(saved && saved.query);
      if (!hasRestore) { try { input.focus(); } catch (_) {} }
      if (hasRestore) {
        input.value = saved.inputValue != null ? saved.inputValue : saved.query;
        updateClear();
        runSearch(true, saved.query);
      } else if (wantSearch || input.value.trim()) {
        runSearch(false);
      }
      updateClear();
    } else if (res.state === "empty") {
      phase = "empty";
      renderEmpty();
    } else if (res.state === "pending") {
      phase = "pending";
      renderPending();
    } else if (res.state === "failed") {
      phase = "failed";
      renderFailed();
    } else {
      phase = "error";
      bar.hidden = false;
      statePanel.hidden = true;
      errLine.hidden = false;
    }
  }

  /* ---------- 入力まわり ---------- */
  function updateClear() { clearBtn.hidden = !input.value; }
  function queueSearch() {
    if (composing) return;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => { if (isCurrent()) runSearch(false); }, 200);
  }
  input.addEventListener("input", () => {
    updateClear();
    persist();
    if (phase !== "ready") { wantSearch = true; return; }
    queueSearch();
  });
  input.addEventListener("compositionstart", () => { composing = true; });
  input.addEventListener("compositionend", () => { composing = false; queueSearch(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing && !composing) { e.preventDefault(); runSearch(false); }
  });
  clearBtn.addEventListener("click", () => {
    input.value = "";
    hits = null;
    curQuery = "";
    updateClear();
    renderResults();
    persist();
    try { input.focus(); } catch (_) {}
  });
  el.querySelector(".search-go").addEventListener("click", () => runSearch(false));
  errLine.querySelector('[data-act="retry"]').addEventListener("click", () => {
    wantSearch = !!input.value.trim();
    ensure(true);
  });
  /* リストをスクロールし始めたらキーボードを閉じる（§7）。スクロール位置は復元用に保持 */
  let scrollTick = false;
  el.addEventListener("scroll", () => {
    if (document.activeElement === input) { try { input.blur(); } catch (_) {} }
    if (scrollTick) return;
    scrollTick = true;
    requestAnimationFrame(() => { scrollTick = false; if (alive) persist(); });
  }, { passive: true });

  if (saved && saved.inputValue) { input.value = saved.inputValue; updateClear(); }
  ensure(false);
}
/* ---------- ページ書き出し（ラウンド7 追加機能） ----------
   現在ページの画像保存と、ページ範囲の PDF 書き出し（画像 PDF）。
   共有シートが使える環境では共有、無ければダウンロードに倒す。 */
async function shareOrDownload(blob, filename) {
  const file = new File([blob], filename, { type: blob.type || "application/octet-stream" });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return "share"; }
    catch (e) { if (e && e.name === "AbortError") return "cancel"; }
  }
  downloadBlob(blob, filename);
  return "download";
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/* 書き出しの完了画面（B-2: 2段構えに統一）。
   生成が終わっただけでは共有を呼ばず、完成画面のボタン操作からのみ share() を呼ぶ。
   生成直後の呼び出しは iOS Safari の transient activation を失って失敗しやすく、
   本単位共有（app.js）と同じ作法に揃える。 */
function openExportComplete({ title, blob, filename, summary }) {
  const { el, close } = openSheet(`
    <div class="rsheet-head"><h3>${escapeHtml(title)}</h3></div>
    <p class="search-status">${escapeHtml(summary || "")}</p>
    <p class="search-status num">${(blob.size / 1024 / 1024).toFixed(1)} MB</p>
    <button type="button" class="seg-btn seg-wide export-share">共有する</button>
    <button type="button" class="seg-btn seg-wide export-save">ファイルに保存</button>
    <button type="button" class="seg-btn seg-wide export-close">閉じる</button>
    <p class="search-status export-status"></p>
  `, title);
  const status = el.querySelector(".export-status");
  el.querySelector(".export-share").addEventListener("click", async (e) => {
    // このタップの同期ハンドラから共有を呼ぶ（2段構えの核）
    const btn = e.currentTarget;
    btn.disabled = true;
    const how = await shareOrDownload(blob, filename);
    if (how === "share") { toast("共有しました"); close(); }
    else if (how === "download") { toast("PDFを保存しました"); close(); }
    else { status.textContent = "共有をやめました。"; btn.disabled = false; }
  });
  el.querySelector(".export-save").addEventListener("click", () => { downloadBlob(blob, filename); toast("保存しました"); close(); });
  el.querySelector(".export-close").addEventListener("click", () => close());
}

function safeFileName(name) { return String(name || "book").replace(/[\\/:*?"<>|]/g, "_").slice(0, 80); }

async function exportCurrentPageImage(R) {
  toast("画像を作っています…");
  try {
    const canvas = await renderPageCanvas(R, R.current, { widthCss: 1240, plain: true });
    // toBlob の null は明示的失敗（共通ラッパ。黙って進めない）
    const blob = await canvasToBlobChecked(canvas, "image/png");
    const filename = `${safeFileName(pages.displayTitle(R.book))}-p${R.current}.png`;
    openExportComplete({ title: "画像の準備ができました", blob, filename, summary: `現在のページ（PDF ${R.current} ページ）の画像です。` });
  } catch (_) {
    toast("画像を作れませんでした");
  }
}

function openExportPdf(R) {
  const total = R.pdf.numPages;
  let displayText = "";
  try { displayText = pages.pageDisplay(R.book, R.current, R.ctx.V, R.ctx.S).text; } catch (_) {}
  const { el, close } = openSheet(`
    <div class="rsheet-head"><h3>ページ範囲をPDFで書き出す</h3></div>
    <p class="search-status">PDFページ範囲（1〜${total}・非表示ページを含む）で指定します。選んだページを画像として新しい PDF にまとめます。</p>
    ${displayText ? `<p class="search-status">現在表示中：${escapeHtml(displayText)}（PDF ${R.current} ページ）</p>` : ""}
    <div class="export-range">
      <label>開始 <input type="number" class="export-from" min="1" max="${total}" value="${R.current}"></label>
      <label>終了 <input type="number" class="export-to" min="1" max="${total}" value="${Math.min(total, R.current + 9)}"></label>
    </div>
    <button type="button" class="seg-btn seg-wide export-go">書き出す</button>
    <button type="button" class="seg-btn seg-wide export-cancel" hidden>キャンセル</button>
    <p class="search-status export-status"></p>
  `, "ページ範囲をPDFで書き出す");
  const status = el.querySelector(".export-status");
  const goBtn = el.querySelector(".export-go");
  const cancelBtn = el.querySelector(".export-cancel");
  let controller = null;
  cancelBtn.addEventListener("click", () => { if (controller) controller.abort(); });
  goBtn.addEventListener("click", async () => {
    const from = Math.max(1, Math.min(total, Number(el.querySelector(".export-from").value) || R.current));
    const to = Math.max(from, Math.min(total, Number(el.querySelector(".export-to").value) || from));
    if (to - from > 99) { status.textContent = "一度に書き出せるのは100ページまでです。"; return; }
    controller = new AbortController();
    const signal = controller.signal;
    goBtn.disabled = true;
    cancelBtn.hidden = false;
    let images = [];
    try {
      for (let p = from; p <= to; p++) {
        throwIfAborted(signal);
        status.textContent = `ページを作っています… ${p - from + 1} / ${to - from + 1}`;
        const canvas = await renderPageCanvas(R, p, { widthCss: 1000, plain: true, signal });
        throwIfAborted(signal);
        // toBlob の null は明示的失敗として扱う（旧実装は null のまま arrayBuffer を呼び汎用エラー化していた）
        const blob = await canvasToBlobChecked(canvas, "image/jpeg", 0.82);
        throwIfAborted(signal);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        throwIfAborted(signal);
        // pt 寸法は renderPageCanvas が記録した原本寸法（scale 1・回転込み）を使う。
        // canvas の px 寸法は画像寸法としてだけ渡し、MediaBox には使わない（B-2）
        const pt = (R.pageDims && R.pageDims.get(p)) || { w: canvas.width, h: canvas.height };
        images.push({ data: bytes, pxW: canvas.width, pxH: canvas.height, ptW: pt.w, ptH: pt.h });
      }
      status.textContent = "PDFを組み立てています…";
      throwIfAborted(signal);
      const pdf = assembleImagePdf(images);
      images = [];
      const filename = `${safeFileName(pages.displayTitle(R.book))}-p${from}-${to}.pdf`;
      // 完成後のボタン操作から共有する2段構え（生成直後には share を呼ばない）
      openExportComplete({
        title: "選択範囲のPDFができました",
        blob: pdf,
        filename,
        summary: `PDF ${from}〜${to} ページ（${to - from + 1} ページ）を書き出しました。`,
      });
    } catch (err) {
      images = []; // 途中成果物は破棄する（キャンセル・409・失敗共通）
      if (isAbortError(err) || signal.aborted) {
        // キャンセル完了状態: 入力した範囲を保持したまま設定画面へ戻し、破棄したことを明示する
        status.textContent = "作成を中止しました（途中データは破棄されました）";
      } else if (isVersionChangedError(err)) {
        status.textContent = "元のファイルが更新されています。Drive上のPDFが新しい版に差し替わったため、作成を中断しました。本を開き直してから再度お試しください。";
      } else if (isToBlobNullError(err)) {
        status.textContent = "PDFの作成に失敗しました。画像データの変換を完了できませんでした。ページ範囲を小さくするか、もう一度お試しください。";
      } else {
        status.textContent = "書き出しに失敗しました。";
      }
    } finally {
      controller = null;
      goBtn.disabled = false;
      cancelBtn.hidden = true;
    }
  });
}

/* ページを描画して表示用 canvas を返す。
   opts.fitScale: ズーム計画の倍率 S（CSS px / PDF 単位）。opts.density: 出力密度 D。
   opts.frac: 適用するトリミング範囲（計画側で先に確定したもの。null は切らない）。
   opts.widthCss: その幅に合わせる（サムネイル用）。opts.plain: トリミングを適用しない。
   通常経路では余白トリミング（表示レイヤ）を適用し、失敗時は無加工に倒れる。 */
async function renderPageCanvas(R, phys, opts = {}) {
  noteReaderActivity(); // オフライン保存の帯域調整ゲート用（描画が活発な間は保存側が譲る）
  const page = await R.pdf.getPage(phys);
  const base = page.getViewport({ scale: 1 });
  // 比率の遅延学習（§6-7）: 横長ページが判明したら次回描画で Slot を引き直す
  const aspect = base.width / base.height;
  if (R.aspects.get(phys) !== aspect) { R.aspects.set(phys, aspect); R.slotsDirty = true; }
  if (!R.pageDims) R.pageDims = new Map();
  R.pageDims.set(phys, { w: base.width, h: base.height });
  let scale, density;
  if (opts.fitScale) {
    density = opts.density ?? renderCap(R); // ズーム計画の密度（画素予算込み）
    scale = opts.fitScale * density;
  } else if (opts.widthCss) {
    // densityCap: 縦スクロールの仮描画（プレビュー）用に密度を抑える指定（最終密度は変えない）
    density = opts.densityCap != null ? Math.min(opts.densityCap, renderCap(R)) : renderCap(R);
    scale = (opts.widthCss * density) / base.width;
  } else {
    const cell = cellDims(R);
    density = renderCap(R);
    scale = Math.min(cell.w / base.width, cell.h / base.height) * density;
  }
  const viewport = page.getViewport({ scale });
  const c = document.createElement("canvas");
  c.width = Math.floor(viewport.width);
  c.height = Math.floor(viewport.height);
  const trim = trimSetting();
  const finish = (raw) => {
    if (opts.plain && opts.frac === undefined) {
      // 縦スクロール見開き用: plain でもペア共有トリミング（opts.cropFrac）が
      // 指定されていれば適用する。めくり見開きと同じ箱で切り、左右の溝を消す。
      if (opts.cropFrac) { const t = cropToFrac(raw, opts.cropFrac); if (t) return t; }
      return raw;
    }
    let out = raw;
    // 切り取り範囲: 計画側で確定した frac を最優先し、旧経路の呼び出しだけ従来どおり
    // ペア共有／メモ化／その場検出へ倒す（プレビューと精細化で同じ箱を使う）
    let frac = opts.frac !== undefined ? opts.frac : null;
    if (opts.frac === undefined && trim !== "off") {
      frac = R.activePairFrac || null;
      if (!frac) {
        const mk = phys + "|" + trim;
        if (R.fracMemo.has(mk)) frac = R.fracMemo.get(mk);
        else { frac = detectFrac(raw, trim); R.fracMemo.set(mk, frac); }
      }
    }
    if (frac) { const t = cropToFrac(raw, frac); if (t) out = t; }
    out._cap = density;
    return out;
  };
  // 段階的精細化（ラウンド7 性能）: 表示中ページだけ、まず低解像で即返し、後から最終解像を同じ canvas へ流し込む。
  const inCurrent = (() => { try { const s = currentSlot(R); return s && s.pages.includes(phys); } catch (_) { return false; } })();
  if (opts.fitScale && inCurrent && density > 1.5) {
    const pvScale = opts.fitScale * 1.5;
    const pvViewport = page.getViewport({ scale: pvScale });
    const pv = document.createElement("canvas");
    pv.width = Math.floor(pvViewport.width); pv.height = Math.floor(pvViewport.height);
    await page.render({ canvasContext: pv.getContext("2d"), viewport: pvViewport }).promise;
    c.getContext("2d").drawImage(pv, 0, 0, c.width, c.height);
    const out = finish(c);
    // 精細化は裏で。同じ canvas（キャッシュ・表示のコピー元）を更新し、表示中なら描き直す。
    (async () => {
      try {
        if (R.closed) return;
        const hi = document.createElement("canvas");
        hi.width = c.width; hi.height = c.height;
        await page.render({ canvasContext: hi.getContext("2d"), viewport }).promise;
        if (R.closed) return;
        const hiOut = finish(hi);
        if (hiOut.width !== out.width || hiOut.height !== out.height) return;
        out.getContext("2d").drawImage(hiOut, 0, 0);
        if (R.timingFinalDensity) R.timingFinalDensity(); // ラウンド12 Phase 1: 最終密度完了の計時
        const s = currentSlot(R);
        if (s && s.pages.includes(phys)) renderSlot(R, { keepPan: true });
      } catch (_) { /* 精細化の失敗はプレビューのまま読めるので無視 */ }
    })();
    return out;
  }
  // 書き出し経路（opts.signal あり）では描画タスクもキャンセル対象にする（B-2）
  const renderTask = page.render({ canvasContext: c.getContext("2d"), viewport });
  if (opts.signal) {
    throwIfAborted(opts.signal);
    const onAbort = () => { try { renderTask.cancel(); } catch (_) {} };
    opts.signal.addEventListener("abort", onAbort, { once: true });
    try { await renderTask.promise; } finally { opts.signal.removeEventListener("abort", onAbort); }
    throwIfAborted(opts.signal);
  } else {
    await renderTask.promise;
  }
  return finish(c);
}


/* 初速を引き継ぐ補間（cubic Hermite: 始点の速度 v0 を保ち、終点では速度0に収める）。
   離した瞬間の指の速度をアニメーションの初速にできるため、継ぎ目で跳ねない。 */
function leafTween({ from, to, v0 = { x: 0, y: 0 }, dur = 0.25, onFrame, onDone }) {
  const t0 = performance.now();
  let raf = 0;
  let cancelled = false;
  const frame = (now) => {
    if (cancelled) return;
    const t = Math.min(1, (now - t0) / (dur * 1000));
    const t2 = t * t, t3 = t2 * t;
    const h00 = 2 * t3 - 3 * t2 + 1, h10 = t3 - 2 * t2 + t, h01 = -2 * t3 + 3 * t2;
    const P = {
      x: h00 * from.x + h10 * dur * v0.x + h01 * to.x,
      y: h00 * from.y + h10 * dur * v0.y + h01 * to.y,
    };
    onFrame(P, t);
    if (t < 1) raf = requestAnimationFrame(frame);
    else if (onDone) onDone();
  };
  raf = requestAnimationFrame(frame);
  return { cancel: () => { cancelled = true; cancelAnimationFrame(raf); } };
}

/* 見開きの葉めくりフレーム（ラップ全体の座標系）。
   S: { W, H, leaf: rect, stat: rect, cur, back, under } / P: 角の現在位置 / C: 角の初期位置 */
function drawSpreadFrame(ctx, S, P, C, prog) {
  const { W, H, leaf, stat } = S;
  const dx = C.x - P.x, dy = C.y - P.y;
  const distance = Math.hypot(dx, dy);
  ctx.clearRect(0, 0, W, H);
  // 下敷き: めくる側には次のページ、固定側には現在のページ
  if (S.under) ctx.drawImage(S.under, leaf.x, leaf.y, leaf.w, leaf.h);
  if (S.statImg) ctx.drawImage(S.statImg, stat.x, stat.y, stat.w, stat.h);
  if (distance < CURL.epsilon) {
    ctx.drawImage(S.cur, leaf.x, leaf.y, leaf.w, leaf.h);
    return;
  }
  const n = { x: dx / distance, y: dy / distance };
  const M = { x: (C.x + P.x) / 2, y: (C.y + P.y) / 2 };
  const leafPoly = [
    { x: leaf.x, y: leaf.y }, { x: leaf.x + leaf.w, y: leaf.y },
    { x: leaf.x + leaf.w, y: leaf.y + leaf.h }, { x: leaf.x, y: leaf.y + leaf.h },
  ];
  const amplitude = Math.sin(Math.PI * curlClamp(prog, 0, 1));
  const scaleK = W / Math.max(ctx.canvas.getBoundingClientRect().width || W, 1);
  const radius = curlClamp(CURL.radius * scaleK, 24 * scaleK, 36 * scaleK);
  // 葉の表面（まだめくれていない部分）
  const front = curlHalfPlane(leafPoly, M, n, false);
  if (front.length >= 3) {
    ctx.save();
    curlClipPolygon(ctx, front);
    ctx.drawImage(S.cur, leaf.x, leaf.y, leaf.w, leaf.h);
    const fg = ctx.createLinearGradient(M.x, M.y, M.x + n.x * radius * 1.6, M.y + n.y * radius * 1.6);
    fg.addColorStop(0, "rgba(0,0,0,0.16)");
    fg.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = fg;
    ctx.fillRect(0, 0, W, H);
    ctx.restore();
  }
  const lifted = curlHalfPlane(leafPoly, M, n, true);
  if (lifted.length < 3) return;
  const reflect = (p) => {
    const d = (p.x - M.x) * n.x + (p.y - M.y) * n.y;
    return { x: p.x - 2 * d * n.x, y: p.y - 2 * d * n.y };
  };
  const back = lifted.map(reflect);
  // 落ち影
  if (amplitude > 0) {
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(back[0].x, back[0].y);
    for (let i = 1; i < back.length; i++) ctx.lineTo(back[i].x, back[i].y);
    ctx.closePath();
    ctx.shadowColor = `rgba(0,0,0,${0.36 * amplitude})`;
    ctx.shadowBlur = (18 + 36 * amplitude) * scaleK;
    ctx.shadowOffsetX = -n.x * 14 * scaleK;
    ctx.shadowOffsetY = -n.y * 14 * scaleK;
    ctx.fillStyle = "rgba(0,0,0,0.01)";
    ctx.fill();
    ctx.restore();
  }
  ctx.save();
  curlClipPolygon(ctx, back);
  ctx.fillStyle = "#f1eee6";
  ctx.fillRect(0, 0, W, H);
  ctx.save();
  ctx.transform(
    1 - 2 * n.x * n.x, -2 * n.x * n.y,
    -2 * n.x * n.y, 1 - 2 * n.y * n.y,
    2 * n.x * (n.x * M.x + n.y * M.y), 2 * n.y * (n.x * M.x + n.y * M.y)
  );
  // 裏ページは反射に左右反転を重ね、着地時に正しい向きで読めるようにする
  ctx.translate(2 * leaf.x + leaf.w, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(S.back, leaf.x, leaf.y, leaf.w, leaf.h);
  ctx.restore();
  ctx.fillStyle = "rgba(241,238,230,0.08)";
  ctx.fillRect(0, 0, W, H);
  const grad = ctx.createLinearGradient(M.x, M.y, M.x - n.x * radius * 2, M.y - n.y * radius * 2);
  grad.addColorStop(0, "rgba(0,0,0,0.22)");
  grad.addColorStop(0.28, "rgba(255,255,255,0.24)");
  grad.addColorStop(0.70, "rgba(0,0,0,0.06)");
  grad.addColorStop(1, "rgba(0,0,0,0.18)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);
  ctx.restore();
}

/* 見開きターンの素材と幾何を用意する（タップ・ドラッグ共通）。
   戻り値: { draw(P), C, endP, leafRect, targetIdx, dispose() } または null（スライドへ倒す） */
async function createSpreadTurn(R, delta) {
  const dir = R.book.direction || "ltr";
  currentSlot(R);
  const curSlot = R.slots[R.slotIdx];
  const targetIdx = R.slotIdx + delta;
  const targetSlot = R.slots[targetIdx];
  if (!curSlot || !targetSlot || curSlot.pages.length !== 2 || targetSlot.pages.length !== 2) return null;
  const root = document.getElementById("reader");
  const stage = root?.querySelector(".reader-stage");
  const wrap = root?.querySelector(".slot-wrap");
  if (!stage || !wrap) return null;
  const cells = [...wrap.querySelectorAll(".slot-page")];
  if (cells.length !== 2) return null;
  const shown = cells.map((c) => c.querySelector("canvas"));
  if (shown.some((c) => !c || !c.width)) return null;
  const wr = wrap.getBoundingClientRect();
  const sr = stage.getBoundingClientRect();
  const rectsCss = shown.map((c) => { const r = c.getBoundingClientRect(); return { x: r.left - wr.left, y: r.top - wr.top, w: r.width, h: r.height }; });
  const k = shown[0].width / Math.max(rectsCss[0].w, 1);
  const rects = rectsCss.map((r) => ({ x: r.x * k, y: r.y * k, w: r.w * k, h: r.h * k }));
  const W = Math.round(wr.width * k), H = Math.round(wr.height * k);
  const forward = delta > 0;
  const leafIdx = forward ? (dir === "ltr" ? 1 : 0) : (dir === "ltr" ? 0 : 1);
  const statIdx = 1 - leafIdx;
  const tgtDisp = dir === "rtl" ? [...targetSlot.pages].reverse() : [...targetSlot.pages];
  const backPhys = tgtDisp[statIdx];
  const underPhys = tgtDisp[leafIdx];
  // 裏・下敷きは遷移先スロットのズーム計画で描く（確定後の静止画と寸法を一致させ、着地で跳ねさせない）
  const plan = await computeZoomPlan(R, targetSlot);
  const planOf = (phys) => plan.pages.find((p) => p.phys === phys);
  let back = null, under = null;
  back = cacheGet(R, backPhys, plan) || await renderPageCanvas(R, backPhys, { fitScale: plan.S, density: plan.D, frac: planOf(backPhys)?.frac ?? null }).catch(() => null);
  under = cacheGet(R, underPhys, plan) || await renderPageCanvas(R, underPhys, { fitScale: plan.S, density: plan.D, frac: planOf(underPhys)?.frac ?? null }).catch(() => null);
  if (back) { back._inUse = true; cachePut(R, backPhys, back, plan); }
  if (under) { under._inUse = true; cachePut(R, underPhys, under, plan); }
  if (!back || !under || R.closed) { if (back) back._inUse = false; if (under) under._inUse = false; return null; }
  const overlay = document.createElement("canvas");
  overlay.id = "curlCanvas";
  overlay.className = "turn-canvas";
  overlay.width = W; overlay.height = H;
  overlay.setAttribute("aria-hidden", "true");
  overlay.style.left = (wr.left - sr.left) + "px";
  overlay.style.top = (wr.top - sr.top) + "px";
  overlay.style.width = wr.width + "px";
  overlay.style.height = wr.height + "px";
  const cs = getComputedStyle(shown[leafIdx]);
  if (cs.filter && cs.filter !== "none") overlay.style.filter = cs.filter;
  stage.appendChild(overlay);
  const leaf = rects[leafIdx], stat = rects[statIdx];
  const S = { W, H, leaf, stat, cur: shown[leafIdx], statImg: shown[statIdx], back, under };
  const spineX = (rects[0].x + rects[0].w + rects[1].x) / 2;
  const turn = {
    S, overlay, leaf, targetIdx,
    wrapRectCss: wr,
    scaleK: k,
    corner(top) { return { x: leafIdx === 1 ? leaf.x + leaf.w : leaf.x, y: top ? leaf.y : leaf.y + leaf.h }; },
    endFor(C, top) { return { x: 2 * spineX - C.x + (leafIdx === 1 ? -1 : 1) * leaf.w * 0.12, y: top ? leaf.y + leaf.h * 0.42 : leaf.y + leaf.h * 0.58 }; },
    prog(P, C) { return curlClamp(Math.abs(P.x - C.x) / (2 * leaf.w), 0, 1); },
    draw(P, C) { drawSpreadFrame(overlay.getContext("2d"), S, P, C, turn.prog(P, C)); },
    dispose() { overlay.remove(); back._inUse = false; under._inUse = false; },
  };
  return turn;
}

/* 見開きのタップ送り（カール）。素材が揃わない時はスライドへ倒す */
function animateSpreadTurn(R, targetIdx, delta, rapid = false) {
  const gen = (R.turnGen = (R.turnGen || 0) + 1);
  let settled = false;
  let rushIt = null;
  R.turnAnim = { finish: () => {
    if (settled) return;
    if (rushIt) { rushIt(); return; }
    settled = true; R.turnAnim = null;
    goToSlot(R, targetIdx, { explicit: true, fromTurn: true });
  } };
  createSpreadTurn(R, delta).then((turn) => {
    if (settled) return;
    if (gen !== R.turnGen || R.closed || !turn) {
      settled = true;
      if (turn) turn.dispose();
      if (!R.closed && gen === R.turnGen) { R.turnAnim = null; animateSlotSlide(R, targetIdx, delta, rapid); }
      return;
    }
    const top = delta <= 0;
    const C = turn.corner(top);
    const end = turn.endFor(C, top);
    const duration = rapid ? 200 : 340;
    let raf = 0;
    let lastP = { ...C };
    const finalCommit = () => {
      if (settled) return;
      settled = true;
      cancelAnimationFrame(raf);
      turn.dispose();
      R.turnAnim = null;
      goToSlot(R, targetIdx, { explicit: true, fromTurn: true });
    };
    rushIt = () => {
      cancelAnimationFrame(raf);
      const fromP = { ...lastP };
      leafTween({ from: fromP, to: end, v0: { x: 0, y: 0 }, dur: 0.11,
        onFrame: (P2) => { lastP = P2; turn.draw(P2, C); },
        onDone: () => finalCommit() });
      R.turnAnim = { finish: () => finalCommit() };
    };
    R.turnAnim = { finish: () => { if (!settled) rushIt(); } };
    const t0 = performance.now();
    const frame = (now) => {
      if (settled) return;
      const t = Math.min(1, (now - t0) / duration);
      const e = curlEase(t);
      lastP = {
        x: C.x + (end.x - C.x) * e,
        y: C.y + (end.y - C.y) * e + Math.sin(e * Math.PI) * (top ? turn.leaf.h * 0.04 : -turn.leaf.h * 0.04),
      };
      turn.draw(lastP, C);
      if (t < 1) raf = requestAnimationFrame(frame);
      else finalCommit();
    };
    raf = requestAnimationFrame(frame);
  }).catch(() => { if (!settled) { settled = true; R.turnAnim = null; animateSlotSlide(R, targetIdx, delta, rapid); } });
}

/* 送りアニメーション用の対象ページ描画: 対象 Slot のズーム計画で描き、
   確定後の静止画（renderSlot の計画）と寸法・倍率を一致させる */
async function renderTargetForTurn(R, phys) {
  const idx = pages.slotIndexOf(R.slots, phys, R.ctx.V);
  const slot = idx >= 0 ? R.slots[idx] : null;
  if (!slot) return renderPageCanvas(R, phys);
  const plan = await computeZoomPlan(R, slot);
  const pp = plan.pages.find((p) => p.phys === phys);
  const hit = cacheGet(R, phys, plan);
  if (hit) return hit;
  const c = await renderPageCanvas(R, phys, { fitScale: plan.S, density: plan.D, frac: pp ? pp.frac : null });
  if (c) cachePut(R, phys, c, plan);
  return c;
}

function animateTurn(R, target, delta, tap, mode, rapid = false) {
  return new Promise((resolve) => {
    const root = document.getElementById("reader");
    const stage = root?.querySelector(".reader-stage");
    const canvas = root?.querySelector("#pageCanvas");
    if (!stage || !canvas || !canvas.width) return resolve(false);
    // 送りごとの世代。準備（対象ページ描画）中でも finish() で即確定でき、
    // 古い世代の結果は破棄する（Codex r4 #8）
    const gen = (R.turnGen = (R.turnGen || 0) + 1);
    let settled = false;
    let commitWith = null;
    R.turnAnim = { finish: () => {
      if (settled) return;
      if (commitWith) { commitWith(); return; }
      settled = true;
      R.turnAnim = null;
      goTo(R, target, { explicit: true, fromTurn: true });
      resolve(true);
    } };
    renderTargetForTurn(R, target).then((nxt) => {
      if (settled) return; // finish() で確定済み
      if (gen !== R.turnGen || R.closed) { settled = true; return resolve(null); } // 古い世代は破棄
      // 寸法が大きく違う時だけ諦める（トリミングで数%ずれる程度なら描画時に合わせて続行する）
      if (!nxt || Math.abs(nxt.width - canvas.width) > Math.max(3, canvas.width * 0.03) || Math.abs(nxt.height - canvas.height) > Math.max(3, canvas.height * 0.03)) { settled = true; R.turnAnim = null; return resolve(false); }
      nxt._inUse = true; // アニメーション中はキャッシュ破棄から守る（finalCommit で解除）
      // アニメーション専用の縮小コピー: ページ幅フィットでは原寸 canvas が数倍に膨らみ、
      // 毎フレームの drawImage が送り全体を律速する。動きの間だけ解像度を落とし、
      // 確定後の静止画は原寸のままにする（鮮明さの条件は静止画側で守る）
      let curImg = canvas, nxtImg = nxt;
      let W = canvas.width, H = canvas.height;
      if (W > 1200) {
        const f = 1200 / W;
        const mkCopy = (src) => {
          const cc = document.createElement("canvas");
          cc.width = Math.round(canvas.width * f); cc.height = Math.round(canvas.height * f);
          cc.getContext("2d").drawImage(src, 0, 0, cc.width, cc.height);
          return cc;
        };
        curImg = mkCopy(canvas); nxtImg = mkCopy(nxt);
        W = curImg.width; H = curImg.height;
      }
      const overlay = document.createElement("canvas");
      overlay.id = "curlCanvas";
      overlay.width = W; overlay.height = H;
      overlay.setAttribute("aria-hidden", "true");
      const cr = canvas.getBoundingClientRect();
      const sr = stage.getBoundingClientRect();
      overlay.style.left = (cr.left - sr.left) + "px";
      overlay.style.top = (cr.top - sr.top) + "px";
      overlay.style.width = cr.width + "px";
      overlay.style.height = cr.height + "px";
      const cs = getComputedStyle(canvas);
      if (cs.filter && cs.filter !== "none") overlay.style.filter = cs.filter; // 紙モードを送り側にも揃える
      stage.appendChild(overlay);
      const ctx = overlay.getContext("2d");
      const dir = R.book.direction || "ltr";
      const forward = delta > 0;
      const side = forward ? (dir === "rtl" ? "left" : "right") : (dir === "rtl" ? "right" : "left");
      const top = tap ? tap.y < tap.h * 0.45 : false;
      const edge = tap ? (side === "right" ? tap.x > tap.w * 0.82 : tap.x < tap.w * 0.18) : false;
      // 応答感を優先して短めに。連続タップの2回目は高速送りとして更に縮める（Neon r4 3-2）
      let duration = tap ? (edge ? 220 : 330) : 300;
      if (rapid) duration = Math.max(140, Math.round(duration * 0.55));
      // 大判 canvas ではフレーム単価が高いため、送りアニメーションを短めにする（動作優先）
      if (canvas.width * canvas.height > 4_000_000) duration = Math.min(duration, 220);
      const C = { x: side === "right" ? W : 0, y: top ? 0 : H };
      const end = { x: side === "right" ? -W * 0.12 : W * 1.12, y: top ? H * 0.42 : H * 0.58 };
      let raf = 0;
      let lastP = { ...C };
      let lastProg = 0;
      const finalCommit = () => {
        if (settled) return;
        settled = true;
        cancelAnimationFrame(raf);
        overlay.remove();
        R.turnAnim = null;
        nxt._inUse = false;
        goTo(R, target, { explicit: true, preCanvas: nxt, fromTurn: true });
        resolve(true);
      };
      // 途中で次の操作が来てもパッと消さず、残りを短く描き切ってから確定する（ラウンド8: 動作改善）
      commitWith = () => {
        if (settled) return;
        cancelAnimationFrame(raf);
        const fromP = { ...lastP }, fromProg = lastProg;
        const tw = leafTween({ from: fromP, to: end, v0: { x: 0, y: 0 }, dur: 0.11,
          onFrame: (P2, tt) => {
            const prog = fromProg + (1 - fromProg) * tt;
            if (mode === "slide") drawSlideFrame(ctx, curImg, nxtImg, prog, side, W, H);
            else drawCurlFrame(ctx, curImg, nxtImg, P2, C, W, H, prog);
          },
          onDone: () => finalCommit() });
        R.turnAnim = { finish: () => { tw.cancel(); finalCommit(); } };
      };
      R.turnAnim = { finish: commitWith };
      const frame = (now) => {
        const t = Math.min(1, (now - t0) / duration);
        const e = curlEase(t);
        lastProg = e;
        if (mode === "slide") drawSlideFrame(ctx, curImg, nxtImg, e, side, W, H);
        else {
          lastP = {
            x: C.x + (end.x - C.x) * e,
            y: C.y + (end.y - C.y) * e + Math.sin(e * Math.PI) * (top ? H * 0.04 : -H * 0.04),
          };
          drawCurlFrame(ctx, curImg, nxtImg, lastP, C, W, H, e);
        }
        if (t < 1) raf = requestAnimationFrame(frame);
        else finalCommit();
      };
      const t0 = performance.now();
      raf = requestAnimationFrame(frame);
    }).catch(() => { if (!settled) { settled = true; if (gen === R.turnGen) R.turnAnim = null; resolve(false); } });
  });
}

/* ---------- ページカールの描画（ラウンド7: Codex 制作の新ジオメトリ） ---------- */
const CURL = {
  activation: 8,
  edgeFraction: 0.34,
  velocityWindow: 100,
  velocityLimit: 3000,
  radius: 30,
  epsilon: 0.01,
};

function curlClamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/* CSS cubic-bezier(0.22, 1, 0.36, 1) */
function curlEase(x) {
  const x1 = 0.22, x2 = 0.36;
  const y1 = 1, y2 = 1;
  const bez = (t, a, b) =>
    3 * (1 - t) * (1 - t) * t * a +
    3 * (1 - t) * t * t * b +
    t * t * t;
  let lo = 0, hi = 1, t = x;
  for (let i = 0; i < 12; i++) {
    t = (lo + hi) / 2;
    if (bez(t, x1, x2) < x) lo = t;
    else hi = t;
  }
  return bez(t, y1, y2);
}

function curlClipPolygon(ctx, points) {
  if (!points.length) return;
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) {
    ctx.lineTo(points[i].x, points[i].y);
  }
  ctx.closePath();
  ctx.clip();
}

/* Keep points where n·(p-M) has the requested sign. */
function curlHalfPlane(poly, M, n, positive) {
  const value = (p) => (p.x - M.x) * n.x + (p.y - M.y) * n.y;
  const inside = (v) => positive ? v >= -1e-7 : v <= 1e-7;
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const va = value(a);
    const vb = value(b);
    const ia = inside(va);
    const ib = inside(vb);
    if (ia) out.push(a);
    if (ia !== ib) {
      const t = va / (va - vb);
      out.push({
        x: a.x + (b.x - a.x) * t,
        y: a.y + (b.y - a.y) * t,
      });
    }
  }
  return out;
}

function drawCurlFrame(ctx, cur, nxt, P, C, W, H, prog, backImg = null) {
  const t = curlClamp(prog, 0, 1);
  const dx = C.x - P.x;
  const dy = C.y - P.y;
  const distance = Math.hypot(dx, dy);

  ctx.clearRect(0, 0, W, H);
  ctx.drawImage(nxt, 0, 0, W, H);
  ctx.fillStyle = `rgba(0,0,0,${0.14 * (1 - t)})`;
  ctx.fillRect(0, 0, W, H);

  if (distance < CURL.epsilon) {
    ctx.drawImage(cur, 0, 0, W, H);
    return;
  }

  const n = { x: dx / distance, y: dy / distance };
  const M = { x: (C.x + P.x) / 2, y: (C.y + P.y) / 2 };
  const rect = [
    { x: 0, y: 0 }, { x: W, y: 0 },
    { x: W, y: H }, { x: 0, y: H },
  ];

  // 画面上の、まだめくられていない表面。
  const front = curlHalfPlane(rect, M, n, false);
  if (front.length >= 3) {
    ctx.save();
    curlClipPolygon(ctx, front);
    ctx.drawImage(cur, 0, 0, W, H);
    ctx.restore();
  }

  // 折り返した領域を折り線で鏡映し、画面内にクリップする。
  const lifted = curlHalfPlane(rect, M, n, true);
  if (lifted.length < 3) return;
  const reflect = p => {
    const d = (p.x - M.x) * n.x + (p.y - M.y) * n.y;
    return { x: p.x - 2 * d * n.x, y: p.y - 2 * d * n.y };
  };
  const back = lifted.map(reflect);
  const amplitude = Math.sin(Math.PI * t);
  const scale = W / Math.max(ctx.canvas.getBoundingClientRect().width || W, 1);
  const shadowWidth = (18 + 36 * amplitude) * scale;
  const radius = curlClamp(CURL.radius * scale, 24 * scale, 36 * scale);

  // 落ち影。折り返し面の周囲に投影する。
  if (amplitude > 0) {
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(back[0].x, back[0].y);
    for (let i = 1; i < back.length; i++) ctx.lineTo(back[i].x, back[i].y);
    ctx.closePath();
    ctx.shadowColor = `rgba(0,0,0,${0.36 * amplitude})`;
    ctx.shadowBlur = shadowWidth;
    ctx.shadowOffsetX = -n.x * shadowWidth * 0.25;
    ctx.shadowOffsetY = -n.y * shadowWidth * 0.25;
    ctx.fillStyle = "rgba(0,0,0,0.01)";
    ctx.fill();
    ctx.restore();
  }

  ctx.save();
  curlClipPolygon(ctx, back);

  // 裏面: 実物の裏ページがある場合（見開き）はそれを正しい向きで見せ、
  // 無い場合（単ページ）は鏡像の表面を裏写り 15% で残す。紙色のベールを重ねる。
  ctx.fillStyle = "#f1eee6";
  ctx.fillRect(0, 0, W, H);
  ctx.save();
  ctx.transform(
    1 - 2 * n.x * n.x,
    -2 * n.x * n.y,
    -2 * n.x * n.y,
    1 - 2 * n.y * n.y,
    2 * n.x * (n.x * M.x + n.y * M.y),
    2 * n.y * (n.x * M.x + n.y * M.y)
  );
  if (backImg) {
    ctx.translate(W, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(backImg, 0, 0, W, H);
  } else {
    ctx.globalAlpha = 0.15;
    ctx.drawImage(cur, 0, 0, W, H);
  }
  ctx.restore();
  if (backImg) { ctx.fillStyle = "rgba(241,238,230,0.08)"; ctx.fillRect(0, 0, W, H); }

  // 折り線の裏側に円筒ロールを近似する。
  const grad = ctx.createLinearGradient(
    M.x, M.y,
    M.x - n.x * radius * 2,
    M.y - n.y * radius * 2
  );
  grad.addColorStop(0, "rgba(0,0,0,0.22)");
  grad.addColorStop(0.28, "rgba(255,255,255,0.24)");
  grad.addColorStop(0.70, "rgba(0,0,0,0.06)");
  grad.addColorStop(1, "rgba(0,0,0,0.18)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);
  ctx.restore();
}

/*
 * drag:
 *   { stage, side, target, clientX, clientY, samples, cornerY }
 *
 * canvas の取得中も session は存在し、move/end を受け付ける。
 * 両画像が揃うまで描画もページ確定も行わない。
 */

function drawSlideFrame(ctx, cur, nxt, e, side, W, H) {
  ctx.clearRect(0, 0, W, H);
  ctx.drawImage(cur, 0, 0);
  const w = Math.max(0, e * W);
  ctx.save();
  ctx.beginPath();
  if (side === "right") ctx.rect(W - w, 0, w, H);
  else ctx.rect(0, 0, w, H);
  ctx.clip();
  ctx.drawImage(nxt, 0, 0, W, H);
  ctx.restore();
  // 先行端の影
  const edgeX = side === "right" ? W - w : w;
  const g = ctx.createLinearGradient(edgeX - (side === "right" ? 0 : 18), 0, edgeX + (side === "right" ? 18 : 0), 0);
  if (side === "right") { g.addColorStop(0, "rgba(0,0,0,0)"); g.addColorStop(1, "rgba(0,0,0,0.28)"); }
  else { g.addColorStop(0, "rgba(0,0,0,0.28)"); g.addColorStop(1, "rgba(0,0,0,0)"); }
  ctx.fillStyle = g;
  ctx.fillRect(Math.min(edgeX, edgeX - (side === "right" ? 0 : 18)), 0, 18, H);
}

/* ---------- 見開きのスライド送り ----------
   現在 Slot と次の Slot を横に並べ、読み方向へ流して切り替える。
   中断（次の操作）では finish() で即確定する（turnAnim と同じ契約）。 */
function animateSlotSlide(R, targetIdx, delta, rapid = false) {
  const root = document.getElementById("reader");
  const stage = root?.querySelector(".reader-stage");
  const wrap = root?.querySelector(".slot-wrap");
  const targetSlot = R.slots[targetIdx];
  if (!stage || !wrap || !targetSlot) { goToSlot(R, targetIdx, { explicit: true }); return; }
  const gen = (R.turnGen = (R.turnGen || 0) + 1);
  let settled = false;
  let commitWith = null;
  R.turnAnim = { finish: () => {
    if (settled) return;
    if (commitWith) { commitWith(); return; }
    settled = true; R.turnAnim = null;
    goToSlot(R, targetIdx, { explicit: true, fromTurn: true });
  } };
  (async () => {
    const plan = await computeZoomPlan(R, targetSlot);
    return Promise.all(targetSlot.pages.map(async (phys) => {
      const pp = plan.pages.find((p) => p.phys === phys);
      const hit = cacheGet(R, phys, plan);
      if (hit) { hit._inUse = true; return hit; }
      const c = await renderPageCanvas(R, phys, { fitScale: plan.S, density: plan.D, frac: pp ? pp.frac : null }).catch(() => null);
      if (c) { c._inUse = true; cachePut(R, phys, c, plan); }
      return c;
    }));
  })().then((canvases) => {
    const release = () => { for (const c of canvases) if (c) c._inUse = false; };
    if (settled) { release(); return; }
    if (gen !== R.turnGen || R.closed) { settled = true; release(); return; }
    if (canvases.some((c) => !c)) { settled = true; R.turnAnim = null; release(); goToSlot(R, targetIdx, { explicit: true, fromTurn: true }); return; }
    const dir = R.book.direction || "ltr";
    const stageW = stage.clientWidth;
    const moveLeft = (dir === "ltr") === (delta > 0); // 次へ: LTR は左へ流れ、RTL は右へ流れる
    const anim = document.createElement("div");
    anim.className = "slot-anim";
    const dpr = Math.min(window.devicePixelRatio || 1, 2); // 基準値（各 canvas の _cap があればそちらを優先）
    const mkGroup = (pairs) => {
      const g = document.createElement("div");
      g.className = "slot-wrap slot-group";
      g.dataset.mode = R.mode;
      for (const [phys, srcCanvas] of pairs) {
        const cell = document.createElement("div");
        cell.className = "slot-page";
        const cc = document.createElement("canvas");
        cc.width = srcCanvas.width; cc.height = srcCanvas.height;
        const cap = srcCanvas._cap || dpr;
        cc.style.width = Math.floor(srcCanvas.width / cap) + "px";
        cc.style.height = Math.floor(srcCanvas.height / cap) + "px";
        cc.getContext("2d").drawImage(srcCanvas, 0, 0);
        cell.appendChild(cc);
        g.appendChild(cell);
      }
      return g;
    };
    // 現在グループ: 表示中の canvas を複写する
    const curPairs = [...wrap.querySelectorAll(".slot-page")].map((cell) => {
      const c = cell.querySelector("canvas");
      return [Number(cell.dataset.phys), c];
    }).filter(([, c]) => !!c);
    const tgtDisplay = dir === "rtl" ? [...targetSlot.pages].reverse() : [...targetSlot.pages];
    const tgtPairs = tgtDisplay.map((phys) => [phys, canvases[targetSlot.pages.indexOf(phys)]]);
    const curGroup = mkGroup(curPairs);
    const tgtGroup = mkGroup(tgtPairs);
    release(); // ここからは複写した canvas だけを使うので、元の保護を解く
    if (moveLeft) anim.append(curGroup, tgtGroup); else anim.append(tgtGroup, curGroup);
    stage.appendChild(anim);
    const from = moveLeft ? "translateX(0px)" : `translateX(${-stageW}px)`;
    const to = moveLeft ? `translateX(${-stageW}px)` : "translateX(0px)";
    anim.style.transform = from;
    const wa = anim.animate([{ transform: from }, { transform: to }], { duration: rapid ? 130 : 210, easing: "cubic-bezier(0.32, 0.72, 0, 1)" });
    commitWith = () => {
      if (settled) return;
      settled = true;
      try { wa.cancel(); } catch (_) {}
      anim.remove();
      R.turnAnim = null;
      goToSlot(R, targetIdx, { explicit: true, fromTurn: true });
    };
    R.turnAnim = { finish: commitWith };
    wa.onfinish = () => commitWith();
  });
}

/* ---------- ジェスチャー一元管理（ラウンド10 ズーム） ----------
   アクティブな pointerId の集合と操作状態（カール／パン／ピンチ）を一元管理する。
   終了対象の pointerId は必ず照合する（旧 bindDragCurl は照合せず end() しており、
   別指が離れただけでカールが確定し得た。Codex の罠）。
   - 1本指: 通常時はドラッグカール、拡大中はパン（カール無効化・タップゾーン無効化）
   - 2本指: 2本目が触れたらカールは確定せず取り消してピンチへ遷移
   - 操作中は transform で追従し、確定後に目標倍率で再レンダリングする（ハイブリッド方式）
   - 背景のダブルタップ: ページ全体⇄ページ幅 */
function bindGestures(R, root) {
  const stage = root.querySelector(".reader-stage");
  if (!stage) return;
  const pointers = new Map();
  let drag = null;
  let pinch = null;
  let lastTap = null;

  const stagePoint = (clientX, clientY) => {
    const r = stage.getBoundingClientRect();
    return { x: clientX - r.left, y: clientY - r.top };
  };
  const cancelDragSession = () => {
    if (drag && drag.started && drag.session) {
      R.suppressStepUntil = performance.now() + 150;
      drag.session.end(false, { x: 0, y: 0 }); // 確定せず取り消し（ページを元に戻す）
    }
    drag = null;
  };
  const startPinch = () => {
    cancelDragSession();
    const plan = R.zoomPlan;
    if (!plan || !R.pan || pointers.size !== 2) return;
    const [p1, p2] = [...pointers.values()];
    const c = stagePoint((p1.x + p2.x) / 2, (p1.y + p2.y) / 2);
    pinch = {
      d0: Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y)),
      S0: plan.S,
      focalPdf: { x: (c.x - R.pan.x) / plan.S, y: (c.y - R.pan.y) / plan.S },
      center: c, S: plan.S,
    };
    R.suppressTapUntil = performance.now() + 400;
    zoomLiveLabel(R, plan.S, plan.mode);
  };
  const movePinch = () => {
    if (!pinch || pointers.size !== 2) return;
    const plan = R.zoomPlan;
    if (!plan) return;
    const [p1, p2] = [...pointers.values()];
    const d = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
    let S = pinch.S0 * (d / pinch.d0);
    // マグネット: ページ幅と実寸の近く（±4%）では軽く吸着させる（Neon 仕様）
    for (const target of [fitScale("fit-width", { w: plan.regionW0, h: plan.regionH0 }, plan.vp), ACTUAL_SCALE]) {
      if (Math.abs(S - target) / target < 0.04) { S = target; break; }
    }
    S = Math.min(S, plan.budgetMax * 1.1);
    S = Math.max(S, scaleOfPct(10));
    pinch.S = S;
    const c = stagePoint((p1.x + p2.x) / 2, (p1.y + p2.y) / 2);
    pinch.center = c;
    const surface = R.surface;
    if (surface) {
      // 焦点の PDF 点が指の中心に留まるよう、origin=焦点で translate+scale する
      const fx = pinch.focalPdf.x * pinch.S0, fy = pinch.focalPdf.y * pinch.S0;
      surface.style.transformOrigin = `${fx}px ${fy}px`;
      surface.style.transform = `translate(${c.x - fx}px, ${c.y - fy}px) scale(${S / pinch.S0})`;
    }
    zoomLiveLabel(R, S, "manual");
  };
  const endPinch = (commit) => {
    if (!pinch) return;
    const p = pinch; pinch = null;
    const plan = R.zoomPlan;
    if (R.surface) applySurfaceTransform(R); // プレビューを通常表示へ戻す（確定時は再描画で置き換わる）
    if (!commit || !plan) return;
    const S = clampManualScale(p.S, plan.budgetMax);
    R.zoom = { mode: "manual", scale: S };
    saveZoomPref(R);
    // 焦点の PDF 点が、指を離した位置に留まるようパンを指定して再描画する
    R.panOverride = { x: p.center.x - p.focalPdf.x * S, y: p.center.y - p.focalPdf.y * S };
    renderSlot(R, { keepPan: true });
    showZoomPill(R);
  };

  stage.addEventListener("pointerdown", (e) => {
    if (R.closed || !R.pdf || R.scrollMode) return; // 縦スクロール中はネイティブスクロールに任せる
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) { startPinch(); return; }
    if (pointers.size > 2) { cancelDragSession(); return; }
    drag = { x0: e.clientX, y0: e.clientY, pointerId: e.pointerId, session: null, started: false, panning: false, lastX: e.clientX, lastY: e.clientY, samples: [{ x: e.clientX, y: e.clientY, t: performance.now() }], panStart: R.pan ? { ...R.pan } : null };
  });
  const onMove = (e) => {
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch) { movePinch(); return; }
    if (!drag || e.pointerId !== drag.pointerId) return;
    drag.lastX = e.clientX; drag.lastY = e.clientY;
    drag.samples.push({ x: e.clientX, y: e.clientY, t: performance.now() });
    if (drag.samples.length > 14) drag.samples.shift();
    const dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
    if (drag.panning) {
      const plan = R.zoomPlan;
      if (plan && drag.panStart) {
        R.pan = clampPan(plan.vp, { w: plan.contentW, h: plan.contentH }, drag.panStart.x + dx, drag.panStart.y + dy);
        applySurfaceTransform(R);
      }
      return;
    }
    if (!drag.started) {
      if (isZoomed(R)) {
        if (Math.hypot(dx, dy) < 10) return;
        // 拡大中はカールを無効化してパンを優先する
        drag.panning = true;
        R.suppressTapUntil = performance.now() + 350;
        return;
      }
      if (Math.abs(dx) < 14 || Math.abs(dx) < Math.abs(dy) * 1.2) return;
      if (pageTurnMode() !== "curl" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) { drag = null; return; }
      drag.started = true;
      drag.session = R.mode === "spread" ? startDragSpread(R, drag, dx) : startDragCurl(R, drag, dx);
      if (!drag.session) { drag = null; return; }
    }
    drag.session.move(e.clientX, e.clientY);
  };
  const onUp = (e) => {
    const wasPinch = !!pinch;
    pointers.delete(e.pointerId);
    if (wasPinch) {
      if (pointers.size < 2) {
        endPinch(true);
        // 残った指はパンの新しい起点にする（座標が跳ねないように作り直す）
        if (pointers.size === 1 && !drag) {
          const [id, pos] = [...pointers.entries()][0];
          drag = { x0: pos.x, y0: pos.y, pointerId: id, session: null, started: false, panning: isZoomed(R), lastX: pos.x, lastY: pos.y, samples: [], panStart: R.pan ? { ...R.pan } : null };
        }
      }
      return;
    }
    if (!drag || e.pointerId !== drag.pointerId) return;
    const d = drag; drag = null;
    if (d.panning) { R.suppressTapUntil = performance.now() + 350; return; }
    if (d.started && d.session) {
      R.suppressStepUntil = performance.now() + 150;
      // 直近100msの速度ベクトル（CSS px/s）。確定判定と終了アニメの初速はセッション側が持つ。
      const v = { x: 0, y: 0 };
      const now = performance.now();
      const recent = (d.samples || []).filter((s) => now - s.t <= 100);
      if (recent.length >= 2) {
        const a = recent[0], b = recent[recent.length - 1];
        if (b.t > a.t) { v.x = (b.x - a.x) / (b.t - a.t) * 1000; v.y = (b.y - a.y) / (b.t - a.t) * 1000; }
      }
      if (Math.abs(d.lastX - d.x0) > stage.clientWidth * 0.2 && !root.classList.contains("hud-hidden")) hideHud(R, root); // めくれたら UI も引っ込める
      d.session.end(true, v);
      return;
    }
    // 背景（ゾーン・ボタン以外）のタップ: ダブルタップでフィット切替
    if (typeof e.target?.closest === "function" && !e.target.closest(".tapzone, button, input, .reader-foot, .reader-bar, .zoom-menu")) {
      const now = performance.now();
      if (lastTap && now - lastTap.t < 320 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 48) {
        lastTap = null;
        toggleFitByDoubleTap(R);
      } else {
        lastTap = { t: now, x: e.clientX, y: e.clientY };
      }
    }
  };
  const onCancel = (e) => {
    pointers.delete(e.pointerId);
    if (pinch && pointers.size < 2) endPinch(false);
    if (drag && e.pointerId === drag.pointerId) {
      const d = drag; drag = null;
      if (d.started && d.session) {
        R.suppressStepUntil = performance.now() + 150;
        d.session.end(false, { x: 0, y: 0 });
      }
    }
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onCancel);
  R.gestCleanup = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
  };
}

function startDragCurl(R, drag, dx) {
  const dir = R.book.direction || "ltr";
  const forward = dir === "rtl" ? dx > 0 : dx < 0;
  const delta = forward ? 1 : -1;
  currentSlot(R);
  const targetSlot = R.slots[R.slotIdx + delta];
  const stage = document.querySelector(".reader-stage");
  const canvas = document.querySelector("#pageCanvas");
  if (!targetSlot || targetSlot.pages.length !== 1 || !stage || !canvas || !canvas.width) return null;
  const target = targetSlot.pages[0];
  const W = canvas.width, H = canvas.height;
  const side = forward ? (dir === "rtl" ? "left" : "right") : (dir === "rtl" ? "right" : "left");
  const top = drag.y0 - stage.getBoundingClientRect().top < stage.clientHeight * 0.5;
  const C = { x: side === "right" ? W : 0, y: top ? 0 : H };
  const endP = { x: side === "right" ? -W * 0.12 : W * 1.12, y: top ? H * 0.42 : H * 0.58 };
  const session = { overlay: null, nxt: null, P: { ...C }, targetP: { ...C }, raf: 0, lastT: 0, dragging: true, done: false, unavailable: false, prog: 0, pendingEnd: null };
  { // ドラッグ開始時の指位置（確定判定は絶対位置でなく開始点からの変位で測る）
    const cr = canvas.getBoundingClientRect();
    session.startFinger = {
      x: (drag.x0 - cr.left) * (W / Math.max(cr.width, 1)),
      y: (drag.y0 - cr.top) * (H / Math.max(cr.height, 1)),
    };
  }
  renderTargetForTurn(R, target).then((nxt) => {
    if (session.done || R.closed) return;
    // トリミング量はページごとに数%ずれるのが普通なので、描画時に伸縮して続行する。
    // 大きく違う時（2割超）だけカール表現を諦めるが、ページ送り自体は end() で必ず行う。
    if (!nxt || Math.abs(nxt.width - W) > W * 0.2 || Math.abs(nxt.height - H) > H * 0.2) { session.unavailable = true; return; }
    nxt._inUse = true; // ドラッグ中はキャッシュ破棄から守る（runEnd の cleanup で解除）
    session.nxt = nxt;
    if (session.pendingEnd) { const pe = session.pendingEnd; session.pendingEnd = null; session.runEnd(pe.commit, pe.v); return; }
    const overlay = document.createElement("canvas");
    overlay.id = "curlCanvas";
    overlay.className = "turn-canvas";
    overlay.width = W; overlay.height = H;
    overlay.setAttribute("aria-hidden", "true");
    const cr = canvas.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    overlay.style.left = (cr.left - sr.left) + "px";
    overlay.style.top = (cr.top - sr.top) + "px";
    overlay.style.width = cr.width + "px";
    overlay.style.height = cr.height + "px";
    const cs = getComputedStyle(canvas);
    if (cs.filter && cs.filter !== "none") overlay.style.filter = cs.filter;
    stage.appendChild(overlay);
    session.overlay = overlay;
    session.draw();
    session.kick();
  }).catch(() => { session.unavailable = true; });
  session.draw = () => {
    if (!session.overlay || !session.nxt) return;
    const ctx = session.overlay.getContext("2d");
    const prog = Math.min(1, Math.hypot(session.P.x - C.x, session.P.y - C.y) / (W * 1.1));
    session.prog = prog;
    drawCurlFrame(ctx, canvas, session.nxt, session.P, C, W, H, prog);
  };
  // 指への追従は rAF に集約し、紙のしなりとして少し遅れて付いてくる（時間定数 65ms）
  session.kick = () => {
    if (session.raf || session.done) return;
    const loop = (now) => {
      session.raf = 0;
      if (session.done) return;
      const dt = Math.min(50, now - (session.lastT || now));
      session.lastT = now;
      const k = 1 - Math.exp(-dt / 65);
      session.P.x += (session.targetP.x - session.P.x) * k;
      session.P.y += (session.targetP.y - session.P.y) * k;
      session.draw();
      if (session.dragging) session.raf = requestAnimationFrame(loop);
    };
    session.raf = requestAnimationFrame(loop);
  };
  session.move = (clientX, clientY) => {
    const cr = canvas.getBoundingClientRect();
    session.targetP = {
      x: Math.min(Math.max((clientX - cr.left) * (W / cr.width), 0), W),
      y: Math.min(Math.max((clientY - cr.top) * (H / cr.height), 0), H),
    };
    session.kick();
  };
  session.end = (commitHint, v = { x: 0, y: 0 }) => {
    if (session.done) return;
    session.dragging = false;
    if (session.raf) { cancelAnimationFrame(session.raf); session.raf = 0; }
    // 速度予測で確定判定する（投影進捗 > 0.38 または内向きフリック。外向きの強いフリックは戻す）
    const cr0 = canvas.getBoundingClientRect();
    const vCx = v.x * (W / Math.max(cr0.width, 1));
    const inwardV = side === "right" ? -vCx : vCx;
    const flick = 480 * (W / Math.max(cr0.width, 1));
    const dispInward = side === "right" ? session.startFinger.x - session.P.x : session.P.x - session.startFinger.x;
    const progD = curlClamp(dispInward / (W * 0.6), 0, 1);
    const projected = progD + Math.max(0, inwardV) / W * 0.18;
    let commit = Boolean(commitHint) && (projected > 0.38 || inwardV > flick);
    if (inwardV < -flick) commit = false;
    if (!session.nxt && !session.unavailable) { session.pendingEnd = { commit, v }; return; }
    session.runEnd(commit, v);
  };
  session.runEnd = (commit, v = { x: 0, y: 0 }) => {
    if (session.done) return;
    session.done = true;
    const cleanup = () => { if (session.overlay) session.overlay.remove(); if (session.nxt) session.nxt._inUse = false; };
    if (!session.overlay || !session.nxt) {
      if (commit) goTo(R, target, { explicit: true });
      cleanup();
      return;
    }
    const cr0 = canvas.getBoundingClientRect();
    const vC = { x: v.x * (W / Math.max(cr0.width, 1)), y: v.y * (H / Math.max(cr0.height, 1)) };
    const to = commit ? endP : C;
    const dist = Math.hypot(to.x - session.P.x, to.y - session.P.y);
    const speed = Math.max(Math.hypot(vC.x, vC.y), 300);
    const dur = curlClamp(dist / speed, commit ? 0.14 : 0.12, commit ? 0.38 : 0.30);
    leafTween({ from: { ...session.P }, to, v0: vC, dur,
      onFrame: (P2) => { session.P = P2; session.draw(); },
      onDone: () => { if (commit) goTo(R, target, { explicit: true, preCanvas: session.nxt }); cleanup(); } });
  };
  return session;
}

/* 見開きのドラッグ追従（葉めくり）。素材準備が非同期のため、離す操作は pendingEnd で保持する */
function startDragSpread(R, drag, dx) {
  const dir = R.book.direction || "ltr";
  const forward = dir === "rtl" ? dx > 0 : dx < 0;
  const delta = forward ? 1 : -1;
  const session = { turn: null, C: null, P: null, targetP: null, raf: 0, lastT: 0, dragging: true, done: false, unavailable: false, prog: 0, pendingEnd: null, top: false };
  createSpreadTurn(R, delta).then((turn) => {
    if (session.done || R.closed) { if (turn) turn.dispose(); return; }
    if (!turn) { session.unavailable = true; if (session.pendingEnd) { const pe = session.pendingEnd; session.pendingEnd = null; session.runEnd(pe.commit, pe.v); } return; }
    session.turn = turn;
    const stage = document.querySelector(".reader-stage");
    session.top = drag.y0 - stage.getBoundingClientRect().top < stage.clientHeight * 0.5;
    session.C = turn.corner(session.top);
    session.P = { ...session.C };
    session.targetP = { ...session.C };
    session.startFinger = {
      x: (drag.x0 - turn.wrapRectCss.left) * turn.scaleK,
      y: (drag.y0 - turn.wrapRectCss.top) * turn.scaleK,
    };
    if (session.pendingEnd) { const pe = session.pendingEnd; session.pendingEnd = null; session.runEnd(pe.commit, pe.v); return; }
    turn.draw(session.P, session.C);
    session.kick();
  }).catch(() => { session.unavailable = true; });
  session.draw = () => {
    if (!session.turn) return;
    session.prog = session.turn.prog(session.P, session.C);
    session.turn.draw(session.P, session.C);
  };
  session.kick = () => {
    if (session.raf || session.done || !session.turn) return;
    const loop = (now) => {
      session.raf = 0;
      if (session.done || !session.turn) return;
      const dt = Math.min(50, now - (session.lastT || now));
      session.lastT = now;
      const k = 1 - Math.exp(-dt / 65);
      session.P.x += (session.targetP.x - session.P.x) * k;
      session.P.y += (session.targetP.y - session.P.y) * k;
      session.draw();
      if (session.dragging) session.raf = requestAnimationFrame(loop);
    };
    session.raf = requestAnimationFrame(loop);
  };
  session.move = (clientX, clientY) => {
    if (!session.turn) return;
    const wr = session.turn.wrapRectCss;
    session.targetP = {
      x: Math.min(Math.max((clientX - wr.left) * session.turn.scaleK, 0), session.turn.S.W),
      y: Math.min(Math.max((clientY - wr.top) * session.turn.scaleK, 0), session.turn.S.H),
    };
    session.kick();
  };
  session.end = (commitHint, v = { x: 0, y: 0 }) => {
    if (session.done) return;
    session.dragging = false;
    if (session.raf) { cancelAnimationFrame(session.raf); session.raf = 0; }
    if (!session.turn && !session.unavailable) { session.pendingEnd = { commit: commitHint, v }; return; }
    session.runEnd(commitHint, v);
  };
  session.runEnd = (commitHint, v = { x: 0, y: 0 }) => {
    if (session.done) return;
    // 確定判定: 投影進捗とフリック（葉の外端からノド方向への速度）
    let commit = Boolean(commitHint);
    if (session.turn) {
      const leaf = session.turn.leaf;
      const fromRight = session.C.x > leaf.x + leaf.w / 2;
      const inward = fromRight ? -v.x : v.x; // CSS px/s（ノド方向が正）
      const dispInward = fromRight ? session.startFinger.x - session.P.x : session.P.x - session.startFinger.x;
      const progD = curlClamp(dispInward / (leaf.w * 1.2), 0, 1);
      const projected = progD + Math.max(0, inward * session.turn.scaleK) / (2 * leaf.w) * 0.18;
      commit = commit && (projected > 0.38 || inward > 480);
      if (inward < -480) commit = false;
    }
    session.done = true;
    if (!session.turn) { if (commit) { currentSlot(R); const t = R.slots[R.slotIdx + delta]; if (t) goToSlot(R, R.slotIdx + delta, { explicit: true }); } return; }
    const turn = session.turn;
    const to = commit ? turn.endFor(session.C, session.top) : session.C;
    const vC = { x: v.x * turn.scaleK, y: v.y * turn.scaleK };
    const dist = Math.hypot(to.x - session.P.x, to.y - session.P.y);
    const speed = Math.max(Math.hypot(vC.x, vC.y), 300);
    const dur = curlClamp(dist / speed, commit ? 0.14 : 0.12, commit ? 0.38 : 0.30);
    leafTween({ from: { ...session.P }, to, v0: vC, dur,
      onFrame: (P2) => { session.P = P2; session.draw(); },
      onDone: () => { if (commit) goToSlot(R, turn.targetIdx, { explicit: true, fromTurn: true }); turn.dispose(); } });
  };
  return session;
}

/* ---------- スクラブバーのプレビュー ----------
   ドラッグ中に、指の先のページを小さく浮かせて見せる（位置を失わない覗き見）。
   プレビューはトリミングなし・低解像度で軽く作り、同じページでは作り直さない。 */
function showScrubPreview(R, preview, phys, ratio) {
  if (!preview || !R.pdf) return;
  preview.hidden = false;
  preview.style.left = `clamp(76px, ${ratio * 100}%, calc(100% - 76px))`;
  preview.querySelector(".sp-label").textContent = pages.pageDisplay(R.book, phys, R.ctx.V, R.ctx.S).text;
  if (R.scrubPhys === phys) return;
  R.scrubPhys = phys;
  const token = (R.scrubToken = (R.scrubToken || 0) + 1);
  renderPageCanvas(R, phys, { widthCss: 132, plain: true }).then((c) => {
    if (token !== R.scrubToken || preview.hidden || !document.body.contains(preview)) return;
    const box = preview.querySelector(".sp-img");
    box.innerHTML = "";
    const cc = document.createElement("canvas");
    cc.width = c.width; cc.height = c.height;
    cc.getContext("2d").drawImage(c, 0, 0);
    box.appendChild(cc);
  }).catch(() => {});
}

/* ---------- タップ範囲プリセット／画面の向き固定 ---------- */
const TAPZONE_WIDTHS = { narrow: "clamp(64px, 20%, 160px)", standard: "clamp(88px, 28%, 220px)", wide: "clamp(120px, 38%, 320px)" };
function tapZonePreset() { try { return localStorage.getItem("bookshelf.tapZones") || "standard"; } catch (_) { return "standard"; } }
function applyTapZonePreset(root) { root.style.setProperty("--tapzone-w", TAPZONE_WIDTHS[tapZonePreset()] || TAPZONE_WIDTHS.standard); }

async function toggleOrientationLock(btn) {
  const locked = document.fullscreenElement && btn.dataset.locked === "1";
  if (locked) {
    try { screen.orientation.unlock(); } catch (_) {}
    document.exitFullscreen().catch(() => {});
    btn.dataset.locked = "";
    btn.textContent = "画面の向きを固定する";
    return;
  }
  try {
    await document.documentElement.requestFullscreen();
    const type = screen.orientation && screen.orientation.type && screen.orientation.type.startsWith("landscape") ? "landscape" : "portrait";
    await screen.orientation.lock(type);
    btn.dataset.locked = "1";
    btn.textContent = "向きの固定を解除する";
  } catch (_) {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    toast("この端末・ブラウザでは向きを固定できませんでした");
  }
}

async function goTo(R, phys, opts = {}) {
  noteReaderActivity(); // オフライン保存の帯域調整ゲート用
  if (R.scrollMode) { scrollToPhys(R, phys); return; }
  // 送りアニメーション中の別経路ジャンプ（目次・スライダー等）は、先に送りを確定させる
  // （アニメーション完了後の古い goTo がジャンプを上書きしないため。Codex r4-2 #4）
  if (R.turnAnim && !opts.fromTurn) R.turnAnim.finish();
  currentSlot(R);
  const idx = pages.slotIndexOf(R.slots, phys, R.ctx.V);
  if (idx < 0) return;
  // preCanvas は単ページ Slot の時だけ意味を持つ（送りアニメーションの描画流用）
  if (opts.preCanvas && R.slots[idx].pages.length !== 1) opts = { ...opts, preCanvas: null };
  await goToSlot(R, idx, opts);
}

async function goToSlot(R, idx, opts = {}) {
  if (R.turnAnim && !opts.fromTurn) R.turnAnim.finish();
  const slot = R.slots[idx];
  if (!slot) return;
  const target = slot.page;
  if (target === R.current && R.slotIdx === idx && !opts.force) return;
  const fromIdx = R.slotIdx;
  const jumped = Math.abs(idx - fromIdx) > 1;
  if (jumped) {
    // ジャンプ時のみ prev_page を次回送信で1回だけ送る
    R.pendingPrevToSend = R.current;
    R.prevPage = R.current;
    R.returnJump = { target: R.current, landedPos: pages.posInV(target, R.ctx.V) || 0 };
    showReturnPill(R);
  } else if (R.returnJump) {
    // ジャンプ着地点から10ページ進んだらリターンピルは自動で消える
    const toPos = pages.posInV(target, R.ctx.V) || 0;
    if (Math.abs(toPos - R.returnJump.landedPos) >= 10) { R.returnJump = null; hideReturnPill(R); }
  }
  R.slotIdx = idx;
  R.current = target;
  R.dirty = true;
  if (opts.preCanvas) R.preCanvas = { page: target, canvas: opts.preCanvas };
  await renderSlot(R);
  // ピル表示中の明示送りカウント（2回で自動リベース）。描画でなく操作時点で数える
  if (R.conflict && opts.explicit) {
    R.turnsWhilePill += 1;
    if (R.turnsWhilePill >= 2) autoRebase(R);
  }
  if (!opts.skipSave) scheduleSave(R);
  const root = document.getElementById("reader");
  const prevBtn = root.querySelector("[data-act=prevpos]");
  if (prevBtn) prevBtn.disabled = prevPageOf(R) == null;
}

/* ---------- 保存（直列化キュー） ---------- */
function snapshot(R) {
  const slot = currentSlot(R);
  const snap = {
    reader_id: R.readerId, file_id: R.fileId,
    page: R.current, through_page: slot ? slot.through : R.current,
    content_version: R.contentVersion,
    device_label: deviceLabel(),
  };
  if (R.pendingPrevToSend != null) snap.prev_page = R.pendingPrevToSend;
  return snap;
  // base_revision はここでは固定しない。送信を開始する時点で最新の R.revision を使う
  // （送信中の後続スナップショットが古い revision で自分自身と競合するのを防ぐ。Codex front r2 #1）
}

function scheduleSave(R, immediate = false) {
  if (R.closed || R.conflict) return; // 競合中はピルの選択待ち（自動で上書きしない）
  if (R.saveTimer) clearTimeout(R.saveTimer);
  R.saveTimer = setTimeout(() => { R.saveTimer = null; queueSave(R); }, immediate ? 300 : 1600); // デバウンス 1.5〜2秒目安
}

function queueSave(R) {
  R.pendingSnap = snapshot(R);
  pumpSave(R);
}

async function pumpSave(R) {
  if (R.saveInFlight || !R.pendingSnap || R.conflict) return;
  R.saveInFlight = true;
  const snap = R.pendingSnap;
  R.pendingSnap = null;
  const sentBase = R.revision; // 送信時点で最新の revision を土台にする
  // write-ahead（受け皿 §5.1）: 送信前に IndexedDB キューへ永続化する。
  // 永続化できなければ「端末に保存済み」とは言えないため、送信せず保存失敗として扱う
  // （位置そのものは開いているリーダー上に保持され、利用者に知らせる）。
  let op = null;
  try { op = await fb.enqueueProgressOp({ ...snap, base_revision: sentBase }); }
  catch (_) {
    stashPending({ ...snap, base_revision: sentBase }); // 着地だけは従来形式でも残す
    R.hooksRef && R.hooksRef.setSync("storage_failed");
    R.saveInFlight = false;
    return;
  }
  if (op.state === "held" || op.state === "attribution") {
    // 先行 op（結果不明・帰属待ちなど）が片付くまで、この op は送らない（§5.2 依存保留）。
    // 位置はキューと従来退避の両方に残るため、表示からも再送経路からも消えない
    stashPending({ ...snap, base_revision: sentBase });
    R.hooksRef && R.hooksRef.setSync("pending");
    R.saveInFlight = false;
    return;
  }
  try {
    await fb.updateProgressOp(op.op_id, { state: "sending", attempts: (op.attempts || 0) + 1 });
    const payload = { page: snap.page, through_page: snap.through_page, base_revision: sentBase, content_version: snap.content_version, device_label: snap.device_label, op_id: op.op_id };
    if (snap.prev_page != null) payload.prev_page = snap.prev_page;
    const res = await api.saveProgress(R.fileId, payload, { "X-Expected-Reader-Id": R.readerId });
    await fb.removeProgressOp(op.op_id).catch(() => {});
    fb.markWriteHealthy();
    R.revision = res.revision ?? R.revision;
    if (snap.prev_page != null && R.pendingPrevToSend === snap.prev_page) R.pendingPrevToSend = null;
    if (R.current === snap.page) R.dirty = false;
    clearPending(R.readerId, R.fileId, { ...snap, base_revision: sentBase });
    if (!R.pendingSnap && !R.conflict) R.hooksRef && R.hooksRef.setSync("synced");
  } catch (err) {
    R.lastError = err;
    if (err instanceof ApiError && err.code === "REVISION_CONFLICT" && err.server) {
      // 先に端末退避へ残してからキューを消す（レビュー r2 指摘）: 逆順だと、
      // 消去直後にタブが終わった場合に位置がどちらにも残らない窓がある。
      // ピル表示中でも端末退避には残す（レビュー r1 指摘）: ピルを出したままタブが
      // 終わると、選ばれなかった位置がどこにも残らなくなるため。ピルで「その位置へ
      // 移動」を選んだ時は showConflictPill 側で退避を消す
      // 退避が実際に書けた場合だけキューを消す（レビュー r3 指摘）:
      // 退避も失敗した場合は op をキューに残し、次の保存/flush で競合として
      // 再提示される側に倒す（どちらにも残らない状態を作らない）
      const stashed = stashPending({ ...snap, base_revision: sentBase });
      if (stashed) await fb.removeProgressOp(op.op_id).catch(() => {}); // 競合はピル側の解決に委ね、キューには残さない
      R.pendingSnap = null;
      if (!R.closed) showConflictPill(R, err.server, false);
    } else if (err instanceof ApiError && err.code === "READER_MISMATCH") {
      // 別人の位置として送らないのは従来どおり。ただし op は消さず帰属確認待ち
      // （attribution）として元の読み手に紐づけて保全する（レビュー r1 指摘。
      // 黙って消すと未受理の位置が失われる。元の読み手に戻れば flush で再送される）
      // attribution への記録が失敗した場合は、位置を端末退避にも残してから
      // 「保留しました」と案内する（レビュー r2 指摘: 記録失敗を無視して
      // 退避側も消すと、保全できていないのに保全できた表示になる）
      let preserved = true;
      try { await fb.updateProgressOp(op.op_id, { state: "attribution" }); } catch (_) { preserved = false; }
      if (!preserved) stashPending({ ...snap, base_revision: sentBase });
      R.pendingSnap = null;
      if (!R.closed) toast("読み手が切り替わっているため、この位置は端末に保留しました");
      R.hooksRef && R.hooksRef.setSync("pending");
    } else if (err instanceof ApiError && err.code === "OP_PAYLOAD_MISMATCH") {
      // 再送しても受理されない終端エラー。保留にして繰り返し送らない（レビュー r1 指摘）
      // held への記録が失敗した場合は端末退避にも残す（レビュー r2 指摘:
      // 記録失敗を無視して退避側も消すと、保全できていないのに消えたことになる）
      let heldOk = true;
      try { await fb.updateProgressOp(op.op_id, { state: "held", hold_reason: "payload_mismatch" }); } catch (_) { heldOk = false; }
      if (!heldOk) stashPending({ ...snap, base_revision: sentBase });
      R.pendingSnap = null;
      R.hooksRef && R.hooksRef.setSync("pending");
    } else if (err instanceof ApiError && err.code === "VERSION_CHANGED") {
      let heldOk = true;
      try { await fb.updateProgressOp(op.op_id, { state: "held", hold_reason: "version_changed" }); } catch (_) { heldOk = false; }
      if (!heldOk) stashPending({ ...snap, base_revision: sentBase });
      R.pendingSnap = null;
      if (!R.closed) toast("内容が更新されています。開き直してください。");
      R.hooksRef && R.hooksRef.setSync("failed");
    } else {
      // 送れなかった位置はキューに保持したまま（結果不明は unknown、それ以外は queued に戻す）、
      // 表示オーバーレイ用に従来退避にも残す。送信中にさらに新しい位置が退避済みなら上書きしない
      const kind = classifyFailure(err);
      fb.markWriteUnhealthy(kind); // 書き込み失敗も観測に残す（レビュー r5 指摘）
      const nextState = (kind === "offline" || kind === "timeout") ? "unknown" : "queued";
      await fb.updateProgressOp(op.op_id, { state: nextState, last_error_kind: kind }).catch(() => {});
      const key = pendingKey(R.readerId, R.fileId);
      const existing = (() => { try { return JSON.parse(localStorage.getItem(key) || "null"); } catch (_) { return null; } })();
      if (!existing || existing.page === snap.page) stashPending({ ...snap, base_revision: sentBase });
      // timeout / auth を「未送信あり」に丸めず理由のキーで出す（レビュー r2 指摘）
      const badgeKey = kind === "quota_read" || kind === "quota_write" ? "quota"
        : kind === "offline" ? "offline" : kind === "server_error" ? "server_error"
        : kind === "timeout" ? "timeout" : kind === "auth" ? "auth" : "pending";
      R.hooksRef && R.hooksRef.setSync(badgeKey);
    }
  } finally {
    R.saveInFlight = false;
    // 閉じた後もキューは完了まで動かす（UI 更新だけが止まる。Codex front r2 #2）
    if (R.pendingSnap && !R.conflict) pumpSave(R);
    else if (R.closed && !R._closeRefreshed) {
      // 閉じた後に保存が完了したら、棚を一度だけ取り直して最新位置を反映する
      R._closeRefreshed = true;
      R.hooksRef && R.hooksRef.onClose && R.hooksRef.onClose();
    }
  }
}

/* pagehide: まずローカル退避し、同じスナップショットを keepalive で補助送信する。
   keepalive 送信は IDB を await できないため op_id を付けない。受理されなかった分は
   次回起動時の flush で localStorage 退避から決定的 op_id でキューへ移行され、
   受理されていた分は競合チェック（同位置なら解消済み）で吸収される（受け皿 §5.1）。 */
function pageHideFlush(R) {
  if (R.closed || R.conflict || !R.book) return;
  if (!R.dirty && !R.pendingSnap) return;
  const snap = snapshot(R); // 常に最新の現在位置を採取する（古いキュー済みスナップショットで上書きしない）
  stashPending(snap);
  if (api.mode === "live") {
    const payload = { page: snap.page, through_page: snap.through_page, base_revision: R.revision, content_version: snap.content_version, device_label: snap.device_label };
    if (snap.prev_page != null) payload.prev_page = snap.prev_page;
    fetch(apiUrl(`/api/progress/${encodeURIComponent(R.fileId)}`), {
      method: "PUT", keepalive: true,
      headers: { "Content-Type": "application/json", "X-Expected-Reader-Id": R.readerId, ...(api.authHeaders ? api.authHeaders() : {}) },
      body: JSON.stringify(payload),
    }).catch(() => {});
  }
  // 応答を確認できないため退避は残す（次回起動時の再送で、保存済みなら競合チェックにより解消される）
}

/* ---------- 競合ピル／リターンピル（オーバーレイ） ---------- */
function showConflictPill(R, server, neutral) {
  R.conflict = server;
  R.turnsWhilePill = 0;
  R.hooksRef && R.hooksRef.setSync("conflict");
  const root = document.getElementById("reader");
  const slot = root.querySelector(".conflict-slot");
  if (!slot) return;
  // 表示は実際に移動するページ（寄せ先解決後）で出す
  const moveTarget = pages.resolveDisplayPage(server.page, R.ctx.V);
  const d = pages.pageDisplay(R.book, moveTarget, R.ctx.V, R.ctx.S);
  const when = server.updated_at ? pages.relativeTime(server.updated_at) : "";
  const dev = server.device_label || null;
  const text = neutral
    ? `${dev ? escapeHtml(dev) + " の位置" : "別の記録の位置"}：${d.text}${when ? `（${when}）` : ""}`
    : `${dev ? escapeHtml(dev) + " で " : ""}${d.text} まで読んでいます${when ? `（${when}）` : ""}`;
  slot.innerHTML = `
    <div class="conflict-pill" role="alert">
      <span class="cp-text">${text}</span>
      <span class="cp-btns">
        <button type="button" data-cp="move" class="primary">その位置へ移動</button>
        <button type="button" data-cp="keep">このまま続ける</button>
      </span>
    </div>`;
  slot.querySelector("[data-cp=move]").addEventListener("click", async () => {
    R.revision = server.revision;
    clearConflict(R);
    R.dirty = false;
    // サーバー位置へ移動する選択が確定したので、競合時に残した端末退避は消す
    // （残すと次回 flush で捨てたはずの位置が再送される。レビュー r1 指摘）
    try { localStorage.removeItem(pendingKey(R.readerId, R.fileId)); } catch (_) {}
    await goTo(R, moveTarget, { explicit: false, skipSave: true });
    R.hooksRef && R.hooksRef.setSync("synced");
  });
  slot.querySelector("[data-cp=keep]").addEventListener("click", () => {
    R.revision = server.revision; // 最新 revision を土台に現在位置を送る（通常の CAS）
    clearConflict(R);
    queueSave(R);
  });
}

function autoRebase(R) {
  if (!R.conflict) return;
  const server = R.conflict;
  R.revision = server.revision; // 「このまま続ける」を選択したものとしてリベース
  clearConflict(R);
  // 別端末の位置へ戻れる導線をリターンピルとして出す
  R.returnJump = { target: server.page, landedPos: pages.posInV(R.current, R.ctx.V) || 0 };
  showReturnPill(R, "別端末の位置へ戻る");
  queueSave(R);
}

function clearConflict(R) {
  R.conflict = null;
  R.turnsWhilePill = 0;
  const root = document.getElementById("reader");
  const slot = root.querySelector(".conflict-slot");
  if (slot) slot.innerHTML = "";
  // 「同期済み」表示は保存成功後にだけ出す（pumpSave 側で制御）。ここでは触らない
}

function showReturnPill(R, labelOverride) {
  const root = document.getElementById("reader");
  const slot = root.querySelector(".return-slot");
  if (!slot || !R.returnJump) return;
  const target = pages.resolveDisplayPage(R.returnJump.target, R.ctx.V);
  const d = pages.pageDisplay(R.book, target, R.ctx.V, R.ctx.S);
  const label = labelOverride ? `${labelOverride}（${d.text}）` : `直前の位置 ${d.text} へ戻る`;
  slot.innerHTML = `
    <div class="return-pill">
      <button type="button" data-rp="return">${escapeHtml(label)}</button>
      <button type="button" data-rp="dismiss" aria-label="閉じる">×</button>
    </div>`;
  slot.querySelector("[data-rp=return]").addEventListener("click", async () => {
    const dest = R.returnJump.target;
    // 往復トグル：戻り先でもう一度押すと元の位置へ戻れる
    R.returnJump = { target: R.current, landedPos: pages.posInV(pages.resolveDisplayPage(dest, R.ctx.V), R.ctx.V) || 0 };
    await goTo(R, dest, { explicit: true });
    showReturnPill(R);
  });
  slot.querySelector("[data-rp=dismiss]").addEventListener("click", () => { R.returnJump = null; hideReturnPill(R); });
}
function hideReturnPill(R) {
  const root = document.getElementById("reader");
  const slot = root.querySelector(".return-slot");
  if (slot) slot.innerHTML = "";
}

/* ---------- ページ番号入力 ---------- */
/* ---------- サイドシート（目次／ページ／しおり＋紙とめくりの調整） ----------
   モバイルはボトムシート、≥900px は 300px の常駐ドック（押し出し・送りで閉じない）。
   設計 design-v3 §「学習ドック」＋ラウンド4 でページタブと見え方の調整を追加。 */
/* オフライン保存との帯域調整（ラウンド18）：
   ページ描画・ページ移動の直後は保存側のチャンク取得を少し待たせ、読書中の取得・描画を優先する。
   描画が約0.9秒静かになったら保存を再開し、約3秒待っても静かにならなければ待たずに進める
   （連続スクロール中でも保存が完全に飢えないための上限）。 */
let lastReaderActivityAt = 0;
function noteReaderActivity() { lastReaderActivityAt = Date.now(); }
async function waitForReaderQuiet() {
  const QUIET_MS = 900, CAP_MS = 3000, startedAt = Date.now();
  while (Date.now() - lastReaderActivityAt < QUIET_MS && Date.now() - startedAt < CAP_MS) {
    await new Promise((r) => setTimeout(r, 150));
  }
}
/* 保存ジョブの完了解散通知とゲートの差し込み（プロセス内で一度だけ）。
   通知はシート・本の開閉に依存しない経路にし、裏で終わった保存を必ず知らせる。 */
let offlineHooksInstalled = false;
function installOfflineHooks(offline) {
  if (offlineHooksInstalled) return;
  offlineHooksInstalled = true;
  try { offline.setOfflineFetchGate?.(waitForReaderQuiet); } catch { /* ゲート無しでも保存は動く */ }
  try {
    offline.onSaveSettled?.(({ ok, errorCode, job }) => {
      if (ok) toast(job?.title ? `「${job.title}」を端末に保存しました` : "この端末に保存しました");
      else if (errorCode === "VERSION_CHANGED") toast("本の版が変わったため、保存できませんでした");
      else if (errorCode === "SIZE_LIMIT") toast("この本は大きいため、端末保存の対象外です");
      else toast("保存が完了しませんでした（途中分は残っています）");
    });
  } catch { /* 通知が無くても保存自体は成立させる */ }
}

/* リーダーサイドシートの「オフライン保存」節（ラウンド6、ラウンド18で裏継続対応）。
   状態の正は端末保存の実物（IndexedDB）と保存ジョブ記録（offline.js）。
   保存はシートから切り離して開始し、シートを閉じても・読み続けても裏で進む。
   この節は開いている間だけジョブを購読して進捗を映し、閉じたら購読を解く。 */
async function renderReaderOfflineSection(R, container) {
  if (!container) return;
  container.innerHTML = `<div class="seg-group-label">オフライン保存</div><p class="seg-note">状態を確認しています…</p>`;
  let offline, core;
  try {
    [offline, core] = await Promise.all([import("./offline.js?build=20261215032920793-a5c18d31"), import("./offline-core.js?build=20261215032920793-a5c18d31")]);
  } catch { container.innerHTML = ""; return; }
  installOfflineHooks(offline);
  let starting = false; // 保存ボタン押下からジョブ記録が立つまでの間つなぎ
  const jobFor = () => {
    const job = offline.getSaveJob(R.fileId);
    // 版が変わった本では、旧版のジョブ記録を今の本の状態として見せない
    return job && job.version === R.contentVersion ? job : null;
  };
  const runningText = (job) => (job.size
    ? `保存しています… ${job.percent}%（${core.formatBytes(job.receivedBytes)} / ${core.formatBytes(job.size)}）。シートを閉じても、読みながらでも保存は続きます。`
    : `保存しています…（${core.formatBytes(job.receivedBytes)} 受信済み）。シートを閉じても、読みながらでも保存は続きます。`);
  const failReason = (code) => ({
    VERSION_CHANGED: "本の版が変わったため",
    NETWORK: "通信が切れたため",
    RANGE_MISMATCH: "受信したデータが合わなかったため",
    SIZE_UNKNOWN: "本の大きさが分からなかったため",
  }[code] || "通信状態の影響で");
  let renderBusy = false, renderAgain = false;
  const render = async () => {
    if (renderBusy) { renderAgain = true; return; }
    renderBusy = true;
    try { await renderOnce(); } finally { renderBusy = false; if (renderAgain) { renderAgain = false; render(); } }
  };
  const renderOnce = async () => {
    if (!container.isConnected) return;
    const job = jobFor();
    if (job) starting = false;
    const meta = await offline.getSaved(R.fileId).catch(() => null);
    if (!container.isConnected) return;
    let html = `<div class="seg-group-label">オフライン保存</div>`;
    if (job && job.status === "running") {
      container.dataset.offState = "running";
      html += `<p class="seg-note" data-off-note>${runningText(job)}</p>`;
    } else if (starting) {
      container.dataset.offState = "running";
      html += `<p class="seg-note" data-off-note>保存の準備をしています…</p>`;
    } else if (meta && meta.content_version === R.contentVersion) {
      delete container.dataset.offState;
      html += `<p class="seg-note">この端末に保存済みです（${core.formatBytes(meta.file_size)}）。圏外でも開けます。</p>
        <div class="seg-row"><button type="button" class="seg-btn" data-off="remove">保存を消す</button></div>`;
    } else if (job && job.status === "failed" && job.errorCode === "SIZE_LIMIT") {
      delete container.dataset.offState;
      html += `<p class="seg-note">この本は大きいため、端末保存の対象外です${job.size ? `（${core.formatBytes(job.size)}）` : ""}。</p>${meta ? `
        <div class="seg-row"><button type="button" class="seg-btn" data-off="remove">保存を消す</button></div>` : ""}`;
    } else if (job && job.status === "failed") {
      delete container.dataset.offState;
      const partial = R.offline ? null : await offline.partialInfo(R.fileId, R.contentVersion).catch(() => null);
      html += `<p class="seg-note">保存が途中で止まりました（${failReason(job.errorCode)}）。${partial ? `${core.formatBytes(partial.bytes)} まで受信済みで、` : ""}続きから保存できます。${meta ? "前の版の保存は残っています。" : ""}</p>
        <div class="seg-row"><button type="button" class="seg-btn" data-off="save">続きを保存</button>${meta ? `<button type="button" class="seg-btn" data-off="remove">保存を消す</button>` : ""}</div>`;
    } else if (meta) {
      delete container.dataset.offState;
      html += `<p class="seg-note">保存済みのコピーは前の版です（${core.formatBytes(meta.file_size)}）。今の版で保存し直せます。</p>
        <div class="seg-row"><button type="button" class="seg-btn" data-off="save">今の版で保存</button><button type="button" class="seg-btn" data-off="remove">保存を消す</button></div>`;
    } else {
      delete container.dataset.offState;
      const partial = R.offline ? null : await offline.partialInfo(R.fileId, R.contentVersion).catch(() => null);
      html += `<p class="seg-note">${partial ? `途中まで保存されています（${core.formatBytes(partial.bytes)} 受信済み）。続きから保存できます。` : "この本を端末に保存すると、圏外でも読めます。"}</p>
        <div class="seg-row"><button type="button" class="seg-btn" data-off="save">${partial ? "続きを保存" : "この端末に保存"}</button></div>`;
    }
    container.innerHTML = html;
    const saveBtn = container.querySelector('[data-off="save"]');
    if (saveBtn) saveBtn.addEventListener("click", () => {
      // ジョブはシートから切り離して開始する（await しない）。進捗・成否はジョブ記録経由で
      // この節の表示とトーストに届くので、シートを閉じても・本を閉じても保存は続く。
      starting = true;
      offline.saveBook(R.fileId).catch(() => {});
      render();
    });
    const rmBtn = container.querySelector('[data-off="remove"]');
    if (rmBtn) rmBtn.addEventListener("click", async () => {
      // 設定タブ側と同じ2段階確認に揃える（1タップ即削除にしない。Neon r6 指摘）
      if (!rmBtn.dataset.armed) {
        rmBtn.dataset.armed = "1";
        rmBtn.textContent = "本当に消す";
        setTimeout(() => { if (rmBtn.isConnected) { rmBtn.dataset.armed = ""; rmBtn.textContent = "保存を消す"; } }, 3000);
        return;
      }
      await offline.removeBook(R.fileId).catch(() => {});
      toast("端末の保存を消しました");
      render();
    });
  };
  // 開いている間だけジョブを購読する。進捗は注記テキストだけ差し替え（毎チャンク再描画しない）、
  // 状態遷移（完了・失敗）の時だけ節全体を描き直す。シートが閉じたら購読を解く。
  const unsub = offline.subscribeSaveJob(R.fileId, (job) => {
    if (!container.isConnected) { unsub(); return; }
    if (job && job.status === "running" && container.dataset.offState === "running") {
      const note = container.querySelector("[data-off-note]");
      if (note) { note.textContent = runningText(job); return; }
    }
    render();
  });
  const sheetRoot = document.getElementById("sheetRoot");
  if (sheetRoot) {
    const observer = new MutationObserver(() => { if (!container.isConnected) { unsub(); observer.disconnect(); } });
    observer.observe(sheetRoot, { childList: true });
  }
  render();
}

function openReaderSheet(R, initialTab = "toc", kind = "nav") {
  const root = document.getElementById("reader");
  const title = pages.displayTitle(R.book);
  const paper = readerPaperMode();
  const turn = pageTurnMode();
  const { el, close } = openSheet(`
    <div class="rsheet-head"><h3>${escapeHtml(title)}</h3></div>
    <button type="button" class="rsheet-search-open" data-search-open>本文を検索する</button>
    <button type="button" class="rsheet-adjust-toggle" aria-expanded="false">表示とめくり</button>
    <div class="rsheet-adjust" hidden>
    <div class="seg-group-label">見え方</div>
    <div class="seg-block">
      <div class="seg-label">紙の色</div>
      <div class="seg-row" role="group" aria-label="紙の色">
        <button type="button" class="seg-btn" data-paper="plain" aria-pressed="${paper === "plain"}">そのまま</button>
        <button type="button" class="seg-btn" data-paper="warm" aria-pressed="${paper === "warm"}">生成り</button>
        <button type="button" class="seg-btn" data-paper="night" aria-pressed="${paper === "night"}">夜間</button>
      </div>
    </div>
    <div class="seg-block">
      <div class="seg-label">見開き</div>
      <div class="seg-row" role="group" aria-label="見開き">
        <button type="button" class="seg-btn" data-spread="spread" aria-pressed="${spreadPref(R.fileId) === "spread"}">見開き</button>
        <button type="button" class="seg-btn" data-spread="single" aria-pressed="${spreadPref(R.fileId) === "single"}">単ページ</button>
      </div>
      <button type="button" class="seg-toggle-row${spreadPref(R.fileId) === "single" ? " seg-dim" : ""}" data-shift aria-pressed="${(R.book.spread_shift || 0) === 1}">表紙ずれを補正</button>
      <p class="seg-note">見開きを1ページずらします（この本に保存）。</p>
    </div>
    <div class="seg-block">
      <div class="seg-label">めくり方向</div>
      <div class="seg-row" role="group" aria-label="めくり方向">
        <button type="button" class="seg-btn" data-dir="rtl" aria-pressed="${(R.book.direction || "ltr") === "rtl"}">右めくり</button>
        <button type="button" class="seg-btn" data-dir="ltr" aria-pressed="${(R.book.direction || "ltr") === "ltr"}">左めくり</button>
      </div>
      <p class="seg-note">ページをめくる向きです（この本に保存）。</p>
    </div>
    <div class="seg-block">
      <div class="seg-label">余白トリミング</div>
      <div class="seg-row" role="group" aria-label="余白トリミング">
        <button type="button" class="seg-btn" data-trim="off" aria-pressed="${trimSetting() === "off"}">なし</button>
        <button type="button" class="seg-btn" data-trim="weak" aria-pressed="${trimSetting() === "weak"}">弱</button>
        <button type="button" class="seg-btn" data-trim="strong" aria-pressed="${trimSetting() === "strong"}">強</button>
      </div>
      <p class="seg-note">白余白を自動カット（原本はそのまま）。</p>
    </div>
    <div class="seg-group-label">操作と集中</div>
    <div class="seg-block">
      <div class="seg-label">ページのめくり</div>
      <div class="seg-row" role="group" aria-label="ページのめくり">
        <button type="button" class="seg-btn" data-turn="curl" aria-pressed="${turn === "curl"}">カール</button>
        <button type="button" class="seg-btn" data-turn="slide" aria-pressed="${turn === "slide"}">スライド</button>
        <button type="button" class="seg-btn" data-turn="none" aria-pressed="${turn === "none"}">なし</button>
      </div>
    </div>
    <div class="seg-block">
      <div class="seg-label">読み方</div>
      <div class="seg-row" role="group" aria-label="読み方">
        <button type="button" class="seg-btn" data-readmode="page" aria-pressed="${readMode() === "page"}">横めくり</button>
        <button type="button" class="seg-btn" data-readmode="scroll" aria-pressed="${readMode() === "scroll"}">縦スクロール</button>
      </div>
      <p class="seg-note">縦スクロールは連続表示です。見開き設定の本では、見開きのまま縦に流れます。</p>
    </div>
    <div class="seg-block">
      <div class="seg-label">タップ範囲</div>
      <div class="seg-row" role="group" aria-label="タップ範囲">
        <button type="button" class="seg-btn" data-tapz="narrow" aria-pressed="${tapZonePreset() === "narrow"}">狭い</button>
        <button type="button" class="seg-btn" data-tapz="standard" aria-pressed="${tapZonePreset() === "standard"}">標準</button>
        <button type="button" class="seg-btn" data-tapz="wide" aria-pressed="${tapZonePreset() === "wide"}">広い</button>
      </div>
    </div>
    <div class="seg-block">
      <div class="seg-label">没入モード</div>
      <div class="seg-row" role="group" aria-label="没入モード">
        <button type="button" class="seg-btn" data-hud="auto" aria-pressed="${hudAutoHideEnabled()}">自動で隠す</button>
        <button type="button" class="seg-btn" data-hud="always" aria-pressed="${!hudAutoHideEnabled()}">表示したまま</button>
      </div>
      <p class="seg-note">中央タップでバーを呼び出せます。</p>
    </div>
    <div class="seg-block">
      <div class="seg-label">画面の向き</div>
      <div class="seg-row">
        <button type="button" class="seg-btn seg-wide" data-orient>画面の向きを固定する</button>
      </div>
    </div>
    <div class="seg-group-label">書き出し</div>
    <div class="seg-block">
      <div class="seg-row">
        <button type="button" class="seg-btn seg-wide" data-export-img>このページを画像で保存</button>
      </div>
      <div class="seg-row">
        <button type="button" class="seg-btn seg-wide" data-export-pdf>ページ範囲をPDFで書き出す</button>
      </div>
      <p class="seg-note">書き出したファイルは共有シートから保存できます。</p>
    </div>
    </div>
    <div class="rsheet-tabs" role="tablist" aria-label="本の案内">
      <button type="button" class="rtab" role="tab" data-rtab="toc" aria-selected="${initialTab === "toc"}">目次</button>
      <button type="button" class="rtab" role="tab" data-rtab="pages" aria-selected="${initialTab === "pages"}">ページ</button>
      <button type="button" class="rtab" role="tab" data-rtab="bookmarks" aria-selected="${initialTab === "bookmarks"}">しおり</button>
    </div>
    <div class="rsheet-body"></div>
    <div class="rsheet-offline"></div>
    <div class="rsheet-foot" hidden></div>
    <div class="rsheet-consult">
      <button type="button" class="consult-quiet" data-consult>この本について、うみに相談する</button>
    </div>
  `, "目次・ページ・しおり");
  const sheetRoot = document.getElementById("sheetRoot");
  // ドックは横幅に余裕のある画面だけ（iPad 縦持ち・Split View では下部シートに倒す。Neon r4-2 2-2）
  const docked = window.matchMedia("(min-width: 1024px)").matches;
  if (docked) {
    sheetRoot.classList.add("docked-root");
    document.body.classList.add("bs-docked");
  }
  const cleanupDock = () => { sheetRoot.classList.remove("docked-root"); document.body.classList.remove("bs-docked"); };
  const observer = new MutationObserver(() => { if (!document.body.contains(el)) { cleanupDock(); observer.disconnect(); } });
  observer.observe(sheetRoot, { childList: true });
  const closeSheet = () => { cleanupDock(); observer.disconnect(); close(); };
  el.querySelector(".sheet-close")?.addEventListener("click", cleanupDock);

  // 紙とめくりは低頻度の設定なので折りたたみ（既定は閉。ナビゲーションの面積を優先する）
  const adjToggle = el.querySelector(".rsheet-adjust-toggle");
  const adjBody = el.querySelector(".rsheet-adjust");
  adjToggle.addEventListener("click", () => {
    const open = adjBody.hidden;
    adjBody.hidden = !open;
    adjToggle.setAttribute("aria-expanded", String(open));
    // 展開中は暗幕を消し、調整対象の紙面を見ながら合わせられるようにする（Neon r4-2 Q1 の条件）
    const backdrop = sheetRoot.querySelector(".sheet-backdrop");
    if (backdrop) backdrop.style.background = open ? "transparent" : "";
  });

  // 紙とめくりの切替（端末ごとの設定として保持し、即時反映する）
  el.querySelectorAll("[data-paper]").forEach((b) => b.addEventListener("click", () => {
    el.querySelectorAll("[data-paper]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    try { localStorage.setItem("bookshelf.readerPaper", b.dataset.paper); } catch (_) {}
    if (root) root.dataset.paper = b.dataset.paper;
  }));
  el.querySelectorAll("[data-turn]").forEach((b) => b.addEventListener("click", () => {
    el.querySelectorAll("[data-turn]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    try { localStorage.setItem("bookshelf.pageTurn", b.dataset.turn); } catch (_) {}
    toast(b.dataset.turn === "curl" ? "めくり：カール" : b.dataset.turn === "slide" ? "めくり：スライド" : "めくり：なし");
  }));

  // 読み方（縦スクロール）: 端末ローカル。即時切替する
  el.querySelectorAll("[data-readmode]").forEach((b) => b.addEventListener("click", () => {
    el.querySelectorAll("[data-readmode]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    try { localStorage.setItem("bookshelf.readMode", b.dataset.readmode); } catch (_) {}
    if (b.dataset.readmode === "scroll") enterScrollMode(R, root); else exitScrollMode(R, root);
    closeSheet();
  }));
  // 本文検索（検索モードとして開き、閉じれば読書に戻る。常駐 UI にはしない）
  const searchBtn = el.querySelector("[data-search-open]");
  if (searchBtn) searchBtn.addEventListener("click", () => { closeSheet(); openTextSearch(R); });
  // 書き出し
  const expImg = el.querySelector("[data-export-img]");
  if (expImg) expImg.addEventListener("click", async () => {
    closeSheet();
    try { await exportCurrentPageImage(R); } catch (_) { toast("画像を作れませんでした"); }
  });
  const expPdf = el.querySelector("[data-export-pdf]");
  if (expPdf) expPdf.addEventListener("click", () => { closeSheet(); openExportPdf(R); });

  // 見開き（この本×この端末の指定。auto の時だけ画面条件で見開きになる）
  el.querySelectorAll("[data-spread]").forEach((b) => b.addEventListener("click", () => {
    el.querySelectorAll("[data-spread]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    try { localStorage.setItem("bookshelf.spread." + R.fileId, b.dataset.spread); } catch (_) {}
    // 縦持ちで手動見開きにした初回だけ、横向き誘導ヒントを1度限り出す（ラウンド11 U-11。J2 案1: 手動のみ維持）
    if (b.dataset.spread === "spread" && window.innerHeight > window.innerWidth) {
      let hinted = false;
      try { hinted = !!localStorage.getItem("bookshelf.spreadHintShown"); } catch (_) {}
      if (!hinted) {
        try { localStorage.setItem("bookshelf.spreadHintShown", "1"); } catch (_) {}
        setTimeout(() => { if (!R.closed) toast("横向きにすると見開きが大きく表示されます", 4000); }, 450);
      }
    }
    const shiftRow = el.querySelector("[data-shift]");
    if (shiftRow) shiftRow.classList.toggle("seg-dim", b.dataset.spread === "single"); // 単ページではずらす意味がないので静かにする
    R.slotsDirty = true;
    if (R.scrollMode) buildScrollPages(R, root); else renderSlot(R);
  }));
  // めくり方向（本の属性＝共有。サーバーへ保存し、成功したら組み直す）
  el.querySelectorAll("[data-dir]").forEach((b) => b.addEventListener("click", async () => {
    const next = b.dataset.dir;
    if (next === (R.book.direction || "ltr")) return;
    b.disabled = true;
    try {
      await api.putDirection(R.fileId, next, R.contentVersion);
      R.book.direction = next;
      layoutTapZones(root, next); // タップゾーンの左右も即時に追従させる（D4）
      el.querySelectorAll("[data-dir]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
      R.slotsDirty = true;
      R.pageCache.clear();
      await renderSlot(R);
      toast(next === "rtl" ? "右めくりにしました" : "左めくりにしました");
    } catch (_) {
      toast("めくり方向を保存できませんでした");
    } finally { b.disabled = false; }
  }));
  // ペアずれ補正（本の属性＝共有。サーバーへ保存し、成功したら組み直す）
  const shiftBtn = el.querySelector("[data-shift]");
  if (shiftBtn) shiftBtn.addEventListener("click", async () => {
    const next = (R.book.spread_shift || 0) === 1 ? 0 : 1;
    shiftBtn.disabled = true;
    try {
      await api.putSpreadShift(R.fileId, next, R.contentVersion);
      R.book.spread_shift = next;
      shiftBtn.setAttribute("aria-pressed", String(next === 1));
      R.slotsDirty = true;
      await renderSlot(R);
      toast(next === 1 ? "見開きを1ページずらしました" : "見開きのずれを戻しました");
    } catch (_) {
      toast("見開きの組み合わせを保存できませんでした");
    } finally { shiftBtn.disabled = false; }
  });
  // 余白トリミング（端末ローカル。即時反映し、キャッシュは作り直す）
  el.querySelectorAll("[data-trim]").forEach((b) => b.addEventListener("click", () => {
    el.querySelectorAll("[data-trim]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    try { localStorage.setItem("bookshelf.trim", b.dataset.trim); } catch (_) {}
    R.pageCache.clear();
    renderSlot(R);
  }));
  // タップ範囲（端末ローカル）
  el.querySelectorAll("[data-tapz]").forEach((b) => b.addEventListener("click", () => {
    el.querySelectorAll("[data-tapz]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    try { localStorage.setItem("bookshelf.tapZones", b.dataset.tapz); } catch (_) {}
    applyTapZonePreset(root);
  }));
  // 没入モード（端末ローカル）: 自動で隠す／表示したまま
  el.querySelectorAll("[data-hud]").forEach((b) => b.addEventListener("click", () => {
    el.querySelectorAll("[data-hud]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    try { localStorage.setItem("bookshelf.hudAutoHide", b.dataset.hud === "auto" ? "on" : "off"); } catch (_) {}
    if (b.dataset.hud === "auto") pokeHud(R, root);
    else { if (R.hudTimer) { clearTimeout(R.hudTimer); R.hudTimer = null; } root.classList.remove("hud-hidden"); }
    layoutFootBar(R, root); // bar-resident は自動非表示の設定に連動するため即時再評価する
    R.pageCache.clear(); // フィット前提（ステージ寸法）が変わるため描き直す
    renderSlot(R);
  }));
  // 画面の向き固定
  const orientBtn = el.querySelector("[data-orient]");
  if (orientBtn) orientBtn.addEventListener("click", () => toggleOrientationLock(orientBtn));
  // 相談はメニューの一番下の静かなテキスト項目（常駐させない。§38-補足）
  renderReaderOfflineSection(R, el.querySelector(".rsheet-offline"));
  const consultBtn = el.querySelector("[data-consult]");
  if (consultBtn) consultBtn.addEventListener("click", () => {
    const dir = R.book.direction || "ltr";
    const ctx = {
      screen: "reader", fileId: R.fileId, physPage: R.current,
      contentVersion: R.contentVersion,
      displayMode: `${dir === "rtl" ? "右開き" : "左開き"}・${R.mode === "spread" ? "見開き" : "単ページ"}`,
      readerName: R.hooksRef.readerName || "",
    };
    closeSheet();
    openConsultSheet(ctx);
  });

  const body = el.querySelector(".rsheet-body");
  const foot = el.querySelector(".rsheet-foot");
  const jump = async (phys) => {
    await goTo(R, phys, { explicit: true });
    if (!docked) closeSheet();
    else renderTab(current);
    renderReturn();
  };
  const renderReturn = () => {
    const prev = prevPageOf(R);
    if (prev != null && prev !== R.current) {
      const d = pages.pageDisplay(R.book, prev, R.ctx.V, R.ctx.S);
      foot.hidden = false;
      foot.innerHTML = `<button type="button" class="rsheet-return">元のページ（${escapeHtml(d.text)}）へ戻る</button>`;
      foot.querySelector(".rsheet-return").addEventListener("click", async () => {
        const target = prevPageOf(R);
        if (target == null) return;
        R.pendingPrevToSend = R.current;
        R.prevPage = R.current;
        await goTo(R, target, { explicit: true });
        if (!docked) closeSheet(); else { renderTab(current); renderReturn(); }
      });
    } else {
      foot.hidden = true;
      foot.innerHTML = "";
    }
  };

  let current = initialTab;
  let autoSwitched = false;
  async function renderTab(tab) {
    current = tab;
    el.querySelectorAll("[data-rtab]").forEach((x) => x.setAttribute("aria-selected", String(x.dataset.rtab === tab)));
    if (tab === "toc") {
      body.innerHTML = `<p class="sheet-sub">目次を読み込んでいます…</p>`;
      const outline = await ensureOutline(R);
      if (current !== "toc" || !document.body.contains(el)) return;
      if (!outline || !outline.length) {
        // 目次のない本（自炊本の多数派）では目次タブ自体を畳み、2タブ構成にする（Neon r4-2 1-4）
        const tocBtn = el.querySelector('[data-rtab="toc"]');
        if (tocBtn) tocBtn.style.display = "none";
        if (current === "toc") renderTab("pages");
        return;
      }
      let curIdx = -1;
      outline.forEach((ch, i) => { if (ch.page <= R.current) curIdx = i; });
      body.innerHTML = "";
      outline.forEach((ch, i) => {
        const d = pages.pageDisplay(R.book, ch.page, R.ctx.V, R.ctx.S);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "toc-row";
        btn.style.paddingLeft = (8 + (ch.depth || 0) * 12) + "px";
        if (i === curIdx) btn.setAttribute("aria-current", "true");
        btn.innerHTML = `<span class="toc-title">${escapeHtml(ch.title)}</span><span class="toc-page">${escapeHtml(d.text)}</span>`;
        btn.addEventListener("click", () => jump(ch.page));
        body.appendChild(btn);
      });
    } else if (tab === "pages") {
      body.innerHTML = "";
      // スクラブバーの凡例はページタブの先頭に置く（常駐させず、ページ一覧と並ぶ場所で見つけられるように。Neon r6 指摘）
      body.insertAdjacentHTML("beforeend", `<div class="scrub-legend" aria-label="スクラブバーの印の説明">
        <span class="sl-title">バーの印</span>
        <span class="sl-item"><i class="sl-tick sl-bm"></i>しおり</span>
        <span class="sl-item"><i class="sl-tick sl-prev"></i>前回閉じた位置</span>
        <span class="sl-item"><i class="sl-tick sl-start"></i>本文の始まり</span>
      </div>`);
      const grid = document.createElement("div");
      grid.className = "thumb-grid";
      body.appendChild(grid);
      const { V } = R.ctx;
      const io = new IntersectionObserver((entries) => {
        for (const en of entries) {
          if (!en.isIntersecting) continue;
          const cell = en.target;
          io.unobserve(cell);
          const phys = Number(cell.dataset.phys);
          renderPageCanvas(R, phys, { widthCss: 168, plain: true }).then((c) => {
            if (!document.body.contains(cell)) return;
            const box = cell.querySelector(".th-img");
            box.innerHTML = "";
            box.appendChild(c);
          }).catch(() => {});
        }
      }, { root: null, rootMargin: "200px" });
      for (const phys of V) {
        const d = pages.pageDisplay(R.book, phys, R.ctx.V, R.ctx.S);
        const cell = document.createElement("button");
        cell.type = "button";
        cell.className = "thumb-cell";
        cell.dataset.phys = String(phys);
        if (phys === pages.resolveDisplayPage(R.current, V)) cell.setAttribute("aria-current", "true");
        cell.setAttribute("aria-label", `${d.text} へ移動`);
        cell.innerHTML = `<span class="th-img"></span><span class="th-num">${escapeHtml(d.text)}</span>`;
        cell.addEventListener("click", () => jump(phys));
        grid.appendChild(cell);
        io.observe(cell);
      }
    } else {
      body.innerHTML = "";
      if (!R.bookmarks.length) {
        body.innerHTML = `<p class="sheet-sub">この本のしおりはまだありません。リーダーの しおり ボタンで打てます。</p>`;
        return;
      }
      for (const bm of [...R.bookmarks].sort((a, b) => a.page - b.page)) {
        const d = pages.pageDisplay(R.book, bm.page, R.ctx.V, R.ctx.S);
        const row = document.createElement("div");
        row.className = "bm-row";
        const main = document.createElement("button");
        main.type = "button";
        main.className = "bm-row-main";
        main.innerHTML = `<div>${escapeHtml(bm.chapter_title || d.text)}</div><div class="ch-when">${escapeHtml(d.text)}${bm.memo ? " ・ " + escapeHtml(bm.memo) : ""}</div>`;
        main.addEventListener("click", () => jump(bm.page));
        const del = document.createElement("button");
        del.type = "button";
        del.className = "bm-row-del";
        del.textContent = "外す";
        del.setAttribute("aria-label", `${d.text} のしおりを外す`);
        del.addEventListener("click", async () => {
          try {
            await api.removeBookmark(R.fileId, bm.page);
            R.bookmarks = R.bookmarks.filter((x) => x.page !== bm.page);
            renderTicks(R, document.getElementById("reader"));
            updateBookmarkButton(R, document.getElementById("reader"));
            renderTab("bookmarks");
            toast("しおりを外しました");
          } catch (_) { toast("しおりを外せませんでした"); }
        });
        row.append(main, del);
        body.appendChild(row);
      }
    }
  }
  el.querySelectorAll("[data-rtab]").forEach((b) => b.addEventListener("click", () => renderTab(b.dataset.rtab)));
  renderTab(initialTab);
  renderReturn();
  // シートの2種分離: 案内（検索・目次・ページ・しおり・相談）と表示（見え方・めくり・書き出し）。
  // 要素の出し分けは全ハンドラ配線の後に行う（配線側の null 参照を避けるため）。
  if (kind === "display") {
    el.querySelector(".rsheet-search-open")?.remove();
    el.querySelector(".rsheet-tabs")?.remove();
    el.querySelector(".rsheet-body")?.remove();
    el.querySelector(".rsheet-consult")?.remove();
    const tgl = el.querySelector(".rsheet-adjust-toggle");
    const adj = el.querySelector(".rsheet-adjust");
    if (tgl && adj) {
      adj.hidden = false;
      tgl.setAttribute("aria-expanded", "true");
      const bd = sheetRoot.querySelector(".sheet-backdrop");
      if (bd) bd.style.background = "transparent";
    }
  } else {
    el.querySelector(".rsheet-adjust-toggle")?.remove();
    el.querySelector(".rsheet-adjust")?.remove();
  }
}

function openPageInput(R) {
  const { V, S } = R.ctx;
  const denom = V.length - (pages.posInV(S, V) || 1) + 1;
  const { el, close } = openSheet(`
    <h3>ページ番号で移動</h3>
    <p class="sheet-sub">論理ページ番号（1〜${denom}）を入力してください。</p>
    <form class="pageinput-form" novalidate>
      <input type="number" inputmode="numeric" id="pageInputNum" aria-label="論理ページ番号">
      <button type="submit" class="consult-send">移動する</button>
    </form>
  `, "ページ番号で移動");
  el.querySelector(".pageinput-form").addEventListener("submit", (e) => {
    e.preventDefault();
    // 範囲外はブラウザ標準検証に送信を止めさせず、アプリ側で端へ寄せて移動する（R11: 設計§4のクランプ）
    const raw = el.querySelector("#pageInputNum").value.trim();
    const num = Number(raw);
    if (!raw || !Number.isFinite(num)) { toast("そのページ番号は範囲外です"); return; }
    const v = Math.min(Math.max(1, Math.floor(num)), denom);
    const phys = pages.physFromLogical(v, V, S);
    if (phys == null) { toast("そのページ番号は範囲外です"); return; }
    close();
    goTo(R, phys, { explicit: true });
  });
}

/* ---------- 終了 ---------- */
function closeReader(R, hooks) {
  if (R.closed) return;
  // 先に最新位置を退避し、送信キューへ積んでから閉じる（閉じた後の保存空振りを防ぐ）。
  // キューは閉じた後も完了まで動き続ける（pumpSave 側で UI 更新だけ止める）
  if ((R.dirty || R.pendingSnap) && R.book && !R.conflict) {
    const snap = snapshot(R);
    stashPending(snap);
    R.pendingSnap = snap;
    pumpSave(R);
  }
  R.closed = true;
  saveScrollTiming(R); // 縦スクロールの白ページ計時を記録へ残す（ラウンド15）
  if (R.warmStash) { discardWarmEntry(R.warmStash); R.warmStash = null; } // 引き取った温めの残り
  disposeLoad(R); // 読み込み中なら rAF・タイマー・表紙 URL を止める
  if (R.gestCleanup) { try { R.gestCleanup(); } catch (_) {} R.gestCleanup = null; }
  if (R.zoomPillTimer) { clearTimeout(R.zoomPillTimer); R.zoomPillTimer = null; }
  // 履歴の帳尻は app.js の nav 層が hooks.onClose で行う（#7。リーダーは履歴に触らない）
  if (R.saveTimer) clearTimeout(R.saveTimer);
  if (R.hudTimer) clearTimeout(R.hudTimer);
  // 自分で入った全画面だけを戻す（開く前から全画面だった場合は触らない）
  if (R.fsOwned && document.fullscreenElement) { try { Promise.resolve(document.exitFullscreen()).catch(() => {}); } catch (_) {} }
  if (R.onPageHide) window.removeEventListener("pagehide", R.onPageHide);
  if (R.onVis) document.removeEventListener("visibilitychange", R.onVis);
  if (R.onKey) document.removeEventListener("keydown", R.onKey);
  if (R.onNavClose) window.removeEventListener("bookshelf:nav-close-reader", R.onNavClose);
  if (R.onReaderChanged) window.removeEventListener("bookshelf:reader-changed", R.onReaderChanged);
  if (R.resizeObs) R.resizeObs.disconnect();
  R.prefetchToken++;
  for (const c of R.pageCache.values()) { try { c.width = 0; } catch (_) {} }
  R.pageCache.clear();
  destroyPdfDoc(R.pdfTask, R.pdf);
  if (R.objectUrl) { URL.revokeObjectURL(R.objectUrl); R.objectUrl = null; }
  const root = document.getElementById("reader");
  root.hidden = true;
  root.innerHTML = "";
  document.getElementById("tabbar").hidden = false;
  hooks && hooks.onClose && hooks.onClose();
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function escapeAttr(s) { return escapeHtml(s); }
