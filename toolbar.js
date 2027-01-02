const { app, ipcMain, Menu, WebContentsView } = require('electron');
const fs = require('fs');
const path = require('path');

const WIDTH = 290;
const preload = path.join(app.getPath('temp'), 'aether-menu-preload.js');
fs.writeFileSync(preload, `const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('menuBridge', {
  run: id => ipcRenderer.send('overflow', id),
  on: callback => ipcRenderer.on('overflow-items', (e, items) => callback(items))
});`);

const PAGE = 'data:text/html;charset=utf-8,' + encodeURIComponent(`<meta charset="utf-8"><style>
body{box-sizing:border-box;margin:0;height:100vh;overflow:auto;padding:6px;border-radius:14px;border:1px solid #ffffff24;background:rgba(15,19,30,.97);color:#e6e9f5;font:13px system-ui;user-select:none;color-scheme:dark}
button{display:flex;align-items:center;gap:10px;width:100%;height:32px;padding:0 10px;border:0;border-radius:8px;background:none;color:inherit;font:inherit;cursor:pointer;text-align:left}
button:hover,button:focus-visible{background:#ffffff14;outline:0}button:disabled{opacity:.4;cursor:default}
i{width:6px;height:6px;border-radius:50%;flex-shrink:0}i.on{background:#818cf8}
span{flex:1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}small{color:#8f97b0}
hr{border:0;border-top:1px solid #ffffff17;margin:5px 4px}
</style><main></main><script>
menuBridge.on(items => document.querySelector('main').replaceChildren(...items.map(item => {
  if (!item) return document.createElement('hr');
  const b = document.createElement('button');
  b.disabled = Boolean(item.disabled);
  b.onclick = () => menuBridge.run(item.id);
  const dot = document.createElement('i');
  dot.className = item.on ? 'on' : '';
  b.append(dot);
  for (const [tag, text] of [['span', item.label], ['small', item.keys || '']]) {
    b.append(Object.assign(document.createElement(tag), { textContent: text }));
  }
  return b;
})));
onkeydown = e => { if (e.key === 'Escape') menuBridge.run('close'); };
</script>`);

const CSS = `
#form #reader, #form #snap, nav #focus, nav #route,
nav button[title^="Metrics ("], nav button[title^="Space Scratchpad"] { display: none !important; }
#form input#address { padding-right: 96px !important; }
#form button#zoom { right: 40px !important; }
#menu { position: relative; }
#menu.has-active::after { content: ""; position: absolute; top: 3px; right: 3px; width: 6px; height: 6px;
  border-radius: 50%; background: var(--space-accent, #818cf8); }
.tab.active { box-shadow: inset 0 2px 0 var(--space-accent, #a78bfa); }
body.vertical .tab.active, body.vertical .tab.pinned.active { box-shadow: inset 2px 0 0 var(--space-accent, #a78bfa); }`;

// Runs in the toolbar: follows the Space color and marks the menu button
const SCRIPT = `{
  const paint = () => {
    const color = document.querySelector('#space i')?.style.background;
    if (color) document.documentElement.style.setProperty('--space-accent', color);
    const focus = document.getElementById('focus')?.textContent || '⏱';
    const route = document.getElementById('route')?.textContent;
    document.getElementById('menu').classList.toggle('has-active',
      Boolean(window.aetherViewsOn) || focus !== '⏱' || route === 'PROXY' || route === 'PAC');
  };
  window.aetherPaint = paint;
  const watch = new MutationObserver(paint);
  for (const id of ['tabbar', 'menu']) {
    const node = document.getElementById(id);
    watch.observe(id === 'menu' ? node.parentElement : node, { childList: true, subtree: true, characterData: true });
  }
  paint();
}`;

module.exports = ({ windows, actions }) => {
  function mark(ctx) {
    clearTimeout(ctx.markTimer);
    ctx.markTimer = setTimeout(() => {
      if (ctx.closed) return;
      const on = Boolean(ctx.reader || ctx.hud || ctx.padView);
      ctx.win.webContents.executeJavaScript(`window.aetherViewsOn = ${on}; window.aetherPaint?.();`).catch(() => {});
    }, 100);
  }

  function close(ctx) {
    const menu = ctx.overflow;
    if (!menu) return;
    ctx.overflow = null;
    if (!ctx.closed) ctx.win.contentView.removeChildView(menu.view);
    menu.view.webContents.close();
  }

  function savedPage(url) {
    try {
      const list = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'snapshots.json'), 'utf8'));
      return list.some(s => s.url === url);
    } catch { return false; }
  }

  async function buildItems(ctx) {
    // The timer and proxy labels are already kept up to date on their hidden buttons
    const status = await ctx.win.webContents.executeJavaScript(`({
      focus: document.getElementById('focus')?.textContent || '⏱',
      route: document.getElementById('route')?.textContent || 'SYS'
    })`);
    const url = ctx.tabs.find(t => t.id === ctx.activeId)?.view?.webContents.getURL() || '';
    const item = (id, label, keys, run, extra) => ({ id, label, keys, run, ...extra });
    const library = (section, label, keys) => item(section, label, keys, () => actions.library(ctx, section));
    return [
      item('reader', 'Reader Mode', 'Alt+R', () => actions.reader(ctx), { on: Boolean(ctx.reader) }),
      item('snapshot', 'Save Snapshot', 'Ctrl+Shift+S', () => actions.snapshot(ctx),
        { on: !ctx.incognito && savedPage(url), disabled: ctx.incognito }),
      item('focus', 'Focus Timer' + (status.focus === '⏱' ? '' : '  ' + status.focus), '',
        () => actions.focusMenu(ctx), { on: status.focus !== '⏱' }),
      item('hud', 'Metrics HUD', 'Ctrl+Shift+M', () => actions.hud(ctx), { on: Boolean(ctx.hud) }),
      item('proxy', 'Network: ' + status.route, '', () => actions.proxyMenu(ctx),
        { on: status.route === 'PROXY' || status.route === 'PAC' }),
      item('pad', 'Space Scratchpad', 'Alt+N', () => actions.scratchpad(ctx), { on: Boolean(ctx.padView) }),
      null,
      item('incognito', 'New Incognito Window', 'Ctrl+Shift+N', () => Menu.getApplicationMenu().items
        .flatMap(i => i.submenu?.items || []).find(i => i.label === 'New Incognito Window')?.click()),
      library('history', 'History', 'Ctrl+H'),
      library('downloads', 'Downloads', 'Ctrl+J'),
      library('bookmarks', 'Bookmarks', 'Ctrl+Shift+O'),
      library('settings', 'Settings', 'Ctrl+,')
    ];
  }

  actions.appMenu = async ctx => {
    if (ctx.overflow) return close(ctx);
    // Clicking ⋮ while open first blurs the panel, so don't reopen it right away
    if (Date.now() - (ctx.overflowClosed || 0) < 250) return;
    const view = new WebContentsView({
      webPreferences: { preload, session: ctx.session, sandbox: true, contextIsolation: true }
    });
    view.setBackgroundColor('#00000000');
    view.fixed = true; // not shifted by vertical tabs
    const menu = { view, items: [] };
    ctx.overflow = menu;
    const { width, height } = ctx.win.getContentBounds();
    view.setBounds({ x: width - WIDTH - 8, y: 88, width: WIDTH, height: Math.min(404, height - 96) });
    ctx.win.contentView.addChildView(view);
    const wc = view.webContents;
    wc.on('blur', () => setImmediate(() => {
      if (ctx.overflow !== menu) return;
      ctx.overflowClosed = Date.now();
      close(ctx);
    }));
    try {
      await wc.loadURL(PAGE);
      menu.items = await buildItems(ctx);
      if (ctx.overflow !== menu) return;
      wc.send('overflow-items', menu.items.map(i => i && {
        id: i.id, label: i.label, keys: i.keys, on: i.on, disabled: i.disabled
      }));
      wc.focus();
    } catch (err) {
      console.error('Menu:', err.message);
      close(ctx);
    }
  };

  ipcMain.on('overflow', (e, id) => {
    const ctx = [...windows].find(c => c.overflow?.view.webContents === e.sender);
    if (!ctx) return;
    const item = ctx.overflow.items.find(i => i?.id === id && !i.disabled);
    close(ctx);
    item?.run();
  });

  // Reader, HUD and Scratchpad all open and close by adding or removing a view
  app.on('browser-window-created', (e, win) => {
    for (const name of ['addChildView', 'removeChildView']) {
      const original = win.contentView[name].bind(win.contentView);
      win.contentView[name] = (...args) => {
        original(...args);
        const ctx = [...windows].find(c => c.win === win);
        if (ctx) mark(ctx);
      };
    }
  });

  app.on('web-contents-created', (e, wc) => wc.on('did-finish-load', () => {
    const ctx = [...windows].find(c => c.win.webContents === wc);
    if (!ctx) return;
    wc.insertCSS(CSS);
    wc.executeJavaScript(SCRIPT).then(() => mark(ctx)).catch(err => console.error(err.message));
    if (ctx.overflowHooked) return;
    ctx.overflowHooked = true;
    ctx.win.on('resize', () => close(ctx));
    ctx.win.on('closed', () => { clearTimeout(ctx.markTimer); close(ctx); });
  }));
};