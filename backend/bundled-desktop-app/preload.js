const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('feuersteinDesktop', {
  isDesktopApp: true,
  notifyNewOrder: (payload) => ipcRenderer.send('notify-new-order', payload),
  printReceipt: () => ipcRenderer.send('print-receipt'),
  getServerUrl: () => ipcRenderer.invoke('get-server-url'),
  setServerUrl: (url) => ipcRenderer.invoke('set-server-url', url),
  // WinOrder Local Bridge (EShop\Incoming folder & localhost/sendorder)
  detectWinOrderFolder: () => ipcRenderer.invoke('winorder-detect-folder'),
  pickWinOrderFolder: () => ipcRenderer.invoke('winorder-pick-folder'),
  getWinOrderBridge: () => ipcRenderer.invoke('winorder-get-config'),
  setWinOrderBridge: (cfg) => ipcRenderer.invoke('winorder-set-config', cfg),
  exportOrderToWinOrder: (payload) => ipcRenderer.invoke('winorder-export-order', payload),
});
