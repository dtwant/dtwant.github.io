const MAX_URL = 8192;

// The source site moved from momon-ga.com to momon-ga.la (2026-12-09) with
// identical paths; the old host no longer resolves. Rewrite legacy book
// URLs wherever books enter the shelf (registration, backup import, sync
// merge, local load) so stored links keep opening.
export function migratedBookUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.hostname !== 'momon-ga.com') return String(value || '');
    url.hostname = 'momon-ga.la';
    return url.href;
  } catch { return String(value || ''); }
}

function withMigratedUrl(book) {
  const url = migratedBookUrl(book?.url);
  return url === book?.url ? book : { ...book, url, urlKey: url };
}

// Rewrite every legacy .com book URL in a shelf state. When `now` is given,
// changed books get that updatedAt so the sync merge prefers the migrated
// copy over an un-migrated one with the same timestamp.
export function migrateShelfUrls(state, now = null) {
  let changed = false;
  const books = (state.books || []).map(book => {
    const next = withMigratedUrl(book);
    if (next === book) return book;
    changed = true;
    return now ? { ...next, updatedAt: now } : next;
  });
  return changed ? { ...state, books } : state;
}

export function thumbnailUrl(value) {
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.href.length > MAX_URL || url.hostname === 'localhost' || url.hostname.endsWith('.local') || /^[\d.]+$/.test(url.hostname) || url.hostname.includes(':')) return '';
    return url.href;
  } catch { return ''; }
}

export function creatorLabel(book) {
  return [...new Set([...(book.authors || []), ...(book.circles || [])])].join(' / ');
}

// The shelf holds two collections in one state: manga (momon-ga) and
// video (njav). Books without a mode are manga, so every existing shelf
// keeps working unchanged.
export function bookMode(book) {
  return book?.mode === 'video' ? 'video' : 'manga';
}

// Videos are identified by the product code at the end of the page URL
// (…/ja/stsk-134). Used as the card sub-label and the placeholder cover
// text in video mode, where there is no author.
export function videoCode(book) {
  try {
    const segments = new URL(String(book?.url || '')).pathname.split('/').filter(Boolean);
    return segments[segments.length - 1] || '';
  } catch { return ''; }
}

export function subLabel(book) {
  return bookMode(book) === 'video' ? videoCode(book) : creatorLabel(book);
}

export function validateBook(input) {
  try {
    const url = new URL(String(input?.url || '').trim());
    if (!['http:', 'https:'].includes(url.protocol)) return { ok: false, error: 'URL must use HTTP(S)' };
    if (url.username || url.password) return { ok: false, error: 'URL credentials are not allowed' };
    if (url.href.length > MAX_URL) return { ok: false, error: 'URL is too long' };
    if (!String(input?.title || '').trim()) return { ok: false, error: 'title is required' };
    const authors = Array.isArray(input?.authors) ? input.authors.map((v) => String(v).trim()).filter(Boolean) : [];
    const circles = Array.isArray(input?.circles) ? input.circles.map(v => String(v).trim()).filter(Boolean) : [];
    // Authors are required for manga only; videos have no author field.
    if (bookMode(input) !== 'video' && !authors.length) return { ok: false, error: 'author is required' };
    if (input.thumbnailUrl && !thumbnailUrl(input.thumbnailUrl)) return { ok: false, error: 'thumbnail URL is invalid' };
    return { ok: true };
  } catch (_) {
    return { ok: false, error: 'URL is invalid' };
  }
}

export function normalizeBook(input, now = new Date().toISOString()) {
  const check = validateBook(input);
  if (!check.ok) throw new Error(check.error);
  const parsed = new URL(migratedBookUrl(String(input.url).trim()));
  const authors = [...new Set((input.authors || []).map((v) => String(v).trim()).filter(Boolean))];
  const circles = [...new Set((input.circles || []).map(v => String(v).trim()).filter(Boolean))];
  const tags = [...new Set((input.tags || []).map((v) => String(v).trim()).filter(Boolean))];
  return {
    ...input,
    id: input.id || crypto.randomUUID(), url: parsed.href, urlKey: parsed.href, mode: bookMode(input),
    title: String(input.title).trim(), authors, circles, thumbnailUrl: thumbnailUrl(input.thumbnailUrl), tags, favorite: Boolean(input.favorite),
    createdAt: input.createdAt || now, updatedAt: now, deletedAt: input.deletedAt || null,
  };
}

function cloneState(state) {
  return { ...state, books: [...(state.books || [])], openEvents: [...(state.openEvents || [])], recent: [...(state.recent || [])] };
}

export function addOpenEvent(state, bookId, openedAt = new Date().toISOString()) {
  const book = (state.books || []).find((item) => item.id === bookId && !item.deletedAt);
  if (!book) return state;
  const next = cloneState(state);
  next.openEvents.push({ id: crypto.randomUUID(), bookId, openedAt, updatedAt: openedAt, deletedAt: null });
  next.recent = [{ bookId, openedAt }, ...next.recent.filter((item) => item.bookId !== bookId)].slice(0, 6);
  return next;
}

export function recentBooks(state) {
  const byId = new Map((state.books || []).map((book) => [book.id, book]));
  return (state.recent || []).map((item) => byId.get(item.bookId)).filter(Boolean).filter((book) => !book.deletedAt);
}

export function rankBooks(state, { since = null, until = null } = {}) {
  const books = new Map((state.books || []).filter((book) => !book.deletedAt).map((book) => [book.id, book]));
  const rows = new Map();
  for (const event of state.openEvents || []) {
    if (event.deletedAt || !books.has(event.bookId)) continue;
    const time = Date.parse(event.openedAt);
    if (since !== null && time < since) continue;
    if (until !== null && time >= until) continue;
    const row = rows.get(event.bookId) || { book: books.get(event.bookId), count: 0, lastOpenedAt: event.openedAt };
    row.count += 1;
    if (event.openedAt > row.lastOpenedAt) row.lastOpenedAt = event.openedAt;
    rows.set(event.bookId, row);
  }
  return [...rows.values()].sort((a, b) => b.count - a.count || b.lastOpenedAt.localeCompare(a.lastOpenedAt) || a.book.title.localeCompare(b.book.title, 'ja') || a.book.id.localeCompare(b.book.id));
}

export function filterBooks(books, query) {
  const fold = value => String(value).normalize('NFKC').toLocaleLowerCase();
  const terms = fold(query || '').trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return [...books];
  return books.filter((book) => terms.every((term) => fold([book.title, book.url, ...(book.authors || []), ...(book.circles || []), ...(book.tags || [])].join('\u0000')).includes(term)));
}

export function filterBooksByTag(books, tag) {
  const target = String(tag || '').trim();
  return target ? books.filter(book => (book.tags || []).includes(target)) : [...books];
}

export function bookMatchesCreator(book, creator) {
  if (!creator || !creator.name) return true;
  const list = creator.kind === 'circle' ? (book.circles || []) : (book.authors || []);
  return list.includes(creator.name);
}

export function lastOpenedByBook(state) {
  const latest = {};
  for (const event of state.openEvents || []) {
    if (!latest[event.bookId] || event.openedAt > latest[event.bookId]) latest[event.bookId] = event.openedAt;
  }
  return latest;
}

// Short freshness label for "last opened" timestamps: 今日 / 昨日 / N日前 / M/D.
export function formatShelfDate(iso, now = new Date()) {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return '';
  const startOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOfDay(now) - startOfDay(then)) / 86400000);
  if (days <= 0) return '今日';
  if (days === 1) return '昨日';
  if (days < 30) return `${days}日前`;
  return then.getFullYear() === now.getFullYear()
    ? `${then.getMonth() + 1}/${then.getDate()}`
    : `${then.getFullYear()}/${then.getMonth() + 1}/${then.getDate()}`;
}

// Author index for the authors view: one entry per distinct author name
// (a book with several authors counts for each), representative books
// ordered favorites-first then newest, for the cover stack.
export function authorIndex(books) {
  const byName = new Map();
  for (const book of books) {
    if (book.deletedAt) continue;
    for (const name of book.authors || []) {
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push(book);
    }
  }
  return [...byName.entries()].map(([name, list]) => {
    const covers = [...list].sort((a, b) =>
      Number(b.favorite) - Number(a.favorite) || b.createdAt.localeCompare(a.createdAt));
    const latest = [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    return { name, count: list.length, books: covers, latestTitle: latest?.title || '', latestCreatedAt: latest?.createdAt || '' };
  });
}

export function sortAuthorIndex(index, mode) {
  const list = [...index];
  if (mode === 'kana') return list.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
  if (mode === 'recent') return list.sort((a, b) => b.latestCreatedAt.localeCompare(a.latestCreatedAt) || b.count - a.count);
  return list.sort((a, b) => b.count - a.count || b.latestCreatedAt.localeCompare(a.latestCreatedAt));
}

export function filterAuthors(index, query) {
  const fold = value => String(value).normalize('NFKC').toLocaleLowerCase();
  const terms = fold(query).split(/\s+/).filter(Boolean);
  if (!terms.length) return index;
  return index.filter(entry => terms.every(term => fold(entry.name).includes(term)));
}

export function groupBooksByAuthor(books) {
  const groups = new Map();
  for (const book of books) {
    const author = String(book.authors?.[0] || '').trim() || '作者未設定';
    if (!groups.has(author)) groups.set(author, []);
    groups.get(author).push(book);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a === '作者未設定' ? -1 : b === '作者未設定' ? 1 : a.localeCompare(b, 'ja'))
    .map(([author, groupedBooks]) => ({ author, books: groupedBooks }));
}

// Validate the complete backup before returning a new state. Never replace the current shelf.
export function mergeBackup(current, incoming) {
  const validDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
  if (incoming?.schema !== 'dt-private-shelf' || incoming.version !== 1 || !Array.isArray(incoming.books)) throw new Error('本棚のバックアップではありません。');
  for (const book of incoming.books) {
    if (book?.circles !== undefined && (!Array.isArray(book.circles) || !book.circles.every(v => typeof v === 'string'))) throw new Error('サークルデータが正しくありません。');
    if (!book || typeof book.id !== 'string' || !book.id || !Array.isArray(book.authors) || !Array.isArray(book.tags) || ![...book.authors, ...book.tags].every(v => typeof v === 'string') || !validateBook(book).ok || !validDate(book.createdAt) || !validDate(book.updatedAt) || (book.deletedAt !== null && !validDate(book.deletedAt))) throw new Error('作品データが正しくありません。');
  }
  for (const key of ['openEvents', 'recent', 'vocabulary']) if (incoming[key] !== undefined && !Array.isArray(incoming[key])) throw new Error('バックアップの形式が正しくありません。');
  for (const event of incoming.openEvents || []) if (!event || typeof event.id !== 'string' || typeof event.bookId !== 'string' || !validDate(event.openedAt) || !validDate(event.updatedAt) || (event.deletedAt !== null && !validDate(event.deletedAt))) throw new Error('閲覧記録が正しくありません。');
  for (const item of incoming.recent || []) if (!item || typeof item.bookId !== 'string' || !validDate(item.openedAt)) throw new Error('履歴が正しくありません。');
  for (const item of incoming.vocabulary || []) if (!item || !['author', 'circle', 'tag'].includes(item.kind) || typeof item.label !== 'string' || typeof item.id !== 'string') throw new Error('候補データが正しくありません。');
  const merge = (first, second) => {
    const byId = new Map(first.map(item => [item.id, item]));
    for (const item of second) {
      const existing = byId.get(item.id);
      if (!existing || Date.parse(item.updatedAt || item.createdAt) > Date.parse(existing.updatedAt || existing.createdAt)) byId.set(item.id, item);
    }
    return [...byId.values()];
  };
  const books = merge((current.books || []).map(withMigratedUrl), incoming.books.map(b => { const migrated = withMigratedUrl(b); return { ...migrated, urlKey: new URL(migrated.url).href }; }));
  const recent = new Map();
  for (const item of [...(current.recent || []), ...(incoming.recent || [])]) {
    if (!recent.has(item.bookId) || Date.parse(item.openedAt) > Date.parse(recent.get(item.bookId).openedAt)) recent.set(item.bookId, item);
  }
  return { ...current, books, openEvents: merge(current.openEvents || [], incoming.openEvents || []), vocabulary: merge(current.vocabulary || [], incoming.vocabulary || []), recent: [...recent.values()].filter(r => books.some(b => b.id === r.bookId && !b.deletedAt)).sort((a, b) => Date.parse(b.openedAt) - Date.parse(a.openedAt)).slice(0, 6) };
}

export function emptyState() {
  return { schema: 'dt-private-shelf', version: 1, books: [], vocabulary: [], recent: [], openEvents: [] };
}

// --- D1 sync record mapping -------------------------------------------------
// The shelf lives locally in IndexedDB (database dt_private_shelf_v1, store
// "state", key "current", value { id: 'current', value: <shelf state> }).
// On the sync Worker it is one record in the dt-world-d1-record format used
// by every other tool, so daily backups / restores understand it as-is.
export const SHELF_SYNC_APP_KEY = 'private_shelf';
export const SHELF_RECORD_KEY = 'indexedDB:dt_private_shelf_v1/state/"current"';

export function wrapShelfState(state) {
  return {
    schema: 'dt-world-d1-record', version: 1, kind: 'indexedDB',
    database: { name: 'dt_private_shelf_v1', version: 1 },
    store: { name: 'state', keyPath: 'id' },
    entry: { key: 'current', value: { id: 'current', value: state } },
  };
}

export function unwrapShelfState(payload) {
  const state = payload?.entry?.value?.value;
  if (!state || state.schema !== 'dt-private-shelf' || state.version !== 1 || !Array.isArray(state.books)) return null;
  return state;
}

export function stableShelfStringify(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableShelfStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableShelfStringify(value[key])}`).join(',')}}`;
}

export function shelfStatesEqual(a, b) {
  return stableShelfStringify(a) === stableShelfStringify(b);
}

// Small FNV-1a fingerprint used only to notice local changes between syncs.
export function shelfStateFingerprint(state) {
  const text = stableShelfStringify(state);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${text.length}:${(hash >>> 0).toString(16)}`;
}

export function shelfHasContent(state) {
  return Boolean(state && ((state.books || []).length || (state.openEvents || []).length || (state.vocabulary || []).length));
}
