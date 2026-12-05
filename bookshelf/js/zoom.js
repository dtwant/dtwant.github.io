/* ズーム（拡大縮小）の純粋ロジック — ラウンド10 追記（ズーム機能）。
   設計の正本: round10/zoom-codex-out.txt（技術）と Neon モック bookshelf-zoom/（UI）。
   ここには DOM に触れない計算だけを置き、Node テスト（tests/zoom.mjs）で検証する。
   reader.js はこのモジュールを使って状態遷移・寸法計算を行う。

   用語: S = PDF の viewport 単位（scale:1 の寸法）から CSS px への倍率。
   表示 % は CSS 基準の実寸（S = 96/72 を 100%）に対する比。DPR は % に掛けない。 */

export const ACTUAL_SCALE = 96 / 72; // 実寸 100% の S
export const MIN_PCT = 25;
export const MAX_PCT = 300;
/* canvas 画素予算（Codex 指摘: 最大辺・面積を設け、黙って劣化させず安全な最大倍率で止める）。
   iOS Safari の canvas 上限（辺 4096 / 面積 約1677万画素）を安全側に見積もった値。 */
export const MAX_CANVAS_EDGE = 4096;
export const MAX_CANVAS_AREA = 12_000_000;

export function pctOfScale(S) { return (S / ACTUAL_SCALE) * 100; }
export function scaleOfPct(pct) { return (pct / 100) * ACTUAL_SCALE; }

/* −/＋ の可変刻み: 50%以下は5%、50〜200%は10%、200%以上は25%（Codex 第2部）。
   刻みの途中の倍率（例: 幅フィット 83%）からは、押した方向の次の刻みへ移る。 */
export function stepPcts() {
  const out = [];
  for (let p = MIN_PCT; p <= 50; p += 5) out.push(p);
  for (let p = 60; p <= 200; p += 10) out.push(p);
  for (let p = 225; p <= MAX_PCT; p += 25) out.push(p);
  return out;
}
const STEPS = stepPcts();
export function stepPct(pct, dir) {
  const eps = 0.6; // 浮動小数のブレで同じ刻みに留まらないための余裕
  if (dir > 0) {
    for (const s of STEPS) if (s > pct + eps) return s;
    return MAX_PCT;
  }
  for (let i = STEPS.length - 1; i >= 0; i--) if (STEPS[i] < pct - eps) return STEPS[i];
  return MIN_PCT;
}

/* フィット3種の S。region = トリミング後の有効領域（結合矩形）の寸法（PDF 単位）、
   vp = 使えるステージ領域（CSS px）。 */
export function fitScale(mode, region, vp) {
  if (mode === "fit-width") return vp.w / region.w;
  if (mode === "fit-page") return Math.min(vp.w / region.w, vp.h / region.h);
  if (mode === "actual") return ACTUAL_SCALE;
  return null;
}

/* 画素予算から決まる S の上限（D=1 でも辺・面積に収まる最大）。
   pages = [{ w, h }]（scale:1 のページ寸法）。全ページが収まる最小値を取る。 */
export function maxScaleForPages(pages) {
  let m = Infinity;
  for (const p of pages) {
    if (!p || !(p.w > 0) || !(p.h > 0)) continue;
    m = Math.min(m, MAX_CANVAS_EDGE / Math.max(p.w, p.h), Math.sqrt(MAX_CANVAS_AREA / (p.w * p.h)));
  }
  return Number.isFinite(m) ? m : ACTUAL_SCALE;
}

/* 出力密度 D: 描画 viewport は S × D。cap（端末 DPR 由来の上限）を出発点に、
   辺・面積の予算へ収まるよう下げる。予算内では CSS 拡大分を必ず描画倍率へ反映する。 */
export function outputDensity(S, base, cap) {
  let D = cap;
  const w = base.w * S, h = base.h * S;
  if (w > 0 && h > 0) {
    D = Math.min(D, MAX_CANVAS_EDGE / Math.max(w, h), Math.sqrt(MAX_CANVAS_AREA / (w * h)));
  }
  return Math.max(0.25, D);
}

/* 手動倍率のクランプ: 25%〜300% かつ画素予算の上限以内 */
export function clampManualScale(S, budgetMax) {
  const lo = scaleOfPct(MIN_PCT);
  const hi = Math.min(scaleOfPct(MAX_PCT), budgetMax || Infinity);
  return Math.min(Math.max(S, lo), Math.max(lo, hi));
}

/* パン位置（surface の左上 = ビューポート座標系での translation）のクランプ。
   vp = { x, y, w, h }、content = { w, h }（表示倍率適用後の CSS px）。
   内容がビューポートより小さい軸は中央寄せ、大きい軸は端がビューポート端を超えない範囲。 */
export function clampPan(vp, content, tx, ty) {
  const axis = (v0, vw, cw, t) => {
    if (cw <= vw) return v0 + (vw - cw) / 2;
    return Math.min(v0, Math.max(v0 + vw - cw, t));
  };
  return { x: axis(vp.x, vp.w, content.w, tx), y: axis(vp.y, vp.h, content.h, ty) };
}

/* ---------- 状態（本ごとの端末ローカル。本の「意図」を保存する） ----------
   state = { mode: null | "fit-width" | "fit-page" | "actual" | "manual", scale: number | null }
   mode が null の間は向き別の既定（横=ページ幅／縦=ページ全体）に従い、
   利用者が明示した時点で mode が固定される（Codex §3）。 */
export function zoomStorageKey(fileId) { return "bookshelf.zoom." + fileId; }

export function parseZoomPref(raw) {
  try {
    const v = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!v || typeof v !== "object") return { mode: null, scale: null };
    const mode = ["fit-width", "fit-page", "actual", "manual"].includes(v.mode) ? v.mode : null;
    const scale = mode === "manual" && Number.isFinite(v.scale) && v.scale > 0 ? v.scale : null;
    return { mode, scale };
  } catch (_) { return { mode: null, scale: null }; }
}
export function serializeZoomPref(state) {
  return JSON.stringify({ mode: state.mode || null, scale: state.mode === "manual" ? state.scale : null });
}

/* 実効モード: 未指定なら向きで決める */
export function effectiveMode(state, landscape) {
  if (state && state.mode) return state.mode;
  return landscape ? "fit-width" : "fit-page";
}

/* 状態遷移（純関数）。ctx = { pct: 現在の実効 % , budgetMax } */
export function zoomAfterFit(state, mode) {
  return { mode, scale: null };
}
export function zoomAfterPct(state, pct, budgetMax) {
  return { mode: "manual", scale: clampManualScale(scaleOfPct(pct), budgetMax) };
}
export function zoomAfterStep(state, dir, ctx) {
  const next = stepPct(ctx.pct, dir);
  return zoomAfterPct(state, next, ctx.budgetMax);
}

/* canvas キャッシュキー: 倍率と出力寸法を含め、別倍率の画像を誤用しない（Codex の罠）。
   plan = { S, D }、dims = { w, h }（描画 canvas の実画素数）、fracSig = トリミング範囲の署名。 */
export function zoomCacheKey(phys, plan, dims, trim, fracSig) {
  return `${phys}|z${plan.S.toFixed(4)}|d${plan.D.toFixed(3)}|${dims.w}x${dims.h}|${trim}|${fracSig}`;
}
export function fracSignature(frac) {
  if (!frac) return "N";
  return "F" + [frac.l, frac.t, frac.r, frac.b].map((v) => v.toFixed(3)).join(",");
}

/* フィット名の表示（バー併記・ピル・メニューで共用） */
export const FIT_LABELS = { "fit-width": "ページ幅", "fit-page": "ページ全体", "actual": "実寸" };
export const FIT_SHORT = { "fit-width": "幅", "fit-page": "全体", "actual": "実寸" };
