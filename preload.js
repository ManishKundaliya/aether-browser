const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('browser', {
  send: (name, arg) => ipcRenderer.send('action', name, arg),
  on: (channel, callback) => {
    if (['state', 'download', 'suggestions', 'focus-address'].includes(channel)) {
      ipcRenderer.on(channel, (e, data) => callback(data));
    }
  }
});