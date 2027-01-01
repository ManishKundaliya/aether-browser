const { app, ipcMain, session } = require('electron');
const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');

const WIDE = 220, NARROW = 56;

const preload = path.join(app.getPath('temp'), 'aether-vertical-settings.js');
fs.writeFileSync(preload, `const { ipcRenderer } = require('electron');
if (location.protocol === 'file:' && location.pathname.endsWith('/library.html')) {
  window.addEventListener('DOMContentLoaded', async () => {
    const value = await ipcRenderer.invoke('vertical-setting');
    if (value === null) return;
    const card = document.createElement('label');
    card.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-top:24px;padding:18px 20px;border-radius:16px;border:1px solid #ffffff12;background:#ffffff08';
    card.textContent = 'Vertical tabs';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = value;
    box.onchange = () => ipcRenderer.invoke('vertical-setting', box.checked);
    card.append(box);
    document.querySelector('main').append(card);
    const show = async () => {
      card.style.display = location.hash === '#settings' ? 'flex' : 'none';
      box.checked = await ipcRenderer.invoke('vertical-setting');
    };
    window.addEventListener('hashchange', show);
    window.addEventListener('focus', show);
    show();
  });
}`);

const CSS = `
body.vertical header::before { content: ""; display: block; height: 40px; -webkit-app-region: drag; }
body.vertical #tabbar { position: fixed; left: 0; top: 0; bottom: 0; z-index: 5; width: ${WIDE}px; height: auto;
  flex-direction: column; align-items: stretch; justify-content: flex-start; gap: 8px; padding: 8px;
  background: var(--bg); border-right: 1px solid #ffffff14; }
body.vertical #space { align-self: stretch; max-width: none; min-height: 32px; }
body.vertical #tabs { flex: 0 1 auto; flex-wrap: wrap; align-content: flex-start; gap: 4px; min-height: 0;
  overflow-x: hidden; overflow-y: auto; }
body.vertical .tab { height: 32px; flex-shrink: 0; border-radius: 10px; }
body.vertical .tab:not(.pinned) { width: 100%; }
body.vertical .tab.pinned { background: var(--surface); }
body.vertical .tab.pinned.active { box-shadow: inset 0 0 0 1px #818cf8; }
body.vertical #new { margin: 0; min-height: 32px; }
body.vertical nav, body.vertical #bookmarks { padding-left: ${WIDE + 8}px; }
body.vertical #suggest, body.vertical #downloads { margin-left: ${WIDE}px; }
body.vertical #downloads { left: 0; width: auto; }
body.vertical #error { padding-left: ${WIDE + 24}px; max-width: ${WIDE + 520}px; }
#collapse { display: none; -webkit-app-region: no-drag; }
body.vertical #collapse { display: block; margin-top: auto; flex-shrink: 0; }
body.vertical.collapsed #tabbar { width: ${NARROW}px; }
body.vertical.collapsed #space { font-size: 0; justify-content: center; padding: 0; }
body.vertical.collapsed .tab, body.vertical.collapsed .tab:not(.pinned) { width: 40px; padding: 0; justify-content: center; }
body.vertical.collapsed .tab span { flex: none; width: 1.1em; text-overflow: clip; }
body.vertical.collapsed .tab button { display: none; }
body.vertical.collapsed nav, body.vertical.collapsed #bookmarks { padding-left: ${NARROW + 8}px; }
body.vertical.collapsed #suggest, body.vertical.collapsed #downloads { margin-left: ${NARROW}px; }
body.vertical.collapsed #error { padding-left: ${NARROW + 24}px; }`;

module.exports = ({ windows, actions, getSettings, writeJSON }) => {
  const offset = () => {
    const settings = getSettings();
    return settings.verticalTabs ? (settings.railCollapsed ? NARROW : WIDE) : 0;
  };

  // Other modules keep working in "page area" coordinates, and this moves them right
  function shift(view) {
    if (view.shifted) return;
    view.shifted = true;
    const set = view.setBounds.bind(view);
    const get = view.getBounds.bind(view);
    const first = get();
    view.setBounds = b => set({ ...b, x: b.x + offset() });
    view.getBounds = () => { const b = get(); return { ...b, x: b.x - offset() }; };
    view.setBounds(first);
  }

  app.on('browser-window-created', (e, win) => {
    const size = win.getContentSize.bind(win);
    win.getContentSize = () => { const [w, h] = size(); return [w - offset(), h]; };
    const root = win.contentView;
    const add = root.addChildView.bind(root);
    root.addChildView = (view, ...rest) => {
      if (!view.fixed) shift(view);
      add(view, ...rest);
    };
  });

  function paint(ctx) {
    const { verticalTabs, railCollapsed } = getSettings();
    return ctx.win.webContents.executeJavaScript(`
      document.body.classList.toggle('vertical', ${Boolean(verticalTabs)});
      document.body.classList.toggle('collapsed', ${Boolean(railCollapsed)});
      document.getElementById('collapse').textContent = ${Boolean(railCollapsed)} ? '»' : '«';
    `).catch(() => {});
  }

  function change(values) {
    Object.assign(getSettings(), values);
    writeJSON('settings.json', getSettings());
    for (const ctx of windows) {
      paint(ctx);
      actions.ready(ctx); // lays the page views out again
      ctx.win.emit('resize'); // and everything that follows them
    }
  }
  actions.verticalTabs = () => change({ verticalTabs: !getSettings().verticalTabs });
  actions.collapseTabs = () => change({ railCollapsed: !getSettings().railCollapsed });

  ipcMain.handle('vertical-setting', (e, value) => {
    let file = '';
    try { file = fileURLToPath(e.senderFrame.url); } catch { return null; }
    if (file !== path.join(__dirname, 'library.html') || e.sender.session !== session.defaultSession) return null;
    if (typeof value === 'boolean') change({ verticalTabs: value });
    return Boolean(getSettings().verticalTabs);
  });
  app.whenReady().then(() => session.defaultSession.registerPreloadScript({ type: 'frame', filePath: preload }));

  app.on('web-contents-created', (e, wc) => wc.on('did-finish-load', () => {
    const ctx = [...windows].find(c => c.win.webContents === wc);
    if (!ctx) return;
    wc.insertCSS(CSS);
    wc.executeJavaScript(`{
      const b = document.createElement('button');
      b.id = 'collapse'; b.title = 'Collapse or expand tabs';
      b.onclick = () => window.browser.send('collapseTabs');
      document.getElementById('tabbar').append(b);
    }`).then(() => paint(ctx)).catch(err => console.error(err.message));
  }));
};