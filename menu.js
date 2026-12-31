(() => {
  const strip = document.getElementById('tabs');
  const bar = document.createElement('div');
  Object.assign(bar.style, {
    position: 'fixed', left: '0', top: '89px', height: '3px', width: '0', opacity: '0',
    background: 'linear-gradient(90deg, #6366f1, #a78bfa)', pointerEvents: 'none'
  });
  document.body.append(bar);
  let current = [], wasLoading = false, shown = null;

  document.getElementById('menu').onclick = () => window.browser.send('library', 'settings');
  strip.oncontextmenu = e => {
    const index = [...strip.children].indexOf(e.target.closest('.tab'));
    if (current[index]) window.browser.send('tabMenu', current[index].id);
  };

  // Runs after renderer.js has drawn the tabs
  window.browser.on('state', ({ tabs, activeId }) => {
    current = tabs;
    tabs.forEach((tab, i) => { strip.children[i].style.opacity = tab.asleep ? '0.5' : ''; });
    const loading = Boolean(tabs.find(t => t.id === activeId)?.loading);
    if (loading && (!wasLoading || shown !== activeId)) {
      Object.assign(bar.style, { transition: 'none', width: '8%', opacity: '1' });
      bar.getBoundingClientRect();
      Object.assign(bar.style, { transition: 'width 8s cubic-bezier(.1, .7, .2, 1)', width: '85%' });
    } else if (!loading && wasLoading) {
      const sameTab = shown === activeId;
      Object.assign(bar.style, { transition: sameTab ? 'width .2s, opacity .3s .2s' : 'none', width: '100%', opacity: '0' });
    }
    wasLoading = loading;
    shown = activeId;
  });
})();