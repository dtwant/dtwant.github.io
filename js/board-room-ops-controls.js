/* 運用室の制御 (board_room): 部屋の ops を同じレコードへ CAS で書く。
   操作ごとに id を更新し、監視の heartbeat.ack と突き合わせて状態を表示する。 */
(function () {
  'use strict';
  var APP = 'board_room';
  var MAIN_KEY = 'localStorage:dt_board_room_v1';
  var STORAGE_KEY = 'dt_board_room_v1';

  function settings() {
    return {
      url: (localStorage.getItem('dt_sync_gateway_url') || '').replace(/\/+$/, ''),
      key: localStorage.getItem('dt_sync_gateway_key') || ''
    };
  }
  function currentRoom() {
    try {
      var st = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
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
  function init() {
    var head = document.querySelector('.br-header-actions');
    if (!head) { setTimeout(init, 500); return; }
    if (document.querySelector('.br-ops-controls')) return;
    var box = document.createElement('div');
    box.className = 'br-ops-controls';
    box.style.display = 'none';
    var label = document.createElement('span');
    label.className = 'br-sync-state';
    label.style.marginRight = '8px';
    label.style.fontSize = '11px';
    function addButton(text, fn) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'br-btn br-btn-small br-btn-compact';
      b.textContent = text;
      b.addEventListener('click', function () {
        var room = currentRoom();
        if (!room) return;
        fn(room.id).then(function () { refresh(); }).catch(function () { refresh(); });
      });
      return b;
    }
    box.appendChild(addButton('停止', function (roomId) {
      return writeOps(roomId, function (ops) { ops.active = false; ops.epoch += 1; ops.action = 'none'; });
    }));
    box.appendChild(addButton('再開', function (roomId) {
      return writeOps(roomId, function (ops) { ops.active = true; ops.epoch += 1; ops.action = 'none'; });
    }));
    box.appendChild(addButton('割り込み', function (roomId) {
      return writeOps(roomId, function (ops) { ops.epoch += 1; ops.action = 'interrupt'; });
    }));
    box.appendChild(addButton('状態更新', function () { refresh(); return Promise.resolve(); }));
    box.appendChild(label);
    head.appendChild(box);
    async function refresh() {
      var room = currentRoom();
      if (!room || !room.ops || !room.ops.enabled) { box.style.display = 'none'; return; }
      box.style.display = '';
      var lines = [];
      try {
        var data = await snapshot();
        var rec = (data.records || []).find(function (r) { return r.recordKey === MAIN_KEY; });
        var rroom = rec && rec.payload.rooms.find(function (r) { return r.id === room.id; });
        var ops = (rroom && rroom.ops) || room.ops;
        lines.push('PWA同期: 成功 ' + fmtTime(new Date().toISOString()));
        lines.push('AI監視: ' + controlView(
          ops.lastOpId ? { id: ops.lastOpId } : null, ops.heartbeat));
      } catch (e) {
        lines.push('PWA同期: 失敗');
        lines.push('AI監視: ' + controlView(null, undefined));
      }
      label.textContent = lines.join(' ／ ');
    }
    refresh();
    setInterval(refresh, 20000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
