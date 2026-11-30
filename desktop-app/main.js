const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, nativeImage, dialog } = require('electron');
const path = require('path');
const fs = require('fs');

const DEFAULT_SERVER_URL = 'http://localhost:3000';
const CONFIG_FILE = path.join(app.getPath('userData'), 'feuerstein-config.json');

let mainWindow = null;
let tray = null;
let isQuitting = false;

const BUNDLED_CONFIG_FILE = path.join(__dirname, 'server-config.json');

function readConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    }
    if (fs.existsSync(BUNDLED_CONFIG_FILE)) {
      const bundled = JSON.parse(fs.readFileSync(BUNDLED_CONFIG_FILE, 'utf8'));
      if (bundled && bundled.serverUrl) {
        return { serverUrl: bundled.serverUrl, silentPrint: false };
      }
    }
  } catch (_e) {}
  return { serverUrl: DEFAULT_SERVER_URL, silentPrint: false };
}

function writeConfig(cfg) {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  } catch (_e) {}
}

function getAdminUrl(baseUrl) {
  const clean = String(baseUrl || DEFAULT_SERVER_URL).trim().replace(/\/+$/, '');
  return clean.endsWith('/admin') ? clean : `${clean}/admin`;
}

// Inline small red-gold PNG/SVG tray icon so no external icon binary is needed
function createTrayIcon() {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
      <rect width="32" height="32" rx="8" fill="#c8281c"/>
      <path d="M16 5C16 5 23 11.5 23 18C23 22 20 25 16 25C12 25 9 22 9 18C9 14 11.5 11 13 9.5C12.8 11.5 14 13 15 13.5C14.5 10.5 16 5 16 5Z" fill="#fbbf24"/>
    </svg>
  `;
  const dataUrl = 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
  return nativeImage.createFromDataURL(dataUrl);
}

function createWindow() {
  const cfg = readConfig();
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 960,
    minHeight: 640,
    title: 'Pizzeria Feuerstein – Bestell-App & Speisekarten-Terminal',
    icon: createTrayIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  loadDashboard(cfg.serverUrl);

  mainWindow.webContents.on('did-fail-load', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.loadFile(path.join(__dirname, 'connect.html'));
    }
  });

  // Hide to System Tray on close so orders are never missed!
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
      if (Notification.isSupported()) {
        new Notification({
          title: 'Pizzeria Feuerstein läuft im Hintergrund',
          body: 'Die App bleibt aktiv und meldet sich sofort bei neuen Bestellungen.',
        }).show();
      }
    }
  });

  buildAppMenu();
}

function loadDashboard(serverUrl) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.loadURL(getAdminUrl(serverUrl));
}

function buildAppMenu() {
  const cfg = readConfig();
  const template = [
    {
      label: 'Pizzeria Feuerstein',
      submenu: [
        {
          label: 'Bestell-Terminal neu laden',
          accelerator: 'CmdOrCtrl+R',
          click: () => loadDashboard(readConfig().serverUrl),
        },
        {
          label: 'Server-Adresse ändern...',
          click: () => {
            if (mainWindow) mainWindow.loadFile(path.join(__dirname, 'connect.html'));
          },
        },
        {
          label: 'Direkter Bon-Druck (ohne Dialog)',
          type: 'checkbox',
          checked: Boolean(cfg.silentPrint),
          click: (menuItem) => {
            const c = readConfig();
            c.silentPrint = menuItem.checked;
            writeConfig(c);
          },
        },
        { type: 'separator' },
        {
          label: 'Immer im Vordergrund',
          type: 'checkbox',
          checked: false,
          click: (menuItem) => {
            if (mainWindow) mainWindow.setAlwaysOnTop(menuItem.checked);
          },
        },
        { type: 'separator' },
        {
          label: 'App komplett beenden',
          accelerator: 'CmdOrCtrl+Q',
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ],
    },
    {
      label: 'Ansicht',
      submenu: [
        { role: 'togglefullscreen', label: 'Vollbild' },
        { role: 'zoomIn', label: 'Vergrößern' },
        { role: 'zoomOut', label: 'Verkleinern' },
        { role: 'resetZoom', label: 'Standardgröße' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createTray() {
  tray = new Tray(createTrayIcon());
  tray.setToolTip('Pizzeria Feuerstein – Bestell-App (Aktiv)');
  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Bestell-Terminal öffnen',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    {
      label: 'Server-Adresse ändern',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.loadFile(path.join(__dirname, 'connect.html'));
        }
      },
    },
    { type: 'separator' },
    {
      label: 'Beenden',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(contextMenu);
  tray.on('double-click', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

// ============================================================
// WINORDER LOCAL BRIDGE (works with ALL WinOrder versions!)
// ============================================================
function detectWinOrderIncomingFolders() {
  const progData = process.env.PROGRAMDATA || 'C:\\ProgramData';
  const baseDir = path.join(progData, 'PixelPlanet');
  const found = [];

  try {
    if (fs.existsSync(baseDir)) {
      const entries = fs.readdirSync(baseDir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isDirectory() || !ent.name.toLowerCase().startsWith('winorder')) continue;
        const inc = path.join(baseDir, ent.name, 'EShop', 'Incoming');
        const eshop = path.join(baseDir, ent.name, 'EShop');
        if (fs.existsSync(inc)) {
          found.push(inc);
        } else if (fs.existsSync(eshop)) {
          found.push(inc);
        }
      }
    }
  } catch (_e) {}

  // Also check standard version paths explicitly
  const versions = ['WinOrder10', 'WinOrder9', 'WinOrder8', 'WinOrder7', 'WinOrder6', 'WinOrder5', 'WinOrder'];
  for (const v of versions) {
    const inc = path.join(baseDir, v, 'EShop', 'Incoming');
    if (fs.existsSync(inc) && !found.includes(inc)) {
      found.push(inc);
    }
  }
  return found;
}

ipcMain.handle('winorder-detect-folder', () => {
  const found = detectWinOrderIncomingFolders();
  return { found, best: found[0] || '' };
});

ipcMain.handle('winorder-pick-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'WinOrder EShop\\Incoming Ordner auswählen',
    defaultPath: process.env.PROGRAMDATA ? path.join(process.env.PROGRAMDATA, 'PixelPlanet') : 'C:\\ProgramData',
    properties: ['openDirectory'],
  });
  if (result.canceled || !result.filePaths || !result.filePaths[0]) {
    return { canceled: true, folder: '' };
  }
  return { canceled: false, folder: result.filePaths[0] };
});

ipcMain.handle('winorder-get-config', () => {
  const cfg = readConfig();
  return {
    enabled: Boolean(cfg.winorderBridgeEnabled),
    incomingDir: cfg.winorderIncomingDir || '',
    localWebserverUrl: cfg.winorderLocalUrl || '',
  };
});

ipcMain.handle('winorder-set-config', (_ev, next) => {
  const cfg = readConfig();
  cfg.winorderBridgeEnabled = Boolean(next && next.enabled);
  cfg.winorderIncomingDir = String((next && next.incomingDir) || '').trim();
  cfg.winorderLocalUrl = String((next && next.localWebserverUrl) || '').trim();
  writeConfig(cfg);
  return {
    enabled: cfg.winorderBridgeEnabled,
    incomingDir: cfg.winorderIncomingDir,
    localWebserverUrl: cfg.winorderLocalUrl,
  };
});

ipcMain.handle('winorder-export-order', async (_ev, payload) => {
  const cfg = readConfig();
  const orderNumber = String((payload && payload.orderNumber) || `ORD-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '');
  const xmlContent = String((payload && payload.xmlContent) || '');
  const targetDir = String((payload && payload.incomingDir) || cfg.winorderIncomingDir || '').trim();
  const targetUrl = String((payload && payload.localWebserverUrl) || cfg.winorderLocalUrl || '').trim();

  if (!xmlContent) {
    return { ok: false, error: 'Keine XML-Bestelldaten erhalten.' };
  }

  const results = [];
  if (targetDir) {
    try {
      if (!fs.existsSync(targetDir)) {
        fs.mkdirSync(targetDir, { recursive: true });
      }
      const uniqueName = `Feuerstein-${orderNumber}-${Date.now()}`;
      const tmpFile = path.join(targetDir, `${uniqueName}.tmp`);
      const finalFile = path.join(targetDir, `${uniqueName}.xml`);
      fs.writeFileSync(tmpFile, xmlContent, 'utf8');
      fs.renameSync(tmpFile, finalFile);
      results.push(`Datei gespeichert: ${finalFile}`);
    } catch (err) {
      return { ok: false, error: `Fehler beim Schreiben in ${targetDir}: ${err.message}` };
    }
  }

  if (targetUrl) {
    try {
      const resp = await fetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/xml; charset=utf-8' },
        body: xmlContent,
      });
      if (!resp.ok) {
        return { ok: false, error: `WinOrder Webserver Fehler (HTTP ${resp.status})` };
      }
      results.push(`An ${targetUrl} gesendet`);
    } catch (err) {
      return { ok: false, error: `WinOrder Webserver nicht erreichbar (${targetUrl}): ${err.message}` };
    }
  }

  if (results.length === 0) {
    return { ok: false, error: 'Bitte zuerst den WinOrder EShop\\Incoming Ordner auswählen.' };
  }
  return { ok: true, details: results.join(' | ') };
});

// IPC Handlers
ipcMain.handle('get-server-url', () => readConfig().serverUrl || DEFAULT_SERVER_URL);

ipcMain.handle('set-server-url', (_ev, newUrl) => {
  const cfg = readConfig();
  cfg.serverUrl = String(newUrl || DEFAULT_SERVER_URL).trim();
  writeConfig(cfg);
  loadDashboard(cfg.serverUrl);
  return cfg.serverUrl;
});

ipcMain.on('notify-new-order', (_ev, payload) => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.flashFrame(true);
    mainWindow.focus();
  }
  if (Notification.isSupported()) {
    const n = new Notification({
      title: payload?.title || 'Neue Bestellung bei Pizzeria Feuerstein!',
      body: payload?.body || 'Bitte im Bestell-Terminal annehmen.',
      urgency: 'critical',
    });
    n.on('click', () => {
      if (mainWindow) {
        mainWindow.show();
        mainWindow.focus();
      }
    });
    n.show();
  }
});

ipcMain.on('print-receipt', (ev) => {
  const cfg = readConfig();
  const win = BrowserWindow.fromWebContents(ev.sender);
  if (!win) return;
  win.webContents.print(
    {
      silent: Boolean(cfg.silentPrint),
      printBackground: false,
    },
    (success, failureReason) => {
      if (!success && failureReason && failureReason !== 'cancelled') {
        dialog.showErrorBox('Druckfehler', `Bon konnte nicht gedruckt werden: ${failureReason}`);
      }
    }
  );
});

app.whenReady().then(() => {
  createWindow();
  createTray();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else if (mainWindow) mainWindow.show();
  });
});

app.on('before-quit', () => {
  isQuitting = true;
});
