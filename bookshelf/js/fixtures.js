/* フィクスチャ — API が無い環境で画面単体確認するためのモックデータ＋モック API。
   本番 API（round3/app/ の Worker）が応答する環境では使われない（api.js が自動判定）。
   形は round2/api-spec.md の契約に合わせる。表紙は実画像でなく CSS 装丁カバーで描く前提のため、
   本データに cover_hue（装丁の色相）を持たせている（API 側の本データには無い表示専用属性）。
   リーダーの PDF 本体は fixtures/sample.pdf（30ページ）を全書共通で使う。 */
(function () {
  "use strict";
  const now = Math.floor(Date.now() / 1000);

  const READERS = [
    { reader_id: "kaneko", display_name: "Kaneko", badge_color: "#d9b26a" },
    { reader_id: "partner", display_name: "🍑", badge_color: "#7fb3c8" },
  ];

  const FOLDERS = [
    { folder_id: "fld-kosen", name: "高専", book_count: 3 },
    { folder_id: "fld-kando", name: "数学のかんどころ", book_count: 5 },
    { folder_id: "fld-manga", name: "漫画", book_count: 2 },
    // 追記13 検証用: 直下0冊・サブフォルダ内にのみ本があるフォルダ（本番の 02_漫画 と同じ構造）
    { folder_id: "fld-bunko", name: "文庫", book_count: 4 },
    { folder_id: "fld-bunko-a", name: "文庫A", parent_id: "fld-bunko", book_count: 2 },
    { folder_id: "fld-bunko-b", name: "文庫B", parent_id: "fld-bunko", book_count: 2 },
    // 追記13 検証用: 直下の本とサブフォルダの本が混在するフォルダ
    { folder_id: "fld-mixed", name: "混在棚", book_count: 3 },
    { folder_id: "fld-mixed-sub", name: "混在棚サブ", parent_id: "fld-mixed", book_count: 2 },
    // 追記13 検証用: 本が1冊も無いフォルダ
    { folder_id: "fld-empty", name: "空の棚", book_count: 0 },
  ];

  // direction: "rtl" = 右開き（漫画）, "ltr" = 左開き
  const BOOKS = [
    { file_id: "bk-kando04", created_at: now - 86400 * 8, folder_id: "fld-kando", title: "数学のかんどころ04 大学数学の基礎", series_name: "数学のかんどころ", volume_no: 4, file_size: 11816, total_pages: 30, cover_aspect: 0.707, cover_page: 1, start_page: 5, hidden_pages: [], direction: "ltr", cover_hue: 222, publisher: "共立出版", text_status: "ready" },
    { file_id: "bk-kando02", created_at: now - 86400 * 3, folder_id: "fld-kando", title: "数学のかんどころ02 理系のための行列・行列式", series_name: "数学のかんどころ", volume_no: 2, file_size: 11816, total_pages: 30, cover_aspect: 0.707, cover_page: 1, start_page: 5, hidden_pages: [], direction: "ltr", cover_hue: 205, publisher: "共立出版", text_status: "empty" },
    { file_id: "bk-kando27", created_at: now - 86400 * 12, folder_id: "fld-kando", title: "数学のかんどころ27 コンパスと定規の幾何学", series_name: "数学のかんどころ", volume_no: 27, file_size: 11816, total_pages: 30, cover_aspect: 0.707, cover_page: 1, start_page: 5, hidden_pages: [], direction: "ltr", cover_hue: 160, publisher: "共立出版" },
    { file_id: "bk-kando37", created_at: now - 86400 * 5, folder_id: "fld-kando", title: "数学のかんどころ37 有理型関数", series_name: "数学のかんどころ", volume_no: 37, file_size: 11816, total_pages: 30, cover_aspect: 0.707, cover_page: 1, start_page: 5, hidden_pages: [], direction: "ltr", cover_hue: 262, publisher: "共立出版" },
    { file_id: "bk-kando38", created_at: now - 86400 * 1, folder_id: "fld-kando", title: "数学のかんどころ38 多変数の微積分", series_name: "数学のかんどころ", volume_no: 38, file_size: 11816, total_pages: null, cover_aspect: 0.707, cover_page: 1, start_page: null, hidden_pages: [], direction: "ltr", cover_hue: 18, publisher: "共立出版" },
    { file_id: "bk-biseki", created_at: now - 86400 * 2, folder_id: "fld-kosen", title: "新微分積分I問題集 改訂版", series_name: null, volume_no: null, file_size: 11816, total_pages: 30, cover_aspect: 0.794, cover_page: 1, start_page: 3, hidden_pages: [], direction: "ltr", cover_hue: 210, publisher: "大日本図書" },
    { file_id: "bk-ronri", created_at: now - 86400 * 4, folder_id: "fld-kosen", title: "論理回路入門", series_name: null, volume_no: null, file_size: 11816, total_pages: 30, cover_aspect: 0.794, cover_page: 1, start_page: 3, hidden_pages: [], direction: "ltr", cover_hue: 96, publisher: "", text_status: "pending" },
    { file_id: "bk-suuchi", created_at: now - 86400 * 6, folder_id: "fld-kosen", title: "数値計算", series_name: null, volume_no: null, file_size: 11816, total_pages: 30, cover_aspect: 0.794, cover_page: 1, start_page: 3, hidden_pages: [], direction: "ltr", cover_hue: 36, publisher: "", text_status: "failed" },
    { file_id: "bk-manga01", created_at: now - 86400 * 7, folder_id: "fld-manga", title: "サンプル漫画01 はじまりの巻", series_name: "サンプル漫画", volume_no: 1, file_size: 13720, total_pages: 24, pdf: "fixtures/manga.pdf", cover_aspect: 0.707, cover_page: 1, start_page: 3, hidden_pages: [], direction: "rtl", cover_hue: 348, publisher: "", text_status: "ready" },
    { file_id: "bk-manga02", created_at: now - 86400 * 1, folder_id: "fld-manga", title: "サンプル漫画02 つづきの巻", series_name: "サンプル漫画", volume_no: 2, file_size: 13720, total_pages: 24, pdf: "fixtures/manga.pdf", cover_aspect: 0.707, cover_page: 1, start_page: 3, hidden_pages: [], direction: "rtl", cover_hue: 318, publisher: "" },
    { file_id: "bk-bunko01", created_at: now - 86400 * 10, folder_id: "fld-bunko-a", title: "文庫シリーズ01 はじまり", series_name: "文庫シリーズ", volume_no: 1, file_size: 11816, total_pages: 30, cover_aspect: 0.707, cover_page: 1, start_page: 3, hidden_pages: [], direction: "ltr", cover_hue: 200, publisher: "" },
    { file_id: "bk-bunko02", created_at: now - 86400 * 9, folder_id: "fld-bunko-a", title: "文庫シリーズ02 ひろがり", series_name: "文庫シリーズ", volume_no: 2, file_size: 11816, total_pages: 30, cover_aspect: 0.707, cover_page: 1, start_page: 3, hidden_pages: [], direction: "ltr", cover_hue: 230, publisher: "" },
    { file_id: "bk-bunko03", created_at: now - 86400 * 2, folder_id: "fld-bunko-b", title: "文庫シリーズ03 たかまり", series_name: "文庫シリーズ", volume_no: 3, file_size: 11816, total_pages: 30, cover_aspect: 0.707, cover_page: 1, start_page: 3, hidden_pages: [], direction: "ltr", cover_hue: 260, publisher: "" },
    { file_id: "bk-bunko04", created_at: now - 86400 * 11, folder_id: "fld-bunko-b", title: "文庫シリーズ04 むすび", series_name: "文庫シリーズ", volume_no: 4, file_size: 11816, total_pages: 30, cover_aspect: 0.707, cover_page: 1, start_page: 3, hidden_pages: [], direction: "ltr", cover_hue: 290, publisher: "" },
    { file_id: "bk-mixed01", created_at: now - 86400 * 3, folder_id: "fld-mixed", title: "混在シリーズ01 ちょくか", series_name: "混在シリーズ", volume_no: 1, file_size: 11816, total_pages: 30, cover_aspect: 0.707, cover_page: 1, start_page: 3, hidden_pages: [], direction: "ltr", cover_hue: 120, publisher: "" },
    { file_id: "bk-mixed02", created_at: now - 86400 * 13, folder_id: "fld-mixed-sub", title: "混在シリーズ02 さぶいち", series_name: "混在シリーズ", volume_no: 2, file_size: 11816, total_pages: 30, cover_aspect: 0.707, cover_page: 1, start_page: 3, hidden_pages: [], direction: "ltr", cover_hue: 150, publisher: "" },
    { file_id: "bk-mixed03", created_at: now - 86400 * 1, folder_id: "fld-mixed-sub", title: "混在シリーズ03 さぶに", series_name: "混在シリーズ", volume_no: 3, file_size: 11816, total_pages: 30, cover_aspect: 0.707, cover_page: 1, start_page: 3, hidden_pages: [], direction: "ltr", cover_hue: 180, publisher: "" },
  ];

  // 読み手ごとの進捗（物理ページ保存）
  const PROGRESS = {
    kaneko: {
      // 02 と 04 は「最近読んだ順」が名前順と食い違うよう時刻を入れ替えてある（並び替え検証用）
      "bk-kando02": { page: 14, through_page: 14, prev_page: null, revision: 3, is_finished: false, finished_at: null, last_read_at: now - 3600 * 50, device_label: "iPad" },
      "bk-kando04": { page: 6, through_page: 6, prev_page: null, revision: 1, is_finished: false, finished_at: null, last_read_at: now - 3600 * 26, device_label: "この端末" },
      "bk-manga01": { page: 4, through_page: 5, prev_page: 12, revision: 5, is_finished: false, finished_at: null, last_read_at: now - 3600 * 5, device_label: "この端末" },
      "bk-biseki": { page: 30, through_page: 30, prev_page: null, revision: 8, is_finished: true, finished_at: now - 86400 * 3, last_read_at: now - 86400 * 3, device_label: "この端末" },
      // 追記13 検証用: サブフォルダ内の本への進捗（前面=最近読んだ本 の優先を子孫でも確認するため。
      // last_read_at は全体の最新（bk-manga01 の5時間前）より古くし、ヒーローレーン先頭を変えない）
      "bk-bunko03": { page: 10, through_page: 10, prev_page: null, revision: 1, is_finished: false, finished_at: null, last_read_at: now - 3600 * 30, device_label: "この端末" },
      "bk-mixed03": { page: 8, through_page: 8, prev_page: null, revision: 1, is_finished: false, finished_at: null, last_read_at: now - 3600 * 40, device_label: "この端末" },
    },
    partner: {
      "bk-kando02": { page: 20, through_page: 20, prev_page: null, revision: 2, is_finished: false, finished_at: null, last_read_at: now - 3600 * 10, device_label: "🍑の端末" },
      "bk-kando04": { page: 30, through_page: 30, prev_page: null, revision: 4, is_finished: true, finished_at: now - 86400, last_read_at: now - 86400, device_label: "🍑の端末" },
    },
  };

  const BOOKMARKS = {
    kaneko: { "bk-kando02": [{ bookmark_id: "bm-kaneko-bk-kando02-9", page: 9, chapter_title: "第2章 行列の基本", memo: null, created_at: now - 86400 * 2 }], "bk-manga01": [{ bookmark_id: "bm-kaneko-bk-manga01-12", page: 12, chapter_title: null, memo: null, created_at: now - 3600 * 6 }] },
    partner: {},
  };

  // 本文検索（ラウンド17 Phase 2）: 索引フィクスチャ。sha256 は生成時に正準形で計算済み。
  // bk-biseki は意図的に sha256 が壊れており、検証不合格→自動取り直し→失敗表示の検証用。
  const TEXT_INDEXES = {
 "bk-kando04": {
  "v": 1,
  "file_id": "bk-kando04",
  "content_version": "fixture-v1",
  "source_md5": "0123456789abcdef0123456789abcdef",
  "spec": "pymupdf-1.28/txt-v1",
  "generation": 1,
  "pages": 30,
  "pages_with_text": 30,
  "pages_failed": 0,
  "sha256": "3d0c2371d69722a3a3dbd611dc6ad835e6b8d0f80f412af444e6c3bbfee80af9",
  "texts": [
   "第1ページ 大学数学の基礎として行列の計算を練習する。",
   "第2ページ 大学数学の基礎として行列の計算を練習する。",
   "第3ページ 大学数学の基礎として行列の計算を練習する。",
   "第4ページ 大学数学の基礎として行列の計算を練習する。",
   "第1章 行列の基本 行列の加法と乗法について学ぶ。行列の積は順序に注意する。",
   "第6ページ 大学数学の基礎として行列の計算を練習する。",
   "第7ページ 大学数学の基礎として行列の計算を練習する。",
   "第8ページ 大学数学の基礎として行列の計算を練習する。",
   "第9ページ 大学数学の基礎として行列の計算を練習する。",
   "第10ページ 大学数学の基礎として行列の計算を練習する。",
   "第11ページ 大学数学の基礎として行列の計算を練習する。",
   "固有値と固有ベクトル 行列の対角化を考える。",
   "第13ページ 大学数学の基礎として行列の計算を練習する。",
   "第14ページ 大学数学の基礎として行列の計算を練習する。",
   "第15ページ 大学数学の基礎として行列の計算を練習する。",
   "第16ページ 大学数学の基礎として行列の計算を練習する。",
   "第17ページ 大学数学の基礎として行列の計算を練習する。",
   "固有値の求め方 固有方程式を解くと固有値が得られ、固有値から固有ベクトルが決まる。",
   "第19ページ 大学数学の基礎として行列の計算を練習する。",
   "第20ページ 大学数学の基礎として行列の計算を練習する。",
   "第21ページ 大学数学の基礎として行列の計算を練習する。",
   "第22ページ 大学数学の基礎として行列の計算を練習する。",
   "第23ページ 大学数学の基礎として行列の計算を練習する。",
   "第24ページ 大学数学の基礎として行列の計算を練習する。",
   "行列式の性質 行列式は行列の重要な不変量である。",
   "第26ページ 大学数学の基礎として行列の計算を練習する。",
   "第27ページ 大学数学の基礎として行列の計算を練習する。",
   "第28ページ 大学数学の基礎として行列の計算を練習する。",
   "第29ページ 大学数学の基礎として行列の計算を練習する。",
   "第30ページ 大学数学の基礎として行列の計算を練習する。"
  ]
 },
 "bk-manga01": {
  "v": 1,
  "file_id": "bk-manga01",
  "content_version": "fixture-v1",
  "source_md5": "fedcba9876543210fedcba9876543210",
  "spec": "pymupdf-1.28/txt-v1",
  "generation": 1,
  "pages": 24,
  "pages_with_text": 6,
  "pages_failed": 0,
  "sha256": "544a3f85fea125d44fc2bc932454360f24ecfc0d9bb9af7cb4a05e54daec9dec",
  "texts": [
   "",
   "",
   "冒険の始まりだ 行くぞ",
   "まって わたしも行く",
   "",
   "",
   "",
   "",
   "冒険はまだ始まったばかりだ 冒険の地図を広げる",
   "",
   "",
   "",
   "",
   "",
   "つよい敵が現れた",
   "",
   "",
   "",
   "",
   "仲間が増えた",
   "",
   "",
   "",
   "次の冒険へつづく"
  ]
 },
 "bk-kando27": {
  "v": 1,
  "file_id": "bk-kando27",
  "content_version": "fixture-v1",
  "source_md5": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "spec": "pymupdf-1.28/txt-v1",
  "generation": 1,
  "pages": 30,
  "pages_with_text": 30,
  "pages_failed": 0,
  "sha256": "0000000000000000000000000000000000000000000000000000000000000000",
  "texts": [
   "幾何学の問題 1 コンパスと定規で作図する。",
   "幾何学の問題 2 コンパスと定規で作図する。",
   "幾何学の問題 3 コンパスと定規で作図する。",
   "幾何学の問題 4 コンパスと定規で作図する。",
   "幾何学の問題 5 コンパスと定規で作図する。",
   "幾何学の問題 6 コンパスと定規で作図する。",
   "幾何学の問題 7 コンパスと定規で作図する。",
   "幾何学の問題 8 コンパスと定規で作図する。",
   "幾何学の問題 9 コンパスと定規で作図する。",
   "幾何学の問題 10 コンパスと定規で作図する。",
   "幾何学の問題 11 コンパスと定規で作図する。",
   "幾何学の問題 12 コンパスと定規で作図する。",
   "幾何学の問題 13 コンパスと定規で作図する。",
   "幾何学の問題 14 コンパスと定規で作図する。",
   "幾何学の問題 15 コンパスと定規で作図する。",
   "幾何学の問題 16 コンパスと定規で作図する。",
   "幾何学の問題 17 コンパスと定規で作図する。",
   "幾何学の問題 18 コンパスと定規で作図する。",
   "幾何学の問題 19 コンパスと定規で作図する。",
   "幾何学の問題 20 コンパスと定規で作図する。",
   "幾何学の問題 21 コンパスと定規で作図する。",
   "幾何学の問題 22 コンパスと定規で作図する。",
   "幾何学の問題 23 コンパスと定規で作図する。",
   "幾何学の問題 24 コンパスと定規で作図する。",
   "幾何学の問題 25 コンパスと定規で作図する。",
   "幾何学の問題 26 コンパスと定規で作図する。",
   "幾何学の問題 27 コンパスと定規で作図する。",
   "幾何学の問題 28 コンパスと定規で作図する。",
   "幾何学の問題 29 コンパスと定規で作図する。",
   "幾何学の問題 30 コンパスと定規で作図する。"
  ]
 }
};
  const TEXT_STATES = { "bk-kando02": "empty", "bk-ronri": "pending", "bk-suuchi": "failed" };

  const state = {
    reader_id: "kaneko",
    generation: 1,
    synced_at: now - 600,
    consultations: {}, // id -> record
    textFetches: {}, // file_id -> 索引取得の回数（検証用）
  };

  const bookById = (id) => BOOKS.find((b) => b.file_id === id) || null;

  function myProgress(readerId, book) {
    const p = (PROGRESS[readerId] || {})[book.file_id];
    if (!p) return null;
    return { page: p.page, through_page: p.through_page, prev_page: p.prev_page, revision: p.revision, is_finished: !!p.is_finished, last_read_at: p.last_read_at, device_label: p.device_label };
  }

  function shelfPayload() {
    const books = BOOKS.map((b) => ({ ...b, content_version: "fixture-v1", my_progress: myProgress(state.reader_id, b) }));
    // resume: 自分の全端末を通じた最新進捗1件
    let resume = null;
    for (const b of BOOKS) {
      const p = (PROGRESS[state.reader_id] || {})[b.file_id];
      if (p && (!resume || p.last_read_at > resume.last_read_at)) {
        resume = { file_id: b.file_id, title: b.title, page: p.page, device_label: p.device_label, last_read_at: p.last_read_at };
      }
    }
    const unseen = Object.values(state.consultations).filter((c) => c.reader_id === state.reader_id && c.status === "done" && !c.user_seen_at).length;
    return { folders: FOLDERS, books, resume, synced_at: state.synced_at, generation: state.generation, consultation_unseen_done: unseen };
  }

  function openPayload(book) {
    const mine = myProgress(state.reader_id, book);
    const otherId = state.reader_id === "kaneko" ? "partner" : "kaneko";
    const other = (PROGRESS[otherId] || {})[book.file_id];
    let partner = null;
    if (other) {
      if (other.is_finished) partner = { stage: "finished" };
      else if (!mine) partner = { stage: "reading" };
      else partner = { stage: "similar" };
    } else partner = { stage: "not_started" };
    return {
      content_version: "fixture-v1",
      total_pages: book.total_pages,
      file_size: 11816,
      book: { ...book, content_version: "fixture-v1" },
      my_progress: mine,
      my_bookmarks: (BOOKMARKS[state.reader_id] || {})[book.file_id] || [],
      resolved_settings: { direction: book.direction, start_page: book.start_page, hidden_pages: book.hidden_pages || [], cover_page: book.cover_page, spread_shift: book.spread_shift || 0 },
      notes: [],
      partner_progress: partner,
    };
  }

  function err(status, code, extra) {
    return { status, data: { error: { code, message: "fixture error" }, ...(extra || {}) } };
  }

  async function handle(method, path, body, headers) {
    const delay = (ms) => new Promise((r) => setTimeout(r, ms));
    await delay(30);
    const query = new URLSearchParams(path.includes("?") ? path.slice(path.indexOf("?") + 1) : "");
    path = path.split("?")[0];
    const seg = path.split("/").filter(Boolean); // ["api", ...]

    if (path === "/api/session" && method === "GET") {
      return { status: 200, data: { reader_id: state.reader_id, readers: READERS, expires_at: now + 3600 } };
    }
    if (path === "/api/session/switch-reader" && method === "POST") {
      const r = READERS.find((x) => x.reader_id === (body || {}).reader_id);
      if (!r) return err(400, "VALIDATION_ERROR");
      state.reader_id = r.reader_id;
      return { status: 200, data: { reader_id: state.reader_id, readers: READERS, expires_at: now + 3600 } };
    }
    if (path === "/api/shelf" && method === "GET") return { status: 200, data: shelfPayload() };
    if (path === "/api/sync" && method === "POST") {
      state.generation += 1; state.synced_at = Math.floor(Date.now() / 1000);
      return { status: 200, data: { added: 0, moved: 0, missing: 0, generation: state.generation, synced_at: state.synced_at } };
    }
    if (path === "/api/continue-reading" && method === "GET") {
      const items = [];
      for (const b of BOOKS) {
        const p = (PROGRESS[state.reader_id] || {})[b.file_id];
        if (p && !p.is_finished) items.push({ book: { ...b }, progress: myProgress(state.reader_id, b) });
      }
      items.sort((a, b2) => (b2.progress.last_read_at || 0) - (a.progress.last_read_at || 0));
      return { status: 200, data: { items } };
    }
    if (seg[1] === "books" && seg[3] === "text" && method === "GET") {
      const book = bookById(seg[2]);
      if (!book) return err(404, "NOT_FOUND");
      state.textFetches[book.file_id] = (state.textFetches[book.file_id] || 0) + 1;
      const st = TEXT_STATES[book.file_id];
      if (st === "empty") return { status: 200, data: { state: "empty", text_version: "fixture-text-empty" } };
      if (st === "pending") return { status: 404, data: { state: "pending", error: { code: "TEXT_NOT_READY", message: "fixture error" } } };
      if (st === "failed") return { status: 404, data: { state: "failed", error: { code: "TEXT_FAILED", message: "fixture error" } } };
      const idx = TEXT_INDEXES[book.file_id];
      if (!idx) return { status: 404, data: { state: "pending", error: { code: "TEXT_NOT_READY", message: "fixture error" } } };
      return { status: 200, data: idx };
    }
    if (seg[1] === "books" && seg[3] === "open" && method === "POST") {
      const book = bookById(seg[2]);
      if (!book) return err(404, "NOT_FOUND");
      const data = openPayload(book);
      // ラウンド12 Phase 1: 相関 ID が来た時だけ、Worker と同じ形の計時（固定の小さい値）を返す
      const corr = (headers || {})["X-Open-Corr"];
      if (typeof corr === "string" && /^[A-Za-z0-9-]{8,64}$/.test(corr)) {
        data.open_timing = { corr, srv_auth_d1_ms: 1, srv_drive_revalidate_ms: 1, srv_cache_hit: 0, srv_version_ms: 0, srv_payload_ms: 1, srv_history_ms: 0, srv_total_ms: 3 };
      }
      return { status: 200, data };
    }
    if (seg[1] === "books" && seg.length === 3 && method === "GET") {
      const book = bookById(seg[2]);
      if (!book) return err(404, "NOT_FOUND");
      return { status: 200, data: openPayload(book) };
    }
    if (seg[1] === "books" && seg[3] === "spread-shift" && method === "PUT") {
      const book = bookById(seg[2]);
      if (!book) return err(404, "NOT_FOUND");
      if ((body || {}).content_version !== "fixture-v1") return err(409, "VERSION_CHANGED");
      if (!((body || {}).spread_shift === 0 || (body || {}).spread_shift === 1)) return err(400, "VALIDATION_ERROR");
      book.spread_shift = body.spread_shift;
      return { status: 200, data: { spread_shift: book.spread_shift } };
    }
    if (seg[1] === "books" && seg[3] === "direction" && method === "PUT") {
      const book = bookById(seg[2]);
      if (!book) return err(404, "NOT_FOUND");
      if ((body || {}).content_version !== "fixture-v1") return err(409, "VERSION_CHANGED");
      if (!((body || {}).direction === "ltr" || (body || {}).direction === "rtl")) return err(400, "VALIDATION_ERROR");
      book.direction = body.direction;
      return { status: 200, data: { direction: book.direction } };
    }
    if (seg[1] === "books" && seg[3] === "total-pages" && method === "PUT") {
      const book = bookById(seg[2]);
      if (!book) return err(404, "NOT_FOUND");
      if ((body || {}).content_version !== "fixture-v1") return err(409, "VERSION_CHANGED");
      book.total_pages = body.total_pages;
      return { status: 200, data: { total_pages: book.total_pages } };
    }
    if (seg[1] === "progress" && method === "PUT") {
      const book = bookById(seg[2]);
      if (!book) return err(404, "NOT_FOUND");
      const expected = (headers || {})["X-Expected-Reader-Id"];
      if (!expected) return err(400, "VALIDATION_ERROR");
      if (expected !== state.reader_id) return err(409, "READER_MISMATCH");
      const store = (PROGRESS[state.reader_id] = PROGRESS[state.reader_id] || {});
      const cur = store[book.file_id] || { page: 0, through_page: 0, prev_page: null, revision: 0, is_finished: false, last_read_at: 0, device_label: "" };
      // 検証用フック: window.__mockConflictOnce = true で次の保存を競合にする（別端末が先に保存した再現）
      if (window.__mockConflictOnce) {
        window.__mockConflictOnce = false;
        const serverPage = Math.min((cur.page || 1) + 5, book.total_pages || 30);
        cur.page = serverPage; cur.through_page = serverPage; cur.revision += 1; cur.device_label = "iPad"; cur.last_read_at = Math.floor(Date.now() / 1000);
        store[book.file_id] = cur;
        return err(409, "REVISION_CONFLICT", { server: { page: cur.page, through_page: cur.through_page, logical_page: null, page_label: null, revision: cur.revision, device_label: cur.device_label, updated_at: cur.last_read_at } });
      }
      if ((body || {}).content_version !== "fixture-v1") return err(409, "VERSION_CHANGED");
      if ((body || {}).base_revision !== cur.revision) {
        return err(409, "REVISION_CONFLICT", { server: { page: cur.page, through_page: cur.through_page, logical_page: null, page_label: null, revision: cur.revision, device_label: cur.device_label, updated_at: cur.last_read_at } });
      }
      cur.page = body.page; cur.through_page = body.through_page;
      if (body.prev_page != null) cur.prev_page = body.prev_page;
      cur.revision += 1; cur.last_read_at = Math.floor(Date.now() / 1000); cur.device_label = body.device_label || cur.device_label;
      store[book.file_id] = cur;
      return { status: 200, data: { page: cur.page, logical_page: null, percent: null, revision: cur.revision } };
    }
    if (seg[1] === "progress" && seg[3] === "finish" && method === "POST") {
      const store = (PROGRESS[state.reader_id] = PROGRESS[state.reader_id] || {});
      const cur = store[seg[2]] || { page: 1, through_page: 1, prev_page: null, revision: 0, last_read_at: 0, device_label: "" };
      cur.is_finished = true; cur.finished_at = Math.floor(Date.now() / 1000); store[seg[2]] = cur;
      return { status: 200, data: { is_finished: true } };
    }
    if (seg[1] === "progress" && seg[3] === "unfinish" && method === "POST") {
      const store = (PROGRESS[state.reader_id] = PROGRESS[state.reader_id] || {});
      const cur = store[seg[2]]; if (cur) { cur.is_finished = false; cur.finished_at = null; }
      return { status: 200, data: { is_finished: false } };
    }
    if (seg[1] === "progress" && seg[3] === "restore-prev" && method === "POST") {
      const store = (PROGRESS[state.reader_id] = PROGRESS[state.reader_id] || {});
      const cur = store[seg[2]];
      if (!cur || cur.prev_page == null) return err(400, "VALIDATION_ERROR");
      const prev = cur.prev_page; cur.prev_page = cur.page; cur.page = prev; cur.through_page = body.through_page ?? prev; cur.revision += 1;
      return { status: 200, data: { page: cur.page, revision: cur.revision } };
    }
    if (path === "/api/history" && method === "GET") {
      const items = [];
      for (const b of BOOKS) {
        const p = (PROGRESS[state.reader_id] || {})[b.file_id];
        if (p) items.push({ file_id: b.file_id, title: b.title, page: p.page, last_read_at: p.last_read_at, device_label: p.device_label });
      }
      items.sort((a, b2) => b2.last_read_at - a.last_read_at);
      return { status: 200, data: { items } };
    }
    if (path === "/api/bookmarks" && method === "GET") {
      const items = [];
      for (const [fid, list] of Object.entries(BOOKMARKS[state.reader_id] || {})) {
        const b = bookById(fid);
        for (const bm of list) items.push({ bookmark_id: bm.bookmark_id, file_id: fid, title: b ? b.title : fid, page: bm.page, chapter_title: bm.chapter_title ?? null, memo: bm.memo ?? null, created_at: bm.created_at });
      }
      items.sort((a, b2) => b2.created_at - a.created_at);
      return { status: 200, data: { items } };
    }
    if (seg[1] === "books" && seg[3] === "bookmarks" && method === "PUT") {
      const book = bookById(seg[2]);
      if (!book) return err(404, "NOT_FOUND");
      const expected = (headers || {})["X-Expected-Reader-Id"];
      if (!expected) return err(400, "VALIDATION_ERROR");
      if (expected !== state.reader_id) return err(409, "READER_MISMATCH");
      if (!body || !Number.isInteger(body.page)) return err(400, "VALIDATION_ERROR");
      if (body.content_version !== "fixture-v1") return err(409, "VERSION_CHANGED");
      const store = (BOOKMARKS[state.reader_id] = BOOKMARKS[state.reader_id] || {});
      const list = (store[book.file_id] = store[book.file_id] || []);
      const existing = list.find((bm) => bm.page === body.page);
      const rec = existing || { bookmark_id: `bm-${state.reader_id}-${book.file_id}-${body.page}`, page: body.page, chapter_title: null, memo: null, created_at: Math.floor(Date.now() / 1000) };
      if (body.chapter_title !== undefined) rec.chapter_title = body.chapter_title;
      if (body.memo !== undefined) rec.memo = body.memo;
      if (!existing) list.push(rec);
      return { status: 200, data: { bookmark_id: rec.bookmark_id, file_id: book.file_id, page: rec.page, chapter_title: rec.chapter_title, memo: rec.memo, content_version: "fixture-v1", created_at: rec.created_at } };
    }
    if (seg[1] === "books" && seg[3] === "bookmarks" && method === "DELETE") {
      const book = bookById(seg[2]);
      if (!book) return err(404, "NOT_FOUND");
      const expected = (headers || {})["X-Expected-Reader-Id"];
      if (!expected) return err(400, "VALIDATION_ERROR");
      if (expected !== state.reader_id) return err(409, "READER_MISMATCH");
      const page = Number(query.get("page"));
      if (!Number.isInteger(page)) return err(400, "VALIDATION_ERROR");
      const store = (BOOKMARKS[state.reader_id] = BOOKMARKS[state.reader_id] || {});
      store[book.file_id] = (store[book.file_id] || []).filter((bm) => bm.page !== page);
      return { status: 200, data: { deleted: true, file_id: book.file_id, page } };
    }
    if (path === "/api/recommendations" && method === "GET") {
      // 実 API と同じ形: 相手が読了して自分が未読了の本＋相手の付箋つきの本
      const otherId = READERS.find((r) => r.reader_id !== state.reader_id)?.reader_id;
      const partner_finished = [];
      for (const b of BOOKS) {
        const op = (PROGRESS[otherId] || {})[b.file_id];
        const mp = (PROGRESS[state.reader_id] || {})[b.file_id];
        if (op && op.is_finished && !(mp && mp.is_finished)) {
          partner_finished.push({ book: { ...b, content_version: "fixture-v1", my_progress: myProgress(state.reader_id, b) }, partner_finished_at: op.updated_at || null });
        }
      }
      return { status: 200, data: { partner_finished, noted: [] } };
    }
    if (seg[1] === "books" && seg[3] === "next" && method === "GET") {
      const book = bookById(seg[2]);
      if (!book) return err(404, "NOT_FOUND");
      let next = null;
      if (book.series_name && book.volume_no != null) {
        next = BOOKS.filter((x) => x.series_name === book.series_name && x.volume_no != null && x.volume_no > book.volume_no)
          .sort((a, b2) => a.volume_no - b2.volume_no)[0] || null;
      }
      return { status: 200, data: { file_id: book.file_id, next: next ? { ...next, content_version: "fixture-v1" } : null } };
    }
    if (seg[1] === "books" && seg[3] === "offline-manifest" && method === "GET") {
      const book = bookById(seg[2]);
      if (!book) return err(404, "NOT_FOUND");
      // 実 API と同じ形（ラウンド6）: { content_version, total_pages, file_size, book, snapshot }
      const bms = ((BOOKMARKS[state.reader_id] || {})[book.file_id] || []).map((bm) => ({ page: bm.page, chapter_title: bm.chapter_title ?? null, memo: bm.memo ?? null, created_at: bm.created_at }));
      // file_size は配信されるフィクスチャ PDF の実バイト数に合わせる（オフライン保存の検証が通るように）
      const pdfSize = { "fixtures/manga.pdf": 13720, "fixtures/sample.pdf": 11816 }[book.pdf] ?? 11816;
      return { status: 200, data: {
        content_version: "fixture-v1", total_pages: book.total_pages, file_size: pdfSize,
        book: { ...book, content_version: "fixture-v1" },
        snapshot: {
          direction: book.direction || "rtl", start_page: book.start_page ?? null,
          hidden_pages: book.hidden_pages || [], cover_page: book.cover_page ?? null,
          my_progress: myProgress(state.reader_id, book), my_bookmarks: bms, reader_id: state.reader_id,
        },
      } };
    }
    if (path === "/api/stats" && method === "GET") {
      // 実 API の集計規則（履歴対合・前向きページ合計）の見え方を、フィクスチャの進捗から近似する
      const store = PROGRESS[state.reader_id] || {};
      const entries = Object.entries(store);
      const finished = entries.filter(([, p]) => p.is_finished).length;
      const pagesRead = entries.reduce((s, [, p]) => s + (p.through_page || 0), 0);
      const seconds = entries.reduce((s, [, p]) => s + 900 + ((p.through_page || 0) * 37), 0);
      const now = Math.floor(Date.now() / 1000);
      const dayKey = (ts) => new Date((ts + 9 * 3600) * 1000).toISOString().slice(0, 10);
      const pattern = [0.4, 0.7, 0.2, 0.9, 0.5, 0.1, 0.8, 0.6, 0.3, 1.0, 0.45, 0.65, 0.25, 0.85];
      const days = [];
      for (let i = 13; i >= 0; i--) {
        const ts = now - i * 86400;
        const f = pattern[13 - i];
        days.push({ date: dayKey(ts), seconds: Math.round(seconds * 0.06 * f), pages: Math.round(pagesRead * 0.06 * f) });
      }
      const top = entries.slice().sort((a, b2) => (b2[1].last_read_at || 0) - (a[1].last_read_at || 0)).slice(0, 5)
        .map(([fid, p], i) => { const b = bookById(fid); return { file_id: fid, title: b ? b.title : fid, opens: 9 - i * 2, last_read_at: p.last_read_at || now }; });
      return { status: 200, data: { totals: { seconds, pages: pagesRead, finished_books: finished, finished_last_30d: finished, books_read: entries.length }, last_14_days: days, top_books: top, generated_at: now } };
    }
    if (path === "/api/consultations" && method === "POST") {
      const id = (body || {}).consultation_id;
      if (!id) return err(400, "VALIDATION_ERROR");
      if (state.consultations[id]) return { status: 200, data: pubConsult(state.consultations[id]) };
      const t = Math.floor(Date.now() / 1000);
      const rec = { consultation_id: id, reader_id: state.reader_id, body: body.body || "", context: body.context || {}, status: "received", revision: 1, created_at: t, updated_at: t, dispatched_at: null, started_at: null, completed_at: null, umi_memo: null, user_seen_at: null, dispatch_attempts: 0 };
      state.consultations[id] = rec;
      // フィクスチャ用の状態遷移（実経路の dispatch→着手→完了の見え方を再現。遷移ごとに revision を進める）
      const bump = (fn) => () => { fn(); rec.revision += 1; rec.updated_at = Math.floor(Date.now() / 1000); };
      setTimeout(bump(() => { rec.status = "queued"; rec.dispatched_at = Math.floor(Date.now() / 1000); rec.dispatch_attempts = 1; }), 1200);
      setTimeout(bump(() => { rec.status = "in_progress"; rec.started_at = Math.floor(Date.now() / 1000); }), 3500);
      setTimeout(bump(() => { rec.status = "done"; rec.completed_at = Math.floor(Date.now() / 1000); rec.umi_memo = "（フィクスチャ）受け取りました。実経路ではうみ側の処理結果がここに入ります。"; }), 9000);
      return { status: 200, data: { consultation_id: id, status: rec.status, revision: rec.revision, created_at: rec.created_at, dispatched_at: rec.dispatched_at } };
    }
    if (seg[1] === "consultations" && seg[2] && seg[3] === "seen" && method === "POST") {
      const rec = state.consultations[seg[2]];
      if (!rec || rec.reader_id !== state.reader_id) return err(404, "NOT_FOUND");
      // base_revision の照合（簡易実装）: 食い違えば 409 で現在の consultation を返す
      if (body && body.base_revision != null && body.base_revision !== rec.revision) {
        return err(409, "REVISION_CONFLICT", { consultation: pubConsult(rec) });
      }
      rec.user_seen_at = Math.floor(Date.now() / 1000);
      rec.revision += 1;
      rec.updated_at = rec.user_seen_at;
      return { status: 200, data: pubConsult(rec) };
    }
    if (seg[1] === "consultations" && seg[2] && method === "GET") {
      const rec = state.consultations[seg[2]];
      if (!rec || rec.reader_id !== state.reader_id) return err(404, "NOT_FOUND");
      // 実 API と同じく GET では既読化しない（既読化は POST .../seen）
      return { status: 200, data: pubConsult(rec) };
    }
    if (path === "/api/consultations" && method === "GET") {
      const items = Object.values(state.consultations).filter((c) => c.reader_id === state.reader_id)
        .sort((a, b2) => b2.created_at - a.created_at).map(pubConsult); // 実 API と同じ降順
      return { status: 200, data: { items } };
    }
    return err(404, "NOT_FOUND");
  }

  function pubConsult(c) {
    return { consultation_id: c.consultation_id, status: c.status, revision: c.revision ?? 1, created_at: c.created_at, dispatched_at: c.dispatched_at, started_at: c.started_at, completed_at: c.completed_at, umi_memo: c.umi_memo, body: c.body, user_seen_at: c.user_seen_at ?? null, updated_at: c.updated_at ?? c.created_at };
  }

  window.__BOOKSHELF_FIXTURES__ = { handle, READERS, state, pdfFor: (fileId) => (bookById(fileId) || {}).pdf || "fixtures/sample.pdf" };
})();
