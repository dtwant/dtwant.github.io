(() => {
  "use strict";

  /* ============================================================
     1. 定数・スキーマ・時間割定義（2年後期固定）
     ============================================================ */
  const MAIN_KEY = "dt_umi_hud_main";
  const HOUSEHOLD_KEY = "dt_umi_hud_household";
  const UMI_KEY = "dt_umi_hud_umi";
  const TIMETABLE_KEY = "dt_subject_progress_data";
  const CHRONO_KEY = "dt_chrono_grid_v1";
  const DEADLINE_KEY = "dt_deadline_v5";
  const SHIFT_CLOCK_KEY = "dt_shift_clock_v1";

  const WEEKDAYS_JP = ["日", "月", "火", "水", "木", "金", "土"];
  const WEEKDAYS_EN = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
  const WEEK_ORDER = ["月", "火", "水", "木", "金", "土", "日"];

  const PERIOD_DEFS = Object.freeze([
    { num: 1, label: "1限", start: "08:50", end: "10:20", startMin: 530, endMin: 620 },
    { num: 2, label: "2限", start: "10:30", end: "12:00", startMin: 630, endMin: 720 },
    { num: 3, label: "3限", start: "13:00", end: "14:30", startMin: 780, endMin: 870 },
    { num: 4, label: "4限", start: "14:40", end: "16:10", startMin: 880, endMin: 970 }
  ]);

  const DEADLINE_PERIOD_TIMES = Object.freeze({
    "1": "08:50",
    "2": "10:30",
    "3": "13:00",
    "4": "14:40",
    "5": "16:20",
    end: "23:59"
  });

  // 2年後期 固定時間割（H.R は出席記録対象外）
  const TIMETABLE_GRID = Object.freeze({
    "月": ["物理2B", "微分積分2", "英語2B", "保健体育"],
    "火": ["英語2B", "論理回路2", "古典探求", null],
    "水": ["線形代数2", "英語論理", "電子計算機1", "H.R"],
    "木": ["自然科学", "情報処理2", "化学4", null],
    "金": ["微分積分2", "倫理2", "工学実習2", "工学実習2"],
    "土": [],
    "日": []
  });

  // 通年科目の前期確定ベースライン（loss 換算）
  const YEAR_BASELINES = Object.freeze({
    "自然科学": 10,
    "保健体育": 10,
    "情報処理2": 6
  });

  // 後期開始日。通年科目のパネル（dt_subject_progress_data）は前期・後期を通した
  // 1系列で入っているため、通年科目の後期分はこの日付以降の記録だけを数える。
  // （前期分は YEAR_BASELINES が担う。全記録を数えて baseline を足すと前期分が二重計上になる）
  const TERM2_START_DATE = "2026-09-28";

  // 学校公式値との差の補正（時数）。DTWidget v2.4 の RISK_ADJ と同一・理由付き。
  // 英語2B: パネル値は学校直接確認値（2026-12-08）より2時数多い。
  // 自然科学: 学校ベースの通年値はパネル算出値より2時数多い。
  const ABSENCE_ADJUSTMENTS = Object.freeze({
    "英語2B": -2,
    "自然科学": 2
  });

  const EXCLUDED_SUBJECTS = new Set(["H.R", "H.R."]);

  const DEFAULT_GATEWAY = Object.freeze({
    moodle: "https://moodle.kagoshima-ct.ac.jp/moodle/",
    dtwant: "https://dtwant.github.io/",
    bookshelf: "https://dtwant.github.io/bookshelf/",
    teams: "https://teams.microsoft.com",
    gmail: "https://mail.google.com",
    drive: "https://drive.google.com",
    moneyforward: "https://moneyforward.com/login"
  });

  const GATEWAY_TILES = Object.freeze([
    { key: "moodle", name: "Moodle", sub: "課題・資料確認", tag: "Web" },
    { key: "dtwant", name: "dtwant", sub: "ポータル・各ツール", tag: "Web" },
    { key: "bookshelf", name: "本棚", sub: "蔵書・閲覧", tag: "Web" },
    { key: "teams", name: "Teams", sub: "連絡・通知", tag: "App" },
    { key: "gmail", name: "Gmail", sub: "メール確認", tag: "App" },
    { key: "drive", name: "Drive", sub: "ファイル管理", tag: "App" }
  ]);

  const APP_SCHEMES = Object.freeze({
    teams: "msteams://",
    gmail: "googlegmail://",
    drive: "googledrive://"
  });

  const WEATHER_LOCATIONS = Object.freeze({
    kagoshima: { key: "kagoshima", name: "鹿児島市", short: "鹿児島", lat: 31.5602, lon: 130.5581 },
    hayato: { key: "hayato", name: "霧島市 隼人", short: "隼人", lat: 31.9960, lon: 130.7383 }
  });

  const KIND_LABELS = Object.freeze({
    class: "授業",
    shift: "バイト",
    deadline: "締切",
    other: "予定"
  });

  const ATTEND_LABELS = Object.freeze({
    present: "出席",
    late: "遅刻",
    absent: "欠席",
    partial: "一部"
  });

  const ATTEND_TO_PANEL = Object.freeze({
    present: "active",
    late: "delayed",
    absent: "offline"
  });

  const PARTIAL_CYCLE = ["present", "late", "absent"];

  /* ============================================================
     2. 状態モデル
     ============================================================ */
  const state = {
    activeTab: "home",
    activeOverlay: null,
    sheetExpanded: false,
    speechIndex: 0,
    speechQueue: [],
    schoolView: "today",
    selectedWeekday: "月",
    finView: "month",
    finQuery: "",
    finCategory: "すべて",
    maskAssets: false,
    recView: "attend",
    attendStatus: "present",
    partialOpen: false,
    partialPeriods: { "1": "present", "2": "present", "3": "present", "4": "present" },
    reqView: "active",
    answerEditingId: null,
    lastTriggerEl: null,
    lastScheduleMinuteKey: "",
    lastSpeechHourKey: "",
    lastFlankMinuteKey: "",
    weather: {
      kagoshima: { status: "loading", data: null },
      hayato: { status: "loading", data: null },
      fetchedAt: null
    }
  };

  /* ============================================================
     3. DOMヘルパー・フォーマット
     ============================================================ */
  function el(tag, opts = {}, children = []) {
    const node = document.createElement(tag);
    if (opts.className) node.className = opts.className;
    if (opts.id) node.id = opts.id;
    if (opts.type) node.type = opts.type;
    if (opts.title) node.title = opts.title;
    if (opts.text !== undefined) node.textContent = String(opts.text);
    if (opts.style) {
      if (typeof opts.style === "string") {
        node.setAttribute("style", opts.style);
      } else {
        Object.assign(node.style, opts.style);
      }
    }
    if (opts.dataset) {
      Object.entries(opts.dataset).forEach(([k, v]) => {
        if (v !== undefined && v !== null) node.dataset[k] = String(v);
      });
    }
    if (opts.attrs) {
      Object.entries(opts.attrs).forEach(([k, v]) => {
        if (v !== undefined && v !== null) node.setAttribute(k, String(v));
      });
    }
    const list = Array.isArray(children) ? children : [children];
    list.forEach((child) => {
      if (child === null || child === undefined || child === false) return;
      if (typeof child === "string" || typeof child === "number") {
        node.appendChild(document.createTextNode(String(child)));
      } else {
        node.appendChild(child);
      }
    });
    return node;
  }

  const hudShell = document.getElementById("hudShell");
  const sheetHost = document.getElementById("sheetHost");
  const hudToast = document.getElementById("hudToast");
  const srAnnouncer = document.getElementById("srAnnouncer");

  const panels = {
    "home-digest": document.getElementById("panel-home-digest"),
    diary: document.getElementById("panel-diary"),
    posts: document.getElementById("panel-posts"),
    school: document.getElementById("panel-school"),
    finance: document.getElementById("panel-finance"),
    weather: document.getElementById("panel-weather"),
    record: document.getElementById("panel-record"),
    gateway: document.getElementById("panel-gateway"),
    requests: document.getElementById("panel-requests")
  };

  const navButtons = Array.from(document.querySelectorAll("[data-nav-tab]"));
  const WIDE_PANE_MQ = window.matchMedia(
    "(min-width: 1280px) and (min-height: 541px), (min-width: 768px) and (max-width: 1279px) and (orientation: landscape) and (min-height: 541px)"
  );

  /* ----- モーション基盤（MOTION-DESIGN.md） ----- */
  const REDUCED_MOTION = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  // D3 Motion の共有イージング（d3motion-library の数式をそのまま使用）
  const d3Expo = (p) => (p >= 1 ? 1 : (1 - Math.pow(2, -10 * p)) / (1 - Math.pow(2, -10)));
  const d3Soft = (p) => {
    if (p >= 1) return 1;
    return (1 - Math.exp(-7 * p) * (1 + 7 * p)) / (1 - 8 * Math.exp(-7));
  };
  // 数値カウントアップ：要素ごとに表示中の値を保持し、更新途中でも滑らかに引き継ぐ
  function countUpTo(elNode, to, durMs, format) {
    if (!elNode || !Number.isFinite(to)) return;
    const fmt = format || ((v) => String(Math.round(v)));
    if (elNode._countRaf) cancelAnimationFrame(elNode._countRaf);
    const from = Number.isFinite(elNode._countVal) ? elNode._countVal : 0;
    if (REDUCED_MOTION || from === to) {
      elNode._countVal = to;
      elNode.textContent = fmt(to);
      return;
    }
    const start = performance.now();
    const step = (now) => {
      const p = Math.min(1, (now - start) / durMs);
      const v = from + (to - from) * d3Expo(p);
      elNode._countVal = v;
      elNode.textContent = fmt(v);
      if (p < 1) elNode._countRaf = requestAnimationFrame(step);
    };
    elNode._countRaf = requestAnimationFrame(step);
  }

  let toastTimer = null;
  let toastExitTimer = null;
  function showToast(msg) {
    if (!hudToast) return;
    hudToast.textContent = msg;
    hudToast.hidden = false;
    hudToast.classList.remove("toast--out");
    // 入場アニメーションは毎回リスタートする
    hudToast.classList.remove("toast--in");
    void hudToast.offsetWidth;
    hudToast.classList.add("toast--in");
    if (srAnnouncer) {
      srAnnouncer.textContent = "";
      requestAnimationFrame(() => {
        srAnnouncer.textContent = msg;
      });
    }
    clearTimeout(toastTimer);
    clearTimeout(toastExitTimer);
    toastTimer = setTimeout(() => {
      hudToast.classList.add("toast--out");
      toastExitTimer = setTimeout(() => {
        hudToast.hidden = true;
        hudToast.classList.remove("toast--in", "toast--out");
      }, 220);
    }, 2400);
  }

  function formatYen(num, forceSign = false) {
    const n = Number(num);
    if (!Number.isFinite(n)) return "--";
    const abs = Math.abs(Math.round(n)).toLocaleString("ja-JP");
    if (n < 0) return `-¥${abs}`;
    if (forceSign && n > 0) return `+¥${abs}`;
    return `¥${abs}`;
  }

  function genId(prefix) {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function parseHM(hm) {
    if (typeof hm !== "string") return null;
    const m = hm.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return h * 60 + min;
  }

  /* ============================================================
     4. JST日時ユーティリティ
     ============================================================ */
  const JST_PARTS_FMT = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  });
  const EN_SHORT_WD_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

  function getJstNow(date = new Date()) {
    const parts = Object.fromEntries(
      JST_PARTS_FMT.formatToParts(date).map((p) => [p.type, p.value])
    );
    const year = Number(parts.year);
    const month = Number(parts.month);
    const day = Number(parts.day);
    const hhNum = Number(parts.hour) % 24;
    const mmNum = Number(parts.minute);
    const ssNum = Number(parts.second);
    const wdIdx = EN_SHORT_WD_INDEX[parts.weekday] ?? 0;
    const hh = String(hhNum).padStart(2, "0");
    const mm = String(mmNum).padStart(2, "0");
    const ss = String(ssNum).padStart(2, "0");
    const dateStr = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    return {
      year,
      month,
      day,
      dateStr,
      wdIdx,
      wdJp: WEEKDAYS_JP[wdIdx],
      hhNum,
      mmNum,
      ssNum,
      hh,
      mm,
      ss,
      hmText: `${hh}:${mm}`,
      secText: `:${ss}`,
      totalMin: hhNum * 60 + mmNum,
      minuteKey: `${dateStr}-${hh}:${mm}`,
      hourKey: `${dateStr}-${hh}`
    };
  }

  function addDaysToDateStr(dateStr, deltaDays) {
    const base = new Date(`${dateStr}T12:00:00+09:00`);
    if (Number.isNaN(base.getTime())) return dateStr;
    base.setUTCDate(base.getUTCDate() + deltaDays);
    return getJstNow(base).dateStr;
  }

  function getWeekDateMap(jst) {
    // 月曜を週頭(0)〜日曜(6)として今週の日付マップを作成
    const offsetFromMon = (jst.wdIdx + 6) % 7;
    const mondayStr = addDaysToDateStr(jst.dateStr, -offsetFromMon);
    const map = {};
    WEEK_ORDER.forEach((wd, i) => {
      map[wd] = addDaysToDateStr(mondayStr, i);
    });
    return map;
  }

  function parseJstEpoch(dateStr, timeStr = "23:59") {
    if (!dateStr || typeof dateStr !== "string") return Number.POSITIVE_INFINITY;
    const t = /^\d{1,2}:\d{2}$/.test(String(timeStr || ""))
      ? String(timeStr).padStart(5, "0")
      : "23:59";
    const ms = Date.parse(`${dateStr}T${t}:00+09:00`);
    return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
  }

  function formatEpochJst(ms, todayDateStr) {
    if (!ms) return "";
    const d = typeof ms === "number" ? new Date(ms) : new Date(ms);
    if (Number.isNaN(d.getTime())) return "";
    const j = getJstNow(d);
    if (todayDateStr && j.dateStr === todayDateStr) return j.hmText;
    return `${j.month}/${j.day} ${j.hmText}`;
  }

  function formatDateJp(dateStr) {
    if (!dateStr || typeof dateStr !== "string") return "";
    const d = new Date(`${dateStr}T12:00:00+09:00`);
    if (Number.isNaN(d.getTime())) return dateStr;
    const j = getJstNow(d);
    return `${j.year}.${String(j.month).padStart(2, "0")}.${String(j.day).padStart(2, "0")} (${j.wdJp})`;
  }

  function formatRemainMinutes(diffMin) {
    if (diffMin <= 0) return "まもなく";
    const h = Math.floor(diffMin / 60);
    const m = diffMin % 60;
    if (h > 0 && m > 0) return `あと${h}h${m}m`;
    if (h > 0) return `あと${h}h`;
    return `あと${m}m`;
  }

  /* ============================================================
     5. D1 / localStorage データ層
     ============================================================ */
  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (raw === null || raw === undefined || raw === "") return fallback;
      const parsed = JSON.parse(raw);
      return parsed !== null && parsed !== undefined ? parsed : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function createDefaultMainData() {
    return {
      version: 1,
      diary: [],
      posts: [],
      requests: [],
      work: {},
      attendance: {},
      schedule: [],
      settings: {
        speechFrequency: "normal",
        weatherLocation: "kagoshima",
        autoPost: true,
        gateway: { ...DEFAULT_GATEWAY }
      }
    };
  }

  function normalizeMainData(raw) {
    const def = createDefaultMainData();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return def;
    const rawSettings = raw.settings && typeof raw.settings === "object" ? raw.settings : {};
    const rawGw = rawSettings.gateway && typeof rawSettings.gateway === "object" ? rawSettings.gateway : {};
    return {
      version: 1,
      diary: Array.isArray(raw.diary) ? raw.diary : [],
      posts: Array.isArray(raw.posts) ? raw.posts : [],
      requests: Array.isArray(raw.requests) ? raw.requests : [],
      work: raw.work && typeof raw.work === "object" && !Array.isArray(raw.work) ? raw.work : {},
      attendance: raw.attendance && typeof raw.attendance === "object" && !Array.isArray(raw.attendance) ? raw.attendance : {},
      schedule: Array.isArray(raw.schedule) ? raw.schedule : [],
      settings: {
        speechFrequency: rawSettings.speechFrequency === "quiet" ? "quiet" : "normal",
        weatherLocation: rawSettings.weatherLocation === "hayato" ? "hayato" : "kagoshima",
        autoPost: typeof rawSettings.autoPost === "boolean" ? rawSettings.autoPost : true,
        gateway: {
          moodle: typeof rawGw.moodle === "string" && rawGw.moodle.trim() ? rawGw.moodle.trim() : DEFAULT_GATEWAY.moodle,
          dtwant: typeof rawGw.dtwant === "string" && rawGw.dtwant.trim() ? rawGw.dtwant.trim() : DEFAULT_GATEWAY.dtwant,
          bookshelf: typeof rawGw.bookshelf === "string" && rawGw.bookshelf.trim() ? rawGw.bookshelf.trim() : DEFAULT_GATEWAY.bookshelf,
          teams: typeof rawGw.teams === "string" && rawGw.teams.trim() ? rawGw.teams.trim() : DEFAULT_GATEWAY.teams,
          gmail: typeof rawGw.gmail === "string" && rawGw.gmail.trim() ? rawGw.gmail.trim() : DEFAULT_GATEWAY.gmail,
          drive: typeof rawGw.drive === "string" && rawGw.drive.trim() ? rawGw.drive.trim() : DEFAULT_GATEWAY.drive,
          moneyforward: typeof rawGw.moneyforward === "string" && rawGw.moneyforward.trim() ? rawGw.moneyforward.trim() : DEFAULT_GATEWAY.moneyforward
        }
      }
    };
  }

  let mainData = normalizeMainData(readJson(MAIN_KEY, null));

  function reloadMainData() {
    mainData = normalizeMainData(readJson(MAIN_KEY, null));
  }

  function saveMainData() {
    try {
      localStorage.setItem(MAIN_KEY, JSON.stringify(mainData));
      window.dispatchEvent(new CustomEvent("dt-d1-local-change", { detail: { appKey: "umi_hud" } }));
      return true;
    } catch (_) {
      showToast("ローカル保存に失敗しました");
      return false;
    }
  }

  function loadHouseholdData() {
    const raw = readJson(HOUSEHOLD_KEY, null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const hasKnownField =
      raw.updatedAt !== undefined ||
      raw.month !== undefined ||
      raw.totalOut !== undefined ||
      raw.totalAssets !== undefined ||
      Array.isArray(raw.categories) ||
      Array.isArray(raw.accounts) ||
      Array.isArray(raw.transactions);
    return hasKnownField ? raw : null;
  }

  /* ============================================================
     うみ連携データ（dt_umi_hud_umi / 書き手は Muse 巡回のみ・ページは読むだけ）
     形式の正本: ~/workspace/umi-hud-home/LINKAGE-v2-final.md
     ============================================================ */
  function normalizeUmiData(raw) {
    const empty = {
      version: 1,
      updatedAt: 0,
      verifications: {},
      requestUpdates: {},
      postReplies: {},
      autoPosts: [],
      dailySpeech: null,
      aiUsage: null
    };
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return empty;
    const ds = raw.dailySpeech && typeof raw.dailySpeech === "object" ? raw.dailySpeech : null;
    const au = raw.aiUsage && typeof raw.aiUsage === "object" && !Array.isArray(raw.aiUsage) ? raw.aiUsage : null;
    const aiServices = au && Array.isArray(au.services)
      ? au.services
          .filter((sv) => sv && typeof sv === "object" && typeof sv.name === "string" && sv.name)
          .map((sv) => ({
            id: typeof sv.id === "string" ? sv.id : "",
            name: sv.name,
            weeklyRemainingPct: Number.isFinite(Number(sv.weeklyRemainingPct)) && sv.weeklyRemainingPct !== null
              ? Math.max(0, Math.min(100, Math.round(Number(sv.weeklyRemainingPct))))
              : null,
            fiveHourRemainingPct: Number.isFinite(Number(sv.fiveHourRemainingPct)) && sv.fiveHourRemainingPct !== null
              ? Math.max(0, Math.min(100, Math.round(Number(sv.fiveHourRemainingPct))))
              : null
          }))
          .filter((sv) => sv.weeklyRemainingPct !== null)
      : [];
    return {
      version: 1,
      updatedAt: Number(raw.updatedAt) || 0,
      verifications: raw.verifications && typeof raw.verifications === "object" && !Array.isArray(raw.verifications) ? raw.verifications : {},
      requestUpdates: raw.requestUpdates && typeof raw.requestUpdates === "object" && !Array.isArray(raw.requestUpdates) ? raw.requestUpdates : {},
      postReplies: raw.postReplies && typeof raw.postReplies === "object" && !Array.isArray(raw.postReplies) ? raw.postReplies : {},
      autoPosts: Array.isArray(raw.autoPosts) ? raw.autoPosts.filter((p) => p && typeof p === "object" && p.text) : [],
      dailySpeech: ds && typeof ds.date === "string" && typeof ds.text === "string" && ds.text
        ? { date: ds.date, text: ds.text, at: Number(ds.at) || 0 }
        : null,
      // AI残量は巡回（Muse）が ai-usage-widget/collect.py の収集値を書き込む。
      // services が空なら「取得できていない」として flank のカード自体を出さない
      aiUsage: au && aiServices.length
        ? { updatedAt: Number(au.updatedAt) || 0, services: aiServices }
        : null
    };
  }

  function loadUmiData() {
    return normalizeUmiData(readJson(UMI_KEY, null));
  }

  let umiData = loadUmiData();

  function reloadUmiData() {
    umiData = loadUmiData();
  }

  // 検算印の根拠：対象エントリの canonical JSON の FNV-1a ハッシュ（cron 側と同一手順）
  function canonicalStringify(value) {
    if (value === null || value === undefined) return "null";
    if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(",")}]`;
    if (typeof value === "object") {
      const keys = Object.keys(value).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(",")}}`;
    }
    return JSON.stringify(value);
  }

  function fingerprintEntry(entry) {
    if (!entry || typeof entry !== "object") return null;
    const s = canonicalStringify(entry);
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, "0");
  }

  // 依頼の実効状態（requestUpdates があれば因果的にそれが勝つ。時刻比較はしない）
  function getEffectiveRequest(req) {
    const upd = umiData.requestUpdates[String(req.id)] || null;
    if (upd && typeof upd === "object") {
      return {
        status: typeof upd.status === "string" && upd.status ? upd.status : "進行中",
        note: typeof upd.note === "string" ? upd.note : "",
        question: typeof upd.question === "string" ? upd.question : "",
        questionId: typeof upd.questionId === "string" ? upd.questionId : "",
        at: Number(upd.at) || 0,
        fromUmi: true
      };
    }
    const rawStatus = typeof req.status === "string" && req.status ? req.status : "受付待ち";
    return {
      status: rawStatus === "待機中" ? "受付待ち" : rawStatus,
      note: typeof req.note === "string" ? req.note : "",
      question: "",
      questionId: "",
      at: Number(req.at) || 0,
      fromUmi: false
    };
  }

  function isRequestAnswered(req, eff) {
    return Boolean(
      eff && eff.status === "要確認" && eff.questionId &&
      req.answer && typeof req.answer === "object" && req.answer.questionId === eff.questionId
    );
  }

  function hasUnansweredConfirm() {
    return mainData.requests.some((r) => {
      if (!r) return false;
      const eff = getEffectiveRequest(r);
      return eff.status === "要確認" && !isRequestAnswered(r, eff);
    });
  }

  function loadTimetableProgress() {
    const raw = readJson(TIMETABLE_KEY, {});
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  }

  function loadChronoData() {
    const raw = readJson(CHRONO_KEY, {});
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  }

  function loadDeadlinesRaw() {
    const raw = readJson(DEADLINE_KEY, []);
    return Array.isArray(raw) ? raw : [];
  }

  function syncExternalApp(appKey) {
    try {
      const fn = window.DTD1Runtime?.syncAppNow;
      if (typeof fn === "function") {
        Promise.resolve(fn(appKey)).catch(() => {});
      }
    } catch (_) {
      // 未接続時は無視
    }
  }

  /* ============================================================
     6. 欠課リスク計算・出席ミラーリング
     ============================================================ */
  function getTimetableSubjectsMeta() {
    const counts = new Map();
    WEEK_ORDER.forEach((wd) => {
      (TIMETABLE_GRID[wd] || []).forEach((subj) => {
        if (!subj || EXCLUDED_SUBJECTS.has(subj)) return;
        counts.set(subj, (counts.get(subj) || 0) + 1);
      });
    });
    return counts;
  }

  function computeAbsenceRisks() {
    const progressData = loadTimetableProgress();
    const subjectWeeklyCounts = getTimetableSubjectsMeta();
    const list = [];

    subjectWeeklyCounts.forEach((weeklyCount, subject) => {
      const subjData = progressData[subject] && typeof progressData[subject] === "object"
        ? progressData[subject]
        : {};
      const isFullYear = Object.prototype.hasOwnProperty.call(YEAR_BASELINES, subject);
      let panelLoss = 0;
      Object.values(subjData).forEach((entry) => {
        if (!entry || typeof entry !== "object") return;
        // 通年科目は前期分を baseline が担うため、後期（TERM2_START_DATE 以降）の記録だけ数える
        if (isFullYear && entry.date && entry.date < TERM2_START_DATE) return;
        if (entry.status === "delayed") panelLoss += 1;
        else if (entry.status === "offline") panelLoss += 2;
      });
      const baseline = isFullYear ? YEAR_BASELINES[subject] : 0;
      const limit = (isFullYear || weeklyCount >= 2) ? 20 : 10;
      const adjustment = ABSENCE_ADJUSTMENTS[subject] || 0;
      const totalLoss = Math.max(0, Math.min(limit, baseline + panelLoss + adjustment));
      const remainTimes = limit - totalLoss;
      const remain = Math.max(0, Math.floor(remainTimes / 2));
      const ratio = totalLoss / limit;
      // ゲージは「上限のうち何割を使ったか」の1意味だけに統一する（10目盛り＝各10%）
      const segments = Math.round(ratio * 10);
      const level = remainTimes <= 0 ? "limit"
        : ratio >= 0.9 || remainTimes <= 2 ? "danger"
        : ratio >= 0.7 ? "warn"
        : "safe";
      const note = remain === 0 ? "上限到達" : remain === 1 ? "あと1回" : remain === 2 ? "注意圏" : "余裕あり";
      list.push({
        subject,
        totalLoss,
        limit,
        remain,
        remainTimes,
        ratio,
        segments,
        level,
        note
      });
    });

    list.sort((a, b) => {
      if (a.remain !== b.remain) return a.remain - b.remain;
      const ratioDiff = (b.totalLoss / b.limit) - (a.totalLoss / a.limit);
      if (ratioDiff !== 0) return ratioDiff;
      return a.subject.localeCompare(b.subject, "ja");
    });
    return list;
  }

  function getDayClassSlots(wdJp) {
    const row = TIMETABLE_GRID[wdJp] || [];
    const slots = [];
    PERIOD_DEFS.forEach((def, idx) => {
      const subject = row[idx];
      if (!subject) return;
      slots.push({
        period: def.num,
        periodLabel: def.label,
        time: `${def.start}-${def.end}`,
        start: def.start,
        startMin: def.startMin,
        endMin: def.endMin,
        subject,
        isHR: EXCLUDED_SUBJECTS.has(subject)
      });
    });
    return slots;
  }

  function mirrorAttendanceToPanelAndChrono(dateStr, wdJp, type, periodsMap) {
    const daySlots = getDayClassSlots(wdJp).filter((s) => !s.isHR);
    const nowTs = Date.now();

    // 1. 時間割パネル（dt_subject_progress_data）へミラー
    if (daySlots.length > 0) {
      const panelData = loadTimetableProgress();
      const bySubject = new Map();
      daySlots.forEach((slot) => {
        if (!bySubject.has(slot.subject)) bySubject.set(slot.subject, []);
        bySubject.get(slot.subject).push(slot);
      });

      bySubject.forEach((occurrences, subject) => {
        if (!panelData[subject] || typeof panelData[subject] !== "object") {
          panelData[subject] = {};
        }
        const subjMap = panelData[subject];
        const numericKeys = Object.keys(subjMap)
          .map((k) => Number(k))
          .filter((n) => Number.isInteger(n) && n >= 1)
          .sort((a, b) => a - b);
        let maxIdx = numericKeys.length > 0 ? numericKeys[numericKeys.length - 1] : 0;

        const matchingDateKeys = numericKeys.filter((k) => subjMap[String(k)]?.date === dateStr);
        const claimed = new Set();

        occurrences.forEach((occ, i) => {
          const attType = type === "partial" ? (periodsMap[String(occ.period)] || "present") : type;
          const panelStatus = ATTEND_TO_PANEL[attType] || "active";

          let targetIdx = null;
          if (i < matchingDateKeys.length) {
            targetIdx = matchingDateKeys[i];
          } else {
            for (let k = 1; k <= maxIdx; k++) {
              if (claimed.has(k)) continue;
              const existing = subjMap[String(k)];
              if (!existing || !existing.date) {
                targetIdx = k;
                break;
              }
            }
            if (targetIdx === null) {
              maxIdx += 1;
              targetIdx = maxIdx;
            }
          }
          claimed.add(targetIdx);
          subjMap[String(targetIdx)] = {
            date: dateStr,
            status: panelStatus,
            memo: "",
            updated_at: nowTs
          };
        });
      });

      try {
        localStorage.setItem(TIMETABLE_KEY, JSON.stringify(panelData));
      } catch (_) {}
    }

    // 2. chrono（dt_chrono_grid_v1）へミラー（既存 events 等は壊さない）
    const chrono = loadChronoData();
    if (!chrono.attendance || typeof chrono.attendance !== "object" || Array.isArray(chrono.attendance)) {
      chrono.attendance = {};
    }
    if (!chrono.attendance_ts || typeof chrono.attendance_ts !== "object" || Array.isArray(chrono.attendance_ts)) {
      chrono.attendance_ts = {};
    }
    let chronoStatus = type;
    if (type === "partial") {
      const p1 = periodsMap["1"] || "present";
      const otherPeriods = daySlots.length > 0
        ? daySlots.filter((s) => s.period !== 1).map((s) => String(s.period))
        : ["2", "3", "4"];
      const othersAllPresent = otherPeriods.every((p) => (periodsMap[p] || "present") === "present");
      chronoStatus = (p1 === "absent" && othersAllPresent) ? "late" : "present";
    }
    chrono.attendance[dateStr] = chronoStatus;
    chrono.attendance_ts[dateStr] = nowTs;
    try {
      localStorage.setItem(CHRONO_KEY, JSON.stringify(chrono));
    } catch (_) {}

    // 3. 他アプリ同期トリガー
    syncExternalApp("timetable");
    syncExternalApp("calendar");
  }

  /* ============================================================
     6.5 バイト打刻の shift_clock ミラーリング
     HUD の work エントリ { in, breaks:[{start,end}], out, memo } を
     shift_clock の stamps 形式 [{type:'in'|'out'|'back'|'end', time}] へ変換し、
     dt_shift_clock_v1 の当日レコードへ反映する。
     - shift_clock 側で直接打たれた打刻は消さないよう、直前の HUD エントリから
       生成した打刻だけを差し引いてから新しい打刻を足す（多重集合で照合）
     - 予定シフト（rec.shift）や設定など打刻以外のフィールドには触れない
     - メモは rec.memo に保持する（shift_clock は未知フィールドを無視する）
     ============================================================ */
  function loadShiftClockData() {
    const raw = readJson(SHIFT_CLOCK_KEY, null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    return raw;
  }

  function workEntryToStamps(entry) {
    const stamps = [];
    if (!entry || typeof entry !== "object") return stamps;
    if (entry.in) stamps.push({ type: "in", time: String(entry.in) });
    if (Array.isArray(entry.breaks)) {
      entry.breaks.forEach((b) => {
        if (!b || typeof b !== "object") return;
        if (b.start) stamps.push({ type: "out", time: String(b.start) });
        if (b.end) stamps.push({ type: "back", time: String(b.end) });
      });
    }
    if (entry.out) stamps.push({ type: "end", time: String(entry.out) });
    stamps.sort((a, b) => a.time.localeCompare(b.time));
    return stamps;
  }

  function mirrorWorkToShiftClock(dateStr, prevEntry, nextEntry) {
    const nextStamps = workEntryToStamps(nextEntry);
    const nextMemo = nextEntry && typeof nextEntry.memo === "string" ? nextEntry.memo : "";
    // ローカル未作成なら shift_clock のデフォルト形で作る（設定値は shift_clock 側の初期値と同一）
    const data = loadShiftClockData() ||
      { hourlyRate: 1200, nightBonus: 1.25, nightStart: 22, transportFee: 0, records: {} };
    if (!data.records || typeof data.records !== "object" || Array.isArray(data.records)) {
      data.records = {};
    }

    let rec = data.records[dateStr];
    const hadRec = !!rec && typeof rec === "object";
    if (!hadRec) {
      if (nextStamps.length === 0 && !nextMemo) return;
      rec = { stamps: [] };
      data.records[dateStr] = rec;
    }
    if (!Array.isArray(rec.stamps)) rec.stamps = [];

    // 直前の HUD 打刻分だけを差し引く（shift_clock 側の直接打刻は残す）
    const oldCounts = new Map();
    workEntryToStamps(prevEntry).forEach((s) => {
      const k = `${s.type}|${s.time}`;
      oldCounts.set(k, (oldCounts.get(k) || 0) + 1);
    });
    if (oldCounts.size > 0) {
      rec.stamps = rec.stamps.filter((s) => {
        if (!s || typeof s !== "object") return true;
        const k = `${s.type}|${s.time}`;
        const c = oldCounts.get(k) || 0;
        if (c > 0) {
          oldCounts.set(k, c - 1);
          return false;
        }
        return true;
      });
    }

    nextStamps.forEach((s) => rec.stamps.push({ type: s.type, time: s.time }));
    rec.stamps.sort((a, b) => String(a.time || "").localeCompare(String(b.time || "")));

    // メモは HUD が書いた分だけを追随させる
    const prevMemo = prevEntry && typeof prevEntry.memo === "string" ? prevEntry.memo : "";
    if (nextMemo) {
      rec.memo = nextMemo;
    } else if (rec.memo && prevMemo && rec.memo === prevMemo) {
      delete rec.memo;
    }

    // 打刻もメモも予定も無い日はレコード自体を残さない
    const hasShift = rec.shift && typeof rec.shift === "object" &&
      (rec.shift.start || rec.shift.end || rec.shift.memo);
    if (rec.stamps.length === 0 && !rec.memo && !hasShift) {
      delete data.records[dateStr];
    }

    try {
      localStorage.setItem(SHIFT_CLOCK_KEY, JSON.stringify(data));
      window.dispatchEvent(new CustomEvent("dt-d1-local-change", { detail: { appKey: "shift_clock" } }));
    } catch (_) {}
    syncExternalApp("shift_clock");
  }

  /* ============================================================
     7. 予定・締切マージ
     ============================================================ */
  function getMergedDeadlines(nowMs = Date.now()) {
    const items = [];
    loadDeadlinesRaw().forEach((d) => {
      if (!d || typeof d !== "object") return;
      const time = DEADLINE_PERIOD_TIMES[String(d.period || "end")] || "23:59";
      const dueEpoch = parseJstEpoch(d.date, time);
      const diffMs = dueEpoch - nowMs;
      const days = Number.isFinite(diffMs) ? Math.floor(diffMs / 86400000) : null;
      items.push({
        id: String(d.id ?? genId("dl")),
        title: String(d.title || "無題の締切"),
        sub: String(d.course || "締切管理"),
        priority: String(d.priority || "mid"),
        date: String(d.date || ""),
        time,
        dueEpoch,
        diffMs,
        days,
        source: "deadline_v5"
      });
    });

    mainData.schedule
      .filter((s) => s && s.kind === "deadline")
      .forEach((s) => {
        const time = s.time || "23:59";
        const dueEpoch = parseJstEpoch(s.date, time);
        const diffMs = dueEpoch - nowMs;
        const days = Number.isFinite(diffMs) ? Math.floor(diffMs / 86400000) : null;
        items.push({
          id: String(s.id),
          title: String(s.title || "締切"),
          sub: "HUD予定",
          priority: "mid",
          date: String(s.date || ""),
          time,
          dueEpoch,
          diffMs,
          days,
          source: "hud"
        });
      });

    items.sort((a, b) => a.dueEpoch - b.dueEpoch);
    return items;
  }

  function formatDeadlineBadge(dl, todayDateStr) {
    if (!Number.isFinite(dl.dueEpoch)) return "期限未設定";
    if (dl.diffMs <= 0) return "期限超過";
    if (dl.date === todayDateStr) return `本日 ${dl.time}`;
    const hours = Math.floor(dl.diffMs / 3600000);
    if (hours < 24) return `あと${Math.max(1, hours)}h`;
    const days = Math.ceil(dl.diffMs / 86400000);
    return `あと${days}日`;
  }

  function getDayMergedSchedule(dateStr, wdJp) {
    const items = [];
    // 1. 固定時間割
    getDayClassSlots(wdJp).forEach((slot) => {
      items.push({
        source: "timetable",
        id: `tt_${wdJp}_${slot.period}`,
        time: slot.start,
        endTime: slot.time.slice(6),
        startMin: slot.startMin,
        endMin: slot.endMin,
        title: slot.subject,
        sub: `${slot.periodLabel} · ${slot.time}`,
        kind: "class",
        period: slot.period
      });
    });

    // 2. chrono events（表示専用・deleted 除外）
    const chrono = loadChronoData();
    const chronoDayEvents = chrono.events && typeof chrono.events === "object" && Array.isArray(chrono.events[dateStr])
      ? chrono.events[dateStr]
      : [];
    chronoDayEvents.forEach((ev) => {
      if (!ev || ev.deleted) return;
      const startMin = parseHM(ev.time);
      items.push({
        source: "chrono",
        id: String(ev.id || genId("ch")),
        time: ev.time || "終日",
        endTime: null,
        startMin,
        endMin: startMin !== null ? startMin + 60 : null,
        title: String(ev.title || "(無題)"),
        sub: ev.color === "class" ? "授業予定 (Chrono)" : "Chrono予定",
        kind: ev.color === "class" ? "class" : "other"
      });
    });

    // 3. HUD自前予定
    mainData.schedule
      .filter((s) => s && s.date === dateStr)
      .forEach((s) => {
        const startMin = parseHM(s.time);
        items.push({
          source: "hud",
          id: String(s.id),
          time: s.time || "終日",
          endTime: null,
          startMin,
          endMin: startMin !== null ? startMin + 60 : null,
          title: String(s.title || "(無題)"),
          sub: `${KIND_LABELS[s.kind] || "予定"} (HUD)`,
          kind: s.kind || "other"
        });
      });

    items.sort((a, b) => {
      const am = a.startMin === null ? 9999 : a.startMin;
      const bm = b.startMin === null ? 9999 : b.startMin;
      return am - bm;
    });
    return items;
  }

  /* ============================================================
     8. Open-Meteo 天気取得（鹿児島・隼人 独立取得）
     ============================================================ */
  function wmoToShort(code) {
    const c = Number(code);
    if (c === 0) return "晴";
    if (c === 1 || c === 2) return "晴曇";
    if (c === 3) return "曇";
    if (c === 45 || c === 48) return "霧";
    if ((c >= 51 && c <= 67) || (c >= 80 && c <= 82)) return "雨";
    if ((c >= 71 && c <= 77) || c === 85 || c === 86) return "雪";
    if (c >= 95 && c <= 99) return "雷雨";
    return "曇";
  }

  function wmoToCondition(code) {
    const c = Number(code);
    if (c === 0) return "快晴";
    if (c === 1) return "晴れ";
    if (c === 2) return "晴れ時々曇り";
    if (c === 3) return "曇り";
    if (c === 45 || c === 48) return "霧";
    if (c >= 51 && c <= 57) return "霧雨";
    if (c >= 61 && c <= 67) return "雨";
    if (c >= 71 && c <= 77) return "雪";
    if (c >= 80 && c <= 82) return "にわか雨";
    if (c === 85 || c === 86) return "雪";
    if (c >= 95 && c <= 99) return "雷雨";
    return "曇り";
  }

  function parseOpenMeteoResponse(json, jst) {
    if (!json || !json.current || !json.hourly || !Array.isArray(json.hourly.time)) {
      throw new Error("invalid weather payload");
    }
    const curTemp = Number(json.current.temperature_2m);
    const curCode = Number(json.current.weather_code);
    if (!Number.isFinite(curTemp)) throw new Error("invalid temp");

    const times = json.hourly.time;
    const temps = json.hourly.temperature_2m || [];
    const pops = json.hourly.precipitation_probability || [];
    const codes = json.hourly.weather_code || [];

    // 今日の降水確率最大
    let todayMaxPop = 0;
    let hasTodayPop = false;
    const hourlyParsed = [];
    for (let i = 0; i < times.length; i++) {
      const tStr = String(times[i]);
      const pop = Number(pops[i]);
      const temp = Number(temps[i]);
      const code = Number(codes[i]);
      const epoch = Date.parse(`${tStr}:00+09:00`);
      if (tStr.startsWith(jst.dateStr) && Number.isFinite(pop)) {
        hasTodayPop = true;
        if (pop > todayMaxPop) todayMaxPop = pop;
      }
      hourlyParsed.push({
        timeStr: tStr,
        hourLabel: `${tStr.slice(11, 13)}時`,
        epoch,
        temp: Number.isFinite(temp) ? Math.round(temp) : null,
        pop: Number.isFinite(pop) ? Math.round(pop) : 0,
        code
      });
    }

    const nowMs = Date.now();
    const curHourFloor = Date.parse(`${jst.dateStr}T${jst.hh}:00:00+09:00`);
    let startIdx = hourlyParsed.findIndex((h) => Number.isFinite(h.epoch) && h.epoch >= curHourFloor);
    if (startIdx < 0) startIdx = 0;

    // 3時間刻み 6スロット
    const slots3h = [];
    for (let step = 0; step < 6; step++) {
      const idx = startIdx + step * 3;
      const item = hourlyParsed[idx];
      if (!item) break;
      slots3h.push({
        hour: item.hourLabel,
        icon: wmoToShort(item.code),
        temp: item.temp !== null ? `${item.temp}°` : "--°",
        pop: `${item.pop}%`,
        popNum: item.pop,
        high: item.pop >= 50
      });
    }

    // これから3時間以内に precipitation_probability >= 50 があるか
    const limitMs = nowMs + 3 * 3600 * 1000;
    const rainWithin3h = hourlyParsed.some(
      (h) => Number.isFinite(h.epoch) && h.epoch >= curHourFloor && h.epoch <= limitMs && h.pop >= 50
    );

    return {
      currentTemp: Math.round(curTemp),
      currentCode: curCode,
      condition: wmoToCondition(curCode),
      todayMaxPop: hasTodayPop ? Math.round(todayMaxPop) : 0,
      slots3h,
      rainWithin3h
    };
  }

  async function fetchLocationWeather(loc, jst) {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${loc.lat}&longitude=${loc.lon}` +
      `&current=temperature_2m,weather_code&hourly=temperature_2m,precipitation_probability,weather_code` +
      `&timezone=Asia%2FTokyo&forecast_days=2`;
    // 一過性の通信失敗（片地点だけ「取得失敗」になる主因）で即エラーにせず、
    // 短い間隔を置いて最大3回まで試す。各回の打ち切りは従来どおり10秒。
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 900));
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 10000) : null;
      try {
        const res = await fetch(url, { signal: controller?.signal, cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        return parseOpenMeteoResponse(json, jst);
      } catch (error) {
        lastError = error;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    throw lastError || new Error("weather fetch failed");
  }

  async function refreshWeather(isManual = false) {
    const jst = getJstNow();
    // 片方の失敗で前回表示を残さないため、再取得開始時に loading へ戻す
    state.weather.kagoshima = { status: "loading", data: null };
    state.weather.hayato = { status: "loading", data: null };
    renderWeather();

    const [kagRes, hayRes] = await Promise.allSettled([
      fetchLocationWeather(WEATHER_LOCATIONS.kagoshima, jst),
      fetchLocationWeather(WEATHER_LOCATIONS.hayato, jst)
    ]);

    state.weather.kagoshima = kagRes.status === "fulfilled"
      ? { status: "ok", data: kagRes.value }
      : { status: "error", data: null };

    state.weather.hayato = hayRes.status === "fulfilled"
      ? { status: "ok", data: hayRes.value }
      : { status: "error", data: null };

    state.weather.fetchedAt = getJstNow().hmText;
    renderWeather();
    rebuildSpeechQueue(false);
    if (isManual) {
      const bothFail = state.weather.kagoshima.status === "error" && state.weather.hayato.status === "error";
      showToast(bothFail ? "天気を取得できませんでした" : "天気を更新しました");
    }
  }

  function isRainApproaching() {
    return Boolean(
      (state.weather.kagoshima.status === "ok" && state.weather.kagoshima.data?.rainWithin3h) ||
      (state.weather.hayato.status === "ok" && state.weather.hayato.data?.rainWithin3h)
    );
  }

  /* ============================================================
     9. セリフ（吹き出し）優先度キュー（短い敬語）
     ============================================================ */
  function buildNormalGreeting(jst) {
    const h = jst.hhNum;
    if (h >= 5 && h < 11) {
      return "おはようございます。本日の予定をご確認ください";
    }
    if (h >= 11 && h < 18) {
      return "お疲れさまです。午後の予定が近づいております";
    }
    return "お疲れさまでした。明日の準備はお済みですか";
  }

  function rebuildSpeechQueue(keepIndex = false) {
    const jst = getJstNow();
    const queue = [];

    // 1. 雨接近（これから3時間以内に降水確率50%以上）
    if (isRainApproaching()) {
      queue.push({
        id: "rain",
        label: "雨接近",
        text: "雨が近づいております。傘をお忘れなく"
      });
    }

    // 2. 依頼に「要確認（未回答）」あり
    if (hasUnansweredConfirm()) {
      queue.push({
        id: "confirm",
        label: "要確認",
        text: "ご確認いただきたい依頼がございます"
      });
    }

    // 3. 締切3日以内
    const nowMs = Date.now();
    const soonDeadline = getMergedDeadlines(nowMs).find(
      (dl) => Number.isFinite(dl.diffMs) && dl.diffMs >= 0 && dl.diffMs <= 3 * 86400000
    );
    if (soonDeadline) {
      const days = Math.max(0, Math.ceil(soonDeadline.diffMs / 86400000));
      const text = days === 0
        ? `${soonDeadline.title}の締切は本日です`
        // F-03: 文を短縮し、吹き出し2行に収まりやすくする
        : `${soonDeadline.title}の締切まで あと${days}日`;
      queue.push({
        id: "deadline",
        label: "締切",
        text
      });
    }

    // 4. 朝の案内（うみが毎朝書く当日セリフ。05:00〜11:30 のみ）
    const ds = umiData.dailySpeech;
    const hourFloat = jst.hhNum + jst.mmNum / 60;
    if (ds && ds.date === jst.dateStr && ds.text && hourFloat >= 5 && hourFloat < 11.5) {
      if (mainData.settings.speechFrequency !== "quiet" || queue.length === 0) {
        queue.push({
          id: "daily",
          label: "朝の案内",
          text: ds.text
        });
      }
    }

    // 5. 通常（時間帯別）
    if (mainData.settings.speechFrequency !== "quiet" || queue.length === 0) {
      queue.push({
        id: "normal",
        label: "通常",
        text: buildNormalGreeting(jst)
      });
    }

    const prevTopId = state.speechQueue[0]?.id;
    state.speechQueue = queue;
    if (!keepIndex || prevTopId !== queue[0]?.id || state.speechIndex >= queue.length) {
      state.speechIndex = 0;
    }
    renderSpeech();
  }

  function renderSpeech() {
    const badge = document.getElementById("speechBadge");
    const text = document.getElementById("speechText");
    const hint = document.getElementById("speechCycleHint");
    if (!badge || !text || !hint || state.speechQueue.length === 0) return;
    const item = state.speechQueue[state.speechIndex] || state.speechQueue[0];
    badge.textContent = item.label;
    badge.dataset.prio = item.id;
    // テキストが実際に変わった時だけ、ワイプ入場＋バッジのスナップで知らせる
    if (!REDUCED_MOTION && state.lastSpeechText !== undefined && state.lastSpeechText !== item.text) {
      text.classList.remove("speech-text--swap");
      badge.classList.remove("speech-badge--flash");
      void text.offsetWidth;
      text.classList.add("speech-text--swap");
      badge.classList.add("speech-badge--flash");
    }
    state.lastSpeechText = item.text;
    text.textContent = item.text;
    hint.textContent = `${state.speechIndex + 1}/${state.speechQueue.length}`;
  }

  /* ============================================================
     10. 実時刻クロック & 次の予定ストリップ
     ============================================================ */
  const clockHM = document.getElementById("clockHM");
  const clockSec = document.getElementById("clockSec");
  const inlineClockHM = document.getElementById("inlineClockHM");
  const inlineClockSec = document.getElementById("inlineClockSec");
  const headerDate = document.getElementById("headerDate");
  const clockFullDate = document.getElementById("clockFullDate");
  const ringSecArc = document.getElementById("ringSecArc");
  const RING_CIRCUMFERENCE = 2 * Math.PI * 108;
  const clockSrText = document.getElementById("clockSrText");

  /* ----- 時計オドメーター（単一ノード方式）
     静止時は各桁スロットにテキストノード1つだけを置く。隣桁の字面が
     DOM 上に存在しないため、フォント metrics や描画エンジン
     （FreeType / CoreText）の差に関係なく「隣桁の断片」は構造的に
     発生しない（旧ストリップ方式は字面ボックスのはみ出しで隣桁の
     底の線が見え、ピッチ拡大でも実機で再発したための移行）。
     切替時は 240ms（秒は 200ms）だけ旧桁＋新桁の2要素トラックを
     スライドさせ、完了後に単一ノードへ戻す。9→0 も同じ前進
     スライド。減少方向（例: 分の十の位 5→0）は下向きスライド。
     prefers-reduced-motion では即時切替（従来どおり）。 */
  const clockRollers = { hm: [], sec: [], hmColon: null, secColon: null };
  let lastSsNum = -1;
  function makeDigitRoller() {
    const win = document.createElement("span");
    win.className = "digit-slot";
    win.setAttribute("aria-hidden", "true");
    const cur = document.createElement("span");
    cur.className = "digit-cur";
    win.appendChild(cur);
    return { win, cur, track: null, timer: null, pos: -1 };
  }
  function makeColonWin() {
    const win = document.createElement("span");
    win.className = "digit-slot";
    win.setAttribute("aria-hidden", "true");
    const cur = document.createElement("span");
    cur.className = "digit-cur";
    cur.textContent = ":";
    win.appendChild(cur);
    return win;
  }
  function finalizeRoller(roller) {
    if (roller.timer) {
      clearTimeout(roller.timer);
      roller.timer = null;
    }
    if (!roller.track) return;
    const cur = document.createElement("span");
    cur.className = "digit-cur";
    cur.textContent = String(roller.pos);
    roller.track.replaceWith(cur);
    roller.cur = cur;
    roller.track = null;
  }
  function setRoller(roller, digit) {
    if (roller.pos === digit && !roller.track) return;
    if (roller.track) finalizeRoller(roller);
    const prev = roller.pos;
    roller.pos = digit;
    if (REDUCED_MOTION || prev < 0 || prev === digit) {
      roller.cur.textContent = String(digit);
      return;
    }
    const forward = digit > prev || (prev === 9 && digit === 0);
    const track = document.createElement("span");
    track.className = "digit-track";
    const first = document.createElement("span");
    const second = document.createElement("span");
    if (forward) {
      first.textContent = String(prev);
      second.textContent = String(digit);
    } else {
      first.textContent = String(digit);
      second.textContent = String(prev);
      track.classList.add("from-top");
    }
    track.append(first, second);
    roller.cur.replaceWith(track);
    roller.track = track;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => track.classList.add("go"));
    });
    roller.timer = setTimeout(() => finalizeRoller(roller), 320);
  }
  function buildClockRollers() {
    if (!clockHM || !clockSec) return;
    clockHM.textContent = "";
    const h1 = makeDigitRoller();
    const h2 = makeDigitRoller();
    clockRollers.hmColon = makeColonWin();
    const m1 = makeDigitRoller();
    const m2 = makeDigitRoller();
    clockHM.append(h1.win, h2.win, clockRollers.hmColon, m1.win, m2.win);
    clockRollers.hm = [h1, h2, m1, m2];
    clockSec.textContent = "";
    clockRollers.secColon = makeColonWin();
    const s1 = makeDigitRoller();
    const s2 = makeDigitRoller();
    clockSec.append(clockRollers.secColon, s1.win, s2.win);
    clockRollers.sec = [s1, s2];
  }

  /* ============================================================
     10b. flank（左右計器帯）— シートには無い情報だけを出す
     左＝期末試験・右＝冬休み＋AI残量。
     区切りの日付は学校カレンダーに基づく固定日、AI残量は巡回が
     dt_umi_hud_umi.aiUsage に書いた収集値（ページは読むだけ）
     ============================================================ */
  const FINALS_START_STR = "2027-01-25";
  const WINTER_START_STR = "2026-12-26";
  const flankFinalsDays = document.getElementById("flankFinalsDays");
  const flankWinterDays = document.getElementById("flankWinterDays");
  const flankAiCard = document.getElementById("flankAiCard");
  const flankAiRows = document.getElementById("flankAiRows");
  const flankAiAsOf = document.getElementById("flankAiAsOf");

  // リング拡張レイヤーの目盛りを生成（内周60分割＝秒刻み / 外周36分割＝10°刻み）
  (function buildRingTicks() {
    const NS = "http://www.w3.org/2000/svg";
    const build = (parent, count, rInner, rOuter, longEvery, wLong, wShort, opLong, opShort) => {
      if (!parent) return;
      for (let i = 0; i < count; i++) {
        const a = (i * (360 / count) * Math.PI) / 180;
        const isLong = i % longEvery === 0;
        const r1 = isLong ? rInner : rInner + (rOuter - rInner) * 0.45;
        const line = document.createElementNS(NS, "line");
        line.setAttribute("x1", (150 + r1 * Math.sin(a)).toFixed(1));
        line.setAttribute("y1", (150 - r1 * Math.cos(a)).toFixed(1));
        line.setAttribute("x2", (150 + rOuter * Math.sin(a)).toFixed(1));
        line.setAttribute("y2", (150 - rOuter * Math.cos(a)).toFixed(1));
        line.setAttribute("stroke", "#4cc9f0");
        line.setAttribute("stroke-width", isLong ? wLong : wShort);
        line.setAttribute("opacity", isLong ? opLong : opShort);
        parent.appendChild(line);
      }
    };
    build(document.getElementById("ringTicksInner"), 60, 114, 120, 5, 1.2, 0.8, 0.48, 0.22);
    build(document.getElementById("ringTicksOuter"), 36, 152, 158, 3, 1.2, 0.9, 0.45, 0.26);
  })();

  function updateFlankMinute(jst) {
    // 学期の区切りは実日付から計算する（捏造値ではなくカレンダー固定日までの実日数）
    const todayEpoch = parseJstEpoch(jst.dateStr, "00:00");
    const daysTo = (targetStr) =>
      Math.round((parseJstEpoch(targetStr, "00:00") - todayEpoch) / 86400000);
    // flank強化: 1桁の日数は先頭ゼロを減光表示する（クロノグラフ処理・桁揃え）
    const setFlankDays = (el, n) => {
      if (!el) return;
      const v = Math.max(0, n);
      el.innerHTML = v < 10 ? `<span class="flank-b-pad">0</span>${v}` : String(v);
    };
    const finalsDays = daysTo(FINALS_START_STR);
    const winterDays = daysTo(WINTER_START_STR);
    if (!state.flankBootDone) {
      state.flankBootDone = true;
      // 起動時だけ、実値の少し手前からカウントアップして計器のチャージ感を出す
      const animateDays = (elm, v) => {
        if (!elm) return;
        if (REDUCED_MOTION || v <= 0) {
          setFlankDays(elm, v);
          return;
        }
        const from = Math.max(0, v - 10);
        const startAt = performance.now() + 200;
        const step = (now) => {
          if (now < startAt) {
            setFlankDays(elm, from);
            requestAnimationFrame(step);
            return;
          }
          const p = Math.min(1, (now - startAt) / 300);
          setFlankDays(elm, Math.round(from + (v - from) * d3Expo(p)));
          if (p < 1) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      };
      animateDays(flankFinalsDays, finalsDays);
      animateDays(flankWinterDays, winterDays);
      return;
    }
    setFlankDays(flankFinalsDays, finalsDays);
    setFlankDays(flankWinterDays, winterDays);
  }

  // AI残量カード：umiData.aiUsage が無ければカード自体を出さない（取得不可を装わない）
  function renderFlankAiUsage() {
    if (!flankAiCard || !flankAiRows) return;
    const au = umiData.aiUsage;
    if (!au || !au.services.length) {
      flankAiCard.hidden = true;
      flankAiRows.textContent = "";
      state.lastAiSig = "";
      return;
    }
    // 同じ値では再描画しない（バー充填アニメの無駄な再生を防ぐ）
    const sig = au.services.map((s) => `${s.name}:${s.weeklyRemainingPct}`).join("|");
    if (state.lastAiSig === sig && !flankAiCard.hidden) return;
    state.lastAiSig = sig;
    flankAiRows.textContent = "";
    au.services.forEach((sv, rowIdx) => {
      const row = document.createElement("div");
      row.className = "flank-ai-row";
      const head = document.createElement("span");
      head.className = "flank-ai-head";
      const name = document.createElement("span");
      name.className = "flank-ai-name mono";
      name.textContent = sv.name.toUpperCase();
      const bar = document.createElement("span");
      bar.className = "flank-ai-bar";
      const fill = document.createElement("span");
      fill.className = "flank-ai-fill";
      if (sv.weeklyRemainingPct <= 20) fill.classList.add("is-low");
      // セグメント模様のピッチを保つため width を d3Soft でトゥイーンする（例外的に width 駆動）
      const targetPct = sv.weeklyRemainingPct;
      if (REDUCED_MOTION) {
        fill.style.width = `${targetPct}%`;
      } else {
        fill.style.width = "0%";
        const startAt = performance.now() + rowIdx * 40;
        const step = (now) => {
          if (now < startAt) {
            requestAnimationFrame(step);
            return;
          }
          const p = Math.min(1, (now - startAt) / 340);
          fill.style.width = `${(targetPct * d3Soft(p)).toFixed(1)}%`;
          if (p < 1) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }
      bar.appendChild(fill);
      const pct = document.createElement("span");
      pct.className = "flank-ai-pct mono";
      pct.textContent = `${sv.weeklyRemainingPct}%`;
      head.append(name, pct);
      row.append(head, bar);
      flankAiRows.appendChild(row);
    });
    if (flankAiAsOf) {
      const stale = au.updatedAt && (Date.now() - au.updatedAt > 6 * 3600 * 1000);
      const asOf = au.updatedAt ? formatEpochJst(au.updatedAt, getJstNow().dateStr) : "";
      // F-01: 「時点」を落として横幅に収める（意味は asOf の日時自体が持つ）
      flankAiAsOf.textContent = asOf ? `${asOf}${stale ? "・古い値" : ""}` : "";
    }
    flankAiCard.hidden = false;
  }

  function syncScheduleWithClock(jst) {
    const nowMin = jst.totalMin;
    const mergedToday = getDayMergedSchedule(jst.dateStr, jst.wdJp);

    let activeEvent = null;
    let nextEvent = null;
    let secondEvent = null;

    for (const ev of mergedToday) {
      if (ev.startMin === null) continue;
      const endMin = ev.endMin !== null ? ev.endMin : ev.startMin + 60;
      if (!activeEvent && nowMin >= ev.startMin && nowMin < endMin) {
        activeEvent = ev;
      } else if (nowMin < ev.startMin) {
        if (!nextEvent) nextEvent = ev;
        else if (!secondEvent) secondEvent = ev;
      }
    }

    const upcomingDeadlines = getMergedDeadlines(Date.now()).filter(
      (dl) => Number.isFinite(dl.diffMs) && dl.diffMs > 0
    );
    const nearestDeadline = upcomingDeadlines[0] || null;

    const nextTagEl = document.getElementById("nextTag");
    const nextTimeEl = document.getElementById("nextTime");
    const nextTitleEl = document.getElementById("nextTitle");
    const nextRemainEl = document.getElementById("nextRemain");
    const nextSecTimeEl = document.getElementById("nextSecondaryTime");
    const nextSecTitleEl = document.getElementById("nextSecondaryTitle");
    const nextSecTagEl = document.getElementById("nextSecondaryTag");

    if (activeEvent) {
      const left = Math.max(1, (activeEvent.endMin || activeEvent.startMin + 60) - nowMin);
      nextTagEl.textContent = "NOW";
      nextTimeEl.textContent = activeEvent.time;
      nextTitleEl.textContent = activeEvent.title;
      nextRemainEl.textContent = `進行中 残${formatRemainMinutes(left).replace(/^あと/, "")}`;
      nextRemainEl.dataset.urgent = String(left <= 15);
    } else if (nextEvent) {
      const diff = nextEvent.startMin - nowMin;
      nextTagEl.textContent = "NEXT";
      nextTimeEl.textContent = nextEvent.time;
      nextTitleEl.textContent = nextEvent.title;
      nextRemainEl.textContent = formatRemainMinutes(diff);
      nextRemainEl.dataset.urgent = String(diff <= 15);
    } else {
      const tomorrowStr = addDaysToDateStr(jst.dateStr, 1);
      const tomorrowWd = WEEKDAYS_JP[(jst.wdIdx + 1) % 7];
      const tomorrowEvents = getDayMergedSchedule(tomorrowStr, tomorrowWd);
      const tomorrowFirst = tomorrowEvents[0] || null;
      nextTagEl.textContent = "NEXT";
      nextTimeEl.textContent = tomorrowFirst ? tomorrowFirst.time : "--:--";
      nextTitleEl.textContent = tomorrowFirst
        ? `明日(${tomorrowWd}) ${tomorrowFirst.title}`
        : `明日(${tomorrowWd}) の予定なし`;
      nextRemainEl.textContent = "本日終了";
      nextRemainEl.dataset.urgent = "false";
    }

    // PC補助行：次点予定または直近締切カウントダウン
    const secondaryEvent = activeEvent ? nextEvent : secondEvent;
    if (nearestDeadline && (!secondaryEvent || nearestDeadline.diffMs <= 3 * 86400000)) {
      nextSecTimeEl.textContent = formatDeadlineBadge(nearestDeadline, jst.dateStr);
      nextSecTitleEl.textContent = nearestDeadline.title;
      nextSecTagEl.textContent = "締切";
    } else if (secondaryEvent) {
      nextSecTimeEl.textContent = secondaryEvent.time;
      nextSecTitleEl.textContent = secondaryEvent.title;
      nextSecTagEl.textContent = KIND_LABELS[secondaryEvent.kind] || "予定";
    } else {
      nextSecTimeEl.textContent = "--:--";
      nextSecTitleEl.textContent = "後続の予定なし";
      nextSecTagEl.textContent = "予定";
    }

    renderTodayTimetable(jst);
  }

  let clockTimerId = null;
  function updateClock() {
    const jst = getJstNow();
    // 主時計はオドメーター（変わった桁だけが転がる）。ヘッダーの小型時計は従来どおりテキスト
    if (clockRollers.hm.length === 4) {
      setRoller(clockRollers.hm[0], Number(jst.hh[0]));
      setRoller(clockRollers.hm[1], Number(jst.hh[1]));
      setRoller(clockRollers.hm[2], Number(jst.mm[0]));
      setRoller(clockRollers.hm[3], Number(jst.mm[1]));
      setRoller(clockRollers.sec[0], Number(jst.ss[0]));
      setRoller(clockRollers.sec[1], Number(jst.ss[1]));
    } else {
      clockHM.textContent = jst.hmText;
      clockSec.textContent = jst.secText;
    }
    inlineClockHM.textContent = jst.hmText;
    inlineClockSec.textContent = jst.secText;
    headerDate.textContent = `${jst.month}/${jst.day} (${jst.wdJp})`;
    clockFullDate.textContent = `${jst.year}.${String(jst.month).padStart(2, "0")}.${String(jst.day).padStart(2, "0")} ${WEEKDAYS_EN[jst.wdIdx]} JST`;

    // 分の切り替わり：読み上げ用テキスト更新＋コロンのワンショット脈動
    if (state.lastClockMinuteKey !== jst.minuteKey) {
      state.lastClockMinuteKey = jst.minuteKey;
      if (clockSrText) clockSrText.textContent = `${jst.hhNum}時${jst.mmNum}分`;
      if (!REDUCED_MOTION) {
        [clockRollers.hmColon, clockRollers.secColon].forEach((c) => {
          if (!c) return;
          c.classList.remove("colon-pulse");
          void c.offsetWidth;
          c.classList.add("colon-pulse");
        });
      }
    }

    const progress = jst.ssNum / 60;
    const offset = RING_CIRCUMFERENCE * (1 - progress);
    if (jst.ssNum === 0 && lastSsNum > 0) {
      // 59→0 の巻き戻しは transition を切って即リセット（逆回転させない）
      ringSecArc.style.transition = "none";
      ringSecArc.style.strokeDashoffset = offset.toFixed(2);
      void ringSecArc.getBoundingClientRect();
      ringSecArc.style.transition = "";
    } else {
      ringSecArc.style.strokeDashoffset = offset.toFixed(2);
    }
    lastSsNum = jst.ssNum;

    if (state.lastFlankMinuteKey !== jst.minuteKey) {
      state.lastFlankMinuteKey = jst.minuteKey;
      updateFlankMinute(jst);
    }

    if (state.lastScheduleMinuteKey !== jst.minuteKey) {
      state.lastScheduleMinuteKey = jst.minuteKey;
      syncScheduleWithClock(jst);
    }
    if (state.lastSpeechHourKey !== jst.hourKey) {
      state.lastSpeechHourKey = jst.hourKey;
      rebuildSpeechQueue(true);
    }
  }

  function scheduleClockTick() {
    clearTimeout(clockTimerId);
    const delay = 1000 - (Date.now() % 1000) + 12;
    clockTimerId = setTimeout(() => {
      updateClock();
      scheduleClockTick();
    }, delay);
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      updateClock();
      scheduleClockTick();
    }
  });

  /* ============================================================
     11. 各シートの描画関数
     ============================================================ */
  function renderWeather() {
    const kag = state.weather.kagoshima;
    const hay = state.weather.hayato;

    // テレメトリゲージ上部 2地点
    const kagTempEl = document.getElementById("weatherKagoshimaTemp");
    const kagPopEl = document.getElementById("weatherKagoshimaPop");
    const hayTempEl = document.getElementById("weatherHayatoTemp");
    const hayPopEl = document.getElementById("weatherHayatoPop");

    // F-04: 失敗時は項目に is-error を付け、降水確率欄を畳んで2地点とも収める
    const kagItem = kagTempEl.closest(".weather-city-item");
    const hayItem = hayTempEl.closest(".weather-city-item");
    if (kag.status === "ok" && kag.data) {
      kagTempEl.textContent = `${kag.data.currentTemp}°`;
      kagPopEl.textContent = `${kag.data.todayMaxPop}%`;
      kagItem?.classList.remove("is-error");
    } else if (kag.status === "error") {
      kagTempEl.textContent = "取得失敗";
      kagPopEl.textContent = "";
      kagItem?.classList.add("is-error");
    } else {
      kagTempEl.textContent = "--°";
      kagPopEl.textContent = "--%";
      kagItem?.classList.remove("is-error");
    }

    if (hay.status === "ok" && hay.data) {
      hayTempEl.textContent = `${hay.data.currentTemp}°`;
      hayPopEl.textContent = `${hay.data.todayMaxPop}%`;
      hayItem?.classList.remove("is-error");
    } else if (hay.status === "error") {
      hayTempEl.textContent = "取得失敗";
      hayPopEl.textContent = "";
      hayItem?.classList.add("is-error");
    } else {
      hayTempEl.textContent = "--°";
      hayPopEl.textContent = "--%";
      hayItem?.classList.remove("is-error");
    }

    // ゲージバー・PC推移（設定の主地点を使用。失敗時は空表示で他地点で埋めない）
    const primaryKey = mainData.settings.weatherLocation === "hayato" ? "hayato" : "kagoshima";
    const primary = state.weather[primaryKey];
    const gaugeBar = document.getElementById("weatherGaugeBar");
    const pcTimeline = document.getElementById("weatherPcTimeline");

    // ゲージのモーション状態：取得中は chase、取得完了の瞬間だけ charge、失敗の瞬間だけ枠シェイク
    const prevPrimaryStatus = state.prevPrimaryStatus;
    if (gaugeBar) {
      gaugeBar.classList.toggle("gauge--loading", primary.status === "loading" && !REDUCED_MOTION);
      if (primary.status === "ok" && prevPrimaryStatus && prevPrimaryStatus !== "ok" && !REDUCED_MOTION) {
        gaugeBar.classList.remove("gauge--charge");
        void gaugeBar.offsetWidth;
        gaugeBar.classList.add("gauge--charge");
        setTimeout(() => gaugeBar.classList.remove("gauge--charge"), 700);
      }
      if (primary.status === "error" && prevPrimaryStatus !== "error" && !REDUCED_MOTION) {
        const frame = document.getElementById("weatherTriggerBtn")?.closest(".hud-frame");
        if (frame) {
          frame.classList.remove("frame--shake");
          void frame.offsetWidth;
          frame.classList.add("frame--shake");
        }
      }
    }
    state.prevPrimaryStatus = primary.status;

    if (primary.status === "ok" && primary.data && primary.data.slots3h.length > 0) {
      const segFrag = document.createDocumentFragment();
      primary.data.slots3h.slice(0, 6).forEach((s, idx) => {
        const level = Math.max(0.18, Math.min(1, s.popNum / 100));
        const seg = el("span", {
          className: "weather-gauge-seg",
          dataset: s.high ? { rain: "high" } : {}
        });
        // カスタムプロパティは Object.assign では効かないため setProperty で入れる
        if (!s.high) seg.style.setProperty("--seg-level", level.toFixed(2));
        seg.style.setProperty("--i", String(idx));
        segFrag.appendChild(seg);
      });
      gaugeBar.replaceChildren(segFrag);

      const pcFrag = document.createDocumentFragment();
      primary.data.slots3h.slice(0, 4).forEach((s) => {
        pcFrag.appendChild(el("div", { className: "weather-pc-slot" }, [
          el("span", { text: s.hour }),
          el("strong", { text: s.temp }),
          el("span", { style: s.high ? { color: "var(--hud-danger)" } : {}, text: s.pop })
        ]));
      });
      pcTimeline.replaceChildren(pcFrag);
    } else {
      // F-04: 取得失敗時はダミーの残骸バーを出さない（読込中だけスケルトンとして残す）
      const segFrag = document.createDocumentFragment();
      if (primary.status !== "error") {
        for (let i = 0; i < 6; i++) {
          const seg = el("span", { className: "weather-gauge-seg" });
          seg.style.setProperty("--seg-level", "0.12");
          seg.style.setProperty("--i", String(i));
          segFrag.appendChild(seg);
        }
      }
      gaugeBar.replaceChildren(segFrag);
      pcTimeline.replaceChildren(
        el("div", {
          className: "weather-pc-slot",
          style: { gridColumn: "1 / -1", color: "var(--hud-muted)" },
          text: primary.status === "error" ? "取得できませんでした" : "取得中…"
        })
      );
    }

    // 天気シート詳細（2地点独立描画）
    const updatedChip = document.getElementById("weatherUpdatedChip");
    if (kag.status === "loading" && hay.status === "loading") {
      updatedChip.textContent = "取得中…";
    } else if (state.weather.fetchedAt) {
      updatedChip.textContent = `${state.weather.fetchedAt}更新`;
    }

    const renderCityDetail = (locState, ids) => {
      const card = document.getElementById(ids.card);
      const condEl = document.getElementById(ids.cond);
      const tempEl = document.getElementById(ids.temp);
      const metaEl = document.getElementById(ids.meta);
      const subEl = document.getElementById(ids.sub);
      const gridEl = document.getElementById(ids.grid);

      if (locState.status === "ok" && locState.data) {
        const d = locState.data;
        card.style.borderColor = d.rainWithin3h ? "var(--hud-border-danger)" : "";
        condEl.className = `pill-tag ${d.rainWithin3h ? "pill-tag--danger" : ""} mono`;
        condEl.textContent = d.rainWithin3h ? "雨接近" : d.condition;
        tempEl.textContent = `${d.currentTemp}°C`;
        metaEl.textContent = `今日最大降水 ${d.todayMaxPop}% · ${d.condition}`;
        subEl.style.color = d.rainWithin3h ? "var(--hud-danger)" : "";
        subEl.textContent = d.rainWithin3h ? "3時間以内に降水確率50%以上" : "気温 / 降水確率";

        const frag = document.createDocumentFragment();
        d.slots3h.forEach((s) => {
          frag.appendChild(el("div", {
            className: "weather-3h-cell",
            dataset: s.high ? { rain: "high" } : {}
          }, [
            el("span", { style: { color: "var(--hud-muted)" }, text: s.hour }),
            el("span", { text: s.icon }),
            el("strong", { style: { color: "var(--hud-text)" }, text: s.temp }),
            el("span", { style: { color: s.high ? "var(--hud-danger)" : "var(--hud-cyan)" }, text: s.pop })
          ]));
        });
        gridEl.replaceChildren(frag);
      } else if (locState.status === "error") {
        card.style.borderColor = "var(--hud-border-danger)";
        condEl.className = "pill-tag pill-tag--danger mono";
        condEl.textContent = "取得失敗";
        tempEl.textContent = "--";
        metaEl.textContent = "取得できませんでした";
        subEl.style.color = "var(--hud-danger)";
        subEl.textContent = "取得できませんでした";
        gridEl.replaceChildren(
          el("div", {
            className: "hud-empty",
            style: { gridColumn: "1 / -1" },
            text: "取得できませんでした"
          })
        );
      } else {
        card.style.borderColor = "";
        condEl.className = "pill-tag pill-tag--muted mono";
        condEl.textContent = "取得中";
        tempEl.textContent = "--°C";
        metaEl.textContent = "取得中…";
        subEl.style.color = "";
        subEl.textContent = "気温 / 降水確率";
        gridEl.replaceChildren(
          el("div", {
            className: "hud-empty",
            style: { gridColumn: "1 / -1" },
            text: "取得中…"
          })
        );
      }
    };

    renderCityDetail(kag, {
      card: "weatherCardKagoshima",
      cond: "weatherCondKagoshima",
      temp: "weatherTempKagoshima",
      meta: "weatherMetaKagoshima",
      sub: "weatherKagoshimaSub",
      grid: "weatherKagoshimaGrid"
    });
    renderCityDetail(hay, {
      card: "weatherCardHayato",
      cond: "weatherCondHayato",
      temp: "weatherTempHayato",
      meta: "weatherMetaHayato",
      sub: "weatherHayatoSub",
      grid: "weatherHayatoGrid"
    });
  }

  function renderAbsenceRisks() {
    const risks = computeAbsenceRisks();
    const limitCount = risks.filter((r) => r.remain === 0).length;
    const metaEl = document.getElementById("absenceLimitMeta");
    metaEl.textContent = limitCount > 0 ? `上限 ${limitCount}科目` : "上限なし";

    const riskGrid = document.getElementById("absenceRiskGrid");
    const frag = document.createDocumentFragment();
    risks.forEach((item, cardIdx) => {
      const remText = item.remain === 0 ? "! 上限" : `残${item.remain}`;
      const segs = Array.from({ length: 10 }, (_, idx) => {
        // danger/limit の最終点灯セグメントだけ、開いた直後に2回脈動して危険を知らせる
        const isCritical = idx === item.segments - 1 && (item.level === "danger" || item.level === "limit");
        const seg = el("span", {
          className: `risk-seg${isCritical ? " risk-seg--critical" : ""}`,
          dataset: { on: idx < item.segments }
        });
        seg.style.setProperty("--i", String(idx));
        return seg;
      });
      const card = el("article", { className: "risk-card", dataset: { level: item.level } }, [
        el("div", { className: "risk-card-top" }, [
          el("span", { className: "risk-subj", title: item.subject, text: item.subject }),
          el("span", { className: "risk-rem mono", text: remText })
        ]),
        el("div", { className: "risk-slits", attrs: { "aria-label": `欠課時数 上限の${Math.round(item.ratio * 100)}%使用（10目盛り中${item.segments}）` } }, segs),
        el("div", { className: "risk-sub mono" }, [
          el("span", { text: `欠課 ${item.totalLoss}/${item.limit}時数` }),
          el("span", { text: item.remain === 0 ? "上限到達" : `あと${item.remain}回まで` })
        ])
      ]);
      card.style.setProperty("--card-i", String(Math.min(cardIdx, 7)));
      frag.appendChild(card);
    });
    riskGrid.replaceChildren(frag);
  }

  function renderDeadlines() {
    const jst = getJstNow();
    // 「直近の締切」には今日以降のものだけを出す（過去分は期限超過のまま永久に先頭を占有するため）。
    // 同一 id の重複もここで落とす。getMergedDeadlines 自体はホーム側の表示でも使うので変更しない。
    const todayStart = parseJstEpoch(jst.dateStr, "00:00");
    const seenIds = new Set();
    const list = getMergedDeadlines(Date.now()).filter((d) => {
      if (Number.isFinite(d.dueEpoch) && d.dueEpoch < todayStart) return false;
      if (seenIds.has(d.id)) return false;
      seenIds.add(d.id);
      return true;
    });
    document.getElementById("deadlineCountMeta").textContent = `${list.length}件`;

    const deadlineList = document.getElementById("deadlineList");
    const frag = document.createDocumentFragment();
    if (list.length === 0) {
      frag.appendChild(el("li", { className: "hud-empty", text: "登録されている締切はありません" }));
    } else {
      list.forEach((d) => {
        const urgent = Number.isFinite(d.diffMs) && d.diffMs <= 24 * 3600 * 1000;
        const badgeText = formatDeadlineBadge(d, jst.dateStr);
        const rightChildren = [
          el("span", {
            className: `pill-tag ${urgent ? "pill-tag--danger" : "pill-tag--muted"} mono`,
            text: badgeText
          })
        ];
        if (d.source === "hud") {
          rightChildren.push(el("button", {
            type: "button",
            className: "row-action-btn row-action-btn--danger",
            dataset: { deleteSchedule: d.id },
            attrs: { "aria-label": `${d.title}を削除` },
            text: "削除"
          }));
        }
        frag.appendChild(el("li", {
          className: `hud-row${urgent ? " hud-row--danger" : ""}`
        }, [
          el("div", { className: "row-main" }, [
            el("span", { className: "row-title", text: d.title }),
            el("span", { className: "row-sub", text: `${d.sub}${d.date ? ` · ${d.date} ${d.time}` : ""}` })
          ]),
          el("div", { className: "row-right" }, rightChildren)
        ]));
      });
    }
    deadlineList.replaceChildren(frag);
  }

  function renderTodayTimetable(jst = getJstNow()) {
    const todayList = document.getElementById("todayTimetableList");
    const slots = getDayClassSlots(jst.wdJp);
    const todayAtt = mainData.attendance[jst.dateStr] || null;
    const nowMin = jst.totalMin;
    const frag = document.createDocumentFragment();

    if (slots.length === 0) {
      frag.appendChild(el("li", { className: "hud-empty", text: `本日（${jst.wdJp}）の授業はありません` }));
    } else {
      let foundNext = false;
      slots.forEach((slot) => {
        let isCurrent = false;
        let statusLabel = "予定";
        if (nowMin >= slot.endMin) {
          if (!slot.isHR && todayAtt) {
            const pState = todayAtt.type === "partial"
              ? (todayAtt.periods?.[String(slot.period)] || "present")
              : todayAtt.type;
            statusLabel = ATTEND_LABELS[pState] || "終了";
          } else {
            statusLabel = "終了";
          }
        } else if (nowMin >= slot.startMin && nowMin < slot.endMin) {
          isCurrent = true;
          statusLabel = "受講中";
        } else if (!foundNext) {
          foundNext = true;
          isCurrent = true;
          statusLabel = "次の講義";
        }
        frag.appendChild(el("li", { className: `hud-row${isCurrent ? " hud-row--active" : ""}` }, [
          el("div", { className: "row-main" }, [
            el("span", { className: "row-title" }, [
              el("span", { className: "mono", style: { color: "var(--hud-cyan)", marginRight: "6px" }, text: slot.periodLabel }),
              slot.subject
            ]),
            el("span", { className: "row-sub mono", text: slot.time })
          ]),
          el("span", { className: `pill-tag ${isCurrent ? "" : "pill-tag--muted"}`, text: statusLabel })
        ]));
      });
    }
    todayList.replaceChildren(frag);
  }

  function initWeekdayPills() {
    const pillsEl = document.getElementById("weekdayPills");
    const frag = document.createDocumentFragment();
    WEEK_ORDER.forEach((day) => {
      frag.appendChild(el("button", {
        type: "button",
        className: "weekday-pill",
        dataset: { weekday: day },
        attrs: { "aria-pressed": String(day === state.selectedWeekday) },
        text: day
      }));
    });
    pillsEl.replaceChildren(frag);
  }

  function updateWeekdayPillsState() {
    document.querySelectorAll("#weekdayPills [data-weekday]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.weekday === state.selectedWeekday));
    });
  }

  function renderWeekSchedule() {
    const jst = getJstNow();
    const weekMap = getWeekDateMap(jst);
    const targetDate = weekMap[state.selectedWeekday] || jst.dateStr;
    const schedDateInput = document.getElementById("schedDateInput");
    if (schedDateInput && document.getElementById("scheduleAddForm").hidden) {
      schedDateInput.value = targetDate;
    }

    const items = getDayMergedSchedule(targetDate, state.selectedWeekday);
    const weekList = document.getElementById("weekScheduleList");
    const frag = document.createDocumentFragment();
    if (items.length === 0) {
      frag.appendChild(el("li", {
        className: "hud-empty",
        text: `${formatDateJp(targetDate)} の予定はありません`
      }));
    } else {
      items.forEach((ev) => {
        const rightChildren = [
          el("span", { className: "pill-tag pill-tag--muted mono", text: ev.time })
        ];
        if (ev.source === "hud") {
          rightChildren.push(el("button", {
            type: "button",
            className: "row-action-btn row-action-btn--danger",
            dataset: { deleteSchedule: ev.id },
            attrs: { "aria-label": `${ev.title}を削除` },
            text: "削除"
          }));
        }
        frag.appendChild(el("li", { className: "hud-row" }, [
          el("div", { className: "row-main" }, [
            el("span", { className: "row-title", text: ev.title }),
            el("span", { className: "row-sub", text: ev.sub })
          ]),
          el("div", { className: "row-right" }, rightChildren)
        ]));
      });
    }
    weekList.replaceChildren(frag);
  }

  function renderFinance() {
    const data = loadHouseholdData();
    const chip = document.getElementById("financeSyncChip");
    const emptyEl = document.getElementById("financeEmptyState");
    const contentEl = document.getElementById("financeContent");

    if (!data) {
      chip.textContent = "Muse連携待ち";
      emptyEl.hidden = false;
      contentEl.hidden = true;
      return;
    }

    // F-11: チップは当日でも日付入り（M/D HH:MM）に統一する
    const updatedStr = formatEpochJst(data.updatedAt, "");
    chip.textContent = updatedStr ? `Muse連携 ${updatedStr}` : "Muse連携";
    emptyEl.hidden = true;
    contentEl.hidden = false;

    // F-05追加: 欠損値（null/空文字）を Number() で ¥0 に化けさせない
    const toAmount = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));
    const totalOut = toAmount(data.totalOut);
    const totalIn = toAmount(data.totalIn);
    const prevOut = toAmount(data.prevMonthOut);
    const monthLabel = typeof data.month === "string" && data.month ? `${data.month} 支出合計` : "今月の支出合計";
    document.getElementById("finMonthLabel").textContent = monthLabel;
    const finTotalEl = document.getElementById("finTotalOut");
    if (Number.isFinite(totalOut)) {
      // 支出合計は d3Expo でカウントアップ（桁が増減しても表示値から滑らかに引き継ぐ）
      countUpTo(finTotalEl, totalOut, 360, (v) => formatYen(Math.round(v)));
    } else {
      finTotalEl._countVal = NaN;
      finTotalEl.textContent = "--";
    }

    const diffEl = document.getElementById("finPrevDiff");
    const meterEl = document.getElementById("finMeterFill");
    if (Number.isFinite(totalOut) && Number.isFinite(prevOut) && prevOut > 0) {
      const diff = totalOut - prevOut;
      // F-05: -0.0% を出さないよう正規化する
      const pctRaw = (diff / prevOut) * 100;
      const pct = (Math.abs(pctRaw) < 0.05 ? 0 : pctRaw).toFixed(1);
      diffEl.textContent = `前月比 ${formatYen(diff, true)} (${diff > 0 ? "+" : ""}${pct}%)`;
      diffEl.dataset.over = String(diff > 0);
      // F-05: バーは 0–200% スケール（中央の目盛り＝前月100%）。赤は前月の150%以上の時だけ
      const ratioPct = Math.max(0, Math.min(200, Math.round((totalOut / prevOut) * 100)));
      // 充填は transform（scaleX）で。width の毎フレーム書換えはレイアウト再計算になるため
      meterEl.style.transform = `scaleX(${(ratioPct / 200).toFixed(3)})`;
      meterEl.className = `meter-fill${ratioPct >= 150 ? " meter-fill--danger" : ""}`;
    } else {
      diffEl.textContent = "";
      diffEl.dataset.over = "false";
      meterEl.style.transform = "scaleX(0)";
      meterEl.className = "meter-fill";
    }

    document.getElementById("finIncomeMeta").textContent = Number.isFinite(totalIn)
      ? `収入 ${formatYen(totalIn)}`
      : "収入 --";
    document.getElementById("finPrevMeta").textContent = Number.isFinite(prevOut)
      ? `前月支出 ${formatYen(prevOut)}`
      : "前月支出 --";

    // うみ付箋（実データ要約・捏造なし）
    const stickyWrap = document.getElementById("financeStickyWrap");
    const stickyText = document.getElementById("financeStickyText");
    if (Number.isFinite(totalOut) && Number.isFinite(prevOut) && prevOut > 0) {
      const diff = totalOut - prevOut;
      stickyWrap.hidden = false;
      // F-05追加: 同額のときは「¥0抑えられております」と言わない
      stickyText.textContent = diff === 0
        ? "今月の支出は前月と同額です。"
        : diff < 0
          ? `今月の支出は前月より${formatYen(Math.abs(diff))}抑えられております。`
          : `今月の支出は前月より${formatYen(diff)}増えております。内訳をご確認ください。`;
    } else if (Number.isFinite(totalOut)) {
      stickyWrap.hidden = false;
      stickyText.textContent = `今月の支出合計は${formatYen(totalOut)}です。`;
    } else {
      stickyWrap.hidden = true;
    }

    // カテゴリ別内訳
    const categories = Array.isArray(data.categories) ? data.categories : [];
    document.getElementById("finCatMeta").textContent = `${categories.length}件`;
    const catEl = document.getElementById("financeCategoryBars");
    const catFrag = document.createDocumentFragment();
    if (categories.length === 0) {
      catFrag.appendChild(el("div", { className: "hud-empty", text: "カテゴリ別内訳データはありません" }));
    } else {
      const denom = Number.isFinite(totalOut) && totalOut > 0
        ? totalOut
        : Math.max(1, ...categories.map((c) => Math.abs(Number(c.amount) || 0)));
      categories.forEach((cat) => {
        const amt = Number(cat.amount) || 0;
        // 割合は丸めず小2桁まで使い、0でないカテゴリのバーは最低 2px
        // 見えるようにする（旧: 整数丸めで 0.5% 未満のバーが消えた）
        const pct = Math.max(0, Math.min(100, (Math.abs(amt) / denom) * 100));
        catFrag.appendChild(el("div", { className: "cat-row" }, [
          el("span", { text: String(cat.name || "その他") }),
          el("div", { className: "meter-track", attrs: { "aria-hidden": "true" } }, [
            el("div", { className: "meter-fill", style: { width: pct > 0 ? `max(${pct.toFixed(2)}%, 2px)` : "0%" } })
          ]),
          el("span", { className: "cat-amount mono", text: formatYen(amt) })
        ]));
      });
    }
    catEl.replaceChildren(catFrag);

    // 資産タブ
    renderFinanceAssets(data);

    // 明細検索タブ
    const txs = Array.isArray(data.transactions) ? data.transactions : [];
    const uniqueCats = ["すべて", ...Array.from(new Set(txs.map((t) => String(t.category || "")).filter(Boolean)))];
    if (!uniqueCats.includes(state.finCategory)) state.finCategory = "すべて";
    const filterWrap = document.getElementById("finCategoryFilters");
    const filterFrag = document.createDocumentFragment();
    uniqueCats.forEach((cat) => {
      filterFrag.appendChild(el("button", {
        type: "button",
        className: "mini-chip-btn",
        dataset: { finCat: cat },
        attrs: { "aria-pressed": String(cat === state.finCategory) },
        text: cat
      }));
    });
    filterWrap.replaceChildren(filterFrag);
    renderFinanceTxList(data);
  }

  function renderFinanceAssets(data = loadHouseholdData()) {
    const totalAssetsEl = document.getElementById("totalAssetsValue");
    const maskBtn = document.getElementById("maskAssetsBtn");
    const assetsList = document.getElementById("assetsList");
    if (!data) return;

    const total = Number(data.totalAssets);
    totalAssetsEl.textContent = state.maskAssets
      ? "¥•••,•••"
      : (Number.isFinite(total) ? formatYen(total) : "--");
    maskBtn.textContent = state.maskAssets ? "残高を表示" : "残高を隠す";
    maskBtn.setAttribute("aria-pressed", String(state.maskAssets));

    const accounts = Array.isArray(data.accounts) ? data.accounts : [];
    const frag = document.createDocumentFragment();
    if (accounts.length === 0) {
      frag.appendChild(el("li", { className: "hud-empty", text: "口座データはありません" }));
    } else {
      accounts.forEach((acc) => {
        frag.appendChild(el("li", { className: "hud-row" }, [
          el("div", { className: "row-main" }, [
            el("span", { className: "row-title", text: String(acc.name || "口座") })
          ]),
          el("span", {
            className: "mono",
            style: { fontWeight: "700" },
            text: state.maskAssets ? "¥••,•••" : formatYen(acc.balance)
          })
        ]));
      });
    }
    assetsList.replaceChildren(frag);
  }

  function renderFinanceTxList(data = loadHouseholdData()) {
    const txList = document.getElementById("financeTxList");
    const resultCount = document.getElementById("finResultCount");
    const clearBtn = document.getElementById("finClearSearchBtn");
    if (!data) return;

    const txs = Array.isArray(data.transactions) ? data.transactions : [];
    const q = state.finQuery.trim().toLowerCase();
    const filtered = txs.filter((tx) => {
      const cat = String(tx.category || "");
      const catOk = state.finCategory === "すべて" || cat === state.finCategory;
      const hay = `${tx.name || ""} ${cat} ${tx.note || ""} ${tx.date || ""}`.toLowerCase();
      return catOk && (!q || hay.includes(q));
    });

    resultCount.textContent = data.truncated
      ? `該当 ${filtered.length}件 · 直近${Number(data.returnedCount) || filtered.length}件のみ表示（全${Number(data.totalCount) || "?"}件）`
      : `該当 ${filtered.length}件`;
    clearBtn.hidden = !(q || state.finCategory !== "すべて");

    const frag = document.createDocumentFragment();
    if (filtered.length === 0) {
      frag.appendChild(el("li", {
        className: "hud-empty",
        text: txs.length === 0 ? "明細データはありません" : "該当する明細はありません"
      }));
    } else {
      filtered.forEach((tx) => {
        const amt = Number(tx.amount) || 0;
        const isIncome = amt > 0;
        const subParts = [];
        if (tx.category) subParts.push(tx.category);
        if (tx.note) subParts.push(tx.note);
        frag.appendChild(el("li", { className: "hud-row" }, [
          el("div", { className: "row-main" }, [
            el("span", { className: "row-title", text: String(tx.name || "明細") }),
            el("span", { className: "row-sub" }, [
              el("span", { className: "mono", text: String(tx.date || "") }),
              subParts.length > 0 ? ` · ${subParts.join(" · ")}` : ""
            ])
          ]),
          el("span", {
            className: "mono",
            style: { fontWeight: "700", color: isIncome ? "var(--hud-cyan)" : "var(--hud-text)" },
            text: formatYen(amt, true)
          })
        ]));
      });
    }
    txList.replaceChildren(frag);
  }

  function renderDiary() {
    const list = document.getElementById("diaryList");
    const sorted = [...mainData.diary].sort((a, b) => {
      const cmp = String(b.date || "").localeCompare(String(a.date || ""));
      if (cmp !== 0) return cmp;
      return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
    });
    document.getElementById("diaryCountMeta").textContent = `${sorted.length}件`;

    const frag = document.createDocumentFragment();
    if (sorted.length === 0) {
      frag.appendChild(el("li", { className: "hud-empty", text: "日記はまだありません" }));
    } else {
      sorted.forEach((entry) => {
        const children = [
          el("div", { className: "sec-head", style: { margin: "0" } }, [
            el("span", { className: "sec-meta mono", text: formatDateJp(entry.date) }),
            el("div", { className: "row-actions" }, [
              el("button", {
                type: "button",
                className: "row-action-btn",
                dataset: { editDiary: entry.id },
                text: "編集"
              }),
              el("button", {
                type: "button",
                className: "row-action-btn row-action-btn--danger",
                dataset: { deleteDiary: entry.id },
                text: "削除"
              })
            ])
          ])
        ];
        if (entry.title) {
          children.push(el("strong", { style: { fontSize: "13px" }, text: entry.title }));
        }
        children.push(el("p", { className: "diary-prose", text: entry.body || "" }));
        frag.appendChild(el("li", { className: "diary-entry" }, children));
      });
    }
    list.replaceChildren(frag);
  }

  function resolvePostReply(p) {
    if (p && p.reply && p.reply.text) return p.reply;
    const rep = umiData.postReplies[String(p && p.id)];
    if (rep && rep.text) return rep;
    return null;
  }

  function renderPosts() {
    const jst = getJstNow();
    const list = document.getElementById("postsList");
    const ownPosts = mainData.posts.map((p) => ({ ...p, auto: false }));
    const autoPosts = mainData.settings.autoPost
      ? umiData.autoPosts.map((p) => ({ id: p.id, at: Number(p.at) || 0, text: p.text, auto: true, star: false }))
      : [];
    const sorted = [...ownPosts, ...autoPosts].sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));

    const hasReplies = sorted.some((p) => !p.auto && resolvePostReply(p));
    const navDot = document.getElementById("postsNavDot");
    if (navDot) navDot.hidden = !hasReplies;

    const autoPostBtn = document.getElementById("autoPostToggleBtn");
    if (autoPostBtn) {
      autoPostBtn.setAttribute("aria-pressed", String(Boolean(mainData.settings.autoPost)));
      autoPostBtn.textContent = mainData.settings.autoPost ? "ON" : "OFF";
    }

    const frag = document.createDocumentFragment();
    if (sorted.length === 0) {
      frag.appendChild(el("li", { className: "hud-empty", text: "つぶやきはまだありません" }));
    } else {
      sorted.forEach((p) => {
        const reply = p.auto ? null : resolvePostReply(p);
        const hasReply = Boolean(reply);
        const actions = [];
        if (p.auto) {
          actions.push(el("span", { className: "pill-tag", text: "うみ・朝の自動つぶやき" }));
        } else {
          actions.push(
            el("span", {
              className: hasReply ? "pill-tag" : "pill-tag pill-tag--muted",
              text: hasReply ? "うみ返信あり" : "返信待ち"
            }),
            el("button", {
              type: "button",
              className: "row-action-btn",
              dataset: { starPost: p.id },
              attrs: {
                "aria-pressed": String(Boolean(p.star)),
                "aria-label": p.star ? "お気に入りを解除" : "お気に入りに追加"
              }
            }, [makeStarIcon()]),
            el("button", {
              type: "button",
              className: "row-action-btn row-action-btn--danger",
              dataset: { deletePost: p.id },
              attrs: { "aria-label": "つぶやきを削除" },
              text: "削除"
            })
          );
        }
        const children = [
          el("div", { className: "sec-head", style: { margin: "0" } }, [
            el("span", { className: "sec-meta mono", text: formatEpochJst(p.at, jst.dateStr) }),
            el("div", { className: "row-actions" }, actions)
          ]),
          el("p", { className: "diary-prose", text: p.text || "" })
        ];
        if (hasReply) {
          const replyTime = reply.at ? ` (${formatEpochJst(reply.at, jst.dateStr)})` : "";
          children.push(el("div", {
            className: "post-reply",
            text: `うみ${replyTime}：${reply.text}`
          }));
        }
        frag.appendChild(el("li", { className: "diary-entry" }, children));
      });
    }
    list.replaceChildren(frag);
  }

  function renderRequests() {
    const jst = getJstNow();
    const list = document.getElementById("reqList");
    const decorated = mainData.requests.filter(Boolean).map((req) => {
      const eff = getEffectiveRequest(req);
      return { req, eff, answered: isRequestAnswered(req, eff) };
    });
    const activeItems = decorated
      .filter((d) => d.eff.status !== "完了")
      .sort((a, b) => {
        const pinA = a.eff.status === "要確認" && !a.answered ? 0 : 1;
        const pinB = b.eff.status === "要確認" && !b.answered ? 0 : 1;
        if (pinA !== pinB) return pinA - pinB;
        return Math.max(Number(b.req.at) || 0, b.eff.at) - Math.max(Number(a.req.at) || 0, a.eff.at);
      });
    const doneItems = decorated
      .filter((d) => d.eff.status === "完了")
      .sort((a, b) => Math.max(Number(b.req.at) || 0, b.eff.at) - Math.max(Number(a.req.at) || 0, a.eff.at));
    const unansweredConfirm = decorated.some((d) => d.eff.status === "要確認" && !d.answered);

    document.getElementById("reqTabActive").textContent = `進行中 (${activeItems.length})`;
    document.getElementById("reqTabDone").textContent = `完了 (${doneItems.length})`;

    const orbBadge = document.getElementById("requestsCountBadge");
    const headerBadge = document.getElementById("headerRequestsCountBadge");
    if (orbBadge) {
      orbBadge.textContent = String(activeItems.length);
      orbBadge.hidden = activeItems.length === 0;
      orbBadge.classList.toggle("badge--alert", unansweredConfirm);
    }
    if (headerBadge) {
      headerBadge.textContent = String(activeItems.length);
      headerBadge.hidden = activeItems.length === 0;
      headerBadge.classList.toggle("badge--alert", unansweredConfirm);
    }
    document.getElementById("orbRequestsBtn").setAttribute(
      "aria-label",
      unansweredConfirm
        ? "依頼シートを開く（確認が必要な依頼があります）"
        : activeItems.length > 0 ? `依頼シートを開く（進行中${activeItems.length}件）` : "依頼シートを開く"
    );

    // 巡回の死活表示（フッター）
    const footer = document.getElementById("reqFooterNote");
    if (footer) {
      let text = "送信した依頼は「受付待ち」で保存され、うみの巡回（30分毎）で状態が更新されます。";
      if (umiData.updatedAt) {
        text += ` 最終巡回 ${formatEpochJst(umiData.updatedAt, jst.dateStr) || ""}。`;
        const staleMs = Date.now() - umiData.updatedAt;
        if (staleMs > 2 * 3600000 && jst.hhNum >= 6 && jst.hhNum < 24) {
          text += "巡回が止まっている可能性があります。";
        }
      } else {
        text += "うみの巡回はまだ始まっていません。";
      }
      footer.textContent = text;
    }

    const target = state.reqView === "active" ? activeItems : doneItems;
    const frag = document.createDocumentFragment();
    if (target.length === 0) {
      frag.appendChild(el("li", {
        className: "hud-empty",
        text: state.reqView === "active" ? "進行中の依頼はありません" : "完了した依頼はありません"
      }));
    } else {
      target.forEach(({ req, eff, answered }) => {
        const displayStatus = answered ? "回答済み" : eff.status;
        const pillClass = displayStatus === "要確認"
          ? "pill-tag pill-tag--danger"
          : displayStatus === "完了"
            ? "pill-tag pill-tag--muted"
            : "pill-tag";
        const children = [
          el("div", { className: "sec-head", style: { margin: "0" } }, [
            el("strong", { style: { fontSize: "12.5px" }, text: req.title || "(無題)" }),
            el("div", { className: "row-actions" }, [
              el("span", { className: pillClass, text: displayStatus }),
              el("button", {
                type: "button",
                className: "row-action-btn row-action-btn--danger",
                dataset: { deleteRequest: req.id },
                attrs: { "aria-label": `${req.title}を削除` },
                text: "削除"
              })
            ])
          ])
        ];
        if (req.body) {
          children.push(el("p", { className: "diary-prose", text: req.body }));
        }
        if (eff.note) {
          children.push(el("div", { className: "post-reply", text: `うみ：${eff.note}` }));
        }
        if (eff.status === "要確認" && eff.question) {
          children.push(el("div", { className: "post-reply req-question", text: `うみからの確認：${eff.question}` }));
          if (answered) {
            children.push(el("div", { className: "req-answer-done" }, [
              el("p", { className: "diary-prose", text: `あなたの回答：${req.answer.text}` }),
              el("div", { className: "hud-form-row" }, [
                el("span", { className: "sec-meta mono", text: `${formatEpochJst(req.answer.at, jst.dateStr) || ""} 送信済み` }),
                el("button", {
                  type: "button",
                  className: "row-action-btn",
                  dataset: { answerEdit: req.id },
                  text: "回答を修正"
                })
              ]),
              el("p", { className: "sec-meta", text: "次の巡回でうみが確認し、作業を再開いたします。" })
            ]));
          }
          if (!answered || state.answerEditingId === String(req.id)) {
            children.push(el("form", {
              className: "hud-inline-form req-answer-form",
              dataset: { answerForm: req.id },
              attrs: { "aria-label": "確認への回答" }
            }, [
              el("label", { className: "hud-field-label", text: "回答" }, [
                el("textarea", {
                  className: "hud-textarea",
                  attrs: { rows: "2", required: "required", placeholder: "回答を入力" },
                  dataset: { answerInput: req.id },
                  text: answered ? req.answer.text : ""
                })
              ]),
              el("div", { className: "hud-form-row" }, [
                el("button", { type: "submit", className: "btn-primary pressable", text: answered ? "回答を送り直す" : "回答を送信" })
              ])
            ]));
          }
        }
        children.push(el("span", { className: "sec-meta mono", text: formatEpochJst(req.at, jst.dateStr) }));
        frag.appendChild(el("li", { className: "diary-entry" }, children));
      });
    }
    list.replaceChildren(frag);
  }

  function renderPartialPeriodsPicker() {
    const jst = getJstNow();
    // 「一部」で記録済みの日は、記録内容をピッカーの状態へ読み戻す
    // （時限タップは即時保存されるため、編集中にここへ来ても記録と一致している）
    const recordedAtt = mainData.attendance[jst.dateStr] || null;
    if (recordedAtt && recordedAtt.type === "partial" && recordedAtt.periods) {
      ["1", "2", "3", "4"].forEach((p) => {
        state.partialPeriods[p] = recordedAtt.periods[p] || "present";
      });
    }
    const grid = document.getElementById("periodPickerGrid");
    const dayRow = TIMETABLE_GRID[jst.wdJp] || [];
    const frag = document.createDocumentFragment();

    PERIOD_DEFS.forEach((def, idx) => {
      const subj = dayRow[idx];
      const pKey = String(def.num);
      const isExcluded = !subj || EXCLUDED_SUBJECTS.has(subj);
      const pState = isExcluded ? "none" : (state.partialPeriods[pKey] || "present");
      const btn = el("button", {
        type: "button",
        className: "period-btn mono",
        dataset: { period: pKey, pState },
        attrs: {
          disabled: isExcluded ? "disabled" : null,
          "aria-label": isExcluded
            ? `${def.label} 対象外`
            : `${def.label} ${subj} 現在${ATTEND_LABELS[pState]}。押して切替`
        }
      }, [
        el("span", { text: def.label }),
        el("span", {
          className: "period-btn-sub",
          text: isExcluded ? (subj || "なし") : ATTEND_LABELS[pState]
        })
      ]);
      frag.appendChild(btn);
    });
    grid.replaceChildren(frag);
  }

  // 出席チップの押下状態は「本日の記録済みステータス」を表す（1タップ方式）。
  // 時限選択ボックスは「一部」で記録済みの日か、開く操作をした時に表示する。
  function renderAttendChipStates() {
    const jst = getJstNow();
    const todayAtt = mainData.attendance[jst.dateStr] || null;
    document.querySelectorAll("[data-attend-status]").forEach((b) => {
      const t = b.dataset.attendStatus;
      const pressed = todayAtt
        ? todayAtt.type === t
        : t === "partial" && state.partialOpen;
      b.setAttribute("aria-pressed", String(pressed));
    });
    const box = document.getElementById("partialPeriodsBox");
    if (box) {
      box.hidden = !((todayAtt && todayAtt.type === "partial") || state.partialOpen);
    }
  }

  // 記録バーのステータス文言スワップ（値が変わった時だけ小さく跳ねて差し替える）
  function setStatusText(elm, text) {
    if (!elm) return;
    if (elm.textContent === text) return;
    elm.textContent = text;
    if (!REDUCED_MOTION) {
      elm.classList.remove("record-status--swap");
      void elm.offsetWidth;
      elm.classList.add("record-status--swap");
    }
  }

  // お気に入りの星は文字グリフでなく線画 SVG で統一する（unslop B-10）
  function makeStarIcon() {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", "star-icon");
    svg.setAttribute("aria-hidden", "true");
    const poly = document.createElementNS("http://www.w3.org/2000/svg", "polygon");
    poly.setAttribute("points", "12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26");
    svg.appendChild(poly);
    return svg;
  }

  // 記録成功フィードバック：押したチップに SVG チェックを描画する（D3 のチェック描画）
  function flashRecordedChip(btn) {
    if (!btn || REDUCED_MOTION) return;
    if (!btn.querySelector(".chip-check")) {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("class", "chip-check");
      svg.setAttribute("aria-hidden", "true");
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", "M4 12.5 L10 18 L20 6.5");
      path.setAttribute("pathLength", "1");
      svg.appendChild(path);
      btn.appendChild(svg);
    }
    btn.classList.remove("choice-btn--recorded");
    void btn.offsetWidth;
    btn.classList.add("choice-btn--recorded");
    setTimeout(() => btn.classList.remove("choice-btn--recorded"), 1100);
  }

  function renderRecordLogs() {
    const jst = getJstNow();
    const todayAtt = mainData.attendance[jst.dateStr] || null;
    const todayWork = mainData.work[jst.dateStr] || null;

    // 記録バー：出席状態（文言が変わった時だけスワップアニメーションで知らせる）
    const attStatusEl = document.getElementById("recordAttendStatus");
    if (todayAtt) {
      if (todayAtt.type === "partial") {
        const vals = Object.values(todayAtt.periods || {});
        const absCount = vals.filter((v) => v === "absent").length;
        const lateCount = vals.filter((v) => v === "late").length;
        setStatusText(attStatusEl, absCount > 0 ? `一部(欠${absCount})` : lateCount > 0 ? `一部(遅${lateCount})` : "一部");
        attStatusEl.dataset.alert = String(absCount > 0);
      } else {
        setStatusText(attStatusEl, ATTEND_LABELS[todayAtt.type] || "記録済");
        attStatusEl.dataset.alert = String(todayAtt.type === "absent");
      }
    } else {
      setStatusText(attStatusEl, "未記録");
      attStatusEl.dataset.alert = "false";
    }

    // 記録バー：バイト状態
    const shiftStatusEl = document.getElementById("recordShiftStatus");
    if (todayWork) {
      const openBreak = Array.isArray(todayWork.breaks)
        ? todayWork.breaks.find((b) => b && b.start && !b.end)
        : null;
      if (todayWork.out) {
        setStatusText(shiftStatusEl, `退勤 ${todayWork.out}`);
      } else if (openBreak) {
        setStatusText(shiftStatusEl, `休憩 ${openBreak.start}`);
      } else if (todayWork.in) {
        setStatusText(shiftStatusEl, `出勤 ${todayWork.in}`);
      } else {
        setStatusText(shiftStatusEl, "未打刻");
      }
    } else {
      const todayShift = mainData.schedule.find((s) => s && s.date === jst.dateStr && s.kind === "shift");
      setStatusText(shiftStatusEl, todayShift && todayShift.time ? `予定 ${todayShift.time}` : "未打刻");
    }

    // 打刻チップの押下状態は「本日その区分が記録済みか」を表す（1タップ方式）
    const openBreakNow = todayWork && Array.isArray(todayWork.breaks)
      ? todayWork.breaks.find((b) => b && b.start && !b.end)
      : null;
    const shiftPressed = {
      "出勤": Boolean(todayWork && todayWork.in),
      "休憩開始": Boolean(openBreakNow),
      "休憩終了": Boolean(todayWork && Array.isArray(todayWork.breaks) && todayWork.breaks.some((b) => b && b.end)),
      "退勤": Boolean(todayWork && todayWork.out)
    };
    document.querySelectorAll("[data-shift-action]").forEach((b) => {
      b.setAttribute("aria-pressed", String(Boolean(shiftPressed[b.dataset.shiftAction])));
    });

    // メモ欄には本日の保存済みメモを初期表示する（入力中は上書きしない）
    const shiftMemoEl = document.getElementById("shiftMemo");
    if (shiftMemoEl && document.activeElement !== shiftMemoEl) {
      shiftMemoEl.value = todayWork && typeof todayWork.memo === "string" ? todayWork.memo : "";
    }

    // 出席チップの押下状態・時限選択ボックス・メモ欄も本日の記録に同期する
    renderAttendChipStates();
    const attendMemoEl = document.getElementById("attendMemo");
    if (attendMemoEl && document.activeElement !== attendMemoEl) {
      attendMemoEl.value = todayAtt && typeof todayAtt.memo === "string" ? todayAtt.memo : "";
    }

    // 本日の記録ログ
    const logs = [];
    if (todayAtt) {
      let detail = `本日：${ATTEND_LABELS[todayAtt.type] || todayAtt.type}`;
      if (todayAtt.type === "partial" && todayAtt.periods) {
        const parts = Object.entries(todayAtt.periods)
          .sort(([a], [b]) => Number(a) - Number(b))
          .map(([p, v]) => `${p}限:${ATTEND_LABELS[v] || v}`);
        if (parts.length > 0) detail = `一部（${parts.join(" / ")}）`;
      }
      if (todayAtt.memo) detail += ` · ${todayAtt.memo}`;
      logs.push({
        time: formatEpochJst(todayAtt.updatedAt, jst.dateStr) || "--:--",
        kind: "出席",
        detail
      });
    }
    if (todayWork) {
      if (todayWork.out) {
        logs.push({ time: todayWork.out, kind: "バイト", detail: `退勤${todayWork.memo ? ` · ${todayWork.memo}` : ""}` });
      }
      if (Array.isArray(todayWork.breaks)) {
        [...todayWork.breaks].reverse().forEach((b) => {
          if (b?.end) logs.push({ time: b.end, kind: "バイト", detail: "休憩終了" });
          if (b?.start) logs.push({ time: b.start, kind: "バイト", detail: "休憩開始" });
        });
      }
      if (todayWork.in) {
        logs.push({ time: todayWork.in, kind: "バイト", detail: `出勤${todayWork.memo && !todayWork.out ? ` · ${todayWork.memo}` : ""}` });
      }
    }

    renderVerifyStatus(jst, todayAtt, todayWork);

    const list = document.getElementById("recordLogList");
    const frag = document.createDocumentFragment();
    if (logs.length === 0) {
      frag.appendChild(el("li", { className: "hud-empty", text: "本日の記録はまだありません" }));
    } else {
      logs.forEach((log) => {
        frag.appendChild(el("li", { className: "hud-row" }, [
          el("div", { className: "row-main" }, [
            el("span", { className: "row-title", text: log.detail }),
            el("span", { className: "row-sub", text: `${log.kind}記録` })
          ]),
          el("div", { className: "row-right" }, [
            el("span", { className: "pill-tag pill-tag--muted", text: "保存済" }),
            el("span", { className: "mono sec-meta", text: log.time })
          ])
        ]));
      });
    }
    // うみの補正・注記（検算印が現在の記録と一致している場合だけ）
    const ver = umiData.verifications[jst.dateStr];
    if (ver && (ver.status === "fixed" || ver.status === "attention") && Array.isArray(ver.notes)) {
      const fpA = fingerprintEntry(todayAtt);
      const fpW = fingerprintEntry(todayWork);
      const fpMatch = ver.fingerprints &&
        (ver.fingerprints.attendance ?? null) === fpA &&
        (ver.fingerprints.work ?? null) === fpW;
      if (fpMatch) {
        ver.notes.forEach((note) => {
          frag.appendChild(el("li", { className: "hud-row verify-note-row" }, [
            el("div", { className: "row-main" }, [
              el("span", { className: "row-title", text: String(note) }),
              el("span", { className: "row-sub", text: ver.status === "fixed" ? "うみ補正" : "うみ注記" })
            ]),
            el("div", { className: "row-right" }, [
              el("span", { className: "mono sec-meta", text: formatEpochJst(ver.at, jst.dateStr) || "" })
            ])
          ]));
        });
      }
    }
    list.replaceChildren(frag);
  }

  // 系統別（出席／バイト）のうみ確認状態
  function renderVerifyStatus(jst, todayAtt, todayWork) {
    const wrap = document.getElementById("verifyStatus");
    if (!wrap) return;
    const ver = umiData.verifications[jst.dateStr] || null;
    const lines = [];
    const systems = [
      { key: "attendance", label: "出席", entry: todayAtt },
      { key: "work", label: "バイト", entry: todayWork }
    ];
    systems.forEach(({ key, label, entry }) => {
      if (!entry) return;
      const fp = fingerprintEntry(entry);
      const matched = Boolean(ver && ver.fingerprints && (ver.fingerprints[key] ?? null) === fp);
      let text;
      if (matched && ver.status === "verified") {
        text = `${label}：確認済み ${formatEpochJst(ver.at, jst.dateStr) || ""}`;
      } else if (matched && ver.status === "fixed") {
        text = `${label}：補正済み ${formatEpochJst(ver.at, jst.dateStr) || ""}`;
      } else if (matched && ver.status === "attention") {
        text = `${label}：確認済み・注記`;
      } else if (matched && ver.status === "failed") {
        text = `${label}：確認待ち（再確認中）`;
      } else {
        const night = jst.hhNum >= 23 || jst.hhNum < 6;
        text = `${label}：確認待ち（${night ? "明朝以降に照合します" : "次の巡回で照合します"}）`;
      }
      lines.push(el("div", {
        className: "verify-line mono",
        dataset: { state: matched ? ver.status : "pending" },
        text
      }));
    });
    wrap.replaceChildren(...lines);
    wrap.hidden = lines.length === 0;
  }

  function renderGateway() {
    const grid = document.getElementById("gatewayTilesGrid");
    const frag = document.createDocumentFragment();
    GATEWAY_TILES.forEach((tile) => {
      const configuredUrl = mainData.settings.gateway[tile.key] || DEFAULT_GATEWAY[tile.key];
      const isCustom = configuredUrl !== DEFAULT_GATEWAY[tile.key];
      const tag = isCustom ? "Custom" : tile.tag;
      frag.appendChild(el("button", {
        type: "button",
        className: "gateway-tile pressable",
        dataset: { gatewayKey: tile.key }
      }, [
        el("div", { className: "gateway-tile-top" }, [
          el("span", { className: "gateway-tile-name", text: tile.name }),
          el("span", { className: "pill-tag pill-tag--muted mono", text: tag })
        ]),
        el("span", { className: "gateway-tile-sub", text: tile.sub })
      ]));
    });
    grid.replaceChildren(frag);

    // 設定フォーム同期
    const locSel = document.getElementById("settingWeatherLocation");
    const freqSel = document.getElementById("settingSpeechFrequency");
    if (locSel) locSel.value = mainData.settings.weatherLocation;
    if (freqSel) freqSel.value = mainData.settings.speechFrequency;
    document.querySelectorAll("[data-setting-gw]").forEach((input) => {
      const key = input.dataset.settingGw;
      input.value = mainData.settings.gateway[key] || DEFAULT_GATEWAY[key] || "";
    });
  }

  function renderHomeDigest() {
    const jst = getJstNow();

    // 1. 学校・欠課アラート
    const schoolBody = document.getElementById("digestSchoolBody");
    const schoolFrag = document.createDocumentFragment();
    const risks = computeAbsenceRisks().filter((r) => r.remain <= 1).slice(0, 2);
    risks.forEach((r) => {
      schoolFrag.appendChild(el("div", {
        className: `hud-row${r.remain === 0 ? " hud-row--danger" : ""}`
      }, [
        el("div", { className: "row-main" }, [
          el("span", { className: "row-title", text: r.subject }),
          el("span", { className: "row-sub", text: `欠課 ${r.totalLoss}/${r.limit}時数 · ${r.note}` })
        ]),
        el("span", {
          className: `pill-tag ${r.remain === 0 ? "pill-tag--danger" : "pill-tag--muted"} mono`,
          text: r.remain === 0 ? "! 上限" : `残${r.remain}`
        })
      ]));
    });

    const nearestDl = getMergedDeadlines(Date.now())[0];
    if (nearestDl) {
      const urgent = Number.isFinite(nearestDl.diffMs) && nearestDl.diffMs <= 24 * 3600 * 1000;
      schoolFrag.appendChild(el("div", {
        className: `hud-row${urgent ? " hud-row--danger" : ""}`
      }, [
        el("div", { className: "row-main" }, [
          el("span", { className: "row-title", text: nearestDl.title }),
          el("span", { className: "row-sub", text: `${nearestDl.sub}${nearestDl.date ? ` · ${nearestDl.date} ${nearestDl.time}` : ""}` })
        ]),
        el("span", {
          className: `pill-tag ${urgent ? "pill-tag--danger" : "pill-tag--muted"} mono`,
          text: formatDeadlineBadge(nearestDl, jst.dateStr)
        })
      ]));
    }

    if (schoolFrag.childNodes.length === 0) {
      schoolFrag.appendChild(el("div", { className: "hud-empty", text: "現在、緊急の欠課リスクや締切はありません" }));
    }
    schoolBody.replaceChildren(schoolFrag);

    // 2. 家計簿要約
    const finBody = document.getElementById("digestFinanceBody");
    const household = loadHouseholdData();
    if (!household) {
      finBody.replaceChildren(
        el("div", { className: "hud-empty", text: "連携データが届くと、ここに表示されます" })
      );
    } else {
      const totalOut = Number(household.totalOut);
      const prevOut = Number(household.prevMonthOut);
      const diff = (Number.isFinite(totalOut) && Number.isFinite(prevOut) && prevOut > 0) ? totalOut - prevOut : null;
      const pct = diff !== null ? ((diff / prevOut) * 100).toFixed(1) : null;
      // F-05: 家計簿シートと同じ 0–200% スケールに揃える（中央の目盛り＝前月100%）
      const ratioPct = (Number.isFinite(totalOut) && Number.isFinite(prevOut) && prevOut > 0)
        ? Math.max(0, Math.min(200, Math.round((totalOut / prevOut) * 100)))
        : 0;
      const fillRatio = ratioPct / 2;
      const updated = formatEpochJst(household.updatedAt, jst.dateStr);
      finBody.replaceChildren(
        el("div", { className: "kpi-top" }, [
          el("span", { className: "kpi-value mono", text: Number.isFinite(totalOut) ? formatYen(totalOut) : "--" }),
          diff !== null
            ? el("span", {
                className: "kpi-diff mono",
                dataset: { over: String(diff > 0) },
                text: `前月比 ${formatYen(diff, true)} (${diff > 0 ? "+" : ""}${pct}%)`
              })
            : null
        ]),
        el("div", { className: "meter-track fin-meter-track", attrs: { "aria-hidden": "true" }, style: { marginTop: "6px" } }, [
          el("div", {
            className: `meter-fill${ratioPct >= 150 ? " meter-fill--danger" : ""}`,
            style: { width: `${fillRatio}%` }
          })
        ]),
        el("div", {
          className: "row-sub mono",
          style: { marginTop: "4px" },
          text: `${household.month || "今月"}${updated ? ` · ${updated}取得` : ""}`
        })
      );
    }

    // 3. 進行中の依頼・最新つぶやき
    const museBody = document.getElementById("digestMuseBody");
    const museFrag = document.createDocumentFragment();
    const activeReqDecorated = mainData.requests
      .filter(Boolean)
      .map((r) => ({ req: r, eff: getEffectiveRequest(r), answered: isRequestAnswered(r, getEffectiveRequest(r)) }))
      .filter((d) => d.eff.status !== "完了")
      .sort((a, b) => {
        const pinA = a.eff.status === "要確認" && !a.answered ? 0 : 1;
        const pinB = b.eff.status === "要確認" && !b.answered ? 0 : 1;
        if (pinA !== pinB) return pinA - pinB;
        return (Number(b.req.at) || 0) - (Number(a.req.at) || 0);
      })[0];
    if (activeReqDecorated) {
      const { req: activeReq, eff: activeEff, answered: activeAnswered } = activeReqDecorated;
      const activeStatus = activeAnswered ? "回答済み" : activeEff.status;
      museFrag.appendChild(el("div", {
        className: `hud-row${activeStatus === "要確認" ? " hud-row--danger" : ""}`
      }, [
        el("div", { className: "row-main" }, [
          el("span", { className: "row-title", text: activeReq.title || "(無題)" }),
          el("span", { className: "row-sub", text: formatEpochJst(activeReq.at, jst.dateStr) })
        ]),
        el("span", {
          className: `pill-tag ${activeStatus === "要確認" ? "pill-tag--danger" : ""}`,
          text: activeStatus
        })
      ]));
    }
    const latestPost = [...mainData.posts].sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))[0];
    if (latestPost) {
      museFrag.appendChild(el("div", { className: "hud-row" }, [
        el("div", { className: "row-main" }, [
          el("span", { className: "row-title", text: latestPost.text || "" }),
          el("span", { className: "row-sub", text: resolvePostReply(latestPost) ? "うみ返信あり · つぶやき" : "返信待ち · つぶやき" })
        ]),
        el("button", {
          type: "button",
          className: "digest-link",
          dataset: { jumpTab: "posts" },
          text: "見る ›"
        })
      ]));
    }
    if (museFrag.childNodes.length === 0) {
      museFrag.appendChild(el("div", { className: "hud-empty", text: "進行中の依頼やつぶやきはありません" }));
    }
    museBody.replaceChildren(museFrag);
  }

  function renderAllDataViews() {
    const jst = getJstNow();
    renderAbsenceRisks();
    renderDeadlines();
    renderTodayTimetable(jst);
    renderWeekSchedule();
    renderFinance();
    renderDiary();
    renderPosts();
    renderRequests();
    renderPartialPeriodsPicker();
    renderRecordLogs();
    renderGateway();
    renderHomeDigest();
    renderFlankAiUsage();
    syncScheduleWithClock(jst);
    rebuildSpeechQueue(true);
  }

  /* ============================================================
     12. 入口（GATEWAY）アプリ優先起動
     ============================================================ */
  function isSafeHttpUrl(url) {
    return typeof url === "string" && /^https?:\/\//i.test(url.trim());
  }

  function launchGateway(key) {
    const url = (mainData.settings.gateway[key] || DEFAULT_GATEWAY[key] || "").trim();
    if (!isSafeHttpUrl(url)) {
      showToast("URLの形式が正しくありません");
      return;
    }
    const scheme = APP_SCHEMES[key];
    const isDefaultUrl = url === DEFAULT_GATEWAY[key];

    if (scheme && isDefaultUrl) {
      let left = false;
      const cleanup = () => {
        document.removeEventListener("visibilitychange", onVis);
        window.removeEventListener("pagehide", onLeave);
        window.removeEventListener("blur", onLeave);
        clearTimeout(fallbackTimer);
      };
      const onLeave = () => {
        left = true;
        cleanup();
      };
      const onVis = () => {
        if (document.hidden) onLeave();
      };
      document.addEventListener("visibilitychange", onVis);
      window.addEventListener("pagehide", onLeave);
      window.addEventListener("blur", onLeave);

      const fallbackTimer = setTimeout(() => {
        cleanup();
        if (!left) {
          window.open(url, "_blank", "noopener,noreferrer");
        }
      }, 1200);

      try {
        window.location.href = scheme;
      } catch (_) {
        cleanup();
        window.open(url, "_blank", "noopener,noreferrer");
      }
      return;
    }

    window.open(url, "_blank", "noopener,noreferrer");
  }

  /* ============================================================
     13. 画面遷移・シート開閉・フォーカス制御・URLハッシュ同期
     ============================================================ */
  function isFocusableVisible(node) {
    if (!node || !node.isConnected || typeof node.focus !== "function") return false;
    if (node.disabled) return false;
    if (node.closest("[hidden], [inert]")) return false;
    const cs = getComputedStyle(node);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    return node.getClientRects().length > 0;
  }

  function getFallbackFocusEl(closedOverlay, closedTab) {
    const candidates = [];
    if (closedOverlay === "weather") {
      candidates.push(document.getElementById("weatherTriggerBtn"));
    } else if (closedOverlay === "record") {
      candidates.push(
        document.getElementById(state.recView === "shift" ? "recordShiftBtn" : "recordAttendBtn")
      );
    } else if (closedOverlay === "gateway") {
      candidates.push(
        document.getElementById("orbGatewayBtn"),
        document.getElementById("headerGatewayBtn")
      );
    } else if (closedOverlay === "requests") {
      candidates.push(
        document.getElementById("orbRequestsBtn"),
        document.getElementById("headerRequestsBtn")
      );
    }
    if (closedTab) {
      candidates.push(document.querySelector(`[data-nav-tab="${closedTab}"]`));
    }
    candidates.push(document.querySelector(`[data-nav-tab="${state.activeTab}"]`));
    candidates.push(document.querySelector('[data-nav-tab="home"]'));
    return candidates.find(isFocusableVisible) || null;
  }

  function getVisiblePanelKey() {
    if (state.activeOverlay) return state.activeOverlay;
    if (state.activeTab !== "home") return state.activeTab;
    return WIDE_PANE_MQ.matches ? "home-digest" : null;
  }

  function syncRecordTriggerAria() {
    document.getElementById("recordAttendBtn").setAttribute(
      "aria-expanded",
      String(state.activeOverlay === "record" && state.recView === "attend")
    );
    document.getElementById("recordShiftBtn").setAttribute(
      "aria-expanded",
      String(state.activeOverlay === "record" && state.recView === "shift")
    );
  }

  function syncUrlHash() {
    const params = new URLSearchParams();
    if (state.activeTab !== "home") params.set("tab", state.activeTab);
    if (state.activeOverlay) params.set("overlay", state.activeOverlay);
    if (state.activeTab === "school" && state.schoolView !== "today") params.set("view", state.schoolView);
    if (state.activeTab === "finance" && state.finView !== "month") params.set("view", state.finView);
    const hash = params.toString() ? `#${params.toString()}` : "#home";
    if (window.location.hash !== hash) {
      history.replaceState(null, "", hash);
    }
  }

  function updateView(moveFocus = false) {
    const panelKey = getVisiblePanelKey();
    const isSheetOpen = Boolean(panelKey && panelKey !== "home-digest");
    const isWidePermanent = WIDE_PANE_MQ.matches;

    navButtons.forEach((btn) => {
      const isCurrent = btn.dataset.navTab === state.activeTab;
      if (isCurrent) {
        btn.setAttribute("aria-current", "page");
      } else {
        btn.removeAttribute("aria-current");
      }
    });

    document.getElementById("weatherTriggerBtn").setAttribute("aria-expanded", String(state.activeOverlay === "weather"));
    syncRecordTriggerAria();
    const gatewayOpen = String(state.activeOverlay === "gateway");
    const requestsOpen = String(state.activeOverlay === "requests");
    document.getElementById("orbGatewayBtn").setAttribute("aria-expanded", gatewayOpen);
    document.getElementById("orbRequestsBtn").setAttribute("aria-expanded", requestsOpen);
    const headerGatewayBtn = document.getElementById("headerGatewayBtn");
    const headerRequestsBtn = document.getElementById("headerRequestsBtn");
    if (headerGatewayBtn) headerGatewayBtn.setAttribute("aria-expanded", gatewayOpen);
    if (headerRequestsBtn) headerRequestsBtn.setAttribute("aria-expanded", requestsOpen);

    Object.entries(panels).forEach(([key, elNode]) => {
      if (elNode) elNode.hidden = key !== panelKey;
    });

    // パネル入場：表示が切り替わった時だけ、タブ順の方向つきスライド＋フェード（シート表示時のみ）
    if (panelKey && panels[panelKey] && state.lastPanelKey !== panelKey) {
      const order = ["home-digest", "diary", "posts", "school", "finance"];
      const prevIdx = order.indexOf(state.lastPanelKey);
      const nextIdx = order.indexOf(panelKey);
      const panel = panels[panelKey];
      panel.classList.remove("sheet-panel--enter-right", "sheet-panel--enter-left");
      if (!REDUCED_MOTION && isSheetOpen) {
        void panel.offsetWidth;
        panel.classList.add(prevIdx >= 0 && nextIdx >= 0 && nextIdx < prevIdx ? "sheet-panel--enter-left" : "sheet-panel--enter-right");
      }
      // 学校シートを開いたら欠課セグメントのカスケード点灯を走らせる
      if (panelKey === "school") {
        panel.classList.remove("panel--charge");
        if (!REDUCED_MOTION) {
          void panel.offsetWidth;
          panel.classList.add("panel--charge");
          setTimeout(() => panel.classList.remove("panel--charge"), 1400);
        }
      }
      state.lastPanelKey = panelKey;
    }

    hudShell.dataset.mobileSheetOpen = String(isSheetOpen);
    sheetHost.dataset.open = String(isSheetOpen || isWidePermanent);
    sheetHost.dataset.expanded = String(state.sheetExpanded && isSheetOpen);
    sheetHost.inert = !(isSheetOpen || isWidePermanent);

    document.querySelectorAll("[data-toggle-expand]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(state.sheetExpanded));
      btn.textContent = state.sheetExpanded ? "通常" : "拡大";
    });

    const titleMap = {
      home: "ホーム",
      diary: "日記",
      posts: "つぶやき",
      school: "学校",
      finance: "家計簿",
      weather: "天気詳細",
      record: "D1クイック記録",
      gateway: "入口 GATEWAY",
      requests: "依頼"
    };
    const currentName = titleMap[panelKey === "home-digest" || !panelKey ? "home" : panelKey] || "ホーム";
    document.title = `${currentName} | うみHUD`;

    if (moveFocus && panelKey && panels[panelKey]) {
      const heading = panels[panelKey].querySelector("h2");
      if (heading) heading.focus({ preventScroll: true });
    }

    positionNavGlide();
    syncUrlHash();
  }

  /* ----- アーチナビの共有グライド（選択ドットを実測位置へ滑らせる） ----- */
  const navGlide = document.getElementById("navGlide");
  function positionNavGlide(animate = true) {
    if (!navGlide) return;
    const list = navGlide.parentElement;
    const current = navButtons.find((b) => b.dataset.navTab === state.activeTab);
    if (!list || !current) {
      navGlide.style.opacity = "0";
      return;
    }
    const listRect = list.getBoundingClientRect();
    const btnRect = current.getBoundingClientRect();
    if (btnRect.width === 0) return;
    const x = btnRect.left - listRect.left + btnRect.width / 2;
    if (!animate || REDUCED_MOTION) navGlide.style.transition = "none";
    navGlide.style.transform = `translateX(${x.toFixed(1)}px) translateX(-50%)`;
    navGlide.style.opacity = "1";
    if (!animate || REDUCED_MOTION) {
      void navGlide.offsetWidth;
      navGlide.style.transition = "";
    }
    // グライドが選択表示を担うので、CSS の静的ドット（::after）は隠す
    document.body.classList.add("nav-glide-on");
  }

  function selectNavTab(tab, triggerEl = null) {
    state.activeOverlay = null;
    state.activeTab = tab;
    state.sheetExpanded = false;
    state.lastTriggerEl = triggerEl;
    updateView(tab !== "home");
  }

  function openOverlay(name, triggerEl) {
    if (state.activeOverlay === name) {
      closeCurrentSheet();
      return;
    }
    state.lastTriggerEl = triggerEl || document.activeElement;
    state.activeOverlay = name;
    state.sheetExpanded = false;
    updateView(true);
  }

  function openRecordOverlay(view, triggerEl) {
    if (state.activeOverlay === "record" && state.recView === view) {
      closeCurrentSheet();
      return;
    }
    setRecordView(view);
    if (state.activeOverlay !== "record") {
      openOverlay("record", triggerEl);
    } else {
      state.lastTriggerEl = triggerEl || state.lastTriggerEl;
      updateView(false);
    }
  }

  function closeCurrentSheet() {
    const closedOverlay = state.activeOverlay;
    const closedTab = !closedOverlay && state.activeTab !== "home" ? state.activeTab : null;
    if (closedOverlay) {
      state.activeOverlay = null;
    } else if (state.activeTab !== "home") {
      state.activeTab = "home";
    }
    state.sheetExpanded = false;
    updateView(false);

    const returnTarget = isFocusableVisible(state.lastTriggerEl)
      ? state.lastTriggerEl
      : getFallbackFocusEl(closedOverlay, closedTab);
    state.lastTriggerEl = null;
    if (returnTarget) {
      returnTarget.focus({ preventScroll: true });
    }
  }

  /* ============================================================
     14. サブタブ切替（ARIA Tablist準拠）
     ============================================================ */
  function syncTablistSelection(tabIds, activeId) {
    tabIds.forEach((id) => {
      const tab = document.getElementById(id);
      if (!tab) return;
      const active = id === activeId;
      tab.setAttribute("aria-selected", String(active));
      tab.setAttribute("tabindex", active ? "0" : "-1");
    });
  }

  function setSchoolView(view) {
    state.schoolView = view;
    syncTablistSelection(["schoolTabToday", "schoolTabWeek"], view === "today" ? "schoolTabToday" : "schoolTabWeek");
    document.getElementById("schoolViewToday").hidden = view !== "today";
    document.getElementById("schoolViewWeek").hidden = view !== "week";
    syncUrlHash();
  }

  function setFinanceView(view) {
    state.finView = view;
    const activeId = view === "assets" ? "finTabAssets" : view === "search" ? "finTabSearch" : "finTabMonth";
    syncTablistSelection(["finTabMonth", "finTabAssets", "finTabSearch"], activeId);
    document.getElementById("finViewMonth").hidden = view !== "month";
    document.getElementById("finViewAssets").hidden = view !== "assets";
    document.getElementById("finViewSearch").hidden = view !== "search";
    syncUrlHash();
  }

  function setRecordView(view) {
    state.recView = view;
    syncTablistSelection(["recTabAttend", "recTabShift"], view === "attend" ? "recTabAttend" : "recTabShift");
    document.getElementById("attendForm").hidden = view !== "attend";
    document.getElementById("shiftForm").hidden = view !== "shift";
    syncRecordTriggerAria();
  }

  function setRequestView(view) {
    state.reqView = view;
    const activeId = view === "active" ? "reqTabActive" : "reqTabDone";
    syncTablistSelection(["reqTabActive", "reqTabDone"], activeId);
    document.getElementById("reqList").setAttribute("aria-labelledby", activeId);
    renderRequests();
  }

  /* ============================================================
     15. イベントリスナー登録
     ============================================================ */
  navButtons.forEach((btn) => {
    btn.addEventListener("click", () => selectNavTab(btn.dataset.navTab, null));
  });

  document.getElementById("weatherTriggerBtn").addEventListener("click", (e) => {
    openOverlay("weather", e.currentTarget);
  });
  document.getElementById("weatherRefreshBtn").addEventListener("click", () => {
    refreshWeather(true);
  });
  document.getElementById("nextScheduleBtn").addEventListener("click", (e) => {
    selectNavTab("school", e.currentTarget);
    setSchoolView("today");
  });
  document.getElementById("recordAttendBtn").addEventListener("click", (e) => {
    openRecordOverlay("attend", e.currentTarget);
  });
  document.getElementById("recordShiftBtn").addEventListener("click", (e) => {
    openRecordOverlay("shift", e.currentTarget);
  });
  document.getElementById("orbGatewayBtn").addEventListener("click", (e) => {
    openOverlay("gateway", e.currentTarget);
  });
  document.getElementById("orbRequestsBtn").addEventListener("click", (e) => {
    openOverlay("requests", e.currentTarget);
  });
  document.getElementById("headerGatewayBtn").addEventListener("click", (e) => {
    openOverlay("gateway", e.currentTarget);
  });
  document.getElementById("headerRequestsBtn").addEventListener("click", (e) => {
    openOverlay("requests", e.currentTarget);
  });

  document.querySelectorAll("[data-close-sheet]").forEach((btn) => {
    btn.addEventListener("click", closeCurrentSheet);
  });

  /* ----- シートの手感トライアル（学校シートのみ／apple-design 値）
     スプリングは damping ratio 0.8・response 0.3s（Apple の
     Drawer/sheet プリセット）。学校シートが開くときだけ JS スプリング
     が transform を引き受け、ヘッダーを掴んで下へ引くと指に追従し、
     離した瞬間の速度を投影して「閉じる／戻る」を決める（投影スナップ）。
     速度はそのままスプリングへ引き継ぐ（velocity handoff）ため、
     ドラッグ→アニメーションの継ぎ目が無い。中断・反転はいつでも可。
     他シート・ワイド常駐表示・prefers-reduced-motion では従来の
     CSS 遷移のまま（このトライアルの対象外）。 */
  (() => {
    if (REDUCED_MOTION || !sheetHost) return;
    const schoolPanel = document.getElementById("panel-school");
    const schoolHeader = schoolPanel ? schoolPanel.querySelector(".sheet-header") : null;
    if (!schoolPanel || !schoolHeader) return;

    const ZETA = 0.8;              // damping ratio
    const OMEGA = (2 * Math.PI) / 0.3; // response 0.3s -> 角周波数
    const K = OMEGA * OMEGA;
    const C = 2 * ZETA * OMEGA;
    const DISMISS_PROJECTED = 80;  // 投影位置がこれを超えたら閉じる (px)
    const PROJECT_SEC = 0.18;      // 速度の投影ホライズン (s)

    let active = false;   // 学校シート表示中（スプリング管轄）
    let rafId = null;
    let y = 0;            // 現在の追加オフセット (px, 下が正)
    let v = 0;            // 現在速度 (px/s)
    let target = 0;
    let onSettle = null;
    let dragging = null;  // {pointerId, startY, lastY, lastT, vel}

    const schoolVisible = () =>
      sheetHost.dataset.open === "true" && !schoolPanel.hidden && !WIDE_PANE_MQ.matches;

    function apply() {
      sheetHost.style.transform = `translateY(${y.toFixed(2)}px)`;
    }
    function stopLoop() {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = null;
    }
    function springTo(newTarget, initialV, settleCb) {
      target = newTarget;
      if (typeof initialV === "number") v = initialV;
      onSettle = settleCb || null;
      stopLoop();
      let last = performance.now();
      const step = (now) => {
        const dt = Math.min(0.033, Math.max(0.001, (now - last) / 1000));
        last = now;
        const a = -K * (y - target) - C * v;
        v += a * dt;
        y += v * dt;
        apply();
        if (Math.abs(y - target) < 0.3 && Math.abs(v) < 8) {
          y = target;
          v = 0;
          apply();
          rafId = null;
          const cb = onSettle;
          onSettle = null;
          if (cb) cb();
          return;
        }
        rafId = requestAnimationFrame(step);
      };
      rafId = requestAnimationFrame(step);
    }
    function enter() {
      if (active) return;
      active = true;
      sheetHost.classList.add("sheet-host--spring");
      y = 16; // CSS の閉位置オフセットと一致させ、引き継ぎ時の段差を作らない
      v = 0;
      apply();
      springTo(0, 0, () => {
        if (active && !dragging) sheetHost.style.transform = "";
      });
    }
    function exit() {
      if (!active) return;
      active = false;
      dragging = null;
      stopLoop();
      sheetHost.classList.remove("sheet-host--spring");
      sheetHost.style.transform = "";
    }
    const syncActive = () => {
      if (schoolVisible()) enter();
      else exit();
    };
    new MutationObserver(syncActive).observe(sheetHost, { attributes: true, attributeFilter: ["data-open"] });
    new MutationObserver(syncActive).observe(schoolPanel, { attributes: true, attributeFilter: ["hidden"] });

    schoolHeader.addEventListener("pointerdown", (e) => {
      if (!active || e.target.closest("button")) return;
      stopLoop();
      dragging = { pointerId: e.pointerId, startY: e.clientY, startOff: y, lastY: e.clientY, lastT: performance.now(), vel: 0 };
      schoolHeader.setPointerCapture(e.pointerId);
    });
    schoolHeader.addEventListener("pointermove", (e) => {
      if (!dragging || e.pointerId !== dragging.pointerId) return;
      const now = performance.now();
      const dt = Math.max(1, now - dragging.lastT);
      dragging.vel = 0.7 * dragging.vel + 0.3 * (((e.clientY - dragging.lastY) / dt) * 1000);
      dragging.lastY = e.clientY;
      dragging.lastT = now;
      const raw = dragging.startOff + (e.clientY - dragging.startY);
      y = raw < 0 ? raw * 0.35 : raw; // 上方向は抵抗を付ける
      apply();
    });
    const endDrag = (e) => {
      if (!dragging || e.pointerId !== dragging.pointerId) return;
      const vel = dragging.vel;
      dragging = null;
      const projected = y + vel * PROJECT_SEC;
      if (projected > DISMISS_PROJECTED) {
        const h = sheetHost.offsetHeight || 300;
        springTo(h + 24, vel, () => {
          exit();
          closeCurrentSheet();
        });
      } else {
        springTo(0, vel, () => {
          if (active && !dragging) sheetHost.style.transform = "";
        });
      }
    };
    schoolHeader.addEventListener("pointerup", endDrag);
    schoolHeader.addEventListener("pointercancel", endDrag);
  })();
  document.querySelectorAll("[data-toggle-expand]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.sheetExpanded = !state.sheetExpanded;
      updateView(false);
    });
  });

  // PCホーム要約からのジャンプ（動的生成ボタンも含め委譲）
  document.getElementById("panel-home-digest").addEventListener("click", (e) => {
    const tabBtn = e.target.closest("[data-jump-tab]");
    if (tabBtn) {
      selectNavTab(tabBtn.dataset.jumpTab, null);
      return;
    }
    const ovBtn = e.target.closest("[data-open-overlay]");
    if (ovBtn) {
      openOverlay(ovBtn.dataset.openOverlay, ovBtn);
    }
  });

  // 吹き出しタップ：カウンタ部は常に巡回、本文は表示中が「要確認」なら依頼シートへ直行
  document.getElementById("speechBtn").addEventListener("click", (e) => {
    const current = state.speechQueue[state.speechIndex] || state.speechQueue[0];
    const onCounter = e.target.closest("#speechCycleHint");
    if (current && current.id === "confirm" && !onCounter) {
      openOverlay("requests", e.currentTarget);
      return;
    }
    if (state.speechQueue.length <= 1) return;
    state.speechIndex = (state.speechIndex + 1) % state.speechQueue.length;
    renderSpeech();
  });

  // 学校シート：サブタブ・曜日・自前予定追加/削除
  document.querySelectorAll("[data-school-view]").forEach((btn) => {
    btn.addEventListener("click", () => setSchoolView(btn.dataset.schoolView));
  });
  document.getElementById("weekdayPills").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-weekday]");
    if (!btn) return;
    state.selectedWeekday = btn.dataset.weekday;
    updateWeekdayPillsState();
    renderWeekSchedule();
  });

  const scheduleAddToggleBtn = document.getElementById("scheduleAddToggleBtn");
  const scheduleAddForm = document.getElementById("scheduleAddForm");
  scheduleAddToggleBtn.addEventListener("click", () => {
    const nextOpen = scheduleAddForm.hidden;
    scheduleAddForm.hidden = !nextOpen;
    scheduleAddToggleBtn.setAttribute("aria-expanded", String(nextOpen));
    if (nextOpen) {
      const weekMap = getWeekDateMap(getJstNow());
      document.getElementById("schedDateInput").value = weekMap[state.selectedWeekday] || getJstNow().dateStr;
      document.getElementById("schedTitleInput").focus();
    }
  });
  document.getElementById("scheduleAddCancelBtn").addEventListener("click", () => {
    scheduleAddForm.hidden = true;
    scheduleAddToggleBtn.setAttribute("aria-expanded", "false");
  });
  scheduleAddForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const date = document.getElementById("schedDateInput").value;
    const timeVal = document.getElementById("schedTimeInput").value.trim();
    const kind = document.getElementById("schedKindInput").value || "other";
    const title = document.getElementById("schedTitleInput").value.trim();
    if (!date || !title) return;
    mainData.schedule.push({
      id: genId("sch"),
      date,
      time: timeVal || null,
      title,
      kind
    });
    if (saveMainData()) {
      document.getElementById("schedTitleInput").value = "";
      document.getElementById("schedTimeInput").value = "";
      scheduleAddForm.hidden = true;
      scheduleAddToggleBtn.setAttribute("aria-expanded", "false");
      renderAllDataViews();
      showToast("予定を追加しました");
    }
  });

  document.getElementById("panel-school").addEventListener("click", (e) => {
    const delBtn = e.target.closest("[data-delete-schedule]");
    if (!delBtn) return;
    const id = delBtn.dataset.deleteSchedule;
    const before = mainData.schedule.length;
    mainData.schedule = mainData.schedule.filter((s) => String(s.id) !== id);
    if (mainData.schedule.length !== before && saveMainData()) {
      renderAllDataViews();
      showToast("予定を削除しました");
    }
  });

  // 家計簿シート
  document.querySelectorAll("[data-fin-view]").forEach((btn) => {
    btn.addEventListener("click", () => setFinanceView(btn.dataset.finView));
  });
  document.getElementById("maskAssetsBtn").addEventListener("click", () => {
    state.maskAssets = !state.maskAssets;
    renderFinanceAssets();
  });
  document.getElementById("finSearchInput").addEventListener("input", (e) => {
    state.finQuery = e.target.value;
    renderFinanceTxList();
  });
  document.getElementById("finCategoryFilters").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-fin-cat]");
    if (!btn) return;
    state.finCategory = btn.dataset.finCat;
    document.querySelectorAll("#finCategoryFilters [data-fin-cat]").forEach((b) => {
      b.setAttribute("aria-pressed", String(b.dataset.finCat === state.finCategory));
    });
    renderFinanceTxList();
  });
  document.getElementById("finClearSearchBtn").addEventListener("click", () => {
    state.finQuery = "";
    state.finCategory = "すべて";
    document.getElementById("finSearchInput").value = "";
    document.querySelectorAll("#finCategoryFilters [data-fin-cat]").forEach((b) => {
      b.setAttribute("aria-pressed", String(b.dataset.finCat === state.finCategory));
    });
    renderFinanceTxList();
  });

  // 記録シート（出席 & バイト打刻）
  document.querySelectorAll("[data-rec-view]").forEach((btn) => {
    btn.addEventListener("click", () => setRecordView(btn.dataset.recView));
  });
  // 出席も1タップ方式：出席／遅刻／欠席はタップした瞬間に即時記録する。
  // 「一部（時限選択）」だけはチップで時限選択を開き、時限をタップするたびに即時記録する。
  document.querySelectorAll("[data-attend-status]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const type = btn.dataset.attendStatus;
      if (type === "partial") {
        state.attendStatus = "partial";
        state.partialOpen = true;
        renderPartialPeriodsPicker();
        renderAttendChipStates();
        return;
      }
      state.partialOpen = false;
      recordAttendance(type, {});
    });
  });
  document.getElementById("periodPickerGrid").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-period]");
    if (!btn || btn.disabled) return;
    const p = btn.dataset.period;
    const cur = state.partialPeriods[p] || "present";
    const next = PARTIAL_CYCLE[(PARTIAL_CYCLE.indexOf(cur) + 1) % PARTIAL_CYCLE.length];
    state.partialPeriods[p] = next;
    // 時限を選んだ時点で、その内容で「一部」を即時記録する
    recordAttendance("partial", buildPartialPeriodsToSave(getJstNow()));
  });
  // バイト打刻は1タップ方式：チップを押した瞬間に現在時刻で即時記録する
  document.querySelectorAll("[data-shift-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      recordShiftStamp(btn.dataset.shiftAction);
    });
  });

  // 「一部」の保存用 periods を組み立てる（当日の授業時限ぶんだけ、H.R は対象外）
  function buildPartialPeriodsToSave(jst) {
    const periodsToSave = {};
    const daySlots = getDayClassSlots(jst.wdJp).filter((s) => !s.isHR);
    if (daySlots.length > 0) {
      daySlots.forEach((s) => {
        periodsToSave[String(s.period)] = state.partialPeriods[String(s.period)] || "present";
      });
    } else {
      ["1", "2", "3", "4"].forEach((p) => {
        periodsToSave[p] = state.partialPeriods[p] || "present";
      });
    }
    return periodsToSave;
  }

  // 1タップ出席記録：タップした瞬間に attendance[日付] へ保存し、パネル・chrono へミラーする。
  // メモ欄の現在値もあわせて保存する（メモ欄には保存済みメモが初期表示されるため、
  // 打ち直しでもメモは保持される）。別のステータスをタップすると上書き（打ち直し）になる。
  function recordAttendance(type, periodsToSave) {
    const jst = getJstNow();
    state.attendStatus = type;
    const memoEl = document.getElementById("attendMemo");
    const memo = memoEl ? memoEl.value.trim() : "";
    const periods = periodsToSave || {};

    mainData.attendance[jst.dateStr] = {
      type,
      periods,
      updatedAt: Date.now(),
      ...(memo ? { memo } : {})
    };

    if (saveMainData()) {
      mirrorAttendanceToPanelAndChrono(jst.dateStr, jst.wdJp, type, periods);
      renderAllDataViews();
      flashRecordedChip(document.querySelector(`[data-attend-status="${type}"]`));
      showToast(`出席（${ATTEND_LABELS[type] || type}）を記録しました`);
    }
  }

  // メモは出席記録とは独立に、後から付ける／直せる（フォーム送信＝メモだけ保存）
  // メモはパネル・chrono へはミラーされないため、ミラー更新は行わない。
  document.getElementById("attendForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const jst = getJstNow();
    const memoEl = document.getElementById("attendMemo");
    const memo = memoEl.value.trim();
    const entry = mainData.attendance[jst.dateStr];
    if (!entry || typeof entry !== "object") {
      showToast("先に出席ステータスをタップして記録してください");
      return;
    }
    if ((entry.memo || "") === memo) return;
    if (memo) {
      entry.memo = memo;
    } else {
      delete entry.memo;
    }
    entry.updatedAt = Date.now();
    if (saveMainData()) {
      renderAllDataViews();
      showToast(memo ? "メモを保存しました" : "メモを削除しました");
    }
  });

  // 1タップ打刻：タップした瞬間の時刻で work[日付] へ保存し、shift_clock へミラーする。
  // 同じ区分をもう一度タップすると、その時刻で打ち直し（上書き）になる。
  function recordShiftStamp(action) {
    const jst = getJstNow();

    const prevWorkEntry = mainData.work[jst.dateStr] && typeof mainData.work[jst.dateStr] === "object"
      ? JSON.parse(JSON.stringify(mainData.work[jst.dateStr]))
      : null;

    if (!mainData.work[jst.dateStr] || typeof mainData.work[jst.dateStr] !== "object") {
      mainData.work[jst.dateStr] = { in: null, breaks: [], out: null, memo: "" };
    }
    const entry = mainData.work[jst.dateStr];
    if (!Array.isArray(entry.breaks)) entry.breaks = [];

    if (action === "出勤") {
      entry.in = jst.hmText;
    } else if (action === "休憩開始") {
      entry.breaks.push({ start: jst.hmText, end: null });
    } else if (action === "休憩終了") {
      const openBreak = [...entry.breaks].reverse().find((b) => b && b.start && !b.end);
      if (openBreak) {
        openBreak.end = jst.hmText;
      } else {
        entry.breaks.push({ start: jst.hmText, end: jst.hmText });
      }
    } else if (action === "退勤") {
      entry.out = jst.hmText;
    } else {
      return;
    }
    entry.updatedAt = Date.now();

    if (saveMainData()) {
      mirrorWorkToShiftClock(jst.dateStr, prevWorkEntry, entry);
      renderRecordLogs();
      flashRecordedChip(document.querySelector(`[data-shift-action="${action}"]`));
      showToast(`バイト「${action}」(${jst.hmText})を記録しました`);
    }
  }

  // メモは打刻とは独立に、後から付ける／直せる（フォーム送信＝メモだけ保存）
  document.getElementById("shiftForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const jst = getJstNow();
    const memoEl = document.getElementById("shiftMemo");
    const memo = memoEl.value.trim();

    const prevWorkEntry = mainData.work[jst.dateStr] && typeof mainData.work[jst.dateStr] === "object"
      ? JSON.parse(JSON.stringify(mainData.work[jst.dateStr]))
      : null;

    if (!mainData.work[jst.dateStr] || typeof mainData.work[jst.dateStr] !== "object") {
      if (!memo) return;
      mainData.work[jst.dateStr] = { in: null, breaks: [], out: null, memo: "" };
    }
    const entry = mainData.work[jst.dateStr];
    if (!Array.isArray(entry.breaks)) entry.breaks = [];
    if ((entry.memo || "") === memo) return;
    entry.memo = memo;
    entry.updatedAt = Date.now();

    if (saveMainData()) {
      mirrorWorkToShiftClock(jst.dateStr, prevWorkEntry, entry);
      renderRecordLogs();
      showToast(memo ? "メモを保存しました" : "メモを削除しました");
    }
  });

  // 日記 CRUD
  const diaryForm = document.getElementById("diaryForm");
  const diaryEditId = document.getElementById("diaryEditId");
  const diaryTitleInput = document.getElementById("diaryTitleInput");
  const diaryInput = document.getElementById("diaryInput");
  const diarySubmitBtn = document.getElementById("diarySubmitBtn");
  const diaryCancelEditBtn = document.getElementById("diaryCancelEditBtn");

  function resetDiaryForm() {
    diaryEditId.value = "";
    diaryTitleInput.value = "";
    diaryInput.value = "";
    diarySubmitBtn.textContent = "日記へ追記する";
    diaryCancelEditBtn.hidden = true;
  }

  diaryCancelEditBtn.addEventListener("click", resetDiaryForm);

  diaryForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const body = diaryInput.value.trim();
    const title = diaryTitleInput.value.trim();
    if (!body) return;
    const editId = diaryEditId.value;
    const nowTs = Date.now();
    if (editId) {
      const target = mainData.diary.find((d) => String(d.id) === editId);
      if (target) {
        target.title = title;
        target.body = body;
        target.updatedAt = nowTs;
      }
    } else {
      const jst = getJstNow();
      mainData.diary.unshift({
        id: genId("diary"),
        date: jst.dateStr,
        title,
        body,
        updatedAt: nowTs
      });
    }
    if (saveMainData()) {
      resetDiaryForm();
      renderDiary();
      showToast(editId ? "日記を更新しました" : "日記を保存しました");
    }
  });

  document.getElementById("diaryList").addEventListener("click", (e) => {
    const editBtn = e.target.closest("[data-edit-diary]");
    if (editBtn) {
      const entry = mainData.diary.find((d) => String(d.id) === editBtn.dataset.editDiary);
      if (!entry) return;
      diaryEditId.value = entry.id;
      diaryTitleInput.value = entry.title || "";
      diaryInput.value = entry.body || "";
      diarySubmitBtn.textContent = "日記を更新する";
      diaryCancelEditBtn.hidden = false;
      diaryInput.focus();
      return;
    }
    const delBtn = e.target.closest("[data-delete-diary]");
    if (delBtn) {
      const id = delBtn.dataset.deleteDiary;
      mainData.diary = mainData.diary.filter((d) => String(d.id) !== id);
      if (diaryEditId.value === id) resetDiaryForm();
      if (saveMainData()) {
        renderDiary();
        showToast("日記を削除しました");
      }
    }
  });

  // つぶやき CRUD & autoPost設定
  document.getElementById("postForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = document.getElementById("postInput");
    const text = input.value.trim();
    if (!text) return;
    mainData.posts.unshift({
      id: genId("post"),
      at: Date.now(),
      text,
      star: false,
      reply: null
    });
    if (saveMainData()) {
      input.value = "";
      renderPosts();
      renderHomeDigest();
      showToast("つぶやきを保存しました");
    }
  });

  document.getElementById("postsList").addEventListener("click", (e) => {
    const starBtn = e.target.closest("[data-star-post]");
    if (starBtn) {
      const target = mainData.posts.find((p) => String(p.id) === starBtn.dataset.starPost);
      if (!target) return;
      target.star = !target.star;
      if (saveMainData()) {
        renderPosts();
      }
      return;
    }
    const delBtn = e.target.closest("[data-delete-post]");
    if (delBtn) {
      const id = delBtn.dataset.deletePost;
      mainData.posts = mainData.posts.filter((p) => String(p.id) !== id);
      if (saveMainData()) {
        renderPosts();
        renderHomeDigest();
        showToast("つぶやきを削除しました");
      }
    }
  });

  document.getElementById("autoPostToggleBtn").addEventListener("click", () => {
    mainData.settings.autoPost = !mainData.settings.autoPost;
    if (saveMainData()) {
      renderPosts();
      showToast(`自動つぶやき設定を${mainData.settings.autoPost ? "ON" : "OFF"}にしました`);
    }
  });

  // 入口（GATEWAY）起動 & 設定保存
  document.getElementById("panel-gateway").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-gateway-key]");
    if (!btn) return;
    launchGateway(btn.dataset.gatewayKey);
  });

  document.getElementById("hudSettingsForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const loc = document.getElementById("settingWeatherLocation").value;
    const freq = document.getElementById("settingSpeechFrequency").value;
    mainData.settings.weatherLocation = loc === "hayato" ? "hayato" : "kagoshima";
    mainData.settings.speechFrequency = freq === "quiet" ? "quiet" : "normal";

    document.querySelectorAll("[data-setting-gw]").forEach((input) => {
      const key = input.dataset.settingGw;
      const val = input.value.trim();
      mainData.settings.gateway[key] = isSafeHttpUrl(val) ? val : DEFAULT_GATEWAY[key];
    });

    if (saveMainData()) {
      renderGateway();
      renderWeather();
      rebuildSpeechQueue(false);
      showToast("設定を保存しました");
    }
  });

  document.getElementById("resetGatewaySettingsBtn").addEventListener("click", () => {
    mainData.settings.gateway = { ...DEFAULT_GATEWAY };
    mainData.settings.weatherLocation = "kagoshima";
    mainData.settings.speechFrequency = "normal";
    if (saveMainData()) {
      renderGateway();
      renderWeather();
      rebuildSpeechQueue(false);
      showToast("設定を既定値に戻しました");
    }
  });

  // 依頼 CRUD
  document.querySelectorAll("[data-req-view]").forEach((btn) => {
    btn.addEventListener("click", () => setRequestView(btn.dataset.reqView));
  });

  const newRequestBtn = document.getElementById("newRequestBtn");
  const requestForm = document.getElementById("requestForm");
  newRequestBtn.addEventListener("click", () => {
    const nextOpen = requestForm.hidden;
    requestForm.hidden = !nextOpen;
    newRequestBtn.setAttribute("aria-expanded", String(nextOpen));
    if (nextOpen) document.getElementById("reqTitleInput").focus();
  });
  document.getElementById("reqCancelBtn").addEventListener("click", () => {
    requestForm.hidden = true;
    newRequestBtn.setAttribute("aria-expanded", "false");
  });
  requestForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const titleEl = document.getElementById("reqTitleInput");
    const bodyEl = document.getElementById("reqBodyInput");
    const title = titleEl.value.trim();
    const body = bodyEl.value.trim();
    if (!title) return;
    mainData.requests.unshift({
      id: genId("req"),
      at: Date.now(),
      title,
      body,
      status: "受付待ち",
      note: ""
    });
    if (saveMainData()) {
      titleEl.value = "";
      bodyEl.value = "";
      requestForm.hidden = true;
      newRequestBtn.setAttribute("aria-expanded", "false");
      state.reqView = "active";
      setRequestView("active");
      renderHomeDigest();
      rebuildSpeechQueue(true);
      showToast("依頼を送信しました（受付待ち）");
    }
  });

  document.getElementById("reqList").addEventListener("click", (e) => {
    const editBtn = e.target.closest("[data-answer-edit]");
    if (editBtn) {
      state.answerEditingId = editBtn.dataset.answerEdit;
      renderRequests();
      const input = document.querySelector(`[data-answer-input="${CSS.escape(state.answerEditingId)}"]`);
      if (input) input.focus();
      return;
    }
    const delBtn = e.target.closest("[data-delete-request]");
    if (!delBtn) return;
    const id = delBtn.dataset.deleteRequest;
    const targetReq = mainData.requests.find((r) => String(r.id) === id);
    if (targetReq) {
      const eff = getEffectiveRequest(targetReq);
      if (eff.status === "進行中" || eff.status === "要確認") {
        if (!window.confirm("うみが対応中の依頼です。取り消しますか？")) return;
      }
    }
    mainData.requests = mainData.requests.filter((r) => String(r.id) !== id);
    if (saveMainData()) {
      if (state.answerEditingId === id) state.answerEditingId = null;
      renderRequests();
      renderHomeDigest();
      rebuildSpeechQueue(false);
      showToast("依頼を削除しました");
    }
  });

  document.getElementById("reqList").addEventListener("submit", (e) => {
    const form = e.target.closest("[data-answer-form]");
    if (!form) return;
    e.preventDefault();
    const id = form.dataset.answerForm;
    const req = mainData.requests.find((r) => String(r.id) === id);
    if (!req) return;
    const eff = getEffectiveRequest(req);
    if (!eff.questionId) return;
    const input = form.querySelector("[data-answer-input]");
    const text = input ? input.value.trim() : "";
    if (!text) return;
    req.answer = { questionId: eff.questionId, text, at: Date.now() };
    if (saveMainData()) {
      state.answerEditingId = null;
      renderRequests();
      renderHomeDigest();
      rebuildSpeechQueue(false);
      showToast("回答を送信しました");
    }
  });

  // Tablist キーボード操作
  document.querySelectorAll('[role="tablist"]').forEach((tablist) => {
    tablist.addEventListener("keydown", (e) => {
      const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
      if (!keys.includes(e.key)) return;
      const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
      const idx = tabs.indexOf(document.activeElement);
      if (idx < 0) return;
      e.preventDefault();
      let nextIdx = idx;
      if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
      else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = tabs.length - 1;
      const next = tabs[nextIdx];
      next.focus();
      next.click();
    });
  });

  // Escapeキー
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (state.activeOverlay || (!WIDE_PANE_MQ.matches && state.activeTab !== "home")) {
      closeCurrentSheet();
    }
  });

  WIDE_PANE_MQ.addEventListener("change", () => updateView(false));

  // 他タブ・D1プルによる最新化
  window.addEventListener("storage", (e) => {
    if ([MAIN_KEY, HOUSEHOLD_KEY, UMI_KEY, TIMETABLE_KEY, CHRONO_KEY, DEADLINE_KEY].includes(e.key)) {
      reloadMainData();
      reloadUmiData();
      renderAllDataViews();
    }
  });

  window.addEventListener("dt-d1-sync-status", (e) => {
    const key = e.detail?.appKey;
    if (["umi_hud", "timetable", "calendar", "deadline"].includes(key)) {
      reloadMainData();
      reloadUmiData();
      renderAllDataViews();
    }
  });

  window.addEventListener("dt-d1-before-reload", (e) => {
    const key = e.detail?.appKey;
    if (["umi_hud", "timetable", "calendar", "deadline"].includes(key)) {
      e.preventDefault();
      reloadMainData();
      reloadUmiData();
      renderAllDataViews();
    }
  });

  function restoreFromHash() {
    const raw = window.location.hash.replace(/^#/, "");
    if (!raw || raw === "home") return;
    const params = new URLSearchParams(raw);
    const tab = params.get("tab");
    const overlay = params.get("overlay");
    const view = params.get("view");
    if (["home", "diary", "posts", "school", "finance"].includes(tab)) {
      state.activeTab = tab;
    }
    if (["weather", "record", "gateway", "requests"].includes(overlay)) {
      state.activeOverlay = overlay;
    }
    if (tab === "school" && view === "week") setSchoolView("week");
    if (tab === "finance" && ["assets", "search"].includes(view)) setFinanceView(view);
  }

  /* ============================================================
     15.5 アバターモーション（状態機械: still / idle / smile）
     既定は静止画（still）のまま。18〜40秒に1回だけ待機ループを
     1周再生し（idle）、タップで笑顔クリップを再生する（smile）。
     切り替えは静止画の上への約0.6秒クロスフェード。
     動画エラー・再生拒否・モーション抑制時はレパートリー全体を
     無効化し、従来どおり静止画だけの表示に戻す。
     ============================================================ */
  function initAvatarVideo() {
    const wrap = document.getElementById("umiAvatarWrap");
    const idleVideo = document.getElementById("umiAvatarIdle");
    const smileVideo = document.getElementById("umiAvatarSmile");
    if (!wrap || !idleVideo || !smileVideo) return;
    const videos = [idleVideo, smileVideo];
    const FADE_MS = 650;         // CSS の opacity transition（0.6s）＋余裕
    const SMILE_HOLD_MS = 1200;  // 笑顔の最終フレームを保持する時間
    const CLIP_MS = 8000;        // 両クリップとも8秒
    let state = "still";         // still | idle | smile | disabled
    let finishing = false;       // フェードアウト中（タップ・次回予約を受けない）
    let idleTimer = null;
    let actionTimer = null;

    const shellEl = document.getElementById("hudShell");
    const sheetOpen = () => !!shellEl && shellEl.dataset.mobileSheetOpen === "true";
    const blocked = () => document.hidden || sheetOpen();
    const activeVideo = () => (state === "idle" ? idleVideo : state === "smile" ? smileVideo : null);

    function clearIdleTimer() {
      if (idleTimer !== null) { window.clearTimeout(idleTimer); idleTimer = null; }
    }
    function clearActionTimer() {
      if (actionTimer !== null) { window.clearTimeout(actionTimer); actionTimer = null; }
    }

    // レパートリー全体の無効化（従来の静止画表示に完全に戻す）
    function disable() {
      if (state === "disabled") return;
      state = "disabled";
      finishing = false;
      clearIdleTimer();
      clearActionTimer();
      videos.forEach((v) => {
        v.classList.remove("umi-avatar-video--on");
        v.classList.add("umi-avatar-video--off");
        try { v.pause(); } catch (_) { /* noop */ }
      });
    }

    function scheduleIdle(delayMs) {
      clearIdleTimer();
      if (state === "disabled") return;
      const wait = typeof delayMs === "number" ? delayMs : 18000 + Math.random() * 22000;
      idleTimer = window.setTimeout(onIdleTimer, wait);
    }

    function onIdleTimer() {
      idleTimer = null;
      if (state !== "still" || finishing) return;
      if (blocked()) { scheduleIdle(5000); return; }  // 隠れている/シート中は少し後に再試行
      playClip("idle");
    }

    function playClip(kind) {
      const video = kind === "idle" ? idleVideo : smileVideo;
      state = kind;
      finishing = false;
      try { video.currentTime = 0; } catch (_) { /* noop */ }
      const playPromise = video.play();
      if (playPromise && typeof playPromise.catch === "function") {
        // 再生が拒否されたらレパートリーを無効化して静止画に戻す
        playPromise.catch(() => disable());
      }
      video.classList.add("umi-avatar-video--on");
      clearActionTimer();
      if (kind === "idle") {
        // ended が来ない場合の保険（1周＋余裕で静止画へ戻す）
        actionTimer = window.setTimeout(finishClip, CLIP_MS + 2500);
      }
    }

    // 再生終了 → （笑顔は最終フレームを保持してから）フェードアウトして静止画へ
    function finishClip() {
      if ((state !== "idle" && state !== "smile") || finishing) return;
      finishing = true;
      clearActionTimer();
      const video = activeVideo();
      if (video) video.classList.remove("umi-avatar-video--on");
      actionTimer = window.setTimeout(() => {
        actionTimer = null;
        if (video) {
          try { video.pause(); video.currentTime = 0; } catch (_) { /* noop */ }
        }
        finishing = false;
        if (state === "disabled") return;
        state = "still";
        scheduleIdle();
      }, FADE_MS);
    }

    // 画面が隠れた/シートが開いた時の即時中断（フェードなしで静止画へ）
    function cancelToStill() {
      clearActionTimer();
      const video = activeVideo();
      if (video) {
        video.classList.remove("umi-avatar-video--on");
        try { video.pause(); video.currentTime = 0; } catch (_) { /* noop */ }
      }
      finishing = false;
      if (state !== "disabled") state = "still";
    }

    videos.forEach((v) => {
      // <source> の error はバブルしないため capture で受ける
      v.addEventListener("error", disable, true);
      v.addEventListener("ended", () => {
        if (state === "idle" && v === idleVideo) finishClip();
        if (state === "smile" && v === smileVideo && !finishing) {
          // 笑顔は最終フレームを保持してから戻る
          clearActionTimer();
          actionTimer = window.setTimeout(finishClip, SMILE_HOLD_MS);
        }
      });
    });

    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      disable();
      return;
    }

    // タップ（とキーボード）で笑顔。再生中・フェード中・シート中は無視（キューしない）
    const onTap = () => {
      if (state !== "still" || finishing || blocked()) return;
      playClip("smile");
    };
    wrap.addEventListener("click", onTap);
    wrap.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); onTap(); }
    });

    // ページが隠れている間は予約を止め、再生中なら静止画へ戻す
    document.addEventListener("visibilitychange", () => {
      if (state === "disabled") return;
      if (document.hidden) {
        clearIdleTimer();
        if (state === "idle" || state === "smile") cancelToStill();
      } else if (state === "still" && !finishing) {
        scheduleIdle();
      }
    });

    // シートが開いたら予約を止め、再生中なら静止画へ戻す。閉じたら再開
    if (shellEl && window.MutationObserver) {
      new MutationObserver(() => {
        if (state === "disabled") return;
        if (sheetOpen()) {
          clearIdleTimer();
          if (state === "idle" || state === "smile") cancelToStill();
        } else if (state === "still" && !finishing && !document.hidden) {
          scheduleIdle();
        }
      }).observe(shellEl, { attributes: true, attributeFilter: ["data-mobile-sheet-open"] });
    }

    // 10秒経ってもソースが無い（readyState が進まず networkState=NO_SOURCE）場合は無効化
    window.setTimeout(() => {
      videos.forEach((v) => {
        if (v.error || (v.readyState < 2 && v.networkState === 3)) disable();
      });
    }, 10000);

    scheduleIdle();
  }

  /* ============================================================
     16. 初期化
     ============================================================ */
  const initJst = getJstNow();
  initAvatarVideo();
  state.selectedWeekday = initJst.wdJp;
  initWeekdayPills();
  renderAllDataViews();
  buildClockRollers();
  updateClock();
  scheduleClockTick();
  restoreFromHash();
  updateView(false);
  // 幅が変わったらグライドの位置を実測し直す（アニメーションなしで即合わせる）
  window.addEventListener("resize", () => positionNavGlide(false));

  // 起動時に他アプリ最新化を試行（未接続なら無視）
  syncExternalApp("timetable");
  syncExternalApp("calendar");
  syncExternalApp("shift_clock");

  // Open-Meteo 天気取得 & 30分ごと更新
  refreshWeather(false);
  setInterval(() => {
    if (!document.hidden) refreshWeather(false);
  }, 30 * 60 * 1000);
})();
