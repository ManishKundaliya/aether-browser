const { app, ipcMain, session, Menu, WebContentsView } = require('electron');
const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');

const COLORS = ['#818cf8', '#38bdf8', '#34d399', '#fbbf24', '#fb7185'];
const dataFile = name => path.join(app.getPath('userData'), name);
const readJSON = name => { try { return JSON.parse(fs.readFileSync(dataFile(name), 'utf8')); } catch { return null; } };

const stored = readJSON('spaces.json');
const data = stored || { tabs: [], activeSpace: 'main', hibernateSpaces: false };
if (!data.spaces?.some(s => s.id === 'main')) data.spaces = [{ id: 'main', name: 'Main', color: COLORS[0] }];

const write = () => {
  try { fs.writeFileSync(dataFile('spaces.json'), JSON.stringify(data)); }
  catch (err) { console.error('Could not save spaces.json', err); }
};

const popoverPreload = path.join(app.getPath('temp'), 'aether-spaces-popover.js');
fs.writeFileSync(popoverPreload, `const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('spaceBridge', {
  send: (type, value) => ipcRenderer.send('space', type, value),
  on: callback => ipcRenderer.on('space-data', (e, value) => callback(value))
});`);

const settingsPreload = path.join(app.getPath('temp'), 'aether-spaces-settings.js');
fs.writeFileSync(settingsPreload, `const { ipcRenderer } = require('electron');
if (location.protocol === 'file:' && location.pathname.endsWith('/library.html')) {
  window.addEventListener('DOMContentLoaded', async () => {
    const value = await ipcRenderer.invoke('space-setting');
    if (value === null) return;
    const card = document.createElement('label');
    card.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-top:24px;padding:18px 20px;border-radius:16px;border:1px solid #ffffff12;background:#ffffff08';
    card.textContent = 'Auto-hibernate inactive Spaces';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = value;
    box.onchange = () => ipcRenderer.invoke('space-setting', box.checked);
    card.append(box);
    document.querySelector('main').append(card);
    const show = () => { card.style.display = location.hash === '#settings' ? 'flex' : 'none'; };
    window.addEventListener('hashchange', show);
    show();
  });
}`);

const POPOVER = 'data:text/html;charset=utf-8,' + encodeURIComponent(`<meta charset="utf-8"><style>
body{box-sizing:border-box;margin:0;height:100vh;overflow:auto;padding:8px;border:1px solid #ffffff22;border-radius:14px;background:#121625;color:#e6e9f5;font:13px system-ui;color-scheme:dark}
.row{display:flex;gap:6px;align-items:center;margin-bottom:4px;flex-wrap:wrap}
button,input{font:inherit;color:inherit;background:none;border:1px solid transparent;border-radius:8px;padding:6px 8px;cursor:pointer}
button:hover{background:#ffffff14}
.go{flex:1;display:flex;gap:10px;align-items:center;text-align:left}.on{background:#818cf82e}
i{width:10px;height:10px;border-radius:50%;display:inline-block;flex-shrink:0}
input{flex:0 0 100%;box-sizing:border-box;width:100%;min-width:160px;border-color:#ffffff22;cursor:text}
.dot{padding:5px}.dot.on{border-color:#fff}
</style><div id="list"></div><button id="add">+ New Space</button><script>
let view, editId = null;
const make = (tag, cls, text) => Object.assign(document.createElement(tag), { className: cls || '', textContent: text || '' });
const dot = color => { const i = make('i'); i.style.background = color; return i; };
const press = (cls, text, run) => Object.assign(make('button', cls, text), { onclick: run });
function draw() {
  document.getElementById('list').replaceChildren(...view.spaces.map(s => {
    const row = make('div', 'row');
    if (s.id !== editId) {
      const go = press('go' + (s.id === view.activeId ? ' on' : ''), '', () => spaceBridge.send('switch', s.id));
      go.append(dot(s.color), s.name + ' (' + s.count + ')');
      row.append(go, press('', '✎', () => { editId = s.id; draw(); }));
      return row;
    }
    const input = make('input');
    input.value = s.name;
    input.maxLength = 24;
    let color = s.color;
    const save = () => { editId = null; spaceBridge.send('save', { id: s.id, name: input.value, color }); };
    input.onkeydown = e => { if (e.key === 'Enter') save(); };
    const dots = view.colors.map(c => {
      const b = press('dot' + (c === color ? ' on' : ''), '', () => {
        color = c;
        dots.forEach(x => x.classList.toggle('on', x === b));
      });
      b.append(dot(c));
      return b;
    });
    row.append(input, ...dots, press('', 'Save', save));
    if (s.id !== 'main') {
      const remove = press('', 'Delete', () => {
        if (remove.textContent === 'Delete') remove.textContent = 'Confirm delete';
        else spaceBridge.send('delete', s.id);
      });
      row.append(remove);
    }
    setTimeout(() => input.focus());
    return row;
  }));
}
spaceBridge.on(value => { view = value; if (value.editId) editId = value.editId; draw(); });
document.getElementById('add').onclick = () => spaceBridge.send('new');
onkeydown = e => { if (e.key === 'Escape') spaceBridge.send('close'); };
</script>`);

module.exports = ({ windows, actions, createTab, closeTab, hibernate, select }) => {
  let saveTimer = null;
  let restoredId = 0; // negative ids never clash with the ones main.js creates

  const inSpace = (ctx, id = ctx.spaceId) => ctx.tabs.filter(t => t.spaceId === id);
  const urlOf = tab => tab.view?.webContents.getURL() || tab.url;

  function collect(ctx) {
    data.activeSpace = ctx.spaceId;
    data.tabs = ctx.tabs.filter(t => /^https?:/i.test(urlOf(t))).map(t => ({
      url: urlOf(t), title: t.view?.webContents.getTitle() || t.title, spaceId: t.spaceId,
      pinned: Boolean(t.pinned), last: ctx.last.get(t.spaceId) === t.id
    }));
  }
  function save(ctx) {
    collect(ctx);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(write, 500);
  }

  // Draws the space pill and puts pin letters on the right tabs
  function decorate(ctx) {
    if (ctx.closed || ctx.incognito) return;
    const space = data.spaces.find(s => s.id === ctx.spaceId) || data.spaces[0];
    const letters = inSpace(ctx).map(t => {
      if (!t.pinned) return '';
      try { return new URL(urlOf(t)).hostname.replace('www.', '')[0].toUpperCase(); } catch { return '•'; }
    });
    ctx.win.webContents.executeJavaScript(`setTimeout(() => {
      const pill = document.getElementById('space');
      if (pill) {
        const dot = document.createElement('i');
        dot.style.background = ${JSON.stringify(space.color)};
        pill.replaceChildren(dot, ${JSON.stringify(space.name)});
      }
      [...document.getElementById('tabs').children].forEach((el, i) => {
        const letter = ${JSON.stringify(letters)}[i];
        el.classList.toggle('pinned', Boolean(letter));
        if (letter) el.firstChild.textContent = letter;
      });
    })`).catch(() => {});
  }

  function usePair(ctx, pair) {
    ctx.pair = pair?.every(id => inSpace(ctx).some(t => t.id === id)) ? pair : null;
    ctx.tabs.forEach(t => { t.keep = Boolean(t.awake || t.pinned || ctx.pair?.includes(t.id)); });
  }

  function showSpace(ctx) {
    if (ctx.closed) return;
    ctx.shown = null;
    const here = inSpace(ctx);
    if (!here.length) return createTab(ctx);
    const last = here.find(t => t.id === ctx.last.get(ctx.spaceId)) || here[0];
    const pair = ctx.pair;
    ctx.pair = null;
    pair?.forEach(id => select(ctx, id)); // wakes both panes
    select(ctx, last.id);
    ctx.pair = pair;
    actions.ready(ctx);
  }

  function switchSpace(ctx, id) {
    if (id === ctx.spaceId || !data.spaces.some(s => s.id === id)) return;
    ctx.pairs.set(ctx.spaceId, ctx.pair);
    ctx.spaceId = id;
    usePair(ctx, ctx.pairs.get(id));
    showSpace(ctx);
    if (data.hibernateSpaces) ctx.tabs.filter(t => t.spaceId !== id && !t.pinned).forEach(t => hibernate(ctx, t));
  }

  function moveTab(ctx, tab, spaceId) {
    tab.spaceId = spaceId;
    ctx.tabs.push(...ctx.tabs.splice(ctx.tabs.indexOf(tab), 1));
    if (ctx.pair?.includes(tab.id)) usePair(ctx, null);
    if (ctx.activeId !== tab.id) return actions.ready(ctx);
    const next = inSpace(ctx)[0];
    if (next) select(ctx, next.id);
    else createTab(ctx);
  }

  const ready = actions.ready;
  actions.ready = ctx => {
    if (ctx.incognito || ctx.spacesReady) return ready(ctx);
    ctx.spacesReady = true;
    ctx.spaceId ||= 'main';
    ctx.last ||= new Map();
    ctx.pairs ||= new Map();
    if (ctx.tabs.length || !stored) return ready(ctx);
    const restoreAll = readJSON('settings.json')?.startup === 'restore';
    const lastIds = [];
    for (const saved of data.tabs) {
      // With "New Tab page" startup, Main starts fresh and other Spaces keep their tabs
      if (!restoreAll && saved.spaceId === 'main' && !saved.pinned) continue;
      const tab = {
        id: --restoredId, url: saved.url, title: saved.title, spaceId: saved.spaceId, pinned: saved.pinned,
        view: null, saved: null, error: null, keep: saved.pinned, lastActiveAt: Date.now()
      };
      ctx.tabs.push(tab);
      if (saved.last) { ctx.last.set(tab.spaceId, tab.id); lastIds.push(tab.id); }
    }
    ctx.spaceId = restoreAll ? data.activeSpace : 'main';
    if (restoreAll && inSpace(ctx).length) showSpace(ctx);
    else createTab(ctx);
  };

  function closePopover(ctx) {
    const view = ctx.spaceView;
    if (!view) return;
    ctx.spaceView = null;
    if (!ctx.closed) ctx.win.contentView.removeChildView(view);
    view.webContents.close();
  }
  function sendPopover(ctx, editId) {
    ctx.spaceView?.webContents.send('space-data', {
      activeId: ctx.spaceId, editId, colors: COLORS,
      spaces: data.spaces.map(s => ({ ...s, count: inSpace(ctx, s.id).length }))
    });
  }

  actions.spaces = ctx => {
    if (ctx.incognito) return;
    if (ctx.spaceView) return closePopover(ctx);
    const view = new WebContentsView({ webPreferences: { preload: popoverPreload, sandbox: true, contextIsolation: true } });
    view.setBackgroundColor('#00000000');
    view.setBounds({ x: 8, y: 40, width: 290, height: 340 });
    view.fixed = true;
    ctx.win.contentView.addChildView(view);
    ctx.spaceView = view;
    const wc = view.webContents;
    wc.once('did-finish-load', () => { sendPopover(ctx); wc.focus(); });
    wc.on('blur', () => setImmediate(() => { if (ctx.spaceView === view) closePopover(ctx); }));
    wc.loadURL(POPOVER);
  };

  ipcMain.on('space', (e, type, value) => {
    const ctx = [...windows].find(c => c.spaceView?.webContents === e.sender);
    if (!ctx) return;
    if (type === 'close') return closePopover(ctx);
    if (type === 'switch') { closePopover(ctx); return switchSpace(ctx, value); }
    let editId;
    if (type === 'new') {
      editId = 's' + Date.now();
      data.spaces.push({ id: editId, name: 'New Space', color: COLORS[data.spaces.length % COLORS.length] });
    } else if (type === 'save') {
      const space = data.spaces.find(s => s.id === value?.id);
      if (!space) return;
      space.name = String(value.name).trim().slice(0, 24) || space.name;
      if (COLORS.includes(value.color)) space.color = value.color;
    } else if (type === 'delete' && value !== 'main') {
      const moved = inSpace(ctx, value);
      data.spaces = data.spaces.filter(s => s.id !== value);
      moved.forEach(t => {
        t.spaceId = 'main';
        ctx.tabs.push(...ctx.tabs.splice(ctx.tabs.indexOf(t), 1));
      });
      if (ctx.spaceId === value) {
        ctx.spaceId = 'main';
        usePair(ctx, null);
        showSpace(ctx);
      }
    }
    actions.ready(ctx);
    save(ctx);
    write();
    sendPopover(ctx, editId);
  });

  // Keep the split pickers limited to the current Space while their menus are built
  function scoped(ctx, build) {
    if (ctx.incognito) return build();
    const all = ctx.tabs;
    ctx.tabs = inSpace(ctx);
    try { build(); } finally { ctx.tabs = all; }
  }
  const split = actions.split;
  actions.split = ctx => scoped(ctx, () => split(ctx));

  const tabMenu = actions.tabMenu;
  actions.tabMenu = (ctx, id) => {
    const tab = ctx.tabs.find(t => t.id === id);
    if (ctx.incognito || !tab) return tabMenu(ctx, id);
    const build = Menu.buildFromTemplate;
    Menu.buildFromTemplate = template => {
      const closeOthers = template.find(item => item.label === 'Close Other Tabs');
      if (closeOthers) {
        closeOthers.click = () => {
          select(ctx, id);
          inSpace(ctx).filter(t => t.id !== id && !t.pinned).forEach(t => closeTab(ctx, t.id));
        };
        template.push({ type: 'separator' }, {
          label: 'Move to Space',
          enabled: data.spaces.length > 1,
          submenu: data.spaces.filter(s => s.id !== tab.spaceId).map(s => ({
            label: s.name.replace(/&/g, '&&'), click: () => moveTab(ctx, tab, s.id)
          }))
        });
      }
      return build.call(Menu, template);
    };
    try { scoped(ctx, () => tabMenu(ctx, id)); } finally { Menu.buildFromTemplate = build; }
  };

  // The same limit for the picker in each pane header
  let restoreTabs = null;
  ipcMain.prependListener('pane', (e, type) => {
    const ctx = [...windows].find(c => c.paneBar?.webContents === e.sender);
    if (!ctx || ctx.incognito || type !== 'pick') return;
    const all = ctx.tabs;
    ctx.tabs = inSpace(ctx);
    restoreTabs = () => { ctx.tabs = all; };
  });
  ipcMain.on('pane', () => { restoreTabs?.(); restoreTabs = null; });

  for (const name of ['drop', 'bar']) {
    const original = actions[name];
    actions[name] = (ctx, value) => { original(ctx, value); decorate(ctx); };
  }

  ipcMain.handle('space-setting', (e, value) => {
    let file = '';
    try { file = fileURLToPath(e.senderFrame.url); } catch { return null; }
    if (file !== path.join(__dirname, 'library.html') || e.sender.session !== session.defaultSession) return null;
    if (typeof value === 'boolean') { data.hibernateSpaces = value; write(); }
    return data.hibernateSpaces;
  });
  app.whenReady().then(() => session.defaultSession.registerPreloadScript({ type: 'frame', filePath: settingsPreload }));

  app.on('web-contents-created', (e, wc) => wc.on('did-finish-load', () => {
    const ctx = [...windows].find(c => c.win.webContents === wc);
    if (!ctx || ctx.incognito) return;
    wc.insertCSS(`#space { -webkit-app-region: no-drag; align-self: center; flex-shrink: 0; display: flex; gap: 8px;
      align-items: center; height: 28px; max-width: 150px; padding: 0 12px; border-radius: 99px;
      background: var(--surface); white-space: nowrap; overflow: hidden; }
      #space i { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }`);
    wc.executeJavaScript(`{
      const pill = document.createElement('button');
      pill.id = 'space'; pill.title = 'Spaces';
      pill.onclick = () => window.browser.send('spaces');
      document.getElementById('tabbar').prepend(pill);
    }`).catch(err => console.error(err.message));
    if (ctx.spacesHooked) return decorate(ctx);
    ctx.spacesHooked = true;
    ctx.spaceId ||= 'main';
    ctx.last ||= new Map();
    ctx.pairs ||= new Map();

    const send = wc.send.bind(wc);
    wc.send = (channel, state, ...rest) => {
      if (channel !== 'state' || !ctx.spacesReady) return send(channel, state, ...rest);
      ctx.tabs.forEach(t => { t.spaceId ||= ctx.spaceId; });
      const current = ctx.tabs.find(t => t.id === ctx.activeId);
      if (current && current.spaceId !== ctx.spaceId) {
        // After closing a tab, stay in this Space. Otherwise follow the selected tab
        if (ctx.shown != null && !ctx.tabs.some(t => t.id === ctx.shown)) return setImmediate(() => showSpace(ctx));
        ctx.spaceId = current.spaceId;
        usePair(ctx, null);
      }
      ctx.shown = ctx.activeId;
      ctx.last.set(ctx.spaceId, ctx.activeId);
      const visible = new Set(inSpace(ctx).map(t => t.id));
      send(channel, { ...state, tabs: state.tabs.filter(t => visible.has(t.id)) }, ...rest);
      decorate(ctx);
      save(ctx);
    };
    ctx.win.on('resize', () => setImmediate(() => { closePopover(ctx); decorate(ctx); }));
    ctx.win.on('close', () => { if (ctx.spacesReady) { collect(ctx); clearTimeout(saveTimer); write(); } });
    ctx.win.on('closed', () => closePopover(ctx));
  }));
};