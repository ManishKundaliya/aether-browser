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
const DEFAULTS = { engine: 'duckduckgo', startup: 'newtab', backgroundTabs: false, clearOnExit: false, doNotTrack: false, blockAds: false };

let win = null, tabs = [], activeId = null, nextId = 1, lastSnapshot = '', adBlocker = null;
let barOpen = false, dropHeight = 0;
let bookmarks = [], history = [], records = [], sessions = [], settings = { ...DEFAULTS };
const downloads = new Map();

const dataFile = name => path.join(app.getPath('userData'), name);
function readJSON(name, fallback) {
  try { return JSON.parse(fs.readFileSync(dataFile(name), 'utf8')); } catch { return fallback; }
}
function writeJSON(name, data) {
  try { fs.writeFileSync(dataFile(name), JSON.stringify(data, null, 2)); }
  catch (err) { console.error('Could not save ' + name, err); }
}

const active = () => tabs.find(t => t.id === activeId);
const send = (channel, data) => { if (win && !win.isDestroyed()) win.webContents.send(channel, data); };
const isWeb = url => /^https?:\/\//i.test(url);
const isFile = (url, file) => { try { return fileURLToPath(url) === file; } catch { return false; } };
const isNewTab = url => url === 'about:blank' || isFile(url, NEWTAB_FILE);
const isLibrary = url => isFile(url, LIBRARY_FILE);
const background = url => (isNewTab(url) || isLibrary(url) ? '#0b0e17' : '#ffffff');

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
  const tab = active();
  if (!win || !tab) return;
  const [width, height] = win.getContentSize();
  const top = TABBAR + TOOLBAR + (bookmarks.length ? BOOKMARKS : 0) + dropHeight;
  const bottom = barOpen ? 52 : 0;
  tab.view.setBounds({ x: 0, y: top, width, height: Math.max(0, height - top - bottom) });
}

// The open tabs, without library pages. New tab pages are stored as ''
function snapshot() {
  const list = tabs
    .map(t => ({ id: t.id, url: t.error?.url || t.view.webContents.getURL() || t.url }))
    .filter(t => !isLibrary(t.url));
  return {
    urls: list.map(t => (isNewTab(t.url) ? '' : t.url)),
    active: Math.max(0, list.findIndex(t => t.id === activeId))
  };
}

function restore({ urls, active: index }) {
  const ids = urls.map(url => createTab(url || NEWTAB, true));
  if (ids.length) actions.switch(ids[index] ?? ids[0]);
}

function update() {
  if (!win) return;
  for (const t of tabs) t.view.setVisible(t.id === activeId && !t.error);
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
      const wc = t.view.webContents;
      const url = t.error ? t.error.url : wc.getURL();
      return {
        id: t.id,
        title: t.error ? 'Page not loaded' : wc.getTitle() || 'New tab',
        url: isNewTab(url) ? '' : isLibrary(url) ? 'aether://' + new URL(url).hash.slice(1) : url,
        starred: bookmarks.some(b => b.url === url),
        error: t.error,
        loading: wc.isLoading(),
        back: wc.navigationHistory.canGoBack(),
        forward: wc.navigationHistory.canGoForward()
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

function createTab(url = NEWTAB, inBackground = false) {
  if (!win) return;
  const view = new WebContentsView({
    webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(__dirname, 'library-preload.js') }
  });
  view.setBackgroundColor(background(url));
  const tab = { id: nextId++, view, url, error: null };
  const wc = view.webContents;
  tabs.push(tab);
  if (!inBackground || !active()) activeId = tab.id;
  win.contentView.addChildView(view);
  watchKeys(wc);

  for (const name of ['did-start-loading', 'did-stop-loading']) wc.on(name, update);
  wc.on('page-title-updated', () => { record(wc); update(); });
  wc.on('did-navigate', () => {
    view.setBackgroundColor(background(wc.getURL()));
    record(wc);
    update();
  });
  wc.on('did-navigate-in-page', (e, target, isMainFrame) => { if (isMainFrame) { record(wc); update(); } });
  wc.on('did-start-navigation', d => {
    if (d.isMainFrame && !d.isSameDocument && !d.url.startsWith('chrome-error:')) { tab.error = null; update(); }
  });
  wc.on('did-fail-load', (e, code, message, failedUrl, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    tab.error = { url: failedUrl, message };
    update();
  });
  wc.on('render-process-gone', () => { tab.error = { url: wc.getURL(), message: 'The page crashed' }; update(); });
  wc.on('destroyed', () => closeTab(tab.id));
  wc.on('will-navigate', details => {
    if (!isNewTab(wc.getURL()) || !isNewTab(details.url)) return;
    details.preventDefault();
    const query = new URL(details.url).searchParams.get('q');
    if (query?.trim()) load(tab, toURL(query));
  });
  wc.setWindowOpenHandler(({ url: target }) => {
    if (isWeb(target)) createTab(target, settings.backgroundTabs);
    return { action: 'deny' };
  });
  load(tab, url);
  return tab.id;
}

function closeTab(id) {
  const index = tabs.findIndex(t => t.id === id);
  if (index === -1 || !win) return;
  const [tab] = tabs.splice(index, 1);
  win.contentView.removeChildView(tab.view);
  if (tab.view.webContents && !tab.view.webContents.isDestroyed()) tab.view.webContents.close();
  if (!tabs.length) return win.close();
  if (activeId === id) activeId = tabs[Math.min(index, tabs.length - 1)].id;
  update();
}

function openLibrary(section) {
  const url = LIBRARY + '#' + section;
  const tab = tabs.find(t => isLibrary(t.view.webContents.getURL()));
  if (!tab) return createTab(url);
  activeId = tab.id;
  load(tab, url);
  tab.view.webContents.focus();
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
  switch: id => { activeId = id; update(); },
  go: text => { if (active() && text?.trim()) { load(active(), toURL(text)); active().view.webContents.focus(); } },
  home: () => active() && load(active(), NEWTAB),
  back: () => active()?.view.webContents.navigationHistory.goBack(),
  forward: () => active()?.view.webContents.navigationHistory.goForward(),
  reload: () => {
    const tab = active();
    if (!tab) return;
    if (tab.error) load(tab, tab.error.url);
    else tab.view.webContents.reload();
  },
  star: () => {
    const wc = active()?.view.webContents;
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
    send('suggestions', { text, items });
  },
  library: section => openLibrary(section),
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
    const valid = key === 'startup' ? ['newtab', 'restore'].includes(value)
      : Object.hasOwn(DEFAULTS, key) && typeof value === 'boolean';
    if (!valid) return;
    settings[key] = value;
    writeJSON('settings.json', settings);
    if (key === 'blockAds') adBlocker.refresh();
  },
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
  session.defaultSession.webRequest.onBeforeSendHeaders((details, done) => {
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
  });
  win.on('closed', () => {
    win = null;
    const old = tabs;
    tabs = [];
    barOpen = false;
    old.forEach(t => t.view.webContents?.close());
  });
}

function setupDownloads() {
  session.defaultSession.on('will-download', (event, item) => {
    const id = Date.now() + Math.random();
    const entry = { id, time: Date.now() };
    records.unshift(entry);
    downloads.set(id, item);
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
    item.once('done', (e, state) => report(state));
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
    return { history, bookmarks, sessions, settings, downloads: records, versions: { electron, chrome, node } };
  });
  setupPrivacy();
  setupDownloads();
  setupMenu();
  createWindow();
  app.on('activate', () => { if (!win) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });