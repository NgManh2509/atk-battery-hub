const { app, BrowserWindow, Tray, Menu, nativeImage } = require('electron');
const { execFile } = require('child_process');
const { pollAtkBattery } = require('./atk');

app.disableHardwareAcceleration();

function promoteTrayIconOnWindows() {
    if (process.platform !== 'win32') return;
    const psScript = `
        Get-ChildItem 'HKCU:\\Control Panel\\NotifyIconSettings' -ErrorAction SilentlyContinue | ForEach-Object {
            $p = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue
            if ($p.ExecutablePath -like '*atk-battery*' -or $p.ExecutablePath -eq '${process.execPath.replace(/'/g, "''")}') {
                Set-ItemProperty -Path $_.PSPath -Name 'IsPromoted' -Value 1 -Type DWord -ErrorAction SilentlyContinue
            }
        }
    `;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { windowsHide: true }, () => {});
}

const NAP_MS = 2 * 60 * 1000;
const POLL_INTERVAL_MS = 30 * 1000;

let tray = null;
let lastReading = null;
let lastReadingAt = 0;
let isOffline = true;

const iconCache = new Map();

async function createNumberTrayIcon(capacity, charging, offline) {
    const text = offline || capacity == null ? '--' : String(capacity);
    const color = '#000000';

    const cacheKey = `mouse_svg_v1|${text}|${color}`;
    if (iconCache.has(cacheKey)) {
        return iconCache.get(cacheKey);
    }

    const fontSize = text.length >= 3 ? 13 : 17;

    // SVG 32x32: Icon chuột bên trái (x: 1..9.5) + khoảng trống + Số % bên phải (tâm x: 23)
    const svgString = `
    <svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
      <g stroke="${color}" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <rect x="1" y="6" width="8.5" height="20" rx="4.25" />
        <line x1="1" y1="13.5" x2="9.5" y2="13.5" />
        <line x1="5.25" y1="8.5" x2="5.25" y2="12" />
      </g>
      <text
        x="23"
        y="16.5"
        text-anchor="middle"
        dominant-baseline="central"
        fill="${color}"
        font-family="Segoe UI, Arial, sans-serif"
        font-weight="900"
        font-size="${fontSize}"
      >${text}</text>
    </svg>`.trim();

    const drawScript = `
    new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = 32; c.height = 32;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0, 32, 32);
        resolve(c.toDataURL('image/png'));
      };
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(${JSON.stringify(svgString)});
    })
  `;

    const win = new BrowserWindow({
        width: 32,
        height: 32,
        show: false,
        webPreferences: { offscreen: true },
    });

    try {
        await win.loadURL('data:text/html,<html><body></body></html>');
        const dataUrl = await win.webContents.executeJavaScript(drawScript);
        const img = nativeImage.createFromDataURL(dataUrl);
        iconCache.set(cacheKey, img);
        return img;
    } finally {
        if (!win.isDestroyed()) win.destroy();
    }
}

async function updateTaskbar() {
    const cap = lastReading ? lastReading.capacity : null;
    const charging = lastReading ? lastReading.charging : false;
    const name = (lastReading && lastReading.product) || 'Attack Shark R1';

    const icon = await createNumberTrayIcon(cap, charging, isOffline);

    let statusLine = 'Chưa kết nối / Đang tắt';
    if (!isOffline && lastReading) {
        const voltageText = lastReading.voltageMv ? ` (${lastReading.voltageMv} mV)` : '';
        statusLine = charging
            ? `⚡ Đang sạc: ${cap}%${voltageText}`
            : `🖱️ Pin: ${cap}%${voltageText}`;
    } else if (isOffline && lastReading) {
        statusLine = `💤 Đang ngủ hoặc tắt (Lần cuối: ${cap}%)`;
    }

    if (!tray) {
        tray = new Tray(icon);
        tray.on('click', () => checkBattery(true));
        promoteTrayIconOnWindows();
    } else {
        tray.setImage(icon);
    }

    tray.setToolTip(`${name}\n${statusLine}`);
    tray.setContextMenu(
        Menu.buildFromTemplate([
            { label: name, enabled: false },
            { label: statusLine, enabled: false },
            { type: 'separator' },
            { label: 'Làm mới ngay', click: () => checkBattery(true) },
            {
                label: 'Khởi động cùng Windows',
                type: 'checkbox',
                checked: app.getLoginItemSettings().openAtLogin,
                click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }),
            },
            { type: 'separator' },
            { label: 'Thoát', click: () => app.quit() },
        ])
    );
}

let isPolling = false;
async function checkBattery(forceUsbScan = false) {
    if (isPolling) return;
    isPolling = true;
    try {
        const res = await pollAtkBattery({ forceUsbScan });

        if (res.status === 'online') {
            lastReading = res;
            lastReadingAt = Date.now();
            isOffline = false;
        } else if (res.status === 'disconnected') {
            isOffline = true;
        } else {
            const recentlyActive = lastReadingAt > 0 && (Date.now() - lastReadingAt) < NAP_MS;
            isOffline = !recentlyActive;
        }

        await updateTaskbar();
    } catch (err) {
        console.error('Lỗi cập nhật pin:', err.message);
    } finally {
        isPolling = false;
    }
}

app.whenReady().then(async () => {
    await updateTaskbar();
    await checkBattery(true);
    setInterval(() => checkBattery(false), POLL_INTERVAL_MS);
});

app.on('window-all-closed', () => { });