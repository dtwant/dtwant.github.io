/* 余白トリミング（表示レイヤのみ。Drive 原本には触れない） —
   スキャンPDFの白い余白を検出して、表示時にその範囲を切り取って大きく見せる。
   検出に失敗したら安全側（トリミングなし）に倒れるのが原則:
   - 内容が端まで届いている辺は切らない
   - 切り取り後の面積が小さすぎる／大きすぎる場合はトリミングしない
   検出は純関数 detectTrimFractions（ピクセル配列だけに依存。Node テスト可能）に分離し、
   canvas への適用は applyTrim で行う。 */

/* 強さごとのパラメータ。
   weak （弱）: 濃い内容だけを内容とみなし、余白を広めに残す（専門書の薄い文字・罫線を守る）。
   strong（強）: 薄い内容も拾い、余白を詰める（漫画のトーン・薄い線も内容として扱う）。 */
export const TRIM_PROFILES = {
  weak: { tolerance: 42, padRatio: 0.035 },
  strong: { tolerance: 22, padRatio: 0.015 },
};

/* imageData: { data: Uint8ClampedArray, width, height }（解析用に縮小した画像を想定）
   戻り値: { l, t, r, b }（各辺から切り取る割合 0..1）または null（トリミングしない） */
export function detectTrimFractions(imageData, strength = "weak") {
  const prof = TRIM_PROFILES[strength] || TRIM_PROFILES.weak;
  const { data, width: w, height: h } = imageData || {};
  if (!data || !w || !h || w < 24 || h < 24) return null;

  // 背景色 = 四隅パッチの平均（スキャンの紙色は均一でないため隅の平均を取る）。
  // ただし四隅同士が大きく食い違う場合は背景推定が信用できないため安全側（切らない）。
  const patch = Math.max(2, Math.floor(Math.min(w, h) / 16));
  const cornerMeans = [];
  for (const [ox, oy] of [[0, 0], [w - patch, 0], [0, h - patch], [w - patch, h - patch]]) {
    let r = 0, g = 0, b = 0, n = 0;
    for (let y = oy; y < oy + patch; y++) {
      for (let x = ox; x < ox + patch; x++) {
        const i = (y * w + x) * 4;
        r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
      }
    }
    if (!n) return null;
    cornerMeans.push([r / n, g / n, b / n]);
  }
  for (let c = 0; c < 3; c++) {
    const vals = cornerMeans.map((m) => m[c]);
    if (Math.max(...vals) - Math.min(...vals) > 36) return null; // 隅ごとに色が違う（絵・影・別色）→ 推定不能
  }
  const br = cornerMeans.reduce((a, m) => a + m[0], 0) / 4;
  const bg = cornerMeans.reduce((a, m) => a + m[1], 0) / 4;
  const bb = cornerMeans.reduce((a, m) => a + m[2], 0) / 4;
  // 紙が暗い（裏表紙・黒いページ等）場合はトリミングしない（背景前提が崩れるため安全側）
  if (br < 110 && bg < 110 && bb < 110) return null;

  const tol2 = prof.tolerance * prof.tolerance * 3;
  const isContent = (x, y) => {
    const i = (y * w + x) * 4;
    const dr = data[i] - br, dg = data[i + 1] - bg, db = data[i + 2] - bb;
    return dr * dr + dg * dg + db * db > tol2;
  };
  // 行・列の走査は全画素で行う（細い罫線・小さい文字・斜線を取りこぼさないため）。
  // 内容判定は「1点でも内容画素がある行／列」を基本とし、pad 以内の隙間はつないで扱う
  // （モルフォロジーの closing 相当）。これで、
  // - 斜線の先端（その行では1点しかない）も内容として守られる
  // - pad より遠くに孤立したノイズ点は内容に数えない（誤検出で切らなくなる方向にも倒れない）
  const rowCnt = new Array(h).fill(0);
  const colCnt = new Array(w).fill(0);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (isContent(x, y)) { rowCnt[y]++; colCnt[x]++; }
    }
  }
  const padX = Math.round(w * prof.padRatio), padY = Math.round(h * prof.padRatio);
  const bboxWithClosing = (counts, gap) => {
    const filled = counts.map((c) => c >= 1);
    let last = -1;
    for (let i = 0; i < filled.length; i++) {
      if (!filled[i]) continue;
      if (last >= 0 && i - last - 1 <= gap) for (let j = last + 1; j < i; j++) filled[j] = true;
      last = i;
    }
    let first = -1, lastT = -1;
    for (let i = 0; i < filled.length; i++) if (filled[i]) { if (first < 0) first = i; lastT = i; }
    return [first, lastT];
  };
  const [top, bottom] = bboxWithClosing(rowCnt, padY);
  const [left, right] = bboxWithClosing(colCnt, padX);
  if (top < 0 || left < 0) return null; // 内容が見つからない（白紙）→ 切らない

  // パディングを残して切り取り範囲を決める
  const cl = Math.max(0, left - padX), ct = Math.max(0, top - padY);
  const cr = Math.min(w - 1, right + padX), cb = Math.min(h - 1, bottom + padY);
  const frac = {
    l: cl / w, t: ct / h,
    r: 1 - (cr + 1) / w, b: 1 - (cb + 1) / h,
  };
  const keptW = 1 - frac.l - frac.r, keptH = 1 - frac.t - frac.b;
  // 安全弁: ほぼ切らない結果（余白が無い本）／切りすぎ（検出ミスの疑い）はトリミングしない
  if (frac.l + frac.t + frac.r + frac.b < 0.04) return null;
  if (keptW < 0.34 || keptH < 0.34 || keptW * keptH < 0.22) return null;
  // 一辺だけ極端に切る結果も検出ミスとして倒す
  if (frac.l > 0.5 || frac.r > 0.5 || frac.t > 0.5 || frac.b > 0.5) return null;
  return frac;
}

/* canvas（フルページ描画済み）からトリミング済み canvas を作る。
   検出は解析用に縮小した複製で行い、切り取りは元 canvas の解像度で適用する。
   失敗時は null（呼び出し側は元 canvas をそのまま使う）。 */
export function detectFrac(sourceCanvas, strength = "weak") {
  try {
    const w = sourceCanvas.width, h = sourceCanvas.height;
    if (!w || !h) return null;
    const AW = 220;
    const scale = Math.min(1, AW / w);
    const aw = Math.max(24, Math.round(w * scale)), ah = Math.max(24, Math.round(h * scale));
    const probe = document.createElement("canvas");
    probe.width = aw; probe.height = ah;
    const pctx = probe.getContext("2d", { willReadFrequently: true });
    pctx.drawImage(sourceCanvas, 0, 0, aw, ah);
    const img = pctx.getImageData(0, 0, aw, ah);
    return detectTrimFractions(img, strength);
  } catch (_) {
    return null;
  }
}

export function cropToFrac(sourceCanvas, frac) {
  try {
    if (!frac) return null;
    const w = sourceCanvas.width, h = sourceCanvas.height;
    if (!w || !h) return null;
    const sx = Math.round(frac.l * w), sy = Math.round(frac.t * h);
    const sw = Math.round(w * (1 - frac.l - frac.r)), sh = Math.round(h * (1 - frac.t - frac.b));
    if (sw < 40 || sh < 40) return null;
    const out = document.createElement("canvas");
    out.width = sw; out.height = sh;
    out.getContext("2d").drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
    return out;
  } catch (_) {
    return null;
  }
}

export function applyTrim(sourceCanvas, strength = "weak") {
  const frac = detectFrac(sourceCanvas, strength);
  return frac ? cropToFrac(sourceCanvas, frac) : null;
}
