const { app } = require('electron');

// Runs in an isolated world inside the page
function hints() {
  let focused = document.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
  if (focused?.isContentEditable || focused?.matches('input, textarea, select, iframe')) return false;

  const selector = 'a[href], button, input:not([type=hidden]), textarea, select, summary, [role=button], [role=link], [role=tab], [onclick]';
  const found = [];
  const collect = root => {
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) collect(el.shadowRoot);
      if (!el.matches(selector) || el.disabled) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
      if (getComputedStyle(el).visibility === 'hidden') continue;
      const x = Math.min(innerWidth - 1, Math.max(0, r.left + Math.min(r.width / 2, 10)));
      const y = Math.min(innerHeight - 1, Math.max(0, r.top + r.height / 2));
      const top = el.getRootNode().elementFromPoint(x, y);
      if (top && (el === top || el.contains(top))) found.push({ el, r });
    }
  };
  collect(document);
  if (!found.length) return false;

  const keys = 'asdfghjklqwertyuiopzxcvbnm';
  // All labels are the same length, so none is the start of another
  const long = found.length > keys.length;
  const layer = document.createElement('div');
  layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647';
  const items = found.slice(0, keys.length * keys.length).map(({ el, r }, i) => {
    const label = long ? keys[Math.floor(i / keys.length)] + keys[i % keys.length] : keys[i];
    const badge = document.createElement('span');
    badge.textContent = label.toUpperCase();
    badge.style.cssText = 'position:fixed;padding:1px 4px;border-radius:4px;background:#ffd84d;color:#111;border:1px solid #111;font:bold 11px/14px monospace;'
      + `left:${Math.max(0, r.left)}px;top:${Math.max(0, r.top)}px`;
    layer.append(badge);
    return { el, label, badge };
  });
  document.documentElement.append(layer);

  let typed = '';
  const stop = () => {
    layer.remove();
    window.aetherHints = null;
    for (const name of ['scroll', 'resize', 'mousedown']) removeEventListener(name, stop, true);
  };
  for (const name of ['scroll', 'resize', 'mousedown']) addEventListener(name, stop, true);

  window.aetherHints = key => {
    if (key === 'Escape') { stop(); return false; }
    typed = key === 'Backspace' ? typed.slice(0, -1) : typed + key.toLowerCase();
    const matches = items.filter(item => item.label.startsWith(typed));
    if (!matches.length) { typed = typed.slice(0, -1); return true; }
    items.forEach(item => { item.badge.style.display = item.label.startsWith(typed) ? '' : 'none'; });
    if (matches.length > 1 || matches[0].label !== typed) return true;
    const { el } = matches[0];
    stop();
    if (el.matches('textarea, select, input:not([type=button]):not([type=submit]):not([type=checkbox]):not([type=radio]):not([type=reset])')) el.focus();
    else el.click();
    return false;
  };
  return true;
}

module.exports = ({ windows }) => {
  app.on('web-contents-created', (e, wc) => {
    let active = false;
    const run = code => wc.executeJavaScriptInIsolatedWorld(996, [{ code }], true);

    const press = key => run(`Boolean(window.aetherHints?.(${JSON.stringify(key)}))`)
      .then(still => { if (!still) active = false; })
      .catch(() => { active = false; });

    wc.on('did-start-navigation', d => { if (d.isMainFrame) active = false; });

    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      if (active) {
        if (input.control || input.meta) { active = false; press('Escape'); return; }
        if (input.key === 'Escape' || input.key === 'Backspace' || /^[a-z]$/i.test(input.key)) {
          event.preventDefault();
          press(input.key);
        }
        return;
      }
      if (!input.alt || input.control || input.meta || input.code !== 'KeyF') return;
      if (![...windows].some(c => c.tabs.some(t => t.view?.webContents === wc))) return;
      active = true;
      run(`(${hints})()`).then(started => { active = started; }).catch(() => { active = false; });
    });
  });
};