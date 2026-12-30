const $ = id => document.getElementById(id);
const tabElements = new Map();
const downloadElements = new Map();
let shownTab = null, typing = false, suggestions = [], selected = -1;

if (!window.browser) {
  document.body.textContent = 'Aether could not load preload.js. Check that it is in the same folder as main.js.';
  throw new Error('preload.js did not load');
}
const send = (name, arg) => window.browser.send(name, arg);

for (const id of ['new', 'back', 'forward', 'reload', 'home', 'star']) $(id).onclick = () => send(id);
$('retry').onclick = () => send('reload');
$('engine').onchange = () => send('engine', $('engine').value);

function drawSuggestions() {
  $('suggest').replaceChildren(...suggestions.map((item, i) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = i === selected ? 'selected' : '';
    const title = document.createElement('span');
    const url = document.createElement('small');
    title.textContent = item.title || item.url;
    url.textContent = item.url;
    row.append(title, url);
    row.onmousedown = e => { e.preventDefault(); go(item.url); };
    return row;
  }));
  $('suggest').hidden = !suggestions.length;
  send('drop', suggestions.length * 32);
}

function closeSuggestions() {
  suggestions = [];
  selected = -1;
  drawSuggestions();
}

function go(text) {
  typing = false;
  closeSuggestions();
  send('go', text);
  $('address').blur();
}

$('form').onsubmit = e => {
  e.preventDefault();
  go(suggestions[selected]?.url || $('address').value);
};
$('address').oninput = () => { typing = true; send('suggest', $('address').value); };
$('address').onfocus = () => $('address').select();
$('address').onblur = () => { typing = false; closeSuggestions(); };
$('address').onkeydown = e => {
  if (e.key === 'Escape') closeSuggestions();
  if (!suggestions.length || !['ArrowDown', 'ArrowUp'].includes(e.key)) return;
  e.preventDefault();
  const step = e.key === 'ArrowDown' ? 1 : -1;
  selected = selected < 0 && step < 0 ? suggestions.length - 1 : (selected + step + suggestions.length) % suggestions.length;
  drawSuggestions();
};

window.browser.on('suggestions', ({ text, items }) => {
  if (!typing || text !== $('address').value) return;
  suggestions = items;
  selected = -1;
  drawSuggestions();
});

function makeTab(id) {
  const el = document.createElement('div');
  el.className = 'tab';
  const title = document.createElement('span');
  const close = document.createElement('button');
  close.textContent = '×';
  close.title = 'Close tab';
  close.onclick = e => { e.stopPropagation(); send('close', id); };
  el.onclick = () => send('switch', id);
  el.append(title, close);
  $('tabs').append(el);
  tabElements.set(id, el);
  return el;
}

window.browser.on('state', ({ tabs, activeId, bookmarks, engine }) => {
  for (const [id, el] of tabElements) {
    if (!tabs.some(t => t.id === id)) { el.remove(); tabElements.delete(id); }
  }
  for (const tab of tabs) {
    const el = tabElements.get(tab.id) || makeTab(tab.id);
    el.classList.toggle('active', tab.id === activeId);
    el.title = tab.title;
    el.firstChild.textContent = (tab.loading ? '◌ ' : '') + tab.title;
  }
  $('engine').value = engine;
  $('bookmarks').hidden = !bookmarks.length;
  $('bookmarks').replaceChildren(...bookmarks.map(b => {
    const button = document.createElement('button');
    button.textContent = b.title;
    button.title = b.url;
    button.onclick = () => go(b.url);
    return button;
  }));
  const current = tabs.find(t => t.id === activeId);
  if (!current) return;
  if (shownTab !== activeId) {
    shownTab = activeId;
    typing = false;
    if (suggestions.length) closeSuggestions();
  }
  if (!typing) $('address').value = current.url;
  $('star').classList.toggle('on', current.starred);
  $('back').disabled = !current.back;
  $('forward').disabled = !current.forward;
  $('error').hidden = !current.error;
  if (current.error) {
    $('error-url').textContent = current.error.url;
    $('error-message').textContent = 'Check the address and your connection. Details: ' + current.error.message;
  }
});

window.browser.on('focus-address', () => $('address').focus());

function showBar(open) {
  $('downloads').hidden = !open;
  send('bar', open);
}
$('dismiss').onclick = () => showBar(false);
const size = bytes => (bytes / 1048576).toFixed(1) + ' MB';

window.browser.on('download', d => {
  let row = downloadElements.get(d.id);
  if (!row) {
    row = document.createElement('div');
    row.className = 'download';
    const info = document.createElement('div');
    info.append(document.createElement('strong'), document.createElement('progress'), document.createElement('small'));
    row.append(info, document.createElement('button'));
    $('list').prepend(row);
    downloadElements.set(d.id, row);
    showBar(true);
  }
  const [name, progress, status] = row.firstChild.children;
  const button = row.lastChild;
  const running = d.state === 'progressing';
  const done = d.state === 'completed';
  name.textContent = d.name;
  progress.hidden = !running;
  if (d.total) { progress.max = d.total; progress.value = d.received; }
  status.textContent = running ? size(d.received) + (d.total ? ' of ' + size(d.total) : '')
    : done ? 'Download complete'
    : d.state === 'cancelled' ? 'Cancelled' : 'Download interrupted';
  button.hidden = d.state === 'cancelled';
  button.textContent = done ? 'Show in folder' : 'Cancel';
  button.onclick = () => send(done ? 'show' : 'cancel', d.id);
});

send('ready');