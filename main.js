const { app, BrowserWindow, WebContentsView, ipcMain, session, shell, Menu, nativeTheme } = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');
const setupAdBlocker = require('./adblock');

const TABBAR = 40, TOOLBAR = 52, BOOKMARKS = 32;
const page = name => path.join(__dirname, name);
const NEWTAB_FILE = page('newtab.html'), PRIVATE_FILE = page('incognito.html'), LIBRARY_FILE = page('library.html');
const NEWTAB = pathToFileURL(NEWTAB_FILE).href;
const PRIVATE = pathToFileURL(PRIVATE_FILE).href;
const LIBRARY = pathToFileURL(LIBRARY_FILE).href;
const ENGINES = {
  duckduckgo: 'https://duckduckgo.com/?q=',
  brave: 'https://search.brave.com/search?q=',
  google: 'https://www.google.com/search?q='
};
const DEFAULTS = {
  engine: 'brave', startup: 'newtab', backgroundTabs: false, clearOnExit: false,
  doNotTrack: false, blockAds: false, hibernate: true, hibernateAfter: 5
};
const CHOICES = { startup: ['newtab', 'restore'], hibernateAfter: [5, 15, 30, 60] };

const windows = new Set();
let nextId = 1, adBlocker = null, privateSession = null, privateCount = 0, lastSnapshot = '';
let bookmarks = [], history = [], records = [], sessions = [], settings = { ...DEFAULTS };
const downloading = new Set();
const pending = new Map();

const dataFile = name => path.join(app.getPath('userData'), name);
function readJSON(name, fallback) {
  try { return JSON.parse(fs.readFileSync(dataFile(name), 'utf8')); } catch { return fallback; }
}
function flush(name) {
  const entry = pending.get(name);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(name);
  try { fs.writeFileSync(dataFile(name), JSON.stringify(entry.data)); }
  catch (err) { console.error('Could not save ' + name, err); }
}
const flushAll = () => [...pending.keys()].forEach(flush);
function writeJSON(name, data) {
  clearTimeout(pending.get(name)?.timer);
  pending.set(name, { data, timer: setTimeout(() => flush(name), 500) });
}

const active = ctx => ctx.tabs.find(t => t.id === ctx.activeId);
const contents = ctx => active(ctx)?.view?.webContents;
const send = (ctx, channel, data) => { if (!ctx.closed) ctx.win.webContents.send(channel, data); };
const focused = () => [...windows].find(c => c.win === BrowserWindow.getFocusedWindow());
const isWeb = url => /^https?:\/\//i.test(url);
const isFile = (url, file) => {
  if (!url?.startsWith('file:')) return false;
  try { return fileURLToPath(url) === file; } catch { return false; }
};
const isNewTab = url => isFile(url, NEWTAB_FILE) || isFile(url, PRIVATE_FILE);
const isLibrary = url => isFile(url, LIBRARY_FILE);
const home = ctx => (ctx.incognito ? PRIVATE : NEWTAB);
const background = url => (isNewTab(url) || isLibrary(url) ? '#0b0e17' : '#ffffff');
const preconnect = (ctx, url) => { if (isWeb(url)) ctx.session.preconnect({ url: new URL(url).origin, numSockets: 1 }); };

function toURL(input) {
  const text = input.trim();
  const internal = /^aether:\/\/(history|downloads|bookmarks|sessions|settings)$/i.exec(text);
  if (internal) return LIBRARY + '#' + internal[1].toLowerCase();
  if (isWeb(text)) return text;
  if (/^(localhost|(\d{1,3}\.){3}\d{1,3})(:\d+)?([/?#]\S*)?$/i.test(text)) return 'http://' + text;
  if (/^[^\s/?#@]+\.[a-z]{2,}(:\d+)?([/?#]\S*)?$/i.test(text)) return 'https://' + text;
  return (ENGINES[settings.engine] || ENGINES.duckduckgo) + encodeURIComponent(text);
}

function load(ctx, tab, url) {
  tab.error = null;
  tab.url = url;
  tab.view.webContents.loadURL(url).catch(() => {});
  update(ctx);
}

function layout(ctx) {
  const view = active(ctx)?.view;
  if (ctx.closed || !view) return;
  const [width, height] = ctx.win.getContentSize();
  const top = TABBAR + TOOLBAR + (bookmarks.length ? BOOKMARKS : 0) + ctx.dropHeight;
  view.setBounds({ x: 0, y: top, width, height: Math.max(0, height - top - (ctx.barOpen ? 52 : 0)) });
}

function snapshot(ctx) {
  const list = ctx.tabs
    .map(t => ({ id: t.id, url: t.error?.url || t.view?.webContents.getURL() || t.url }))
    .filter(t => !isLibrary(t.url));
  return {
    urls: list.map(t => (isNewTab(t.url) ? '' : t.url)),
    active: Math.max(0, list.findIndex(t => t.id === ctx.activeId))
  };
}

function update(ctx) {
  if (ctx.closed) return;
  for (const t of ctx.tabs) t.view?.setVisible(t.id === ctx.activeId && !t.error);
  layout(ctx);
  if (!ctx.incognito) {
    const current = snapshot(ctx);
    const text = JSON.stringify(current);
    if (current.urls.length && text !== lastSnapshot) {
      lastSnapshot = text;
      writeJSON('last-session.json', current);
    }
  }
  send(ctx, 'state', {
    activeId: ctx.activeId, incognito: ctx.incognito, bookmarks, engine: settings.engine,
    tabs: ctx.tabs.map(t => {
      const wc = t.view?.webContents;
      const url = t.error?.url || wc?.getURL() || t.url;
      return {
        id: t.id,
        title: t.error ? 'Page not loaded' : wc?.getTitle() || t.title,
        url: isNewTab(url) ? '' : isLibrary(url) ? 'aether://' + new URL(url).hash.slice(1) : url,
        starred: bookmarks.some(b => b.url === url),
        error: t.error,
        asleep: !wc,
        loading: Boolean(wc?.isLoading()),
        back: Boolean(wc?.navigationHistory.canGoBack()),
        forward: Boolean(wc?.navigationHistory.canGoForward())
      };
    })
  });
}
const updateAll = () => windows.forEach(update);

function record(ctx, wc) {
  const url = wc.getURL();
  if (ctx.incognito || !isWeb(url)) return;
  if (history[0]?.url !== url) history.unshift({ url, title: wc.getTitle(), time: Date.now() });
  else history[0].title = wc.getTitle();
  history = history.slice(0, 2000);
  writeJSON('history.json', history);
}

function watchKeys(ctx, wc) {
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !(input.control || input.meta) || !input.shift || input.code !== 'KeyI') return;
    event.preventDefault();
    const ui = ctx.win.webContents;
    if (ui.isDevToolsOpened()) ui.closeDevTools();
    else ui.openDevTools({ mode: 'detach' });
  });
}

function attach(ctx, tab) {
  const view = new WebContentsView({
    webPreferences: {
      session: ctx.session, sandbox: true, contextIsolation: true, preload: page('library-preload.js'),
      additionalArguments: ctx.incognito ? ['--aether-private'] : []
    }
  });
  const wc = view.webContents;
  tab.view = view;
  view.setBackgroundColor(background(tab.url));
  ctx.win.contentView.addChildView(view);
  watchKeys(ctx, wc);

  const refresh = () => update(ctx);
  const navigated = () => { tab.url = wc.getURL(); record(ctx, wc); refresh(); };
  for (const name of ['did-start-loading', 'did-stop-loading']) wc.on(name, refresh);
  wc.on('page-title-updated', (e, title) => { tab.title = title; record(ctx, wc); refresh(); });
  wc.on('did-navigate', () => { view.setBackgroundColor(background(wc.getURL())); navigated(); });
  wc.on('did-navigate-in-page', (e, url, isMainFrame) => { if (isMainFrame) navigated(); });
  wc.on('did-start-navigation', d => {
    if (d.isMainFrame && !d.isSameDocument && !d.url.startsWith('chrome-error:')) { tab.error = null; refresh(); }
  });
  wc.on('did-fail-load', (e, code, message, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    tab.error = { url, message };
    refresh();
  });
  wc.on('render-process-gone', () => { tab.error = { url: tab.url, message: 'The page crashed' }; refresh(); });
  wc.on('destroyed', () => { if (tab.view === view) closeTab(ctx, tab.id); });
  wc.on('will-navigate', details => {
    if (!isNewTab(wc.getURL()) || !isNewTab(details.url)) return;
    details.preventDefault();
    const query = new URL(details.url).searchParams.get('q');
    if (query?.trim()) load(ctx, tab, toURL(query));
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (isWeb(url)) createTab(ctx, url, settings.backgroundTabs);
    return { action: 'deny' };
  });

  const saved = tab.saved;
  tab.saved = null;
  if (!saved) return load(ctx, tab, tab.url);
  wc.navigationHistory.restore({ entries: saved.entries, index: saved.index })
    .then(() => wc.executeJavaScript(`scrollTo(${Number(saved.x)}, ${Number(saved.y)})`))
    .catch(() => {});
}

function addTab(ctx, url) {
  let title = 'New tab';
  if (isWeb(url)) { try { title = new URL(url).hostname; } catch { title = url; } }
  const tab = { id: nextId++, url, title, view: null, saved: null, error: null, keep: false, lastActiveAt: Date.now() };
  ctx.tabs.push(tab);
  return tab;
}

function select(ctx, id) {
  const tab = ctx.tabs.find(t => t.id === id);
  if (!tab || ctx.closed) return;
  if (active(ctx)) active(ctx).lastActiveAt = Date.now();
  ctx.activeId = id;
  tab.lastActiveAt = Date.now();
  if (!tab.view) attach(ctx, tab);
  update(ctx);
}

function createTab(ctx, url = home(ctx), inBackground = false) {
  if (ctx.closed) return;
  const tab = addTab(ctx, url);
  if (!inBackground || !active(ctx)) select(ctx, tab.id);
  else { attach(ctx, tab); update(ctx); }
}

function release(ctx, tab) {
  const view = tab.view;
  if (!view) return;
  tab.view = null;
  if (!ctx.closed) ctx.win.contentView.removeChildView(view);
  if (view.webContents && !view.webContents.isDestroyed()) view.webContents.close();
}

function canSleep(ctx, tab) {
  const wc = tab.view?.webContents;
  return Boolean(wc) && !ctx.closed && ctx.tabs.includes(tab) && tab.id !== ctx.activeId && !tab.keep && !tab.error
    && !isLibrary(tab.url) && !wc.isLoading() && !wc.isCurrentlyAudible() && !wc.isDevToolsOpened() && !downloading.has(wc);
}

async function hibernate(ctx, tab) {
  if (!canSleep(ctx, tab)) return;
  const wc = tab.view.webContents;
  let state;
  try {
    state = await wc.executeJavaScript(`({ x: scrollX, y: scrollY, busy:
      [...document.querySelectorAll('video, audio')].some(m => !m.paused) ||
      [...document.querySelectorAll('input:not([type=hidden]), textarea')].some(f => f.value !== f.defaultValue) })`);
  } catch { return; }
  if (state.busy || tab.view?.webContents !== wc || !canSleep(ctx, tab)) return;
  const nav = wc.navigationHistory;
  tab.saved = { entries: nav.getAllEntries(), index: nav.getActiveIndex(), x: state.x, y: state.y };
  tab.title = wc.getTitle() || tab.title;
  release(ctx, tab);
  update(ctx);
}
const freeMemory = ctx => Promise.all(ctx.tabs.map(t => hibernate(ctx, t)));

function closeTab(ctx, id) {
  const index = ctx.tabs.findIndex(t => t.id === id);
  if (index === -1 || ctx.closed) return;
  const [tab] = ctx.tabs.splice(index, 1);
  release(ctx, tab);
  if (!ctx.tabs.length) return ctx.win.close();
  if (ctx.activeId === id) select(ctx, ctx.tabs[Math.min(index, ctx.tabs.length - 1)].id);
  else update(ctx);
}

function restore(ctx, { urls, active: index }) {
  const added = urls.map(url => addTab(ctx, url || home(ctx)));
  if (added.length) select(ctx, (added[index] || added[0]).id);
}

function openLibrary(ctx, section) {
  if (!ctx) return;
  const url = LIBRARY + '#' + section;
  const tab = ctx.tabs.find(t => isLibrary(t.url));
  if (!tab) return createTab(ctx, url);
  select(ctx, tab.id);
  load(ctx, tab, url);
  tab.view.webContents.focus();
}

const actions = {
  ready: ctx => {
    if (ctx.tabs.length) return update(ctx);
    const previous = readJSON('last-session.json', null);
    if (!ctx.incognito && settings.startup === 'restore' && previous?.urls?.length) restore(ctx, previous);
    else createTab(ctx);
  },
  new: ctx => createTab(ctx),
  close: (ctx, id) => closeTab(ctx, id ?? ctx.activeId),
  switch: select,
  tabMenu: (ctx, id) => {
    const tab = ctx.tabs.find(t => t.id === id);
    if (!tab) return;
    Menu.buildFromTemplate([
      { label: 'Keep this tab awake', type: 'checkbox', checked: tab.keep, click: () => { tab.keep = !tab.keep; } },
      { label: 'Hibernate this tab', enabled: canSleep(ctx, tab), click: () => hibernate(ctx, tab) },
      { label: 'Hibernate inactive tabs now', click: () => freeMemory(ctx) },
      { type: 'separator' },
      { label: 'Close tab', click: () => closeTab(ctx, id) }
    ]).popup({ window: ctx.win });
  },
  appMenu: ctx => Menu.buildFromTemplate([
    { label: 'New Incognito Window', accelerator: 'CmdOrCtrl+Shift+N', click: () => createWindow(true) },
    { type: 'separator' },
    ...['History', 'Downloads', 'Bookmarks', 'Settings'].map(label => ({ label, click: () => openLibrary(ctx, label.toLowerCase()) }))
  ]).popup({ window: ctx.win }),
  go: (ctx, text) => { if (contents(ctx) && text?.trim()) { load(ctx, active(ctx), toURL(text)); contents(ctx).focus(); } },
  home: ctx => contents(ctx) && load(ctx, active(ctx), home(ctx)),
  back: ctx => contents(ctx)?.navigationHistory.goBack(),
  forward: ctx => contents(ctx)?.navigationHistory.goForward(),
  reload: ctx => {
    const tab = active(ctx);
    if (!tab?.view) return;
    if (tab.error) load(ctx, tab, tab.error.url);
    else tab.view.webContents.reload();
  },
  star: ctx => {
    const wc = contents(ctx);
    if (ctx.incognito || !wc || !isWeb(wc.getURL())) return;
    const url = wc.getURL();
    const without = bookmarks.filter(b => b.url !== url);
    bookmarks = without.length < bookmarks.length ? without : [...bookmarks, { url, title: wc.getTitle() || url }];
    writeJSON('bookmarks.json', bookmarks);
    updateAll();
  },
  engine: (ctx, name) => {
    if (!Object.hasOwn(ENGINES, name)) return;
    settings.engine = name;
    writeJSON('settings.json', settings);
    preconnect(ctx, ENGINES[name]);
    updateAll();
  },
  suggest: (ctx, text) => {
    const query = text.trim().toLowerCase();
    const seen = new Set();
    const items = !query || ctx.incognito ? [] : history.filter(h => {
      if (seen.has(h.url) || !(h.url + ' ' + h.title).toLowerCase().includes(query)) return false;
      seen.add(h.url);
      return true;
    }).slice(0, 5);
    if (items[0] && query.length > 2) preconnect(ctx, items[0].url);
    send(ctx, 'suggestions', { text, items });
  },
  library: openLibrary,
  drop: (ctx, height) => { ctx.dropHeight = height; layout(ctx); },
  bar: (ctx, open) => { ctx.barOpen = open; layout(ctx); },
  cancel: (ctx, id) => ctx.downloads.get(id)?.item.cancel(),
  show: (ctx, id) => {
    const entry = ctx.downloads.get(id)?.entry || (!ctx.incognito && records.find(d => d.id === id));
    if (entry?.path) shell.showItemInFolder(entry.path);
  }
};

// The only library actions a private window may use
const PRIVATE_ALLOWED = new Set(['get', 'open', 'freeMemory']);

const libraryActions = {
  get: () => {},
  open: (ctx, url) => { if (isWeb(url)) createTab(ctx, url, settings.backgroundTabs); },
  freeMemory,
  set: (ctx, { key, value }) => {
    if (key === 'engine') return actions.engine(ctx, value);
    const valid = CHOICES[key] ? CHOICES[key].includes(value)
      : Object.hasOwn(DEFAULTS, key) && typeof value === 'boolean';
    if (!valid) return;
    settings[key] = value;
    writeJSON('settings.json', settings);
    if (key === 'blockAds') adBlocker.refresh();
  },
  saveSession: (ctx, name) => {
    const { urls, active: index } = snapshot(ctx);
    if (!urls.length) return;
    sessions.unshift({ id: Date.now(), name: name || 'Untitled session', urls, active: index });
    writeJSON('sessions.json', sessions);
  },
  restoreSession: (ctx, id) => { const s = sessions.find(x => x.id === id); if (s) restore(ctx, s); },
  removeSession: (ctx, id) => { sessions = sessions.filter(s => s.id !== id); writeJSON('sessions.json', sessions); },
  show: actions.show,
  openFile: (ctx, id) => { const r = records.find(d => d.id === id); if (r?.state === 'completed') shell.openPath(r.path); },
  removeHistory: (ctx, time) => { history = history.filter(h => h.time !== time); writeJSON('history.json', history); },
  clearHistory: () => { history = []; writeJSON('history.json', history); },
  clearDownloads: () => { records = records.filter(r => r.state === 'progressing'); writeJSON('downloads.json', records); },
  removeBookmark: (ctx, url) => { bookmarks = bookmarks.filter(b => b.url !== url); writeJSON('bookmarks.json', bookmarks); updateAll(); },
  editBookmark: (ctx, { url, title, folder }) => {
    bookmarks = bookmarks.map(b => (b.url === url ? { url, title, folder } : b));
    writeJSON('bookmarks.json', bookmarks);
    updateAll();
  },
  clearData: async () => {
    libraryActions.clearHistory();
    await session.defaultSession.clearCache();
    await session.defaultSession.clearStorageData();
  }
};

// Runs once for the normal session and once for each new private session
function setupSession(ses, incognito) {
  adBlocker.attach(ses);
  ses.setPermissionRequestHandler((wc, permission, done) => done(permission === 'fullscreen'));
  ses.webRequest.onBeforeSendHeaders({ urls: ['http://*/*', 'https://*/*'] }, (details, done) => {
    if (settings.doNotTrack) details.requestHeaders.DNT = '1';
    done({ requestHeaders: details.requestHeaders });
  });
  ses.on('will-download', (event, item, wc) => {
    const ctx = [...windows].find(c => c.tabs.some(t => t.view?.webContents === wc))
      || [...windows].find(c => c.session === ses);
    const id = Date.now() + Math.random();
    const entry = { id, time: Date.now() };
    if (!incognito) records.unshift(entry);
    ctx?.downloads.set(id, { item, entry });
    downloading.add(wc);
    item.setSaveDialogOptions({ defaultPath: path.join(app.getPath('downloads'), item.getFilename()) });
    const report = state => {
      Object.assign(entry, {
        state, path: item.getSavePath(), name: path.basename(item.getSavePath() || item.getFilename()),
        received: item.getReceivedBytes(), total: item.getTotalBytes()
      });
      if (!incognito) writeJSON('downloads.json', records);
      if (ctx) send(ctx, 'download', entry);
    };
    report('progressing');
    item.on('updated', (e, state) => report(state));
    item.once('done', (e, state) => { downloading.delete(wc); report(state); });
  });
}

async function wipePrivate(ses) {
  try {
    await ses.closeAllConnections();
    await ses.clearStorageData();
    await ses.clearCache();
    await ses.clearAuthCache();
  } catch (err) { console.error('Could not clear private data:', err.message); }
}

function createWindow(incognito = false) {
  if (incognito && !privateSession) {
    // No "persist:" prefix, so this session lives in memory only
    privateSession = session.fromPartition('incognito-' + ++privateCount);
    setupSession(privateSession, true);
  }
  const saved = { width: 1200, height: 800, ...readJSON('window.json', {}) };
  const color = incognito ? '#241d3a' : '#1b1e26';
  const win = new BrowserWindow({
    title: 'Aether', width: saved.width, height: saved.height, minWidth: 600, minHeight: 400,
    backgroundColor: color, titleBarStyle: 'hidden',
    titleBarOverlay: { color, symbolColor: incognito ? '#d8ccff' : '#e8eaf0', height: TABBAR },
    webPreferences: { preload: page('preload.js'), contextIsolation: true, sandbox: true }
  });
  const ctx = {
    win, incognito, session: incognito ? privateSession : session.defaultSession,
    tabs: [], activeId: null, barOpen: false, dropHeight: 0, downloads: new Map(), closed: false
  };
  windows.add(ctx);
  win.setMenuBarVisibility(false);
  if (saved.maximized && !incognito) win.maximize();
  watchKeys(ctx, win.webContents);
  win.webContents.on('preload-error', (e, file, err) => console.error('Preload failed:', file, err));
  win.webContents.on('did-finish-load', () => { ctx.dropHeight = 0; actions.ready(ctx); });
  win.loadFile(page('index.html'));
  win.on('resize', () => layout(ctx));
  win.on('close', () => {
    if (incognito) return;
    const { width, height } = win.getNormalBounds();
    writeJSON('window.json', { width, height, maximized: win.isMaximized() });
    if (settings.clearOnExit) libraryActions.clearHistory();
    flushAll();
  });
  win.on('closed', () => {
    ctx.closed = true;
    windows.delete(ctx);
    ctx.tabs.forEach(t => release(ctx, t));
    ctx.tabs = [];
    if (!incognito) return;
    for (const { item } of ctx.downloads.values()) if (item.getState() === 'progressing') item.cancel();
    ctx.downloads.clear();
    if (![...windows].some(c => c.incognito)) {
      wipePrivate(privateSession);
      privateSession = null;
    }
  });
}

function setupMenu() {
  const item = (label, accelerator, run) => ({ label, accelerator, click: () => { const ctx = focused(); if (ctx) run(ctx); } });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { role: 'editMenu' },
    { label: 'Browse', submenu: [
      { label: 'New Incognito Window', accelerator: 'CmdOrCtrl+Shift+N', click: () => createWindow(true) },
      item('New tab', 'CmdOrCtrl+T', actions.new),
      item('Close tab', 'CmdOrCtrl+W', ctx => actions.close(ctx)),
      item('Reload', 'CmdOrCtrl+R', actions.reload),
      item('Bookmark page', 'CmdOrCtrl+D', actions.star),
      item('History', 'CmdOrCtrl+H', ctx => openLibrary(ctx, 'history')),
      item('Downloads', 'CmdOrCtrl+J', ctx => openLibrary(ctx, 'downloads')),
      item('Bookmarks', 'CmdOrCtrl+Shift+O', ctx => openLibrary(ctx, 'bookmarks')),
      item('Settings', 'CmdOrCtrl+,', ctx => openLibrary(ctx, 'settings')),
      item('Back', 'Alt+Left', actions.back),
      item('Forward', 'Alt+Right', actions.forward),
      item('Address bar', 'CmdOrCtrl+L', ctx => { ctx.win.webContents.focus(); send(ctx, 'focus-address'); })
    ] }
  ]));
}

app.whenReady().then(() => {
  nativeTheme.themeSource = 'dark';
  bookmarks = readJSON('bookmarks.json', []);
  history = readJSON('history.json', []);
  sessions = readJSON('sessions.json', []);
  settings = { ...DEFAULTS, ...readJSON('settings.json', {}) };
  if (settings.clearOnExit) libraryActions.clearHistory();
  records = readJSON('downloads.json', []).map(r => (r.state === 'progressing' ? { ...r, state: 'interrupted' } : r));
  adBlocker = setupAdBlocker(() => settings.blockAds);
  setupSession(session.defaultSession, false);
  ipcMain.on('action', (e, name, arg) => {
    const ctx = [...windows].find(c => c.win.webContents === e.sender);
    if (ctx && Object.hasOwn(actions, name)) actions[name](ctx, arg);
  });
  ipcMain.handle('library', async (e, name, arg) => {
    const ctx = [...windows].find(c => c.tabs.some(t => t.view?.webContents === e.sender));
    if (!ctx || !isLibrary(e.senderFrame?.url) || !Object.hasOwn(libraryActions, name)) return null;
    if (!ctx.incognito || PRIVATE_ALLOWED.has(name)) await libraryActions[name](ctx, arg);
    const { electron, chrome, node } = process.versions;
    const asleep = ctx.tabs.filter(t => !t.view).length;
    const hidden = list => (ctx.incognito ? [] : list);
    return {
      history: hidden(history), sessions: hidden(sessions), downloads: hidden(records), bookmarks, settings,
      memory: { open: ctx.tabs.length - asleep, asleep }, versions: { electron, chrome, node }
    };
  });
  setupMenu();
  createWindow();
  setInterval(() => {
    if (!settings.hibernate) return;
    const cutoff = Date.now() - settings.hibernateAfter * 60000;
    windows.forEach(ctx => ctx.tabs.filter(t => t.lastActiveAt < cutoff).forEach(t => hibernate(ctx, t)));
  }, 30000);
  app.on('activate', () => { if (!windows.size) createWindow(); });
});

app.on('before-quit', flushAll);
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
require('./extras')({ windows, actions, createTab, closeTab, hibernate, canSleep, select, contents });
require('./spaces')({ windows, actions, createTab, closeTab, hibernate, select });
require('./hud')({ windows, actions });
require('./speed')();
require('./palette')({ windows, actions, createTab, hibernate, select });
require('./reader')({ windows, actions, contents, getSettings: () => settings, writeJSON });
require('./focus')({ windows, actions, getSettings: () => settings, writeJSON });
require('./vertical')({ windows, actions, getSettings: () => settings, writeJSON });
require('./hints')({ windows });
require('./proxy')({ windows, actions });
require('./shortcuts')({ windows, createTab, closeTab, select, actions });
require('./sidebar').connect(windows);
require('./scratchpad')({ windows, actions, createTab, getSettings: () => settings });
require('./shelf')({
  windows, actions, getSettings: () => settings, writeJSON,
  getRecords: () => records,
  setRecords: list => { records = list; writeJSON('downloads.json', records); }
});
require('./toolbar')({ windows, actions });
require('./vault')({ windows, actions, contents, createTab, select });