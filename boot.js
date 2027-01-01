const { app, BrowserWindow, ipcMain, session, webContents } = require('electron');
const fs = require('fs');
const path = require('path');

const userFile = name => path.join(app.getPath('userData'), name);

// Speed flag, switched off automatically after a GPU crash or with AETHER_NO_FLAGS=1
if (!process.env.AETHER_NO_FLAGS && !fs.existsSync(userFile('no-speed-flags'))) {
  app.commandLine.appendSwitch('enable-smooth-scrolling');
}
app.on('child-process-gone', (e, details) => {
  if (details.type !== 'GPU' || details.reason === 'clean-exit') return;
  try { fs.writeFileSync(userFile('no-speed-flags'), ''); } catch (err) { console.error(err); }
});

// Warm up bookmarks when the pointer rests on them in the toolbar
app.on('web-contents-created', (e, wc) => wc.on('dom-ready', () => {
  if (!wc.getURL().startsWith('file:') || !wc.getURL().endsWith('/index.html')) return;
  wc.executeJavaScript(`document.getElementById('bookmarks')
    .addEventListener('mouseover', e => window.browser.send('warm', e.target.title))`).catch(() => {});
}));

require('./main');

const ENGINES = {
  duckduckgo: 'https://duckduckgo.com/',
  brave: 'https://search.brave.com/',
  google: 'https://www.google.com/'
};
const ROUTES = ['settings', 'history', 'downloads', 'bookmarks', 'sessions']
  .map(name => ({ url: 'aether://' + name, title: name[0].toUpperCase() + name.slice(1) }));

const cache = new Map();
function read(name, fallback) {
  try {
    const file = userFile(name);
    const time = fs.statSync(file).mtimeMs;
    if (cache.get(name)?.time !== time) cache.set(name, { time, data: JSON.parse(fs.readFileSync(file, 'utf8')) });
    return cache.get(name).data;
  } catch { return fallback; }
}
const searchHome = () => ENGINES[read('settings.json', {}).engine] || ENGINES.duckduckgo;

// Each origin is warmed at most once every 30 seconds per session
const warmed = new WeakMap();
function warm(ses, url, dnsOnly = false) {
  if (!/^https?:\/\//i.test(url)) return;
  try {
    const { origin, hostname } = new URL(url);
    const seen = warmed.get(ses) || new Map();
    warmed.set(ses, seen);
    if (Date.now() - (seen.get(origin) || 0) < 30000) return;
    seen.set(origin, Date.now());
    if (dnsOnly) ses.resolveHost(hostname).catch(() => {});
    else ses.preconnect({ url: origin, numSockets: 1 });
  } catch { /* not a valid address */ }
}

// Bookmarks and visited pages, one entry per URL
function pages(isPrivate) {
  const map = new Map();
  if (!isPrivate) {
    for (const h of read('history.json', [])) {
      const page = map.get(h.url) || { url: h.url, title: h.title || h.url, visits: 0, time: h.time };
      page.visits++;
      map.set(h.url, page);
    }
  }
  for (const b of read('bookmarks.json', [])) {
    map.set(b.url, { time: 0, visits: 0, ...map.get(b.url), url: b.url, title: b.title, saved: true });
  }
  return [...map.values()];
}

function rank(query, isPrivate) {
  return [...ROUTES, ...pages(isPrivate)].map(page => {
    const url = page.url.toLowerCase(), title = String(page.title).toLowerCase();
    const short = url.replace(/^https?:\/\/(www\.)?/, '');
    const match = short.startsWith(query) || url.startsWith(query) ? 100
      : title.startsWith(query) || title.includes(' ' + query) ? 60
      : (url + ' ' + title).includes(query) ? 20 : 0;
    const recent = page.time && Date.now() - page.time < 7 * 86400000 ? 10 : 0;
    const score = match && match + (page.saved ? 30 : 0) + Math.log2(1 + (page.visits || 0)) * 10 + recent;
    return { url: page.url, title: page.title, score };
  }).filter(p => p.score).sort((a, b) => b.score - a.score).slice(0, 5);
}

const timers = new Map();
app.whenReady().then(() => {
  warm(session.defaultSession, searchHome());
  pages(false).sort((a, b) => (b.saved ? 5 : 0) + b.visits - (a.saved ? 5 : 0) - a.visits)
    .slice(0, 6).forEach(p => warm(session.defaultSession, p.url, true));

  // Runs after main.js's listener, so these ranked suggestions replace its basic ones
  ipcMain.on('action', (e, name, arg) => {
    if (name !== 'suggest' && name !== 'warm') return;
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return;
    const privateView = win.contentView.children
      .find(v => v.webContents && v.webContents.session !== session.defaultSession);
    const ses = privateView ? privateView.webContents.session : session.defaultSession;
    if (name === 'warm') return warm(ses, String(arg));

    const query = String(arg).trim().toLowerCase();
    const items = query ? rank(query, Boolean(privateView)) : [];
    e.sender.send('suggestions', { text: arg, items });
    clearTimeout(timers.get(e.sender.id));
    timers.set(e.sender.id, setTimeout(() => {
      if (!query) return;
      warm(ses, searchHome());
      if (items[0]) warm(ses, items[0].url);
    }, 250));
  });

  // Hover warm-up from new tab and library pages, using that tab's own session
  ipcMain.on('warm', (e, url) => {
    if (e.senderFrame?.url.startsWith('file:')) warm(e.sender.session, String(url));
  });

  ipcMain.handle('perf', async (e, flush) => {
    if (!e.senderFrame?.url.startsWith('file:') || !e.senderFrame.url.includes('/library.html')) return null;
    if (flush) await e.sender.session.clearCache();
    const kb = app.getAppMetrics().reduce((sum, p) => sum + p.memory.workingSetSize, 0);
    return { mb: Math.round(kb / 1024), processes: webContents.getAllWebContents().length };
  });
});