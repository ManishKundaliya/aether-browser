const { app, ipcMain, session, shell, dialog, BrowserWindow, WebContentsView } = require('electron');
const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');

const HEIGHT = 136;
const CATEGORIES = {
  Docs: '.pdf .doc .docx .xls .xlsx .ppt .pptx .txt .md .csv .odt .epub',
  Images: '.png .jpg .jpeg .gif .webp .svg .bmp .avif .heic',
  Archives: '.zip .rar .7z .tar .gz .bz2 .xz',
  Code: '.js .ts .py .java .c .cpp .h .cs .go .rs .rb .php .html .css .json .xml .yml .yaml .sh .ipynb'
};
const RISKY = /\.(exe|msi|bat|cmd|com|scr|ps1|vbs|js|jse|wsf|hta|lnk|reg|jar|sh|py)$/i;

const categoryOf = name => {
  const ext = path.extname(String(name)).toLowerCase();
  return Object.keys(CATEGORIES).find(key => CATEGORIES[key].split(' ').includes(ext)) || 'Other';
};

const preload = path.join(app.getPath('temp'), 'aether-shelf-preload.js');
fs.writeFileSync(preload, `const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('shelf', {
  send: (type, id) => ipcRenderer.send('shelf', type, id),
  on: callback => ipcRenderer.on('shelf-data', (e, items) => callback(items))
});`);

const settingsPreload = path.join(app.getPath('temp'), 'aether-shelf-settings.js');
fs.writeFileSync(settingsPreload, `const { ipcRenderer } = require('electron');
if (location.protocol === 'file:' && location.pathname.endsWith('/library.html')) {
  window.addEventListener('DOMContentLoaded', async () => {
    let state = await ipcRenderer.invoke('rules');
    if (!state) return;
    const make = (tag, props) => Object.assign(document.createElement(tag), props);
    const button = (textContent, onclick) => make('button', { type: 'button', textContent, onclick });
    const card = make('div', {});
    card.style.cssText = 'display:grid;gap:10px;margin-top:24px;padding:18px 20px;border-radius:16px;border:1px solid #ffffff12;background:#ffffff08';
    const list = make('div', {});
    const type = make('select', {});
    for (const name of ['Docs', 'Images', 'Archives', 'Code', 'Other', 'Custom']) type.add(new Option(name, name));
    const ext = make('input', { placeholder: 'Extensions, e.g. .pdf, .epub', hidden: true });
    const space = make('select', {});
    space.add(new Option('Any Space', ''));
    for (const s of state.spaces) space.add(new Option(s.name, s.id));
    let folder = '';
    const choose = button('Choose folder…', async () => {
      folder = await ipcRenderer.invoke('rules', 'pick') || folder;
      choose.textContent = folder || 'Choose folder…';
    });
    const status = make('small', {});
    type.onchange = () => { ext.hidden = type.value !== 'Custom'; };
    const draw = () => list.replaceChildren(...state.rules.map((r, i) => {
      const row = make('div', {});
      row.style.cssText = 'display:flex;gap:8px;align-items:center;padding:6px 0';
      const where = state.spaces.find(s => s.id === r.spaceId);
      const text = make('span', { textContent: (r.ext || r.category) + (r.spaceId ? ' in ' + (where ? where.name : 'a deleted Space') : '') + ' → ' + r.folder });
      text.style.cssText = 'flex:1;min-width:0;overflow-wrap:anywhere';
      const run = async name => { state = await ipcRenderer.invoke('rules', name, i); draw(); };
      row.append(text, button('↑', () => run('up')), button('Delete', () => run('delete')));
      return row;
    }));
    const add = button('Add rule', async () => {
      const result = await ipcRenderer.invoke('rules', 'add', { category: type.value, ext: ext.value, spaceId: space.value, folder });
      status.textContent = result.error || '';
      state = result;
      draw();
    });
    card.append(make('strong', { textContent: 'Smart Download Rules' }),
      make('small', { textContent: 'The first matching rule wins. Other files go to your Downloads folder.' }),
      list, type, ext, space, choose, add, status);
    document.querySelector('main').append(card);
    draw();
    const show = () => { card.style.display = location.hash === '#settings' ? 'grid' : 'none'; };
    window.addEventListener('hashchange', show);
    show();
  });
}`);

const PAGE = 'data:text/html;charset=utf-8,' + encodeURIComponent(`<meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0}
body{height:100vh;padding:8px 12px;background:rgba(15,19,30,.98);border-top:1px solid #ffffff1f;color:#e6e9f5;font:12px system-ui;overflow:hidden;color-scheme:dark}
header,#list,.tools,.tags{display:flex;gap:6px;align-items:center}
header{margin-bottom:8px}header span{flex:1}
button{font:inherit;color:inherit;background:#ffffff0a;border:1px solid #ffffff17;border-radius:99px;padding:2px 9px;cursor:pointer}
button:hover,button.on{border-color:#818cf8}
#list{overflow-x:auto;align-items:stretch}
.card{flex:0 0 270px;display:grid;gap:4px;padding:8px 10px;border-radius:12px;background:#ffffff08;border:1px solid #ffffff14}
b{font-weight:500;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
small{color:#8f97b0;white-space:nowrap}i{font-style:normal;padding:0 7px;border-radius:99px;background:#818cf830;font-size:10px}
progress{width:100%;height:4px;accent-color:#818cf8}
::-webkit-scrollbar{height:8px}::-webkit-scrollbar-thumb{background:#343949;border-radius:8px}
</style><header></header><div id="list"></div><script>
const header = document.querySelector('header'), list = document.getElementById('list');
const cards = new Map();
let items = [], filter = 'All';
const make = (tag, text) => Object.assign(document.createElement(tag), { textContent: text || '' });
const button = (text, run) => Object.assign(make('button', text), { onclick: run });
const filters = ['All', 'Docs', 'Images', 'Archives', 'Code', 'Other'].map(name =>
  button(name, () => { filter = name; draw(); }));
header.append(...filters, make('span'), button('Clear Completed', () => shelf.send('clear')), button('×', () => shelf.send('close')));
const mb = n => (n / 1048576).toFixed(1) + ' MB';
function create(id) {
  const card = make('div');
  card.className = 'card';
  const parts = { name: make('b'), tags: make('div'), bar: make('progress'), status: make('small'), tools: make('div') };
  parts.tags.className = 'tags';
  parts.tools.className = 'tools';
  parts.buttons = {};
  for (const [type, label] of [['open', 'Open'], ['show', 'Show in Folder'], ['pause', 'Pause'], ['resume', 'Resume'], ['cancel', 'Cancel']]) {
    parts.buttons[type] = button(label, () => shelf.send(type, id));
  }
  parts.tools.append(...Object.values(parts.buttons));
  card.append(parts.name, parts.tags, parts.bar, parts.status, parts.tools);
  const entry = { card, parts };
  cards.set(id, entry);
  return entry;
}
function draw() {
  filters.forEach(b => b.classList.toggle('on', b.textContent === filter));
  const shown = items.filter(d => filter === 'All' || d.category === filter);
  for (const [id, entry] of cards) if (!shown.some(d => d.id === id)) { entry.card.remove(); cards.delete(id); }
  shown.forEach((d, i) => {
    const { card, parts } = cards.get(d.id) || create(d.id);
    if (list.children[i] !== card) list.insertBefore(card, list.children[i] || null);
    const live = d.state === 'progressing';
    parts.name.textContent = parts.name.title = d.name;
    parts.tags.replaceChildren(...[d.category, d.space].filter(Boolean).map(t => make('i', t)));
    parts.bar.hidden = !live;
    if (d.total) { parts.bar.max = d.total; parts.bar.value = d.received; } else parts.bar.removeAttribute('value');
    parts.status.textContent = !live ? d.state + ' · ' + mb(d.received)
      : mb(d.received) + (d.total ? ' of ' + mb(d.total) : '') + ' · ' + (d.paused ? 'paused' : mb(d.speed) + '/s');
    const b = parts.buttons;
    b.open.hidden = b.show.hidden = d.state !== 'completed';
    b.pause.hidden = !live || d.paused;
    b.resume.hidden = !(d.paused || d.resumable);
    b.cancel.hidden = !(live || d.resumable);
  });
  if (!shown.length && !list.children.length) list.append(make('small', 'No downloads'));
  if (shown.length) for (const node of [...list.children]) if (node.tagName === 'SMALL') node.remove();
}
shelf.on(data => { items = data; draw(); });
shelf.send('ready');
</script>`);

module.exports = ({ windows, actions, getSettings, writeJSON, getRecords, setRecords }) => {
  const live = new Map(); // download id -> { item, speed, time, bytes }
  const reserved = new Set();
  const picked = new Set(); // folders chosen in the system dialog
  const tracked = new WeakSet();
  let timer = null;

  const rules = () => getSettings().downloadRules || [];
  const spaces = () => {
    try { return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'spaces.json'), 'utf8')).spaces; }
    catch { return [{ id: 'main', name: 'Main' }]; }
  };

  function freePath(folder, filename) {
    const { name, ext } = path.parse(path.basename(filename) || 'download');
    let candidate = path.join(folder, name + ext);
    for (let n = 1; fs.existsSync(candidate) || reserved.has(candidate.toLowerCase()); n++) {
      candidate = path.join(folder, `${name} (${n})${ext}`);
    }
    return candidate;
  }

  function destination(filename, spaceId) {
    const lower = filename.toLowerCase();
    const rule = rules().find(r => (!r.spaceId || r.spaceId === spaceId)
      && (r.ext ? r.ext.split(' ').some(ext => lower.endsWith(ext)) : categoryOf(filename) === r.category));
    if (rule) {
      try {
        fs.mkdirSync(rule.folder, { recursive: true });
        fs.accessSync(rule.folder, fs.constants.W_OK);
        return freePath(rule.folder, filename);
      } catch (err) { console.error('Download rule folder unavailable:', err.message); }
    }
    return freePath(app.getPath('downloads'), filename);
  }

  function entries(ctx) {
    return ctx.incognito ? [...ctx.downloads.values()].map(d => d.entry).reverse() : getRecords();
  }
  function push(ctx) {
    if (!ctx.shelf || ctx.closed) return;
    ctx.shelf.webContents.send('shelf-data', entries(ctx).slice(0, 40).map(r => {
      const d = live.get(r.id);
      return {
        id: r.id, name: r.name || 'Starting…', category: categoryOf(r.name), space: r.space || '',
        state: r.state, received: r.received || 0, total: r.total || 0, speed: d?.speed || 0,
        paused: Boolean(d?.item.isPaused()), resumable: Boolean(d && r.state === 'interrupted' && d.item.canResume())
      };
    }));
  }
  const schedule = () => { timer ||= setTimeout(() => { timer = null; windows.forEach(push); }, 250); };

  function redraw(ctx) {
    actions.ready(ctx);
    ctx.win.emit('resize');
  }
  function place(ctx) {
    if (!ctx.shelf || ctx.closed) return;
    const [width, pageHeight] = ctx.win.getContentSize(); // already excludes the shelf and side panels
    const settings = getSettings();
    const x = settings.verticalTabs ? (settings.railCollapsed ? 56 : 220) : 0;
    ctx.shelf.setBounds({ x, y: pageHeight, width, height: HEIGHT });
  }
  function close(ctx) {
    const view = ctx.shelf;
    if (!view) return;
    ctx.shelf = null;
    ctx.win.shelfOpen = false;
    if (!ctx.closed) ctx.win.contentView.removeChildView(view);
    view.webContents.close();
  }
  function open(ctx) {
    if (ctx.shelf || ctx.closed) return;
    const view = new WebContentsView({
      webPreferences: { preload, session: ctx.session, sandbox: true, contextIsolation: true }
    });
    view.setBackgroundColor('#0f131e');
    view.fixed = true;
    ctx.shelf = view;
    ctx.win.shelfOpen = true;
    ctx.win.contentView.addChildView(view);
    view.webContents.loadURL(PAGE);
    place(ctx);
    redraw(ctx);
  }
  actions.shelf = ctx => {
    if (!ctx.shelf) return open(ctx);
    close(ctx);
    redraw(ctx);
  };

  // Runs after main.js's own listener, and extends the record it created
  function onDownload(event, item, wc) {
    const ctx = [...windows].find(c => c.tabs.some(t => t.view?.webContents === wc))
      || [...windows].find(c => c.session === wc?.session);
    const found = [...windows].flatMap(c => [...c.downloads]).find(([, d]) => d.item === item);
    const tab = ctx?.tabs.find(t => t.view?.webContents === wc);
    const spaceId = ctx && !ctx.incognito ? tab?.spaceId || ctx.spaceId || 'main' : '';
    const target = destination(item.getFilename(), spaceId);
    item.setSavePath(target); // set now, so no Save dialog appears
    reserved.add(target.toLowerCase());
    if (!found) return;
    const [id, { entry }] = found;
    Object.assign(entry, {
      path: target, name: path.basename(target), category: categoryOf(target),
      space: spaceId ? spaces().find(s => s.id === spaceId)?.name || 'Main' : ''
    });
    if (!ctx?.incognito) writeJSON('downloads.json', getRecords());
    const info = { item, speed: 0, time: Date.now(), bytes: 0 };
    live.set(id, info);
    item.on('updated', () => {
      const now = Date.now(), bytes = item.getReceivedBytes();
      if (now - info.time >= 500) {
        info.speed = Math.max(0, (bytes - info.bytes) * 1000 / (now - info.time));
        Object.assign(info, { time: now, bytes });
      }
      schedule();
    });
    item.once('done', () => {
      reserved.delete(target.toLowerCase());
      live.delete(id);
      schedule();
    });
    if (ctx) setImmediate(() => { open(ctx); schedule(); });
  }

  ipcMain.on('shelf', async (e, type, id) => {
    const ctx = [...windows].find(c => c.shelf?.webContents === e.sender);
    if (!ctx) return;
    if (type === 'ready') return push(ctx);
    if (type === 'close') return actions.shelf(ctx);
    if (type === 'clear') {
      if (ctx.incognito) {
        for (const [key, d] of ctx.downloads) if (d.entry.state === 'completed') ctx.downloads.delete(key);
      } else setRecords(getRecords().filter(r => r.state !== 'completed'));
      return windows.forEach(push);
    }
    const record = entries(ctx).find(r => r.id === id);
    if (!record) return;
    const item = live.get(id)?.item;
    if (type === 'pause') item?.pause();
    if (type === 'resume') item?.resume();
    if (type === 'cancel') item?.cancel();
    if (record.state === 'completed' && type === 'show') shell.showItemInFolder(record.path);
    if (record.state === 'completed' && type === 'open') {
      if (RISKY.test(record.path)) {
        const { response } = await dialog.showMessageBox(ctx.win, {
          type: 'warning', buttons: ['Cancel', 'Open anyway'], defaultId: 0, cancelId: 0,
          message: record.name + ' can run code on your computer. Open it only if you trust it.'
        });
        if (response !== 1) return;
      }
      const error = await shell.openPath(record.path);
      if (error) dialog.showMessageBox({ message: error });
    }
    schedule();
  });

  ipcMain.handle('rules', async (e, type, value) => {
    let page = '';
    try { page = fileURLToPath(e.senderFrame.url); } catch { return null; }
    if (page !== path.join(__dirname, 'library.html') || e.sender.session !== session.defaultSession) return null;
    const list = [...rules()];
    let error = '';
    if (type === 'pick') {
      const owner = BrowserWindow.getFocusedWindow();
      const result = await dialog.showOpenDialog(owner, { properties: ['openDirectory', 'createDirectory'] });
      if (result.canceled) return '';
      picked.add(result.filePaths[0]);
      return result.filePaths[0];
    }
    if (type === 'add') {
      const ext = value.category === 'Custom' ? String(value.ext).toLowerCase().split(/[\s,]+/)
        .filter(Boolean).map(x => '.' + x.replace(/^[*.]+/, '')).join(' ') : '';
      if (!picked.has(value.folder)) error = 'Choose a destination folder.';
      else if (value.category === 'Custom' && !ext) error = 'Enter at least one extension.';
      else list.push({ category: value.category, ext, spaceId: String(value.spaceId), folder: value.folder });
    }
    if (type === 'delete') list.splice(value, 1);
    if (type === 'up' && value > 0) list.splice(value - 1, 2, list[value], list[value - 1]);
    if (['add', 'delete', 'up'].includes(type)) {
      getSettings().downloadRules = list;
      writeJSON('settings.json', getSettings());
    }
    return { rules: list, spaces: spaces(), error };
  });

  app.on('browser-window-created', (e, win) => {
    const size = win.getContentSize.bind(win);
    win.getContentSize = () => { const [w, h] = size(); return [w, h - (win.shelfOpen ? HEIGHT : 0)]; };
  });

  // Deferred, so this listener is added after main.js's
  const track = ses => setImmediate(() => {
    if (tracked.has(ses)) return;
    tracked.add(ses);
    ses.on('will-download', onDownload);
  });
  app.on('session-created', ses => { if (app.isReady()) track(ses); });
  app.whenReady().then(() => {
    track(session.defaultSession);
    session.defaultSession.registerPreloadScript({ type: 'frame', filePath: settingsPreload });
  });

  app.on('web-contents-created', (e, wc) => wc.on('did-finish-load', () => {
    const ctx = [...windows].find(c => c.win.webContents === wc);
    if (!ctx) return;
    wc.executeJavaScript(`{
      const b = document.createElement('button');
      b.title = 'Download Shelf'; b.textContent = '⤓';
      b.onclick = () => window.browser.send('shelf');
      document.getElementById('menu').before(b);
    }`).catch(err => console.error(err.message));
    if (ctx.shelfHooked) return;
    ctx.shelfHooked = true;
    const send = wc.send.bind(wc);
    wc.send = (channel, ...args) => {
      if (channel === 'download') return schedule(); // replaces the old bottom bar
      send(channel, ...args);
      if (channel === 'state') setImmediate(() => place(ctx));
    };
    ctx.win.on('resize', () => setImmediate(() => place(ctx)));
    ctx.win.on('closed', () => close(ctx));
  }));
};