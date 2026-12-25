const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ttTurnierDesktop', {
  isWindows: process.platform === 'win32',
  loadTournamentStorage: () => ipcRenderer.sendSync('tt-turnier:load-storage'),
  saveTournamentStorage: (snapshot) => ipcRenderer.sendSync('tt-turnier:save-storage', snapshot),
  getAppVersion: () => ipcRenderer.invoke('tt-turnier:get-app-version'),
  fetchPublicHtml: (url) => ipcRenderer.invoke('tt-turnier:fetch-public-html', url),
  checkForUpdate: (releaseNotesUrl) => ipcRenderer.invoke('tt-turnier:check-for-update', releaseNotesUrl),
  openExternal: (url) => ipcRenderer.invoke('tt-turnier:open-external', url),
  openCurrentAppFolder: () => ipcRenderer.invoke('tt-turnier:open-current-app-folder'),
  installPortableUpdate: () => ipcRenderer.invoke('tt-turnier:install-portable-update'),
  onPortableUpdateProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('tt-turnier:portable-update-progress', listener);
    return () => ipcRenderer.removeListener('tt-turnier:portable-update-progress', listener);
  },
});
