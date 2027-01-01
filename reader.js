const { app, ipcMain, dialog, WebContentsView } = require('electron');
const fs = require('fs');
const path = require('path');

const preload = path.join(app.getPath('temp'), 'aether-reader-preload.js');
fs.writeFileSync(preload, `const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('readerBridge', {
  send: (type, value) => ipcRenderer.send('reader', type, value),
  on: callback => ipcRenderer.on('article', (e, data) => callback(data))
});`);

// Runs in the web page and returns text only, never HTML
function extract() {
  const size = el => el.innerText.length;
  const best = [...document.querySelectorAll('article, main, [role=main]')].sort((a, b) => size(b) - size(a))[0];
  const root = best && size(best) > 500 ? best : document.body;
  const selector = 'h1, h2, h3, h4, p, li, blockquote, pre';
  const junk = /(^|[\s_-])(ads?|advert\w*|promo\w*|sponsor\w*|share|social|related|comments?|newsletter|cookie|sidebar)($|[\s_-])/i;
  const unwanted = el => {
    for (let node = el; node && node !== root; node = node.parentElement) {
      if (node.matches('nav, aside, footer, form, [aria-hidden=true]')) return true;
      if (junk.test((node.getAttribute('class') || '') + ' ' + node.id)) return true;
    }
    const outer = el.parentElement.closest(selector);
    return Boolean(outer && root.contains(outer)) || !el.getClientRects().length;
  };
  let blocks = [...root.querySelectorAll(selector)].filter(el => !unwanted(el))
    .map(el => ({ tag: el.tagName.toLowerCase(), text: el.innerText.trim() })).filter(b => b.text);
  if (blocks.reduce((n, b) => n + b.text.length, 0) < 300) {
    blocks = root.innerText.split(/\n+/).map(text => ({ tag: 'p', text: text.trim() })).filter(b => b.text);
  }
  let total = 0;
  blocks = blocks.filter(b => (total += b.text.length) <= 300000);
  const byline = document.querySelector('meta[name=author]')?.content
    || document.querySelector('[rel=author], [itemprop=author], .byline')?.innerText || '';
  const words = blocks.reduce((n, b) => n + b.text.split(/\s+/).length, 0);
  return { title: document.title, byline: byline.trim().slice(0, 100), minutes: Math.max(1, Math.round(words / 225)), blocks };
}

const PAGE = 'data:text/html;charset=utf-8,' + encodeURIComponent(`<meta charset="utf-8"><style>
body{--bg:#0b0e17;--fg:#dfe3f2;--line:#ffffff1f;margin:0;height:100vh;overflow-y:auto;background:var(--bg);color:var(--fg);font-family:system-ui}
body.sepia{--bg:#f4ecd8;--fg:#43382a;--line:#0000001f}body.light{--bg:#fff;--fg:#1d2030;--line:#0000001f}
body.serif article{font-family:Georgia,serif}
nav{position:sticky;top:0;display:flex;flex-wrap:wrap;gap:6px;justify-content:center;padding:10px;background:var(--bg);border-bottom:1px solid var(--line)}
button{font:13px system-ui;color:inherit;background:none;border:1px solid var(--line);border-radius:99px;padding:6px 12px;cursor:pointer}
main{max-width:700px;margin:0 auto;padding:32px 24px 80px;overflow-wrap:anywhere}
article{line-height:1.75}article>*{white-space:pre-wrap}
blockquote{border-left:3px solid #818cf8;margin-left:0;padding-left:16px}pre{padding:14px;border:1px solid var(--line);border-radius:12px;font-size:.85em}
::-webkit-scrollbar{width:10px}::-webkit-scrollbar-thumb{background:#8885;border-radius:10px}
</style><nav></nav><main><h1></h1><small></small><article></article></main><script>
let prefs;
const $ = s => document.querySelector(s);
const apply = () => {
  document.body.className = prefs.theme + ' ' + prefs.font;
  $('article').style.fontSize = prefs.size + 'px';
};
const set = changes => { Object.assign(prefs, changes); apply(); readerBridge.send('prefs', prefs); };
for (const [label, run] of [
  ['Dark', () => set({ theme: 'dark' })], ['Sepia', () => set({ theme: 'sepia' })], ['Light', () => set({ theme: 'light' })],
  ['A−', () => set({ size: Math.max(14, prefs.size - 2) })], ['A+', () => set({ size: Math.min(30, prefs.size + 2) })],
  ['Sans', () => set({ font: 'sans' })], ['Serif', () => set({ font: 'serif' })],
  ['Back to page', () => readerBridge.send('close')]
]) $('nav').append(Object.assign(document.createElement('button'), { textContent: label, onclick: run }));
readerBridge.on(data => {
  prefs = data.prefs;
  $('h1').textContent = data.title;
  $('small').textContent = [data.byline, data.minutes + ' min read'].filter(Boolean).join(' · ');
  $('article').replaceChildren(...data.blocks.map(b => Object.assign(document.createElement(b.tag), { textContent: b.text })));
  apply();
});
onkeydown = e => { if (e.key === 'Escape' || (e.altKey && e.code === 'KeyR')) readerBridge.send('close'); };
</script>`);

module.exports = ({ windows, actions, contents, getSettings, writeJSON }) => {
  function close(ctx) {
    const reader = ctx.reader;
    if (!reader) return;
    ctx.reader = null;
    if (!ctx.closed) ctx.win.contentView.removeChildView(reader.view);
    reader.view.webContents.close();
  }

  actions.reader = async ctx => {
    if (ctx.reader) return close(ctx);
    const wc = contents(ctx);
    if (!wc || !/^https?:/i.test(wc.getURL())) return;
    const tabId = ctx.activeId;
    try {
      const article = await wc.executeJavaScriptInIsolatedWorld(997, [{ code: `(${extract})()` }]);
      if (!article.blocks.length) throw new Error('No readable text was found on this page.');
      const tab = ctx.tabs.find(t => t.id === tabId);
      if (ctx.closed || ctx.activeId !== tabId || !tab?.view || ctx.reader) return;
      const view = new WebContentsView({
        webPreferences: { preload, session: ctx.session, sandbox: true, contextIsolation: true }
      });
      view.setBackgroundColor('#0b0e17');
      view.setBounds(tab.view.getBounds());
      ctx.win.contentView.addChildView(view);
      ctx.reader = { view, tabId, target: wc };
      const prefs = { theme: 'dark', size: 18, font: 'serif', ...getSettings().reader };
      view.webContents.once('did-finish-load', () => {
        view.webContents.send('article', { ...article, prefs });
        view.webContents.focus();
      });
      view.webContents.loadURL(PAGE);
    } catch (err) {
      dialog.showMessageBox(ctx.win, { message: 'Reader Mode: ' + err.message });
    }
  };

  ipcMain.on('reader', (e, type, value) => {
    const ctx = [...windows].find(c => c.reader?.view.webContents === e.sender);
    if (!ctx) return;
    if (type === 'close') {
      const { target } = ctx.reader;
      close(ctx);
      return target.focus();
    }
    const valid = ['dark', 'sepia', 'light'].includes(value?.theme) && ['sans', 'serif'].includes(value.font)
      && value.size >= 14 && value.size <= 30;
    if (type !== 'prefs' || !valid) return;
    getSettings().reader = { theme: value.theme, size: value.size, font: value.font };
    writeJSON('settings.json', getSettings());
  });

  // Follow the page it covers, and close when the user moves elsewhere
  function follow(ctx) {
    if (!ctx.reader) return;
    const tab = ctx.tabs.find(t => t.id === ctx.activeId);
    if (ctx.activeId !== ctx.reader.tabId || !tab?.view) return close(ctx);
    ctx.reader.view.setBounds(tab.view.getBounds());
  }

  app.on('web-contents-created', (e, wc) => {
    wc.on('did-start-navigation', d => {
      if (!d.isMainFrame || d.isSameDocument) return;
      for (const ctx of windows) if (ctx.reader?.target === wc) close(ctx);
    });
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !input.alt || input.control || input.code !== 'KeyR') return;
      const ctx = [...windows].find(c => c.win.webContents === wc || c.tabs.some(t => t.view?.webContents === wc));
      if (!ctx) return;
      event.preventDefault();
      setImmediate(() => actions.reader(ctx));
    });
    wc.on('did-finish-load', () => {
      const ctx = [...windows].find(c => c.win.webContents === wc);
      if (!ctx) return;
      wc.insertCSS(`#form input#address { padding-right: 168px; } #form button#zoom { right: 104px; }
        #reader { position: absolute; right: 68px; top: 2px; color: var(--muted); }`);
      wc.executeJavaScript(`{
        const b = document.createElement('button');
        b.id = 'reader'; b.type = 'button'; b.title = 'Reader Mode (Alt+R)'; b.textContent = '☰';
        b.onclick = () => window.browser.send('reader');
        document.getElementById('form').append(b);
      }`).catch(err => console.error(err.message));
      if (ctx.readerHooked) return;
      ctx.readerHooked = true;
      const send = wc.send.bind(wc);
      wc.send = (channel, ...args) => { send(channel, ...args); if (channel === 'state') setImmediate(() => follow(ctx)); };
      ctx.win.on('resize', () => setImmediate(() => follow(ctx)));
      ctx.win.on('closed', () => close(ctx));
    });
  });
};