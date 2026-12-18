// Electron shell: a window onto the hub's UI. Native notifications and tray come with M2/M3.
const { app, BrowserWindow, shell } = require('electron');

const HUB = process.env.HARNESS_HUB || 'http://127.0.0.1:7800';

app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 1100, height: 800, backgroundColor: '#0e1014', title: 'Harness',
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  win.loadURL(HUB);
  // Links leave the app for the system browser; the window only ever shows the hub.
  const external = url => { if (/^https?:\/\//.test(url)) shell.openExternal(url); };
  win.webContents.setWindowOpenHandler(({ url }) => { external(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(HUB)) { e.preventDefault(); external(url); } });
});

app.on('window-all-closed', () => app.quit());
