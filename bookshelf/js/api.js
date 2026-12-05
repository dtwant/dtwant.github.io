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

export class ApiError extends Error {
  constructor(status, code, server, data) {
    super(code || "HTTP " + status);
    this.status = status;
    this.code = code || null;
    this.server = server || null; // 競合時の server ペイロード
    this.data = data || null; // 応答ボディ全体（相談の 502 に含まれる consultation 等）
  }
}

const TOKEN_KEY = "bookshelf.sessionToken";
const DEVICE_KEY = "bookshelf.deviceId";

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
     渡されたゲート証跡を取り込み、URL から消す（フラグメントはサーバーへ送られない）。 */
  _intakeGateFragment() {
    try {
      const hash = (location.hash || "").replace(/^#/, "");
      if (!hash) return;
      const params = new URLSearchParams(hash);
      const gate = params.get("gate");
      if (gate) {
        localStorage.setItem("bookshelf.gateProof", gate);
        history.replaceState(null, "", location.pathname + location.search);
      }
    } catch (_) { /* 取り込み失敗時は通常フロー（保存済み証跡）で続行 */ }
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
      if (this.isLocalHost() && !(e instanceof ApiError)) {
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
    const proof = localStorage.getItem("bookshelf.gateProof") || "local-gate-proof";
    const preferred = localStorage.getItem("bookshelf.preferredReaderId") || null;
    const res = await fetch(apiUrl("/api/session"), {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gate-Proof": proof },
      body: JSON.stringify({ device_id: deviceId(), ...(preferred ? { preferred_reader_id: preferred } : {}) }),
    });
    if (!res.ok) throw new ApiError(res.status, "UNAUTHENTICATED");
    const data = await res.json();
    // サーバーが端末 ID を発行した場合はそれを採用する（形式が合わない時の救済）
    if (data.device_id && data.device_id !== deviceId()) { try { localStorage.setItem(DEVICE_KEY, data.device_id); } catch (_) {} }
    this._adoptToken(data.token);
    return data;
  }
  async _liveGetSession() {
    const res = await fetch(apiUrl("/api/session"), { headers: this._authHeaders() });
    if (!res.ok) throw new ApiError(res.status, "UNAUTHENTICATED");
    this._adoptRefreshed(res);
    return res.json();
  }
  _authHeaders() {
    return this.token ? { Authorization: `Bearer ${this.token}` } : {};
  }
  authHeaders() { return this._authHeaders(); } // pagehide 等の直接 fetch 用
  _adoptToken(token) {
    if (!token) return;
    this.token = token;
    try { sessionStorage.setItem(TOKEN_KEY, token); } catch (_) {}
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
      throw e;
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
  sync() { return this.request("POST", "/api/sync", {}); }
  getContinueReading() { return this.request("GET", "/api/continue-reading"); }
  openBook(fileId) { return this.request("POST", `/api/books/${encodeURIComponent(fileId)}/open`, {}, this.readerHeaders()); }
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
    if (this.mode === "fixture") return null;
    try {
      const res = await fetch(apiUrl(`/api/cover/${encodeURIComponent(fileId)}`), { headers: { ...this._authHeaders() } });
      if (!res.ok) return null;
      const blob = await res.blob();
      return blob && blob.size ? blob : null;
    } catch (_) { return null; }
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
