const { app, ipcMain, session, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const ENGINES = {
  duckduckgo: 'https://duckduckgo.com',
  brave: 'https://search.brave.com',
  google: 'https://www.google.com'
};

function destination(text) {
  const input = String(text || '').trim();
  if (!input || input.startsWith('aether:')) return null;
  if (/^https?:\/\//i.test(input)) return input;
  if (/^[^\s/?#@]+\.[a-z]{2,}(:\d+)?([/?#]\S*)?$/i.test(input)) return 'https://' + input;
  if (/^(localhost|(\d{1,3}\.){3}\d{1,3})(:\d+)?([/?#]\S*)?$/i.test(input)) return null;
  let engine;
  try { engine = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8')).engine; } catch { /* default */ }
  return ENGINES[engine] || ENGINES.duckduckgo;
}

module.exports = () => {
  // Covers the normal session and every Incognito session
  const noSpellcheck = ses => ses.setSpellCheckerEnabled(false);
  app.on('session-created', noSpellcheck);
  app.whenReady().then(() => noSpellcheck(session.defaultSession));

  // Prepended, so the connection starts before main.js calls loadURL
  ipcMain.prependListener('action', (e, name, text) => {
    if (name !== 'go') return;
    const win = BrowserWindow.fromWebContents(e.sender);
    const url = destination(text);
    if (!win || !url) return;
    const privateView = win.contentView.children
      .find(v => v.webContents && v.webContents.session !== session.defaultSession);
    const ses = privateView ? privateView.webContents.session : session.defaultSession;
    try { ses.preconnect({ url: new URL(url).origin, numSockets: 2 }); } catch { /* not a valid address */ }
  });
};