// D1 sync for the private shelf, built on the shared sync Worker
// (GET /v1/apps/private_shelf/snapshot, POST /v1/apps/private_shelf/changes).
//
// Design notes (agreed 2026-11-25):
// - The shelf is a single record; conflicts are resolved by merging with
//   mergeBackup (per-book / per-event updatedAt union), never by letting one
//   device silently overwrite the other.
// - A device whose shelf is empty never performs the initial upload, so an
//   empty second device cannot seed an empty remote over the phone's data.
//   The first device with content (Kaneko's phone) creates the record.
// - Gateway URL / key come from the shared sync settings
//   (localStorage dt_sync_gateway_url / dt_sync_gateway_key), the same pair
//   the metadata fetch already uses.
import { mergeBackup, shelfHasContent, shelfStateFingerprint, shelfStatesEqual, SHELF_RECORD_KEY, SHELF_SYNC_APP_KEY, unwrapShelfState, wrapShelfState } from './core.js';

const ENABLED_KEY = 'dt_private_shelf_sync_v1';
const META_KEY = 'dt_private_shelf_sync_meta_v1';
const CLIENT_VERSION = 'private-shelf-sync-v1';

function storageGet(key) { try { return localStorage.getItem(key); } catch { return null; } }
function storageSet(key, value) { try { localStorage.setItem(key, value); } catch { /* private mode: keep in-memory only */ } }

export function syncConfig() {
  const base = storageGet('dt_sync_gateway_url') || '';
  const key = storageGet('dt_sync_gateway_key') || '';
  const configured = /^https:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(base) && key.length >= 32;
  return { base: base.replace(/\/+$/, ''), key, configured };
}

export function syncEnabled() {
  return storageGet(ENABLED_KEY) !== 'off';
}

export function setSyncEnabled(on) {
  storageSet(ENABLED_KEY, on ? 'on' : 'off');
}

function deviceId() {
  let id = storageGet('dt_sync_device_id') || '';
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    id = `ps-${crypto.randomUUID()}`;
    storageSet('dt_sync_device_id', id);
  }
  return id;
}

function readMeta() {
  try { return JSON.parse(storageGet(META_KEY) || 'null') || {}; } catch { return {}; }
}
function writeMeta(patch) {
  storageSet(META_KEY, JSON.stringify({ ...readMeta(), ...patch }));
}
export function syncMeta() { return readMeta(); }

async function requestJson(path, options = {}) {
  const { base, key } = syncConfig();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(`${base}${path}`, {
      ...options,
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'omit',
      headers: {
        Accept: 'application/json',
        'X-DT-Sync-Key': key,
        ...(options.body ? { 'Content-Type': 'text/plain;charset=UTF-8' } : {}),
      },
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(response.status === 401 ? 'unauthorized' : `http_${response.status}`);
    return data;
  } finally { clearTimeout(timer); }
}

async function pullRemote({ forceFull = false } = {}) {
  // Round16 diff-sync: ask for the manifest first. The shelf is a single
  // record, so the manifest tells us its current revision for the cost of
  // a scan of that one row; the (large) payload is only fetched when the
  // revision actually moved since the last sync. Any failure of the new
  // endpoints (e.g. a Worker that predates them) falls back to the
  // snapshot path below, unchanged.
  //
  // Review R1 (G2): the "unchanged" shortcut is only sound while the
  // stored payloadHash also matches — a replaced remote (different
  // gateway/key, restored backup) can land on the same integer revision
  // with different content. And even then the caller must not push an
  // unmerged local state over the remote: syncNow re-enters this
  // function with forceFull whenever the local fingerprint differs from
  // the merged fingerprint in meta, because a fingerprint mismatch can
  // also mean "local state was replaced / lost", not only "local edit".
  // The merge path (mergeBackup union) is the only safe route then, per
  // this file's design notes.
  try {
    const manifest = await requestJson(`/v1/apps/${SHELF_SYNC_APP_KEY}/manifest`);
    if (manifest && manifest.schema === 'dt-world-sync-manifest' && Array.isArray(manifest.entries)) {
      const entry = manifest.entries.find(e => e.recordKey === SHELF_RECORD_KEY);
      if (!entry || entry.deletedAt) return null;
      const meta = readMeta();
      // Review R2 (G2): the shortcut requires a stored hash that actually
      // matches. Meta written before payloadHash was recorded (or cleared
      // after a hash-less push) must not qualify — fall through to the
      // full fetch, which re-establishes the hash.
      if (!forceFull && Number.isInteger(meta.revision) && entry.revision === meta.revision
        && typeof meta.payloadHash === 'string' && meta.payloadHash === entry.payloadHash) {
        return { unchanged: true, revision: entry.revision, payloadHash: entry.payloadHash };
      }
      const data = await requestJson(`/v1/apps/${SHELF_SYNC_APP_KEY}/records/${encodeURIComponent(SHELF_RECORD_KEY)}`);
      if (!data || data.schema !== 'dt-world-sync-records' || !Array.isArray(data.records)) throw new Error('invalid_remote');
      const record = data.records.find(r => r.recordKey === SHELF_RECORD_KEY && !r.deletedAt);
      if (!record) return null;
      const state = unwrapShelfState(record.payload);
      if (!state) throw new Error('invalid_remote');
      return { state, revision: record.revision, payloadHash: record.payloadHash };
    }
  } catch { /* manifest path unavailable: use the snapshot path */ }
  const data = await requestJson(`/v1/apps/${SHELF_SYNC_APP_KEY}/snapshot`);
  if (!data || data.schema !== 'dt-world-sync-records' || !Array.isArray(data.records)) throw new Error('invalid_remote');
  const record = data.records.find(r => r.recordKey === SHELF_RECORD_KEY && !r.deletedAt);
  if (!record) return null;
  const state = unwrapShelfState(record.payload);
  if (!state) throw new Error('invalid_remote');
  return { state, revision: record.revision, payloadHash: record.payloadHash };
}

async function pushState(state, expectedRevision) {
  const data = await requestJson(`/v1/apps/${SHELF_SYNC_APP_KEY}/changes`, {
    method: 'POST',
    body: JSON.stringify({
      deviceId: deviceId(),
      clientVersion: CLIENT_VERSION,
      changes: [{
        recordKey: SHELF_RECORD_KEY,
        payload: wrapShelfState(state),
        expectedRevision,
        updatedAt: new Date().toISOString(),
        deletedAt: null,
        source: 'unknown',
      }],
    }),
  });
  const result = (data?.results || []).find(r => r.recordKey === SHELF_RECORD_KEY);
  if (!result) throw new Error('invalid_remote');
  return result;
}

// getState(): current local shelf state.
// applyRemote(state): persist a merged state locally (without re-rendering
// decisions; the caller re-renders after syncNow resolves true).
// onStatus(status, detail): 'off' | 'unconfigured' | 'syncing' | 'synced' | 'error'
export function createShelfSync({ getState, applyRemote, onStatus }) {
  let running = null;
  let pushTimer = null;
  let queuedPush = false;

  const report = (status, detail = {}) => { try { onStatus(status, detail); } catch { /* status UI is best-effort */ } };

  function currentStatus() {
    if (!syncEnabled()) return 'off';
    if (!syncConfig().configured) return 'unconfigured';
    return readMeta().lastStatus || 'synced';
  }

  async function syncNow() {
    if (!syncEnabled()) { report('off'); return false; }
    if (!syncConfig().configured) { report('unconfigured'); return false; }
    if (running) return running;
    running = (async () => {
      report('syncing');
      try {
        const local = getState();
        let remote = await pullRemote();
        if (remote && remote.unchanged
          && shelfStateFingerprint(local) !== (readMeta().fingerprint || '')) {
          // Review R1 (G2): a fingerprint mismatch is NOT proof of a
          // purely local edit — the local state may have been replaced
          // by an older backup or lost while meta survived. Pushing the
          // unmerged local state here (the original Round16 shortcut)
          // could silently drop remote-only entries, violating this
          // file's merge-only design rule. Fetch the record in full and
          // take the normal merge path below instead.
          remote = await pullRemote({ forceFull: true });
        }
        if (remote && remote.unchanged) {
          // The remote record is still at the revision (and payload
          // hash) that was merged into the local state last time, and
          // the local state still matches the merged fingerprint, so
          // nothing needs to move in either direction.
          writeMeta({
            revision: remote.revision, fingerprint: shelfStateFingerprint(local),
            ...(remote.payloadHash ? { payloadHash: remote.payloadHash } : {}),
            lastSyncAt: new Date().toISOString(), lastStatus: 'synced'
          });
          report('synced');
          return false;
        }
        if (!remote) {
          if (!shelfHasContent(local)) {
            writeMeta({ revision: null, fingerprint: shelfStateFingerprint(local), lastSyncAt: new Date().toISOString(), lastStatus: 'synced' });
            report('synced');
            return false;
          }
          const result = await pushState(local, null);
          if (result.status === 'conflict') throw new Error('conflict');
          writeMeta({
            revision: result.revision ?? 1, fingerprint: shelfStateFingerprint(local),
            // Review R2 (G2): clear any stale hash when the response has none
            payloadHash: result.payloadHash ?? null,
            lastSyncAt: new Date().toISOString(), lastStatus: 'synced'
          });
          report('synced');
          return false;
        }
        const merged = mergeBackup(local, remote.state);
        let changedLocally = false;
        if (!shelfStatesEqual(merged, local)) {
          await applyRemote(merged);
          changedLocally = true;
        }
        let revision = remote.revision;
        let mergedHash = remote.payloadHash;
        if (!shelfStatesEqual(merged, remote.state)) {
          const result = await pushState(merged, remote.revision);
          if (result.status === 'conflict' || result.status === 'stale') throw new Error('conflict');
          revision = result.revision ?? remote.revision;
          // Review R2 (G2): if the push response carries no hash, the
          // merged content's hash is unknown — do not persist the
          // pre-push remote hash against the new revision. Clearing it
          // (null) makes the next sync take the full-fetch path once.
          mergedHash = result.payloadHash || null;
        }
        writeMeta({
          revision, fingerprint: shelfStateFingerprint(merged),
          payloadHash: mergedHash,
          lastSyncAt: new Date().toISOString(), lastStatus: 'synced'
        });
        report('synced');
        return changedLocally;
      } catch (error) {
        writeMeta({ lastStatus: 'error' });
        report('error', { message: error?.message || 'sync_failed' });
        return false;
      } finally { running = null; }
    })();
    return running;
  }

  // Push after a local edit. Debounced; a revision conflict falls back to a
  // full pull-merge-push so no edit is lost.
  function schedulePush() {
    if (!syncEnabled() || !syncConfig().configured) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(async () => {
      if (running) { queuedPush = true; return; }
      const local = getState();
      const meta = readMeta();
      if (meta.fingerprint === shelfStateFingerprint(local)) return;
      report('syncing');
      try {
        const result = await pushState(local, meta.revision ?? null);
        if (result.status === 'conflict' || result.status === 'stale') {
          await syncNow();
        } else {
          writeMeta({ revision: result.revision ?? meta.revision ?? null, fingerprint: shelfStateFingerprint(local), lastSyncAt: new Date().toISOString(), lastStatus: 'synced' });
          report('synced');
        }
      } catch {
        // Offline or unauthorized: keep the local data, mark the error, and
        // let the next launch / manual sync reconcile.
        writeMeta({ lastStatus: 'error' });
        report('error');
      } finally {
        if (queuedPush) { queuedPush = false; schedulePush(); }
      }
    }, 1200);
  }

  return { syncNow, schedulePush, currentStatus };
}
