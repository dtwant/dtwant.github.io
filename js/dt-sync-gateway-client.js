/* Opt-in browser client for the D1 sync gateway.
 *
 * Management/migration requests use the Access session. Live app sync uses
 * only the dedicated X-DT-Sync-Key so an expired Access session does not stop
 * ordinary device synchronization.
 */
(function (root) {
  'use strict';

  const APP_KEY = /^[a-z][a-z0-9_-]{0,63}$/;

  /* Fallback (受け皿) error classification.
   *
   * Historically a failed request was flattened to reason `http_<status>`
   * and the response body was discarded (`data: null`), so callers could
   * not tell a D1 quota exhaustion (code 7500 / DB_*_QUOTA_EXCEEDED) from
   * an ordinary failure and the UI ended up showing a guessed reason.
   * requestJson now keeps the parsed body on failure and adds:
   *   errorKind: 'quota' | 'auth' | 'server_error' | 'network' | 'timeout'
   *              | 'http_error' | 'unknown'
   *   errorCode: the structured code from the body, when present
   *   retryAfter: ISO timestamp from the body, when present
   * The legacy fields (ok / reason / statusCode) are unchanged, and `data`
   * on failure is the parsed body (previously always null), so existing
   * callers keep working. */
  function bodyErrorCode(data) {
    if (!data || typeof data !== 'object') return null;
    const candidates = [
      data.error && typeof data.error === 'object' ? data.error.code : null,
      typeof data.error === 'string' ? data.error : null,
      data.code, data.errorCode, data.error_code
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate) return candidate;
      if (typeof candidate === 'number' && Number.isFinite(candidate)) return String(candidate);
    }
    return null;
  }

  function bodyRetryAfter(data) {
    if (!data || typeof data !== 'object') return null;
    const raw = data.retryAfter ?? data.retry_after
      ?? (data.error && typeof data.error === 'object' ? (data.error.retryAfter ?? data.error.retry_after) : null);
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      // Small numbers cannot be epoch timestamps (900 as epoch is 1970); treat
      // them as a wait duration in seconds (review r1). Epoch seconds start
      // around 1e9 (2001-), epoch milliseconds around 1e12.
      if (raw < 1e9) return new Date(Date.now() + raw * 1000).toISOString();
      return new Date(raw < 1e12 ? raw * 1000 : raw).toISOString();
    }
    if (typeof raw === 'string' && raw) {
      const parsed = Date.parse(raw);
      if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
      const asNumber = Number(raw);
      if (Number.isFinite(asNumber) && asNumber > 0) return bodyRetryAfter({ retryAfter: asNumber });
    }
    return null;
  }

  function classifyHttpFailure(status, data) {
    const errorCode = bodyErrorCode(data);
    const retryAfter = bodyRetryAfter(data);
    const codeText = String(errorCode || '').toUpperCase();
    let errorKind = 'unknown';
    // Auth status wins over a QUOTA-looking code (review r1): a 401/403 whose
    // body happens to mention quota must not trigger quota suppression.
    if (status === 401 || status === 403 || codeText === 'UNAUTHENTICATED' || codeText === 'UNAUTHORIZED') errorKind = 'auth';
    else if (/QUOTA/.test(codeText) || codeText === '7500') errorKind = 'quota';
    // A bare 429 is NOT classified as quota (review r1): generic rate limiting
    // is not D1 quota exhaustion, and misclassification would suppress sync
    // (snapshot AND push) for the whole suppression window. Only a structured
    // quota code (handled above) earns the quota kind.
    else if (status === 429) errorKind = 'http_error';
    else if (Number.isInteger(status) && status >= 500) errorKind = 'server_error';
    else if (Number.isInteger(status)) errorKind = 'http_error';
    return { errorKind, errorCode, retryAfter };
  }

  function classifyTransportFailure(reason) {
    return { errorKind: reason === 'timeout' ? 'timeout' : 'network', errorCode: null, retryAfter: null };
  }

  function create({ baseUrl, fetchImpl = root.fetch, timeoutMs = 8000, retries = 1 } = {}) {
    const endpoint = String(baseUrl || '').replace(/\/+$/, '');
    if (!endpoint) throw new Error('sync gateway URL is required');
    if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable');

    async function requestJson(path, options = {}) {
      let lastReason = 'network';
      let lastFailure = classifyTransportFailure('network');
      let lastData = null;
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = controller ? root.setTimeout(() => controller.abort(), timeoutMs) : null;
        try {
          const response = await fetchImpl(`${endpoint}${path}`, {
            ...options,
            credentials: 'include',
            signal: controller ? controller.signal : undefined,
            // Keep JSON in the body, but use a CORS-safelisted content type so
            // Cloudflare Access does not block a preflight OPTIONS request.
            headers: { Accept: 'application/json', ...(options.body ? { 'Content-Type': 'text/plain;charset=UTF-8' } : {}), ...(options.headers || {}) }
          });
          let data = null;
          try { data = await response.json(); } catch (_) { data = null; }
          if (response.ok) return { ok: true, data };
          lastReason = `http_${response.status}`;
          lastFailure = classifyHttpFailure(response.status, data);
          lastData = data;
          if (response.status < 500 || attempt >= retries) {
            return { ok: false, reason: lastReason, statusCode: response.status, data: lastData, ...lastFailure };
          }
        } catch (error) {
          lastReason = error && error.name === 'AbortError' ? 'timeout' : 'network';
          lastFailure = classifyTransportFailure(lastReason);
          lastData = null;
          if (attempt >= retries) return { ok: false, reason: lastReason, data: null, ...lastFailure };
        } finally {
          if (timer) root.clearTimeout(timer);
        }
      }
      return { ok: false, reason: lastReason, statusCode: null, data: lastData, ...lastFailure };
    }

    async function getSnapshot(appKey) {
      if (!APP_KEY.test(String(appKey || ''))) return { ok: false, reason: 'invalid_app', data: null };
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        const result = await requestJson(`/v1/apps/${encodeURIComponent(appKey)}/snapshot`);
        if (!result.ok) return result;
        if (!result.data || result.data.schema !== 'dt-world-sync-records' || !Array.isArray(result.data.records)) {
          return { ok: false, reason: 'invalid_remote', errorKind: 'invalid_remote', errorCode: null, retryAfter: null, data: null };
        }
        if (result.data.records.length > 0) return result;
        if (attempt >= retries) return { ok: false, reason: 'empty_remote', errorKind: 'empty_remote', errorCode: null, retryAfter: null, data: null };
      }
      return { ok: false, reason: 'empty_remote', errorKind: 'empty_remote', errorCode: null, retryAfter: null, data: null };
    }

    async function pushChanges(appKey, changes, { deviceId = 'browser', clientVersion = 'gateway-client-v1' } = {}) {
      if (!APP_KEY.test(String(appKey || ''))) return { ok: false, reason: 'invalid_app', data: null };
      if (!Array.isArray(changes) || changes.length === 0) return { ok: false, reason: 'empty_changes' };
      return requestJson(`/v1/apps/${encodeURIComponent(appKey)}/changes`, {
        method: 'POST',
        body: JSON.stringify({ deviceId, clientVersion, changes })
      });
    }

    // Round16 diff-sync stage 1 (management client). Unlike getSnapshot,
    // an empty entries list is a legitimate answer (no records, or no
    // changes since `since`), so the empty-remote retry does not apply.
    // A Worker that predates the endpoint answers 404; callers must fall
    // back to getSnapshot on any !ok result.
    async function getManifest(appKey, { since = null } = {}) {
      if (!APP_KEY.test(String(appKey || ''))) return { ok: false, reason: 'invalid_app', data: null };
      const query = since ? `?since=${encodeURIComponent(since)}` : '';
      const result = await requestJson(`/v1/apps/${encodeURIComponent(appKey)}/manifest${query}`);
      if (!result.ok) return result;
      if (!result.data || result.data.schema !== 'dt-world-sync-manifest' || !Array.isArray(result.data.entries)) {
        return { ok: false, reason: 'invalid_remote', data: null };
      }
      return result;
    }

    // Round16 diff-sync stage 2 (management client): full records for an
    // explicit key list, chunked at 100 keys per request (server cap 200).
    async function getRecords(appKey, recordKeys) {
      if (!APP_KEY.test(String(appKey || ''))) return { ok: false, reason: 'invalid_app', data: null };
      const keys = [...new Set((Array.isArray(recordKeys) ? recordKeys : []).filter(key => typeof key === 'string' && key))];
      if (!keys.length) return { ok: false, reason: 'empty_record_keys', data: null };
      const records = [];
      for (let offset = 0; offset < keys.length; offset += 100) {
        const result = await requestJson(`/v1/apps/${encodeURIComponent(appKey)}/records`, {
          method: 'POST',
          body: JSON.stringify({ recordKeys: keys.slice(offset, offset + 100) })
        });
        if (!result.ok) return result;
        if (!result.data || result.data.schema !== 'dt-world-sync-records' || !Array.isArray(result.data.records)) {
          return { ok: false, reason: 'invalid_remote', data: null };
        }
        records.push(...result.data.records);
      }
      return { ok: true, data: { schema: 'dt-world-sync-records', version: 1, appKey, records } };
    }

    return {
      getSnapshot,
      getManifest,
      getRecords,
      getMigrationPreview() {
        return requestJson('/v1/migration/preview');
      },
      createMigrationCandidate() {
        return requestJson('/v1/migration/candidates', { method: 'POST', body: '{}' });
      },
      listMigrationCandidates() {
        return requestJson('/v1/migration/candidates');
      },
      promoteFocusLabCandidate(candidateId) {
        if (!candidateId) return Promise.resolve({ ok: false, reason: 'invalid_candidate', data: null });
        return requestJson(`/v1/migration/candidates/${encodeURIComponent(candidateId)}/promote-focus-lab`, { method: 'POST', body: '{}' });
      },
      getMigrationCandidateApp(candidateId, appKey) {
        if (!candidateId || !APP_KEY.test(String(appKey || ''))) {
          return Promise.resolve({ ok: false, reason: 'invalid_candidate_app', data: null });
        }
        return requestJson(`/v1/migration/candidates/${encodeURIComponent(candidateId)}/apps/${encodeURIComponent(appKey)}`);
      },
      promoteMigrationCandidateApp(candidateId, appKey) {
        if (!candidateId || !APP_KEY.test(String(appKey || ''))) {
          return Promise.resolve({ ok: false, reason: 'invalid_candidate_app', data: null });
        }
        return requestJson(`/v1/migration/candidates/${encodeURIComponent(candidateId)}/apps/${encodeURIComponent(appKey)}/promote`, { method: 'POST', body: '{}' });
      },
      pushChanges,
      importSnapshot(snapshot, appKey) {
        return requestJson('/v1/import/snapshot', { method: 'POST', body: JSON.stringify({ appKey, snapshot }) });
      },
      getConflicts(appKey = '') {
        const query = appKey ? `?app=${encodeURIComponent(appKey)}` : '';
        return requestJson(`/v1/conflicts${query}`);
      },
      resolveConflict(id, resolution) {
        return requestJson(`/v1/conflicts/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: JSON.stringify(resolution) });
      }
    };
  }

  function createLive({ baseUrl, syncKey, fetchImpl = root.fetch, timeoutMs = 8000, retries = 1 } = {}) {
    const endpoint = String(baseUrl || '').replace(/\/+$/, '');
    const appSyncKey = String(syncKey || '');
    if (!endpoint) throw new Error('sync gateway URL is required');
    if (appSyncKey.length < 32) throw new Error('sync key is required');
    if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable');

    async function requestJson(path, options = {}) {
      let lastReason = 'network';
      let lastFailure = classifyTransportFailure('network');
      let lastData = null;
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        let timer = null;
        const deadline = new Promise((_, reject) => {
          if (typeof root.setTimeout === 'function') {
            timer = root.setTimeout(() => {
              if (controller) controller.abort();
              const error = new Error('sync request timed out');
              error.name = 'AbortError';
              reject(error);
            }, timeoutMs);
          }
        });
        try {
          const request = (async () => {
            const response = await fetchImpl(`${endpoint}${path}`, {
              ...options,
              // Live routes are intentionally bypassed at the Access layer
              // and authorized by X-DT-Sync-Key in the Worker. Do not send an
              // Access cookie: ordinary synchronization must survive an
              // expired Cloudflare login and avoid credentialed CORS.
              credentials: 'omit',
              signal: controller ? controller.signal : undefined,
              headers: {
                Accept: 'application/json',
                'X-DT-Sync-Key': appSyncKey,
                ...(options.body ? { 'Content-Type': 'text/plain;charset=UTF-8' } : {}),
                ...(options.headers || {})
              }
            });
            let data = null;
            try { data = await response.json(); } catch (_) { data = null; }
            return { response, data };
          })();
          // A fetch implementation may reject after the deadline has already
          // won the race. Consume that late rejection so timeout stays stable.
          request.catch(() => {});
          const { response, data } = await Promise.race([request, deadline]);
          if (response.ok) return { ok: true, data };
          lastReason = `http_${response.status}`;
          lastFailure = classifyHttpFailure(response.status, data);
          lastData = data;
          if (response.status < 500 || attempt >= retries) {
            return { ok: false, reason: lastReason, statusCode: response.status, data: lastData, ...lastFailure };
          }
        } catch (error) {
          lastReason = error && error.name === 'AbortError' ? 'timeout' : 'network';
          lastFailure = classifyTransportFailure(lastReason);
          lastData = null;
          if (attempt >= retries) return { ok: false, reason: lastReason, data: null, ...lastFailure };
        } finally {
          if (timer) root.clearTimeout(timer);
        }
      }
      return { ok: false, reason: lastReason, statusCode: null, data: lastData, ...lastFailure };
    }

    async function getSnapshot(appKey) {
      if (!APP_KEY.test(String(appKey || ''))) return { ok: false, reason: 'invalid_app', data: null };
      const result = await requestJson(`/v1/apps/${encodeURIComponent(appKey)}/snapshot`);
      if (!result.ok) return result;
      if (!result.data || result.data.schema !== 'dt-world-sync-records' || result.data.appKey !== appKey || !Array.isArray(result.data.records)) {
        return { ok: false, reason: 'invalid_remote', errorKind: 'invalid_remote', errorCode: null, retryAfter: null, data: null };
      }
      return result;
    }

    // Round16 diff-sync stage 1 (live client). See the management client's
    // getManifest for the contract; an empty entries list is legitimate
    // here too. Any !ok result (including http_404 from a Worker that
    // predates the endpoint) means the caller should fall back to
    // getSnapshot.
    async function getManifest(appKey, { since = null } = {}) {
      if (!APP_KEY.test(String(appKey || ''))) return { ok: false, reason: 'invalid_app', data: null };
      const query = since ? `?since=${encodeURIComponent(since)}` : '';
      const result = await requestJson(`/v1/apps/${encodeURIComponent(appKey)}/manifest${query}`);
      if (!result.ok) return result;
      if (!result.data || result.data.schema !== 'dt-world-sync-manifest' || result.data.appKey !== appKey || !Array.isArray(result.data.entries)) {
        return { ok: false, reason: 'invalid_remote', data: null };
      }
      return result;
    }

<<<<<<< HEAD
=======
    // Round16 diff-sync stage 1 (live client). See the management client's
    // getManifest for the contract; an empty entries list is legitimate
    // here too. Any !ok result (including http_404 from a Worker that
    // predates the endpoint) means the caller should fall back to
    // getSnapshot.
    async function getManifest(appKey, { since = null } = {}) {
      if (!APP_KEY.test(String(appKey || ''))) return { ok: false, reason: 'invalid_app', data: null };
      const query = since ? `?since=${encodeURIComponent(since)}` : '';
      const result = await requestJson(`/v1/apps/${encodeURIComponent(appKey)}/manifest${query}`);
      if (!result.ok) return result;
      if (!result.data || result.data.schema !== 'dt-world-sync-manifest' || result.data.appKey !== appKey || !Array.isArray(result.data.entries)) {
        return { ok: false, reason: 'invalid_remote', data: null };
      }
      return result;
    }

>>>>>>> 09641cab (Source update 2026-12-10 19:03:34)
    // Round16 diff-sync stage 2 (live client): full records for an
    // explicit key list, chunked at 100 keys per request (server cap 200).
    async function getRecords(appKey, recordKeys) {
      if (!APP_KEY.test(String(appKey || ''))) return { ok: false, reason: 'invalid_app', data: null };
      const keys = [...new Set((Array.isArray(recordKeys) ? recordKeys : []).filter(key => typeof key === 'string' && key))];
      if (!keys.length) return { ok: false, reason: 'empty_record_keys', data: null };
      const records = [];
      for (let offset = 0; offset < keys.length; offset += 100) {
        const result = await requestJson(`/v1/apps/${encodeURIComponent(appKey)}/records`, {
          method: 'POST',
          body: JSON.stringify({ recordKeys: keys.slice(offset, offset + 100) })
        });
        if (!result.ok) return result;
        if (!result.data || result.data.schema !== 'dt-world-sync-records' || result.data.appKey !== appKey || !Array.isArray(result.data.records)) {
          return { ok: false, reason: 'invalid_remote', data: null };
        }
        records.push(...result.data.records);
      }
      return { ok: true, data: { schema: 'dt-world-sync-records', version: 1, appKey, records } };
    }

    async function pushChanges(appKey, changes, { deviceId = 'browser', clientVersion = 'gateway-client-v1' } = {}) {
      if (!APP_KEY.test(String(appKey || ''))) return { ok: false, reason: 'invalid_app', data: null };
      if (!Array.isArray(changes) || changes.length === 0) return { ok: false, reason: 'empty_changes' };
      if (changes.some((change) => !Object.prototype.hasOwnProperty.call(change || {}, 'expectedRevision'))) {
        return { ok: false, reason: 'expected_revision_required' };
      }
      if (changes.some((change) => change.expectedRevision !== null
        && (!Number.isInteger(change.expectedRevision) || change.expectedRevision < 1 || change.expectedRevision > 2147483647))) {
        return { ok: false, reason: 'invalid_expected_revision' };
      }
      return requestJson(`/v1/apps/${encodeURIComponent(appKey)}/changes`, {
        method: 'POST',
        body: JSON.stringify({ deviceId, clientVersion, changes })
      });
    }

    async function createDailyBackup(appKey, backupDay, { deviceId = 'browser' } = {}) {
      if (!APP_KEY.test(String(appKey || ''))) return { ok: false, reason: 'invalid_app', data: null };
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(backupDay || ''))) return { ok: false, reason: 'invalid_backup_day', data: null };
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(deviceId || ''))) return { ok: false, reason: 'invalid_device', data: null };
      return requestJson(`/v1/apps/${encodeURIComponent(appKey)}/daily-backup`, {
        method: 'POST',
        body: JSON.stringify({ backupDay, deviceId })
      });
    }

    async function resolveRecords(appKey, records, { source } = {}) {
      if (!APP_KEY.test(String(appKey || ''))) return { ok: false, reason: 'invalid_app', data: null };
      if (!Array.isArray(records) || records.length === 0) return { ok: false, reason: 'resolution_records_required', data: null };
      if (!['pc', 'smartphone'].includes(source)) return { ok: false, reason: 'invalid_resolution_source', data: null };
      if (records.some((record) => !record || !Object.prototype.hasOwnProperty.call(record, 'expectedRevision'))) {
        return { ok: false, reason: 'expected_revision_required', data: null };
      }
      return requestJson(`/v1/apps/${encodeURIComponent(appKey)}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ source, records })
      });
    }

    async function resolveFromSourceSnapshot(appKey, source, recordKeys) {
      if (!APP_KEY.test(String(appKey || ''))) return { ok: false, reason: 'invalid_app', data: null };
      if (!['pc', 'smartphone'].includes(source)) return { ok: false, reason: 'invalid_resolution_source', data: null };
      if (!Array.isArray(recordKeys) || recordKeys.length === 0) return { ok: false, reason: 'resolution_records_required', data: null };
      return requestJson(`/v1/apps/${encodeURIComponent(appKey)}/resolve-from-snapshot`, {
        method: 'POST',
        body: JSON.stringify({ source, recordKeys })
      });
    }

    async function addConflictCopies(appKey, copies, { deviceId = 'browser' } = {}) {
      if (!APP_KEY.test(String(appKey || ''))) return { ok: false, reason: 'invalid_app', data: null };
      if (!Array.isArray(copies) || copies.length === 0 || copies.length > 100) return { ok: false, reason: 'invalid_copies', data: null };
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(deviceId || ''))) return { ok: false, reason: 'invalid_device', data: null };
      return requestJson(`/v1/apps/${encodeURIComponent(appKey)}/conflict-copies`, {
        method: 'POST',
        body: JSON.stringify({ deviceId, copies })
      });
    }

    async function listConflictCopies(appKey) {
      if (!APP_KEY.test(String(appKey || ''))) return { ok: false, reason: 'invalid_app', data: null };
      return requestJson(`/v1/apps/${encodeURIComponent(appKey)}/conflict-copies`);
    }

    return { getSnapshot, getManifest, getRecords, pushChanges, createDailyBackup, resolveRecords, resolveFromSourceSnapshot, addConflictCopies, listConflictCopies };
  }

  root.DTSyncGatewayClient = { create, createLive, classifyHttpFailure, classifyTransportFailure, bodyErrorCode, bodyRetryAfter };
})(typeof window !== 'undefined' ? window : globalThis);
