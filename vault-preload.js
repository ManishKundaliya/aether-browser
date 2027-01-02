const { ipcRenderer } = require('electron');

if (location.protocol === 'file:' && location.pathname.endsWith('/library.html')) {
  window.addEventListener('DOMContentLoaded', () => {
    const make = (tag, text = '', className = '') => Object.assign(document.createElement(tag), { textContent: text, className });
    const button = (text, run) => Object.assign(make('button', text), { onclick: run });

    document.head.append(make('style', `
      html[data-vault] main { display: none; }
      html[data-vault] nav a.on { background: none; color: #8f97b0; }
      html[data-vault] nav a[href="#snapshots"] { background: #818cf82e; color: #e6e9f5; }
      #vault { flex: 1; min-width: 0; max-width: 760px; margin: 0 auto; padding: 36px 24px; }
      #vault > input { width: 100%; margin-bottom: 14px; }
      #vault article { font: 18px/1.75 Georgia, serif; overflow-wrap: anywhere; }
      #vault article > * { margin: 0 0 1em; white-space: pre-wrap; }
      #vault article li { margin-left: 1.2em; }
      #vault blockquote { padding-left: 16px; border-left: 3px solid #818cf8; color: #b9c0dc; }
      #vault pre { padding: 14px; border-radius: 12px; background: #ffffff0a; font-size: 14px; }
      #vault .tools { display: flex; gap: 8px; margin-bottom: 24px; }
      #vault canvas { width: 18px; height: 18px; flex-shrink: 0; }
      #vault .row.fresh { border-radius: 10px; animation: pulse 1.2s ease-out 2; }
      @keyframes pulse { from { background: #818cf855; box-shadow: 0 0 0 2px #818cf8; } to { background: transparent; box-shadow: 0 0 0 2px transparent; } }
      #vault-toast { position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); padding: 10px 18px; border-radius: 99px; background: #4f46e5; }
    `));

    const link = make('a');
    link.href = '#snapshots';
    link.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 7h16v13H4zM3 4h18v3H3zM10 11h4"/></svg>Snapshots';
    document.querySelector('nav').append(link);
    const vault = make('div');
    vault.id = 'vault';
    document.body.append(vault);

    function toast(text) {
      document.getElementById('vault-toast')?.remove();
      const note = make('div', text);
      note.id = 'vault-toast';
      note.setAttribute('role', 'status');
      document.body.append(note);
      setTimeout(() => note.remove(), 2500);
    }

    // Drawing on a canvas shows the saved icon without any network request
    function icon(data) {
      const canvas = make('canvas');
      canvas.width = canvas.height = 36;
      if (data) {
        const [head, body] = data.split(',');
        const bytes = Uint8Array.from(atob(body), c => c.charCodeAt(0));
        createImageBitmap(new Blob([bytes], { type: head.slice(5).split(';')[0] }))
          .then(image => canvas.getContext('2d').drawImage(image, 0, 0, 36, 36))
          .catch(() => {});
      }
      return canvas;
    }
    const details = s => `${s.domain}, saved ${new Date(s.time).toLocaleDateString()}, ${s.minutes} min read`;

    let turn = 0;
    async function render() {
      const current = ++turn;
      const [section, id] = location.hash.slice(1).split('/');
      const open = section === 'snapshots';
      document.documentElement.toggleAttribute('data-vault', open);
      vault.hidden = !open;
      vault.style.display = open ? '' : 'none';
      if (!open) return;
      document.title = 'Snapshots';

      if (id) {
        const page = await ipcRenderer.invoke('vault', 'read', id);
        if (current !== turn) return;
        const tools = make('div', '', 'tools');
        tools.append(button('← All snapshots', () => { location.hash = 'snapshots'; }));
        if (!page) return vault.replaceChildren(tools, make('p', 'This snapshot no longer exists.'));
        tools.append(button('Open live page', () => ipcRenderer.invoke('library', 'open', page.url)));
        const article = make('article');
        article.append(...page.blocks.map(b => make(b.tag, b.text)));
        vault.replaceChildren(tools, make('h1', page.title), make('small', details(page)), make('br'), article);
        return scrollTo(0, 0);
      }

      const snapshots = await ipcRenderer.invoke('vault', 'list') || [];
      if (current !== turn) return;
      const search = make('input');
      search.placeholder = 'Search snapshots';
      const card = make('div', '', 'card');
      const draw = () => {
        const query = search.value.toLowerCase();
        const rows = snapshots.filter(s => (s.title + ' ' + s.url).toLowerCase().includes(query)).map(s => {
          const row = make('div', '', s.fresh ? 'row fresh' : 'row');
          const info = make('div', s.title);
          info.append(make('small', details(s)));
          const remove = button('Delete', async () => {
            if (remove.textContent === 'Delete') return (remove.textContent = 'Confirm delete');
            await ipcRenderer.invoke('vault', 'delete', s.id);
            render();
          });
          row.append(icon(s.favicon), info, button('Read', () => { location.hash = 'snapshots/' + s.id; }), remove);
          return row;
        });
        card.replaceChildren(...(rows.length ? rows : [make('p', query ? 'No matches' : 'No snapshots yet', 'row')]));
        snapshots.forEach(s => { s.fresh = false; }); // don't pulse again while searching
      };
      search.oninput = draw;
      vault.replaceChildren(make('h1', 'Snapshots'), search, card);
      const saved = snapshots.some(s => s.fresh);
      draw();
      if (saved) {
        scrollTo(0, 0);
        toast('Snapshot saved');
      }
    }

    // Sent when a snapshot is saved while this tab is already open
    ipcRenderer.on('vault-saved', () => {
      if (location.hash === '#snapshots') render();
      else location.hash = 'snapshots';
    });

    // The library script retitles the page when it redraws, so set ours back
    new MutationObserver(() => {
      if (location.hash.startsWith('#snapshots') && document.title !== 'Snapshots') document.title = 'Snapshots';
    }).observe(document.querySelector('title'), { childList: true });
    window.addEventListener('hashchange', render);
    render();
  });
}