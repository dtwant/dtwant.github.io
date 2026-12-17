/* MOMO LINK Phase 1 — うみ⇔もも連絡板の専用JS。
 *
 * データ: localStorage キー dt_momo_link_v1 に
 *   { version: 1,
 *     rules: { version, versionLabel, updatedAt, changelog, sections: [{title, items:[{n,text}]}] },
 *     ack:   { version, readAt, by } | null }
 * を保持する。これがそのまま D1 レコードの payload になる。
 *
 * 同期: 共有 runtime（dt-d1-runtime.js）の自動同期は PATHS / LIVE_APP_KEYS の
 * 許可リスト方式で momo_link を含まないため発動しない。代わりに focus-lab と
 * 同じ専用ブリッジ方式（dt-sync-app-bridge.js + dt-sync-gateway-client.js、
 * どちらも共有ファイルの読み取り利用のみ・無変更）で appKey=momo_link を同期する。
 * Worker 側は appKey を正規表現で検証するだけで records/changes に許可リストは
 * 無いため、サーバー側の変更なしで同期できる（daily backup の対象外なだけ）。
 */
(function (root) {
  'use strict';

  const APP_KEY = 'momo_link';
  const STORAGE_KEY = 'dt_momo_link_v1';
  const RECORD_KEY = 'localStorage:dt_momo_link_v1';
  const PROVIDER_KEY = 'dt_sync_provider_momo_link';
  const DEVICE_KEY = 'dt_momo_link_device_id';
  const REVISION_KEY = 'dt_d1_sync_revision_momo_link';
  const BACKUP_KEY = 'dt_d1_pre_cutover_backup_momo_link';

  const DEFAULT_RULES = (root.MLINK_DEFAULT_RULES && typeof root.MLINK_DEFAULT_RULES === 'object')
    ? root.MLINK_DEFAULT_RULES : null;

  function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function normalizeRules(rules) {
    if (!isObject(rules) || !Array.isArray(rules.sections)) return null;
    return {
      version: Number.isInteger(rules.version) ? rules.version : 1,
      versionLabel: typeof rules.versionLabel === 'string' && rules.versionLabel ? rules.versionLabel : 'v1',
      updatedAt: typeof rules.updatedAt === 'string' ? rules.updatedAt : null,
      changelog: typeof rules.changelog === 'string' ? rules.changelog : '',
      sections: rules.sections
        .filter((section) => isObject(section) && typeof section.title === 'string' && Array.isArray(section.items))
        .map((section) => ({
          title: section.title,
          items: section.items
            .filter((item) => isObject(item) && typeof item.text === 'string')
            .map((item) => ({ n: Number.isInteger(item.n) ? item.n : null, text: item.text }))
        }))
    };
  }

  function normalizeAck(ack) {
    if (!isObject(ack) || typeof ack.version !== 'string' || typeof ack.readAt !== 'string') return null;
    return { version: ack.version, readAt: ack.readAt, by: typeof ack.by === 'string' ? ack.by : 'momo' };
  }

  /* Phase 2: スキル取り込みサイン { skillId: {version, readAt, by} } */
  function normalizeSkillAcks(value) {
    const out = {};
    if (!isObject(value)) return out;
    for (const [id, entry] of Object.entries(value)) {
      if (isObject(entry) && typeof entry.readAt === 'string') {
        out[id] = {
          version: Number.isInteger(entry.version) ? entry.version : 1,
          readAt: entry.readAt,
          by: typeof entry.by === 'string' ? entry.by : 'momo'
        };
      }
    }
    return out;
  }

  /* Phase 2: 報告欄 [{id, kind, text, at, by}] */
  const REPORT_KINDS = ['progress', 'done', 'stuck', 'question', 'test'];
  function normalizeReports(value) {
    if (!Array.isArray(value)) return [];
    return value
      .filter((r) => isObject(r) && typeof r.id === 'string' && typeof r.text === 'string' && typeof r.at === 'string')
      .map((r) => ({
        id: r.id,
        kind: REPORT_KINDS.includes(r.kind) ? r.kind : 'progress',
        text: r.text.slice(0, 4000),
        at: r.at,
        by: typeof r.by === 'string' ? r.by : 'momo'
      }))
      .sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0))
      .slice(0, 50);
  }

  function normalizeState(value) {
    if (!isObject(value)) return null;
    const rules = normalizeRules(value.rules) || normalizeRules(DEFAULT_RULES);
    if (!rules) return null;
    return {
      version: 1, rules, ack: normalizeAck(value.ack),
      skillAcks: normalizeSkillAcks(value.skillAcks),
      reports: normalizeReports(value.reports)
    };
  }

  function seedState() {
    return { version: 1, rules: normalizeRules(DEFAULT_RULES), ack: null, skillAcks: {}, reports: [] };
  }

  function readState() {
    try {
      const raw = root.localStorage.getItem(STORAGE_KEY);
      if (raw === null) return null;
      return normalizeState(JSON.parse(raw));
    } catch (_) {
      return null;
    }
  }

  function writeState(state) {
    try {
      root.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      return true;
    } catch (_) {
      return false;
    }
  }

  /* ブリッジ用マージ: ルールは版が新しい方（同版なら updatedAt が新しい方、
   * それも同点ならリモートに寄せて収束させる）、読了サインは readAt が新しい方。 */
  function mergeStates(localValue, remoteValue) {
    const local = normalizeState(localValue);
    const remote = normalizeState(remoteValue);
    if (!local) return remote;
    if (!remote) return local;

    let rules;
    if (local.rules.version !== remote.rules.version) {
      rules = local.rules.version > remote.rules.version ? local.rules : remote.rules;
    } else {
      const localAt = Date.parse(local.rules.updatedAt || '') || 0;
      const remoteAt = Date.parse(remote.rules.updatedAt || '') || 0;
      rules = localAt > remoteAt ? local.rules : remote.rules;
    }

    let ack = null;
    if (local.ack && remote.ack) {
      ack = (Date.parse(local.ack.readAt) || 0) > (Date.parse(remote.ack.readAt) || 0) ? local.ack : remote.ack;
    } else {
      ack = local.ack || remote.ack || null;
    }

    /* スキル取り込みサインはスキルIDごとに新しい方、報告は id の和集合（新しい方優先）。 */
    const skillAcks = {};
    for (const src of [remote.skillAcks, local.skillAcks]) {
      for (const [id, entry] of Object.entries(src || {})) {
        if (!skillAcks[id] || (Date.parse(entry.readAt) || 0) >= (Date.parse(skillAcks[id].readAt) || 0)) {
          skillAcks[id] = entry;
        }
      }
    }
    const reportById = new Map();
    for (const r of [...(remote.reports || []), ...(local.reports || [])]) {
      const prev = reportById.get(r.id);
      if (!prev || (Date.parse(r.at) || 0) >= (Date.parse(prev.at) || 0)) reportById.set(r.id, r);
    }
    const reports = normalizeReports([...reportById.values()]);

    return { version: 1, rules, ack, skillAcks, reports };
  }

  function formatJst(iso) {
    const ms = Date.parse(iso || '');
    if (!Number.isFinite(ms)) return '';
    try {
      return new Intl.DateTimeFormat('ja-JP', {
        timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12: false
      }).format(new Date(ms)) + ' JST';
    } catch (_) {
      return iso;
    }
  }

  function init() {
    const rootEl = document.querySelector('[data-mlink-root]');
    if (!rootEl) return;

    const els = {
      sync: rootEl.querySelector('[data-mlink-sync]'),
      syncLabel: rootEl.querySelector('[data-mlink-sync-label]'),
      syncNote: rootEl.querySelector('[data-mlink-sync-note]'),
      version: rootEl.querySelector('[data-mlink-version]'),
      summary: rootEl.querySelector('[data-mlink-summary]'),
      stateSymbol: rootEl.querySelector('[data-mlink-state-symbol]'),
      stateLabel: rootEl.querySelector('[data-mlink-state-label]'),
      summaryVersion: rootEl.querySelector('[data-mlink-summary-version]'),
      summaryUpdated: rootEl.querySelector('[data-mlink-summary-updated]'),
      summaryAck: rootEl.querySelector('[data-mlink-summary-ack]'),
      changelogTitle: rootEl.querySelector('[data-mlink-changelog-title]'),
      changelog: rootEl.querySelector('[data-mlink-changelog]'),
      jump: rootEl.querySelector('[data-mlink-jump]'),
      stripRuleCell: rootEl.querySelector('[data-mlink-strip-rule-symbol]') ? rootEl.querySelector('[data-mlink-strip-rule-symbol]').closest('.mlink-strip-cell') : null,
      stripRuleSymbol: rootEl.querySelector('[data-mlink-strip-rule-symbol]'),
      stripRuleText: rootEl.querySelector('[data-mlink-strip-rule-text]'),
      stripRuleSub: rootEl.querySelector('[data-mlink-strip-rule-sub]'),
      stripSkillNum: rootEl.querySelector('[data-mlink-strip-skill-num]'),
      stripSkillDen: rootEl.querySelector('[data-mlink-strip-skill-den]'),
      stripSkillBar: rootEl.querySelector('[data-mlink-strip-skill-bar]'),
      stripSkillSub: rootEl.querySelector('[data-mlink-strip-skill-sub]'),
      stripReportNum: rootEl.querySelector('[data-mlink-strip-report-num]'),
      stripReportSub: rootEl.querySelector('[data-mlink-strip-report-sub]'),
      skillsMeta: rootEl.querySelector('[data-mlink-skills-meta]'),
      reportsMeta: rootEl.querySelector('[data-mlink-reports-meta]'),
      nextSkill: rootEl.querySelector('[data-mlink-next-skill]'),
      index: rootEl.querySelector('[data-mlink-index]'),
      rules: rootEl.querySelector('[data-mlink-rules]'),
      ackStatus: rootEl.querySelector('[data-mlink-ack-status]'),
      ackTag: rootEl.querySelector('[data-mlink-ack-tag]'),
      ackMain: rootEl.querySelector('[data-mlink-ack-main]'),
      ackSub: rootEl.querySelector('[data-mlink-ack-sub]'),
      ackExpected: rootEl.querySelector('[data-mlink-ack-expected]'),
      ackVersion: rootEl.querySelector('[data-mlink-ack-version]'),
      ackMismatch: rootEl.querySelector('[data-mlink-ack-mismatch]'),
      ackNote: rootEl.querySelector('[data-mlink-ack-note]'),
      btnSync: rootEl.querySelector('[data-mlink-action="sync"]'),
      btnEnable: rootEl.querySelector('[data-mlink-action="enable"]'),
      btnAck: rootEl.querySelector('[data-mlink-action="ack"]'),
      manifestVersion: rootEl.querySelector('[data-mlink-manifest-version]'),
      manifestChangelog: rootEl.querySelector('[data-mlink-manifest-changelog]'),
      packs: rootEl.querySelector('[data-mlink-packs]'),
      skillId: rootEl.querySelector('[data-mlink-skill-id]'),
      skillVersion: rootEl.querySelector('[data-mlink-skill-version]'),
      skillNote: rootEl.querySelector('[data-mlink-skill-note]'),
      skillAcks: rootEl.querySelector('[data-mlink-skill-acks]'),
      btnSkillAck: rootEl.querySelector('[data-mlink-action="skill-ack"]'),
      assets: rootEl.querySelector('[data-mlink-assets]'),
      templates: rootEl.querySelector('[data-mlink-templates]'),
      tests: rootEl.querySelector('[data-mlink-tests]'),
      reportKind: rootEl.querySelector('[data-mlink-report-kind]'),
      reportText: rootEl.querySelector('[data-mlink-report-text]'),
      reportNote: rootEl.querySelector('[data-mlink-report-note]'),
      reports: rootEl.querySelector('[data-mlink-reports]'),
      btnReport: rootEl.querySelector('[data-mlink-action="report"]')
    };

    const MANIFEST = (root.MLINK_MANIFEST && typeof root.MLINK_MANIFEST === 'object') ? root.MLINK_MANIFEST : null;
    const REPORT_KIND_LABELS = { progress: '学習進捗', done: '完了', stuck: '詰まり', question: '確認事項', test: 'テストの答え' };

    let state = readState();
    if (!state) {
      state = seedState();
      if (state.rules) writeState(state);
    }

    function setSync(kind, label, note) {
      if (els.sync) els.sync.dataset.state = kind;
      if (els.syncLabel) els.syncLabel.textContent = label;
      if (els.syncNote) {
        if (note) {
          els.syncNote.textContent = note;
          els.syncNote.hidden = false;
        } else {
          els.syncNote.textContent = '';
          els.syncNote.hidden = true;
        }
      }
    }

    const STATUS_LABELS = {
      online: '同期済み', working: '同期中…', local: 'ローカル',
      error: '同期エラー', conflict: '競合'
    };

    /* 読了状態: サインなし=unread / 最新版のサイン=current / 旧版のサイン=stale。
     * 色だけでなく記号＋文言でも示す（サマリーとサイン欄で同じ判定を使う）。 */
    function ackState() {
      if (!state || !state.rules) return 'unread';
      if (!state.ack) return 'unread';
      return state.ack.version === state.rules.versionLabel ? 'current' : 'stale';
    }

    const ACK_STATE_VIEW = {
      unread: { symbol: '●', summaryLabel: 'もも未読', tag: '● 未読' },
      current: { symbol: '✓', summaryLabel: 'もも読了済み', tag: '✓ 読了済み' },
      stale: { symbol: '▲', summaryLabel: '旧版のみ読了（要再読）', tag: '▲ 要再読・旧版' }
    };

    function setAckFeedback(kind, text) {
      if (!els.ackNote) return;
      if (kind) els.ackNote.dataset.kind = kind;
      else delete els.ackNote.dataset.kind;
      els.ackNote.textContent = text;
    }

    function render() {
      if (!state || !state.rules) {
        if (els.rules) els.rules.innerHTML = '<p class="mlink-loading">ルールデータがありません。</p>';
        return;
      }
      const label = state.rules.versionLabel;
      const ack = state.ack;
      const kind = ackState();
      const view = ACK_STATE_VIEW[kind];

      if (els.version) els.version.textContent = label;

      /* --- 状態サマリー --- */
      if (els.summary) els.summary.dataset.state = kind;
      if (els.stateSymbol) els.stateSymbol.textContent = view.symbol;
      if (els.stateLabel) els.stateLabel.textContent = view.summaryLabel;
      if (els.summaryVersion) els.summaryVersion.textContent = label;
      if (els.summaryUpdated) els.summaryUpdated.textContent = state.rules.updatedAt ? formatJst(state.rules.updatedAt) : '—';
      if (els.summaryAck) {
        els.summaryAck.textContent = ack
          ? ack.version + '（' + formatJst(ack.readAt) + '）' + (kind === 'stale' ? ' ※現行は ' + label : '')
          : 'まだありません';
      }
      if (els.changelogTitle) els.changelogTitle.textContent = label + ' の変更点';
      if (els.changelog) els.changelog.textContent = state.rules.changelog || '（変更なし）';
      if (els.jump) {
        els.jump.hidden = kind === 'current';
        els.jump.textContent = kind === 'stale' ? '最新版の読了サイン欄へ →' : '読了サイン欄へ →';
      }

      /* --- 計器ストリップ（中立色。ルール状態だけ状態色を使う） --- */
      if (els.stripRuleCell) els.stripRuleCell.dataset.state = kind;
      if (els.stripRuleSymbol) els.stripRuleSymbol.textContent = view.symbol;
      if (els.stripRuleText) els.stripRuleText.textContent = kind === 'current' ? label + ' 読了' : kind === 'stale' ? label + ' 要再読' : label + ' 未読';
      if (els.stripRuleSub) {
        els.stripRuleSub.textContent = ack ? 'サイン: ' + ack.version + '（' + formatJst(ack.readAt) + '）' : 'まだサインなし';
      }
      const prog = skillProgress(null);
      if (els.stripSkillNum) els.stripSkillNum.textContent = String(prog.done);
      if (els.stripSkillDen) els.stripSkillDen.textContent = ' / ' + prog.total;
      if (els.stripSkillBar) {
        els.stripSkillBar.style.width = prog.total ? Math.round((prog.done / prog.total) * 100) + '%' : '0%';
        if (prog.total && prog.done === prog.total) els.stripSkillBar.dataset.full = 'true';
        else delete els.stripSkillBar.dataset.full;
      }
      if (els.stripSkillSub) {
        els.stripSkillSub.textContent = prog.total && prog.done === prog.total
          ? '全件取り込み済み'
          : '残り ' + (prog.total - prog.done) + ' 件' + (prog.stale ? '（旧版のまま ' + prog.stale + ' 件）' : '');
      }
      const reports = state.reports || [];
      if (els.stripReportNum) els.stripReportNum.textContent = String(reports.length);
      if (els.stripReportSub) {
        els.stripReportSub.textContent = reports.length ? '最新: ' + formatJst(reports[0].at) : '報告なし';
      }
      if (els.reportsMeta) els.reportsMeta.textContent = reports.length + ' 件';
      if (els.skillsMeta) els.skillsMeta.textContent = prog.done + ' / ' + prog.total + ' 取り込み済み';

      /* --- ルール本文＋節インデックス --- */
      if (els.index) {
        els.index.innerHTML = '';
        state.rules.sections.forEach((section, i) => {
          const nums = section.items.map((item) => item.n).filter((n) => n !== null);
          const link = document.createElement('a');
          link.className = 'mlink-index-link';
          link.href = '#mlink-sec-' + (i + 1);
          link.textContent = section.title + (nums.length ? '（' + nums[0] + '–' + nums[nums.length - 1] + '）' : '');
          els.index.appendChild(link);
        });
      }
      if (els.rules) {
        els.rules.innerHTML = '';
        state.rules.sections.forEach((section, i) => {
          const wrap = document.createElement('div');
          wrap.className = 'mlink-section';
          wrap.id = 'mlink-sec-' + (i + 1);
          const heading = document.createElement('h3');
          heading.className = 'mlink-section-title';
          const titleSpan = document.createElement('span');
          titleSpan.textContent = section.title;
          heading.appendChild(titleSpan);
          const nums = section.items.map((item) => item.n).filter((n) => n !== null);
          if (nums.length) {
            const range = document.createElement('span');
            range.className = 'mlink-section-range';
            range.textContent = nums[0] + '–' + nums[nums.length - 1];
            heading.appendChild(range);
          }
          wrap.appendChild(heading);
          const list = document.createElement('ol');
          list.className = 'mlink-items';
          for (const item of section.items) {
            const li = document.createElement('li');
            li.className = 'mlink-item';
            const num = document.createElement('span');
            num.className = 'mlink-item-n';
            num.textContent = item.n === null ? '' : String(item.n).padStart(2, '0');
            const text = document.createElement('span');
            text.className = 'mlink-item-text';
            text.textContent = item.text;
            li.appendChild(num);
            li.appendChild(text);
            list.appendChild(li);
          }
          wrap.appendChild(list);
          els.rules.appendChild(wrap);
        });
      }

      /* --- 読了サイン欄 --- */
      if (els.ackStatus) els.ackStatus.dataset.state = kind;
      if (els.ackTag) els.ackTag.textContent = view.tag;
      if (els.ackMain) {
        els.ackMain.textContent = kind === 'current'
          ? 'ももは最新版 ' + label + ' を読了済みです'
          : kind === 'stale'
            ? '古い版（' + ack.version + '）のままです（最新は ' + label + '）'
            : 'ももは ' + label + ' をまだ読んでいません';
      }
      if (els.ackSub) {
        els.ackSub.textContent = kind === 'current'
          ? '記録日時: ' + formatJst(ack.readAt) + '（対象版: ' + ack.version + '）'
          : kind === 'stale'
            ? ack.version + ' の記録: ' + formatJst(ack.readAt) + '。' + label + ' の変更点と本文を確認し、' + label + ' で再サインしてください。'
            : '上の26項目を読み終えたら、下のボタンで読了サインを記録してください。';
      }
      if (els.ackExpected) els.ackExpected.textContent = label;
      if (els.btnAck) {
        els.btnAck.textContent = kind === 'current'
          ? label + ' のサイン日時を更新する'
          : kind === 'stale'
            ? '最新版 ' + label + ' で再サインする'
            : label + ' の読了サインを記録する';
        els.btnAck.classList.toggle('mlink-btn-primary', kind !== 'current');
      }
      if (els.ackVersion && !els.ackVersion.value) {
        els.ackVersion.value = label;
      }
      refreshMismatch();
      renderPhase2();
    }

    /* --- Phase 2: スキル庫・資産庫・型・テスト・報告欄の描画（マニフェストは静的埋め込み） --- */
    function el(tag, cls, text) {
      const node = document.createElement(tag);
      if (cls) node.className = cls;
      if (text !== undefined) node.textContent = text;
      return node;
    }
    function escId(id) { return window.CSS && CSS.escape ? CSS.escape(id) : id; }

    /* スキルの取り込み状態: 現行版のサイン=current / 旧版のサイン=stale / 無し=none。
     * 進捗の分子は current の一意件数だけ（全体・パック・ストリップで同一判定を使う）。 */
    function skillStatus(skill) {
      const ack = state.skillAcks && state.skillAcks[skill.id];
      if (!ack) return 'none';
      return ack.version >= (skill.version || 1) ? 'current' : 'stale';
    }
    function skillProgress(packId) {
      const skills = ((MANIFEST && MANIFEST.skills) || []).filter((s) => !packId || s.pack === packId);
      let done = 0, stale = 0;
      for (const s of skills) {
        const st = skillStatus(s);
        if (st === 'current') done++;
        else if (st === 'stale') stale++;
      }
      return { done, stale, total: skills.length };
    }

    /* 行内サインの確認バーが開いているスキルID（同時に1行だけ）。 */
    let openConfirmId = null;
    let rowError = null; // {id, text}
    let rowNotice = null; // {id, text} 行内サインの成功表示（フィードバック欄が遠いため行にも出す）

    function renderPhase2() {
      if (openConfirmId) {
        const openSkill = ((MANIFEST && MANIFEST.skills) || []).find((s) => s.id === openConfirmId);
        if (!openSkill || skillStatus(openSkill) === 'current') openConfirmId = null;
      }
      if (!MANIFEST) {
        if (els.packs) els.packs.innerHTML = '<p class="mlink-loading">スキル目次がありません。</p>';
        return;
      }
      if (els.manifestVersion) els.manifestVersion.textContent = MANIFEST.versionLabel || '';
      if (els.manifestChangelog) els.manifestChangelog.textContent = MANIFEST.changelog || '';

      if (els.packs) {
        els.packs.innerHTML = '';
        for (const pack of MANIFEST.packs || []) {
          const wrap = el('div', 'mlink-pack');
          const head = el('h3', 'mlink-section-title');
          head.appendChild(el('span', null, pack.id + ' ' + pack.title));
          const prog = skillProgress(pack.id);
          head.appendChild(el('span', 'mlink-section-range mlink-pack-count', prog.done + ' / ' + prog.total));
          wrap.appendChild(head);
          const bar = el('div', 'mlink-pack-bar');
          bar.setAttribute('role', 'progressbar');
          bar.setAttribute('aria-label', pack.id + ' ' + pack.title + ' の取り込み進捗');
          bar.setAttribute('aria-valuemin', '0');
          bar.setAttribute('aria-valuemax', String(prog.total));
          bar.setAttribute('aria-valuenow', String(prog.done));
          const fill = el('div', 'mlink-pack-bar-fill');
          fill.style.width = prog.total ? Math.round((prog.done / prog.total) * 100) + '%' : '0%';
          if (prog.total && prog.done === prog.total) fill.dataset.full = 'true';
          bar.appendChild(fill);
          wrap.appendChild(bar);
          if (pack.aim) wrap.appendChild(el('p', 'mlink-guide', pack.aim));
          const table = el('div', 'mlink-skill-list');
          for (const s of (MANIFEST.skills || []).filter((x) => x.pack === pack.id)) {
            const row = el('div', 'mlink-skill-row');
            row.id = 'mlink-skill-' + s.id;
            const main = el('div', 'mlink-skill-main');
            const nameLine = el('p', 'mlink-skill-name');
            nameLine.appendChild(el('span', 'mlink-skill-id', s.id));
            nameLine.appendChild(el('span', 'mlink-skill-ver', 'v' + (s.version || 1)));
            const side = el('span', 'mlink-skill-side');
            const st = skillStatus(s);
            const acked = state.skillAcks && state.skillAcks[s.id];
            if (st === 'current') {
              const badge = el('span', 'mlink-badge mlink-badge-ok', '✓ 取り込み済み v' + acked.version);
              badge.tabIndex = -1;
              badge.dataset.mlinkBadge = s.id;
              side.appendChild(badge);
            } else {
              if (st === 'stale') {
                const badge = el('span', 'mlink-badge mlink-badge-stale', '▲ v' + acked.version + ' → v' + (s.version || 1));
                side.appendChild(badge);
              }
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = 'mlink-sign-btn';
              btn.dataset.mlinkSignOpen = s.id;
              btn.setAttribute('aria-label', s.id + ' v' + (s.version || 1) + ' の取り込みサインを記録');
              btn.setAttribute('aria-expanded', openConfirmId === s.id ? 'true' : 'false');
              btn.textContent = st === 'stale' ? '更新…' : 'サイン…';
              side.appendChild(btn);
            }
            nameLine.appendChild(side);
            main.appendChild(nameLine);
            main.appendChild(el('p', 'mlink-skill-summary', s.summary || ''));
            if (s.source) {
              const a = el('a', 'mlink-skill-src', s.source);
              a.href = s.source; a.target = '_blank'; a.rel = 'noopener';
              main.appendChild(a);
            } else if (s.sourceNote) {
              main.appendChild(el('p', 'mlink-skill-note-text', s.sourceNote));
            }
            if (openConfirmId === s.id && st !== 'current') {
              const bar2 = el('div', 'mlink-confirm');
              bar2.tabIndex = -1;
              bar2.appendChild(el('span', 'mlink-confirm-text', s.id + ' を v' + (s.version || 1) + ' で記録します'));
              const ok = document.createElement('button');
              ok.type = 'button';
              ok.className = 'mlink-btn mlink-btn-primary mlink-confirm-ok';
              ok.dataset.mlinkSignConfirm = s.id;
              ok.textContent = '記録する';
              const cancel = document.createElement('button');
              cancel.type = 'button';
              cancel.className = 'mlink-btn mlink-confirm-cancel';
              cancel.dataset.mlinkSignCancel = s.id;
              cancel.textContent = '取消';
              bar2.appendChild(cancel);
              bar2.appendChild(ok);
              main.appendChild(bar2);
            }
            if (rowError && rowError.id === s.id) {
              const err = el('p', 'mlink-row-error', rowError.text);
              err.setAttribute('role', 'alert');
              main.appendChild(err);
            }
            if (rowNotice && rowNotice.id === s.id) {
              main.appendChild(el('p', 'mlink-row-ok', rowNotice.text));
            }
            row.appendChild(main);
            table.appendChild(row);
          }
          wrap.appendChild(table);
          els.packs.appendChild(wrap);
        }
      }

      if (els.nextSkill) {
        const next = (MANIFEST.skills || []).find((s) => skillStatus(s) !== 'current');
        if (next) {
          els.nextSkill.href = '#mlink-skill-' + next.id;
          els.nextSkill.hidden = false;
        } else {
          els.nextSkill.hidden = true;
        }
      }

      if (els.skillAcks) {
        const entries = Object.entries(state.skillAcks || {}).sort((a, b) => (Date.parse(b[1].readAt) || 0) - (Date.parse(a[1].readAt) || 0));
        els.skillAcks.innerHTML = '';
        if (entries.length) {
          els.skillAcks.appendChild(el('h3', 'mlink-history-title', '直近のサイン履歴'));
          const list = el('ul', 'mlink-ack-list');
          for (const [id, entry] of entries) {
            list.appendChild(el('li', null, id + ' v' + entry.version + '（' + formatJst(entry.readAt) + '）'));
          }
          els.skillAcks.appendChild(list);
        } else {
          els.skillAcks.appendChild(el('p', 'mlink-guide', '取り込みサインはまだありません。取り込んだスキルは各行の「サイン…」から記録してください。'));
        }
      }

      if (els.assets) {
        els.assets.innerHTML = '';
        for (const a of MANIFEST.assets || []) {
          const card = el('figure', 'mlink-asset');
          if (a.kind === 'image') {
            const img = el('img', 'mlink-asset-img');
            img.src = a.url; img.alt = a.title; img.loading = 'lazy';
            card.appendChild(img);
          } else if (a.kind === 'video') {
            const v = el('video', 'mlink-asset-video');
            v.src = a.url; v.controls = true; v.preload = 'none';
            if (a.poster) v.poster = a.poster;
            card.appendChild(v);
          }
          const cap = el('figcaption', 'mlink-asset-cap');
          cap.appendChild(el('span', 'mlink-asset-title', a.title));
          if (a.note) cap.appendChild(el('span', 'mlink-asset-note', a.note));
          card.appendChild(cap);
          els.assets.appendChild(card);
        }
      }

      if (els.templates) {
        els.templates.innerHTML = '';
        for (const t of MANIFEST.templates || []) {
          const box = el('div', 'mlink-template');
          box.appendChild(el('h4', 'mlink-template-title', t.title));
          box.appendChild(el('p', 'mlink-template-body', t.body));
          els.templates.appendChild(box);
        }
      }

      if (els.tests) {
        els.tests.innerHTML = '';
        for (const t of MANIFEST.tests || []) {
          const box = el('div', 'mlink-template');
          box.appendChild(el('h4', 'mlink-template-title', t.title));
          box.appendChild(el('p', 'mlink-template-body', '場面: ' + t.scene));
          box.appendChild(el('p', 'mlink-template-body', '期待する挙動: ' + t.expected));
          els.tests.appendChild(box);
        }
      }

      if (els.reports) {
        els.reports.innerHTML = '';
        const reports = state.reports || [];
        if (!reports.length) {
          els.reports.appendChild(el('p', 'mlink-guide', 'まだ報告はありません。'));
        }
        for (const r of reports) {
          const box = el('div', 'mlink-report');
          const head = el('p', 'mlink-report-head');
          head.appendChild(el('span', 'mlink-badge', REPORT_KIND_LABELS[r.kind] || r.kind));
          head.appendChild(el('span', 'mlink-report-at', formatJst(r.at)));
          box.appendChild(head);
          box.appendChild(el('p', 'mlink-report-text', r.text));
          els.reports.appendChild(box);
        }
      }
    }

    function refreshMismatch() {
      if (!els.ackMismatch || !els.ackVersion || !state || !state.rules) return;
      const value = els.ackVersion.value.trim();
      if (value && value !== state.rules.versionLabel) {
        els.ackMismatch.textContent = '▲ 入力中の「' + value + '」は最新版（' + state.rules.versionLabel + '）と異なります。最新版を読んだ場合は「' + state.rules.versionLabel + '」を入力してください。';
        els.ackMismatch.hidden = false;
      } else {
        els.ackMismatch.textContent = '';
        els.ackMismatch.hidden = true;
      }
    }

    /* --- 同期ブリッジ（focus-lab と同方式） --- */
    let bridge = null;
    function gatewaySettings() {
      try {
        return {
          gatewayUrl: root.localStorage.getItem('dt_sync_gateway_url') || '',
          syncKey: root.localStorage.getItem('dt_sync_gateway_key') || ''
        };
      } catch (_) {
        return { gatewayUrl: '', syncKey: '' };
      }
    }
    function providerIsD1() {
      try { return root.localStorage.getItem(PROVIDER_KEY) === 'd1'; } catch (_) { return false; }
    }
    function createBridge() {
      const { gatewayUrl, syncKey } = gatewaySettings();
      if (!root.DTSyncAppBridge || !root.DTSyncGatewayClient || typeof root.DTSyncGatewayClient.createLive !== 'function') return null;
      if (!gatewayUrl || syncKey.length < 32) return null;
      return root.DTSyncAppBridge.create({
        appKey: APP_KEY,
        storageKey: STORAGE_KEY,
        recordKey: RECORD_KEY,
        providerKey: PROVIDER_KEY,
        deviceKey: DEVICE_KEY,
        revisionKey: REVISION_KEY,
        backupKey: BACKUP_KEY,
        gatewayUrl,
        syncKey,
        createClient: root.DTSyncGatewayClient.createLive,
        merge: mergeStates,
        preparePayload: (value) => value,
        onStatus: ({ kind, detail }) => {
          setSync(kind, STATUS_LABELS[kind] || kind, kind === 'error' ? String(detail || '') : '');
        },
        onApplied: () => {
          const applied = readState();
          if (applied) state = applied;
          render();
        }
      });
    }
    bridge = createBridge();

    function refreshSyncUi() {
      const { gatewayUrl, syncKey } = gatewaySettings();
      const configured = Boolean(gatewayUrl) && syncKey.length >= 32;
      if (els.btnEnable) els.btnEnable.hidden = !(configured && !providerIsD1());
      if (!bridge) {
        setSync('local', 'ローカル', configured ? '' : 'D1同期を使うには Sync Settings で Worker URL と同期キーを保存してください。');
      } else if (!providerIsD1()) {
        setSync('local', 'ローカル', 'D1同期はまだ有効化されていません。「D1同期を有効化」を押すと、この端末で有効になります。');
      }
    }

    async function runSync() {
      if (!bridge) {
        refreshSyncUi();
        return;
      }
      if (!providerIsD1()) {
        refreshSyncUi();
        return;
      }
      setSync('working', STATUS_LABELS.working, '');
      const result = await bridge.queueSync({ delayMs: 0 });
      if (!result.ok) {
        if (result.reason === 'conflict') {
          setSync('conflict', STATUS_LABELS.conflict, '競合を検出したため、ローカルデータは変更していません。');
        } else if (result.reason !== 'local_changed') {
          setSync('error', STATUS_LABELS.error, '同期に失敗しました（' + (result.reason || 'network') + '）。データはこの端末に残っています。');
        }
      }
      render();
    }

    if (els.btnEnable) {
      els.btnEnable.addEventListener('click', async () => {
        if (!bridge) bridge = createBridge();
        if (!bridge) { refreshSyncUi(); return; }
        const result = bridge.setProvider('d1');
        if (!result.ok) {
          setSync('error', STATUS_LABELS.error, 'D1同期を有効化できませんでした。');
          return;
        }
        refreshSyncUi();
        await runSync();
      });
    }
    if (els.btnSync) {
      els.btnSync.addEventListener('click', () => { runSync(); });
    }
    if (els.ackVersion) {
      els.ackVersion.addEventListener('input', refreshMismatch);
    }
    if (els.btnAck) {
      els.btnAck.addEventListener('click', () => {
        const version = els.ackVersion ? els.ackVersion.value.trim() : '';
        if (!version) {
          setAckFeedback('error', '▲ ルール版（例: ' + ((state.rules && state.rules.versionLabel) || 'v1') + '）を入力してから押してください。');
          if (els.ackVersion) els.ackVersion.focus();
          return;
        }
        const nextAckState = {
          version: 1,
          rules: state.rules,
          ack: { version, readAt: new Date().toISOString(), by: 'momo' },
          skillAcks: state.skillAcks || {},
          reports: state.reports || []
        };
        if (!writeState(nextAckState)) {
          setAckFeedback('error', '▲ 読了サインを保存できませんでした。ブラウザの保存領域を確認してもう一度押してください。');
          return;
        }
        state = nextAckState;
        const when = formatJst(state.ack.readAt);
        if (bridge && providerIsD1()) {
          setAckFeedback('success', '✓ ' + version + ' の読了サインを記録しました（' + when + '）。最上部の状態サマリーも更新済みです。');
          render();
          runSync();
        } else {
          setAckFeedback('local', '✓ ' + version + ' の読了サインをこの端末に記録しました（' + when + '）。他端末と共有するには、ヘッダーからD1同期を有効化してください。');
          render();
        }
      });
    }

    function setFeedback(noteEl, kind, text) {
      if (!noteEl) return;
      if (kind) noteEl.dataset.kind = kind;
      else delete noteEl.dataset.kind;
      noteEl.textContent = text;
    }

    /* スキル取り込みサインの記録（行内確認・手入力フォーム共通）。
     * skillAcks はスキルID単位で保持され、同じIDは新しい記録で上書きされる。 */
    function doSkillAck(id, version) {
      const skillAcks = Object.assign({}, state.skillAcks || {});
      skillAcks[id] = { version: Number.isInteger(version) && version > 0 ? version : 1, readAt: new Date().toISOString(), by: 'momo' };
      const next = { version: 1, rules: state.rules, ack: state.ack, skillAcks, reports: state.reports || [] };
      if (!writeState(next)) return null;
      state = next;
      return skillAcks[id];
    }
    function afterSkillAck(id, saved, fromRow) {
      if (rowError && rowError.id === id) rowError = null;
      if (!fromRow && rowNotice && rowNotice.id === id) rowNotice = null;
      const synced = bridge && providerIsD1();
      setFeedback(els.skillNote, synced ? 'success' : 'local',
        '✓ ' + id + ' v' + saved.version + ' の取り込みサインを記録しました（' + formatJst(saved.readAt) + '）。' + (synced ? '' : '他端末と共有するには、ヘッダーからD1同期を有効化してください。'));
      if (fromRow) {
        rowNotice = { id, text: '✓ v' + saved.version + ' で記録しました（' + formatJst(saved.readAt) + '）' + (synced ? '' : ' ※この端末に記録（未同期）') };
      }
      render();
      if (fromRow) {
        const badge = rootEl.querySelector('[data-mlink-badge="' + escId(id) + '"]');
        if (badge) badge.focus();
      }
      if (synced) runSync();
    }

    if (els.btnSkillAck) {
      els.btnSkillAck.addEventListener('click', () => {
        const id = els.skillId ? els.skillId.value.trim() : '';
        if (!id) {
          setFeedback(els.skillNote, 'error', '▲ スキルIDを入力してから押してください。');
          if (els.skillId) els.skillId.focus();
          return;
        }
        const skill = MANIFEST && (MANIFEST.skills || []).find((s) => s.id === id);
        if (MANIFEST && !skill) {
          setFeedback(els.skillNote, 'error', '▲ 「' + id + '」は目次に無いスキルIDです。目次のIDをそのまま入力してください。');
          return;
        }
        const versionText = (els.skillVersion ? els.skillVersion.value.trim() : '').replace(/^v/i, '');
        if (!/^\d+$/.test(versionText)) {
          setFeedback(els.skillNote, 'error', '▲ 版は数字で入力してください（例: 1）。');
          if (els.skillVersion) els.skillVersion.focus();
          return;
        }
        const inputVersion = parseInt(versionText, 10);
        const currentVersion = skill ? (skill.version || 1) : inputVersion;
        if (inputVersion < 1 || inputVersion > currentVersion) {
          setFeedback(els.skillNote, 'error', '▲ 「' + id + '」の現行版は v' + currentVersion + ' です。1〜' + currentVersion + ' の範囲で入力してください。');
          if (els.skillVersion) els.skillVersion.focus();
          return;
        }
        const existingAck = state.skillAcks && state.skillAcks[id];
        if (existingAck && existingAck.version > inputVersion) {
          setFeedback(els.skillNote, 'error', '▲ 「' + id + '」には既に v' + existingAck.version + ' のサインがあります。古い版（v' + inputVersion + '）での上書きはしません。');
          return;
        }
        const saved = doSkillAck(id, inputVersion);
        if (!saved) {
          setFeedback(els.skillNote, 'error', '▲ 取り込みサインを保存できませんでした。ブラウザの保存領域を確認してもう一度押してください。');
          return;
        }
        afterSkillAck(id, saved, false);
      });
    }

    /* 行内サイン（2段階確認）はパックコンテナへのイベント委譲で受ける。
     * renderPhase2 が一覧を再構築しても、親が静的なのでリスナーは消えない。 */
    if (els.packs) {
      els.packs.addEventListener('click', (ev) => {
        const openBtn = ev.target.closest('[data-mlink-sign-open]');
        const confirmBtn = ev.target.closest('[data-mlink-sign-confirm]');
        const cancelBtn = ev.target.closest('[data-mlink-sign-cancel]');
        if (openBtn) {
          const target = openBtn.dataset.mlinkSignOpen;
          const wasOpen = openConfirmId === target;
          openConfirmId = wasOpen ? null : target;
          rowError = null;
          rowNotice = null;
          render();
          if (!wasOpen) {
            const cancel = rootEl.querySelector('[data-mlink-sign-cancel="' + escId(target) + '"]');
            if (cancel) cancel.focus();
          } else {
            const back = rootEl.querySelector('[data-mlink-sign-open="' + escId(target) + '"]');
            if (back) back.focus();
          }
          return;
        }
        if (cancelBtn) {
          openConfirmId = null;
          rowError = null;
          render();
          const back = rootEl.querySelector('[data-mlink-sign-open="' + escId(cancelBtn.dataset.mlinkSignCancel) + '"]');
          if (back) back.focus();
          return;
        }
        if (confirmBtn) {
          const id = confirmBtn.dataset.mlinkSignConfirm;
          const skill = (MANIFEST.skills || []).find((s) => s.id === id);
          const saved = doSkillAck(id, skill ? (skill.version || 1) : 1);
          if (!saved) {
            rowError = { id, text: '▲ 保存できませんでした。ブラウザの保存領域を確認してもう一度押してください。' };
            render();
            return;
          }
          openConfirmId = null;
          rowError = null;
          afterSkillAck(id, saved, true);
        }
      });
      els.packs.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape' && openConfirmId) {
          const target = openConfirmId;
          openConfirmId = null;
          rowError = null;
          render();
          const back = rootEl.querySelector('[data-mlink-sign-open="' + escId(target) + '"]');
          if (back) back.focus();
        }
      });
    }

    if (els.btnReport) {
      els.btnReport.addEventListener('click', () => {
        const text = els.reportText ? els.reportText.value.trim() : '';
        const kind = els.reportKind ? els.reportKind.value : 'progress';
        if (!text) {
          setFeedback(els.reportNote, 'error', '▲ 報告の本文を入力してから押してください。');
          if (els.reportText) els.reportText.focus();
          return;
        }
        const report = {
          id: 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
          kind: REPORT_KINDS.includes(kind) ? kind : 'progress',
          text, at: new Date().toISOString(), by: 'momo'
        };
        const reports = normalizeReports([report, ...(state.reports || [])]);
        const nextReportState = { version: 1, rules: state.rules, ack: state.ack, skillAcks: state.skillAcks || {}, reports };
        if (!writeState(nextReportState)) {
          setFeedback(els.reportNote, 'error', '▲ 報告を保存できませんでした。ブラウザの保存領域を確認してもう一度押してください。');
          return;
        }
        state = nextReportState;
        if (els.reportText) els.reportText.value = '';
        setFeedback(els.reportNote, (bridge && providerIsD1()) ? 'success' : 'local',
          '✓ 報告を記録しました（' + formatJst(report.at) + '）。' + ((bridge && providerIsD1()) ? '' : '他端末と共有するには、ヘッダーからD1同期を有効化してください。'));
        render();
        if (bridge && providerIsD1()) runSync();
      });
    }

    render();
    refreshSyncUi();
    if (bridge && providerIsD1()) runSync();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  /* テスト・検証用に純関数だけ公開する（UIからは使わない）。 */
  root.MomoLinkSync = { merge: mergeStates, normalizeState };
})(typeof window !== 'undefined' ? window : globalThis);
