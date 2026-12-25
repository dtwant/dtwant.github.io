/* 黒板ルーム — Kobo形の部屋の専用JS。
 *
 * データ: localStorage キー dt_kobo_rooms_v1 に
 *   { version: 1, activeRoomId, rooms: [ { id, title, updatedAt,
 *       status, currentActor, currentAction, nextTurn,
 *       summary: { conclusion, nextAction },
 *       boardPages: [{ pageNo, title, body, author, revision }],
 *       messages: [{ seq, actor, kind, body, at }],
 *       attachments: [{ name, kind, sha256, size }],
 *       termLog: [{ cmd, out, at }],
 *       browser: { url, note } } ] }
 * を保持する。これがそのまま D1 レコードの payload になる。
 * 初期値は window.KOBO_SEED（kobo-room-seed.js、実在の議論の原文）。
 *
 * 同期: momo-link と同じ専用ブリッジ方式（dt-sync-app-bridge.js +
 * dt-sync-gateway-client.js、共有ファイルは読み取り利用のみ・無変更）で
 * appKey=kobo_rooms を同期する。同期状態の表示はヘッダー内のみ。
 */
(function (root) {
  'use strict';

  const APP_KEY = 'kobo_rooms';
  const STORAGE_KEY = 'dt_kobo_rooms_v1';
  const RECORD_KEY = 'localStorage:dt_kobo_rooms_v1';
  const PROVIDER_KEY = 'dt_sync_provider_kobo_rooms';
  const DEVICE_KEY = 'dt_kobo_rooms_device_id';
  const REVISION_KEY = 'dt_d1_sync_revision_kobo_rooms';
  const BACKUP_KEY = 'dt_d1_pre_cutover_backup_kobo_rooms';

  const ACTORS = {
    kaneko: 'Kaneko',
    umi: 'うみ',
    codex: 'Codex',
    neon: 'Neon',
    system: 'システム'
  };
  const STATUS_LABELS = {
    local: 'ローカル', working: '同期中…', synced: '同期済み',
    error: '同期エラー', conflict: '競合', dirty: '未送信の変更あり'
  };

  function isObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  function formatJst(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const parts = new Intl.DateTimeFormat('ja-JP', {
      timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric',
      hour: '2-digit', minute: '2-digit', hour12: false
    }).formatToParts(d);
    const get = (t) => (parts.find((p) => p.type === t) || {}).value || '';
    return get('month') + '/' + get('day') + ' ' + get('hour') + ':' + get('minute');
  }

  /* --- マークダウン簡易描画（黒板用。先にエスケープしてから変換する） --- */
  function mdToHtml(md) {
    const lines = esc(md).split('\n');
    let html = '';
    let inCode = false; let inList = false;
    const closeList = () => { if (inList) { html += '</ul>'; inList = false; } };
    for (const raw of lines) {
      const line = raw;
      if (/^```/.test(line.trim())) {
        closeList();
        html += inCode ? '</code></pre>' : '<pre><code>';
        inCode = !inCode;
        continue;
      }
      if (inCode) { html += line + '\n'; continue; }
      const h = line.match(/^(#{1,3})\s+(.*)$/);
      if (h) { closeList(); const lv = h[1].length + 1; html += '<h' + lv + '>' + inlineMd(h[2]) + '</h' + lv + '>'; continue; }
      const li = line.match(/^[-*]\s+(.*)$/);
      if (li) { if (!inList) { html += '<ul>'; inList = true; } html += '<li>' + inlineMd(li[1]) + '</li>'; continue; }
      closeList();
      if (!line.trim()) continue;
      html += '<p>' + inlineMd(line) + '</p>';
    }
    closeList();
    if (inCode) html += '</code></pre>';
    return html;
  }
  function inlineMd(s) {
    return s
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');
  }

  /* --- 状態の正規化とマージ --- */
  function normalizeRoom(r) {
    if (!isObject(r) || typeof r.id !== 'string') return null;
    const msgs = Array.isArray(r.messages) ? r.messages.filter(isObject).map((m, i) => ({
      seq: Number.isInteger(m.seq) ? m.seq : i + 1,
      actor: typeof m.actor === 'string' && ACTORS[m.actor] ? m.actor : 'system',
      kind: typeof m.kind === 'string' ? m.kind : 'chat',
      body: typeof m.body === 'string' ? m.body : '',
      at: typeof m.at === 'string' ? m.at : null
    })) : [];
    msgs.sort((a, b) => a.seq - b.seq);
    return {
      id: r.id,
      title: typeof r.title === 'string' && r.title ? r.title : r.id,
      updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null,
      status: typeof r.status === 'string' ? r.status : '',
      currentActor: typeof r.currentActor === 'string' ? r.currentActor : '',
      currentAction: typeof r.currentAction === 'string' ? r.currentAction : '',
      nextTurn: typeof r.nextTurn === 'string' ? r.nextTurn : '',
      summary: isObject(r.summary) ? {
        conclusion: typeof r.summary.conclusion === 'string' ? r.summary.conclusion : '',
        nextAction: typeof r.summary.nextAction === 'string' ? r.summary.nextAction : ''
      } : { conclusion: '', nextAction: '' },
      boardPages: Array.isArray(r.boardPages) ? r.boardPages.filter(isObject).map((p) => ({
        pageNo: Number.isInteger(p.pageNo) ? p.pageNo : 1,
        title: typeof p.title === 'string' ? p.title : '',
        body: typeof p.body === 'string' ? p.body : '',
        author: typeof p.author === 'string' ? p.author : '',
        revision: Number.isInteger(p.revision) ? p.revision : 1
      })).sort((a, b) => a.pageNo - b.pageNo) : [],
      messages: msgs,
      attachments: Array.isArray(r.attachments) ? r.attachments.filter(isObject).map((a) => ({
        name: String(a.name || ''), kind: String(a.kind || 'file'),
        sha256: String(a.sha256 || ''), size: Number(a.size) || 0
      })) : [],
      termLog: Array.isArray(r.termLog) ? r.termLog.filter(isObject).map((t) => ({
        cmd: String(t.cmd || ''), out: String(t.out || ''), at: typeof t.at === 'string' ? t.at : null
      })) : [],
      browser: isObject(r.browser) ? { url: String(r.browser.url || ''), note: String(r.browser.note || '') } : { url: '', note: '' }
    };
  }
  function normalizeState(v) {
    if (!isObject(v) || !Array.isArray(v.rooms)) return null;
    const rooms = v.rooms.map(normalizeRoom).filter(Boolean);
    if (!rooms.length) return null;
    const active = rooms.some((r) => r.id === v.activeRoomId) ? v.activeRoomId : rooms[0].id;
    return { version: 1, activeRoomId: active, rooms };
  }
  function msgKey(m) { return (m.at || '') + '|' + m.actor + '|' + m.body.slice(0, 60); }
  function mergeRoom(local, remote) {
    if (!local) return remote;
    if (!remote) return local;
    const newer = (remote.updatedAt || '') >= (local.updatedAt || '') ? remote : local;
    const seen = new Set();
    const messages = [];
    for (const m of [...local.messages, ...remote.messages]) {
      const k = msgKey(m);
      if (seen.has(k)) continue;
      seen.add(k);
      messages.push(m);
    }
    messages.sort((a, b) => (a.at || '') < (b.at || '') ? -1 : (a.at || '') > (b.at || '') ? 1 : a.seq - b.seq);
    messages.forEach((m, i) => { m.seq = i + 1; });
    const pageMap = new Map();
    for (const p of [...local.boardPages, ...remote.boardPages]) {
      const cur = pageMap.get(p.pageNo);
      if (!cur || p.revision >= cur.revision) pageMap.set(p.pageNo, p);
    }
    const attSeen = new Set();
    const attachments = [];
    for (const a of [...local.attachments, ...remote.attachments]) {
      if (attSeen.has(a.sha256 + a.name)) continue;
      attSeen.add(a.sha256 + a.name);
      attachments.push(a);
    }
    return {
      ...newer,
      messages,
      boardPages: [...pageMap.values()].sort((a, b) => a.pageNo - b.pageNo),
      attachments,
      termLog: newer.termLog.length ? newer.termLog : local.termLog
    };
  }
  function mergeStates(local, remote) {
    const l = normalizeState(local); const r = normalizeState(remote);
    if (!l) return r; if (!r) return l;
    const map = new Map();
    for (const room of l.rooms) map.set(room.id, room);
    for (const room of r.rooms) map.set(room.id, mergeRoom(map.get(room.id), room));
    const rooms = [...map.values()];
    return { version: 1, activeRoomId: rooms.some((x) => x.id === l.activeRoomId) ? l.activeRoomId : rooms[0].id, rooms };
  }

  function seedState() {
    const s = normalizeState(root.KOBO_SEED);
    return s;
  }
  function readState() {
    try {
      const raw = root.localStorage.getItem(STORAGE_KEY);
      if (raw) { const parsed = normalizeState(JSON.parse(raw)); if (parsed) return parsed; }
    } catch (_) { /* fall through */ }
    return seedState();
  }
  function writeState(next) {
    try { root.localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); return true; }
    catch (_) { return false; }
  }

  /* --- 描画 --- */
  const els = {};
  let state = null;
  let leftTab = 'board';
  let boardPageIdx = 0;

  function activeRoom() {
    return state.rooms.find((r) => r.id === state.activeRoomId) || state.rooms[0];
  }
  function setSync(kind, label, note) {
    if (els.sync) {
      els.sync.dataset.state = kind;
      els.syncLabel.textContent = label;
    }
    if (els.syncNote) {
      els.syncNote.hidden = !note;
      els.syncNote.textContent = note || '';
    }
  }
  function render() {
    const room = activeRoom();
    /* 部屋タブ */
    els.roomtabs.innerHTML = state.rooms.map((r) =>
      '<button type="button" class="kb-roomtab' + (r.id === room.id ? ' is-active' : '') +
      '" data-kb-room="' + esc(r.id) + '">' + esc(r.title) + '</button>').join('');
    /* 状態ストリップ */
    els.statusNow.textContent = (room.currentActor || '—') + ' が ' + (room.currentAction || '—');
    els.statusNext.textContent = room.nextTurn || '—';
    /* まとめカード */
    els.summary.textContent =
      (room.summary.conclusion || '—') + (room.summary.nextAction ? '\n→ ' + room.summary.nextAction : '');
    renderPane(room);
    renderTimeline(room);
  }
  function renderPane(room) {
    for (const btn of els.railBtns) btn.classList.toggle('is-active', btn.dataset.kbTab === leftTab);
    els.paneInfo.hidden = leftTab !== 'info';
    els.paneBoard.hidden = leftTab !== 'board';
    els.paneTerm.hidden = leftTab !== 'term';
    els.paneBrowser.hidden = leftTab !== 'browser';
    if (leftTab === 'info') {
      const members = Object.values(ACTORS).filter((v, i) => Object.keys(ACTORS)[i] !== 'system');
      els.paneInfo.innerHTML =
        '<h2>部屋の情報</h2>' +
        '<h3>メンバー</h3><ul class="kb-info-list">' +
        members.map((m) => '<li>' + esc(m) + '</li>').join('') + '</ul>' +
        '<h3>共有実物（マニフェスト）</h3><ul class="kb-info-list">' +
        (room.attachments.length ? room.attachments.map((a) =>
          '<li>' + esc(a.name) + '（' + esc(a.kind) + '）<br><code>sha256:' + esc(a.sha256.slice(0, 16)) + '…</code> ' +
          a.size.toLocaleString() + ' bytes</li>').join('') : '<li>未登録</li>') + '</ul>' +
        '<h3>この部屋の決めごと</h3><p>AIの発言は原文のまま置く。実物は文章メモでなくファイルそのものを共有する。デプロイ等の実行は Kaneko のその回のOKが要る。</p>';
    }
    if (leftTab === 'board') {
      const pages = room.boardPages;
      if (!pages.length) { els.paneBoard.innerHTML = '<p>黒板はまだ空です。</p>'; return; }
      if (boardPageIdx >= pages.length) boardPageIdx = pages.length - 1;
      if (boardPageIdx < 0) boardPageIdx = 0;
      const p = pages[boardPageIdx];
      els.paneBoard.innerHTML =
        '<div class="kb-board-head"><h2>黒板</h2>' +
        '<div class="kb-board-pager"><button type="button" data-kb-page="prev" aria-label="前のページ">←</button>' +
        '<span>' + (boardPageIdx + 1) + ' / ' + pages.length + ' ページ</span>' +
        '<button type="button" data-kb-page="next" aria-label="次のページ">→</button></div></div>' +
        '<p class="kb-board-meta">#' + p.pageNo + ' ' + esc(p.title) + '（版 ' + p.revision + '・' + esc(p.author) + '）</p>' +
        mdToHtml(p.body);
      for (const b of els.paneBoard.querySelectorAll('[data-kb-page]')) {
        b.addEventListener('click', () => {
          boardPageIdx += b.dataset.kbPage === 'next' ? 1 : -1;
          renderPane(room);
        });
      }
    }
    if (leftTab === 'term') {
      els.paneTerm.innerHTML = '<h2>ターミナル</h2>' + (room.termLog.length
        ? room.termLog.map((t) =>
          '<div class="kb-term-item"><p class="kb-term-cmd">$ ' + esc(t.cmd) + '</p>' +
          '<pre class="kb-term-out">' + esc(t.out) + '</pre></div>').join('')
        : '<p>まだ実行記録はありません。</p>');
    }
    if (leftTab === 'browser') {
      els.paneBrowser.innerHTML = '<h2>ブラウザ</h2>' +
        (room.browser.url
          ? '<p>表示中: <code>' + esc(room.browser.url) + '</code></p><p>' + esc(room.browser.note) + '</p>'
          : '<p>いま共有しているページはありません。対象ページのURLと実スクリーンショットは、ここに添付して全員で同じ画面を見ます。</p>');
    }
  }
  function renderTimeline(room) {
    els.timeline.innerHTML = room.messages.map((m) => {
      const name = ACTORS[m.actor] || m.actor;
      const long = m.body.length > 1200;
      const bodyHtml = long
        ? esc(m.body.slice(0, 1200)) + '…<details><summary>全文を開く</summary><div class="kb-msg-body">' + esc(m.body) + '</div></details>'
        : esc(m.body);
      return '<div class="kb-msg" data-actor="' + esc(m.actor) + '">' +
        '<div class="kb-msg-head"><span class="kb-msg-name">' + esc(name) + '</span>' +
        '<span>' + esc(formatJst(m.at)) + '</span></div>' +
        (long ? '<div class="kb-msg-body">' + bodyHtml + '</div>' : '<div class="kb-msg-body">' + bodyHtml + '</div>') +
        '</div>';
    }).join('');
    els.timeline.scrollTop = els.timeline.scrollHeight;
  }

  /* --- 同期ブリッジ（momo-link と同方式） --- */
  let bridge = null;
  function gatewaySettings() {
    try {
      return {
        gatewayUrl: root.localStorage.getItem('dt_sync_gateway_url') || '',
        syncKey: root.localStorage.getItem('dt_sync_gateway_key') || ''
      };
    } catch (_) { return { gatewayUrl: '', syncKey: '' }; }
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
    if (!bridge || !providerIsD1()) { refreshSyncUi(); return; }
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

  /* --- 初期化 --- */
  function init() {
    const rootEl = document.querySelector('[data-kb-root]');
    if (!rootEl) return;
    els.roomtabs = rootEl.querySelector('[data-kb-roomtabs]');
    els.statusNow = rootEl.querySelector('[data-kb-status-now]');
    els.statusNext = rootEl.querySelector('[data-kb-status-next]');
    els.summary = rootEl.querySelector('[data-kb-summary]');
    els.timeline = rootEl.querySelector('[data-kb-timeline]');
    els.paneInfo = rootEl.querySelector('[data-kb-pane-info]');
    els.paneBoard = rootEl.querySelector('[data-kb-pane-board]');
    els.paneTerm = rootEl.querySelector('[data-kb-pane-term]');
    els.paneBrowser = rootEl.querySelector('[data-kb-pane-browser]');
    els.railBtns = [...rootEl.querySelectorAll('[data-kb-tab]')];
    els.sync = rootEl.querySelector('[data-kb-sync]');
    els.syncLabel = rootEl.querySelector('[data-kb-sync-label]');
    els.syncNote = rootEl.querySelector('[data-kb-sync-note]');
    els.btnEnable = rootEl.querySelector('[data-kb-action="enable"]');
    els.btnSync = rootEl.querySelector('[data-kb-action="sync"]');
    els.form = rootEl.querySelector('[data-kb-form]');
    els.text = rootEl.querySelector('[data-kb-text]');

    state = readState();
    if (!state) {
      els.timeline.innerHTML = '<p>部屋データを読み込めませんでした。</p>';
      return;
    }
    writeState(state);

    for (const btn of els.railBtns) {
      btn.addEventListener('click', () => { leftTab = btn.dataset.kbTab; renderPane(activeRoom()); });
    }
    els.roomtabs.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-kb-room]');
      if (!btn) return;
      state.activeRoomId = btn.dataset.kbRoom;
      boardPageIdx = 0;
      writeState(state);
      render();
    });
    els.form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const body = els.text.value.trim();
      if (!body) return;
      const room = activeRoom();
      const seq = room.messages.length ? Math.max(...room.messages.map((m) => m.seq)) + 1 : 1;
      room.messages.push({ seq, actor: 'kaneko', kind: 'chat', body, at: new Date().toISOString() });
      room.updatedAt = new Date().toISOString();
      writeState(state);
      els.text.value = '';
      render();
      if (bridge && providerIsD1()) runSync();
    });
    if (els.btnEnable) {
      els.btnEnable.addEventListener('click', async () => {
        if (!bridge) bridge = createBridge();
        if (!bridge) { refreshSyncUi(); return; }
        const result = bridge.setProvider('d1');
        if (!result.ok) { setSync('error', STATUS_LABELS.error, 'D1同期を有効化できませんでした。'); return; }
        refreshSyncUi();
        await runSync();
      });
    }
    if (els.btnSync) els.btnSync.addEventListener('click', () => { runSync(); });

    bridge = createBridge();
    render();
    refreshSyncUi();
    if (bridge && providerIsD1()) runSync();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(typeof window !== 'undefined' ? window : this);
