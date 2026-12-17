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
      if (els.jump) els.jump.textContent = kind === 'current' ? '読了サインを確認 ↓' : '読了サイン欄へ移動 ↓';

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

    function renderPhase2() {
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
          const done = (MANIFEST.skills || []).filter((s) => s.pack === pack.id && state.skillAcks && state.skillAcks[s.id]).length;
          const total = (MANIFEST.skills || []).filter((s) => s.pack === pack.id).length;
          head.appendChild(el('span', 'mlink-section-range', done + ' / ' + total + ' 取り込み済み'));
          wrap.appendChild(head);
          if (pack.aim) wrap.appendChild(el('p', 'mlink-guide', pack.aim));
          const table = el('div', 'mlink-skill-list');
          for (const s of (MANIFEST.skills || []).filter((x) => x.pack === pack.id)) {
            const row = el('div', 'mlink-skill-row');
            const main = el('div', 'mlink-skill-main');
            const nameLine = el('p', 'mlink-skill-name');
            nameLine.appendChild(el('span', 'mlink-skill-id', s.id));
            const acked = state.skillAcks && state.skillAcks[s.id];
            nameLine.appendChild(el('span', acked ? 'mlink-badge mlink-badge-ok' : 'mlink-badge', acked ? '✓ 取り込み済み v' + acked.version : (s.class === 'B' ? '要約版 準備中' : '未取り込み')));
            main.appendChild(nameLine);
            main.appendChild(el('p', 'mlink-skill-summary', s.summary || ''));
            if (s.source) {
              const a = el('a', 'mlink-skill-src', s.source);
              a.href = s.source; a.target = '_blank'; a.rel = 'noopener';
              main.appendChild(a);
            } else if (s.sourceNote) {
              main.appendChild(el('p', 'mlink-skill-note-text', s.sourceNote));
            }
            row.appendChild(main);
            table.appendChild(row);
          }
          wrap.appendChild(table);
          els.packs.appendChild(wrap);
        }
      }

      if (els.skillAcks) {
        const entries = Object.entries(state.skillAcks || {}).sort((a, b) => (Date.parse(b[1].readAt) || 0) - (Date.parse(a[1].readAt) || 0));
        els.skillAcks.innerHTML = '';
        if (entries.length) {
          const list = el('ul', 'mlink-ack-list');
          for (const [id, entry] of entries) {
            list.appendChild(el('li', null, id + ' v' + entry.version + '（' + formatJst(entry.readAt) + '）'));
          }
          els.skillAcks.appendChild(list);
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
        state = {
          version: 1,
          rules: state.rules,
          ack: { version, readAt: new Date().toISOString(), by: 'momo' },
          skillAcks: state.skillAcks || {},
          reports: state.reports || []
        };
        if (!writeState(state)) {
          setAckFeedback('error', '▲ 読了サインを保存できませんでした。ブラウザの保存領域を確認してもう一度押してください。');
          return;
        }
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

    if (els.btnSkillAck) {
      els.btnSkillAck.addEventListener('click', () => {
        const id = els.skillId ? els.skillId.value.trim() : '';
        const version = parseInt(els.skillVersion ? els.skillVersion.value.trim() : '', 10);
        if (!id) {
          setFeedback(els.skillNote, 'error', '▲ スキルIDを入力してから押してください。');
          if (els.skillId) els.skillId.focus();
          return;
        }
        if (MANIFEST && !(MANIFEST.skills || []).some((s) => s.id === id)) {
          setFeedback(els.skillNote, 'error', '▲ 「' + id + '」は目次に無いスキルIDです。目次のIDをそのまま入力してください。');
          return;
        }
        const skillAcks = Object.assign({}, state.skillAcks || {});
        skillAcks[id] = { version: Number.isInteger(version) && version > 0 ? version : 1, readAt: new Date().toISOString(), by: 'momo' };
        state = { version: 1, rules: state.rules, ack: state.ack, skillAcks, reports: state.reports || [] };
        if (!writeState(state)) {
          setFeedback(els.skillNote, 'error', '▲ 取り込みサインを保存できませんでした。ブラウザの保存領域を確認してもう一度押してください。');
          return;
        }
        setFeedback(els.skillNote, (bridge && providerIsD1()) ? 'success' : 'local',
          '✓ ' + id + ' の取り込みサインを記録しました（' + formatJst(skillAcks[id].readAt) + '）。' + ((bridge && providerIsD1()) ? '' : '他端末と共有するには、ヘッダーからD1同期を有効化してください。'));
        render();
        if (bridge && providerIsD1()) runSync();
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
        state = { version: 1, rules: state.rules, ack: state.ack, skillAcks: state.skillAcks || {}, reports };
        if (!writeState(state)) {
          setFeedback(els.reportNote, 'error', '▲ 報告を保存できませんでした。ブラウザの保存領域を確認してもう一度押してください。');
          return;
        }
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
