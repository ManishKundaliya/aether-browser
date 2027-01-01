const { app, ipcMain, session, Menu, dialog, WebContentsView } = require('electron');
const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');

const preload = path.join(app.getPath('temp'), 'aether-cover-preload.js');
fs.writeFileSync(preload, `const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('coverBridge', {
  send: type => ipcRenderer.send('cover', type),
  on: callback => ipcRenderer.on('time', (e, text) => callback(text))
});`);

const PAGE = 'data:text/html;charset=utf-8,' + encodeURIComponent(`<meta charset="utf-8"><style>
body{margin:0;height:100vh;display:grid;place-content:center;gap:14px;text-align:center;background:linear-gradient(170deg,#0b0e17,#151233);color:#e6e9f5;font:15px system-ui}
h1{font-weight:300;margin:0}p{margin:0;color:#a5b0e8}
button{font:inherit;color:inherit;background:#ffffff0d;border:1px solid #ffffff24;border-radius:99px;padding:9px 18px;cursor:pointer}
button.subtle{background:none;border:0;color:#6f7794;font-size:12px}
</style><h1>Stay focused</h1><p></p><div><button id="back">Go back</button></div><div><button class="subtle" id="override">Override for this tab</button></div><script>
coverBridge.on(text => document.querySelector('p').textContent = 'Time remaining: ' + text);
for (const id of ['back', 'override']) document.getElementById(id).onclick = () => coverBridge.send(id);
</script>`);

module.exports = ({ windows, actions, getSettings, writeJSON }) => {
  let end = 0, left = 0, ticker = null; // running: ticker set. paused: left > 0 without a ticker
  const pending = new WeakMap(); // webContents -> address that was stopped before loading

  const sites = () => getSettings().focusSites || ['reddit.com', 'youtube.com', 'x.com'];
  const remaining = () => (ticker ? Math.max(0, end - Date.now()) : left);
  const clock = () => {
    const s = Math.ceil(remaining() / 1000);
    return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  };
  const tabFor = wc => [...windows].flatMap(c => c.tabs).find(t => t.view?.webContents === wc);
  const blocked = (url, tab) => {
    if (!ticker || tab?.focusOverride || !/^https?:/i.test(url)) return false;
    const host = new URL(url).hostname;
    return sites().some(site => host === site || host.endsWith('.' + site));
  };

  function uncover(ctx, id) {
    const view = ctx.covers?.get(id);
    if (!view) return;
    ctx.covers.delete(id);
    if (!ctx.closed) ctx.win.contentView.removeChildView(view);
    view.webContents.close();
  }

  function arrange(ctx) {
    if (ctx.closed) return;
    ctx.covers ||= new Map();
    const ids = ctx.pair?.includes(ctx.activeId) ? ctx.pair : [ctx.activeId];
    const wanted = ctx.tabs.filter(t => {
      const wc = t.view?.webContents;
      return wc && ids.includes(t.id) && blocked(pending.get(wc) || wc.getURL(), t);
    });
    for (const id of [...ctx.covers.keys()]) if (!wanted.some(t => t.id === id)) uncover(ctx, id);
    for (const tab of wanted) {
      let view = ctx.covers.get(tab.id);
      if (!view) {
        view = new WebContentsView({ webPreferences: { preload, sandbox: true, contextIsolation: true } });
        view.setBackgroundColor('#0b0e17');
        ctx.win.contentView.addChildView(view);
        ctx.covers.set(tab.id, view);
        const cover = view.webContents;
        cover.once('did-finish-load', () => cover.send('time', clock()));
        cover.loadURL(PAGE);
        const page = tab.view.webContents;
        if (page.getURL()) page.executeJavaScript(`document.querySelectorAll('video, audio').forEach(m => m.pause())`).catch(() => {});
      }
      view.setBounds(tab.view.getBounds());
      tab.view.setVisible(false);
    }
  }

  function showClock() {
    const text = ticker ? '⏱ ' + clock() : left ? '❚❚ ' + clock() : '⏱';
    for (const ctx of windows) {
      ctx.win.webContents.executeJavaScript(`{
        const b = document.getElementById('focus');
        if (b) b.textContent = ${JSON.stringify(text)};
      }`).catch(() => {});
      ctx.covers?.forEach(view => view.webContents.send('time', clock()));
    }
  }

  // Redraws every window after the timer starts, pauses or stops
  function refresh() {
    showClock();
    for (const ctx of windows) {
      actions.ready(ctx);
      arrange(ctx);
      for (const tab of ctx.tabs) {
        const wc = tab.view?.webContents;
        const url = wc && pending.get(wc);
        if (url && !blocked(url, tab)) { pending.delete(wc); wc.loadURL(url).catch(() => {}); }
      }
    }
  }

  function stop() {
    clearInterval(ticker);
    ticker = null;
    left = 0;
    refresh();
  }
  function start(ms) {
    clearInterval(ticker);
    end = Date.now() + ms;
    left = 0;
    ticker = setInterval(() => {
      if (remaining() > 0) return showClock();
      stop();
      dialog.showMessageBox({ message: 'Focus session complete.' });
    }, 1000);
    refresh();
  }
  function pause() {
    left = remaining();
    clearInterval(ticker);
    ticker = null;
    refresh();
  }

  actions.focusMenu = ctx => {
    const custom = getSettings().focusMinutes || 40;
    const presets = [...new Set([25, 50, custom])].map(m => ({ label: `Start ${m} minutes`, click: () => start(m * 60000) }));
    Menu.buildFromTemplate([
      ...(ticker ? [{ label: 'Pause', click: pause }] : left ? [{ label: 'Resume', click: () => start(left) }] : presets),
      ...(ticker || left ? [{ label: 'Stop', click: stop }] : []),
      { type: 'separator' },
      { label: 'Edit blocked sites and custom time', click: () => actions.library(ctx, 'settings') }
    ]).popup({ window: ctx.win });
  };

  ipcMain.on('cover', (e, type) => {
    for (const ctx of windows) {
      const id = [...(ctx.covers || [])].find(([, view]) => view.webContents === e.sender)?.[0];
      const tab = ctx.tabs.find(t => t.id === id);
      const wc = tab?.view?.webContents;
      if (!wc) continue;
      const url = pending.get(wc);
      if (type === 'override') {
        tab.focusOverride = true;
        pending.delete(wc);
        if (url) wc.loadURL(url).catch(() => {});
      } else {
        pending.delete(wc);
        if (blocked(wc.getURL(), tab) || !wc.getURL()) {
          if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
          else wc.loadFile(path.join(__dirname, 'newtab.html'));
        }
      }
      uncover(ctx, id);
      actions.ready(ctx);
    }
  });

  ipcMain.handle('focus-config', (e, changes) => {
    let file = '';
    try { file = fileURLToPath(e.senderFrame.url); } catch { return null; }
    if (file !== path.join(__dirname, 'library.html') || e.sender.session !== session.defaultSession) return null;
    if (changes) {
      getSettings().focusSites = String(changes.sites).split(/[\s,]+/)
        .map(s => s.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0])
        .filter(s => s.includes('.'));
      getSettings().focusMinutes = Math.min(240, Math.max(1, Math.round(Number(changes.minutes)) || 40));
      writeJSON('settings.json', getSettings());
      refresh();
    }
    return { sites: sites(), minutes: getSettings().focusMinutes || 40 };
  });
  app.whenReady().then(() => session.defaultSession.registerPreloadScript({
    type: 'frame', filePath: path.join(__dirname, 'focus-preload.js')
  }));

  app.on('web-contents-created', (e, wc) => {
    // Stops address bar, bookmark and history loads before any request is made
    const load = wc.loadURL.bind(wc);
    wc.loadURL = (url, options) => {
      const tab = tabFor(wc);
      if (!tab || !blocked(url, tab)) return load(url, options);
      pending.set(wc, url);
      return Promise.resolve();
    };
    // Stops link clicks and redirects
    const guard = event => {
      const tab = tabFor(wc);
      if (!event.isMainFrame || !tab || !blocked(event.url, tab)) return;
      event.preventDefault();
      pending.set(wc, event.url);
      const ctx = [...windows].find(c => c.tabs.includes(tab));
      setImmediate(() => arrange(ctx));
    };
    wc.on('will-navigate', guard);
    wc.on('will-redirect', guard);
    wc.on('did-start-navigation', d => { if (d.isMainFrame && !d.isSameDocument) pending.delete(wc); });

    wc.on('did-finish-load', () => {
      const ctx = [...windows].find(c => c.win.webContents === wc);
      if (!ctx) return;
      wc.executeJavaScript(`{
        const b = document.createElement('button');
        b.id = 'focus'; b.title = 'Focus Timer'; b.textContent = '⏱';
        b.style.cssText = 'white-space:nowrap;font-size:13px;font-variant-numeric:tabular-nums';
        b.onclick = () => window.browser.send('focusMenu');
        document.getElementById('menu').before(b);
      }`).then(showClock).catch(err => console.error(err.message));
      if (ctx.focusHooked) return;
      ctx.focusHooked = true;
      const send = wc.send.bind(wc);
      wc.send = (channel, ...args) => { send(channel, ...args); if (channel === 'state') setImmediate(() => arrange(ctx)); };
      ctx.win.on('resize', () => setImmediate(() => arrange(ctx)));
      ctx.win.on('closed', () => [...(ctx.covers?.keys() || [])].forEach(id => uncover(ctx, id)));
    });
  });
};