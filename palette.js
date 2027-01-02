const { app, ipcMain, Menu, WebContentsView } = require('electron');
const fs = require('fs');
const path = require('path');

const userFile = name => path.join(app.getPath('userData'), name);
const readJSON = (name, fallback) => {
  try { return JSON.parse(fs.readFileSync(userFile(name), 'utf8')); } catch { return fallback; }
};

const preload = path.join(app.getPath('temp'), 'aether-palette-preload.js');
fs.writeFileSync(preload, `const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('paletteBridge', {
  send: (type, value) => ipcRenderer.send('palette', type, value),
  on: callback => ipcRenderer.on('palette-results', (e, data) => callback(data))
});`);

const PAGE = 'data:text/html;charset=utf-8,' + encodeURIComponent(`<meta charset="utf-8"><style>
body{margin:0;height:100vh;background:rgba(3,5,10,.45);color:#e6e9f5;font:14px system-ui;color-scheme:dark;overflow:hidden;user-select:none}
#box{position:relative;z-index:9999;width:min(640px,calc(100% - 32px));margin:48px auto 0;background:rgba(15,19,30,.97);border:1px solid #ffffff24;border-radius:18px;box-shadow:0 24px 70px #000a;overflow:hidden}
input{box-sizing:border-box;width:100%;padding:18px 20px;background:none;border:0;border-bottom:1px solid #ffffff17;outline:0;color:inherit;font:16px system-ui}
#list{max-height:min(420px,calc(100vh - 150px));overflow-y:auto;padding:6px}
.row{display:flex;gap:12px;align-items:center;padding:9px 12px;border-radius:10px;cursor:pointer;white-space:nowrap}
.row.on{background:#818cf833}
.row b{font-weight:500;overflow:hidden;text-overflow:ellipsis;max-width:60%}
.row span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;color:#8f97b0;font-size:12px}
.row i{font-style:normal;font-size:11px;color:#a5b0e8}
</style><div id="box"><input placeholder="Search tabs, pages and actions" autofocus><div id="list"></div></div><script>
const input = document.querySelector('input'), list = document.getElementById('list');
let items = [], selected = 0, seq = 0, timer = null, runWhenReady = false;
const query = () => { clearTimeout(timer); timer = null; paletteBridge.send('query', { text: input.value, seq: ++seq }); };
const run = () => { if (items[selected]) paletteBridge.send('run', { index: selected, seq }); };
function mark() {
  [...list.children].forEach((row, i) => row.classList.toggle('on', i === selected));
  list.children[selected]?.scrollIntoView({ block: 'nearest' });
}
paletteBridge.on(data => {
  if (data.seq !== seq) return;
  items = data.items;
  selected = 0;
  list.replaceChildren(...items.map((item, i) => {
    const row = document.createElement('div');
    row.className = 'row';
    for (const [tag, text] of [['b', item.label], ['span', item.detail], ['i', item.kind]]) {
      row.append(Object.assign(document.createElement(tag), { textContent: text }));
    }
    row.onmousemove = () => { selected = i; mark(); };
    row.onclick = () => { selected = i; run(); };
    return row;
  }));
  mark();
  if (runWhenReady) run();
});
input.oninput = () => { clearTimeout(timer); timer = setTimeout(query, 60); };
onkeydown = e => {
  if (e.key === 'Escape') paletteBridge.send('close');
  if (e.key === 'Enter') { if (timer) { runWhenReady = true; query(); } else run(); }
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && items.length) {
    e.preventDefault();
    selected = (selected + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    mark();
  }
};
onmousedown = e => { if (!document.getElementById('box').contains(e.target)) paletteBridge.send('close'); };
query();
</script>`);

module.exports = ({ windows, actions, createTab, hibernate, select }) => {
  const urlOf = tab => tab.view?.webContents.getURL() || tab.url;
  const titleOf = tab => tab.view?.webContents.getTitle() || tab.title || 'Untitled';
  const hostOf = tab => { try { return new URL(urlOf(tab)).hostname; } catch { return ''; } };
  const spaces = () => readJSON('spaces.json', {}).spaces || [{ id: 'main', name: 'Main' }];
  const ui = (ctx, name) => ctx.win.webContents.executeJavaScript(`window.browser.send(${JSON.stringify(name)})`).catch(() => {});
  // Normal windows see each other's tabs. An Incognito window only sees its own
  const peers = ctx => (ctx.incognito ? [ctx] : [...windows].filter(c => !c.incognito));

  function leaveSpace(ctx, spaceId) {
    ctx.pairs?.set(ctx.spaceId, ctx.pair);
    ctx.pair = null;
    ctx.spaceId = spaceId;
  }

  function enterSpace(ctx, tab) {
    const pair = ctx.pairs?.get(ctx.spaceId);
    if (pair?.includes(tab.id) && pair.every(id => ctx.tabs.some(t => t.id === id && t.spaceId === ctx.spaceId))) {
      pair.forEach(id => select(ctx, id));
      select(ctx, tab.id);
      ctx.pair = pair;
      ctx.tabs.forEach(t => { if (pair.includes(t.id)) t.keep = true; });
      actions.ready(ctx);
    }
    if (readJSON('spaces.json', {}).hibernateSpaces) {
      ctx.tabs.filter(t => t.spaceId !== ctx.spaceId && !t.pinned).forEach(t => hibernate(ctx, t));
    }
  }

  function jump(ctx, tab) {
    const changed = !ctx.incognito && tab.spaceId && tab.spaceId !== ctx.spaceId;
    if (changed) leaveSpace(ctx, tab.spaceId);
    select(ctx, tab.id);
    if (changed) enterSpace(ctx, tab);
    ctx.win.focus();
    tab.view?.webContents.focus();
  }

  function switchSpace(ctx, id) {
    const tabs = ctx.tabs.filter(t => t.spaceId === id);
    const tab = tabs.find(t => t.id === ctx.last?.get(id)) || tabs[0];
    if (tab) return jump(ctx, tab);
    leaveSpace(ctx, id);
    createTab(ctx);
  }

  function buildIndex(ctx) {
    const items = [];
    const add = (kind, label, detail, run) => items.push({ kind, label: String(label), detail: String(detail || ''), run });
    const names = new Map(spaces().map(s => [s.id, s.name]));

    for (const c of peers(ctx)) {
      for (const t of c.tabs) {
        const detail = (c.incognito ? '' : (names.get(t.spaceId) || 'Main') + ' · ') + urlOf(t) + (t.view ? '' : ' (asleep)');
        add('Tab', titleOf(t), /^https?:/.test(urlOf(t)) ? detail : names.get(t.spaceId), () => {
          if (c.tabs.includes(t)) jump(c, t);
        });
      }
    }

    add('Action', 'New Tab', '', () => createTab(ctx));
    add('Action', 'New Incognito Window', '', () => Menu.getApplicationMenu().items
      .flatMap(item => item.submenu?.items || []).find(item => item.label === 'New Incognito Window')?.click());
    add('Action', 'Toggle Split View', '', () => actions.split(ctx));
    if (ctx.pair) add('Action', 'Swap Split Panes', '', () => { ctx.pair.reverse(); actions.ready(ctx); });
    add('Action', 'Toggle AI Sidebar', '', () => ui(ctx, 'ai'));
    add('Action', 'Toggle Metrics HUD', '', () => actions.hud(ctx));
    add('Action', 'Toggle Vertical Tabs', '', () => actions.verticalTabs(ctx));
    add('Action', 'Toggle Download Shelf', '', () => actions.shelf(ctx));
    add('Action', 'Toggle Space Scratchpad', 'Alt+N', () => actions.scratchpad(ctx));
    for (const p of actions.proxyProfiles()) add('Action', 'Network: ' + p.name, p.mode, () => actions.setProxyProfile(p.id));
    if (!ctx.incognito) add('Action', 'Save Page Snapshot', '', () => actions.snapshot(ctx));
    add('Action', 'Hibernate Inactive Tabs', '', () => ctx.tabs.forEach(t => hibernate(ctx, t)));
    add('Action', 'Open Settings', 'aether://settings', () => actions.library(ctx, 'settings'));
    if (!ctx.incognito) {
      for (const s of spaces().filter(s => s.id !== ctx.spaceId)) {
        add('Space', 'Switch Space: ' + s.name, '', () => switchSpace(ctx, s.id));
      }
    }

    for (const b of readJSON('bookmarks.json', [])) add('Bookmark', b.title || b.url, b.url, () => createTab(ctx, b.url));
    if (!ctx.incognito) {
      for (const s of readJSON('snapshots.json', [])) {
        add('Snapshot', s.title, s.domain, () => actions.library(ctx, 'snapshots/' + s.id));
      }
      const seen = new Set();
      for (const h of readJSON('history.json', [])) {
        if (seen.has(h.url)) continue;
        seen.add(h.url);
        add('History', h.title || h.url, h.url, () => createTab(ctx, h.url));
      }
    }
    return items;
  }

  function search(index, text) {
    const words = String(text).toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return index.filter(i => ['Tab', 'Action', 'Space'].includes(i.kind)).slice(0, 40);
    return index
      .map(item => {
        const label = item.label.toLowerCase();
        const all = label + ' ' + item.detail.toLowerCase() + ' ' + item.kind.toLowerCase();
        if (!words.every(w => all.includes(w))) return null;
        const score = (label.startsWith(words[0]) ? 2 : 0) + (words.every(w => label.includes(w)) ? 1 : 0)
          + (item.kind === 'History' ? 0 : 1);
        return { item, score };
      })
      .filter(Boolean).sort((a, b) => b.score - a.score).slice(0, 40).map(r => r.item);
  }

  function closePalette(ctx) {
    const palette = ctx.palette;
    if (!palette) return;
    ctx.palette = null;
    if (!ctx.closed) ctx.win.contentView.removeChildView(palette.view);
    palette.view.webContents.close();
  }

  function openPalette(ctx) {
    if (ctx.palette) return closePalette(ctx);
    const view = new WebContentsView({
      webPreferences: { preload, session: ctx.session, sandbox: true, contextIsolation: true }
    });
    view.setBackgroundColor('#00000000');
    const { width, height } = ctx.win.getContentBounds();
    view.setBounds({ x: 0, y: 40, width, height: height - 40 });
    view.fixed = true;
    ctx.win.contentView.addChildView(view);
    ctx.palette = { view, index: buildIndex(ctx), results: [], seq: 0 };
    const wc = view.webContents;
    wc.once('did-finish-load', () => wc.focus());
    wc.on('blur', () => setImmediate(() => { if (ctx.palette?.view === view) closePalette(ctx); }));
    wc.loadURL(PAGE);
  }

  ipcMain.on('palette', (e, type, value) => {
    const ctx = [...windows].find(c => c.palette?.view.webContents === e.sender);
    if (!ctx) return;
    const palette = ctx.palette;
    if (type === 'query') {
      palette.seq = value.seq;
      palette.results = search(palette.index, value.text);
      return e.sender.send('palette-results', {
        seq: value.seq, items: palette.results.map(({ kind, label, detail }) => ({ kind, label, detail }))
      });
    }
    const item = type === 'run' && value.seq === palette.seq && palette.results[value.index];
    if (type === 'run' && !item) return;
    closePalette(ctx);
    if (item) item.run();
  });

  // ---- Media controls ----
  const paused = new WeakSet(); // views whose media has stopped, even if Chromium still reports sound
  const icons = new Map();
  let timer = null;

  const playing = tab => {
    const wc = tab.view?.webContents;
    return Boolean(wc && !wc.isDestroyed() && wc.isCurrentlyAudible() && !paused.has(wc));
  };
  const source = ctx => peers(ctx).flatMap(c => c.tabs.map(tab => ({ ctx: c, tab }))).find(x => playing(x.tab));

  async function icon(tab) {
    const url = tab.favicon;
    const wc = tab.view?.webContents;
    if (!wc || !/^https?:/i.test(url || '')) return '';
    if (!icons.has(url)) {
      icons.set(url, wc.session.fetch(url, { signal: AbortSignal.timeout(3000) })
        .then(async res => {
          const bytes = Buffer.from(await res.arrayBuffer());
          return res.ok && bytes.length < 100000 ? bytes.toString('base64') : '';
        })
        .catch(() => ''));
      if (icons.size > 30) icons.delete(icons.keys().next().value);
    }
    return icons.get(url);
  }

  async function draw(ctx) {
    if (ctx.closed) return;
    const turn = ctx.mediaTurn = (ctx.mediaTurn || 0) + 1;
    const found = source(ctx);
    const data = found && {
      title: titleOf(found.tab),
      icon: ctx.incognito === found.ctx.incognito ? await icon(found.tab) : '',
      muted: Boolean(found.ctx.muted?.has(hostOf(found.tab)))
    };
    // A newer draw, or playback stopping meanwhile, makes this one out of date
    if (ctx.closed || turn !== ctx.mediaTurn || (found && !playing(found.tab))) return;
    ctx.win.webContents.executeJavaScript(`window.aetherMedia?.(${JSON.stringify(data || null)})`).catch(() => {});
  }
  const schedule = () => {
    timer ||= setTimeout(() => { timer = null; windows.forEach(draw); }, 50);
  };

  async function inFrames(wc, code) {
    if (wc.isDestroyed()) return false;
    const results = await Promise.all(wc.mainFrame.framesInSubtree
      .map(frame => frame.executeJavaScript(code, true).catch(() => false)));
    return results.some(Boolean);
  }

  actions.media = async (ctx, type) => {
    const found = source(ctx);
    if (!found) return schedule();
    const { ctx: owner, tab } = found;
    if (type === 'jump') return jump(owner, tab);
    if (type === 'mute') {
      const host = hostOf(tab);
      if (!owner.muted.delete(host)) owner.muted.add(host);
      actions.ready(owner);
    } else if (type === 'toggle') {
      const wc = tab.view.webContents;
      const stopped = await inFrames(wc, `(() => {
        const on = [...document.querySelectorAll('video, audio')].filter(m => !m.paused);
        on.forEach(m => m.pause());
        return on.length > 0;
      })()`);
      if (stopped) paused.add(wc);
    }
    schedule();
  };

  function addPill(wc) {
    wc.insertCSS(`#media { display: flex; align-items: center; gap: 2px; height: 32px; padding: 0 6px 0 10px;
      border-radius: 99px; background: var(--bg); flex-shrink: 0; }
      #media[hidden] { display: none; } #media canvas { width: 14px; height: 14px; }
      #media span { max-width: 130px; margin: 0 6px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
      #media button { min-width: 26px; height: 26px; font-size: 13px; }
      @media (max-width: 950px) { #media span { display: none; } }`);
    return wc.executeJavaScript(`{
      const pill = document.createElement('div');
      pill.id = 'media'; pill.hidden = true;
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 28;
      const title = document.createElement('span');
      const button = (type, label, text) => {
        const b = document.createElement('button');
        b.title = label;
        b.textContent = text;
        b.onclick = () => window.browser.send('media', type);
        return b;
      };
      const mute = button('mute', 'Mute or unmute site', '🔊');
      pill.append(canvas, title, button('toggle', 'Pause', '❚❚'), mute, button('jump', 'Jump to tab', '↗'));
      document.getElementById('engine').before(pill);
      window.aetherMedia = data => {
        pill.hidden = !data;
        if (!data) return;
        title.textContent = pill.title = data.title;
        mute.textContent = data.muted ? '🔇' : '🔊';
        const paint = canvas.getContext('2d');
        paint.clearRect(0, 0, 28, 28);
        canvas.hidden = !data.icon;
        if (!data.icon) return;
        const bytes = Uint8Array.from(atob(data.icon), c => c.charCodeAt(0));
        createImageBitmap(new Blob([bytes])).then(image => paint.drawImage(image, 0, 0, 28, 28))
          .catch(() => { canvas.hidden = true; });
      };
    }`);
  }

  app.on('web-contents-created', (e, wc) => {
    wc.on('audio-state-changed', event => {
      if (event.audible) paused.delete(wc);
      schedule();
    });
    wc.on('media-started-playing', () => { paused.delete(wc); schedule(); });
    wc.on('media-paused', () => {
      paused.add(wc);
      schedule();
      // Bring the pill back if something else on the page is still playing
      setTimeout(async () => {
        const still = await inFrames(wc,
          `[...document.querySelectorAll('video, audio')].some(m => !m.paused && !m.muted && m.volume > 0)`);
        if (still) { paused.delete(wc); schedule(); }
      }, 500);
    });
    wc.on('did-start-navigation', d => {
      if (d.isMainFrame && !d.isSameDocument) { paused.add(wc); schedule(); }
    });
    wc.on('destroyed', schedule);

    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !(input.control || input.meta) || input.shift || input.alt
        || input.key.toLowerCase() !== 'k') return;
      const ctx = [...windows].find(c => c.win.webContents === wc
        || c.win.contentView.children.some(v => v.webContents === wc));
      if (!ctx) return;
      event.preventDefault();
      setImmediate(() => openPalette(ctx));
    });

    wc.on('did-finish-load', () => {
      const ctx = [...windows].find(c => c.win.webContents === wc);
      if (!ctx) return;
      addPill(wc).then(schedule).catch(err => console.error(err.message));
      if (ctx.paletteHooked) return;
      ctx.paletteHooked = true;
      // Tab switches, closes and hibernation all send 'state', so recheck then
      const send = wc.send.bind(wc);
      wc.send = (channel, ...args) => { send(channel, ...args); if (channel === 'state') schedule(); };
      ctx.win.on('resize', () => closePalette(ctx));
      ctx.win.on('closed', () => { closePalette(ctx); schedule(); });
    });
  });
};