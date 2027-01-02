const { contextBridge, ipcRenderer } = require('electron');
const page = location.protocol === 'file:' ? location.pathname.split('/').pop() : '';

if (page === 'sidebar.html') {
  // The close button works even if the panel's own script has a problem
  window.addEventListener('click', e => {
    if (e.target.closest?.('#close')) ipcRenderer.send('ai-close');
  }, true);
  contextBridge.exposeInMainWorld('ai', request => ipcRenderer.invoke('ai', request));
}

if (page === 'library.html') {
  window.addEventListener('DOMContentLoaded', async () => {
    let config = await ipcRenderer.invoke('ai-config');
    if (!config) return;
    const make = (tag, props) => Object.assign(document.createElement(tag), props);
    const card = make('form', { id: 'ai-card' });
    card.style.cssText = 'display:grid;gap:10px;margin-top:24px;padding:18px 20px;border-radius:16px;border:1px solid #ffffff12;background:#ffffff08';
    const provider = make('select', {});
    for (const [value, label] of [['openai', 'OpenAI'], ['gemini', 'Gemini'], ['anthropic', 'Anthropic'], ['custom', 'Custom (OpenAI-compatible, e.g. Ollama)']]) {
      provider.add(new Option(label, value));
    }
    const model = make('input', {});
    const endpoint = make('input', { placeholder: 'Endpoint, e.g. http://localhost:11434/v1' });
    const key = make('input', { type: 'password', autocomplete: 'off' });
    const remove = make('button', { type: 'button', textContent: 'Remove saved key' });
    const status = make('small', {});
    const fill = () => {
      provider.value = config.provider;
      model.value = config.model;
      endpoint.value = config.endpoint;
      endpoint.hidden = config.provider !== 'custom';
      model.placeholder = { anthropic: 'Model, e.g. claude-haiku-5-5', custom: 'Model, e.g. llama3.2' }[config.provider]
        || 'Model name from your provider';
      key.value = '';
      key.placeholder = config.hasKey ? 'Key saved (type to replace)' : 'API key';
      remove.hidden = !config.hasKey;
    };
    const save = async extra => {
      config = await ipcRenderer.invoke('ai-config', {
        provider: provider.value, model: model.value, endpoint: endpoint.value, key: key.value, ...extra
      });
      fill();
      status.textContent = config.ready ? 'Saved. The sidebar is ready.' : 'Saved. Add the missing model or key.';
    };
    provider.onchange = () => {
      endpoint.hidden = provider.value !== 'custom';
      model.value = key.value = '';
      status.textContent = 'Enter a model and key, then click Save.';
    };
    card.onsubmit = e => { e.preventDefault(); save(); };
    remove.onclick = () => save({ removeKey: true, key: '' });
    card.append(make('strong', { textContent: 'AI Sidebar' }), provider, model, endpoint, key,
      make('button', { textContent: 'Save' }), remove, status);
    document.querySelector('main').append(card);
    fill();
    const show = () => { card.style.display = location.hash === '#settings' ? 'grid' : 'none'; };
    window.addEventListener('hashchange', show);
    show();
  });
}