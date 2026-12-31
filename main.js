const { app, BrowserWindow, WebContentsView, ipcMain, session, shell, Menu, nativeTheme } = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');

const TABBAR = 40;    // matches #tabbar in styles.css
const TOOLBAR = 52;   // matches nav in styles.css
const BOOKMARKS = 32; // matches #bookmarks in features.css

const NEWTAB_FILE = path.join(__dirname, 'newtab.html');
const NEWTAB = fs.existsSync(NEWTAB_FILE) ? pathToFileURL(NEWTAB_FILE).href : 'about:blank';
const ENGINES = {
  duckduckgo: 'https://duckduckgo.com/?q=',
  brave: 'https://search.brave.com/search?q=',
  google: 'https://www.google.com/search?q='
};

let win = null, tabs = [], activeId = null, nextId = 1, nextDownload = 1;
let barOpen = false, dropHeight = 0;
let bookmarks = [], history = [], settings = { engine: 'duckduckgo' };
const downloads = new Map();

// Data lives in userData, so saving it doesn't make electronmon restart the app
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
function isNewTab(url) {
  if (url === 'about:blank') return true;
  try { return fileURLToPath(url) === NEWTAB_FILE; } catch { return false; }
}

function toURL(input) {
  const text = input.trim();
  if (isWeb(text)) return text;
  if (/^(localhost|(\d{1,3}\.){3}\d{1,3})(:\d+)?([/?#]\S*)?$/i.test(text)) return 'http://' + text;
  if (/^[^\s/?#@]+\.[a-z]{2,}(:\d+)?([/?#]\S*)?$/i.test(text)) return 'https://' + text;
  return (ENGINES[settings.engine] || ENGINES.duckduckgo) + encodeURIComponent(text);
}

function load(tab, url) {
  tab.error = null;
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

function update() {
  if (!win) return;
  for (const t of tabs) t.view.setVisible(t.id === activeId && !t.error);
  layout();
  send('state', {
    activeId, bookmarks, engine: settings.engine,
    tabs: tabs.map(t => {
      const wc = t.view.webContents;
      const url = t.error ? t.error.url : wc.getURL();
      return {
        id: t.id,
        title: t.error ? 'Page not loaded' : wc.getTitle() || 'New tab',
        url: isNewTab(url) ? '' : url,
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

// Ctrl+Shift+I (Cmd+Shift+I on Mac) toggles DevTools for the toolbar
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

function createTab(url = NEWTAB) {
  if (!win) return;
  const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true } });
  view.setBackgroundColor(url === NEWTAB ? '#0b0e17' : '#ffffff');
  const tab = { id: nextId++, view, error: null };
  const wc = view.webContents;
  tabs.push(tab);
  activeId = tab.id;
  win.contentView.addChildView(view);
  watchKeys(wc);

  for (const name of ['did-start-loading', 'did-stop-loading']) wc.on(name, update);
  wc.on('page-title-updated', () => { record(wc); update(); });
  wc.on('did-navigate', () => {
    view.setBackgroundColor(isNewTab(wc.getURL()) ? '#0b0e17' : '#ffffff');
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
    if (isWeb(target)) createTab(target);
    return { action: 'deny' };
  });
  load(tab, url);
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

const actions = {
  ready: () => (tabs.length ? update() : createTab()),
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
  drop: height => { dropHeight = height; layout(); },
  bar: open => { barOpen = open; layout(); },
  cancel: id => downloads.get(id)?.cancel(),
  show: id => { const file = downloads.get(id)?.getSavePath(); if (file) shell.showItemInFolder(file); }
};

function createWindow() {
  const saved = { width: 1200, height: 800, ...readJSON('window.json', {}) };
  win = new BrowserWindow({
    title: 'Aether', width: saved.width, height: saved.height, minWidth: 600, minHeight: 400,
    backgroundColor: '#1b1e26',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#1b1e26', symbolColor: '#e8eaf0', height: TABBAR },
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true }
  });
  win.setMenuBarVisibility(false); // keyboard shortcuts keep working
  if (saved.maximized) win.maximize();
  const ui = win.webContents;
  watchKeys(ui);
  ui.on('preload-error', (e, file, err) => console.error('Preload failed:', file, err));
  ui.on('console-message', details => { if (details.level === 'error') console.error('Toolbar:', details.message); });
  ui.on('did-finish-load', () => { dropHeight = 0; actions.ready(); });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.on('resize', layout);
  win.on('close', () => {
    const { width, height } = win.getNormalBounds();
    writeJSON('window.json', { width, height, maximized: win.isMaximized() });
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
    const id = nextDownload++;
    downloads.set(id, item);
    item.setSaveDialogOptions({ defaultPath: path.join(app.getPath('downloads'), item.getFilename()) });
    const report = state => send('download', {
      id, state, name: path.basename(item.getSavePath() || item.getFilename()),
      received: item.getReceivedBytes(), total: item.getTotalBytes()
    });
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
  settings = readJSON('settings.json', settings);
  session.defaultSession.setPermissionRequestHandler((wc, permission, done) => done(permission === 'fullscreen'));
  ipcMain.on('action', (e, name, arg) => {
    if (win && e.sender === win.webContents && Object.hasOwn(actions, name)) actions[name](arg);
  });
  setupDownloads();
  setupMenu();
  createWindow();
  app.on('activate', () => { if (!win) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });