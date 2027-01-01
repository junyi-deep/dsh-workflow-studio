const { contextBridge, ipcRenderer } = require('electron')
if (process.isMainFrame)
  contextBridge.exposeInMainWorld('dshDesktop', {
    protocolVersion: 1,
    browser: {
      acquire: (workspace) => ipcRenderer.invoke('studio:acquire', workspace),
      release: (lease) => ipcRenderer.invoke('studio:release', lease),
      onOpenRequested(lease, listener) {
        const notify = (_, id, url) => {
          if (id === lease) listener(url)
        }
        ipcRenderer.on('browser.openRequested', notify)
        return () => ipcRenderer.off('browser.openRequested', notify)
      },
    },
  })
