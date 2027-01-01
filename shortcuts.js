const { app } = require('electron');

module.exports = ({ windows, createTab, closeTab, select, actions }) => {
  const activeTab = ctx => ctx.tabs.find(t => t.id === ctx.activeId);
  // Same order as on screen: this Space only, pinned tabs first
  const visible = ctx => ctx.tabs.filter(t => t.spaceId === ctx.spaceId)
    .sort((a, b) => Boolean(b.pinned) - Boolean(a.pinned));

  function focusPage(ctx) {
    setImmediate(() => {
      if (ctx.closed) return;
      const tab = activeTab(ctx);
      const view = ctx.covers?.get(tab?.id) || (!tab?.error && tab?.view);
      (view ? view.webContents : ctx.win.webContents).focus();
    });
  }

  function show(ctx, tab) {
    if (!tab) return;
    select(ctx, tab.id);
    focusPage(ctx);
  }

  function step(ctx, direction) {
    const list = visible(ctx);
    const index = list.findIndex(t => t.id === ctx.activeId);
    show(ctx, list[(index + direction + list.length) % list.length]);
  }

  function newTab(ctx) {
    createTab(ctx);
    focusPage(ctx);
  }

  function close(ctx) {
    const tab = activeTab(ctx);
    if (!tab) return;
    const list = visible(ctx);
    const index = list.indexOf(tab);
    // The last tab in a Space is replaced with a new one, so the window stays open
    if (list.length < 2) createTab(ctx);
    else select(ctx, (list[index + 1] || list[index - 1]).id);
    closeTab(ctx, tab.id);
    focusPage(ctx);
  }

  function reopen(ctx) {
    const closed = ctx.closedTabs || [];
    const index = closed.map(c => c.spaceId).lastIndexOf(ctx.spaceId);
    if (index === -1) return;
    const [entry] = closed.splice(index, 1);
    createTab(ctx, entry.url);
    if (entry.pinned) {
      Object.assign(activeTab(ctx), { pinned: true, keep: true });
      actions.ready(ctx);
    }
    focusPage(ctx);
  }

  function addressBar(ctx) {
    ctx.win.webContents.focus();
    ctx.win.webContents.executeJavaScript(`{
      const address = document.getElementById('address');
      address.focus();
      address.select();
    }`).catch(() => {});
  }

  function history(ctx, direction) {
    const nav = activeTab(ctx)?.view?.webContents.navigationHistory;
    if (direction < 0 && nav?.canGoBack()) nav.goBack();
    if (direction > 0 && nav?.canGoForward()) nav.goForward();
  }

  function shortcut(input) {
    const { key, code, control, meta, shift, alt } = input;
    if (alt && !control && !meta && !shift) {
      if (key === 'ArrowLeft') return ctx => history(ctx, -1);
      if (key === 'ArrowRight') return ctx => history(ctx, 1);
    }
    if (alt || !(control || meta)) return null;
    if (key === 'Tab' && control) return ctx => step(ctx, shift ? -1 : 1);
    const letter = key.toLowerCase();
    if (letter === 't') return shift ? reopen : newTab;
    if (shift) return null;
    if (letter === 'w') return close;
    if (letter === 'l') return addressBar;
    const digit = /^Digit([1-9])$/.exec(code);
    if (!digit) return null;
    return ctx => {
      const list = visible(ctx);
      show(ctx, digit[1] === '9' ? list[list.length - 1] : list[Number(digit[1]) - 1]);
    };
  }

  // Remembers what was open, so tabs closed by any method can be reopened
  function track(ctx) {
    const now = new Map(ctx.tabs.map(t => [t.id, {
      url: t.view?.webContents.getURL() || t.url, spaceId: t.spaceId || ctx.spaceId, pinned: Boolean(t.pinned)
    }]));
    ctx.closedTabs ||= [];
    for (const [id, entry] of ctx.openTabs || []) {
      if (!now.has(id)) ctx.closedTabs.push(entry);
    }
    ctx.closedTabs = ctx.closedTabs.slice(-25);
    ctx.openTabs = now;
  }

  app.on('web-contents-created', (e, wc) => {
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const run = shortcut(input);
      if (!run) return;
      const ctx = [...windows].find(c => c.win.webContents === wc
        || c.win.contentView.children.some(v => v.webContents === wc));
      if (!ctx) return;
      event.preventDefault(); // also stops the menu shortcut from firing a second time
      setImmediate(() => { if (!ctx.closed) run(ctx); });
    });

    wc.on('did-finish-load', () => {
      const ctx = [...windows].find(c => c.win.webContents === wc);
      if (!ctx || ctx.shortcutsHooked) return;
      ctx.shortcutsHooked = true;
      const send = wc.send.bind(wc);
      wc.send = (channel, ...args) => {
        if (channel === 'state') track(ctx);
        send(channel, ...args);
      };
    });
  });
};