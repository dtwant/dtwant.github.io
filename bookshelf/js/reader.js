/* リーダー — pdf.js 単ページ表示。
   Phase 0 の結論: 既定設定では全件取得になるため、Range 専用設定
   （disableStream / disableAutoFetch / rangeChunkSize 64KB）を明示する。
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
import { api, ApiError, apiUrl } from "./api.js";
import * as pages from "./pages.js";
import { openSheet, toast } from "./sheet.js";
import { deviceLabel, openConsultSheet } from "./consult.js";
import { applyTrim } from "./trim.js";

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
function loadPdfjs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import("../vendor/pdfjs/pdf.min.mjs").then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;
      return lib;
    });
  }
  return pdfjsLibPromise;
}

/* ---------- ローカル退避（読み手×本で分離） ---------- */
function pendingKey(readerId, fileId) { return PENDING_PREFIX + readerId + "." + fileId; }
function stashPending(snap) {
  try { localStorage.setItem(pendingKey(snap.reader_id, snap.file_id), JSON.stringify(snap)); } catch (_) {}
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

/* 起動時のローカル退避の再送（復帰時: セッション確認 → 退避再送 → open の順）。
   版が変わっている退避は再送しない。競合時はサーバー側が同じページなら解消済みとして消す。 */
export async function flushPendingProgress() {
  for (const p of listPending()) {
    if (p.reader_id !== api.readerId) continue; // 別の読み手の退避は送らない
    try {
      const open = await api.openBook(p.file_id);
      if (open.content_version !== p.content_version) continue; // 版違いは再送しない（退避は残す）
      // 土台の revision は open で得た最新のものを使う（退避時点の値は古くなっていることがある）
      const payload = { page: p.page, through_page: p.through_page, base_revision: open.my_progress?.revision ?? p.base_revision ?? 0, content_version: p.content_version, device_label: deviceLabel() };
      if (p.prev_page != null) payload.prev_page = p.prev_page;
      await api.saveProgress(p.file_id, payload, { "X-Expected-Reader-Id": p.reader_id });
      clearPending(p.reader_id, p.file_id, p);
    } catch (err) {
      if (err instanceof ApiError && err.code === "REVISION_CONFLICT" && err.server && err.server.page === p.page
        && (err.server.through_page == null || p.through_page == null || err.server.through_page === p.through_page)) {
        clearPending(p.reader_id, p.file_id, p); // サーバーに同位置が保存済みなら退避は解消済み
      }
      /* それ以外は退避を残す（次回 open のピル等で解決する） */
    }
  }
}

/* 端末保存（オフライン）から open ペイロード相当を組み立てる（ラウンド6、design-v3 §37）。
   スナップショットは保存時点のもので、設定・進捗・しおりはそこから復元する。
   同じ版のローカル退避（サーバー未送信の位置）があれば、そちらを優先して失わない。 */
async function buildOfflineOpen(meta) {
  const offline = await import("./offline.js");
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

/* ---------- リーダー本体 ---------- */
export async function openReader(fileId, hooks, opts = {}) {
  const root = document.getElementById("reader");
  root.hidden = false;
  root.classList.remove("hud-hidden");
  root.innerHTML = `<div class="reader-bar"><span class="r-title">読み込み中…</span></div>
    <div class="reader-stage"><p class="page-error">ページを準備しています</p></div>`;

  const R = {
    fileId, book: null, ctx: null, pdf: null, contentVersion: null,
    readerId: api.readerId, // 開いた時点の読み手に固定する
    revision: 0, current: null, bookmarks: [], isFinished: false,
    saveTimer: null, saveInFlight: false, pendingSnap: null, dirty: false,
    conflict: null, turnsWhilePill: 0, returnJump: null,
    openedPos: null, renderSeq: 0, renderTask: null, closed: false,
    hooksRef: hooks, prevPage: null, pendingPrevToSend: null, lastError: null,
    historyPushed: false, closedViaPop: false,
    // ラウンド5: Slot／見開き／トリミング／先読み
    slots: [], slotIdx: -1, aspects: new Map(), pageCache: new Map(), cacheBucket: null,
    prefetchToken: 0, slotsDirty: true,
    // ラウンド5: 没入モード（§38-補足2）
    hudTimer: null, fsTried: false, fsOwned: false,
  };

  // 読み手切替の監視は読込開始時点から（読込中の切替を逃さない。Codex front r2 #8）
  R.onReaderChanged = () => {
    if (R.closed || api.readerId === R.readerId) return;
    if (R.book && (R.dirty || R.pendingSnap)) stashPending(R.pendingSnap || snapshot(R));
    toast("別タブで読み手が切り替わりました。本を閉じます");
    closeReader(R, hooks);
  };
  window.addEventListener("bookshelf:reader-changed", R.onReaderChanged);
  R.onPop = () => { R.closedViaPop = true; if (!R.closed) closeReader(R, hooks); };
  window.addEventListener("popstate", R.onPop);

  try {
    // 開く経路は3通り（ラウンド6）：保存一覧からの明示起動（スナップショット）／通常の open／
    // open が通信エラーで落ちた時の端末保存へのフォールバック。スナップショット経路では
    // サーバーに触れないため、読み手照合（直下）も読み手はスナップショット側を正とする。
    let open = null;
    let offlineBlob = null;
    if (opts.offlineManifest) {
      const built = await buildOfflineOpen(opts.offlineManifest).catch(() => null);
      if (built) { open = built.open; offlineBlob = built.blob; if (built.readerId) R.readerId = built.readerId; }
    }
    if (!open) {
      try {
        open = await api.openBook(fileId);
      } catch (openErr) {
        if (openErr instanceof ApiError) throw openErr; // 認可・版などの確定エラーは保存で誤魔化さない
        const saved = await import("./offline.js").then((m) => m.getSaved(fileId)).catch(() => null);
        const built = saved ? await buildOfflineOpen(saved).catch(() => null) : null;
        if (!built) throw openErr;
        open = built.open; offlineBlob = built.blob; if (built.readerId) R.readerId = built.readerId;
      }
    }
    R.offline = !!offlineBlob;
    if (R.closed) return R;
    if (!R.offline && api.readerId !== R.readerId) { R.onReaderChanged(); return R; }
    R.contentVersion = open.content_version;
    R.book = { ...open.book, ...(open.resolved_settings || {}) };
    if (open.total_pages != null) R.book.total_pages = open.total_pages;
    const prog = open.my_progress;
    if (prog) { R.revision = prog.revision || 0; R.isFinished = !!prog.is_finished; R.prevPage = prog.prev_page ?? null; }
    R.bookmarks = open.my_bookmarks || [];

    const pdfjsLib = await loadPdfjs();
    let task;
    if (offlineBlob) {
      // 端末保存は Blob から直接読む（Range 設定なし＝全件が手元にある）
      R.objectUrl = URL.createObjectURL(offlineBlob);
      task = pdfjsLib.getDocument({ url: R.objectUrl });
    } else {
      const src = api.fileSource(fileId, R.contentVersion);
      task = pdfjsLib.getDocument({
        url: src.url,
        httpHeaders: src.httpHeaders,
        disableStream: true,      // Range 専用（Phase 0 結論）
        disableAutoFetch: true,   // Range 専用（Phase 0 結論）
        rangeChunkSize: 65536,
      });
    }
    R.pdfTask = task;
    R.pdf = await task.promise;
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
    await renderPage(R);
    const readerName = hooks.readerName || "";
    if (R.offline) toast("端末に保存したコピーから開いています");
    else if (readerName) toast(`${readerName} として開きました`);
    // ブラウザバックで棚へ戻れるように履歴を積む
    try { history.pushState({ bookshelfReader: fileId }, ""); R.historyPushed = true; } catch (_) {}
  } catch (err) {
    R.lastError = err;
    if (R.objectUrl) { URL.revokeObjectURL(R.objectUrl); R.objectUrl = null; } // 失敗時に Blob URL を残さない
    root.innerHTML = `<div class="reader-bar">
        <button type="button" class="rbtn" data-act="close">← 戻る</button>
        <span class="r-title">開けませんでした</span></div>
      <div class="reader-stage"><div class="page-error">
        ${err && err.code === "VERSION_CHANGED" ? "内容が更新されています。棚に戻って開き直してください。" : "この本を開けませんでした（" + escapeHtml((err && err.code) || "通信エラー") + "）。"}
        <br><button type="button" data-act="close">本棚へ戻る</button>
        <br><button type="button" data-act="consult-err">この本について相談する</button></div></div>`;
    root.querySelectorAll("[data-act=close]").forEach((b) => b.addEventListener("click", () => closeReader(R, hooks)));
    const cb = root.querySelector("[data-act=consult-err]");
    if (cb) cb.addEventListener("click", () => openConsultSheet({ screen: "reader", fileId, contentVersion: R.contentVersion, readerName: hooks.readerName || "" }));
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

function buildChrome(R, root, hooks) {
  const dir = R.book.direction || "ltr";
  root.dataset.paper = readerPaperMode();
  const title = pages.displayTitle(R.book);
  root.innerHTML = `
    <div class="reader-bar">
      <button type="button" class="rbtn" data-act="close" aria-label="本棚へ戻る"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 5.5L8 12l6.5 6.5"/></svg></button>
      <span class="r-title">${escapeHtml(title)}</span>
      <button type="button" class="reader-badge rb-mini" data-act="whoami" aria-label="現在の読み手：${escapeAttr(hooks.readerName || "未選択")}">
        <span class="rb-initial" style="color:${escapeAttr(hooks.readerColor || "#999")}">${escapeHtml((hooks.readerName || "?").slice(0, 1))}</span>
      </button>
      <button type="button" class="rbtn" data-act="reload" aria-label="再読み込み"><svg viewBox="0 0 24 24" aria-hidden="true"><g transform="translate(12 12) scale(0.82) translate(-12 -12)"><polyline points="22.5 4 22.5 9.8 16.7 9.8" vector-effect="non-scaling-stroke"/><path d="M20.2 14.9a8.6 8.6 0 1 1-2-9l4.3 3.9" vector-effect="non-scaling-stroke"/></g></svg></button>
      <button type="button" class="rbtn bm-toggle" data-act="bookmark" aria-pressed="false" aria-label="このページにしおりを打つ"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3.5h10V21l-5-3.6L7 21z"/></svg></button>
      <button type="button" class="rbtn act-sheet" data-act="sheet" aria-label="目次・ページ・しおりを開く"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg></button>
    </div>
    <div class="reader-stage">
      <div class="slot-wrap"></div>
      <button type="button" class="tapzone prev" data-act="tz-prev" aria-label="前へ"></button>
      <button type="button" class="tapzone center" data-act="tz-center" aria-label="バーの表示切替"></button>
      <button type="button" class="tapzone next" data-act="tz-next" aria-label="次へ"></button>
    </div>
    <div class="finish-cta" hidden></div>
    <div class="pill-layer">
      <div class="pill-slot conflict-slot"></div>
      <div class="pill-slot return-slot"></div>
    </div>
    <div class="reader-foot">
      <div class="foot-row">
        <button type="button" class="page-display num" data-act="pageinput" aria-label="ページ番号で移動"></button>
        <!-- 直前位置への復帰はリターンピルに一本化した（同じ導線を2つ置かない。Neon r5 指摘 #4） -->
      </div>
      <div style="display:flex;align-items:center;gap:6px">
        <button type="button" class="rbtn" data-act="btn-prev" aria-label="前のページ"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 5.5L8 12l6.5 6.5"/></svg></button>
        <div class="scrub" style="flex:1">
          <div class="ticks"></div>
          <input type="range" class="scrub-input" min="0" step="1" value="0" aria-label="ページ移動">
          <div class="scrub-live num" hidden></div>
          <div class="scrub-preview" hidden><span class="sp-img"></span><span class="sp-label num"></span></div>
        </div>
        <button type="button" class="rbtn" data-act="btn-next" aria-label="次のページ"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 5.5L16 12l-6.5 6.5"/></svg></button>
      </div>
    </div>`;

  // 開き方向: 右開き本は「次へ」が左側ゾーン／左ボタン
  const tzPrev = root.querySelector(".tapzone.prev");
  const tzNext = root.querySelector(".tapzone.next");
  if (dir === "rtl") {
    tzPrev.style.left = "auto"; tzPrev.style.right = "0";
    tzNext.style.left = "0"; tzNext.style.right = "auto";
  }
  const goPrev = (e) => step(R, -1, e);
  const goNext = (e) => step(R, +1, e);
  // ページをめくったら操作 UI は即座に引っ込める（読み始めを待たせない。Neon r5 指摘）
  const turnAndHide = (fn) => (e) => { tryImmersiveFullscreen(R); fn(e); if (!root.classList.contains("hud-hidden")) hideHud(R, root); };
  // タップは click を待たず pointerup で即応する（Kaneko 指摘 2026-12-04：中央タップの感度）。
  // 指が動いた場合（ドラッグ／カール操作）はタップとして扱わない。click はキーボード操作用に残し、
  // pointerup で処理済みのものは二重に発火させない。
  const bindTap = (el, fn) => {
    let sx = 0, sy = 0, st = 0, handledAt = 0;
    el.addEventListener("pointerdown", (e) => { sx = e.clientX; sy = e.clientY; st = Date.now(); });
    el.addEventListener("pointerup", (e) => {
      if (st && Math.hypot(e.clientX - sx, e.clientY - sy) < 14 && Date.now() - st < 600) { handledAt = Date.now(); fn(e); }
      st = 0;
    });
    el.addEventListener("click", (e) => { if (Date.now() - handledAt < 800) return; fn(e); });
  };
  bindTap(tzPrev, turnAndHide(goPrev));
  bindTap(tzNext, turnAndHide(goNext));
  // 中央タップ: 没入中なら操作 UI を一時的に呼び出し、表示中なら即座に没入へ戻る（§38-補足2）
  bindTap(root.querySelector(".tapzone.center"), () => {
    if (root.classList.contains("hud-hidden")) showHud(R, root);
    else hideHud(R, root);
  });
  // 操作 UI への接触は自動非表示のタイマーを仕切り直す
  root.querySelector(".reader-bar").addEventListener("pointerdown", () => pokeHud(R, root));
  root.querySelector(".reader-foot").addEventListener("pointerdown", () => pokeHud(R, root));
  const btnPrev = root.querySelector("[data-act=btn-prev]");
  const btnNext = root.querySelector("[data-act=btn-next]");
  // 記号は位置で固定する（左=‹、右=›：スライダーの進行方向と一致させる）。
  // RTL では役割（次へ／前へ）とラベルだけを入れ替える（記号を反転させると内側向きに見える）
  if (dir === "rtl") { btnPrev.setAttribute("aria-label", "次のページ"); btnNext.setAttribute("aria-label", "前のページ"); btnPrev.addEventListener("click", goNext); btnNext.addEventListener("click", goPrev); }
  else { btnPrev.addEventListener("click", goPrev); btnNext.addEventListener("click", goNext); }

  root.querySelector("[data-act=close]").addEventListener("click", () => closeReader(R, hooks));
  root.querySelector("[data-act=whoami]").addEventListener("click", () => toast(`現在の読み手：${hooks.readerName || "未選択"}（切替は本棚のバッジから）`));
  root.querySelector("[data-act=reload]").addEventListener("click", () => reloadPdf(R));
  root.querySelector("[data-act=bookmark]").addEventListener("click", () => toggleBookmark(R));
  root.querySelector("[data-act=sheet]").addEventListener("click", () => openReaderSheet(R));
  ensureOutline(R); // 章見出しの自動紐付け用にアウトラインを先読みする（失敗しても打刻はできる）
  // 読了は案A（§38）: 上部バーに常設せず、巻末到達時のみ finish-cta に出す
  root.querySelector(".finish-cta").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-finish]");
    if (!btn || btn.disabled) return;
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
  // ドラッグ追従カール（単ページ×カールの時のみ。指に紙が付いてくる送り）
  bindDragCurl(R, root);
  root.querySelector("[data-act=pageinput]").addEventListener("click", () => openPageInput(R));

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
  // 元の値に戻して離すと change が発火しないブラウザでも吹き出しを消す
  input.addEventListener("pointerup", hideScrubFloats);
  input.addEventListener("blur", hideScrubFloats);

  renderTicks(R, root);
  updateDisplay(R, root);

  // キーボード操作（PC・開き方向連動）
  R.onKey = (e) => {
    if (R.closed || /INPUT|TEXTAREA/.test(document.activeElement?.tagName || "")) return;
    if (e.key === "ArrowLeft") { (dir === "rtl" ? goNext : goPrev)(); if (!root.classList.contains("hud-hidden")) hideHud(R, root); }
    else if (e.key === "ArrowRight") { (dir === "rtl" ? goPrev : goNext)(); if (!root.classList.contains("hud-hidden")) hideHud(R, root); }
  };
  document.addEventListener("keydown", R.onKey);

  // 回転・リサイズで再描画
  const stage = root.querySelector(".reader-stage");
  let resizeTimer = null;
  R.resizeObs = new ResizeObserver(() => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (!R.closed && R.pdf) renderPage(R); }, 200);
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
    // メニュー（シート）表示中・スクラブのプレビュー表示中は消さず、間隔を置いて再確認する
    const sheetOpen = (document.getElementById("sheetRoot")?.childElementCount || 0) > 0;
    const pv = root.querySelector(".scrub-preview");
    const scrubbing = !!pv && !pv.hidden;
    if (sheetOpen || scrubbing) { pokeHud(R, root); return; }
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
      ? pdfjsLib.getDocument({ url: R.objectUrl })
      : (() => { const src = api.fileSource(R.fileId, R.contentVersion); return pdfjsLib.getDocument({ url: src.url, httpHeaders: src.httpHeaders, disableStream: true, disableAutoFetch: true, rangeChunkSize: 65536 }); })();
    const old = R.pdf;
    const oldTask = R.pdfTask;
    R.pdfTask = task;
    R.pdf = await task.promise;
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

/* 見開きが有効になる条件: 設定が auto で、ステージが横長かつ十分な大きさの時だけ。
   スマホでは構造的に単ページへ落ちる（spread_mode は auto/single のみ、§6-1） */
function effectiveMode(R) {
  if (spreadPref(R.fileId) === "single") return "single";
  const { w, h } = stageDims(R);
  return w >= 720 && h >= 480 && w > h ? "spread" : "single";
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
  try { return localStorage.getItem("bookshelf.spread." + fileId) || "auto"; } catch (_) { return "auto"; }
}

function cacheKey(R, phys) {
  const c = cellDims(R);
  return `${phys}|${c.w}x${c.h}|${trimSetting()}|${window.devicePixelRatio || 1}`;
}

/* 描画済みページ canvas のキャッシュ（ピクセル予算＋枚数で管理。§6-4） */
function cacheGet(R, phys) { return R.pageCache.get(cacheKey(R, phys)) || null; }
function cachePut(R, phys, canvas) {
  const key = cacheKey(R, phys);
  R.pageCache.set(key, canvas);
  let pixels = 0;
  for (const c of R.pageCache.values()) pixels += c.width * c.height;
  const keep = new Set((currentSlot(R)?.pages || []).map((p) => cacheKey(R, p)));
  for (const [k, c] of R.pageCache) {
    if (R.pageCache.size <= 10 && pixels <= 26_000_000) break;
    if (keep.has(k)) continue;
    R.pageCache.delete(k);
    pixels -= c.width * c.height;
    try { c.width = 0; } catch (_) {} // 明示破棄（§6-4）
  }
}

async function renderPage(R) { return renderSlot(R); }

async function renderSlot(R) {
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
  // ステージ寸法が変わったらキャッシュの前提が崩れるため破棄する
  const bucket = cacheKey(R, slot.pages[0]).split("|")[1];
  if (R.cacheBucket !== bucket) { R.pageCache.clear(); R.cacheBucket = bucket; }

  const dir = R.book.direction || "ltr";
  wrap.dataset.mode = R.mode;
  wrap.innerHTML = "";
  // 表示順: 左開きは若いページが左、右開きは若いページが右（物理ページ自体は反転しない）
  const displayPages = dir === "rtl" ? [...slot.pages].reverse() : [...slot.pages];
  let firstCanvas = null;
  for (const phys of displayPages) {
    const cell = document.createElement("div");
    cell.className = "slot-page";
    cell.dataset.phys = String(phys);
    wrap.appendChild(cell);
    let canvas = null;
    if (R.preCanvas && R.preCanvas.page === phys && slot.pages.length === 1) {
      canvas = R.preCanvas.canvas; R.preCanvas = null;
      cachePut(R, phys, canvas);
    } else {
      canvas = cacheGet(R, phys);
    }
    if (!canvas) {
      try {
        canvas = await renderPageCanvas(R, phys);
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
      if (seq !== R.renderSeq) return;
      if (canvas) cachePut(R, phys, canvas);
    }
    if (!canvas) continue;
    const shown = document.createElement("canvas");
    shown.width = canvas.width; shown.height = canvas.height;
    const dpr = window.devicePixelRatio || 1;
    shown.style.width = Math.floor(canvas.width / dpr) + "px";
    shown.style.height = Math.floor(canvas.height / dpr) + "px";
    if (slot.pages.length === 1) shown.id = "pageCanvas";
    shown.getContext("2d").drawImage(canvas, 0, 0);
    cell.appendChild(shown);
    if (!firstCanvas) firstCanvas = shown;
  }
  // 背の陰影は紙面の実寸に合わせて置く（ステージ全体へ伸ばさない。Neon r5 指摘 #1/#2）
  if (R.mode === "spread" && slot.pages.length === 2) {
    const shown2 = wrap.querySelectorAll(".slot-page canvas");
    if (shown2.length === 2) {
      const wr = wrap.getBoundingClientRect();
      const r0 = shown2[0].getBoundingClientRect();
      const r1 = shown2[1].getBoundingClientRect();
      const spine = document.createElement("div");
      spine.className = "slot-spine";
      spine.setAttribute("aria-hidden", "true");
      spine.style.left = ((r0.right + r1.left) / 2 - wr.left) + "px";
      spine.style.top = (Math.min(r0.top, r1.top) - wr.top) + "px";
      spine.style.height = Math.max(r0.height, r1.height) + "px";
      wrap.appendChild(spine);
    }
  }
  // 「表示したまま」では、バーとフットの高さの非対称分だけ紙面をずらして天地の被りを避ける
  if (!hudAutoHideEnabled()) {
    const barH = root.querySelector(".reader-bar")?.offsetHeight || 0;
    const footH = root.querySelector(".reader-foot")?.offsetHeight || 0;
    wrap.style.transform = `translateY(${Math.round((barH - footH) / 2)}px)`;
  } else {
    wrap.style.transform = "";
  }
  if (firstCanvas) samplePaperColor(firstCanvas, stage);
  updateDisplay(R, root);
  schedulePrefetch(R);
}

/* 先読みの常時化: 進み +3 Slot / 戻し -1 Slot をアイドル時に描画してキャッシュへ入れる。
   送り時の待ち時間をゼロに寄せるためのもの（ベンチマーク「当たり前の水準」） */
function schedulePrefetch(R) {
  const token = ++R.prefetchToken;
  const run = async () => {
    if (R.closed || token !== R.prefetchToken) return;
    const idxs = [R.slotIdx + 1, R.slotIdx + 2, R.slotIdx + 3, R.slotIdx - 1];
    for (const ix of idxs) {
      if (R.closed || token !== R.prefetchToken) return;
      const slot = R.slots[ix];
      if (!slot) continue;
      for (const phys of slot.pages) {
        if (cacheGet(R, phys)) continue;
        try {
          const c = await renderPageCanvas(R, phys);
          if (R.closed || token !== R.prefetchToken) return;
          if (c) cachePut(R, phys, c);
        } catch (_) { /* 先読みの失敗は静かに諦める */ }
      }
    }
  };
  if (typeof requestIdleCallback === "function") requestIdleCallback(() => run(), { timeout: 1200 });
  else setTimeout(run, 350);
}

function updateDisplay(R, root) {
  const disp = root.querySelector(".page-display");
  if (!disp) return;
  const { V, S } = R.ctx;
  const slot = currentSlot(R);
  const through = slot ? slot.through : R.current;
  const d = pages.pageDisplay(R.book, R.current, V, S);
  const logical = pages.logicalOf(R.current, V, S);
  const denom = V.length - (pages.posInV(S, V) || 1) + 1;
  const pct = Math.round(pages.percentOf(R.book, through, V, S) * 100);
  let mainText = d.text;
  if (slot && slot.pages.length === 2) {
    const d2 = pages.pageDisplay(R.book, slot.through, V, S);
    mainText = `${d.text}–${d2.text.replace(/^p\./, "")}`; // 範囲表記では p. を重ねない（p.2–3）
  }
  // 物理ページは利用者向け表示に出さない（内部概念）
  // 可視テキストと aria-label の並びを一致させる（axe label-content-name-mismatch 対策、ラウンド6）。
  // span 間の空白は flex では描画されず、テキストとしての連結だけを整える。
  disp.innerHTML = logical != null && logical > 0
    ? `<span>${escapeHtml(mainText)} / ${denom}</span> <span class="pd-label">${pct}%</span>`
    : `<span>${escapeHtml(mainText)}</span> <span class="pd-label">${pct}%</span>`;
  disp.setAttribute("aria-label", `${mainText}${logical != null && logical > 0 ? ` / ${denom}` : ""} ${pct}%、ページ番号で移動`);
  const input = root.querySelector(".scrub-input");
  if (input && document.activeElement !== input) {
    input.value = String(sliderIndexOf(R, R.current));
  }
  updateBookmarkButton(R, root);
  updateFinishCta(R, root);
}

/* 読了 CTA（案A・§38）: 巻末の Slot にいる時だけ出す。上部バーには常設しない */
function updateFinishCta(R, root) {
  const cta = root.querySelector(".finish-cta");
  if (!cta) return;
  const slot = currentSlot(R);
  const atEnd = !!slot && R.slotIdx >= R.slots.length - 1;
  if (!atEnd) { cta.hidden = true; cta.innerHTML = ""; return; }
  cta.hidden = false;
  cta.innerHTML = R.isFinished
    ? `<span class="fc-text">読了済みです</span><button type="button" class="fc-btn" data-finish="unfinish">読了を取消</button>`
    : `<span class="fc-text">最後のページです</span><button type="button" class="fc-btn primary" data-finish="finish">読了にする</button>`;
}

function step(R, delta, e) {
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
    // 見開き時の送り表現はスライド（カール幾何は単ページ前提のため。段階導入）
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

/* ページを描画して表示用 canvas を返す。
   opts.widthCss: その幅に合わせる（サムネイル用）。opts.plain: トリミングを適用しない。
   通常経路では余白トリミング（表示レイヤ）を適用し、失敗時は無加工に倒れる。 */
async function renderPageCanvas(R, phys, opts = {}) {
  const page = await R.pdf.getPage(phys);
  const base = page.getViewport({ scale: 1 });
  // 比率の遅延学習（§6-7）: 横長ページが判明したら次回描画で Slot を引き直す
  const aspect = base.width / base.height;
  if (R.aspects.get(phys) !== aspect) { R.aspects.set(phys, aspect); R.slotsDirty = true; }
  const dpr = window.devicePixelRatio || 1;
  let scale;
  if (opts.widthCss) {
    scale = (opts.widthCss * dpr) / base.width;
  } else {
    const cell = cellDims(R);
    scale = Math.min(cell.w / base.width, cell.h / base.height) * dpr;
  }
  const viewport = page.getViewport({ scale });
  const c = document.createElement("canvas");
  c.width = Math.floor(viewport.width);
  c.height = Math.floor(viewport.height);
  await page.render({ canvasContext: c.getContext("2d"), viewport }).promise;
  if (opts.plain) return c;
  const trim = trimSetting();
  if (trim !== "off") {
    const t = applyTrim(c, trim);
    if (t) return t;
  }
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
    renderPageCanvas(R, target).then((nxt) => {
      if (settled) return; // finish() で確定済み
      if (gen !== R.turnGen || R.closed) { settled = true; return resolve(null); } // 古い世代は破棄
      // 寸法が大きく違う時だけ諦める（トリミングで数%ずれる程度なら描画時に合わせて続行する）
      if (!nxt || Math.abs(nxt.width - canvas.width) > Math.max(3, canvas.width * 0.03) || Math.abs(nxt.height - canvas.height) > Math.max(3, canvas.height * 0.03)) { settled = true; R.turnAnim = null; return resolve(false); }
      const W = canvas.width, H = canvas.height;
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
      const C = { x: side === "right" ? W : 0, y: top ? 0 : H };
      const end = { x: side === "right" ? -W * 0.12 : W * 1.12, y: top ? H * 0.42 : H * 0.58 };
      let raf = 0;
      commitWith = () => {
        if (settled) return;
        settled = true;
        cancelAnimationFrame(raf);
        overlay.remove();
        R.turnAnim = null;
        goTo(R, target, { explicit: true, preCanvas: nxt, fromTurn: true });
        resolve(true);
      };
      R.turnAnim = { finish: commitWith };
      const frame = (now) => {
        const t = Math.min(1, (now - t0) / duration);
        const e = 1 - Math.pow(1 - t, 3);
        if (mode === "slide") drawSlideFrame(ctx, canvas, nxt, e, side, W, H);
        else {
          const P = {
            x: C.x + (end.x - C.x) * e,
            y: C.y + (end.y - C.y) * e + Math.sin(e * Math.PI) * (top ? H * 0.04 : -H * 0.04),
          };
          drawCurlFrame(ctx, canvas, nxt, P, C, W, H, e);
        }
        if (t < 1) raf = requestAnimationFrame(frame);
        else commitWith();
      };
      const t0 = performance.now();
      raf = requestAnimationFrame(frame);
    }).catch(() => { if (!settled) { settled = true; if (gen === R.turnGen) R.turnAnim = null; resolve(false); } });
  });
}

function clipHalfPlane(poly, M, u, C) {
  const nx = -u.y, ny = u.x;
  const sC = (C.x - M.x) * nx + (C.y - M.y) * ny;
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const A = poly[i], B = poly[(i + 1) % poly.length];
    const dA = (A.x - M.x) * nx + (A.y - M.y) * ny;
    const dB = (B.x - M.x) * nx + (B.y - M.y) * ny;
    const inA = dA * sC >= 0, inB = dB * sC >= 0;
    if (inA) out.push(A);
    if (inA !== inB) {
      const t = dA / (dA - dB);
      out.push({ x: A.x + (B.x - A.x) * t, y: A.y + (B.y - A.y) * t });
    }
  }
  return out;
}
function pathFrom(ctx, poly) {
  ctx.beginPath();
  poly.forEach((p, i) => { if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y); });
  ctx.closePath();
}
function appendPath(ctx, poly) {
  poly.forEach((p, i) => { if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y); });
  ctx.closePath();
}

function drawCurlFrame(ctx, cur, nxt, Pin, C, W, H, prog = 0) {
  // 終端（0.85→1.0）で影とハイライトを消し、継ぎ目を見せない（Neon r4 3-4）
  const fade = 1 - Math.min(1, Math.max(0, (prog - 0.85) / 0.15));
  ctx.clearRect(0, 0, W, H);
  ctx.drawImage(nxt, 0, 0, W, H);
  const P = { x: Math.min(Math.max(Pin.x, 0), W), y: Math.min(Math.max(Pin.y, 0), H) };
  const dx = P.x - C.x, dy = P.y - C.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 4) { ctx.drawImage(cur, 0, 0); return; }
  const M = { x: (C.x + P.x) / 2, y: (C.y + P.y) / 2 };
  const u = { x: -dy / dist, y: dx / dist };
  const nx = -u.y, ny = u.x;
  const rect = [{ x: 0, y: 0 }, { x: W, y: 0 }, { x: W, y: H }, { x: 0, y: H }];
  const srcFlap = clipHalfPlane(rect, M, u, C);
  if (srcFlap.length < 3) { ctx.drawImage(cur, 0, 0); return; }
  const a = u.x * u.x - nx * nx, b = u.x * u.y - nx * ny;
  const c2 = u.y * u.x - ny * nx, d = u.y * u.y - ny * ny;
  const e2 = M.x - (a * M.x + b * M.y), f = M.y - (c2 * M.x + d * M.y);
  const reflect = (X) => ({ x: a * X.x + c2 * X.y + e2, y: b * X.x + d * X.y + f });
  const visFlap = srcFlap.map(reflect);
  // フラップの落影
  ctx.save();
  pathFrom(ctx, visFlap);
  ctx.shadowColor = `rgba(0,0,0,${0.35 * fade})`;
  ctx.shadowBlur = 24;
  ctx.shadowOffsetX = C.x === 0 ? 10 : -10;
  ctx.shadowOffsetY = 6;
  ctx.fillStyle = `rgba(0,0,0,${0.35 * fade})`;
  ctx.fill();
  ctx.restore();
  // 平らな部分
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, W, H);
  appendPath(ctx, srcFlap);
  appendPath(ctx, visFlap);
  ctx.clip("evenodd");
  ctx.drawImage(cur, 0, 0);
  ctx.restore();
  // フラップ裏面（鏡像＋連続グラデーションの陰影）
  ctx.save();
  pathFrom(ctx, visFlap);
  ctx.clip();
  ctx.setTransform(a, b, c2, d, e2, f);
  ctx.drawImage(cur, 0, 0);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const gBack = ctx.createLinearGradient(M.x, M.y, P.x, P.y);
  gBack.addColorStop(0, "rgba(70,62,48,0.10)");
  gBack.addColorStop(0.35, "rgba(70,62,48,0.22)");
  gBack.addColorStop(1, "rgba(70,62,48,0.42)");
  ctx.fillStyle = gBack;
  ctx.fillRect(0, 0, W, H);
  ctx.restore();
  // 折り目付近の影とハイライト
  const sC = Math.sign((C.x - M.x) * nx + (C.y - M.y) * ny) || 1;
  const shadowW = Math.min(46, dist * 0.5);
  const gShadow = ctx.createLinearGradient(M.x, M.y, M.x + sC * nx * shadowW, M.y + sC * ny * shadowW);
  gShadow.addColorStop(0, `rgba(0,0,0,${0.30 * fade})`);
  gShadow.addColorStop(1, "rgba(0,0,0,0)");
  ctx.save();
  pathFrom(ctx, srcFlap); ctx.clip();
  ctx.fillStyle = gShadow;
  ctx.fillRect(0, 0, W, H);
  ctx.restore();
  const gHi = ctx.createLinearGradient(M.x, M.y, M.x - sC * nx * 26, M.y - sC * ny * 26);
  gHi.addColorStop(0, `rgba(255,255,255,${0.38 * fade})`);
  gHi.addColorStop(1, "rgba(255,255,255,0)");
  ctx.save();
  pathFrom(ctx, visFlap); ctx.clip();
  ctx.fillStyle = gHi;
  ctx.fillRect(0, 0, W, H);
  ctx.restore();
}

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
  Promise.all(targetSlot.pages.map(async (phys) => cacheGet(R, phys) || renderPageCanvas(R, phys).catch(() => null))).then((canvases) => {
    if (settled) return;
    if (gen !== R.turnGen || R.closed) { settled = true; return; }
    if (canvases.some((c) => !c)) { settled = true; R.turnAnim = null; goToSlot(R, targetIdx, { explicit: true, fromTurn: true }); return; }
    const dir = R.book.direction || "ltr";
    const stageW = stage.clientWidth;
    const moveLeft = (dir === "ltr") === (delta > 0); // 次へ: LTR は左へ流れ、RTL は右へ流れる
    const anim = document.createElement("div");
    anim.className = "slot-anim";
    const dpr = window.devicePixelRatio || 1;
    const mkGroup = (pairs) => {
      const g = document.createElement("div");
      g.className = "slot-wrap slot-group";
      g.dataset.mode = R.mode;
      for (const [phys, srcCanvas] of pairs) {
        const cell = document.createElement("div");
        cell.className = "slot-page";
        const cc = document.createElement("canvas");
        cc.width = srcCanvas.width; cc.height = srcCanvas.height;
        cc.style.width = Math.floor(srcCanvas.width / dpr) + "px";
        cc.style.height = Math.floor(srcCanvas.height / dpr) + "px";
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

/* ---------- ドラッグ追従カール（単ページ×カールのみ） ----------
   指の横移動に折り目が追従する。離した位置で確定／復帰を決める。
   タップゾーンの click は pointerup の後に発火するため、終了時に step を短時間抑止する。 */
function bindDragCurl(R, root) {
  const stage = root.querySelector(".reader-stage");
  if (!stage) return;
  let drag = null;
  stage.addEventListener("pointerdown", (e) => {
    if (R.closed || !R.pdf) return;
    if (e.target.closest("button")) { /* タップゾーン上でも開始する（click は抑止で制御） */ }
    drag = { x0: e.clientX, y0: e.clientY, pointerId: e.pointerId, session: null, started: false, lastX: e.clientX, lastY: e.clientY };
  });
  window.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    drag.lastX = e.clientX; drag.lastY = e.clientY;
    if (!drag.started) {
      const dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
      if (Math.abs(dx) < 14 || Math.abs(dx) < Math.abs(dy) * 1.2) return;
      if (R.mode !== "single" || pageTurnMode() !== "curl" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) { drag = null; return; }
      drag.started = true;
      drag.session = startDragCurl(R, drag, dx);
      if (!drag.session) { drag = null; return; }
    }
    drag.session.move(e.clientX, e.clientY);
  });
  const end = (commit) => {
    if (!drag) return;
    const d = drag; drag = null;
    if (d.started && d.session) {
      R.suppressStepUntil = performance.now() + 150;
      const willCommit = commit && Math.abs(d.lastX - d.x0) > stage.clientWidth * 0.3;
      if (willCommit && !root.classList.contains("hud-hidden")) hideHud(R, root); // めくれたら UI も引っ込める
      d.session.end(willCommit);
    }
  };
  window.addEventListener("pointerup", () => end(true));
  window.addEventListener("pointercancel", () => end(false));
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
  const session = { overlay: null, nxt: null, P: { ...C }, raf: 0, done: false, unavailable: false };
  renderPageCanvas(R, target).then((nxt) => {
    if (session.done || R.closed) return;
    // トリミング量はページごとに数%ずれるのが普通なので、描画時に伸縮して続行する。
    // 大きく違う時（2割超）だけカール表現を諦めるが、ページ送り自体は end() で必ず行う。
    if (!nxt || Math.abs(nxt.width - W) > W * 0.2 || Math.abs(nxt.height - H) > H * 0.2) { session.unavailable = true; return; }
    session.nxt = nxt;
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
  }).catch(() => { session.unavailable = true; });
  session.draw = () => {
    if (!session.overlay || !session.nxt) return;
    const ctx = session.overlay.getContext("2d");
    const prog = Math.min(1, Math.hypot(session.P.x - C.x, session.P.y - C.y) / (W * 1.1));
    drawCurlFrame(ctx, canvas, session.nxt, session.P, C, W, H, prog);
  };
  session.move = (clientX, clientY) => {
    const cr = canvas.getBoundingClientRect();
    session.P = {
      x: Math.min(Math.max((clientX - cr.left) * (W / cr.width), 0), W),
      y: Math.min(Math.max((clientY - cr.top) * (H / cr.height), 0), H),
    };
    session.draw();
  };
  session.end = (commit) => {
    if (session.done) return;
    session.done = true;
    const finishAnim = (toP, done) => {
      const fromP = { ...session.P };
      const t0 = performance.now();
      const dur = 140;
      const tick = (now) => {
        const t = Math.min(1, (now - t0) / dur);
        const e = 1 - Math.pow(1 - t, 3);
        session.P = { x: fromP.x + (toP.x - fromP.x) * e, y: fromP.y + (toP.y - fromP.y) * e };
        session.draw();
        if (t < 1) session.raf = requestAnimationFrame(tick);
        else done();
      };
      session.raf = requestAnimationFrame(tick);
    };
    const cleanup = () => { if (session.overlay) session.overlay.remove(); };
    if (commit) {
      const endP = { x: side === "right" ? -W * 0.12 : W * 1.12, y: top ? H * 0.42 : H * 0.58 };
      if (session.overlay && session.nxt) finishAnim(endP, () => { cleanup(); goTo(R, target, { explicit: true, preCanvas: session.nxt }); });
      else goTo(R, target, { explicit: true });
    } else {
      if (session.overlay) finishAnim({ ...C }, cleanup);
    }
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
  try {
    const payload = { page: snap.page, through_page: snap.through_page, base_revision: sentBase, content_version: snap.content_version, device_label: snap.device_label };
    if (snap.prev_page != null) payload.prev_page = snap.prev_page;
    const res = await api.saveProgress(R.fileId, payload, { "X-Expected-Reader-Id": R.readerId });
    R.revision = res.revision ?? R.revision;
    if (snap.prev_page != null && R.pendingPrevToSend === snap.prev_page) R.pendingPrevToSend = null;
    if (R.current === snap.page) R.dirty = false;
    clearPending(R.readerId, R.fileId, { ...snap, base_revision: sentBase });
    if (!R.pendingSnap && !R.conflict) R.hooksRef && R.hooksRef.setSync("synced");
  } catch (err) {
    R.lastError = err;
    if (err instanceof ApiError && err.code === "REVISION_CONFLICT" && err.server) {
      R.pendingSnap = null;
      if (!R.closed) showConflictPill(R, err.server, false);
      else stashPending({ ...snap, base_revision: sentBase }); // 閉じた後はピルを出せないため退避して次回に委ねる
    } else if (err instanceof ApiError && err.code === "READER_MISMATCH") {
      // 読み手が食い違う保存は退避しない（別人の位置として再送される事故を防ぐ）
      R.pendingSnap = null;
      if (!R.closed) toast("読み手が切り替わっているため、この位置は保存されませんでした");
      R.hooksRef && R.hooksRef.setSync("failed");
    } else if (err instanceof ApiError && err.code === "VERSION_CHANGED") {
      R.pendingSnap = null;
      if (!R.closed) toast("内容が更新されています。開き直してください。");
      R.hooksRef && R.hooksRef.setSync("failed");
    } else {
      // 送れなかった位置は端末ローカルへ退避（復帰後に同じ読み手・同じ版なら再送）。
      // ただし送信中にさらに新しい位置が退避済みなら、古いスナップショットで上書きしない
      const key = pendingKey(R.readerId, R.fileId);
      const existing = (() => { try { return JSON.parse(localStorage.getItem(key) || "null"); } catch (_) { return null; } })();
      if (!existing || existing.page === snap.page) stashPending({ ...snap, base_revision: sentBase });
      R.hooksRef && R.hooksRef.setSync("pending");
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

/* pagehide: まずローカル退避し、同じスナップショットを keepalive で補助送信する */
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
/* リーダーサイドシートの「オフライン保存」節（ラウンド6）。
   状態は端末保存の実物（IndexedDB）からその都度読み直し、保存・削除のたびに描き直す。 */
async function renderReaderOfflineSection(R, container) {
  if (!container) return;
  container.innerHTML = `<div class="seg-group-label">オフライン保存</div><p class="seg-note">状態を確認しています…</p>`;
  let offline, core;
  try {
    [offline, core] = await Promise.all([import("./offline.js"), import("./offline-core.js")]);
  } catch { container.innerHTML = ""; return; }
  const render = async () => {
    const meta = await offline.getSaved(R.fileId).catch(() => null);
    let html = `<div class="seg-group-label">オフライン保存</div>`;
    if (meta && meta.content_version === R.contentVersion) {
      html += `<p class="seg-note">この端末に保存済みです（${core.formatBytes(meta.file_size)}）。圏外でも開けます。</p>
        <div class="seg-row"><button type="button" class="seg-btn" data-off="remove">保存を消す</button></div>`;
    } else if (meta) {
      html += `<p class="seg-note">保存済みのコピーは前の版です（${core.formatBytes(meta.file_size)}）。今の版で保存し直せます。</p>
        <div class="seg-row"><button type="button" class="seg-btn" data-off="save">今の版で保存</button><button type="button" class="seg-btn" data-off="remove">保存を消す</button></div>`;
    } else {
      const partial = R.offline ? null : await offline.partialInfo(R.fileId, R.contentVersion).catch(() => null);
      html += `<p class="seg-note">${partial ? `途中まで保存されています（${core.formatBytes(partial.bytes)} 受信済み）。続きから保存できます。` : "この本を端末に保存すると、圏外でも読めます。"}</p>
        <div class="seg-row"><button type="button" class="seg-btn" data-off="save">${partial ? "続きを保存" : "この端末に保存"}</button></div>`;
    }
    container.innerHTML = html;
    const saveBtn = container.querySelector('[data-off="save"]');
    if (saveBtn) saveBtn.addEventListener("click", async () => {
      saveBtn.disabled = true;
      const note = container.querySelector(".seg-note");
      try {
        await offline.saveBook(R.fileId, { onProgress: (p) => { if (note) note.textContent = `保存しています… ${p}%`; } });
        toast("この端末に保存しました");
      } catch (err) {
        if (err && err.code === "VERSION_CHANGED") toast("本の版が変わったため、保存できませんでした");
        else if (err && err.code === "SIZE_LIMIT") toast("この本は大きいため、端末保存の対象外です");
        else toast("保存できませんでした。通信状態を確認してください（途中分は残っています）");
      }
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
  render();
}

function openReaderSheet(R, initialTab = "toc") {
  const root = document.getElementById("reader");
  const title = pages.displayTitle(R.book);
  const paper = readerPaperMode();
  const turn = pageTurnMode();
  const { el, close } = openSheet(`
    <div class="rsheet-head"><h3>${escapeHtml(title)}</h3></div>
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
        <button type="button" class="seg-btn" data-spread="auto" aria-pressed="${spreadPref(R.fileId) === "auto"}">自動</button>
        <button type="button" class="seg-btn" data-spread="single" aria-pressed="${spreadPref(R.fileId) === "single"}">単ページ</button>
      </div>
      <button type="button" class="seg-toggle-row${spreadPref(R.fileId) === "single" ? " seg-dim" : ""}" data-shift aria-pressed="${(R.book.spread_shift || 0) === 1}">表紙ずれを補正</button>
      <p class="seg-note">見開きを1ページずらします（この本に保存）。</p>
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

  // 見開き（この本×この端末の指定。auto の時だけ画面条件で見開きになる）
  el.querySelectorAll("[data-spread]").forEach((b) => b.addEventListener("click", () => {
    el.querySelectorAll("[data-spread]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    try { localStorage.setItem("bookshelf.spread." + R.fileId, b.dataset.spread); } catch (_) {}
    const shiftRow = el.querySelector("[data-shift]");
    if (shiftRow) shiftRow.classList.toggle("seg-dim", b.dataset.spread === "single"); // 単ページではずらす意味がないので静かにする
    R.slotsDirty = true;
    renderSlot(R);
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
}

function openPageInput(R) {
  const { V, S } = R.ctx;
  const denom = V.length - (pages.posInV(S, V) || 1) + 1;
  const { el, close } = openSheet(`
    <h3>ページ番号で移動</h3>
    <p class="sheet-sub">論理ページ番号（1〜${denom}）を入力してください。</p>
    <form class="pageinput-form">
      <input type="number" inputmode="numeric" min="1" max="${denom}" id="pageInputNum" aria-label="論理ページ番号">
      <button type="submit" class="consult-send">移動する</button>
    </form>
  `, "ページ番号で移動");
  el.querySelector(".pageinput-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const v = Number(el.querySelector("#pageInputNum").value);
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
  // UI から閉じた場合は、積んだ履歴を戻して popstate と対にする（二重処理は R.closed で防ぐ）
  if (R.historyPushed && !R.closedViaPop) {
    R.closedViaPop = true;
    try { history.back(); } catch (_) {}
  }
  if (R.saveTimer) clearTimeout(R.saveTimer);
  if (R.hudTimer) clearTimeout(R.hudTimer);
  // 自分で入った全画面だけを戻す（開く前から全画面だった場合は触らない）
  if (R.fsOwned && document.fullscreenElement) { try { Promise.resolve(document.exitFullscreen()).catch(() => {}); } catch (_) {} }
  if (R.onPageHide) window.removeEventListener("pagehide", R.onPageHide);
  if (R.onVis) document.removeEventListener("visibilitychange", R.onVis);
  if (R.onKey) document.removeEventListener("keydown", R.onKey);
  if (R.onPop) window.removeEventListener("popstate", R.onPop);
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
