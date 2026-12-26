/* 検収専用コントロール（ラボ複製ページへの追加分）。
 * 停止・再開・割り込みは、本体レコードとは別の control レコードとして
 * ゲートウェイへ直接書く。本体 board-room.js の状態には触れない。
 * 同期キーは実行時に localStorage から読むだけで、ここには埋め込まない。 */
(function () {
  'use strict';
  var APP_KEY = 'board_room_acceptance';
  var CONTROL_KEY = 'acceptance:control';

  function settings() {
    return {
      url: (localStorage.getItem('dt_sync_gateway_url') || '').replace(/\/+$/, ''),
      key: localStorage.getItem('dt_sync_gateway_key') || ''
    };
  }

  async function readControl() {
    var s = settings();
    var res = await fetch(s.url + '/v1/apps/' + APP_KEY + '/snapshot', {
      headers: { 'X-DT-Sync-Key': s.key }
    });
    if (!res.ok) throw new Error('snapshot ' + res.status);
    var data = await res.json();
    var rec = (data.records || []).find(function (r) { return r.recordKey === CONTROL_KEY; });
    return rec || null;
  }

  async function writeControl(mutator) {
    var s = settings();
    if (!s.url || s.key.length < 32) { alert('同期設定がありません'); return; }
    var rec = await readControl();
    var payload = rec ? rec.payload : { status: 'active', interruptSeq: 0 };
    mutator(payload);
    var res = await fetch(s.url + '/v1/apps/' + APP_KEY + '/changes', {
      method: 'POST',
      headers: { 'X-DT-Sync-Key': s.key, 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({
        deviceId: 'acceptance-page', clientVersion: 'acceptance-controls-v1',
        changes: [{
          recordKey: CONTROL_KEY, payload: payload,
          expectedRevision: rec ? rec.revision : null,
          updatedAt: new Date().toISOString(), deletedAt: null, source: 'unknown'
        }]
      })
    });
    if (!res.ok) throw new Error('changes ' + res.status);
    refreshLabel();
  }

  var label = null;
  async function refreshLabel() {
    if (!label) return;
    try {
      var rec = await readControl();
      var p = rec ? rec.payload : { status: 'active', interruptSeq: 0 };
      label.textContent = '検収制御: ' + (p.status === 'stopped' ? '停止中' : '稼働中') +
        ' / 割り込み ' + (p.interruptSeq || 0) + ' 回';
    } catch (_) {
      label.textContent = '検収制御: 取得できません';
    }
  }

  function addButton(text, fn) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'br-btn br-btn-small br-btn-compact';
    b.textContent = text;
    b.addEventListener('click', function () { fn().catch(function (e) { alert(String(e)); }); });
    return b;
  }

  function init() {
    var actions = document.querySelector('.br-header-actions');
    if (!actions) return;
    label = document.createElement('span');
    label.className = 'br-sync-label';
    label.textContent = '検収制御: —';
    actions.appendChild(addButton('停止', function () {
      return writeControl(function (p) { p.status = 'stopped'; });
    }));
    actions.appendChild(addButton('再開', function () {
      return writeControl(function (p) { p.status = 'active'; });
    }));
    actions.appendChild(addButton('割り込み', function () {
      return writeControl(function (p) { p.interruptSeq = (p.interruptSeq || 0) + 1; });
    }));
    actions.appendChild(label);
    refreshLabel();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
