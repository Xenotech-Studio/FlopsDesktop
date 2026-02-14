const { app, BrowserWindow } = require('electron');
const path = require('path');

// 是否打开开发者工具侧边栏
const OPEN_DEV_TOOLS = false;

let mainWindow;

function createWindow() {
    mainWindow = new BrowserWindow({
        width: OPEN_DEV_TOOLS ? 1600 : 1200,  // 有侧边栏时更宽
        height: 800,
        minWidth: 400,    // 最小宽度（可选）
        minHeight: 300,   // 最小高度（可选）
        webPreferences: {
        nodeIntegration: true,
        },
    });

    // 加载 React 打包的文件
    mainWindow.loadURL('http://localhost:3000');

    if (OPEN_DEV_TOOLS) {
        mainWindow.webContents.openDevTools();
    }

    mainWindow.on('closed', () => {
        mainWindow = null;
    });
}

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
    }
});
