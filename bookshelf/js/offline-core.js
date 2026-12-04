// オフライン保存の純関数（DOM・IDB・通信に触れない部分。node テスト対象）
// 設計の正本：design-v3 §37（ラウンド6）。保存単位は PDF 全件＋メタデータ＋閲覧スナップショット。
// 取得は Range 分割で再開可能にし、全件そろって版・サイズが一致した時だけ「保存済み」にする。

export const OFFLINE_LIMIT_BYTES = 300 * 1024 * 1024; // 1冊の目安上限（design-v2.2 系の取り決め）
export const CHUNK_SIZE = 1024 * 1024; // 1MiB ずつ取得し、途中分は IDB に残して再開できるようにする

// ファイル全体をチャンク計画に割る。size<=0 は空計画。
export function planChunks(size, chunkSize = CHUNK_SIZE) {
  const plan = [];
  if (!Number.isFinite(size) || size <= 0 || chunkSize <= 0) return plan;
  for (let start = 0, index = 0; start < size; start += chunkSize, index++) {
    plan.push({ index, start, end: Math.min(size, start + chunkSize) - 1 });
  }
  return plan;
}

// 取得済み index 集合に対して、まだ無いチャンクだけを返す（再開時の不足分）。
export function missingChunks(plan, doneIndexes) {
  const done = doneIndexes instanceof Set ? doneIndexes : new Set(doneIndexes || []);
  return plan.filter((c) => !done.has(c.index));
}

// バイト数の表示（端末保存まわりは MB 単位のざっくりした把握でよい）
export function formatBytes(n) {
  if (n == null || !Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// 保存レコードの状態判定（棚の現在状態と突き合わせる）
// - missing: 棚から消えた（missing_at）または棚一覧に無い
// - stale:   版が変わった（旧コピーは読めるが、新しい版の保存を促す）
// - ready:   そのまま読める
export function savedState(meta, shelfBook) {
  if (!meta) return "none";
  if (!shelfBook || shelfBook.missing_at != null) return "missing";
  if (shelfBook.content_version !== meta.content_version) return "stale";
  return "ready";
}
