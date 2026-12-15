/* Opt-in D1 live synchronizer for migrated tools.
 *
 * D1 is used as the live transport only after a tool explicitly opts in.
 * Every record keeps the last successful local/remote baseline. Remote-only
 * changes are pulled, local-only changes are pushed, and when both changed
 * the value with the newer updatedAt wins. Equal timestamps remain
 * reviewable conflicts. For apps on the Stage 4 allowlist
 * (AUTO_RESOLVE_APP_KEYS), conflicts whose timestamps are only partially
 * available, or where one side has disappeared, are also auto-resolved by
 * autoResolveDecision; the losing payload is preserved first (server-side
 * conflict copies when the Worker supports them, otherwise an on-device
 * copy) and every auto-resolution is logged. Diary is never auto-resolved.
 */
(function (root) {
  'use strict';

  const PATHS = [
    [/\/0723\/manga(?:\/|$)/, 'manga'], [/\/0723\/novel(?:\/|$)/, 'novel'],
    [/\/0723\/movie(?:\/|$)/, 'movie'], [/\/0723\/feeding(?:\/|$)/, 'feeding'],
    [/\/project-x\/timetable(?:\/|$)/, 'timetable'], [/\/0723\/umi-hud(?:\/|$)/, 'umi_hud'],
    [/\/0723\/diary(?:\/|$)/, 'diary'],
    [/\/0723\/action_log(?:\/|$)/, 'task_calendar'], [/\/0723\/calendar(?:\/|$)/, 'calendar'],
    [/\/0723\/report-card(?:\/|$)/, 'report_card'], [/\/0723\/score-book(?:\/|$)/, 'score_book'],
    [/\/lab\/deadline(?:_test)?(?:\/|$)/, 'deadline'],
    [/(?:^|\/)tasks(?:\/|$)/, 'tasklist'], [/\/0723\/payment(?:\/|$)/, 'payment'],
    [/\/0723\/vocal-range(?:\/|$)/, 'vocal_range'], [/\/library(?:\/|$)/, 'library'],
    [/\/lab\/attendance(?:\/|$)/, 'attendance'], [/\/0723\/(?:weight_log|weight-log)(?:\/|$)/, 'weight_log'],
    [/\/0723\/shift-clock(?:\/|$)/, 'shift_clock'], [/\/0723\/taskmanage(?:\/|$)/, 'taskmanage'],
    [/\/0723\/math-memo(?:\/|$)/, 'math_memo'], [/\/0723\/ritual-grid(?:\/|$)/, 'ritual_grid'],
    [/\/0723\/oshi(?:\/|$)/, 'oshi'], [/\/0723\/dqm4-synth(?:\/|$)/, 'dqm4_synth'], [/\/lab\/heatmap(?:\/|$)/, 'habit_heatmap'],
    [/(?:^|\/)biome(?:-dashboard)?(?:\/|$)/, 'biome_archive']
  ];
  const LIVE_APP_KEYS = [
    'manga', 'novel', 'movie', 'feeding', 'timetable', 'diary',
    'task_calendar', 'calendar', 'report_card', 'score_book', 'deadline', 'tasklist',
    'payment', 'vocal_range', 'library', 'attendance', 'weight_log',
    'shift_clock', 'taskmanage', 'math_memo', 'ritual_grid', 'oshi',
    'habit_heatmap', 'biome_archive', 'dqm4_synth', 'umi_hud'
  ];
  const STATE_PREFIX = 'dt_d1_sync_state_';
  const CONFLICT_PREFIX = 'dt_d1_sync_conflict_';
  const LOCAL_UPDATED_PREFIX = 'dt_d1_local_updated_';
  const FORCE_PULL_PREFIX = 'dt_d1_force_pull_';
  const RECOVERY_HOLD_PREFIX = 'dt_d1_recovery_hold_';
  const PENDING_PREFIX = 'dt_d1_pending_';
  const LAST_SYNC_PREFIX = 'dt_d1_last_sync_';
  const LAST_SUCCESS_PREFIX = 'dt_d1_last_success_';
  const DEGRADED_PREFIX = 'dt_d1_degraded_';
  const AUTO_RESOLUTIONS_PREFIX = 'dt_d1_auto_resolutions_';
  const CONFLICT_COPIES_PREFIX = 'dt_d1_conflict_copies_';
  // Stage 4 Wave 1: apps whose conflicts may auto-resolve. Diary is excluded
  // permanently; score_book is deferred (its timestamps are payload-derived).
  const AUTO_RESOLVE_APP_KEYS = new Set(['feeding', 'timetable', 'movie', 'novel', 'manga', 'calendar']);
  const RUNTIME_STARTED_KEY = '__dtD1RuntimeStarted';
  // D1 migration history: 2026-10-20. JSONBin remains readable only through
  // explicit recovery tooling; normal tool execution must never contact it.
  const LEGACY_JSONBIN_RETIRED = true;
  const RUNTIME_METADATA_KEY = /^(?:dt_d1_(?:sync_state|sync_conflict|pre_cutover_backup|recovery_backup|recovery_hold|local_updated|force_pull|pending|last_sync|last_success|degraded|runtime_backup|auto_resolutions|conflict_copies|manifest_wm)_|dt_sync_provider_|dt_sync_gateway_(?:url|key)$|dt_sync_device_id$)/i;
  const LIFECYCLE_SYNC_EVENTS = new Set(['pageshow', 'focus', 'visibilitychange']);
  let suppressLocalTracking = false;
  const patchedStorageInstances = new WeakSet();
  const patchedStoragePrototypes = new WeakSet();

  function appKeyFromPath(pathname) {
    return PATHS.find(([pattern]) => pattern.test(String(pathname || '')))?.[1] || null;
  }

  function stableStringify(value) {
    if (value === undefined) return 'null';
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }

  async function sha256(value) {
    if (!root.crypto?.subtle) return stableStringify(value);
    const encoder = root.TextEncoder ? new root.TextEncoder() : new TextEncoder();
    const digest = await root.crypto.subtle.digest('SHA-256', encoder.encode(stableStringify(value)));
    return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function timestampMs(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value !== 'string' || !value.trim()) return null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function normalizedTimestamp(value) {
    const parsed = timestampMs(value);
    if (parsed === null) return null;
    return typeof value === 'string' ? value : new Date(parsed).toISOString();
  }

  function latestWins(local, remote) {
    const localAt = timestampMs(local?.updatedAt);
    const remoteAt = timestampMs(remote?.updatedAt);
    if (localAt === null || remoteAt === null) return null;
    if (localAt > remoteAt) {
      return {
        action: 'push',
        expectedRevision: Number.isInteger(remote?.revision) ? remote.revision : null,
        reason: 'local_newer'
      };
    }
    if (remoteAt > localAt) return { action: 'pull', reason: 'remote_newer' };
    return { action: 'conflict', reason: 'same_timestamp' };
  }

  function classifyRecord({ local, remote, previous }) {
    const localHash = local?.hash ?? null;
    const remoteHash = remote?.hash ?? null;
    if (localHash !== null && remoteHash !== null && localHash === remoteHash) return { action: 'unchanged' };

    if (!previous) {
      if (localHash === null && remoteHash !== null) return { action: 'pull' };
      if (localHash !== null && remoteHash === null) return { action: 'push', expectedRevision: null };
      const latest = latestWins(local, remote);
      if (latest) return latest;
      return { action: 'conflict', reason: 'baseline_missing' };
    }

    if (localHash === null && remoteHash !== null) return { action: 'conflict', reason: 'local_missing' };
    if (localHash !== null && remoteHash === null) return { action: 'conflict', reason: 'remote_missing' };
    if (localHash === null && remoteHash === null) return { action: 'unchanged' };

    const localChanged = localHash !== (previous.localHash ?? null);
    const remoteChanged = remoteHash !== (previous.remoteHash ?? null);
    if (!localChanged && remoteChanged) return { action: 'pull' };
    if (localChanged && !remoteChanged) {
      return {
        action: 'push',
        expectedRevision: Number.isInteger(remote?.revision) ? remote.revision : null
      };
    }
    if (localChanged && remoteChanged) {
      const latest = latestWins(local, remote);
      if (latest) return latest;
      return { action: 'conflict', reason: 'both_changed' };
    }
    return { action: 'conflict', reason: 'baseline_mismatch' };
  }

  // Stage 4: decide whether a conflict that classifyRecord could not settle
  // may be resolved automatically. Pure and descriptor-only (hash/updatedAt)
  // so it can be unit-tested without payloads. Returns null to keep the
  // conflict manual. Rules (STAGE4-DESIGN §3.2):
  // - both_changed / baseline_missing: the side WITH a timestamp wins.
  // - baseline_mismatch: retry latest-wins on the descriptors.
  // - local_missing: with a tracked deletion timestamp, latest-wins against
  //   the remote (a newer deletion pushes a tombstone); without one, the
  //   local copy is treated as lost and the remote is pulled.
  // - remote_missing: re-push the local record (D1 never hard-deletes, so a
  //   missing remote means the server side was rolled back).
  // - same_timestamp, invalid records and calendar merge failures stay
  //   manual. Calendar only auto-resolves the disappearance cases; a failed
  //   field-level merge must not fall back to record-level latest-wins.
  function autoResolveDecision({ appKey, reason, local, remote }) {
    if (appKey === 'diary') return null;
    if (!AUTO_RESOLVE_APP_KEYS.has(appKey)) return null;
    const localTs = timestampMs(local?.updatedAt);
    const remoteTs = timestampMs(remote?.updatedAt);
    switch (reason) {
      case 'both_changed':
      case 'baseline_missing': {
        if (appKey === 'calendar') return null;
        if (localTs !== null && remoteTs === null) return { action: 'push', winner: 'local', note: 'timestamp_side_wins' };
        if (remoteTs !== null && localTs === null) return { action: 'pull', winner: 'remote', note: 'timestamp_side_wins' };
        return null;
      }
      case 'baseline_mismatch': {
        if (appKey === 'calendar') return null;
        if (localTs !== null && remoteTs !== null && localTs !== remoteTs) {
          return localTs > remoteTs
            ? { action: 'push', winner: 'local', note: 'baseline_mismatch_lww' }
            : { action: 'pull', winner: 'remote', note: 'baseline_mismatch_lww' };
        }
        return null;
      }
      case 'local_missing': {
        // local.hash is null here; local.updatedAt, when present, is the
        // tracked deletion time from dt_d1_local_updated_<appKey>.
        if (localTs === null) return { action: 'pull', winner: 'remote', note: 'local_missing_no_trace' };
        if (remoteTs !== null && remoteTs > localTs) return { action: 'pull', winner: 'remote', note: 'remote_newer_than_delete' };
        if (remoteTs !== null && remoteTs < localTs) return { action: 'push_tombstone', winner: 'deleted', note: 'delete_newer_than_remote' };
        return null;
      }
      case 'remote_missing':
        return { action: 'push', winner: 'local', note: 'remote_missing_recreate' };
      default:
        return null;
    }
  }

  function calendarPayloadValue(payload) {
    if (!payload || payload.schema !== 'dt-world-d1-record' || payload.version !== 1
      || payload.kind !== 'localStorage' || payload.key !== 'dt_chrono_grid_v1'
      || payload.entry?.encoding !== 'json' || typeof payload.entry.raw !== 'string') return null;
    try {
      const value = JSON.parse(payload.entry.raw);
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch (_) {
      return null;
    }
  }

  function calendarValueTimestamp(value) {
    return timestampMs(value);
  }

  function mergeCalendarMap(localMap, remoteMap, localTs, remoteTs) {
    const merged = {};
    const mergedTs = {};
    const keys = new Set([...Object.keys(localMap || {}), ...Object.keys(remoteMap || {})]);
    for (const key of keys) {
      const hasLocal = Object.prototype.hasOwnProperty.call(localMap || {}, key);
      const hasRemote = Object.prototype.hasOwnProperty.call(remoteMap || {}, key);
      if (!hasLocal && !hasRemote) continue;
      if (!hasLocal) {
        merged[key] = remoteMap[key];
        if (Object.prototype.hasOwnProperty.call(remoteTs || {}, key)) mergedTs[key] = remoteTs[key];
        continue;
      }
      if (!hasRemote) {
        merged[key] = localMap[key];
        if (Object.prototype.hasOwnProperty.call(localTs || {}, key)) mergedTs[key] = localTs[key];
        continue;
      }

      const localValue = localMap[key];
      const remoteValue = remoteMap[key];
      const localTimestamp = calendarValueTimestamp(localTs?.[key]);
      const remoteTimestamp = calendarValueTimestamp(remoteTs?.[key]);
      if (stableStringify(localValue) === stableStringify(remoteValue)) {
        merged[key] = localValue;
        if (remoteTimestamp !== null && (localTimestamp === null || remoteTimestamp > localTimestamp)) {
          mergedTs[key] = remoteTs[key];
        } else if (localTimestamp !== null) {
          mergedTs[key] = localTs[key];
        } else if (Object.prototype.hasOwnProperty.call(localTs || {}, key)) {
          mergedTs[key] = localTs[key];
        } else if (Object.prototype.hasOwnProperty.call(remoteTs || {}, key)) {
          mergedTs[key] = remoteTs[key];
        }
        continue;
      }
      if (localTimestamp === null || remoteTimestamp === null || localTimestamp === remoteTimestamp) {
        return { ok: false, reason: 'calendar_field_conflict' };
      }
      if (localTimestamp > remoteTimestamp) {
        merged[key] = localValue;
        if (Object.prototype.hasOwnProperty.call(localTs || {}, key)) mergedTs[key] = localTs[key];
      } else {
        merged[key] = remoteValue;
        if (Object.prototype.hasOwnProperty.call(remoteTs || {}, key)) mergedTs[key] = remoteTs[key];
      }
    }
    return { ok: true, values: merged, timestamps: mergedTs };
  }

  function eventTimestamp(event) {
    return Math.max(
      calendarValueTimestamp(event?.updatedAt) ?? -Infinity,
      calendarValueTimestamp(event?.addedAt) ?? -Infinity
    );
  }

  function mergeCalendarEvents(localEvents, remoteEvents) {
    const merged = {};
    const dates = new Set([...Object.keys(localEvents || {}), ...Object.keys(remoteEvents || {})]);
    for (const date of dates) {
      const localList = Array.isArray(localEvents?.[date]) ? localEvents[date] : [];
      const remoteList = Array.isArray(remoteEvents?.[date]) ? remoteEvents[date] : [];
      const byId = new Map();
      const withoutId = [];
      for (const event of [...localList, ...remoteList]) {
        if (!event || typeof event !== 'object') continue;
        if (!event.id) {
          if (!withoutId.some(existing => stableStringify(existing) === stableStringify(event))) withoutId.push(event);
          continue;
        }
        const existing = byId.get(event.id);
        if (!existing) {
          byId.set(event.id, event);
          continue;
        }
        if (stableStringify(existing) === stableStringify(event)) continue;
        const existingAt = eventTimestamp(existing);
        const eventAt = eventTimestamp(event);
        if (existingAt === -Infinity || eventAt === -Infinity || existingAt === eventAt) {
          return { ok: false, reason: 'calendar_event_conflict' };
        }
        if (eventAt > existingAt) byId.set(event.id, event);
      }
      const events = [...byId.values(), ...withoutId];
      if (events.length) merged[date] = events;
    }
    return { ok: true, values: merged };
  }

  function mergeCalendarPayloads(localPayload, remotePayload) {
    const local = calendarPayloadValue(localPayload);
    const remote = calendarPayloadValue(remotePayload);
    if (!local || !remote) return { ok: false, reason: 'invalid_calendar_payload' };

    const attendance = mergeCalendarMap(
      local.attendance || {}, remote.attendance || {},
      local.attendance_ts || {}, remote.attendance_ts || {}
    );
    if (!attendance.ok) return attendance;
    const events = mergeCalendarEvents(local.events || {}, remote.events || {});
    if (!events.ok) return events;

    const merged = { ...remote, ...local,
      attendance: attendance.values,
      attendance_ts: attendance.timestamps,
      events: events.values
    };
    return {
      ok: true,
      payload: {
        ...localPayload,
        entry: { ...localPayload.entry, raw: JSON.stringify(merged) }
      }
    };
  }

  function explicitResolutionDecision({ local, remote, previous }) {
    const resolutionAt = timestampMs(remote?.resolutionAt);
    const previousRevision = previous?.remoteRevision;
    if (resolutionAt === null || !Number.isInteger(remote?.revision) || !Number.isInteger(previousRevision)) return null;
    if (remote.revision <= previousRevision) return null;
    const localAt = timestampMs(local?.updatedAt);
    if (localAt !== null && localAt > resolutionAt) return null;
    return { action: 'pull', reason: 'explicit_resolution' };
  }

  function readSyncState(storage, appKey) {
    try {
      const parsed = JSON.parse(storage.getItem(`${STATE_PREFIX}${appKey}`) || '');
      if (parsed?.version === 1 && parsed.records && typeof parsed.records === 'object') return parsed;
    } catch (_) { /* invalid metadata is treated as no baseline */ }
    return { version: 1, appKey, records: {} };
  }

  function writeSyncState(storage, appKey, records) {
    try {
      storage.setItem(`${STATE_PREFIX}${appKey}`, JSON.stringify({
        schema: 'dt-world-d1-sync-state', version: 1, appKey, records,
        updatedAt: new Date().toISOString()
      }));
    } catch (_) { /* sync remains safe if metadata storage is unavailable */ }
  }

  function readStoredLocalUpdatedAt(storage, appKey, recordKey) {
    if (appKey === 'score_book') return null; // Each score carries its own timestamp in the snapshot.
    try {
      const parsed = JSON.parse(storage.getItem(`${LOCAL_UPDATED_PREFIX}${appKey}`) || '');
      const stored = normalizedTimestamp(parsed?.[recordKey]);
      if (stored) return stored;
    } catch (_) { /* fall through to a timestamp embedded in the payload */ }
    return null;
  }

  function readLocalUpdatedAt(storage, appKey, recordKey, payload) {
    const stored = readStoredLocalUpdatedAt(storage, appKey, recordKey);
    if (stored) return stored;
    if (payload?.kind === 'localStorage' && payload.entry?.encoding === 'json' && typeof payload.entry.raw === 'string') {
      try {
        const value = JSON.parse(payload.entry.raw);
        const timestamps = [];
        const visit = (current, seen = new Set()) => {
          if (!current || typeof current !== 'object' || seen.has(current)) return;
          seen.add(current);
          for (const [key, value] of Object.entries(current)) {
            if (/^(?:updatedAt|updated_at|modifiedAt|modified_at)$/i.test(key)) {
              const timestamp = normalizedTimestamp(value);
              if (timestamp) timestamps.push(timestamp);
            } else {
              visit(value, seen);
            }
          }
        };
        visit(value);
        timestamps.sort((left, right) => timestampMs(right) - timestampMs(left));
        return timestamps[0] || null;
      } catch (_) { /* invalid payload is handled by the normal hash path */ }
    }
    if (payload?.kind === 'indexedDB') {
      const timestamps = [];
      const visit = (current, seen = new Set()) => {
        if (!current || typeof current !== 'object' || seen.has(current)) return;
        seen.add(current);
        for (const [key, value] of Object.entries(current)) {
          if (/^(?:updatedAt|updated_at|modifiedAt|modified_at)$/i.test(key)) {
            const timestamp = normalizedTimestamp(value);
            if (timestamp) timestamps.push(timestamp);
          } else {
            visit(value, seen);
          }
        }
      };
      visit(payload.entry?.value);
      timestamps.sort((left, right) => timestampMs(right) - timestampMs(left));
      return timestamps[0] || null;
    }
    return null;
  }

  function writeLocalUpdatedAt(storage, appKey, recordKey, updatedAt) {
    if (appKey === 'score_book') return;
    const timestamp = normalizedTimestamp(updatedAt);
    if (!timestamp) return;
    const key = `${LOCAL_UPDATED_PREFIX}${appKey}`;
    let parsed = {};
    try {
      const current = JSON.parse(storage.getItem(key) || '{}');
      if (current && typeof current === 'object' && !Array.isArray(current)) parsed = current;
    } catch (_) { /* replace malformed metadata with the new timestamp */ }
    parsed[recordKey] = timestamp;
    try { storage.setItem(key, JSON.stringify(parsed)); } catch (_) {}
  }

  function indexedDBStoreIdentity(store) {
    const databaseName = String(store?.transaction?.db?.name || '');
    const storeName = String(store?.name || '');
    if (!databaseName || !storeName) return null;
    const appKey = root.DTSyncCutover?.classifyDatabase?.(databaseName) || null;
    if (!appKey) return null;
    return {
      appKey,
      prefix: `indexedDB:${databaseName}/${storeName}/`
    };
  }

  function indexedDBKeyFromValue(store, value) {
    const keyPath = store?.keyPath;
    if (typeof keyPath === 'string' && keyPath) {
      return keyPath.split('.').reduce((current, part) => current == null ? undefined : current[part], value);
    }
    if (Array.isArray(keyPath)) {
      return keyPath.map(path => String(path).split('.').reduce((current, part) => current == null ? undefined : current[part], value));
    }
    return undefined;
  }

  function trackIndexedDBMutation(storage, store, method, args, request) {
    if (suppressLocalTracking || !storage) return;
    const identity = indexedDBStoreIdentity(store);
    if (!identity || storage.getItem(`dt_sync_provider_${identity.appKey}`) !== 'd1') return;
    const updatedAt = new Date().toISOString();

    // clear() has no key in its request. Mark every previously synchronized
    // record in this store with the same deletion timestamp so the next run
    // emits tombstones instead of treating the records as unexplained loss.
    if (method === 'clear') {
      const state = readSyncState(storage, identity.appKey);
      for (const recordKey of Object.keys(state.records || {})) {
        if (recordKey.startsWith(identity.prefix)) writeLocalUpdatedAt(storage, identity.appKey, recordKey, updatedAt);
      }
      return;
    }

    let key = method === 'delete' ? args[0] : request?.result;
    if (key === undefined && method !== 'delete') key = args.length > 1 ? args[1] : indexedDBKeyFromValue(store, args[0]);
    if (key === undefined) return;
    const serialized = root.DTSyncCutover?.serialize?.(key);
    if (serialized && typeof serialized.then === 'function') {
      serialized.then(value => writeLocalUpdatedAt(storage, identity.appKey, `${identity.prefix}${stableStringify(value)}`, updatedAt)).catch(() => {});
      return;
    }
    writeLocalUpdatedAt(storage, identity.appKey, `${identity.prefix}${stableStringify(serialized === undefined ? key : serialized)}`, updatedAt);
  }

  function generateDeviceId() {
    try {
      if (typeof root.crypto?.randomUUID === 'function') {
        const id = root.crypto.randomUUID();
        if (/^[A-Za-z0-9_-]{16,128}$/.test(id)) return id;
      }
    } catch (_) { /* fall through to the Web Crypto byte fallback */ }
    try {
      if (typeof root.crypto?.getRandomValues === 'function') {
        const bytes = new Uint8Array(16);
        root.crypto.getRandomValues(bytes);
        const id = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
        if (/^[A-Za-z0-9_-]{16,128}$/.test(id)) return id;
      }
    } catch (_) { /* fall through to the non-cryptographic last resort */ }
    return `device-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
  }

  function ensureDeviceId(storage) {
    const existing = storage?.getItem?.('dt_sync_device_id') || '';
    if (existing !== 'browser' && /^[A-Za-z0-9_-]{16,128}$/.test(existing)) return existing;
    const generated = generateDeviceId();
    try { storage.setItem('dt_sync_device_id', generated); } catch (_) { /* keep the in-memory ID for this request */ }
    return generated;
  }

  function trackLocalStorageMutation(storage, key, updatedAt, originalSetItem) {
    if (suppressLocalTracking || !storage || RUNTIME_METADATA_KEY.test(String(key || ''))) return;
    const appKey = root.DTSyncCutover?.classifyLocalKey?.(key);
    if (!appKey || appKey === 'score_book' || storage.getItem(`dt_sync_provider_${appKey}`) !== 'd1') return;
    const metadataKey = `${LOCAL_UPDATED_PREFIX}${appKey}`;
    let parsed = {};
    try {
      const current = JSON.parse(storage.getItem(metadataKey) || '{}');
      if (current && typeof current === 'object' && !Array.isArray(current)) parsed = current;
    } catch (_) {}
    parsed[`localStorage:${key}`] = normalizedTimestamp(updatedAt) || new Date().toISOString();
    try { originalSetItem.call(storage, metadataKey, JSON.stringify(parsed)); } catch (_) {}
  }

  function writeConflictState(storage, appKey, conflicts) {
    const key = `${CONFLICT_PREFIX}${appKey}`;
    if (!conflicts.length) {
      try { storage.removeItem(key); } catch (_) {}
      return;
    }
    try {
      storage.setItem(key, JSON.stringify({
        schema: 'dt-world-d1-conflict-state', version: 1, appKey,
        conflicts, updatedAt: new Date().toISOString()
      }));
    } catch (_) { /* local and D1 payloads are still left untouched */ }
  }

  // Stage 4: log of automatic resolutions (ring buffer, newest last).
  function appendAutoResolution(storage, appKey, entry) {
    if (appKey === 'diary' || !entry?.recordKey) return;
    const key = `${AUTO_RESOLUTIONS_PREFIX}${appKey}`;
    try {
      let entries = [];
      try {
        const parsed = JSON.parse(storage.getItem(key) || 'null');
        if (parsed?.version === 1 && Array.isArray(parsed.entries)) entries = parsed.entries;
      } catch (_) { /* a missing or invalid log starts fresh */ }
      entries.push(entry);
      if (entries.length > 50) entries = entries.slice(-50);
      storage.setItem(key, JSON.stringify({
        schema: 'dt-world-d1-auto-resolutions', version: 1, appKey, entries,
        updatedAt: new Date().toISOString()
      }));
    } catch (_) { /* the log is diagnostic; the resolution itself stands */ }
  }

  function readAutoResolutions(storage, appKey) {
    try {
      const parsed = JSON.parse(storage.getItem(`${AUTO_RESOLUTIONS_PREFIX}${appKey}`) || '');
      if (parsed?.version === 1 && Array.isArray(parsed.entries)) return parsed.entries;
    } catch (_) { /* invalid log is treated as empty */ }
    return [];
  }

  // Stage 4: on-device copies of payloads that lost an auto-resolution
  // (fallback when the Worker's conflict-copies endpoint is unavailable).
  function appendConflictCopy(storage, appKey, copy) {
    if (appKey === 'diary' || !copy?.recordKey || !copy.payload) return false;
    const key = `${CONFLICT_COPIES_PREFIX}${appKey}`;
    try {
      let copies = [];
      try {
        const parsed = JSON.parse(storage.getItem(key) || 'null');
        if (parsed?.version === 1 && Array.isArray(parsed.copies)) copies = parsed.copies;
      } catch (_) { /* missing or invalid copies start fresh */ }
      copies.push(copy);
      if (copies.length > 20) copies = copies.slice(-20);
      storage.setItem(key, JSON.stringify({
        schema: 'dt-world-d1-conflict-copies', version: 1, appKey, copies,
        updatedAt: new Date().toISOString()
      }));
      return true;
    } catch (_) { return false; }
  }

  function readConflictCopies(storage, appKey) {
    try {
      const parsed = JSON.parse(storage.getItem(`${CONFLICT_COPIES_PREFIX}${appKey}`) || '');
      if (parsed?.version === 1 && Array.isArray(parsed.copies)) return parsed.copies;
    } catch (_) { /* invalid copies are treated as empty */ }
    return [];
  }

  // Preserve the payload an auto-resolution is about to discard. Server-side
  // first (Worker conflict-copies); on any failure, keep an on-device copy.
  // Never throws and never blocks the resolution itself.
  async function preserveLoserCopy({ client, storage, appKey, deviceId, copy }) {
    if (appKey === 'diary' || !copy?.payload) return 'none';
    if (client && typeof client.addConflictCopies === 'function') {
      try {
        const result = await client.addConflictCopies(appKey, [copy], { deviceId });
        if (result?.ok) return 'server';
      } catch (_) { /* fall through to the on-device copy */ }
    }
    return appendConflictCopy(storage, appKey, copy) ? 'device' : 'none';
  }

  function readForcePullState(storage, appKey) {
    try {
      const parsed = JSON.parse(storage.getItem(`${FORCE_PULL_PREFIX}${appKey}`) || '');
      if (parsed?.version === 1 && parsed.records && typeof parsed.records === 'object') return parsed;
    } catch (_) { /* invalid metadata is treated as no forced pull */ }
    return { version: 1, appKey, records: {} };
  }

  function writeForcePullState(storage, appKey, records) {
    const key = `${FORCE_PULL_PREFIX}${appKey}`;
    const validRecords = Object.fromEntries(Object.entries(records || {}).filter(([, revision]) => Number.isInteger(revision)));
    try {
      if (!Object.keys(validRecords).length) {
        storage.removeItem(key);
        return;
      }
      storage.setItem(key, JSON.stringify({
        schema: 'dt-world-d1-force-pull', version: 1, appKey, records: validRecords,
        updatedAt: new Date().toISOString()
      }));
    } catch (_) { /* a forced pull is retried on the next run */ }
  }

  function readPendingChanges(storage, appKey) {
    try {
      const parsed = JSON.parse(storage.getItem(`${PENDING_PREFIX}${appKey}`) || '');
      if (parsed?.version === 1 && Array.isArray(parsed.changes)) return parsed;
    } catch (_) { /* invalid pending data is ignored; local data remains authoritative */ }
    return { version: 1, appKey, changes: [] };
  }

  function writePendingChanges(storage, appKey, changes) {
    const valid = (changes || []).filter(change => change && typeof change.recordKey === 'string' && change.payload);
    const key = `${PENDING_PREFIX}${appKey}`;
    try {
      if (!valid.length) {
        storage.removeItem(key);
        return;
      }
      storage.setItem(key, JSON.stringify({
        schema: 'dt-world-d1-pending-changes', version: 1, appKey,
        changes: valid, updatedAt: new Date().toISOString()
      }));
    } catch (_) { /* the sync result remains an error; never discard local data */ }
  }

  function clearPendingChanges(storage, appKey, acceptedRecordKeys = []) {
    const pending = readPendingChanges(storage, appKey);
    if (!pending.changes.length) return;
    const accepted = new Set(acceptedRecordKeys);
    writePendingChanges(storage, appKey, pending.changes.filter(change => !accepted.has(change.recordKey)));
  }

  /* Fallback (受け皿) degraded-state bookkeeping.
   *
   * Invariants (fallback-design-final §4.1 / §5.5):
   * - A failed snapshot never touches local data and never advances the
   *   baseline (writeSyncState is only reached after a successful read).
   * - A failed push parks the changes in the pending list; because the
   *   baseline was not advanced, the next sync re-derives and re-sends
   *   them. Pending entries are removed only for server-accepted keys.
   * The records below only *observe* failures/successes so the UI can
   * report the state honestly; they never gate local editing. */
  const QUOTA_DEFAULT_SUPPRESS_MS = 15 * 60 * 1000;

  function failureInfo(result) {
    const kind = typeof result?.errorKind === 'string' && result.errorKind
      ? result.errorKind
      : result?.reason === 'timeout' ? 'timeout'
        : result?.reason === 'network' ? 'network'
          : Number.isInteger(result?.statusCode) && result.statusCode >= 500 ? 'server_error'
            : Number.isInteger(result?.statusCode) && (result.statusCode === 401 || result.statusCode === 403) ? 'auth'
              : typeof result?.reason === 'string' && result.reason ? result.reason : 'unknown';
    return {
      kind,
      reason: typeof result?.reason === 'string' ? result.reason : null,
      errorCode: typeof result?.errorCode === 'string' ? result.errorCode : null,
      statusCode: Number.isInteger(result?.statusCode) ? result.statusCode : null,
      retryAfter: typeof result?.retryAfter === 'string' ? result.retryAfter : null
    };
  }

  function readDegradedState(storage, appKey) {
    try {
      const parsed = JSON.parse(storage.getItem(`${DEGRADED_PREFIX}${appKey}`) || '');
      if (parsed?.version === 1 && typeof parsed.kind === 'string') return parsed;
    } catch (_) { /* invalid degraded record is treated as no degradation */ }
    return null;
  }

  function writeDegradedState(storage, appKey, info, axis) {
    // Do not let a later non-quota failure erase an active quota suppression
    // (review r1): the degraded record is a single slot, so overwriting it
    // with e.g. a server_error would lift the suppression early and resume
    // spending reads against an exhausted quota. The quota observation stays
    // authoritative until its window passes or a sync succeeds.
    if (info.kind !== 'quota') {
      const existing = readDegradedState(storage, appKey);
      if (existing && existing.kind === 'quota' && existing.suppressUntil
        && Date.parse(existing.suppressUntil) > Date.now()) return;
    }
    const at = new Date();
    let suppressUntil = null;
    if (info.kind === 'quota') {
      const retryAt = info.retryAfter ? Date.parse(info.retryAfter) : NaN;
      suppressUntil = new Date(Number.isNaN(retryAt) ? at.getTime() + QUOTA_DEFAULT_SUPPRESS_MS : retryAt).toISOString();
    }
    try {
      storage.setItem(`${DEGRADED_PREFIX}${appKey}`, JSON.stringify({
        version: 1, appKey, at: at.toISOString(), axis: axis || 'read',
        kind: info.kind, reason: info.reason, errorCode: info.errorCode,
        statusCode: info.statusCode, retryAfter: info.retryAfter, suppressUntil
      }));
    } catch (_) { /* observation only; sync behaviour is unaffected */ }
  }

  function clearDegradedState(storage, appKey) {
    try { storage.removeItem(`${DEGRADED_PREFIX}${appKey}`); } catch (_) { /* ignore */ }
  }

  function quotaSuppressed(storage, appKey, now = Date.now()) {
    const degraded = readDegradedState(storage, appKey);
    if (!degraded || degraded.kind !== 'quota' || !degraded.suppressUntil) return null;
    const until = Date.parse(degraded.suppressUntil);
    if (Number.isNaN(until) || until <= now) return null;
    return degraded;
  }

  function readLastSuccess(storage, appKey) {
    try {
      const parsed = JSON.parse(storage.getItem(`${LAST_SUCCESS_PREFIX}${appKey}`) || '');
      if (parsed?.version === 1 && typeof parsed.at === 'string') return parsed;
    } catch (_) { /* no success recorded yet */ }
    return null;
  }

  function writeLastSuccess(storage, appKey, result) {
    try {
      storage.setItem(`${LAST_SUCCESS_PREFIX}${appKey}`, JSON.stringify({
        version: 1, appKey, at: new Date().toISOString(),
        status: typeof result?.status === 'string' ? result.status : 'synced'
      }));
    } catch (_) { /* diagnostic only */ }
  }

  function connectionSettings(appKey, storage) {
    const provider = storage.getItem(`dt_sync_provider_${appKey}`);
    const baseUrl = storage.getItem('dt_sync_gateway_url') || '';
    const syncKey = storage.getItem('dt_sync_gateway_key') || '';
    // This D1-native tool starts syncing when opened with a configured gateway.
    // General pages still limit all-tool runs to explicitly enabled tools.
    const allowed = provider === 'd1' || ((appKey === 'score_book' || appKey === 'umi_hud') && provider === null
      && appKeyFromPath(root.location?.pathname) === appKey);
    if (!allowed || !/^https:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(baseUrl) || syncKey.length < 32) return null;
    return { baseUrl, syncKey };
  }

  function config(appKey, storage) {
    const settings = connectionSettings(appKey, storage);
    return settings && { ...settings, deviceId: ensureDeviceId(storage) };
  }

  function enabledAppKeys(storage = root.localStorage) {
    if (!storage) return [];
    return LIVE_APP_KEYS.filter(appKey => connectionSettings(appKey, storage));
  }

  // Normal tool pages run only their own app. Sync Settings is the explicit
  // all-tools entry point and invokes the same runtime without an app key.
  function automaticAppKeys(appKey, storage = root.localStorage) {
    if (!appKey) return [];
    return connectionSettings(appKey, storage) ? [appKey] : [];
  }

  function isRecoveryHeld(storage, appKey) {
    return Boolean(appKey && storage?.getItem(`${RECOVERY_HOLD_PREFIX}${appKey}`));
  }

  function localEntries(storage, appKey) {
    if (appKey === 'score_book') return root.DTSyncCutover.collectScoreBookEntries(storage);
    if (root.DTSyncCutover?.collectLocalStorageEntries) return root.DTSyncCutover.collectLocalStorageEntries(storage, appKey);
    return [];
  }

  function wrapperForLocal(entry) {
    return {
      schema: 'dt-world-d1-record', version: 1, kind: 'localStorage',
      key: entry.recordKey.slice('localStorage:'.length), entry: entry.entry
    };
  }

  function wrapperForIndexedDB(entry) {
    return {
      schema: 'dt-world-d1-record', version: 1, kind: 'indexedDB',
      database: entry.database, store: entry.store, entry: entry.entry
    };
  }

  function tombstonePayload(recordKey) {
    if (recordKey.startsWith('localStorage:')) {
      return {
        schema: 'dt-world-d1-tombstone', version: 1, kind: 'localStorage',
        key: recordKey.slice('localStorage:'.length)
      };
    }
    if (!recordKey.startsWith('indexedDB:')) return null;
    const value = recordKey.slice('indexedDB:'.length);
    const firstSlash = value.indexOf('/');
    const secondSlash = value.indexOf('/', firstSlash + 1);
    if (firstSlash <= 0 || secondSlash <= firstSlash + 1) return null;
    let key;
    try { key = JSON.parse(value.slice(secondSlash + 1)); } catch (_) { return null; }
    return {
      schema: 'dt-world-d1-tombstone', version: 1, kind: 'indexedDB',
      database: { name: value.slice(0, firstSlash) },
      store: { name: value.slice(firstSlash + 1, secondSlash) },
      key
    };
  }

  function preCutoverPayload(storage, appKey, recordKey) {
    try {
      const backup = JSON.parse(storage.getItem(`dt_d1_pre_cutover_backup_${appKey}`) || '');
      if (backup?.schema !== 'dt-world-d1-pre-cutover-backup' || backup.version !== 1) return null;
      if (recordKey.startsWith('localStorage:')) {
        const key = recordKey.slice('localStorage:'.length);
        const saved = (backup.local || []).find(item => item?.key === key && item.exists && typeof item.raw === 'string');
        if (!saved) return null;
        let encoding = 'text';
        try { JSON.parse(saved.raw); encoding = 'json'; } catch (_) {}
        return wrapperForLocal({ recordKey, entry: { encoding, raw: saved.raw } });
      }
      if (!recordKey.startsWith('indexedDB:')) return null;
      for (const saved of backup.indexed || []) {
        if (!saved?.exists || !saved.database?.name || !saved.store?.name || !saved.dump?.records) continue;
        const prefix = `indexedDB:${saved.database.name}/${saved.store.name}/`;
        const record = saved.dump.records.find(item => `${prefix}${stableStringify(item.key)}` === recordKey);
        if (record) {
          return wrapperForIndexedDB({
            database: saved.database,
            store: { name: saved.store.name, keyPath: saved.dump.keyPath ?? null },
            entry: record
          });
        }
      }
    } catch (_) { /* invalid or unavailable backup is not a baseline */ }
    return null;
  }

  function preCutoverRecordWasAbsent(storage, appKey, recordKey) {
    try {
      const backup = JSON.parse(storage.getItem(`dt_d1_pre_cutover_backup_${appKey}`) || '');
      if (backup?.schema !== 'dt-world-d1-pre-cutover-backup' || backup.version !== 1) return false;
      if (recordKey.startsWith('localStorage:')) {
        const key = recordKey.slice('localStorage:'.length);
        const saved = (backup.local || []).find(item => item?.key === key);
        return Boolean(saved && saved.exists === false);
      }
      if (!recordKey.startsWith('indexedDB:')) return false;
      for (const saved of backup.indexed || []) {
        if (saved?.exists !== false || !saved.database?.name || !saved.store?.name) continue;
        const prefix = `indexedDB:${saved.database.name}/${saved.store.name}/`;
        if (recordKey.startsWith(prefix)) return true;
      }
    } catch (_) { /* invalid or unavailable backup is not a cutover marker */ }
    return false;
  }

  function candidateEntryForRemote(record) {
    const payload = record?.payload;
    if (!record || typeof record.recordKey !== 'string' || !payload || typeof payload !== 'object') return null;
    const deleted = Boolean(record.deletedAt);
    if (payload.schema === 'dt-world-d1-tombstone' && payload.version === 1) {
      if (payload.kind === 'localStorage' && typeof payload.key === 'string') {
        return { recordKey: record.recordKey, kind: 'localStorage', deletedAt: record.deletedAt, entry: { encoding: 'text', raw: '' } };
      }
      if (payload.kind === 'indexedDB' && payload.database?.name && payload.store?.name
        && Object.prototype.hasOwnProperty.call(payload, 'key')) {
        return {
          recordKey: record.recordKey, kind: 'indexedDB', deletedAt: record.deletedAt,
          database: payload.database, store: payload.store,
          entry: { key: payload.key, value: null }
        };
      }
      return null;
    }
    if (payload.schema !== 'dt-world-d1-record' || payload.version !== 1) return null;
    if (payload.kind === 'localStorage' && typeof payload.key === 'string' && payload.entry && ['json', 'text'].includes(payload.entry.encoding) && typeof payload.entry.raw === 'string') {
      return { recordKey: record.recordKey, kind: 'localStorage', deletedAt: deleted ? record.deletedAt : null, entry: { encoding: payload.entry.encoding, raw: payload.entry.raw } };
    }
    if (payload.kind === 'indexedDB' && payload.database?.name && payload.store?.name && payload.entry && Object.prototype.hasOwnProperty.call(payload.entry, 'key')) {
      return {
        recordKey: record.recordKey, kind: 'indexedDB', deletedAt: deleted ? record.deletedAt : null,
        database: payload.database, store: payload.store,
        entry: { key: payload.entry.key, value: payload.entry.value }
      };
    }
    return null;
  }

  async function collectCurrent(storage, appKey) {
    const current = new Map(localEntries(storage, appKey).map(entry => ({
      recordKey: entry.recordKey, entry, payload: wrapperForLocal(entry)
    })).map(value => [value.recordKey, value]));
    if (root.DTSyncCutover?.collectIndexedDBEntries) {
      const indexed = await root.DTSyncCutover.collectIndexedDBEntries(root.indexedDB, appKey);
      for (const entry of indexed) current.set(entry.recordKey, { recordKey: entry.recordKey, entry, payload: wrapperForIndexedDB(entry) });
    }
    return current;
  }

  // ---- Round16 diff-sync -------------------------------------------------
  // Two-stage remote read that replaces the unconditional full snapshot:
  //   stage 1: GET /manifest (recordKey / revision / payloadHash /
  //            updatedAt / deletedAt only), narrowed with ?since=<watermark>
  //            so D1 only scans rows changed after the last successful sync.
  //   stage 2: POST /records for just the keys whose manifest entry differs
  //            from the stored baseline (or that are locally edited, so
  //            conflict paths always have the real payload).
  // Records whose manifest entry matches the baseline AND whose local value
  // still matches the baseline local hash are carried as descriptor-only
  // stubs: the classify logic below only needs their hash / revision /
  // timestamps, and nextRecords starts as a copy of the baseline, so a
  // skipped record keeps its baseline entry untouched.
  //
  // Safety rails:
  // - Any failure of the new endpoints (including http_404 from a Worker
  //   that predates them) falls back to the legacy full snapshot, and a
  //   404 disables the manifest path for the rest of the page load.
  // - The watermark only advances after a sync completes and writes its
  //   sync state, so an aborted sync re-reads the same window next time.
  // - A 5-minute overlap on the since window plus a full-manifest
  //   reconcile at most once a day cover client-clock skew in the
  //   client-supplied updated_at values (D1 never hard-deletes records,
  //   so anything changed after the watermark appears in the window;
  //   deletions are tombstones with a bumped updated_at).
  // - Baselines written before this change lack remoteUpdatedAt; records
  //   with such baselines are fetched once in full to populate the new
  //   fields, then join the stub path.
  const MANIFEST_WATERMARK_PREFIX = 'dt_d1_manifest_wm_';
  const MANIFEST_OVERLAP_MS = 5 * 60 * 1000;
  const MANIFEST_FULL_RECONCILE_MS = 24 * 60 * 60 * 1000;
  let manifestUnsupported = false;

  function readManifestWatermark(storage, appKey) {
    try {
      const parsed = JSON.parse(storage.getItem(`${MANIFEST_WATERMARK_PREFIX}${appKey}`) || '');
      if (parsed && typeof parsed.watermark === 'string') {
        return { watermark: parsed.watermark, fullAt: Number.isFinite(parsed.fullAt) ? parsed.fullAt : 0 };
      }
    } catch (_) { /* invalid metadata is treated as no watermark */ }
    return { watermark: null, fullAt: 0 };
  }

  function writeManifestWatermark(storage, appKey, patch) {
    try {
      const current = readManifestWatermark(storage, appKey);
      storage.setItem(`${MANIFEST_WATERMARK_PREFIX}${appKey}`, JSON.stringify({ ...current, ...patch }));
    } catch (_) { /* the watermark is an optimisation; sync stays correct without it */ }
  }

  async function fetchRemoteRecords(client, storage, appKey, current) {
    const snapshotFallback = async () => {
      const result = await client.getSnapshot(appKey);
      if (!result.ok) return result;
      return {
        ok: true, viaManifest: false, watermark: null, fullReconcile: false,
        map: new Map((result.data.records || []).map(record => [record.recordKey, record]))
      };
    };
    if (manifestUnsupported || typeof client.getManifest !== 'function' || typeof client.getRecords !== 'function') {
      return snapshotFallback();
    }
    const baseline = readSyncState(storage, appKey).records || {};
    const forcePull = readForcePullState(storage, appKey).records || {};
    const stored = readManifestWatermark(storage, appKey);
    const fullReconcile = !stored.watermark || !stored.fullAt
      || (Date.now() - stored.fullAt) > MANIFEST_FULL_RECONCILE_MS;
    let since = null;
    if (!fullReconcile) {
      const watermarkMs = Date.parse(stored.watermark);
      if (Number.isFinite(watermarkMs)) since = new Date(watermarkMs - MANIFEST_OVERLAP_MS).toISOString();
    }
    const manifestResult = await client.getManifest(appKey, { since });
    if (!manifestResult.ok) {
      if (manifestResult.statusCode === 404) manifestUnsupported = true;
      return snapshotFallback();
    }
    const entries = Array.isArray(manifestResult.data.entries) ? manifestResult.data.entries : [];
    let watermark = stored.watermark;
    let watermarkMs = watermark ? Date.parse(watermark) : NaN;
    const stubRecords = new Map();
    const fetchKeys = [];
    for (const entry of entries) {
      const entryMs = Date.parse(entry.updatedAt || '');
      if (Number.isFinite(entryMs) && (!Number.isFinite(watermarkMs) || entryMs > watermarkMs)) {
        watermark = entry.updatedAt;
        watermarkMs = entryMs;
      }
      const base = baseline[entry.recordKey];
      const local = current.get(entry.recordKey);
      const localHash = local ? await sha256(local.payload) : null;
      const localMatchesBaseline = base
        ? (local ? localHash === (base.localHash ?? null) : (base.localHash === null || base.localHash === entry.payloadHash))
        : false;
      const remoteMatchesBaseline = Boolean(base)
        && base.remoteHash === entry.payloadHash
        && base.remoteRevision === entry.revision
        && typeof base.remoteUpdatedAt === 'string';
      if (remoteMatchesBaseline && localMatchesBaseline
        && !Object.prototype.hasOwnProperty.call(forcePull, entry.recordKey)) {
        stubRecords.set(entry.recordKey, {
          recordKey: entry.recordKey,
          payloadHash: entry.payloadHash,
          source: entry.source || 'unknown',
          updatedAt: entry.updatedAt,
          deletedAt: entry.deletedAt || null,
          revision: entry.revision,
          resolutionSource: null,
          resolutionAt: null,
          __manifestStub: true
        });
      } else {
        fetchKeys.push(entry.recordKey);
      }
    }
    let fetchedRecords = [];
    if (fetchKeys.length) {
      const recordsResult = await client.getRecords(appKey, fetchKeys);
      if (!recordsResult.ok) return snapshotFallback();
      fetchedRecords = Array.isArray(recordsResult.data.records) ? recordsResult.data.records : [];
    }
    const map = new Map(stubRecords);
    for (const record of fetchedRecords) map.set(record.recordKey, record);
    if (since) {
      // Since-mode: a baseline key missing from the manifest did not
      // change after the watermark (records are never hard-deleted), so
      // carry it as a baseline stub. Baselines without a recorded remote
      // hash/revision are left absent, which keeps the existing
      // remote-missing handling for them.
      for (const [recordKey, base] of Object.entries(baseline)) {
        if (map.has(recordKey)) continue;
        if (typeof base.remoteHash === 'string' && Number.isInteger(base.remoteRevision)) {
          map.set(recordKey, {
            recordKey,
            payloadHash: base.remoteHash,
            source: 'unknown',
            updatedAt: base.remoteUpdatedAt || null,
            deletedAt: base.remoteDeletedAt || null,
            revision: base.remoteRevision,
            resolutionSource: null,
            resolutionAt: null,
            __manifestStub: true
          });
        }
      }
    }
    return { ok: true, viaManifest: true, watermark, fullReconcile, map };
  }

  async function syncApp(appKey, storage = root.localStorage) {
    const settings = config(appKey, storage);
    if (!settings || !root.DTSyncGatewayClient?.createLive) return { ok: false, reason: 'not_enabled' };
    if (isRecoveryHeld(storage, appKey)) return { ok: false, reason: 'recovery_hold' };
    const client = root.DTSyncGatewayClient.createLive({ baseUrl: settings.baseUrl, syncKey: settings.syncKey, timeoutMs: 7000, retries: 1 });
    // Quota suppression (§3.4/§4.1): while a previously observed quota
    // exhaustion is still inside its suppression window, do not spend
    // reads re-confirming it. Local data stays fully usable; the stored
    // observation is returned so the UI can state the reason honestly.
    const suppressed = quotaSuppressed(storage, appKey);
    if (suppressed) {
      return {
        ok: false, reason: 'quota_wait', errorKind: 'quota',
        errorCode: suppressed.errorCode, statusCode: suppressed.statusCode,
        retryAfter: suppressed.retryAfter, suppressUntil: suppressed.suppressUntil,
        pendingCount: readPendingChanges(storage, appKey).changes.length
      };
    }
    const current = await collectCurrent(storage, appKey);
    const remoteResult = await fetchRemoteRecords(client, storage, appKey, current);
    if (!remoteResult.ok) {
      // Remote fetch failure (manifest/diff or snapshot fallback): local
      // data is untouched and the baseline is not advanced (writeSyncState
      // below is unreachable from here).
      const info = failureInfo(remoteResult);
      writeDegradedState(storage, appKey, info, 'read');
      return { ...remoteResult, ...info, errorKind: info.kind, pendingCount: readPendingChanges(storage, appKey).changes.length };
    }

    const remote = remoteResult.map;
    const previous = readSyncState(storage, appKey);
    const forcePull = readForcePullState(storage, appKey);
    const remainingForcePull = { ...(forcePull.records || {}) };
    const recordKeys = new Set([...remote.keys(), ...current.keys(), ...Object.keys(previous.records || {})]);
    const pullEntries = [];
    const pullUpdatedAt = new Map();
    const pushChanges = [];
    const mergedCalendarEntries = [];
    const conflicts = [];
    const autoResolved = [];
    const nextRecords = { ...(previous.records || {}) };

    for (const recordKey of recordKeys) {
      const local = current.get(recordKey);
      const remoteRecord = remote.get(recordKey);
      let previousRecord = previous.records?.[recordKey] || null;
      if (!previousRecord) {
        const cutoverPayload = preCutoverPayload(storage, appKey, recordKey);
        if (cutoverPayload) {
          const cutoverHash = await sha256(cutoverPayload);
          const localPayload = local?.payload || null;
          const localHash = localPayload ? await sha256(localPayload) : null;
          if (localHash === cutoverHash) {
            previousRecord = { localHash: cutoverHash, remoteHash: cutoverHash };
          } else if (remote?.get(recordKey)?.payloadHash
            && remote.get(recordKey).payloadHash === cutoverHash) {
            // Fabricating a baseline from the CURRENT remote hash is only
            // safe while the remote still equals the cutover candidate this
            // device migrated from. If the remote has advanced past the
            // candidate (another device kept editing), treating it as the
            // baseline would misread the situation as "local-only change"
            // and push unconditionally (2026-12-15 feeding incident,
            // path B). Leave previousRecord null instead, so the record
            // goes through baseline_missing / latest-wins handling.
            previousRecord = {
              localHash: remote.get(recordKey).payloadHash,
              remoteHash: remote.get(recordKey).payloadHash,
              remoteRevision: remote.get(recordKey).revision
            };
          }
        } else if (local && remote?.get(recordKey)?.payloadHash && preCutoverRecordWasAbsent(storage, appKey, recordKey)) {
          previousRecord = {
            localHash: remote.get(recordKey).payloadHash,
            remoteHash: remote.get(recordKey).payloadHash,
            remoteRevision: remote.get(recordKey).revision
          };
        }
      }
      const localDescriptor = local ? {
        hash: await sha256(local.payload),
        updatedAt: readLocalUpdatedAt(storage, appKey, recordKey, local.payload),
        updatedAtSource: readStoredLocalUpdatedAt(storage, appKey, recordKey) ? 'metadata' : 'payload'
      } : previousRecord && readStoredLocalUpdatedAt(storage, appKey, recordKey)
        ? { hash: null, updatedAt: readStoredLocalUpdatedAt(storage, appKey, recordKey), updatedAtSource: 'metadata' }
        : null;
      const remoteDescriptor = remoteRecord ? {
        hash: remoteRecord.payloadHash || await sha256(remoteRecord.payload),
        revision: remoteRecord.revision,
        updatedAt: normalizedTimestamp(remoteRecord.updatedAt),
        resolutionAt: normalizedTimestamp(remoteRecord.resolutionAt),
        resolutionSource: remoteRecord.resolutionSource || null
      } : null;
      const localChangedSinceBaseline = Boolean(localDescriptor && previousRecord
        && localDescriptor.hash !== (previousRecord.localHash ?? null));
      // 2026-12-15 feeding incident (path A): this code used to rewrite
      // localDescriptor.updatedAt to the observation time ("now") whenever
      // the local hash had moved since the baseline, and to stamp "now"
      // when no local timestamp was known. That destroyed the ordering
      // information latest-wins depends on: a device holding weeks-old
      // data (plus any small local change) always looked newest and won
      // both_changed against a remote that had kept advancing, silently
      // overwriting it. The descriptor now always carries the REAL local
      // timestamp (tracked metadata or payload); a stale or missing one
      // simply loses latest-wins or falls into the conflict path, where
      // Stage 4 auto-resolution lets the timestamped remote side win.
      // Observation time may still be used in exactly two places that do
      // not feed latest-wins ordering:
      // - the explicit-resolution probe below (a post-baseline hash change
      //   proves a local edit happened after the baseline, so an explicit
      //   remote resolution must not silently discard it), and
      // - the push branch, when the remote is unchanged since the baseline
      //   (no ordering contest exists) or no local timestamp is known.
      // The probe is deliberately narrow (same scope as the old rewrite):
      // only a tracked-metadata timestamp is upgraded, and only for this
      // check. A local change with NO known timestamp must not override
      // an explicit resolution (see the explicit-resolution tests).
      const resolutionDescriptor = (localChangedSinceBaseline && localDescriptor
        && localDescriptor.hash !== null && localDescriptor.updatedAt !== null
        && localDescriptor.updatedAtSource === 'metadata')
        ? { ...localDescriptor, updatedAt: new Date().toISOString() }
        : localDescriptor;
      const resolvedDecision = explicitResolutionDecision({ local: resolutionDescriptor, remote: remoteDescriptor, previous: previousRecord });
      const localDeletedSinceBaseline = Boolean(
        !local
        && previousRecord
        && previousRecord.localHash !== null
        && localDescriptor?.hash === null
        && localDescriptor.updatedAt
        && (!remoteDescriptor || remoteDescriptor.hash === (previousRecord.remoteHash ?? null))
      );
      const remoteDeletedSinceBaseline = Boolean(
        remoteRecord?.deletedAt
        && previousRecord
        && localDescriptor?.hash === (previousRecord.localHash ?? null)
        && remoteDescriptor?.hash === (previousRecord.remoteHash ?? null)
      );
      const forcedRevision = remainingForcePull[recordKey];
      let decision = localDeletedSinceBaseline
        ? { action: 'push', expectedRevision: remoteDescriptor?.revision ?? null, deleted: true, reason: 'local_deleted' }
        : remoteDeletedSinceBaseline
        ? { action: 'pull', reason: 'remote_deleted' }
        : Number.isInteger(forcedRevision)
        && remoteRecord
        && Number.isInteger(remoteRecord.revision)
        && remoteRecord.revision >= forcedRevision
        ? { action: 'pull', reason: 'forced_resolution' }
        : resolvedDecision
          || classifyRecord({ local: localDescriptor, remote: remoteDescriptor, previous: previousRecord });

      if (decision.action === 'conflict') {
        if (appKey === 'calendar' && local && remoteRecord) {
          const merged = mergeCalendarPayloads(local.payload, remoteRecord.payload);
          if (merged.ok) {
            const entry = candidateEntryForRemote({ recordKey, payload: merged.payload });
            if (entry) {
              mergedCalendarEntries.push(entry);
              pushChanges.push({
                recordKey,
                payload: merged.payload,
                updatedAt: new Date().toISOString(),
                expectedRevision: remoteDescriptor?.revision,
                source: 'unknown'
              });
              continue;
            }
          }
        }
        // Stage 4: before parking this as a manual conflict, try the
        // automatic rules. The losing payload is preserved first and the
        // decision is logged; the win then rides the normal pull/push
        // paths below by rewriting `decision`.
        const auto = autoResolveDecision({
          appKey, reason: decision.reason, local: localDescriptor, remote: remoteDescriptor
        });
        if (!auto) {
          conflicts.push({ recordKey, reason: decision.reason });
          continue;
        }
        const loserIsRemote = auto.winner === 'local' || auto.winner === 'deleted';
        const loserPayload = loserIsRemote ? (remoteRecord?.payload ?? null) : (local?.payload ?? null);
        const copyLocation = await preserveLoserCopy({
          client, storage, appKey, deviceId: settings.deviceId,
          copy: {
            recordKey, reason: decision.reason, winner: auto.winner,
            payload: loserPayload,
            loserUpdatedAt: loserIsRemote ? (remoteDescriptor?.updatedAt ?? null) : (localDescriptor?.updatedAt ?? null),
            loserHash: loserIsRemote ? (remoteDescriptor?.hash ?? null) : (localDescriptor?.hash ?? null),
            winnerHash: loserIsRemote ? (localDescriptor?.hash ?? null) : (remoteDescriptor?.hash ?? null),
            at: new Date().toISOString()
          }
        });
        appendAutoResolution(storage, appKey, {
          recordKey, reason: decision.reason, winner: auto.winner, note: auto.note,
          loserHash: loserIsRemote ? (remoteDescriptor?.hash ?? null) : (localDescriptor?.hash ?? null),
          winnerHash: loserIsRemote ? (localDescriptor?.hash ?? null) : (remoteDescriptor?.hash ?? null),
          copyLocation, at: new Date().toISOString()
        });
        autoResolved.push({ recordKey, reason: decision.reason, winner: auto.winner });
        if (auto.action === 'pull') {
          decision = { action: 'pull', reason: `auto_${auto.note}` };
        } else if (auto.action === 'push_tombstone') {
          decision = { action: 'push', deleted: true, expectedRevision: remoteDescriptor?.revision ?? null, reason: `auto_${auto.note}` };
        } else {
          decision = { action: 'push', expectedRevision: remoteDescriptor?.revision ?? null, reason: `auto_${auto.note}` };
        }
      }
      if (decision.action === 'push' && decision.reason === 'local_newer' && local && remoteRecord?.payload) {
        // Last-resort net (incident report §6.5): a latest-wins push
        // discards the remote payload exactly like an auto-resolution
        // does, so preserve the losing remote payload before pushing.
        // In the 2026-12-15 feeding incident no such copy existed and
        // recovery was only possible from the JST-midnight daily backup.
        // preserveLoserCopy never throws and falls back to an on-device
        // copy when the Worker endpoint is unavailable.
        await preserveLoserCopy({
          client, storage, appKey, deviceId: settings.deviceId,
          copy: {
            recordKey, reason: decision.reason, winner: 'local',
            payload: remoteRecord.payload,
            loserUpdatedAt: remoteDescriptor?.updatedAt ?? null,
            loserHash: remoteDescriptor?.hash ?? null,
            winnerHash: localDescriptor?.hash ?? null,
            at: new Date().toISOString()
          }
        });
      }
      if (decision.action === 'pull') {
        const entry = candidateEntryForRemote(remoteRecord);
        if (!entry) {
          conflicts.push({ recordKey, reason: 'invalid_remote_record' });
          continue;
        }
        if (appKey === 'score_book') entry.expectedRaw = local?.entry.entry.raw ?? null;
        pullEntries.push(entry);
        if (remoteDescriptor.updatedAt) pullUpdatedAt.set(recordKey, remoteDescriptor.updatedAt);
        delete remainingForcePull[recordKey];
        nextRecords[recordKey] = {
          localHash: remoteDescriptor.hash,
          remoteHash: remoteDescriptor.hash,
          remoteRevision: remoteDescriptor.revision,
          remoteUpdatedAt: remoteDescriptor.updatedAt || null,
          remoteDeletedAt: remoteRecord.deletedAt || null
        };
        continue;
      }
      if (decision.action === 'push') {
        if (!local) {
          const deletedPayload = decision.deleted ? tombstonePayload(recordKey) : null;
          if (deletedPayload && localDescriptor?.updatedAt) {
            pushChanges.push({
              recordKey,
              payload: deletedPayload,
              updatedAt: localDescriptor.updatedAt,
              deletedAt: localDescriptor.updatedAt,
              expectedRevision: decision.expectedRevision,
              source: 'unknown'
            });
            continue;
          }
          conflicts.push({ recordKey, reason: 'local_record_missing' });
          continue;
        }
        // Observation time is stamped only when there is no ordering
        // contest: the remote is unchanged since the baseline (a
        // local-only change, including a retry of a previously rejected
        // push whose tracked timestamp stayed behind), or no local
        // timestamp is known and classify still chose push (new record /
        // remote missing). A latest-wins push keeps the real local
        // timestamp that won the comparison.
        const remoteUnchangedSinceBaseline = Boolean(previousRecord && remoteDescriptor
          && remoteDescriptor.hash === (previousRecord.remoteHash ?? null));
        const updatedAt = (!localDescriptor?.updatedAt || remoteUnchangedSinceBaseline)
          ? new Date().toISOString()
          : localDescriptor.updatedAt;
        pushChanges.push({
          recordKey, payload: local.payload, updatedAt,
          expectedRevision: decision.expectedRevision,
          // The D1 schema intentionally accepts only the source categories
          // used by the migration envelope. The device id is already carried
          // separately in the request and must not be put in this field.
          source: 'unknown'
        });
        continue;
      }
      if (local && remoteRecord && localDescriptor && remoteDescriptor) {
        nextRecords[recordKey] = {
          localHash: localDescriptor.hash,
          remoteHash: remoteDescriptor.hash,
          remoteRevision: remoteDescriptor.revision,
          remoteUpdatedAt: remoteDescriptor.updatedAt || null,
          remoteDeletedAt: remoteRecord.deletedAt || null
        };
      }
    }

    const applyRemoteEntries = async (entries) => {
      if (!entries.length) return { ok: true };
      try {
        if (root.DTSyncCutover?.saveRuntimeBackup && !applyRemoteEntries.backupSaved) {
          await root.DTSyncCutover.saveRuntimeBackup(storage, appKey, root.indexedDB, 'remote-apply');
          applyRemoteEntries.backupSaved = true;
        }
        suppressLocalTracking = true;
        await root.DTSyncCutover.applyCandidateApp(
          { status: 'ready', entries },
          {
            appKey,
            storage,
            indexedDB: root.indexedDB,
            skipSafetyBackup: Boolean(applyRemoteEntries.backupSaved)
          }
        );
        return { ok: true };
      } catch (error) {
        const name = String(error?.name || '');
        const message = String(error?.message || '');
        const reason = name === 'QuotaExceededError' || /quota/i.test(message)
          ? 'storage_quota'
          : message === 'local_changed_during_sync' || /^indexeddb_[a-z0-9_-]+$/.test(message)
            ? message
            : /^candidate_[a-z0-9_-]+$/.test(message)
              ? message
              : 'apply_failed';
        return { ok: false, reason };
      } finally {
        suppressLocalTracking = false;
      }
    };

    const pulledApply = await applyRemoteEntries(pullEntries);
    if (!pulledApply.ok) {
      return pulledApply;
    }
    const mergedApply = await applyRemoteEntries(mergedCalendarEntries);
    if (!mergedApply.ok) {
      return mergedApply;
    }
    for (const [recordKey, updatedAt] of pullUpdatedAt) writeLocalUpdatedAt(storage, appKey, recordKey, updatedAt);

    const pendingBeforePush = readPendingChanges(storage, appKey).changes;
    const pushResults = [];
    for (let offset = 0; offset < pushChanges.length; offset += 100) {
      const result = await client.pushChanges(appKey, pushChanges.slice(offset, offset + 100), {
        deviceId: settings.deviceId, clientVersion: 'dt-d1-runtime-v2'
      });
      if (!result.ok) {
        // Push failure: park every unaccepted change in the pending list.
        // The baseline is not advanced (writeSyncState is below), so the
        // next sync re-derives the same changes from local data and
        // re-sends them; nothing is dropped silently.
        const byRecordKey = new Map();
        for (const change of [...pendingBeforePush, ...pushChanges]) byRecordKey.set(change.recordKey, change);
        writePendingChanges(storage, appKey, [...byRecordKey.values()]);
        const info = failureInfo(result);
        writeDegradedState(storage, appKey, info, 'write');
        return { ...result, ...info, errorKind: info.kind, pendingCount: byRecordKey.size };
      }
      pushResults.push(result.data || {});
    }

    const pushResultByKey = new Map();
    for (const batch of pushResults) {
      for (const result of Array.isArray(batch.results) ? batch.results : []) pushResultByKey.set(result.recordKey, result);
    }
    const stalePullEntries = [];
    const stalePullUpdatedAt = new Map();
    let pushedCount = 0;
    const acceptedPushKeys = [];
    for (const change of pushChanges) {
      const result = pushResultByKey.get(change.recordKey);
      if (!result || result.status === 'conflict') {
        conflicts.push({ recordKey: change.recordKey, reason: 'remote_revision_conflict' });
        continue;
      }
      if (result.status === 'stale') {
        const entry = candidateEntryForRemote({
          recordKey: result.recordKey || change.recordKey,
          payload: result.payload,
          payloadHash: result.payloadHash,
          revision: result.revision,
          updatedAt: result.updatedAt,
          deletedAt: result.deletedAt
        });
        if (!entry) {
          conflicts.push({ recordKey: change.recordKey, reason: 'stale_remote_record_invalid' });
          continue;
        }
        const currentNow = await collectCurrent(storage, appKey);
        const currentEntry = currentNow.get(change.recordKey);
        if (!currentEntry || await sha256(currentEntry.payload) !== await sha256(change.payload)) {
          conflicts.push({ recordKey: change.recordKey, reason: 'local_changed_during_sync' });
          continue;
        }
        if (appKey === 'score_book') entry.expectedRaw = change.payload.entry.raw;
        stalePullEntries.push(entry);
        if (result.updatedAt) stalePullUpdatedAt.set(change.recordKey, normalizedTimestamp(result.updatedAt));
        nextRecords[change.recordKey] = {
          localHash: result.payloadHash || await sha256(result.payload),
          remoteHash: result.payloadHash || await sha256(result.payload),
          remoteRevision: result.revision,
          remoteUpdatedAt: result.updatedAt || null,
          remoteDeletedAt: result.deletedAt || null
        };
        acceptedPushKeys.push(change.recordKey);
        continue;
      }
      const revision = Number.isInteger(result.revision)
        ? result.revision
        : (Number.isInteger(change.expectedRevision) ? change.expectedRevision + 1 : 1);
      const hash = await sha256(change.payload);
      nextRecords[change.recordKey] = {
        localHash: hash, remoteHash: hash, remoteRevision: revision,
        remoteUpdatedAt: change.updatedAt || null,
        remoteDeletedAt: change.deletedAt || null
      };
      pushedCount += 1;
      acceptedPushKeys.push(change.recordKey);
    }

    const staleApply = await applyRemoteEntries(stalePullEntries);
    if (!staleApply.ok) {
      return staleApply;
    }
    for (const [recordKey, updatedAt] of stalePullUpdatedAt) writeLocalUpdatedAt(storage, appKey, recordKey, updatedAt);

    writeSyncState(storage, appKey, nextRecords);
    if (remoteResult.viaManifest && remoteResult.watermark && conflicts.length === 0) {
      // Advance the diff-sync watermark only now that the sync state is
      // durably written; an abort anywhere above leaves the old watermark
      // in place and the next sync re-reads the same window.
      // Review R1 (G2): parked conflicts also block the advance. A
      // conflicted record's baseline still holds the pre-conflict remote
      // hash/revision, so once its updatedAt leaves the since window the
      // baseline-stub path would misread the remote as unchanged and the
      // real payload would not be re-fetched (nor auto-resolution
      // retried) until the daily full reconcile. Keeping the watermark
      // back re-reads the window — and fetches the conflicted records in
      // full, because their local side no longer matches the baseline —
      // until the conflicts clear.
      writeManifestWatermark(storage, appKey, {
        watermark: remoteResult.watermark,
        ...(remoteResult.fullReconcile ? { fullAt: Date.now() } : {})
      });
    }
    clearPendingChanges(storage, appKey, acceptedPushKeys);
    writeForcePullState(storage, appKey, remainingForcePull);
    writeConflictState(storage, appKey, conflicts);
    const pulledCount = pullEntries.length + stalePullEntries.length;
    const changed = pulledCount + pushedCount;
    // A completed read (even one ending in conflicts) proves the server is
    // reachable again: record the success and lift any degraded marker.
    // pendingCount is attached so callers never have to guess whether
    // unaccepted changes remain; the panel must not show "synced" while
    // it is non-zero.
    const finishOk = (result) => {
      writeLastSuccess(storage, appKey, result);
      clearDegradedState(storage, appKey);
      return { ...result, pendingCount: readPendingChanges(storage, appKey).changes.length };
    };
    if (conflicts.length) return finishOk({ ok: true, status: 'conflict', changed, pulled: pulledCount, pushed: pushedCount, conflicts, autoResolved });
    if (pulledCount && pushedCount) return finishOk({ ok: true, status: 'synced', changed, pulled: pulledCount, pushed: pushedCount, autoResolved });
    if (pulledCount) return finishOk({ ok: true, status: 'pulled', changed: pulledCount, pulled: pulledCount, pushed: 0, autoResolved });
    if (pushedCount) return finishOk({ ok: true, status: 'pushed', changed: pushedCount, pulled: 0, pushed: pushedCount, autoResolved });
    return finishOk({ ok: true, status: 'unchanged', changed: 0, pulled: 0, pushed: 0, autoResolved });
  }

  function readConflictState(storage, appKey) {
    try {
      const parsed = JSON.parse(storage.getItem(`${CONFLICT_PREFIX}${appKey}`) || '');
      if (parsed?.version === 1 && Array.isArray(parsed.conflicts)) return parsed;
    } catch (_) { /* invalid metadata is treated as no pending conflict list */ }
    return { version: 1, appKey, conflicts: [] };
  }

  function readLastSync(storage, appKey) {
    try {
      const parsed = JSON.parse(storage.getItem(`${LAST_SYNC_PREFIX}${appKey}`) || '');
      if (parsed?.version === 1 && typeof parsed.at === 'string') return parsed;
    } catch (_) { /* invalid metadata is treated as no sync record */ }
    return null;
  }

  function writeLastSync(storage, appKey, result) {
    try {
      const info = result?.ok === true
        ? { kind: null, errorCode: null, statusCode: null, retryAfter: null }
        : failureInfo(result || {});
      const lastSuccess = readLastSuccess(storage, appKey);
      storage.setItem(`${LAST_SYNC_PREFIX}${appKey}`, JSON.stringify({
        version: 1, appKey, at: new Date().toISOString(),
        ok: result?.ok === true,
        status: typeof result?.status === 'string' ? result.status : (result?.ok ? 'unknown' : 'error'),
        reason: typeof result?.reason === 'string' ? result.reason : null,
        // Fallback additions (additive; older readers ignore them): the
        // classified failure kind/code, how many changes are still
        // unaccepted on this device, and when a sync last fully succeeded.
        // The panel uses these to avoid ever showing "synced" while
        // pending changes remain.
        errorKind: info.kind,
        errorCode: info.errorCode,
        statusCode: info.statusCode,
        retryAfter: info.retryAfter,
        pendingCount: Number.isInteger(result?.pendingCount)
          ? result.pendingCount
          : readPendingChanges(storage, appKey).changes.length,
        lastSuccessAt: lastSuccess ? lastSuccess.at : null,
        pulled: Number.isInteger(result?.pulled) ? result.pulled : 0,
        pushed: Number.isInteger(result?.pushed) ? result.pushed : 0,
        changed: Number.isInteger(result?.changed) ? result.changed : 0,
        conflictCount: Array.isArray(result?.conflicts) ? result.conflicts.length : 0,
        autoResolvedCount: Array.isArray(result?.autoResolved) ? result.autoResolved.length : 0
      }));
    } catch (_) { /* the record is diagnostic only; sync itself is unaffected */ }
  }

  async function resolveConflicts(appKey, source, storage = root.localStorage) {
    const settings = config(appKey, storage);
    if (!settings || !root.DTSyncGatewayClient?.createLive) return { ok: false, reason: 'not_enabled' };
    if (!['pc', 'smartphone'].includes(source)) return { ok: false, reason: 'invalid_resolution_source' };
    const pending = readConflictState(storage, appKey).conflicts;
    if (!pending.length) return { ok: true, status: 'unchanged', changed: 0, conflicts: [] };

    const client = root.DTSyncGatewayClient.createLive({ baseUrl: settings.baseUrl, syncKey: settings.syncKey, timeoutMs: 7000, retries: 1 });
    // Round16: conflict resolution only needs the pending records, so
    // fetch those by key (one PK lookup each) instead of the whole app
    // snapshot. Any failure falls back to the snapshot path.
    let remote = null;
    if (typeof client.getRecords === 'function') {
      const recordsResult = await client.getRecords(appKey, pending.map(conflict => conflict.recordKey));
      if (recordsResult.ok) {
        remote = new Map((recordsResult.data.records || []).map(record => [record.recordKey, record]));
      }
    }
    if (!remote) {
      const remoteResult = await client.getSnapshot(appKey);
      if (!remoteResult.ok) return remoteResult;
      remote = new Map((remoteResult.data.records || []).map(record => [record.recordKey, record]));
    }
    const unresolved = [];
    const sourceSnapshotKeys = [];
    for (const conflict of pending) {
      const remoteRecord = remote.get(conflict.recordKey);
      if (!remoteRecord || remoteRecord.deletedAt || !Number.isInteger(remoteRecord.revision)) {
        unresolved.push(conflict);
        continue;
      }
      // The Sync Settings page cannot safely read the other device's current
      // storage.  Always resolve from the immutable PC/smartphone migration
      // snapshot so selecting "PC" really means PC on either device.  This
      // also prevents a phone-side local value from silently winning when the
      // user explicitly chose the PC source.
      sourceSnapshotKeys.push(conflict.recordKey);
    }
    if (!sourceSnapshotKeys.length) return { ok: true, status: 'conflict', changed: 0, conflicts: pending };

    const responseByKey = new Map();
    if (typeof client.resolveFromSourceSnapshot !== 'function') {
      unresolved.push(...sourceSnapshotKeys.map(recordKey => ({ recordKey, reason: 'source_snapshot_unavailable' })));
    } else {
      const sourceResolution = await client.resolveFromSourceSnapshot(appKey, source, sourceSnapshotKeys);
      if (!sourceResolution.ok) return sourceResolution;
      for (const result of sourceResolution.data?.results || []) responseByKey.set(result.recordKey, result);
    }
    const resolvedKeys = new Set();
    for (const recordKey of sourceSnapshotKeys) {
      if (responseByKey.get(recordKey)?.status === 'resolved') {
        resolvedKeys.add(recordKey);
      } else {
        const response = responseByKey.get(recordKey);
        const reason = response?.status === 'unavailable'
          ? (response.reason === 'source_snapshot_missing' ? 'source_snapshot_missing' : 'source_snapshot_unavailable')
          : 'resolution_conflict';
        unresolved.push(pending.find(conflict => conflict.recordKey === recordKey) || { recordKey, reason });
      }
    }

    const previous = readSyncState(storage, appKey);
    const nextRecords = { ...(previous.records || {}) };
    const forcePull = readForcePullState(storage, appKey);
    const nextForcePull = { ...(forcePull.records || {}) };
    for (const recordKey of sourceSnapshotKeys) {
      if (!resolvedKeys.has(recordKey)) continue;
      const result = responseByKey.get(recordKey);
      if (!result?.payloadHash || !Number.isInteger(result.revision)) continue;
      nextRecords[recordKey] = {
        localHash: null,
        remoteHash: result.payloadHash,
        remoteRevision: result.revision,
        remoteUpdatedAt: result.updatedAt || null,
        remoteDeletedAt: null
      };
      nextForcePull[recordKey] = result.revision;
    }
    writeSyncState(storage, appKey, nextRecords);
    writeForcePullState(storage, appKey, nextForcePull);
    writeConflictState(storage, appKey, unresolved);
    const changed = resolvedKeys.size;
    if (unresolved.length) return { ok: true, status: 'conflict', changed, conflicts: unresolved };
    return { ok: true, status: 'resolved', changed, conflicts: [] };
  }

  async function syncEnabledApps(storage = root.localStorage) {
    const results = [];
    for (const appKey of enabledAppKeys(storage)) {
      let result;
      try {
        result = await syncAppNow(appKey, storage);
      } catch (error) {
        result = normalizeRuntimeError(error);
      }
      results.push({ appKey, ...result });
    }
    return results;
  }

  function shouldBlockLegacyJsonBin(requestUrl, appKey, storage = root.localStorage) {
    return /^https:\/\/api\.jsonbin\.(?:io|org)\//i.test(String(requestUrl || ''))
      && LEGACY_JSONBIN_RETIRED && Boolean(appKey);
  }

  function isLegacySyncDisabled(appKey, storage = root.localStorage) {
    // The provider switch is the cutover boundary. A half-configured D1 tool
    // must remain local rather than silently falling back to a legacy cloud
    // write that was not reviewed during migration.
    return Boolean(appKey) && storage?.getItem(`dt_sync_provider_${appKey}`) === 'd1';
  }

  function legacyLocalRecord(appKey, storage) {
    try {
      const entries = root.DTSyncCutover?.collectLocalStorageEntries?.(storage, appKey) || [];
      for (const entry of entries) {
        if (entry?.entry?.encoding !== 'json' || typeof entry.entry.raw !== 'string') continue;
        const value = JSON.parse(entry.entry.raw);
        if (value && typeof value === 'object' && !Array.isArray(value)) return value;
      }
    } catch (_) { /* the compatibility response must remain harmless */ }
    return {};
  }

  function legacyJsonBinResponse(appKey, storage, options = {}) {
    const method = String(options?.method || 'GET').toUpperCase();
    const localRecord = legacyLocalRecord(appKey, storage);
    const binIdKey = root.PWAConfigSync?.APP_KEYS_MAP?.[appKey];
    const binId = binIdKey ? storage?.getItem(binIdKey) || '' : '';
    const body = method === 'POST'
      ? { metadata: { id: binId }, record: localRecord }
      : { record: localRecord };
    const serialized = JSON.stringify(body);
    return {
      ok: true,
      status: 200,
      headers: { get: name => String(name).toLowerCase() === 'content-type' ? 'application/json' : null },
      json: async () => JSON.parse(serialized),
      text: async () => serialized
    };
  }

  function shouldScheduleStorageKey(key) {
    return !RUNTIME_METADATA_KEY.test(String(key || ''));
  }

  function shouldSyncOnLifecycle(eventName, visibilityState = 'visible') {
    return LIFECYCLE_SYNC_EVENTS.has(String(eventName || ''))
      && String(visibilityState || 'visible') !== 'hidden';
  }

  function installLegacyJsonBinGuard(appKey) {
    if (typeof root.fetch !== 'function' || root.fetch.__dtD1LegacyJsonBinGuard) return;
    const originalFetch = root.fetch.bind(root);
    const guardedFetch = function (input, options) {
      const requestUrl = typeof input === 'string' ? input : input?.url || '';
      if (shouldBlockLegacyJsonBin(requestUrl, appKey)) {
        // Legacy tools still contain JSONBin code. Return a local-only,
        // successful compatibility response so their old error badges do not
        // mask D1. The actual cross-device operation is syncAppNow.
        return Promise.resolve(legacyJsonBinResponse(appKey, root.localStorage, options));
      }
      return originalFetch(input, options);
    };
    Object.defineProperty(guardedFetch, '__dtD1LegacyJsonBinGuard', { value: true });
    try { root.fetch = guardedFetch; } catch (_) { /* browsers with a read-only fetch keep the runtime safe */ }
  }

  function dispatchStatus(appKey, result) {
    if (typeof root.dispatchEvent !== 'function' || typeof root.CustomEvent !== 'function') return;
    root.dispatchEvent(new root.CustomEvent('dt-d1-sync-status', { detail: { appKey, ...result } }));
  }

  function normalizeRuntimeError(error) {
    const candidate = typeof error?.reason === 'string' ? error.reason
      : typeof error?.code === 'string' ? error.code
        : typeof error?.message === 'string' ? error.message : '';
    const reason = /^[a-z][a-z0-9_-]{1,63}$/.test(candidate) ? candidate : 'runtime_error';
    const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : null;
    const info = failureInfo(error || {});
    return {
      ok: false, reason, statusCode,
      errorKind: info.kind === 'unknown' ? null : info.kind,
      errorCode: info.errorCode, retryAfter: info.retryAfter
    };
  }

  const appRunLocks = new Map();
  async function syncAppNow(appKey, storage = root.localStorage) {
    if (appRunLocks.has(appKey)) return appRunLocks.get(appKey);
    const task = (async () => {
      dispatchStatus(appKey, { ok: true, status: 'syncing', changed: 0, pulled: 0, pushed: 0 });
      let result;
      try {
        result = await syncApp(appKey, storage);
      } catch (error) {
        result = normalizeRuntimeError(error);
      }
      dispatchStatus(appKey, result);
      writeLastSync(storage, appKey, result);
      schedulePageReloadAfterPull(appKey, result);
      return result;
    })();
    appRunLocks.set(appKey, task);
    try { return await task; } finally { appRunLocks.delete(appKey); }
  }

  function shouldReloadAfterPull(appKey, result, pathname = root.location?.pathname) {
    const pulled = Number(result?.pulled);
    return result?.ok === true
      && Number.isFinite(pulled)
      && pulled > 0
      && appKeyFromPath(pathname) === appKey;
  }

  let pageReloadScheduled = false;
  function schedulePageReloadAfterPull(appKey, result) {
    if (pageReloadScheduled || !shouldReloadAfterPull(appKey, result)) return;
    if (typeof root.setTimeout !== 'function' || typeof root.location?.reload !== 'function') return;
    // Tools with live rendering can apply the pulled data without discarding
    // an open editor. Legacy tools retain their existing reload behavior.
    if (typeof root.CustomEvent === 'function' && typeof root.dispatchEvent === 'function') {
      const event = new root.CustomEvent('dt-d1-before-reload', {
        cancelable: true, detail: { appKey }
      });
      root.dispatchEvent(event);
      if (event.defaultPrevented) return;
    }
    pageReloadScheduled = true;
    root.setTimeout(() => {
      try { root.location.reload(); } catch (_) { pageReloadScheduled = false; }
    }, 0);
  }

  function installIndexedDBMutationTracking(schedule) {
    const prototype = root.IDBObjectStore?.prototype;
    if (!prototype || prototype.__dtD1MutationTracked) return;
    for (const method of ['add', 'put', 'delete', 'clear']) {
      if (typeof prototype[method] !== 'function') continue;
      const original = prototype[method];
      const wrapped = function (...args) {
        const request = original.apply(this, args);
        const notify = () => {
          if (!suppressLocalTracking) {
            trackIndexedDBMutation(root.localStorage, this, method, args, request);
            schedule();
          }
        };
        if (request && typeof request.addEventListener === 'function') request.addEventListener('success', notify, { once: true });
        else if (request && 'onsuccess' in request) {
          const previous = request.onsuccess;
          request.onsuccess = function (...eventArgs) {
            if (typeof previous === 'function') previous.apply(this, eventArgs);
            notify();
          };
        } else if (!suppressLocalTracking) schedule();
        return request;
      };
      try { prototype[method] = wrapped; } catch (_) { /* a locked prototype is still safe */ }
    }
    try { Object.defineProperty(prototype, '__dtD1MutationTracked', { value: true }); } catch (_) {}
  }

  function storagePrototypeFor(storage = root.localStorage) {
    // A standalone PWA/WebView can expose its Storage object from a different
    // realm, where window.Storage.prototype is not the prototype actually used
    // by localStorage. Prefer the instance prototype and fall back to the
    // window constructor for ordinary browsers and test doubles.
    try {
      const instancePrototype = storage && Object.getPrototypeOf(storage);
      if (instancePrototype && typeof instancePrototype.setItem === 'function') return instancePrototype;
    } catch (_) { /* fall through to the window constructor */ }
    const constructorPrototype = root.Storage?.prototype;
    return constructorPrototype && typeof constructorPrototype.setItem === 'function'
      ? constructorPrototype
      : null;
  }

  function installStorageMutationTracking(storage, schedule) {
    if (!storage || typeof storage.setItem !== 'function') return false;
    if (patchedStorageInstances.has(storage)) return true;

    const originalInstanceSetItem = storage.setItem;
    const originalInstanceRemoveItem = typeof storage.removeItem === 'function' ? storage.removeItem : null;
    const originalInstanceClear = typeof storage.clear === 'function' ? storage.clear : null;
    const wrapSetItem = (originalSetItem) => function (key, value) {
      const result = originalSetItem.call(this, key, value);
      if (this === storage) {
        trackLocalStorageMutation(this, key, new Date().toISOString(), originalSetItem);
        if (shouldScheduleStorageKey(key)) schedule();
      }
      return result;
    };
    const wrapRemoveItem = (originalRemoveItem, originalSetItem) => function (key) {
      const result = originalRemoveItem.call(this, key);
      if (this === storage) {
        trackLocalStorageMutation(this, key, new Date().toISOString(), originalSetItem);
        if (shouldScheduleStorageKey(key)) schedule();
      }
      return result;
    };
    const wrapClear = (originalClear, originalSetItem) => function () {
      const keys = [];
      if (this === storage) {
        for (let index = 0; index < Number(this.length) || 0; index += 1) {
          const key = this.key(index);
          if (key !== null) keys.push(key);
        }
      }
      const result = originalClear.call(this);
      if (this === storage) {
        const updatedAt = new Date().toISOString();
        for (const key of keys) trackLocalStorageMutation(this, key, updatedAt, originalSetItem);
        if (keys.some(shouldScheduleStorageKey)) schedule();
      }
      return result;
    };

    const defineInstanceMethod = (name, value) => Object.defineProperty(storage, name, {
      configurable: true, enumerable: false, writable: true, value
    });

    // Installed PWAs/WebViews can expose a Storage instance whose prototype
    // is from a separate realm, or whose prototype is not writable. Prefer an
    // instance-local wrapper so one locked prototype cannot abort runtime
    // startup for the entire tool.
    try {
      defineInstanceMethod('setItem', wrapSetItem(originalInstanceSetItem));
      if (originalInstanceRemoveItem) defineInstanceMethod('removeItem', wrapRemoveItem(originalInstanceRemoveItem, originalInstanceSetItem));
      if (originalInstanceClear) defineInstanceMethod('clear', wrapClear(originalInstanceClear, originalInstanceSetItem));
      patchedStorageInstances.add(storage);
      return true;
    } catch (_) { /* use the prototype fallback below */ }

    const prototype = storagePrototypeFor(storage);
    if (!prototype || patchedStoragePrototypes.has(prototype) || typeof prototype.setItem !== 'function') return false;
    const originalPrototypeSetItem = prototype.setItem;
    const originalPrototypeRemoveItem = typeof prototype.removeItem === 'function' ? prototype.removeItem : null;
    const originalPrototypeClear = typeof prototype.clear === 'function' ? prototype.clear : null;
    const wrapped = wrapSetItem(originalPrototypeSetItem);
    try {
      const descriptor = Object.getOwnPropertyDescriptor(prototype, 'setItem');
      if (descriptor && descriptor.configurable === false && descriptor.writable === false) return false;
      Object.defineProperty(prototype, 'setItem', {
        ...(descriptor || {}),
        configurable: descriptor?.configurable ?? true,
        writable: true,
        value: wrapped
      });
      if (originalPrototypeRemoveItem) Object.defineProperty(prototype, 'removeItem', {
        configurable: true, writable: true, value: wrapRemoveItem(originalPrototypeRemoveItem, originalPrototypeSetItem)
      });
      if (originalPrototypeClear) Object.defineProperty(prototype, 'clear', {
        configurable: true, writable: true, value: wrapClear(originalPrototypeClear, originalPrototypeSetItem)
      });
      patchedStoragePrototypes.add(prototype);
      return true;
    } catch (_) {
      try {
        prototype.setItem = wrapped;
        patchedStoragePrototypes.add(prototype);
        return true;
      } catch (_) {
        return false;
      }
    }
  }

  function start() {
    const appKey = appKeyFromPath(root.location?.pathname);
    if (!root.localStorage) return;
    if (root[RUNTIME_STARTED_KEY]) return root.DTD1Runtime;
    root[RUNTIME_STARTED_KEY] = true;
    if ((appKey === 'score_book' || appKey === 'umi_hud') && connectionSettings(appKey, root.localStorage)
      && root.localStorage.getItem(`dt_sync_provider_${appKey}`) === null) {
      try { root.localStorage.setItem(`dt_sync_provider_${appKey}`, 'd1'); } catch (_) { /* the open tool can still sync */ }
    }
    if (appKey && appKey !== 'focus_lab') installLegacyJsonBinGuard(appKey);
    let timer = null;
    let running = false;
    let pendingRun = false;
    const schedule = () => {
      if (running) {
        // A local edit can happen while the initial snapshot or a push is in
        // flight (for example, a phone user ticking the Feeding Log checklist
        // immediately after opening the PWA). Do not start a concurrent run,
        // but remember the edit and retry after the active run completes.
        pendingRun = true;
        return;
      }
      if (timer || typeof root.setTimeout !== 'function') return;
      timer = root.setTimeout(run, 1200);
    };
    async function run() {
      timer = null;
      if (running) {
        pendingRun = true;
        return [];
      }
      const keys = appKey
        ? automaticAppKeys(appKey, root.localStorage)
        : enabledAppKeys(root.localStorage);
      if (!keys.length) return [];
      running = true;
      try {
        const results = [];
        for (const key of keys) {
          let result;
          try {
            result = await syncAppNow(key, root.localStorage);
          } catch (error) {
            result = normalizeRuntimeError(error);
          }
          results.push({ appKey: key, ...result });
        }
        return results;
      } catch (error) {
        // A single tool must not prevent the remaining tools from syncing.
        // Keep the actual safe error code so the UI can tell a storage failure
        // from a network or Access failure.
        return [{ appKey: appKey || 'unknown', ...normalizeRuntimeError(error) }];
      } finally {
        running = false;
        if (pendingRun) {
          pendingRun = false;
          schedule();
        }
      }
    }
    const notifyLocalChange = (requestedAppKey) => {
      const normalized = String(requestedAppKey || '').trim();
      if (normalized && !LIVE_APP_KEYS.includes(normalized)) return false;
      if (appKey && normalized && normalized !== appKey) return false;
      schedule();
      return true;
    };
    installStorageMutationTracking(root.localStorage, schedule);
    installIndexedDBMutationTracking(schedule);
    // D1 synchronization is event-driven only. A page left open must not
    // create a recurring request stream; local writes and lifecycle events
    // above are the explicit synchronization triggers.
    root.setTimeout(run, 2500);
    const lifecycleSync = (event) => {
      const visibilityState = root.document?.visibilityState || 'visible';
      if (shouldSyncOnLifecycle(event?.type, visibilityState)) schedule();
    };
    root.document?.addEventListener?.('visibilitychange', lifecycleSync);
    root.addEventListener?.('pageshow', lifecycleSync);
    root.addEventListener?.('focus', lifecycleSync);
    // Some installed PWAs expose a Storage object that cannot be wrapped from
    // the runtime realm. Tools can explicitly notify us after their own save;
    // this remains event-driven and does not create a polling request stream.
    root.addEventListener?.('dt-d1-local-change', event => {
      notifyLocalChange(event?.detail?.appKey);
    });
    root.DTD1Runtime = {
      appKey,
      syncNow: run,
      syncAll: run,
      syncApp: key => syncApp(key, root.localStorage),
      syncAppNow: key => syncAppNow(key, root.localStorage),
      resolveConflicts: (key, source) => resolveConflicts(key, source, root.localStorage),
      pendingConflicts: key => readConflictState(root.localStorage, key).conflicts,
      pendingChanges: key => readPendingChanges(root.localStorage, key).changes,
      degradedState: key => readDegradedState(root.localStorage, key),
      lastSuccess: key => readLastSuccess(root.localStorage, key),
      lastSync: key => readLastSync(root.localStorage, key),
      enabledAppKeys: () => enabledAppKeys(root.localStorage),
      isLegacySyncDisabled: key => isLegacySyncDisabled(key, root.localStorage),
      isRecoveryHeld: key => isRecoveryHeld(root.localStorage, key),
      isEnabled: key => (key === 'score_book' || key === 'umi_hud')
        ? Boolean(connectionSettings(key, root.localStorage))
        : root.localStorage?.getItem(`dt_sync_provider_${key}`) === 'd1',
      notifyLocalChange
    };
  }

  root.DTSyncRuntimeCore = { appKeyFromPath, stableStringify, classifyRecord, mergeCalendarPayloads, explicitResolutionDecision, autoResolveDecision, normalizeRuntimeError, failureInfo, enabledAppKeys, automaticAppKeys, isLegacySyncDisabled, isRecoveryHeld, shouldBlockLegacyJsonBin, shouldScheduleStorageKey, shouldSyncOnLifecycle, shouldReloadAfterPull };
  root.DTD1Runtime = root.DTD1Runtime || { appKeyFromPath, syncApp, syncEnabledApps, classifyRecord, resolveConflicts, pendingConflicts: (key, storage = root.localStorage) => readConflictState(storage, key).conflicts, pendingChanges: (key, storage = root.localStorage) => readPendingChanges(storage, key).changes, degradedState: (key, storage = root.localStorage) => readDegradedState(storage, key), lastSuccess: (key, storage = root.localStorage) => readLastSuccess(storage, key), autoResolutions: (key, storage = root.localStorage) => readAutoResolutions(storage, key), conflictCopies: (key, storage = root.localStorage) => readConflictCopies(storage, key), enabledAppKeys };
  // Legacy shortcodes remain responsible for rendering their UI, but their
  // JSONBin routines must stop at the provider cutover boundary.
  root.DTD1LegacySync = {
    isDisabled: (appKey) => isLegacySyncDisabled(appKey, root.localStorage)
  };
  const initialAppKey = appKeyFromPath(root.location?.pathname);
  if (initialAppKey && initialAppKey !== 'focus_lab' && root.localStorage) installLegacyJsonBinGuard(initialAppKey);
  if (typeof root.addEventListener === 'function') {
    if (root.document?.readyState === 'loading') root.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
  }
})(typeof window !== 'undefined' ? window : globalThis);
