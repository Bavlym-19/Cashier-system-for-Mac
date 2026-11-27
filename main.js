'use strict';
const { app, BrowserWindow, ipcMain, dialog, Menu, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { PosDB } = require('./src/db');
const { createHandlers } = require('./src/handlers');
const { SyncClient } = require('./src/sync');
const { DEFAULT_SERVER_URL } = require('./src/config');

let win = null;
let db = null;
let session = null;

const env = {
  getSession: () => session,
  setSession: (s) => { session = s; },

  async printHTML(html, printer) {
    const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
    try {
      await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
      await new Promise((resolve, reject) => {
        w.webContents.print(
          { silent: !!printer, deviceName: printer || undefined, printBackground: true, margins: { marginType: 'none' } },
          (ok, reason) => (ok || reason === 'cancelled' ? resolve() : reject(new Error('فشلت الطباعة: ' + reason)))
        );
      });
    } finally {
      w.destroy();
    }
  },

  async listPrinters() {
    const list = await win.webContents.getPrintersAsync();
    return list.map((p) => ({ name: p.name, isDefault: !!p.isDefault }));
  },

  async saveText(defaultName, text) {
    const r = await dialog.showSaveDialog(win, { defaultPath: defaultName, filters: [{ name: 'CSV', extensions: ['csv'] }] });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, text, 'utf8');
    return r.filePath;
  },

  async pickText() {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'CSV', extensions: ['csv', 'txt'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    return fs.readFileSync(r.filePaths[0], 'utf8');
  },

  async pickSavePath(defaultName) {
    const r = await dialog.showSaveDialog(win, { defaultPath: defaultName, filters: [{ name: 'POS Backup', extensions: ['db'] }] });
    return r.canceled ? null : r.filePath;
  },
};

function createWindow() {
  win = new BrowserWindow({
    width: 1366,
    height: 820,
    minWidth: 1024,
    minHeight: 640,
    title: 'نظام الكاشير',
    backgroundColor: '#f4f6f8',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.maximize();
  win.loadFile(path.join(__dirname, 'src', 'renderer', 'index.html'));
  // أي رابط خارجي يتفتح في المتصفح وليس داخل التطبيق
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file://')) e.preventDefault(); });
  win.on('closed', () => { win = null; });
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { role: 'editMenu' },
    { label: 'عرض', submenu: [{ role: 'togglefullscreen' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }] },
  ]));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

  app.whenReady().then(() => {
    db = new PosDB(path.join(app.getPath('userData'), 'pos.db'));
    env.sync = new SyncClient(db);
    env.defaultServerUrl = process.env.POS_SERVER_URL || DEFAULT_SERVER_URL;
    env.sync.start();
    const { invoke } = createHandlers(db, env);
    ipcMain.handle('rpc', (_e, channel, args) => invoke(channel, args));
    buildMenu();
    createWindow();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });

  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('before-quit', () => { try { env.sync?.stop(); db?.close(); } catch { /* ignore */ } });
}
