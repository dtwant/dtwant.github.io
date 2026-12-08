/* 書き出し共通モジュール（ラウンド11 B-2 / B-3、2026-12-08 逐次出力化）。
   リーダーの範囲書き出しと本単位の圧縮共有で使う画像 PDF アセンブラをここに一本化する。
   組み立ては ImagePdfStreamWriter（逐次出力）が正本で、ページを1枚ずつ受けて
   Blob の部品として積み上げる。全ページの JPEG を Uint8Array で保持する方式は
   廃止した（経緯は下の B-3 コメント）。assembleImagePdf はその一括ラッパ。

   入力契約（全経路共通）: pages = [{ data, pxW, pxH, ptW, ptH }]
     - data: JPEG のバイト列（Uint8Array）または JPEG の Blob。空・欠落は明示的失敗。
     - pxW / pxH: 画像のピクセル寸法（XObject の /Width /Height にだけ使う）。
     - ptW / ptH: 原本ページのポイント寸法（回転込みの表示寸法）。
       MediaBox と描画行列はこちらを使う。px と pt を混用しない
       （旧 reader 側は MediaBox に px を入れており、密度の高い端末ほど
        ページ寸法が膨らむ不整合があった。round11 layer4 L-Q1 / M-S5）。

   エラー契約:
     - toBlob が null を返したら黙って進めず code="TOBLOB_NULL" で失敗させる。
     - 409 は code="VERSION_CHANGED" として識別できる形で伝播させる
       （呼び出し側は途中成果物を破棄し、版変更として案内する）。
     - キャンセルは AbortController の signal を全段で確認する
       （描画・エンコード・組み立て直前）。中断時は途中成果物を持ち帰らない。 */

/* ---- B-3 安全策（上限）／2026-12-08 改訂: 逐次出力化と実測に基づく再設定 ----
   当初（ラウンド11）の方式は全ページの JPEG をメモリに保持してから組み立てる
   方式で、上限は「保持量 = ピークメモリ」という前提で 250ページ／64 MiB とした。
   しかし 2026-12-08、Kaneko の実機で四騎士（77.9MB 表示の巻）の圧縮共有が
   64 MiB 上限に当たって中止され、Noteful へ渡せなかった。実物での切り分け:
     - 四騎士13巻（195頁・原本81.6MB）をアプリと同一手順（幅1000px／q0.7）で
       Chrome 実測すると累積 JPEG は 43.8MB で上限未満だった。つまり実機
       （iOS WebKit）の canvas JPEG エンコーダは同一画素でも Chrome の
       1.5倍級の大きさになり、Chrome 前提の見積り（0.15〜0.35MiB/頁）では
       実機の累積量を捉えられていなかった。
     - 倫理（256頁・原本188MB）は Chrome 実測でも累積 62.5MB と上限際際で、
       ページ数も旧上限 250 を超えていた（開始前に中止される側）。
   教訓: 合成フィクスチャ（195頁・出力34.4MB）と Chrome 実測だけでは、
   実在の本×実機エンコーダの累積量を代表できない。

   改訂後は逐次出力（ImagePdfStreamWriter）で、保持するのは「成果物 Blob の
   部品」と「処理中の1頁分」だけになり、累積量はピークメモリを決めない。
   上限の役割はメモリ保護から「暴走・異常値の安全弁」へ変わるため、実測に
   余裕を持たせて再設定する（範囲書き出し側の既存上限 100ページとは別枠）:
     - ページ数 1000: 蔵書の最大級は約590頁（微分積分学入門）。倫理の256頁が
       旧上限で弾かれた反省から、実在最大の約1.7倍を安全弁とする。
     - JPEG 累積 256 MiB: 実測最大（倫理 62.5MB・Chrome）を iOS エンコーダの
       割り増し（実績 ≥1.5倍）で見積もっても約125MB級に収まる見込みで、その
       約2倍を安全弁とする。これは成果物そのものの大きさの上限であり、
       逐次出力では処理中の保持量はこれに比例しない。
   上限到達時は途中結果を破棄し、呼び出し側が理由と代替導線
   （そのまま共有／範囲指定）を提示する（従来どおり）。 */
export const COMPRESS_MAX_PAGES = 1000;
export const COMPRESS_MAX_JPEG_BYTES = 256 * 1024 * 1024;

export function makeAbortError() {
  const e = new Error("aborted");
  e.name = "AbortError";
  return e;
}

export function throwIfAborted(signal) {
  if (signal && signal.aborted) throw makeAbortError();
}

export function isAbortError(e) {
  return !!e && (e.name === "AbortError");
}

export function makeVersionChangedError(cause) {
  const e = new Error("version changed");
  e.status = 409;
  e.code = "VERSION_CHANGED";
  if (cause) e.cause = cause;
  return e;
}

/* 409 の識別: 自前エラー（status/code）のほか、pdf.js が HTTP 失敗を包む
   UnexpectedResponseException（status プロパティを持つ）も版変更として拾う。 */
export function isVersionChangedError(e) {
  if (!e) return false;
  if (e.code === "VERSION_CHANGED" || e.status === 409) return true;
  if (e.name === "UnexpectedResponseException" && Number(e.status) === 409) return true;
  return false;
}

export class ExportLimitError extends Error {
  constructor(kind, detail = {}) {
    super(kind === "pages"
      ? `ページ数の上限（${COMPRESS_MAX_PAGES}ページ）に達しました`
      : `圧縮データ量の上限（${Math.round(COMPRESS_MAX_JPEG_BYTES / 1024 / 1024)} MB）に達しました`);
    this.name = "ExportLimitError";
    this.code = "EXPORT_LIMIT";
    this.kind = kind; // "pages" | "bytes"
    Object.assign(this, detail);
  }
}

export function isExportLimitError(e) {
  return !!e && e.code === "EXPORT_LIMIT";
}

/* 圧縮の上限チェック。pagesProcessed は処理済みページ数、
   jpegBytes は保持中 JPEG の累積バイト数。上限超過なら ExportLimitError を投げる。 */
export function checkCompressLimits({ pagesProcessed = 0, jpegBytes = 0 } = {}) {
  if (pagesProcessed > COMPRESS_MAX_PAGES) {
    throw new ExportLimitError("pages", { pagesProcessed, jpegBytes });
  }
  if (jpegBytes > COMPRESS_MAX_JPEG_BYTES) {
    throw new ExportLimitError("bytes", { pagesProcessed, jpegBytes });
  }
}

/* canvas.toBlob の結果を必ず検証する共通ラッパ。
   null（エンコード失敗・メモリ不足等）は黙って進めず明示的失敗にする（M-S3）。 */
export function canvasToBlobChecked(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    let settled = false;
    try {
      canvas.toBlob((blob) => {
        if (settled) return;
        settled = true;
        if (!blob) {
          const e = new Error("canvas toBlob returned null");
          e.code = "TOBLOB_NULL";
          reject(e);
          return;
        }
        resolve(blob);
      }, type, quality);
    } catch (err) {
      if (!settled) { settled = true; reject(err); }
    }
  });
}

export function isToBlobNullError(e) {
  return !!e && e.code === "TOBLOB_NULL";
}

function num(n) { return String(Math.round(n * 100) / 100); }

function pageDataLength(p) {
  if (!p) return 0;
  if (p.data instanceof Blob) return p.data.size;
  if (p.data instanceof Uint8Array) return p.data.length;
  return 0;
}

function validatePage(p, i) {
  const bad = (why) => {
    const e = new Error(`invalid export page ${i + 1}: ${why}`);
    e.code = "EXPORT_INVALID_PAGE";
    throw e;
  };
  if (!p || (!(p.data instanceof Uint8Array) && !(p.data instanceof Blob)) || pageDataLength(p) === 0) {
    bad("data (JPEG bytes) is missing or empty");
  }
  for (const k of ["pxW", "pxH", "ptW", "ptH"]) {
    if (!Number.isFinite(p[k]) || p[k] <= 0) bad(`${k} must be a positive finite number`);
  }
}

/* JPEG を画像 XObject として埋め込む最小 PDF アセンブラ（逐次出力版）。
   ページを1枚ずつ addPage で受け、その場で Blob の部品として積み上げるため、
   呼び出し側は全ページの JPEG を保持し続ける必要がない。JPEG が Blob の場合は
   部品としてそのまま参照し、バイト列への複製（arrayBuffer 化）もしない。
   /Pages オブジェクト（2番）は全ページの Kids を要するため finish 時に書く
   （PDF ではオブジェクトの出現順は任意で、xref が正しければよい）。
   MediaBox は pt 寸法、/Length はバイト数で数え、バイナリマーカー付きヘッダを使う
   （旧 app 側の作法に統一。旧 reader 側はマーカー無し・MediaBox=px だった）。 */
export class ImagePdfStreamWriter {
  constructor() {
    this._enc = new TextEncoder();
    this._parts = [];
    this._offsets = new Map();
    this._length = 0;
    this._count = 0;
    this._finished = false;
    this._pushBin(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])); // "%PDF-1.4\n%" + binary marker
    this._obj(1, () => this._pushStr("<< /Type /Catalog /Pages 2 0 R >>"));
  }

  get pageCount() { return this._count; }

  _pushStr(s) { const b = this._enc.encode(s); this._parts.push(b); this._length += b.length; }
  _pushBin(u8) { this._parts.push(u8); this._length += u8.length; }
  _obj(id, body) { this._offsets.set(id, this._length); this._pushStr(`${id} 0 obj\n`); body(); this._pushStr("\nendobj\n"); }

  addPage(p) {
    if (this._finished) {
      const e = new Error("writer already finished");
      e.code = "EXPORT_INVALID_PAGE";
      throw e;
    }
    validatePage(p, this._count);
    const i = this._count;
    const pageObj = 3 + i * 3, contentObj = 4 + i * 3, imageObj = 5 + i * 3;
    this._obj(pageObj, () => this._pushStr(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(p.ptW)} ${num(p.ptH)}] /Resources << /XObject << /Im0 ${imageObj} 0 R >> >> /Contents ${contentObj} 0 R >>`));
    const content = `q ${num(p.ptW)} 0 0 ${num(p.ptH)} 0 0 cm /Im0 Do Q\n`;
    this._obj(contentObj, () => { this._pushStr(`<< /Length ${this._enc.encode(content).length} >>\nstream\n`); this._pushStr(content); this._pushStr("endstream"); });
    this._obj(imageObj, () => {
      this._pushStr(`<< /Type /XObject /Subtype /Image /Width ${Math.round(p.pxW)} /Height ${Math.round(p.pxH)} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${pageDataLength(p)} >>\nstream\n`);
      if (p.data instanceof Blob) { this._parts.push(p.data); this._length += p.data.size; }
      else this._pushBin(p.data);
      this._pushStr("\nendstream");
    });
    this._count++;
  }

  finish() {
    if (this._finished || this._count === 0) {
      const e = new Error(this._finished ? "writer already finished" : "no pages to assemble");
      e.code = "EXPORT_INVALID_PAGE";
      throw e;
    }
    this._finished = true;
    const total = this._count;
    const pageObj = (i) => 3 + i * 3;
    this._obj(2, () => this._pushStr(`<< /Type /Pages /Kids [${Array.from({ length: total }, (_, i) => `${pageObj(i)} 0 R`).join(" ")}] /Count ${total} >>`));
    const xrefAt = this._length;
    const count = 3 + total * 3; // 0番 + 全オブジェクト
    let xref = `xref\n0 ${count}\n0000000000 65535 f \n`;
    for (let id = 1; id < count; id++) xref += `${String(this._offsets.get(id)).padStart(10, "0")} 00000 n \n`;
    this._pushStr(xref);
    this._pushStr(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF`);
    const blob = new Blob(this._parts, { type: "application/pdf" });
    this._parts = [];
    return blob;
  }
}

/* 一括版（範囲書き出し等の小規模経路用）。実体は逐次出力ライタ。 */
export function assembleImagePdf(pages) {
  if (!Array.isArray(pages) || pages.length === 0) {
    const e = new Error("no pages to assemble");
    e.code = "EXPORT_INVALID_PAGE";
    throw e;
  }
  const writer = new ImagePdfStreamWriter();
  pages.forEach((p) => writer.addPage(p));
  return writer.finish();
}
