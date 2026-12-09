/* 専用 Range トランスポート（ラウンド12 Phase 3 項目7・8 / B+C、3AI推敲反映）
   pdf.js の PDFDataRangeTransport を使い、Range 取得をアプリ側の fetch で実行する。

   背景: 従来は pdf.js の URL 経路に任せ、取得件数・バイト数を Resource Timing で
   数えていたが、pdf.js ワーカー内の fetch は Resource Timing に載らない環境があり、
   実機記録が「1件・0バイト」になった（round12 breakdown）。このトランスポートでは
   要求をアプリ側で実行するので、件数・バイト数を正確に数えられる。

   仕様（pdf.js 6.5.438 の build/pdf.mjs で確認済み）:
   - getDocument({ range: transport }) で渡す。url / httpHeaders は使われない。
   - transport は PDFDataRangeTransport のサブクラスで、コンストラクタに全長と
     initialData を渡し、requestDataRange(begin, end) を実装する。
     ★半開区間: requestDataRange の end は排他的 [begin, end) で、HTTP Range は
       bytes=begin-(end-1) と変換する（pdf.mjs の PDFNetworkStream と同じ変換）。
   - task.destroy() 時は cancelAllRequests 経由で transport.abort() が呼ばれる。
   - ★エラー伝播の実証: requestDataRange 内の fetch 例外は pdf.js 側へ伝播しない
     （PDFDataTransportStreamRangeReader はデータが届くまで read() が待ち続け、
     失敗を運ぶ経路が無い）。そのため handle.promise は task.promise と
     トランスポート自身の failure Promise のレースにし、failure が勝ったら
     task.destroy() して例外を投げる（無言ハングにしない）。破棄後に遅延到着した
     応答は、fetcher.aborted / fetcher.failure を確認して onDataRange を呼ばない。

   振る舞い:
   - 全長は Range プローブ（bytes=0-65535）の Content-Range で確定する。プローブで
     得た先頭バイトは transport の initialData として渡し、かつ fetcher 側にも
     先頭キャッシュとして保持して、範囲内に収まる要求は通信せず切り出す
     （プローブの往復を無駄にしない）。
   - サーバーが Range に 200 を返した場合は全量から切り出すフォールバックを持つが、
     本は 80〜280MB あり得るため上限を設ける: 200 のボディが 16MB 超なら全量保持
     せず、そのロードを失敗として表面化させる（iOS の OOM／Jetsam 回避）。
     温め経路（allowFullFallback=false）では 200 が返ったら理由を問わず打ち切る。
   - 温め経路では累計転送バイト上限（byteBudget）も設け、超えたら打ち切る。
   - Server-Timing ヘッダが読めた場合は dur 合計と hit を含むセグメント数を
     スナップショットへ小さく要約する（ヘッダが無くても壊れない）。
   - 計数: プローブを含む全 fetch を requests / bytes に数える（サーバーが実際に
     受けた要求と一致する）。メモリ（全量／先頭キャッシュ）から切り出した分は数えない。
   - rangeChunkSize は 262144（256K）: round12 の A/B 実測（変換済み四騎士13巻、
     +300ms/往復）で、getDocument は 64K と同等、ページ取得フェーズの往復が
     減って 100 ページ目の描画が約0.5秒縮んだバランス点。 */

/* TeX 組版の本向け CMap / 標準フォント（reader.js の pdfjsFontParams と同じ指定。
   このモジュールも front/js/ 配下なので相対 URL の解決先は同一になる） */
function pdfjsFontParams() {
  return {
    cMapUrl: new URL("../vendor/pdfjs/cmaps/", import.meta.url).href,
    cMapPacked: true,
    standardFontDataUrl: new URL("../vendor/pdfjs/standard_fonts/", import.meta.url).href,
  };
}

const PROBE_SIZE = 65536;                    // プローブで先読みする先頭バイト数
const FULL_FALLBACK_MAX_BYTES = 16 * 1024 * 1024; // 200 フォールバックで全量保持してよい上限
const RANGE_CHUNK_SIZE = 262144;             // 256K（A/B 実測のバランス点）

/* HTTP エラー応答 → status / code を持つ例外（Worker の JSON エラー形式を読む） */
async function errorFromResponse(res) {
  let code = null;
  try {
    const data = await res.json();
    if (data && data.error && typeof data.error.code === "string") code = data.error.code;
  } catch (_) { /* JSON でない応答はステータスだけで識別する */ }
  if (res.status === 409 && !code) code = "VERSION_CHANGED";
  const e = new Error(code || ("HTTP " + res.status));
  e.status = res.status;
  e.code = code;
  return e;
}

function upstreamError(message) {
  const e = new Error(message);
  e.code = "UPSTREAM_ERROR";
  return e;
}

class RangeFetcher {
  constructor(src, opts = {}) {
    this.url = src.url;
    this.headers = { ...(src.httpHeaders || {}) };
    this.requests = 0;
    this.bytes = 0;
    this.length = 0;
    this.head = null; // プローブで得た先頭バイト（[0, head.length) を保持）
    this.full = null; // サーバーが Range を無視した場合の全量バッファ（上限内のみ）
    this.transport = null;
    this.aborted = false;
    this.failure = null;
    this.allowFullFallback = opts.allowFullFallback !== false;
    this.byteBudget = Number.isFinite(opts.byteBudget) && opts.byteBudget > 0 ? opts.byteBudget : 0;
    this.serverTimingMs = 0;
    this.serverTimingCacheHits = 0;
    this.serverTimingSeen = false;
    this._controllers = new Set();
    this._ctrlByRes = new WeakMap(); // Response → その AbortController（ボディ読了まで保持する）
    this._fatalSubs = [];            // 開封後も有効な致命的失敗の購読者（handle.onFatal）
    this._onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;
    this.failurePromise = new Promise((_, reject) => { this._rejectFailure = reject; });
    this.failurePromise.catch(() => {}); // レースで負けた側の未処理拒否を防ぐ
  }

  _fail(err) {
    if (this.failure || this.aborted) return;
    this.failure = err;
    this._rejectFailure(err);
    // 開封後の失敗は handle.promise では伝わらないため、購読者へも即時通知する
    const subs = this._fatalSubs;
    this._fatalSubs = [];
    for (const cb of subs) { try { cb(err); } catch (_) {} }
  }

  /* 致命的失敗の購読（開封後も有効）。既に失敗済みなら非同期で即時呼ぶ。
     破棄（abort）は正常終了として扱い、通知しない。 */
  onFatal(cb) {
    if (this.failure) {
      const f = this.failure;
      queueMicrotask(() => { try { cb(f); } catch (_) {} });
      return;
    }
    if (!this.aborted) this._fatalSubs.push(cb);
  }

  _noteProgress() {
    if (this._onProgress) { try { this._onProgress(); } catch (_) {} }
  }

  /* 受信バイトを計数し、予算超過なら打ち切る（温め経路の累計上限） */
  _count(n) {
    this.bytes += n;
    if (this.byteBudget && this.bytes > this.byteBudget) {
      this._fail(new Error("byte budget exceeded"));
      this.abort();
    }
  }

  /* Server-Timing の要約（dur 合計と hit を含むセグメント数）。読めなくても壊れない */
  _noteServerTiming(res) {
    try {
      const h = res.headers && typeof res.headers.get === "function" ? res.headers.get("Server-Timing") : null;
      if (!h) return;
      this.serverTimingSeen = true;
      for (const seg of String(h).split(",")) {
        const m = /dur=([0-9.]+)/.exec(seg);
        if (m) this.serverTimingMs += Number(m[1]) || 0;
        if (/hit/i.test(seg)) this.serverTimingCacheHits += 1;
      }
    } catch (_) { /* 要約は観測専用。失敗しても取得は続ける */ }
  }

  async _fetch(rangeHeader) {
    const ctrl = new AbortController();
    this._controllers.add(ctrl);
    try {
      const headers = { ...this.headers };
      if (rangeHeader) headers.Range = rangeHeader;
      const res = await fetch(this.url, { headers, signal: ctrl.signal });
      this.requests += 1;
      this._noteServerTiming(res);
      // controller はボディを読み終えるまで生かす（ヘッダ到着時点で外すと、
      // 読み取り中の abort() が効かず破棄後も受信が続いてしまう）。呼び出し側は
      // ボディ消費後に必ず _release(res) すること。
      this._ctrlByRes.set(res, ctrl);
      return res;
    } catch (err) {
      this._controllers.delete(ctrl);
      throw err;
    }
  }

  /* ボディ消費完了後の controller 後片付け（多重呼び出しは無害） */
  _release(res) {
    const ctrl = this._ctrlByRes.get(res);
    if (ctrl) {
      this._ctrlByRes.delete(res);
      this._controllers.delete(ctrl);
    }
  }

  /* ボディをストリームで読みながら計数・進展通知する（チャンク完了単位だと
     低速回線で「無進展」と誤判定されるため、受信のたびに進展を伝える）。
     予算超過を検知したら読み取りを中断して例外にする。
     limitBytes を渡すと、全量フォールバック用に読み取りの途中で上限を守る
     （Content-Length が無い／偽られている応答を読み切ってから捨てる無駄を防ぐ）。 */
  async _readBody(res, limitBytes = 0) {
    if (!res.body || typeof res.body.getReader !== "function") {
      const buf = new Uint8Array(await res.arrayBuffer());
      this._count(buf.byteLength);
      if (this.failure) throw this.failure;
      this._noteProgress();
      return buf;
    }
    const reader = res.body.getReader();
    const parts = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength) {
        parts.push(value);
        total += value.byteLength;
        this._count(value.byteLength);
        this._noteProgress();
        if (this.failure) {
          try { reader.cancel().catch(() => {}); } catch (_) {}
          throw this.failure;
        }
        if (limitBytes && total > limitBytes) {
          try { reader.cancel().catch(() => {}); } catch (_) {}
          throw upstreamError("full body too large");
        }
      }
    }
    const buf = new Uint8Array(total);
    let off = 0;
    for (const p of parts) { buf.set(p, off); off += p.byteLength; }
    return buf;
  }

  /* 200 全量応答の受け入れ判定と読み取り。上限超・温め経路では例外にする。
     ボディを全量保持する場合は this.full / this.head / this.length を設定する。 */
  async _acceptFull(res) {
    try {
      if (!this.allowFullFallback) {
        try { if (res.body) res.body.cancel().catch(() => {}); } catch (_) {}
        throw upstreamError("range ignored by server (full fallback disabled)");
      }
      const declared = Number(res.headers.get("Content-Length") || 0) || 0;
      if (declared > FULL_FALLBACK_MAX_BYTES) {
        try { if (res.body) res.body.cancel().catch(() => {}); } catch (_) {}
        throw upstreamError("range ignored by server and body too large for full fallback");
      }
      const buf = await this._readBody(res, FULL_FALLBACK_MAX_BYTES);
      if (buf.byteLength > FULL_FALLBACK_MAX_BYTES) {
        throw upstreamError("range ignored by server and body too large for full fallback");
      }
      this.full = buf;
      this.head = buf;
      this.length = buf.byteLength;
      return buf;
    } finally {
      this._release(res);
    }
  }

  /* 全長を確定する。206+Content-Range が正道。200 は上限付き全量フォールバックへ。
     失敗（409 等）は例外として呼び出し側へ投げる（＝getDocument の失敗として表面化）。 */
  async probe() {
    const res = await this._fetch(`bytes=0-${PROBE_SIZE - 1}`);
    if (res.status === 206) {
      let buf;
      try { buf = await this._readBody(res); } finally { this._release(res); }
      this.head = buf;
      const cr = res.headers.get("Content-Range") || "";
      const m = /\/(\d+)\s*$/.exec(cr);
      if (m) { this.length = Number(m[1]); return this.length; }
      // 全長が読めない 206 は信用しない: 全量を取り直してフォールバックに入る
      return this._fetchFull();
    }
    if (res.status === 200) {
      await this._acceptFull(res);
      return this.length;
    }
    const err = await errorFromResponse(res);
    this._release(res);
    throw err;
  }

  async _fetchFull() {
    const res = await this._fetch(null);
    if (res.status === 200) {
      await this._acceptFull(res);
      return this.length;
    }
    if (res.status === 206) {
      // Range を付けていないのに 206 が返る異常系: 全体として読むが上限は守る
      let buf;
      try { buf = await this._readBody(res, FULL_FALLBACK_MAX_BYTES); } finally { this._release(res); }
      if (buf.byteLength > FULL_FALLBACK_MAX_BYTES) throw upstreamError("full body too large");
      this.full = buf;
      this.head = buf;
      this.length = buf.byteLength;
      return this.length;
    }
    const err = await errorFromResponse(res);
    this._release(res);
    throw err;
  }

  /* PDFDataRangeTransport.requestDataRange の実体（begin/end はバイト範囲、end 排他） */
  request(begin, end) {
    if (this.aborted || this.failure) return;
    const b = Math.max(0, begin);
    const e = Math.min(end, this.length || end);
    if (e <= b) return;
    // 先頭キャッシュ／全量保持で範囲内が賄える場合は通信せず切り出す（計数もしない）
    const cached = this.full || (this.head && e <= this.head.length ? this.head : null);
    if (cached) {
      const chunk = cached.slice(b, e);
      queueMicrotask(() => {
        if (this.aborted || this.failure || !this.transport) return; // 破棄後の遅延到着ガード
        this.transport.onDataRange(b, chunk);
        this._noteProgress();
      });
      return;
    }
    (async () => {
      let res = null;
      try {
        res = await this._fetch(`bytes=${b}-${e - 1}`); // 半開区間 → HTTP Range 変換
        if (this.aborted || this.failure) return; // 破棄後の遅延到着ガード
        if (res.status === 206) {
          const buf = await this._readBody(res);
          if (this.aborted || this.failure) return;
          // 応答範囲の開始位置が要求とずれていたら信用しない（Worker 側でも検証されるが早期に落とす）
          const cr = res.headers.get("Content-Range") || "";
          const m = /^bytes (\d+)-/.exec(cr);
          if (m && Number(m[1]) !== b) throw upstreamError("range begin mismatch");
          this.transport.onDataRange(b, buf);
          this._noteProgress();
          return;
        }
        if (res.status === 200) {
          // 途中から Range を無視し始めた場合も、上限判定を通れば全量保持へ切り替える
          await this._acceptFull(res);
          if (this.aborted || this.failure) return;
          this.transport.onDataRange(b, this.full.slice(b, Math.min(e, this.full.byteLength)));
          this._noteProgress();
          return;
        }
        throw await errorFromResponse(res);
      } catch (err) {
        if (this.aborted || (err && err.name === "AbortError")) return;
        this._fail(err);
      } finally {
        if (res) this._release(res);
      }
    })();
  }

  abort() {
    this.aborted = true;
    for (const c of this._controllers) { try { c.abort(); } catch (_) {} }
    this._controllers.clear();
  }

  snapshot() {
    const snap = { range_doc_requests: this.requests, range_doc_bytes: this.bytes };
    if (this.serverTimingSeen) {
      snap.srv_file_timing_ms = Math.round(this.serverTimingMs);
      snap.srv_file_cache_hits = this.serverTimingCacheHits;
    }
    return snap;
  }
}

/* PDFDataRangeTransport のサブクラスを pdfjsLib から作る（モジュール解決を呼び出し側の
   loadPdfjs に一本化するため、クラスは lib を受け取ってから定義する） */
function makeTransportClass(pdfjsLib) {
  return class BookshelfRangeTransport extends pdfjsLib.PDFDataRangeTransport {
    constructor(length, initialData, fetcher) {
      super(length, initialData || null);
      this._fetcher = fetcher;
    }
    requestDataRange(begin, end) {
      this._fetcher.request(begin, end);
    }
    abort() {
      this._fetcher.abort();
    }
  };
}

/* 専用トランスポートで文書取得を開始する。
   opts: { onProgress, allowFullFallback = true, byteBudget = 0（無制限） }
   戻り値 handle:
   - task: PDFDocumentLoadingTask（従来どおり R.pdfTask に入れてよい）
   - promise: task.promise とトランスポート失敗のレース（失敗時は task を破棄して投げる）
   - snapshot(): { range_doc_requests, range_doc_bytes, srv_file_*? } の現在値
   - destroy(): 取得を中断し task を破棄する（温めの破棄・開き直し用）
   プローブ自体の失敗（409 等）はこの関数の例外として投げる。 */
export async function startRangeDocument(pdfjsLib, src, opts = {}) {
  const fetcher = new RangeFetcher(src, opts);
  const length = await fetcher.probe();
  const TransportClass = makeTransportClass(pdfjsLib);
  // プローブで得た先頭バイトを initialData として渡す（専用往復を無駄にしない）。
  // ワーカーへの転送量を抑えるため上限はプローブサイズ分まで
  const initialData = fetcher.head && fetcher.head.length
    ? fetcher.head.subarray(0, PROBE_SIZE)
    : null;
  const transport = new TransportClass(length, initialData, fetcher);
  fetcher.transport = transport;
  const task = pdfjsLib.getDocument({
    range: transport,
    disableStream: true,      // Range 専用（Phase 0 結論）
    disableAutoFetch: true,   // Range 専用（Phase 0 結論）
    rangeChunkSize: RANGE_CHUNK_SIZE,
    ...pdfjsFontParams(),
  });
  if (typeof opts.onProgress === "function") task.onProgress = () => opts.onProgress();
  let destroyed = false;
  const handle = {
    task,
    transport,
    fetcher,
    snapshot: () => fetcher.snapshot(),
    promise: (async () => {
      try {
        return await Promise.race([task.promise, fetcher.failurePromise]);
      } catch (err) {
        // トランスポート失敗が勝った場合は待ち続ける task を片付けてから投げる
        if (fetcher.failure && err === fetcher.failure) handle.destroy();
        throw err;
      }
    })(),
    destroy() {
      if (destroyed) return;
      destroyed = true;
      fetcher.abort();
      try {
        const p = task.destroy();
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch (_) { /* 破棄の失敗は開封フローに影響させない */ }
    },
    /* 温めハンドルの採用（ラウンド15）: 温め専用ガード（転送量の累計上限と
       全量フォールバック禁止）を解除して通常閲覧へ移す状態遷移。
       既に失敗・破棄済みの fetcher は復活できないため false を返し、呼び出し側は
       ハンドルを破棄して通常経路で開き直すこと。成功時は同期的に解除する
       （間に await を挟むと、その間の要求が旧ガードで落ちる）。 */
    adopt() {
      if (destroyed || fetcher.failure || fetcher.aborted) return false;
      fetcher.byteBudget = 0;
      fetcher.allowFullFallback = true;
      return true;
    },
    /* 開封後も有効な致命的失敗の購読（handle.promise は解決後の失敗を伝えない） */
    onFatal(cb) { fetcher.onFatal(cb); },
  };
  handle.promise.catch(() => {}); // 呼び出し側が待たない経路（温め等）での未処理拒否を防ぐ
  return handle;
}
