/* 運用室の制御 (board_room): 部屋の ops を同じレコードへ CAS で書く。
   状態の読み取りは本体と同じ BOARD_STORAGE.facade 経由 (localStorage が
   書けない端末でも、IDB/メモリ上の最新状態で部屋判定する)。
   操作ごとに id を更新し、監視の heartbeat.ack と突き合わせて状態を表示する。
   表示中は記録の updatedAt 変化を検知して1手ずつ取り込み、
   visibilitychange / pageshow / online でも即取得する (多重実行は防ぐ)。 */
(function () {
  'use strict';
  var APP = 'board_room';
  var MAIN_KEY = 'localStorage:dt_board_room_v1';
  var STORAGE_KEY = 'dt_board_room_v1';

  function store() {
    return (window.BOARD_STORAGE && window.BOARD_STORAGE.facade) || window.localStorage;
  }
  function settings() {
    return {
      url: (localStorage.getItem('dt_sync_gateway_url') || '').replace(/\/+$/, ''),
      key: localStorage.getItem('dt_sync_gateway_key') || ''
    };
  }
  function currentRoom() {
    try {
      var st = JSON.parse(store().getItem(STORAGE_KEY) || 'null');
      if (!st || !Array.isArray(st.rooms)) return null;
      return st.rooms.find(function (r) { return r.id === st.activeRoomId; }) || null;
    } catch (e) { return null; }
  }
  function fmtTime(iso) {
    if (!iso) return '-';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '-';
    return d.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false });
  }
  function controlView(c, h, now) {
    now = (now === undefined) ? Date.now() : now;
    var age = now - Date.parse(h && h.at);
    if (!Number.isFinite(age) || age < -5000 || age > 90000) return '監視未確認';
    if (!c || !c.id || h.ack !== c.id) return '指示反映待ち';
    return ({ paused: '停止中', running: '議論中', idle: '待機中',
              error: '要確認', done: '完了', cancelled: '中断済み' })[h.phase] || '状態不明';
  }
  async function snapshot() {
    var st = settings();
    var res = await fetch(st.url + '/v1/apps/' + APP + '/snapshot', {
      headers: { 'X-DT-Sync-Key': st.key }
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }
  async function writeOps(roomId, mutator) {
    var st = settings();
    for (var attempt = 1; attempt <= 2; attempt++) {
      var data = await snapshot();
      var rec = (data.records || []).find(function (r) { return r.recordKey === MAIN_KEY; });
      if (!rec) throw new Error('記録がありません');
      var payload = JSON.parse(JSON.stringify(rec.payload));
      var room = payload.rooms.find(function (r) { return r.id === roomId; });
      if (!room || !room.ops) throw new Error('運用室ではありません');
      mutator(room.ops);
      room.ops.lastOpId = crypto.randomUUID();
      var res = await fetch(st.url + '/v1/apps/' + APP + '/changes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-DT-Sync-Key': st.key },
        body: JSON.stringify({
          deviceId: 'ops-controls', clientVersion: '1',
          changes: [{ recordKey: MAIN_KEY, payload: payload,
                      expectedRevision: rec.revision,
                      updatedAt: new Date().toISOString(), deletedAt: null, source: 'unknown' }]
        })
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var out = await res.json();
      var r0 = out && out.results && out.results[0];
      if (r0 && r0.status === 'conflict') {
        if (attempt === 2) throw new Error('書き込みが競合しました');
        continue;
      }
      return out;
    }
  }
  var bar = null, statusEl = null, dialogEl = null, detailEl = null;
  var lastRoomId = null;
  function buildBar() {
    var header = document.querySelector('.br-header');
    if (!header) { setTimeout(buildBar, 500); return; }
    if (bar && document.contains(bar)) return;
    bar = document.createElement('div');
    bar.className = 'br-ctl-bar br-ops-controls';
    bar.style.display = 'none';
    statusEl = document.createElement('div');
    statusEl.className = 'br-ctl-status';
    statusEl.textContent = 'AI監視: 読み込み中';
    var toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'br-btn br-ctl-toggle';
    toggle.textContent = '操作';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.addEventListener('click', function () {
      var open = bar.classList.toggle('expanded');
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    var btns = document.createElement('div');
    btns.className = 'br-ctl-btns';
    function addButton(text, fn) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'br-btn';
      b.textContent = text;
      b.addEventListener('click', function () {
        var room = currentRoom();
        if (!room && fn) { fn(null); return; }
        if (fn) fn(room ? room.id : null);
      });
      return b;
    }
    btns.appendChild(addButton('停止', function (roomId) {
      if (!roomId) return;
      writeOps(roomId, function (o) { o.active = false; o.epoch += 1; o.action = 'none'; }).then(refresh, refresh);
    }));
    btns.appendChild(addButton('再開', function (roomId) {
      if (!roomId) return;
      writeOps(roomId, function (o) { o.active = true; o.epoch += 1; o.action = 'none'; }).then(refresh, refresh);
    }));
    btns.appendChild(addButton('割り込み', function (roomId) {
      if (!roomId) return;
      writeOps(roomId, function (o) { o.epoch += 1; o.action = 'interrupt'; }).then(refresh, refresh);
    }));
    btns.appendChild(addButton('更新', function () { refresh(); }));
    btns.appendChild(addButton('詳細', function () {
      refresh().then(function () { if (dialogEl) dialogEl.showModal(); });
    }));
    dialogEl = document.createElement('dialog');
    dialogEl.className = 'br-ctl-dialog';
    detailEl = document.createElement('p');
    detailEl.className = 'br-ctl-detail';
    detailEl.textContent = '読み込み中';
    var close = document.createElement('button');
    close.type = 'button';
    close.className = 'br-btn';
    close.textContent = '閉じる';
    close.style.minHeight = '44px';
    close.addEventListener('click', function () { dialogEl.close(); });
    dialogEl.appendChild(detailEl);
    dialogEl.appendChild(close);
    bar.appendChild(statusEl);
    bar.appendChild(toggle);
    bar.appendChild(btns);
    bar.appendChild(dialogEl);
    header.appendChild(bar);
    lastRoomId = (currentRoom() || {}).id || null;
    refresh();
    setInterval(refresh, 20000);
    setInterval(function () {
      var id = (currentRoom() || {}).id || null;
      if (id !== lastRoomId) { lastRoomId = id; refresh(); }
    }, 1000);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') refresh();
    });
    window.addEventListener('pageshow', function () { refresh(); });
    window.addEventListener('online', function () { refresh(); });
  }
  var fastTimer = null, lastSeenUpdatedAt = null;
  var lastSyncClickAt = 0;
  function requestAppSync() {
    var now = Date.now();
    if (now - lastSyncClickAt < 4000) return false;   /* 同期の多重実行を防ぐ */
    var label = document.querySelector('[data-br-sync-label]');
    if (label && /同期中/.test(label.textContent || '')) return false;
    var syncBtn = document.querySelector('[data-br-sync]');
    if (!syncBtn) return false;
    lastSyncClickAt = now;
    syncBtn.click();
    return true;
  }
  function fastPoll(running, updatedAt) {
    if (updatedAt) {
      if (lastSeenUpdatedAt && updatedAt !== lastSeenUpdatedAt) {
        /* 取り込み要求が受け付けられた時だけ既読に進める (取りこぼし防止) */
        if (requestAppSync()) lastSeenUpdatedAt = updatedAt;
      } else {
        lastSeenUpdatedAt = updatedAt;
      }
    }
    if (running && !fastTimer) {
      fastTimer = setInterval(refresh, 2500);
    } else if (!running && fastTimer) {
      clearInterval(fastTimer); fastTimer = null;
    }
  }
  var refreshing = false;
  async function refresh() {
    if (!bar || refreshing) return;
    refreshing = true;
    try {
      var room = currentRoom();
      if (!room || !room.ops || !room.ops.enabled) { bar.style.display = 'none'; return; }
      bar.style.display = '';
      var detail = [];
      try {
        var data = await snapshot();
        var rec = (data.records || []).find(function (r) { return r.recordKey === MAIN_KEY; });
        var rroom = rec && rec.payload.rooms.find(function (r) { return r.id === room.id; });
        var ops = (rroom && rroom.ops) || room.ops;
        var view = controlView(ops.lastOpId ? { id: ops.lastOpId } : null, ops.heartbeat);
        var seatNames = { umi: 'うみ', codex: 'Codex', neon: 'Neon' };
        if (view === '議論中' && ops.heartbeat && ops.heartbeat.seat) {
          view = '議論中（' + (seatNames[ops.heartbeat.seat] || ops.heartbeat.seat) + '）';
        }
        statusEl.textContent = 'AI監視: ' + view;
        fastPoll(!!(ops.heartbeat && ops.heartbeat.phase === 'running'), rec && rec.updatedAt);
        /* 記録より表示が遅れていたら取り込み直す (自己回復) */
        if (rroom && room && Array.isArray(room.messages) &&
            rroom.messages.length > room.messages.length) {
          requestAppSync();
        }
        detail.push('PWA同期: 成功 ' + fmtTime(new Date().toISOString()));
        detail.push('記録の最終更新: ' + fmtTime(rec && rec.updatedAt));
        detail.push('AI監視: ' + view);
        detail.push('監視の最終確認: ' + fmtTime(ops.heartbeat && ops.heartbeat.at));
        var last = {};
        (rroom ? rroom.messages : room.messages || []).forEach(function (m) { last[m.actor] = m.at; });
        var names = { kaneko: 'Kaneko', umi: 'うみ', codex: 'Codex', neon: 'Neon', system: 'システム' };
        Object.keys(last).forEach(function (a) {
          detail.push((names[a] || a) + ' の最終投稿: ' + fmtTime(last[a]));
        });
        if (!Object.keys(last).length) detail.push('各席: この部屋にまだ投稿はありません');
      } catch (e) {
        fastPoll(false, null);
        statusEl.textContent = 'AI監視: ' + controlView(null, undefined);
        detail.push('PWA同期: 失敗');
        detail.push('AI監視: ' + controlView(null, undefined));
      }
      if (detailEl) detailEl.textContent = detail.join('\n');
    } finally {
      refreshing = false;
    }
  }
  function boot() {
    if (window.BOARD_STORAGE && window.BOARD_STORAGE.ready) {
      window.BOARD_STORAGE.ready.then(buildBar);
    } else {
      buildBar();
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
