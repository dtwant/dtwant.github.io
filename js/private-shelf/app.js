import { addOpenEvent, authorIndex, bookMatchesCreator, bookMode, creatorLabel, filterAuthors, filterBooks, filterBooksByTag, formatShelfDate, groupBooksByAuthor, lastOpenedByBook, mergeBackup, migrateShelfUrls, normalizeBook, rankBooks, recentBooks, sortAuthorIndex, subLabel, thumbnailUrl, videoCode } from './core.js';
import { exportState, loadState, saveState } from './store.js';
import { createShelfSync, setSyncEnabled, syncConfig, syncEnabled, syncMeta } from './sync.js';

const root = document.querySelector('[data-private-shelf]');
const $ = selector => root.querySelector(selector);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const paths = {
  shelf: '<rect x="3" y="4" width="5" height="16" rx="1"/><rect x="10" y="4" width="5" height="16" rx="1"/><path d="m17 5 4-1 3 15-4 1z"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  heart: '<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8Z"/>',
  ranking: '<path d="M5 20V13M12 20V4M19 20V9"/>',
  author: '<circle cx="12" cy="8" r="3.6"/><path d="M5.5 19.5c1.1-3.3 3.6-5 6.5-5s5.4 1.7 6.5 5"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  arrow: '<path d="M5 12h14m-5-5 5 5-5 5"/>',
};
const icon = name => `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || paths.shelf}</svg>`;

// Isolate the app from article typography and the hidden site's focus order.
document.body.append(root);
document.body.classList.add('ps-page');
for (const child of document.body.children) if (child !== root && !['SCRIPT', 'LINK', 'STYLE'].includes(child.tagName)) child.inert = true;
root.querySelectorAll('[data-icon]').forEach(el => { el.innerHTML = icon(el.dataset.icon); });
$('#ps-settings').innerHTML = icon('more');
$('#ps-search-icon').innerHTML = icon('search');

let state = await loadState();
// One-time domain migration (momon-ga.com -> momon-ga.la): rewrite any
// legacy URLs still held locally and persist them before the first sync,
// with a fresh updatedAt so the migrated copies win the sync merge.
{
  const migrated = migrateShelfUrls(state, new Date().toISOString());
  if (migrated !== state) { state = migrated; await saveState(state); }
}
const COLUMNS_KEY = 'dt_private_shelf_columns_v1';
function savedColumns() {
  try { const v = localStorage.getItem(COLUMNS_KEY); return v === '3' || v === '4' ? Number(v) : 2; } catch { return 2; }
}
const MODE_KEY = 'dt_private_shelf_mode_v1';
function savedMode() {
  try { return localStorage.getItem(MODE_KEY) === 'video' ? 'video' : 'manga'; } catch { return 'manga'; }
}
let mode = savedMode();
let view = 'shelf', query = '', tag = '', sort = 'new', period = 'all', columns = savedColumns(), creatorFilter = null, authorSort = 'count';
let busy = false, openLock = false, toastTimer, returnFocus;
const titles = { shelf: '本棚', authors: '著者', favorites: 'お気に入り', ranking: 'よく読む作品' };
const liveBooks = () => state.books.filter(b => !b.deletedAt);
const modeBooks = () => liveBooks().filter(b => bookMode(b) === mode);
// Video covers are landscape stills, so the 4-column cover-only grid does
// not apply there; the stored column choice itself is left untouched.
const effColumns = () => (mode === 'video' && columns === 4 ? 3 : columns);
const syncLabels = { off: '同期オフ', unconfigured: '同期未設定', syncing: '同期中', synced: '同期済み', error: '同期エラー' };
function renderSyncBadge(status) {
  const badge = $('#ps-sync');
  if (!badge) return;
  badge.dataset.status = status;
  $('#ps-sync-label').textContent = syncLabels[status] || '同期';
}
let shelfSync = createShelfSync({
  getState: () => state,
  applyRemote: async next => { await saveState(next); state = next; },
  onStatus: status => renderSyncBadge(status),
});
function toast(message, action = null) {
  clearTimeout(toastTimer);
  const el = $('.ps-toast');
  el.textContent = '';
  const text = document.createElement('span');
  text.textContent = message;
  el.append(text);
  if (action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ps-toast-action';
    button.textContent = action.label;
    button.onclick = async () => { clearTimeout(toastTimer); el.hidden = true; await action.run(); };
    el.append(button);
  }
  el.hidden = false;
  toastTimer = setTimeout(() => { el.hidden = true; }, action ? 8000 : 3500);
}
async function commit(next) {
  await saveState(next);
  state = next;
  shelfSync?.schedulePush();
}
function tone(book) { return [...book.id].reduce((sum, c) => sum + c.codePointAt(0), 0) % 5; }
// Shelf metadata is fetched through the user's own sync Worker; the key never leaves this request header.
// njav is the exception: its bot wall refuses server-side fetches, and the
// reader-proxy fallback is rate-limited per IP (20/min anonymous), so from
// the Worker's shared egress it is usually already exhausted (verified
// 2026-12-23: repeated 429s). The same proxy answers CORS requests, so for
// njav/missav URLs the browser asks it directly from the user's own IP
// first; the Worker route stays as the fallback, and the add form's
// provisional code+poster fill covers both failing.
function njavReaderTarget(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (!['njavtv.com', 'missav.live'].includes(parsed.hostname)) return null;
  if (!/^\/(?:dm\d+\/)?ja\/[a-z0-9][a-z0-9-]*\/?$/i.test(parsed.pathname)) return null;
  return `https://njavtv.com${parsed.pathname}`;
}
async function fetchNjavViaReader(url) {
  const target = njavReaderTarget(url);
  if (!target) throw new Error('unsupported_metadata_url');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(`https://r.jina.ai/${target}`, { headers: { Accept: 'text/plain' }, signal: controller.signal, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!response.ok) throw new Error('metadata_unavailable');
    const text = await response.text();
    const titleMatch = text.match(/^Title:[ \t]*(.+)$/m);
    let title = titleMatch ? titleMatch[1].trim() : '';
    const suffix = title.match(/^(.*?)\s*[|｜]\s*[^|｜]*njav[^|｜]*$/i);
    if (suffix) title = suffix[1].trim();
    if (!title || /just a moment/i.test(title)) throw new Error('metadata_not_found');
    const code = videoCode({ url: target });
    const imageMatch = text.match(/https:\/\/d\.surrit\.com\/[a-z0-9-]+\/cover\.jpg/i);
    return { title: title.slice(0, 200), authors: [], circles: [], thumbnailUrl: thumbnailUrl(imageMatch?.[0] || (code ? `https://d.surrit.com/${code.toLowerCase()}/cover.jpg` : '')) };
  } finally { clearTimeout(timer); }
}
async function fetchMetadata(url) {
  if (njavReaderTarget(url)) {
    try { return await fetchNjavViaReader(url); } catch { /* fall through to the Worker route */ }
  }
  let base = '', key = '';
  try { base = localStorage.getItem('dt_sync_gateway_url') || ''; key = localStorage.getItem('dt_sync_gateway_key') || ''; } catch {}
  if (!/^https:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(base) || key.length < 32) throw new Error('metadata_not_configured');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    // Keep this under the existing public D1 app path. The Worker host is
    // protected by Access; this path is the deliberate browser-facing bypass
    // and is still guarded by X-DT-Sync-Key inside the Worker.
    const response = await fetch(`${base.replace(/\/+$/, '')}/v1/apps/private-shelf/metadata`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DT-Sync-Key': key }, body: JSON.stringify({ url }), signal: controller.signal, cache: 'no-store', credentials: 'omit' });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(response.status === 401 ? 'unauthorized' : data?.error || 'metadata_unavailable');
    const names = value => Array.isArray(value) ? value.filter(v => typeof v === 'string').map(v => v.trim().slice(0, 100)).filter(Boolean).slice(0, 10) : [];
    return { title: typeof data?.title === 'string' ? data.title.trim().slice(0, 200) : '', authors: names(data?.authors), circles: names(data?.circles), thumbnailUrl: thumbnailUrl(data?.thumbnailUrl) };
  } finally { clearTimeout(timer); }
}
function creatorLinks(book) {
  const link = (kind, name) => `<button type="button" class="ps-creator-link" data-creator-kind="${kind}" data-creator-name="${esc(name)}" aria-label="${kind === 'circle' ? 'サークル' : '著者'} ${esc(name)} の作品だけを表示">${esc(name)}</button>`;
  const parts = [];
  if ((book.circles || []).length) parts.push(book.circles.map(c => link('circle', c)).join('、'));
  if ((book.authors || []).length) parts.push(book.authors.map(a => link('author', a)).join('、'));
  return parts.join(' <span class="ps-creator-sep" aria-hidden="true">/</span> ');
}
function card(book) {
  const thumb = thumbnailUrl(book.thumbnailUrl);
  const video = bookMode(book) === 'video';
  // Video covers without a fetched still show the product code in large
  // type instead of the title art; the still replaces it after the first
  // open fetches one (see openBook).
  const coverInner = video && !thumb
    ? `<span class="ps-cover-code">${esc(videoCode(book))}</span><span class="ps-cover-bottom">${esc(book.title)}</span>`
    : `<span class="ps-cover-rule"></span><span class="ps-cover-title">${esc(book.title)}</span><span class="ps-cover-bottom">${esc(subLabel(book))}</span>`;
  return `<article class="ps-card">
    <button class="ps-card-open" data-open="${esc(book.id)}" aria-label="${esc(book.title)}を読む">
      <span class="ps-cover ps-tone-${tone(book)}">${coverInner}${thumb ? `<img class="ps-thumbnail" src="${esc(thumb)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ''}${book.favorite ? `<span class="ps-fav-badge" aria-hidden="true">${icon('heart')}</span>` : ''}</span>
    </button>
    <div class="ps-card-meta"><button type="button" class="ps-book-title" data-open="${esc(book.id)}"><span class="ps-book-title-text">${esc(book.title)}</span></button>${video ? `<span class="ps-author ps-code">${esc(videoCode(book))}</span>` : `<span class="ps-author">${creatorLinks(book)}</span>`}</div>
    <div class="ps-card-actions"><span class="ps-card-tag">${esc(book.tags[0] || 'タグなし')}</span><button class="ps-icon-button ps-fav${book.favorite ? ' is-favorite' : ''}" data-fav="${esc(book.id)}" aria-label="${esc(book.title)}のお気に入り" aria-pressed="${book.favorite}">${icon('heart')}</button><button class="ps-icon-button" data-edit="${esc(book.id)}" aria-label="${esc(book.title)}を編集">${icon('more')}</button></div>
  </article>`;
}
function empty(title, description, action = '') {
  return `<div class="ps-empty"><span class="ps-empty-icon">${icon(view === 'favorites' ? 'heart' : 'shelf')}</span><h2>${title}</h2><p>${description}</p>${action}</div>`;
}
function libraryGrid(books) {
  return `<div class="ps-grid ps-grid-${effColumns()}">${books.map(card).join('')}</div>`;
}
function authorSections(books) {
  const groups = groupBooksByAuthor(books);
  return groups.map((group, index) => `<section class="ps-author-group" aria-labelledby="ps-author-${index}"><div class="ps-author-group-head"><h3 id="ps-author-${index}">${esc(group.author)}</h3><span>${group.books.length}作品</span></div>${libraryGrid(group.books)}</section>`).join('');
}
function render() {
  if (mode === 'video' && view === 'authors') view = 'shelf';
  root.dataset.mode = mode;
  root.querySelectorAll('[data-mode]').forEach(el => { const active = el.dataset.mode === mode; el.classList.toggle('is-active', active); el.setAttribute('aria-pressed', String(active)); });
  $('.ps-content').setAttribute('aria-label', titles[view]);
  root.querySelectorAll('[data-view]').forEach(el => { el.classList.toggle('is-active', el.dataset.view === view); el.setAttribute('aria-current', el.dataset.view === view ? 'page' : 'false'); });
  $('.ps-search-wrap').hidden = view === 'ranking';
  $('#ps-search').placeholder = view === 'authors' ? '著者名で絞り込み…' : mode === 'video' ? 'タイトル・品番・タグで探す' : 'タイトル・著者・タグで探す';
  $('#ps-clear').hidden = !query;
  let books = filterBooks(modeBooks().filter(b => view !== 'favorites' || b.favorite), query);
  books = filterBooksByTag(books, tag);
  if (creatorFilter) books = books.filter(b => bookMatchesCreator(b, creatorFilter));
  books.sort(sort === 'title' ? (a, b) => a.title.localeCompare(b.title, 'ja') : (a, b) => b.createdAt.localeCompare(a.createdAt));
  if (view === 'ranking') {
    const now = new Date();
    const since = period === 'week' ? now.getTime() - 7 * 86400000 : period === 'month' ? new Date(now.getFullYear(), now.getMonth(), 1).getTime() : null;
    const rows = rankBooks(state, { since }).filter(row => bookMode(row.book) === mode);
    const lastOpened = lastOpenedByBook(state);
    let rank = 0;
    $('#ps-results').innerHTML = `<div class="ps-period" aria-label="集計期間">${[['all', 'すべて'], ['month', '今月'], ['week', '7日間']].map(([key, label]) => `<button data-period="${key}" aria-pressed="${period === key}">${label}</button>`).join('')}</div><p class="ps-ranking-note">作品を開いた回数で集計</p>${rows.length ? `<div class="ps-ranking">${rows.map((row, i) => { if (!i || row.count !== rows[i - 1].count) rank = i + 1; const thumb = thumbnailUrl(row.book.thumbnailUrl); const last = lastOpened[row.book.id]; return `<button class="ps-rank-row" data-open="${esc(row.book.id)}"><b class="ps-rank-number">${String(rank).padStart(2, '0')}</b><span class="ps-rank-book ps-tone-${tone(row.book)}" aria-hidden="true">${icon('shelf')}${thumb ? `<img class="ps-rank-thumbnail" src="${esc(thumb)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ''}</span><span class="ps-rank-info"><strong>${esc(row.book.title)}</strong><small>${esc(subLabel(row.book))}${last ? ` ・ 最終 ${esc(formatShelfDate(last))}` : ''}</small></span><span class="ps-rank-count">${row.count}<small>回</small></span></button>`; }).join('')}</div>` : empty('ランキングは空です', '作品を開くと回数が記録されます。')}`;
    return;
  }
  if (view === 'authors') {
    const index = sortAuthorIndex(filterAuthors(authorIndex(modeBooks()), query), authorSort);
    const all = authorIndex(modeBooks());
    if (!all.length) {
      $('#ps-results').innerHTML = empty('著者が登録された本がまだありません', '作品を追加すると、ここに著者が並びます。', '<button class="ps-primary" data-add>作品を追加</button>');
      return;
    }
    $('#ps-results').innerHTML = `<div class="ps-period ps-author-sort" aria-label="著者の並び順">${[['count', '冊数順'], ['kana', '五十音順'], ['recent', '最近追加順']].map(([key, label]) => `<button data-author-sort="${key}" aria-pressed="${authorSort === key}">${label}</button>`).join('')}</div>
    ${index.length ? `<div class="ps-authors">${index.map(entry => `<button class="ps-author-row" data-author-open="${esc(entry.name)}"><span class="ps-author-stack" aria-hidden="true">${entry.books.slice(0, 3).map(b => { const thumb = thumbnailUrl(b.thumbnailUrl); return `<span class="ps-author-cover ps-tone-${tone(b)}">${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : `<span>${esc([...b.title][0] || '')}</span>`}</span>`; }).join('')}</span><span class="ps-author-info"><strong>${esc(entry.name)}</strong><small>${esc(entry.latestTitle)}</small></span><span class="ps-author-count">${entry.count}<small>冊</small></span></button>`).join('')}</div>` : empty('一致する著者はいません', `「${query}」に一致する著者はいません。`, '<button class="ps-secondary" id="ps-author-clear">絞り込みを解除</button>')}`;
    const clearButton = $('#ps-author-clear');
    if (clearButton) clearButton.onclick = () => { query = ''; $('#ps-search').value = ''; render(); };
    return;
  }
  if (!modeBooks().length) {
    $('#ps-results').innerHTML = mode === 'video'
      ? empty('動画はまだありません', '作品のURLを追加してください。', '<button class="ps-primary" data-add>作品を追加</button>')
      : empty('本棚は空です', '作品のURLを追加してください。', '<button class="ps-primary" data-add>作品を追加</button>');
    return;
  }
  const recent = view === 'shelf' && !query && !tag && !creatorFilter ? recentBooks(state).filter(b => bookMode(b) === mode).slice(0, 6) : [];
  const recentOpenedAt = Object.fromEntries((state.recent || []).map(r => [r.bookId, r.openedAt]));
  const tags = [...new Set(modeBooks().flatMap(b => b.tags))].sort((a, b) => a.localeCompare(b, 'ja'));
  $('#ps-results').innerHTML = `${recent.length ? `<section class="ps-recent-section"><div class="ps-section-head"><h2>最近読んだ作品</h2><span>最新${recent.length}件</span></div><div class="ps-recent">${recent.map((b, i) => { const thumb = thumbnailUrl(b.thumbnailUrl); const opened = recentOpenedAt[b.id]; return `<button class="ps-recent-item" data-open="${esc(b.id)}"><span class="ps-recent-cover ps-tone-${tone(b)}">${thumb ? `<img class="ps-recent-thumb" src="${esc(thumb)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : String(i + 1).padStart(2, '0')}</span><span><strong>${esc(b.title)}</strong><small>${esc(subLabel(b))}${opened ? ` ・ ${esc(formatShelfDate(opened))}` : ''}</small></span></button>`; }).join('')}</div></section>` : ''}
    ${tags.length ? `<section class="ps-tag-filter" aria-label="タグで絞り込み"><div class="ps-section-head"><h2>タグで絞り込み</h2><span>${tag ? `選択中: ${esc(tag)}` : 'すべて'}</span></div><div class="ps-tags"><button data-tag="" aria-pressed="${!tag}">すべて</button>${tags.map(t => `<button data-tag="${esc(t)}" aria-pressed="${tag === t}">${esc(t)}</button>`).join('')}</div></section>` : ''}
    ${creatorFilter ? `<div class="ps-filter-chip"><span>${creatorFilter.kind === 'circle' ? 'サークル' : '著者'}「${esc(creatorFilter.name)}」で絞り込み中</span><button type="button" data-clear-creator>解除</button></div>` : ''}
    <div class="ps-section-head ps-library-head"><h2>${query || tag || creatorFilter ? '検索結果' : view === 'favorites' ? 'お気に入り' : 'すべての作品'}<span class="ps-total">${books.length}</span></h2><select id="ps-sort" aria-label="並び順"><option value="new" ${sort === 'new' ? 'selected' : ''}>追加した順</option><option value="title" ${sort === 'title' ? 'selected' : ''}>タイトル順</option>${mode === 'manga' ? `<option value="author" ${sort === 'author' ? 'selected' : ''}>作者順</option>` : ''}</select></div>
    ${books.length ? sort === 'author' && mode === 'manga' ? authorSections(books) : libraryGrid(books) : empty(view === 'favorites' && !query && !tag && !creatorFilter ? 'お気に入りはありません' : '作品が見つかりません', view === 'favorites' && !query && !tag && !creatorFilter ? '作品のハートから追加できます。' : '別の言葉やタグで探してみてください。')}`;
}
function cleanupSheet() {
  // Undo the non-modal sheet scaffolding (own backdrop + inert background).
  // Idempotent: also runs from the dialog's close event.
  $('#ps-sheet-backdrop').hidden = true;
  for (const el of [$('.ps-topbar'), $('.ps-content'), $('.ps-dock')]) if (el) el.inert = false;
  $('#ps-dialog').classList.remove('ps-dialog-nonmodal');
}
function closeSheet() {
  const dialog = $('#ps-dialog');
  if (dialog.open) dialog.close();
  cleanupSheet();
  if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
  else $('#ps-add').focus({ preventScroll: true });
}
function requestSheetClose() {
  const dialog = $('#ps-dialog');
  if (!dialog.open) return;
  const event = new Event('cancel', { cancelable: true });
  dialog.dispatchEvent(event);
  // A modal closes itself after an unprevented cancel; a sheet opened with
  // show() does not, so close it here when no handler stepped in. A handler
  // that closes the sheet itself (the form's dirty-check) prevents the
  // default, which makes this a no-op.
  if (!event.defaultPrevented && dialog.open) closeSheet();
}
function showSheet(html, { nonModal = false } = {}) {
  returnFocus = document.activeElement;
  const dialog = $('#ps-dialog');
  dialog.innerHTML = html;
  if (nonModal) {
    // Trial (2026-12-19): iOS shows its paste-confirmation pill for
    // navigator.clipboard.readText(), but the pill is not tappable while the
    // sheet sits in the top layer via showModal() — the read promise never
    // settles. Open sheets with show() instead and rebuild the modal
    // behaviour by hand: own backdrop, inert background, Esc and backdrop
    // taps routed through the sheet's existing cancel handler.
    dialog.classList.add('ps-dialog-nonmodal');
    $('#ps-sheet-backdrop').hidden = false;
    for (const el of [$('.ps-topbar'), $('.ps-content'), $('.ps-dock')]) if (el) el.inert = true;
    dialog.onkeydown = e => { if (e.key === 'Escape') { e.preventDefault(); requestSheetClose(); } };
    dialog.show();
    // show() leaves focus on the (now inert) invoker; move it into the sheet
    // like showModal() would, or Esc and keyboard use never reach the sheet.
    dialog.querySelector('button, [href], input, select, textarea')?.focus({ preventScroll: true });
  } else {
    dialog.onkeydown = null;
    dialog.showModal();
  }
  dialog.scrollTop = 0;
}
$('#ps-dialog').addEventListener('close', cleanupSheet);
$('#ps-sheet-backdrop').onclick = () => requestSheetClose();
function openForm(book = null) {
  const split = value => value.split(/[,、\n]/).map(v => v.trim()).filter(Boolean);
  const formMode = book ? bookMode(book) : mode;
  const videoForm = formMode === 'video';
  showSheet(`<form id="ps-form" class="ps-sheet"><header class="ps-sheet-head"><div><p class="ps-eyebrow">${book ? 'EDIT BOOK' : 'ADD TO SHELF'}</p><h2 id="ps-sheet-title">${book ? '作品を編集' : videoForm ? '動画を追加' : '本棚に追加'}</h2></div><button type="button" class="ps-icon-button" data-cancel aria-label="閉じる">${icon('close')}</button></header><div class="ps-sheet-body">
    <label for="ps-url">作品のURL <small>必須</small></label><div class="ps-url-row"><input id="ps-url" name="url" type="url" required placeholder="https://…" value="${esc(book?.url || '')}" autocomplete="off"><button type="button" id="ps-paste">貼付け</button><button type="button" id="ps-fetch">取得</button></div><p class="ps-field-hint" id="ps-fetch-status" role="status" hidden></p>
    <label for="ps-title">タイトル <small>必須</small></label><input id="ps-title" name="title" required maxlength="200" value="${esc(book?.title || '')}" placeholder="作品名を入力">
    ${videoForm ? '' : `<label for="ps-authors">著者 <small>必須</small></label><input id="ps-authors" name="authors" required value="${esc(book?.authors.join(', ') || '')}" placeholder="名前を入力すると候補が出ます" autocomplete="off"><div class="ps-suggestions" id="ps-authors-suggestions"></div>
    <label for="ps-circles">サークル <small>任意</small></label><input id="ps-circles" name="circles" value="${esc((book?.circles || []).join(', '))}" placeholder="サークル名" autocomplete="off"><div class="ps-suggestions" id="ps-circles-suggestions"></div>`}
    <label for="ps-tags">タグ <small>任意</small></label><input id="ps-tags" name="tags" value="${esc(book?.tags.join(', ') || '')}" placeholder="恋愛、あとで読む…" autocomplete="off"><div class="ps-suggestions" id="ps-tags-suggestions"></div><div class="ps-tag-chips" id="ps-tags-chips" aria-label="使ったことのあるタグ"></div><p class="ps-field-hint">${videoForm ? 'タグは「、」か「,」で複数追加できます。タグは下のチップからも選べます。' : '著者・タグは「、」か「,」で複数追加できます。タグは下のチップからも選べます。'}</p>
    <p class="ps-error" role="alert" hidden></p>${book ? '<button type="button" class="ps-danger" id="ps-delete">この作品を削除</button>' : ''}</div><footer class="ps-sheet-footer"><button type="button" class="ps-secondary" data-cancel>キャンセル</button><button type="submit" class="ps-primary" data-save>${book ? '変更を保存' : '本棚に追加'}</button></footer></form>`, { nonModal: true });
  const form = $('#ps-form');
  const initial = JSON.stringify([...new FormData(form)]);
  const cancel = () => { if (busy) return; if (JSON.stringify([...new FormData(form)]) !== initial && !confirm('入力中の内容を破棄しますか？')) return; closeSheet(); };
  form.querySelectorAll('[data-cancel]').forEach(b => b.onclick = cancel);
  $('#ps-dialog').oncancel = e => { e.preventDefault(); cancel(); };
  form.querySelector('[data-cancel]').focus();
  for (const field of ['authors', 'circles', 'tags']) {
    const input = form.elements[field];
    if (!input) continue;
    const suggestions = () => {
      const terms = input.value.split(/[,、\n]/);
      const prefix = terms.pop().trim().normalize('NFKC').toLocaleLowerCase();
      const kind = field === 'authors' ? 'author' : field === 'circles' ? 'circle' : 'tag';
      const values = [...new Set([...state.books.flatMap(b => b[field] || []), ...(state.vocabulary || []).filter(v => v.kind === kind).map(v => v.label)])];
      $(`#ps-${field}-suggestions`).innerHTML = prefix ? values.filter(v => v.normalize('NFKC').toLocaleLowerCase().includes(prefix) && !terms.map(t => t.trim()).includes(v)).slice(0, 6).map(v => `<button type="button" data-suggest="${field}" data-value="${esc(v)}">${esc(v)}</button>`).join('') : '';
    };
    input.oninput = suggestions;
    $(`#ps-${field}-suggestions`).onclick = e => {
      const button = e.target.closest('[data-suggest]');
      if (!button) return;
      const terms = input.value.split(/[,、\n]/); terms.pop(); terms.push(button.dataset.value);
      input.value = terms.map(t => t.trim()).filter(Boolean).join(', ') + ', ';
      suggestions(); input.focus();
    };
  }
  // One-tap tag chips: every tag already used in the library, toggled in/out
  // of the tags input without typing.
  const tagInput = form.elements.tags;
  const allTags = [...new Set(state.books.filter(b => bookMode(b) === formMode).flatMap(b => b.tags || []))].sort((a, b) => a.localeCompare(b, 'ja'));
  const renderTagChips = () => {
    const selected = tagInput.value.split(/[,、\n]/).map(v => v.trim()).filter(Boolean);
    $('#ps-tags-chips').innerHTML = allTags.map(t => `<button type="button" data-tag-chip="${esc(t)}" aria-pressed="${selected.includes(t)}">${esc(t)}</button>`).join('');
  };
  if (allTags.length) {
    renderTagChips();
    tagInput.addEventListener('input', renderTagChips);
    $('#ps-tags-chips').onclick = e => {
      const chip = e.target.closest('[data-tag-chip]'); if (!chip) return;
      const name = chip.dataset.tagChip;
      const terms = tagInput.value.split(/[,、\n]/).map(v => v.trim()).filter(Boolean);
      tagInput.value = (terms.includes(name) ? terms.filter(t => t !== name) : [...terms, name]).join(', ');
      renderTagChips(); tagInput.focus();
    };
  }
  $('#ps-paste').onclick = async () => { try { form.elements.url.value = await navigator.clipboard.readText(); } catch { toast('URL欄を長押しして貼り付けてください'); form.elements.url.focus(); } };
  let fetched = null;
  $('#ps-fetch').onclick = async () => {
    const button = $('#ps-fetch'), status = $('#ps-fetch-status');
    const url = form.elements.url.value.trim();
    if (button.disabled) return;
    if (!url) { status.textContent = '先に作品のURLを入力してください。'; status.hidden = false; form.elements.url.focus(); return; }
    button.disabled = true; button.textContent = '取得中'; status.textContent = '作品情報を取得しています…'; status.hidden = false;
    try {
      const meta = await fetchMetadata(url);
      if (!form.isConnected) return;
      // Fill only fields that are still empty so manual input is never overwritten.
      const fill = (name, value) => { const el = form.elements[name]; if (value && el && !el.value.trim()) el.value = value; };
      fill('title', meta.title);
      fill('authors', meta.authors.join(', '));
      fill('circles', meta.circles.join(', '));
      fetched = { url, thumbnailUrl: meta.thumbnailUrl };
      status.textContent = '取得しました。空欄の項目だけ補完しています。';
    } catch (err) {
      if (!form.isConnected) return;
      // njav refuses every server-side fetch when its wall is up; the add
      // can still proceed because the poster URL is deterministic and the
      // product code identifies the video. Fill both provisionally.
      let videoHost = false;
      try { videoHost = ['njavtv.com', 'missav.live'].includes(new URL(url).hostname); } catch {}
      if (videoHost && !['metadata_not_configured', 'unauthorized'].includes(err.message)) {
        const code = videoCode({ url });
        if (code) {
          const titleEl = form.elements.title;
          if (titleEl && !titleEl.value.trim()) titleEl.value = code.toUpperCase();
          fetched = { url, thumbnailUrl: `https://d.surrit.com/${code.toLowerCase()}/cover.jpg` };
          status.textContent = 'タイトルは取得できなかったので品番を仮タイトルにしました（あとから編集できます）。サムネは自動で入ります。';
          return;
        }
      }
      const message = { metadata_not_configured: '同期設定が未設定のため自動取得できません。手入力で登録できます。', unsupported_metadata_url: 'このURLは自動取得に対応していません。手入力で登録できます。', unauthorized: '同期キーが無効なため自動取得できません。手入力で登録できます。' }[err.message] || '作品情報を取得できませんでした。手入力で登録できます。';
      status.innerHTML = err.message === 'metadata_not_configured'
        ? `${esc(message)} <a class="ps-inline-link" href="/project-x/sync-settings/">同期設定を開く</a>`
        : esc(message);
    } finally { button.disabled = false; button.textContent = '取得'; }
  };
  if (book) $('#ps-delete').onclick = async () => {
    if (busy || !confirm(`「${book.title}」を本棚から削除しますか？`)) return;
    busy = true;
    try {
      const now = new Date().toISOString();
      await commit({ ...state, books: state.books.map(b => b.id === book.id ? { ...b, deletedAt: now, updatedAt: now } : b) });
      render(); closeSheet();
      toast('本棚から削除しました', {
        label: '元に戻す',
        run: async () => {
          const restoredAt = new Date().toISOString();
          await commit({ ...state, books: state.books.map(b => b.id === book.id ? { ...b, deletedAt: null, updatedAt: restoredAt } : b) });
          render(); toast('元に戻しました');
        },
      });
    } catch { toast('保存できませんでした。もう一度お試しください'); } finally { busy = false; }
  };
  form.onsubmit = async e => {
    e.preventDefault(); if (busy) return;
    const data = new FormData(form);
    const error = $('.ps-error'); error.hidden = true;
    busy = true; form.querySelector('[data-save]').disabled = true;
    try {
      const thumb = fetched && fetched.url === String(data.get('url')).trim() && fetched.thumbnailUrl && !book?.thumbnailUrl ? fetched.thumbnailUrl : book?.thumbnailUrl || '';
      const next = normalizeBook({ ...book, mode: formMode, url: data.get('url'), title: data.get('title'), authors: data.get('authors') ? split(data.get('authors')) : book?.authors || [], circles: data.get('circles') ? split(data.get('circles')) : book?.circles || [], tags: split(data.get('tags')), thumbnailUrl: thumb });
      if (state.books.some(b => !b.deletedAt && b.id !== next.id && b.urlKey === next.urlKey)) throw new Error('このURLはすでに本棚にあります。');
      const vocabulary = [...(state.vocabulary || [])];
      for (const [kind, labels] of [['author', [...(book?.authors || []), ...next.authors]], ['circle', [...(book?.circles || []), ...next.circles]], ['tag', [...(book?.tags || []), ...next.tags]]]) {
        for (const label of labels) {
          const normalized = label.trim().normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ');
          if (!vocabulary.some(v => v.kind === kind && v.normalized === normalized)) vocabulary.push({ id: crypto.randomUUID(), kind, label, normalized, createdAt: next.updatedAt });
        }
      }
      await commit({ ...state, books: [...state.books.filter(b => b.id !== next.id), next], vocabulary });
      if (!book) { view = 'shelf'; query = ''; tag = ''; creatorFilter = null; sort = 'new'; $('#ps-search').value = ''; $('.ps-content').scrollTop = 0; }
      render(); closeSheet(); toast(book ? '変更を保存しました' : '本棚に追加しました');
    } catch (err) {
      error.textContent = err.message === 'author is required' ? '著者を入力してください。自動取得できない場合は手入力で補えます。' : err.message.includes('URL') ? 'URLを確認してください。同じURLの重複登録はできません。' : '保存できませんでした。タイトル・著者と端末の空き容量を確認してください。';
      error.hidden = false; error.scrollIntoView({ block: 'nearest' });
    } finally { busy = false; form.querySelector('[data-save]').disabled = false; }
  };
}
function settings() {
  showSheet(`<section class="ps-sheet"><header class="ps-sheet-head"><h2 id="ps-sheet-title">本棚の設定</h2><button class="ps-icon-button" data-cancel aria-label="閉じる">${icon('close')}</button></header><div class="ps-sheet-body"><h3>表示</h3><p class="ps-field-hint">作品カードの列数</p><div class="ps-column-toggle" role="group" aria-label="本棚の列数"><button type="button" data-columns="2" aria-pressed="${effColumns() === 2}">2列</button><button type="button" data-columns="3" aria-pressed="${effColumns() === 3}">3列</button>${mode === 'video' ? '' : `<button type="button" data-columns="4" aria-pressed="${columns === 4}">4列（表紙のみ）</button>`}</div><h3>同期</h3><p class="ps-field-hint" id="ps-sync-detail">状態を確認しています。</p><button class="ps-settings-action" id="ps-sync-now">今すぐ同期 ${icon('arrow')}</button><button class="ps-settings-action" id="ps-sync-toggle">同期をオフにする ${icon('arrow')}</button><h3>バックアップ</h3><p class="ps-field-hint">作品はこの端末にも保存されます。同期先の控えとして書き出しもできます。</p><button class="ps-settings-action" id="ps-export">JSONバックアップを書き出す ${icon('arrow')}</button><button class="ps-settings-action" id="ps-import">バックアップを読み込む ${icon('arrow')}</button><input type="file" id="ps-import-file" accept="application/json,.json" hidden><p class="ps-field-hint" id="ps-import-status" role="status"></p><button class="ps-primary" id="ps-import-confirm" hidden>この内容を本棚に取り込む</button><a class="ps-settings-action" href="/0723/">本棚を閉じる ${icon('arrow')}</a></div></section>`, { nonModal: true });
  $('[data-cancel]').onclick = () => { if (!busy) closeSheet(); };
  $('#ps-dialog').oncancel = e => { if (busy) e.preventDefault(); };
  const syncDetail = () => {
    const status = shelfSync.currentStatus();
    const meta = syncMeta();
    const last = meta.lastSyncAt ? `最終同期 ${new Date(meta.lastSyncAt).toLocaleString('ja-JP')}` : 'まだ同期していません';
    const note = status === 'unconfigured' ? '同期設定（ゲートウェイ）が未設定です。' : status === 'off' ? '同期はオフです。この端末の中だけに保存されます。' : status === 'error' ? '前回の同期でエラーがありました。データはこの端末に残っています。' : '他の端末と自動でそろえます。競合した時は両方の作品を残す形で統合します。';
    $('#ps-sync-detail').textContent = `${note} ${last}`;
    $('#ps-sync-toggle').firstChild.textContent = syncEnabled() ? '同期をオフにする ' : '同期をオンにする ';
  };
  syncDetail();
  $('#ps-sync-now').onclick = async () => {
    $('#ps-sync-detail').textContent = '同期しています…';
    const changed = await shelfSync.syncNow();
    if (changed) render();
    syncDetail();
  };
  $('#ps-sync-toggle').onclick = () => {
    setSyncEnabled(!syncEnabled());
    renderSyncBadge(shelfSync.currentStatus());
    syncDetail();
    if (syncEnabled()) shelfSync.syncNow().then(changed => { if (changed) render(); syncDetail(); });
  };
  $('#ps-export').onclick = () => exportState(state);
  $('#ps-import').onclick = () => $('#ps-import-file').click();
  let incoming;
  $('#ps-import-file').onchange = async e => {
    const file = e.target.files[0]; if (!file) return;
    incoming = null; $('#ps-import-confirm').hidden = true;
    try {
      if (file.size > 20 * 1024 * 1024) throw new Error('20MB以下のファイルを選んでください。');
      const parsed = JSON.parse(await file.text());
      mergeBackup(state, parsed);
      incoming = parsed;
      $('#ps-import-status').textContent = `${parsed.books.filter(b => !b.deletedAt).length}冊のバックアップです。現在の本棚に統合し、同じ作品は新しい更新を優先します。取り込み前のバックアップも自動で書き出します。`;
      $('#ps-import-confirm').hidden = false;
    } catch (err) { $('#ps-import-status').textContent = err instanceof SyntaxError ? 'JSONファイルを読み取れませんでした。' : err.message; }
  };
  $('#ps-import-confirm').onclick = async () => {
    if (busy || !incoming) return;
    busy = true;
    try {
      const next = mergeBackup(state, incoming);
      await exportState(state);
      await commit(next);
      render(); closeSheet(); toast('バックアップを取り込みました');
    } catch { $('#ps-import-status').textContent = '保存できませんでした。現在の本棚は保持されています。'; }
    finally { busy = false; }
  };
}
async function openBook(id) {
  if (openLock || busy) return;
  const book = liveBooks().find(b => b.id === id); if (!book) return;
  openLock = true;
  // Open the book in a new tab so that closing it returns to the shelf
  // itself. Same-tab navigation put the gate / hub before the shelf in
  // this tab's history, so the back gesture landed there instead.
  // window.open must run synchronously from the tap (before any await)
  // or the browser treats it as a popup; if no tab could be opened,
  // fall back to the old same-tab navigation below.
  let tab = null;
  try { tab = window.open(book.url, '_blank'); } catch { tab = null; }
  try {
    await commit(addOpenEvent(state, id));
    if (!tab) {
      try { sessionStorage.setItem('dt_private_shelf_view_v1', JSON.stringify({ view, query, tag, sort, period, creatorFilter, scroll: $('.ps-content').scrollTop })); } catch {}
      location.assign(book.url);
      return;
    }
    openLock = false;
  } catch {
    if (tab) { try { tab.close(); } catch { /* already closed */ } }
    openLock = false; toast('履歴を保存できませんでした。もう一度お試しください');
  }
  // First-open thumbnail fetch: a book registered without a still (the
  // njav imports, or a manga added by URL alone) gets one from the
  // metadata endpoint the first time it is opened. Fire-and-forget —
  // failures stay silent and the generated cover remains.
  if (!thumbnailUrl(book.thumbnailUrl)) {
    fetchMetadata(book.url).then(async meta => {
      const current = state.books.find(b => b.id === id);
      if (!current || current.deletedAt || thumbnailUrl(current.thumbnailUrl)) return;
      // Adopt the fetched title only when it strictly extends the stored
      // one (bookmark imports are truncated at 55 chars); a hand-edited
      // or different title is never overwritten.
      const extendedTitle = meta.title && meta.title.length > current.title.length && meta.title.startsWith(current.title) ? meta.title : null;
      if (!meta.thumbnailUrl && !extendedTitle) return;
      await commit({ ...state, books: state.books.map(b => b.id === id ? { ...b, ...(meta.thumbnailUrl ? { thumbnailUrl: meta.thumbnailUrl } : {}), ...(extendedTitle ? { title: extendedTitle } : {}), updatedAt: new Date().toISOString() } : b) });
      render();
    }).catch(() => {});
  }
}
root.addEventListener('click', async e => {
  const button = e.target.closest('button'); if (!button) return;
  if (button.dataset.creatorKind) {
    creatorFilter = { kind: button.dataset.creatorKind, name: button.dataset.creatorName };
    render(); $('.ps-content').scrollTop = 0; return;
  }
  if ('clearCreator' in button.dataset) { creatorFilter = null; render(); return; }
  if (button.dataset.authorOpen) {
    creatorFilter = { kind: 'author', name: button.dataset.authorOpen };
    view = 'shelf'; query = ''; tag = ''; $('#ps-search').value = ''; render(); $('.ps-content').scrollTop = 0; return;
  }
  if (button.dataset.authorSort) { authorSort = button.dataset.authorSort; render(); return; }
  if (button.dataset.open) return openBook(button.dataset.open);
  if (button.dataset.mode) {
    const next = button.dataset.mode === 'video' ? 'video' : 'manga';
    if (next !== mode) {
      mode = next;
      try { localStorage.setItem(MODE_KEY, mode); } catch {}
      if (mode === 'video' && view === 'authors') view = 'shelf';
      query = ''; tag = ''; creatorFilter = null; $('#ps-search').value = '';
      render(); $('.ps-content').scrollTop = 0;
    }
    return;
  }
  if (button.dataset.view) {
    view = button.dataset.view; query = ''; tag = ''; creatorFilter = null; $('#ps-search').value = ''; render(); $('.ps-content').scrollTop = 0;
    return;
  }
  if ('tag' in button.dataset) { tag = button.dataset.tag; render(); return; }
  if (button.dataset.columns) {
    columns = ['3', '4'].includes(button.dataset.columns) ? Number(button.dataset.columns) : 2;
    try { localStorage.setItem(COLUMNS_KEY, String(columns)); } catch {}
    root.querySelectorAll('[data-columns]').forEach(item => item.setAttribute('aria-pressed', String(Number(item.dataset.columns) === columns)));
    render();
    return;
  }
  if (button.dataset.period) { period = button.dataset.period; render(); return; }
  if (button.dataset.edit) return openForm(liveBooks().find(b => b.id === button.dataset.edit));
  if ('add' in button.dataset) return openForm();
  if (button.dataset.fav && !busy) {
    busy = true;
    try {
      await commit({ ...state, books: state.books.map(b => b.id === button.dataset.fav ? { ...b, favorite: !b.favorite, updatedAt: new Date().toISOString() } : b) });
      render();
      const replacement = root.querySelector(`[data-fav="${CSS.escape(button.dataset.fav)}"]`);
      (replacement || root.querySelector('[data-view="favorites"]')).focus({ preventScroll: true });
    } catch { toast('変更を保存できませんでした'); } finally { busy = false; }
  }
});
root.addEventListener('change', e => { if (e.target.id === 'ps-sort') { sort = e.target.value; render(); } });
// A cover that fails to load is removed so the generated text cover underneath stays visible.
root.addEventListener('error', e => { if (e.target instanceof HTMLImageElement && e.target.classList.contains('ps-thumbnail')) e.target.remove(); }, true);
$('#ps-search').addEventListener('input', e => { query = e.target.value; render(); });
$('#ps-clear').onclick = () => { query = ''; $('#ps-search').value = ''; render(); $('#ps-search').focus(); };
$('#ps-add').onclick = () => openForm();
$('#ps-settings').onclick = settings;
$('#ps-sync').onclick = settings;
window.addEventListener('pageshow', e => { openLock = false; if (e.persisted) render(); });
try {
  const saved = JSON.parse(sessionStorage.getItem('dt_private_shelf_view_v1'));
  if (saved && titles[saved.view]) { ({ view, query, tag, sort, period, creatorFilter } = saved); $('#ps-search').value = query; render(); $('.ps-content').scrollTop = saved.scroll; }
  else render();
} catch { render(); }
renderSyncBadge(shelfSync.currentStatus());
// Reconcile with the sync record on launch: pull, merge (union), push back
// if the merge produced something the remote does not have yet.
shelfSync.syncNow().then(changed => { if (changed) render(); });
