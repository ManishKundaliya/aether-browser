const { ipcRenderer } = require('electron');

if (location.protocol === 'file:' && location.pathname.endsWith('/library.html')) {
  window.addEventListener('DOMContentLoaded', async () => {
    const config = await ipcRenderer.invoke('focus-config');
    if (!config) return;
    const make = (tag, props) => Object.assign(document.createElement(tag), props);
    const card = make('form', {});
    card.style.cssText = 'display:grid;gap:10px;margin-top:24px;padding:18px 20px;border-radius:16px;border:1px solid #ffffff12;background:#ffffff08';
    const sites = make('textarea', { rows: 4, value: config.sites.join('\n'), placeholder: 'e.g., reddit.com, youtube.com' });
    sites.style.cssText = 'font:inherit;color:inherit;background:#171b29;border:1px solid #ffffff17;border-radius:10px;padding:10px';
    const minutes = make('input', { type: 'number', min: 1, max: 240, value: config.minutes });
    const button = make('button', { textContent: 'Save' });
    card.append(make('strong', { textContent: 'Focus Timer' }),
      make('small', { textContent: 'Blocked sites, one per line' }), sites,
      make('small', { textContent: 'Custom session length in minutes' }), minutes, button);
    card.onsubmit = async e => {
      e.preventDefault();
      const saved = await ipcRenderer.invoke('focus-config', { sites: sites.value, minutes: minutes.value });
      sites.value = saved.sites.join('\n');
      button.textContent = 'Saved';
      setTimeout(() => { button.textContent = 'Save'; }, 1500);
    };
    document.querySelector('main').append(card);
    const show = () => { card.style.display = location.hash === '#settings' ? 'grid' : 'none'; };
    window.addEventListener('hashchange', show);
    show();
  });
}