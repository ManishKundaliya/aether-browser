const { app, ipcMain, WebContentsView } = require('electron');
const fs = require('fs');
const path = require('path');

const WIDTH = 260, HEIGHT = 178;
const preload = path.join(app.getPath('temp'), 'aether-hud-preload.js');
fs.writeFileSync(preload, `const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('hudBridge', {
  close: () => ipcRenderer.send('hud-close'),
  on: callback => ipcRenderer.on('hud-data', (e, rows) => callback(rows))
});`);

const PAGE = 'data:text/html;charset=utf-8,' + encodeURIComponent(`<meta charset="utf-8"><style>
body{box-sizing:border-box;margin:0;height:100vh;padding:10px 14px;border-radius:16px;border:1px solid #ffffff24;background:rgba(15,19,30,.86);color:#e6e9f5;font:12px/1.9 system-ui;overflow:hidden;user-select:none}
header{display:flex;justify-content:space-between;align-items:center;color:#a5b0e8;font-weight:600}
button{background:none;border:0;color:inherit;font:16px system-ui;cursor:pointer}
p{display:flex;justify-content:space-between;margin:0;white-space:nowrap;font-variant-numeric:tabular-nums}
span:first-child:not(:only-child){color:#8f97b0}
</style><header>Metrics<button title="Close">×</button></header><main></main><script>
document.querySelector('button').onclick = () => hudBridge.close();
hudBridge.on(rows => document.querySelector('main').replaceChildren(...rows.map(row => {
  const p = document.createElement('p');
  p.append(...row.map(text => Object.assign(document.createElement('span'), { textContent: text })));
  return p;
})));
</script>`);

module.exports = ({ windows, actions }) => {
  const pages = new Map(); // webContents id -> counters for its current page
  let sessionBlocked = 0;
  const statsFor = id => {
    if (!pages.has(id)) pages.set(id, { blocked: 0, start: 0, dom: null, load: null });
    return pages.get(id);
  };

  app.on('aether-blocked', id => {
    sessionBlocked++;
    if (id) statsFor(id).blocked++;
  });

  const activeTab = ctx => ctx.tabs.find(t => t.id === ctx.activeId);
  const megabytes = kb => Math.round(kb / 1024) + ' MB';

  function position(ctx) {
    const view = ctx.hud?.view;
    if (!view || ctx.closed) return;
    const tab = activeTab(ctx);
    const b = !tab?.error && tab?.view?.getBounds();
    if (!b || b.width < WIDTH + 24 || b.height < HEIGHT + 24) return view.setVisible(false);
    view.setBounds({ x: b.x + b.width - WIDTH - 12, y: b.y + b.height - HEIGHT - 12, width: WIDTH, height: HEIGHT });
    const children = ctx.win.contentView.children;
    if (children[children.length - 1] !== view) ctx.win.contentView.addChildView(view);
    view.setVisible(true);
  }

  function refresh(ctx) {
    position(ctx);
    if (!ctx.hud || ctx.closed) return;
    const wc = activeTab(ctx)?.view?.webContents;
    const metrics = app.getAppMetrics();
    const own = wc && metrics.find(m => m.pid === wc.getOSProcessId());
    const total = metrics.reduce((sum, m) => sum + m.memory.workingSetSize, 0);
    const tabs = [...windows].flatMap(c => c.tabs);
    const asleep = tabs.filter(t => !t.view).length;
    const stats = wc ? statsFor(wc.id) : null;
    const time = value => (value != null ? value + ' ms' : stats?.start ? '…' : 'n/a');
    ctx.hud.view.webContents.send('hud-data', [
      ['Tab RAM', own ? megabytes(own.memory.workingSetSize) : 'n/a'],
      ['Aether RAM', megabytes(total)],
      ['Tabs', `${tabs.length - asleep} active, ${asleep} asleep`],
      ['Blocked on page', String(stats?.blocked ?? 0)],
      ['Blocked this session', String(sessionBlocked)],
      [`DOM: ${time(stats?.dom)} · Load: ${time(stats?.load)}`]
    ]);
  }

  function close(ctx) {
    if (!ctx.hud) return;
    const { view, timer } = ctx.hud;
    ctx.hud = null;
    clearInterval(timer);
    if (!ctx.closed) ctx.win.contentView.removeChildView(view);
    view.webContents.close();
  }

  function open(ctx) {
    const view = new WebContentsView({ webPreferences: { preload, sandbox: true, contextIsolation: true } });
    view.setBackgroundColor('#00000000');
    view.setVisible(false);
    ctx.win.contentView.addChildView(view);
    ctx.hud = { view, timer: setInterval(() => refresh(ctx), 1500) };
    view.webContents.once('did-finish-load', () => refresh(ctx));
    view.webContents.loadURL(PAGE);
  }

  actions.hud = ctx => (ctx.hud ? close(ctx) : open(ctx));

  ipcMain.on('hud-close', e => {
    const ctx = [...windows].find(c => c.hud?.view.webContents === e.sender);
    if (ctx) close(ctx);
  });

  app.on('web-contents-created', (e, wc) => {
    const id = wc.id;
    // Timing starts when the main page begins navigating
    wc.on('did-start-navigation', d => {
      if (d.isMainFrame && !d.isSameDocument) {
        Object.assign(statsFor(id), { blocked: 0, start: Date.now(), dom: null, load: null });
      }
    });
    wc.on('dom-ready', () => {
      const stats = statsFor(id);
      if (stats.start) stats.dom = Date.now() - stats.start;
    });
    wc.on('did-finish-load', () => {
      const stats = statsFor(id);
      if (stats.start) stats.load = Date.now() - stats.start;
      stats.start = 0;
    });
    wc.on('did-fail-load', (event, code, message, url, isMainFrame) => {
      if (isMainFrame && code !== -3) statsFor(id).start = 0;
    });
    wc.on('destroyed', () => pages.delete(id));

    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !(input.control || input.meta) || !input.shift || input.key.toLowerCase() !== 'm') return;
      const ctx = [...windows].find(c => c.win.webContents === wc || c.hud?.view.webContents === wc
        || c.tabs.some(t => t.view?.webContents === wc));
      if (!ctx) return;
      event.preventDefault();
      setImmediate(() => actions.hud(ctx));
    });

    wc.on('did-finish-load', () => {
      const ctx = [...windows].find(c => c.win.webContents === wc);
      if (!ctx) return;
      wc.executeJavaScript(`{
        const b = document.createElement('button');
        b.title = 'Metrics (Ctrl+Shift+M)';
        b.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h4l3-8 4 16 3-8h4"/></svg>';
        b.onclick = () => window.browser.send('hud');
        document.getElementById('menu').before(b);
      }`).catch(err => console.error(err.message));
      if (ctx.hudHooked) return;
      ctx.hudHooked = true;
      const send = wc.send.bind(wc);
      wc.send = (channel, ...args) => {
        if (channel === 'state') ctx.hud?.view.setVisible(false);
        send(channel, ...args);
        if (channel === 'state') setImmediate(() => position(ctx));
      };
      ctx.win.on('resize', () => setImmediate(() => position(ctx)));
      ctx.win.on('closed', () => close(ctx));
    });
  });
};