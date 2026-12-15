/* API クライアント — round2/api-spec.md の契約に従う。
   ラウンド3後半改訂:
   - フィクスチャ（モック）モードへは自動で落ちない。入るのは明示スイッチ
     （URL ?fixture=1 / localStorage bookshelf.forceFixture=1）の時だけ。
     ただしローカル開発ホスト（localhost / 127.0.0.1）で API に届かない場合に限り、
     画面確認用にフィクスチャへ落ちる（本番ホストでは接続不可として扱う）。
   - live モードではセッショントークンを保持し、Authorization: Bearer で送る。
     ローカル開発では GET /api/session が 401 の時に限り、ローカル既定の
     ゲート証跡ヘッダで発行を試す（本番の発行は dtwant 私設ゲート側の責務）。
   - X-New-Session-Token の採用は、要求開始時点の読み手世代と一致する場合だけ
     （切替前に開始した応答で読み手が巻き戻らないようにする）。
   - getSession() は this.readerId を必ず同期する（他タブ切替の追随）。
   状態系レスポンスはキャッシュしない（Cache-Control: private, no-store はサーバー側契約）。 */

import { classifyFailure } from "./fallback-core.js?build=20261215032920793-a5c18d31";
import { TEXT_LIMITS } from "./textsearch-core.js?build=20261215032920793-a5c18d31";

export class ApiError extends Error {
  constructor(status, code, server, data) {
    super(code || "HTTP " + status);
    this.status = status;
    this.code = code || null;
    this.server = server || null; // 競合時の server ペイロード
    this.data = data || null; // 応答ボディ全体（相談の 502 に含まれる consultation 等）
    // 受け皿（fallback-design-final §3.1）: サーバーが返した実コードと retry_after を保持する。
    // 発行失敗を一律 UNAUTHENTICATED に潰すと、枠枯渇を「期限切れ」と誤表示する事故になる。
    this.retryAfter = (data && data.error && data.error.retry_after) || null;
  }
  /* 失敗の種別（quota_read / offline / server_error / auth / conflict / unknown …） */
  failureKind() { return classifyFailure(this); }
}

const TOKEN_KEY = "bookshelf.sessionToken";
const DEVICE_KEY = "bookshelf.deviceId";
/* ゲートトークン（ラウンド11 Phase 3: S-1→S-2 移行、設計メモ impl-phase3-design.md）:
   ランチャーから渡されるゲート証跡は恒久資格なので端末に保存しない。受け取り次第
   Worker で短命な署名付きゲートトークン（30分）へ交換し、保存するのはトークンと
   有効期限のみ。有効期限はサーバー側 exp で強制されるため localStorage に置いても
   寿命は延びない（PWA 冷起動でも期限内なら再入場なしで発行できるようにする）。 */
const GATE_TOKEN_KEY = "bookshelf.gateToken";
const GATE_TOKEN_EXP_KEY = "bookshelf.gateTokenExp";
const LEGACY_PROOF_KEY = "bookshelf.gateProof"; // 旧方式の保存キー（移行時に一度だけ使い削除する）
const GATE_TOKEN_MARGIN_SEC = 30; // 期限切れ間際のトークンは使わず再入場扱いにする余裕

/* API の接続先（サイト同一オリジン配信対応）:
   本棚の画面は dtwant.github.io/bookshelf/ からも配信される（サイト PWA の中で
   ブラウザ枠なしに開くため）。別オリジンへのトップレベル遷移は PWA の外へ
   放り出されるが、fetch は影響を受けないので、API だけ Worker へ向ける。
   - Worker 自オリジン（bookshelf.dtwant.workers.dev）とローカル開発: 相対パス（同一オリジン）
   - それ以外（dtwant.github.io 等）: Worker の絶対 URL（Worker 側 CORS で許可済み） */
const WORKER_ORIGIN = "https://bookshelf.dtwant.workers.dev";
export function apiUrl(path) {
  const h = location.hostname;
  if (h === "bookshelf.dtwant.workers.dev" || h === "localhost" || h === "127.0.0.1" || h === "[::1]") return path;
  return WORKER_ORIGIN + path;
}

/* 端末 ID（§38 端末単位セッション）: 端末ごとに生成して localStorage に保持する。
   トークンは sessionStorage（タブ単位）だが、端末 ID は端末単位で安定させる。 */
export function deviceId() {
  try {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!id || !/^[A-Za-z0-9-]{8,80}$/.test(id)) {
      id = (crypto.randomUUID ? crypto.randomUUID() : "dev-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12));
      localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
  } catch (_) { return "dev-ephemeral"; }
}

class Api {
  constructor() {
    this.mode = null; // "live" | "fixture"
    this.readerId = null;
    this.token = sessionStorage.getItem(TOKEN_KEY) || null;
    this._readerGen = 0; // 読み手切替のたびに進める。応答採用の世代照合に使う
    this._pendingProof = null; // #gate= で受け取った証跡（メモリ上のみ。保存しない）
    this.gateReentryNeeded = false; // 入場材料が無く、ランチャー再入場の案内が要る状態
    this._gateToken = null;
    this._gateTokenExp = 0;
    try {
      this._gateToken = localStorage.getItem(GATE_TOKEN_KEY) || null;
      this._gateTokenExp = Number(localStorage.getItem(GATE_TOKEN_EXP_KEY) || 0) || 0;
    } catch (_) { /* 読めない場合は未保持として扱う */ }
  }

  fixtureRequested() {
    try {
      if (new URLSearchParams(location.search).get("fixture") === "1") return true;
      return localStorage.getItem("bookshelf.forceFixture") === "1";
    } catch (_) { return false; }
  }
  isLocalHost() {
    return ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  }

  /* 本番ゲート連携: ランチャー（0723 配下の暗号化ページ）から #gate=<proof> フラグメントで
     渡されたゲート証跡を取り込み、URL から消す（フラグメントはサーバーへ送られない）。
     ラウンド11 Phase 3: 証跡はメモリ上だけに保持し、セッション発行の前にゲートトークンへ
     交換する（_exchangeGateToken）。localStorage へは保存しない。
     旧方式で保存済みの証跡が残っていれば、移行用に一度だけメモリへ拾ってから削除する。 */
  _intakeGateFragment() {
    try {
      const hash = (location.hash || "").replace(/^#/, "");
      if (hash) {
        const params = new URLSearchParams(hash);
        const gate = params.get("gate");
        if (gate) {
          this._pendingProof = gate;
          history.replaceState(null, "", location.pathname + location.search);
        }
      }
    } catch (_) { /* 取り込み失敗時は移行用フォールバック（下記）で続行 */ }
    try {
      const legacy = localStorage.getItem(LEGACY_PROOF_KEY);
      if (legacy) {
        if (!this._pendingProof) this._pendingProof = legacy; // 交換の材料として一度だけ使う
        localStorage.removeItem(LEGACY_PROOF_KEY); // 恒久保存はここで終わらせる
      }
    } catch (_) { /* 保存領域に触れない環境では何もしない */ }
  }

  /* ゲートトークンの保持まわり（保存するのはトークンと有効期限のみ） */
  _gateTokenValid() {
    return !!this._gateToken && this._gateTokenExp - GATE_TOKEN_MARGIN_SEC > Math.floor(Date.now() / 1000);
  }
  _storeGateToken(token, exp) {
    this._gateToken = token || null;
    this._gateTokenExp = Number(exp) || 0;
    try {
      if (token) { localStorage.setItem(GATE_TOKEN_KEY, token); localStorage.setItem(GATE_TOKEN_EXP_KEY, String(this._gateTokenExp)); }
      else { localStorage.removeItem(GATE_TOKEN_KEY); localStorage.removeItem(GATE_TOKEN_EXP_KEY); }
    } catch (_) { /* 保存できない環境ではメモリ保持のみ（このページの間は有効） */ }
  }
  _clearGateToken() { this._storeGateToken(null, 0); }

  /* 証跡 → ゲートトークン交換。成功で true、交換先が無い旧 Worker（404）の時だけ false
     （呼び出し側が従来経路へフォールバックする）。証跡が拒否されたら再入場が必要として例外。 */
  async _exchangeGateToken() {
    const proof = this._pendingProof;
    if (!proof) return false;
    const res = await fetch(apiUrl("/api/session/gate-exchange"), {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gate-Proof": proof },
      body: "{}",
    });
    if (res.status === 404) return false; // デプロイ順序対策: 旧 Worker では従来経路を使う
    if (!res.ok) {
      this._pendingProof = null;
      this.gateReentryNeeded = true;
      throw new ApiError(res.status, "UNAUTHENTICATED");
    }
    const data = await res.json();
    this._storeGateToken(data.gate_token, data.expires_at);
    this._pendingProof = null; // 交換が済んだ証跡はその場で手放す
    return true;
  }

  async init() {
    this._intakeGateFragment();
    if (this.fixtureRequested()) {
      this.mode = "fixture";
      const data = await this.request("GET", "/api/session");
      this.readerId = data.reader_id;
      return data;
    }
    try {
      let data = null;
      try { data = await this._liveGetSession(); } catch (_) { data = null; }
      if (!data) {
        // ローカル開発用：ゲート証跡ヘッダでセッションを発行してから取り直す
        await this._liveIssueSession();
        data = await this._liveGetSession();
      }
      this.mode = "live";
      this.readerId = data.reader_id;
      return data;
    } catch (e) {
      // ローカルで API に「届かない」場合だけ画面確認用フィクスチャへ落とす。
      // サーバーが応答したエラー（認証失敗・HTTP エラー）はモックに化けさせず、そのまま伝える
      // （NETWORK は「届かなかった」側なので従来どおりフィクスチャ対象）
      if (this.isLocalHost() && (!(e instanceof ApiError) || e.code === "NETWORK")) {
        this.mode = "fixture";
        const data = await this.request("GET", "/api/session");
        this.readerId = data.reader_id;
        return data;
      }
      this.mode = "live";
      throw e;
    }
  }

  async _liveIssueSession() {
    /* 入場材料の優先順: 有効なゲートトークン → 証跡を交換してゲートトークン →
       交換先が無い旧 Worker の間だけ従来経路（メモリ上の証跡で直接発行）。
       材料が何も無い／期限切れの場合は gateReentryNeeded を立て、ランチャー再入場を案内する。 */
    const headers = { "Content-Type": "application/json" };
    if (this._gateTokenValid()) {
      headers["X-Gate-Token"] = this._gateToken;
    } else if (this._pendingProof) {
      const exchanged = await this._exchangeGateToken();
      if (exchanged) headers["X-Gate-Token"] = this._gateToken;
      else headers["X-Gate-Proof"] = this._pendingProof; // 互換フォールバック（保存はしない）
    } else if (this.isLocalHost()) {
      headers["X-Gate-Proof"] = "local-gate-proof"; // ローカル開発の既定証跡
    } else {
      if (this._gateToken) this._clearGateToken(); // 期限切れトークンは破棄する
      this.gateReentryNeeded = true;
      throw new ApiError(401, "UNAUTHENTICATED");
    }
    const preferred = localStorage.getItem("bookshelf.preferredReaderId") || null;
    const res = await fetch(apiUrl("/api/session"), {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: deviceId(), ...(preferred ? { preferred_reader_id: preferred } : {}) }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      // ゲートトークンがサーバー側で失効していたら破棄し、再入場の案内対象にする
      if (headers["X-Gate-Token"]) { this._clearGateToken(); this.gateReentryNeeded = true; }
      // 実コードを保持する（枠枯渇・サーバー不達を UNAUTHENTICATED と誤表示しない。§3.1）。
      // コードが無い応答を一律 UNAUTHENTICATED にするのも同じ誤表示なので、401 の時だけ
      // 既定コードにする（それ以外は code=null で status から分類させる。レビュー r1 指摘）
      throw new ApiError(res.status, (data && data.error && data.error.code) || (res.status === 401 ? "UNAUTHENTICATED" : null), null, data);
    }
    // サーバーが端末 ID を発行した場合はそれを採用する（形式が合わない時の救済）
    if (data.device_id && data.device_id !== deviceId()) { try { localStorage.setItem(DEVICE_KEY, data.device_id); } catch (_) {} }
    this._adoptToken(data.token);
    return data;
  }
  async _liveGetSession() {
    const res = await fetch(apiUrl("/api/session"), { headers: this._authHeaders() });
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      throw new ApiError(res.status, (data && data.error && data.error.code) || (res.status === 401 ? "UNAUTHENTICATED" : null), null, data);
    }
    this._adoptRefreshed(res);
    return res.json();
  }
  _authHeaders() {
    return this.token ? { Authorization: `Bearer ${this.token}` } : {};
  }
  authHeaders() { return this._authHeaders(); } // pagehide 等の直接 fetch 用
  hasToken() { return !!this.token; }
  _adoptToken(token) {
    if (!token) return;
    const had = !!this.token;
    this.token = token;
    try { sessionStorage.setItem(TOKEN_KEY, token); } catch (_) {}
    /* トークンが「無い→有る」に転じた時だけ回復イベントを出す（表紙セル等の
       認証待ち組が再描画なしで再試行を再開するための合図。2026-12-14 の
       表紙 401 事故対策） */
    if (!had) this._notifySessionReady();
  }

  /* ---------- セッション回復（401 対策、2026-12-14 追加） ----------
     端末文脈によっては（復元タブ等）セッショントークンが無いまま表紙取得が
     始まり、全件 401 になってプレースホルダに固まる事故があった。対策:
     - トークンが無ければ取得を始めず、まずセッション確立を試みる
     - 401 を受けたらトークンを破棄して再確立し、1回だけ再試行する
     - 確立できたら onSessionReady 購読者（表紙セル等）へ知らせる */
  onSessionReady(cb) {
    if (!this._sessionReadyListeners) this._sessionReadyListeners = new Set();
    this._sessionReadyListeners.add(cb);
    return () => this._sessionReadyListeners.delete(cb);
  }
  _notifySessionReady() {
    if (!this._sessionReadyListeners) return;
    for (const cb of [...this._sessionReadyListeners]) {
      try { cb(); } catch (_) { /* 購読者側の失敗で発行側は止めない */ }
    }
  }
  /* セッション確立の実体（GET で拾い直し→ダメなら発行）。同時呼び出しは
     1つの Promise を共有する（表紙セルが束になって叩いても発行は1回）。 */
  _establishSession() {
    if (this._establishPromise) return this._establishPromise;
    const p = (async () => {
      try {
        const data = await this._liveGetSession().catch(() => null);
        if (data) {
          this.readerId = data.reader_id || this.readerId;
          if (this.token) return true;
        }
        await this._liveIssueSession().catch(() => null);
        return !!this.token;
      } finally {
        if (this._establishPromise === p) this._establishPromise = null;
      }
    })();
    this._establishPromise = p;
    return p;
  }
  /* トークンが無い時に確立を試みる。既にあれば何もしない */
  async ensureSession() {
    if (this.mode === "fixture") return true;
    if (this.token) return true;
    return this._establishSession();
  }
  /* 401 を受けた時: 拒否されたトークンを破棄してから再確立する */
  async recoverSession() {
    if (this.mode === "fixture") return false;
    this.token = null;
    try { sessionStorage.removeItem(TOKEN_KEY); } catch (_) {}
    return this._establishSession();
  }
  _adoptRefreshed(res, genAtSend) {
    if (genAtSend != null && genAtSend !== this._readerGen) return; // 切替前の応答は採用しない
    const t = res.headers.get("X-New-Session-Token");
    if (t) this._adoptToken(t);
  }

  async request(method, path, body, headers) {
    if (this.mode === "fixture") {
      const fx = window.__BOOKSHELF_FIXTURES__;
      const { status, data } = await fx.handle(method, path, body, headers || {});
      if (status >= 400) {
        window.__bookshelfLastError = { code: data && data.error && data.error.code, at: Date.now() };
        throw new ApiError(status, data && data.error && data.error.code, data && data.server, data);
      }
      return data;
    }
    const genAtSend = this._readerGen;
    let res;
    try {
      res = await fetch(apiUrl(path), {
        method,
        headers: { "Content-Type": "application/json", Accept: "application/json", ...this._authHeaders(), ...(headers || {}) },
        body: body != null ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      window.__bookshelfLastError = { code: "NETWORK_ERROR", at: Date.now() }; // S-5 許可リスト（src/error-log.js）に揃える
      // 通信不達も種別つきの ApiError にそろえる（呼び出し側の分類を一本化する。§3.1）
      const err = new ApiError(0, "NETWORK");
      err.cause = e;
      throw err;
    }
    this._adoptRefreshed(res, genAtSend);
    let data = null;
    try { data = await res.json(); } catch (_) { /* empty body */ }
    if (!res.ok) {
      window.__bookshelfLastError = { code: data && data.error && data.error.code, at: Date.now() };
      throw new ApiError(res.status, data && data.error && data.error.code, data && data.server, data);
    }
    return data;
  }

  /* 人ごとに紐づく書き込みは X-Expected-Reader-Id を必須とする（api-spec §0） */
  readerHeaders() {
    return { "X-Expected-Reader-Id": this.readerId || "" };
  }

  async getSession() {
    const data = await this.request("GET", "/api/session");
    this.readerId = data.reader_id; // 他タブ切替への追随のため必ず同期する
    return data;
  }
  async switchReader(readerId) {
    const data = await this.request("POST", "/api/session/switch-reader", { reader_id: readerId });
    this._readerGen += 1;
    if (data.token) this._adoptToken(data.token);
    this.readerId = data.reader_id;
    return data;
  }
  getShelf() { return this.request("GET", "/api/shelf"); }
  /* 全件書き出し（本カタログは missing の本も含む）。未送信 op の付け替え先を
     探す時だけ使う（reader.js の flush。重いので常用しない） */
  getExport() { return this.request("GET", "/api/export"); }
  sync(force = false) { return this.request("POST", "/api/sync", force ? { force: true } : {}); }
  getContinueReading() { return this.request("GET", "/api/continue-reading"); }
  /* ラウンド12 Phase 1: 開封計時の相関 ID（X-Open-Corr）を任意で付ける。
     Worker は同じ ID で計時した区間を応答の open_timing に返す（openlog 参照）。 */
  openBook(fileId, opts = {}) {
    const headers = { ...this.readerHeaders() };
    if (opts && typeof opts.corr === "string" && /^[A-Za-z0-9-]{8,64}$/.test(opts.corr)) headers["X-Open-Corr"] = opts.corr;
    return this.request("POST", `/api/books/${encodeURIComponent(fileId)}/open`, {}, headers);
  }
  getBook(fileId) { return this.request("GET", `/api/books/${encodeURIComponent(fileId)}`); }
  putTotalPages(fileId, totalPages, contentVersion) {
    return this.request("PUT", `/api/books/${encodeURIComponent(fileId)}/total-pages`, { total_pages: totalPages, content_version: contentVersion }, this.readerHeaders());
  }
  putSpreadShift(fileId, spreadShift, contentVersion) {
    return this.request("PUT", `/api/books/${encodeURIComponent(fileId)}/spread-shift`, { spread_shift: spreadShift, content_version: contentVersion }, this.readerHeaders());
  }
  putDirection(fileId, direction, contentVersion) {
    return this.request("PUT", `/api/books/${encodeURIComponent(fileId)}/direction`, { direction, content_version: contentVersion }, this.readerHeaders());
  }
  saveProgress(fileId, payload, headers) {
    return this.request("PUT", `/api/progress/${encodeURIComponent(fileId)}`, payload, { ...this.readerHeaders(), ...(headers || {}) });
  }
  restorePrev(fileId, payload) {
    return this.request("POST", `/api/progress/${encodeURIComponent(fileId)}/restore-prev`, payload, this.readerHeaders());
  }
  finish(fileId) { return this.request("POST", `/api/progress/${encodeURIComponent(fileId)}/finish`, {}, this.readerHeaders()); }
  unfinish(fileId) { return this.request("POST", `/api/progress/${encodeURIComponent(fileId)}/unfinish`, {}, this.readerHeaders()); }
  getHistory() { return this.request("GET", "/api/history"); }
  /* 読書統計（F28/F29、ラウンド6） */
  getStats() { return this.request("GET", "/api/stats"); }
  getBookmarks() { return this.request("GET", "/api/bookmarks"); }
  /* しおり打刻（冪等 PUT）: 版不一致は 409 VERSION_CHANGED */
  addBookmark(fileId, payload) {
    return this.request("PUT", `/api/books/${encodeURIComponent(fileId)}/bookmarks`, payload, this.readerHeaders());
  }
  removeBookmark(fileId, page) {
    return this.request("DELETE", `/api/books/${encodeURIComponent(fileId)}/bookmarks?page=${encodeURIComponent(page)}`, null, this.readerHeaders());
  }
  getRecommendations() { return this.request("GET", "/api/recommendations"); }
  getNextBook(fileId) { return this.request("GET", `/api/books/${encodeURIComponent(fileId)}/next`); }
  getOfflineManifest(fileId) { return this.request("GET", `/api/books/${encodeURIComponent(fileId)}/offline-manifest`); }
  createConsultation(payload) { return this.request("POST", "/api/consultations", payload, this.readerHeaders()); }
  getConsultation(id) { return this.request("GET", `/api/consultations/${encodeURIComponent(id)}`); }
  getConsultations() { return this.request("GET", "/api/consultations"); }
  /* 既読化: 一覧で記録済みの revision を base_revision として渡す（任意）。
     食い違う場合は 409 REVISION_CONFLICT（ボディに現在の consultation が入る） */
  markConsultationSeen(id, baseRevision) {
    const body = baseRevision != null ? { base_revision: baseRevision } : {};
    return this.request("POST", `/api/consultations/${encodeURIComponent(id)}/seen`, body, this.readerHeaders());
  }

  /* サーバー側表紙（Drive サムネイルの中継）。無い本は null（端末生成へフォールバック） */
  async fetchCoverBlob(fileId) {
    const r = await this.fetchCoverBlobEx(fileId);
    return r.blob;
  }

  /* 表紙取得の詳細版（2026-12-14 追加）: 認証の失敗を「表紙なし」と区別して返す。
     戻り値: { blob, auth } — auth は "ok" | "unauthenticated"。
     - トークンが無い状態では取得を開始せず、まずセッション確立を試みる
     - 401 の場合はセッションを再発行してから1回だけ再試行する
     - 認証以外の失敗（404・通信エラー等）は従来どおり auth:"ok" で返し、
       呼び出し側の端末生成フォールバックに委ねる */
  async fetchCoverBlobEx(fileId) {
    if (this.mode === "fixture") return { blob: null, auth: "ok" };
    if (!this.token) {
      const ok = await this.ensureSession().catch(() => false);
      if (!ok || !this.token) return { blob: null, auth: "unauthenticated" };
    }
    let res = await this._fetchCoverOnce(fileId).catch(() => null);
    if (res && res.status === 401) {
      const ok = await this.recoverSession().catch(() => false);
      if (!ok || !this.token) return { blob: null, auth: "unauthenticated" };
      res = await this._fetchCoverOnce(fileId).catch(() => null);
      if (res && res.status === 401) return { blob: null, auth: "unauthenticated" };
    }
    if (!res || !res.ok) return { blob: null, auth: "ok" };
    const blob = await res.blob().catch(() => null);
    return { blob: blob && blob.size ? blob : null, auth: "ok" };
  }
  async _fetchCoverOnce(fileId) {
    const res = await fetch(apiUrl(`/api/cover/${encodeURIComponent(fileId)}`), { headers: { ...this._authHeaders() } });
    this._adoptRefreshed(res);
    return res;
  }

  /* 本文検索の索引取得（ラウンド17 Phase 2、design-final.md §6）。
     ready は gzip のまま届き、ブラウザが透過的に展開する。展開後の検証は
     端末の担当（§3.3）: 圧縮後サイズは Content-Length で、展開後サイズは
     読みながら監視して上限超過は即打ち切る。
     戻り値: { kind: "ready", index, headerTextVersion }
           | { kind: "empty" } | { kind: "pending" } | { kind: "failed" }
     通信・HTTP エラーは ApiError。サイズ超過・JSON 破損は ApiError
     （code: TEXT_TOO_LARGE / TEXT_BAD_JSON）で、呼び出し側が「検証不合格」
     として扱う。 */
  async fetchBookText(fileId, opts = {}) {
    const path = `/api/books/${encodeURIComponent(fileId)}/text`;
    if (this.mode === "fixture") {
      const fx = window.__BOOKSHELF_FIXTURES__;
      const { status, data } = await fx.handle("GET", path, null, {});
      if (status === 200 && data && data.state === "empty") return { kind: "empty" };
      if (status === 200 && data && Array.isArray(data.texts)) return { kind: "ready", index: data, headerTextVersion: null };
      if (status === 404 && data && (data.state === "pending" || data.state === "failed")) return { kind: data.state };
      throw new ApiError(status, data && data.error && data.error.code, null, data);
    }
    const genAtSend = this._readerGen;
    let res;
    try {
      res = await fetch(apiUrl(path), {
        headers: { Accept: "application/json", ...this._authHeaders() },
        ...(opts.noStore ? { cache: "no-store" } : {}),
      });
    } catch (e) {
      const err = new ApiError(0, "NETWORK");
      err.cause = e;
      throw err;
    }
    this._adoptRefreshed(res, genAtSend);
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      if (res.status === 404 && data && (data.state === "pending" || data.state === "failed")) return { kind: data.state };
      window.__bookshelfLastError = { code: data && data.error && data.error.code, at: Date.now() };
      throw new ApiError(res.status, data && data.error && data.error.code, null, data);
    }
    const cl = Number(res.headers.get("Content-Length") || 0);
    if (cl && cl > TEXT_LIMITS.gzipBytes) throw new ApiError(200, "TEXT_TOO_LARGE");
    let text;
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let total = 0;
      let out = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > TEXT_LIMITS.plainBytes) {
          try { await reader.cancel(); } catch (_) {}
          throw new ApiError(200, "TEXT_TOO_LARGE");
        }
        out += decoder.decode(value, { stream: true });
      }
      out += decoder.decode();
      text = out;
    } else {
      const buf = await res.arrayBuffer();
      if (buf.byteLength > TEXT_LIMITS.plainBytes) throw new ApiError(200, "TEXT_TOO_LARGE");
      text = new TextDecoder("utf-8").decode(buf);
    }
    let data = null;
    try { data = JSON.parse(text); } catch (_) { throw new ApiError(200, "TEXT_BAD_JSON"); }
    if (data && data.state === "empty") return { kind: "empty" };
    if (data && Array.isArray(data.texts)) return { kind: "ready", index: data, headerTextVersion: res.headers.get("X-Text-Version") };
    throw new ApiError(200, "TEXT_BAD_JSON");
  }

  /* pdf.js に渡すファイル URL とヘッダ（版固定: X-Content-Version） */
  fileSource(fileId, contentVersion) {
    if (this.mode === "fixture") {
      const fx = window.__BOOKSHELF_FIXTURES__;
      return { url: (fx && fx.pdfFor && fx.pdfFor(fileId)) || "fixtures/sample.pdf", httpHeaders: {} };
    }
    return { url: apiUrl(`/api/file/${encodeURIComponent(fileId)}`), httpHeaders: { "X-Content-Version": contentVersion, ...this._authHeaders() } };
  }
}

export const api = new Api();
