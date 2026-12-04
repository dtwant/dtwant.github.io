/* 開封失敗の端末内記録（観測専用。ユーザー画面には一切出さない）。
   本を開く処理が失敗した時に reader.js が例外の要約をここへ残し、
   相談送信時に直近の記録が技術情報として自動添付される（consult.js）。
   保存するのは例外名・メッセージ要約・HTTP ステータス・版・対象本だけで、
   本文や個人情報は含めない。 */
const KEY = "bookshelf.openFailures";
const MAX_RECORDS = 10;

function load() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(v) ? v : [];
  } catch (_) {
    return [];
  }
}

/* 失敗を1件記録する。戻り値は保存したレコード。 */
export function recordOpenFailure(rec) {
  const clean = {
    name: String((rec && rec.name) || "Error").slice(0, 80),
    message: String((rec && rec.message) || "").slice(0, 300),
    status: rec && Number.isInteger(rec.status) ? rec.status : null,
    code: rec && rec.code ? String(rec.code).slice(0, 60) : null,
    file_id: (rec && rec.file_id) || null,
    content_version: (rec && rec.content_version) || null,
    at: rec && rec.at ? rec.at : Date.now(),
  };
  try {
    const list = load();
    list.push(clean);
    while (list.length > MAX_RECORDS) list.shift();
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch (_) { /* 保存できなくても開封フローは止めない */ }
  // 互換: 従来の window.__bookshelfLastError（相談の last_error）も同じ内容で更新する
  try { window.__bookshelfLastError = { code: clean.code || clean.name, at: clean.at }; } catch (_) {}
  return clean;
}

export function listOpenFailures() {
  return load();
}

/* 直近の失敗記録。fileId を渡すとその本の記録を優先し、無ければ全体の直近を返す。 */
export function latestOpenFailure(fileId) {
  const list = load();
  if (fileId) {
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].file_id === fileId) return list[i];
    }
  }
  return list.length ? list[list.length - 1] : null;
}
