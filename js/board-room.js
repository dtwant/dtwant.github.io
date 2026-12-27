/* 黒板ルーム — Kaneko・うみ・Codex・Neon が同じ黒板と実物を見て議論する部屋。
 *
 * データ: localStorage キー dt_board_room_v1 に
 *   { version: 1, activeRoomId, rooms: [ { id, title, updatedAt, archived,
 *       status, currentActor, currentAction, nextTurn,
 *       summary: { conclusion, nextAction },
 *       boardPages: [{ pageNo, title, body, author, revision }],
 *       messages: [{ seq, actor, kind, body, at }],
 *       attachments: [{ name, kind, sha256, size }],
 *       termLog: [{ cmd, out, at }],
 *       browser: { url, note } } ] }
 * を保持する。これがそのまま D1 レコードの payload になる。
 * 初期値は window.BOARD_SEED（static/js/board-room-seed.js）。
 *
 * 同期: dt-sync-app-bridge.js + dt-sync-gateway-client.js の専用ブリッジ方式
 * （共有ファイルは読み取り利用のみ・無変更）で appKey=board_room を同期する。
 * 同期状態の表示はヘッダー内のみ。フロートUIは作らない。
 */
(function (root) {
  'use strict';

  const APP_KEY = 'board_room';
  const STORAGE_KEY = 'dt_board_room_v1';
  const RECORD_KEY = 'localStorage:dt_board_room_v1';
  const PROVIDER_KEY = 'dt_sync_provider_board_room';
  const DEVICE_KEY = 'dt_board_room_device_id';
  const REVISION_KEY = 'dt_d1_sync_revision_board_room';
  const BACKUP_KEY = 'dt_d1_pre_cutover_backup_board_room';
  const GUIDE_KEY = 'dt_board_room_guide_dismissed';
  const BUILD = '20261228-1';
  /* 保存 adapter (board-room-storage.js)。無い環境では従来どおり localStorage。 */
  const store = (root.BOARD_STORAGE && root.BOARD_STORAGE.facade) || root.localStorage;
  let lastSyncDiag = null;
  function storageMode() {
    return root.BOARD_STORAGE ? root.BOARD_STORAGE.info().mode : 'local';
  }
  function isReadOnlyStorage() {
    return storageMode() === 'memory';
  }

  const ACTORS = {
    kaneko: 'Kaneko',
    umi: 'うみ',
    codex: 'Codex',
    neon: 'Neon',
    system: 'システム'
  };
  const ACTOR_COLORS = {
    kaneko: '#fbbf24',
    umi: '#38bdf8',
    codex: '#4ade80',
    neon: '#e879f9'
  };
  const STATUS_LABELS = {
    local: 'ローカル',
    working: '同期中…',
    synced: '同期済',
    online: '同期済',
    error: 'エラー',
    conflict: '競合',
    dirty: '未送信'
  };
  const LONG_MSG_LIMIT = 1200;
  const LONG_MSG_PREVIEW = 760;

  function isObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function safeUrl(raw) {
    const trimmed = String(raw || '').trim();
    if (/^(https?:\/\/|\/(?!\/))/i.test(trimmed)) return trimmed;
    return null;
  }

  function formatJst(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const parts = new Intl.DateTimeFormat('ja-JP', {
      timeZone: 'Asia/Tokyo',
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(d);
    const get = (t) => (parts.find((p) => p.type === t) || {}).value || '';
    return get('month') + '/' + get('day') + ' ' + get('hour') + ':' + get('minute');
  }

  function splitLongText(text) {
    if (text.length <= LONG_MSG_LIMIT) return { head: text, rest: '' };
    let cut = LONG_MSG_PREVIEW;
    const nl = text.lastIndexOf('\n', LONG_MSG_PREVIEW + 80);
    if (nl >= LONG_MSG_PREVIEW - 200) cut = nl + 1;
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    return {
      head: text.slice(0, cut),
      rest: text.slice(cut)
    };
  }

  /* --- マークダウン簡易描画（黒板用。先にエスケープしてから変換する） --- */
  function inlineMd(escaped) {
    return escaped
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, rawUrl) => {
        const href = safeUrl(rawUrl.replace(/&amp;/g, '&'));
        if (!href) return label + ' (' + rawUrl + ')';
        return '<a href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
      })
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');
  }

  function parseTableRow(line) {
    return line
      .trim()
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((cell) => cell.trim());
  }

  function isTableSeparator(line) {
    return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(line.trim());
  }

  function mdToHtml(md) {
    const lines = esc(md).split('\n');
    let html = '';
    let inCode = false;
    let listTag = null;
    const closeList = () => {
      if (listTag) {
        html += '</' + listTag + '>';
        listTag = null;
      }
    };

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^```/.test(line.trim())) {
        closeList();
        html += inCode ? '</code></pre>' : '<pre><code>';
        inCode = !inCode;
        continue;
      }
      if (inCode) {
        html += line + '\n';
        continue;
      }

      if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        closeList();
        const headers = parseTableRow(line);
        html += '<div class="br-table-wrap" tabindex="0" role="region" aria-label="表"><table><thead><tr>' +
          headers.map((cell) => '<th>' + inlineMd(cell) + '</th>').join('') +
          '</tr></thead><tbody>';
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          const cells = parseTableRow(lines[i]);
          html += '<tr>' + cells.map((cell) => '<td>' + inlineMd(cell) + '</td>').join('') + '</tr>';
          i += 1;
        }
        i -= 1;
        html += '</tbody></table></div>';
        continue;
      }

      if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
        closeList();
        html += '<hr>';
        continue;
      }

      const h = line.match(/^(#{1,3})\s+(.*)$/);
      if (h) {
        closeList();
        const lv = h[1].length + 1;
        html += '<h' + lv + '>' + inlineMd(h[2]) + '</h' + lv + '>';
        continue;
      }

      const q = line.match(/^&gt;\s?(.*)$/);
      if (q) {
        closeList();
        html += '<blockquote>' + inlineMd(q[1]) + '</blockquote>';
        continue;
      }

      const ul = line.match(/^[-*]\s+(.*)$/);
      if (ul) {
        if (listTag !== 'ul') {
          closeList();
          html += '<ul>';
          listTag = 'ul';
        }
        html += '<li>' + inlineMd(ul[1]) + '</li>';
        continue;
      }

      const ol = line.match(/^\d+[.、]\s*(.*)$/);
      if (ol) {
        if (listTag !== 'ol') {
          closeList();
          html += '<ol>';
          listTag = 'ol';
        }
        html += '<li>' + inlineMd(ol[1]) + '</li>';
        continue;
      }

      closeList();
      if (!line.trim()) continue;
      html += '<p>' + inlineMd(line) + '</p>';
    }

    closeList();
    if (inCode) html += '</code></pre>';
    return html;
  }

  /* --- 状態の正規化とマージ（現行 normalizeRoom と100%互換） --- */
  function normalizeOps(o) {
    if (!isObject(o)) return null;
    const completed = Array.isArray(o.completed)
      ? [...new Set(o.completed.filter((x) => typeof x === 'string'))]
      : [];
    const hb = isObject(o.heartbeat)
      ? {
          at: typeof o.heartbeat.at === 'string' ? o.heartbeat.at : null,
          ack: typeof o.heartbeat.ack === 'string' ? o.heartbeat.ack : null,
          phase: typeof o.heartbeat.phase === 'string' ? o.heartbeat.phase : '',
          seat: typeof o.heartbeat.seat === 'string' ? o.heartbeat.seat.slice(0, 32) : null
        }
      : null;
    return {
      enabled: o.enabled === true,
      active: o.active === true,
      epoch: Number.isInteger(o.epoch) && o.epoch >= 0 ? o.epoch : 0,
      completed,
      lastOpId: typeof o.lastOpId === 'string' ? o.lastOpId : '',
      heartbeat: hb
    };
  }
  function normalizeRoom(r) {
    if (!isObject(r) || typeof r.id !== 'string') return null;
    const msgs = Array.isArray(r.messages)
      ? r.messages.filter(isObject).map((m, i) => ({
          seq: Number.isInteger(m.seq) ? m.seq : i + 1,
          actor: typeof m.actor === 'string' && ACTORS[m.actor] ? m.actor : 'system',
          kind: typeof m.kind === 'string' ? m.kind : 'chat',
          body: typeof m.body === 'string' ? m.body : '',
          at: typeof m.at === 'string' ? m.at : null
        }))
      : [];
    msgs.sort((a, b) => a.seq - b.seq);
    return {
      id: r.id,
      title: typeof r.title === 'string' && r.title ? r.title : r.id,
      updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null,
      archived: r.archived === true,
      status: typeof r.status === 'string' ? r.status : '',
      currentActor: typeof r.currentActor === 'string' ? r.currentActor : '',
      currentAction: typeof r.currentAction === 'string' ? r.currentAction : '',
      nextTurn: typeof r.nextTurn === 'string' ? r.nextTurn : '',
      summary: isObject(r.summary)
        ? {
            conclusion: typeof r.summary.conclusion === 'string' ? r.summary.conclusion : '',
            nextAction: typeof r.summary.nextAction === 'string' ? r.summary.nextAction : ''
          }
        : { conclusion: '', nextAction: '' },
      boardPages: Array.isArray(r.boardPages)
        ? r.boardPages
            .filter(isObject)
            .map((p) => ({
              pageNo: Number.isInteger(p.pageNo) ? p.pageNo : 1,
              title: typeof p.title === 'string' ? p.title : '',
              body: typeof p.body === 'string' ? p.body : '',
              author: typeof p.author === 'string' ? p.author : '',
              revision: Number.isInteger(p.revision) ? p.revision : 1
            }))
            .sort((a, b) => a.pageNo - b.pageNo)
        : [],
      messages: msgs,
      attachments: Array.isArray(r.attachments)
        ? r.attachments.filter(isObject).map((a) => ({
            name: String(a.name || ''),
            kind: String(a.kind || 'file'),
            sha256: String(a.sha256 || ''),
            size: Number(a.size) || 0
          }))
        : [],
      termLog: Array.isArray(r.termLog)
        ? r.termLog.filter(isObject).map((t) => ({
            cmd: String(t.cmd || ''),
            out: String(t.out || ''),
            at: typeof t.at === 'string' ? t.at : null
          }))
        : [],
      browser: isObject(r.browser)
        ? { url: String(r.browser.url || ''), note: String(r.browser.note || '') }
        : { url: '', note: '' },
      ops: normalizeOps(r.ops)
    };
  }

  function normalizeState(v) {
    if (!isObject(v) || !Array.isArray(v.rooms)) return null;
    const rooms = v.rooms.map(normalizeRoom).filter(Boolean);
    if (!rooms.length) return null;
    const active = rooms.some((r) => r.id === v.activeRoomId && !r.archived)
      ? v.activeRoomId
      : (rooms.find((r) => !r.archived) || rooms[0]).id;
    return { version: 1, activeRoomId: active, rooms };
  }

  function parseTimeMs(iso) {
    if (typeof iso !== 'string' || !iso) return null;
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t : null;
  }

  function baseMsgKey(m) {
    return JSON.stringify([m.at || null, m.actor, m.kind, m.body]);
  }

  function msgKey(m, occ) {
    return JSON.stringify([m.at || null, m.actor, m.kind, m.body, occ || 0]);
  }

  /* 各側の発言に (同一キー内の出現番号 occ, 前後有効時刻アンカー) を付与する。
   * - 同一キーの出現番号 (0, 1, 2, ...) を含めて和集合をとることで、
   *   両側に存在する同一キーの最大個数 max(localCount, remoteCount) を保持する
   *   （片側に同じ発言が2件あれば2件残し、両側に1件ずつの同期コピーは1件にまとめる）。
   * - 残存限界: 発言には端末固有の一意IDがないため、同一内容・同一時刻（または共に at: null）・
   *   同一話者・同一 kind の完全同一発言が両端末で独立に作成された場合は、
   *   同期コピーと独立重複を原理的に区別できない。
   * - at が null の発言は、各側の隣接関係と直前・直後の有効時刻発言との前後関係を
   *   有向非巡回グラフ（DAG）の制約として統合し、片側にしか文脈がない場合でも
   *   元の相対位置（例: [A(T1), X(null), B(T2)] と [X(null)] → [A, X, B]）を保つ。 */
  function annotateMessagesForMerge(list, sideRank) {
    const counts = new Map();
    const n = list.length;
    const tsList = new Array(n);
    const keys = new Array(n);
    for (let i = 0; i < n; i += 1) {
      const m = list[i];
      const bKey = baseMsgKey(m);
      const occ = counts.get(bKey) || 0;
      counts.set(bKey, occ + 1);
      keys[i] = msgKey(m, occ);
      tsList[i] = parseTimeMs(m.at);
    }

    const prevTs = new Array(n).fill(null);
    const prevTsKey = new Array(n).fill(null);
    let lastTs = null;
    let lastTsKey = null;
    for (let i = 0; i < n; i += 1) {
      if (tsList[i] !== null) {
        lastTs = tsList[i];
        lastTsKey = keys[i];
      } else {
        prevTs[i] = lastTs;
        prevTsKey[i] = lastTsKey;
      }
    }

    const nextTs = new Array(n).fill(null);
    const nextTsKey = new Array(n).fill(null);
    let upcomingTs = null;
    let upcomingTsKey = null;
    for (let i = n - 1; i >= 0; i -= 1) {
      if (tsList[i] !== null) {
        upcomingTs = tsList[i];
        upcomingTsKey = keys[i];
      } else {
        nextTs[i] = upcomingTs;
        nextTsKey[i] = upcomingTsKey;
      }
    }

    return list.map((m, idx) => ({
      key: keys[idx],
      msg: m,
      ts: tsList[idx],
      prevTs: prevTs[idx],
      nextTs: nextTs[idx],
      prevTsKey: prevTsKey[idx],
      nextTsKey: nextTsKey[idx],
      anchorTs: prevTs[idx] !== null ? prevTs[idx] : nextTs[idx],
      sideRank,
      idx
    }));
  }

  function mergeMessages(newerList, olderList) {
    const newerAnn = annotateMessagesForMerge(newerList, 0);
    const olderAnn = annotateMessagesForMerge(olderList, 1);

    const nodeByKey = new Map();
    const nodes = [];

    for (const entry of newerAnn) {
      const node = {
        id: nodes.length,
        virtual: false,
        key: entry.key,
        msg: entry.msg,
        ts: entry.ts,
        effectiveTs: entry.ts !== null ? entry.ts : (entry.anchorTs !== null ? entry.anchorTs : Infinity),
        hasAnchor: entry.ts !== null || entry.anchorTs !== null,
        sideRank: 0,
        idx: entry.idx
      };
      nodeByKey.set(entry.key, node);
      nodes.push(node);
    }

    for (const entry of olderAnn) {
      const existing = nodeByKey.get(entry.key);
      if (existing) {
        if (!existing.hasAnchor && entry.anchorTs !== null) {
          existing.effectiveTs = entry.anchorTs;
          existing.hasAnchor = true;
        }
        continue;
      }
      const node = {
        id: nodes.length,
        virtual: false,
        key: entry.key,
        msg: entry.msg,
        ts: entry.ts,
        effectiveTs: entry.ts !== null ? entry.ts : (entry.anchorTs !== null ? entry.anchorTs : Infinity),
        hasAnchor: entry.ts !== null || entry.anchorTs !== null,
        sideRank: 1,
        idx: entry.idx
      };
      nodeByKey.set(entry.key, node);
      nodes.push(node);
    }

    const realCount = nodes.length;
    if (realCount <= 1) {
      return nodes.map((node, i) => ({
        seq: i + 1,
        actor: node.msg.actor,
        kind: node.msg.kind,
        body: node.msg.body,
        at: node.msg.at
      }));
    }

    /* 有効時刻のある発言を時刻昇順にグループ化し、仮想バリアノードで厳密な時刻順制約（O(N)辺）を張る */
    const tsGroupsMap = new Map();
    for (let i = 0; i < realCount; i += 1) {
      const node = nodes[i];
      if (node.ts === null) continue;
      let group = tsGroupsMap.get(node.ts);
      if (!group) {
        group = [];
        tsGroupsMap.set(node.ts, group);
      }
      group.push(node.id);
    }
    const sortedTsKeys = [...tsGroupsMap.keys()].sort((a, b) => a - b);
    const barrierIds = [];
    for (let i = 0; i < sortedTsKeys.length - 1; i += 1) {
      const barrier = {
        id: nodes.length,
        virtual: true,
        effectiveTs: sortedTsKeys[i],
        ts: null,
        sideRank: -1,
        idx: i
      };
      nodes.push(barrier);
      barrierIds.push(barrier.id);
    }

    const totalNodes = nodes.length;
    const adj = Array.from({ length: totalNodes }, () => []);
    const adjSet = Array.from({ length: totalNodes }, () => new Set());
    const indegree = new Int32Array(totalNodes);
    const visitStamp = new Int32Array(totalNodes);
    let stamp = 0;

    function addRawEdge(u, v) {
      if (u === v || adjSet[u].has(v)) return;
      adjSet[u].add(v);
      adj[u].push(v);
      indegree[v] += 1;
    }

    for (let i = 0; i < sortedTsKeys.length - 1; i += 1) {
      const bId = barrierIds[i];
      for (const u of tsGroupsMap.get(sortedTsKeys[i])) addRawEdge(u, bId);
      for (const v of tsGroupsMap.get(sortedTsKeys[i + 1])) addRawEdge(bId, v);
    }

    function canReach(start, target) {
      if (start === target) return true;
      stamp += 1;
      const curStamp = stamp;
      const stack = [start];
      visitStamp[start] = curStamp;
      while (stack.length) {
        const cur = stack.pop();
        const nexts = adj[cur];
        for (let i = 0; i < nexts.length; i += 1) {
          const nxt = nexts[i];
          if (nxt === target) return true;
          if (visitStamp[nxt] !== curStamp) {
            visitStamp[nxt] = curStamp;
            stack.push(nxt);
          }
        }
      }
      return false;
    }

    function addSafeEdge(u, v) {
      if (u === v || adjSet[u].has(v)) return;
      const nu = nodes[u];
      const nv = nodes[v];
      if (!nu.virtual && !nv.virtual && nu.ts !== null && nv.ts !== null) {
        if (nu.ts !== nv.ts) return;
      }
      if (canReach(v, u)) return;
      addRawEdge(u, v);
    }

    function applySideConstraints(annList) {
      for (let i = 0; i < annList.length - 1; i += 1) {
        const u = nodeByKey.get(annList[i].key).id;
        const v = nodeByKey.get(annList[i + 1].key).id;
        addSafeEdge(u, v);
      }
      for (let i = 0; i < annList.length; i += 1) {
        const entry = annList[i];
        if (entry.ts !== null) continue;
        const u = nodeByKey.get(entry.key).id;
        if (entry.prevTsKey !== null) {
          addSafeEdge(nodeByKey.get(entry.prevTsKey).id, u);
        }
        if (entry.nextTsKey !== null) {
          addSafeEdge(u, nodeByKey.get(entry.nextTsKey).id);
        }
      }
    }

    /* newer 側の文脈を優先し、矛盾しない範囲で older 側の文脈（片側のみに存在する前後関係等）を反映する */
    applySideConstraints(newerAnn);
    applySideConstraints(olderAnn);

    function compareNodeId(aId, bId) {
      const a = nodes[aId];
      const b = nodes[bId];
      if (a.virtual !== b.virtual) return a.virtual ? -1 : 1;
      if (a.virtual && b.virtual) return a.idx - b.idx;
      if (a.effectiveTs !== b.effectiveTs) return a.effectiveTs < b.effectiveTs ? -1 : 1;
      const aNull = a.ts === null ? 1 : 0;
      const bNull = b.ts === null ? 1 : 0;
      if (aNull !== bNull) return aNull - bNull;
      if (a.msg.seq !== b.msg.seq) return a.msg.seq - b.msg.seq;
      if (a.sideRank !== b.sideRank) return a.sideRank - b.sideRank;
      return a.idx - b.idx;
    }

    const ready = [];
    for (let i = 0; i < totalNodes; i += 1) {
      if (indegree[i] === 0) ready.push(i);
    }

    const ordered = [];
    const emitted = new Uint8Array(totalNodes);
    while (ready.length) {
      let bestIdx = 0;
      for (let i = 1; i < ready.length; i += 1) {
        if (compareNodeId(ready[i], ready[bestIdx]) < 0) bestIdx = i;
      }
      const u = ready[bestIdx];
      ready[bestIdx] = ready[ready.length - 1];
      ready.pop();
      emitted[u] = 1;
      if (!nodes[u].virtual) ordered.push(nodes[u]);
      const nexts = adj[u];
      for (let i = 0; i < nexts.length; i += 1) {
        const v = nexts[i];
        indegree[v] -= 1;
        if (indegree[v] === 0) ready.push(v);
      }
    }

    if (ordered.length < realCount) {
      const leftover = [];
      for (let i = 0; i < realCount; i += 1) {
        if (!emitted[i]) leftover.push(i);
      }
      leftover.sort(compareNodeId);
      for (const id of leftover) ordered.push(nodes[id]);
    }

    return ordered.map((node, i) => ({
      seq: i + 1,
      actor: node.msg.actor,
      kind: node.msg.kind,
      body: node.msg.body,
      at: node.msg.at
    }));
  }

  function mergeRoom(local, remote) {
    if (!local) return remote;
    if (!remote) return local;
    const remoteIsNewer = (remote.updatedAt || '') >= (local.updatedAt || '');
    const newer = remoteIsNewer ? remote : local;
    const older = remoteIsNewer ? local : remote;
    const messages = mergeMessages(newer.messages, older.messages);
    const pageMap = new Map();
    for (const p of [...local.boardPages, ...remote.boardPages]) {
      const cur = pageMap.get(p.pageNo);
      if (cur && p.revision === cur.revision && p.body !== cur.body) {
        throw new Error('BOARD_CONFLICT');
      }
      if (!cur || p.revision > cur.revision) pageMap.set(p.pageNo, p);
    }
    const attSeen = new Set();
    const attachments = [];
    for (const a of [...local.attachments, ...remote.attachments]) {
      const ak = a.sha256 + '|' + a.name;
      if (attSeen.has(ak)) continue;
      attSeen.add(ak);
      attachments.push(a);
    }
    let ops = null;
    if (local.ops || remote.ops) {
      if (!local.ops) ops = remote.ops;
      else if (!remote.ops) ops = local.ops;
      else {
        let control = local.ops;
        if (remote.ops.epoch > local.ops.epoch) control = remote.ops;
        else if (remote.ops.epoch === local.ops.epoch) {
          const lt = local.ops.heartbeat ? Date.parse(local.ops.heartbeat.at) : NaN;
          const rt = remote.ops.heartbeat ? Date.parse(remote.ops.heartbeat.at) : NaN;
          if (Number.isFinite(rt) && (!Number.isFinite(lt) || rt > lt)) control = remote.ops;
        }
        ops = {
          enabled: local.ops.enabled || remote.ops.enabled,
          active: control.active,
          epoch: Math.max(local.ops.epoch, remote.ops.epoch),
          completed: [...new Set([...local.ops.completed, ...remote.ops.completed])],
          lastOpId: control.lastOpId,
          heartbeat: control.heartbeat
        };
      }
    }
    return {
      ...newer,
      messages,
      boardPages: [...pageMap.values()].sort((a, b) => a.pageNo - b.pageNo),
      attachments,
      termLog: newer.termLog.length ? newer.termLog : local.termLog,
      ops
    };
  }

  function mergeStates(local, remote) {
    const l = normalizeState(local);
    const r = normalizeState(remote);
    if (!l) return r;
    if (!r) return l;
    const map = new Map();
    for (const room of l.rooms) map.set(room.id, room);
    for (const room of r.rooms) map.set(room.id, mergeRoom(map.get(room.id), room));
    const rooms = [...map.values()];
    const active = rooms.some((x) => x.id === l.activeRoomId && !x.archived)
      ? l.activeRoomId
      : (rooms.find((x) => !x.archived) || rooms[0]).id;
    return { version: 1, activeRoomId: active, rooms };
  }

  function seedState() {
    return normalizeState(root.BOARD_SEED);
  }

  function readState() {
    try {
      const raw = store.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = normalizeState(JSON.parse(raw));
        if (parsed) return parsed;
      }
    } catch (_) {
      /* fall through to seed */
    }
    return seedState();
  }

  function writeState(next) {
    try {
      store.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch (_) {
      return false;
    }
    if (root.BOARD_STORAGE && storageMode() !== 'local') {
      /* localStorage に書けない環境では IndexedDB の transaction 完了まで
         保存成功とみなさない。失敗したら保存失敗として表示する。 */
      root.BOARD_STORAGE.flush().then((okSave) => {
        if (!okSave) {
          reportStorageError('保存できませんでした（保存先: ' + storageMode() + '）。');
        } else {
          clearStorageErrorIfNeeded();
        }
      });
    }
    return true;
  }

  /* --- 画面状態 --- */
  const els = {};
  let state = null;
  let leftTab = 'board';
  let mobileView = 'chat';
  let bridge = null;
  let hasRendered = false;
  let storageErrorActive = false;
  let lastStorageErrorMessage = '';
  let lastSyncStatus = null;
  const boardPageByRoom = new Map();
  const scrollMemory = new Map();
  const pendingScroll = { chat: false, board: false };

  function isDesktop() {
    return typeof root.matchMedia === 'function' && root.matchMedia('(min-width: 960px)').matches;
  }

  function activeRoom() {
    return state.rooms.find((r) => r.id === state.activeRoomId) || state.rooms[0];
  }

  function boardIdx(room) {
    const saved = boardPageByRoom.get(room.id) || 0;
    return Math.max(0, Math.min(saved, Math.max(0, room.boardPages.length - 1)));
  }

  /* --- スクロール位置の保存と復元（可視ペインのみ保存・非表示ペインは可視化時に適用） --- */
  function isScrolledToBottom(el) {
    if (!el) return true;
    return el.scrollHeight - el.clientHeight - el.scrollTop <= 4;
  }

  function isPaneVisible(paneKind) {
    const el = paneKind === 'chat' ? els.timeline : els.pane;
    if (!el) return false;
    if (!isDesktop() && mobileView !== paneKind) return false;
    return el.getClientRects().length > 0;
  }

  function savePaneScroll(paneKind, roomId) {
    const id = roomId || (state ? activeRoom().id : '');
    if (!id) return;
    if (paneKind === 'chat') {
      if (isPaneVisible('chat') && !pendingScroll.chat) {
        scrollMemory.set(id + ':chat', isScrolledToBottom(els.timeline) ? 'bottom' : els.timeline.scrollTop);
      }
    } else if (paneKind === 'board') {
      if (isPaneVisible('board') && !pendingScroll.board) {
        scrollMemory.set(id + ':board:' + leftTab, els.pane.scrollTop);
      }
    }
  }

  function saveVisibleScroll(roomId) {
    savePaneScroll('chat', roomId);
    savePaneScroll('board', roomId);
  }

  function restoreScrollFor(roomId, target) {
    if (!roomId) return;
    if (target === 'chat' || target === 'all') {
      if (isPaneVisible('chat')) {
        const savedChat = scrollMemory.get(roomId + ':chat');
        if (typeof savedChat === 'number') {
          els.timeline.scrollTop = savedChat;
        } else {
          els.timeline.scrollTop = els.timeline.scrollHeight;
        }
        pendingScroll.chat = false;
      } else {
        pendingScroll.chat = true;
      }
    }
    if (target === 'board' || target === 'all') {
      if (isPaneVisible('board')) {
        const savedBoard = scrollMemory.get(roomId + ':board:' + leftTab);
        els.pane.scrollTop = typeof savedBoard === 'number' ? savedBoard : 0;
        pendingScroll.board = false;
      } else {
        pendingScroll.board = true;
      }
    }
  }

  function syncViewportScroll(roomId) {
    if (!hasRendered || !state) return;
    const id = roomId || activeRoom().id;
    if (!id) return;
    for (const kind of ['chat', 'board']) {
      if (isPaneVisible(kind)) {
        if (pendingScroll[kind]) {
          restoreScrollFor(id, kind);
        } else {
          savePaneScroll(kind, id);
        }
      } else {
        pendingScroll[kind] = true;
      }
    }
  }

  function setMobileView(view) {
    if (view !== 'chat' && view !== 'board') return;
    const room = activeRoom();
    if (mobileView !== view) {
      saveVisibleScroll(room.id);
      mobileView = view;
    }
    els.rootEl.dataset.mobileView = mobileView;
    for (const btn of els.modeBtns) {
      const active = btn.dataset.brMode === mobileView;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    restoreScrollFor(room.id, 'all');
  }

  /* --- 同期状態表示（ヘッダー内ピル＋必要時のみのヘッダー下段バー） --- */
  function applySyncView(kind, label, note, opts) {
    const options = opts || {};
    const normalizedKind = kind === 'online' ? 'synced' : kind;
    if (els.sync) {
      els.sync.dataset.state = normalizedKind;
      els.syncLabel.textContent = label || STATUS_LABELS[kind] || kind;
    }
    if (!els.syncBar) return;
    const showEnable = Boolean(options.showEnable);
    const shouldShow = Boolean(note) || showEnable;
    els.syncBar.hidden = !shouldShow;
    els.syncBar.dataset.tone = normalizedKind === 'error' || normalizedKind === 'conflict' ? 'error' : 'warn';
    els.syncNote.textContent = note || '';
    if (els.btnEnable) els.btnEnable.hidden = !showEnable;
  }

  function setSync(kind, label, note, opts) {
    const options = opts || {};
    const normalizedKind = kind === 'online' ? 'synced' : kind;
    if (options.isStorageError === true) {
      storageErrorActive = true;
      applySyncView(normalizedKind, label, note, options);
      return;
    }
    lastSyncStatus = {
      kind: normalizedKind,
      label: label || STATUS_LABELS[kind] || kind,
      note: note || '',
      opts: { showEnable: Boolean(options.showEnable) }
    };
    /* 保存失敗表示は次に writeState が成功するまで同期ステータス更新で上書きしない */
    if (storageErrorActive) return;
    applySyncView(normalizedKind, label, note, options);
  }

  function clearDrawerError() {
    if (els.drawerError) {
      els.drawerError.textContent = '';
      els.drawerError.hidden = true;
    }
  }

  function reportStorageError(message, opts) {
    const options = opts || {};
    storageErrorActive = true;
    lastStorageErrorMessage = message || '';
    setSync('error', '保存失敗', lastStorageErrorMessage, { isStorageError: true });
    if (els.drawerError) {
      if (options.inDrawer) {
        els.drawerError.textContent = lastStorageErrorMessage;
        els.drawerError.hidden = false;
      } else {
        els.drawerError.hidden = true;
      }
    }
  }

  function clearStorageErrorIfNeeded() {
    clearDrawerError();
    if (!storageErrorActive) return;
    storageErrorActive = false;
    lastStorageErrorMessage = '';
    if (lastSyncStatus) {
      applySyncView(lastSyncStatus.kind, lastSyncStatus.label, lastSyncStatus.note, lastSyncStatus.opts);
    } else if (bridge && providerIsD1()) {
      applySyncView('synced', STATUS_LABELS.synced, '');
    } else {
      refreshSyncUi({ revealHint: false });
    }
  }

  /* --- 描画 --- */
  function render(opts) {
    const options = opts || {};
    const room = activeRoom();
    if (!options.skipSaveScroll && hasRendered) {
      saveVisibleScroll(room.id);
    }
    els.roomName.textContent = room.title;
    const chatCount = room.messages.filter((m) => m.kind !== 'system').length;
    els.countChat.textContent = '(' + chatCount + ')';
    els.countBoard.textContent = '(' + room.boardPages.length + ')';

    els.rootEl.dataset.mobileView = mobileView;
    for (const btn of els.modeBtns) {
      const active = btn.dataset.brMode === mobileView;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }

    els.summaryNext.textContent = '次: ' + (room.nextTurn || '—');
    els.summaryLine.textContent = room.summary.conclusion || '—';
    els.summaryDetail.innerHTML =
      '<p><span class="br-sd-label">いま</span>' + esc(room.currentActor || '—') + ' が ' + esc(room.currentAction || '—') + '</p>' +
      '<p><span class="br-sd-label">次</span>' + esc(room.nextTurn || '—') + '</p>' +
      '<p><span class="br-sd-label">結論</span>' + esc(room.summary.conclusion || '—') + '</p>' +
      (room.summary.nextAction ? '<p><span class="br-sd-label">次の一手</span>→ ' + esc(room.summary.nextAction) + '</p>' : '');

    if (options.scrollToBottom === true) {
      scrollMemory.set(room.id + ':chat', 'bottom');
    }
    renderPane(room);
    renderTimeline(room);
    restoreScrollFor(room.id, 'all');
    hasRendered = true;
  }

  function renderPane(room) {
    for (const btn of els.subtabBtns) {
      const active = btn.dataset.brTab === leftTab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    els.paneBoard.hidden = leftTab !== 'board';
    els.paneTerm.hidden = leftTab !== 'term';
    els.paneBrowser.hidden = leftTab !== 'browser';
    els.paneInfo.hidden = leftTab !== 'info';

    if (leftTab === 'board') {
      const pages = room.boardPages;
      if (!pages.length) {
        els.paneBoard.innerHTML =
          '<h2>黒板</h2>' +
          '<p class="br-empty">黒板はまだ空です。会話でまとめた設計や資料がここにページとして並びます。</p>' +
          '<div class="br-board-footer">' +
          '<button type="button" class="br-btn br-btn-small br-btn-compact" data-br-crosslink>会話で書く</button>' +
          '</div>';
        return;
      }
      const idx = boardIdx(room);
      const p = pages[idx];
      const pager = pages.length > 1
        ? '<div class="br-board-pager" role="navigation" aria-label="黒板ページ切り替え">' +
          '<button type="button" class="br-btn-compact" data-br-page="prev" aria-label="前のページ"' +
          (idx === 0 ? ' disabled' : '') + '>←</button>' +
          '<span>' + (idx + 1) + ' / ' + pages.length + ' ページ</span>' +
          '<button type="button" class="br-btn-compact" data-br-page="next" aria-label="次のページ"' +
          (idx === pages.length - 1 ? ' disabled' : '') + '>→</button>' +
          '</div>'
        : '';
      els.paneBoard.innerHTML =
        '<div class="br-board-head"><h2>#' + p.pageNo + ' ' + esc(p.title || '黒板') + '</h2>' + pager + '</div>' +
        '<p class="br-board-meta">版 ' + p.revision + (p.author ? '・' + esc(p.author) : '') + '</p>' +
        '<article class="br-pane-page">' + richHtml(p.body) + '</article>' +
        '<div class="br-board-footer">' +
        '<button type="button" class="br-btn br-btn-small br-btn-compact" data-br-crosslink>このページについて会話で書く</button>' +
        '</div>';
      return;
    }

    if (leftTab === 'term') {
      els.paneTerm.innerHTML = '<h2>ターミナル</h2>' + (room.termLog.length
        ? room.termLog.map((t) =>
            '<div class="br-term-item">' +
            '<div class="br-term-head"><p class="br-term-cmd">$ ' + esc(t.cmd) + '</p>' +
            (t.at ? '<span class="br-term-at">' + esc(formatJst(t.at)) + '</span>' : '') + '</div>' +
            '<pre class="br-term-out">' + esc(t.out) + '</pre></div>'
          ).join('')
        : '<p class="br-empty">まだ共有記録はありません。うみ・Codex がコマンド出力や確認結果を共有するとここに表示されます。</p>');
      return;
    }

    if (leftTab === 'browser') {
      const href = safeUrl(room.browser.url);
      els.paneBrowser.innerHTML = '<h2>ブラウザ</h2>' + (room.browser.url
        ? '<p class="br-browser-url">表示中: ' +
          (href
            ? '<a href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">' + esc(room.browser.url) + '</a>'
            : '<code>' + esc(room.browser.url) + '</code>') +
          '</p>' +
          (room.browser.note ? '<p class="br-browser-note">' + esc(room.browser.note) + '</p>' : '')
        : '<p class="br-empty">まだ共有記録はありません。うみ・Codex が確認用URLやスクリーンショットを共有するとここに表示されます。</p>');
      return;
    }

    if (leftTab === 'info') {
      const memberKeys = Object.keys(ACTORS).filter((k) => k !== 'system');
      els.paneInfo.innerHTML =
        '<h2>部屋情報</h2>' +
        '<h3 class="br-info-section-title">メンバー</h3>' +
        '<ul class="br-info-list">' +
        memberKeys.map((k) =>
          '<li><span class="br-member-dot" style="background:' + ACTOR_COLORS[k] + '" aria-hidden="true"></span>' +
          esc(ACTORS[k]) + '</li>'
        ).join('') +
        '</ul>' +
        '<h3 class="br-info-section-title">共有実物（マニフェスト）</h3>' +
        '<ul class="br-info-list">' +
        (room.attachments.length
          ? room.attachments.map((a) =>
              '<li>' + esc(a.name) + '（' + esc(a.kind) + '）<br>' +
              '<code>sha256:' + esc(a.sha256.slice(0, 16)) + '…</code> ' +
              a.size.toLocaleString() + ' bytes</li>'
            ).join('')
          : '<li>未登録</li>') +
        '</ul>' +
        '<h3 class="br-info-section-title">この部屋の決めごと</h3>' +
        '<p class="br-info-rules">AI の発言は原文のまま置く。実物は文章メモでなくファイルそのものを共有する。デプロイ等の実行は Kaneko のその回の OK が要る。</p>';
    }
  }

  /* --- リッチ描画 (Markdown + LaTeX)。黒板・会話共用 (board-room-render.js) --- */
  function richHtml(text) {
    return (window.BRRender && window.BRRender.render) ? window.BRRender.render(text) : mdToHtml(text);
  }
  function richHtmlChat(text) {
    return (window.BRRender && window.BRRender.render)
      ? window.BRRender.render(text)
      : esc(text).replace(/\n/g, '<br>');
  }
  /* 長文は全文を描画してから折り畳む (構文の途中では切らない)。展開状態は再描画をまたいで保持する */
  const expandedMsgs = new Set();

  function renderTimeline(room) {
    if (!room.messages.length) {
      els.timeline.innerHTML = '<p class="br-empty">まだ発言がありません。下の入力欄から議題や確認したいことを送ってください。</p>';
      return;
    }
    els.timeline.innerHTML = room.messages.map((m, idx) => {
      const name = ACTORS[m.actor] || m.actor;
      const rich = richHtmlChat(m.body);
      let bodyHtml = rich;
      if (m.body && m.body.length > LONG_MSG_LIMIT) {
        const key = room.id + '#' + idx + '#' + (m.at || '');
        const open = expandedMsgs.has(key);
        bodyHtml = '<div class="br-msg-fold' + (open ? ' is-open' : '') + '">' + rich + '</div>' +
          '<button type="button" class="br-msg-toggle" data-br-toggle="' + esc(key) + '">' +
          (open ? '閉じる' : '全文を開く（' + m.body.length.toLocaleString() + ' 文字）') + '</button>';
      }
      return '<div class="br-msg" data-actor="' + esc(m.actor) + '">' +
        '<div class="br-msg-head"><span class="br-msg-name">' + esc(name) + '</span>' +
        '<span>' + esc(formatJst(m.at)) + '</span></div>' +
        '<div class="br-msg-body">' + bodyHtml + '</div></div>';
    }).join('');
  }

  /* --- 部屋ドロワー --- */
  function roomRowHtml(room, isCurrent, activeRoomCount) {
    const last = room.messages.length ? room.messages[room.messages.length - 1] : null;
    const sub = room.nextTurn
      ? '次: ' + room.nextTurn
      : (last ? last.body.replace(/\s+/g, ' ').slice(0, 36) : '');
    const canArchive = room.archived || activeRoomCount > 1;
    const mainBtnAttrs = room.archived
      ? 'class="br-room-item is-archived" disabled title="アーカイブ解除すると開けます"'
      : 'class="br-room-item' + (isCurrent ? ' is-current' : '') + '" data-br-open-room="' + esc(room.id) + '"';
    const badgeHtml = isCurrent
      ? '<span class="br-room-current-badge">表示中</span>'
      : (room.archived ? '<span class="br-room-archived-badge">アーカイブ済</span>' : '');
    return '<div class="br-room-row">' +
      '<button type="button" ' + mainBtnAttrs + '>' +
      '<span class="br-room-item-top">' +
      '<span class="br-room-item-title">' + esc(room.title) + '</span>' +
      badgeHtml +
      '</span>' +
      '<span class="br-room-item-meta">' +
      (room.updatedAt ? esc(formatJst(room.updatedAt)) + ' ・ ' : '') +
      '発言 ' + room.messages.length + '件' +
      (sub ? ' ・ ' + esc(sub) : '') +
      '</span></button>' +
      '<button type="button" class="br-room-more br-btn-compact" data-br-room-more="' + esc(room.id) + '" aria-label="' + esc(room.title) + 'の操作">⋯</button>' +
      '</div>' +
      '<div class="br-room-actions" data-br-room-actions="' + esc(room.id) + '" hidden>' +
      '<button type="button" class="br-btn br-btn-small br-btn-compact" data-br-rename="' + esc(room.id) + '">名前変更</button>' +
      (room.archived
        ? '<button type="button" class="br-btn br-btn-small br-btn-compact" data-br-unarchive="' + esc(room.id) + '">アーカイブ解除</button>'
        : '<button type="button" class="br-btn br-btn-small br-btn-compact" data-br-archive="' + esc(room.id) + '"' +
          (canArchive ? '' : ' disabled title="最後の1部屋はアーカイブできません"') + '>アーカイブ</button>') +
      '</div>';
  }

  function renderDrawer() {
    const active = state.rooms.filter((r) => !r.archived);
    const archived = state.rooms.filter((r) => r.archived);
    els.roomList.innerHTML = active.length
      ? active.map((r) => roomRowHtml(r, r.id === state.activeRoomId, active.length)).join('')
      : '<p class="br-empty">部屋がありません。「＋ 新しい部屋を作る」から作成できます。</p>';
    els.archivedWrap.hidden = archived.length === 0;
    els.archivedCount.textContent = archived.length ? '(' + archived.length + ')' : '';
    els.archivedList.innerHTML = archived.map((r) => roomRowHtml(r, false, active.length)).join('');
  }

  function resetCreateForm() {
    els.createTitle.value = '';
    els.createMemo.value = '';
    const emptyRadio = els.createForm.querySelector('input[name="br-template"][value="empty"]');
    if (emptyRadio) emptyRadio.checked = true;
    const aiBox = els.createForm.querySelector('[data-br-create-ai]');
    if (aiBox) aiBox.checked = true;   /* AI自動参加は作成ごとに既定ONへ戻す */
    els.createSubmit.disabled = true;
  }

  function showDrawerListView() {
    els.drawerHeading.textContent = '部屋を切り替え';
    els.createForm.hidden = true;
    els.drawerMain.hidden = false;
  }

  function showDrawerCreateView() {
    clearDrawerError();
    els.drawerHeading.textContent = '新しい部屋を作る';
    els.drawerMain.hidden = true;
    els.createForm.hidden = false;
    els.createSubmit.disabled = !els.createTitle.value.trim();
    els.createTitle.focus();
  }

  function openRoom(id) {
    const target = state.rooms.find((r) => r.id === id && !r.archived);
    if (!target) return;
    const prevActiveId = state.activeRoomId;
    saveVisibleScroll(prevActiveId);
    state.activeRoomId = id;
    if (!writeState(state)) {
      state.activeRoomId = prevActiveId;
      reportStorageError('保存領域に書き込めなかったため部屋の切り替えを保存できませんでした。', { inDrawer: els.drawer.open });
      return;
    }
    clearStorageErrorIfNeeded();
    if (els.drawer.open) els.drawer.close();
    render({ scrollToBottom: !scrollMemory.has(id + ':chat'), skipSaveScroll: true });
  }

  function createRoom(title, memo, template, aiAuto) {
    const now = new Date().toISOString();
    const id = 'room-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    const boardPages = [];
    const hasMemo = Boolean(memo);
    const hasDiscussion = template === 'discussion';
    if (hasDiscussion) {
      boardPages.push({
        pageNo: 1,
        title: hasMemo ? '3AI議論ひな形' : '議題',
        author: 'kaneko',
        revision: 1,
        body: '# 議題\n\n## 目的\n\n## 前提・共有実物\n\n## 論点\n\n## 決定と未決\n'
      });
    }
    if (hasMemo) {
      boardPages.push({
        pageNo: boardPages.length + 1,
        title: hasDiscussion ? '初期メモ' : '議題',
        body: memo,
        author: 'kaneko',
        revision: 1
      });
    }
    const room = normalizeRoom({
      id,
      title,
      updatedAt: now,
      archived: false,
      status: '',
      currentActor: 'Kaneko',
      currentAction: '議題を開始',
      nextTurn: 'Kaneko',
      summary: { conclusion: '', nextAction: '' },
      boardPages,
      messages: [
        {
          seq: 1,
          actor: 'system',
          kind: 'system',
          body: '「' + title + '」を作成しました。下の入力欄から議論を始められます。',
          at: now
        }
      ],
      attachments: [],
      termLog: [],
      browser: { url: '', note: '' },
      ops: aiAuto
        ? { enabled: true, active: true, epoch: 0, completed: [], lastOpId: '', heartbeat: null }
        : { enabled: false, active: false, epoch: 0, completed: [], lastOpId: '', heartbeat: null }
    });
    const prevActiveRoomId = state.activeRoomId;
    state.rooms.unshift(room);
    state.activeRoomId = room.id;
    if (!writeState(state)) {
      state.rooms.shift();
      state.activeRoomId = prevActiveRoomId;
      return null;
    }
    return room;
  }

  /* --- 同期ブリッジ（dt-sync-app-bridge.js + dt-sync-gateway-client.js） --- */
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
    try {
      return store.getItem(PROVIDER_KEY) === 'd1';
    } catch (_) {
      return false;
    }
  }

  function createBridge() {
    const { gatewayUrl, syncKey } = gatewaySettings();
    if (!root.DTSyncAppBridge || !root.DTSyncGatewayClient || typeof root.DTSyncGatewayClient.createLive !== 'function') {
      return null;
    }
    if (!gatewayUrl || syncKey.length < 32) return null;
    return root.DTSyncAppBridge.create({
      storage: store,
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
      merge: (localValue, remoteValue) => {
        try {
          return mergeStates(localValue, remoteValue);
        } catch (e) {
          if (e && e.message === 'BOARD_CONFLICT') root.__brBoardConflictAt = Date.now();
          throw e;
        }
      },
      preparePayload: (value) => value,
      onStatus: ({ kind, detail }) => {
        if (kind === 'error' && root.__brBoardConflictAt &&
            Date.now() - root.__brBoardConflictAt < 15000) {
          setSync('conflict', '黒板の競合',
            '同じ版で本文が異なるため同期を停止しました。両方の原本は保持されています');
          return;
        }
        const label = STATUS_LABELS[kind] || kind;
        const note = kind === 'error' || kind === 'conflict' ? String(detail || '') : '';
        setSync(kind, label, note);
      },
      onApplied: () => {
        const applied = readState();
        if (applied) {
          const prevRoomId = state ? state.activeRoomId : '';
          saveVisibleScroll(prevRoomId);
          state = applied;
          const nextRoomId = activeRoom().id;
          const switched = Boolean(prevRoomId && prevRoomId !== nextRoomId);
          render({
            scrollToBottom: switched ? !scrollMemory.has(nextRoomId + ':chat') : false,
            skipSaveScroll: true
          });
        }
      }
    });
  }

  function refreshSyncUi(opts) {
    const options = opts || {};
    const { gatewayUrl, syncKey } = gatewaySettings();
    const configured = Boolean(gatewayUrl) && syncKey.length >= 32;
    if (!bridge) {
      const note = options.revealHint && !configured
        ? 'D1同期を使うには Sync Settings で Worker URL と同期キーを保存してください。'
        : '';
      setSync('local', STATUS_LABELS.local, note);
    } else if (!providerIsD1()) {
      setSync(
        'local',
        STATUS_LABELS.local,
        options.revealHint ? 'D1同期はまだ有効化されていません。「D1同期を有効化」を押すと、この端末で有効になります。' : '',
        { showEnable: options.revealHint === true }
      );
    }
  }

  async function runSync(opts) {
    const options = opts || {};
    if (!bridge) bridge = createBridge();
    if (!bridge) {
      const currentlyOpen = els.syncBar && !els.syncBar.hidden;
      refreshSyncUi({ revealHint: options.fromClick ? !currentlyOpen : false });
      return;
    }
    if (!providerIsD1()) {
      if (options.enable) {
        const enabled = bridge.setProvider('d1');
        if (!enabled.ok) {
          lastSyncDiag = { result: '設定の保存失敗（' + (enabled.reason || 'storage_error') + '）', at: new Date() };
          setSync('error', STATUS_LABELS.error, 'D1同期を有効化できませんでした。');
          return;
        }
      } else {
        const currentlyOpen = els.syncBar && !els.syncBar.hidden;
        refreshSyncUi({ revealHint: options.fromClick ? !currentlyOpen : true });
        return;
      }
    }
    setSync('working', STATUS_LABELS.working, '');
    const result = await bridge.queueSync({ delayMs: 0 });
    const diagCounts = state ? state.rooms.length + '室・' + state.rooms.reduce((a, r) => a + r.messages.length, 0) + '件' : '';
    if (result.ok) {
      if (root.BOARD_STORAGE && storageMode() !== 'local') {
        const saved = await root.BOARD_STORAGE.flush();
        if (!saved) {
          lastSyncDiag = { result: '保存失敗（IndexedDB）', at: new Date(), counts: diagCounts };
          reportStorageError('同期しましたが保存を確定できませんでした。');
          render({ scrollToBottom: false });
          return;
        }
      }
      lastSyncDiag = { result: '成功', at: new Date(), counts: diagCounts };
      setSync('synced', STATUS_LABELS.synced, '');
    } else if (result.reason === 'conflict') {
      lastSyncDiag = { result: '競合', at: new Date(), counts: diagCounts };
      setSync('conflict', STATUS_LABELS.conflict, '競合を検出したため、ローカルデータは変更していません。');
    } else if (result.reason === 'local_only') {
      refreshSyncUi({ revealHint: options.fromClick === true });
    } else if (result.reason === 'local_changed') {
      setSync('dirty', STATUS_LABELS.dirty, '同期中のローカル変更を保持しました。もう一度同期を押すと反映されます。');
    } else {
      const reason = result.reason || 'network';
      const diagResult =
        reason === 'storage_error' ? '保存失敗（storage_error）'
        : (reason === 'http_401' || reason === 'http_403') ? '認証拒否（' + reason + '）'
        : reason === 'not_configured' ? '未設定・設定不備（not_configured）'
        : reason === 'local_only' ? '無効（D1未有効）'
        : reason === 'local_changed' ? '再試行が必要（local_changed）'
        : '通信・その他（' + reason + '）';
      lastSyncDiag = { result: diagResult, at: new Date(), counts: diagCounts };
      if (root.__brBoardConflictAt && Date.now() - root.__brBoardConflictAt < 15000) {
        setSync('conflict', '黒板の競合', '同じ版で本文が異なるため同期を停止しました。両方の原本は保持されています');
      } else {
        setSync('error', STATUS_LABELS.error, '同期に失敗しました（' + reason + '）。データはこの端末に残っています。');
      }
    }
    render({ scrollToBottom: false });
  }

  /* --- <dialog> ライトディスミスフォールバック（Safari 等 closedby 非対応環境用） --- */
  function attachLightDismissFallback(dialog) {
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
    dialog.addEventListener('click', (ev) => {
      if (ev.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const inside =
        rect.top <= ev.clientY &&
        ev.clientY <= rect.top + rect.height &&
        rect.left <= ev.clientX &&
        ev.clientX <= rect.left + rect.width;
      if (!inside) dialog.close();
    });
  }

  function renderDiag() {
    const list = document.querySelector('[data-br-diag-list]');
    const buildEl = document.querySelector('[data-br-build]');
    if (buildEl) buildEl.textContent = 'BUILD ' + BUILD;
    if (!list) return;
    const { gatewayUrl, syncKey } = gatewaySettings();
    const info = root.BOARD_STORAGE ? root.BOARD_STORAGE.info() : { mode: 'local', lastErrorName: null };
    const saveDest = info.mode === 'local' ? 'localStorage'
      : info.mode === 'idb' ? 'IndexedDB（localStorage書込不可のため）'
      : 'メモリ（読み取り専用）';
    const rows = [
      ['同期URL', gatewayUrl ? '設定あり' : '未設定'],
      ['同期キー', syncKey && syncKey.length >= 32 ? '設定あり' : '未設定・不備'],
      ['D1同期', providerIsD1() ? '有効' : '無効'],
      ['直近の同期', lastSyncDiag
        ? lastSyncDiag.result + ' / ' + lastSyncDiag.at.toLocaleString('ja-JP') + (lastSyncDiag.counts ? ' / ' + lastSyncDiag.counts : '')
        : '未実施'],
      ['保存先', saveDest],
      ['直近の保存例外', info.lastErrorName || 'なし']
    ];
    list.innerHTML = rows.map(([k, v]) => {
      const dt = document.createElement('dt'); dt.textContent = k;
      const dd = document.createElement('dd'); dd.textContent = v;
      const wrap = document.createElement('div'); wrap.append(dt, dd);
      return wrap.outerHTML;
    }).join('');
  }

  /* --- 初期化 --- */
  function init() {
    const rootEl = document.querySelector('[data-br-root]');
    if (!rootEl) return;

    els.rootEl = rootEl;
    els.roomName = rootEl.querySelector('[data-br-room-name]');
    els.roomTrigger = rootEl.querySelector('[data-br-room-trigger]');
    els.desktopCreate = rootEl.querySelector('[data-br-desktop-create]');
    els.sync = rootEl.querySelector('[data-br-sync]');
    els.syncLabel = rootEl.querySelector('[data-br-sync-label]');
    els.syncBar = rootEl.querySelector('[data-br-sync-bar]');
    els.syncNote = rootEl.querySelector('[data-br-sync-note]');
    els.btnEnable = rootEl.querySelector('[data-br-action="enable"]');
    els.syncBarClose = rootEl.querySelector('[data-br-sync-bar-close]');
    els.modeBtns = [...rootEl.querySelectorAll('[data-br-mode]')];
    els.countChat = rootEl.querySelector('[data-br-count-chat]');
    els.countBoard = rootEl.querySelector('[data-br-count-board]');
    els.summaryNext = rootEl.querySelector('[data-br-summary-next]');
    els.summaryLine = rootEl.querySelector('[data-br-summary-line]');
    els.summaryDetail = rootEl.querySelector('[data-br-summary-detail]');
    els.guide = rootEl.querySelector('[data-br-guide]');
    els.subtabBtns = [...rootEl.querySelectorAll('[data-br-tab]')];
    els.pane = rootEl.querySelector('[data-br-pane]');
    els.paneBoard = rootEl.querySelector('[data-br-pane-board]');
    els.paneTerm = rootEl.querySelector('[data-br-pane-term]');
    els.paneBrowser = rootEl.querySelector('[data-br-pane-browser]');
    els.paneInfo = rootEl.querySelector('[data-br-pane-info]');
    els.timeline = rootEl.querySelector('[data-br-timeline]');
    els.form = rootEl.querySelector('[data-br-form]');
    els.text = rootEl.querySelector('[data-br-text]');
    els.send = rootEl.querySelector('[data-br-send]');
    els.drawer = rootEl.querySelector('[data-br-drawer]');
    els.drawerHeading = rootEl.querySelector('[data-br-drawer-heading]');
    els.drawerError = rootEl.querySelector('[data-br-drawer-error]');
    els.drawerMain = rootEl.querySelector('[data-br-drawer-main]');
    els.roomList = rootEl.querySelector('[data-br-room-list]');
    els.archivedWrap = rootEl.querySelector('[data-br-archived-wrap]');
    els.archivedCount = rootEl.querySelector('[data-br-archived-count]');
    els.archivedList = rootEl.querySelector('[data-br-archived-list]');
    els.createForm = rootEl.querySelector('[data-br-create-form]');
    els.createTitle = rootEl.querySelector('[data-br-create-title]');
    els.createMemo = rootEl.querySelector('[data-br-create-memo]');
    els.createSubmit = rootEl.querySelector('[data-br-create-submit]');
    els.helpDialog = rootEl.querySelector('[data-br-help-dialog]');

    state = readState();
    if (!state) {
      els.roomName.textContent = '黒板ルーム';
      els.timeline.innerHTML = '<p class="br-empty">部屋データを読み込めませんでした。ページを再読み込みしてください。</p>';
      return;
    }
    const initialSaved = writeState(state);

    /* iOS キーボード高さ追従（visualViewport）＋幅変更・回転・スクロール時の位置保存と可視化時復元 */
    if (root.visualViewport) {
      const syncViewportHeight = () => {
        const h = Math.round(root.visualViewport.height);
        if (h > 100) rootEl.style.setProperty('--br-vh', h + 'px');
      };
      root.visualViewport.addEventListener('resize', syncViewportHeight);
      syncViewportHeight();
    }
    const onViewportChange = () => syncViewportScroll();
    root.addEventListener('resize', onViewportChange);
    root.addEventListener('orientationchange', onViewportChange);
    els.timeline.addEventListener('scroll', () => {
      if (hasRendered) savePaneScroll('chat');
    }, { passive: true });
    els.timeline.addEventListener('click', (ev) => {
      const btn = ev.target.closest ? ev.target.closest('[data-br-toggle]') : null;
      if (!btn) return;
      const key = btn.getAttribute('data-br-toggle');
      const fold = btn.previousElementSibling;
      if (expandedMsgs.has(key)) {
        expandedMsgs.delete(key);
        if (fold) fold.classList.remove('is-open');
        btn.textContent = '全文を開く';
      } else {
        expandedMsgs.add(key);
        if (fold) fold.classList.add('is-open');
        btn.textContent = '閉じる';
      }
    });
    els.pane.addEventListener('scroll', () => {
      if (hasRendered) savePaneScroll('board');
    }, { passive: true });
    if (typeof root.matchMedia === 'function') {
      const mqDesktop = root.matchMedia('(min-width: 960px)');
      if (typeof mqDesktop.addEventListener === 'function') {
        mqDesktop.addEventListener('change', onViewportChange);
      } else if (typeof mqDesktop.addListener === 'function') {
        mqDesktop.addListener(onViewportChange);
      }
    }
    if (typeof root.ResizeObserver === 'function') {
      const paneVisibilityObserver = new root.ResizeObserver(onViewportChange);
      paneVisibilityObserver.observe(els.timeline);
      paneVisibilityObserver.observe(els.pane);
    }

    /* 初回ガイド */
    let guideDismissed = false;
    try {
      guideDismissed = root.localStorage.getItem(GUIDE_KEY) === '1';
    } catch (_) {
      /* ignore */
    }
    els.guide.hidden = guideDismissed;
    rootEl.querySelector('[data-br-guide-close]').addEventListener('click', () => {
      els.guide.hidden = true;
      try {
        root.localStorage.setItem(GUIDE_KEY, '1');
      } catch (_) {
        /* ignore */
      }
    });

    /* 主モード切替・資料サブタブ */
    for (const btn of els.modeBtns) {
      btn.addEventListener('click', () => setMobileView(btn.dataset.brMode));
    }
    for (const btn of els.subtabBtns) {
      btn.addEventListener('click', () => {
        const room = activeRoom();
        saveVisibleScroll(room.id);
        leftTab = btn.dataset.brTab;
        renderPane(room);
        restoreScrollFor(room.id, 'board');
      });
    }

    /* 黒板ページャ・クロスリンク（親ペインへのイベント委譲） */
    els.pane.addEventListener('click', (ev) => {
      const pagerBtn = ev.target.closest('[data-br-page]');
      if (pagerBtn && !pagerBtn.disabled) {
        const room = activeRoom();
        const next = boardIdx(room) + (pagerBtn.dataset.brPage === 'next' ? 1 : -1);
        boardPageByRoom.set(room.id, Math.max(0, Math.min(room.boardPages.length - 1, next)));
        renderPane(room);
        els.pane.scrollTop = 0;
        scrollMemory.set(room.id + ':board:' + leftTab, 0);
        return;
      }
      if (ev.target.closest('[data-br-crosslink]')) {
        if (!isDesktop()) setMobileView('chat');
        els.text.focus();
      }
    });

    /* 入力欄 auto-grow（field-sizing 非対応ブラウザ向け JS フォールバック併用）＋送信 */
    const supportsFieldSizing = typeof root.CSS !== 'undefined' &&
      typeof root.CSS.supports === 'function' &&
      root.CSS.supports('field-sizing', 'content');

    const updateComposer = () => {
      if (!supportsFieldSizing) {
        els.text.style.height = 'auto';
        els.text.style.height = Math.min(els.text.scrollHeight, 120) + 'px';
      }
      els.send.disabled = !els.text.value.trim();
    };
    els.text.addEventListener('input', updateComposer);
    els.text.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
        if (ev.isComposing || ev.keyCode === 229) return;
        ev.preventDefault();
        if (els.text.value.trim()) els.form.requestSubmit();
      }
    });
    els.form.addEventListener('submit', (ev) => {
      if (isReadOnlyStorage()) {
        ev.preventDefault();
        reportStorageError('保存先が使えないため読み取り専用です。下書きは保持されています。同期ボタンで再取得できます。');
        return;
      }
      ev.preventDefault();
      const body = els.text.value.trim();
      if (!body) return;
      const room = activeRoom();
      const seq = room.messages.length ? Math.max(...room.messages.map((m) => m.seq)) + 1 : 1;
      const now = new Date().toISOString();
      const prevUpdatedAt = room.updatedAt;
      room.messages.push({ seq, actor: 'kaneko', kind: 'chat', body, at: now });
      room.updatedAt = now;
      if (!writeState(state)) {
        room.messages.pop();
        room.updatedAt = prevUpdatedAt;
        reportStorageError('保存領域に書き込めなかったため投稿を保存できませんでした。入力内容はそのまま残っています。');
        return;
      }
      clearStorageErrorIfNeeded();
      saveVisibleScroll(room.id);
      els.text.value = '';
      if (!supportsFieldSizing) els.text.style.height = '';
      els.send.disabled = true;
      scrollMemory.set(room.id + ':chat', 'bottom');
      render({ scrollToBottom: true, skipSaveScroll: true });
      if (bridge && providerIsD1()) runSync();
    });

    /* 部屋ドロワー（ライトディスミス＋閉じる時リセット） */
    attachLightDismissFallback(els.drawer);
    attachLightDismissFallback(els.helpDialog);

    els.roomTrigger.addEventListener('click', () => {
      clearDrawerError();
      renderDrawer();
      showDrawerListView();
      els.drawer.showModal();
    });
    if (els.desktopCreate) {
      els.desktopCreate.addEventListener('click', () => {
        clearDrawerError();
        renderDrawer();
        els.drawer.showModal();
        showDrawerCreateView();
      });
    }
    rootEl.querySelector('[data-br-drawer-close]').addEventListener('click', () => els.drawer.close());
    els.drawer.addEventListener('close', () => {
      clearDrawerError();
      resetCreateForm();
      showDrawerListView();
    });

    rootEl.querySelector('[data-br-create-open]').addEventListener('click', showDrawerCreateView);
    rootEl.querySelector('[data-br-create-cancel]').addEventListener('click', () => {
      clearDrawerError();
      resetCreateForm();
      showDrawerListView();
    });
    els.createTitle.addEventListener('input', () => {
      els.createSubmit.disabled = !els.createTitle.value.trim();
    });
    els.createForm.addEventListener('submit', (ev) => {
      if (isReadOnlyStorage()) {
        ev.preventDefault();
        reportStorageError('保存先が使えないため読み取り専用です。部屋の作成は保留されています。');
        return;
      }
      ev.preventDefault();
      const title = els.createTitle.value.trim();
      if (!title) return;
      const template = (els.createForm.querySelector('input[name="br-template"]:checked') || {}).value || 'empty';
      const prevRoomId = activeRoom().id;
      saveVisibleScroll(prevRoomId);
      const aiBox = els.createForm.querySelector('[data-br-create-ai]');
      const created = createRoom(title, els.createMemo.value.trim(), template, !aiBox || aiBox.checked);
      if (!created) {
        reportStorageError('保存領域に書き込めなかったため新しい部屋を作成できませんでした。入力内容はそのまま残っています。', { inDrawer: true });
        return;
      }
      clearStorageErrorIfNeeded();
      resetCreateForm();
      els.drawer.close();
      mobileView = 'chat';
      render({ scrollToBottom: true, skipSaveScroll: true });
      if (bridge && providerIsD1()) runSync();
    });

    const saveInlineRename = (roomId, inputEl) => {
      const room = state.rooms.find((r) => r.id === roomId);
      const nextTitle = inputEl ? inputEl.value.trim() : '';
      if (!room || !nextTitle) return;
      const prevTitle = room.title;
      const prevUpdatedAt = room.updatedAt;
      room.title = nextTitle;
      room.updatedAt = new Date().toISOString();
      if (!writeState(state)) {
        room.title = prevTitle;
        room.updatedAt = prevUpdatedAt;
        reportStorageError('保存領域に書き込めなかったため部屋名の変更を保存できませんでした。', { inDrawer: true });
        return;
      }
      clearStorageErrorIfNeeded();
      renderDrawer();
      render({ scrollToBottom: false });
      if (bridge && providerIsD1()) runSync();
    };

    els.drawer.addEventListener('click', (ev) => {
      const openBtn = ev.target.closest('[data-br-open-room]');
      if (openBtn) {
        openRoom(openBtn.dataset.brOpenRoom);
        return;
      }

      const moreBtn = ev.target.closest('[data-br-room-more]');
      if (moreBtn) {
        const box = els.drawer.querySelector('[data-br-room-actions="' + CSS.escape(moreBtn.dataset.brRoomMore) + '"]');
        if (box) box.hidden = !box.hidden;
        return;
      }

      const archiveBtn = ev.target.closest('[data-br-archive]');
      if (archiveBtn && !archiveBtn.disabled) {
        const room = state.rooms.find((r) => r.id === archiveBtn.dataset.brArchive);
        const activeRooms = state.rooms.filter((r) => !r.archived);
        if (!room || activeRooms.length <= 1) return;
        const prevArchived = room.archived;
        const prevUpdatedAt = room.updatedAt;
        const prevActiveRoomId = state.activeRoomId;
        const isArchivingCurrent = room.id === prevActiveRoomId;
        if (isArchivingCurrent) saveVisibleScroll(prevActiveRoomId);
        room.archived = true;
        room.updatedAt = new Date().toISOString();
        if (isArchivingCurrent) {
          const fallback = state.rooms.find((r) => !r.archived);
          if (fallback) state.activeRoomId = fallback.id;
        }
        if (!writeState(state)) {
          room.archived = prevArchived;
          room.updatedAt = prevUpdatedAt;
          state.activeRoomId = prevActiveRoomId;
          reportStorageError('保存領域に書き込めなかったためアーカイブを保存できませんでした。', { inDrawer: true });
          return;
        }
        clearStorageErrorIfNeeded();
        renderDrawer();
        if (isArchivingCurrent) {
          render({
            scrollToBottom: !scrollMemory.has(state.activeRoomId + ':chat'),
            skipSaveScroll: true
          });
        } else {
          render({ scrollToBottom: false });
        }
        if (bridge && providerIsD1()) runSync();
        return;
      }

      const unarchiveBtn = ev.target.closest('[data-br-unarchive]');
      if (unarchiveBtn) {
        const room = state.rooms.find((r) => r.id === unarchiveBtn.dataset.brUnarchive);
        if (!room) return;
        const prevArchived = room.archived;
        const prevUpdatedAt = room.updatedAt;
        room.archived = false;
        room.updatedAt = new Date().toISOString();
        if (!writeState(state)) {
          room.archived = prevArchived;
          room.updatedAt = prevUpdatedAt;
          reportStorageError('保存領域に書き込めなかったためアーカイブ解除を保存できませんでした。', { inDrawer: true });
          return;
        }
        clearStorageErrorIfNeeded();
        renderDrawer();
        if (bridge && providerIsD1()) runSync();
        return;
      }

      const renameBtn = ev.target.closest('[data-br-rename]');
      if (renameBtn) {
        const room = state.rooms.find((r) => r.id === renameBtn.dataset.brRename);
        if (!room) return;
        const box = els.drawer.querySelector('[data-br-room-actions="' + CSS.escape(room.id) + '"]');
        if (!box) return;
        box.innerHTML =
          '<input type="text" class="br-rename-input" data-br-rename-input="' + esc(room.id) + '" value="' + esc(room.title) + '" aria-label="新しい部屋名">' +
          '<button type="button" class="br-btn br-btn-primary br-btn-small br-btn-compact" data-br-rename-save="' + esc(room.id) + '">保存</button>' +
          '<button type="button" class="br-btn br-btn-small br-btn-compact" data-br-rename-cancel>取消</button>';
        const input = box.querySelector('[data-br-rename-input]');
        input.focus();
        input.select();
        return;
      }

      const saveBtn = ev.target.closest('[data-br-rename-save]');
      if (saveBtn) {
        const roomId = saveBtn.dataset.brRenameSave;
        const input = els.drawer.querySelector('[data-br-rename-input="' + CSS.escape(roomId) + '"]');
        saveInlineRename(roomId, input);
        return;
      }

      if (ev.target.closest('[data-br-rename-cancel]')) {
        renderDrawer();
      }
    });

    /* インライン部屋名変更の IME 安全な Enter 保存と Esc キャンセル */
    els.drawer.addEventListener('keydown', (ev) => {
      const input = ev.target.closest('[data-br-rename-input]');
      if (!input) return;
      if (ev.key === 'Enter') {
        if (ev.isComposing || ev.keyCode === 229) return;
        ev.preventDefault();
        saveInlineRename(input.dataset.brRenameInput, input);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        renderDrawer();
      }
    });

    /* ヘルプ・同期 */
    rootEl.querySelector('[data-br-help]').addEventListener('click', () => { renderDiag(); els.helpDialog.showModal(); });
    rootEl.querySelector('[data-br-help-close]').addEventListener('click', () => els.helpDialog.close());
    els.sync.addEventListener('click', () => {
      if (storageErrorActive && els.syncBar && els.syncBar.hidden && lastStorageErrorMessage) {
        applySyncView('error', '保存失敗', lastStorageErrorMessage);
      }
      runSync({ fromClick: true });
    });
    if (els.btnEnable) {
      els.btnEnable.addEventListener('click', () => {
        runSync({ enable: true });
      });
    }
    if (els.syncBarClose) {
      els.syncBarClose.addEventListener('click', () => {
        els.syncBar.hidden = true;
      });
    }

    bridge = createBridge();
    render({ scrollToBottom: true, skipSaveScroll: true });
    if (!initialSaved) {
      reportStorageError('この端末の保存領域に書き込めませんでした。入力や変更はこの画面を閉じると失われる可能性があります。');
    } else {
      refreshSyncUi({ revealHint: false });
    }
    if (bridge && providerIsD1()) runSync();
  }

  function boot() {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  }
  if (root.BOARD_STORAGE && root.BOARD_STORAGE.ready) {
    root.BOARD_STORAGE.ready.then(boot);
  } else {
    boot();
  }
})(typeof window !== 'undefined' ? window : this);
