const { contextBridge, ipcRenderer } = require('electron');

if (location.protocol === 'file:' && location.pathname.endsWith('/library.html')) {
  contextBridge.exposeInMainWorld('library', (name, arg) => ipcRenderer.invoke('library', name, arg));
}