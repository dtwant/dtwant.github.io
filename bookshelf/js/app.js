/* 本棚アプリ Phase 1 フロント骨格 — メインコントローラ。
   作法: 同期状態の表示はヘッダー内バッジのみ。書名は全ての本に常時表示。
   データ取得は API 優先、無ければ fixtures.js へフォールバック（api.js が判定）。 */
import { api, apiUrl, ApiError } from "./api.js?build=20261208235940751-f06f9400";
import * as pages from "./pages.js?build=20261208235940751-f06f9400";
import { openSheet, toast } from "./sheet.js?build=20261208235940751-f06f9400";
import { openConsultSheet, deviceLabel } from "./consult.js?build=20261208235940751-f06f9400";
import { watchCover } from "./covers.js?build=20261208235940751-f06f9400";
import { installUpdateUI } from "./update.js?build=20261208235940751-f06f9400";
import {
  ImagePdfStreamWriter, canvasToBlobChecked, checkCompressLimits,
  isExportLimitError, isVersionChangedError, makeVersionChangedError, throwIfAborted,
} from "./export-pdf.js?build=20261208235940751-f06f9400";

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
  { id: "settings", label: "設定", icon: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>' },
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

/* ヘッダーの手動再取得（Kaneko 依頼 2026-12-08）: 同期バッジの左の ↻ ボタン。
   画面リロードではなく、サーバーの sync を実際に走らせてから棚を取り直す。
   取得中はボタンを無効化して連打を抑止し、アイコンの回転で処理中を示す
   （UI Moments の型の取り込みは app.css の .head-refresh のコメント参照）。
   結果は 15 Toast 型の控えめな通知で返し、バッジは loadShelf が新しい
   同期時刻で更新する。失敗時はバッジを同期失敗にして toast でも知らせる。 */
let refreshing = false;
async function manualRefresh() {
  if (refreshing) return;
  refreshing = true;
  const btn = document.getElementById("syncRefreshBtn");
  if (btn) { btn.disabled = true; btn.classList.add("is-refreshing"); btn.setAttribute("aria-busy", "true"); }
  setSync("syncing");
  try {
    const r = await syncFully();
    await loadShelf();
    if (btn) { btn.classList.remove("is-refreshing"); btn.classList.add("is-done"); setTimeout(() => btn.classList.remove("is-done"), 900); }
    toast(r && r.status === "partial" ? "同期が途中です。もう一度押すと続きます" : "✓ 最新の情報に更新しました");
  } catch (_) {
    setSync("syncfailed");
    toast("再取得に失敗しました");
  } finally {
    if (btn) { btn.classList.remove("is-refreshing"); btn.removeAttribute("aria-busy"); btn.disabled = false; }
    refreshing = false;
  }
}

/* ---------- 起動 ---------- */
let booted = false;
async function boot() {
  if (booted) return;
  booted = true;
  buildTabbar();
  navInit();
  document.getElementById("readerBadge").addEventListener("click", () => openReaderSwitchSheet());
  document.getElementById("syncRefreshBtn").addEventListener("click", manualRefresh);
  let session = null;
  try {
    session = await api.init();
    state.readers = session.readers || [];
    state.reader = state.readers.find((r) => r.reader_id === session.reader_id) || null;
  } catch (_) {
    setSync("syncfailed");
    // ゲートトークン失効などで入場材料が無い時は、ランチャー再入場を案内する（ラウンド11 Phase 3）
    if (api.gateReentryNeeded) toast("入場の有効期限が切れました。ランチャー（0723）から本棚を開き直してください");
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
    const hasOffline = !session && await import("./offline.js?build=20261208235940751-f06f9400").then((m) => m.listSaved()).then((l) => l.length > 0).catch(() => false);
    if (!hasOffline) await openReaderSwitchSheet(true);
  }
  // 復帰順序: セッション確認 → ローカル退避の再送 → 棚取得
  const readerMod = await import("./reader.js?build=20261208235940751-f06f9400");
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

const THEME_COLORS = { dark: "#0A0A0C", gray: "#E8E9EC", wood: "#1C1612" };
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
/* 最下層ガード（Kaneko 依頼 2026-12-05、同日仕様変更）: 左端スワイプ
   （ブラウザの戻る）で本棚の一番手前からサイトのホームへ落ちてしまうのを防ぐ。
   履歴の底に [ベース（base）][ガード（guard）] の2段を置き、普段はガードの上に居る。
   ガードを越えてベースへ落ちる popstate が来たら、ガードを積み直してアプリ内に
   留まり続ける。当初は「2回目のスワイプでホームへ抜ける＋トースト」だったが、
   操作感が微妙との Kaneko の指摘で、底では何も起きない仕様に変更した。
   サイトのホームへ出る手段はヘッダーの家ボタンだけにする。 */
function navPushGuard() {
  try { history.pushState({ ...navState(), guard: true }, ""); } catch (_) {}
}
function handleBaseBack() {
  navPushGuard(); // 底では受け止めて留まるだけ（トーストも離脱もしない）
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
    // ラウンド12 Phase 1: 棚表示中のアイドル時間に pdf.js 資産を先読みしておく
    // （開封時の pdf.js 読込を直列待ちから外すため。reader.js と同じモジュール
    //  URL を使うので、読み込めば reader 側の loadPdfjs もキャッシュに乗る。
    //  失敗しても棚には影響しない）
    schedulePdfjsPrewarm();
    scheduleWarmShelf(); // ラウンド12 Phase 3 項目8: 候補1冊の温め（warm.js）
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
  try { [offline, core] = await Promise.all([import("./offline.js?build=20261208235940751-f06f9400"), import("./offline-core.js?build=20261208235940751-f06f9400")]); } catch { return; }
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
      // タイトルブロック右端の縦3点メニュー（Kaneko 依頼 2026-12-05、追記15）。
      // キャプションは表紙ボタンとは別要素だが、伝播で本が開かないよう明示的に止める。
      const menuBtn = document.createElement("button");
      menuBtn.type = "button";
      menuBtn.className = "cell-menu-btn";
      menuBtn.setAttribute("aria-label", `${pages.displayTitle(b)} のメニュー`);
      menuBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="1.9"/><circle cx="12" cy="12" r="1.9"/><circle cx="12" cy="19" r="1.9"/></svg>';
      menuBtn.addEventListener("click", (e) => { e.stopPropagation(); openBookMenu(b); });
      cap.append(t, m, menuBtn);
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
/* 巻数は数値比較し、最後は書名→本 ID で順序を安定させる（同点でも並びが揺れないように） */
const byShelfOrder = (a, b) => (a.series_name || "").localeCompare(b.series_name || "") || (a.volume_no ?? 999) - (b.volume_no ?? 999) || a.title.localeCompare(b.title) || (a.file_id < b.file_id ? -1 : a.file_id > b.file_id ? 1 : 0);

/* ---------- フォルダ内の並び替え（Kaneko 依頼 2026-12-05、追記15） ----------
   フォルダごとに端末ローカルへ保存し、次回も維持する。既定は名前順（従来の並び）。
   - recent: 自分の last_read_at の新しい順（未読は後ろ、同点は名前順）
   - added: 棚への登録時刻 created_at の新しい順（実 API は bookView が返す。
     値が無い本は 0 として後ろに回し、同点は名前順） */
const BOOK_SORTS = [
  { id: "name", label: "名前順" },
  { id: "recent", label: "最近読んだ順" },
  { id: "added", label: "追加された順" },
];
function folderSortId(folderId) {
  try {
    const v = localStorage.getItem(`bookshelf.sort.${folderId}`);
    return BOOK_SORTS.some((s) => s.id === v) ? v : "name";
  } catch (_) { return "name"; }
}
function setFolderSortId(folderId, id) {
  try { localStorage.setItem(`bookshelf.sort.${folderId}`, id); } catch (_) {}
}
function sortComparator(sortId) {
  if (sortId === "recent") return (a, b) => ((b.my_progress?.last_read_at || 0) - (a.my_progress?.last_read_at || 0)) || byShelfOrder(a, b);
  if (sortId === "added") return (a, b) => ((b.created_at || 0) - (a.created_at || 0)) || byShelfOrder(a, b);
  return byShelfOrder;
}

function folderCellEl(folder, books) {
  const wrap = document.createElement("div");
  wrap.className = "cell";
  const inFolder = descendantBooks(folder.folder_id, state.shelf ? state.shelf.folders : [], books);
  const recent = [...inFolder].filter((b) => b.my_progress).sort((a, b) => (b.my_progress.last_read_at || 0) - (a.my_progress.last_read_at || 0))[0];
  /* 表紙は最大3枚とも実物にする（Kaneko 依頼 2026-12-05、追記13で候補を子孫まで拡張）:
     候補は「そのフォルダ＋全ての子孫フォルダの本」（inFolder）。前面は配下で最近読んだ本を
     最優先し、無ければそのフォルダの現在の並び順の先頭。
     2枚目・3枚目は前面を除いた残りを、そのフォルダの現在の並び順で続ける
     （並び替えに追随させる。追記15）。候補が足りない分は従来の飾りのまま。
     冊数表示と「前回」は従来どおり子孫込み・最近読んだ本で出す。 */
  const pool = [...inFolder].sort(sortComparator(folderSortId(folder.folder_id)));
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

/* フォルダ画面の見出し行: フォルダ名＋「全N冊」の右に並び替えボタンを置く（追記15）。
   並び替えピルは直下の本が2冊以上の時だけ出す（ラウンド11 U-8） */
function folderHeadEl(folder, total, showSort = true) {
  const s = document.createElement("div");
  s.className = "sec-label";
  const h = document.createElement("h2");
  h.textContent = folder ? folder.name : "フォルダ";
  const right = document.createElement("div");
  right.className = "sec-right";
  const cnt = document.createElement("span");
  cnt.className = "cnt num";
  cnt.textContent = `全${total}冊`;
  if (folder && showSort) {
    const cur = BOOK_SORTS.find((x) => x.id === folderSortId(folder.folder_id)) || BOOK_SORTS[0];
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "sort-btn";
    btn.setAttribute("aria-label", `並び替え（現在: ${cur.label}）`);
    btn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 4v13"/><path d="M4 7.5 7 4l3 3.5"/><path d="M17 20V7"/><path d="m14 16.5 3 3.5 3-3.5"/></svg><span class="sort-label">${cur.label}</span>`;
    btn.addEventListener("click", () => openSortSheet(folder));
    right.append(cnt, btn);
  } else {
    right.appendChild(cnt);
  }
  s.append(h, right);
  return s;
}

function openSortSheet(folder) {
  const cur = folderSortId(folder.folder_id);
  const { el, close } = openSheet(`
    <h3>並び替え</h3>
    <p class="sheet-scope">「${escapeHtml(folder.name)}」の表示順</p>
    <div class="sheet-menu" role="radiogroup" aria-label="並び順">
      ${BOOK_SORTS.map((s) => `
        <button type="button" class="sheet-menu-item" role="radio" aria-checked="${s.id === cur}" data-sort="${s.id}">
          <span class="sm-label">${s.label}</span>
          ${s.id === cur ? `<span class="sm-check"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 12.5l5 5L19.5 7"/></svg></span>` : ""}
        </button>`).join("")}
    </div>`, "並び替え");
  el.querySelectorAll("[data-sort]").forEach((b) => b.addEventListener("click", () => {
    setFolderSortId(folder.folder_id, b.dataset.sort);
    close();
    renderShelf();
    const s = BOOK_SORTS.find((x) => x.id === b.dataset.sort);
    if (s) toast(`「${s.label}」に並び替えました`);
  }));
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
    const children = folders.filter((f) => f.parent_id === state.folderId)
      .sort((a, b) => a.name.localeCompare(b.name, "ja"));
    const inFolder = books.filter((b) => b.folder_id === state.folderId)
      .sort(sortComparator(folderSortId(state.folderId)));
    // ヘッダーは1行に束ねる（戻る＋フォルダ名＋冊数＋並び替え。ラウンド11 U-8）
    const headRow = document.createElement("div");
    headRow.className = "folder-head-row";
    headRow.append(crumb, folderHeadEl(folder, descendantBooks(state.folderId, folders, books).length, inFolder.length >= 2));
    view.appendChild(headRow);
    if (children.length) {
      view.appendChild(gridOf(children.map((f) => folderCellEl(f, books)), "folder-grid"));
    }
    if (!inFolder.length && !children.length) {
      // 0冊フォルダはダミー本を描かず、空の棚板だけを見せる（ラウンド11 U-8）
      const e = document.createElement("div");
      e.className = "empty-shelf";
      e.innerHTML = `<div class="shelf-row"><div class="shelf-cavity empty-cavity"></div><div class="shelf-plank" aria-hidden="true"><div class="shelf-plank-top"></div><div class="shelf-plank-bevel"></div><div class="shelf-plank-front"></div></div></div><p class="empty-shelf-note">このフォルダは空です。<br>Drive に本を入れるとここに並びます。</p>`;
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
      // 棚板は表紙の底面直下に置く。1〜2冊の時は横型コンパクトカードにし、
      // 3冊以上は通常の棚行（行ごとに棚板が付く）で出す（ラウンド11 U-8）
      const recLane = (items) => {
        if (items.length <= 2) {
          const lane = document.createElement("div");
          lane.className = "hero-lane rec-lane";
          items.forEach((x) => {
            // おすすめの本は自分の進捗が無いことがあるため、heroEl（進捗前提）ではなく
            // 表紙＋書名だけの横型コンパクトカードにする
            const card = document.createElement("button");
            card.type = "button";
            card.className = "hero rec-card";
            card.appendChild(coverEl(x.book, { inButton: true }));
            const info = document.createElement("span");
            info.className = "hero-info";
            info.innerHTML = `<span class="h-ttl">${escapeHtml(pages.displayTitle(x.book))}</span><span class="h-meta">相手が読了した本</span>`;
            card.appendChild(info);
            card.addEventListener("click", () => openBook(x.book.file_id));
            lane.appendChild(card);
          });
          return lane;
        }
        return shelfRowsEl(items.map((x) => x.book));
      };
      if (pf.length) view.appendChild(recLane(pf));
      if (noted.length) {
        const n = document.createElement("div");
        n.className = "rec-note-line";
        n.textContent = "付箋つきのおすすめ：" + noted.map((x) => {
          const author = (state.readers || []).find((r) => r.reader_id === x.note_author);
          return `『${pages.displayTitle(x.book)}』（${author ? author.display_name : "相手"}）`;
        }).join("、");
        view.appendChild(n);
        view.appendChild(recLane(noted));
      }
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
  const denom = book.total_pages ? pages.logicalDenominator(V, S) : 0;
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

/* ---------- 本セルの ⋮ メニューと PDF 共有（Kaneko 依頼 2026-12-05、追記15） ---------- */
function openBookMenu(book) {
  const title = pages.displayTitle(book);
  const prog = book.my_progress || null;
  const metaParts = [];
  if (book.total_pages) metaParts.push(`${book.total_pages}ページ`);
  // メニューの位置表記も単一フォーマッタの論理ページに統一（物理ページを出すと
  // セルの p.2 と食い違い「同期バグ」に見える。ラウンド11 U-6）
  const progCtx = prog && book.total_pages ? pages.bookContext(book) : null;
  const progPos = progCtx
    ? pages.formatReadingPosition(book, prog.page, progCtx.V, progCtx.S).short
    : null;
  if (prog) metaParts.push(prog.is_finished ? "読了" : `${progPos} まで読書済`);
  /* 先頭に表紙サムネ＋書名＋メタを置いて「いま操作している本」を誤認させない。
     項目は役割別グループ（開く系／共有・参照系）を独立コンテナで分ける（Neon 提案 2026-12-05）。 */
  const { el, close } = openSheet(`
    <div class="menu-book">
      <span class="menu-book-thumb"></span>
      <span class="menu-book-info">
        <span class="menu-book-title">${escapeHtml(title)}</span>
        <span class="menu-book-meta num">${escapeHtml(metaParts.join(" · "))}</span>
      </span>
    </div>
    <div class="menu-group">
      <button type="button" class="sheet-menu-item" data-act="open"><span class="sm-label">開く</span>${prog && !prog.is_finished && progPos ? `<span class="sm-sub">${escapeHtml(progPos)} から再開</span>` : ""}</button>
    </div>
    <div class="menu-group">
      <button type="button" class="sheet-menu-item" data-act="share"><span class="sm-label">PDFで共有</span><span class="sm-sub" data-share-sub></span></button>
      <button type="button" class="sheet-menu-item" data-act="copy"><span class="sm-label">タイトルをコピー</span></button>
    </div>`, `${title} のメニュー`);
  el.querySelector(".menu-book-thumb").appendChild(coverEl(book, { mini: true }));
  el.querySelector('[data-act="open"]').addEventListener("click", () => { close(); openBook(book.file_id); });
  el.querySelector('[data-act="share"]').addEventListener("click", () => { close(); openShareFlow(book, menuSize); });
  el.querySelector('[data-act="copy"]').addEventListener("click", async () => {
    close();
    try { await navigator.clipboard.writeText(title); toast("✓ タイトルをコピーしました"); }
    catch (_) { toast("コピーできませんでした"); }
  });
  // 容量は棚データに無いので、メタ取得で取れたらメタ行と共有項目へ後から差し込む（取れなければ省く）
  let menuSize = Number.isSafeInteger(book.file_size) ? book.file_size : null;
  const applySize = (size) => {
    menuSize = size;
    const meta = el.querySelector(".menu-book-meta");
    if (meta) meta.textContent = [...metaParts.slice(0, 1), fmtBytes(size), ...metaParts.slice(1)].filter(Boolean).join(" · ");
    const sub = el.querySelector("[data-share-sub]");
    if (sub) sub.textContent = `${fmtBytes(size)} ›`;
  };
  if (menuSize != null) applySize(menuSize);
  else {
    api.getOfflineManifest(book.file_id).then((m) => {
      if (Number.isSafeInteger(m?.file_size) && el.isConnected) applySize(m.file_size);
    }).catch(() => {});
  }
}

function fmtBytes(n) {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
function safePdfName(name) { return String(name || "book").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(0, 80); }
function makeAbortError() { const e = new Error("aborted"); e.name = "AbortError"; return e; }

/* 共有フローは同時に1つだけ（シートの二重起動と端末負荷を防ぐ） */
let shareJob = null;

/* PDF 共有フロー（Neon 提案 2026-12-05 が正本）:
   1つのボトムシートの中で 選択 → 進捗 → 完了／エラー を遷移させる。
   進捗中は閉じる手段をキャンセルボタン1本に絞るため、シートは dismissible:false で開き、
   ×ボタンと背景タップの付け外しはフェーズごとに自分で制御する。
   完了では自動で共有を開かず、「共有シートを開く」ボタンのタップから直接 share を呼ぶ
   （Codex レビューの2段構えと同じ結論。File は完了遷移前に生成しておく）。 */
function openShareFlow(book, knownSize) {
  if (shareJob) { toast("別の本を準備中です"); return; }
  const title = pages.displayTitle(book);
  const job = {
    book,
    size: knownSize ?? (Number.isSafeInteger(book.file_size) ? book.file_size : null),
    phase: "select",
    mode: null,
    controller: null,
    blob: null,
    file: null,
    filename: `${safePdfName(title)}.pdf`,
  };
  shareJob = job;
  const { el, close } = openSheet(`<div class="flow"></div>`, "PDFで共有", { dismissible: false });
  const flowEl = el.querySelector(".flow");
  const backdrop = document.querySelector("#sheetRoot .sheet-backdrop");
  job.closeSheet = () => { if (shareJob === job) shareJob = null; close(); };
  let backdropHandler = null;
  const setBackdropClose = (on) => {
    if (!backdrop) return;
    if (backdropHandler) { backdrop.removeEventListener("click", backdropHandler); backdropHandler = null; }
    if (on) { backdropHandler = () => job.closeSheet(); backdrop.addEventListener("click", backdropHandler); }
  };
  const headHtml = (h) => `
    <div class="flow-head">
      <h3>${h}</h3>
      <button type="button" class="flow-x" aria-label="閉じる">×</button>
    </div>`;
  const wireX = () => { const x = flowEl.querySelector(".flow-x"); if (x) x.addEventListener("click", () => job.closeSheet()); };
  const bookStripHtml = (mini) => `
    <div class="flow-book">
      <span class="flow-book-thumb"></span>
      <span class="flow-book-info">
        <span class="flow-book-title">${escapeHtml(title)}</span>
        <span class="flow-book-meta num">${mini}</span>
      </span>
    </div>`;
  const fillThumb = () => { const t = flowEl.querySelector(".flow-book-thumb"); if (t) t.appendChild(coverEl(book, { mini: true })); };
  const metaText = () => {
    const parts = [];
    if (book.total_pages) parts.push(`${book.total_pages}ページ`);
    if (job.size != null) parts.push(`元の容量 ${fmtBytes(job.size)}`);
    return parts.join(" · ");
  };
  /* ステップトラック（取得 → 圧縮 → 準備完了。そのまま共有では2段階に縮退） */
  const stepsHtml = (mode) => {
    const labels = mode === "compress" ? ["取得", "圧縮", "準備完了"] : ["取得", "準備完了"];
    return `<div class="prep-steps" aria-hidden="true">${labels.map((l, i) => `
      ${i > 0 ? '<span class="prep-line"><i></i></span>' : ""}
      <span class="prep-unit"><span class="prep-dot" data-step="${i}"></span><span class="prep-unit-label">${l}</span></span>`).join("")}
    </div>`;
  };
  const setStep = (idx, errIdx = -1) => {
    flowEl.querySelectorAll(".prep-dot").forEach((d) => {
      const i = Number(d.dataset.step);
      d.classList.toggle("is-on", i <= idx && i !== errIdx);
      d.classList.toggle("is-err", i === errIdx);
    });
    flowEl.querySelectorAll(".prep-line i").forEach((ln, i) => { ln.style.width = i < idx ? "100%" : "0"; });
  };

  /* ---- フェーズ: 選択 ---- */
  const renderSelect = () => {
    job.phase = "select";
    setBackdropClose(true);
    const size = job.size;
    // 元容量 15MB 以上は圧縮を推奨（上段＋バッジ）、未満はそのままを推奨。容量不明なら推奨なし
    const recMode = size == null ? null : size >= 15 * 1024 * 1024 ? "compress" : "original";
    const est = size != null ? Math.round(size * 0.28) : null; // 経験係数 約28%（Neon 提案）
    const optHtml = (mode) => {
      const rec = recMode === mode;
      const pill = mode === "compress"
        ? (size != null ? `<span class="size-pill num">${fmtBytes(size)} → 約 ${fmtBytes(est)}（目安）</span>` : `<span class="size-pill">容量を抑えて共有</span>`)
        : (size != null ? `<span class="size-pill num">${fmtBytes(size)}（元の容量）</span>` : `<span class="size-pill">元の容量のまま</span>`);
      return `
        <button type="button" class="share-opt ${rec ? "is-rec" : ""}" data-mode="${mode}">
          <span class="share-opt-top"><span class="sm-label">${mode === "compress" ? "圧縮して共有" : "そのまま共有"}</span>${rec ? '<span class="rec-badge">推奨</span>' : ""}</span>
          ${pill}
        </button>`;
    };
    const order = recMode === "compress" ? ["compress", "original"] : ["original", "compress"];
    flowEl.innerHTML = `
      ${headHtml("PDFで共有")}
      ${bookStripHtml(metaText())}
      <div class="share-opts">${order.map(optHtml).join("")}</div>
      <p class="flow-note">端末内で圧縮するため、本棚の元のファイルは変更されません。</p>`;
    wireX();
    fillThumb();
    flowEl.querySelectorAll(".share-opt").forEach((b) => b.addEventListener("click", () => startJob(b.dataset.mode)));
  };

  /* ---- フェーズ: 進捗 ---- */
  const renderProgress = (mode) => {
    job.phase = "progress";
    setBackdropClose(false);
    const RING_C = 2 * Math.PI * 32;
    flowEl.innerHTML = `
      <h3>${mode === "compress" ? "圧縮しています" : "PDFを準備しています"}</h3>
      <div class="prep">
        <div class="prep-ring-wrap">
          <svg class="prep-ring" viewBox="0 0 72 72" aria-hidden="true">
            <circle class="prep-ring-bg" cx="36" cy="36" r="32"></circle>
            <circle class="prep-ring-fg" cx="36" cy="36" r="32"></circle>
          </svg>
          <div class="prep-center"><span class="prep-pct num">0%</span></div>
        </div>
        <div class="prep-detail num">準備中…</div>
        ${stepsHtml(mode)}
        <p class="prep-note">画面を閉じずにお待ちください</p>
        <button type="button" class="prep-cancel">キャンセル</button>
      </div>`;
    const svg = flowEl.querySelector(".prep-ring");
    const fg = flowEl.querySelector(".prep-ring-fg");
    const pct = flowEl.querySelector(".prep-pct");
    const detail = flowEl.querySelector(".prep-detail");
    fg.style.strokeDasharray = String(RING_C);
    fg.style.strokeDashoffset = String(RING_C);
    setStep(0);
    flowEl.querySelector(".prep-cancel").addEventListener("click", () => { if (job.controller) job.controller.abort(); });
    return {
      /* frac が null の時は不定表示（リング回転）。%は Content-Length が信頼できる時だけ */
      update(frac, text) {
        if (job.phase !== "progress") return;
        if (text != null) detail.textContent = text;
        if (frac == null) { svg.classList.add("indet"); pct.textContent = ""; return; }
        svg.classList.remove("indet");
        const f = Math.max(0, Math.min(1, frac));
        fg.style.strokeDashoffset = String(RING_C * (1 - f));
        pct.textContent = `${Math.round(f * 100)}%`;
      },
      setStep,
    };
  };

  /* ---- フェーズ: 完了 ---- */
  const renderComplete = (mode) => {
    job.phase = "complete";
    setBackdropClose(true);
    const blob = job.blob;
    const oversized = mode === "compress" && job.size != null && blob.size > job.size;
    const canShareFiles = (() => { try { return !!(navigator.canShare && navigator.canShare({ files: [job.file] })); } catch (_) { return false; } })();
    let main, sub;
    if (mode === "compress" && !oversized) {
      main = `${fmtBytes(blob.size)} になりました`;
      sub = job.size != null ? `元の ${fmtBytes(job.size)} から ${Math.max(0, Math.round((1 - blob.size / job.size) * 100))}% 削減しました` : "";
    } else if (oversized) {
      main = `${fmtBytes(blob.size)} になりました`;
      sub = `元の ${fmtBytes(job.size)} より大きくなりました`;
    } else {
      main = `${fmtBytes(blob.size)} の PDF を準備しました`;
      sub = "元の容量のままです";
    }
    flowEl.innerHTML = `
      ${headHtml("準備ができました")}
      <div class="prep is-done">
        <div class="prep-ring-wrap">
          <svg class="prep-ring" viewBox="0 0 72 72" aria-hidden="true">
            <circle class="prep-ring-bg" cx="36" cy="36" r="32"></circle>
            <circle class="prep-ring-fg" cx="36" cy="36" r="32" style="stroke-dasharray: 201.06; stroke-dashoffset: 0;"></circle>
          </svg>
          <div class="prep-center">
            <svg class="prep-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 12.5l5 5L19.5 7" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </div>
        </div>
        <div class="flow-result-title num">${escapeHtml(main)}</div>
        ${sub ? `<div class="flow-result-sub num">${escapeHtml(sub)}</div>` : ""}
        ${stepsHtml(mode)}
        <p class="flow-err" hidden></p>
        <div class="prep-actions">
          <button type="button" class="prep-share">${canShareFiles ? "共有シートを開く" : "PDFを保存する"}</button>
          ${oversized ? '<button type="button" class="prep-alt">そのまま共有する</button>' : ""}
          <button type="button" class="prep-close">閉じる</button>
        </div>
      </div>`;
    wireX();
    setStep(99);
    const shareBtn = flowEl.querySelector(".prep-share");
    const doDownload = () => { downloadPdf(blob, job.filename); job.closeSheet(); toast("PDFを保存しました"); };
    shareBtn.addEventListener("click", async () => {
      if (!canShareFiles) { doDownload(); return; }
      // このタップが transient activation の起点。File は完了遷移前に生成済みで、ここから直接 share を呼ぶ
      const how = await tryShareFile(job.file);
      if (how === "share") { job.closeSheet(); toast(`✓ ${fmtBytes(blob.size)} の PDF を共有しました`); }
      else if (how === "cancel") { /* OS の共有シートを閉じただけ: 完了画面に静かに留まる */ }
      else {
        const err = flowEl.querySelector(".flow-err");
        if (err) { err.hidden = false; err.textContent = "共有を開けませんでした。保存してお使いください。"; }
        shareBtn.textContent = "PDFを保存する";
        shareBtn.onclick = doDownload;
      }
    });
    const alt = flowEl.querySelector(".prep-alt");
    if (alt) alt.addEventListener("click", () => startJob("original"));
    flowEl.querySelector(".prep-close").addEventListener("click", () => job.closeSheet());
  };

  /* ---- フェーズ: エラー（同じシート内で扱い、失敗段階をステップで示す） ---- */
  const renderError = (mode, e) => {
    job.phase = "error";
    setBackdropClose(true);
    const isVersion = isVersionChangedError(e);
    const isLimit = isExportLimitError(e);
    const kind = isVersion ? "version" : isLimit ? "limit" : mode === "compress" ? "compress" : "fetch";
    const failStep = kind === "compress" || kind === "limit" ? 1 : 0;
    const copy = {
      fetch: ["PDFを取得できませんでした", "ネットワーク接続が切れているか、取得に失敗しました。通信環境を確認してからやり直してください。"],
      compress: ["圧縮を完了できませんでした", "ページ数が多く端末のメモリが不足した可能性があります。元の画質のまま共有できます。"],
      // B-3 上限到達（Neon 6状態シート規約の状態5）: 致命エラー扱いにせず、
      // 理由と代替導線（そのまま共有／リーダーでの範囲指定）を提示する
      limit: [e.kind === "pages" ? "ページ数が多いため、一括圧縮を中止しました" : "データ量が大きいため、一括圧縮を中止しました",
        `${e.message}。端末のメモリ保護のための上限で、途中データは破棄されました。元のPDFをそのまま共有するか、本を開いてページ範囲を指定して書き出してください。`],
      // 409 版変更（状態6）: 途中成果物は破棄済み。本を開き直す導線を出す
      version: ["元のファイルが更新されています", "Drive上のPDFが新しい版に差し替わったため、作成を中断しました。途中データは破棄されました。本を開き直してから再度お試しください。"],
    }[kind];
    flowEl.innerHTML = `
      ${headHtml("うまくいきませんでした")}
      <div class="prep is-error">
        <div class="prep-ring-wrap">
          <svg class="prep-ring" viewBox="0 0 72 72" aria-hidden="true">
            <circle class="prep-ring-bg" cx="36" cy="36" r="32"></circle>
            <circle class="prep-ring-fg" cx="36" cy="36" r="32" style="stroke-dasharray: 201.06; stroke-dashoffset: 0;"></circle>
          </svg>
          <div class="prep-center">
            <svg class="prep-alert" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v8" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/><circle cx="12" cy="17.4" r="1.5" fill="currentColor"/></svg>
          </div>
        </div>
        <div class="flow-result-title">${copy[0]}</div>
        <div class="flow-result-sub">${copy[1]}</div>
        ${stepsHtml(mode)}
        <div class="prep-actions">
          ${kind === "fetch" ? '<button type="button" class="prep-share" data-retry>やり直す</button>' : ""}
          ${kind === "limit" ? `<button type="button" class="prep-share" data-to-original>元のPDFをそのまま共有${job.size != null ? `（${fmtBytes(job.size)}）` : ""}</button>` : ""}
          ${kind === "compress" ? `<button type="button" class="prep-share" data-to-original>そのまま共有する${job.size != null ? `（${fmtBytes(job.size)}）` : ""}</button>
          <button type="button" class="prep-alt" data-retry>圧縮をやり直す</button>` : ""}
          <button type="button" class="prep-close">閉じる</button>
        </div>
      </div>`;
    wireX();
    setStep(failStep, failStep);
    const retry = flowEl.querySelector("[data-retry]");
    if (retry) retry.addEventListener("click", () => startJob(mode));
    const toOrig = flowEl.querySelector("[data-to-original]");
    if (toOrig) toOrig.addEventListener("click", () => startJob("original"));
    flowEl.querySelector(".prep-close").addEventListener("click", () => job.closeSheet());
  };

  /* ---- ジョブ実行 ---- */
  const startJob = async (mode) => {
    if (shareJob !== job) return;
    job.mode = mode;
    const controller = new AbortController();
    job.controller = controller;
    const ui = renderProgress(mode);
    try {
      // 圧縮時は原本サイズを先に知る（結果が原本より大きくなったら知らせるため）
      if (mode === "compress" && job.size == null) {
        try { const m = await api.getOfflineManifest(book.file_id); if (Number.isSafeInteger(m?.file_size)) job.size = m.file_size; } catch (_) {}
        if (controller.signal.aborted) throw makeAbortError();
      }
      let blob;
      if (mode === "compress") {
        blob = await compressBookPdf(book, {
          signal: controller.signal,
          onPhase: (p) => ui.setStep(p === "pages" ? 1 : 0),
          onProgress: (done, total) => ui.update(total ? done / total : null, `圧縮中 ${done} / ${total} ページ`),
        });
      } else {
        blob = await fetchBookPdfBlob(book, {
          signal: controller.signal,
          onProgress: (got, total) => {
            if (total > 0) ui.update(got / total, `取得中 ${fmtBytes(got)} / ${fmtBytes(total)}`);
            else ui.update(null, `受信済み ${fmtBytes(got)}`);
          },
        });
      }
      if (controller.signal.aborted) throw makeAbortError();
      if (!blob || !blob.size) { const e = new Error("empty"); e.code = "EMPTY"; throw e; }
      job.blob = blob;
      job.file = new File([blob], job.filename, { type: "application/pdf" }); // 完了遷移前に File を生成しておく
      renderComplete(mode);
    } catch (e) {
      // 失敗時（409 版変更・上限到達を含む）は途中成果物を持ち越さない
      job.blob = null;
      job.file = null;
      if (controller.signal.aborted || (e && e.name === "AbortError")) {
        job.closeSheet();
        toast("共有の準備をキャンセルしました");
        return;
      }
      renderError(mode, e);
    }
  };
  job.startJob = startJob;

  renderSelect();
  // 容量がまだ分からなければ、メタ取得で補う（取れたら選択画面を描き直す）
  if (job.size == null) {
    api.getOfflineManifest(book.file_id).then((m) => {
      if (shareJob === job && job.phase === "select" && Number.isSafeInteger(m?.file_size)) { job.size = m.file_size; renderSelect(); }
    }).catch(() => {});
  }
}

/* navigator.share({files}) の試行。結果は "share" | "cancel" | "error" | "unsupported"。
   失敗時に黙ってダウンロードへ倒すことはしない（呼び出し側が利用者に選ばせる）。 */
async function tryShareFile(file) {
  if (!navigator.canShare || !navigator.share) return "unsupported";
  try { if (!navigator.canShare({ files: [file] })) return "unsupported"; } catch (_) { return "unsupported"; }
  try { await navigator.share({ files: [file] }); return "share"; }
  catch (e) { return e && e.name === "AbortError" ? "cancel" : "error"; }
}

function downloadPdf(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/* 本の PDF 全体を取得する（reader / covers と同じ api.fileSource 経路。
   全体取得は Worker 側でストリーム中継化済み。受信はチャンク単位で進捗を出す） */
async function fetchBookPdfBlob(book, { signal, onProgress } = {}) {
  const src = api.fileSource(book.file_id, book.content_version || "");
  const res = await fetch(src.url, { headers: src.httpHeaders, signal });
  // 409 は版変更として明示する（途中データは呼び出し側で破棄される）
  if (res.status === 409) throw makeVersionChangedError();
  if (!res.ok) return null;
  const total = Number(res.headers.get("Content-Length")) || 0;
  if (!res.body || typeof res.body.getReader !== "function") {
    const b = await res.blob();
    onProgress?.(b.size, total || b.size);
    return b;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.byteLength;
    onProgress?.(got, total);
  }
  return new Blob(chunks, { type: "application/pdf" });
}

/* ---------- 圧縮: 各ページを縮小レンダリングして JPEG 埋め込み PDF を組み立てる ----------
   大きな本でもメモリで死なないよう、ページは1枚ずつ処理して canvas を都度解放し、
   JPEG は Blob のまま逐次出力ライタ（ImagePdfStreamWriter）へ渡す（base64 化も
   arrayBuffer 化もしない）。組み立ては DCTDecode の最小アセンブラ。 */
/* ラウンド12 Phase 1: pdf.js のアイドル先読み（棚表示中・1回だけ）。
   読書や棚操作を妨げないよう requestIdleCallback で開始する。 */
let pdfjsPrewarmScheduled = false;
function schedulePdfjsPrewarm() {
  if (sharePdfjsPromise || pdfjsPrewarmScheduled) return;
  pdfjsPrewarmScheduled = true;
  const start = () => { loadSharePdfjs().catch(() => {}); };
  if (typeof requestIdleCallback === "function") requestIdleCallback(start, { timeout: 4000 });
  else setTimeout(start, 1500);
}

/* ラウンド12 Phase 3 項目8: 棚表示の裏で「続きを読む」候補1冊を温める。
   warm.js は動的 import で読み込む（reader.js とのモジュール循環を避けるため。
   失敗しても棚には影響しない）。 */
let warmModPromise = null;
function scheduleWarmShelf() {
  if (!warmModPromise) warmModPromise = import("./warm.js?build=20261208235940751-f06f9400").catch(() => null);
  warmModPromise.then((m) => { if (m && state.shelf) m.scheduleWarm(state.shelf); }).catch(() => {});
}

let sharePdfjsPromise = null;
function loadSharePdfjs() {
  if (!sharePdfjsPromise) {
    sharePdfjsPromise = import("../vendor/pdfjs/pdf.min.mjs?build=20261208235940751-f06f9400").then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.mjs?build=20261208235940751-f06f9400", import.meta.url).href;
      return lib;
    });
  }
  return sharePdfjsPromise;
}
/* reader.js / covers.js の pdfjsFontParams と同じ理由（日本語 CID フォントの CMap 必須） */
function sharePdfjsFontParams() {
  return {
    cMapUrl: new URL("../vendor/pdfjs/cmaps/", import.meta.url).href,
    cMapPacked: true,
    standardFontDataUrl: new URL("../vendor/pdfjs/standard_fonts/", import.meta.url).href,
  };
}

async function compressBookPdf(book, { signal, onProgress, onPhase } = {}) {
  const pdfjsLib = await loadSharePdfjs();
  const src = api.fileSource(book.file_id, book.content_version || "");
  onPhase?.("load");
  const task = pdfjsLib.getDocument({
    url: src.url,
    httpHeaders: src.httpHeaders,
    disableStream: true,      // Range 専用（reader.js と同じ流儀）
    disableAutoFetch: true,
    rangeChunkSize: 65536,
    ...sharePdfjsFontParams(),
  });
  let renderTask = null;
  const onAbort = () => { try { renderTask?.cancel(); } catch (_) {} try { task.destroy(); } catch (_) {} };
  if (signal) {
    // 既に中断済みの signal では getDocument の後始末が try/finally の外に漏れる経路が
    // あったため、task を作る前にここで倒す（M-S2）
    throwIfAborted(signal);
    signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const pdf = await task.promise;
    onPhase?.("pages");
    const total = pdf.numPages;
    // B-3 安全策: ページ数上限は処理開始前に判定する（途中成果物を持たない）
    checkCompressLimits({ pagesProcessed: total, jpegBytes: 0 });
    // 逐次出力（2026-12-08）: ページを1枚ずつライタへ渡し、JPEG は Blob のまま
    // 部品として積み上げる。全ページ保持＋arrayBuffer 化の複製をやめたことで、
    // 累積量がピークメモリを決めなくなった（export-pdf.js の B-3 コメント参照）。
    const writer = new ImagePdfStreamWriter();
    let jpegBytes = 0;
    for (let i = 1; i <= total; i++) {
      throwIfAborted(signal);
      const page = await pdf.getPage(i);
      try {
        const base = page.getViewport({ scale: 1 });
        // 幅1000px級へ縮小（拡大は最大3倍まで）。あわせてアプリ共通の canvas 予算
        // （辺 4096px・面積 1200万画素、ズーム機能と共通）を超えないよう抑える。
        // MediaBox は viewport（回転込みの表示寸法）の pt を使い、画像 px とは分離する。
        let scale = Math.min(1000 / base.width, 3);
        scale = Math.min(scale, 4096 / Math.max(base.width, base.height));
        scale = Math.min(scale, Math.sqrt(12000000 / (base.width * base.height)));
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        renderTask = page.render({ canvasContext: ctx, viewport });
        await renderTask.promise;
        renderTask = null;
        // エンコード中・変換中にキャンセルされた場合は PDF を返さず中断する（M-S2）。
        // toBlob の null は共通ラッパが明示的失敗（TOBLOB_NULL）にする。
        throwIfAborted(signal);
        const blob = await canvasToBlobChecked(canvas, "image/jpeg", 0.7);
        throwIfAborted(signal);
        const w = canvas.width, h = canvas.height;
        canvas.width = 0; canvas.height = 0; // canvas を都度解放する
        jpegBytes += blob.size;
        // B-3 安全策: JPEG 累積バイト数の上限（安全弁）。超過時は例外で抜け、
        // 途中成果物（writer）は呼び出し側へ渡らない
        checkCompressLimits({ pagesProcessed: i, jpegBytes });
        // 逐次出力の入力契約 {data, pxW, pxH, ptW, ptH}。data は JPEG の Blob
        writer.addPage({ data: blob, pxW: w, pxH: h, ptW: base.width, ptH: base.height });
      } finally {
        if (page.cleanup) page.cleanup();
      }
      onProgress?.(i, total);
      await new Promise((r) => setTimeout(r, 0)); // 進捗表示を描く機会を作る
    }
    throwIfAborted(signal);
    return writer.finish();
  } catch (e) {
    // 409 は版変更として識別できる形に正規化し、途中成果物（writer）は破棄する（B-2）
    if (isVersionChangedError(e)) throw makeVersionChangedError(e);
    throw e;
  } finally {
    if (signal) signal.removeEventListener("abort", onAbort);
    try { await task.destroy(); } catch (_) {}
  }
}

/* PDF アセンブラは front/js/export-pdf.js の共通モジュール（ImagePdfStreamWriter）に統合済み（B-2）。 */


/* ---------- 本を開く ---------- */
async function openBook(fileId, opts = {}) {
  if (readerOpenId === fileId) return; // 同じ本の二重オープン（連打）では履歴を積まない
  // ラウンド12 Phase 3 項目7: 棚データが持つ版を reader へ渡し、タップと同時に
  // 文書取得を先行開始できるようにする（採用は openBook の版一致が条件。reader.js）
  if (!opts.offlineManifest && opts.expectedVersion == null && state.shelf && Array.isArray(state.shelf.books)) {
    const b = state.shelf.books.find((x) => x.file_id === fileId);
    if (b && b.content_version) opts = { ...opts, expectedVersion: b.content_version };
  }
  document.getElementById("tabbar").hidden = true;
  if (!opts.fromPop) navSaveScroll(); // 開く前の棚スクロールを現エントリへ残す（#3）
  readerOpenId = fileId;
  if (!opts.fromPop) navPush();
  readerEntryGen = navGenSeq;
  const readerMod = await import("./reader.js?build=20261208235940751-f06f9400");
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
  const readerMod = await import("./reader.js?build=20261208235940751-f06f9400");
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
        const readerMod = await import("./reader.js?build=20261208235940751-f06f9400");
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
  // 統計の単位（時間／分）は小さく添え、数値が途中で改行しないようにする（ラウンド11 U-10）
  const durHtml = escapeHtml(formatDurationStage(t.seconds)).replace(/(時間半|時間|分|秒)$/, '<small class="stat-unit">$1</small>');
  nums.innerHTML = `
    <div class="stat-item"><span class="stat-value num">${durHtml}</span><span class="stat-label">読んだ時間</span></div>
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
      // よく開く本にも表紙サムネを付ける（ラウンド11 U-10。棚データにあれば実表紙、無ければ装丁）
      const shelfBook = (state.shelf?.books || []).find((x) => x.file_id === b.file_id) || b;
      const cov = coverEl(shelfBook);
      cov.classList.add("top-cov");
      row.appendChild(cov);
      const main = document.createElement("span");
      main.className = "lr-main";
      main.innerHTML = `<span class="lr-title">${escapeHtml(b.title)}</span><br><span class="lr-meta num">${b.opens}回 ・ ${escapeHtml(pages.relativeTime(b.last_read_at))}</span>`;
      row.appendChild(main);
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
        // 進捗表記は単一フォーマッタ経由に統一（ラウンド11 U-6）
        pageText = pages.formatReadingPosition(book, it.page, V, S).text;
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
    // 空状態は線画アイコン＋CTA で「次の一手」を示す（ラウンド11 U-10）
    view.innerHTML += `<div class="empty empty-cta">
      <svg class="empty-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3.5h10V21l-5-3.6L7 21z"/></svg>
      <p>しおりはまだありません。<br>読んでいる本でしおりを打つと、ここに並びます。</p>
      <button type="button" class="clear-btn" data-go="shelf">本棚へ戻る</button></div>`;
    const goBm = view.querySelector("[data-go=shelf]");
    if (goBm) goBm.addEventListener("click", () => switchTab("shelf"));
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
      <button type="button" class="settings-row" id="setReader">読み手を切り替える<span class="sr-note">${state.reader ? escapeHtml(state.reader.display_name) : "未選択"}</span><span class="sr-chev" aria-hidden="true">›</span></button>
      <div class="settings-row">この端末の名前<span class="sr-note"><input id="deviceLabelInput" type="text" value="${escapeAttr(deviceLabel())}" placeholder="例：iPhone" aria-label="この端末の名前" style="font-size:16px;background:var(--surface-2);color:var(--text);border:1px solid var(--line);border-radius:4px;padding:4px 8px;width:130px"></span></div>
      <button type="button" class="settings-row" id="setSync">今すぐ同期する<span class="sr-note">手動実行</span><span class="sr-chev" aria-hidden="true">›</span></button>
    </div>
    <div class="sec-label"><h2>相談</h2></div>
    <div class="settings-list">
      <button type="button" class="settings-row" id="setConsult">うみに相談する${state.unseenDone > 0 ? `<span class="sr-note">完了 ${state.unseenDone} 件</span>` : ""}<span class="sr-chev" aria-hidden="true">›</span></button>
    </div>
    <div class="sec-label"><h2>データ</h2></div>
    <div class="settings-list">
      <button type="button" class="settings-row" id="setExport">自分のデータを書き出す<span class="sr-note">JSON</span><span class="sr-chev" aria-hidden="true">›</span></button>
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
  try { [offline, core] = await Promise.all([import("./offline.js?build=20261208235940751-f06f9400"), import("./offline-core.js?build=20261208235940751-f06f9400")]); }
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
