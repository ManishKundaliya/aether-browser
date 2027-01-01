const { app, ipcMain, session, safeStorage, webContents, Menu } = require('electron');
const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');

const BUILT_IN = [
  { id: 'system', name: 'System settings', mode: 'system' },
  { id: 'direct', name: 'Direct (no proxy)', mode: 'direct' }
];
const LABELS = { system: 'SYS', direct: 'DIRECT', fixed_servers: 'PROXY', pac_script: 'PAC' };

module.exports = ({ windows, actions }) => {
  const file = () => path.join(app.getPath('userData'), 'proxies.json');
  let data = null;
  const memory = new Map(); // passwords that can't be encrypted, kept until quit
  const sessions = new Set();

  function load() {
    if (data) return data;
    try { data = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch { data = null; }
    data = { activeId: data?.activeId || 'system', profiles: data?.profiles || [] };
    return data;
  }
  const save = () => fs.writeFileSync(file(), JSON.stringify(data));
  const all = () => [...BUILT_IN, ...load().profiles];
  const active = () => all().find(p => p.id === load().activeId) || BUILT_IN[0];
  const publicState = () => ({
    activeId: active().id,
    profiles: all().map(({ password, ...p }) => ({ ...p, hasPassword: Boolean(password || memory.has(p.id)) }))
  });

  async function apply(ses) {
    const p = active();
    const config = { mode: p.mode };
    if (p.mode === 'fixed_servers') Object.assign(config, { proxyRules: p.proxyRules, proxyBypassRules: p.proxyBypassRules });
    if (p.mode === 'pac_script') Object.assign(config, { pacScript: p.pacScript, proxyBypassRules: p.proxyBypassRules });
    await ses.setProxy(config);
    await ses.closeAllConnections(); // don't reuse connections made over the old route
  }

  // Stops WebRTC from sending traffic around a proxy
  const webrtc = wc => wc.setWebRTCIPHandlingPolicy(
    ['fixed_servers', 'pac_script'].includes(active().mode) ? 'disable_non_proxied_udp' : 'default');

  function showLabel() {
    const p = active();
    for (const ctx of windows) {
      ctx.win.webContents.executeJavaScript(`{
        const b = document.getElementById('route');
        if (b) { b.textContent = ${JSON.stringify(LABELS[p.mode])}; b.title = ${JSON.stringify('Network: ' + p.name)}; }
      }`).catch(() => {});
    }
  }

  async function use(id) {
    if (!all().some(p => p.id === id)) return;
    load().activeId = id;
    save();
    await Promise.all([...sessions].map(apply));
    webContents.getAllWebContents().forEach(webrtc);
    showLabel();
  }
  const report = err => console.error('Proxy:', err.message);

  actions.proxyProfiles = () => all();
  actions.setProxyProfile = id => use(id).catch(report);
  actions.proxyMenu = ctx => Menu.buildFromTemplate([
    ...all().map(p => ({
      label: p.name.replace(/&/g, '&&'), type: 'radio', checked: p.id === active().id,
      click: () => actions.setProxyProfile(p.id)
    })),
    { type: 'separator' },
    { label: 'Network settings', click: () => actions.library(ctx, 'settings') }
  ]).popup({ window: ctx.win });

  // host:port pairs named in a profile's proxy rules
  const servers = rules => String(rules || '').split(';').flatMap(part => part.replace(/^\s*\w+=/, '').split(','))
    .map(entry => {
      try {
        const url = new URL(entry.includes('://') ? entry.trim() : 'http://' + entry.trim());
        return { host: url.hostname, port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)) };
      } catch { return null; }
    }).filter(Boolean);

  let attempts = [];
  app.on('login', (event, wc, details, auth, callback) => {
    const p = active();
    if (!auth.isProxy || p.mode !== 'fixed_servers' || !p.username) return;
    if (!servers(p.proxyRules).some(s => s.host === auth.host && s.port === auth.port)) return;
    // Give up on a wrong password instead of retrying forever
    attempts = attempts.filter(time => Date.now() - time < 10000);
    if (attempts.length >= 20) return;
    let password = memory.get(p.id);
    try { password ||= safeStorage.decryptString(Buffer.from(p.password, 'base64')); } catch { return; }
    attempts.push(Date.now());
    event.preventDefault();
    callback(p.username, password);
  });

  function saveProfile(input) {
    const name = String(input.name || '').trim().slice(0, 40);
    const mode = input.mode;
    const proxyRules = String(input.proxyRules || '').trim();
    const pacScript = String(input.pacScript || '').trim();
    const username = String(input.username || '').trim();
    if (!name) throw new Error('Give the profile a name.');
    if (!['fixed_servers', 'pac_script'].includes(mode)) throw new Error('Choose a profile type.');
    if (mode === 'fixed_servers' && (!servers(proxyRules).length || proxyRules.includes('@'))) {
      throw new Error('Enter rules like socks5://127.0.0.1:9050, without a username or password in them.');
    }
    if (mode === 'pac_script' && !/^(https?|file):\/\//i.test(pacScript)) throw new Error('Enter the PAC file address.');
    if (username && /socks/i.test(proxyRules)) throw new Error('Chromium does not support SOCKS usernames and passwords.');

    const list = load().profiles;
    const old = list.find(p => p.id === input.id);
    const profile = {
      id: old?.id || 'p' + Date.now(), name, mode, proxyRules, pacScript, username,
      proxyBypassRules: String(input.proxyBypassRules || '').trim()
    };
    // A saved password is never carried over to a different server or user
    if (old && old.proxyRules === proxyRules && old.username === username) profile.password = old.password;
    else memory.delete(profile.id);
    if (input.password && username) {
      if (safeStorage.isEncryptionAvailable()) profile.password = safeStorage.encryptString(input.password).toString('base64');
      else memory.set(profile.id, String(input.password));
    }
    if (old) list[list.indexOf(old)] = profile;
    else list.push(profile);
    save();
    return profile.id;
  }

  ipcMain.handle('proxy-config', async (e, type, value) => {
    let page = '';
    try { page = fileURLToPath(e.senderFrame.url); } catch { return null; }
    if (page !== path.join(__dirname, 'library.html') || e.sender.session !== session.defaultSession) return null;
    try {
      let id, message = '';
      if (type === 'save') {
        id = saveProfile(value);
        if (active().id === id) await use(id);
        message = 'Saved.';
      } else if (type === 'use') {
        await use(value);
        id = value;
        message = 'Now using this profile.';
      } else if (type === 'delete') {
        load().profiles = load().profiles.filter(p => p.id !== value);
        memory.delete(value);
        await use(active().id);
      } else if (type === 'test') {
        const url = new URL(/^https?:\/\//i.test(value) ? value : 'https://' + value).href;
        message = `${new URL(url).host} → ${await session.defaultSession.resolveProxy(url)}`;
      }
      return { ...publicState(), id, message };
    } catch (err) {
      return { ...publicState(), message: err.message, failed: true };
    }
  });

  const track = ses => { sessions.add(ses); apply(ses).catch(report); };
  app.on('session-created', ses => { if (app.isReady()) track(ses); });
  app.whenReady().then(() => {
    track(session.defaultSession);
    session.defaultSession.registerPreloadScript({ type: 'frame', filePath: path.join(__dirname, 'proxy-preload.js') });
  });

  app.on('web-contents-created', (e, wc) => {
    webrtc(wc);
    wc.on('did-finish-load', () => {
      if (![...windows].some(c => c.win.webContents === wc)) return;
      wc.executeJavaScript(`{
        const b = document.createElement('button');
        b.id = 'route'; b.style.cssText = 'font-size:11px;font-weight:600;white-space:nowrap';
        b.onclick = () => window.browser.send('proxyMenu');
        document.getElementById('menu').before(b);
      }`).then(showLabel).catch(report);
    });
  });
};