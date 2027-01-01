const { contextBridge, ipcRenderer } = require('electron');

const isFilePage = location.protocol === 'file:';
const isLibrary = isFilePage && location.pathname.endsWith('/library.html');

// Preconnect when a link or saved page is hovered or focused
if (isFilePage) {
  const warm = e => {
    const link = e.target.closest?.('a[href^="http"]');
    const row = isLibrary && e.target.closest?.('.row');
    const url = link ? link.href : row?.querySelector('small')?.textContent;
    if (url?.startsWith('http')) ipcRenderer.send('warm', url);
  };
  window.addEventListener('mouseover', warm);
  window.addEventListener('focusin', warm);
}

function el(tag, text, style) {
  const node = document.createElement(tag);
  node.textContent = text;
  node.style.cssText = style || '';
  return node;
}

function addPerfCard() {
  const card = el('div', '', 'margin-top:24px;padding:18px 20px;border-radius:16px;border:1px solid #ffffff12;background:#ffffff08');
  const readout = el('p', 'Measuring…', 'margin:6px 0 12px;color:#8f97b0');
  const button = el('button', 'Flush Cache & Hibernated Views');
  card.append(el('strong', 'Live performance'), readout, button);
  document.querySelector('main').append(card);

  const show = async flush => {
    card.hidden = location.hash !== '#settings';
    if (card.hidden || document.hidden) return;
    const [data, perf] = await Promise.all([ipcRenderer.invoke('library', 'get'), ipcRenderer.invoke('perf', flush)]);
    if (!data || !perf) return;
    readout.textContent = `${data.memory.open} active and ${data.memory.asleep} hibernated tabs in this window. ` +
      `About ${perf.mb} MB of RAM for all of Aether (${perf.processes} web views).`;
  };
  button.onclick = async () => {
    button.disabled = true;
    await ipcRenderer.invoke('library', 'freeMemory');
    await show(true);
    button.disabled = false;
  };
  window.addEventListener('hashchange', () => show());
  setInterval(show, 2000);
  show();
}

if (isLibrary) {
  contextBridge.exposeInMainWorld('library', (name, arg) => ipcRenderer.invoke('library', name, arg));

  window.addEventListener('DOMContentLoaded', () => {
    addPerfCard();
    if (!process.argv.includes('--aether-private')) return;
    document.head.append(el('style', '#save { display: none !important; } section input, section select { pointer-events: none; opacity: .45; }'));
    document.querySelector('main').prepend(el('p',
      'Private window: history, downloads and sessions are hidden, and settings can’t be changed.',
      'padding:12px 16px;margin-bottom:16px;border-radius:12px;background:#322857'));
  });
}