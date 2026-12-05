/* 本棚アプリ Phase 1 フロント骨格 — メインコントローラ。
   作法: 同期状態の表示はヘッダー内バッジのみ。書名は全ての本に常時表示。
   データ取得は API 優先、無ければ fixtures.js へフォールバック（api.js が判定）。 */
import { api, apiUrl, ApiError } from "./api.js?build=20261205083453038-add5bfa6";
import * as pages from "./pages.js?build=20261205083453038-add5bfa6";
import { openSheet, toast } from "./sheet.js?build=20261205083453038-add5bfa6";
import { openConsultSheet, deviceLabel } from "./consult.js?build=20261205083453038-add5bfa6";
import { watchCover } from "./covers.js?build=20261205083453038-add5bfa6";
import { installUpdateUI } from "./update.js?build=20261205083453038-add5bfa6";

const state = {
  readers: [],
  reader: null,
  shelf: null,
  tab: "shelf",
  folderId: null,
  searchQuery: "",
  unseenDone: 0,
};

const TABS = [
  { id: "shelf", label: "本棚", icon: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5z"/><path d="M4 20.5V5.5"/><path d="M8 7h8"/>' },
  { id: "history", label: "履歴", icon: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>' },
  { id: "bookmarks", label: "しおり", icon: '<path d="M7 3.5h10V21l-5-3.6L7 21z"/>' },
  { id: "search", label: "検索", icon: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>' },
  { id: "settings", label: "設定", icon: '<circle cx="12" cy="12" r="3.2"/><path d="M12 3.5v3M12 17.5v3M3.5 12h3M17.5 12h3M6 6l2.1 2.1M15.9 15.9L18 18M18 6l-2.1 2.1M8.1 15.9L6 18"/>' },
];

/* ---------- 同期バッジ（ヘッダー内のみ） ---------- */
const SYNC_TEXT = {
  syncing: "<b>同期中</b>",
  synced: "<b>同期済み</b>",
  pending: "<b>未送信</b> あり",
  failed: "<b>保存失敗</b>",
  syncfailed: "<b>同期失敗</b>",
  conflict: "<b>競合</b> があります",
};
export function setSync(s, timeText) {
  const badge = document.getElementById("syncBadge");
  const text = document.getElementById("syncBadgeText");
  if (!badge || !text) return;
  if (api.mode === "fixture") {
    // モック表示中は「同期済み」と誤認させない（バッジで明示する）
    badge.dataset.state = "fixture";
    text.innerHTML = "<b>モック表示</b>";
    return;
  }
  badge.dataset.state = s;
  text.innerHTML = SYNC_TEXT[s] + (s === "synced" && timeText ? ` <span class="num">${timeText}</span>` : "");
}

/* ---------- 同期 ---------- */
// サーバー側の全棚走査は1回の実行で終わらないことがある（status: "partial" で
// 返る）。partial の間は続けて呼び出し、走査を完走させる（上限つき）。
/* 再試行してよい失敗か（#10-残件）: 通信エラー・5xx・409 は一時的な可能性があるので
   再試行する。認証（401/403・UNAUTHENTICATED）と検証エラー、その他の 4xx は
   待っても直らないので即座に失敗として返す。 */
export function syncRetryable(e) {
  if (e instanceof ApiError) {
    if (e.code === "UNAUTHENTICATED" || e.code === "VALIDATION_ERROR") return false;
    if (e.status === 401 || e.status === 403) return false;
    if (e.status === 409) return true;
    if (e.status >= 500) return true;
    return false;
  }
  return true; // fetch 自体の失敗（通信エラー）
}
async function syncOnceRetry() {
  try { return await api.sync(); }
  catch (e) {
    if (!syncRetryable(e)) throw e;
    await new Promise((r) => setTimeout(r, 1500));
    return await api.sync();
  }
}
async function syncFully() {
  let r = await syncOnceRetry();
  let guard = 0;
  while (r && r.status === "partial" && guard++ < 40) r = await syncOnceRetry();
  return r;
}

/* ---------- 起動 ---------- */
let booted = false;
async function boot() {
  if (booted) return;
  booted = true;
  buildTabbar();
  navInit();
  document.getElementById("readerBadge").addEventListener("click", () => openReaderSwitchSheet());
  let session = null;
  try {
    session = await api.init();
    state.readers = session.readers || [];
    state.reader = state.readers.find((r) => r.reader_id === session.reader_id) || null;
  } catch (_) {
    setSync("syncfailed");
  }
  // 前回の読み手を自動復帰する（セッション未確定の時だけ）
  if (!state.reader) {
    const preferred = localStorage.getItem("bookshelf.preferredReaderId");
    if (preferred && state.readers.some((r) => r.reader_id === preferred)) {
      try {
        const s2 = await api.switchReader(preferred);
        state.reader = state.readers.find((r) => r.reader_id === s2.reader_id) || null;
      } catch (_) {}
    }
  }
  updateReaderBadge();
  // それでも未確定なら、選択が終わるまで棚取得へ進まない（閉じられないシートで待つ）。
  // 例外（ラウンド6）：圏外の冷起動などでセッション自体が取れなかった時は、端末保存がある場合に限り
  // 選択シートで塞がずに棚フォールバック（保存した本だけ開ける）へ進む。読み手はスナップショット側を使う。
  if (!state.reader) {
    const hasOffline = !session && await import("./offline.js?build=20261205083453038-add5bfa6").then((m) => m.listSaved()).then((l) => l.length > 0).catch(() => false);
    if (!hasOffline) await openReaderSwitchSheet(true);
  }
  // 復帰順序: セッション確認 → ローカル退避の再送 → 棚取得
  const readerMod = await import("./reader.js?build=20261205083453038-add5bfa6");
  await readerMod.flushPendingProgress().catch(() => {});
  await loadShelf();
  // 再読み込みで採用した履歴エントリがあれば、画面（タブ・フォルダ・リーダー・スクロール）を復元する（#7）
  if (bootNavState) {
    const bs = bootNavState;
    bootNavState = null;
    if (bs.tab && bs.tab !== state.tab) switchTab(bs.tab, true);
    if ((bs.folderId || null) !== (state.folderId || null)) { state.folderId = bs.folderId || null; renderShelf(); }
    if (bs.reader) openBook(bs.reader, { fromPop: true });
    else if (bs.scroll) restoreMainScroll(bs.scroll);
  }
  // 起動時 sync（自動実行のクールダウンはサーバー側契約）
  syncFully().then(async (r) => {
    if (state.shelf && r.generation !== state.shelf.generation) await loadShelf();
    else setSync("synced", timeOf(r.synced_at));
  }).catch(() => setSync("syncfailed"));

  // 他タブの読み手切替通知で状態系キャッシュを破棄して再取得
  const onExternalReaderChange = async () => {
    let s = await api.getSession().catch(() => null); // api.readerId も同期される
    if (!s) {
      // 切替で世代が進み、このタブの旧トークンが失効している場合はセッションを取り直す。
      // 発行時は共有された preferredReaderId（切替タブが localStorage に書く）を優先する。
      s = await api.init().catch(() => null);
      const preferred = localStorage.getItem("bookshelf.preferredReaderId");
      if (s && preferred && s.reader_id !== preferred && state.readers.some((r) => r.reader_id === preferred)) {
        s = await api.switchReader(preferred).catch(() => s);
      }
    }
    if (!s) return;
    state.reader = state.readers.find((r) => r.reader_id === s.reader_id) || state.reader;
    state.folderId = null;
    updateReaderBadge();
    window.dispatchEvent(new CustomEvent("bookshelf:reader-changed")); // リーダーが開いていれば安全に閉じる
    await loadShelf();
    // 棚以外のタブを見ている場合も、そのタブを描き直す
    if (state.tab === "history") renderHistory();
    else if (state.tab === "bookmarks") renderBookmarks();
    else if (state.tab === "search") renderSearch();
    else if (state.tab === "settings") renderSettings();
  };
  // 相談の既読化に合わせて設定タブの未読バッジをその場で減らす
  document.addEventListener("bookshelf:consult-seen", () => {
    if (state.unseenDone > 0) { state.unseenDone -= 1; buildTabbar(); }
  });
  // アプリへ戻ってきたら未読件数を取り直す（相談の完了は裏で進むため）
  let lastVisCheck = Date.now();
  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState !== "visible") return;
    if (Date.now() - lastVisCheck < 60000) return;
    lastVisCheck = Date.now();
    try {
      const shelf = await api.getShelf();
      state.unseenDone = shelf.consultation_unseen_done || 0;
      buildTabbar();
    } catch (_) {}
  });
  try {
    const bc = new BroadcastChannel("bookshelf");
    bc.addEventListener("message", async (e) => {
      if (e.data && e.data.type === "reader-changed") await onExternalReaderChange();
    });
  } catch (_) {}
  window.addEventListener("storage", async (e) => {
    if (e.key === "bookshelf.preferredReaderId") await onExternalReaderChange();
  });
}

function timeOf(ts) {
  if (!ts) return "";
  const d = new Date(ts * 1000);
  return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}

/* 読み手のアイコン（Kaneko 指示 2026-12-04：名前でなくアイコンで表示する。
   r1=包丁、r2=桃。絵文字ではなく自作 SVG のシルエットで描く） */
const READER_ICONS = {
  r1: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="1.6" y="9.1" width="5.6" height="3.8" rx="1.4"/><path d="M7.5 8.1h9.2c2.6 1.7 4.8 3.9 6.4 6.6-5.4 1-10.9.4-15.8-1.5z"/></svg>',
  r2: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13.1 6.9c.7-2.7 3-4.4 5.9-4.2-.2 2.9-2 4.8-4.7 5.3z"/><path d="M12 8.6c-1.2-2-3.7-3-5.9-2.1-2.5 1-3.6 4-2.9 7.4.7 3.8 3.9 7 7 7 .6 0 1-.3 1.4-.3s.8.3 1.4.3c3.1 0 6.3-3.2 7-7 .7-3.4-.4-6.4-2.9-7.4-2.2-.9-4.7.1-5.9 2.1z"/><path class="cleft" d="M12 9.4c-.8 2.6-.8 6 .2 9.8" fill="none" stroke-width="1.1" stroke-linecap="round"/></svg>',
};
function readerIconSvg(reader) {
  return reader && READER_ICONS[reader.reader_id] ? READER_ICONS[reader.reader_id] : null;
}

function updateReaderBadge() {
  const initial = document.getElementById("readerBadgeInitial");
  const name = document.getElementById("readerBadgeName");
  const badge = document.getElementById("readerBadge");
  if (!state.reader) { initial.textContent = "?"; name.textContent = "読み手を選択"; return; }
  const icon = readerIconSvg(state.reader);
  if (icon) initial.innerHTML = icon; else initial.textContent = [...String(state.reader.display_name || "")][0] || "?";
  initial.style.background = state.reader.badge_color;
  badge.style.setProperty("--rb-color", state.reader.badge_color);
  name.textContent = state.reader.display_name;
}

/* ---------- タブ ---------- */
function buildTabbar() {
  const bar = document.getElementById("tabbar");
  bar.innerHTML = TABS.map((t) => `
    <button type="button" class="tab-btn" data-tab="${t.id}" ${state.tab === t.id ? 'aria-current="page"' : ""}>
      <svg viewBox="0 0 24 24" aria-hidden="true">${t.icon}</svg>
      <span>${t.label}</span><span class="tab-ind" aria-hidden="true"></span>
      ${t.id === "settings" && state.unseenDone > 0 ? `<span class="tab-badge num">${state.unseenDone}</span>` : ""}
    </button>`).join("");
  bar.querySelectorAll(".tab-btn").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
}

const THEME_COLORS = { dark: "#0A0A0C", gray: "#E8E9EC", wood: "#15110E" };
function applyThemeColor(t) {
  const m = document.querySelector('meta[name="theme-color"]');
  if (m && THEME_COLORS[t]) m.setAttribute("content", THEME_COLORS[t]);
}
applyThemeColor((document.documentElement.dataset.theme || "dark").replace("paper", "gray"));

// ヘッダーのスクロール状態（blur を使わず境界と影で段差を作る。ラウンド8 Neon 設計）
{
  const mainEl = document.getElementById("main");
  const headEl = document.querySelector(".app-head");
  if (mainEl && headEl) {
    let sc = false;
    mainEl.addEventListener("scroll", () => {
      const next = mainEl.scrollTop > 4;
      if (next !== sc) { sc = next; headEl.dataset.scrolled = String(next); }
    }, { passive: true });
  }
}

function switchTab(id, fromPop = false) {
  if (!fromPop) navSaveScroll(); // 離れる画面のスクロール位置を現エントリへ残す（#3）
  // 本棚タブの再タップでフォルダからルートへ戻る
  if (id === "shelf" && state.tab === "shelf" && state.folderId && !fromPop) {
    state.folderId = null;
    renderShelf();
    navReplace(); // 履歴は積まず、現エントリの内容だけ現在画面に合わせる
    const m0 = document.getElementById("main");
    if (m0) m0.scrollTop = 0;
    return;
  }
  state.tab = id;
  for (const t of TABS) {
    document.getElementById("view-" + t.id).hidden = t.id !== id;
    const btn = document.querySelector(`.tab-btn[data-tab="${t.id}"]`);
    if (btn) { if (t.id === id) btn.setAttribute("aria-current", "page"); else btn.removeAttribute("aria-current"); }
  }
  const main = document.getElementById("main");
  if (main) main.scrollTop = 0;
  if (id === "history") renderHistory();
  if (id === "bookmarks") renderBookmarks();
  if (id === "search") renderSearch();
  if (id === "settings") renderSettings();
  if (!fromPop) navPush();
  setTimeout(() => updateUI.onScreenChange(), 60);
}

/* ---------- アプリ内履歴（履歴の所有権はこの nav 層に一元化。#7） ----------
   画面遷移のたびに history へ積み、popstate で目標 state との差分だけを冪等に適用する。
   - state は { bs: 1, gen: 連番, tab, folderId, reader, scroll? }。gen で「自分が積んだ
     エントリか」「今いるエントリか」を判定する。
   - リーダー（reader.js）は履歴に一切触らない。開閉はこの層が管理し、popstate 由来の
     閉鎖は "bookshelf:nav-close-reader" イベントで依頼する。
   - 離れるエントリには main のスクロール位置を書き込んでおき、戻ってきたら復元する（#3）。
   - popstate の適用は直列キューで順序を守り、適用中に別の push が割り込んでいたら
     古い pop は捨てる（最新の遷移を正とする）。suppress フラグは廃止した。 */
let readerOpenId = null;
let navGenSeq = 0;        // 最後に自分が積んだ／採用したエントリの gen
let readerEntryGen = null; // 開いているリーダーを積んだエントリの gen
let navApplying = false;   // popstate 適用中（onClose の history.back 抑止に使う）
let bootNavState = null;   // 再読み込み時に採用した既存エントリ（boot 完了後に復元）
let navQueue = Promise.resolve();

function navState() {
  return { bs: 1, gen: navGenSeq, tab: state.tab, folderId: state.folderId || null, reader: readerOpenId };
}
function navPush() {
  exitArmedAt = 0; // 内部遷移が起きたら離脱の武装は解除する（最下層ガード）
  navGenSeq += 1;
  try { history.pushState(navState(), ""); } catch (_) {}
}
function navReplace() {
  try { history.replaceState(navState(), ""); } catch (_) {}
}
/* 離れるエントリへ現在のスクロール位置を書き込む（戻ってきた時に復元する。#3） */
function navSaveScroll() {
  const m = document.getElementById("main");
  const cur = history.state;
  if (!m || !cur || !cur.bs) return;
  try { history.replaceState({ ...cur, scroll: m.scrollTop }, ""); } catch (_) {}
}
/* スクロール復元: 棚の再描画（続きから読む等の非同期節）が後から来ても位置が残るよう、
   数回だけ再設定する。リーダーが開いている間は棚側に触らない。 */
function restoreMainScroll(y) {
  const m = document.getElementById("main");
  if (!m) return;
  const target = y || 0;
  m.scrollTop = target;
  if (!target) return;
  let tries = 0;
  const tick = () => {
    if (readerOpenId) return;
    if (Math.abs(m.scrollTop - target) <= 1) return;
    m.scrollTop = target;
    if (++tries < 10) setTimeout(tick, 60);
  };
  setTimeout(tick, 60);
}
/* nav 層からのリーダー閉鎖依頼（リーダー側は履歴に触れず閉じるだけ） */
function closeReaderFromNav() {
  readerOpenId = null; // onClose 側の「自分で閉じた」判定と二重処理を防ぐため先に落とす
  window.dispatchEvent(new CustomEvent("bookshelf:nav-close-reader"));
}
/* 最下層ガード（Kaneko 依頼 2026-12-05）: 左端スワイプ（ブラウザの戻る）で本棚の
   一番手前からサイトのホームへ落ちてしまうのを防ぐ。履歴の底に
   [ベース（base）][ガード（guard）] の2段を置き、普段はガードの上に居る。
   ガードを越えてベースへ落ちる popstate が来たら「離脱の試み」とみなし、
   ガードを積み直してアプリ内に留まり、トーストで知らせる。短時間（約2秒）以内に
   もう一度ベースへ落ちたら、今度は本当に history.back() でホームへ抜ける。
   内部遷移（navPush）が起きたら武装は解除する（戻る連打の誤爆防止）。 */
let exitArmedAt = 0;
const EXIT_ARM_MS = 2000;
function navPushGuard() {
  try { history.pushState({ ...navState(), guard: true }, ""); } catch (_) {}
}
function handleBaseBack() {
  const now = Date.now();
  if (exitArmedAt && now - exitArmedAt <= EXIT_ARM_MS) {
    exitArmedAt = 0;
    try { history.back(); } catch (_) {} // 2回目: 本当にサイトのホームへ抜ける
    return;
  }
  exitArmedAt = now;
  navPushGuard();
  toast("もう一度スワイプでサイトのホームへ戻ります");
}

function navInit() {
  const s = history.state;
  if (s && s.bs) {
    // 再読み込み: 既存エントリを採用する（gen を引き継ぎ、画面の復元は boot 側で行う）
    navGenSeq = Number.isInteger(s.gen) ? s.gen : 0;
    bootNavState = s;
    if (s.base) {
      // ベースの上で再読み込みされた（通常は一瞬しか居ない場所）: ガードを積み直す
      navPushGuard();
    } else if (navGenSeq === 0 && !s.guard) {
      // 旧版で作られた最下層エントリ: ベースとして印を付け、ガードを積んで守る
      try { history.replaceState({ ...s, base: true }, ""); } catch (_) {}
      navPushGuard();
    }
  } else {
    navGenSeq = 0;
    try { history.replaceState({ ...navState(), base: true }, ""); } catch (_) {}
    navPushGuard();
  }
  window.addEventListener("popstate", (e) => {
    const target = e.state;
    // ベースへ落ちる popstate はキューの順番待ちをさせず即座に受け止める
    // （受け止めが遅れると、その間に次のスワイプで素通りしてしまうため）
    if (target && target.bs && target.base) { handleBaseBack(); return; }
    navQueue = navQueue.then(() => applyNavState(target)).catch(() => {});
  });
}
/* popstate の目標 state を現在の UI 状態へ冪等に適用する（既に目標状態なら何もしない） */
async function applyNavState(s) {
  if (!s || !s.bs) {
    // 自分のエントリでない場所へ来た: リーダーだけは閉じて整合させる
    if (readerOpenId) closeReaderFromNav();
    return;
  }
  // 適用待ちの間に別の push が割り込んでいたら、この pop は古いので捨てる
  const cur = history.state;
  if (cur && cur.bs && Number.isInteger(cur.gen) && Number.isInteger(s.gen) && cur.gen !== s.gen) return;
  navGenSeq = Number.isInteger(s.gen) ? s.gen : navGenSeq;
  navApplying = true;
  try {
    // 閉じる方向を先に適用する（棚が見える状態で残りを当てる）
    if (!s.reader && readerOpenId) closeReaderFromNav();
    if ((s.folderId || null) !== (state.folderId || null)) {
      state.folderId = s.folderId || null;
      await renderShelf();
    }
    if (s.tab && s.tab !== state.tab) switchTab(s.tab, true);
    if (!s.reader) restoreMainScroll(s.scroll || 0);
    // 開く方向: 「進む」でリーダーも再開する（同じ本が開いていれば何もしない）
    if (s.reader && readerOpenId !== s.reader) {
      if (readerOpenId) closeReaderFromNav();
      await openBook(s.reader, { fromPop: true });
    }
  } finally { navApplying = false; }
}

/* ---------- 本棚 ---------- */
async function loadShelf() {
  setSync("syncing");
  try {
    state.shelf = await api.getShelf();
    state.unseenDone = state.shelf.consultation_unseen_done || 0;
    buildTabbar();
    setSync("synced", timeOf(state.shelf.synced_at));
    renderShelf();
  } catch (_) {
    setSync("syncfailed");
    const view = document.getElementById("view-shelf");
    view.innerHTML = `<div class="empty">棚を読み込めませんでした。<br><button type="button" class="clear-btn" id="retryShelf">再試行</button></div>`;
    document.getElementById("retryShelf").addEventListener("click", loadShelf);
    renderOfflineShelfFallback(view); // 圏外でも、端末保存した本だけは開ける導線を残す（ラウンド6）
  }
}

/* 棚が読めない時（圏外起動など）のフォールバック：端末保存の一覧を棚ビューに出す */
async function renderOfflineShelfFallback(view) {
  let offline, core;
  try { [offline, core] = await Promise.all([import("./offline.js?build=20261205083453038-add5bfa6"), import("./offline-core.js?build=20261205083453038-add5bfa6")]); } catch { return; }
  const saved = await offline.listSaved().catch(() => []);
  if (!saved.length || !document.body.contains(view)) return;
  const box = document.createElement("div");
  box.appendChild(sectionEl("オフラインで読める本", `${saved.length} 冊`));
  const list = document.createElement("div");
  list.className = "settings-list";
  for (const m of saved) {
    const row = document.createElement("div");
    row.className = "settings-row offline-row";
    row.innerHTML = `<span class="off-main"><span class="off-title">${escapeHtml(m.title)}</span><span class="off-meta num">${core.formatBytes(m.file_size)} ・ 端末に保存済み</span></span><span class="off-actions"><button type="button" class="mini-btn">開く</button></span>`;
    row.querySelector("button").addEventListener("click", () => openBook(m.file_id, { offlineManifest: m }));
    list.appendChild(row);
  }
  box.appendChild(list);
  view.appendChild(box);
}

function bookCtxOf(book) { return pages.bookContext(book); }
function bookPercent(book) {
  const p = book.my_progress;
  if (!p) return 0;
  if (!book.total_pages) return p.percent ?? 0;
  const { V, S } = bookCtxOf(book);
  return pages.percentOf(book, p.through_page ?? p.page, V, S);
}

/* ペーパーテーマの標本ラベル（DESIGN.md themes.paper.specimen-label）。
   番号体系は Known Gaps で未定のため、表示専用の簡易派生ルールを使う:
   シリーズ名（無ければ書名）の先頭2文字 ＋「・」＋ 巻数2桁ゼロ埋め（巻数が無ければ「単」）。
   例: シリーズ「数学のかんどころ」4巻 → 「数学・04」。詳細は front/README.md。 */
export function specimenLabel(book) {
  const head = [...(book.series_name || book.title || "")].slice(0, 2).join("");
  const vol = book.volume_no != null ? String(book.volume_no).padStart(2, "0") : "単";
  return `${head}・${vol}`;
}

function coverEl(book, { mini = false, inButton = false } = {}) {
  const p = book.my_progress;
  const pct = Math.round(bookPercent(book) * 100);
  const rawAspect = book.cover_aspect || 0.707;
  // 縦長（aspect<=1.0）は高さが伸びすぎないよう 0.85 で頭打ちにする。横長のみ 1.33 まで許す
  const aspect = rawAspect <= 1.0 ? Math.min(0.85, Math.max(0.60, rawAspect)) : Math.min(1.33, rawAspect);
  const dir = book.direction || "ltr";
  const vol = book.volume_no != null ? String(book.volume_no).padStart(2, "0") : "";
  const shortTitle = book.series_name && book.title.startsWith(book.series_name)
    ? book.title.slice(book.series_name.length).replace(/^[\d\s　]+/, "")
    : book.title;
  const el = document.createElement("div");
  el.className = "cov";
  el.dataset.dir = dir;
  el.style.aspectRatio = String(aspect);
  // 未生成表紙のクロス装丁色: 書名ハッシュで落ち着いた8色から決める（全冊同じ青になるのを防ぐ）
  const CLOTH = [[355, "#471E23"], [152, "#1E342A"], [217, "#1C283A"], [12, "#522B22"], [218, "#2C323A"], [45, "#594326"], [290, "#352337"], [260, "#252528"]];
  let _h = 2166136261; const _hs = (book.title || "") + "|" + (book.series_name || "");
  for (let i = 0; i < _hs.length; i++) { _h ^= _hs.charCodeAt(i); _h = Math.imul(_h, 16777619); }
  const _cloth = CLOTH[Math.abs(_h) % CLOTH.length];
  el.style.setProperty("--cov-h", book.cover_hue ?? _cloth[0]);
  el.style.setProperty("--cloth-color", _cloth[1]);
  if (!inButton) {
    el.setAttribute("role", "img");
    el.setAttribute("aria-label", pages.displayTitle(book));
  }
  el.innerHTML = `
    <div class="k-top"><span class="k-series">${escapeHtml(book.series_name || "")}</span>${vol ? `<span class="k-no">${vol}</span>` : ""}</div>
    <div class="k-title">${escapeHtml(shortTitle)}</div>
    ${book.publisher ? `<div class="k-pub">${escapeHtml(book.publisher)}</div>` : ""}
    <span class="specimen">${escapeHtml(specimenLabel(book))}</span>
    ${p && pct > 0 ? `<div class="prog"><i style="width:${p.is_finished ? 100 : pct}%"></i></div>` : ""}`;
  // 実表紙の生成/取得をフックする（可視になったら非同期。失敗時は装丁カバーのまま）
  watchCover(el, book);
  return el;
}

function fillCellMeta(meta, book) {
  const p = book.my_progress;
  if (p && p.is_finished) meta.innerHTML = `<span class="cell-finished">読了</span>`;
  else if (p) {
    const { V, S } = bookCtxOf(book);
    const d = pages.pageDisplay(book, p.page, V, S);
    meta.textContent = `${d.text} ・ ${Math.round(bookPercent(book) * 100)}%`;
  } else meta.textContent = book.total_pages ? `全${book.total_pages}ページ` : "ページ数未登録";
}

function cellEl(book) {
  const wrap = document.createElement("div");
  wrap.className = "cell";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "cell-open";
  btn.appendChild(coverEl(book, { inButton: true }));
  btn.addEventListener("click", () => openBook(book.file_id));
  const title = document.createElement("div");
  title.className = "cell-title"; // 書名は常時表示（設定で消せない）
  title.textContent = pages.displayTitle(book);
  const meta = document.createElement("div");
  meta.className = "cell-meta num";
  fillCellMeta(meta, book);
  wrap.append(btn, title, meta);
  return wrap;
}

/* 棚行（v2）: 本は棚板の上に接地して立ち、書名キャプションは棚板の下に置く */
function shelfCols() { const w = window.innerWidth || 390; return w >= 900 ? 5 : w >= 600 ? 4 : 3; }
function shelfRowsEl(books) {
  const frag = document.createDocumentFragment();
  const cols = shelfCols();
  for (let i = 0; i < books.length; i += cols) {
    const chunk = books.slice(i, i + cols);
    const row = document.createElement("div");
    row.className = "shelf-row";
    const cav = document.createElement("div");
    cav.className = "shelf-cavity";
    const g = document.createElement("div");
    g.className = "grid";
    const caps = document.createElement("div");
    caps.className = "shelf-captions";
    for (const b of chunk) {
      const c = document.createElement("div");
      c.className = "cell";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cell-open";
      btn.appendChild(coverEl(b, { inButton: true }));
      btn.addEventListener("click", () => openBook(b.file_id));
      c.appendChild(btn);
      g.appendChild(c);
      const cap = document.createElement("div");
      cap.className = "book-caption";
      const t = document.createElement("p");
      t.className = "book-caption-title";
      t.textContent = pages.displayTitle(b);
      const m = document.createElement("div");
      m.className = "book-caption-meta num";
      fillCellMeta(m, b);
      cap.append(t, m);
      caps.appendChild(cap);
    }
    cav.appendChild(g);
    const plank = document.createElement("div");
    plank.className = "shelf-plank";
    plank.setAttribute("aria-hidden", "true");
    plank.innerHTML = '<div class="shelf-plank-top"></div><div class="shelf-plank-bevel"></div><div class="shelf-plank-front"></div>';
    row.append(cav, plank, caps);
    frag.appendChild(row);
  }
  return frag;
}

/* フォルダの子孫フォルダにある本も含めた冊数と代表本（親子関係をたどる） */
function descendantBooks(folderId, folders, books) {
  const ids = new Set([folderId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const f of folders || []) {
      if (f.parent_id && ids.has(f.parent_id) && !ids.has(f.folder_id)) { ids.add(f.folder_id); grew = true; }
    }
  }
  return books.filter((b) => ids.has(b.folder_id));
}

/* フォルダ内表示と同じ並び順（シリーズ名 → 巻数 → 書名） */
const byShelfOrder = (a, b) => (a.series_name || "").localeCompare(b.series_name || "") || (a.volume_no ?? 999) - (b.volume_no ?? 999) || a.title.localeCompare(b.title);

function folderCellEl(folder, books) {
  const wrap = document.createElement("div");
  wrap.className = "cell";
  const inFolder = descendantBooks(folder.folder_id, state.shelf ? state.shelf.folders : [], books);
  const recent = [...inFolder].filter((b) => b.my_progress).sort((a, b) => (b.my_progress.last_read_at || 0) - (a.my_progress.last_read_at || 0))[0];
  /* 表紙は最大3枚とも実物にする（Kaneko 依頼 2026-12-05、追記13で候補を子孫まで拡張）:
     候補は「そのフォルダ＋全ての子孫フォルダの本」（inFolder）。前面は配下で最近読んだ本を
     最優先し、無ければフォルダ内表示と同じ並び順（シリーズ名→巻数→書名）の先頭。
     2枚目・3枚目は前面を除いた残りを並び順で続ける。候補が足りない分は従来の飾りのまま。
     冊数表示と「前回」は従来どおり子孫込み・最近読んだ本で出す。 */
  const pool = [...inFolder].sort(byShelfOrder);
  const front = recent || pool[0] || null;
  const rest = front ? pool.filter((b) => b !== front) : pool;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "fcell";
  const peek2 = document.createElement("span"); peek2.className = "slip-peek slip-peek-2"; peek2.setAttribute("aria-hidden", "true");
  const peek1 = document.createElement("span"); peek1.className = "slip-peek slip-peek-1"; peek1.setAttribute("aria-hidden", "true");
  if (rest[1]) peek2.appendChild(coverEl(rest[1], { mini: true, inButton: true }));
  if (rest[0]) peek1.appendChild(coverEl(rest[0], { mini: true, inButton: true }));
  btn.append(peek2, peek1);
  if (front) {
    const thumb = document.createElement("div");
    thumb.className = "fthumb";
    thumb.appendChild(coverEl(front, { mini: true, inButton: true }));
    btn.appendChild(thumb);
  }
  const lip = document.createElement("div");
  lip.className = "slipcase-lip";
  lip.innerHTML = `<span class="slip-count num">全${inFolder.length}冊</span>`;
  btn.appendChild(lip);
  btn.addEventListener("click", () => { navSaveScroll(); state.folderId = folder.folder_id; renderShelf(); navPush(); const m = document.getElementById("main"); if (m) m.scrollTop = 0; });
  const title = document.createElement("div");
  title.className = "cell-title";
  title.textContent = folder.name;
  const meta = document.createElement("div");
  meta.className = "cell-meta";
  meta.textContent = recent ? `前回: ${pages.displayTitle(recent)}` : "";
  wrap.append(btn, title, meta);
  return wrap;
}

function sectionEl(label, countText) {
  const s = document.createElement("div");
  s.className = "sec-label";
  s.innerHTML = `<h2>${escapeHtml(label)}</h2><span class="cnt num">${escapeHtml(countText || "")}</span>`;
  return s;
}
function boardEl() { const b = document.createElement("div"); b.className = "board"; b.setAttribute("aria-hidden", "true"); return b; }
function gridOf(cells, cls = "") { const g = document.createElement("div"); g.className = "grid" + (cls ? " " + cls : ""); cells.forEach((c) => g.appendChild(c)); return g; }

let shelfRenderSeq = 0;
async function renderShelf() {
  const seq = ++shelfRenderSeq;
  const view = document.getElementById("view-shelf");
  view.innerHTML = "";
  const shelf = state.shelf;
  if (!shelf) return;
  const books = shelf.books || [];

  // フォルダ内表示（子フォルダを先に、次に直下の本。戻るは親フォルダへ）
  if (state.folderId) {
    const folders = shelf.folders || [];
    const folderIds = new Set(folders.map((f) => f.folder_id));
    const folder = folders.find((f) => f.folder_id === state.folderId);
    // 棚ルート直下のフォルダの「戻る」は、ルートフォルダ自身でなく本棚ルートへ
    const topIds = new Set(folders.filter((f) => !folderIds.has(f.parent_id)).map((f) => f.folder_id));
    const parentRaw = folder && folderIds.has(folder.parent_id) ? folders.find((f) => f.folder_id === folder.parent_id) : null;
    const parent = parentRaw && !topIds.has(parentRaw.folder_id) ? parentRaw : null;
    const crumb = document.createElement("div");
    crumb.className = "folder-crumb";
    const back = document.createElement("button");
    back.type = "button"; back.className = "crumb-back";
    back.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M14.5 5.5 8 12l6.5 6.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>${escapeHtml(parent ? parent.name : "本棚")}`;
    back.setAttribute("aria-label", parent ? `${parent.name}へ戻る` : "本棚へ戻る");
    back.addEventListener("click", () => {
      if (history.state && history.state.bs) history.back();
      else { state.folderId = parent ? parent.folder_id : null; renderShelf(); }
    });
    // フォルダ名は直下の見出し（sec-label）が担うため、パンくず側には重ねて出さない
    crumb.append(back);
    view.appendChild(crumb);
    view.appendChild(sectionEl(folder ? folder.name : "フォルダ", `全${descendantBooks(state.folderId, folders, books).length}冊`));
    const children = folders.filter((f) => f.parent_id === state.folderId)
      .sort((a, b) => a.name.localeCompare(b.name, "ja"));
    if (children.length) {
      view.appendChild(gridOf(children.map((f) => folderCellEl(f, books)), "folder-grid"));
    }
    const inFolder = books.filter((b) => b.folder_id === state.folderId)
      .sort((a, b) => (a.series_name || "").localeCompare(b.series_name || "") || (a.volume_no ?? 999) - (b.volume_no ?? 999) || a.title.localeCompare(b.title));
    if (!inFolder.length && !children.length) {
      const e = document.createElement("div");
      e.className = "empty";
      e.innerHTML = `このフォルダは空です。<br>Drive に本を入れるとここに並びます。`;
      view.appendChild(e);
    } else if (inFolder.length) {
      view.appendChild(shelfRowsEl(inFolder));
    }
    return;
  }

  // 続きから読む（横スクロールレーン・複数冊）を最上段に置く（Tier 1：まず続きから手が伸びる導線）。
  // 端末引き継ぎの注記は独立バナーにせず、先頭カードの中に統合する（同じ本が二重に出ないように）。
  let cont = null;
  try { cont = await api.getContinueReading(); } catch (_) {}
  if (seq !== shelfRenderSeq) return; // 描画競合: 新しい描画が始まっていたら中断
  const contItems = (cont && cont.items) || [];
  if (contItems.length) {
    view.appendChild(sectionEl("続きから読む", "最近開いた順"));
    const lane = document.createElement("div");
    lane.className = "hero-lane";
    const myLabel = deviceLabel();
    contItems.forEach((item, idx) => {
      // 自端末の名前が未設定の間は「別端末」判定ができないため、注記は出さない（誤発火防止）
      const crossDevice = idx === 0 && myLabel && shelf.resume && shelf.resume.file_id === item.book.file_id
        && shelf.resume.device_label && shelf.resume.device_label !== myLabel;
      lane.appendChild(heroEl(item.book, item.progress, crossDevice ? shelf.resume.device_label : null));
    });
    view.appendChild(lane);
  }

  // 相手からのおすすめ段（相手が読了・自分は未読了／相手の付箋つき。§30）
  try {
    const rec = await api.getRecommendations();
    if (seq !== shelfRenderSeq) return;
    const pf = (rec && rec.partner_finished) || [];
    const noted = (rec && rec.noted) || [];
    if (pf.length || noted.length) {
      view.appendChild(sectionEl("相手からのおすすめ", "相手が読了・自分はまだの本"));
      if (pf.length) view.appendChild(gridOf(pf.map((x) => cellEl(x.book))));
      if (noted.length) {
        const n = document.createElement("div");
        n.className = "rec-note-line";
        n.textContent = "付箋つきのおすすめ：" + noted.map((x) => {
          const author = (state.readers || []).find((r) => r.reader_id === x.note_author);
          return `『${pages.displayTitle(x.book)}』（${author ? author.display_name : "相手"}）`;
        }).join("、");
        view.appendChild(n);
        view.appendChild(gridOf(noted.map((x) => cellEl(x.book))));
      }
      view.appendChild(boardEl());
    }
  } catch (_) { /* おすすめは補助情報。失敗しても棚は出す */ }

  // フォルダ段: 棚ルート（書類保管庫）が1つだけの時は、そのフォルダ自体をセルで出さず
  // 「開いた状態」として中身（子フォルダ＋直下の本）をルートに並べる（Kaneko 指示 2026-12-04）
  const allFolders = shelf.folders || [];
  if (allFolders.length) {
    const ids = new Set(allFolders.map((f) => f.folder_id));
    const topFolders = allFolders.filter((f) => !ids.has(f.parent_id));
    const home = topFolders.length === 1 ? topFolders[0] : null;
    if (home) {
      const children = allFolders.filter((f) => f.parent_id === home.folder_id)
        .sort((a, b) => a.name.localeCompare(b.name, "ja"));
      if (children.length) {
        view.appendChild(sectionEl("フォルダ", `${children.length}フォルダ`));
        view.appendChild(gridOf(children.map((f) => folderCellEl(f, books)), "folder-grid"));
      }
      const direct = books.filter((b) => b.folder_id === home.folder_id)
        .sort((a, b) => (a.series_name || "").localeCompare(b.series_name || "") || (a.volume_no ?? 999) - (b.volume_no ?? 999) || a.title.localeCompare(b.title));
      if (direct.length) {
        view.appendChild(sectionEl(home.name, `${direct.length}冊`));
        view.appendChild(shelfRowsEl(direct));
      }
    } else {
      view.appendChild(sectionEl("フォルダ", `${topFolders.length}フォルダ`));
      view.appendChild(gridOf(topFolders.map((f) => folderCellEl(f, books)), "folder-grid"));
    }
  }

  // シリーズ別セクション（フォルダ内の本はフォルダ段から開くため、ここでは二重に出さない）
  const groups = new Map();
  for (const b of books) {
    if (b.folder_id) continue;
    const key = b.series_name || "その他";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(b);
  }
  for (const [label, list] of groups) {
    const sorted = [...list].sort((a, b) => (a.volume_no ?? 999) - (b.volume_no ?? 999));
    view.appendChild(sectionEl(label, `${list.length}冊`));
    view.appendChild(shelfRowsEl(sorted));
  }
  if (!books.length) {
    const e = document.createElement("div");
    e.className = "empty";
    e.innerHTML = `本がまだありません。<br>Drive の棚フォルダに本を入れるとここに並びます。`;
    view.appendChild(e);
  }
}

function heroEl(book, progress, crossDeviceLabel = null) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "hero";
  btn.dataset.dir = book.direction || "ltr";
  const pct = Math.round(bookPercent({ ...book, my_progress: progress }) * 100);
  const { V, S } = pages.bookContext(book);
  const d = pages.pageDisplay(book, progress.page, V, S);
  const denom = book.total_pages ? V.length - (pages.posInV(S, V) || 1) + 1 : 0;
  const remain = denom && progress ? Math.max(0, denom - (pages.logicalOf(progress.through_page ?? progress.page, V, S) || 0)) : null;
  btn.innerHTML = `
    <span class="hero-info">
      <span class="h-ttl">${escapeHtml(pages.displayTitle(book))}</span>
      <span class="h-meta num">${d.text}${denom ? ` / ${denom}` : ""}${remain != null ? ` ・ 残り${remain}ページ` : ""}</span>
      <span class="sig"><i style="width:${pct}%"></i></span>
      ${crossDeviceLabel ? `<span class="lane-note">${escapeHtml(crossDeviceLabel)} で読んでいた本です</span>` : ""}
      <span class="h-row"><span class="h-when">${pages.relativeTime(progress.last_read_at)}に読んだ${progress.device_label ? ` ・ ${escapeHtml(progress.device_label)}` : ""}</span><span class="resume-btn">続きを読む</span></span>
    </span>`;
  btn.insertBefore(coverEl(book, { inButton: true }), btn.firstChild);
  btn.addEventListener("click", () => openBook(book.file_id));
  return btn;
}

/* ---------- 本を開く ---------- */
async function openBook(fileId, opts = {}) {
  if (readerOpenId === fileId) return; // 同じ本の二重オープン（連打）では履歴を積まない
  document.getElementById("tabbar").hidden = true;
  if (!opts.fromPop) navSaveScroll(); // 開く前の棚スクロールを現エントリへ残す（#3）
  readerOpenId = fileId;
  if (!opts.fromPop) navPush();
  readerEntryGen = navGenSeq;
  const readerMod = await import("./reader.js?build=20261205083453038-add5bfa6");
  await readerMod.openReader(fileId, {
    readerName: state.reader ? state.reader.display_name : "",
    readerColor: state.reader ? state.reader.badge_color : "#999",
    setSync,
    onClose: () => {
      const wasOpen = readerOpenId === fileId;
      readerOpenId = null;
      loadShelf();
      if (!wasOpen || navApplying) return; // popstate 由来の閉鎖では履歴はブラウザが既に動かしている
      // UI から閉じた: 現在のエントリがこの本のリーダーエントリなら1つ戻して対にする。
      // 既に別のエントリへ移っている場合は、現エントリを「リーダー無し」に置き換えて整合させる
      const cur = history.state;
      if (cur && cur.bs && cur.reader === fileId && cur.gen === readerEntryGen) history.back();
      else navReplace();
    },
  }, opts);
}

/* ---------- 読み手切替シート ---------- */
async function pendingForCurrentReader() {
  // 退避は読み手×本のキーで分かれている（reader.js）。旧形式の単一キーが残っていれば読み手一致分だけ拾う
  const readerMod = await import("./reader.js?build=20261205083453038-add5bfa6");
  const mine = readerMod.listPending().filter((p) => state.reader && p.reader_id === state.reader.reader_id);
  const legacyRaw = localStorage.getItem("bookshelf.pendingProgress");
  if (legacyRaw) {
    try { const lp = JSON.parse(legacyRaw); if (lp && state.reader && lp.reader_id === state.reader.reader_id) mine.push(lp); } catch (_) {}
  }
  return mine;
}

function openReaderSwitchSheet(firstTime = false) {
  return new Promise(async (resolve) => {
    const pendings = state.reader ? await pendingForCurrentReader() : [];
    const hasUnsaved = pendings.length > 0;
  const { el, close } = openSheet(`
    <h3>読み手を選ぶ</h3>
    <p class="sheet-sub">進捗・しおり・履歴は読み手ごとに記録されます。</p>
    ${hasUnsaved ? `<div class="pending-choice">未送信の読書位置があります。
      <div class="pc-btns">
        <button type="button" data-pc="discard" class="primary">保存せず切替（既定）</button>
        <button type="button" data-pc="save">保存して切替</button>
      </div></div>` : ""}
    <div class="reader-options"></div>
  `, "読み手の切り替え", { dismissible: !firstTime });
  let pendingChoice = "discard";
  el.querySelectorAll("[data-pc]").forEach((b) => b.addEventListener("click", () => {
    pendingChoice = b.dataset.pc;
    el.querySelectorAll("[data-pc]").forEach((x) => x.classList.toggle("primary", x === b));
  }));
  const list = el.querySelector(".reader-options");
  for (const r of state.readers) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "reader-option";
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", state.reader && state.reader.reader_id === r.reader_id ? "true" : "false");
    b.setAttribute("aria-label", r.display_name);
    const icon = readerIconSvg(r);
    b.innerHTML = `<span class="rb-initial ro-icon" style="background:${escapeAttr(r.badge_color)};--rb-color:${escapeAttr(r.badge_color)}">${icon || escapeHtml([...String(r.display_name || "")][0] || "")}</span>
      <span class="ro-name">${escapeHtml(r.display_name || "")}</span>
      ${state.reader && state.reader.reader_id === r.reader_id ? '<span class="ro-now">選択中</span>' : ""}`;
    b.addEventListener("click", async () => {
      if (b.disabled) return;
      if (state.reader && state.reader.reader_id === r.reader_id) { close(); resolve(); return; }
      // 連打で複数の切替が並行しないよう、処理中は全選択肢を無効化する
      list.querySelectorAll(".reader-option").forEach((x) => { x.disabled = true; });
      if (hasUnsaved && pendingChoice === "save") {
        const readerMod = await import("./reader.js?build=20261205083453038-add5bfa6");
        await readerMod.flushPendingProgress().catch(() => {});
      } else if (hasUnsaved) {
        // 既定は破棄：現在の読み手の退避キーだけを消す（他人の退避には触れない）
        for (const p of pendings) localStorage.removeItem(`bookshelf.pendingProgress.${p.reader_id}.${p.file_id}`);
        localStorage.removeItem("bookshelf.pendingProgress");
      }
      try {
        await api.switchReader(r.reader_id);
        state.reader = r;
        state.folderId = null;
        localStorage.setItem("bookshelf.preferredReaderId", r.reader_id);
        try { new BroadcastChannel("bookshelf").postMessage({ type: "reader-changed" }); } catch (_) {}
        window.dispatchEvent(new CustomEvent("bookshelf:reader-changed"));
        updateReaderBadge();
        close();
        await loadShelf();
        // 棚以外のタブを見ている場合も、そのタブを新しい読み手で描き直す（前の人の表示を残さない）
        if (state.tab === "history") renderHistory();
        else if (state.tab === "bookmarks") renderBookmarks();
        else if (state.tab === "search") renderSearch();
        else if (state.tab === "settings") renderSettings();
        toast(`${r.display_name} に切り替えました`);
        resolve();
      } catch (_) {
        toast("切り替えに失敗しました");
        list.querySelectorAll(".reader-option").forEach((x) => { x.disabled = false; });
        if (!firstTime) resolve();
      }
    });
    list.appendChild(b);
  }
  if (firstTime && !state.readers.length) {
    list.innerHTML = `<div class="empty">読み手が取得できませんでした。通信を確認してください。<br><button type="button" class="clear-btn" id="retryBoot">再試行</button></div>`;
    const rb = list.querySelector("#retryBoot");
    if (rb) rb.addEventListener("click", () => location.reload());
  }
  });
}

/* ---------- 履歴 ---------- */
/* 読書時間の段階表記（§30 の進捗並置と同じく、細かい数字で競わせない）。
   1時間以上は10分刻みに丸め、「約1時間33分」のような中途半端な精密さを出さない（Neon r6 指摘） */
function formatDurationStage(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  if (s < 60) return "1分未満";
  const m = Math.floor(s / 60);
  if (m < 60) return `約${m}分`;
  const rounded = Math.round(m / 10) * 10;
  const h = Math.floor(rounded / 60);
  const rest = rounded % 60;
  if (rest === 0) return `約${h}時間`;
  if (rest === 30 && h <= 3) return `約${h}時間半`;
  return `約${h}時間${rest}分`;
}

/* 読書の記録（F28/F29、ラウンド6）：履歴タブの冒頭に静かに置く。記録が無ければ節ごと出さない */
async function renderStats(box) {
  let stats = null;
  try { stats = await api.getStats(); } catch (_) {}
  if (!stats || !stats.totals) return;
  const t = stats.totals;
  const top = stats.top_books || [];
  if (!t.seconds && !t.pages && !t.finished_books && !top.length) return;
  const wrap = document.createElement("div");
  wrap.className = "stats-wrap";
  wrap.appendChild(sectionEl("読書の記録", "これまでの合計"));
  const nums = document.createElement("div");
  nums.className = "stats-nums";
  nums.innerHTML = `
    <div class="stat-item"><span class="stat-value num">${escapeHtml(formatDurationStage(t.seconds))}</span><span class="stat-label">読んだ時間</span></div>
    <div class="stat-item"><span class="stat-value num">${(t.pages || 0).toLocaleString("ja-JP")}</span><span class="stat-label">読んだページ</span></div>
    <div class="stat-item"><span class="stat-value num">${t.finished_books || 0}</span><span class="stat-label">読了した本</span></div>`;
  wrap.appendChild(nums);
  const days = stats.last_14_days || [];
  if (days.length) {
    const rawMax = Math.max(0, ...days.map((d) => d.seconds || 0));
    const maxSec = Math.max(60, rawMax);
    const bars = document.createElement("div");
    bars.className = "stats-days";
    bars.setAttribute("role", "img");
    bars.setAttribute("aria-label", "直近14日の読書時間");
    days.forEach((d, i) => {
      const cell = document.createElement("div");
      cell.className = "stats-day";
      const h = Math.max(4, Math.round(((d.seconds || 0) / maxSec) * 100));
      // 日付ラベルは右端（今日）から間引く。左端起点だと最終2件が隣接して衝突する（Neon r6 指摘）
      const showDate = (days.length - 1 - i) % 3 === 0;
      const dateLabel = d.date ? `${Number(d.date.slice(5, 7))}/${Number(d.date.slice(8, 10))}` : "";
      cell.innerHTML = `<span class="sd-track"><span class="sd-bar${(d.seconds || 0) === 0 ? " sd-zero" : ""}" style="height:${h}%"></span></span><span class="sd-date num">${showDate ? dateLabel : ""}</span>`;
      cell.title = `${d.date} ・ ${formatDurationStage(d.seconds || 0)} ・ ${d.pages || 0}ページ`;
      bars.appendChild(cell);
    });
    wrap.appendChild(bars);
    const cap = document.createElement("p");
    cap.className = "stats-note";
    cap.textContent = rawMax > 0 ? `直近14日の読んだ時間（いちばん多い日で ${formatDurationStage(rawMax)}）` : "直近14日はまだ記録がありません";
    wrap.appendChild(cap);
  }
  const note = document.createElement("p");
  note.className = "stats-note";
  note.textContent = "時間は、開いてから閉じるまでの記録からの目安です。";
  wrap.appendChild(note);
  if (top.length) {
    wrap.appendChild(sectionEl("よく開く本", ""));
    // 履歴行（表紙つき）と造形を分け、上限も3件に抑えて履歴タブの主役を履歴に戻す（Neon r6 指摘）
    for (const b of top.slice(0, 3)) {
      const row = document.createElement("button");
      row.type = "button"; row.className = "list-row top-row";
      row.innerHTML = `<span class="lr-title">${escapeHtml(b.title)}</span><span class="lr-meta num">${b.opens}回 ・ ${escapeHtml(pages.relativeTime(b.last_read_at))}</span>`;
      row.addEventListener("click", () => openBook(b.file_id));
      wrap.appendChild(row);
    }
  }
  box.replaceChildren(wrap);
}

async function renderHistory() {
  const view = document.getElementById("view-history");
  view.innerHTML = "";
  const statsBox = document.createElement("div");
  view.appendChild(statsBox);
  renderStats(statsBox);
  view.appendChild(sectionEl("履歴", "最近開いた順"));
  let data = null;
  try { data = await api.getHistory(); } catch (_) {}
  const items = (data && data.items) || [];
  if (!items.length) {
    view.innerHTML += `<div class="empty">まだ読んだ本がありません。<br>本を開くと、ここに履歴が残ります。<br><button type="button" class="clear-btn" data-go="shelf">本棚へ戻る</button></div>`;
  } else {
    for (const it of items) {
      const row = document.createElement("button");
      row.type = "button"; row.className = "list-row";
      const book = (state.shelf?.books || []).find((b) => b.file_id === it.file_id);
      let pageText = "";
      if (book && book.total_pages) {
        const { V, S } = pages.bookContext(book);
        const d = pages.pageDisplay(book, it.page, V, S);
        const denom = V.length - (pages.posInV(S, V) || 1) + 1;
        const logical = pages.logicalOf(it.page, V, S);
        pageText = logical != null && logical > 0 ? `${d.text} / ${denom}` : d.text;
      }
      const abs = it.last_read_at ? new Date(it.last_read_at * 1000).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
      const cov = book ? coverEl(book) : null;
      if (cov) { cov.classList.add("hist-cov"); row.appendChild(cov); }
      const main = document.createElement("span");
      main.className = "lr-main";
      main.innerHTML = `<span class="lr-title">${escapeHtml(it.title || it.file_id)}</span><br><span class="lr-meta num">${pageText ? escapeHtml(pageText) + " ・ " : ""}${pages.relativeTime(it.last_read_at)}（${abs}）${it.device_label ? " ・ " + escapeHtml(it.device_label) : ""}</span>`;
      row.appendChild(main);
      row.addEventListener("click", () => openBook(it.file_id));
      view.appendChild(row);
    }
  }
  const go = view.querySelector("[data-go=shelf]");
  if (go) go.addEventListener("click", () => switchTab("shelf"));
}

/* ---------- しおり ---------- */
async function renderBookmarks() {
  const view = document.getElementById("view-bookmarks");
  view.innerHTML = "";
  view.appendChild(sectionEl("しおり", ""));
  let data = null;
  try { data = await api.getBookmarks(); } catch (_) {}
  const items = (data && data.items) || [];
  if (!items.length) {
    view.innerHTML += `<div class="empty">しおりはまだありません。<br>読んでいる本でしおりを打つと、ここに並びます。</div>`;
    return;
  }
  for (const it of items) {
    const book = (state.shelf?.books || []).find((b) => b.file_id === it.file_id);
    let label = "";
    let onHidden = false;
    if (book && book.total_pages) {
      const { V, S } = pages.bookContext(book);
      onHidden = pages.posInV(it.page, V) == null; // 非表示ページ上のしおり
      // ラベルは寄せ先（実際に開くページ）で生成する（非表示ページをそのまま渡すと物理番号が出てしまう）
      label = pages.pageDisplay(book, pages.resolveDisplayPage(it.page, V), V, S).text;
    }
    const row = document.createElement("button");
    row.type = "button"; row.className = "list-row";
    row.innerHTML = `<span class="lr-main"><span class="lr-title">${escapeHtml(it.title || it.file_id)}</span><br><span class="lr-meta num">${escapeHtml(label)}${it.chapter_title ? " ・ " + escapeHtml(it.chapter_title) : ""}${onHidden ? "（非表示ページ上のしおり — 近くの表示ページで開きます）" : ""}</span>${it.memo ? `<br><span class="lr-meta">${escapeHtml(it.memo)}</span>` : ""}</span>`;
    row.addEventListener("click", () => openBook(it.file_id, { initialPhysPage: it.page }));
    view.appendChild(row);
  }
}

/* ---------- 検索 ---------- */
function renderSearch() {
  const view = document.getElementById("view-search");
  view.innerHTML = "";
  view.appendChild(sectionEl("検索", "書名・シリーズ名"));
  const box = document.createElement("div");
  box.className = "search-box";
  box.innerHTML = `<input type="search" id="searchInput" placeholder="書名やシリーズ名で探す" aria-label="本を検索" value="${escapeAttr(state.searchQuery)}">`;
  view.appendChild(box);
  const results = document.createElement("div");
  results.className = "search-results";
  view.appendChild(results);
  const draw = () => {
    results.innerHTML = "";
    const q = state.searchQuery.trim();
    const books = (state.shelf?.books || []).filter((b) => !q || b.title.includes(q) || (b.series_name || "").includes(q));
    if (!books.length) {
      results.innerHTML = `<div class="empty">「${escapeHtml(q)}」に合う本が見つかりませんでした。<br><button type="button" class="clear-btn" id="clearSearch">条件をクリア</button></div>`;
      results.querySelector("#clearSearch").addEventListener("click", () => { state.searchQuery = ""; renderSearch(); });
      return;
    }
    // 検索結果もフォルダ画面と同じ棚行（棚板＋キャプション）で出す（見え方の統一）
    results.appendChild(shelfRowsEl(books));
  };
  box.querySelector("#searchInput").addEventListener("input", (e) => { state.searchQuery = e.target.value; draw(); });
  draw();
}

/* ---------- 設定 ---------- */
function renderSettings() {
  const view = document.getElementById("view-settings");
  const theme = (document.documentElement.dataset.theme || "dark").replace("paper", "gray");
  view.innerHTML = `
    <div class="sec-label"><h2>設定</h2><span class="cnt">${api.mode === "fixture" ? "モックデータ表示中" : ""}</span></div>
    <div class="sec-label"><h2>テーマ</h2></div>
    <div class="seg" role="group" aria-label="テーマ">
      <button type="button" data-theme-btn="dark" aria-pressed="${theme === "dark"}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 13.5A8.5 8.5 0 1 1 10.5 4a7 7 0 0 0 9.5 9.5z"/></svg>黒</button>
      <button type="button" data-theme-btn="gray" aria-pressed="${theme === "gray"}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3.5h8L19 8v12.5H6z"/><path d="M13.5 3.5V8H19"/><path d="M9 12h6M9 15.5h6"/></svg>白灰</button>
      <button type="button" data-theme-btn="wood" aria-pressed="${theme === "wood"}"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="5.2"/><circle cx="12.8" cy="11.2" r="1.8"/></svg>マット茶</button>
    </div>
    <p style="font-size:11px;color:var(--faint)">テーマはこの端末に保存されます。切替はこの設定内でのみ行います。</p>
    <div class="sec-label"><h2>読み手・端末</h2></div>
    <div class="settings-list">
      <button type="button" class="settings-row" id="setReader">読み手を切り替える<span class="sr-note">${state.reader ? escapeHtml(state.reader.display_name) : "未選択"}</span></button>
      <div class="settings-row">この端末の名前<span class="sr-note"><input id="deviceLabelInput" type="text" value="${escapeAttr(deviceLabel())}" aria-label="この端末の名前" style="font-size:16px;background:var(--surface-2);color:var(--text);border:1px solid var(--line);border-radius:4px;padding:4px 8px;width:130px"></span></div>
      <button type="button" class="settings-row" id="setSync">今すぐ同期する<span class="sr-note">手動実行</span></button>
    </div>
    <div class="sec-label"><h2>相談</h2></div>
    <div class="settings-list">
      <button type="button" class="settings-row" id="setConsult">うみに相談する${state.unseenDone > 0 ? `<span class="sr-note">完了 ${state.unseenDone} 件</span>` : ""}</button>
    </div>
    <div class="sec-label"><h2>データ</h2></div>
    <div class="settings-list">
      <button type="button" class="settings-row" id="setExport">自分のデータを書き出す<span class="sr-note">JSON</span></button>
      ${api.mode === "fixture" ? `<button type="button" class="settings-row" id="setConflict">（開発用）進捗の競合を再現<span class="sr-note">次の保存で 409</span></button>` : ""}
    </div>
    <div class="sec-label"><h2>オフライン保存</h2></div>
    <div id="settingsOffline"><p class="offline-empty">読み込み中…</p></div>
    <div class="sec-label"><h2>権限とデータについて</h2></div>
    <div class="settings-list">
      <div class="settings-note-block">
        <p>この本棚は、Google Drive の「書類保管庫」フォルダだけを<strong>読み取り専用</strong>で開きます。Drive のファイルを編集したり削除したりすることはありません。</p>
        <p>本の原本は Drive に置いたまま、読むページだけをその都度読み込みます。読んだ位置・しおり・履歴は2人で共有する棚に保存されるので、端末を変えても続きから読めます。</p>
        <p>相談は、いま開いている画面・本・ページの情報と一緒にうみへ届きます。本文だけ書けば大丈夫です。</p>
      </div>
    </div>`;
  view.querySelectorAll("[data-theme-btn]").forEach((b) => b.addEventListener("click", () => {
    document.documentElement.dataset.theme = b.dataset.themeBtn;
    localStorage.setItem("bookshelf.theme", b.dataset.themeBtn);
    applyThemeColor(b.dataset.themeBtn);
    renderSettings();
  }));
  view.querySelector("#setReader").addEventListener("click", () => openReaderSwitchSheet());
  view.querySelector("#deviceLabelInput").addEventListener("change", (e) => {
    const val = e.target.value.trim();
    if (val) localStorage.setItem("bookshelf.deviceLabel", val);
    else localStorage.removeItem("bookshelf.deviceLabel"); // 未設定を許す（相談の文脈にも null で送る）
    toast("端末名を保存しました");
  });
  view.querySelector("#setSync").addEventListener("click", async () => {
    setSync("syncing");
    try { const r = await syncFully(); await loadShelf(); toast(r && r.status === "partial" ? "同期が途中です。もう一度押すと続きます" : "同期しました"); } catch (_) { setSync("failed"); }
  });
  view.querySelector("#setConsult").addEventListener("click", () => openConsultSheet({ screen: "settings", readerName: state.reader ? state.reader.display_name : "" }));
  view.querySelector("#setExport").addEventListener("click", async () => {
    if (api.mode !== "live") { toast("モック表示中は書き出せません（実 API: GET /api/export）"); return; }
    // 別オリジンへのトップレベル遷移は PWA の外へ出てしまうため、fetch で受けて blob から保存する
    try {
      const res = await fetch(apiUrl("/api/export"), { headers: api.authHeaders() });
      if (!res.ok) throw new Error("export failed: " + res.status);
      const blob = await res.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "bookshelf-export.json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch (_) { toast("書き出しに失敗しました"); }
  });
  const conflictBtn = view.querySelector("#setConflict");
  if (conflictBtn) conflictBtn.addEventListener("click", () => {
    window.__mockConflictOnce = true;
    toast("次の進捗保存で競合ピルが出ます。本を開いてページを送ってください");
  });
  renderOfflineSettings(view.querySelector("#settingsOffline"));
}

/* 設定タブのオフライン保存節（ラウンド6）：保存済み一覧・容量・状態・開く・削除 */
async function renderOfflineSettings(box) {
  if (!box) return;
  let offline, core;
  try { [offline, core] = await Promise.all([import("./offline.js?build=20261205083453038-add5bfa6"), import("./offline-core.js?build=20261205083453038-add5bfa6")]); }
  catch { box.innerHTML = ""; return; }
  const draw = async () => {
    const saved = await offline.listSaved().catch(() => []);
    const est = await offline.storageEstimate().catch(() => ({ usage: null }));
    const total = saved.reduce((s, m) => s + (m.file_size || 0), 0);
    // 概要行と本一覧は1つのリストに連ねる（別リストを隙間なく接すると角丸がくびれて見える。Neon r6 指摘）
    // usage はこの書庫（オリジン）の保存領域の使用量であり、端末全体ではない
    let html = `<div class="settings-list"><div class="settings-row"><span class="sr-label">保存済み</span><span class="sr-note num" style="text-align:right">${saved.length} 冊 ・ ${core.formatBytes(total)}${est.usage != null ? `<br>この書庫の保存領域 ${core.formatBytes(est.usage)} 使用中` : ""}</span></div>`;
    for (const m of saved) {
      const shelfBook = (state.shelf?.books || []).find((b) => b.file_id === m.file_id) || null;
      const st = core.savedState(m, shelfBook);
      const stText = st === "ready" ? "そのまま読めます" : st === "stale" ? "新しい版があります" : "棚にありません（保存したコピーで読めます）";
      const date = m.saved_at ? new Date(m.saved_at * 1000).toLocaleDateString("ja-JP") : "";
      html += `<div class="settings-row offline-row"><span class="off-main"><span class="off-title">${escapeHtml(m.title)}</span><span class="off-meta num">${core.formatBytes(m.file_size)} ・ ${date} 保存</span><span class="off-meta">${stText}</span></span><span class="off-actions"><button type="button" class="mini-btn" data-off-open="${escapeAttr(m.file_id)}">開く</button><button type="button" class="mini-btn" data-off-del="${escapeAttr(m.file_id)}">削除</button></span></div>`;
    }
    html += `</div>`;
    if (!saved.length) {
      html += `<p class="offline-empty">まだ保存した本はありません。本を開いて、右上のメニューにある「オフライン保存」から保存すると、圏外でも読めるようになります。</p>`;
    }
    box.innerHTML = html;
    box.querySelectorAll("[data-off-open]").forEach((b) => b.addEventListener("click", () => {
      const meta = saved.find((m) => m.file_id === b.dataset.offOpen);
      if (meta) openBook(meta.file_id, { offlineManifest: meta });
    }));
    box.querySelectorAll("[data-off-del]").forEach((b) => b.addEventListener("click", async () => {
      if (b.dataset.armed) {
        await offline.removeBook(b.dataset.offDel).catch(() => {});
        toast("端末の保存を消しました");
        draw();
      } else {
        b.dataset.armed = "1";
        b.textContent = "本当に削除";
        setTimeout(() => { b.dataset.armed = ""; b.textContent = "削除"; }, 3000);
      }
    }));
  };
  draw();
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function escapeAttr(s) { return escapeHtml(s); }

document.addEventListener("DOMContentLoaded", boot);
if (document.readyState !== "loading") boot();

// PWA: Service Worker 登録と更新の安全な適用（ラウンド7: ビルドID方式）。
// リーダー表示中は絶対にリロードしない。更新は本棚が見えている時だけトーストで知らせる。
function showUpdateToast({ text, actionLabel, onAction, onDismiss }) {
  // 浮遊ピルはスクロールするコンテンツに重なるため、ヘッダー直下の帯（レイアウト内）で出す
  const app = document.getElementById("app");
  if (!app) { onDismiss && onDismiss(); return; }
  app.querySelectorAll(".update-bar").forEach((n) => n.remove());
  const el = document.createElement("div");
  el.className = "update-bar";
  el.setAttribute("role", "status");
  const span = document.createElement("span");
  span.className = "update-bar-text";
  span.textContent = text;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "update-bar-action";
  btn.textContent = actionLabel;
  btn.addEventListener("click", () => { el.remove(); onAction && onAction(); });
  el.append(span, btn);
  const head = app.querySelector(".app-head");
  if (head && head.nextSibling) app.insertBefore(el, head.nextSibling);
  else app.prepend(el);
  setTimeout(() => { if (el.parentNode) { el.remove(); onDismiss && onDismiss(); } }, 15000);
}
const updateUI = installUpdateUI({
  isBookshelfVisible: () => {
    const reader = document.getElementById("reader");
    return document.visibilityState === "visible" && (!reader || reader.hidden);
  },
  showUpdateToast,
});
window.addEventListener("bookshelf:reader-changed", () => setTimeout(() => updateUI.onScreenChange(), 60));
