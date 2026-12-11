/* 本文検索のコアロジック（ラウンド17 Phase 2、design-final.md §3／§7）。
   DOM・IndexedDB・fetch に触れない純粋関数のみを置く（node テスト対象）。
   - 正規化は現行 normText と同一規則（空白除去＋小文字化。Phase 0 で NFKC 不採用が確定）。
     ただしスニペットの位置ずれ（現行の既知バグ）を直すため、正規化文字列の
     各文字が原文の何文字目に対応するかの対応表（map）を必ず併せて作る。
   - sha256 の正準形は textlib.py の確定形: texts 配列を JSON.stringify した
     UTF-8 バイト列（Python json.dumps(ensure_ascii=False, separators=(",",":"))
     と一致することを実測で確認済み）。 */

export const TEXT_SPEC = "pymupdf-1.28/txt-v1";
/* §3.3 の端末側上限 */
export const TEXT_LIMITS = {
  gzipBytes: 4 * 1024 * 1024,
  plainBytes: 16 * 1024 * 1024,
  pages: 5000,
  pageChars: 100000,
};

/* 1文字ずつ正規化する（小文字化で文字数が変わる文字にも対応するため、
   Array.from でコードポイント単位に処理する）。
   戻り値: { norm, map } — map[i] は norm の i 文字目が由来する原文の
   コードポイント添字（原文もコードポイント単位で数える）。 */
export function normWithMap(text) {
  const chars = Array.from(String(text || ""));
  let norm = "";
  const map = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (/\s/.test(ch)) continue; // 空白は除去（現行 normText と同じく \s 全般）
    const low = ch.toLowerCase();
    for (const c of low) { norm += c; map.push(i); }
  }
  return { norm, map };
}

/* 検索語の正規化（対応表は不要） */
export function normQuery(q) {
  return normWithMap(q).norm;
}

/* ページ別テキスト → 正規化済みページ列。原文（raw）はスニペット用に保持する。
   戻り値: [{ raw, norm, map }]（添字は物理ページ - 1） */
export function buildNormPages(texts) {
  return (texts || []).map((t) => {
    const raw = String(t || "");
    const { norm, map } = normWithMap(raw);
    return { raw, norm, map };
  });
}

/* 全出現位置（開始位置を1つずつずらして数える。重なりも数える） */
export function countOccurrences(norm, q) {
  if (!q) return { count: 0, first: -1 };
  let count = 0, first = -1, pos = 0;
  for (;;) {
    const i = norm.indexOf(q, pos);
    if (i < 0) break;
    if (first < 0) first = i;
    count++;
    pos = i + 1;
  }
  return { count, first };
}

/* スニペット: そのページで最初の1か所を、語が中央に来るよう前後を取って作る。
   位置は対応表で原文へ戻してから切り出すため、正規化でずれない。
   戻り値: { pre, hit, post }（いずれも表示用に空白を畳み済み。
   pre の先頭・post の末尾に切断の "…" を含む） */
export function makeSnippet(page, firstNormPos, qLen, radius = 26) {
  const rawChars = Array.from(page.raw);
  const rawStart = page.map[firstNormPos];
  const rawEnd = page.map[firstNormPos + qLen - 1] + 1; // 終端は排他的
  const winStart = Math.max(0, rawStart - radius);
  const winEnd = Math.min(rawChars.length, rawEnd + radius);
  const collapse = (s) => s.replace(/\s+/g, " ").trim();
  const pre = (winStart > 0 ? "…" : "") + collapse(rawChars.slice(winStart, rawStart).join(""));
  const hit = collapse(rawChars.slice(rawStart, rawEnd).join(""));
  const post = collapse(rawChars.slice(rawEnd, winEnd).join("")) + (winEnd < rawChars.length ? "…" : "");
  return { pre: pre ? pre + (hit ? " " : "") : "", hit, post: post ? (hit ? " " : "") + post : "" };
}

/* 検索の実行。visiblePages は物理ページ番号の Set（隠しページは対象外）。
   戻り値: { hits: [{ page, count, snippet }], totalOccurrences }（ページ昇順） */
export function searchPages(normPages, q, visiblePages) {
  const hits = [];
  let total = 0;
  if (!q) return { hits, totalOccurrences: 0 };
  for (let p = 1; p <= normPages.length; p++) {
    if (visiblePages && !visiblePages.has(p)) continue;
    const page = normPages[p - 1];
    if (!page || !page.norm) continue;
    const { count, first } = countOccurrences(page.norm, q);
    if (count > 0) {
      hits.push({ page: p, count, snippet: makeSnippet(page, first, q.length) });
      total += count;
    }
  }
  return { hits, totalOccurrences: total };
}

/* 索引 JSON の形の検証（同期分）。版照合・ハッシュ照合は非同期側で行う。
   戻り値: null = 問題なし / 文字列 = 不合格の理由コード */
export function validateIndexShape(idx) {
  if (!idx || typeof idx !== "object") return "not_object";
  if (idx.v !== 1) return "bad_v";
  if (typeof idx.file_id !== "string" || !idx.file_id) return "bad_file_id";
  if (typeof idx.content_version !== "string" || !idx.content_version) return "bad_content_version";
  if (typeof idx.source_md5 !== "string" || !/^[0-9a-f]{32}$/.test(idx.source_md5)) return "bad_md5";
  if (idx.spec !== TEXT_SPEC) return "bad_spec";
  if (!Number.isInteger(idx.pages) || idx.pages < 1 || idx.pages > TEXT_LIMITS.pages) return "bad_pages";
  if (!Array.isArray(idx.texts) || idx.texts.length !== idx.pages) return "bad_texts";
  for (const t of idx.texts) {
    if (typeof t !== "string" || t.length > TEXT_LIMITS.pageChars) return "bad_page_text";
  }
  if (typeof idx.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(idx.sha256)) return "bad_sha256";
  if (!Number.isInteger(idx.pages_with_text) || idx.pages_with_text < 0 || idx.pages_with_text > idx.pages) return "bad_pages_with_text";
  if (!Number.isInteger(idx.pages_failed) || idx.pages_failed < 0 || idx.pages_failed > idx.pages) return "bad_pages_failed";
  return null;
}

/* texts 部の完全ハッシュ（正準形は JSON.stringify。そのまま Python 側と一致する） */
export async function sha256HexOfTexts(texts) {
  const bytes = new TextEncoder().encode(JSON.stringify(texts));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/* text_version の導出（Worker の deriveTextVersion と同一） */
export async function deriveTextVersion(contentVersion, sourceMd5, spec) {
  const src = `${contentVersion}|${sourceMd5}|${spec}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(src));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

/* 取得した索引の利用可否の全照合（§3.2）。expected = { fileId, contentVersion, totalPages, headerTextVersion? }
   戻り値: null = 使用可 / 理由コード */
export async function validateFetchedIndex(idx, expected) {
  const shape = validateIndexShape(idx);
  if (shape) return shape;
  if (idx.file_id !== expected.fileId) return "file_id_mismatch";
  if (idx.content_version !== expected.contentVersion) return "version_mismatch";
  if (idx.pages !== expected.totalPages) return "pages_mismatch";
  const sha = await sha256HexOfTexts(idx.texts);
  if (sha !== idx.sha256) return "sha_mismatch";
  const tv = await deriveTextVersion(idx.content_version, idx.source_md5, idx.spec);
  if (expected.headerTextVersion && tv !== expected.headerTextVersion) return "text_version_mismatch";
  return null;
}
