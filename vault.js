const { app, ipcMain, session, dialog } = require('electron');
const fs = require('fs');
const path = require('path');
const { fileURLToPath, pathToFileURL } = require('url');

const VAULT_URL = pathToFileURL(path.join(__dirname, 'library.html')).href + '#snapshots';
const dataFile = (...parts) => path.join(app.getPath('userData'), ...parts);
const readJSON = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
const readIndex = () => readJSON(dataFile('snapshots.json'), []);
const writeIndex = list => fs.writeFileSync(dataFile('snapshots.json'), JSON.stringify(list));
const pageFile = id => dataFile('snapshots', id + '.json');

// Runs inside the web page and returns plain text blocks only, never HTML
function extract() {
  const length = el => el.innerText.length;
  const best = [...document.querySelectorAll('article, main, [role=main]')].sort((a, b) => length(b) - length(a))[0];
  const root = best && length(best) > 500 ? best : document.body;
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

  let blocks = [...root.querySelectorAll(selector)]
    .filter(el => !unwanted(el))
    .map(el => ({ tag: el.tagName.toLowerCase(), text: el.innerText.trim() }))
    .filter(block => block.text);
  if (blocks.reduce((sum, b) => sum + b.text.length, 0) < 300) {
    blocks = root.innerText.split(/\n+/).map(text => ({ tag: 'p', text: text.trim() })).filter(b => b.text);
  }

  let size = 0;
  return blocks.filter(b => (size += b.text.length) <= 300000);
}

async function favicon(wc, url) {
  if (!/^https?:/i.test(url || '')) return '';
  try {
    const res = await wc.session.fetch(url, { signal: AbortSignal.timeout(3000) });
    const type = res.headers.get('content-type') || '';
    const bytes = Buffer.from(await res.arrayBuffer());
    if (!res.ok || !type.startsWith('image/') || bytes.length > 100000) return '';
    return `data:${type};base64,${bytes.toString('base64')}`;
  } catch { return ''; }
}

module.exports = ({ windows, actions, contents, createTab, select }) => {
  let saving = false;
  let fresh = null; // which snapshot to highlight, and in which tab
  const tell = (ctx, message) => dialog.showMessageBox(ctx.win, { type: 'info', message });

  function isVaultOrSettings(tab) {
    try {
      const url = new URL(tab.view?.webContents.getURL() || tab.url);
      return url.protocol === 'file:' && fileURLToPath(url) === path.join(__dirname, 'library.html')
        && (url.hash === '#settings' || url.hash.startsWith('#snapshots'));
    } catch { return false; }
  }

  function showVault(ctx, id) {
    const existing = ctx.tabs.find(t => t.spaceId === ctx.spaceId && isVaultOrSettings(t));
    if (!existing) {
      createTab(ctx, VAULT_URL);
    } else {
      // A sleeping tab simply loads the Vault when it wakes
      if (!existing.view) Object.assign(existing, { url: VAULT_URL, saved: null });
      select(ctx, existing.id);
    }
    const tab = ctx.tabs.find(t => t.id === ctx.activeId);
    const wc = tab?.view?.webContents;
    if (!wc) return;
    fresh = { id, wcId: wc.id };
    wc.focus();
    if (!existing) return; // a new page reads the list as it loads
    if (wc.isLoading()) wc.once('did-finish-load', () => wc.send('vault-saved'));
    else wc.send('vault-saved');
  }

  actions.snapshot = async ctx => {
    if (ctx.incognito) return tell(ctx, 'Snapshots are turned off in Incognito windows.');
    const wc = contents(ctx);
    const url = wc?.getURL();
    if (!url || !/^https?:/i.test(url)) return tell(ctx, 'Open a web page first.');
    if (saving) return;
    saving = true;
    try {
      const tab = ctx.tabs.find(t => t.id === ctx.activeId);
      const title = wc.getTitle() || url;
      const blocks = await wc.executeJavaScriptInIsolatedWorld(998, [{ code: `(${extract})()` }]);
      if (!blocks.length) throw new Error('No readable text was found on this page.');
      const icon = await favicon(wc, tab?.favicon);
      const words = blocks.reduce((sum, b) => sum + b.text.split(/\s+/).length, 0);
      const entry = {
        id: String(Date.now()), url, title, favicon: icon, time: Date.now(),
        domain: new URL(url).hostname, minutes: Math.max(1, Math.round(words / 225))
      };
      fs.mkdirSync(dataFile('snapshots'), { recursive: true });
      fs.writeFileSync(pageFile(entry.id), JSON.stringify(blocks));
      // Saving the same address again replaces the older copy
      const list = readIndex();
      list.filter(s => s.url === url).forEach(s => fs.rmSync(pageFile(s.id), { force: true }));
      writeIndex([entry, ...list.filter(s => s.url !== url)]);
      if (!ctx.closed) showVault(ctx, entry.id);
    } catch (err) {
      if (!ctx.closed) tell(ctx, 'Could not save this page: ' + err.message);
    } finally {
      saving = false;
    }
  };

  const go = actions.go;
  actions.go = (ctx, text) => {
    if (!ctx.incognito && /^aether:\/\/snapshots$/i.test(String(text).trim())) return actions.library(ctx, 'snapshots');
    return go(ctx, text);
  };

  ipcMain.handle('vault', (e, type, id) => {
    let file = '';
    try { file = fileURLToPath(e.senderFrame.url); } catch { return null; }
    if (file !== path.join(__dirname, 'library.html') || e.sender.session !== session.defaultSession) return null;
    const list = readIndex();
    if (type === 'list') {
      const highlight = fresh?.wcId === e.sender.id ? fresh.id : null;
      if (highlight) fresh = null; // highlight it only once
      return list.map(s => ({ ...s, fresh: s.id === highlight }));
    }
    const entry = list.find(s => s.id === id && /^\d+$/.test(id));
    if (!entry) return null;
    if (type === 'read') return { ...entry, blocks: readJSON(pageFile(id), []) };
    if (type === 'delete') {
      fs.rmSync(pageFile(id), { force: true });
      writeIndex(list.filter(s => s.id !== id));
      return true;
    }
    return null;
  });

  app.whenReady().then(() => session.defaultSession.registerPreloadScript({
    type: 'frame', filePath: path.join(__dirname, 'vault-preload.js')
  }));

  app.on('web-contents-created', (e, wc) => {
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !(input.control || input.meta) || !input.shift || input.key.toLowerCase() !== 's') return;
      const ctx = [...windows].find(c => c.win.webContents === wc || c.tabs.some(t => t.view?.webContents === wc));
      if (!ctx) return;
      event.preventDefault();
      actions.snapshot(ctx);
    });

    wc.on('did-finish-load', () => {
      const ctx = [...windows].find(c => c.win.webContents === wc);
      if (!ctx || ctx.incognito) return;
      wc.insertCSS(`#form #address { padding-right: 136px; } #form #zoom { right: 72px; }
        #snap { position: absolute; right: 36px; top: 2px; display: grid; place-items: center; color: var(--muted); }`);
      wc.executeJavaScript(`{
        const b = document.createElement('button');
        b.id = 'snap'; b.type = 'button'; b.title = 'Save for offline reading (Ctrl+Shift+S)';
        b.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m-5-5 5 5 5-5M5 20h14"/></svg>';
        b.onclick = () => window.browser.send('snapshot');
        document.getElementById('form').append(b);
      }`).catch(err => console.error(err.message));
    });
  });
};