const { app, ipcMain, clipboard, WebContentsView } = require('electron');
const fs = require('fs');
const path = require('path');

const WIDTH = 320, SPLIT_HEADER = 36, LIMIT = 200000;

const preload = path.join(app.getPath('temp'), 'aether-scratchpad-preload.js');
fs.writeFileSync(preload, `const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('pad', {
  send: (type, value) => ipcRenderer.send('pad', type, value),
  on: callback => ipcRenderer.on('pad-data', (e, data) => callback(data))
});`);

const PAGE = 'data:text/html;charset=utf-8,' + encodeURIComponent(String.raw`<meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0}[hidden]{display:none!important}
body{height:100vh;display:flex;flex-direction:column;gap:10px;padding:14px;background:rgba(15,19,30,.98);border-left:1px solid #ffffff1f;color:#e6e9f5;font:13px/1.6 system-ui;color-scheme:dark}
header{display:flex;align-items:center;gap:8px;font-weight:600}
header i{width:10px;height:10px;border-radius:50%}header span{flex:1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
button{font:inherit;color:inherit;background:#ffffff0a;border:1px solid #ffffff17;border-radius:9px;padding:4px 10px;cursor:pointer}
button:hover,button.on{border-color:#818cf8}
.bar{display:flex;flex-wrap:wrap;gap:6px}
textarea,#preview{flex:1;min-height:0;width:100%;padding:12px;border-radius:12px;border:1px solid #ffffff17;background:#ffffff08;color:inherit;font:13px/1.6 system-ui;overflow:auto;overflow-wrap:anywhere}
textarea{resize:none;outline:0}textarea:focus{border-color:#818cf8}
.mono{font-family:ui-monospace,Consolas,monospace}
#preview p{white-space:pre-wrap;min-height:1em}#preview a{color:#a5b0e8;cursor:pointer;text-decoration:underline}
#preview code{background:#ffffff14;border-radius:4px;padding:0 4px}
small{color:#8f97b0}::-webkit-scrollbar{width:10px}::-webkit-scrollbar-thumb{background:#343949;border-radius:10px}
</style>
<header><i></i><span></span><button id="close" aria-label="Close">×</button></header>
<div class="bar"><button id="font">Mono</button><button id="view">Preview</button><button id="url">Save Current URL</button><button id="copy">Copy All</button></div>
<textarea spellcheck="false" placeholder="Notes for this Space" aria-label="Scratchpad"></textarea>
<div id="preview" hidden></div>
<small></small>
<script>
const $ = s => document.querySelector(s);
const text = $('textarea'), preview = $('#preview');
let spaceId = null;

function inline(parent, line) {
  const parts = line.split(/(\[[^\]]*\]\(https?:\/\/[^\s)]+\)|\*\*[^*]+\*\*|\x60[^\x60]+\x60)/);
  parts.forEach((part, i) => {
    if (i % 2 === 0) return parent.append(part);
    const link = /^\[([^\]]*)\]\((.+)\)$/.exec(part);
    const node = document.createElement(link ? 'a' : part[0] === '*' ? 'strong' : 'code');
    node.textContent = link ? link[1] || link[2] : part[0] === '*' ? part.slice(2, -2) : part.slice(1, -1);
    if (link) node.onclick = () => pad.send('open', link[2]);
    parent.append(node);
  });
}
function render() {
  preview.replaceChildren(...text.value.split('\n').map(line => {
    const heading = /^(#{1,3})\s+(.*)/.exec(line), item = /^\s*[-*]\s+(.*)/.exec(line);
    const node = document.createElement(heading ? 'h' + (heading[1].length + 1) : 'p');
    if (item) node.append('• ');
    inline(node, heading ? heading[2] : item ? item[1] : line);
    return node;
  }));
}

pad.on(data => {
  const changed = data.spaceId !== spaceId;
  spaceId = data.spaceId;
  $('i').style.background = data.color;
  $('header span').textContent = data.name;
  $('small').textContent = data.incognito ? 'Incognito: never saved to disk' : 'Saved automatically';
  // Don't move the cursor while you are typing
  if (changed || data.force || (document.activeElement !== text && text.value !== data.text)) {
    text.value = data.text;
    if (data.force) text.scrollTop = text.scrollHeight;
    render();
  }
  if (data.focus) text.focus();
});

// Every edit carries its Space, so a quick switch can't put it in the wrong note
text.oninput = () => pad.send('edit', { spaceId, text: text.value });
$('#font').onclick = () => {
  const mono = text.classList.toggle('mono');
  preview.classList.toggle('mono', mono);
  $('#font').classList.toggle('on', mono);
};
$('#view').onclick = () => {
  const show = preview.hidden;
  render();
  preview.hidden = !show;
  text.hidden = show;
  $('#view').textContent = show ? 'Edit' : 'Preview';
};
$('#url').onclick = () => pad.send('url');
$('#copy').onclick = () => {
  pad.send('copy');
  $('#copy').textContent = 'Copied';
  setTimeout(() => $('#copy').textContent = 'Copy All', 1200);
};
$('#close').onclick = () => pad.send('close');
onkeydown = e => { if (e.key === 'Escape') pad.send('close'); };
pad.send('ready');
</script>`);

module.exports = ({ windows, actions, createTab, getSettings }) => {
  const file = () => path.join(app.getPath('userData'), 'scratchpads.json');
  let notes = null, timer = null;

  function load() {
    if (notes) return notes;
    notes = {};
    try { notes = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch (err) {
      // Keep a damaged file instead of overwriting it
      if (err.code !== 'ENOENT') try { fs.copyFileSync(file(), file() + '.bak'); } catch { /* unreadable */ }
    }
    return notes;
  }
  function flush() {
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
    try {
      fs.writeFileSync(file() + '.tmp', JSON.stringify(notes));
      fs.renameSync(file() + '.tmp', file());
    } catch (err) { console.error('Could not save scratchpads.json', err); }
  }

  const keyOf = ctx => (ctx.incognito ? 'incognito' : ctx.spaceId || 'main');
  const read = ctx => (ctx.incognito ? ctx.note || '' : load()[keyOf(ctx)] || '');
  function write(ctx, spaceId, value) {
    const text = String(value).slice(0, LIMIT);
    if (ctx.incognito) { ctx.note = text; return; }
    load()[spaceId] = text;
    clearTimeout(timer);
    timer = setTimeout(flush, 400);
  }

  function space(ctx) {
    if (ctx.incognito) return { name: 'Incognito', color: '#a78bfa' };
    try {
      const { spaces } = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'spaces.json'), 'utf8'));
      return spaces.find(s => s.id === keyOf(ctx)) || spaces[0];
    } catch { return { name: 'Main', color: '#818cf8' }; }
  }

  const railWidth = () => (getSettings().verticalTabs ? (getSettings().railCollapsed ? 56 : 220) : 0);

  function follow(ctx, extra) {
    const view = ctx.padView;
    if (!view || ctx.closed) return;
    const tab = ctx.tabs.find(t => t.id === ctx.activeId);
    const page = tab?.view?.getBounds();
    if (page?.height) ctx.padTop = page.y - (ctx.pair?.includes(ctx.activeId) ? SPLIT_HEADER : 0);
    const top = ctx.padTop || 92;
    const [pageWidth, height] = ctx.win.getContentSize(); // already excludes the drawer
    view.setBounds({ x: pageWidth + railWidth(), y: top, width: WIDTH, height: Math.max(0, height - top - (ctx.barOpen ? 52 : 0)) });
    const { name, color } = space(ctx);
    view.webContents.send('pad-data', {
      spaceId: keyOf(ctx), name, color, text: read(ctx), incognito: ctx.incognito, ...extra
    });
  }

  function redraw(ctx) {
    actions.ready(ctx);
    ctx.win.emit('resize');
  }

  function close(ctx) {
    const view = ctx.padView;
    if (!view) return;
    ctx.padView = null;
    ctx.win.padOpen = false;
    if (!ctx.closed) ctx.win.contentView.removeChildView(view);
    view.webContents.close();
  }
  function setError(ctx) {
    ctx.win.webContents.executeJavaScript(
      `document.getElementById('error').style.translate = '${ctx.padView ? -WIDTH / 2 : 0}px 0'`).catch(() => {});
  }

  actions.scratchpad = ctx => {
    if (ctx.padView) {
      close(ctx);
      setError(ctx);
      redraw(ctx);
      return ctx.tabs.find(t => t.id === ctx.activeId)?.view?.webContents.focus();
    }
    const view = new WebContentsView({
      webPreferences: { preload, session: ctx.session, sandbox: true, contextIsolation: true }
    });
    view.setBackgroundColor('#0f131e');
    view.fixed = true; // not shifted by vertical tabs
    ctx.padView = view;
    ctx.win.padOpen = true;
    ctx.win.contentView.addChildView(view);
    view.webContents.loadURL(PAGE);
    setError(ctx);
    redraw(ctx);
  };

  ipcMain.on('pad', (e, type, value) => {
    const ctx = [...windows].find(c => c.padView?.webContents === e.sender);
    if (!ctx) return;
    if (type === 'ready') { follow(ctx, { focus: true }); e.sender.focus(); }
    if (type === 'close') actions.scratchpad(ctx);
    if (type === 'copy') clipboard.writeText(read(ctx));
    if (type === 'open' && /^https?:\/\//i.test(value)) createTab(ctx, value);
    if (type === 'edit' && typeof value?.spaceId === 'string') {
      write(ctx, value.spaceId, value.text);
      windows.forEach(other => { if (other !== ctx && !other.incognito) follow(other); });
    }
    if (type === 'url') {
      const tab = ctx.tabs.find(t => t.id === ctx.activeId);
      const url = tab?.view?.webContents.getURL() || tab?.url;
      if (!/^https?:/i.test(url || '')) return;
      const title = (tab.view?.webContents.getTitle() || tab.title || url).replace(/\[/g, '(').replace(/\]/g, ')');
      const old = read(ctx);
      const line = `- [${title}](${url.replace(/\(/g, '%28').replace(/\)/g, '%29')})\n`;
      write(ctx, keyOf(ctx), old + (old && !old.endsWith('\n') ? '\n' : '') + line);
      follow(ctx, { force: true });
    }
  });

  ipcMain.on('action', (e, name) => {
    if (name !== 'drop' && name !== 'bar') return;
    const ctx = [...windows].find(c => c.win.webContents === e.sender);
    if (ctx) setImmediate(() => follow(ctx));
  });

  // Pages are sized from getContentSize, so report less width while the drawer is open
  app.on('browser-window-created', (e, win) => {
    const size = win.getContentSize.bind(win);
    win.getContentSize = () => { const [w, h] = size(); return [w - (win.padOpen ? WIDTH : 0), h]; };
  });

  app.on('web-contents-created', (e, wc) => {
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !input.alt || input.control || input.meta || input.code !== 'KeyN') return;
      const ctx = [...windows].find(c => c.win.webContents === wc
        || c.win.contentView.children.some(v => v.webContents === wc));
      if (!ctx) return;
      event.preventDefault();
      setImmediate(() => actions.scratchpad(ctx));
    });

    wc.on('did-finish-load', () => {
      const ctx = [...windows].find(c => c.win.webContents === wc);
      if (!ctx) return;
      wc.executeJavaScript(`{
        const b = document.createElement('button');
        b.title = 'Space Scratchpad (Alt+N)';
        b.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h12v18H6zM9 8h6M9 12h6M9 16h3"/></svg>';
        b.onclick = () => window.browser.send('scratchpad');
        document.getElementById('menu').before(b);
      }`).catch(err => console.error(err.message));
      if (ctx.padHooked) return;
      ctx.padHooked = true;
      // A Space switch always sends 'state', which swaps the note
      const send = wc.send.bind(wc);
      wc.send = (channel, ...args) => { send(channel, ...args); if (channel === 'state') setImmediate(() => follow(ctx)); };
      ctx.win.on('resize', () => setImmediate(() => follow(ctx)));
      ctx.win.on('close', flush);
      ctx.win.on('closed', () => close(ctx));
    });
  });
  app.on('before-quit', flush);
};