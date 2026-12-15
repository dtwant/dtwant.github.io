// 受け皿の端末側ストレージと状態保持（設計確定版 §4.2／§5／§3.4）。
// 保存先は IndexedDB「bookshelf-fallback」:
//   snapshots … 棚スナップショット（読み手別。§4.2-1）
//   ops       … 進捗 write-ahead キューの op（§5。対象は読書進捗のみ）
//   tabcache  … タブ別キャッシュ（履歴・しおり。§4.2-5）
//   meta      … 単調シーケンス採番・移行記録などの小さな状態
// 純粋な判定（分類・圧縮・flush 計画・バッジ）は fallback-core.js 側に置く。
import { progressSemantic, progressPayloadHash, deriveMigrationOpId, compactOps, axisStatus } from "./fallback-core.js?build=20261215032920793-a5c18d31";

const DB_NAME = "bookshelf-fallback";
const DB_VERSION = 1;
const HEALTH_KEY = "bookshelf.health"; // 劣化観測の永続化（§3.4。localStorage に同期的に残す）

let dbPromise = null;
function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("snapshots")) db.createObjectStore("snapshots", { keyPath: "reader_id" });
        if (!db.objectStoreNames.contains("ops")) db.createObjectStore("ops", { keyPath: "op_id" });
        if (!db.objectStoreNames.contains("tabcache")) db.createObjectStore("tabcache", { keyPath: "key" });
        if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); dbPromise = null; };
        resolve(db);
      };
      req.onerror = () => { dbPromise = null; reject(req.error); };
    });
  }
  return dbPromise;
}
function tx(stores, mode, fn) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    const map = {};
    for (const name of Array.isArray(stores) ? stores : [stores]) map[name] = t.objectStore(name);
    let result;
    Promise.resolve(fn(map)).then((r) => { result = r; }, reject);
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error("idb aborted"));
  }));
}
const getOne = (store, key) => tx(store, "readonly", (m) => new Promise((res, rej) => {
  const r = m[store].get(key); r.onsuccess = () => res(r.result || null); r.onerror = () => rej(r.error);
}));
const getAll = (store) => tx(store, "readonly", (m) => new Promise((res, rej) => {
  const r = m[store].getAll(); r.onsuccess = () => res(r.result || []); r.onerror = () => rej(r.error);
}));
const putOne = (store, value) => tx(store, "readwrite", (m) => { m[store].put(value); });
const delOne = (store, key) => tx(store, "readwrite", (m) => { m[store].delete(key); });

const nowSec = () => Math.floor(Date.now() / 1000);

/* ---------- 棚スナップショット（§4.2-1: 読み手別に保存） ---------- */
export async function saveShelfSnapshot(readerId, shelf, readers) {
  if (!readerId || !shelf) return;
  await putOne("snapshots", {
    reader_id: readerId,
    saved_at: nowSec(),
    generation: shelf.generation ?? 0,
    readers: readers || [],
    shelf,
  });
}
export async function loadShelfSnapshot(readerId) {
  if (!readerId) return null;
  return getOne("snapshots", readerId);
}
export async function loadLatestShelfSnapshot() {
  const all = await getAll("snapshots");
  if (!all.length) return null;
  return all.sort((a, b) => (b.saved_at || 0) - (a.saved_at || 0))[0];
}

/* ---------- タブ別キャッシュ（§4.2-5） ---------- */
export async function saveTabCache(readerId, tab, data) {
  if (!readerId || !tab) return;
  await putOne("tabcache", { key: `${readerId}:${tab}`, reader_id: readerId, tab, saved_at: nowSec(), data });
}
export async function loadTabCache(readerId, tab) {
  if (!readerId || !tab) return null;
  return getOne("tabcache", `${readerId}:${tab}`);
}

/* ---------- 進捗 write-ahead キュー（§5） ---------- */
// 単調シーケンスは IDB トランザクション内（meta ストア）で採番する（端末時計に依存しない。§5.2）
async function nextSeq() {
  return tx(["meta"], "readwrite", async (m) => {
    const row = await new Promise((res, rej) => {
      const r = m.meta.get("opSeq"); r.onsuccess = () => res(r.result || null); r.onerror = () => rej(r.error);
    });
    const next = (row?.value || 0) + 1;
    m.meta.put({ key: "opSeq", value: next });
    return next;
  });
}

function opFromSnap(snap, opId, seq, state) {
  const sem = progressSemantic(snap);
  const t = nowSec();
  return {
    op_id: opId,
    seq,
    state, // queued | sending | unknown | held | attribution
    reader_id: sem.reader_id,
    file_id: sem.book_id,
    page: sem.page,
    through_page: sem.through_page,
    prev_page: sem.prev_page,
    content_version: sem.content_version,
    device_label: sem.device_label,
    payload_hash: progressPayloadHash(snap),
    base_revision: snap.base_revision ?? null, // CAS ヒント（同一性には含めない）
    created_at: t,
    updated_at: t,
    attempts: 0,
    last_error_kind: null,
    hold_reason: null,
  };
}

/* 送信前に永続化する（write-ahead）。この Promise が解決するまでは「端末に保存済み」と
   表示してはならない（§5.1）。圧縮規則（§5.2）:
   - 同一集約に queued の op があれば、その op_id と seq を引き継いで内容だけ最新化する
   - unknown（送信済み・結果不明）の op がある集約では、新規 op を held（依存保留）にする
   - attribution の op がある集約でも新規は held にする */
export async function enqueueProgressOp(snap) {
  const all = await getAll("ops");
  const agg = all.filter((o) => o.reader_id === snap.reader_id && o.file_id === snap.file_id);
  const queued = agg.find((o) => o.state === "queued");
  if (queued) {
    const sem = progressSemantic(snap);
    const updated = {
      ...queued,
      page: sem.page, through_page: sem.through_page,
      prev_page: sem.prev_page ?? queued.prev_page ?? null,
      content_version: sem.content_version, device_label: sem.device_label ?? queued.device_label ?? null,
      payload_hash: progressPayloadHash(snap),
      base_revision: snap.base_revision ?? queued.base_revision ?? null,
      updated_at: nowSec(),
    };
    await putOne("ops", updated);
    return updated;
  }
  // blocked_by_prior で保留された op があれば、そこへ内容を寄せる（保存のたびに
  // held レコードが増殖しないように。レビュー r1 指摘）。version_changed 等の
  // 恒久保留は内容を固定したままにする
  const heldBlocked = agg.find((o) => o.state === "held" && o.hold_reason === "blocked_by_prior");
  if (heldBlocked) {
    const sem = progressSemantic(snap);
    const updated = {
      ...heldBlocked,
      page: sem.page, through_page: sem.through_page,
      prev_page: sem.prev_page ?? heldBlocked.prev_page ?? null,
      content_version: sem.content_version, device_label: sem.device_label ?? heldBlocked.device_label ?? null,
      payload_hash: progressPayloadHash(snap),
      base_revision: snap.base_revision ?? heldBlocked.base_revision ?? null,
      updated_at: nowSec(),
    };
    await putOne("ops", updated);
    return updated;
  }
  const blocked = agg.some((o) => o.state === "unknown" || o.state === "attribution" || o.state === "sending" || o.state === "held");
  const seq = await nextSeq();
  const opId = "op-" + (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${seq}`);
  const op = opFromSnap(snap, opId, seq, blocked ? "held" : "queued");
  if (blocked) op.hold_reason = "blocked_by_prior";
  await putOne("ops", op);
  return op;
}

/* 終端 op の予備記録（レビュー r3/r4 指摘）: held 化の IDB 書込みが失敗しても
   その op を送信対象から外し続けられるよう、localStorage にも op_id を残す。
   listProgressOps が読み取り時に重ねるため、IDB 側の state が古いままでも
   planFlush は held として扱い、件数表示も保留として数える（終端エラーの
   再送ループ防止。IDB と localStorage の両方が書けない場合は保存失敗として
   扱われ、op 自体はキューに残るため位置は失われない） */
const TERMINAL_OPS_KEY = "bookshelf.terminalOps";
// プロセス内の予備記録（レビュー r6 指摘）: 永続保存が両方失敗する状態でも、
// 少なくとも開いている間の再送は抑止する。永続側の記録が効く範囲は下記 base
// guard のとおりで、プロセス内は成功遷移時に明示的に消すため誤認が残らない
const terminalOpsMemory = new Set();
function loadTerminalOps() {
  try { return JSON.parse(localStorage.getItem(TERMINAL_OPS_KEY) || "{}") || {}; } catch (_) { return {}; }
}
function markTerminalOp(opId, reason, baseVersion) {
  terminalOpsMemory.add(opId);
  const m = loadTerminalOps();
  // base（記録時点の op の版数 _v）を一緒に残す: その後 IDB 側の更新が
  // 1回でも成功すれば _v が必ず増え、予備記録は自動で無効になる。
  // clearTerminalOp の書込み自体が失敗しても、古い予備記録が正常に解放された
  // op を held と誤認し続けないための guard（レビュー r5/r6 指摘）。
  // 既存の記録があっても最新の失敗で上書きする（古い base のままでは
  // 新しい予備記録が効かなくなるため）
  m[opId] = { r: reason || "held", b: baseVersion ?? 0 };
  try { localStorage.setItem(TERMINAL_OPS_KEY, JSON.stringify(m)); } catch (_) {}
}
function clearTerminalOp(opId) {
  terminalOpsMemory.delete(opId);
  const m = loadTerminalOps();
  if (opId in m) { delete m[opId]; try { localStorage.setItem(TERMINAL_OPS_KEY, JSON.stringify(m)); } catch (_) {} }
}

export async function listProgressOps(readerId = null) {
  const all = await getAll("ops");
  const terminal = loadTerminalOps();
  const overlaid = all.map((o) => {
    const t = terminal[o.op_id];
    // 予備記録が有効なのは「記録後に IDB 側が一度も更新されていない」間だけ
    // （プロセス内記録は成功遷移で明示的に消えるため無条件に効かせる）
    const marked = terminalOpsMemory.has(o.op_id) || (t && (o._v || 0) === t.b);
    return (marked && o.state !== "held")
      ? { ...o, state: "held", hold_reason: o.hold_reason || (t ? t.r : "held") }
      : o;
  });
  const filtered = readerId ? overlaid.filter((o) => o.reader_id === readerId) : overlaid;
  return compactOps(filtered).sort((a, b) => a.seq - b.seq);
}
export async function getProgressOp(opId) { return getOne("ops", opId); }
export async function updateProgressOp(opId, patch) {
  const cur = await getOne("ops", opId);
  if (!cur) return null;
  // _v は成功した更新のたびに必ず増える単調カウンタ（予備記録の base guard 用）
  const next = { ...cur, ...patch, updated_at: nowSec(), _v: (cur._v || 0) + 1 };
  try {
    await putOne("ops", next);
  } catch (e) {
    // held への遷移だけは、書込みが失敗しても送信対象から外し続ける
    if (patch.state === "held") markTerminalOp(opId, patch.hold_reason, cur._v || 0);
    throw e;
  }
  // held 以外へ正常に遷移したら予備記録は不要になる
  if (patch.state && patch.state !== "held") clearTerminalOp(opId);
  return next;
}
export async function removeProgressOp(opId) { await delOne("ops", opId); clearTerminalOp(opId); }

/* 付け替え（2026-12-15）: 本が再編で別 ID になった op を、現行本の ID・版へ付け替える。
   op_id は新規に発行する: サーバーの受理記録は op_id 全体で引かれ、意味内容（本・版）が
   変わると hash が食い違って OP_PAYLOAD_MISMATCH になるため、旧 op_id のままでは
   付け替え先でも受理されない。seq・位置・created_at は引き継ぎ、順序と内容を保つ。
   旧レコードの削除と新レコードの登録は同一トランザクションで行う（間に落ちても
   op が消えないように）。戻り値: 新しい op レコード（対象が無ければ null） */
export async function rebindProgressOp(opId, patch) {
  const cur = await getOne("ops", opId);
  if (!cur) return null;
  const next = {
    ...cur, ...patch,
    op_id: "op-" + (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${cur.seq}`),
    state: "queued", hold_reason: null, attempts: 0, last_error_kind: null,
    rebound_from_file_id: cur.file_id,
    updated_at: nowSec(),
  };
  next.payload_hash = progressPayloadHash(next);
  await tx(["ops"], "readwrite", (m) => { m.ops.delete(cur.op_id); m.ops.put(next); });
  clearTerminalOp(cur.op_id);
  return next;
}

/* 未送信件数の内訳（§3.2 pending 軸） */
export async function pendingCounts(readerId = null) {
  const ops = await listProgressOps(readerId);
  const counts = { queued: 0, unknown: 0, held: 0, attribution: 0, total: 0 };
  for (const o of ops) {
    if (o.state === "queued" || o.state === "sending") counts.queued += 1;
    else if (o.state === "unknown") counts.unknown += 1;
    else if (o.state === "held") counts.held += 1;
    else if (o.state === "attribution") counts.attribution += 1;
    counts.total += 1;
  }
  return counts;
}

/* held（保留）の理由別件数: 解消できず残る op を、設定タブの内訳で理由まで
   分かるようにするための読み取り（2026-12-15）。書き込みはしない。 */
export async function pendingHoldReasons(readerId = null) {
  const ops = await listProgressOps(readerId);
  const reasons = {};
  for (const o of ops) {
    if (o.state !== "held") continue;
    const r = o.hold_reason || "held";
    reasons[r] = (reasons[r] || 0) + 1;
  }
  return reasons;
}

/* held（保留）op の明細: 設定タブで「何が残っているか」を本・ページまで出すための
   読み取り（2026-12-15）。書き込みはしない。 */
export async function pendingHeldOps(readerId = null) {
  const ops = await listProgressOps(readerId);
  return ops.filter((o) => o.state === "held").map((o) => ({
    op_id: o.op_id, file_id: o.file_id, hold_reason: o.hold_reason || "held",
    book_title: o.book_title || null, page: o.page, through_page: o.through_page ?? o.page,
  }));
}

/* 旧形式（localStorage の読み手×本キー退避）からの移行（§5.1）:
   コピー → 件数検証 → 移行記録 → 旧形式の整理、の順で行う。
   op_id は退避内容から決定的に導出するため、再実行しても二重化しない。
   戻り値: { migrated, already, total }。旧形式の削除は呼び出し側が検証後に行う。 */
export async function migrateLegacyPending(legacyList, deviceScope) {
  const existing = await getAll("ops");
  const existingIds = new Set(existing.map((o) => o.op_id));
  const existingAggSem = new Set(existing.map((o) => `${o.reader_id}|${o.file_id}|${o.payload_hash}`));
  let migrated = 0, already = 0, invalid = 0;
  for (const snap of legacyList) {
    // 欠けた項目は「移行済み」に数えない（件数検証で成功扱いしない。レビュー r1 指摘）
    if (!snap || !snap.reader_id || !snap.file_id) { invalid++; continue; }
    const opId = deriveMigrationOpId(snap, deviceScope);
    const hash = progressPayloadHash(snap);
    if (existingIds.has(opId) || existingAggSem.has(`${snap.reader_id}|${snap.file_id}|${hash}`)) { already++; continue; }
    const seq = await nextSeq();
    await putOne("ops", opFromSnap(snap, opId, seq, "queued"));
    existingIds.add(opId);
    existingAggSem.add(`${snap.reader_id}|${snap.file_id}|${hash}`); // 同一バッチ内の重複も二重化しない
    migrated++;
  }
  // 移行記録（件数と時刻）。検証は呼び出し側で total と突き合わせる
  await putOne("meta", { key: "legacyMigration", value: { at: nowSec(), migrated, already, invalid, total: legacyList.length } });
  return { migrated, already, invalid, total: legacyList.length };
}

/* ---------- 送信の単一実行者（§5.2／§8-2） ---------- */
let sendInFlight = false;
export async function withSendLock(fn) {
  if (typeof navigator !== "undefined" && navigator.locks?.request) {
    return navigator.locks.request("bookshelf-progress-send", { ifAvailable: true }, async (lock) => {
      if (!lock) return { skipped: true };
      return { skipped: false, value: await fn() };
    }).then((r) => r.skipped ? { skipped: true } : r);
  }
  if (sendInFlight) return { skipped: true };
  sendInFlight = true;
  try { return { skipped: false, value: await fn() }; }
  finally { sendInFlight = false; }
}

/* ---------- 劣化観測の永続化（§3.4） ---------- */
/* 書き込み成功の観測（§3.4）: 進捗の送信が実際に成功したら write 軸を
   online に戻す。reader 側の通常保存からも呼ばれるため、観測の所有者で
   あるここに置く（レビュー r4 指摘: 復旧後も旧障害が残り続ける問題） */
export function markWriteHealthy() {
  const obs = loadHealthObservation();
  if (!obs) { saveHealthObservation({ read: "unknown", write: "online", auth: "unknown", kind: null, code: null, status: null, retryAfter: null }); return; }
  if (obs.write !== "online") saveHealthObservation({ ...obs, write: "online" });
}

/* 書き込み失敗の観測（§3.4）: 成功だけを記録すると、成功後に書き込み単独の
   障害（書き込み上限など）が起きても「書き込み: 正常」のまま残り、未送信
   件数の表示と矛盾する（レビュー r5 指摘）。write 軸だけを失敗種別で更新し、
   read 軸と理由（kind）は読み取り側の観測に委ねる */
export function markWriteUnhealthy(kind) {
  const write = axisStatus(kind);
  const obs = loadHealthObservation();
  // kind は読み取り軸の表示にも使われるため、書き込み側の失敗では立てない
  // （書き込みだけの timeout が「読み取り: 応答なし」と出るのを防ぐ。レビュー r6 指摘）
  if (!obs) { saveHealthObservation({ read: "unknown", write, auth: "unknown", kind: null, code: null, status: null, retryAfter: null }); return; }
  if (obs.write !== write) saveHealthObservation({ ...obs, write });
}

export function saveHealthObservation(obs) {
  try { localStorage.setItem(HEALTH_KEY, JSON.stringify({ ...obs, observed_at: nowSec() })); } catch (_) {}
}
export function loadHealthObservation() {
  try {
    const raw = localStorage.getItem(HEALTH_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (_) { return null; }
}
