/* ページ変換ユーティリティ — 設計改訂 第1部 §1.3 / 第3部 §3.2 が正本。
   保存はすべて物理ページ。論理ページ・ラベル・進捗率は (start_page, hidden_pages) から都度導出する。
   添字はすべて 1 始まり。 */

export function buildVisible(totalPages, hiddenPages) {
  const hidden = new Set(hiddenPages || []);
  const v = [];
  for (let p = 1; p <= totalPages; p++) if (!hidden.has(p)) v.push(p);
  return v;
}

/* 有効な開始ページの解決（§6.4: 次の表示ページ → 無ければ直前。表示列が空なら隠し指定を無効扱い） */
export function resolveStart(book, V) {
  if (!V.length) return null;
  let s = book.start_page ?? null;
  if (s == null) return V[0];
  if (V.includes(s)) return s;
  const after = V.find((p) => p > s);
  if (after != null) return after;
  const before = [...V].reverse().find((p) => p < s);
  return before ?? V[0];
}

/* 現在地が隠しページだった場合の寄せ先（§1.6: 直後の表示ページ、無ければ直前） */
export function resolveDisplayPage(phys, V) {
  if (!V.length) return phys;
  if (V.includes(phys)) return phys;
  const after = V.find((p) => p > phys);
  if (after != null) return after;
  return V[V.length - 1];
}

export function posInV(phys, V) {
  const i = V.indexOf(phys);
  return i < 0 ? null : i + 1; // 1始まり
}

/* 論理ページ L(p)。S より前は 0 以下になる（ラベル表示に回す） */
export function logicalOf(phys, V, S) {
  const pos = posInV(phys, V);
  const spos = posInV(S, V);
  if (pos == null || spos == null) return null;
  return pos - spos + 1;
}

/* 表示ラベル: 表紙 / 前付 n / 論理ページ数値（§3.2: 「扉」の自動判定はしない） */
export function labelOf(book, phys, V, S) {
  if (book.cover_page != null && phys === book.cover_page) return "表紙";
  const l = logicalOf(phys, V, S);
  if (l == null) return String(phys);
  if (l <= 0) {
    // 前付 n = S より前の表示ページの通し番号（表紙ページを除いて数える）
    const pre = V.filter((p) => logicalOf(p, V, S) <= 0 && p !== book.cover_page);
    return "前付 " + (pre.indexOf(phys) + 1);
  }
  return String(l);
}

/* ページ表示文字列: 論理ページ＋page_label（例 "p.118" / "表紙" / "前付 2"） */
export function pageDisplay(book, phys, V, S) {
  const l = logicalOf(phys, V, S);
  const label = labelOf(book, phys, V, S);
  if (l != null && l > 0) return { text: "p." + l, label };
  return { text: label, label };
}

/* 進捗率（§1.4 + §3.1: through_page 基準。分母は S 以降の表示ページ数） */
export function percentOf(book, throughPhys, V, S) {
  const spos = posInV(S, V);
  if (spos == null || !V.length) return 0;
  const denom = V.length - spos + 1;
  const disp = resolveDisplayPage(throughPhys, V);
  const l = logicalOf(disp, V, S);
  const num = Math.max(0, l ?? 0);
  return denom > 0 ? Math.min(1, num / denom) : 0;
}

/* 論理ページの分母（総数）: S 以降の表示ページ数。分子・分母とも論理ページで
   揃えるのが読書 UI の規約（ラウンド11 U-6。物理総数を分母にすると最終ページが
   `20 / 22` のように止まって見える） */
export function logicalDenominator(V, S) {
  const spos = posInV(S, V);
  return spos == null ? 0 : V.length - spos + 1;
}

/* ---------- 進捗表記の単一フォーマッタ（ラウンド11 U-6） ----------
   読書 UI の全画面（リーダーのバッジ／本棚セル／履歴／しおり／メニュー）は
   必ずこの関数経由で位置文字列を作る。規約:
   - 分子・分母とも論理ページ（例 `p.2 / 20`、見開きは `p.2–3 / 20`）
   - 表紙・前付はその旨を表示し、`p.0` や負数は出さない
   - 物理ページはここでは出さない（範囲書き出し等の橋渡し表記に限定する）
   opts.through に見開きの終端（物理ページ）を渡すと範囲表記になる。
   戻り値: { main, denom, text, short, kind }
     main: 分子側（"p.2" / "p.2–3" / "表紙" / "前付 1"）
     denom: 論理総数（数値）。text: "p.2 / 20" 形式の完全表記
     short: 分母なし（"p.2" 等）。kind: "page" | "cover" | "preface" | "unknown" */
export function formatReadingPosition(book, phys, V, S, opts = {}) {
  const denom = logicalDenominator(V, S);
  const disp = resolveDisplayPage(phys, V);
  const l = logicalOf(disp, V, S);
  if (book.cover_page != null && disp === book.cover_page) {
    return { main: "表紙", denom, text: "表紙", short: "表紙", kind: "cover" };
  }
  if (l == null) {
    const t = String(disp);
    return { main: t, denom, text: t, short: t, kind: "unknown" };
  }
  if (l <= 0) {
    const label = labelOf(book, disp, V, S);
    return { main: label, denom, text: label, short: label, kind: "preface" };
  }
  let main = "p." + l;
  if (opts.through != null) {
    const l2 = logicalOf(resolveDisplayPage(opts.through, V), V, S);
    if (l2 != null && l2 > l) main = `p.${l}–${l2}`;
  }
  return { main, denom, text: denom > 0 ? `${main} / ${denom}` : main, short: main, kind: "page" };
}

/* 論理ページ → 物理ページ（ページ番号入力・ジャンプ用）。
   受け付けるのは 1 以上の整数のみ（小数・0・負数は null） */
export function physFromLogical(l, V, S) {
  if (!Number.isInteger(l) || l < 1) return null;
  const spos = posInV(S, V);
  if (spos == null) return null;
  const idx = spos + l - 2; // 0始まり index
  if (idx < 0 || idx >= V.length) return null;
  return V[idx];
}

/* スライダー座標（§3.2: 表示ページ列全体。(pos-1)/(|V|-1)、|V|=1 は 0） */
export function sliderRatio(phys, V) {
  if (V.length <= 1) return 0;
  const pos = posInV(resolveDisplayPage(phys, V), V);
  return pos == null ? 0 : (pos - 1) / (V.length - 1);
}

/* ---------- Slot 抽象（design-v3 §6：内部ナビは buildSlots の返す Slot 列経由） ----------
   Slot = { pages: [物理ページ…（昇順）], page: 若い方の物理ページ, through: 最大の物理ページ }。
   保存・再開は page / through の対で行う（§6-6）。RTL でも物理ページは反転しない（反転は表示座標だけ）。
   mode: 'single' | 'spread'。spread の規則:
   - coverStandalone=true のとき先頭の表示ページ（表紙想定）は単独 Slot。
   - shift（ペアずれ補正 0|1）ぶん、ペア開始位置をずらす（ずらした分は単独 Slot になる）。
   - 横長ページ（aspect = 幅/高さ が wideThreshold 以上）は単独 Slot とし、そこでペア組みを組み直す。
   - aspect が未知のページは通常ページとして扱う（遅延評価。判明後に Slot が変わり得るため、
     現在位置は常に物理ページで維持し、Slot は都度引き直す）。 */
export function buildSlots(V, opts = {}) {
  const mode = opts.mode || "single";
  const coverStandalone = opts.coverStandalone !== false;
  const shift = opts.shift === 1 ? 1 : 0;
  const aspects = opts.aspects || null; // Map<phys, aspect> | null
  const wideThreshold = opts.wideThreshold ?? 1.15;
  const isWide = (p) => {
    const a = aspects && typeof aspects.get === "function" ? aspects.get(p) : null;
    return a != null && a >= wideThreshold;
  };
  const mk = (arr) => ({ pages: arr, page: Math.min(...arr), through: Math.max(...arr) });
  if (!V.length) return [];
  if (mode !== "spread") return V.map((p) => mk([p]));
  const slots = [];
  let i = 0;
  if (coverStandalone && V.length > 1) { slots.push(mk([V[0]])); i = 1; }
  if (shift === 1 && i < V.length) { slots.push(mk([V[i]])); i += 1; }
  while (i < V.length) {
    const p = V[i];
    if (isWide(p)) { slots.push(mk([p])); i += 1; continue; }
    const q = V[i + 1];
    if (q != null && !isWide(q)) { slots.push(mk([p, q])); i += 2; }
    else { slots.push(mk([p])); i += 1; }
  }
  return slots;
}

/* 物理ページを含む Slot の index（無ければ、そのページの寄せ先を含む Slot） */
export function slotIndexOf(slots, phys, V) {
  const target = V && V.length ? resolveDisplayPage(phys, V) : phys;
  const idx = slots.findIndex((s) => s.pages.includes(target));
  return idx >= 0 ? idx : (slots.length ? slots.length - 1 : -1);
}

/* 本の表示コンテキストをまとめて作る */
export function bookContext(book) {
  let V = buildVisible(book.total_pages || 0, book.hidden_pages);
  if (!V.length && book.total_pages) V = buildVisible(book.total_pages, []); // §6.4: 全隠しは表示解決で無効
  const S = resolveStart(book, V);
  return { V, S };
}

/* 書名の表示形: シリーズ名＋巻数（2桁ゼロ埋め）を優先し、巻数を落とさない。
   拡張子 .pdf は表示から除く */
export function displayTitle(book) {
  book = { ...book, title: String(book.title || "").replace(/\.pdf$/i, "") };
  if (book.series_name && book.volume_no != null) {
    const vol = String(book.volume_no).padStart(2, "0");
    const rest = book.title.startsWith(book.series_name)
      ? book.title.slice(book.series_name.length).replace(/^[\s　]+/, "")
      : book.title;
    const restNoVol = rest.replace(new RegExp("^" + vol + "[\\s　]*"), "");
    return `${book.series_name}${vol} ${restNoVol}`.trim();
  }
  return book.title;
}

export function relativeTime(tsSec) {
  if (!tsSec) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - tsSec);
  if (diff < 60) return "たった今";
  if (diff < 3600) return Math.floor(diff / 60) + "分前";
  if (diff < 86400) return Math.floor(diff / 3600) + "時間前";
  if (diff < 86400 * 2) return "昨日";
  return Math.floor(diff / 86400) + "日前";
}
