/* 書き出し共通モジュール（ラウンド11 B-2 / B-3）。
   リーダーの範囲書き出しと本単位の圧縮共有で使う画像 PDF アセンブラをここに一本化する。

   入力契約（全経路共通）: pages = [{ data, pxW, pxH, ptW, ptH }]
     - data: JPEG のバイト列（Uint8Array）。空・欠落は明示的失敗。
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

/* ---- B-3 安全策（上限） ----
   圧縮共有は全ページの JPEG をメモリに保持してから組み立てる方式のため、
   大規模本では保持量そのものがピークメモリを決める。方式変更（逐次出力）の
   採否は Phase 2 の実測後とし、ここでは保持量に天井を設ける。
   根拠:
     - ページ数 250: 監査対象の最大級（195ページ級）を完走できる余裕を持たせつつ、
       無制限の逐次処理を防ぐ。範囲書き出し側の既存上限（100ページ）とは別に、
       本単位共有専用の上限として置く。
     - JPEG 累積 64 MiB: 幅1000px級・品質0.7の JPEG は概ね 0.15〜0.35 MiB/頁で、
       195頁級でも通常はこの範囲に収まる。一方、保持する JPEG 群と組み立て後の
       Blob はほぼ同量が二重に存在するため、累積 64 MiB なら二重保持でも
       約 128 MiB 級に収まり、過去に事故になった 128 MiB 級の上限と同水準で止まる。
   上限到達時は途中結果を破棄し、呼び出し側が理由と代替導線
   （そのまま共有／範囲指定）を提示する。 */
export const COMPRESS_MAX_PAGES = 250;
export const COMPRESS_MAX_JPEG_BYTES = 64 * 1024 * 1024;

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

function validatePage(p, i) {
  const bad = (why) => {
    const e = new Error(`invalid export page ${i + 1}: ${why}`);
    e.code = "EXPORT_INVALID_PAGE";
    throw e;
  };
  if (!p || !(p.data instanceof Uint8Array) || p.data.length === 0) bad("data (JPEG bytes) is missing or empty");
  for (const k of ["pxW", "pxH", "ptW", "ptH"]) {
    if (!Number.isFinite(p[k]) || p[k] <= 0) bad(`${k} must be a positive finite number`);
  }
}

/* JPEG 群を画像 XObject として埋め込む最小 PDF アセンブラ（共通版）。
   MediaBox は pt 寸法、/Length はバイト数で数え、バイナリマーカー付きヘッダを使う
   （旧 app 側の作法に統一。旧 reader 側はマーカー無し・MediaBox=px だった）。 */
export function assembleImagePdf(pages) {
  if (!Array.isArray(pages) || pages.length === 0) {
    const e = new Error("no pages to assemble");
    e.code = "EXPORT_INVALID_PAGE";
    throw e;
  }
  pages.forEach(validatePage);
  const enc = new TextEncoder();
  const parts = [];
  const offsets = new Map();
  let length = 0;
  const pushStr = (s) => { const b = enc.encode(s); parts.push(b); length += b.length; };
  const pushBin = (u8) => { parts.push(u8); length += u8.length; };
  pushBin(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])); // "%PDF-1.4\n%" + binary marker
  const total = pages.length;
  const pageObj = (i) => 3 + i * 3, contentObj = (i) => 4 + i * 3, imageObj = (i) => 5 + i * 3;
  const obj = (id, body) => { offsets.set(id, length); pushStr(`${id} 0 obj\n`); body(); pushStr("\nendobj\n"); };
  obj(1, () => pushStr("<< /Type /Catalog /Pages 2 0 R >>"));
  obj(2, () => pushStr(`<< /Type /Pages /Kids [${pages.map((_, i) => `${pageObj(i)} 0 R`).join(" ")}] /Count ${total} >>`));
  pages.forEach((p, i) => {
    obj(pageObj(i), () => pushStr(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(p.ptW)} ${num(p.ptH)}] /Resources << /XObject << /Im0 ${imageObj(i)} 0 R >> >> /Contents ${contentObj(i)} 0 R >>`));
    const content = `q ${num(p.ptW)} 0 0 ${num(p.ptH)} 0 0 cm /Im0 Do Q\n`;
    obj(contentObj(i), () => { pushStr(`<< /Length ${enc.encode(content).length} >>\nstream\n`); pushStr(content); pushStr("endstream"); });
    obj(imageObj(i), () => {
      pushStr(`<< /Type /XObject /Subtype /Image /Width ${Math.round(p.pxW)} /Height ${Math.round(p.pxH)} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.data.length} >>\nstream\n`);
      pushBin(p.data);
      pushStr("\nendstream");
    });
  });
  const xrefAt = length;
  const count = 3 + total * 3; // 0番 + 全オブジェクト
  let xref = `xref\n0 ${count}\n0000000000 65535 f \n`;
  for (let id = 1; id < count; id++) xref += `${String(offsets.get(id)).padStart(10, "0")} 00000 n \n`;
  pushStr(xref);
  pushStr(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF`);
  return new Blob(parts, { type: "application/pdf" });
}
