/* 相談窓口（設計 §31 / api-spec §5・§7.1）。
   ラウンド3後半改訂:
   - 下書きと相談 UUID は読み手ごとに分けたキーで保持し、送信成功まで同じ UUID を
     再利用する（応答喪失後の再送で二重登録・二重 dispatch を起こさない）。
   - 送信成功時に下書きを消すのは、現在の本文が送信スナップショットと一致する場合だけ
     （送信中に追記した文章を消さない）。
   - 過去の相談一覧をシート内に表示し、done は表示した時点で POST .../seen で既読化する。
     umi_memo は done だけでなく queued / in_progress でも表示する。
   - ライブ監視は送信成功直後を起点に 2秒→3秒→5秒→10秒（その後10秒間隔）、最大90秒。
     90秒を超えたら無言で止めず「自動更新を終了しました」＋手動更新ボタンを出す。
   - 「再通知」ボタンは実体に合わせて「最新状態を確認」に改名（再取得のみのため）。
   - シートを閉じたら、進行中の非同期処理は監視を再開しない。
   - context には content_version・直近エラー・表示モード要約も含める。
   - 端末ラベル未設定時は "この端末" を送らない（null）。端末識別は device_id（UUID）。 */
import { api } from "./api.js?build=20261211093610166-f8f16608";
import { openSheet } from "./sheet.js?build=20261211093610166-f8f16608";
import { latestOpenFailure, latestOpenTiming, latestScrollTiming } from "./openlog.js?build=20261211093610166-f8f16608";
import { recentCoverLog } from "./coverlog.js?build=20261211093610166-f8f16608";
import { recentSearchLog } from "./searchlog.js?build=20261211093610166-f8f16608";

const APP_VERSION = "phase1-0.2.0";
const draftKey = () => `bookshelf.consultDraft.${api.readerId || "none"}`;
const draftIdKey = () => `bookshelf.consultDraftId.${api.readerId || "none"}`;
const sentKey = () => `bookshelf.consultSent.${api.readerId || "none"}`; // 送信記録 {id, body}：UUID と本文を一組で固定する

const STATE_LABEL = {
  sending: "送信中…",
  received: "受付済み — 相談を預かりました（うみへ連絡中）",
  queued: "着手待ち — うみに届きました（順番待ち）",
  in_progress: "対応中 — うみが確認しています",
  done: "完了",
  failed: "失敗しました",
};

export function deviceClass() {
  const short = Math.min(window.innerWidth, window.innerHeight);
  const touch = navigator.maxTouchPoints > 0;
  if (!touch) return "desktop";
  return short >= 600 ? "tablet" : "phone";
}
export function deviceLabel() {
  // 未設定なら null（"この端末" のような曖昧なラベルをサーバーへ送らない）
  return localStorage.getItem("bookshelf.deviceLabel") || null;
}
export function deviceId() {
  let id = localStorage.getItem("bookshelf.deviceId");
  if (!id) {
    id = newUuid();
    localStorage.setItem("bookshelf.deviceId", id);
  }
  return id;
}
export function newUuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function openConsultSheet(context = {}) {
  const readerName = context.readerName || "";
  const draft = localStorage.getItem(draftKey()) || "";
  const { el, close } = openSheet(`
    <h3>うみに相談</h3>
    <p class="sheet-sub">${readerName ? `${escapeHtml(readerName)} として送信します。` : ""}本文だけ書けば大丈夫です。いま開いている画面・本・ページの情報は自動で添えて送ります。</p>
    <form class="consult-form">
      <label class="sr" for="consultBody" style="position:absolute;left:-9999px">相談の本文</label>
      <textarea id="consultBody" placeholder="例：この本の目次がずれている気がします">${escapeHtml(draft)}</textarea>
      <p class="ctx-note">下書きはこの端末に自動保存されます（送信が成功した時だけ消えます）。</p>
      <button type="submit" class="consult-send">送信する</button>
    </form>
    <div class="consult-status" hidden></div>
    <div class="consult-history">
      <h4 class="ch-title">これまでの相談</h4>
      <div class="ch-list"><p class="ctx-note">読み込み中…</p></div>
    </div>
  `, "うみに相談");

  const form = el.querySelector(".consult-form");
  const textarea = el.querySelector("#consultBody");
  const sendBtn = el.querySelector(".consult-send");
  const statusBox = el.querySelector(".consult-status");
  const listBox = el.querySelector(".ch-list");

  let closed = false;
  let pollTimer = null;
  const stopPolling = () => { if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; } };

  textarea.addEventListener("input", () => {
    if (!textarea.value.trim()) {
      // 本文を全消去したら下書き・UUID・送信記録をリセットする（次の相談は新しい UUID で始める）
      localStorage.removeItem(draftKey());
      localStorage.removeItem(draftIdKey());
      localStorage.removeItem(sentKey());
      return;
    }
    localStorage.setItem(draftKey(), textarea.value);
    if (!localStorage.getItem(draftIdKey())) localStorage.setItem(draftIdKey(), newUuid());
    // 送信記録がある下書きで本文が変わったら、それは別の相談として新しい UUID を割り当てる
    // （応答喪失後の再送で、編集後の本文が旧 UUID に吸われて消えるのを防ぐ。Codex front r2 #5）
    try {
      const sent = JSON.parse(localStorage.getItem(sentKey()) || "null");
      if (sent && sent.id === localStorage.getItem(draftIdKey()) && textarea.value.trim() !== sent.body) {
        localStorage.setItem(draftIdKey(), newUuid());
        localStorage.removeItem(sentKey());
      }
    } catch (_) {}
  });

  /* ---------- 履歴一覧 ---------- */
  const seenInFlight = new Set(); // 同じ相談の seen を二重に送らない
  async function loadHistory() {
    try {
      const data = await api.getConsultations();
      if (closed) return;
      const items = data.consultations || data.items || [];
      if (!items.length) {
        listBox.innerHTML = `<p class="ctx-note">まだ相談はありません。</p>`;
        return;
      }
      listBox.innerHTML = "";
      for (const rec of items) {
        const row = document.createElement("div");
        row.className = "ch-row";
        const when = rec.created_at ? new Date(rec.created_at * 1000).toLocaleString("ja-JP") : "";
        row.innerHTML = `
          <div class="ch-head"><span class="ch-state">${escapeHtml(STATE_LABEL[rec.status] || rec.status)}</span><span class="ch-when num">${escapeHtml(when)}</span></div>
          <div class="ch-body">${escapeHtml(rec.body || "")}</div>
          ${rec.umi_memo ? `<div class="ch-memo">${escapeHtml(rec.umi_memo)}</div>` : ""}`;
        listBox.appendChild(row);
        // done を表示したら既読化する（未読バッジの解消）。
        // 一覧で記録済みの revision を base_revision として渡し、食い違ったら
        // 409 が返るので一覧を取り直す（バッジ件数の不整合を残さない）
        if (rec.status === "done" && !rec.user_seen_at && !seenInFlight.has(rec.consultation_id)) {
          seenInFlight.add(rec.consultation_id);
          api.markConsultationSeen(rec.consultation_id, rec.revision).then(() => {
            document.dispatchEvent(new CustomEvent("bookshelf:consult-seen"));
          }).catch((err) => {
            seenInFlight.delete(rec.consultation_id);
            if (err && err.code === "REVISION_CONFLICT" && !closed) loadHistory();
          });
        }
      }
      // シートを開き直した時、進行中の相談があれば監視を再開する（閉じている間の進捗を取り戻す）
      const active = items.find((c) => ["received", "queued", "in_progress"].includes(c.status));
      if (active && !pollTimer) {
        if (currentWatchId !== active.consultation_id) { lastKnown = active; showStatus(active); }
        startLiveWatch(active.consultation_id);
      }
    } catch (_) {
      if (!closed) listBox.innerHTML = `<p class="ctx-note">履歴を読み込めませんでした。</p>`;
    }
  }
  loadHistory();

  /* ---------- 送信 ---------- */
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const bodyText = textarea.value.trim();
    if (!bodyText) { textarea.focus(); return; }
    sendBtn.disabled = true;
    showStatus({ status: "sending" });
    // 下書きに紐づく UUID を再利用する（無ければ作って下書きと一緒に保持）
    let consultationId = localStorage.getItem(draftIdKey());
    if (!consultationId) {
      consultationId = newUuid();
      localStorage.setItem(draftIdKey(), consultationId);
    }
    localStorage.setItem(draftKey(), textarea.value);
    localStorage.setItem(sentKey(), JSON.stringify({ id: consultationId, body: bodyText })); // 送信記録を固定
    const snapshot = textarea.value;
    const lastErr = window.__bookshelfLastError;
    // 開封失敗の記録（ラウンド10）: 直近30分以内のものがあれば技術情報として自動添付する。
    // S-5（ラウンド11）以降、記録は構造化済み（code / stage / status / at のみ。
    // 生 message や file_id は含まない）ため、そのまま添付してよい
    const failRec = latestOpenFailure(context.fileId || null);
    const ctx = {
      screen: context.screen || "shelf",
      file_id: context.fileId || null,
      phys_page: context.physPage || null,
      content_version: context.contentVersion || null,
      last_error: lastErr && Date.now() - lastErr.at < 10 * 60 * 1000 ? lastErr.code : null,
      open_failure: failRec && Date.now() - failRec.at < 30 * 60 * 1000 ? failRec : null,
      // ラウンド12 Phase 1: 開封計時（成功含む）の閲覧経路。直近30分以内の最新1件を
      // 技術情報として自動添付する（記録は相関 ID と数値だけ。openlog.js 参照）
      open_timing: (() => { const t = latestOpenTiming(); return t && Date.now() - t.at < 30 * 60 * 1000 ? t : null; })(),
      // ラウンド15: 縦スクロールの白ページ計時。直近30分以内の最新1件を自動添付する
      // （記録は数値だけ。openlog.js 参照）
      scroll_timing: (() => { const t = latestScrollTiming(); return t && Date.now() - t.at < 30 * 60 * 1000 ? t : null; })(),
      // 表紙経路ログ（ラウンド12 残件追跡）: 直近30分の表紙表示イベント。
      // 本の識別はハッシュの相関トークンで、経路コードと所要 ms のみ（coverlog.js）
      cover_log: (() => { const l = recentCoverLog(30 * 60 * 1000); return l.length ? l : null; })(),
      // 本文検索ログ（ラウンド17 Phase 2）: 直近30分の検索まわりのイベント。
      // 本の識別はハッシュの相関トークンで、経路コードと所要 ms のみ。検索語は含まない
      search_log: (() => { const l = recentSearchLog(30 * 60 * 1000); return l.length ? l : null; })(),
      display_mode: `${deviceClass()} / ${document.documentElement.dataset.theme || "dark"}${context.displayMode ? " / " + context.displayMode : ""}`,
      theme: document.documentElement.dataset.theme || "dark",
      device_class: deviceClass(),
      device_id: deviceId(),
      device_label: deviceLabel(),
      app_version: APP_VERSION,
      api_mode: api.mode,
    };
    try {
      const res = await api.createConsultation({ consultation_id: consultationId, body: bodyText, context: ctx });
      // 下書きまわりの後片付けは、シートが閉じていても必ず行う（送信済み本文が下書きに残らないように）
      localStorage.removeItem(sentKey()); // 受理が確定したので送信記録は役目を終える
      const currentText = closed ? (localStorage.getItem(draftKey()) || "") : textarea.value;
      if (currentText === snapshot) {
        localStorage.removeItem(draftKey());
        localStorage.removeItem(draftIdKey());
        if (!closed) textarea.value = "";
      } else if (!closed) {
        // 送信中に追記された分は新しい下書きとして残し、新しい UUID を割り当てる
        localStorage.setItem(draftKey(), textarea.value);
        localStorage.setItem(draftIdKey(), newUuid());
      }
      if (closed) return;
      showStatus({ status: res.status || "received", created_at: res.created_at });
      startLiveWatch(consultationId);
      loadHistory();
    } catch (err) {
      if (closed) return;
      // 失敗時は下書きと UUID を保持したまま（本文は消えない）
      const partial = (err && err.data && err.data.consultation) || null;
      showStatus({ status: "failed", error: err, accepted: !!partial });
    } finally {
      if (!closed) sendBtn.disabled = false; // 成功後も新しい相談が書けるよう戻す
    }
  });

  function showStatus(rec) {
    statusBox.hidden = false;
    const label = STATE_LABEL[rec.status] || rec.status;
    let html = `<div class="cs-state">${escapeHtml(label)}</div>`;
    if ((rec.status === "queued" || rec.status === "received") && rec.created_at) {
      const elapsed = Math.max(0, Math.floor(Date.now() / 1000) - rec.created_at);
      html += `<div class="cs-elapsed">経過 <span class="num">${elapsed}</span> 秒</div>`;
      if (elapsed >= 30) {
        html += `<div class="cs-memo">うみの起動が混み合っています。少し待つか、状態を確認してください。</div>`;
        html += `<button type="button" class="cs-refresh">最新状態を確認</button>`;
      }
    }
    if (rec.umi_memo) html += `<div class="cs-memo">${escapeHtml(rec.umi_memo)}</div>`;
    if (rec.status === "failed") {
      html += rec.accepted
        ? `<div class="cs-memo">うみ側で処理に失敗しました。送信済みの相談です（下書きには残っていません）。</div>`
        : `<div class="cs-memo">文章は下書きとして残っています。通信を確認して、もう一度送信してください。</div>`;
    }
    if (rec.watchEnded) {
      html += `<div class="cs-memo">自動更新を終了しましたが、うみの対応は裏で続いています。閉じて読書を続けても大丈夫です（完了すると「設定」タブにバッジが出ます）。${rec.stale ? "（最後に確認できた状態を表示しています）" : ""}</div><button type="button" class="cs-refresh">最新状態を確認</button>`;
    }
    statusBox.innerHTML = html;
    const btn = statusBox.querySelector(".cs-refresh");
    if (btn && currentWatchId) btn.addEventListener("click", async () => {
      try {
        const latest = await withTimeout(api.getConsultation(currentWatchId), 8000);
        if (!closed) {
          lastKnown = latest;
          // 終端でなければボタンを残す（監視停止中の唯一の更新手段を消さない）
          if (latest.status === "done" || latest.status === "failed") { showStatus(latest); loadHistory(); }
          else showStatus({ ...latest, watchEnded: true });
        }
      } catch (_) {
        if (!closed) showStatus({ ...(lastKnown || { status: "received" }), watchEnded: true, stale: true });
      }
    });
  }

  /* ---------- ライブ監視（成功直後起点・2→3→5→10秒、最大90秒） ---------- */
  let currentWatchId = null;
  let watchSeq = 0;
  let lastKnown = null;
  function withTimeout(promise, ms) {
    return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error("TIMEOUT")), ms))]);
  }
  function startLiveWatch(id) {
    currentWatchId = id;
    stopPolling();
    const mySeq = ++watchSeq;
    const startedAt = Date.now();
    const delays = [2000, 3000, 5000, 10000];
    let step = 0;
    const tick = async () => {
      if (closed || mySeq !== watchSeq) return;
      if (Date.now() - startedAt > 90000) {
        pollTimer = null;
        try {
          const rec = await withTimeout(api.getConsultation(id), 5000);
          if (!closed && mySeq === watchSeq) {
            lastKnown = rec;
            if (rec.status === "done" || rec.status === "failed") { showStatus(rec); loadHistory(); }
            else showStatus({ ...rec, watchEnded: true });
          }
        } catch (_) {
          // 実状態が取れない時は、最後に確認できた状態をそのまま出して終了を伝える（状態を偽らない）
          if (!closed && mySeq === watchSeq) showStatus({ ...(lastKnown || { status: "received" }), watchEnded: true, stale: true });
        }
        return;
      }
      try {
        const rec = await withTimeout(api.getConsultation(id), 8000);
        if (closed || mySeq !== watchSeq) return;
        lastKnown = rec;
        showStatus(rec);
        if (rec.status === "done" || rec.status === "failed") { pollTimer = null; loadHistory(); return; }
      } catch (_) { /* 次の間隔で再試行（表示は最後に確認できた状態のまま） */ }
      if (closed || mySeq !== watchSeq) return;
      step += 1;
      const delay = delays[Math.min(step, delays.length - 1)];
      pollTimer = setTimeout(tick, delay);
    };
    pollTimer = setTimeout(tick, delays[0]);
  }

  // シートを閉じたら監視も止め、以降の非同期完了で再開しない
  const observer = new MutationObserver(() => {
    if (!document.body.contains(el)) { closed = true; stopPolling(); observer.disconnect(); }
  });
  observer.observe(document.getElementById("sheetRoot"), { childList: true });

  // 復帰時にも一覧を取り直す
  const onVis = () => { if (document.visibilityState === "visible" && !closed) loadHistory(); };
  document.addEventListener("visibilitychange", onVis);

  // 読み手が切り替わったら、別人の文脈で送信しないようシートを閉じる
  const onReaderChanged = () => {
    if (closed || api.readerId === (context.readerIdAtOpen ?? api.readerId)) return;
    closed = true;
    stopPolling();
    close();
  };
  context.readerIdAtOpen = api.readerId;
  window.addEventListener("bookshelf:reader-changed", onReaderChanged);

  return { close: () => { closed = true; stopPolling(); document.removeEventListener("visibilitychange", onVis); window.removeEventListener("bookshelf:reader-changed", onReaderChanged); close(); } };
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
