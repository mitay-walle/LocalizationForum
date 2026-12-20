import { coverOf, selectionLink, highlightSelection } from './selection-link.js';
import { fileParts, fileTree } from './file-tree.js';
import { brandPath } from './brands.js';
import { progress } from './progress.js';
import { fieldDrafts } from './field-drafts.js';
import { selectedSource, setupTooltips, termRanges } from './source-view.js';
import { glossaryTabs, richPanel, setupExamples, renderAssets } from './rich-panel.js';
import { draftTools, setupDrafts, highlightDraft, clearDraftHighlights } from './draft.js';
import { richParts, installFonts, sampleId, lineMarker } from './rich.js';
import { packGlossary, unpackGlossary } from './glossary-package.js';
import { makeZip, spriteFiles, matchSprites } from './zip.js';
// LocalizationForum browser client. No build step.
import { LOCALES, detectLocale, getLocale, setLocale, t } from './i18n.js';
import { ENCODINGS, decodeBytes, detectEncoding, looksBinary } from './encoding.js';

const API = (window.FORUM_API || '').replace(/\/$/, '') + '/api';
const view = document.getElementById('view');
const crumbs = document.getElementById('crumbs');
const account = document.getElementById('account');

// Storage may be unavailable.
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};

const drafts = fieldDrafts(store, () => me?.login ?? null);
view.addEventListener('input', e => {
  if (!e.target.matches('textarea[data-act=draft]')) drafts.save(e.target);
});

// The sign-in callback returns the session token in the URL fragment.
if (location.hash.startsWith('#token=')) {
  store.set('token', decodeURIComponent(location.hash.slice(7)));
  const back = store.get('returnRoute') || '#/';
  store.set('returnRoute', null);
  history.replaceState(null, '', location.pathname + location.search + back);
}

let me = null;

// Utilities
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
// Target language names are independent of the interface locale.
// Common target languages for the picker.
const LANG_NAMES = {
  ru: 'Русский', en: 'English', uk: 'Українська', be: 'Беларуская', kk: 'Қазақша', de: 'Deutsch', fr: 'Français',
  es: 'Español', 'es-419': 'Español (Latinoamérica)', 'pt-BR': 'Português (Brasil)', 'pt-PT': 'Português (Portugal)',
  it: 'Italiano', pl: 'Polski', cs: 'Čeština', sk: 'Slovenčina', tr: 'Türkçe', nl: 'Nederlands', sv: 'Svenska', da: 'Dansk',
  no: 'Norsk', fi: 'Suomi', hu: 'Magyar', ro: 'Română', bg: 'Български', sr: 'Српски', hr: 'Hrvatski', el: 'Ελληνικά',
  lt: 'Lietuvių', lv: 'Latviešu', et: 'Eesti', ka: 'ქართული', hy: 'Հայերեն', az: 'Azərbaycan', uz: 'Oʻzbek',
  'zh-Hans': '简体中文', 'zh-Hant': '繁體中文', ja: '日本語', ko: '한국어', vi: 'Tiếng Việt', th: 'ไทย', id: 'Bahasa Indonesia',
  ar: 'العربية', he: 'עברית', fa: 'فارسی', hi: 'हिन्दी',
};
// Use native names for other recognized codes.
const langName = (l) => {
  if (LANG_NAMES[l]) return LANG_NAMES[l];
  try {
    const n = new Intl.DisplayNames([l], { type: 'language' }).of(l);
    return n && n !== l ? n.charAt(0).toLocaleUpperCase(l) + n.slice(1) : l;
  } catch {
    return l;
  }
};
const LANG_CODE_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;
const coverImg = (g, cls = 'cover') => {
  const src = coverOf(g);
  return src ? `<img class="${cls}" src="${esc(src)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : '';
};
const SITE = 'LocalizationForum';
const docTitle = (...parts) => (document.title = [...parts.filter(Boolean), SITE].join(' · '));

// Notifications and undo
const undoStack = []; // { label, run }

function toast(msg, undo) {
  const el = document.getElementById('toast');
  el.innerHTML = `<span>${esc(msg)}</span>${undo ? `<button class="toast-undo" data-act="undo">${t('toast.undo')} <kbd>Ctrl+Z</kbd></button>` : ''}`;
  if (undo) {
    undoStack.push(undo);
    if (undoStack.length > 30) undoStack.shift();
  }
  el.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.remove('show'), undo ? 6000 : 2800);
}

async function undoLast() {
  const u = undoStack.pop();
  if (!u) return toast(t('undo.nothing'));
  try {
    await u.run();
    toast(t('undo.done', { label: u.label }));
  } catch (err) {
    toast(t('undo.failed', { error: err.message }));
  }
}

/** Refresh the string by ID if it is still visible. */
async function refreshById(id) {
  const card = document.querySelector(`[data-string="${id}"]`);
  if (card) await refreshCard(card);
}

// Read-only fallback
// Prefer the live API while it is available.
// Use the snapshot until reload after a connection failure.
const PAGES_DATA = 'https://mitay-walle.github.io/LocalizationForum/data/';
const SNAPSHOT_BASE = window.FORUM_SNAPSHOT || (location.hostname.endsWith('github.io') ? new URL('data/', location.href.split('#')[0]).href : PAGES_DATA);
const snapshot = { on: false, meta: null, files: new Map(), strings: new Map() };
const READ_TIMEOUT_MS = 8000;
const failoverStatus = (st) => st >= 500 || st === 402 || st === 429;

async function snapFile(rel) {
  if (!snapshot.files.has(rel)) {
    snapshot.files.set(rel, fetch(SNAPSHOT_BASE + rel).then((r) => {
      if (!r.ok) throw Object.assign(new Error(t('snap.unavailable')), { status: 404 });
      return r.json();
    }));
    snapshot.files.get(rel).catch(() => snapshot.files.delete(rel)); // Allow retries after errors.
  }
  return snapshot.files.get(rel);
}

async function enterSnapshot() {
  if (snapshot.on) return;
  snapshot.on = true;
  me = null; // Snapshots lack sign-in and write access.
  snapshot.meta = await snapFile('meta.json').catch(() => null);
  renderAccount();
}

function renderSnapshotBanner() {
  let el = document.getElementById('snapshot-banner');
  if (!snapshot.on) return el?.remove();
  if (!el) {
    el = Object.assign(document.createElement('div'), { id: 'snapshot-banner', className: 'snapshot-banner' });
    el.setAttribute('role', 'status');
    document.querySelector('header.top').after(el);
  }
  const date = snapshot.meta?.generatedAt ? new Date(snapshot.meta.generatedAt).toLocaleString(getLocale()) : '?';
  el.innerHTML = `<span>${t('snap.banner', { date: esc(date) })}</span><button type="button" class="btn small" data-act="snap-retry">${t('snap.retry')}</button>`;
}

/** Match live response shapes using static data. */
async function snapshotGet(path) {
  const [p, qs] = path.split('?');
  const q = new URLSearchParams(qs || '');
  const parts = p.split('/').filter(Boolean).map(decodeURIComponent);
  const seg = encodeURIComponent;
  if (p === '/me') return { user: null };
  if (p === '/games') return snapFile('games.json');
  if (p === '/formats') return snapFile('formats.json');
  if (parts[0] === 'games' && parts.length === 2) return snapFile(`games/${seg(parts[1])}.json`);
  if (parts[0] === 'games' && parts.length === 3) {
    const [, slug, what] = parts;
    const lang = q.get('lang') || '';
    if (what === 'files' || what === 'credits') return snapFile(`games/${seg(slug)}/${what}/${seg(lang)}.json`);
    if (what === 'strings') return snapshotStrings(slug, lang, q);
  }
  throw Object.assign(new Error(t('snap.readOnly')), { status: 0 });
}

async function snapshotStrings(slug, lang, q) {
  const key = `${slug}\n${lang}`;
  if (!snapshot.strings.has(key)) {
    snapshot.strings.set(key, (async () => {
      const dir = `games/${encodeURIComponent(slug)}/strings/${encodeURIComponent(lang)}/`;
      const first = await snapFile(dir + '1.json');
      const pages = Math.max(1, Math.ceil(first.total / first.pageSize));
      const rest = await Promise.all(Array.from({ length: pages - 1 }, (_, i) => snapFile(`${dir}${i + 2}.json`)));
      return { first, all: [first, ...rest].flatMap((d) => d.strings) };
    })());
  }
  const { first, all } = await snapshot.strings.get(key);
  const filter = q.get('filter') || 'all';
  const file = q.get('file') || '';
  const needle = (q.get('q') || '').trim().toLowerCase();
  const keep = {
    all: () => true,
    untranslated: (s) => s.approved_text == null,
    wip: s => s.variants.some(v => !v.author && !v.ai && v.text !== s.approved_text),
    voting: (s) => s.variants.some(v => v.text !== s.approved_text),
    approved: (s) => s.approved_text != null && !s.stale,
    stale: (s) => s.approved_text != null && !!s.stale,
  }[filter] || (() => true);
  const found = all.filter(
    (s) => keep(s) && (!file || s.file === file) &&
      (!needle || [s.key, s.source, s.approved_text].some((x) => x && String(x).toLowerCase().includes(needle))),
  );
  const pageSize = first.pageSize;
  const index = found.findIndex(s => s.id === Number(q.get('line')));
  const page = index < 0 ? Math.max(1, Number(q.get('page')) || 1) : 1 + Math.floor(index / pageSize);
  return { ...first, page, total: found.length, canModerate: false, strings: found.slice((page - 1) * pageSize, page * pageSize) };
}

async function api(path, { method = 'GET', body } = {}) {
  if (method === 'GET' && snapshot.on) return snapshotGet(path);
  if (method !== 'GET' && snapshot.on) throw Object.assign(new Error(t('snap.readOnly')), { status: 0 });
  // Send the preferred locale for future localized responses.
  const headers = { 'Accept-Language': getLocale() };
  const token = store.get('token');
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(API + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: method === 'GET' ? AbortSignal.timeout(READ_TIMEOUT_MS) : undefined,
    });
  } catch {
    if (method === 'GET') {
      await enterSnapshot();
      return snapshotGet(path);
    }
    throw Object.assign(new Error(t('app.offline')), { status: 0 });
  }
  if (method === 'GET' && failoverStatus(res.status)) {
    await enterSnapshot();
    return snapshotGet(path);
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && token) { store.set('token', null); me = null; renderAccount(); }
  if (!res.ok) throw Object.assign(new Error(data.error || t('app.error', { status: res.status })), { status: res.status, data });
  return data;
}

function login() {
  if (snapshot.on) return toast(t('snap.readOnly'));
  store.set('returnRoute', location.hash || '#/');
  const ret = location.origin + location.pathname;
  location.href = `${API}/auth/login?return=${encodeURIComponent(ret)}`;
}

function logout() {
  store.set('token', null);
  me = null;
  renderAccount();
  route();
}

async function loadMe() {
  if (!store.get('token')) { me = null; return; }
  try { me = (await api('/me')).user; } catch { me = null; }
}

const localeOptions = () => LOCALES.map(([c, n]) => `<option value="${c}" ${c === getLocale() ? 'selected' : ''}>${esc(n)}</option>`).join('');

const accessPrefs = ['contrast','andika','spacing','motion'];

function renderAccount() {
  renderSnapshotBanner();
  account.innerHTML = `
    ${me
      ? `${me.avatar_url ? `<img class="avatar" src="${esc(me.avatar_url)}&s=52" alt="">` : ''}<span>${esc(me.login)}</span>`
      : snapshot.on ? '' : `<button class="btn small primary" data-act="login">${t('account.login')}</button>`}
    <button class="icon-btn" data-act="ui-menu" title="${esc(t('ui.settings'))}" aria-label="${esc(t('ui.settings'))}">⚙</button>
    <div class="ui-menu" hidden>
      <h3>${t('ui.language')}</h3>
      <select data-ui="lang" aria-label="${esc(t('ui.language'))}">${localeOptions()}</select>
      <h3>${t('ui.theme')}</h3>
      <div class="seg" data-ui="theme">
        <button data-v="auto">${t('ui.theme.auto')}</button><button data-v="light">${t('ui.theme.light')}</button><button data-v="dark">${t('ui.theme.dark')}</button>
      </div>
      <h3>${t('ui.textSize')}</h3>
      <div class="range-row"><span class="muted">A</span><input type="range" min="13" max="21" step="1" data-ui="size"><span style="font-size:1.3rem">A</span><b data-ui="size-val"></b></div>
      <fieldset class="access-options"><legend>${t('ui.access')}</legend>
        ${accessPrefs.map(k => `<label><input type="checkbox" data-access="${k}"> ${t('ui.' + k)}</label>`).join('')}
      </fieldset>
      <h3>${t('ui.undo')}</h3>
      <p class="muted" style="margin:0;font-size:.87rem">${t('ui.undoHelp')}</p>
      ${me ? `<a href="#/tokens">${t('ui.tokens')}</a><button class="btn small" data-act="logout">${t('account.logout')}</button>` : ''}
    </div>`;
  syncUiMenu();
}

// Display preferences
const uiPrefs = (() => {
  try {
    return JSON.parse(localStorage.getItem('ui') || '{}');
  } catch {
    return {};
  }
})();
function applyUi() {
  const root = document.documentElement;
  if (uiPrefs.theme === 'light' || uiPrefs.theme === 'dark') root.dataset.theme = uiPrefs.theme;
  else delete root.dataset.theme;
  for (const k of accessPrefs) root.toggleAttribute('data-' + k, !!uiPrefs[k]);
  root.style.setProperty('--base-size', (uiPrefs.size || 15) + 'px');
  store.set('ui', JSON.stringify(uiPrefs));
  syncUiMenu();
}
function syncUiMenu() {
  const menu = account.querySelector('.ui-menu');
  if (!menu) return;
  for (const input of menu.querySelectorAll('[data-access]')) input.checked = !!uiPrefs[input.dataset.access];
  menu.querySelectorAll('[data-ui=theme] button').forEach((b) => b.classList.toggle('on', b.dataset.v === (uiPrefs.theme || 'auto')));
  menu.querySelector('[data-ui=size]').value = uiPrefs.size || 15;
  menu.querySelector('[data-ui=size-val]').textContent = (uiPrefs.size || 15) + ' px';
}
document.addEventListener('click', (e) => {
  const menu = account.querySelector('.ui-menu');
  if (!menu) return;
  if (e.target.closest('[data-act=ui-menu]')) menu.hidden = !menu.hidden;
  else if (!e.target.closest('.ui-menu')) menu.hidden = true;
  const tb = e.target.closest('[data-ui=theme] button');
  if (tb) {
    uiPrefs.theme = tb.dataset.v === 'auto' ? undefined : tb.dataset.v;
    applyUi();
  }
});
document.addEventListener('input', (e) => {
  if (!e.target.matches?.('[data-ui=size]')) return;
  uiPrefs.size = Number(e.target.value);
  applyUi();
});

// Switch interface language without reloading the document.
async function switchLocale(code) {
  const menuOpen = account.querySelector('.ui-menu')?.hidden === false;
  uiPrefs.locale = await setLocale(code);
  applyUi();
  renderAccount();
  if (menuOpen) account.querySelector('.ui-menu').hidden = false;
  await route();
}
document.addEventListener('change', (e) => {
  if (e.target.matches?.('.access-options [data-access]')) {
    uiPrefs[e.target.dataset.access] = e.target.checked;
    applyUi();
  }
  if (e.target.matches?.('select[data-ui=lang]')) switchLocale(e.target.value);
});

// Routing
function parseRoute() {
  const [path, qs] = (location.hash.slice(1) || '/').split('?');
  return { parts: path.split('/').filter(Boolean).map(decodeURIComponent), q: new URLSearchParams(qs || '') };
}

function href(slug, lang, params = {}) {
  const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== '' && v != null && v !== 'all' && v !== 1));
  return `#/g/${encodeURIComponent(slug)}/${encodeURIComponent(lang)}${q.toString() ? '?' + q : ''}`;
}

async function route() {
  clearDraftHighlights();
  const { parts, q } = parseRoute();
  try {
    if (parts[0] === 'new') await renderNewGame();
    else if (parts[0] === 'formats') await renderFormats(parts[1], q);
    else if (parts[0] === 'tokens') await renderTokens();
    else if (parts[0] === 'g' && parts[1] && parts[2] === 'glossary') await renderGlossary(parts[1], q.get('tab') === 'rich-text');
    else if (parts[0] === 'g' && parts[1] && parts[2] === 'settings') await renderSettings(parts[1], q);
    else if (parts[0] === 'g' && parts[1] && !parts[2]) await renderOverview(parts[1]);
    else if (parts[0] === 'g' && parts[1]) await renderGame(parts[1], parts[2], q);
    else await renderHome();
  } catch (e) {
    view.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}

const gamesCrumb = () => `<a href="#/">${t('nav.games')}</a>`;

// Home page
function displayLanguage(code) {
  try {
    const locale = getLocale();
    const name = new Intl.DisplayNames([locale], { type: 'language', fallback: 'none' }).of(code);
    if (name) return name.charAt(0).toLocaleUpperCase(locale) + name.slice(1);
  } catch { /* Custom language code or an older browser. */ }
  return langName(code);
}

async function renderHome() {
  crumbs.innerHTML = '';
  docTitle();
  const { games } = await api('/games');
  const head = `<div class="page-head"><h1>${t('home.title')}</h1><span class="spacer"></span><a class="btn" href="#/formats">${t('home.formats')}</a>${me ? `<a class="btn primary" href="#/new">${t('home.newGame')}</a>` : snapshot.on ? '' : `<button class="btn" data-act="login">${t('home.loginToAdd')}</button>`}</div>`;
  if (!games.length) {
    view.innerHTML = head + `<div class="empty">${t('home.empty')}${me ? ' ' + t('home.emptyAdd') : ''}</div>`;
    return;
  }
  view.innerHTML = head + `<div class="games">${games.map(g => {
    const stages = new Set(g.languages.map(l => g.status?.[l] || 'open'));
    const gh = g.repo && 'https://github.com/' + esc(g.repo);
    const formats = usedFormats(g);
    return `<section class="card game-card">
      ${coverImg(g)}
      <div class="hero-heading">
        <h2><a class="card-link" href="#/g/${encodeURIComponent(g.slug)}">${esc(g.title)}</a></h2>
        ${gh ? `<div class="actions">
          ${siteLink(t('ov.github'), gh)}
          ${icon(t('ov.releases'), releaseTag, `href="${gh}/releases" target="_blank" rel="noopener"`)}
        </div>` : ''}
      </div>
      ${g.description ? `<p class="card-desc">${esc(g.description)}</p>` : ''}
      <div class="card-meta">
        <span class="muted" title="${esc(formats)}">${t('home.strings', { n: g.total })}</span>
        ${stages.size === 1 ? stageChip([...stages][0]) : ''}
      </div>
      <div class="langs">${g.languages.map(l => {
        const p = progress({ total: g.total, approved: g.approved[l] || 0, ...g.proposals?.[l] }, getLocale());
        return `<a class="lang-row" href="${href(g.slug, l)}" title="${esc(langName(l))}">
          <span><b>${esc(displayLanguage(l))}</b>${stages.size > 1 ? stageChip(g.status?.[l]) : ''}</span>
          <span class="pct" title="${esc(t('side.sort.done'))}">${p.label}</span>
          ${progressBar(p)}
        </a>`;
      }).join('')}</div>
    </section>`;
  }).join('')}</div>`;
}

// Translation stages
const STAGES = ['open', 'review', 'done'];
/** Map each ID to its localized title and description. */
const stageInfo = (id) => {
  const k = STAGES.includes(id) ? id : STAGES[0];
  return [k, t(`stage.${k}`), t(`stage.${k}.desc`)];
};
const stageChip = (id) => { const [k, title, d] = stageInfo(id); return `<span class="stage ${k}" title="${esc(d)}">${esc(title)}</span>`; };

const progressBar = p =>
  `<span class="bar"><i style="width:${p.percent}%"></i><i style="width:${p.proposals}%"></i></span>`;
const icon = (label, path, attrs, tag = 'a', tip = label) =>
    `<${tag} class="tool-icon" title="${esc(tip)}" aria-label="${esc(label)}" ${attrs}><svg aria-hidden="true" viewBox="0 0 24 24"><path d="${path}"/></svg></${tag}>`;
const download = 'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5';
const siteLink = (label, url) => {
  const path = brandPath(url);
  const globe = 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M12 2c-6 6-6 14 0 20 6-6 6-14 0-20Z';
  return icon(label, path || globe, `${path ? 'data-brand ' : ''}href="${esc(url)}" target="_blank" rel="noopener nofollow"`);
};
const addIcon = '<svg class="add-icon" aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" stroke="currentColor" stroke-width="2"><path d="M2 9h14"/><path d="M9 2v14"/></svg>';
const releaseTag = 'M3 3h9l9 9-9 9-9-9zM7 8.5a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0';
const publish = 'M8 14l-2-2C9 6 14 2 22 2c0 8-4 13-10 16l-2-2M6 12H2l3-5 5-1M12 18v4l5-3 1-5M8 16l-5 5m0-4-1 2m5 2-2 1M14 8a2 2 0 1 0 4 0 2 2 0 1 0-4 0';
const newRevision = 'M5 2h9l5 5v15H5zM14 2v6h5M9 15h6m-3-3v6';
const hideLanguage = 'M3 3l18 18M9 5.5Q10 5 12 5c6 0 10 7 10 7s-1 2-3 4M6 7C3 9 2 12 2 12s4 7 10 7q3 0 5-2M10 10a3 3 0 0 0 4 4';
const book = 'M12 6Q7 3 2 5v15q5-2 10 1 5-3 10-1V5q-5-2-10 1v15';
const sliders = 'M3 6h4m4 0h10M3 12h10m4 0h4M3 18h4m4 0h10M7 4h4v4H7zM13 10h4v4h-4zM7 16h4v4H7z';

// Translation workspace
// Verified GitHub logins for the Ludeon/RimWorld-ru WIP imports.
const rimworldPRAuthors = new Map([
  ['LF-PR #1369', 'Elevator89'],
  ['LF-PR #1732', 'Skiller87'],
  ['LF-PR #1748', 'Elevator89'],
  ['LF-PR #1751', 'Elevator89'],
]);

const FILTERS = ['all', 'untranslated', 'voting', 'approved', 'stale'];

let state = null; // { slug, lang, game, data, params }

function termSprite(slug, entry) {
  if (!entry.sprite_id) return '';
  const src = `${API}/games/${encodeURIComponent(slug)}/glossary/sprites/${encodeURIComponent(entry.sprite_id)}`;
  return `<a class="sprite-link" href="${esc(src)}" target="_blank" rel="noopener"><img class="term-sprite" src="${esc(src)}" loading="lazy" alt="${esc(entry.term)}"></a>`;
}

function assetPath(slug) {
  return API + '/games/' + encodeURIComponent(slug) + '/rich-text/';
}

function gameImage(rule, config, slug) {
  const id = sampleId(config?.assets, rule);
  return id ? `<img class="game-sample" loading="lazy" src="${esc(assetPath(slug) + id)}" alt="${esc(rule.sprite || rule.styleName || rule.font)}">` : '';
}

function ruleLabel(rule) {
  return `<code>${esc(rule.token || rule.open + '…' + rule.close)}</code> ${esc(rule.sprite || rule.styleName || rule.font || (rule.break ? t('gl.newline') : ''))}`;
}

function renderRich(value, key, config, slug, display = 'preview', plain = esc, mode = 'card') {
  if (!config?.rules?.length) return plain(value);
  const breaksOnly = display === 'breaks';
  const parts = richParts(value, key, breaksOnly && mode === 'edit' ? config.rules.filter(r => r.break) : config.rules);
  if (!parts.some(p => p.rule)) return plain(value);
  return parts.map(({ text, rule, end, marker }) => {
    const tip = rule && mode !== 'sample' ? ` data-rich-tip="${config.rules.indexOf(rule)}"${mode === 'card' ? ' tabindex="0"' : ''}` : '';
    if ((display === 'markup' || (breaksOnly && !rule?.break)) && marker) {
      const kind = rule?.sprite ? 'sprite' : rule?.break ? 'break' : 'style';
      const token = `<span class="rt-token rt-${kind}">${esc(marker)}</span>`;
      return end ? token + '</span>' : '<span' + tip + '>' + token + (rule.open ? '' : '</span>');
    }
    if (end) return '</span>';
    if (!rule) return plain(text);
    if (rule.break) return mode === 'edit' ? '<br' + tip + '>' : '<br>';
    if (rule.sprite) {
      const id = config.assets?.[rule.sprite];
      return id ? '<img class="rich-icon" loading="lazy" src="' + esc(assetPath(slug) + id) + '" alt="' + esc(rule.token) + '"' + tip + '>' : esc(rule.token);
    }
    const styles = [];
    if (rule.color && /^#[a-f0-9]{6}$/i.test(rule.color)) styles.push('color:' + rule.color);
    if (rule.outline && /^#[a-f0-9]{6}$/i.test(rule.outline)) {
      styles.push('text-shadow:' + ['-1px 0','1px 0','0 1px','0 -1px','0 2px 2px'].map(offset => offset + ' ' + rule.outline).join(','));
    }
    if (Number.isFinite(rule.spacing)) styles.push('letter-spacing:' + Math.min(.3, Math.max(-.05,rule.spacing)) + 'em');
    if (rule.bold) styles.push('font-weight:bold');
    if (rule.italic) styles.push('font-style:italic');
    if (rule.size && Number.isFinite(rule.size)) styles.push('font-size:' + Math.min(3, Math.max(.5,rule.size)) + 'rem');
    if (config.assets?.[rule.font]) styles.push('font-family:game-' + config.assets[rule.font]);
    else if (['serif','sans-serif','monospace','system-ui'].includes(rule.font)) styles.push('font-family:' + rule.font);
    return '<span' + tip + ' style="' + esc(styles.join(';')) + '">';
  }).join('');
}

function richEditor(panel, game, slug, splitBatches) {
  const editor = panel.querySelector('[data-json]');
  const pickers = [...panel.querySelectorAll('input[type=file]')];
  const status = panel.querySelector('[aria-live]');
  const save = panel.querySelector('[data-rich-save]');
  const url = '/games/' + encodeURIComponent(slug) + '/rich-text';
  const display = setupExamples(panel, (text, key, rules) =>
    renderRich(text, key, { ...game.rich_text, rules }, slug, 'preview', esc, 'sample'), esc,
    rule => gameImage(rule, game.rich_text, slug));
  function refresh() {
    installFonts(game.rich_text, assetPath(slug));
    display(game.rich_text?.rules);
    if (!editor) return;
    for (const picker of pickers) picker.value = '';
    status.textContent = '';
    renderAssets(panel, game.rich_text || {}, assetPath(slug), esc, rule =>
      renderRich(rule.open + t('gl.exampleWord') + ' · Amy 123' + rule.close, rule.prefix || '', game.rich_text, slug, 'preview', esc, 'sample'));
  }
  refresh();
  const examples = ['[data-rule-search]', '[data-key]', '[data-sample]', '[data-icons] input[type=search]'];
  const bindExample = selector => {
    const field = panel.querySelector(selector);
    if (drafts.bind(field, ['rich', slug, selector])) field.dispatchEvent(new Event('input'));
  };
  if (editor && drafts.bind(editor, ['rich', slug, 'rules'])) editor.oninput();
  examples.forEach(bindExample);
  if (!editor) return;
  panel.addEventListener('input', event => {
    if (event.target.hasAttribute('data-field')) drafts.save(editor);
  });
  panel.addEventListener('click', event => {
    if (event.target.closest('[data-add],[data-remove],[data-preset]')) drafts.save(editor);
  });
  function reset() {
    drafts.pending(panel)();
    refresh();
    drafts.bind(editor, ['rich', slug, 'rules']);
    examples.forEach(bindExample);
  }
  panel.querySelector('[data-reset]').onclick = reset;
  async function apply(rich, check = false) {
    if (new Set(rich.files.map(f => f.name)).size !== rich.files.length) throw Error(t('gl.packageError'));
    const batches = splitBatches(rich.files.map(f => ({ name: f.name, base64: toBase64(f.data) })), 3800000);
    let result;
    for (const files of batches) {
      result = await api(url + (check ? '?preview=1' : ''), { method: 'POST', body: { rules: rich.rules, files } });
    }
    if (check) return;
    game.rich_text = result;
    reset();
    status.textContent = result.missing.length ? t('gl.missing', { names: result.missing.join(', ') }) : t('gl.applied');
    return status.textContent;
  }
  save.onclick = async () => {
    save.disabled = true;
    try {
      const selected = pickers.flatMap(picker => Array.from(picker.files));
      if (selected.reduce((sum,f) => sum + f.size, 0) > 64 * 1024 * 1024) throw Error(t('gl.packageError'));
      const rich = { rules: JSON.parse(editor.value), files: await Promise.all(selected.map(async f =>
        ({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) }))) };
      await apply(rich, true);
      await apply(rich);
    } catch (err) { status.textContent = err.message; }
    finally { save.disabled = false; }
  };
  return apply;
}


async function renderGlossary(slug, richTab) {
  const base = `/games/${encodeURIComponent(slug)}`;
  const { game, canManage, ban } = await api(base);
  const editable = canManage && !ban;
  const url = base + '/glossary';
  const heading = t('gl.title');
  docTitle(`${game.title} — ${heading}`);
  crumbs.innerHTML = `${gamesCrumb()} / <a href="#/g/${encodeURIComponent(slug)}">${esc(game.title)}</a> / ${heading}`;
  view.innerHTML = `<section class="panel glossary">
    <h1>${heading} · ${esc(game.title)}</h1>
    <div class="gl-tabs" role="tablist" aria-label="${heading}">
      <button role="tab" id="terms-tab" aria-controls="terms-panel">${t('gl.terms')}</button>
      <button role="tab" id="rich-tab" aria-controls="rich-panel">Rich Text</button>
    </div>
    <section role="tabpanel" id="rich-panel" aria-labelledby="rich-tab" data-rich hidden>${richPanel(editable)}</section>
    <section role="tabpanel" id="terms-panel" aria-labelledby="terms-tab">
    <div class="toolbar">
      <input type="search" class="search" placeholder="${esc(t('gl.search'))}">
      <span class="muted" data-count></span>
      <button class="btn" data-export-package disabled>${t('gl.exportPackage')}</button>
      ${editable ? `<button class="btn primary" data-new>${t('gl.add')}</button>` : ''}
    </div>
    ${editable ? `<form class="form" hidden>
      <label>${esc(langName(game.source_lang))}<input name="term" maxlength="250" required></label>
      <label>${t('gl.lang')}<input name="lang" placeholder="ru" required></label>
      <label>${t('gl.value')}<input name="translation" maxlength="500" required></label>
      <label>${t('gl.sourceDescription')} · ${esc(langName(game.source_lang))}<textarea name="source_description" rows="3" maxlength="2000"></textarea></label>
      <label>${t('gl.description')}<textarea name="description" rows="3" maxlength="2000"></textarea></label>
      <label>${t('gl.note')}<textarea name="note" rows="2" maxlength="1000"></textarea></label>
      <label>${t('gl.sprite')}<input type="file" accept="image/png" data-sprite></label>
      <label class="check" hidden><input type="checkbox" data-clear-sprite> ${t('gl.clearSprite')}</label>
      <div class="actions"><button class="btn primary">${t('common.save')}</button>
      <button type="button" class="btn" data-cancel>${t('common.cancel')}</button></div>
    </form>
    <details data-package>
      <summary>${t('gl.package')}</summary>
      <p class="muted">${t('gl.packageHelp', { source: esc(game.source_lang) })}</p>
      <input type="file" accept=".zip,application/zip">
      <p aria-live="polite"></p>
      <label class="check" hidden><input type="checkbox" data-only-rich> ${t('gl.onlyRich')}</label>
      <button class="btn primary" disabled>${t('set.upload')}</button>
    </details>
    <details><summary>${t('gl.other')}</summary>
    <details><summary>${t('gl.import')}</summary>
      <p class="muted">${t('gl.format')}</p>
      <input type="file" accept=".json">
      <button class="btn" data-upload disabled>${t('set.upload')}</button>
    </details>
    <details data-zip>
      <summary>${t('gl.zip')}</summary>
      <p class="muted">${t('gl.zipHelp')} ${t('gl.sprite')}</p>
      <div class="toolbar">
        <label>${t('gl.lang')} <select></select></label>
        <input type="file" accept=".zip,application/zip">
        <label class="check"><input type="checkbox"> ${t('gl.replace')}</label>
      </div>
      <div data-preview aria-live="polite"></div>
      <button class="btn primary" disabled>${t('set.upload')}</button>
    </details></details>` : ''}
    <div data-rows></div>
    </section>
  </section>`;
  const box = view.querySelector('.glossary');
  glossaryTabs(box, richTab);
  const applyRich = richEditor(box.querySelector('[data-rich]'), game, slug, splitBatches);
  const search = box.querySelector('#terms-panel input[type=search]');
  drafts.bind(search, ['terms-search', slug]);
  const rows = box.querySelector('[data-rows]');
  let entries = [];
  function draw() {
    const q = search.value.toLowerCase().trim();
    const found = entries.filter((e) => [e.term, e.translation, e.lang, e.source_description, e.description, e.note].some((v) => v?.toLowerCase().includes(q)));
    box.querySelector('[data-count]').textContent = `${found.length} / ${entries.length}`;
    rows.innerHTML = found.map((e) => `<div class="term-row">
      <div lang="${esc(game.source_lang)}">${termSprite(slug, e)}<b>${esc(e.term)}</b>${e.source_description ? `<p>${esc(e.source_description)}</p>` : ''}</div>
      <div lang="${esc(e.lang)}"><small class="source-lang">${esc(e.lang)}</small> <b>${esc(e.translation)}</b>
      ${e.description ? `<p>${esc(e.description)}</p>` : ''}
      ${e.note ? `<details><summary>${t('gl.note')}</summary><small class="muted">${esc(e.note)}</small></details>` : ''}</div>
      ${editable ? `<div class="actions"><button class="link" data-edit>${t('gl.edit')}</button>
        <button class="link" data-delete>${t('orig.delete')}</button></div>` : ''}</div>`).join('');
    rows.onclick = async (event) => {
      const row = event.target.closest('.term-row');
      if (!editable || !row) return;
      const item = found[Array.prototype.indexOf.call(rows.children, row)];
      if (event.target.hasAttribute('data-edit')) edit(item);
      if (event.target.hasAttribute('data-delete') && confirm(t('gl.remove', item))) {
        try {
          await api(url, { method: 'DELETE', body: item });
          form.hidden = true;
          await load();
        } catch (err) { toast(err.message); }
      }
    };
  }
  async function load() {
    const all = [];
    let page;
    do {
      page = await api(`${url}?offset=${all.length}`);
      all.push(...page.entries);
    } while (all.length < page.total && page.entries.length);
    entries = all;
    box.querySelector('[data-export-package]').disabled = !entries.length;
    draw();
  }
  const form = box.querySelector('form');
  const lastEntry = drafts.key(['editing-term', slug]);
  function edit(item, focus = true) {
    form.reset();
    form.hidden = false;
    form.querySelector('[data-clear-sprite]').closest('label').hidden = !item?.sprite_id;
    for (const key of ['term', 'lang', 'translation', 'source_description', 'description', 'note']) form.elements[key].value = item?.[key] ?? '';
    form.elements.term.readOnly = form.elements.lang.readOnly = !!item;
    const id = item ? [item.lang, item.term] : [];
    drafts.form(form, 'term', slug, ...id);
    store.set(lastEntry, JSON.stringify(id));
    if (focus) form.elements[item ? 'translation' : 'term'].focus();
  }
  search.oninput = draw;
  function splitBatches(items, limit = 3000000) {
    // Handle sprite data separately from ordinary text fields.
    const batches = [[]];
    let size = 0;
    for (const item of items) {
      const bytes = new Blob([JSON.stringify(item)]).size + 1;
      if (batches.at(-1).length >= 1000 || (size + bytes > limit && size)) {
        batches.push([]);
        size = 0;
      }
      batches.at(-1).push(item);
      size += bytes;
    }
    return batches;
  }
  if (editable) {
    const save = async (items) => {
      if (!Array.isArray(items) || !items.length || items.length > 1000) throw new Error(t('gl.format'));
      let saved = 0;
      for (const entries of splitBatches(items)) {
        saved += (await api(url, { method: 'POST', body: { entries } })).saved;
      }
      form.hidden = true;
      toast(t('gl.saved', { saved }));
      await load();
    };
    box.querySelector('[data-new]').onclick = () => edit();
    box.querySelector('[data-cancel]').onclick = () => {
      drafts.pending(form)();
      store.set(lastEntry, null);
      form.hidden = true;
    };
    form.onsubmit = async (event) => {
      event.preventDefault();
      try {
        const saved = drafts.pending(form);
        const entry = Object.fromEntries(new FormData(form));
        const sprite = form.querySelector('[data-sprite]').files[0];
        if (sprite) {
          if (sprite.size > 262144) throw new Error(t('gl.sprite'));
          entry.sprite_base64 = toBase64(new Uint8Array(await sprite.arrayBuffer()));
        } else if (form.querySelector('[data-clear-sprite]').checked) entry.sprite_base64 = null;
        await save([entry]);
        saved();
        store.set(lastEntry, null);
      } catch (err) { toast(err.message); }
    };
    const panel = box.querySelector('[data-package]');
    const picker = panel.querySelector('input'), status = panel.querySelector('[aria-live]'), send = panel.querySelector('button');
    const only = panel.querySelector('[data-only-rich]');
    let pending = [], rich;
    picker.onchange = async () => {
      pending = [];
      only.checked = false;
      only.parentElement.hidden = true;
      send.disabled = true;
      status.textContent = '';
      const file = picker.files[0];
      if (!file) return;
      picker.disabled = true;
      try {
        if (file.size > 64 * 1024 * 1024) throw Error('size');
        ({ entries: pending, rich } = await unpackGlossary(new Uint8Array(await file.arrayBuffer()), game.source_lang));
        if (rich) await applyRich(rich, true);
        only.parentElement.hidden = !rich;
        const keys = new Set(entries.map(e => e.lang + '/' + e.term));
        status.textContent = t('gl.packagePreview', {
          langs: [game.source_lang, ...new Set(pending.map(e => e.lang))].join(', '),
          n: pending.length, updates: pending.filter(e => keys.has(e.lang + '/' + e.term)).length,
          images: pending.filter(e => e.png).length,
        }) + (rich ? ' ' + t('gl.rulesPreview', { rules: rich.rules.length, files: rich.files.length }) : '');
        send.disabled = false;
      } catch {
        picker.value = '';
        status.textContent = t('gl.packageError');
      } finally { picker.disabled = false; }
    };
    send.onclick = async () => {
      only.disabled = send.disabled = picker.disabled = true;
      let saved = 0;
      try {
        const items = only.checked ? [] : pending.map(({ png, ...entry }) => png ? { ...entry, sprite_base64: toBase64(png) } : entry);
        for (const batch of only.checked ? [] : splitBatches(items)) {
          saved += (await api(url, { method: 'POST', body: { entries: batch } })).saved;
          status.textContent = t('gl.saved', { saved });
        }
        if (rich) status.textContent = (only.checked ? '' : status.textContent + ' ') + await applyRich(rich);
        only.parentElement.hidden = true;
        pending = [];
        rich = undefined;
        picker.value = '';
      } catch (err) {
        status.textContent = t('gl.saved', { saved }) + '. ' + err.message;
        send.disabled = false;
      } finally {
        only.disabled = picker.disabled = false;
        try { await load(); } catch (err) { toast(err.message); }
      }
    };
    const file = box.querySelector('input[accept=".json"]');
    const upload = box.querySelector('[data-upload]');
    file.onchange = () => { upload.disabled = !file.files.length; };
    upload.onclick = async () => {
      upload.disabled = true;
      try {
        await save(JSON.parse(await file.files[0].text()));
        file.value = '';
      } catch (err) { toast(err.message); }
      finally { upload.disabled = !file.files.length; }
    };
  }
  await load();
  if (editable && store.get(lastEntry)) {
    try {
      const [lang, term] = JSON.parse(store.get(lastEntry));
      const item = entries.find(e => e.lang === lang && e.term === term);
      if (!lang || item) edit(item, false);
    } catch { store.set(lastEntry, null); }
  }
  const download = box.querySelector('[data-export-package]');
  download.onclick = async () => {
    download.disabled = true;
    try {
      const zip = await packGlossary(entries, game.source_lang, async (id, rich) => {
        const res = await fetch((rich ? assetPath(slug) : API + url + '/sprites/') + encodeURIComponent(id));
        if (!res.ok) throw Error(id);
        return new Uint8Array(await res.arrayBuffer());
      }, game.rich_text);
      const href = URL.createObjectURL(zip);
      Object.assign(document.createElement('a'), { href, download: slug + '-glossary.zip' }).click();
      setTimeout(() => URL.revokeObjectURL(href), 10000);
    } catch { toast(t('gl.packageError')); }
    finally { download.disabled = false; }
  };
  if (editable) setupSpriteImport(box.querySelector('[data-zip]'), url, () => entries, load, splitBatches);
}

function setupSpriteImport(panel, url, current, reload, splitBatches) {
  const language = panel.querySelector('select');
  const input = panel.querySelector('input[type=file]');
  const replace = panel.querySelector('input[type=checkbox]');
  const preview = panel.querySelector('[data-preview]');
  const submit = panel.querySelector('button');
  let files = [], ready = [];
  function languages() {
    const value = language.value;
    const codes = [...new Set(current().map(e => e.lang))];
    language.replaceChildren(...codes.map(code => new Option(langName(code), code)));
    if (codes.includes(value)) language.value = value;
  }
  function draw() {
    const matches = matchSprites(files, current(), language.value, replace.checked);
    ready = matches.filter(m => m.status === 'ready');
    submit.disabled = !ready.length;
    preview.innerHTML = files.length ? `<p>${t('gl.summary', { count: ready.length, total: matches.length })}</p>
      <ul>${matches.map(({file, entry, status}) => `<li>${esc(file.path)} → ${entry ? esc(entry.term + ' / ' + entry.translation) + ' · ' : ''}${t('gl.' + status)}</li>`).join('')}</ul>` : '';
  }
  languages();
  panel.ontoggle = () => { if (panel.open) { languages(); draw(); } };
  language.onchange = replace.onchange = draw;
  input.onchange = async () => {
    files = [];
    draw();
    const file = input.files[0];
    if (!file) return;
    input.disabled = true;
    try {
      if (file.size > 64 * 1024 * 1024) throw Error('size');
      files = await spriteFiles(new Uint8Array(await file.arrayBuffer()));
      languages();
      draw();
    } catch {
      input.value = '';
      preview.textContent = t('gl.invalidZip');
    } finally { input.disabled = false; }
  };
  submit.onclick = async () => {
    const controls = [input, language, replace, submit];
    controls.forEach(el => el.disabled = true);
    const pending = ready;
    files = ready = [];
    let saved = 0;
    try {
      const sprites = pending.map(({ file, entry: { term, translation, sprite_id } }) =>
        ({ term, translation, sprite_id, sprite_base64: toBase64(file.data) }));
      for (const items of splitBatches(sprites)) {
        const body = { lang: language.value, replace: replace.checked, items };
        saved += (await api(url + '/sprites', { method: 'POST', body })).saved;
        preview.textContent = t('gl.saved', { saved });
      }
      input.value = '';
      replace.checked = false;
      toast(t('gl.saved', { saved }));
    } catch (err) {
      preview.textContent = t('gl.saved', { saved }) + '. ' + err.message;
      input.value = '';
    } finally {
      controls.slice(0, 3).forEach(el => el.disabled = false);
      try { await reload(); } catch (err) { toast(err.message); }
    }
  };
}

async function renderGame(slug, lang, q) {
  const { game, stats, canManage, status, moderates, ban } = await api(`/games/${encodeURIComponent(slug)}`);
  if (!lang || !game.languages.includes(lang)) {
    location.replace(`#/g/${encodeURIComponent(slug)}`);
    return;
  }
  const searchKey = drafts.key(['pending-search', slug, lang, location.hash]);
  const pendingSearch = store.get(searchKey);
  if (pendingSearch !== null) {
    store.set(searchKey, null);
    q.set('q', pendingSearch);
    q.delete('page');
    history.replaceState(null, '', '#/g/' + encodeURIComponent(slug) + '/' + encodeURIComponent(lang) + '?' + q);
  }
  const params = { file: q.get('file') || '', filter: q.get('filter') || 'all', q: q.get('q') || '', page: Number(q.get('page') || 1) };
  const qs = new URLSearchParams({ lang, filter: params.filter, page: String(params.page) });
  const line = Number(q.get('line'));
  if (Number.isSafeInteger(line) && line > 0) qs.set('line', String(line));
  if (params.file) qs.set('file', params.file);
  if (params.q) qs.set('q', params.q);
  const [files, data] = await Promise.all([
    api(`/games/${encodeURIComponent(slug)}/files?lang=${encodeURIComponent(lang)}`),
    api(`/games/${encodeURIComponent(slug)}/strings?${qs}`),
  ]);
  const stage = status?.[lang]?.status || 'open';
  const canMod = !!moderates?.[lang];
  // The server also enforces stage permissions.
  const can = { propose: stage === 'open' || (stage === 'review' && canMod), vote: stage === 'open' || (stage === 'review' && canMod), approve: stage !== 'done' && canMod };
  // Global and game bans both restrict users to reading.
  if (ban || snapshot.on) can.propose = can.vote = can.approve = false; // Read-only snapshot or ban
  installFonts(game.rich_text, assetPath(slug));
  const originals = game.source_languages || [game.source_lang];
  const preferred = line && originals.includes(q.get('source')) ? q.get('source') : store.get('source:' + slug);
  const original = originals.includes(preferred) ? preferred : game.source_lang;
  params.page = data.page;
  state = { slug, lang, game, original, linkedFile: data.strings.find(s => s.id === line)?.file, modes: new Map(), data, params, files: files.files, stage, can, ban, canManage };
  for (const row of data.strings) {
    const shared = row.id === line && q.has('span') && ['preview', 'markup', 'breaks'].includes(q.get('mode'));
    state.modes.set(row.id, shared ? q.get('mode') : store.get('text-mode:' + slug + ':' + row.id) || 'preview');
  }
  const st = stats.find((s) => s.lang === lang) || { approved: 0, stale: 0, voting: 0, total: 0 };
  state.st = st;

  docTitle(`${game.title} — ${langName(lang)}`);
  crumbs.innerHTML = `${gamesCrumb()} / <a href="#/g/${encodeURIComponent(slug)}">${esc(game.title)}</a> / ${esc(langName(lang))}`;

  const settingsHref = `#/g/${encodeURIComponent(slug)}/settings`;
  const pages = Math.max(1, Math.ceil(data.total / data.pageSize));
  const filters = slug === 'rimworld' ? ['wip', ...FILTERS] : FILTERS;
  const coverage = progress(st, getLocale());
  const counts = { wip: 0, ...st, all: st.total, untranslated: st.total - st.approved - st.stale };
  const language = (codes, selected, action, label) => codes.length > 1
    ? `<select data-act="${action}" title="${label}" aria-label="${label}">${codes.map(code =>
      `<option value="${esc(code)}" ${code === selected ? 'selected' : ''}>${esc(langName(code))}</option>`).join('')}</select>`
    : `<span title="${label}">${esc(langName(selected))}</span>`;
  const filesOpen = store.get('files-open:' + slug) === '1';
  view.innerHTML = `
    <div class="layout">
      <aside class="side" id="file-panel" ${filesOpen ? '' : 'hidden'}>${renderSide(files.files, st)}</aside>
      <section>
        <div data-rev-host>
          <div class="stats">
            ${icon(t('ui.files'), 'M2 5h8l2 2h10v13H2zM2 10h20', `data-files-toggle aria-controls="file-panel" aria-expanded="${filesOpen}"`, 'button')}
            ${params.file ? `<a class="file-filter" title="${esc(params.file)} · ${t('side.all')}" href="${href(slug, lang, { ...params, file: '', page: 1 })}">${esc(params.file.split('/').pop())} ×</a>` : ''}
            <div class="lang-pair">
              ${language(originals, original, 'original', t('game.original'))}
              <span aria-hidden="true">→</span>
              ${language(game.languages, lang, 'lang', t('game.language'))}
            </div>
            <b title="${t('side.sort.done')} · ${coverage.ready} / ${st.total}">${coverage.label}</b>
            ${renderStageBanner(status?.[lang], canMod)}
            <div class="tool-links">
              ${!st.approved ? '' : !snapshot.on ? icon(t('game.download'), download, `data-act="download" data-slug="${esc(slug)}" data-lang="${esc(lang)}"`, 'button')
                : game.repo ? icon(t('game.download'), download, `href="https://github.com/${esc(game.repo)}/releases?q=${encodeURIComponent(lang + '-')}&expanded=true" target="_blank" rel="noopener"`) : ''}
              ${icon(t('gl.title'), book, `href="#/g/${encodeURIComponent(slug)}/glossary"`)}
              ${canManage ? icon(t('game.settings'), sliders, `href="${settingsHref}"`) : ''}
            </div>
          </div>
          <div class="rev-box" hidden></div>
        </div>
        ${ban ? renderBanBanner(ban) : ''}
        ${!st.total ? `<div class="empty">${t('game.noStrings')}${canManage ? ' ' + t('game.noStringsUpload', { href: settingsHref }) : ''}</div>` : ''}
        <div class="toolbar">
          <nav class="tabs">${filters.map((id) => `<a href="${href(slug, lang, { ...params, filter: id, page: 1 })}" class="${params.filter === id ? 'on' : counts[id] === 0 ? 'zero' : ''}">${id === 'wip' ? 'WIP' : t('filter.' + id)} <small>${counts[id]}</small></a>`).join('')}</nav>
          <input class="search" type="search" placeholder="${esc(t('game.search'))}" value="${esc(params.q)}" data-act="search">
        </div>
        ${data.strings.length ? data.strings.map(renderString).join('') : `<div class="empty">${t('game.nothing')}</div>`}
        ${pages > 1 ? renderPager(slug, lang, params, pages) : ''}
      </section>
    </div>`;
  for (const card of view.querySelectorAll('[data-string]')) restoreTranslation(card);
  if (qs.has('line')) {
    const card = view.querySelector(`[data-string="${line}"]`);
    const variant = Number(q.get('variant'));
    const approved = q.get('approved') === '1';
    const item = card?.querySelector(approved ? '.approved' : `[data-share-variant="${variant}"]`);
    if (!card || ((variant || approved) && !item)) toast(t('str.linkMissing'));
    const target = item || card;
    const text = variant || approved ? item?.querySelector('.atext, .vtext') : card?.querySelector('[data-source-text]');
    if (target && !(q.has('span') && highlightSelection(text, q.get('span')))) {
      target.scrollIntoView({ block: 'center' });
      target.classList.add('link-focus');
      setTimeout(() => target.classList.remove('link-focus'), 3000);
    }
  }
  drafts.bind(view.querySelector('.pager input'), ['page', slug, lang, params.file, params.q, params.filter, params.page]);
}

function restoreTranslation(card) {
  const ta = card.querySelector('textarea[data-act=draft]');
  if (!ta || !me || !drafts.bind(ta, ['translation', state.slug, state.lang, ta.dataset.id])) return;
  card.querySelector('.propose').hidden = false;
  card.querySelector('.draft-toggle').setAttribute('aria-expanded', 'true');
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}

function renderPager(slug, lang, params, pages) {
  const page = params.page;
  const url = target => href(slug, lang, { ...params, page: target });
  const arrow = (target, key, symbol) => {
    const label = esc(t(key));
    const attrs = `title="${label}" aria-label="${label}"`;
    return target < 1 || target > pages
      ? `<button type="button" disabled ${attrs}>${symbol}</button>`
      : `<a href="${url(target)}" ${attrs}>${symbol}</a>`;
  };
  const links = [];
  const start = Math.max(1, Math.min(page - 2, pages - 4));
  const first = start <= 3 ? 1 : start;
  const last = start + 4 >= pages - 2 ? pages : start + 4;
  if (first > 1) links.push(`<a href="${url(1)}">1</a><span aria-hidden="true">…</span>`);
  for (let n = first; n <= last; n++) {
    links.push(n === page
      ? `<strong aria-current="page">${n}</strong>`
      : `<a href="${url(n)}">${n}</a>`);
  }
  if (last < pages) links.push(`<span aria-hidden="true">…</span><a href="${url(pages)}">${pages}</a>`);
  return `<form class="pager">
    <nav aria-label="${esc(t('game.page'))}">${arrow(page - 1, 'game.prev', '‹')}${links.join('')}${arrow(page + 1, 'game.next', '›')}</nav>
    <div><input aria-label="${esc(t('game.page'))}" type="text" inputmode="numeric" name="page" pattern="[0-9]+" data-pages="${pages}" placeholder="1–${pages}" required>
      <button type="submit">${t('game.go')}</button></div>
  </form>`;
}

view.addEventListener('input', event => {
  if (event.target.matches('.pager input')) event.target.setCustomValidity('');
});

view.addEventListener('submit', event => {
  if (!event.target.matches('.pager')) return;
  event.preventDefault();
  const field = event.target.elements.page;
  const page = Number(field.value);
  const pages = Number(field.dataset.pages);
  if (!Number.isInteger(page) || page < 1 || page > pages) {
    field.setCustomValidity(t('game.page') + ' (1–' + pages + ')');
    field.reportValidity();
    return;
  }
  drafts.clear(field);
  location.hash = href(state.slug, state.lang, { ...state.params, page });
});

const stageIcons = {
  open: 'M12 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0M1 21v-2a6 5 0 0 1 6-5h2a6 5 0 0 1 6 5v2M16 3a4 4 0 0 1 0 8m1 3a6 5 0 0 1 5 5v2',
  review: 'M8 5H4v17h16V5h-4M8 2h8v5H8zM8 14l3 3 5-6',
  done: 'M5 10h14v11H5zM8 10V6a4 4 0 0 1 8 0v4M12 14v3',
};

function renderStageBanner(info, canMod) {
  const cur = info?.status || 'open';
  const [, , desc] = stageInfo(cur);
  const when = info?.updated_at ? ` · ${esc(info.by || '')} ${new Date(info.updated_at).toLocaleDateString(getLocale())}` : '';
  const rev = `<span class="rev-label" title="${esc(t('rev.help'))}">${t('rev.label', { n: info?.revision ?? 1 })}</span>`;
  const label = `<span class="stage ${cur}" title="${esc(desc)}${when}">${esc(stageInfo(cur)[1])}</span> ${rev}`;
  if (!canMod || snapshot.on) return `<div>${label}</div>`;
  return `<div class="stage-tools">
    <div role="group" aria-label="${t('stage.aria')}">
      ${STAGES.map(k => {
        const [, name, help] = stageInfo(k);
        return icon(name, stageIcons[k], `type="button" data-act="stage" data-v="${k}" aria-pressed="${k === cur}"`,
          'button', name + ' · ' + help + (k === cur ? when : ''));
      }).join('')}
    </div>
    ${rev}${revisionButton(state.slug, state.lang, state.st.approved + state.st.stale, cur)}
  </div>`;
}

// Start and undo revisions

function revisionButton(slug, lang, count, stage) {
  const attrs = `type="button" data-rev-open data-slug="${esc(slug)}" data-lang="${esc(lang)}" data-count="${count}" data-stage="${esc(stage)}"`;
  return icon(t('rev.new'), newRevision, attrs, 'button', t('rev.new') + ' · ' + t('rev.help'));
}

document.addEventListener('click', async (e) => {
  const open = e.target.closest('[data-rev-open]');
  if (open) {
    const { slug, lang, count, stage } = open.dataset;
    const box = open.closest('[data-rev-host]').querySelector('.rev-box');
    box.hidden = false;
    // Confirm inline before archiving approvals.
    box.innerHTML = `<div class="rev-confirm" data-slug="${esc(slug)}" data-lang="${esc(lang)}" data-stage="${esc(stage)}">
      <p>${t('rev.confirm', { n: count })}</p>
      ${stage === 'done' ? `<p class="muted">${t('rev.doneStage')}</p>` : ''}
      <label>${t('rev.stage')} <select data-rev-stage>
        ${stage === 'done' ? '' : `<option value="">${t('rev.keepStage', { stage: esc(stageInfo(stage)[1]) })}</option>`}
        <option value="review" selected>${esc(stageInfo('review')[1])}</option>
        <option value="open">${esc(stageInfo('open')[1])}</option>
      </select></label>
      <div class="actions"><button type="button" class="btn small bad" data-rev-go>${t('rev.go')}</button><button type="button" class="btn small" data-rev-cancel>${t('common.cancel')}</button></div>
    </div>`;
    return;
  }
  if (e.target.closest('[data-rev-cancel]')) {
    const box = e.target.closest('.rev-box');
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  const go = e.target.closest('[data-rev-go]');
  if (!go) return;
  const c = go.closest('.rev-confirm');
  const { slug, lang } = c.dataset;
  const path = `/games/${encodeURIComponent(slug)}/revision`;
  try {
    go.disabled = true;
    const r = await api(path, { method: 'POST', body: { lang, stage: c.querySelector('[data-rev-stage]').value || undefined } });
    toast(t('rev.done', { n: r.revision, archived: r.archived }), {
      label: t('rev.undo'),
      run: async () => {
        await api(`${path}/undo`, { method: 'POST', body: { lang, stage: r.previousStage } });
        await route();
      },
    });
    await route();
  } catch (err) {
    go.disabled = false;
    toast(err.message);
  }
});

/** Show the reason and duration of an active ban. */
function renderBanBanner(ban) {
  const until = ban.until ? t('ban.until', { date: esc(new Date(ban.until).toLocaleString(getLocale())) }) : t('ban.forever');
  return `<div class="stage-banner ban" role="alert"><b>${t(ban.game ? 'ban.game' : 'ban.global')}</b><span>${ban.reason ? t('ban.reason', { reason: esc(ban.reason) }) + ' · ' : ''}${until}</span><span class="muted">${t('ban.readOnly')}</span></div>`;
}

/** Check whether the user can submit another variant. */
function variantLimitHint(s) {
  const L = state.data.limits;
  if (!me || !L || state.data.canModerate) return '';
  const mine = s.variants.filter((v) => v.author === me.login).length;
  if (L.perUserString && mine >= L.perUserString) return t('limit.perUser', { n: L.perUserString });
  if (L.perString && s.variants.length >= L.perString) return t('limit.perString', { n: L.perString });
  return '';
}

const aiBadge = () => ` <span class="ai" title="${esc(t('str.aiTitle'))}">${t('str.ai')}</span>`;

function renderOriginal(row) {
  const primary = state.game.source_lang;
  const { code, value } = selectedSource(row, primary, state.original);
  const fallback = code !== state.original ? `<b class="source-lang">${esc(langName(code))}</b> ` : '';
  const annotate = text => {
    let html = '', cursor = 0;
    for (const { start, end, indexes } of termRanges(text, row.glossary || [], primary, code)) {
      html += esc(text.slice(cursor, start)) + `<span class="term-hit" tabindex="0" data-hit="${indexes.join(',')}">${esc(text.slice(start, end))}</span>`;
      cursor = end;
    }
    return html + esc(text.slice(cursor));
  };
  return `<div class="source" tabindex="0" lang="${esc(code)}">${fallback}<span data-source-text>${renderRich(value, row.key, state.game.rich_text, state.slug, state.modes.get(row.id), annotate)}</span></div>`;
}

const hideGlossaryTip = setupTooltips(view, el => {
  if (el.hasAttribute('data-help')) return esc(el.dataset.help);
  const row = state.data.strings.find(s => s.id == el.closest('[data-string]').dataset.string);
  if (el.hasAttribute('data-string-key')) return row ? `<code>${esc(row.key)}</code><br><small>${esc(row.file)}</small>` : '';
  const target = el.closest('[data-rich-tip]');
  const rule = target && state.game.rich_text.rules[target.dataset.richTip];
  const info = rule ? `<div>${ruleLabel(rule)}${gameImage(rule, state.game.rich_text, state.slug)}</div>` : '';
  if (!el.dataset.hit) return info;
  const primary = state.game.source_lang;
  const { code } = selectedSource(row, primary, state.original);
  const hits = el.dataset.hit.split(',').map(i => row.glossary[i]).filter(Boolean);
  const entry = hits.find(e => code === primary ? e.source_description : e.lang === code) || hits[0];
  if (!entry) return info;
  const local = code !== primary && entry.lang === code && entry.translation;
  const word = local ? entry.translation : entry.term;
  const description = local ? entry.description : entry.source_description;
  const sprite = hits.find(e => e.sprite_id)?.sprite_id;
  const image = sprite ? `<img alt="" src="${esc(API)}/games/${encodeURIComponent(state.slug)}/glossary/sprites/${encodeURIComponent(sprite)}">` : '';
  return info + `<div lang="${esc(local ? code : primary)}">${image}<b>${esc(word)}</b>${description ? '<p>' + esc(description) + '</p>' : ''}</div>`;
});

// Reload just the formatting on return from the glossary. Leave drafts,
// validation messages, votes and moderation controls in place.
document.addEventListener('visibilitychange', async () => {
  const page = state;
  if (document.hidden || !page || snapshot.on || !view.querySelector('[data-string]')) return;
  try {
    const response = await fetch(API + '/games/' + encodeURIComponent(page.slug) + '/rich-text');
    if (!response.ok) return;
    const { rich_text } = await response.json();
    if (page !== state || JSON.stringify(rich_text) === JSON.stringify(page.game.rich_text)) return;
    page.game.rich_text = rich_text;
    installFonts(rich_text, assetPath(page.slug));
    for (const row of page.data.strings) updateTextMode(row, true);
  } catch { /* Offline: keep the current page. */ }
});

function updateTextMode(row, refreshEditor = false) {
  const card = view.querySelector(`[data-string="${row.id}"]`);
  if (!card) return;
  hideGlossaryTip();
  const next = document.createElement('template');
  next.innerHTML = renderString(row);
  for (const selector of ['.text-mode', '.source', '.atext', '.vtext']) {
    const updated = next.content.querySelectorAll(selector);
    card.querySelectorAll(selector).forEach((el, i) => { if (updated[i]) el.replaceWith(updated[i]); });
  }
  if (refreshEditor && card.querySelector('.draft-tools')) {
    const ta = card.querySelector('textarea');
    const edit = card.querySelector('[data-edit][aria-pressed=true]')?.dataset.edit || 'preview';
    card.querySelector('.draft-tools').replaceWith(next.content.querySelector('.draft-tools'));
    ta.hidden = !!card.querySelector('.rich-draft');
    if (edit !== 'preview' && ta.hidden) card.querySelector('[data-edit=' + edit + ']').click();
    else ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

view.addEventListener('click', event => {
  const button = event.target.closest('[data-mode]');
  if (!button || button.getAttribute('aria-pressed') === 'true') return;
  const card = button.closest('[data-string]');
  const row = state.data.strings.find(s => s.id == card.dataset.string);
  const mode = button.dataset.mode;
  state.modes.set(row.id, mode);
  store.set('text-mode:' + state.slug + ':' + row.id, mode === 'preview' ? null : mode);
  updateTextMode(row);
  card.querySelector(`[data-mode="${mode}"]`).focus({ preventScroll: true });
});

function renderString(s) {
  const mode = state.modes.get(s.id) || 'preview';
  const format = value => renderRich(value, s.key, state.game.rich_text, state.slug, mode);
  const tags = (state.game.rich_text?.rules || []).filter(r => s.key.startsWith(r.prefix || ''));
  const mod = state.data.canModerate && state.can.approve;
  const { propose: canPropose, vote: canVote } = state.can;
  const limitHint = canPropose ? variantLimitHint(s) : '';
  const voteTitle = (v) => (state.ban ? t('str.banned') : canVote ? (v.mine ? t('str.unvote') : t('str.vote')) : t('str.voteClosed'));
  // Managers can open the ban form with the author preselected.
  const banLink = (author) =>
    state.canManage && me && author && author !== me.login
      ? ` · <a class="link" href="#/g/${encodeURIComponent(state.slug)}/settings?ban=${encodeURIComponent(author)}" title="${esc(t('str.banTitle', { name: author }))}">${t('str.ban')}</a>`
      : '';
  // External attribution is display-only. Forum permissions still use v.author.
  const authorLabel = (v) => {
    if (v.author) return esc(v.author);
    if (state.slug === 'rimworld' && state.lang === 'ru' && !v.ai && s.context) {
      const refs = s.context.split('\n').filter(line => line.startsWith('LF-PR #'));
      const name = refs.length === 1 && rimworldPRAuthors.get(refs[0]);
      if (name && s.variants.filter(other => !other.author && !other.ai).length === 1) return esc(name);
    }
    return esc(t('str.anon'));
  };
  const share = (variant, approved = false) => {
    const url = new URL(href(state.slug, state.lang, { line: String(s.id), variant: variant ? String(variant) : null, approved: approved ? '1' : null }), location.href);
    return icon(t(variant || approved ? 'str.linkVariant' : 'str.linkLine'), 'M10 14l4-4M7 11l-2 2a4 4 0 0 0 6 6l2-2M11 7l2-2a4 4 0 0 1 6 6l-2 2',
      `type="button" data-copy="${esc(url.href)}"`, 'button');
  };
  const chosenVariant = s.stale ? null : s.variants.find((v) => v.id === s.approved_variant);
  const statusTip = [t(s.stale ? 'str.sourceChanged' : 'str.approved'), s.approved_by].filter(Boolean).join(' · ');
  const approved = s.approved_text != null
    ? `<div data-share-variant="${chosenVariant?.id || ''}" class="approved ${s.stale ? 'stale' : ''}">
        <div>
          ${chosenVariant ? `<header class="vmeta">${share(chosenVariant.id)}${authorLabel(chosenVariant)}${chosenVariant.ai ? aiBadge() : ''}${chosenVariant.votes ? ` · ▲ ${chosenVariant.votes}` : ''}</header>` : ''}
          <div class="atext" tabindex="0">${format(s.approved_text)}</div>
        </div>
        <div class="vactions">
          ${chosenVariant ? '' : share(null, true)}
          ${icon(statusTip, s.stale ? 'M12 3 2 21h20L12 3M12 9v5m0 3v.1' : 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M7 12l3 3 7-7', 'role="img" tabindex="0"', 'span')}
          ${mod ? icon(t('str.unapprove'), 'M9 5 3 11l6 6M3 11h11a6 6 0 0 1 6 6v2', `type="button" data-act="unapprove" data-id="${s.id}"`, 'button') : ''}
        </div>
      </div>`
    : '';
  const variants = s.variants
    .filter((v) => v !== chosenVariant)
    .map((v) => {
      const canDelete = me && state.stage !== 'done' && ((v.author === me.login && canPropose) || mod);
      return `<li class="variant" data-share-variant="${v.id}">
        <div><header class="vmeta">${share(v.id)}${authorLabel(v)}${v.ai ? aiBadge() : ''}${banLink(v.author)}</header>
          <div class="vtext" tabindex="0">${format(v.text)}</div></div>
        <div class="vactions">
          <button class="vote ${v.mine ? 'mine' : ''}" data-act="vote" data-id="${v.id}" data-mine="${v.mine ? 1 : 0}" title="${esc(voteTitle(v))}" ${canVote ? '' : 'disabled'}><span>${v.votes}</span></button>
          ${mod ? `<button class="variant-icon" aria-label="${t('str.approve')}" title="${t('str.approve')}" data-act="approve" data-id="${s.id}" data-variant="${v.id}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 12 5 5L20 6"/></svg></button>` : ''}
          ${canDelete ? `<button class="variant-icon" aria-label="${t('str.delete')}" data-act="delete" data-id="${v.id}" title="${esc(t('str.deleteTitle'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/></svg></button>` : ''}
        </div>
      </li>`;
    })
    .join('');
  return `<article class="str" data-string="${s.id}">
    <div class="str-src">
      <div class="text-mode">
        <button class="string-key" type="button" aria-label="${t('str.keyTip')}" data-string-key>#</button>${share()}
        ${tags.length ? `<div role="group" aria-label="${t('str.mode')}">
      <button type="button" data-mode="markup" aria-pressed="${mode === 'markup'}">${t('str.markup')}</button>
      <button type="button" data-mode="preview" aria-pressed="${mode === 'preview'}">${t('gl.sample')}</button>
      <button type="button" data-mode="breaks" aria-pressed="${mode === 'breaks'}">${t('gl.onlyBreaks')}</button>
    </div>` : ''}</div>
      ${s.context ? `<div class="context">${esc(s.context)}</div>` : ''}
      ${renderOriginal(s)}
    </div>
    <div class="str-tr">
    ${approved}
    ${variants ? `<ul class="variants">${variants}</ul>` : ''}
    ${limitHint && !mod ? `<p class="muted limit-hint">${limitHint}</p>` : canPropose || mod ? `
    <button class="draft-toggle" type="button" aria-expanded="false" aria-controls="draft-${s.id}"
      title="${esc(t('str.placeholder'))}" aria-label="${esc(t('str.placeholder'))}">${addIcon}</button>
    <div class="propose" id="draft-${s.id}" hidden>
      <div class="draft-tools">${tags.length && me ? draftTools(tags) : ''}</div>
      <textarea rows="2" placeholder="${esc(me ? t('str.placeholder') : t('str.loginToPropose'))}" data-act="draft" data-id="${s.id}" ${me ? (tags.length ? 'hidden' : '') : 'disabled'}></textarea>
      <div class="propose-row" hidden>
        ${icon(t('str.copySource'), 'M9 9h12v12H9zM15 6V3H3v12h3', `type="button" data-act="copy-source" data-id="${s.id}"`, 'button')}
        ${mod ? icon(t('str.approveText'), 'M4 12l5 5L20 6', `type="button" data-act="approve-text" data-id="${s.id}"`, 'button') : ''}
        ${canPropose ? icon(t('str.propose'), 'M3 3l18 9-18 9 3-9zM6 12h15', `type="button" data-act="propose" data-id="${s.id}"`, 'button') : ''}
      </div>
      <ul class="issues"></ul>
    </div>` : ''}
  </div>
  </article>`;
}

function showIssues(card, issues) {
  const box = card.querySelector('.issues');
  if (box) box.innerHTML = (issues || []).map((i) => `<li class="${i.level}">${esc(i.message)}</li>`).join('');
}

/** Update the vote control in place. */
function setVoteButton(btn, mine, votes) {
  btn.classList.toggle('mine', mine);
  btn.dataset.mine = mine ? '1' : '0';
  btn.title = mine ? t('str.unvote') : t('str.vote');
  btn.querySelector('span').textContent = votes;
}

// Translation actions
const lang = () => state?.lang;

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  if (act === 'login') return login();
  if (act === 'logout') return logout();
  if (act === 'undo') return undoLast();
  if (act === 'snap-retry') return location.reload();
  if (['vote', 'propose', 'approve', 'approve-text', 'unapprove', 'delete', 'copy-source'].includes(act) && !me) return login();
  const card = el.closest('[data-string]');
  try {
    const sid = card ? Number(card.dataset.string) : null;
    const prev = sid ? { ...state.data.strings.find((x) => x.id === sid) } : null;
    const L = lang();
    // Restore the approval that preceded the current action.
    const restoreApproval = async () => {
      if (prev.approved_text == null) await api(`/strings/${sid}/approve?lang=${encodeURIComponent(L)}`, { method: 'DELETE' });
      else if (prev.approved_variant && prev.variants.some((v) => v.id === prev.approved_variant))
        await api(`/strings/${sid}/approve`, { method: 'POST', body: { lang: L, variantId: prev.approved_variant } });
      else await api(`/strings/${sid}/approve`, { method: 'POST', body: { lang: L, text: prev.approved_text } });
      await refreshById(sid);
    };
    if (act === 'vote') {
      const mine = el.dataset.mine === '1';
      const vid = el.dataset.id;
      const r = await api(`/variants/${vid}/vote`, { method: mine ? 'DELETE' : 'POST' });
      // The server clears a previous vote for the same string and language.
      const cleared = r.cleared || [];
      setVoteButton(el, r.mine, r.votes);
      for (const cid of cleared) {
        const b = card.querySelector(`[data-act="vote"][data-id="${cid}"]`);
        if (b) setVoteButton(b, false, Math.max(0, Number(b.querySelector('span').textContent) - 1));
      }
      // The previous vote may belong to the approved variant.
      if (cleared.length) await refreshCard(card);
      toast(r.mine ? t(cleared.length ? 'vote.moved' : 'vote.added') : t('vote.removed'), {
        label: r.mine ? t('undo.vote') : t('undo.unvote'),
        run: async () => {
          if (r.mine) {
            // Undo the new vote and restore the old one.
            await api(`/variants/${vid}/vote`, { method: 'DELETE' });
            for (const cid of cleared) await api(`/variants/${cid}/vote`, { method: 'POST' });
          } else {
            await api(`/variants/${vid}/vote`, { method: 'POST' });
          }
          await refreshById(sid);
        },
      });
    } else if (act === 'propose') {
      const ta = card.querySelector('textarea');
      const text = ta.value;
      const r = await api(`/strings/${el.dataset.id}/variants`, { method: 'POST', body: { lang: L, text } });
      drafts.clear(ta, text);
      toast(r.issues?.length ? t('variant.addedIssues') : t('variant.added'), {
        label: t('undo.propose'),
        run: async () => {
          await api(`/variants/${r.id}`, { method: 'DELETE' });
          await refreshById(sid);
          const t2 = document.querySelector(`[data-string="${sid}"] textarea`);
          if (t2) {
            t2.closest('[data-string]').querySelector('.draft-toggle')?.click();
            t2.value = text;
            t2.dispatchEvent(new Event('input', { bubbles: true }));
          }
        },
      });
      await refreshCard(card);
    } else if (act === 'approve' || act === 'approve-text') {
      const body = act === 'approve' ? { lang: L, variantId: Number(el.dataset.variant) } : { lang: L, text: card.querySelector('textarea').value };
      await api(`/strings/${el.dataset.id}/approve`, { method: 'POST', body });
      if (act === 'approve-text') drafts.clear(card.querySelector('textarea'), body.text);
      toast(t('approve.done'), { label: t('undo.approve'), run: restoreApproval });
      await refreshCard(card);
    } else if (act === 'unapprove') {
      await api(`/strings/${el.dataset.id}/approve?lang=${encodeURIComponent(L)}`, { method: 'DELETE' });
      toast(t('approve.removed'), { label: t('undo.unapprove'), run: restoreApproval });
      await refreshCard(card);
    } else if (act === 'delete') {
      const v = prev.variants.find((x) => x.id === Number(el.dataset.id));
      await api(`/variants/${el.dataset.id}`, { method: 'DELETE' });
      toast(t('variant.deleted'), {
        label: t('undo.delete'),
        run: async () => {
          await api(`/strings/${sid}/variants`, { method: 'POST', body: { lang: L, text: v.text } });
          await refreshById(sid);
        },
      });
      await refreshCard(card);
    } else if (act === 'copy-source') {
      const s = state.data.strings.find((x) => x.id === Number(el.dataset.id));
      const ta = card.querySelector('textarea');
      ta.value = selectedSource(s, state.game.source_lang, state.original).value;
      (ta.hidden ? card.querySelector('.rich-draft') : ta).focus();
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
  } catch (err) {
    if (card && err.data?.issues) showIssues(card, err.data.issues);
    // Surface contribution limits and bans directly in the editor.
    else if (card && act === 'propose') showIssues(card, [{ level: 'error', message: err.message }]);
    toast(err.message);
  }
});

/** Refresh one string while preserving local edits. */
async function refreshCard(card) {
  const id = Number(card.dataset.string);
  const s = state.data.strings.find((x) => x.id === id);
  const qs = new URLSearchParams({ lang: state.lang, q: s.key, file: s.file });
  const data = await api(`/games/${encodeURIComponent(state.slug)}/strings?${qs}`);
  const fresh = data.strings.find((x) => x.id === id);
  if (!fresh) return card.remove();
  Object.assign(s, fresh);
  card.outerHTML = renderString(fresh);
  const updated = view.querySelector(`[data-string="${id}"]`);
  if (updated) restoreTranslation(updated);
}

view.addEventListener('click', e => {
  const button = e.target.closest('.draft-toggle');
  if (!button) return;
  if (!me) return login();
  const box = document.getElementById(button.getAttribute('aria-controls'));
  box.hidden = !box.hidden;
  button.setAttribute('aria-expanded', String(!box.hidden));
  if (!box.hidden) box.querySelector('.rich-draft:not([hidden]), textarea:not([hidden])').focus();
});

setupDrafts(view, root => {
  const row = state.data.strings.find(s => s.id == root.closest('[data-string]').dataset.string);
  const config = state.game.rich_text;
  return {
    key: row.key, rules: config.rules,
    spriteButton: (rule, index) => {
      const label = esc(rule.token + ' · ' + rule.sprite);
      return `<button type="button" data-insert="${index}" data-help="${label}" aria-label="${label}">${gameImage(rule, config, state.slug)}</button>`;
    },
    option: rule => {
      const word = rule.open ? renderRich(rule.open + t('gl.exampleWord') + rule.close, row.key, config, state.slug, 'preview', esc, 'sample') : '';
      return `<span>${ruleLabel(rule)}</span><span>${word}</span>${gameImage(rule, config, state.slug)}`;
    },
  };
});

const checkTimers = new WeakMap();
document.addEventListener('input', (e) => {
  const ta = e.target.closest('textarea[data-act="draft"]');
  if (!ta) return;
  const card = ta.closest('[data-string]');
  const draft = card.querySelector('.rich-draft');
  const row = draft && state.data.strings.find(s => s.id == ta.dataset.id);
  const config = state.game.rich_text;
  if (draft && !e.fromEditor) {
    if (ta.value.includes('\n')) {
      const marker = lineMarker(config.rules, row.key);
      const convert = value => value.replaceAll('\n', () => marker);
      const offsets = [ta.selectionStart, ta.selectionEnd].map(i => convert(ta.value.slice(0,i)).length);
      ta.value = convert(ta.value);
      ta.setSelectionRange(...offsets);
    }
    if (ta.hidden) {
      draft.innerHTML = renderRich(ta.value, row.key, config, state.slug, draft.dataset.mode, esc, 'edit');
      // Chrome moves a caret out of an empty inline style. Keep an editable
      // anchor until the user types, without adding it to the wire format.
      for (const span of draft.querySelectorAll('span[data-rich-tip]:empty')) {
        span.dataset.anchor = '';
        span.textContent = '\u200b';
      }
      // Leave a line end for the caret after a final sprite or game line break.
      let tail = draft;
      while (tail.lastChild?.nodeName === 'SPAN') tail = tail.lastChild;
      if (tail.lastChild?.nodeName === 'BR' || tail.lastChild?.nodeName === 'IMG') {
        tail.append(document.createElement('br'));
      }
      for (const sprite of draft.querySelectorAll('img.rich-icon')) sprite.draggable = false;
    }
  }
  if (draft) highlightDraft(draft, row.key, config.rules);
  ta.style.height = 'auto';
  ta.style.height = ta.scrollHeight + 2 + 'px';
  card.querySelector('.draft-toggle').classList.toggle('has-draft', !!ta.value.trim());
  card.querySelector('.propose-row').hidden = !ta.value.trim();
  drafts.save(ta);
  clearTimeout(checkTimers.get(ta));
  if (!ta.value.trim()) return showIssues(card, []);
  checkTimers.set(ta, setTimeout(async () => {
    if (!ta.isConnected) return;
    const text = ta.value;
    try {
      const r = await api(`/strings/${ta.dataset.id}/variants`, { method: 'POST', body: { lang: lang(), text: ta.value, check: true } });
      if (ta.value === text) showIssues(card, r.issues);
    } catch {}
  }, 400));
});

document.addEventListener('keydown', (e) => {
  const typing = e.target.closest?.('input, textarea, select, [contenteditable]');
  if (!typing && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey &&
      (e.code === 'KeyA' || e.key.toLowerCase() === 'a')) {
    const block = e.target.closest?.('.str :is(.source, .vtext, .atext)');
    if (block) {
      e.preventDefault();
      const text = block.querySelector('[data-source-text]') || block;
      window.getSelection().selectAllChildren(text);
      return;
    }
  }
  if (!typing && (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    undoLast();
    return;
  }
  if (e.target.matches?.('textarea[data-act="draft"], .rich-draft') && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    e.target.closest('[data-string]').querySelector('[data-act="propose"]')?.click();
  }
});

// Only moderators can change the stage.
async function setStage(next) {
  await api(`/games/${encodeURIComponent(state.slug)}/status`, { method: 'POST', body: { lang: state.lang, status: next } });
  await route();
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-act=stage]');
  if (!b || !state || b.dataset.v === state.stage) return;
  const prev = state.stage;
  const next = b.dataset.v;
  try {
    await setStage(next);
    toast(t('stage.changed', { stage: stageInfo(next)[1] }), { label: t('undo.stage'), run: () => setStage(prev) });
  } catch (err) {
    toast(err.message);
  }
});

document.addEventListener('change', (e) => {
  if (e.target.matches('select[data-act="original"]')) {
    hideGlossaryTip();
    state.original = e.target.value;
    store.set('source:' + state.slug, state.original);
    for (const row of state.data.strings) {
      const current = view.querySelector(`[data-string="${row.id}"] .source`);
      if (current) current.outerHTML = renderOriginal(row);
    }
  }
  if (e.target.matches('select[data-act="lang"]')) location.hash = href(state.slug, e.target.value, { ...state.params, page: 1 }).slice(1);
});

let searchTimer;
document.addEventListener('input', (e) => {
  if (!e.target.matches('input[data-act="search"]')) return;
  clearTimeout(searchTimer);
  const searchKey = drafts.key(['pending-search', state.slug, state.lang, location.hash]);
  store.set(searchKey, e.target.value);
  searchTimer = setTimeout(() => {
    store.set(searchKey, null);
    if (!e.target.isConnected) return;
    location.hash = href(state.slug, state.lang, { ...state.params, q: e.target.value.trim(), page: 1 }).slice(1);
  }, 400);
});

window.addEventListener('hashchange', () => {
  const fromPager = document.activeElement?.closest('.pager');
  const focusSearch = document.activeElement?.matches?.('input[data-act="search"]');
  route().then(() => {
    if (fromPager) window.scrollTo(0, 0);
    if (focusSearch) {
      const s = document.querySelector('input[data-act="search"]');
      s?.focus();
      s?.setSelectionRange(s.value.length, s.value.length);
    }
  });
});

// Restore the selected locale or use the browser preference.
uiPrefs.locale = await setLocale(detectLocale(uiPrefs.locale));
await loadMe();
renderAccount();
route();

// ======================================================================
// Game creation, settings and file management
// ======================================================================

const FORMAT_HINT_KEYS = ['rimworld', 'json', 'json-nested', 'gunpoint'];

let formatsCache = null;
async function loadFormats(force = false) {
  if (!formatsCache || force) formatsCache = (await api('/formats')).formats;
  return formatsCache;
}
const fmtInfo = (list, slug) => {
  const f = list.find((x) => x.slug === slug) || { slug, title: slug, extensions: [], kind: 'custom' };
  return { ...f, name: f.title, ext: f.extensions, hint: FORMAT_HINT_KEYS.includes(slug) ? t('fmt.hint.' + slug) : t('fmt.hint.default', { ext: f.extensions.join(', ') }) };
};
const KINDS = ['builtin', 'preset', 'custom'];
const kindTitle = (kind) => t('fmt.kind.' + kind);
function formatOptions(list, selected) {
  return KINDS.map((kind) => {
    const items = list.filter((f) => f.kind === kind);
    if (!items.length) return '';
    return `<optgroup label="${esc(kindTitle(kind))}">${items
      .map((f) => `<option value="${esc(f.slug)}" ${f.slug === selected ? 'selected' : ''}>${esc(f.title)} (${esc(f.extensions.join(', '))})</option>`)
      .join('')}</optgroup>`;
  }).join('');
}

// File extension mapping

/** Map an extension to - to copy its files unchanged. */
const RAW = '-';
/** Return a lowercase dotted file extension. */
const extOf = (path) => {
  const base = path.split('/').pop() || '';
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i).toLowerCase() : '';
};
const formatTitle = (list, slug) => (slug === RAW ? t('fmap.raw') : list.find((f) => f.slug === slug)?.title || slug);
/** Summarize formats for the game card. */
const usedFormats = (g) => [...new Set(Object.values(g.format_map || {}).filter((v) => v !== RAW))].join(', ') || g.format || '';
/** Resolve a specific extension before falling back to the wildcard. */
const mappedFormat = (map, path) => map?.[extOf(path)] ?? map?.['*'];
/** Find formats registered for this extension. */
const formatsForExt = (list, ext) => list.filter((f) => f.extensions.some((e) => e.toLowerCase() === ext));
/** Build options for the format mapping table. */
function mapOptions(list, selected, emptyLabel) {
  return `${emptyLabel ? `<option value="" ${selected ? '' : 'selected'}>${esc(emptyLabel)}</option>` : ''}
    <option value="${RAW}" ${selected === RAW ? 'selected' : ''}>${esc(t('fmap.raw'))}</option>
    ${formatOptions(list, selected)}`;
}

const slugify = (s) =>
  s.toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);

const parseLangs = (v) => v.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);

async function renderNewGame() {
  crumbs.innerHTML = `${gamesCrumb()} / ${t('new.title')}`;
  docTitle(t('new.title'));
  if (snapshot.on) {
    view.innerHTML = `<div class="empty">${t('snap.readOnly')}</div>`;
    return;
  }
  if (!me) {
    view.innerHTML = `<div class="empty">${t('new.loginPrompt', { button: `<button class="btn primary" data-act="login">${t('new.loginButton')}</button>` })}</div>`;
    return;
  }
  view.innerHTML = `
    <form class="panel form" data-form="new-game">
      <h1>${t('new.title')}</h1>
      <label>${t('new.name')}<input name="title" required maxlength="200" placeholder="RimWorld" autocomplete="off"></label>
      <label>${t('new.slug')}<input name="slug" required pattern="[a-z0-9][a-z0-9\\-]{0,62}" placeholder="rimworld" autocomplete="off">
        <small>${t('new.slugHint')}</small></label>
      <p class="muted">${t('new.formatAuto')} ${t('new.formatHint')}</p>
      <div class="row2">
        <label>${t('new.sourceLang')}<input name="sourceLang" value="en" required></label>
        <div class="field"><span class="field-label">${t('new.languages')}</span>${langPicker('languages', ['ru'])}<small>${t('new.languagesHint')}</small></div>
      </div>
      <label>${t('info.description')} <span class="muted">(${t('info.optional')})</span><textarea name="description" rows="3" maxlength="5000" placeholder="${esc(t('info.descriptionPh'))}"></textarea></label>
      <div class="row2">
        <label>${t('info.steam')} <span class="muted">(${t('info.optional')})</span><input name="link_steam" type="url" placeholder="https://store.steampowered.com/app/…"></label>
        <label>${t('info.site')} <span class="muted">(${t('info.optional')})</span><input name="link_site" type="url" placeholder="https://…"></label>
      </div>
      <label>${t('new.repo')}<input name="repo" placeholder="owner/name">
        <small>${t('new.repoHint')}</small></label>
      <div class="actions"><button class="btn primary">${t('new.create')}</button><a class="btn" href="#/">${t('common.cancel')}</a></div>
      <ul class="issues"></ul>
    </form>`;
  const form = view.querySelector('form');
  drafts.form(form, 'new-game');
  let slugTouched = !!form.slug.value;
  if (!slugTouched && form.title.value) form.slug.value = slugify(form.title.value);
  form.slug.addEventListener('input', () => (slugTouched = true));
  form.title.addEventListener('input', () => {
    if (!slugTouched) form.slug.value = slugify(form.title.value);
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = form.elements;
    try {
      const saved = drafts.pending(form);
      const r = await api('/games', {
        method: 'POST',
        body: {
          title: f.title.value,
          slug: f.slug.value,
          sourceLang: f.sourceLang.value.trim(),
          languages: parseLangs(f.languages.value),
          repo: f.repo.value,
          description: f.description.value,
          links: linksFromForm(form),
        },
      });
      toast(t('new.created'));
      saved();
      location.hash = `#/g/${encodeURIComponent(r.slug)}/settings`;
    } catch (err) {
      form.querySelector('.issues').innerHTML = `<li class="error">${esc(err.message)}</li>`;
    }
  });
}

const settingsIcons = {
  save: 'M3 3h14l4 4v14H3zM7 3v6h9V3M7 21v-8h10v8',
  upload: 'M12 16V3m-6 6 6-6 6 6M4 15v6h16v-6',
  reparse: 'M20 10A8 8 0 0 0 6 6L3 9m0-6v6h6M4 14a8 8 0 0 0 14 4l3-3m0 6v-6h-6',
  add: 'M4 12h16M12 4v16',
  files: 'M8 3h8l5 5v10H8zM15 3v6h6M4 7v15h13',
  folder: 'M2 5h8l2 3h10v12H2zM2 10h20',
  remove: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
  assign: 'M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 21v-2a7 5 0 0 1 12-4M18 11v10m-5-5h10',
};

function helpTip(html) {
  const template = document.createElement('template');
  template.innerHTML = html;
  const text = esc(template.content.textContent);
  return `<span class="help-tip" tabindex="0" role="note" aria-label="${text}" data-help="${text}">?</span>`;
}

function settingsButton(key, action, attrs = '', primary = true) {
  const name = t(key);
  const title = action === 'reparse' ? name + ' · ' + t('set.reparseTitle') : name;
  if (action === 'save') attrs += ' data-save';
  return icon(name, settingsIcons[action], attrs + (primary ? ' data-primary' : ''), 'button', title);
}

async function renderSettings(slug, q = new URLSearchParams()) {
  const [data, { bans }, { stats, references = [], formats: extStats }] = await Promise.all([
    api(`/games/${encodeURIComponent(slug)}/manage`),
    api(`/games/${encodeURIComponent(slug)}/bans`),
    api(`/games/${encodeURIComponent(slug)}`),
  ]);
  const { game, moderators, files, strings } = data;
  const banDate = (d) => esc(new Date(d).toLocaleString(getLocale()));
  const formats = await loadFormats(true);
  crumbs.innerHTML = `${gamesCrumb()} / <a href="#/g/${encodeURIComponent(slug)}">${esc(game.title)}</a> / ${t('set.title')}`;
  docTitle(t('set.docTitle', { game: game.title }));
  const langOptions = (withAll) =>
    (withAll ? `<option value="*">${t('set.allLangs')}</option>` : '') +
    game.languages.map((l) => `<option value="${esc(l)}">${esc(l)} — ${esc(langName(l))}</option>`).join('');

  view.innerHTML = `
    <div class="page-head"><h1>${esc(game.title)}</h1></div>
    <div class="settings game-settings">
      <form class="panel form" data-form="settings">
        <h2>${t('set.main')}</h2>
        <div class="row2">
          <label>${t('new.name')}<input name="title" value="${esc(game.title)}" required maxlength="200"></label>
          <label>${t('set.repo')}<input name="repo" value="${esc(game.repo || '')}" placeholder="owner/name"></label>
        </div>
        <div class="field"><span class="field-label"><span>${t('new.languages')} ${helpTip(t('set.languagesHint'))}</span></span>${langPicker('languages', game.languages, [game.source_lang, ...references.map((r) => r.lang)])}</div>
        <div class="field-actions">
          <p class="muted">${t('set.address', { slug: `<span class="mono">${esc(game.slug)}</span>`, lang: esc(game.source_lang) })}</p>
          ${settingsButton('common.save', 'save')}
        </div>
        <ul class="issues"></ul>
      </form>

      <form class="panel form" data-form="info">
        <h2>${t('info.title')}</h2>
        <label>${t('info.description')}<textarea name="description" rows="4" maxlength="5000" placeholder="${esc(t('info.descriptionPh'))}">${esc(game.description || '')}</textarea></label>
        <div class="row2">
          ${LINK_KINDS.map((k) => `<label>${t('info.' + k)}<input name="link_${k}" type="url" value="${esc((game.links || []).find((l) => l.kind === k)?.url || '')}" placeholder="https://…"></label>`).join('')}
        </div>
        <div class="field-actions">
          <label><span>${t('info.cover')} ${helpTip(t('info.coverHint'))}</span><input name="cover_url" type="url" value="${esc(game.cover_url || '')}" placeholder="https://…/header.jpg"></label>
          ${settingsButton('common.save', 'save')}
        </div>
        <ul class="issues"></ul>
      </form>

      <form class="panel form" data-form="encodings">
        <h2>${t('enc.title')} ${helpTip(t('enc.help'))}</h2>
        <p>${data.fileEncodings.length ? t('enc.originals', { list: data.fileEncodings.map((x) => `<span class="mono">${esc(x.encoding)}</span> (${x.files})`).join(', ') }) : `<span class="muted">${t('enc.noFiles')}</span>`}</p>
        ${game.languages
          .map((l) => `<div class="enc-row" data-lang="${esc(l)}">
            <label><span>${esc(langName(l))}</span><span class="mono muted">${esc(l)}</span>
              <select name="enc_${esc(l)}">
                <option value="">${t('enc.asSource', { enc: esc(data.fileEncodings.map((x) => x.encoding).join(', ') || 'utf-8') })}</option>
                ${data.encodingList.map((e) => `<option value="${e}" ${game.encodings?.[l] === e ? 'selected' : ''}>${e}</option>`).join('')}
              </select></label>
            <small class="enc-warn" role="alert"></small>
          </div>`)
          .join('')}
        <div class="actions">${settingsButton('common.save', 'save')}</div>
        <ul class="issues"></ul>
      </form>

      <form class="panel form" data-form="formats">
        <h2>${t('fmap.title')} ${helpTip(t('fmap.help'))}</h2>
        <div data-fmap></div>
        <div class="fmap-add"><label>${t('fmap.addExt')}<input name="newExt" placeholder=".txt" autocomplete="off" spellcheck="false"></label>
          ${settingsButton('fmap.add', 'add', 'type="button" data-fmap-add', false)}</div>
        <div class="field-actions">
          <a href="#/formats">${t('fmap.custom')}</a>${settingsButton('set.reparse', 'reparse', 'type="button" data-reparse', false)}
          ${settingsButton('common.save', 'save')}
        </div>
        <ul class="issues"></ul>
      </form>

      <form class="panel form" data-form="source">
        <h2>${t('set.source')} ${helpTip(t('fmap.uploadHint'))}</h2>
        <p class="muted">${t('set.sourceNow', { files: `<b data-count="files">${files}</b>`, strings: `<b data-count="strings">${strings}</b>` })}</p>
        ${filePicker()}
        <div class="field-actions">
          <label class="check"><input type="checkbox" name="replace"> ${t('set.replace')}</label>
          ${settingsButton('set.upload', 'upload')}${files ? settingsButton('set.reparse', 'reparse', 'type="button" data-reparse', false) : ''}
        </div>
        <ul class="issues"></ul>
      </form>

      <form class="panel form" data-form="reference">
        <h2>${t('ref.title')} ${helpTip(t('ref.help', { lang: esc(langName(game.source_lang)) }))}</h2>
        <div data-refs></div>
        <label>${t('new.sourceLang')}<input name="lang" placeholder="ru" required></label>
        ${filePicker(textExtensions(game.format_map), `<button class="btn primary">${t('ref.preview')}</button>`)}
        <ul class="issues"></ul>
      </form>

      <form class="panel form" data-form="originals">
        <h2>${t('orig.title')} ${helpTip(t('orig.help', { days: 30 }))}</h2>
        <div class="orig-tools field-actions">
          <input type="search" name="q" placeholder="${esc(t('orig.filter'))}" aria-label="${esc(t('orig.filter'))}" autocomplete="off">
          <button type="button" class="btn bad" data-orig-del-sel disabled>${t('orig.deleteSel', { n: 0 })}</button>
        </div>
        <div data-orig><p class="muted">${t('app.loading')}</p></div>
        <div class="orig-confirm" hidden></div>
        <div data-orig-trash></div>
        <ul class="issues"></ul>
      </form>

      <form class="panel form" data-form="translation">
        <h2>${t('set.import')} ${helpTip(t('set.importHelp'))}</h2>
        <label>${t('set.lang')}<select name="lang">${langOptions(false)}</select></label>
        ${filePicker(textExtensions(game.format_map))}
        <label class="check"><input type="checkbox" name="ai"> ${t('str.ai')}</label>
        <div class="field-actions">
          <label class="check"><input type="checkbox" name="overwrite"> ${t('set.overwrite')}</label>
          <button class="btn primary">${t('set.importBtn')}</button>
        </div>
        <ul class="issues"></ul>
      </form>

      <form class="panel form accent" data-form="publish">
        <h2>${t('set.publish')} ${helpTip(t('set.publishHelp', { repo: game.repo ? esc(game.repo) : t('set.publishRepoFallback') }))}</h2>
        ${publishResult(q.get('pub'))}
        <fieldset class="pub-langs">
          <legend><span>${t('pub.langs')} ${helpTip(t('pub.others'))}</span></legend>
          ${game.languages
            .map((l) => {
              const st = stats.find((x) => x.lang === l) || { approved: 0, total: 0 };
              // Start with no selection.
              const on = game.languages.length === 1 || q.get('publish') === l;
              return `<label class="check"><input type="checkbox" name="langs" value="${esc(l)}" ${on ? 'checked' : ''}> <b>${esc(langName(l))}</b> <span class="mono muted">${esc(l)}</span> <span class="muted">${t('pub.langApproved', { a: st.approved, t: st.total })}</span></label>`;
            })
            .join('')}
        </fieldset>
        <label><span>${t('set.version')} ${helpTip(t('set.versionHint'))}</span><input name="version" placeholder="${esc(t('set.versionPh'))}" pattern="[0-9A-Za-z][0-9A-Za-z._\\-]{0,39}"></label>
        <div class="field-actions">
          ${game.repo ? `<a href="https://github.com/${esc(game.repo)}" target="_blank" rel="noopener">${t('set.openRepo')}</a>` : `<span class="muted">${t('set.repoFirst')}</span>`}
          <button class="btn primary" ${game.repo ? '' : 'disabled'}>${t('set.publishBtn')}</button>
        </div>
        <ul class="issues"></ul>
      </form>

      <form class="panel form" data-form="moderators">
        <h2>${t('set.mods')}</h2>
        <ul class="mods">${moderators
          .map(
            (m) => `<li><span>${m.avatar_url ? `<img class="avatar" src="${esc(m.avatar_url)}&s=40" alt="">` : ''}<b>${esc(m.login)}</b>
              <span class="muted">${m.lang === '*' ? t('set.modAll') : esc(m.lang)}</span></span>
              <button type="button" class="link" data-act="mod-remove" data-login="${esc(m.login)}" data-lang="${esc(m.lang)}">${t('common.remove')}</button></li>`,
          )
          .join('')}</ul>
        <label><span>${t('set.login')} ${helpTip(t('set.loginHint'))}</span><input name="login" placeholder="nickname" required></label>
        <div class="field-actions">
          <label>${t('set.rights')}<select name="lang">${langOptions(true)}</select></label>
          ${settingsButton('set.assign', 'assign')}
        </div>
        <ul class="issues"></ul>
      </form>

      <form class="panel form" data-form="bans">
        <h2>${t('bans.title')} ${helpTip(t('bans.help'))}</h2>
        ${bans.length ? `<ul class="mods">${bans
          .map(
            (b) => `<li><span><b>${esc(b.login)}</b>
              <span class="muted">${esc(b.reason)} · ${b.until ? t('bans.until', { date: banDate(b.until) }) : t('bans.permanent')}${b.by ? ' · ' + t('bans.by', { name: esc(b.by) }) : ''}</span></span>
              <button type="button" class="link" data-act="ban-remove" data-id="${b.id}">${t('bans.unban')}</button></li>`,
          )
          .join('')}</ul>` : `<p class="muted">${t('bans.none')}</p>`}
        <div class="row2">
          <label>${t('set.login')}<input name="login" placeholder="nickname" required value="${esc(q.get('ban') || '')}" autocomplete="off"></label>
          <label>${t('bans.duration')}<select name="days">
            <option value="1">${t('bans.d1')}</option><option value="7" selected>${t('bans.d7')}</option><option value="30">${t('bans.d30')}</option><option value="">${t('bans.forever')}</option>
          </select></label>
        </div>
        <label>${t('bans.reason')}<input name="reason" required maxlength="500" placeholder="${esc(t('bans.reasonPh'))}"></label>
        <div class="field-actions">
          <label class="check"><input type="checkbox" name="purge"> ${t('bans.purge')}</label>
          <button class="btn bad">${t('bans.submit')}</button>
        </div>
        <ul class="issues"></ul>
      </form>

      <form class="panel form" data-form="rules">
        <h2>${t('set.rules')} ${helpTip(t('set.rulesHelp'))}</h2>
        <div class="field-actions">
          <textarea name="rules" class="mono" rows="8" spellcheck="false">${esc(JSON.stringify(game.rules && Object.keys(game.rules).length ? game.rules : { [game.languages[0]]: [] }, null, 2))}</textarea>
          ${settingsButton('set.rulesSave', 'save')}
        </div>
        <ul class="issues"></ul>
      </form>

      ${me?.is_admin ? `
      <form class="panel form danger" data-form="delete">
        <h2>${t('set.delete')}</h2>
        <p class="muted">${t('set.deleteHelp')}</p>
        <div class="field-actions">
          <label><span>${t('set.deleteConfirm', { slug: `<b class="mono">${esc(game.slug)}</b>` })}</span><input name="confirm" autocomplete="off"></label>
          <button class="btn bad">${t('set.deleteBtn')}</button>
        </div>
        <ul class="issues"></ul>
      </form>` : ''}
    </div>`;

  const forms = Object.fromEntries([...view.querySelectorAll('form[data-form]')].map((f) => [f.dataset.form, f]));
  const encodingActions = forms.encodings.querySelector('.actions');
  encodingActions.prepend(encodingActions.previousElementSibling);
  encodingActions.className = 'field-actions';
  const watchSave = form => {
    const button = form.querySelector('button[data-save]');
    if (!button) return;
    const value = () => JSON.stringify([...new FormData(form)].filter(([k]) => k !== 'newExt'));
    let base = value();
    const update = () => button.toggleAttribute('data-primary', base !== value());
    button.removeAttribute('data-primary');
    form.addEventListener('input', update);
    form.addEventListener('change', update);
    form.addEventListener('click', () => queueMicrotask(update));
    form.addEventListener('saved', e => { base = e.detail; update(); });
    queueMicrotask(update);
    return value;
  };
  const tracked = new Map();
  for (const [name, form] of Object.entries(forms)) {
    if (name !== 'formats') tracked.set(form, watchSave(form));
    if (name !== 'delete') drafts.form(form, 'settings', slug, name, name === 'bans' ? q.get('ban') : null);
  }
  forms.settings.querySelector('[data-lp-add]').outerHTML = settingsButton('lp.add', 'add', 'type="button" data-lp-add', false);
  for (const tip of view.querySelectorAll('label [data-help]')) {
    tip.onclick = event => event.preventDefault();
  }
  for (const btn of view.querySelectorAll('[data-pick]')) {
    btn.onclick = () => btn.form.elements[btn.dataset.pick].click();
  }
  const report = (form, items) => (form.querySelector('.issues').innerHTML = items.map(([lvl, msg]) => `<li class="${lvl}">${esc(msg)}</li>`).join(''));
  const busy = (form, on) => form.querySelectorAll('button').forEach((b) => (b.disabled = on));
  const onSubmit = (name, fn) =>
    forms[name]?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = forms[name];
      const saved = drafts.pending(form);
      const submitted = tracked.get(form)?.();
      busy(form, true);
      try {
        await fn(form);
        if (!form.querySelector('.issues .error') && name !== 'publish' && !(name === 'reference' && pending)) {
          saved();
          if (submitted) form.dispatchEvent(new CustomEvent('saved', { detail: submitted }));
        }
      } catch (err) {
        report(form, [['error', err.message]]);
      } finally {
        busy(form, false);
      }
    });

  // Extension and format settings
  let exts = extStats;
  const extRow = (ext, info) => {
    const inMap = Object.prototype.hasOwnProperty.call(game.format_map || {}, ext);
    const sel = inMap ? game.format_map[ext] : '';
    const stale = info && info.strings + info.files > 0 && info.parsed?.length && info.parsed.some((p) => p !== (info.format ?? RAW));
    const fallback = (game.format_map || {})['*'] ?? game.format;
    return `<tr data-ext="${esc(ext)}">
      <td class="mono">${ext === '*' ? `* <span class="muted">${t('fmap.other')}</span>` : esc(ext)}</td>
      <td class="num">${info ? info.files : '—'}</td>
      <td class="num">${info ? info.strings : '—'}</td>
      <td><select name="fmt_${esc(ext)}" aria-label="${esc(ext)}" title="${esc(sel && sel !== RAW ? fmtInfo(formats, sel).hint : '')}">${mapOptions(formats, sel, ext === '*' ? t('fmap.notSet') : t('fmap.byDefault', { name: fallback ? formatTitle(formats, fallback) : t('fmap.raw') }))}</select>
        ${stale ? `<small class="fmap-stale">${t('fmap.stale')}</small>` : ''}</td>
    </tr>`;
  };
  const renderFormatMap = () => {
    const box = forms.formats.querySelector('[data-fmap]');
    const byExt = Object.fromEntries(exts.map((x) => [x.ext, x]));
    const list = [...new Set([...exts.map((x) => x.ext).filter(Boolean), ...Object.keys(game.format_map || {}).filter((k) => k !== '*')])].sort();
    const noExt = byExt[''];
    box.innerHTML = `<table class="fmap-table">
      <thead><tr><th>${t('fmap.ext')}</th><th class="num">${t('fmap.files')}</th><th class="num">${t('fmap.strings')}</th><th>${t('fmap.format')}</th></tr></thead>
      <tbody>${list.map((x) => extRow(x, byExt[x])).join('')}${extRow('*', null)}</tbody></table>
      ${noExt ? `<p class="muted">${t('fmap.noExt', { n: noExt.files })}</p>` : ''}
      ${list.length ? '' : `<p class="muted">${t('fmap.empty')}</p>`}`;
  };
  const refreshFormats = async () => {
    const fresh = await api(`/games/${encodeURIComponent(slug)}`);
    game.format_map = fresh.game.format_map;
    exts = fresh.formats;
    renderFormatMap();
    if (forms.originals.dataset.loaded) await loadOrigLater();
  };
  // Reload the originals panel below.
  let loadOrigLater = async () => {};
  renderFormatMap();
  tracked.set(forms.formats, watchSave(forms.formats));
  forms.formats.querySelector('[data-fmap-add]').addEventListener('click', () => {
    const f = forms.formats;
    let ext = f.newExt.value.trim().toLowerCase();
    if (ext && !ext.startsWith('.')) ext = '.' + ext;
    if (!/^\.[a-z0-9][a-z0-9_-]*(\.[a-z0-9_-]+)*$/.test(ext)) return report(f, [['error', t('fmap.badExt')]]);
    if (!f.querySelector(`tr[data-ext="${CSS.escape(ext)}"]`)) {
      const cands = formatsForExt(formats, ext);
      game.format_map = { ...(game.format_map || {}), [ext]: cands[0]?.slug || RAW };
      renderFormatMap();
    }
    f.newExt.value = '';
    report(f, []);
  });
  onSubmit('formats', async (f) => {
    const format_map = {};
    f.querySelectorAll('tr[data-ext]').forEach((tr) => {
      const v = tr.querySelector('select').value;
      if (v) format_map[tr.dataset.ext] = v;
    });
    const r = await api(`/games/${encodeURIComponent(slug)}/settings`, { method: 'POST', body: { format_map, reparse: true } });
    await refreshFormats();
    const rp = r.reparsed;
    report(f, rp ? [['ok', t('set.reparsed', rp)]] : r.reparse ? [['warn', t('fmap.needReparse', { n: r.reparse })]] : [['ok', t('common.saved')]]);
    f.querySelector('[data-reparse]')?.classList.toggle('primary', !!r.reparse);
  });

  // Warn about incompatible output encodings.
  const encWarn = (row) => {
    const l = row.dataset.lang;
    const chosen = row.querySelector('select').value;
    const targets = chosen ? [chosen] : data.fileEncodings.map((x) => x.encoding);
    const bad = targets.filter((e) => (data.encodingSupport[l] || []).includes(e));
    const ok = data.encodingList.filter((e) => !(data.encodingSupport[l] || []).includes(e) && !e.startsWith('utf-'));
    row.querySelector('.enc-warn').textContent = bad.length
      ? t('enc.warn', { enc: bad.join(', '), lang: langName(l), suggest: [...ok.slice(0, 2), 'utf-8'].join(', ') })
      : '';
  };
  forms.encodings.querySelectorAll('.enc-row').forEach((row) => {
    encWarn(row);
    row.querySelector('select').addEventListener('change', () => encWarn(row));
  });
  onSubmit('encodings', async (f) => {
    const encodings = Object.fromEntries(game.languages.map((l) => [l, f.elements[`enc_${l}`].value]));
    await api(`/games/${encodeURIComponent(slug)}/settings`, { method: 'POST', body: { encodings } });
    report(f, [['ok', t('common.saved')]]);
  });

  onSubmit('info', async (f) => {
    await api(`/games/${encodeURIComponent(slug)}/settings`, {
      method: 'POST',
      body: { description: f.description.value, cover_url: f.cover_url.value, links: linksFromForm(f) },
    });
    report(f, [['ok', t('common.saved')]]);
  });

  onSubmit('settings', async (f) => {
    // Confirm before hiding languages with approved translations.
    try {
      await api(`/games/${encodeURIComponent(slug)}/settings`, {
        method: 'POST',
        body: { title: f.title.value, languages: parseLangs(f.languages.value), repo: f.repo.value, force: f.dataset.force === '1' },
      });
    } catch (err) {
      if (err.status === 422 && f.dataset.force !== '1' && game.languages.some((l) => !parseLangs(f.languages.value).includes(l))) {
        f.dataset.force = '1';
        throw new Error(`${err.message} ${t('set.forceHint')}`);
      }
      throw err;
    }
    toast(t('common.saved'));
    renderSettings(slug);
  });

  onSubmit('source', async (f) => {
    const { files, skipped } = await collectFiles(f, { map: game.format_map || {}, formats });
    if (!files.length) throw new Error(skipped.length ? t('fmap.tooBig', { list: skipped.join(', ') }) : t('set.noFiles', { ext: '' }));
    const total = { added: 0, changed: 0, removed: 0, unchanged: 0, raw: 0 };
    const errors = [];
    const assigned = {};
    const parts = batches(files);
    for (let i = 0; i < parts.length; i++) {
      report(f, [['warn', t('set.uploading', { i: i + 1, n: parts.length })]]);
      const last = i === parts.length - 1;
      const r = await api(`/games/${encodeURIComponent(slug)}/source`, {
        method: 'POST',
        body: { files: parts[i], paths: last && f.replace.checked ? files.map((x) => x.path) : undefined },
      });
      for (const k of Object.keys(total)) total[k] += r[k] || 0;
      errors.push(...r.errors);
      Object.assign(assigned, r.formats || {});
    }
    const newExts = Object.entries(assigned);
    const rawExts = newExts.filter(([, v]) => v === RAW).map(([k]) => k);
    const textFiles = files.filter((x) => !x.data);
    report(f, [
      ['ok', t('set.uploadDone', total)],
      ...(total.raw ? [['ok', t('fmap.rawCount', { n: total.raw })]] : []),
      ...(newExts.length ? [['ok', t('fmap.assigned', { list: newExts.map(([k, v]) => `${k} → ${formatTitle(formats, v)}`).join(', ') })]] : []),
      ...(rawExts.length ? [['warn', t('fmap.rawNotice', { list: rawExts.join(', ') })]] : []),
      ...(skipped.length ? [['warn', t('fmap.tooBig', { list: skipped.join(', ') })]] : []),
      ...(textFiles.length ? [['ok', t('enc.detected', { list: encodingSummary(textFiles) })]] : []),
      ...errors.map((e) => ['error', e]),
    ]);
    toast(t('set.sourceUploaded'));
    const fresh = await api(`/games/${encodeURIComponent(slug)}/manage`);
    f.querySelector('[data-count=files]').textContent = fresh.files;
    f.querySelector('[data-count=strings]').textContent = fresh.strings;
    await refreshFormats();
  });

  // Reparse stored files with the current settings.
  for (const f of [forms.formats, forms.source]) {
    f.querySelector('[data-reparse]')?.addEventListener('click', async () => {
      busy(f, true);
      try {
        const r = await api(`/games/${encodeURIComponent(slug)}/reparse`, { method: 'POST' });
        f.querySelector('[data-reparse]').classList.remove('primary');
        const fresh = await api(`/games/${encodeURIComponent(slug)}/manage`);
        forms.source.querySelector('[data-count=files]').textContent = fresh.files;
        forms.source.querySelector('[data-count=strings]').textContent = fresh.strings;
        await refreshFormats();
        report(f, [['ok', t('set.reparsed', r)], ...r.errors.map((e) => ['error', e])]);
      } catch (err) {
        report(f, [['error', err.message]]);
      } finally {
        busy(f, false);
      }
    });
  }

  // Source file list, downloads and trash
  const orig = { files: [], trash: [], days: 30, q: '', sort: { key: 'name', dir: 'asc' }, sel: new Set() };
  const of = forms.originals;
  const sizeFmt = (n) =>
    n < 1024 ? new Intl.NumberFormat(getLocale(), { style: 'unit', unit: 'byte' }).format(n)
      : new Intl.NumberFormat(getLocale(), { style: 'unit', unit: n < 1048576 ? 'kilobyte' : 'megabyte', maximumFractionDigits: 1 }).format(n / (n < 1048576 ? 1024 : 1048576));
  const formatLabel = f => f.format ? formatTitle(formats, f.format) : '—';
  const encodingLabel = f => f.data || f.encoding === 'binary' ? '—' : f.encoding;
  const collator = new Intl.Collator(getLocale(), { numeric: true, sensitivity: 'base' });
  const origVisible = () => {
    const q = orig.q.toLowerCase();
    const k = orig.sort.dir === 'asc' ? 1 : -1;
    const { key } = orig.sort;
    const val = f => {
      if (key === 'name') return fileParts(f.path).name;
      if (key === 'path') return fileParts(f.path).directory;
      if (key === 'format') return formatLabel(f);
      if (key === 'encoding') return encodingLabel(f);
      return f[key];
    };
    return orig.files
      .filter(f => !q || [f.path, f.format, formatLabel(f), encodingLabel(f)].some(v => String(v).toLowerCase().includes(q)))
      .sort((a,b) => k * (key === 'size' || key === 'strings' ? val(a) - val(b) : collator.compare(val(a), val(b))) || collator.compare(a.path,b.path));
  };
  const renderOrig = () => {
    const col = (key, label, cls = '') => {
      const title = t(label);
      const dir = orig.sort.key === key ? orig.sort.dir : '';
      return `<th scope="col" class="${cls}" aria-sort="${dir === 'asc' ? 'ascending' : dir ? 'descending' : 'none'}"><button type="button" data-orig-sort="${key}" title="${esc(t('side.sort', { col: title }))}">${esc(title)}${dir === 'asc' ? ' ↑' : dir ? ' ↓' : ''}</button></th>`;
    };
    const list = origVisible();
    for (const p of [...orig.sel]) if (!orig.files.some((f) => f.path === p)) orig.sel.delete(p);
    const allOn = list.length > 0 && list.every((f) => orig.sel.has(f.path));
    of.querySelector('[data-orig]').innerHTML = !orig.files.length
      ? `<p class="muted">${t('orig.none')}</p>`
      : !list.length
        ? `<p class="muted">${t('orig.noMatch')}</p>`
        : `<div class="orig-scroll"><table class="fmap-table orig-table">
          <thead><tr><th><input type="checkbox" data-orig-all ${allOn ? 'checked' : ''} aria-label="${esc(t('orig.selectAll'))}"></th>${col('name','orig.sort.name')}${col('path','side.path','orig-dir')}${col('format','fmap.format','orig-fmt')}${col('encoding','orig.colEnc','orig-enc')}${col('size','orig.sort.size','num orig-size')}${col('strings','orig.sort.strings','num')}<th></th></tr></thead>
          <tbody>${list
            .map((f) => {
              const i = f.path.lastIndexOf('/');
              return `<tr data-path="${esc(f.path)}">
                <td><input type="checkbox" data-orig-pick ${orig.sel.has(f.path) ? 'checked' : ''} aria-label="${esc(f.path)}"></td>
                <td class="orig-path" title="${esc(f.path)}">${esc(f.path.slice(i + 1))}</td>
                <td class="orig-dir" title="${esc(f.path)}">${esc(i >= 0 ? f.path.slice(0,i) : '/')}</td>
                <td class="orig-fmt" title="${esc(formatLabel(f))}">${esc(formatLabel(f))}</td>
                <td class="orig-enc mono">${esc(encodingLabel(f))}</td>
                <td class="num orig-size">${sizeFmt(f.size)}</td>
                <td class="num">${f.strings}</td>
                <td class="orig-act">${icon(t('orig.download'),download,'type="button" data-orig-dl','button')}${settingsButton('orig.delete','remove','type="button" data-orig-del',false)}</td>
              </tr>`;
            })
            .join('')}</tbody></table></div>`;
    const selBtn = of.querySelector('[data-orig-del-sel]');
    selBtn.disabled = !orig.sel.size;
    selBtn.textContent = t('orig.deleteSel', { n: orig.sel.size });
    const trash = of.querySelector('[data-orig-trash]');
    trash.innerHTML = orig.trash.length
      ? `<details class="orig-trash"><summary>${t('orig.trash', { n: orig.trash.length, days: orig.days })}</summary>
          <ul class="mods">${orig.trash
            .map((x) => `<li data-path="${esc(x.path)}"><span><span class="mono">${esc(x.path)}</span>
              <span class="muted">${t('orig.deletedAt', { date: esc(new Date(x.deleted_at).toLocaleString(getLocale())), by: esc(x.deleted_by || '—') })}</span></span>
              <button type="button" class="link" data-orig-restore>${t('orig.restore')}</button></li>`)
            .join('')}</ul>
          <div class="actions"><button type="button" class="btn small" data-orig-restore-all>${t('orig.restoreAll')}</button></div></details>`
      : '';
  };
  const loadOrig = async () => {
    const r = await api(`/games/${encodeURIComponent(slug)}/source/files`);
    orig.files = r.files;
    orig.trash = r.trash;
    orig.days = r.trashDays;
    of.dataset.loaded = '1';
    renderOrig();
  };
  loadOrigLater = loadOrig;
  const afterFilesChange = async () => {
    const fresh = await api(`/games/${encodeURIComponent(slug)}/manage`);
    forms.source.querySelector('[data-count=files]').textContent = fresh.files;
    forms.source.querySelector('[data-count=strings]').textContent = fresh.strings;
    await refreshFormats();
  };
  const restoreFiles = async (paths) => {
    const r = await api(`/games/${encodeURIComponent(slug)}/source/restore`, { method: 'POST', body: { paths } });
    await afterFilesChange();
    return r;
  };
  const deleteFiles = async (paths) => {
    const r = paths.length === 1
      ? await api(`/games/${encodeURIComponent(slug)}/source?file=${encodeURIComponent(paths[0])}`, { method: 'DELETE' })
      : await api(`/games/${encodeURIComponent(slug)}/source/delete`, { method: 'POST', body: { paths } });
    paths.forEach((p) => orig.sel.delete(p));
    await afterFilesChange();
    toast(t('orig.deleted', { files: r.deleted.length, strings: r.strings }), { label: t('undo.deleteFiles'), run: () => restoreFiles(r.deleted) });
  };
  // Confirm inside the panel.
  const askDelete = (paths) => {
    const box = of.querySelector('.orig-confirm');
    const strings = orig.files.filter((f) => paths.includes(f.path)).reduce((n, f) => n + f.strings, 0);
    box.hidden = false;
    box.innerHTML = `<span>${t('orig.confirm', { n: paths.length, strings, name: esc(paths[0]) })}</span>
      <button type="button" class="btn small bad" data-orig-yes>${t('orig.confirmYes')}</button>
      <button type="button" class="btn small" data-orig-no>${t('common.cancel')}</button>`;
    box.querySelector('[data-orig-no]').onclick = () => { box.hidden = true; box.innerHTML = ''; };
    box.querySelector('[data-orig-yes]').onclick = async () => {
      busy(of, true);
      try {
        await deleteFiles(paths);
        box.hidden = true;
        box.innerHTML = '';
        report(of, []);
      } catch (err) {
        report(of, [['error', err.message]]);
      } finally {
        busy(of, false);
        renderOrig();
      }
    };
    box.scrollIntoView({ block: 'nearest' });
  };
  const downloadOriginal = async (path) => {
    const token = store.get('token');
    const res = await fetch(`${API}/games/${encodeURIComponent(slug)}/source/raw?file=${encodeURIComponent(path)}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || t('app.error', { status: res.status }));
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement('a'), { href: url, download: path.split('/').pop() });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  };
  of.addEventListener('submit', (e) => e.preventDefault());
  orig.q = of.q.value.trim();
  of.q.addEventListener('input', () => {
    orig.q = of.q.value.trim();
    renderOrig();
  });
  of.addEventListener('change', (e) => {
    if (e.target.matches('[data-orig-all]')) {
      for (const f of origVisible()) e.target.checked ? orig.sel.add(f.path) : orig.sel.delete(f.path);
      renderOrig();
    } else if (e.target.matches('[data-orig-pick]')) {
      const p = e.target.closest('tr').dataset.path;
      e.target.checked ? orig.sel.add(p) : orig.sel.delete(p);
      renderOrig();
    }
  });
  of.addEventListener('click', async (e) => {
    const sortBtn = e.target.closest('[data-orig-sort]');
    if (sortBtn) {
      const k = sortBtn.dataset.origSort;
      orig.sort = orig.sort.key === k ? { key: k, dir: orig.sort.dir === 'asc' ? 'desc' : 'asc' } : { key: k, dir: ['size','strings'].includes(k) ? 'desc' : 'asc' };
      renderOrig();
      of.querySelector(`[data-orig-sort="${k}"]`)?.focus({ preventScroll: true });
      return;
    }
    const path = e.target.closest('[data-path]')?.dataset.path;
    try {
      if (e.target.closest('[data-orig-del]')) askDelete([path]);
      else if (e.target.closest('[data-orig-del-sel]')) askDelete([...orig.sel]);
      else if (e.target.closest('[data-orig-dl]')) await downloadOriginal(path);
      else if (e.target.closest('[data-orig-restore]') || e.target.closest('[data-orig-restore-all]')) {
        const paths = e.target.closest('[data-orig-restore-all]') ? orig.trash.map((x) => x.path) : [path];
        const r = await restoreFiles(paths);
        toast(t('orig.restored', { files: r.files, strings: r.strings }));
        report(of, [...(r.skipped.length ? [['warn', t('orig.skipped', { list: r.skipped.join(', ') })]] : []), ...r.errors.map((x) => ['error', x])]);
      }
    } catch (err) {
      report(of, [['error', err.message]]);
    }
  });
  loadOrig().catch((err) => report(of, [['error', err.message]]));

  const refForm = forms.reference;
  const refUrl = `/games/${encodeURIComponent(slug)}/source/language`;
  const showRefs = () => {
    const picker = forms.settings.querySelector('[data-lp]');
    picker.dataset.source = [game.source_lang, ...references.map((r) => r.lang)].join(',');
    lpRender(picker);
    refForm.querySelector('[data-refs]').innerHTML = references.map((r) =>
      `<div class="actions"><b>${esc(langName(r.lang))}</b> ${r.count} / ${strings}
        ${settingsButton('orig.delete', 'remove', `type="button" data-remove-ref="${esc(r.lang)}"`, false)}</div>`).join('');
  };
  showRefs();
  let pending = null;
  const resetPreview = () => {
    pending = null;
    refForm.querySelector('.primary').textContent = t('ref.preview');
    report(refForm, []);
  };
  refForm.addEventListener('input', resetPreview);
  refForm.addEventListener('change', resetPreview);
  refForm.addEventListener('click', async (e) => {
    const lang = e.target.dataset.removeRef;
    if (!lang || !confirm(t('ref.remove', { lang: langName(lang) }))) return;
    try {
      await api(refUrl, { method: 'DELETE', body: { lang } });
      references.splice(references.findIndex((r) => r.lang === lang), 1);
      resetPreview();
      showRefs();
    } catch (err) { report(refForm, [['error', err.message]]); }
  });
  onSubmit('reference', async (f) => {
    const lang = f.elements.lang.value.trim();
    const preview = !pending;
    const files = pending || (await collectFiles(f, { map: game.format_map || {}, formats, translation: true })).files;
    if (!files.length) throw new Error(t('set.noFiles', { ext: textExtensions(game.format_map).join(', ') }));
    if (new Set(files.map((file) => file.path)).size !== files.length) throw new Error(t('ref.duplicate'));
    let matched = 0, unknown = 0, total = 0;
    const samples = [];
    for (const part of batches(files)) {
      const result = await api(refUrl, { method: 'POST', body: { lang, files: part, preview } });
      matched += result.matched;
      unknown += result.unknown;
      total = result.total;
      samples.push(...result.unknownSample);
    }
    pending = preview && matched ? files : null;
    f.querySelector('.primary').textContent = pending ? t('set.upload') : t('ref.preview');
    report(f, [[unknown || total !== matched ? 'warn' : 'ok', t('ref.count', { matched, unknown, missing: total - matched })],
      ...samples.slice(0, 10).map((s) => ['warn', s])]);
    if (!preview) {
      const fresh = await api(`/games/${encodeURIComponent(slug)}`);
      references.splice(0, references.length, ...fresh.references);
      showRefs();
      toast(t('set.sourceUploaded'));
    }
  });

  onSubmit('translation', async (f) => {
    // Only text files can supply translations.
    const { files } = await collectFiles(f, { map: game.format_map || {}, formats, translation: true });
    if (!files.length) throw new Error(t('set.noFiles', { ext: textExtensions(game.format_map).join(', ') }));
    const issues = [];
    const total = { imported: 0, skipped: 0, unknown: 0 };
    for (const part of batches(files)) {
      const r = await api(`/games/${encodeURIComponent(slug)}/translation`, {
        method: 'POST',
        body: { lang: f.lang.value, files: part, overwrite: f.overwrite.checked, ai: f.ai.checked },
      });
      for (const k of Object.keys(total)) total[k] += r[k];
      for (const error of r.errors) issues.push(['error', error]);
      for (const item of r.rejectedSample || []) issues.push(['error', `${item.file} / ${item.key} — ${item.issues.join(', ')}`]);
      if (r.rejected > r.rejectedSample?.length) issues.push(['error', `… +${r.rejected - r.rejectedSample.length}`]);
    }
    report(f, [['ok', t('set.imported', total)], ...issues]);
  });

  onSubmit('publish', async (f) => {
    if (!f.querySelector('input[name=langs]:checked')) throw new Error(t('pub.chooseLang'));
    const r = await api(`/games/${encodeURIComponent(slug)}/publish/start`, {
      method: 'POST',
      body: { version: f.version.value.trim(), langs: [...f.querySelectorAll('input[name=langs]:checked')].map((x) => x.value), return: location.origin + location.pathname },
    });
    report(f, [['warn', t('set.toGithub')]]);
    location.href = r.url;
  });
  if (q.get('pub') || q.get('publish')) forms.publish.scrollIntoView({ block: 'center' });

  onSubmit('bans', async (f) => {
    const purge = f.purge.checked;
    const r = await api(`/games/${encodeURIComponent(slug)}/bans`, {
      method: 'POST',
      body: { login: f.login.value.trim(), reason: f.reason.value.trim(), days: f.days.value ? Number(f.days.value) : undefined, purge },
    });
    toast(t('bans.done', { login: r.login }) + (purge ? ' · ' + t('bans.purged', r.purged) : ''));
    renderSettings(slug);
  });
  // Follow a ban link from the translation workspace.
  if (q.get('ban')) {
    forms.bans.scrollIntoView({ block: 'center' });
    forms.bans.reason.focus();
  }

  onSubmit('moderators', async (f) => {
    await api(`/games/${encodeURIComponent(slug)}/moderators`, { method: 'POST', body: { login: f.login.value, lang: f.lang.value } });
    toast(t('set.modAssigned'));
    renderSettings(slug);
  });

  onSubmit('rules', async (f) => {
    let rules;
    try {
      rules = JSON.parse(f.rules.value || '{}');
    } catch (err) {
      throw new Error(t('set.notJson', { error: err.message }));
    }
    await api(`/games/${encodeURIComponent(slug)}/settings`, { method: 'POST', body: { rules } });
    report(f, [['ok', t('set.rulesSaved')]]);
  });

  onSubmit('delete', async (f) => {
    if (f.confirm.value.trim() !== game.slug) throw new Error(t('set.slugMismatch'));
    await api(`/games/${encodeURIComponent(slug)}`, { method: 'DELETE' });
    toast(t('set.deleted'));
    location.hash = '#/';
  });
}

/** Collect extensions mapped in this game. */
const textExtensions = (map) => Object.entries(map || {}).filter(([k, v]) => k !== '*' && v !== RAW).map(([k]) => k).sort();

/** Restrict the picker to the supplied extensions when requested. */
function filePicker(accept = [], action = '') {
  return `
    <div class="picker">
      ${settingsButton('pick.files', 'files', 'type="button" data-pick="files"', false)}<input type="file" name="files" multiple ${accept.length ? `accept="${esc(accept.join(','))}"` : ''} hidden>
      ${settingsButton('pick.folder', 'folder', 'type="button" data-pick="folder"', false)}<input type="file" name="folder" webkitdirectory hidden>
      <span class="muted picked">${t('pick.none')}</span>
    </div>
    <label><span>${t('enc.pick')} ${helpTip(t('enc.pickHint'))}</span><select name="encoding"><option value="">${t('enc.auto')}</option>${ENCODINGS.map((e) => `<option value="${e}">${e}</option>`).join('')}</select></label>
    ${action ? '<div class="field-actions">' : ''}<label><span>${t('pick.prefix')} ${helpTip(t('pick.prefixHint'))}</span><input name="prefix" placeholder="${esc(t('pick.prefixPh'))}"></label>${action}${action ? '</div>' : ''}`;
}

// Show the selected file count.
document.addEventListener('change', (e) => {
  const input = e.target;
  if (!input.matches?.('.picker input[type=file]')) return;
  const form = input.closest('form');
  const n = [...form.querySelectorAll('.picker input[type=file]')].reduce((s, i) => s + i.files.length, 0);
  const label = form.querySelector('.picked');
  if (label) label.textContent = n ? t('pick.count', { n }) : t('pick.none');
});

/** Maximum size of a pass-through file. */
const RAW_MAX_BYTES = 3_000_000;

function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * Read the selected files using their configured formats.
 * Send text with encoding metadata or upload raw bytes.
 * Preserve unknown formats when importing source files.
 * Return files and a list of skipped paths.
 */
async function collectFiles(form, { map, formats, translation = false }) {
  const prefix = form.prefix.value.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const files = [];
  const skipped = [];
  const add = async (file, rel) => {
    const path = [prefix, rel].filter(Boolean).join('/');
    const ext = extOf(path);
    const mapped = mappedFormat(map, path);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const binary = looksBinary(bytes);
    const raw = binary || (mapped !== undefined ? mapped === RAW : !formatsForExt(formats, ext).length);
    if (translation && (binary || mapped === RAW)) return;
    if (raw && !translation) {
      if (bytes.length > RAW_MAX_BYTES) return skipped.push(path);
      files.push({ path, content: '', data: toBase64(bytes) });
      return;
    }
    // Use an explicit encoding or detect it from bytes.
    // Keep the original line endings for export.
    const encoding = form.encoding?.value || detectEncoding(bytes);
    files.push({ path, content: decodeBytes(bytes, encoding), encoding });
  };
  for (const f of form.files.files) await add(f, f.name);
  for (const f of form.folder.files) await add(f, (f.webkitRelativePath || f.name).split('/').slice(1).join('/') || f.name);
  return { files, skipped };
}

/** Summarize the number of files per encoding. */
function encodingSummary(files) {
  const n = {};
  for (const f of files) n[f.encoding] = (n[f.encoding] || 0) + 1;
  return Object.entries(n).sort((a, b) => b[1] - a[1]).map(([e, k]) => `${e} (${k})`).join(', ');
}

function batches(files, limit = 3_000_000) {
  const out = [[]];
  let size = 0;
  for (const f of files) {
    const s = (f.data ? f.data.length : new Blob([f.content]).size) + f.path.length + 32;
    if (size + s > limit && out.at(-1).length) {
      out.push([]);
      size = 0;
    }
    out.at(-1).push(f);
    size += s;
  }
  return out;
}

// Download a translation ZIP

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act="download"], [data-act="mod-remove"], [data-act="ban-remove"]');
  if (!el) return;
  try {
    if (el.dataset.act === 'download') {
      el.disabled = true;
      const { slug, lang } = el.dataset;
      // binary=1 returns ready-to-write bytes with the correct encoding and BOM.
      const endpoint = `/games/${encodeURIComponent(slug)}/export?lang=${encodeURIComponent(lang)}&binary=1`;
      const r = await api(endpoint + (slug === 'rimworld' ? '&cursor=0' : ''));
      while (r.next != null) {
        const part = await api(endpoint + '&cursor=' + r.next);
        r.files.push(...part.files);
        r.translated += part.translated;
        r.total += part.total;
        r.next = part.next;
      }
      if (!r.files.length) return toast(t('dl.none'));
      const url = URL.createObjectURL(makeZip(r.files.map((f) => ({ path: slug === 'rimworld' ? f.path : `${lang}/${f.path}`, bytes: Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0)) }))));
      const a = Object.assign(document.createElement('a'), { href: url, download: `${slug}-${lang}.zip` });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      toast(t('dl.done', { translated: r.translated, total: r.total }));
    } else if (el.dataset.act === 'ban-remove') {
      const slug = parseRoute().parts[1];
      await api(`/games/${encodeURIComponent(slug)}/bans?id=${encodeURIComponent(el.dataset.id)}`, { method: 'DELETE' });
      toast(t('bans.removed'));
      renderSettings(slug);
    } else {
      const slug = parseRoute().parts[1];
      await api(`/games/${encodeURIComponent(slug)}/moderators`, { method: 'POST', body: { login: el.dataset.login, lang: el.dataset.lang, remove: true } });
      toast(t('set.modRemoved'));
      renderSettings(slug);
    }
  } catch (err) {
    toast(err.message);
  } finally {
    el.disabled = false;
  }
});

// Browse and edit file formats

async function renderFormats(slug, q) {
  const formats = await loadFormats(true);
  crumbs.innerHTML = `${gamesCrumb()} / <a href="#/formats">${t('fmt.crumb')}</a>${slug ? ' / ' + esc(slug === 'new' ? t('fmt.newTitle') : slug) : ''}`;
  docTitle(t('fmt.title'));
  if (!slug) {
    view.innerHTML = `
      <div class="page-head"><h1>${t('fmt.title')}</h1>${me ? `<a class="btn primary" href="#/formats/new">${t('fmt.new')}</a>` : ''}</div>
      <p class="muted">${t('fmt.intro')}</p>
      <div class="formats">${formats
        .map(
          (f) => `<a class="card fmt" href="#/formats/${encodeURIComponent(f.slug)}">
            <b>${esc(f.title)}</b>
            <span class="muted mono">${esc(f.slug)} · ${esc(f.extensions.join(', '))}</span>
            <span class="badge-kind ${f.kind}">${esc(kindTitle(f.kind))}${f.owner ? ' · ' + esc(f.owner) : ''}</span>
          </a>`,
        )
        .join('')}</div>`;
    return;
  }

  const isNew = slug === 'new';
  const base = isNew ? formats.find((f) => f.slug === (q.get('from') || 'plain-lines')) : formats.find((f) => f.slug === slug);
  if (!isNew && !base) throw new Error(t('fmt.notFound'));
  const editable = isNew || (base.kind === 'custom' && me && (me.is_admin || base.owner === me.login));
  const lineBased = isNew || base.kind !== 'builtin';
  const config = base?.config ?? { extensions: ['.txt'], mode: 'lines', skip: ['^\\s*$'] };

  view.innerHTML = `
    <form class="panel form" data-form="format">
      <div class="page-head"><h1>${isNew ? t('fmt.newTitle') : esc(base.title)}</h1>
        ${!isNew && lineBased && me ? `<a class="btn" href="#/formats/new?from=${encodeURIComponent(base.slug)}">${t('fmt.copy')}</a>` : ''}</div>
      ${!isNew ? `<p class="muted">${esc(kindTitle(base.kind))} · <span class="mono">${esc(base.slug)}</span>${base.owner ? ' · ' + t('fmt.byAuthor', { name: esc(base.owner) }) : ''}</p>` : ''}
      ${!lineBased ? `<p>${t('fmt.builtinNote', { ext: esc(base.extensions.join(', ')) })}</p>` : ''}
      ${isNew ? `
        <div class="row2">
          <label>${t('fmt.code')}<input name="slug" required pattern="[a-z0-9][a-z0-9\\-]{1,40}" placeholder="my-game-dialogs" autocomplete="off"><small>${t('fmt.codeHint')}</small></label>
          <label>${t('fmt.name')}<input name="title" required maxlength="120" placeholder="${esc(t('fmt.namePh'))}"></label>
        </div>
        <label>${t('fmt.base')}<select name="from">${formats
          .filter((f) => f.kind !== 'builtin')
          .map((f) => `<option value="${esc(f.slug)}" ${f.slug === base?.slug ? 'selected' : ''}>${esc(f.title)}</option>`)
          .join('')}</select></label>` : editable ? `<label>${t('fmt.name')}<input name="title" value="${esc(base.title)}" maxlength="120"></label>` : ''}
      ${lineBased ? `
        <label>${t('fmt.config')}<textarea name="config" class="mono" rows="10" spellcheck="false" ${editable ? '' : 'readonly'}>${esc(JSON.stringify(config, null, 2))}</textarea></label>
        ${t('fmt.help')}` : ''}
      <h2>${t('fmt.test')}</h2>
      <div class="picker"><label class="btn small">${t('fmt.pickFile')}<input type="file" name="sample" hidden></label><span class="muted picked-sample">${t('fmt.noFile')}</span></div>
      <div class="preview"></div>
      ${editable ? `<div class="actions"><button class="btn primary">${isNew ? t('fmt.create') : t('common.save')}</button></div>` : ''}
      <ul class="issues"></ul>
    </form>`;

  const form = view.querySelector('form');
  const report = (items) => (form.querySelector('.issues').innerHTML = items.map(([l, m]) => `<li class="${l}">${esc(m)}</li>`).join(''));
  drafts.form(form, 'format', slug, q.get('from'));
  const readConfig = () => {
    try {
      return JSON.parse(form.config.value);
    } catch (e) {
      throw new Error(t('fmt.notJson', { error: e.message }));
    }
  };
  form.from?.addEventListener('change', () => {
    const f = formats.find((x) => x.slug === form.from.value);
    if (f?.config) {
      form.config.value = JSON.stringify(f.config, null, 2);
      drafts.save(form.config);
    }
    runPreview();
  });

  let sample = null;
  async function runPreview() {
    const box = form.querySelector('.preview');
    if (!sample) return;
    if (!me) return (box.innerHTML = `<p class="muted">${t('fmt.loginToTest')}</p>`);
    try {
      const body = { path: sample.name, content: sample.content, ...(lineBased ? { config: readConfig() } : { format: base.slug }) };
      const r = await api('/formats/preview', { method: 'POST', body });
      box.innerHTML = `
        <ul class="issues">
          <li class="${r.matches ? 'ok' : 'warn'}">${r.matches ? t('fmt.extOk') : t('fmt.extBad')}</li>
          <li class="${r.count ? 'ok' : 'warn'}">${t('fmt.found', { n: r.count })}</li>
          ${r.roundTrip === null ? '' : `<li class="${r.roundTrip ? 'ok' : 'error'}">${r.roundTrip ? t('fmt.roundOk') : t('fmt.roundBad')}</li>`}
        </ul>
        ${r.count ? `<table class="ptable"><thead><tr><th>${t('fmt.colKey')}</th><th>${t('fmt.colContext')}</th><th>${t('fmt.colText')}</th></tr></thead><tbody>${r.strings
          .slice(0, 60)
          .map((x) => `<tr><td class="mono">${esc(x.key)}</td><td class="muted">${esc(x.context || '')}</td><td>${esc(x.source)}</td></tr>`)
          .join('')}</tbody></table>${r.count > 60 ? `<p class="muted">${t('fmt.more', { n: r.count - 60 })}</p>` : ''}` : ''}`;
    } catch (e) {
      box.innerHTML = `<ul class="issues"><li class="error">${esc(e.message)}</li></ul>`;
    }
  }
  form.sample.addEventListener('change', async () => {
    const file = form.sample.files[0];
    if (!file) return;
    sample = { name: file.name, content: await file.text() };
    form.querySelector('.picked-sample').textContent = file.name;
    runPreview();
  });
  let timer;
  form.config?.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(runPreview, 600);
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const config = readConfig();
      const saved = drafts.pending(form);
      if (isNew) {
        await api('/formats', { method: 'POST', body: { slug: form.slug.value.trim(), title: form.title.value, config } });
        toast(t('fmt.created'));
        location.hash = `#/formats/${encodeURIComponent(form.slug.value.trim())}`;
      } else {
        const r = await api(`/formats/${encodeURIComponent(base.slug)}`, { method: 'POST', body: { title: form.title?.value, config } });
        report([['ok', t('common.saved')], ...(r.games.length ? [['warn', t('fmt.usedBy', { games: r.games.join(', ') })]] : [])]);
      }
      saved();
    } catch (err) {
      report([['error', err.message]]);
    }
  });
}


function publishResult(raw) {
  if (!raw) return '';
  let r;
  try {
    r = JSON.parse(raw);
  } catch {
    return '';
  }
  if (r.error) return `<ul class="issues"><li class="error">${t('pub.failed', { error: esc(r.error) })}</li></ul>`;
  const link = (url, text) => `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(text)}</a>`;
  const parts = [
    t(r.created ? 'pub.created' : 'pub.repo', { link: link(r.url, r.repo) }),
    r.commit ? t('pub.commit', { link: link(`${r.url}/commit/${r.commit}`, r.commit.slice(0, 7)), n: r.files }) : t('pub.noChanges'),
  ];
  // Report the publication result for each language.
  const level = { released: 'ok', committed: 'ok', exists: 'warn', skipped: 'warn', error: 'error' };
  const langs = (r.langs || []).map((x) => {
    const name = esc(langName(x.lang));
    const msg =
      x.status === 'released' ? t('pub.res.released', { lang: name, link: link(`${r.url}/releases/tag/${x.tag}`, x.tag) })
      : x.status === 'exists' ? t('pub.res.exists', { lang: name, tag: esc(x.tag) })
      : x.status === 'skipped' ? t('pub.res.skipped', { lang: name })
      : x.status === 'error' ? t('pub.res.error', { lang: name, error: esc(x.error || '') })
      : t('pub.res.committed', { lang: name });
    return `<li class="${level[x.status] || 'ok'}">${msg}</li>`;
  });
  return `<ul class="issues"><li class="ok">${t('pub.done')} ${parts.join(' ')}</li>${langs.join('')}</ul>`;
}

// Personal tokens and MCP connections
async function renderTokens() {
  crumbs.innerHTML = `${gamesCrumb()} / ${t('tok.title')}`;
  docTitle(t('tok.title'));
  if (snapshot.on) {
    view.innerHTML = `<div class="empty">${t('snap.readOnly')}</div>`;
    return;
  }
  if (!me) {
    view.innerHTML = `<div class="empty"><button class="btn primary" data-act="login">${t('account.login')}</button></div>`;
    return;
  }
  const { tokens } = await api('/tokens');
  const mcpUrl = (window.FORUM_API || location.origin).replace(/\/$/, '') + '/api/mcp';
  const authHeader = `<code>Authorization: Bearer &lt;${esc(t('tok.tokenWord'))}&gt;</code>`;
  const loc = getLocale();
  view.innerHTML = `
    <div class="page-head"><h1>${t('tok.title')}</h1></div>
    <div class="settings">
      <section class="panel form">
        <h2>${t('tok.connect')}</h2>
        <p>${t('tok.intro', { ai: `<span class="ai">${t('str.ai')}</span>` })}</p>
        <div class="copy-row"><code>${esc(mcpUrl)}</code><button class="btn small" type="button" data-copy="${esc(mcpUrl)}">${t('tok.copy')}</button></div>
        <p class="muted">${t('tok.claudeApp')}</p>
        <p class="muted">${t('tok.claudeCode', { cmd: `<code>claude mcp add --transport http localization-forum ${esc(mcpUrl)}</code>`, header: `<code>--header "Authorization: Bearer &lt;${esc(t('tok.tokenWord'))}&gt;"</code>` })}</p>
        <p class="muted">${t('tok.others', { header: authHeader })}</p>
      </section>
      <form class="panel form" data-form="new-token">
        <h2>${t('tok.personal')}</h2>
        <p class="muted">${t('tok.personalHelp')}</p>
        <div class="row2"><label>${t('tok.name')}<input name="name" placeholder="${esc(t('tok.namePh'))}" maxlength="100"></label><div class="actions" style="align-self:end"><button class="btn primary">${t('tok.create')}</button></div></div>
        <div class="new-token"></div>
        <ul class="issues"></ul>
      </form>
      <section class="panel">
        <h2>${t('tok.granted')}</h2>
        ${tokens.length ? `<ul class="mods">${tokens
          .map(
            (tk) => `<li><span><b>${esc(tk.name)}</b><span class="muted">${tk.kind === 'oauth' ? t('tok.oauth') : t('tok.personalKind')} · ${t('tok.createdAt', { date: new Date(tk.created_at).toLocaleDateString(loc) })} · ${tk.last_used_at ? t('tok.usedAt', { date: new Date(tk.last_used_at).toLocaleString(loc) }) : t('tok.unused')}</span></span>
            <button class="link" data-act="token-revoke" data-id="${tk.id}">${t('tok.revoke')}</button></li>`,
          )
          .join('')}</ul>` : `<p class="muted">${t('tok.none')}</p>`}
      </section>
    </div>`;
  const form = view.querySelector('[data-form=new-token]');
  drafts.bind(form.elements.name, ['token-label']);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const r = await api('/tokens', { method: 'POST', body: { name: form.name.value } });
      form.querySelector('.new-token').innerHTML = `<div class="token-box"><code>${esc(r.token)}</code><button class="btn small" type="button" data-copy="${esc(r.token)}">${t('tok.copy')}</button></div><p class="muted">${t('tok.copyNow')}</p>`;
      drafts.clear(form.elements.name);
      form.name.value = '';
    } catch (err) {
      form.querySelector('.issues').innerHTML = `<li class="error">${esc(err.message)}</li>`;
    }
  });
}

// Preserve the selection when the user clicks the adjacent link icon.
view.addEventListener('mousedown', e => {
  if (e.button === 0 && e.target.closest('.str [data-copy]') && !window.getSelection()?.isCollapsed) e.preventDefault();
});

document.addEventListener('click', async (e) => {
  const copy = e.target.closest('[data-copy]');
  if (copy) {
    try {
      const card = copy.closest('[data-string]');
      const url = card ? selectionLink(copy, state.modes.get(Number(card.dataset.string)) || 'preview') : copy.dataset.copy;
      if (card && !snapshot.on) {
        const [path, query] = new URL(url).hash.slice(1).split('?');
        const shared = new URL(API + '/share/' + path.slice('/g/'.length), location.origin);
        shared.search = query;
        const source = copy.closest('.str-src')?.querySelector('.source');
        if (source) shared.searchParams.set('source', source.lang);
        await navigator.clipboard.writeText(shared.href);
      } else {
        await navigator.clipboard.writeText(url);
      }
      toast(t('copy.done'));
    } catch {
      toast(t('copy.failed'));
    }
    return;
  }
  const rev = e.target.closest('[data-act=token-revoke]');
  if (rev) {
    try {
      await api(`/tokens/${rev.dataset.id}`, { method: 'DELETE' });
      toast(t('tok.revoked'));
      renderTokens();
    } catch (err) {
      toast(err.message);
    }
  }
});


// Sort the file list
const FILE_SORTS = ['name', 'done', 'total'];

function sortFiles(list) {
  const { key = 'name', dir = 'asc' } = uiPrefs.fileSort || {};
  const val = (f) => (key === 'done' ? (f.total ? (f.approved - (f.review || 0)) / f.total : 0) : key === 'total' ? f.total : fileParts(f.file).name.toLowerCase());
  const k = dir === 'asc' ? 1 : -1;
  return [...list].sort((a, b) => {
    const x = val(a), y = val(b);
    if (x < y) return -k;
    if (x > y) return k;
    return a.file.localeCompare(b.file, undefined, { numeric: true });
  });
}

function renderSide(files, st) {
  const { slug, lang, params } = state ?? {};
  const sort = uiPrefs.fileSort || { key: 'name', dir: 'asc' };
  const tree = store.get('file-view:' + slug) === 'tree';
  const modes = [
    ['table', 'M3 4h18v16H3zM3 9h18M3 14h18M12 4v16'],
    ['tree', 'M3 3h7v5H3zM13 11h8v4h-8zM13 18h8v4h-8zM6 8v12h7M6 13h7'],
  ].map(([id,path]) => icon(t('side.' + id), path, `data-file-view="${id}" aria-pressed="${tree === (id === 'tree')}"`, 'button')).join('');
  const head = `<div class="side-sort">${modes}${FILE_SORTS.map((k) => {
    const title = t('side.sort.' + k);
    return `<button type="button" data-act="file-sort" data-k="${k}" class="${sort.key === k ? 'on' : ''}" title="${esc(t('side.sort', { col: title }))}">${title}${sort.key === k ? (sort.dir === 'asc' ? ' ↑' : ' ↓') : ''}</button>`;
  }).join('')}</div>`;
  // Show proposals separately from completed strings.
  const plus = (n) => (n ? `<span class="vcount" title="${esc(t('side.votingTitle', { n }))}">◆ ${n}</span> ` : '');
  const all = `<a href="${href(slug, lang, { ...params, file: '', page: 1 })}" class="${params.file ? '' : 'on'}"><span class="fname">${t('side.all')}</span><small>${plus(st.voting)}${progress(st, getLocale()).ready}/${st.total}</small></a>`;
  const row = f => {
    const { name, directory } = fileParts(f.file);
    const { ready, percent, proposals } = progress(f, getLocale());
    const selected = (params.file || state.linkedFile) === f.file;
    return `<a href="${href(slug, lang, { ...params, file: f.file, page: 1 })}" class="file-row${selected ? ' on' : ''}" title="${esc(f.file)}">
      <span class="fname">${esc(name)}</span>
      ${tree ? '' : `<span class="dir">${esc(directory || '/')}</span>`}
      <small class="${ready === f.total ? 'done' : ''}">${plus(f.voting)}${ready}/${f.total}</small>
      <i class="fbar" style="width:${percent}%"></i><i class="fbar vbar" style="left:${percent}%;width:${proposals}%"></i></a>`;
  };
  const branch = (node, parent = '') => {
    const folders = [...node.folders].sort(([a],[b]) => a.localeCompare(b, getLocale(), { numeric: true }));
    return folders.map(([name, child]) => {
      const path = parent + name + '/';
      const open = (params.file || state.linkedFile || '').startsWith(path) || store.get('folder:' + slug + ':' + path);
      return `<details data-folder="${esc(path)}"${open ? ' open' : ''}><summary title="${esc(path)}">${esc(name)}</summary>${branch(child, path)}</details>`;
    }).join('') + node.files.map(row).join('');
  };
  const sorted = sortFiles(files);
  const content = tree ? branch(fileTree(sorted)) :
    `<div class="file-head"><span>${t('side.sort.name')}</span><span>${t('side.path')}</span><span>${t('side.sort.done')}</span></div>${sorted.map(row).join('')}`;
  return `<div class="file-top">${head}${all}</div><div class="${tree ? 'file-tree' : 'file-table'}">${content}</div>`;
}

document.addEventListener('toggle', e => {
  const path = e.target.dataset?.folder;
  if (path && state?.slug && e.target.isConnected) store.set('folder:' + state.slug + ':' + path, e.target.open ? '1' : null);
}, true);

document.addEventListener('click', (e) => {
  const mode = e.target.closest('[data-file-view]');
  if (mode && state?.files) {
    store.set('file-view:' + state.slug, mode.dataset.fileView);
    const panel = mode.closest('.side');
    panel.innerHTML = renderSide(state.files, state.st);
    panel.scrollTop = 0;
    panel.querySelector('[aria-pressed=true]')?.focus({ preventScroll: true });
    return;
  }
  const toggle = e.target.closest('[data-files-toggle]');
  if (toggle) {
    const panel = document.getElementById('file-panel');
    panel.hidden = !panel.hidden;
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
    store.set('files-open:' + state.slug, panel.hidden ? null : '1');
    return;
  }
  const b = e.target.closest('[data-act=file-sort]');
  if (!b || !state?.files) return;
  const cur = uiPrefs.fileSort || { key: 'name', dir: 'asc' };
  // Click the active sort column to reverse it.
  uiPrefs.fileSort = cur.key === b.dataset.k ? { key: cur.key, dir: cur.dir === 'asc' ? 'desc' : 'asc' } : { key: b.dataset.k, dir: b.dataset.k === 'name' ? 'asc' : 'desc' };
  applyUi();
  document.querySelector('.side').innerHTML = renderSide(state.files, state.st);
});

// ======================================================================
// Game details, language selection and overview
// ======================================================================

const LINK_KINDS = ['steam', 'site', 'gog', 'itch', 'other'];

/** Read links from the link_<kind> fields. */
function linksFromForm(form) {
  return LINK_KINDS.map((kind) => ({ kind, url: form.elements[`link_${kind}`]?.value.trim() || '' })).filter((l) => l.url);
}

/** Validate a new language code. */
function langCodeError(code, current, sourceLang) {
  if (!LANG_CODE_RE.test(code)) return t('lp.badCode');
  if (String(sourceLang).split(',').includes(code)) return t('lp.isSource');
  if (current.includes(code)) return t('lp.already');
  return '';
}

/** Offer common language codes first. */
const langAddOptions = (current, sourceLang) =>
  `<option value="">${t('lp.pick')}</option>` +
  Object.keys(LANG_NAMES)
    .filter((c) => !current.includes(c) && !String(sourceLang).split(',').includes(c))
    .map((c) => `<option value="${esc(c)}">${esc(LANG_NAMES[c])} — ${esc(c)}</option>`)
    .join('');

const langAddBox = (current, sourceLang, attr) => `
  <div class="lp-add" ${attr}>
    <select data-lp-select aria-label="${esc(t('lp.pick'))}">${langAddOptions(current, sourceLang)}</select>
    <input data-lp-code placeholder="${esc(t('lp.codePh'))}" aria-label="${esc(t('lp.codePh'))}" autocomplete="off" spellcheck="false">
    <button type="button" class="btn small" data-lp-add>${t('lp.add')}</button>
  </div>
  <small class="lp-err" role="alert"></small>`;

/**
 * Show the selected target languages as removable chips.
 * Submit the value in a hidden form field.
 */
function langPicker(name, langs, sourceLang = '') {
  return `<div class="lang-picker" data-lp data-source="${esc(sourceLang)}">
    <input type="hidden" name="${esc(name)}" value="${esc(langs.join(', '))}">
    <div class="chips"></div>
    ${langAddBox(langs, sourceLang, '')}
  </div>`;
}

function lpState(lp) {
  const hidden = lp.querySelector('input[type=hidden]');
  // Exclude the source language from the target list.
  const source = lp.closest('form')?.elements.sourceLang?.value.trim() || lp.dataset.source || '';
  return { hidden, langs: parseLangs(hidden.value), source };
}

function lpRender(lp) {
  const { langs, source } = lpState(lp);
  lp.querySelector('.chips').innerHTML = langs.length
    ? langs
        .map((l) => `<span class="chip"><b>${esc(langName(l))}</b><span class="mono">${esc(l)}</span><button type="button" data-lp-remove="${esc(l)}" title="${esc(t('lp.remove', { lang: langName(l) }))}" aria-label="${esc(t('lp.remove', { lang: langName(l) }))}">×</button></span>`)
        .join('')
    : `<span class="muted">${t('lp.none')}</span>`;
  lp.querySelector('[data-lp-select]').innerHTML = langAddOptions(langs, source);
}

function lpAdd(lp, code) {
  const { hidden, langs, source } = lpState(lp);
  const err = langCodeError(code, langs, source);
  lp.querySelector('.lp-err').textContent = err;
  if (err) return false;
  hidden.value = [...langs, code].join(', ');
  lpRender(lp);
  return true;
}

/** Read a custom code or the preset selection. */
function lpPicked(box) {
  const input = box.querySelector('[data-lp-code]');
  return input.value.trim() || box.querySelector('[data-lp-select]').value;
}

// Share picker behavior across forms.
document.addEventListener('click', (e) => {
  const rm = e.target.closest('[data-lp-remove]');
  if (rm) {
    const lp = rm.closest('[data-lp]');
    const { hidden, langs } = lpState(lp);
    hidden.value = langs.filter((l) => l !== rm.dataset.lpRemove).join(', ');
    lpRender(lp);
    return;
  }
  const add = e.target.closest('[data-lp-add]');
  if (!add) return;
  const box = add.closest('.lp-add');
  const code = lpPicked(box);
  if (!code) return;
  if (box.hasAttribute('data-ov-add')) return overviewAddLang(box, code);
  if (lpAdd(box.closest('[data-lp]'), code)) {
    const input = box.querySelector('[data-lp-code]');
    input.value = '';
    drafts.save(input);
  }
});
document.addEventListener('change', (e) => {
  const sel = e.target.closest?.('[data-lp-select]');
  if (!sel || !sel.value) return;
  const box = sel.closest('.lp-add');
  if (box.hasAttribute('data-ov-add')) return; // Handle the overview add button separately.
  lpAdd(box.closest('[data-lp]'), sel.value);
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || !e.target.matches?.('[data-lp-code]')) return;
  e.preventDefault(); // Prevent form submission.
  e.target.closest('.lp-add').querySelector('[data-lp-add]').click();
});
// Render the chips when the picker enters the document.
new MutationObserver(() => document.querySelectorAll('[data-lp]:not([data-ready])').forEach((lp) => { lp.dataset.ready = '1'; lpRender(lp); })).observe(view, { childList: true, subtree: true });

// Game overview

let overview = null; // { slug, game, stats }

async function renderOverview(slug) {
  const { game, stats, canManage, status, moderates, formats: extFormats } = await api(`/games/${encodeURIComponent(slug)}`);
  const fmtList = await loadFormats().catch(() => []);
  const credits = Object.fromEntries(
    await Promise.all(game.languages.map(async (l) => [l, await api(`/games/${encodeURIComponent(slug)}/credits?lang=${encodeURIComponent(l)}`).catch(() => null)])),
  );
  overview = { slug, game, stats };
  docTitle(game.title);
  crumbs.innerHTML = `${gamesCrumb()} / ${esc(game.title)}`;
  const gh = game.repo ? `https://github.com/${game.repo}` : null;
  const linkBtn = l => siteLink(l.title || t('link.' + l.kind), l.url);

  const rows = game.languages
    .map((l) => {
      const st = stats.find((x) => x.lang === l) || { approved: 0, voting: 0, total: 0 };
      const p = progress(st, getLocale());
      return `<div class="ov-lang" data-lang="${esc(l)}" data-rev-host>
        <a class="ov-open" href="${href(slug, l)}" aria-label="${esc(displayLanguage(l))}">
          <span class="ov-name" title="${esc(langName(l))} · ${esc(l)}${canManage ? ' · ' + esc(t('enc.output', { enc: game.encodings?.[l] || game.source_encoding || 'utf-8' })) : ''}"><b>${esc(displayLanguage(l))}</b></span>
          <span class="ov-progress">
            <span class="ov-numbers"><span class="pct" title="${esc(t('side.sort.done'))}">${p.label}</span> <span class="ov-count muted" title="${esc(t('side.sort.done'))}">${p.ready}/${st.total}${st.voting ? ` <span class="vcount" title="${esc(t('ov.withVariants', { n: st.voting }))}">◆ ${st.voting}</span>` : ''}</span></span>
            ${progressBar(p)}
          </span>
          <span class="ov-stage">${stageChip(status?.[l]?.status)}<small class="rev-label">${t('rev.label', { n: status?.[l]?.revision ?? 1 })}</small></span>
        </a>
        <span class="ov-actions">
          ${gh ? icon(t('ov.downloadTitle', { lang: langName(l) }), releaseTag, `href="${esc(gh)}/releases?q=${encodeURIComponent(l + '-')}&expanded=true" target="_blank" rel="noopener"`) : ''}
          ${canManage && !snapshot.on && slug === 'rimworld' && l === 'ru' ? icon(t('pr.open'), 'M6 8v12M4 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0M16 19a2 2 0 1 0 4 0 2 2 0 1 0-4 0M18 17V9q0-4-4-4h-3m3-3-3 3 3 3', 'type="button" data-pr', 'button') : ''}
          ${canManage && game.repo ? icon(t('pub.publishLangTitle', { lang: langName(l) }), publish, `href="#/g/${encodeURIComponent(slug)}/settings?publish=${encodeURIComponent(l)}"`) : ''}
          ${moderates?.[l] && !snapshot.on ? revisionButton(slug, l, st.approved + (st.stale ?? 0), status?.[l]?.status || 'open') : ''}
          ${canManage ? icon(t('ov.hideLanguage', { lang: langName(l) }), hideLanguage, `type="button" data-ov-remove="${esc(l)}"`, 'button') : ''}
        </span>
        <div class="ov-confirm" hidden></div>
        <div class="rev-box" hidden></div>
      </div>`;
    })
    .join('');

  const addLanguage = esc(t('ov.addLang').replace(/^\+\s*/, ''));
  const creditRows = game.languages
    .map((l) => {
      const c = credits[l];
      if (!c?.translators?.length) return '';
      const top = c.translators.slice(0, 8).map((x) => `${esc(x.login)} <span class="muted">${x.strings}</span>`).join(', ');
      return `<li><b>${esc(langName(l))}</b> — ${top}${c.translators.length > 8 ? ' …' : ''}</li>`;
    })
    .join('');

  view.innerHTML = `
    <section class="panel game-hero">
      ${coverImg(game, 'hero-cover')}
      <div class="hero-body">
        <div class="hero-heading">
          <h1>${esc(game.title)}</h1>
          <div class="actions">
            ${icon(t('gl.title'), book, `href="#/g/${encodeURIComponent(slug)}/glossary"`)}
            ${(game.links || []).map(linkBtn).join('')}
            ${gh ? siteLink(t('ov.github'), gh) +
              icon(t('ov.releases'), releaseTag, `href="${esc(gh)}/releases" target="_blank" rel="noopener"`) : ''}
            ${canManage ? icon(t('game.settings'), sliders, `href="#/g/${encodeURIComponent(slug)}/settings"`) : ''}
          </div>
        </div>
        <p class="muted">${(game.source_languages || [game.source_lang]).map(l => esc(langName(l))).join(', ')} · ${t('home.strings', { n: stats[0]?.total ?? 0 })}</p>
        ${game.description ? `<p class="hero-desc">${esc(game.description)}</p>` : ''}
        ${extFormats?.length ? `<details class="ov-details"><summary>${t('fmap.title')}</summary>${formatsLine(extFormats, fmtList)}</details>` : ''}
      </div>
    </section>
    <section class="panel ov-langs">
      <h2>${t('ov.languages')}</h2>
      ${rows || `<p class="muted">${t('ov.noLanguages')}</p>`}
      ${canManage ? `<details class="ov-addlang"><summary title="${addLanguage}" aria-label="${addLanguage}">${addIcon}</summary>${langAddBox(game.languages, game.source_languages || game.source_lang, 'data-ov-add')}</details>` : ''}
    </section>
    ${creditRows ? `<section class="panel"><h2>${t('ov.credits')}</h2><ul class="ov-credits">${creditRows}</ul></section>` : ''}`;
  const code = view.querySelector('.ov-addlang [data-lp-code]');
  if (drafts.bind(code, ['overview', slug])) code.closest('details').open = true;
}

/** Show a compact summary of extension mappings. */
function formatsLine(exts = [], list = []) {
  const used = exts.filter((x) => x.ext && x.format && x.format !== RAW);
  const raw = exts.filter((x) => x.ext && x.format === RAW).map((x) => x.ext);
  if (!used.length && !raw.length) return '';
  const parts = used.map((x) => `<span class="mono">${esc(x.ext)}</span> → ${esc(formatTitle(list, x.format))}`);
  if (raw.length) parts.push(`<span class="mono">${esc(raw.join(', '))}</span> — ${esc(t('fmap.rawShort'))}`);
  return `<p class="muted ov-formats" title="${esc(t('fmap.title'))}">${parts.join(' · ')}</p>`;
}

async function saveLanguages(languages, force = false) {
  await api(`/games/${encodeURIComponent(overview.slug)}/settings`, { method: 'POST', body: { languages, force } });
}

async function overviewAddLang(box, code) {
  const err = langCodeError(code, overview.game.languages, overview.game.source_languages || overview.game.source_lang);
  const errBox = box.parentElement.querySelector('.lp-err');
  errBox.textContent = err;
  if (err) return;
  try {
    await saveLanguages([...overview.game.languages, code]);
    drafts.clear(box.querySelector('[data-lp-code]'));
    toast(t('ov.langAdded', { lang: langName(code) }));
    await route();
  } catch (e) {
    errBox.textContent = e.message;
  }
}

// Ask for confirmation and show translation counts before hiding a language.
document.addEventListener('click', async (e) => {
  const pr = e.target.closest('[data-pr]');
  if (pr && overview?.slug === 'rimworld') {
    pr.disabled = true;
    try {
      const { changes, digest } = await api('/games/rimworld/pr-preview');
      if (!changes.length) return toast(t('pr.none'));
      const box = document.createElement('dialog');
      box.className = 'pr-preview';
      box.innerHTML = `<h2>Ludeon/RimWorld-ru</h2><p>${t('pr.hint')}</p>
        ${changes.map((f, i) => `<details><summary><input type="checkbox" data-pr-file="${i}" ${i < 30 ? 'checked' : ''}> ${esc(f.path)} · ${f.edits.length}</summary>
          ${f.edits.map(edit => `<p><code>${esc(edit.key)}</code><br><del>${esc(edit.before)}</del><br><ins>${esc(edit.after)}</ins></p>`).join('')}</details>`).join('')}
        <form method="dialog"><button class="btn">${t('common.cancel')}</button>
          ${changes.length > 30 ? t('pr.limit') : ''}<button class="btn primary" type="button" data-submit-pr>${t('pr.open')}</button></form>`;
      box.addEventListener('close', () => box.remove());
      box.querySelector('[data-submit-pr]')?.addEventListener('click', async event => {
        event.target.disabled = true;
        try {
          const result = await api('/games/rimworld/publish/start', { method: 'POST',
            body: { prDigest: digest, selected: [...box.querySelectorAll('[data-pr-file]:checked')].map(e => Number(e.dataset.prFile)), langs: ['ru'], return: location.origin + location.pathname } });
          location.href = result.url;
        } catch (error) { box.close(); toast(error.message); }
      });
      document.body.append(box);
      box.showModal();
    } catch (error) { toast(error.message); }
    finally { pr.disabled = false; }
    return;
  }
  const rm = e.target.closest('[data-ov-remove]');
  if (rm && overview) {
    const l = rm.dataset.ovRemove;
    const st = overview.stats.find((x) => x.lang === l) || { approved: 0, voting: 0 };
    const box = rm.closest('.ov-lang').querySelector('.ov-confirm');
    box.hidden = false;
    box.innerHTML = `<span>${t('ov.removeConfirm', { lang: esc(langName(l)), approved: st.approved, voting: st.voting })}</span>
      <button type="button" class="btn small bad" data-ov-remove-yes="${esc(l)}">${t('ov.removeYes')}</button>
      <button type="button" class="btn small" data-ov-remove-no>${t('common.cancel')}</button>`;
    return;
  }
  if (e.target.closest('[data-ov-remove-no]')) {
    const box = e.target.closest('.ov-confirm');
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  const yes = e.target.closest('[data-ov-remove-yes]');
  if (yes && overview) {
    const l = yes.dataset.ovRemoveYes;
    try {
      await saveLanguages(overview.game.languages.filter((x) => x !== l), true);
      toast(t('ov.langRemoved', { lang: langName(l) }));
      await route();
    } catch (err) {
      toast(err.message);
    }
  }
});
