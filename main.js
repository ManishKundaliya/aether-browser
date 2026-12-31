const { app, BrowserWindow, WebContentsView, ipcMain, session, shell, Menu, nativeTheme } = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');
const setupAdBlocker = require('./adblock');

const TABBAR = 40, TOOLBAR = 52, BOOKMARKS = 32;
const NEWTAB_FILE = path.join(__dirname, 'newtab.html');
const NEWTAB = fs.existsSync(NEWTAB_FILE) ? pathToFileURL(NEWTAB_FILE).href : 'about:blank';
const LIBRARY_FILE = path.join(__dirname, 'library.html');
const LIBRARY = pathToFileURL(LIBRARY_FILE).href;
const ENGINES = {
  duckduckgo: 'https://duckduckgo.com/?q=',
  brave: 'https://search.brave.com/search?q=',
  google: 'https://www.google.com/search?q='
};
const DEFAULTS = {
  engine: 'duckduckgo', startup: 'newtab', backgroundTabs: false, clearOnExit: false,
  doNotTrack: false, blockAds: false, hibernate: true, hibernateAfter: 5
};
const CHOICES = { startup: ['newtab', 'restore'], hibernateAfter: [5, 15, 30, 60] };

let win = null, tabs = [], activeId = null, nextId = 1, lastSnapshot = '', adBlocker = null;
let barOpen = false, dropHeight = 0;
let bookmarks = [], history = [], records = [], sessions = [], settings = { ...DEFAULTS };
const downloads = new Map();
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

const active = () => tabs.find(t => t.id === activeId);
const activeContents = () => active()?.view?.webContents;
const send = (channel, data) => { if (win && !win.isDestroyed()) win.webContents.send(channel, data); };
const isWeb = url => /^https?:\/\//i.test(url);
const isFile = (url, file) => {
  if (!url?.startsWith('file:')) return false;
  try { return fileURLToPath(url) === file; } catch { return false; }
};
const isNewTab = url => url === 'about:blank' || isFile(url, NEWTAB_FILE);
const isLibrary = url => isFile(url, LIBRARY_FILE);
const background = url => (isNewTab(url) || isLibrary(url) ? '#0b0e17' : '#ffffff');
const preconnect = url => { if (isWeb(url)) session.defaultSession.preconnect({ url: new URL(url).origin, numSockets: 1 }); };

function toURL(input) {
  const text = input.trim();
  const page = /^aether:\/\/(history|downloads|bookmarks|sessions|settings)$/i.exec(text);
  if (page) return LIBRARY + '#' + page[1].toLowerCase();
  if (isWeb(text)) return text;
  if (/^(localhost|(\d{1,3}\.){3}\d{1,3})(:\d+)?([/?#]\S*)?$/i.test(text)) return 'http://' + text;
  if (/^[^\s/?#@]+\.[a-z]{2,}(:\d+)?([/?#]\S*)?$/i.test(text)) return 'https://' + text;
  return (ENGINES[settings.engine] || ENGINES.duckduckgo) + encodeURIComponent(text);
}

function load(tab, url) {
  tab.error = null;
  tab.url = url;
  tab.view.webContents.loadURL(url).catch(() => {});
  update();
}

function layout() {
  const view = active()?.view;
  if (!win || !view) return;
  const [width, height] = win.getContentSize();
  const top = TABBAR + TOOLBAR + (bookmarks.length ? BOOKMARKS : 0) + dropHeight;
  view.setBounds({ x: 0, y: top, width, height: Math.max(0, height - top - (barOpen ? 52 : 0)) });
}

function snapshot() {
  const list = tabs
    .map(t => ({ id: t.id, url: t.error?.url || t.view?.webContents.getURL() || t.url }))
    .filter(t => !isLibrary(t.url));
  return {
    urls: list.map(t => (isNewTab(t.url) ? '' : t.url)),
    active: Math.max(0, list.findIndex(t => t.id === activeId))
  };
}

function update() {
  if (!win) return;
  for (const t of tabs) t.view?.setVisible(t.id === activeId && !t.error);
  layout();
  const current = snapshot();
  const text = JSON.stringify(current);
  if (current.urls.length && text !== lastSnapshot) {
    lastSnapshot = text;
    writeJSON('last-session.json', current);
  }
  send('state', {
    activeId, bookmarks, engine: settings.engine,
    tabs: tabs.map(t => {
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

function record(wc) {
  const url = wc.getURL();
  if (!isWeb(url)) return;
  if (history[0]?.url !== url) history.unshift({ url, title: wc.getTitle(), time: Date.now() });
  else history[0].title = wc.getTitle();
  history = history.slice(0, 2000);
  writeJSON('history.json', history);
}

function watchKeys(wc) {
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !(input.control || input.meta) || !input.shift || input.code !== 'KeyI') return;
    event.preventDefault();
    const ui = win?.webContents;
    if (!ui) return;
    if (ui.isDevToolsOpened()) ui.closeDevTools();
    else ui.openDevTools({ mode: 'detach' });
  });
}

// Gives a tab a live view: used for new tabs and for waking hibernated ones
function attach(tab) {
  const view = new WebContentsView({
    webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(__dirname, 'library-preload.js') }
  });
  const wc = view.webContents;
  tab.view = view;
  view.setBackgroundColor(background(tab.url));
  win.contentView.addChildView(view);
  watchKeys(wc);

  const navigated = () => { tab.url = wc.getURL(); record(wc); update(); };
  for (const name of ['did-start-loading', 'did-stop-loading']) wc.on(name, update);
  wc.on('page-title-updated', (e, title) => { tab.title = title; record(wc); update(); });
  wc.on('page-favicon-updated', (e, icons) => { tab.favicon = icons[0]; });
  wc.on('did-navigate', () => { view.setBackgroundColor(background(wc.getURL())); navigated(); });
  wc.on('did-navigate-in-page', (e, target, isMainFrame) => { if (isMainFrame) navigated(); });
  wc.on('did-start-navigation', d => {
    if (d.isMainFrame && !d.isSameDocument && !d.url.startsWith('chrome-error:')) { tab.error = null; update(); }
  });
  wc.on('did-fail-load', (e, code, message, failedUrl, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    tab.error = { url: failedUrl, message };
    update();
  });
  wc.on('render-process-gone', () => { tab.error = { url: tab.url, message: 'The page crashed' }; update(); });
  wc.on('destroyed', () => { if (tab.view === view) closeTab(tab.id); });
  wc.on('will-navigate', details => {
    if (!isNewTab(wc.getURL()) || !isNewTab(details.url)) return;
    details.preventDefault();
    const query = new URL(details.url).searchParams.get('q');
    if (query?.trim()) load(tab, toURL(query));
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (isWeb(url)) createTab(url, settings.backgroundTabs);
    return { action: 'deny' };
  });

  const saved = tab.saved;
  tab.saved = null;
  if (!saved) return load(tab, tab.url);
  wc.navigationHistory.restore({ entries: saved.entries, index: saved.index })
    .then(() => wc.executeJavaScript(`scrollTo(${Number(saved.x)}, ${Number(saved.y)})`))
    .catch(() => {});
}

function addTab(url) {
  let title = 'New tab';
  if (isWeb(url)) { try { title = new URL(url).hostname; } catch { title = url; } }
  const tab = { id: nextId++, url, title, view: null, saved: null, error: null, keep: false, lastActiveAt: Date.now() };
  tabs.push(tab);
  return tab;
}

function select(id) {
  const tab = tabs.find(t => t.id === id);
  if (!tab || !win) return;
  if (active()) active().lastActiveAt = Date.now();
  activeId = id;
  tab.lastActiveAt = Date.now();
  if (!tab.view) attach(tab);
  update();
}

function createTab(url = NEWTAB, inBackground = false) {
  if (!win) return;
  const tab = addTab(url);
  if (!inBackground || !active()) select(tab.id);
  else { attach(tab); update(); }
}

function release(tab) {
  const view = tab.view;
  if (!view) return;
  tab.view = null;
  win.contentView.removeChildView(view);
  if (view.webContents && !view.webContents.isDestroyed()) view.webContents.close();
}

function canSleep(tab) {
  const wc = tab.view?.webContents;
  return Boolean(wc) && tabs.includes(tab) && tab.id !== activeId && !tab.keep && !tab.error && !isLibrary(tab.url)
    && !wc.isLoading() && !wc.isCurrentlyAudible() && !wc.isDevToolsOpened() && !downloading.has(wc);
}

async function hibernate(tab) {
  if (!canSleep(tab)) return false;
  const wc = tab.view.webContents;
  let page;
  try {
    // Skip pages that are playing media or hold unsent typing
    page = await wc.executeJavaScript(`({ x: scrollX, y: scrollY, busy:
      [...document.querySelectorAll('video, audio')].some(m => !m.paused) ||
      [...document.querySelectorAll('input:not([type=hidden]), textarea')].some(f => f.value !== f.defaultValue) })`);
  } catch { return false; }
  if (page.busy || tab.view?.webContents !== wc || !canSleep(tab)) return false;
  const nav = wc.navigationHistory;
  tab.saved = { entries: nav.getAllEntries(), index: nav.getActiveIndex(), x: page.x, y: page.y };
  tab.title = wc.getTitle() || tab.title;
  release(tab);
  update();
  return true;
}

function closeTab(id) {
  const index = tabs.findIndex(t => t.id === id);
  if (index === -1 || !win) return;
  const [tab] = tabs.splice(index, 1);
  release(tab);
  if (!tabs.length) return win.close();
  if (activeId === id) select(tabs[Math.min(index, tabs.length - 1)].id);
  else update();
}

// Restored tabs stay asleep until clicked
function restore({ urls, active: index }) {
  const added = urls.map(url => addTab(url || NEWTAB));
  if (added.length) select((added[index] || added[0]).id);
}

function openLibrary(section) {
  const url = LIBRARY + '#' + section;
  const tab = tabs.find(t => isLibrary(t.url));
  if (!tab) return createTab(url);
  select(tab.id);
  load(tab, url);
  tab.view.webContents.focus();
}

function tabMenu(id) {
  const tab = tabs.find(t => t.id === id);
  if (!tab) return;
  Menu.buildFromTemplate([
    { label: 'Keep this tab awake', type: 'checkbox', checked: tab.keep, click: () => { tab.keep = !tab.keep; } },
    { label: 'Hibernate this tab', enabled: canSleep(tab), click: () => hibernate(tab) },
    { label: 'Hibernate inactive tabs now', click: () => libraryActions.freeMemory() },
    { type: 'separator' },
    { label: 'Close tab', click: () => closeTab(id) }
  ]).popup({ window: win });
}

const actions = {
  ready: () => {
    if (tabs.length) return update();
    const previous = readJSON('last-session.json', null);
    if (settings.startup === 'restore' && previous?.urls?.length) restore(previous);
    else createTab();
  },
  new: () => createTab(),
  close: id => closeTab(id ?? activeId),
  switch: id => select(id),
  tabMenu,
  go: text => { if (activeContents() && text?.trim()) { load(active(), toURL(text)); activeContents().focus(); } },
  home: () => activeContents() && load(active(), NEWTAB),
  back: () => activeContents()?.navigationHistory.goBack(),
  forward: () => activeContents()?.navigationHistory.goForward(),
  reload: () => {
    const tab = active();
    if (!tab?.view) return;
    if (tab.error) load(tab, tab.error.url);
    else tab.view.webContents.reload();
  },
  star: () => {
    const wc = activeContents();
    if (!wc || !isWeb(wc.getURL())) return;
    const url = wc.getURL();
    const without = bookmarks.filter(b => b.url !== url);
    bookmarks = without.length < bookmarks.length ? without : [...bookmarks, { url, title: wc.getTitle() || url }];
    writeJSON('bookmarks.json', bookmarks);
    update();
  },
  engine: name => {
    if (!Object.hasOwn(ENGINES, name)) return;
    settings.engine = name;
    writeJSON('settings.json', settings);
    preconnect(ENGINES[name]);
    update();
  },
  suggest: text => {
    const query = text.trim().toLowerCase();
    const seen = new Set();
    const items = !query ? [] : history.filter(h => {
      if (seen.has(h.url) || !(h.url + ' ' + h.title).toLowerCase().includes(query)) return false;
      seen.add(h.url);
      return true;
    }).slice(0, 5);
    if (items[0] && query.length > 2) preconnect(items[0].url);
    send('suggestions', { text, items });
  },
  library: openLibrary,
  drop: height => { dropHeight = height; layout(); },
  bar: open => { barOpen = open; layout(); },
  cancel: id => downloads.get(id)?.cancel(),
  show: id => { const r = records.find(d => d.id === id); if (r?.path) shell.showItemInFolder(r.path); }
};

const libraryActions = {
  get: () => {},
  open: url => { if (isWeb(url)) createTab(url, settings.backgroundTabs); },
  set: ({ key, value }) => {
    if (key === 'engine') return actions.engine(value);
    const valid = CHOICES[key] ? CHOICES[key].includes(value)
      : Object.hasOwn(DEFAULTS, key) && typeof value === 'boolean';
    if (!valid) return;
    settings[key] = value;
    writeJSON('settings.json', settings);
    if (key === 'blockAds') adBlocker.refresh();
  },
  freeMemory: async () => { await Promise.all(tabs.map(hibernate)); },
  saveSession: name => {
    const { urls, active: index } = snapshot();
    if (!urls.length) return;
    sessions.unshift({ id: Date.now(), name: name || 'Untitled session', urls, active: index });
    writeJSON('sessions.json', sessions);
  },
  restoreSession: id => { const s = sessions.find(x => x.id === id); if (s) restore(s); },
  removeSession: id => { sessions = sessions.filter(s => s.id !== id); writeJSON('sessions.json', sessions); },
  show: id => actions.show(id),
  openFile: id => { const r = records.find(d => d.id === id); if (r?.state === 'completed') shell.openPath(r.path); },
  removeHistory: time => { history = history.filter(h => h.time !== time); writeJSON('history.json', history); },
  clearHistory: () => { history = []; writeJSON('history.json', history); },
  clearDownloads: () => { records = records.filter(r => r.state === 'progressing'); writeJSON('downloads.json', records); },
  removeBookmark: url => { bookmarks = bookmarks.filter(b => b.url !== url); writeJSON('bookmarks.json', bookmarks); update(); },
  editBookmark: ({ url, title, folder }) => {
    bookmarks = bookmarks.map(b => (b.url === url ? { url, title, folder } : b));
    writeJSON('bookmarks.json', bookmarks);
    update();
  },
  clearData: async () => {
    libraryActions.clearHistory();
    await session.defaultSession.clearCache();
    await session.defaultSession.clearStorageData();
  }
};

function setupPrivacy() {
  adBlocker = setupAdBlocker(() => settings.blockAds);
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['http://*/*', 'https://*/*'] }, (details, done) => {
    if (settings.doNotTrack) details.requestHeaders.DNT = '1';
    done({ requestHeaders: details.requestHeaders });
  });
}

function createWindow() {
  const saved = { width: 1200, height: 800, ...readJSON('window.json', {}) };
  win = new BrowserWindow({
    title: 'Aether', width: saved.width, height: saved.height, minWidth: 600, minHeight: 400,
    backgroundColor: '#1b1e26', titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#1b1e26', symbolColor: '#e8eaf0', height: TABBAR },
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true }
  });
  win.setMenuBarVisibility(false);
  if (saved.maximized) win.maximize();
  const ui = win.webContents;
  watchKeys(ui);
  ui.on('preload-error', (e, file, err) => console.error('Preload failed:', file, err));
  ui.on('did-finish-load', () => { dropHeight = 0; actions.ready(); });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.on('resize', layout);
  win.on('close', () => {
    const { width, height } = win.getNormalBounds();
    writeJSON('window.json', { width, height, maximized: win.isMaximized() });
    if (settings.clearOnExit) libraryActions.clearHistory();
    flushAll();
  });
  win.on('closed', () => {
    win = null;
    const old = tabs;
    tabs = [];
    barOpen = false;
    old.forEach(t => t.view?.webContents?.close());
  });
}

function setupDownloads() {
  session.defaultSession.on('will-download', (event, item, contents) => {
    const id = Date.now() + Math.random();
    const entry = { id, time: Date.now() };
    records.unshift(entry);
    downloads.set(id, item);
    downloading.add(contents);
    item.setSaveDialogOptions({ defaultPath: path.join(app.getPath('downloads'), item.getFilename()) });
    const report = state => {
      Object.assign(entry, {
        state, path: item.getSavePath(), name: path.basename(item.getSavePath() || item.getFilename()),
        received: item.getReceivedBytes(), total: item.getTotalBytes()
      });
      writeJSON('downloads.json', records);
      send('download', entry);
    };
    report('progressing');
    item.on('updated', (e, state) => report(state));
    item.once('done', (e, state) => { downloading.delete(contents); downloads.delete(id); report(state); });
  });
}

function setupMenu() {
  const item = (label, accelerator, click) => ({ label, accelerator, click });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { role: 'editMenu' },
    { label: 'Browse', submenu: [
      item('New tab', 'CmdOrCtrl+T', () => actions.new()),
      item('Close tab', 'CmdOrCtrl+W', () => actions.close()),
      item('Reload', 'CmdOrCtrl+R', () => actions.reload()),
      item('Bookmark page', 'CmdOrCtrl+D', () => actions.star()),
      item('History', 'CmdOrCtrl+H', () => openLibrary('history')),
      item('Downloads', 'CmdOrCtrl+J', () => openLibrary('downloads')),
      item('Bookmarks', 'CmdOrCtrl+Shift+O', () => openLibrary('bookmarks')),
      item('Settings', 'CmdOrCtrl+,', () => openLibrary('settings')),
      item('Back', 'Alt+Left', () => actions.back()),
      item('Forward', 'Alt+Right', () => actions.forward()),
      item('Address bar', 'CmdOrCtrl+L', () => { win?.webContents.focus(); send('focus-address'); })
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
  session.defaultSession.setPermissionRequestHandler((wc, permission, done) => done(permission === 'fullscreen'));
  ipcMain.on('action', (e, name, arg) => {
    if (win && e.sender === win.webContents && Object.hasOwn(actions, name)) actions[name](arg);
  });
  ipcMain.handle('library', async (e, name, arg) => {
    if (!isLibrary(e.senderFrame?.url) || !Object.hasOwn(libraryActions, name)) return null;
    await libraryActions[name](arg);
    const { electron, chrome, node } = process.versions;
    const asleep = tabs.filter(t => !t.view).length;
    return {
      history, bookmarks, sessions, settings, downloads: records,
      memory: { open: tabs.length - asleep, asleep }, versions: { electron, chrome, node }
    };
  });
  setupPrivacy();
  setupDownloads();
  setupMenu();
  createWindow();
  preconnect(ENGINES[settings.engine]);
  setInterval(() => {
    if (!settings.hibernate) return;
    const cutoff = Date.now() - settings.hibernateAfter * 60000;
    tabs.filter(t => t.lastActiveAt < cutoff).forEach(hibernate);
  }, 30000);
  app.on('activate', () => { if (!win) createWindow(); });
});

app.on('before-quit', flushAll);
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });