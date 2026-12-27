// 検収版専用: 部屋ごとの停止/再開/割り込み + 接続状態・各席の状態表示。
// 制御は control レコード (acceptance:control) に書く。本体 board-room には触れない。
(function () {
  var APP = 'board_room_acceptance';
  var MAIN_KEY = 'localStorage:dt_board_room_acceptance_v1';
  var CONTROL_KEY = 'acceptance:control';
  var STATE_KEY = 'dt_board_room_acceptance_v1';
  var MAIN_ROOM = 'acceptance-room';
  var NAMES = { kaneko: 'Kaneko', umi: 'うみ', codex: 'Codex', neon: 'Neon' };

  function settings() {
    return {
      url: (localStorage.getItem('dt_sync_gateway_url') || '').replace(/\/+$/, ''),
      key: localStorage.getItem('dt_sync_gateway_key') || ''
    };
  }
  function currentRoomId() {
    try {
      var s = JSON.parse(localStorage.getItem(STATE_KEY) || 'null');
      return (s && s.activeRoomId) || MAIN_ROOM;
    } catch (e) { return MAIN_ROOM; }
  }
  function localRoom(roomId) {
    try {
      var s = JSON.parse(localStorage.getItem(STATE_KEY) || 'null');
      return ((s && s.rooms) || []).find(function (r) { return r.id === roomId; }) || null;
    } catch (e) { return null; }
  }
  async function snapshot() {
    var st = settings();
    if (!st.url || !st.key) throw new Error('同期が未設定です');
    var res = await fetch(st.url + '/v1/apps/' + APP + '/snapshot', {
      headers: { 'X-DT-Sync-Key': st.key }
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }
  async function writeControl(roomId, mutator) {
    var st = settings();
    for (var attempt = 1; attempt <= 2; attempt++) {
      var data = await snapshot();
      var rec = (data.records || []).find(function (r) { return r.recordKey === CONTROL_KEY; });
      var payload = rec ? JSON.parse(JSON.stringify(rec.payload)) : { status: 'stopped', interruptSeq: 0 };
      var entry;
      if (roomId === MAIN_ROOM) {
        entry = payload;
      } else {
        payload.rooms = payload.rooms || {};
        entry = payload.rooms[roomId] || { status: 'stopped', interruptSeq: 0 };
        payload.rooms[roomId] = entry;
      }
      mutator(entry);
      entry.id = crypto.randomUUID();
      var res = await fetch(st.url + '/v1/apps/' + APP + '/changes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-DT-Sync-Key': st.key },
        body: JSON.stringify({
          deviceId: 'acceptance-controls', clientVersion: '1',
          changes: [{ recordKey: CONTROL_KEY, payload: payload,
                      expectedRevision: rec ? rec.revision : null,
                      updatedAt: new Date().toISOString(), deletedAt: null, source: 'unknown' }]
        })
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var out = await res.json();
      var r0 = out && out.results && out.results[0];
      if (r0 && r0.status === 'conflict') {
        if (attempt === 2) throw new Error('制御の書き込みが競合しました');
        continue;
      }
      return out;
    }
  }
  function controlView(c, h, now) {
    now = (now === undefined) ? Date.now() : now;
    var age = now - Date.parse(h && h.at);
    if (!Number.isFinite(age) || age < -5000 || age > 90000) return '監視未確認';
    if (!c || !c.id || h.ack !== c.id) return '指示反映待ち';
    return ({ paused: '停止中', running: '議論中', idle: '待機中',
              error: '要確認', done: '完了', cancelled: '中断済み' })[h.phase] || '状態不明';
  }
  function fmtTime(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d)) return '—';
    return d.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false });
  }
  async function refresh(label) {
    var roomId = currentRoomId();
    var lines = [];
    try {
      var data = await snapshot();
      var main = (data.records || []).find(function (r) { return r.recordKey === MAIN_KEY; });
      var ctrl = (data.records || []).find(function (r) { return r.recordKey === CONTROL_KEY; });
      lines.push('PWA同期: 成功 ' + fmtTime(new Date().toISOString()) +
                 '（記録の最終更新 ' + fmtTime(main && main.updatedAt) + '）');
      var entry = null;
      if (ctrl) {
        entry = roomId === MAIN_ROOM ? ctrl.payload
          : ((ctrl.payload.rooms || {})[roomId] || null);
      }
      lines.push('AI監視: ' + controlView(entry, entry && entry.heartbeat));
    } catch (e) {
      lines.push('PWA同期: 失敗（' + String(e).slice(0, 60) + '）');
      lines.push('AI監視: ' + controlView(null, undefined));
    }
    var room = localRoom(roomId);
    if (room && room.messages && room.messages.length) {
      var last = {};
      room.messages.forEach(function (m) { last[m.actor] = m.at; });
      var seats = Object.keys(NAMES).filter(function (a) { return last[a]; })
        .map(function (a) { return NAMES[a] + ' 最終 ' + fmtTime(last[a]); });
      if (seats.length) lines.push('各席: ' + seats.join(' / '));
    } else {
      lines.push('各席: この部屋にまだ投稿はありません');
    }
    label.textContent = lines.join(' ／ ');
  }
  function addButton(text, fn) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'br-btn';
    b.textContent = text;
    b.addEventListener('click', function () { fn().catch(function (e) { alert(String(e)); }); });
    return b;
  }
  var box = null;
  function init() {
    var head = document.querySelector('.br-header-actions');
    if (!head) { setTimeout(init, 500); return; }
    if (box && document.contains(box)) return;
    box = document.createElement('div');
    box.className = 'br-acceptance-controls';
    box.style.cssText = 'display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:4px 0;';
    var label = document.createElement('span');
    label.className = 'br-sync-state';
    label.textContent = '検収制御: 読み込み中';
    var roomId = function () { return currentRoomId(); };
    box.appendChild(addButton('停止', function () {
      return writeControl(roomId(), function (p) { p.status = 'stopped'; p.action = 'none'; }).then(function () { refresh(label); });
    }));
    box.appendChild(addButton('再開', function () {
      return writeControl(roomId(), function (p) { p.status = 'active'; p.action = 'none'; }).then(function () { refresh(label); });
    }));
    box.appendChild(addButton('割り込み', function () {
      return writeControl(roomId(), function (p) { p.action = 'interrupt'; p.interruptSeq = (p.interruptSeq || 0) + 1; }).then(function () { refresh(label); });
    }));
    box.appendChild(addButton('状態更新', function () { return refresh(label); }));
    box.appendChild(label);
    head.appendChild(box);
    refresh(label);
    setInterval(function () {
      if (!document.contains(box)) init();
      else refresh(label);
    }, 20000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
