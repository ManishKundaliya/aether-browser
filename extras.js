const { app, ipcMain, Menu, WebContentsView } = require('electron');
const fs = require('fs');
const path = require('path');

const HEADER = 36, GAP = 4;
const preload = path.join(app.getPath('temp'), 'aether-extras-preload.js');
fs.writeFileSync(preload, `const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('finder', {
  send: (type, text) => ipcRenderer.send('find', type, text),
  on: callback => ipcRenderer.on('result', (e, result) => callback(result))
});
contextBridge.exposeInMainWorld('pane', {
  send: (type, index) => ipcRenderer.send('pane', type, index),
  on: callback => ipcRenderer.on('panes', (e, data) => callback(data))
});`);

const dataPage = html => 'data:text/html;charset=utf-8,' + encodeURIComponent(html);

const FIND_PAGE = dataPage(`<meta charset="utf-8"><style>
body{box-sizing:border-box;margin:0;display:flex;gap:4px;align-items:center;height:48px;padding:0 10px;border-radius:24px;background:rgba(15,19,30,.96);border:1px solid rgba(255,255,255,.14);backdrop-filter:blur(12px);z-index:9999;color:#e6e9f5;font:13px system-ui;overflow:hidden}
input{flex:1;min-width:0;background:none;border:0;outline:0;color:inherit;font:inherit}
span{color:#a5b0e8;white-space:nowrap}
button{background:none;border:0;color:inherit;cursor:pointer;border-radius:8px;width:28px;height:28px}button:hover{background:#ffffff18}
</style><input placeholder="Find in page" autofocus><span></span><button title="Previous">↑</button><button title="Next">↓</button><button title="Close">×</button>
<script>
const input = document.querySelector('input'), count = document.querySelector('span');
const [up, down, close] = document.querySelectorAll('button');
input.oninput = () => finder.send('new', input.value);
up.onclick = () => finder.send('prev', input.value);
down.onclick = () => finder.send('next', input.value);
close.onclick = () => finder.send('close');
onkeydown = e => {
  if (e.key === 'Escape') finder.send('close');
  if (e.key === 'Enter') { e.preventDefault(); finder.send(e.shiftKey ? 'prev' : 'next', input.value); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') input.select();
};
finder.on(r => count.textContent = r ? r.activeMatchOrdinal + ' / ' + r.matches : '');
</script>`);

const PANE_PAGE = dataPage(`<meta charset="utf-8"><style>
body{margin:0;display:flex;gap:4px;height:36px;background:#0b0e17;color:#e6e9f5;font:12px system-ui;overflow:hidden;user-select:none}
div{flex:1;min-width:0;display:flex;align-items:center;gap:4px;margin:3px;padding:0 6px;border:1px solid #ffffff17;border-radius:99px;background:#ffffff0a}
div.on{border-color:#818cf8;background:#818cf822}
button{background:none;border:0;color:inherit;font:inherit;cursor:pointer;height:24px;border-radius:99px;padding:0 8px}
button:hover{background:#ffffff18}
.pick{flex:1;min-width:0;display:flex;align-items:center;gap:8px;text-align:left}
.pick span{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
img{width:14px;height:14px}
</style><script>
pane.on(panes => {
  document.body.replaceChildren(...panes.map((data, i) => {
    const box = document.createElement('div');
    box.className = data.active ? 'on' : '';
    const button = (label, type) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.title = type;
      b.onclick = () => pane.send(type, i);
      return b;
    };
    const pick = button('', 'pick');
    pick.className = 'pick';
    if (data.favicon) {
      const icon = new Image();
      icon.src = data.favicon;
      icon.onerror = () => icon.remove();
      pick.append(icon);
    }
    const title = document.createElement('span');
    title.textContent = data.title + ' ▾';
    pick.append(title);
    box.append(pick, button('⇄', 'swap'), button('×', 'close'));
    return box;
  }));
});
</script>`);

const LOCAL_CSS = `::-webkit-scrollbar { width: 10px; height: 10px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: #343949; border-radius: 10px; }
  ::-webkit-scrollbar-thumb:hover { background: #4b5268; }`;
const UI_CSS = `.tab, nav button, #tabbar button { transition: background .18s, color .18s, opacity .18s, transform .12s; }
  nav button:active:not(:disabled) { transform: scale(.92); }
  .tab.pinned { order: -1; width: 44px; flex-shrink: 0; justify-content: center; padding: 0; }
  .tab.pinned span { flex: none; }
  .tab.pinned button { display: none; }
  #address { padding-right: 104px; }
  #zoom { position: absolute; right: 40px; top: 6px; height: 22px; font-size: 11px; background: var(--hover); }`;

module.exports = ({ windows, actions, createTab, closeTab, hibernate, canSleep, select, contents }) => {
  const byUI = wc => [...windows].find(c => c.win.webContents === wc);
  const byTab = wc => [...windows].find(c => c.tabs.some(t => t.view?.webContents === wc));
  const tabOf = (ctx, id) => ctx.tabs.find(t => t.id === id);
  const urlOf = tab => tab.view?.webContents.getURL() || tab.url;
  const titleOf = tab => tab.view?.webContents.getTitle() || tab.title;
  const host = tab => { try { return new URL(urlOf(tab)).hostname; } catch { return ''; } };
  const keep = ctx => ctx.tabs.forEach(t => { t.keep = Boolean(t.awake || t.pinned || ctx.pair?.includes(t.id)); });

  function closeFind(ctx) {
    if (!ctx.find) return;
    const { view, target } = ctx.find;
    ctx.find = null;
    if (!target.isDestroyed()) target.stopFindInPage('clearSelection');
    if (!ctx.closed) ctx.win.contentView.removeChildView(view);
    view.webContents.close();
  }

  function openFind(ctx) {
    if (ctx.find) return ctx.find.view.webContents.focus();
    // In Split View, prefer whichever pane has keyboard focus
    const tab = ctx.tabs.find(t => ctx.pair?.includes(t.id) && t.view?.webContents.isFocused())
      || tabOf(ctx, ctx.activeId);
    if (!tab?.view || tab.error) return;
    const view = new WebContentsView({ webPreferences: { preload, sandbox: true, contextIsolation: true } });
    view.setBackgroundColor('#00000000');
    const b = tab.view.getBounds();
    const width = Math.min(340, b.width - 16);
    view.setBounds({ x: b.x + b.width - width - 12, y: b.y + 8, width, height: 48 });
    ctx.win.contentView.addChildView(view);
    ctx.find = { view, target: tab.view.webContents, tab: ctx.activeId, text: '' };
    view.webContents.loadURL(FIND_PAGE);
    view.webContents.once('did-finish-load', () => view.webContents.focus());
  }

  ipcMain.on('find', (e, type, text) => {
    const ctx = [...windows].find(c => c.find?.view.webContents === e.sender);
    if (!ctx) return;
    const { target } = ctx.find;
    if (type === 'close') { closeFind(ctx); return target.focus(); }
    if (typeof text !== 'string' || !text) {
      ctx.find.text = '';
      target.stopFindInPage('clearSelection');
      return e.sender.send('result', null);
    }
    // In Electron, findNext: true starts a new search and false steps through it
    const fresh = text !== ctx.find.text;
    ctx.find.text = text;
    target.findInPage(text, { findNext: fresh, forward: type !== 'prev' });
  });

  const levelOf = wc => wc?.getZoomLevel() || 0;
  function showZoom(ctx) {
    const percent = Math.round(Math.pow(1.2, levelOf(contents(ctx))) * 100);
    ctx.win.webContents.executeJavaScript(`{
      const z = document.getElementById('zoom');
      z.textContent = '${percent}%'; z.hidden = ${percent === 100};
    }`).catch(() => {});
  }
  // direction: 1 zooms in, -1 zooms out, 0 resets
  function zoom(ctx, direction, wc = contents(ctx)) {
    if (!wc) return;
    wc.setZoomLevel(direction ? Math.min(5, Math.max(-3, levelOf(wc) + direction * 0.5)) : 0);
    showZoom(ctx);
  }

  function removeBar(ctx) {
    const view = ctx.paneBar;
    if (!view) return;
    ctx.paneBar = null;
    if (!ctx.closed) ctx.win.contentView.removeChildView(view);
    view.webContents.close();
  }
  function paneBar(ctx) {
    if (ctx.paneBar) return ctx.paneBar;
    // Uses the window's own session, so Incognito favicons stay private
    const view = new WebContentsView({
      webPreferences: { preload, session: ctx.session, sandbox: true, contextIsolation: true }
    });
    view.setBackgroundColor('#0b0e17');
    ctx.win.contentView.addChildView(view);
    view.webContents.on('did-finish-load', () => view.webContents.send('panes', ctx.paneData));
    view.webContents.loadURL(PANE_PAGE);
    ctx.paneBar = view;
    return view;
  }

  // The sidebar measures a page view, so put it back level with the pane headers
  function levelSidebar(ctx, top) {
    if (ctx.closed) return;
    const sidebar = ctx.win.contentView.children.find(v => v.webContents?.getURL().endsWith('/sidebar.html'));
    if (!sidebar) return;
    const r = sidebar.getBounds();
    sidebar.setBounds({ x: r.x, y: top, width: r.width, height: r.y + r.height - top });
  }

  function layoutSplit(ctx) {
    const current = tabOf(ctx, ctx.activeId);
    if (!ctx.pair?.includes(ctx.activeId) || !current?.view) return ctx.paneBar?.setVisible(false);
    // main.js has just given the active view the full page area
    const b = current.view.getBounds();
    const [fullWidth] = ctx.win.getContentSize();
    const half = Math.floor((fullWidth - GAP) / 2);
    ctx.paneData = ctx.pair.map(id => {
      const tab = tabOf(ctx, id);
      return { title: titleOf(tab), favicon: tab.favicon || '', active: id === ctx.activeId };
    });
    const bar = paneBar(ctx);
    bar.setVisible(true);
    bar.setBounds({ x: 0, y: b.y, width: fullWidth, height: HEADER });
    bar.webContents.send('panes', ctx.paneData);
    ctx.pair.forEach((id, i) => {
      const tab = tabOf(ctx, id);
      tab.view?.setBounds({
        x: i ? half + GAP : 0, y: b.y + HEADER,
        width: i ? fullWidth - half - GAP : half, height: Math.max(0, b.height - HEADER)
      });
      tab.view?.setVisible(!tab.error);
    });
    // First child is what the AI sidebar reads, so keep the active pane there
    if (ctx.win.contentView.children[0] !== current.view) ctx.win.contentView.addChildView(current.view, 0);
    setImmediate(() => levelSidebar(ctx, b.y));
  }

  function arrange(ctx) {
    if (ctx.closed) return;
    if (ctx.find && ctx.find.tab !== ctx.activeId) closeFind(ctx);
    if (ctx.pair && !ctx.pair.every(id => tabOf(ctx, id))) { ctx.pair = null; keep(ctx); }
    if (!ctx.pair) removeBar(ctx);
    layoutSplit(ctx);
    ctx.tabs.forEach(t => t.view?.webContents.setAudioMuted(ctx.muted.has(host(t))));
    const pins = ctx.tabs.map(t => (t.pinned ? (host(t).replace('www.', '')[0] || '•').toUpperCase() : ''));
    ctx.win.webContents.executeJavaScript(`setTimeout(() => {
      [...document.getElementById('tabs').children].forEach((el, i) => {
        const letter = ${JSON.stringify(pins)}[i];
        el.classList.toggle('pinned', Boolean(letter));
        if (letter) el.firstChild.textContent = letter;
      });
      document.getElementById('split').textContent = ${Boolean(ctx.pair)} ? '◫×' : '◫';
    })`).catch(() => {});
    showZoom(ctx);
  }

  function endSplit(ctx) {
    ctx.pair = null;
    keep(ctx);
    actions.ready(ctx); // redraws the window
  }

  // A null id means "open a new tab in that pane". Selecting a tab also wakes it
  function setSplit(ctx, left, right, focusSide = 0) {
    closeFind(ctx);
    ctx.pair = null;
    const ids = [left, right].map(id => {
      if (id === null) { createTab(ctx); return ctx.activeId; }
      select(ctx, id);
      return id;
    });
    select(ctx, ids[focusSide]);
    ctx.pair = ids;
    keep(ctx);
    actions.ready(ctx);
  }
  function swap(ctx) {
    if (!ctx.pair) return;
    closeFind(ctx);
    ctx.pair.reverse();
    actions.ready(ctx);
  }

  function tabChoices(ctx, excludeId, choose) {
    const others = ctx.tabs.filter(t => t.id !== excludeId).map(t => ({
      label: (titleOf(t) || 'Untitled').slice(0, 60).replace(/&/g, '&&') + (t.view ? '' : ' (asleep)'),
      click: () => choose(t.id)
    }));
    return [...others, ...(others.length ? [{ type: 'separator' }] : []), { label: 'New Tab', click: () => choose(null) }];
  }

  // Toolbar button
  actions.split = ctx => {
    if (ctx.pair) return endSplit(ctx);
    const left = ctx.activeId;
    Menu.buildFromTemplate([
      { label: 'Open on the right', enabled: false },
      ...tabChoices(ctx, left, id => setSplit(ctx, left, id))
    ]).popup({ window: ctx.win });
  };

  ipcMain.on('pane', (e, type, index) => {
    const ctx = [...windows].find(c => c.paneBar?.webContents === e.sender);
    if (!ctx?.pair || ![0, 1].includes(index)) return;
    if (type === 'close') return endSplit(ctx);
    if (type === 'swap') return swap(ctx);
    const pair = [...ctx.pair];
    Menu.buildFromTemplate(tabChoices(ctx, pair[index], id => {
      if (id === pair[1 - index]) return swap(ctx);
      const next = [...pair];
      next[index] = id;
      setSplit(ctx, next[0], next[1], index);
    })).popup({ window: ctx.win });
  });

  actions.tabMenu = (ctx, id) => {
    const tab = tabOf(ctx, id);
    if (!tab) return;
    const site = host(tab);
    const redraw = () => { keep(ctx); actions.ready(ctx); };
    Menu.buildFromTemplate([
      { label: 'Reload', click: () => (tab.view ? tab.view.webContents.reload() : select(ctx, id)) },
      { label: 'Duplicate Tab', click: () => createTab(ctx, urlOf(tab)) },
      { label: tab.pinned ? 'Unpin' : 'Pin', click: () => { tab.pinned = !tab.pinned; redraw(); } },
      { label: ctx.muted.has(site) ? 'Unmute Site' : 'Mute Site', enabled: Boolean(site),
        click: () => { if (!ctx.muted.delete(site)) ctx.muted.add(site); redraw(); } },
      { label: 'Keep Awake', type: 'checkbox', checked: Boolean(tab.awake), click: () => { tab.awake = !tab.awake; redraw(); } },
      { label: 'Hibernate Now', enabled: Boolean(tab.view) && id !== ctx.activeId, click: () => {
        if (ctx.pair?.includes(id)) endSplit(ctx);
        tab.keep = false;
        if (canSleep(ctx, tab)) hibernate(ctx, tab).then(redraw);
      } },
      { type: 'separator' },
      { label: 'Open in Split View', submenu: tabChoices(ctx, id, other => setSplit(ctx, id, other)) },
      ...(ctx.pair ? [
        { label: 'Swap Panes', click: () => swap(ctx) },
        { label: 'Close Split View', click: () => endSplit(ctx) }
      ] : []),
      { type: 'separator' },
      { label: 'Close Tab', click: () => closeTab(ctx, id) },
      { label: 'Close Other Tabs', click: () => {
        select(ctx, id);
        ctx.tabs.filter(t => t.id !== id && !t.pinned).forEach(t => closeTab(ctx, t.id));
      } }
    ]).popup({ window: ctx.win });
  };

  for (const name of ['drop', 'bar']) {
    const original = actions[name];
    actions[name] = (ctx, value) => { original(ctx, value); arrange(ctx); };
  }

  app.on('web-contents-created', (e, wc) => {
    wc.on('dom-ready', () => { if (wc.getURL().startsWith('file:')) wc.insertCSS(LOCAL_CSS); });

    // Every web view gets these, and they only act when it is the one involved
    wc.on('found-in-page', (event, { activeMatchOrdinal, matches }) => {
      const ctx = [...windows].find(c => c.find?.target === wc);
      if (ctx?.find.text) ctx.find.view.webContents.send('result', { activeMatchOrdinal, matches });
    });
    wc.on('did-navigate', () => {
      const ctx = [...windows].find(c => c.find?.target === wc);
      if (ctx) closeFind(ctx);
    });
    wc.on('zoom-changed', (event, direction) => {
      const ctx = byTab(wc); // Ctrl + mouse wheel
      if (ctx) zoom(ctx, direction === 'in' ? 1 : -1, wc);
    });

    wc.on('did-finish-load', () => {
      const ctx = byUI(wc);
      if (!ctx) return;
      ctx.muted ||= new Set();
      wc.insertCSS(UI_CSS);
      wc.executeJavaScript(`{
        const zoom = document.createElement('button');
        zoom.id = 'zoom'; zoom.type = 'button'; zoom.hidden = true; zoom.title = 'Reset zoom';
        zoom.onclick = () => window.browser.send('zoomReset');
        document.getElementById('form').append(zoom);
        const split = document.createElement('button');
        split.id = 'split'; split.title = 'Split view'; split.textContent = '◫';
        split.onclick = () => window.browser.send('split');
        document.getElementById('menu').before(split);
      }`).catch(err => console.error(err.message));
      if (ctx.hooked) return;
      ctx.hooked = true;
      const send = wc.send.bind(wc);
      wc.send = (channel, ...args) => { send(channel, ...args); if (channel === 'state') arrange(ctx); };
      ctx.win.on('resize', () => setImmediate(() => { closeFind(ctx); arrange(ctx); }));
      ctx.win.on('closed', () => { closeFind(ctx); removeBar(ctx); });
    });

    // Clicking the other pane makes it the active tab
    wc.on('focus', () => {
      for (const ctx of windows) {
        const tab = ctx.tabs.find(t => t.view?.webContents === wc);
        if (tab && tab.id !== ctx.activeId && ctx.pair?.includes(tab.id)) setImmediate(() => select(ctx, tab.id));
      }
    });

    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const ctx = byUI(wc) || byTab(wc);
      if (!ctx) return;
      let run;
      if (input.key === 'Escape' && ctx.find) run = () => closeFind(ctx);
      else if ((input.control || input.meta) && !input.alt) {
        run = { f: () => openFind(ctx), '=': () => zoom(ctx, 1), '+': () => zoom(ctx, 1),
          '-': () => zoom(ctx, -1), 0: () => zoom(ctx, 0) }[input.key.toLowerCase()];
      }
      if (!run) return;
      event.preventDefault();
      setImmediate(run);
    });
  });
  actions.zoomReset = ctx => zoom(ctx, 0);
};