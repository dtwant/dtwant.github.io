/* BOARD ROOM 専用ストレージ adapter (本番ページのみで読み込む)。
 * 共有の同期ブリッジには storage 差し替え口があるため、そこへ渡す facade を提供する。
 * - 管理対象はアプリ状態・revision・端末ID・移行バックアップの4キーだけ。
 *   同期URLや同期キーは扱わない (localStorage のまま、複製しない)。
 * - facade は同期IF (getItem/setItem/removeItem) をメモリで受け、localStorage へ
 *   試行し、管理キーだけ IndexedDB へも退避する。IDB の transaction が完了する
 *   までは「保存できた」とみなさない (flush() で呼び出し側が確認する)。
 * - 起動時: localStorage より IDB の revision が新しければ IDB から復元する。
 *   旧データは消さない。localStorage も IDB も書けなければメモリのみで動く。 */
(function (root) {
  'use strict';
  if (root.BOARD_STORAGE) return;

  var STATE_KEY = 'dt_board_room_v1';
  var REV_KEY = 'dt_d1_sync_revision_board_room';
  var META_KEY = 'dt_board_room_meta';
  var writeSeq = 0;
  var stateExtras = { hash: null, seq: 0 };
  function fnv(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h * 0x01000193) >>> 0;
    }
    return ('0000000' + h.toString(16)).slice(-8);
  }
  var MANAGED = [STATE_KEY, REV_KEY, 'dt_board_room_device_id', 'dt_d1_pre_cutover_backup_board_room'];
  var mem = new Map();
  var localOk = true;
  var idbOk = false;
  var lastErrorName = null;
  var db = null;
  var pending = new Set();

  function noteError(e) {
    if (e && e.name) lastErrorName = String(e.name);
  }
  function lsGet(key) {
    try { return root.localStorage.getItem(key); } catch (e) { noteError(e); return null; }
  }
  function lsSet(key, value) {
    try { root.localStorage.setItem(key, value); return true; }
    catch (e) { noteError(e); localOk = false; return false; }
  }
  function currentRev() {
    var n = parseInt(mem.get(REV_KEY) || '0', 10);
    return Number.isFinite(n) ? n : 0;
  }
  function idbPut(key, value, extras) {
    if (!db) return Promise.resolve(false);
    var p = new Promise(function (resolve) {
      try {
        var tx = db.transaction('kv', 'readwrite');
        var row = { key: key, value: value, rev: key === STATE_KEY ? currentRev() : null, at: Date.now() };
        if (key === STATE_KEY && extras) { row.hash = extras.hash; row.seq = extras.seq; }
        tx.objectStore('kv').put(row);
        tx.oncomplete = function () { resolve(true); };
        tx.onerror = function () { noteError(tx.error); idbOk = false; resolve(false); };
        tx.onabort = function () { noteError(tx.error); idbOk = false; resolve(false); };
      } catch (e) { noteError(e); idbOk = false; resolve(false); }
    });
    pending.add(p);
    p.then(function () { pending.delete(p); });
    return p;
  }
  function idbGetAll() {
    return new Promise(function (resolve) {
      try {
        var tx = db.transaction('kv', 'readonly');
        var req = tx.objectStore('kv').getAll();
        req.onsuccess = function () { resolve(req.result || []); };
        req.onerror = function () { resolve([]); };
      } catch (e) { resolve([]); }
    });
  }
  function openDb() {
    return new Promise(function (resolve) {
      try {
        if (!root.indexedDB) { resolve(false); return; }
        var req = root.indexedDB.open('dt-board-room', 1);
        req.onupgradeneeded = function () {
          req.result.createObjectStore('kv', { keyPath: 'key' });
        };
        req.onsuccess = function () { db = req.result; idbOk = true; resolve(true); };
        req.onerror = function () { noteError(req.error); resolve(false); };
        req.onblocked = function () { resolve(false); };
      } catch (e) { noteError(e); resolve(false); }
    });
  }

  var facade = {
    getItem: function (key) {
      if (mem.has(key)) return mem.get(key);
      var v = lsGet(key);
      if (v !== null) mem.set(key, v);
      return v;
    },
    setItem: function (key, value) {
      var v = String(value);
      mem.set(key, v);
      if (key === STATE_KEY) {
        /* 本文の書込成否に依らず、小さいメタ (rev/hash/連番) を先に残す。
           起動時はこのメタと本文ハッシュの一致で「ローカル本文が最新か」を判定し、
           同一 revision でも IDB 側の未同期分を旧本文で上書きしない。 */
        writeSeq += 1;
        stateExtras = { hash: fnv(v), seq: writeSeq };
        try {
          root.localStorage.setItem(META_KEY, JSON.stringify({ rev: currentRev(), hash: stateExtras.hash, seq: writeSeq }));
        } catch (e) { noteError(e); }
      }
      if (localOk) lsSet(key, v);
      if (MANAGED.indexOf(key) >= 0) idbPut(key, v, key === STATE_KEY ? stateExtras : undefined);
      if (key === REV_KEY && mem.has(STATE_KEY)) {
        /* 状態行の rev を新しい revision に追随させる (復元判定の基準) */
        idbPut(STATE_KEY, mem.get(STATE_KEY), stateExtras);
      }
    },
    removeItem: function (key) {
      mem.delete(key);
      try { root.localStorage.removeItem(key); } catch (e) { noteError(e); }
      if (MANAGED.indexOf(key) >= 0 && db) {
        try {
          var tx = db.transaction('kv', 'readwrite');
          tx.objectStore('kv').delete(key);
        } catch (e) { /* 退避側の削除失敗は致命ではない */ }
      }
    }
  };

  function mode() {
    return localOk ? 'local' : (idbOk ? 'idb' : 'memory');
  }

  var ready = (async function () {
    for (var i = 0; i < MANAGED.length; i++) {
      var v = lsGet(MANAGED[i]);
      if (v !== null) mem.set(MANAGED[i], v);
    }
    try {
      root.localStorage.setItem('__br_storage_probe__', '1');
      root.localStorage.removeItem('__br_storage_probe__');
    } catch (e) { noteError(e); localOk = false; }
    var opened = await openDb();
    if (opened) {
      var rows = await idbGetAll();
      var byKey = {};
      rows.forEach(function (r) { byKey[r.key] = r; });
      var idbState = byKey[STATE_KEY];
      var localRev = currentRev();
      var idbRev = idbState && typeof idbState.rev === 'number' ? idbState.rev : -1;
      var localState = mem.get(STATE_KEY);
      if (idbState && typeof idbState.seq === 'number') {
        writeSeq = Math.max(writeSeq, idbState.seq);
        stateExtras = { hash: idbState.hash || null, seq: idbState.seq };
      }
      var meta = null;
      try { meta = JSON.parse(lsGet(META_KEY) || 'null'); } catch (e) { meta = null; }
      var localHash = localState != null ? fnv(localState) : null;
      var localConsistent = Boolean(meta && localHash !== null && meta.hash === localHash);
      var metaSeq = meta && typeof meta.seq === 'number' ? meta.seq : -1;
      var adoptIdb = false;
      if (idbState && typeof idbState.value === 'string') {
        if (localState == null) adoptIdb = true;
        else if (idbState.hash && idbState.hash === localHash) adoptIdb = idbRev > localRev;
        else if (!localConsistent) adoptIdb = true;      /* ローカル本文は部分書込・旧版の疑い */
        else if (typeof idbState.seq === 'number' && idbState.seq > metaSeq) adoptIdb = true;
      }
      if (adoptIdb) {
        /* IDB の方が新しい: 復元する (localStorage へも書戻しを試みるが消さない) */
        mem.set(STATE_KEY, idbState.value);
        if (byKey[REV_KEY] && typeof byKey[REV_KEY].value === 'string') {
          mem.set(REV_KEY, byKey[REV_KEY].value);
        }
        if (localOk) { lsSet(STATE_KEY, idbState.value); if (mem.has(REV_KEY)) lsSet(REV_KEY, mem.get(REV_KEY)); }
      } else if (localState != null) {
        /* ローカルが正: 退避側を最新化しておく */
        idbPut(STATE_KEY, localState, stateExtras);
        if (mem.has(REV_KEY)) idbPut(REV_KEY, mem.get(REV_KEY));
      }
    }
    return true;
  })();

  root.BOARD_STORAGE = {
    ready: ready,
    facade: facade,
    flush: function () {
      return Promise.allSettled(Array.from(pending)).then(function (rs) {
        return rs.every(function (r) { return r.status === 'fulfilled' && r.value === true; });
      });
    },
    info: function () {
      return { mode: mode(), localOk: localOk, idbOk: idbOk, lastErrorName: lastErrorName };
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
