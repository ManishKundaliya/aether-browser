const { ipcRenderer } = require('electron');

if (location.protocol === 'file:' && location.pathname.endsWith('/library.html')) {
  window.addEventListener('DOMContentLoaded', async () => {
    let state = await ipcRenderer.invoke('proxy-config');
    if (!state) return;
    const make = (tag, props) => Object.assign(document.createElement(tag), props);
    const field = placeholder => make('input', { placeholder, autocomplete: 'off' });
    const button = (textContent, onclick) => make('button', { type: 'button', textContent, onclick });

    const card = make('div', {});
    card.style.cssText = 'display:grid;gap:10px;margin-top:24px;padding:18px 20px;border-radius:16px;border:1px solid #ffffff12;background:#ffffff08';
    const pick = make('select', {});
    const name = field('Profile name');
    const mode = make('select', {});
    mode.add(new Option('Proxy server', 'fixed_servers'));
    mode.add(new Option('PAC script', 'pac_script'));
    const rules = field('Proxy rules, e.g. socks5://127.0.0.1:9050 or http=host:8080;https=host:8080');
    const pac = field('PAC file address');
    const bypass = field('Bypass list, e.g. *.local,192.168.0.0/16');
    const username = field('Username (optional, HTTP proxies only)');
    const password = make('input', { type: 'password', autocomplete: 'off' });
    const target = make('input', { value: 'https://example.com' });
    const status = make('small', {});
    status.setAttribute('role', 'status');
    const editor = make('div', {});
    editor.style.cssText = 'display:grid;gap:10px';

    const current = () => state.profiles.find(p => p.id === pick.value);
    const builtIn = () => ['system', 'direct'].includes(pick.value);
    function fill() {
      const p = current() || {};
      editor.style.display = builtIn() ? 'none' : 'grid';
      name.value = p.name || '';
      mode.value = p.mode === 'pac_script' ? 'pac_script' : 'fixed_servers';
      rules.value = p.proxyRules || '';
      pac.value = p.pacScript || '';
      bypass.value = p.proxyBypassRules || '';
      username.value = p.username || '';
      password.value = '';
      password.placeholder = p.hasPassword ? 'Password saved (type to replace)' : 'Password';
      remove.hidden = !current();
      useButton.disabled = !current();
      showType();
    }
    function showType() {
      rules.hidden = username.hidden = password.hidden = mode.value !== 'fixed_servers';
      pac.hidden = mode.value !== 'pac_script';
    }
    function draw(selected) {
      pick.replaceChildren(...state.profiles.map(p => new Option(p.name + (p.id === state.activeId ? ' (active)' : ''), p.id)),
        new Option('+ New profile', 'new'));
      pick.value = selected || state.activeId;
      fill();
    }
    async function run(type, value) {
      const result = await ipcRenderer.invoke('proxy-config', type, value);
      if (!result) return;
      state = result;
      if (type !== 'test' && !result.failed) draw(result.id);
      status.textContent = result.message;
    }

    const remove = button('Delete', () => run('delete', pick.value));
    const useButton = button('Use this profile', () => run('use', pick.value));
    pick.onchange = fill;
    mode.onchange = showType;
    editor.append(name, mode, rules, pac, bypass, username, password,
      button('Save', () => run('save', {
        id: pick.value, name: name.value, mode: mode.value, proxyRules: rules.value, pacScript: pac.value,
        proxyBypassRules: bypass.value, username: username.value, password: password.value
      })), remove);

    card.append(make('strong', { textContent: 'Network / Proxy' }),
      make('small', { textContent: 'This is proxy and PAC routing, not an encrypted VPN. A proxy operator may see your traffic, and DNS lookups or the AI sidebar may bypass it.' }),
      pick, useButton, editor, target,
      button('Test Proxy Resolution', () => run('test', target.value)), status);
    document.querySelector('main').append(card);
    draw();
    const show = () => { card.style.display = location.hash === '#settings' ? 'grid' : 'none'; };
    window.addEventListener('hashchange', show);
    show();
  });
}