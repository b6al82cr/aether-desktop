const { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, shell, screen, nativeImage, dialog, powerMonitor, net } = require('electron');
const fs = require('fs');
const path = require('path');
const { spawn, execFile, spawnSync } = require('child_process');
const { EDITION, EDITION_CONFIG, IS_ONE_EDITION } = require('./edition');
const { createQuitController } = require('./quit-controller');
const { classifyApp } = require('./app-policy');
const { deriveRuntimePolicy } = require('./runtime-policy');
const { createQqProfileAllocator, parseProcessInventory } = require('./qq-profile-allocation');
const {connectBluetoothDevice,closeBluetoothConnections}=require('./bluetooth-actions');
const { closeMuMu } = require('./mumu-lifecycle');
const { normalizeVersion, compareVersions, pickAsset, buildInstallScript } = require('./updater');
const qqProfileAllocator = createQqProfileAllocator();
let bluetoothActionBusy=false;
let qqActivationBusy=false;
let qqPrimaryActivationBusy=false;
let qqPrimaryWindow={hwnd:0,uin:'',at:0};
let qqPrewarm=null;
let qqPrewarmCommand=null;
let qqPrewarmReady=null;
let qqPrewarmPending=null;
let qqPrewarmFinish=null;
let wechatActivationPending=null;
let runtimePrefs = {};
const runtimeEnvironment = {onBattery:false,locked:false,suspended:false,fullscreen:false};
let runtimePolicy = deriveRuntimePolicy(runtimePrefs,runtimeEnvironment);
let perfPolicyKey = '';
const runtimePollTimes = new Map();

function runtimePollDue(key, interval) {
  if (!interval) return false;
  const now = Date.now();
  if(now-(runtimePollTimes.get(key) || 0)<interval) return false;
  runtimePollTimes.set(key,now); return true;
}
function updateRuntimePolicy() {
  runtimeEnvironment.fullscreen = fullscreenActive;
  const next=deriveRuntimePolicy(runtimePrefs,runtimeEnvironment);
  const changed=JSON.stringify(next)!==JSON.stringify(runtimePolicy);
  runtimePolicy=next;
  if(next.paused && notifWatch){const old=notifWatch;notifWatch=null;try{old.kill();}catch(error){}}
  const key=[next.perfEnabled,next.perfMs,next.temperatureMs,next.temperaturesEnabled].join(':');
  if(key!==perfPolicyKey){perfPolicyKey=key;stopPerfWatch();if(next.perfEnabled) startPerfWatch();}
  if(changed) for(const win of [dockWindow,widgetWindow]){
    if(win && !win.isDestroyed()) win.webContents.send('lumen:runtime-changed',next);
  }
}
function startPowerPolicy() {
  try{runtimeEnvironment.onBattery=powerMonitor.isOnBatteryPower();}catch(error){}
  for(const [event,key,value] of [['on-battery','onBattery',true],['on-ac','onBattery',false],['lock-screen','locked',true],['unlock-screen','locked',false],['suspend','suspended',true],['resume','suspended',false]]){
    powerMonitor.on(event,()=>{runtimeEnvironment[key]=value;runtimePollTimes.clear();updateRuntimePolicy();});
  }
  updateRuntimePolicy();
}

const CAPTURE_DESKTOP = process.argv.includes('--capture-desktop');
const CAPTURE_MODE = process.argv.includes('--capture') || CAPTURE_DESKTOP;
const CAPTURE_LAUNCHPAD = process.argv.includes('--capture-launchpad');
const DEBUG_SCAN = process.argv.includes('--debug-api');
const UI_LOCAL = path.join(__dirname, '..', 'desktop.html');
const UI_ROOT = path.join(__dirname, '..', '..', 'desktop.html');
const PACKAGED = fs.existsSync(UI_LOCAL);
const UI_FILE = PACKAGED ? UI_LOCAL : UI_ROOT;
const ICON_FILE = path.join(__dirname, '..', 'assets', 'icon.png');
const HELPER_SOURCE = path.join(__dirname, '..', 'assets', 'LumenWin32.exe');
const SYSTEM_HELPER_SOURCE = path.join(__dirname, '..', 'assets', EDITION_CONFIG.systemHelper || 'LumenSystem.exe');
const SHORTCUT_LOG = path.join(process.env.TEMP || '.', 'lumen-boot.log');

const APP_NAME = EDITION_CONFIG.productName;
const APP_ID = EDITION_CONFIG.appId;
app.setName(APP_NAME);
// One 使用独立 appId 与数据目录；Multi 保留 app.lumen.desktop 与 LumenDesktop，
// 这样旧版升级后主题、组件位置和 QQ 多开资料不丢。
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

const UPDATE_OWNER = 'b6al82cr';
const UPDATE_REPO = 'aether-desktop';
const UPDATE_API_URL = `https://api.github.com/repos/${UPDATE_OWNER}/${UPDATE_REPO}/releases/latest`;
const UPDATE_CHECK_INTERVAL = 6 * 60 * 60 * 1000;
const UPDATE_DOWNLOAD_TIMEOUT = 15 * 60 * 1000;
const UPDATE_IDLE_TIMEOUT = 60 * 1000;
const UPDATE_ALLOWED_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com'
]);

if (CAPTURE_MODE) {
  try {
    app.setPath('userData', path.join(process.env.TEMP || '.', `lumen-capture-profile-${EDITION}`));
  } catch (error) {}
} else {
  const userDataDir = PACKAGED ? EDITION_CONFIG.userDataDir : EDITION_CONFIG.devUserDataDir;
  const userDataPath = path.join(app.getPath('appData'), userDataDir);
  // One 首次启动复制当前 Multi 配置；Multi 未运行时复制最完整。
  if (PACKAGED && IS_ONE_EDITION && !fs.existsSync(userDataPath)) {
    const source = path.join(app.getPath('appData'), 'LumenDesktop');
    if (fs.existsSync(source)) {
      try {
        fs.cpSync(source, userDataPath, { recursive: true, force: true, errorOnExist: false });
      } catch (error) {
        try { fs.rmSync(userDataPath, { recursive: true, force: true }); } catch (cleanupError) {}
        try { bootLog(`one config copy failed: ${error && error.message ? error.message : error}`); } catch (logError) {}
      }
    }
  }
  try {
    app.setPath('userData', userDataPath);
  } catch (error) {}
}

process.on('uncaughtException', (error) => {
  try { bootLog(`uncaught exception: ${error && error.stack ? error.stack : error}`); } catch (inner) {}
});

process.on('unhandledRejection', (reason) => {
  try { bootLog(`unhandled rejection: ${reason && reason.stack ? reason.stack : reason}`); } catch (inner) {}
});

let dockWindow = null;
let widgetWindow = null;
let tray = null;
let isQuitting = false;

let updateCheckPromise = null;
let updateDownloadBusy = false;
let updateAutoTimer = null;
let updateStartTimer = null;
const updateState = {
  status: 'idle',
  available: false,
  currentVersion: app.getVersion(),
  latestVersion: '',
  assetName: '',
  assetUrl: '',
  assetSize: 0,
  pageUrl: '',
  checkedAt: 0,
  error: '',
  installable: PACKAGED && !process.env.PORTABLE_EXECUTABLE_DIR
};

let panelsOpen = false;
let panelsOpenedAt = 0;
let dockSmartTop = true;
let dockIsTop = false;
let lastDockTopAssertAt = 0;
let dockSuppressedUntil = 0;
let fullscreenActive = false;
let fullscreenChips = false;
let fullscreenBusy = false;
let fullscreenFailures = 0;
let fullscreenTimer = null;
let heartbeatTimer = null;

let taskbarHidden = false;
let taskbarGuardTimer = null;
let taskbarWatcherStarted = false;
const taskbarHelperJobs = new Set();
// 托盘/任务栏按钮点击期间必须让任务栏真实可见；watcher 每 350ms 压回会
// 把 UIA 刚要点击的托盘图标藏起来，导致 QQ/百度网盘唤醒失败。
let taskbarPauseUntil = 0;
let layerArea = null;

const heartbeats = { dock: 0, widgets: 0 };
const heartbeatStates = { dock: null, widgets: null };
const lastRecovery = { dock: 0, widgets: 0 };
const rendererErrors = { dock: [], widgets: [] };
let lastDockRects = [];
let lastDockRectsAt = 0;

let appScanCache = null;
let iconCache = null;
let notificationCache = [];
// 一键清空后，早于该时间的通知不再从 Windows 通知库/历史 toast 里重新加回来。
// 新通知的时间戳会大于它，仍会正常出现。
let notificationsClearedAt = 0;
let notifWatch = null;
let qqToastWatch = null;
const qqToastSeen = new Map();
const toastSeen = new Map();
// 用户点过的通知按 order|appId|title 记住 24 小时，避免 3s 轮询把已读通知又加回来。
const dismissedNotificationKeys = new Map();
function notificationItemKey(item) {
  return `${Number(item && item.order) || 0}|${String(item && item.appId) || ''}|${String(item && item.title) || ''}`;
}
function isNotificationDismissed(item) {
  const at = dismissedNotificationKeys.get(notificationItemKey(item));
  return Boolean(at) && Date.now() - at < 24 * 60 * 60 * 1000;
}
let notificationScanBusy = false;
let notificationTimer = null;
let notificationDbWatchTimer = null;
let notificationDbStampValue = '';
let attentionCache = [];
let attentionCacheAt = 0;
let attentionScanBusy = false;
let attentionTimer = null;

const rectSets = { dock: [], widgets: [] };
const ignoreStates = { dock: null, widgets: null };
let hitTestTimer = null;
let dockBottomTimer = null;
let widgetBottomTimer = null;
const bottomBusy = { dock: false, widgets: false };
let lastWidgetBottomAt = 0;
let floatingLeaveAt = 0;
let peekOpenState = false;
let peekLeaveAt = 0;
let autohideLeaveAt = 0;
let autohidePeekSent = false;
let floatingMenuOpen = false;
// 左下天气 / 右下时间靠近隐藏：主进程轮询光标，进入角落区域立即通知渲染层隐藏，
// 离开后延迟 500ms 再恢复，避免在边缘来回移动时闪烁。
const taskbarChipNear = { weather: false, clock: false };
const taskbarChipLeaveAt = { weather: 0, clock: 0 };
const TASKBAR_CHIP_ZONE = { width: 320, height: 110, leaveDelay: 500 };

let runningScanCache = { at: 0, names: [], visible: [] };
let runningScanBusy = false;
let windowScanCache = { at: 0, windows: [] };
let windowScanBusy = false;
let windowScanPromise = null;
let lastWindowScanWarnAt = 0;

function bootLog(message) {
  try {
    fs.appendFileSync(SHORTCUT_LOG, `${new Date().toISOString()} ${message}\n`);
  } catch (error) {}
}

// ---- 诊断日志 ------------------------------------------------------------
// 日志写在 userData/logs/lumen.log，2MB 轮转；导出时替换用户名与临时目录，避免把个人路径带出去。
const DIAG_LOG_MAX_BYTES = 2 * 1024 * 1024;
const diagLogLines = [];
let diagWatchTimer = null;
const diagHeartbeatAlert = { dock: 0, widgets: 0 };
let diagPanelAnomalyAt = 0;

function redactSensitive(value) {
  let text = String(value == null ? '' : value);
  try {
    const home = process.env.USERPROFILE || '';
    if (home) text = text.split(home).join('%USERPROFILE%');
    const appData = app.getPath('appData');
    if (appData) text = text.split(appData).join('%APPDATA%');
    const temp = process.env.TEMP || '';
    if (temp) text = text.split(temp).join('%TEMP%');
  } catch (error) {}
  return text.replace(/C:\\Users\\[^\\\s"']+/gi, 'C:\\Users\\<user>');
}

function diagLogDir() {
  try {
    return path.join(app.getPath('userData'), 'logs');
  } catch (error) {
    return path.join(process.env.TEMP || '.', 'lumen-logs');
  }
}

function diagLogFile() {
  return path.join(diagLogDir(), 'lumen.log');
}

function diagLog(level, scope, message) {
  const normalized = level === 'error' || level === 'warn' ? level : 'info';
  const line = `${new Date().toISOString()} [${normalized}] [${String(scope || 'app').slice(0, 40)}] ${redactSensitive(String(message == null ? '' : message).slice(0, 4000))}`;
  try {
    diagLogLines.push(line);
    if (diagLogLines.length > 300) diagLogLines.splice(0, diagLogLines.length - 300);
    const dir = diagLogDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = diagLogFile();
    try {
      if (fs.statSync(file).size > DIAG_LOG_MAX_BYTES) {
        const old = `${file}.1`;
        try { fs.rmSync(old, { force: true }); } catch (error) {}
        fs.renameSync(file, old);
      }
    } catch (error) {}
    fs.appendFileSync(file, `${line}\n`, 'utf8');
  } catch (error) {
    // 磁盘不可写时不能递归报错，只留内存缓冲供导出使用。
  }
  if (normalized === 'error') console.error(line);
}

// 命中测试每 15ms 跑一次，光标在 Dock/组件上移动会不断切换 ignore 状态。
// 同步写盘的高频日志会阻塞主进程，拖慢窗口消息处理并诱发系统光标闪烁；
// 这里按 scope 限流，既保留诊断信息又不影响交互。
const diagRateLast = new Map();
function diagLogRate(key, intervalMs, level, scope, message) {
  const now = Date.now();
  if (now - (diagRateLast.get(key) || 0) < intervalMs) return;
  diagRateLast.set(key, now);
  diagLog(level, scope, message);
}

function tailText(text, maxChars) {
  const value = String(text == null ? '' : text);
  if (value.length <= maxChars) return value;
  return `...(日志过长，仅保留最后 ${Math.round(maxChars / 1024)} KB)...\n${value.slice(-maxChars)}`;
}

function readDiagnosticLogText() {
  const chunks = [];
  for (const name of ['lumen.log.1', 'lumen.log']) {
    try {
      const text = fs.readFileSync(path.join(diagLogDir(), name), 'utf8');
      if (text) chunks.push(text);
    } catch (error) {}
  }
  return redactSensitive(tailText(chunks.join('\n'), 1500 * 1024));
}

function readBootLogText() {
  try {
    return redactSensitive(tailText(fs.readFileSync(SHORTCUT_LOG, 'utf8'), 256 * 1024));
  } catch (error) {
    return '';
  }
}

function diagnosticsSnapshot() {
  const now = Date.now();
  let area = layerArea;
  if (!area) {
    try { area = currentLayerArea(); } catch (error) {}
  }
  let displays = [];
  try {
    displays = screen.getAllDisplays().map(display => ({
      id: display.id,
      bounds: display.bounds,
      workArea: display.workArea,
      scaleFactor: display.scaleFactor
    }));
  } catch (error) {}
  let logs = { dir: diagLogDir(), file: diagLogFile(), writable: false };
  try {
    fs.mkdirSync(logs.dir, { recursive: true });
    logs.writable = fs.existsSync(logs.file);
  } catch (error) {}
  let helperAvailable = false;
  try { helperAvailable = Boolean(ensureSystemHelper()); } catch (error) {}
  return {
    generatedAt: new Date(now).toISOString(),
    app: {
      version: app.getVersion(),
      packaged: PACKAGED,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      arch: process.arch,
      pid: process.pid
    },
    system: {
      windows: process.getSystemVersion(),
      locale: app.getLocale()
    },
    displays,
    area,
    panelsOpen,
    dockIsTop,
    dockSmartTop,
    fullscreenActive,
    fullscreenChips,
    taskbarHidden,
    taskbar: {
      hidden: taskbarHidden,
      watcherStarted: taskbarWatcherStarted,
      guardActive: Boolean(taskbarGuardTimer),
      paused: taskbarAccessPaused()
    },
    ignoreStates: { ...ignoreStates },
    heartbeats: { ...heartbeats },
    heartbeatAges: {
      dock: heartbeats.dock ? now - heartbeats.dock : -1,
      widgets: heartbeats.widgets ? now - heartbeats.widgets : -1
    },
    heartbeatStates: JSON.parse(JSON.stringify(heartbeatStates)),
    rectSets: { dock: rectSets.dock.slice(), widgets: rectSets.widgets.slice() },
    lastDockRects: lastDockRects.slice(),
    lastRecovery: { ...lastRecovery },
    rendererErrors: {
      dock: rendererErrors.dock.length,
      widgets: rendererErrors.widgets.length
    },
    notificationCount: notificationCache.length,
    helperAvailable,
    deskwatch: {
      wanted: desktopIconWatchWanted,
      running: Boolean(desktopIconWatch)
    },
    logs,
    recentLog: diagLogLines.slice(-200)
  };
}

function startDiagnosticsWatch() {
  if (diagWatchTimer) clearInterval(diagWatchTimer);
  diagWatchTimer = setInterval(() => {
    const now = Date.now();
    ['dock', 'widgets'].forEach(key => {
      const last = heartbeats[key];
      if (!last) return;
      const age = now - last;
      if (age > 5000) {
        if (!diagHeartbeatAlert[key] || now - diagHeartbeatAlert[key] > 5000) {
          diagHeartbeatAlert[key] = now;
          diagLog('error', 'watchdog', `${key} 渲染层心跳丢失 ${age}ms`);
        }
      } else if (age < 1200 && diagHeartbeatAlert[key]) {
        diagHeartbeatAlert[key] = 0;
        diagLog('info', 'watchdog', `${key} 渲染层心跳恢复`);
      }
    });
    // 面板已打开但 Dock 层仍是穿透状态：这是“设置/启动台看得见点不动”的核心异常。
    if (panelsOpen && ignoreStates.dock === true && now - diagPanelAnomalyAt > 3000) {
      diagPanelAnomalyAt = now;
      diagLog('error', 'watchdog', '面板打开但 Dock 层仍为鼠标穿透（ignore=true），点击会落到桌面');
    }
  }, 1000);
}

function iconCacheFile() {
  return path.join(app.getPath('userData'), 'app-icon-cache.json');
}

function loadIconCache() {
  if (iconCache) return iconCache;
  try {
    iconCache = JSON.parse(fs.readFileSync(iconCacheFile(), 'utf8')) || {};
  } catch (error) {
    iconCache = {};
  }
  return iconCache;
}

function saveIconCache() {
  try {
    fs.writeFileSync(iconCacheFile(), JSON.stringify(iconCache), 'utf8');
  } catch (error) {}
}

async function listShortcutFiles(dir, recursive, includeExe) {
  const out = [];
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (recursive) out.push(...await listShortcutFiles(full, true, includeExe));
    } else if (/\.(lnk|url)$/i.test(entry.name) || (includeExe && /\.exe$/i.test(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function cleanShortcutName(value) {
  return String(value || '')
    .replace(/\.(lnk|url|exe)$/i, '')
    .replace(/\s*-\s*快捷方式$/, '')
    .replace(/^快捷方式\s*-\s*/, '')
    .trim();
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

// Windows 桌面图标会把图形缩放到格子大小；Shell 返回的 128px 图里经常带大量透明边，
// 直接塞进启动台就会显得特别小。这里裁掉透明边并按最大边缩放到 128px。
function trimIconData(dataUrl) {
  try {
    const image = nativeImage.createFromDataURL(dataUrl);
    if (!image || image.isEmpty()) return dataUrl;
    const size = image.getSize();
    if (!size.width || !size.height) return dataUrl;
    const bitmap = image.getBitmap();
    if (!bitmap || bitmap.length < size.width * size.height * 4) return dataUrl;
    let minX = size.width, minY = size.height, maxX = -1, maxY = -1;
    for (let y = 0; y < size.height; y++) {
      const row = y * size.width * 4;
      for (let x = 0; x < size.width; x++) {
        const index = row + x * 4;
        // 很多 Shell 图标带一层几乎透明的白底（alpha≈6）；阈值太低会把整张图算进边界，
        // 结果裁不掉留白。用 120 忽略仅 1px 的灰色/半透明描边，只保留真正可见的图形。
        if (bitmap[index + 3] <= 120) continue;
        // 老式图标经常把图形画在一整块不透明白色圆角底板上；把白色也当作留白，
        // 否则会裁成“白方块 + 小图标”，在启动台里看起来仍然很小。
        if (bitmap[index] > 235 && bitmap[index + 1] > 235 && bitmap[index + 2] > 235) continue;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    if (maxX < minX || maxY < minY) return dataUrl;
    const width = maxX - minX + 1;
    const height = maxY - minY + 1;
    if (minX <= 2 && minY <= 2 && width >= size.width - 4 && height >= size.height - 4) return dataUrl;
    const cropped = image.crop({ x: minX, y: minY, width, height });
    const scale = 128 / Math.max(width, height);
    const resized = cropped.resize({
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
      quality: 'best'
    });
    return resized.toDataURL();
  } catch (error) {
    return dataUrl;
  }
}

async function nativeIconData(path) {
  return new Promise(resolve => {
    const helper = ensureSystemHelper();
    if (!helper || !path) { resolve(''); return; }
    execFile(helper, ['icon', path], { windowsHide: true, timeout: 6000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error) { resolve(''); return; }
      const data = String(stdout || '').trim();
      resolve(data ? trimIconData(`data:image/png;base64,${data}`) : '');
    });
  });
}

// 少数应用的 exe 图标是“256px 画布 + 很小的图案”，启动台放大后仍发糊；
// 它们自己在 resources 里带了全画幅图标，按 exe 名显式指向，避免误选其他资源。
const ICON_RESOURCE_OVERRIDES = new Map([
  ['clash for windows.exe', ['resources/static/imgs/tray_normal.ico']]
]);

function iconResourceOverride(target) {
  const key = path.basename(String(target || '')).toLowerCase();
  const candidates = ICON_RESOURCE_OVERRIDES.get(key);
  if (!candidates) return '';
  for (const relative of candidates) {
    const candidate = path.join(path.dirname(String(target)), relative);
    try { if (fs.existsSync(candidate)) return candidate; } catch (error) {}
  }
  return '';
}

async function iconDataFor(lnk, target, iconHint) {
  const cache = loadIconCache();
  let stamp = '0';
  try {
    const stat = await fs.promises.stat(lnk);
    stamp = String(stat.mtimeMs);
  } catch (error) {}
  // 应用更新时 .lnk 的 mtime 可能不变，但目标 exe 的图标会变；本地盘目标把 mtime 一起纳入缓存键。
  let targetIsFile = false;
  if (target && target !== lnk && /^[a-z]:\\/i.test(target)) {
    try {
      const targetStat = await fs.promises.stat(target);
      if (targetStat.isFile()) {
        targetIsFile = true;
        stamp += `|${targetStat.mtimeMs}`;
      }
    } catch (error) {}
  }
  // 同一 Launcher.exe 承载多个游戏时，快捷方式自带的自定义 .ico 才是每个游戏的真实图标；
  // 这种图标优先于目标 exe 的默认图标。
  let hintStamp = '';
  let hintIsIcon = false;
  if (iconHint && /\.ico$/i.test(iconHint) && /^[a-z]:\\/i.test(iconHint)) {
    try {
      const hintStat = await fs.promises.stat(iconHint);
      if (hintStat.isFile()) {
        hintIsIcon = true;
        hintStamp = `|${hintStat.mtimeMs}`;
      }
    } catch (error) {}
  }
  const override = targetIsFile ? iconResourceOverride(target) : '';
  let overrideStamp = '';
  if (override) {
    try { overrideStamp = `|${(await fs.promises.stat(override)).mtimeMs}`; } catch (error) {}
  }
  // shelltarget3 让旧的 Clash 模糊图标缓存失效，并纳入资源图标自身的 mtime。
  const key = `${lnk}|${stamp}${hintIsIcon ? `|${iconHint}${hintStamp}` : ''}${override ? `|${override}${overrideStamp}` : ''}|shelltarget3`;
  // 过小的图标（部分开始菜单快捷方式只返回 16px 空白图）不直接复用，
  // 下一轮会重新尝试；正常图标走缓存。
  if (cache[key] && String(cache[key]).length >= 1000) {
    if (DEBUG_SCAN) bootLog(`icon cache hit ${lnk}`);
    const cached = trimIconData(cache[key]);
    if (cached !== cache[key]) cache[key] = cached;
    return cached;
  }
  let data = '';
  const overrideData = override ? await nativeIconData(override) : '';
  const hintData = hintIsIcon ? await nativeIconData(iconHint) : '';
  const targetData = targetIsFile ? await nativeIconData(target) : '';
  const iconArea = value => {
    if (!value) return 0;
    try {
      const size = nativeImage.createFromDataURL(value).getSize();
      return (size.width || 0) * (size.height || 0);
    } catch (error) {
      return 0;
    }
  };
  // 快捷方式自定义图标可能只有 32px；目标 exe 里常有 256px 版本。取像素更多的那个，
  // 避免 Clash 这类图标在启动台被放大后发糊。
  data = overrideData || (iconArea(targetData) > iconArea(hintData) ? targetData : (hintData || targetData));
  if (!data) data = await nativeIconData(lnk);
  if (!data) {
    try {
      if (DEBUG_SCAN) bootLog(`icon start ${lnk}`);
      // 不要对快捷方式目标做 existsSync：目标可能位于断开的网络共享，
      // 同步的 SMB 超时会把 Electron 主线程整段卡死（表现为全桌面无法点击）。
      const image = await app.getFileIcon(lnk, { size: 'large' });
      if (image && !image.isEmpty()) data = image.toDataURL();
      if (DEBUG_SCAN) bootLog(`icon done ${lnk} data=${data.length}`);
    } catch (error) {
      if (DEBUG_SCAN) bootLog(`icon failed ${lnk}: ${error && error.message}`);
    }
    // 快捷方式图标太小/为空时，改读目标 exe 的图标（本地盘才尝试，避免 SMB 卡死）。
    if ((!data || data.length < 1200) && targetIsFile) {
      try {
        const image = await app.getFileIcon(target, { size: 'large' });
        const fallback = image && !image.isEmpty() ? image.toDataURL() : '';
        if (fallback && fallback.length > data.length) data = fallback;
      } catch (error) {}
    }
  }
  if (data) {
    data = trimIconData(data);
    cache[key] = data;
  } else delete cache[key];
  return data;
}

// .url 快捷方式（InternetShortcut）在开始菜单/桌面也常见；只取 URL，
// 由渲染层判断是本机 exe、应用协议还是普通网页，避免把书签混进启动台。
async function readUrlShortcut(file) {
  try {
    const buffer = await fs.promises.readFile(file);
    let text = buffer[0] === 0xff && buffer[1] === 0xfe
      ? buffer.toString('utf16le')
      : buffer.toString('utf8');
    text = text.replace(/^\uFEFF/, '');
    const match = text.match(/^\s*URL\s*=\s*(.+?)\s*$/im);
    return match ? match[1] : '';
  } catch (error) {
    return '';
  }
}

// 多游戏启动器（如鹰角 Launcher.exe）真正显示窗口的往往是版本子目录里的另一个 exe。
// 只在同一目标被多个快捷方式引用时读取最新版本目录，取最大的非卸载器 exe 作为进程别名。
async function launcherProcessHints(target) {
  if (!target || !/^[a-z]:\\/i.test(target) || !/\.exe$/i.test(target)) return [];
  const dir = path.dirname(target);
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    return [];
  }
  const versions = entries
    .filter(entry => entry.isDirectory() && /^\d+(?:\.\d+)+$/.test(entry.name))
    .map(entry => entry.name)
    .sort((a, b) => {
      const left = a.split('.').map(Number);
      const right = b.split('.').map(Number);
      for (let index = 0; index < Math.max(left.length, right.length); index++) {
        const diff = (right[index] || 0) - (left[index] || 0);
        if (diff) return diff;
      }
      return 0;
    });
  if (!versions.length) return [];
  const latest = path.join(dir, versions[0]);
  let files;
  try {
    files = await fs.promises.readdir(latest, { withFileTypes: true });
  } catch (error) {
    return [];
  }
  const exes = [];
  for (const file of files) {
    if (!file.isFile() || !/\.exe$/i.test(file.name)) continue;
    if (/^(?:unins|uninstall|setup|update|updater|crash|reporter|repair)/i.test(file.name)) continue;
    try {
      const stat = await fs.promises.stat(path.join(latest, file.name));
      exes.push({ name: file.name.replace(/\.exe$/i, ''), size: stat.size });
    } catch (error) {}
  }
  exes.sort((a, b) => b.size - a.size);
  return exes.length ? [exes[0].name] : [];
}

async function scanPackagedApps() {
  try {
    const script = await fs.promises.readFile(path.join(__dirname, 'packaged-apps.ps1'), 'utf8');
    const text = await runPowerShell(script, 25000);
    const result = JSON.parse(text.replace(/^\uFEFF/, '').trim() || '[]');
    return (Array.isArray(result) ? result : [result]).filter(entry => entry && typeof entry.aumid === 'string' && /^[^!\\]+![^!\\]+$/.test(entry.aumid));
  } catch (error) {
    diagLog('warn', 'apps', '商店应用扫描失败', { message: String(error && error.message || error) });
    return [];
  }
}

async function packagedIconData(entry) {
  // Package executables often have the generic Win32 icon. Use the manifest's qualified logo first.
  if (entry.logoPath && /^[a-z]:\\/i.test(entry.logoPath)) {
    try {
      const stat = await fs.promises.stat(entry.logoPath);
      const key = `${entry.aumid}|${entry.logoPath}|${stat.mtimeMs}|package-logo2`;
      const cache = loadIconCache();
      if (cache[key]) return cache[key];
      const logo = nativeImage.createFromBuffer(await fs.promises.readFile(entry.logoPath));
      if (!logo.isEmpty()) return cache[key] = trimIconData(logo.toDataURL());
    } catch (error) {}
  }
  return await nativeIconData(entry.lnk) || await iconDataFor(entry.lnk, entry.target);
}

let appScanPending = null;
let appScanAt = 0;
async function scanApps(force) {
  if (appScanPending) return appScanPending;
  appScanPending = scanAppsImpl(force);
  try { return await appScanPending; } finally { appScanPending = null; }
}

async function scanAppsImpl(force) {
  if (appScanCache && !force && Date.now() - appScanAt < 60000) return appScanCache;
  if (force) appScanCache = null;

  const packagedPending = scanPackagedApps();
  const desktopDirs = [
    app.getPath('desktop'),
    path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop')
  ];
  const startDirs = [
    path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs'
  ];
  const desktopLinks = [...new Set((await Promise.all(desktopDirs.map(dir => listShortcutFiles(dir, false, true)))).flat())];
  const startLinks = [...new Set((await Promise.all(startDirs.map(dir => listShortcutFiles(dir, true, false)))).flat())];
  const sourceByLink = new Map();
  const groupByLink = new Map();
  desktopLinks.forEach(lnk => sourceByLink.set(lnk, 'desktop'));
  for (const dir of [...new Set(startDirs)]) {
    for (const lnk of await listShortcutFiles(dir, true, false)) {
      const rel = path.relative(dir, lnk);
      const parts = rel.split(path.sep);
      sourceByLink.set(lnk, parts.length > 1 ? 'start-sub' : 'start');
      // 记录开始菜单里的厂商/作品子目录，渲染层据此过滤系统工具目录，
      // 而不是把所有子目录应用（如 鹰角网络、明日方舟）一并丢掉。
      if (parts.length > 1) groupByLink.set(lnk, parts[0]);
    }
  }

  const seen = new Set();
  const entries = [];
  for (const lnk of [...desktopLinks, ...startLinks]) {
    const name = cleanShortcutName(path.basename(lnk));
    if (!name) continue;
    if (DEBUG_SCAN) bootLog(`scan lnk ${lnk}`);
    let shortcut = null;
    let url = '';
    let iconHint = '';
    if (/\.lnk$/i.test(lnk)) {
      try {
        shortcut = shell.readShortcutLink(lnk);
        if (shortcut && typeof shortcut.icon === 'string') iconHint = shortcut.icon;
      } catch (error) {}
    } else if (/\.url$/i.test(lnk)) {
      url = await readUrlShortcut(lnk);
    }
    // 桌面上直接下载的 .exe 也当作应用；.lnk 仍读取真实目标。
    const target = shortcut && typeof shortcut.target === 'string'
      ? shortcut.target
      : (/\.exe$/i.test(lnk) ? lnk : '');
    const args = shortcut && typeof shortcut.args === 'string' ? shortcut.args : '';
    if (DEBUG_SCAN) bootLog(`scan lnk done ${lnk} target=${target}`);
    const key = `${lnk.toLowerCase()}|${target.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({
      name,
      lnk,
      target,
      args,
      url,
      iconHint,
      group: groupByLink.get(lnk) || '',
      source: sourceByLink.get(lnk) || 'start-sub'
    });
  }

  // 同一目标的多个快捷方式（多游戏启动器）才知道真正的前台进程名；
  // 仅对这类目标做一次目录探测，避免每个快捷方式都扫描文件系统。
  const targetCounts = new Map();
  for (const entry of entries) {
    const key = String(entry.target || '').toLowerCase();
    if (key) targetCounts.set(key, (targetCounts.get(key) || 0) + 1);
  }
  const hintCache = new Map();
  for (const entry of entries) {
    const key = String(entry.target || '').toLowerCase();
    if (!key) continue;
    const launcherName = /^(?:launcher|launch|start|startup|client)\.exe$/i.test(path.basename(entry.target));
    if (targetCounts.get(key) < 2 && !launcherName) continue;
    if (!hintCache.has(key)) hintCache.set(key, await launcherProcessHints(entry.target));
    const hints = hintCache.get(key);
    if (hints && hints.length) entry.processHints = hints;
  }

  entries.push(...await packagedPending);
  const apps = await mapLimit(entries.map(classifyApp), 8, async entry => ({
    ...entry,
    icon: entry.aumid ? await packagedIconData(entry) : await iconDataFor(entry.lnk, entry.target, entry.iconHint)
  }));

  saveIconCache();
  appScanCache = apps;
  appScanAt = Date.now();
  if (DEBUG_SCAN) bootLog(`scan apps complete ${apps.length}`);
  return apps;
}

let appWatchers = [];
let appWatchTimer = null;

// 只监听快捷方式目录的变更（不轮询）：安装/卸载软件、更新图标时通知渲染层重扫。
function startAppWatcher() {
  if (CAPTURE_MODE || appWatchers.length) return;
  const dirs = [
    app.getPath('desktop'),
    path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop'),
    path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs',
    path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu'),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Windows', 'AppRepository')
  ];
  const schedule = () => {
    clearTimeout(appWatchTimer);
    appWatchTimer = setTimeout(() => {
      if (!dockWindow || dockWindow.isDestroyed()) return;
      try { dockWindow.webContents.send('lumen:apps-changed'); } catch (error) {}
    }, 800);
  };
  for (const dir of [...new Set(dirs)]) {
    try {
      const watcher = fs.watch(dir, { recursive: true }, schedule);
      watcher.on('error', () => {});
      appWatchers.push(watcher);
    } catch (error) {}
  }
}

let helperPrepared = false;
let helperRuntimePath = '';
let systemHelperPrepared = false;
let systemHelperRuntimePath = '';

function stampedHelperPath(source, baseName) {
  try {
    const stat = fs.statSync(source);
    return path.join(process.env.TEMP || '.', `${baseName}-${Math.round(stat.mtimeMs)}-${stat.size}.exe`);
  } catch (error) {
    return path.join(process.env.TEMP || '.', `${baseName}.exe`);
  }
}

function ensureHelper() {
  if (helperPrepared) return helperRuntimePath && fs.existsSync(helperRuntimePath) ? helperRuntimePath : '';
  helperPrepared = true;
  try {
    if (!fs.existsSync(HELPER_SOURCE)) return '';
    // 任务栏守护进程会长期占用运行时副本，必须按版本使用不同文件名，
    // 否则新版本启动时复制会被锁失败，隐藏任务栏等新命令不会生效。
    helperRuntimePath = stampedHelperPath(HELPER_SOURCE, 'LumenWin32');
    try { fs.copyFileSync(HELPER_SOURCE, helperRuntimePath); } catch (error) {}
    return fs.existsSync(helperRuntimePath) ? helperRuntimePath : '';
  } catch (error) {
    return '';
  }
}

function ensureSystemHelper() {
  if (systemHelperPrepared) return systemHelperRuntimePath && fs.existsSync(systemHelperRuntimePath) ? systemHelperRuntimePath : '';
  systemHelperPrepared = true;
  try {
    if (!fs.existsSync(SYSTEM_HELPER_SOURCE)) return '';
    systemHelperRuntimePath = stampedHelperPath(SYSTEM_HELPER_SOURCE, 'LumenSystem');
    try { fs.copyFileSync(SYSTEM_HELPER_SOURCE, systemHelperRuntimePath); } catch (error) {}
    return fs.existsSync(systemHelperRuntimePath) ? systemHelperRuntimePath : '';
  } catch (error) {
    return '';
  }
}

function currentLayerArea() {
  try {
    const display = screen.getPrimaryDisplay();
    return taskbarHidden ? display.bounds : display.workArea;
  } catch (error) {
    return { x: 0, y: 0, width: 1920, height: 1080 };
  }
}

function applyLayerBounds() {
  const area = currentLayerArea();
  layerArea = area;
  [widgetWindow, dockWindow].forEach(win => {
    if (!win || win.isDestroyed()) return;
    try {
      win.setBounds({ x: area.x, y: area.y, width: area.width, height: area.height });
    } catch (error) {}
  });
}

function taskbarAccessPaused() {
  return Date.now() < taskbarPauseUntil;
}

function runTaskbarHelper(mode) {
  if (isQuitting) return;
  if (mode === 'hide' && taskbarAccessPaused()) return;
  const helper = ensureHelper();
  if (!helper) return;
  const child = execFile(helper, ['taskbar', mode], { windowsHide: true, timeout: 2000 }, () => {});
  taskbarHelperJobs.add(child);
  child.once('close', () => taskbarHelperJobs.delete(child));
}

// Aether 的透明窗口和任务栏操作会让 Explorer 频繁显示系统的
// “Working in Background”光标（鼠标旁蓝色圆圈）。运行时把它临时换成
// 普通箭头，退出时重新加载系统指针方案恢复。
function enableQuietCursor() {
  const helper = ensureHelper();
  if (!helper) return;
  try { execFile(helper, ['cursorquiet', 'on'], { windowsHide: true, timeout: 2000 }, () => {}); } catch (error) {}
}

function disableQuietCursorSync() {
  const helper = ensureHelper();
  if (!helper) return;
  try { spawnSync(helper, ['cursorquiet', 'off'], { windowsHide: true, timeout: 1500 }); } catch (error) {}
}

// 托盘访问期间系统任务栏会短暂露出；渲染层据此收起自绘时间，避免叠字。
function broadcastTaskbarAccess(active) {
  for (const win of [dockWindow, widgetWindow]) {
    if (win && !win.isDestroyed()) {
      try { win.webContents.send('lumen:taskbar-access', Boolean(active)); } catch (error) {}
    }
  }
}

function beginTaskbarTrayAccess(quiet=false) {
  if (!taskbarHidden || CAPTURE_MODE) return false;
  taskbarPauseUntil = Math.max(taskbarPauseUntil, Date.now() + (quiet?25000:7000));
  if(quiet) {
    try { fs.writeFileSync(path.join(process.env.TEMP || '.','lumen-taskbar-quiet.flag'),'1'); } catch(error) { return false; }
  } else setTaskbarHideFlag(false);
  if(!quiet) runTaskbarHelper('show');
  broadcastTaskbarAccess(true);
  diagLog('info', 'taskbar', quiet?'静默访问应用托盘':'临时显示任务栏以访问托盘');
  return true;
}

function endTaskbarTrayAccess(paused) {
  try { fs.rmSync(path.join(process.env.TEMP || '.','lumen-taskbar-quiet.flag'),{force:true}); } catch(error) {}
  if (!paused || !taskbarHidden) return;
  taskbarPauseUntil = 0;
  setTaskbarHideFlag(true);
  enforceTaskbarHiddenSoon();
  broadcastTaskbarAccess(false);
  diagLog('info', 'taskbar', '托盘访问结束，恢复隐藏任务栏');
}

function applyTaskbarVisibility() {
  if (CAPTURE_MODE) return;
  runTaskbarHelper(taskbarHidden ? 'hide' : 'show');
  applyLayerBounds();
  setTimeout(applyLayerBounds, 400);
  setTimeout(applyLayerBounds, 1200);
  if (dockWindow && !dockWindow.isDestroyed()) {
    ignoreStates.dock = null;
    if (DockLayerIsTopWanted()) {
      dockIsTop = true;
      dockWindow.setAlwaysOnTop(true);
    }
  }
}

function DockLayerIsTopWanted() {
  return panelsOpen || floatingMenuOpen || peekOpenState
    || (fullscreenActive && fullscreenChips)
    || (!fullscreenActive && dockSmartTop);
}

// 全屏开关切换或全屏状态变化时，立即把 Dock 层抬到全屏画面上方/压回底部。
// 开启时只保留渲染层的时钟和天气胶囊，Dock 本体由 CSS 隐藏。
function applyFullscreenChipsLayer() {
  if (!dockWindow || dockWindow.isDestroyed() || CAPTURE_MODE) return;
  if (fullscreenActive && fullscreenChips && !panelsOpen) {
    raiseDockOverlay();
  } else if (fullscreenActive && !fullscreenChips && !panelsOpen && !floatingMenuOpen && !peekOpenState) {
    dockSuppressedUntil = 0;
    dockIsTop = false;
    dockWindow.setAlwaysOnTop(false);
    bottomWindow(dockWindow, 'dock', 40);
  }
}

// 右键菜单/悬停预览需要压在其它置顶窗口之上：先取消再重新置顶，
// 让它回到 topmost 组的最前面；层级用 screen-saver，避免被全屏/游戏窗口盖住。
function raiseDockOverlay() {
  if (!dockWindow || dockWindow.isDestroyed()) return;
  dockSuppressedUntil = 0;
  dockIsTop = true;
  try {
    dockWindow.setAlwaysOnTop(false);
    dockWindow.setAlwaysOnTop(true, 'screen-saver');
  } catch (error) {}
}

function taskbarHideFlagFile() {
  return path.join(process.env.TEMP || '.', 'lumen-taskbar-hide.flag');
}

function setTaskbarHideFlag(on) {
  try {
    if (on) fs.writeFileSync(taskbarHideFlagFile(), '1', 'utf8');
    else fs.rmSync(taskbarHideFlagFile(), { force: true });
  } catch (error) {}
}

function setTaskbarHidden(on) {
  const next = Boolean(on);
  taskbarHidden = next;
  setTaskbarHideFlag(next);
  if (!next) {
    taskbarWatcherStarted = false;
    broadcastTaskbarAccess(false);
  }
  applyTaskbarVisibility();
  if (next && !taskbarWatcherStarted) {
    taskbarWatcherStarted = true;
    const helper = ensureHelper();
    if (helper) {
      try {
        // 通过 Explorer 启动守护进程，避免它被 Chromium 的 job object 一起杀掉。
        fs.writeFileSync(path.join(process.env.TEMP || '.', 'lumen-taskbar-watch.pid'), String(process.pid));
        const child = spawn('explorer.exe', [helper], {
          windowsHide: true,
          detached: true,
          stdio: 'ignore'
        });
        child.unref();
      } catch (error) {}
    }
  }
  bootLog(`taskbar hidden=${taskbarHidden}`);
}

function enforceTaskbarHiddenSoon() {
  if (!taskbarHidden || CAPTURE_MODE || taskbarAccessPaused()) return;
  setTaskbarHideFlag(true);
  runTaskbarHelper('hide');
  // Explorer 常在应用窗口创建/销毁、前台切换后把任务栏重新显示出来；
  // 除了守护进程每 350ms 压回，再在几个关键时刻补几次，缩短可见闪烁。
  for (const delay of [250, 800, 2000]) {
    setTimeout(() => {
      if (taskbarHidden && !CAPTURE_MODE && !taskbarAccessPaused()) runTaskbarHelper('hide');
    }, delay);
  }
}

function startTaskbarGuard() {
  if (taskbarGuardTimer) clearInterval(taskbarGuardTimer);
  taskbarGuardTimer = setInterval(() => {
    if (CAPTURE_MODE || !taskbarHidden || taskbarAccessPaused()) return;
    runTaskbarHelper('hide');
  }, 15000);
}

function runExitHelper(helper, args) {
  if (!helper || CAPTURE_MODE) return Promise.resolve();
  return new Promise(resolve => {
    try {
      execFile(helper, args, { windowsHide: true, timeout: 1200 }, error => {
        if (error) bootLog(`quit restore ${args[0]}: ${error.code || error.message}`);
        resolve();
      });
    } catch (error) { bootLog(`quit restore ${args[0]} failed: ${error.message}`); resolve(); }
  });
}

function rescueUi(reason) {
  bootLog(`rescue requested: ${reason || 'manual'}`);
  diagLog('warn', 'rescue', `重置界面 reason=${reason || 'manual'}`);
  panelsOpen = false;
  floatingMenuOpen = false;
  peekOpenState = false;
  dockSuppressedUntil = 0;
  dockIsTop = false;
  ignoreStates.dock = true;
  ignoreStates.widgets = true;
  rectSets.dock = [];
  rectSets.widgets = [];
  heartbeatStates.dock = null;
  heartbeatStates.widgets = null;
  lastDockRects = [];
  lastDockRectsAt = 0;
  lastRecovery.dock = 0;
  lastRecovery.widgets = 0;
  if (dockWindow && !dockWindow.isDestroyed()) {
    try { dockWindow.setIgnoreMouseEvents(true); } catch (error) {}
    try { dockWindow.setAlwaysOnTop(false); } catch (error) {}
    recoverLayer('dock', 'rescue');
  }
  if (widgetWindow && !widgetWindow.isDestroyed()) {
    try { widgetWindow.setIgnoreMouseEvents(true); } catch (error) {}
    recoverLayer('widgets', 'rescue');
  }
}

function noteRendererError(layer, message) {
  const key = layer === 'widgets' ? 'widgets' : 'dock';
  const now = Date.now();
  const list = rendererErrors[key].filter(item => now - item < 5000);
  list.push(now);
  rendererErrors[key] = list;
  bootLog(`${key} renderer error: ${message}`);
  diagLog('error', key, `渲染层错误: ${message}`);
  if (list.length >= 3) {
    rendererErrors[key] = [];
    recoverLayer(key, 'renderer error');
  }
}

function registerDebugHooks() {
  global.__lumenDebug = {
    state: () => ({
      dockWindow: Boolean(dockWindow),
      dockDestroyed: Boolean(dockWindow && dockWindow.isDestroyed()),
      dockVisible: Boolean(dockWindow && dockWindow.isVisible()),
      widgetWindow: Boolean(widgetWindow),
      widgetDestroyed: Boolean(widgetWindow && widgetWindow.isDestroyed()),
      widgetVisible: Boolean(widgetWindow && widgetWindow.isVisible()),
      panelsOpen,
      dockIsTop,
      fullscreenActive,
      taskbarHidden,
      ignoreStates: { ...ignoreStates },
      heartbeats: { ...heartbeats },
      heartbeatStates: { ...heartbeatStates },
      lastRecovery: { ...lastRecovery },
      rectSets: { dock: rectSets.dock.slice(), widgets: rectSets.widgets.slice() },
      lastDockRects: lastDockRects.slice(),
      notificationCount: notificationCache.length,
      rendererErrors: { dock: rendererErrors.dock.length, widgets: rendererErrors.widgets.length }
    }),
    rescue: (reason) => rescueUi(reason || 'debug')
  };
}

function startDebugApi() {
  if (!process.argv.includes('--debug-api')) return;
  const http = require('http');
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      if (url.pathname === '/main') {
        res.end(JSON.stringify(global.__lumenDebug ? global.__lumenDebug.state() : null));
        return;
      }
      if (url.pathname === '/rescue') {
        rescueUi('debug-api');
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url.pathname === '/scan') {
        const helper = ensureSystemHelper();
        const busyBefore = windowScanBusy;
        const cacheBefore = windowScanCache.windows.length;
        const startedAt = Date.now();
        const list = await scanWindows(true);
        res.end(JSON.stringify({ helper: helper ? path.basename(helper) : '', helperExists: helper ? fs.existsSync(helper) : false, busyBefore, cacheBefore, ms: Date.now() - startedAt, count: (list || []).length, qq: (list || []).filter(item => /^(qq|qqnt)$/i.test(String(item && item.process || ''))) }));
        return;
      }
      if (url.pathname === '/eval') {
        const expression = url.searchParams.get('expr') || '';
        if (!expression) { res.end(JSON.stringify({ error: 'missing expr' })); return; }
        if (!dockWindow || dockWindow.isDestroyed()) { res.end(JSON.stringify({ error: 'no dock window' })); return; }
        const result = await dockWindow.webContents.executeJavaScript(expression, true);
        res.end(JSON.stringify({ result: result === undefined ? null : result }));
        return;
      }
      if (url.pathname === '/evalw') {
        const expression = url.searchParams.get('expr') || '';
        if (!expression) { res.end(JSON.stringify({ error: 'missing expr' })); return; }
        if (!widgetWindow || widgetWindow.isDestroyed()) { res.end(JSON.stringify({ error: 'no widget window' })); return; }
        const result = await widgetWindow.webContents.executeJavaScript(expression, true);
        res.end(JSON.stringify({ result: result === undefined ? null : result }));
        return;
      }
      res.end(JSON.stringify({ error: 'unknown endpoint' }));
    } catch (error) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: String(error && error.message ? error.message : error) }));
    }
  });
  server.listen(9231, '127.0.0.1');
  bootLog('debug api on 9231');
}

function isFullScreenRect(rect, area) {
  if (!rect || !area) return false;
  return rect.w >= area.width - 8 && rect.h >= area.height - 8;
}

function safeDockRects(area) {
  const state = heartbeatStates.dock;
  const overlayOpen = panelsOpen
    || Boolean(state && (state.panelsOpen || state.dragActive || state.contextMenu));
  if (overlayOpen) return rectSets.dock;
  // 没有面板/菜单/拖拽时，全屏命中矩形一定是残留；它会把桌面、任务管理器
  // 甚至桌面图标的点击全部吞掉。自动隐藏模式下也必须过滤（隐藏的 Dock
  // 只能靠底部 16px 悬停区触发，悬停区会作为普通小矩形上报）。
  const normalRects = rectSets.dock.filter(rect => !isFullScreenRect(rect, area));
  if (state && state.dockVisible === false) return normalRects;
  if (normalRects.length) return normalRects;
  const stateSaysIdle = !state || (!state.panelsOpen && !state.dragActive && !state.contextMenu);
  if (lastDockRects.length && stateSaysIdle) return lastDockRects;
  return [];
}

function layerWindowOf(layer) {
  return layer === 'widgets' ? widgetWindow : dockWindow;
}

function recoverLayer(layer, reason) {
  if (isQuitting) return;
  const win = layerWindowOf(layer);
  if (!win || win.isDestroyed()) return;
  const now = Date.now();
  if (now - lastRecovery[layer] < 30000) return;
  lastRecovery[layer] = now;
  heartbeats[layer] = 0;
  heartbeatStates[layer] = null;
  rectSets[layer] = [];
  bootLog(`recover ${layer}: ${reason}`);
  diagLog('warn', 'recover', `${layer}: ${reason}`);
  // “重置界面”是用户主动恢复，不能像心跳丢失那样强杀渲染进程：强杀后紧接
  // reload 会让 Dock/组件层同时进入不可响应状态，表现成整个 Lumen 卡死。
  const force = reason === 'heartbeat lost' || reason === 'unresponsive' || reason === 'renderer error';
  if (force) {
    try { win.webContents.forcefullyCrashRenderer(); } catch (error) {}
  }
  const reload = () => {
    if (isQuitting || win.isDestroyed()) return;
    try { win.webContents.reload(); } catch (error) {}
  };
  if (force) setTimeout(reload, 300);
  else setTimeout(reload, reason === 'rescue' ? (layer === 'dock' ? 80 : 240) : 0);
  if (layer === 'dock') {
    stopBluetoothWatch();
    panelsOpen = false;
    dockIsTop = false;
    ignoreStates.dock = true;
    try { win.setIgnoreMouseEvents(true); } catch (error) {}
    try { win.setAlwaysOnTop(false); } catch (error) {}
    bottomWindow(win, 'dock', 40);
  } else {
    ignoreStates.widgets = true;
    try { win.setIgnoreMouseEvents(true); } catch (error) {}
    bottomWindow(win, 'widgets', 40);
  }
  win.webContents.once('did-finish-load', () => {
    if (win.isDestroyed()) return;
    applyToolWindow(win);
    ignoreStates[layer] = null;
    if (layer === 'dock' && DockLayerIsTopWanted()) {
      dockIsTop = true;
      win.setAlwaysOnTop(true);
    }
    bottomWindow(win, layer === 'dock' ? 'dock' : 'widgets', 60);
  });
}

function startHeartbeatWatch() {
  clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(() => {
    try {
      if (isQuitting || CAPTURE_MODE) return;
      ['dock', 'widgets'].forEach(layer => {
        const win = layerWindowOf(layer);
        if (!win || win.isDestroyed() || !win.isVisible()) return;
        const last = heartbeats[layer];
        if (!last) return;
        if (Date.now() - last > 5000) recoverLayer(layer, 'heartbeat lost');
      });
      // 渲染层明确报告“没有面板”时，主进程不能继续认为面板打开，
      // 否则全屏透明层会永久吞掉整个桌面的点击（用户表现的“卡死”）。
      const state = heartbeatStates.dock;
      if (state && Date.now() - state.at < 4000) {
        // 心跳每秒一次，面板可能刚打开而心跳仍停留在“无面板”的旧状态；
        // 必须等面板打开 1.2s 之后的心跳才能用来判断，否则会把刚打开的面板误关掉。
        if (panelsOpen && !state.panelsOpen && state.at > panelsOpenedAt + 1200) {
          bootLog('heal panels: renderer says no panel');
          setDockPanelsOpen(false);
        }
      }
    } catch (error) {
      try { bootLog(`heartbeat error: ${error && error.stack ? error.stack : error}`); } catch (inner) {}
    }
  }, 2000);
}

function scanRunningProcesses() {
  if(runtimePolicy.paused) return Promise.resolve(runningScanCache);
  if (runningScanBusy) return Promise.resolve(runningScanCache);
  const now = Date.now();
  if (now - runningScanCache.at < Math.max(1200,runtimePolicy.scanMs-100)) return Promise.resolve(runningScanCache);
  const helper = ensureSystemHelper();
  if (!helper) return Promise.resolve(runningScanCache);
  runningScanBusy = true;
  return new Promise(resolve => {
    execFile(helper, ['processes'], { windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      runningScanBusy = false;
      if (error) {
        resolve(runningScanCache);
        return;
      }
      const names = [];
      const visible = [];
      const aumids = new Set();
      const visibleAumids = new Set();
      String(stdout || '').split(/\r?\n/).forEach(line => {
        const parts = line.split('\t');
        const name = (parts[0] || '').trim().toLowerCase();
        if (!name) return;
        names.push(name);
        if ((parts[1] || '').trim() === '1') visible.push(name);
        if (parts[2]) {
          aumids.add(parts[2]);
          if ((parts[1] || '').trim() === '1') visibleAumids.add(parts[2]);
        }
      });
      runningScanCache = { at: Date.now(), names, visible, aumids: [...aumids], visibleAumids: [...visibleAumids] };
      resolve(runningScanCache);
    });
  });
}

function scanWindows(force) {
  if(!force && (runtimePolicy.paused || windowScanBusy)) return Promise.resolve(windowScanCache.windows);
  // 强制刷新遇到正在进行的扫描时，等它结束后必须再扫一次；直接返回缓存会让
  // Dock 点击拿到 QQ 隐藏前的旧状态，误判成“窗口可见”而无法唤醒。
  if (windowScanBusy) return (windowScanPromise || Promise.resolve()).then(() => scanWindows(true));
  const now = Date.now();
  if (!force && now - windowScanCache.at < Math.max(1200,runtimePolicy.scanMs-100)) return Promise.resolve(windowScanCache.windows);
  const helper = ensureSystemHelper();
  if (!helper) return Promise.resolve(windowScanCache.windows);
  windowScanBusy = true;
  windowScanPromise = new Promise(resolve => {
    execFile(helper, ['windows', String(process.pid)], { windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      windowScanBusy = false;
      windowScanPromise = null;
      if (error) {
        diagLog('warn', 'windows-scan', `error=${error.message || error} stderr=${String(stderr || '').slice(0, 120)}`);
        resolve(windowScanCache.windows);
        return;
      }
      const windows = [];
      String(stdout || '').split(/\r?\n/).forEach(line => {
        const parts = line.split('\t');
        if (parts.length < 7 || parts[0] !== 'W') return;
        const hwnd = Number(parts[1]);
        const pid = Number(parts[2]);
        if (!Number.isFinite(hwnd) || hwnd <= 0) return;
        const processName = parts[3] || '';
        let title = (parts[6] || '').trim();
        // QQ 隐藏后第二个账号的主窗口可能不在列表里，运行收纳那一行是它的“设置”
        // 窗口；这个窗口代表同一账号，显示名统一改成 QQ，避免看起来多了一个设置应用。
        if ((processName.toLowerCase() === 'qq' || processName.toLowerCase() === 'qqnt')
          && (title === '设置' || title === 'Settings')) title = 'QQ';
        windows.push({
          hwnd,
          pid: Number.isFinite(pid) ? pid : 0,
          process: processName,
          aumid: parts[7] || '',
          minimized: (parts[4] || '0').trim() === '1',
          hidden: (parts[5] || '0').trim() === '1',
          title
        });
      });
      if (!windows.length && Date.now() - lastWindowScanWarnAt > 60000) {
        lastWindowScanWarnAt = Date.now();
        diagLog('warn', 'windows-scan', `empty stdout=${String(stdout || '').length} stderr=${String(stderr || '').slice(0, 120)}`);
      }
      windowScanCache = { at: Date.now(), windows };
      resolve(windows);
    });
  });
  return windowScanPromise;
}

function nativeHandle(win) {
  try {
    const buffer = win.getNativeWindowHandle();
    if (buffer && buffer.length >= 4) return buffer.readUInt32LE(0);
  } catch (error) {}
  return 0;
}

function applyToolWindow(win) {
  const hwnd = nativeHandle(win);
  const helper = ensureHelper();
  if (!hwnd || !helper) return;
  execFile(helper, ['tool', String(hwnd)], { windowsHide: true }, () => {});
}

// Electron 的 setAlwaysOnTop 在窗口扩展样式被原生侧改写后，可能只记住内部状态，
// 不再真正写 WS_EX_TOPMOST；Dock 会因此停在普通窗口下面，主进程却以为它还在顶层。
// 需要置顶时由原生 helper 直接 SetWindowPos，绕开 Electron 的缓存。
function assertDockTopmostNative() {
  if (!dockWindow || dockWindow.isDestroyed()) return;
  const hwnd = nativeHandle(dockWindow);
  const helper = ensureHelper();
  if (!hwnd || !helper) return;
  try { execFile(helper, ['top', String(hwnd)], { windowsHide: true }, () => {}); } catch (error) {}
}

function bottomWindow(win, key, delay = 60) {
  if (isQuitting || !win || win.isDestroyed() || CAPTURE_MODE) return;
  if (key === 'dock') {
    clearTimeout(dockBottomTimer);
  } else {
    clearTimeout(widgetBottomTimer);
  }
  const run = () => {
    if (isQuitting || !win || win.isDestroyed() || CAPTURE_MODE) return;
    if (key === 'dock' && (panelsOpen || dockIsTop)) return;
    if (bottomBusy[key]) return;
    const hwnd = nativeHandle(win);
    if (!hwnd) return;
    const helper = ensureHelper();
    if (!helper) return;
    bottomBusy[key] = true;
    execFile(helper, [String(hwnd)], { windowsHide: true }, () => { bottomBusy[key] = false; });
  };
  const timer = setTimeout(run, delay);
  if (key === 'dock') dockBottomTimer = timer;
  else widgetBottomTimer = timer;
}

function prepareExternalWindow() {
  diagLog('info', 'external', '打开外部窗口，Dock 暂时下沉');
  panelsOpen = false;
  dockSuppressedUntil = Date.now() + 2500;
  if (!dockWindow || dockWindow.isDestroyed()) return;
  dockWindow.setIgnoreMouseEvents(true);
  ignoreStates.dock = true;
  dockIsTop = false;
  dockWindow.setAlwaysOnTop(false);
  bottomWindow(dockWindow, 'dock', 40);
  enforceTaskbarHiddenSoon();
}

function rectHit(rects, x, y) {
  for (const rect of rects) {
    if (!rect) continue;
    if (x >= rect.x - 6 && x <= rect.x + rect.w + 6 && y >= rect.y - 6 && y <= rect.y + rect.h + 6) {
      return true;
    }
  }
  return false;
}

function setDockPanelsOpen(open) {
  if (isQuitting) return;
  const next = Boolean(open);
  if (next) panelsOpenedAt = Date.now();
  panelsOpen = next;
  diagLogRate('panels', 1500, 'info', 'panels', `open=${next}`);
  if (CAPTURE_MODE) return;
  if (!dockWindow || dockWindow.isDestroyed()) return;
  if (panelsOpen) {
    dockSuppressedUntil = 0;
    dockWindow.setFocusable(true);
    dockWindow.setIgnoreMouseEvents(false);
    ignoreStates.dock = false;
    dockIsTop = true;
    dockWindow.setAlwaysOnTop(true);
    if (dockWindow.isMinimized()) dockWindow.restore();
    dockWindow.show();
    dockWindow.focus();
  } else {
    // 不能在这里 setFocusable(false)：那会重新加上 WS_EX_NOACTIVATE，
    // 前台切换后左键点击会被 Windows 丢弃，导致整层 Dock 卡死。
    try { dockWindow.blur(); } catch (error) {}
    ignoreStates.dock = null;
    if (!dockSmartTop && !(fullscreenActive && fullscreenChips)) {
      dockIsTop = false;
      dockWindow.setAlwaysOnTop(false);
      bottomWindow(dockWindow, 'dock', 40);
    }
  }
}

// 运行收纳/右键菜单只上报自身矩形，桌面上的点击根本不会进入渲染层，
// 所以“点别处关闭”必须由原生侧监听全局左键，再按当前可点矩形判断。
let clickWatcher = null;

function stopClickWatcher() {
  if (!clickWatcher) return;
  const child = clickWatcher;
  clickWatcher = null;
  try { child.kill(); } catch (error) {}
}

function handleGlobalLeftClick(x, y) {
  if (CAPTURE_MODE) return;
  if (!dockWindow || dockWindow.isDestroyed()) return;
  const state = heartbeatStates.dock;
  // panelsOpen 来自 setPanelsOpen，点击展开后立即生效，不必等下一次心跳。
  const floatingOpen = panelsOpen
    || Boolean(state && Date.now() - state.at < 4000 && state.contextMenu);
  if (!floatingOpen) return;
  const area = layerArea || currentLayerArea();
  // 原生 GetCursorPos 给的是物理像素，Electron 的窗口坐标是 DIP，需按缩放比换算。
  let scale = 1;
  try { scale = screen.getPrimaryDisplay().scaleFactor || 1; } catch (error) {}
  const lx = x / scale - area.x;
  const ly = y / scale - area.y;
  // 点在 Dock / 面板 / toast 自己的矩形里不收起，交给渲染层处理。
  if (rectHit(safeDockRects(area), lx, ly)) return;
  floatingLeaveAt = 0;
  try { dockWindow.webContents.send('lumen:dismiss-floating'); } catch (error) {}
}

function startClickWatcher() {
  if (isQuitting || CAPTURE_MODE || clickWatcher) return;
  const helper = ensureSystemHelper();
  if (!helper) return;
  let child;
  try {
    child = spawn(helper, ['clickwatch', String(process.pid)], { windowsHide: true });
  } catch (error) {
    return;
  }
  clickWatcher = child;
  let buffered = '';
  try { child.stdout.setEncoding('utf8'); } catch (error) {}
  if (child.stdout) {
    child.stdout.on('data', chunk => {
      buffered += chunk;
      const lines = buffered.split(/\r?\n/);
      buffered = lines.pop() || '';
      for (const line of lines) {
        const parts = line.split('\t');
        if (parts[0] !== 'C') continue;
        const gx = Number(parts[1]);
        const gy = Number(parts[2]);
        if (Number.isFinite(gx) && Number.isFinite(gy)) handleGlobalLeftClick(gx, gy);
      }
    });
  }
  child.on('error', () => {
    if (clickWatcher === child) clickWatcher = null;
  });
  child.on('exit', (code, signal) => {
    bootLog(`clickwatch exit code=${code} signal=${signal} quitting=${isQuitting}`);
    if (clickWatcher !== child) return;
    clickWatcher = null;
    // helper 意外退出时补一个，保证浮动层始终能点外面关闭。
    if (!isQuitting) setTimeout(() => startClickWatcher(), 1500);
  });
}

let desktopIconWatch = null;
let desktopIconWatchWanted = false;
let desktopIconWatchTimer = null;

function startDesktopIconWatch() {
  if (isQuitting || CAPTURE_MODE || !desktopIconWatchWanted || desktopIconWatch) return;
  const helper = ensureSystemHelper();
  if (!helper) return;
  let child;
  try {
    child = spawn(helper, ['deskwatch', String(process.pid)], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (error) {
    return;
  }
  desktopIconWatch = child;
  if (child.stdout) {
    child.stdout.on('data', chunk => {
      for (const line of String(chunk || '').split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parts = line.trim().split('\t');
        if (parts[0] === 'T') {
          diagLog('info', 'deskwatch', `双击桌面切换桌面图标 visible=${parts[1] === '1' ? 'true' : 'false'}`);
        }
      }
    });
  }
  child.on('error', () => {
    if (desktopIconWatch === child) desktopIconWatch = null;
  });
  child.on('exit', () => {
    if (desktopIconWatch === child) desktopIconWatch = null;
    if (desktopIconWatchWanted && !isQuitting) {
      clearTimeout(desktopIconWatchTimer);
      desktopIconWatchTimer = setTimeout(startDesktopIconWatch, 1500);
    }
  });
}

function killDesktopIconWatch() {
  clearTimeout(desktopIconWatchTimer);
  desktopIconWatchTimer = null;
  if (desktopIconWatch) {
    try { desktopIconWatch.kill(); } catch (error) {}
    desktopIconWatch = null;
  }
}

// 关闭开关时把桌面图标恢复显示，避免用户关掉功能后图标被永久藏起来。
function setDesktopIconWatch(on) {
  const next = Boolean(on);
  const was = desktopIconWatchWanted;
  desktopIconWatchWanted = next;
  diagLog('info', 'deskwatch', `桌面双击隐藏图标开关=${next}`);
  if (next) {
    startDesktopIconWatch();
    return;
  }
  killDesktopIconWatch();
  if (was) {
    const helper = ensureSystemHelper();
    if (helper) execFile(helper, ['deskicons', 'show'], { windowsHide: true }, () => {});
  }
}

let perfWatch = null;
let perfWatchTimer = null;

function broadcastPerf(data) {
  for (const win of [widgetWindow, dockWindow]) {
    if (!win || win.isDestroyed()) continue;
    try { win.webContents.send('lumen:perf', data); } catch (error) {}
  }
}

function startPerfWatch() {
  if (isQuitting || CAPTURE_MODE || perfWatch || !runtimePolicy.perfEnabled) return;
  const helper = ensureSystemHelper();
  if (!helper) return;
  let child;
  try {
    child = spawn(helper, ['perfwatch', String(process.pid), String(runtimePolicy.perfMs), String(runtimePolicy.temperatureMs), runtimePolicy.temperaturesEnabled ? '1' : '0'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (error) {
    return;
  }
  perfWatch = child;
  let buffered = '';
  try { child.stdout.setEncoding('utf8'); } catch (error) {}
  if (child.stdout) {
    child.stdout.on('data', chunk => {
      buffered += chunk;
      const lines = buffered.split(/\r?\n/);
      buffered = lines.pop() || '';
      for (const line of lines) {
        const parts = line.split('\t');
        if (parts.length < 6 || parts[0] !== 'P') continue;
        const fps = Number(parts[1]);
        const cpu = Number(parts[2]);
        const gpu = Number(parts[3]);
        const mem = Number(parts[4]);
        const net = Number(parts[5]);
        const temperature = value => value && Number.isFinite(Number(value)) && Number(value) > 0 && Number(value) < 150 ? Number(value) : null;
        if (!Number.isFinite(cpu) || !Number.isFinite(gpu) || !Number.isFinite(mem)) continue;
        broadcastPerf({
          fps: Number.isFinite(fps) ? Math.round(fps) : 0,
          cpu: Math.max(0, Math.min(100, Math.round(cpu))),
          gpu: Math.max(0, Math.min(100, Math.round(gpu))),
          mem: Math.max(0, Math.min(100, Math.round(mem))),
          net: Number.isFinite(net) ? Math.max(0, Math.round(net)) : 0,
          cpuTemp: temperature(parts[6]), gpuTemp: temperature(parts[7]), diskTemp: temperature(parts[8]), memTemp: temperature(parts[9]), temperatureSource: parts[10] || ""
        });
      }
    });
  }
  const finishPerfChild = () => {
    const current=perfWatch===child;
    if (current) perfWatch = null;
    if (current && !isQuitting && runtimePolicy.perfEnabled) {
      clearTimeout(perfWatchTimer);
      perfWatchTimer = setTimeout(startPerfWatch, 2000);
    }
  };
  child.on('error', finishPerfChild);
  child.on('exit', finishPerfChild);
}

function stopPerfWatch() {
  clearTimeout(perfWatchTimer);
  perfWatchTimer = null;
  if (perfWatch) {
    try { perfWatch.kill(); } catch (error) {}
    perfWatch = null;
  }
}

// 左下天气 / 右下时间靠近隐藏。用固定角落区域而不是 DOM 矩形：
// 两个胶囊本身是鼠标穿透的，渲染层收不到 enter/leave，只能由主进程轮询光标。
function updateTaskbarChipProximity(x, y, area) {
  if (!dockWindow || dockWindow.isDestroyed() || !dockWindow.isVisible()) return;
  const nearWeather = x >= 0 && y >= 0 && x <= TASKBAR_CHIP_ZONE.width && y >= area.height - TASKBAR_CHIP_ZONE.height;
  const nearClock = x >= area.width - TASKBAR_CHIP_ZONE.width && x <= area.width && y >= area.height - TASKBAR_CHIP_ZONE.height;
  for (const kind of ['weather', 'clock']) {
    const near = kind === 'weather' ? nearWeather : nearClock;
    if (near) {
      taskbarChipLeaveAt[kind] = 0;
      if (!taskbarChipNear[kind]) {
        taskbarChipNear[kind] = true;
        try { dockWindow.webContents.send('lumen:taskbar-chip-near', { kind, near: true }); } catch (error) {}
      }
    } else if (taskbarChipNear[kind]) {
      if (!taskbarChipLeaveAt[kind]) taskbarChipLeaveAt[kind] = Date.now();
      else if (Date.now() - taskbarChipLeaveAt[kind] >= TASKBAR_CHIP_ZONE.leaveDelay) {
        taskbarChipLeaveAt[kind] = 0;
        taskbarChipNear[kind] = false;
        try { dockWindow.webContents.send('lumen:taskbar-chip-near', { kind, near: false }); } catch (error) {}
      }
    }
  }
}

function startHitTesting() {
  if (hitTestTimer) clearInterval(hitTestTimer);
  hitTestTimer = setInterval(() => {
    if (CAPTURE_MODE) return;
    try {
      let point;
      try {
        point = screen.getCursorScreenPoint();
      } catch (error) {
        return;
      }
      const area = layerArea || currentLayerArea();
      const x = point.x - area.x;
      const y = point.y - area.y;
      updateTaskbarChipProximity(x, y, area);

      if (widgetWindow && !widgetWindow.isDestroyed() && widgetWindow.isVisible()) {
        const widgetHit = !panelsOpen && rectHit(rectSets.widgets, x, y);
        const ignore = !widgetHit;
        if (ignore !== ignoreStates.widgets) {
          ignoreStates.widgets = ignore;
          diagLogRate('hit-widgets', 2500, 'info', 'hit-widgets', `ignore=${ignore} panels=${panelsOpen} rects=${rectSets.widgets.length} cursor=${Math.round(x)},${Math.round(y)}`);
          widgetWindow.setIgnoreMouseEvents(ignore);
        }
        if (!widgetHit && Date.now() - lastWidgetBottomAt > 2000) {
          lastWidgetBottomAt = Date.now();
          bottomWindow(widgetWindow, 'widgets', 0);
        }
      }

      if (!dockWindow || dockWindow.isDestroyed() || !dockWindow.isVisible()) return;
      const dockRects = safeDockRects(area);
      const dockHit = rectHit(dockRects, x, y);
      const dockOverlayOpen = panelsOpen
        || Boolean(heartbeatStates.dock && (heartbeatStates.dock.panelsOpen || heartbeatStates.dock.dragActive || heartbeatStates.dock.contextMenu));
      if (!dockHit) dockSuppressedUntil = 0;
      const suppressed = Date.now() < dockSuppressedUntil;
      // 只按渲染层上报的矩形判定可点区域。即使面板状态残留，
      // 也不能让整块全屏透明层继续吞掉桌面点击（用户看到的“卡死”）。
      const interactive = dockOverlayOpen || dockHit;
      // 浮动菜单/运行收纳只上报自身 + Dock 的矩形，鼠标移出后不会自己消失。
      // 主进程兜底：连续 900ms 停在所有矩形之外，就通知渲染层收起浮动层。
      const navState = heartbeatStates.dock;
      const panelOpenNow = panelsOpen || Boolean(navState && navState.panelsOpen);
      // 光标在多显示器另一块屏幕上时不算“离开”，否则全屏面板会被误收起。
      const cursorInArea = x >= 0 && y >= 0 && x <= area.width && y <= area.height;
      const floatingOpen = Boolean(navState && Date.now() - navState.at < 4000
        && (navState.contextMenu || navState.panelsOpen));
      // Dock 悬停预览打开时，鼠标一旦离开 Dock + 预览矩形就通知渲染层收起；
      // 渲染层在窗口变成鼠标穿透后收不到 pointerleave，必须由主进程兜底。
      if (peekOpenState) {
        if (!dockHit && cursorInArea) {
          if (!peekLeaveAt) peekLeaveAt = Date.now();
          else if (Date.now() - peekLeaveAt > 120) {
            peekLeaveAt = 0;
            peekOpenState = false;
            try { dockWindow.webContents.send('lumen:peek-hide'); } catch (error) {}
          }
        } else {
          peekLeaveAt = 0;
        }
      } else {
        peekLeaveAt = 0;
      }
      if (!dockHit && !panelOpenNow && floatingOpen && cursorInArea) {
        if (!floatingLeaveAt) floatingLeaveAt = Date.now();
        else if (Date.now() - floatingLeaveAt > 1500) {
          floatingLeaveAt = 0;
          try { dockWindow.webContents.send('lumen:dismiss-floating'); } catch (error) {}
        }
      } else {
        floatingLeaveAt = 0;
      }
      // 自动隐藏 Dock：窗口一旦切成点击穿透，渲染层就收不到 pointerleave，
      // 必须由主进程在光标离开 Dock 命中区后主动收起 dock-peek。
      const hoverRects = navState && navState.dockAutohide
        ? dockRects.filter(rect => rect && rect.w >= area.width - 8 && rect.h <= 40 && rect.y >= area.height - 40)
        : [];
      const hoverHit = rectHit(hoverRects, x, y);
      if (hoverHit && !autohidePeekSent) {
        autohidePeekSent = true;
        try { dockWindow.webContents.send('lumen:autohide-peek'); } catch (error) {}
        diagLogRate('autohide-peek', 2500, 'info', 'autohide', '光标进入底部悬停区，呼出 Dock');
      } else if (!hoverHit) {
        autohidePeekSent = false;
      }
      if (navState && navState.dockAutohide && navState.dockPeek && !dockOverlayOpen) {
        if (!dockHit) {
          if (!autohideLeaveAt) autohideLeaveAt = Date.now();
          else if (Date.now() - autohideLeaveAt > 120) {
            autohideLeaveAt = 0;
            try { dockWindow.webContents.send('lumen:autohide-hide'); } catch (error) {}
            diagLogRate('autohide-hide', 2500, 'info', 'autohide', '鼠标离开 Dock，收起自动隐藏 Dock');
          }
        } else {
          autohideLeaveAt = 0;
        }
      } else {
        autohideLeaveAt = 0;
      }
      // 右键菜单 / Dock 悬停预览是浮层，必须始终压在应用窗口上方；
      // 即使设置里关闭了“Dock 顶层常驻”或处于全屏，也不能让它们被盖住。
      const wantTop = panelOpenNow || panelsOpen || floatingMenuOpen || peekOpenState
        || (fullscreenActive && fullscreenChips)
        || (!fullscreenActive && !suppressed && (dockSmartTop || dockHit));
      const ignore = !interactive;
      if (ignore !== ignoreStates.dock) {
        ignoreStates.dock = ignore;
        diagLogRate('hit-dock', 2500, 'info', 'hit-dock', `ignore=${ignore} panels=${panelsOpen} overlay=${dockOverlayOpen} rects=${dockRects.length} cursor=${Math.round(x)},${Math.round(y)}`);
        dockWindow.setIgnoreMouseEvents(ignore);
      }
      if (wantTop && !dockIsTop) {
        // 取消还没执行的置底任务，避免它随后又把刚置顶的 Dock 压下去。
        clearTimeout(dockBottomTimer);
        dockIsTop = true;
        dockWindow.setAlwaysOnTop(true);
        assertDockTopmostNative();
        lastDockTopAssertAt = Date.now();
        bootLog('dock layer top');
      } else if (!wantTop && dockIsTop) {
        dockIsTop = false;
        dockWindow.setAlwaysOnTop(false);
        bottomWindow(dockWindow, 'dock', 40);
        bootLog('dock layer bottom');
      } else if (wantTop && Date.now() - lastDockTopAssertAt > 2500) {
        // 外部窗口管理器/延迟置底任务可能悄悄清掉 WS_EX_TOPMOST，
        // Electron 仍以为已置顶；按低频从原生侧重新确认，保证 Dock 不被普通窗口盖住。
        lastDockTopAssertAt = Date.now();
        assertDockTopmostNative();
      }
    } catch (error) {
      bootLog(`hit-test error: ${error && error.message ? error.message : error}`);
    }
  }, 15);
}

function startFullscreenPoll() {
  if (fullscreenTimer) clearInterval(fullscreenTimer);
  fullscreenTimer = setInterval(() => {
    if (CAPTURE_MODE || fullscreenBusy || !dockWindow || dockWindow.isDestroyed()) return;
    const helper = ensureSystemHelper();
    if (!helper) return;
    fullscreenBusy = true;
    execFile(helper, ['fullscreen', String(process.pid)], { windowsHide: true, timeout: 2000 }, (error, stdout) => {
      fullscreenBusy = false;
      if (error || !String(stdout || '').trim()) {
        fullscreenFailures += 1;
        // 助手失败时不能沿用上一次的全屏状态，否则 Dock 会被永久压到应用后面。
        if (fullscreenFailures >= 2 && fullscreenActive) {
          fullscreenActive = false;
          updateRuntimePolicy();
          ignoreStates.dock = null;
          if (dockWindow && !dockWindow.isDestroyed() && !panelsOpen && dockSmartTop) {
            dockIsTop = true;
            dockWindow.setAlwaysOnTop(true);
          }
        }
        return;
      }
      fullscreenFailures = 0;
      const active = String(stdout || '').trim() === '1';
      if (active === fullscreenActive) return;
      fullscreenActive = active;
      updateRuntimePolicy();
      ignoreStates.dock = null;
      if (active) {
        if (fullscreenChips) {
          // 开启“全屏时显示时间和天气”后，Dock 层必须压在视频/游戏上，
          // 渲染层只用 CSS 保留右下角时间和左下角天气。
          raiseDockOverlay();
        } else if (!panelsOpen && !floatingMenuOpen && !peekOpenState) {
          dockSuppressedUntil = 0;
          dockIsTop = false;
          dockWindow.setAlwaysOnTop(false);
          bottomWindow(dockWindow, 'dock', 40);
        }
      }
    });
  }, 1200);
}

function openThisPC() {
  try {
    const child = spawn('explorer.exe', ['shell:MyComputerFolder'], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return '';
  } catch (error) {
    return error && error.message ? error.message : String(error);
  }
}

function openRecycleBin() {
  try {
    const child = spawn('explorer.exe', ['shell:RecycleBinFolder'], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return '';
  } catch (error) {
    return error && error.message ? error.message : String(error);
  }
}

// 托盘常驻应用（QQ/微信等）关掉窗口后主窗口只是被隐藏，不会出现在可见窗口列表里。
// 这里让 helper 把隐藏的主窗口显示并激活，避免 Dock 点一下又新开一个实例。
function revealAppWindow(processNames) {
  const helper = ensureSystemHelper();
  if (!helper) return Promise.resolve({ shown: false, exe: '' });
  const targets = Array.isArray(processNames) ? processNames : [processNames];
  const list = targets.map(name => String(name || '').trim()).filter(Boolean).join(',');
  if (!list) return Promise.resolve({ shown: false, exe: '' });
  return new Promise(resolve => {
    execFile(helper, ['reveal', list], { windowsHide: true, timeout: 4000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) {
        resolve({ shown: false, exe: '' });
        return;
      }
      let shown = false;
      let exe = '';
      String(stdout || '').split(/\r?\n/).forEach(line => {
        const parts = line.split('\t');
        if (parts[0] === 'R') shown = (parts[1] || '').trim() === '1';
        else if (parts[0] === 'P') exe = parts.slice(1).join('\t').trim();
      });
      resolve({ shown, exe });
    });
  });
}

// Dock 再次点击同一应用：最小化它的所有窗口（系统自带最小化动画）。
function minimizeWindowsByHandle(handles) {
  const list = Array.isArray(handles) ? [...new Set(handles.filter(value=>Number.isSafeInteger(value) && value > 0))].slice(0, 100) : [];
  const helper = ensureSystemHelper();
  if(!helper || !list.length) return Promise.resolve(0);
  return new Promise(resolve=>execFile(helper, ['minimizewindows', list.join(',')], {windowsHide:true, timeout:6000}, (error, stdout)=>resolve(error ? 0 : Number(String(stdout).trim()) || 0)));
}

function minimizeAppWindows(processNames) {
  const helper = ensureSystemHelper();
  if (!helper) return Promise.resolve(0);
  const targets = Array.isArray(processNames) ? processNames : [processNames];
  const list = targets.map(name => String(name || '').trim()).filter(Boolean).join(',');
  if (!list) return Promise.resolve(0);
  return new Promise(resolve => {
    execFile(helper, ['minimize', list], { windowsHide: true, timeout: 6000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      if (error) { resolve(0); return; }
      let count = 0;
      String(stdout || '').split(/\r?\n/).forEach(line => {
        const parts = line.split('\t');
        if (parts[0] === 'M') { count = Number(parts[1]) || 0; return; }
        // helper 在最小化前顺带抓了最后一帧，直接进缓存，悬停预览不会黑屏。
        if (parts[0] !== 'T' || parts.length < 6) return;
        const hwnd = Number(parts[1]);
        const blank = (parts[3] || '0').trim() === '1';
        const data = parts.slice(5).join('\t').trim();
        if (Number.isFinite(hwnd) && hwnd > 0 && data && !blank) thumbCache.set(hwnd, data);
      });
      resolve(count);
    });
  });
}

// 托盘/后台应用的可执行文件路径，用于“唤醒已运行实例”。
function appProcessPath(processNames) {
  const helper = ensureSystemHelper();
  if (!helper) return Promise.resolve('');
  const targets = Array.isArray(processNames) ? processNames : [processNames];
  const list = targets.map(name => String(name || '').trim()).filter(Boolean).join(',');
  if (!list) return Promise.resolve('');
  return new Promise(resolve => {
    execFile(helper, ['path', list], { windowsHide: true, timeout: 4000 }, (error, stdout) => {
      if (error) { resolve(''); return; }
      let path = '';
      String(stdout || '').split(/\r?\n/).forEach(line => {
        const parts = line.split('\t');
        if (parts[0] === 'P') path = parts.slice(1).join('\t').trim();
      });
      resolve(path);
    });
  });
}

// 模拟点击任务栏/托盘上的应用按钮，让应用按自己的逻辑恢复窗口。
function taskClickApp(names) {
  const helper = ensureSystemHelper();
  if (!helper) return Promise.resolve(false);
  const targets = Array.isArray(names) ? names : [names];
  const list = targets.map(name => String(name || '').trim()).filter(Boolean).join(',');
  if (!list) return Promise.resolve(false);
  return new Promise(resolve => {
    const paused = beginTaskbarTrayAccess();
    execFile(helper, ['taskclick', list], { windowsHide: true, timeout: 4000 }, (error, stdout) => {
      endTaskbarTrayAccess(paused);
      const ok = !error && String(stdout || '').trim() === '1';
      diagLog(ok ? 'info' : 'warn', 'taskclick', `${list} ok=${ok} paused=${paused}`);
      resolve(ok);
    });
  });
}

// 系统级高权限窗口（任务管理器/设置/MMC）拒绝 WM_CLOSE/ShowWindow；
// 通过任务栏按钮的真实点击让 Explorer 自己最小化/还原，或至少给出真实结果。
function hideAppWindows(hwnds) {
  const helper = ensureSystemHelper();
  const list = (Array.isArray(hwnds) ? hwnds : [hwnds]).map(value => Number(value || 0)).filter(value => value > 0).join(',');
  if (!helper || !list) return Promise.resolve(0);
  return new Promise(resolve => {
    execFile(helper, ['hide', list], { windowsHide: true, timeout: 4000 }, (error, stdout) => {
      const count = error ? 0 : Number(String(stdout || '').trim()) || 0;
      diagLog(count > 0 ? 'info' : 'warn', 'hide', `${list} count=${count}`);
      resolve(count);
    });
  });
}

function taskPhysicalClickApp(names, hwnd, minimize) {
  const helper = ensureSystemHelper();
  const list = Array.isArray(names) ? names.join(',') : String(names || '');
  const target = Number(hwnd || 0);
  if (!helper || !list || !target) return Promise.resolve(false);
  return new Promise(resolve => {
    const paused = beginTaskbarTrayAccess();
    execFile(helper, ['taskphys', list, String(target), minimize ? '1' : '0'], { windowsHide: true, timeout: 9000 }, (error, stdout) => {
      endTaskbarTrayAccess(paused);
      const ok = !error && String(stdout || '').trim() === '1';
      diagLog(ok ? 'info' : 'warn', 'taskphys', `${list} hwnd=${target} minimize=${Boolean(minimize)} ok=${ok} paused=${paused}`);
      resolve(ok);
    });
  });
}

// 点击同名托盘图标，直到指定进程的真实主窗口被应用自己带出来（QQ 多账号按账号唤醒）。
function trayClickWindow(pid, name, hwnd, single) {
  const helper = ensureSystemHelper();
  const target = Number(pid || 0);
  const label = String(name || '').trim();
  const windowHandle = Number(hwnd || 0);
  if (!helper || !target || !label) return Promise.resolve(false);
  return new Promise(resolve => {
    const paused = beginTaskbarTrayAccess();
    execFile(helper, ['trayclick', String(target), label, String(windowHandle), single ? '1' : '0'], { windowsHide: true, timeout: 6000 }, (error, stdout) => {
      endTaskbarTrayAccess(paused);
      const ok = !error && String(stdout || '').trim() === '1';
      diagLog(ok ? 'info' : 'warn', 'trayclick', `${label} pid=${target} hwnd=${windowHandle} single=${Boolean(single)} ok=${ok} paused=${paused}`);
      resolve(ok);
    });
  });
}

// 按可执行文件路径取真实图标（用于没有 .lnk 的后台应用）。
const pathIconCache = new Map();

async function iconForPath(target) {
  const key = String(target || '');
  if (!key) return '';
  if (pathIconCache.has(key)) return pathIconCache.get(key);
  if (!fs.existsSync(key)) return '';
  try {
    const image = await app.getFileIcon(key, { size: 'large' });
    const data = image && !image.isEmpty() ? image.toDataURL() : '';
    pathIconCache.set(key, data);
    return data;
  } catch (error) {
    return '';
  }
}

// 多开：QQ 以当前进程实际使用的 user-data-dir 动态选择最低空闲配置目录。
async function multiLaunchApp(target, profile) {
  const exe = String(target || '');
  const name = String(profile || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!exe || !fs.existsSync(exe)) return '程序路径无效';
  const isQq = path.win32.basename(exe).toLowerCase() === 'qq.exe';
  if (!isQq && !name) return '程序路径无效';

  let allocation = null;
  let dir = '';
  if (isQq) {
    const inventoryScript = [
      "$ErrorActionPreference = 'Stop'",
      "$ProgressPreference = 'SilentlyContinue'",
      '$utf8 = [System.Text.UTF8Encoding]::new($false)',
      '[Console]::OutputEncoding = $utf8',
      'try {',
      "  $items = @(Get-CimInstance -ClassName Win32_Process -Filter \"Name = 'QQ.exe'\" -ErrorAction Stop | Select-Object @{ Name = 'processId'; Expression = { $_.ProcessId } }, @{ Name = 'commandLine'; Expression = { $_.CommandLine } })",
      '  $json = ConvertTo-Json -InputObject ([object[]]$items) -Compress -Depth 3',
      '  [Console]::Out.WriteLine($json)',
      '  exit 0',
      '} catch {',
      '  [Console]::Error.WriteLine($_.Exception.Message)',
      '  exit 1',
      '}'
    ].join('\n');
    let processes;
    try {
      const stdout = await new Promise((resolve, reject) => {
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', inventoryScript], {
          windowsHide: true,
          encoding: 'utf8',
          timeout: 12000,
          maxBuffer: 1024 * 1024
        }, (error, output, stderr) => {
          if (error) {
            const detail = String(stderr || error.message || '未知错误').trim().slice(0, 300);
            reject(new Error(detail));
            return;
          }
          resolve(output);
        });
      });
      processes = parseProcessInventory(stdout);
    } catch (error) {
      const detail = String(error && error.message ? error.message : error).trim();
      return `无法可靠读取 QQ 进程清单，已取消多开：${detail}`;
    }

    const multiRoot = path.resolve(process.env.TEMP || '.', 'lumen-multi');
    try {
      allocation = qqProfileAllocator.reserve(processes, multiRoot);
      dir = allocation.directory;
    } catch (error) {
      return `无法分配 QQ 多开配置目录：${String(error && error.message ? error.message : error)}`;
    }
  } else {
    dir = path.join(process.env.TEMP || '.', 'lumen-multi', name);
  }

  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (error) {
    if (allocation) allocation.release();
    return String(error && error.message ? error.message : error);
  }

  return new Promise(resolve => {
    let child;
    try {
      child = spawn(exe, [`--user-data-dir=${dir}`], { detached: true, stdio: 'ignore' });
    } catch (error) {
      if (allocation) allocation.release();
      resolve(String(error && error.message ? error.message : error));
      return;
    }
    let settled = false;
    const release = () => { if (allocation) allocation.release(); };
    child.once('error', error => {
      release();
      if (!settled) {
        settled = true;
        resolve(String(error && error.message ? error.message : error));
      }
    });
    child.once('spawn', () => {
      child.unref();
      if (!settled) {
        settled = true;
        resolve('');
      }
    });
    child.once('exit', release);
    child.once('close', release);
  });
}

// 打开 Store/UWP 应用（Armoury Crate、Windows 安全中心等没有 .lnk 快捷方式）。
function openUwpApp(appId) {
  const id = String(appId || '').trim();
  if (!/^[a-z0-9._-]+![a-z0-9._-]+$/i.test(id)) return Promise.resolve(false);
  return new Promise(resolve => {
    execFile('explorer.exe', [`shell:AppsFolder\\${id}`], { windowsHide: true, timeout: 3000 }, error => {
      resolve(!error);
    });
  });
}

// 后台维护一份窗口画面缓存：经常悬停前窗口还是可见的，
// 最小化后再悬停就不会只剩黑屏。
let thumbWarmTimer = null;

function warmWindowThumbnails() {
  if (thumbWarmTimer) clearInterval(thumbWarmTimer);
  const warm = () => {
    if (CAPTURE_MODE || peekOpenState || !runtimePolicy.warmThumbnails) return;
    const wins = (windowScanCache.windows || []).filter(win => !win.minimized);
    if (!wins.length) return;
    const names = [];
    for (const win of wins) {
      const name = String(win.process || '').toLowerCase().replace(/\.exe$/, '').trim();
      if (name && !names.includes(name)) names.push(name);
      if (names.length >= 20) break;
    }
    if (names.length) windowThumbnails(names);
  };
  setTimeout(warm, 4000);
  thumbWarmTimer = setInterval(warm, 25000);
}

// Dock 悬停预览：抓取每个窗口的缩略图。最小化的窗口常常抓不到内容，
// 用上一次成功抓到的画面兜底，避免预览变成一片黑。
const thumbCache = new Map();

function windowThumbnails(processNames) {
  const helper = ensureSystemHelper();
  if (!helper) return Promise.resolve([]);
  const targets = Array.isArray(processNames) ? processNames : [processNames];
  const list = targets.map(name => String(name || '').trim()).filter(Boolean).join(',');
  if (!list) return Promise.resolve([]);
  return new Promise(resolve => {
    execFile(helper, ['thumbs', list], { windowsHide: true, timeout: 6000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      if (error) { resolve([]); return; }
      const items = [];
      String(stdout || '').split(/\r?\n/).forEach(line => {
        const parts = line.split('\t');
        if (parts.length < 6 || parts[0] !== 'T') return;
        const hwnd = Number(parts[1]);
        if (!Number.isFinite(hwnd) || hwnd <= 0) return;
        const blank = (parts[3] || '0').trim() === '1';
        const minimized = (parts[2] || '0').trim() === '1';
        let data = parts.slice(5).join('\t').trim();
        // 只有窗口可见时抓到的才是真画面；最小化抓图常是黑块，绝不写进缓存，
        // 否则下次悬停会把黑图当成“上一帧”显示出来。
        if (data && !blank && !minimized) thumbCache.set(hwnd, data);
        else if (thumbCache.has(hwnd)) data = thumbCache.get(hwnd);
        else data = '';
        items.push({
          hwnd,
          minimized,
          blank,
          title: parts[4] || '',
          data
        });
      });
      resolve(items.slice(0, 16));
    });
  });
}

function focusNativeWindow(hwnd) {
  const helper = ensureSystemHelper();
  if (!helper) return Promise.resolve('无法加载窗口助手');
  const value = Number(hwnd);
  if (!Number.isFinite(value) || value <= 0) return Promise.resolve('窗口句柄无效');
  return new Promise(resolve => {
    execFile(helper, ['focus', String(value)], { windowsHide: true, timeout: 2500 }, (error, stdout) => {
      if (error) {
        resolve(error.message || String(error));
        return;
      }
      resolve(String(stdout || '').trim() === '1' ? '' : '无法激活该窗口');
    });
  });
}

function showFileProperties(target) {
  const helper = ensureSystemHelper();
  const value = String(target || '');
  if (!helper || !value) return Promise.resolve(false);
  return new Promise(resolve => {
    // 不要加 timeout：属性窗口是 modeless 的，helper 需要一直存活到用户关闭它。
    execFile(helper, ['props', value], { windowsHide: true }, (error, stdout) => {
      resolve(!error && String(stdout || '').trim() === '1');
    });
  });
}

// Clash 这类托盘应用收到 WM_CLOSE 只会缩回托盘；关闭时再按进程名强制结束后台核心/服务。
function forceCloseApps(names) {
  const list = [...new Set((Array.isArray(names) ? names : [])
    .map(name => String(name || '').trim())
    .filter(Boolean))];
  if (!list.length) return Promise.resolve(0);
  return Promise.all(list.map(name => new Promise(resolve => {
    const exe = /\.exe$/i.test(name) ? name : `${name}.exe`;
    execFile('taskkill.exe', ['/F', '/IM', exe, '/T'], { windowsHide: true, timeout: 5000 }, error => {
      resolve(!error);
    });
  }))).then(results => results.filter(Boolean).length);
}

// 鹰角启动器等以管理员权限运行的应用会拒绝普通 WM_CLOSE/taskkill（UIPI）。
// 用户点击关闭时通过一次 UAC 提权再结束进程；取消 UAC 或仍失败返回 false。
function forceCloseElevatedApps(names) {
  const list = [...new Set((Array.isArray(names) ? names : [])
    .map(name => String(name || '').trim().replace(/\.exe$/i, ''))
    .filter(name => /^[a-z0-9_.-]{2,64}$/i.test(name)))];
  if (!list.length) return Promise.resolve(false);
  const innerScript = `
$ok = $false
foreach ($n in @('${list.join("','")}')) {
  try {
    $p = Start-Process -FilePath taskkill.exe -ArgumentList '/F','/IM',($n + '.exe') -WindowStyle Hidden -Wait -PassThru -ErrorAction Stop
    if ($p.ExitCode -eq 0) { $ok = $true }
  } catch {}
}
if ($ok) { exit 0 } else { exit 1 }
`;
  const innerEncoded = Buffer.from(innerScript, 'utf16le').toString('base64');
  const outerScript = `
try {
  $p = Start-Process -FilePath powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList @('-NoProfile','-NonInteractive','-EncodedCommand','${innerEncoded}') -ErrorAction Stop
  exit $p.ExitCode
} catch { exit 1 }
`;
  const outerEncoded = Buffer.from(outerScript, 'utf16le').toString('base64');
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', outerEncoded], { windowsHide: true, timeout: 90000 }, error => {
      resolve(!error);
    });
  });
}

// 管理员权限的启动器（鹰角）普通启动可能只留下后台进程而不显示窗口；
// 用户点击 Dock 时通过一次 UAC 以相同权限重新打开快捷方式。
function launchElevated(target) {
  if (typeof target !== 'string' || !/\.(lnk|exe)$/i.test(target) || !fs.existsSync(target)) return Promise.resolve(false);
  const escaped = target.replace(/'/g, "''");
  const innerScript = `try { Start-Process -FilePath '${escaped}' -ErrorAction Stop; exit 0 } catch { exit 1 }`;
  const innerEncoded = Buffer.from(innerScript, 'utf16le').toString('base64');
  const outerScript = `
try {
  $p = Start-Process -FilePath powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList @('-NoProfile','-NonInteractive','-EncodedCommand','${innerEncoded}') -ErrorAction Stop
  exit $p.ExitCode
} catch { exit 1 }
`;
  const outerEncoded = Buffer.from(outerScript, 'utf16le').toString('base64');
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', outerEncoded], { windowsHide: true, timeout: 90000 }, error => {
      resolve(!error);
    });
  });
}

// 优雅关闭：对应用的每个顶层窗口发 WM_CLOSE，保留应用自己的保存/确认流程。
function closeAppWindows(hwnds) {
  const helper = ensureSystemHelper();
  const list = [...new Set((Array.isArray(hwnds) ? hwnds : [])
    .map(value => Number(value))
    .filter(value => Number.isFinite(value) && value > 0))];
  if (!helper || !list.length) return Promise.resolve(0);
  return new Promise(resolve => {
    execFile(helper, ['close', list.join(',')], { windowsHide: true, timeout: 4000 }, (error, stdout) => {
      if (error) { resolve(0); return; }
      resolve(Number(String(stdout || '').trim()) || 0);
    });
  });
}

let wifiCache = { at: 0, state: 'unknown', ssid: '' };

function scanWifiStatus() {
  const now = Date.now();
  if (now - wifiCache.at < 8000) return Promise.resolve(wifiCache);
  return readNativeWifi().then(native => {
    if (native) {
      wifiCache = { at: now, state: native.state, ssid: native.ssid };
      return wifiCache;
    }
    return new Promise(resolve => {
    execFile('netsh.exe', ['wlan', 'show', 'interfaces'], { windowsHide: true, timeout: 2500, maxBuffer: 512 * 1024 }, (error, stdout) => {
      if (error) {
        wifiCache = { at: now, state: 'unknown', ssid: '' };
        resolve(wifiCache);
        return;
      }
      const text = String(stdout || '');
      const stateMatch = text.match(/^\s*(?:State|状态)\s*:\s*(.+)$/mi);
      const ssidMatch = text.match(/^\s*SSID\s*:\s*(.+)$/mi);
      const stateText = stateMatch ? stateMatch[1].trim().toLowerCase() : '';
      const state = /^(connected|已连接)(?:\s|$)/i.test(stateText) ? 'connected'
        : stateText ? 'disconnected' : 'unknown';
      wifiCache = { at: now, state, ssid: ssidMatch ? ssidMatch[1].trim() : '' };
      resolve(wifiCache);
    });
    });
  });
}

function readQuickStatus() {
  const helper = ensureSystemHelper();
  if (!helper) return Promise.resolve({ volume: -1, muted: false, brightness: -1, battery: -1, charging: false, bluetooth: -1 });
  return new Promise(resolve => {
    execFile(helper, ['quick'], { windowsHide: true, timeout: 4000 }, (error, stdout) => {
      if (error) {
        resolve({ volume: -1, muted: false, brightness: -1, battery: -1, charging: false, bluetooth: -1 });
        return;
      }
      const parts = String(stdout || '').trim().split('\t');
      if (parts[0] !== 'Q' || parts.length < 7) {
        resolve({ volume: -1, muted: false, brightness: -1, battery: -1, charging: false, bluetooth: -1 });
        return;
      }
      resolve({
        volume: Number(parts[1]),
        muted: Number(parts[2]) === 1,
        brightness: Number(parts[3]),
        battery: Number(parts[4]),
        charging: Number(parts[5]) === 1,
        bluetooth: Number(parts[6]) === 1 ? true : Number(parts[6]) === 0 ? false : null
      });
    });
  });
}

async function buildQuickSettings() {
  const [quick, wifi, radios] = await Promise.all([readQuickStatus(), scanWifiStatus(), readRadios()]);
  const brightnessSupported = Number.isFinite(quick.brightness) && quick.brightness >= 0;
  return {
    ok: Number.isFinite(quick.volume) && quick.volume >= 0,
    volume: Number.isFinite(quick.volume) ? quick.volume : null,
    muted: Boolean(quick.muted),
    brightness: brightnessSupported ? quick.brightness : null,
    brightnessSupported,
    battery: Number.isFinite(quick.battery) && quick.battery >= 0 ? quick.battery : null,
    charging: Boolean(quick.charging),
    bluetooth: typeof radios.bluetooth === 'boolean' ? radios.bluetooth : quick.bluetooth,
    wifi: { state: wifi.state, ssid: wifi.ssid, radio: radios.wifi },
    notifications: notificationCache.slice(0, 4)
  };
}

/* ---------- 网络代理：Clash / Mihomo 配置与外部控制 ---------- */

function clashConfigCandidates() {
  const home = process.env.USERPROFILE || '';
  const appData = app.getPath('appData');
  return [
    path.join(home, '.config', 'clash', 'config.yaml'),
    path.join(home, '.config', 'mihomo', 'config.yaml'),
    path.join(home, '.config', 'clash-verge', 'config.yaml'),
    path.join(appData, 'io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml'),
    path.join(appData, 'io.github.clash-verge-rev.clash-verge-rev', 'config.yaml'),
    path.join(appData, 'clash-verge', 'clash-verge.yaml'),
    path.join(appData, 'mihomo-party', 'config.yaml'),
    path.join(appData, 'mihomo-party', 'work', 'config.yaml')
  ].filter(Boolean);
}

function parseClashConfig(text) {
  const readScalar = key => {
    const match = String(text || '').match(new RegExp(`^${key}\\s*:\\s*['"]?([^'"\\r\\n#]+)`, 'm'));
    return match ? match[1].trim() : '';
  };
  return {
    mixedPort: Number(readScalar('mixed-port')) || Number(readScalar('port')) || 0,
    controllerRaw: readScalar('external-controller'),
    secret: readScalar('secret')
  };
}

function readClashConfigs() {
  const configs = [];
  for (const file of clashConfigCandidates()) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = parseClashConfig(fs.readFileSync(file, 'utf8'));
      if (!parsed.mixedPort && !parsed.controllerRaw) continue;
      configs.push({ file, ...parsed });
    } catch (error) {}
  }
  return configs;
}

function readClashConfig() {
  return readClashConfigs()[0] || { file: '', mixedPort: 0, controllerRaw: '', secret: '' };
}

let activeClashConfig = null;

// Clash for Windows 的订阅信息在 profiles/list.yml 的 subInfo 里；
// Clash Verge / Mihomo Party 则把 upload/download/total/expire 写在 profiles.yaml。
function parseCfwListYaml(text) {
  const files = [];
  let current = null;
  let inSub = false;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/\t/g, '  ');
    const trimmed = line.trim();
    if (!trimmed) continue;
    const indent = line.length - line.trimStart().length;
    if (/^-\s+time:/.test(trimmed)) {
      current = { sub: {} };
      files.push(current);
      inSub = false;
      continue;
    }
    if (!current) continue;
    if (/^subInfo:\s*$/.test(trimmed)) {
      inSub = true;
      continue;
    }
    if (inSub && indent <= 4) inSub = false;
    const number = trimmed.match(/^(upload|download|total|expire):\s*(\d+)/);
    if (number) {
      current.sub[number[1]] = Number(number[2]) || 0;
      continue;
    }
    const scalar = trimmed.match(/^(name|url):\s*(.+)$/);
    if (scalar && !inSub) current[scalar[1]] = scalar[2].trim().replace(/^['"]|['"]$/g, '');
  }
  if (!files.length) return null;
  const indexMatch = text.match(/^index:\s*(\d+)/m);
  const index = indexMatch ? Number(indexMatch[1]) : 0;
  const active = files[index] || files.find(file => file.sub && file.sub.total) || files[0];
  if (!active || !active.sub || !active.sub.total) return null;
  return { ...active.sub, name: active.name || '', source: 'clash-for-windows' };
}

function parseClashVergeProfiles(text) {
  const currentUid = (String(text || '').match(/^current:\s*['"]?([^'"\r\n]+)/m) || [])[1] || '';
  const blocks = String(text || '').split(/^\s*-\s+/m).slice(1);
  const readNumber = (block, key) => {
    const match = block.match(new RegExp(`^\\s*${key}:\\s*(\\d+)`, 'm'));
    return match ? Number(match[1]) : 0;
  };
  const candidates = blocks.map(block => ({
    block,
    uid: (block.match(/^\s*uid:\s*['"]?([^'"\r\n]+)/m) || [])[1] || '',
    name: (block.match(/^\s*name:\s*(.+)$/m) || [])[1] || '',
    upload: readNumber(block, 'upload'),
    download: readNumber(block, 'download'),
    total: readNumber(block, 'total'),
    expire: readNumber(block, 'expire')
  }));
  const active = candidates.find(item => item.total && currentUid && item.uid === currentUid)
    || candidates.find(item => item.total);
  if (!active) return null;
  return { upload: active.upload, download: active.download, total: active.total, expire: active.expire, name: active.name.trim(), source: 'clash-verge' };
}

function readClashTraffic(activeFile = '') {
  const cfw = { file: path.join(process.env.USERPROFILE || '', '.config', 'clash', 'profiles', 'list.yml'), parser: parseCfwListYaml };
  const verge = [
    { file: path.join(app.getPath('appData'), 'io.github.clash-verge-rev.clash-verge-rev', 'profiles.yaml'), parser: parseClashVergeProfiles },
    { file: path.join(app.getPath('appData'), 'mihomo-party', 'profiles.yaml'), parser: parseClashVergeProfiles }
  ];
  // 同时装过多个客户端时，流量元数据要跟当前可达的控制端口属于同一客户端。
  const preferVerge = /clash-verge|mihomo-party/i.test(String(activeFile));
  const candidates = preferVerge ? [...verge, cfw] : [cfw, ...verge];
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate.file)) continue;
      const info = candidate.parser(fs.readFileSync(candidate.file, 'utf8'));
      if (info && info.total) return info;
    } catch (error) {}
  }
  return null;
}

// 只暴露 Selector 组：它们支持 PUT /proxies/<group> 切换节点。
// 组和节点都限制数量与长度，避免配置异常时把超大对象塞进渲染层。
function collectProxyGroups(proxies) {
  const groups = [];
  for (const [name, value] of Object.entries(proxies || {})) {
    if (!value || value.type !== 'Selector' || !Array.isArray(value.all)) continue;
    const nodes = value.all.slice(0, 80).map(nodeName => {
      const node = proxies[nodeName] || {};
      const history = Array.isArray(node.history) ? node.history : [];
      const last = history.length ? history[history.length - 1] : null;
      return {
        name: String(nodeName).slice(0, 120),
        type: String(node.type || '').slice(0, 24),
        delay: last && Number(last.delay) > 0 ? Number(last.delay) : 0
      };
    });
    groups.push({ name: String(name).slice(0, 120), now: String(value.now || '').slice(0, 120), nodes });
  }
  const score = name => {
    if (/global/i.test(name)) return 10;
    if (/选择|节点|proxy|select/i.test(name)
      && !/广告|拦截|国内|steam|cloudflare|onedrive|学术|爱奇艺|哔哩|动画疯|漏网/i.test(name)) return 100;
    return 50;
  };
  groups.sort((a, b) => score(b.name) - score(a.name));
  return groups.slice(0, 12);
}

function clashControllerBase(raw) {
  let value = String(raw || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!value) return '';
  const index = value.lastIndexOf(':');
  if (index <= 0) return '';
  let host = value.slice(0, index);
  const port = Number(value.slice(index + 1));
  if (!port) return '';
  if (!host || host === '0.0.0.0' || host === '::' || host === '[::]') host = '127.0.0.1';
  if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
  return `http://${host}:${port}`;
}

async function clashRequest(pathname, options = {}) {
  const config = options.config || activeClashConfig || readClashConfig();
  const base = clashControllerBase(config.controllerRaw);
  if (!base) return { ok: false, status: 0, data: null, config, base };
  const controller = new AbortController();
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 1200;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = {};
    if (config.secret) headers.Authorization = `Bearer ${config.secret}`;
    if (options.body) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${base}${pathname}`, {
      method: options.method || 'GET',
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal
    });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (error) { data = text; }
    return { ok: response.ok, status: response.status, data, config, base };
  } catch (error) {
    return { ok: false, status: 0, data: null, config, base };
  } finally {
    clearTimeout(timer);
  }
}

function readSystemProxy() {
  return new Promise(resolve => {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    execFile('reg.exe', ['query', key], { windowsHide: true, timeout: 2500, maxBuffer: 256 * 1024 }, (error, stdout) => {
      if (error) return resolve({ enabled: false, server: '' });
      const text = String(stdout || '');
      const enableMatch = text.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i);
      const serverMatch = text.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
      resolve({
        enabled: Boolean(enableMatch && parseInt(enableMatch[1], 16) !== 0),
        server: serverMatch ? serverMatch[1].trim() : ''
      });
    });
  });
}

function setSystemProxyEnabled(on, server) {
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
  const run = args => new Promise(resolve => {
    execFile('reg.exe', args, { windowsHide: true, timeout: 2500 }, error => resolve(!error));
  });
  return (async () => {
    const enableOk = await run(['add', key, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', on ? '1' : '0', '/f']);
    if (!enableOk) return false;
    if (on && server) {
      const serverOk = await run(['add', key, '/v', 'ProxyServer', '/t', 'REG_SZ', '/d', server, '/f']);
      if (!serverOk) return false;
    }
    // 通过 WinINet 广播设置变更，避免已运行的应用继续使用旧代理状态。
    const script = `Add-Type -Namespace AetherWinInet -Name Native -MemberDefinition '[DllImport("wininet.dll", SetLastError=true)] public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);'; [AetherWinInet.Native]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null; [AetherWinInet.Native]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null;`;
    await runPowerShell(script, 6000);
    return true;
  })();
}

async function buildProxyState() {
  const configs = readClashConfigs();
  let config = configs[0] || { file: '', mixedPort: 0, controllerRaw: '', secret: '' };
  let version = { ok: false };
  // 配置可能同时存在（CFW 残留 + Clash Verge/Mihomo），以真正可达的控制端口为准。
  const reachable = [];
  for (const candidate of configs) {
    const probe = await clashRequest('/version', { config: candidate, timeoutMs: 700 });
    if (probe.ok) reachable.push({ candidate, probe });
  }
  // 多个客户端同时运行时优先选能通过控制接口开关 TUN 的内核（Clash Verge / Mihomo），
  // 避免 CFW 占着端口时 Aether 一直显示“不支持 TUN”。
  let preferred = null;
  for (const item of reachable) {
    const state = await clashRequest('/configs', { config: item.candidate, timeoutMs: 900 });
    if (state.ok && state.data && state.data.tun && typeof state.data.tun === 'object') {
      preferred = { ...item, configsData: state };
      break;
    }
  }
  let configsData = null;
  if (preferred) {
    config = preferred.candidate;
    version = preferred.probe;
    configsData = preferred.configsData;
  } else if (reachable.length) {
    config = reachable[0].candidate;
    version = reachable[0].probe;
  }
  activeClashConfig = version.ok ? config : null;
  const running = version.ok;
  const system = await readSystemProxy();
  let mode = '';
  let tunSupported = false;
  let tunEnabled = false;
  let groups = [];
  if (running) {
    const [configsResult, proxies] = await Promise.all([
      configsData ? Promise.resolve(configsData) : clashRequest('/configs', { config }),
      clashRequest('/proxies', { config })
    ]);
    if (configsResult.ok && configsResult.data && typeof configsResult.data === 'object') {
      if (typeof configsResult.data.mode === 'string') mode = configsResult.data.mode;
      const tun = configsResult.data.tun;
      tunSupported = Boolean(tun && typeof tun === 'object');
      tunEnabled = tunSupported && tun.enable === true;
    }
    if (proxies.ok && proxies.data && proxies.data.proxies) groups = collectProxyGroups(proxies.data.proxies);
  }
  return {
    installed: Boolean(config.file),
    running,
    mode,
    mixedPort: config.mixedPort || 7890,
    controller: clashControllerBase(config.controllerRaw).replace(/^http:\/\//i, ''),
    systemProxy: system.enabled,
    systemProxyServer: system.server,
    tunSupported,
    tunEnabled,
    groups,
    traffic: readClashTraffic(config.file)
  };
}

async function setClashMode(mode) {
  if (!['rule', 'global', 'direct'].includes(mode)) return { ok: false };
  const result = await clashRequest('/configs', { method: 'PATCH', body: { mode } });
  diagLog('info', 'proxy', `切换代理模式 ${mode} status=${result.status}`);
  return { ok: result.ok, status: result.status };
}

async function setClashNode(group, name) {
  if (typeof group !== 'string' || typeof name !== 'string' || !group || !name) return { ok: false };
  if (group.length > 120 || name.length > 120) return { ok: false };
  const proxies = await clashRequest('/proxies');
  const info = proxies.ok && proxies.data && proxies.data.proxies ? proxies.data.proxies[group] : null;
  if (!info || info.type !== 'Selector' || !Array.isArray(info.all) || !info.all.includes(name)) {
    return { ok: false, invalid: true };
  }
  const result = await clashRequest(`/proxies/${encodeURIComponent(group)}`, { method: 'PUT', body: { name } });
  diagLog('info', 'proxy', `选择节点 ${group} -> ${name} status=${result.status}`);
  return { ok: result.ok, status: result.status };
}

async function setClashTun(on) {
  const configs = await clashRequest('/configs');
  const tun = configs.ok && configs.data ? configs.data.tun : null;
  if (!tun || typeof tun !== 'object') return { ok: false, unsupported: true };
  const result = await clashRequest('/configs', { method: 'PATCH', body: { tun: { enable: Boolean(on) } } });
  if (!result.ok) return { ok: false, status: result.status };
  const after = await clashRequest('/configs');
  const enabled = Boolean(after.ok && after.data && after.data.tun && after.data.tun.enable);
  diagLog('info', 'proxy', `TUN ${on ? 'on' : 'off'} enabled=${enabled}`);
  return { ok: true, enabled };
}

// 逐个节点调用 Clash 的 /proxies/<name>/delay，结果写回 history；
// 完成后渲染层刷新 /proxies 即可看到新延迟。限制并发和数量，避免拖慢控制端口。
async function testClashDelays(group) {
  if (typeof group !== 'string' || !group) return { ok: false };
  const proxies = await clashRequest('/proxies');
  const data = proxies.ok && proxies.data && proxies.data.proxies ? proxies.data.proxies : null;
  const info = data ? data[group] : null;
  if (!info || !Array.isArray(info.all)) return { ok: false };
  const groupTypes = new Set(['Selector', 'URLTest', 'Fallback', 'LoadBalance', 'Relay']);
  const queue = info.all.filter(name => {
    const node = data[name];
    return node && !groupTypes.has(node.type) && !['Direct', 'Reject'].includes(node.type);
  }).slice(0, 40);
  const total = queue.length;
  const testUrl = encodeURIComponent('http://www.gstatic.com/generate_204');
  let tested = 0;
  const worker = async () => {
    while (queue.length) {
      const name = queue.shift();
      const result = await clashRequest(`/proxies/${encodeURIComponent(name)}/delay?timeout=3000&url=${testUrl}`, { timeoutMs: 5000 });
      if (result.ok) tested += 1;
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, total) }, () => worker()));
  diagLog('info', 'proxy', `延迟测试 ${group} 成功 ${tested}/${total}`);
  return { ok: true, tested, total };
}

// 启动/聚焦常见代理客户端：Start Menu / 桌面快捷方式优先，避免猜安装路径。
function proxyClientShortcutCandidates() {
  const dirs = [
    path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    path.join(process.env.PROGRAMDATA || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    path.join(process.env.USERPROFILE || '', 'Desktop'),
    path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop')
  ];
  const results = [];
  const seen = new Set();
  const walk = (dir, depth) => {
    if (depth > 2) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (error) { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full, depth + 1); continue; }
      if (!/\.(lnk|exe)$/i.test(entry.name)) continue;
      if (!/clash|mihomo|v2ray|sing-?box|verge/i.test(entry.name)) continue;
      if (seen.has(full)) continue;
      seen.add(full);
      results.push(full);
    }
  };
  dirs.forEach(dir => walk(dir, 0));
  const score = file => {
    const name = path.basename(file).toLowerCase();
    if (name.includes('clash verge')) return 100;
    if (name.includes('mihomo')) return 90;
    if (name.includes('clash for windows')) return 80;
    if (name.includes('v2rayn')) return 70;
    if (name.includes('v2ray')) return 60;
    return 10;
  };
  return results.sort((a, b) => score(b) - score(a));
}

async function launchProxyClient() {
  for (const candidate of proxyClientShortcutCandidates()) {
    try {
      const error = await shell.openPath(candidate);
      if (!error) {
        diagLog('info', 'proxy', `启动代理客户端 ${candidate}`);
        return { ok: true, name: path.basename(candidate, path.extname(candidate)), path: candidate };
      }
    } catch (error) {}
  }
  return { ok: false };
}

function readAudioDevices() {
  const helper = ensureSystemHelper();
  if (!helper) return Promise.resolve([]);
  return new Promise(resolve => {
    execFile(helper, ['audiodevices'], { windowsHide: true, timeout: 4000, maxBuffer: 256 * 1024 }, (error, stdout) => {
      if (error) {
        resolve([]);
        return;
      }
      const devices = String(stdout || '').split(/\r?\n/).filter(Boolean).map(line => {
        const parts = line.split('\t');
        if (parts[0] !== 'A' || parts.length < 4) return null;
        return { id: parts[1], name: parts[2], default: parts[3] === '1' };
      }).filter(Boolean);
      resolve(devices);
    });
  });
}

/* ---------- Wi-Fi / 蓝牙：真实状态、网络列表与设备列表 ---------- */

function runPowerShell(script, timeout) {
  return new Promise(resolve => {
    try {
      const encoded = Buffer.from(`$ProgressPreference = 'SilentlyContinue'\n${script}`, 'utf16le').toString('base64');
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        windowsHide: true, timeout: timeout || 12000, maxBuffer: 1024 * 1024
      }, (error, stdout) => resolve(error ? '' : String(stdout || '')));
    } catch (error) {
      resolve('');
    }
  });
}

// WinRT 异步对象在 PowerShell 5.1 里需要 AsTask 包装才能同步取结果。
const RADIO_PREAMBLE = `
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation?1' })[0]
function Await($op, $type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
  $task.Wait(-1) | Out-Null
  $task.Result
}
$null = [Windows.Devices.Radios.Radio,Windows.System.Devices,ContentType=WindowsRuntime]
`;

let radioCache = { at: 0, value: null };
let radioPending = null;

function parseRadioLines(text) {
  const out = { wifi: null, bluetooth: null };
  String(text || '').split(/\r?\n/).forEach(line => {
    const parts = line.trim().split('|');
    if (parts[0] !== 'R') return;
    const on = parts[2] === 'On';
    if (parts[1] === 'WiFi') out.wifi = on;
    else if (parts[1] === 'Bluetooth') out.bluetooth = on;
  });
  return out;
}

function readRadios(force) {
  if (!force && radioCache.value && Date.now() - radioCache.at < 12000) return Promise.resolve(radioCache.value);
  if (radioPending) return radioPending;
  const script = RADIO_PREAMBLE + `
try {
  $radios = Await ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]])
  foreach($r in $radios) { 'R|' + $r.Kind + '|' + $r.State }
} catch { 'RERR' }
`;
  radioPending = runPowerShell(script, 9000).then(text => {
    radioPending = null;
    const value = parseRadioLines(text);
    if (value.wifi !== null || value.bluetooth !== null) radioCache = { at: Date.now(), value };
    return radioCache.value || value;
  }).catch(() => {
    radioPending = null;
    return radioCache.value || { wifi: null, bluetooth: null };
  });
  return radioPending;
}

function setRadioState(kind, on) {
  const kindName = kind === 'wifi' ? 'WiFi' : 'Bluetooth';
  const script = RADIO_PREAMBLE + `
try {
  $radios = Await ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]])
  $radio = $radios | Where-Object { $_.Kind.ToString() -eq '${kindName}' } | Select-Object -First 1
  if (-not $radio) { 'NORADIO'; exit }
  $target = if ('${on ? '1' : '0'}' -eq '1') { [Windows.Devices.Radios.RadioState]::On } else { [Windows.Devices.Radios.RadioState]::Off }
  $status = Await ($radio.SetStateAsync($target)) ([Windows.Devices.Radios.RadioAccessStatus])
  'STATUS|' + $status.ToString()
} catch { 'STATUS|Error' }
`;
  return runPowerShell(script, 9000).then(text => {
    radioCache = { at: 0, value: null };
    const match = String(text || '').match(/STATUS\|([A-Za-z]+)/);
    const status = match ? match[1] : 'Error';
    return { ok: status === 'Allowed', status };
  });
}

let bluetoothCache = { at: 0, value: null };
let bluetoothPending = null;

function parseBluetoothInfo(text) {
  const radios = parseRadioLines(text);
  const devices = [];
  String(text || '').split(/\r?\n/).forEach(line => {
    const device=parseBluetoothDeviceLine(line);
    if(device) devices.push(device);
  });
  devices.sort((a, b) => (Number(b.connected) - Number(a.connected)) || a.name.localeCompare(b.name, 'zh-CN'));
  return { supported: radios.bluetooth !== null, radio: radios.bluetooth, devices };
}

function parseBluetoothDeviceLine(line){
  const parts=String(line || '').trim().split('|');
  if(parts[0]==='D' && parts[1]) return {name:parts[1],connected:parts[2]==='1'};
  if(parts[0]!=='D2' || parts.length<6) return null;
  try{
    const name=Buffer.from(parts[1],'base64').toString('utf8'),id=Buffer.from(parts[3],'base64').toString('utf8'),address=parts[4].replace(/:/g,'').toUpperCase();
    if(!name || !id || !/^[0-9A-F]{12}$/.test(address)) return null;
    const batteryRaw=String(parts[6]||'');
    const battery=/^\d{1,3}$/.test(batteryRaw)?Math.max(0,Math.min(100,Number(batteryRaw))):null;
    return {name,id,address,connected:parts[2]==='1',transport:parts[5],battery,actionSupport:parts[5]==='classic'?'settings-uia':'settings-required',physicalDisconnectSupported:parts[5]==='classic'};
  }catch(error){return null;}
}

const BLUETOOTH_ENUM_SCRIPT = `
$null = [Windows.Devices.Bluetooth.BluetoothDevice,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]
$null = [Windows.Devices.Bluetooth.BluetoothLEDevice,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]
$null = [Windows.Devices.Enumeration.DeviceInformation,Windows.Devices.Enumeration,ContentType=WindowsRuntime]
# PnP 蓝牙电池属性：{104EA319-...} 2。部分耳机/键鼠会暴露，未暴露的设备保持空值。
$batteryByMac = @{}
$batteryByName = @{}
try {
  # 耳机等设备的电量有时挂在 HFP/HCIBYPASS 节点（System 类）而非 Bluetooth 类，故按 BTH 实例前缀统一扫描。
  Get-PnpDevice -ErrorAction SilentlyContinue | Where-Object { $_.InstanceId -and $_.InstanceId -match '^BTH' -and $_.InstanceId -match 'DEV_|HCIBYPASS' } | ForEach-Object {
    $pd = $_
    $battery = $null
    try {
      $prop = Get-PnpDeviceProperty -InstanceId $pd.InstanceId -KeyName '{104EA319-6EE2-4701-BD47-8DDBF425BBE5} 2' -ErrorAction SilentlyContinue
      if($prop -and $null -ne $prop.Data){
        $n = 0
        if([int]::TryParse([string]$prop.Data,[ref]$n) -and $n -ge 0 -and $n -le 100){ $battery = $n }
      }
    } catch {}
    if($null -eq $battery){ return }
    $macMatches = [regex]::Matches($pd.InstanceId,'([0-9A-Fa-f]{12})')
    if($macMatches.Count -gt 0){ $batteryByMac[$macMatches[$macMatches.Count-1].Groups[1].Value.ToUpper()] = $battery }
    if($pd.FriendlyName){ $batteryByName[$pd.FriendlyName] = $battery }
  }
} catch {}
$found = @{}
try {
  $sel = [Windows.Devices.Bluetooth.BluetoothDevice]::GetDeviceSelectorFromPairingState($true)
  $items = Await ([Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync($sel)) ([Windows.Devices.Enumeration.DeviceInformationCollection])
  foreach($d in $items) {
    $macs = [regex]::Matches($d.Id, '([0-9a-f]{2}:){5}[0-9a-f]{2}')
    $mac = if($macs.Count -gt 0) { $macs[$macs.Count - 1].Value } else { '' }
    if(-not $d.Name) { continue }
    $connected = $false
    try {
      $bt = Await ([Windows.Devices.Bluetooth.BluetoothDevice]::FromIdAsync($d.Id)) ([Windows.Devices.Bluetooth.BluetoothDevice])
      if($bt) { $connected = $bt.ConnectionStatus.ToString() -eq 'Connected'; $mac = $bt.BluetoothAddress.ToString('X12') }
    } catch {} finally { if($bt) { try { $bt.Dispose() } catch {}; $bt=$null } }
    $mac = $mac -replace ':',''
    if(-not $mac) { continue }
    $battery = if($batteryByMac.ContainsKey($mac)) { $batteryByMac[$mac] } elseif($batteryByName.ContainsKey($d.Name)) { $batteryByName[$d.Name] } else { $null }
    $found[$mac] = @{ n = $d.Name; c = $connected; id=$d.Id; t='classic'; b=$battery }
  }
} catch {}
try {
  $sel2 = [Windows.Devices.Bluetooth.BluetoothLEDevice]::GetDeviceSelectorFromPairingState($true)
  $items2 = Await ([Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync($sel2)) ([Windows.Devices.Enumeration.DeviceInformationCollection])
  foreach($d in $items2) {
    $macs = [regex]::Matches($d.Id, '([0-9a-f]{2}:){5}[0-9a-f]{2}')
    $mac = if($macs.Count -gt 0) { $macs[$macs.Count - 1].Value } else { '' }
    if(-not $d.Name) { continue }
    $connected = $false
    try {
      $le = Await ([Windows.Devices.Bluetooth.BluetoothLEDevice]::FromIdAsync($d.Id)) ([Windows.Devices.Bluetooth.BluetoothLEDevice])
      if($le) { $connected = $le.ConnectionStatus.ToString() -eq 'Connected'; $mac = $le.BluetoothAddress.ToString('X12') }
    } catch {} finally { if($le) { try { $le.Dispose() } catch {}; $le=$null } }
    $mac = $mac -replace ':',''
    if(-not $mac) { continue }
    # Keep the classic record's own ConnectionStatus for dual-mode devices.
    # The BLE view may be connected while the classic audio profile is not.
    if(-not $found.ContainsKey($mac)) {
      $battery = if($batteryByMac.ContainsKey($mac)) { $batteryByMac[$mac] } elseif($batteryByName.ContainsKey($d.Name)) { $batteryByName[$d.Name] } else { $null }
      $found[$mac] = @{ n = $d.Name; c = $connected; id=$d.Id; t='le'; b=$battery }
    }
  }
} catch {}
foreach($key in $found.Keys) { 'D2|' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($found[$key].n)) + '|' + $(if($found[$key].c) { '1' } else { '0' }) + '|' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($found[$key].id)) + '|' + $key + '|' + $found[$key].t + '|' + $(if($null -ne $found[$key].b) { $found[$key].b } else { '' }) }
`;

function readBluetoothInfo(force) {
  if (!force && bluetoothCache.value && Date.now() - bluetoothCache.at < 6000) return Promise.resolve(bluetoothCache.value);
  if (bluetoothPending) return bluetoothPending;
  const script = RADIO_PREAMBLE + `
try {
  $radios = Await ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]])
  foreach($r in $radios) { 'R|' + $r.Kind + '|' + $r.State }
} catch { 'RERR' }
` + BLUETOOTH_ENUM_SCRIPT;
  bluetoothPending = runPowerShell(script, 14000).then(text => {
    bluetoothPending = null;
    const value = parseBluetoothInfo(text);
    if (value.radio !== null) {
      radioCache = { at: Date.now(), value: { wifi: radioCache.value ? radioCache.value.wifi : null, bluetooth: value.radio } };
    }
    if (value.radio !== null || value.devices.length) bluetoothCache = { at: Date.now(), value };
    return bluetoothCache.value || value;
  }).catch(() => {
    bluetoothPending = null;
    return bluetoothCache.value || { supported: false, radio: null, devices: [] };
  });
  return bluetoothPending;
}

/* 蓝牙面板打开期间保持一个 PowerShell 进程，每 2s 重新枚举并推送变化，做到接近实时。 */
let bluetoothWatch = { child: null, pending: null, buffer: '', signature: '' };

function stopBluetoothWatch() {
  const child = bluetoothWatch.child;
  bluetoothWatch.child = null;
  bluetoothWatch.pending = null;
  bluetoothWatch.buffer = '';
  if (child) {
    try { child.kill(); } catch (error) {}
  }
}

function handleBluetoothWatchLine(line) {
  if (!line) return;
  if (line === 'BEGIN') {
    bluetoothWatch.pending = { wifi: null, bluetooth: null, devices: [] };
    return;
  }
  if (line === 'END') {
    const pending = bluetoothWatch.pending;
    bluetoothWatch.pending = null;
    if (!pending) return;
    const devices = pending.devices.slice().sort((a, b) => (Number(b.connected) - Number(a.connected)) || a.name.localeCompare(b.name, 'zh-CN'));
    const data = { supported: pending.bluetooth !== null, radio: pending.bluetooth, devices };
    if (pending.wifi !== null || pending.bluetooth !== null) {
      radioCache = { at: Date.now(), value: { wifi: pending.wifi, bluetooth: pending.bluetooth } };
    }
    if (pending.bluetooth !== null || devices.length) bluetoothCache = { at: Date.now(), value: data };
    const signature = `${pending.bluetooth}|${devices.map(item => `${item.id || item.name}:${item.connected ? '1' : '0'}:${item.battery == null ? '' : item.battery}`).join('|')}`;
    if (signature === bluetoothWatch.signature) return;
    bluetoothWatch.signature = signature;
    if (dockWindow && !dockWindow.isDestroyed()) {
      dockWindow.webContents.send('lumen:bluetooth-live', data);
    }
    return;
  }
  const radio = line.match(/^R\|([^|]+)\|([^|]+)/);
  if (radio && bluetoothWatch.pending) {
    const on = radio[2] === 'On';
    if (radio[1] === 'Bluetooth') bluetoothWatch.pending.bluetooth = on;
    else if (radio[1] === 'WiFi') bluetoothWatch.pending.wifi = on;
    return;
  }
  const device = parseBluetoothDeviceLine(line);
  if (device && bluetoothWatch.pending) {
    bluetoothWatch.pending.devices.push(device);
  }
}

function startBluetoothWatch() {
  if (CAPTURE_MODE || bluetoothWatch.child) return;
  const script = RADIO_PREAMBLE + `
while ($true) {
  'BEGIN'
  try {
    $radios = Await ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]])
    foreach($r in $radios) { 'R|' + $r.Kind + '|' + $r.State }
  } catch { 'RERR' }
` + BLUETOOTH_ENUM_SCRIPT + `
  'END'
  [Console]::Out.Flush()
  Start-Sleep -Milliseconds 2000
}
`;
  try {
    const encoded = Buffer.from(`$ProgressPreference = 'SilentlyContinue'\n[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n${script}`, 'utf16le').toString('base64');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
    });
    bluetoothWatch.child = child;
    bluetoothWatch.buffer = '';
    bluetoothWatch.pending = null;
    bluetoothWatch.signature = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      bluetoothWatch.buffer += chunk;
      const lines = bluetoothWatch.buffer.split(/\r?\n/);
      bluetoothWatch.buffer = lines.pop() || '';
      lines.forEach(line => handleBluetoothWatchLine(line.trim()));
    });
    child.on('exit', () => { bluetoothWatch.child = null; });
    child.on('error', () => { bluetoothWatch.child = null; });
  } catch (error) {
    bluetoothWatch.child = null;
  }
}

function runNetsh(args) {
  return new Promise(resolve => {
    execFile('netsh.exe', args, { windowsHide: true, timeout: 6000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      resolve(error ? '' : String(stdout || ''));
    });
  });
}

function parseWifiProfiles(text) {
  const names = new Set();
  String(text || '').split(/\r?\n/).forEach(line => {
    const match = line.match(/^\s*(?:All User Profile|所有用户配置文件)\s*:\s*(.+?)\s*$/i);
    if (match && match[1]) names.add(match[1]);
  });
  return names;
}

function parseWifiNetworkList(text, profiles) {
  const map = new Map();
  let current = null;
  String(text || '').split(/\r?\n/).forEach(line => {
    const ssid = line.match(/^\s*SSID\s+\d+\s*:\s*(.*)$/i);
    if (ssid) {
      const name = ssid[1].trim();
      current = name ? { name, signal: 0, secure: true, known: profiles.has(name), connected: false } : null;
      if (current) map.set(name, current);
      return;
    }
    if (!current) return;
    const auth = line.match(/^\s*(?:Authentication|身份验证)\s*:\s*(.*)$/i);
    if (auth) current.secure = !/^(open|none|无|开放)/i.test(auth[1].trim());
    // netsh is localized and may put a space (or full-width punctuation) before the percent sign.
    const signal = line.match(/[:：]\s*(\d+)\s*[%％]\s*$/);
    if (signal) current.signal = Math.max(current.signal, Number(signal[1]));
  });
  return Array.from(map.values());
}

let wifiNetworksCache = { at: 0, value: null };
let wifiNetworksPending = null;

function readNativeWifi() {
  return new Promise(resolve => {
    const helper = ensureSystemHelper();
    if (!helper) { resolve(null); return; }
    execFile(helper, ['wifi'], { windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error || !String(stdout).startsWith('S\t')) { resolve(null); return; }
      const lines = String(stdout).trim().split(/\r?\n/);
      const state = lines.shift().split('\t')[1];
      const byName = new Map();
      let errorCode = 0;
      for (const line of lines) {
        const parts = line.split('\t');
        if (parts[0] === 'E') errorCode = Number(parts[1]) || -1;
        if (parts[0] !== 'N' || parts.length < 6) continue;
        const name = Buffer.from(parts[1], 'base64').toString('utf8');
        const item = { name, signal: Math.max(0, Math.min(100, Number(parts[2]) || 0)), secure: parts[3] === '1', known: parts[4] === '1', connected: parts[5] === '1' };
        const existing = byName.get(name);
        if (!existing) byName.set(name, item);
        else {
          const signal = Math.max(existing.signal, item.signal);
          if (item.connected || (!existing.connected && item.signal > existing.signal)) byName.set(name, { ...item, known: item.known || existing.known });
          byName.get(name).signal = signal;
          byName.get(name).known = existing.known || item.known;
        }
      }
      const networks = [...byName.values()];
      networks.sort((a, b) => Number(b.connected) - Number(a.connected) || Number(b.known) - Number(a.known) || b.signal - a.signal);
      const current = networks.find(net => net.connected);
      resolve({ ok: state !== 'unavailable' && (!errorCode || networks.length > 0), state, errorCode, message: errorCode === 5 && !networks.length ? 'Windows 未允许读取附近网络，请检查系统定位权限。' : '', ssid: current ? current.name : '', signal: current ? current.signal : null, networks: networks.slice(0, 14) });
    });
  });
}

function scanWifiNetworks(force) {
  if (!force && wifiNetworksCache.value && Date.now() - wifiNetworksCache.at < 5000) return Promise.resolve(wifiNetworksCache.value);
  if (wifiNetworksPending) return wifiNetworksPending;
  wifiNetworksPending = readNativeWifi().then(async native => {
    if (native) {
      const radios = await readRadios();
      const value = { ...native, radio: typeof radios.wifi === 'boolean' ? radios.wifi : null };
      wifiNetworksCache = { at: Date.now(), value };
      wifiNetworksPending = null;
      return value;
    }
    return Promise.all([
    runNetsh(['wlan', 'show', 'interfaces']),
    runNetsh(['wlan', 'show', 'networks', 'mode=bssid']),
    runNetsh(['wlan', 'show', 'profiles']),
    readRadios()
  ]).then(([ifaceText, networksText, profilesText, radios]) => {
    wifiNetworksPending = null;
    const stateMatch = ifaceText.match(/^\s*(?:State|状态)\s*:\s*(.+)$/mi);
    const ssidMatch = ifaceText.match(/^\s*SSID\s*:\s*(.+)$/mi);
    const signalMatch = ifaceText.match(/^\s*(?:Signal|信号)\s*[:：]\s*(\d+)\s*[%％]/mi);
    const stateText = stateMatch ? stateMatch[1].trim().toLowerCase() : '';
    const connected = /^(connected|已连接)(?:\s|$)/i.test(stateText);
    const profiles = parseWifiProfiles(profilesText);
    const networks = parseWifiNetworkList(networksText, profiles);
    if (connected && ssidMatch) {
      const ssid = ssidMatch[1].trim();
      const item = networks.find(net => net.name === ssid);
      if (item) { item.connected = true; if (signalMatch) item.signal = Number(signalMatch[1]); }
      else networks.unshift({ name: ssid, signal: signalMatch ? Number(signalMatch[1]) : 0, secure: true, known: true, connected: true });
    }
    networks.sort((a, b) => (Number(b.connected) - Number(a.connected))
      || (Number(b.known) - Number(a.known))
      || (b.signal - a.signal));
    const value = {
      ok: networks.length > 0 || Boolean(stateMatch),
      radio: typeof radios.wifi === 'boolean' ? radios.wifi : null,
      state: connected ? 'connected' : (stateText ? 'disconnected' : 'unknown'),
      ssid: connected && ssidMatch ? ssidMatch[1].trim() : '',
      signal: signalMatch ? Number(signalMatch[1]) : null,
      networks: networks.slice(0, 14)
    };
    wifiNetworksCache = { at: Date.now(), value };
    return value;
    });
  }).catch(() => {
    wifiNetworksPending = null;
    return wifiNetworksCache.value || { ok: false, radio: null, state: 'unknown', ssid: '', networks: [] };
  });
  return wifiNetworksPending;
}

function connectWifi(ssid) {
  return new Promise(resolve => {
    const name = String(ssid || '').trim();
    if (!name) { resolve({ ok: false, message: 'invalid ssid' }); return; }
    execFile('netsh.exe', ['wlan', 'connect', `name=${name}`, `ssid=${name}`], { windowsHide: true, timeout: 8000 }, (error, stdout) => {
      wifiNetworksCache = { at: 0, value: null };
      const text = String(stdout || '').trim();
      const failed = Boolean(error) || /失败|failure|error|不存在|not found/i.test(text);
      resolve({ ok: !failed, message: text.slice(0, 200) });
    });
  });
}

function disconnectWifi() {
  return new Promise(resolve => {
    execFile('netsh.exe', ['wlan', 'disconnect'], { windowsHide: true, timeout: 5000 }, (error, stdout) => {
      wifiNetworksCache = { at: 0, value: null };
      resolve({ ok: !error, message: String(stdout || '').trim().slice(0, 200) });
    });
  });
}

// 主动触发一次 WLAN 扫描，否则 netsh 只会读到系统上一次的扫描缓存（经常只有 1-2 个网络）。
const WLAN_SCAN_SCRIPT = `
Add-Type -TypeDefinition 'using System;
using System.Runtime.InteropServices;
public class LumenWlanScan {
  [DllImport("wlanapi.dll")] public static extern int WlanOpenHandle(uint ver, IntPtr ctx, out uint verOut, out IntPtr handle);
  [DllImport("wlanapi.dll")] public static extern int WlanEnumInterfaces(IntPtr handle, IntPtr ctx, out IntPtr list);
  [DllImport("wlanapi.dll")] public static extern int WlanScan(IntPtr handle, ref Guid guid, IntPtr ssid, IntPtr ie, IntPtr res);
  [DllImport("wlanapi.dll")] public static extern int WlanCloseHandle(IntPtr handle, IntPtr ctx);
  [DllImport("wlanapi.dll")] public static extern void WlanFreeMemory(IntPtr p);
  public static string Scan() {
    IntPtr h; uint v;
    if (WlanOpenHandle(2, IntPtr.Zero, out v, out h) != 0) return "open-failed";
    IntPtr list = IntPtr.Zero;
    if (WlanEnumInterfaces(h, IntPtr.Zero, out list) != 0) { WlanCloseHandle(h, IntPtr.Zero); return "enum-failed"; }
    int count = Marshal.ReadInt32(list);
    if (count < 1) { WlanFreeMemory(list); WlanCloseHandle(h, IntPtr.Zero); return "no-interface"; }
    IntPtr item = (IntPtr)((long)list + 8);
    Guid guid = Marshal.PtrToStructure<Guid>(item);
    int rc = WlanScan(h, ref guid, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    WlanFreeMemory(list); WlanCloseHandle(h, IntPtr.Zero);
    return rc == 0 ? "ok" : "scan-failed:" + rc;
  }
}'
[LumenWlanScan]::Scan()
`;

let wifiScanBusy = false;

function triggerWifiScan() {
  if (wifiScanBusy) return;
  wifiScanBusy = true;
  runPowerShell(WLAN_SCAN_SCRIPT, 15000)
    .then(() => new Promise(resolve => setTimeout(resolve, 3200)))
    .then(() => scanWifiNetworks(true))
    .then(data => {
      wifiScanBusy = false;
      if (dockWindow && !dockWindow.isDestroyed()) dockWindow.webContents.send('lumen:wifi-updated', data);
    })
    .catch(() => { wifiScanBusy = false; });
}

let bluetoothNewCache = { at: 0, value: null };
let bluetoothNewPending = null;

function scanBluetoothNewDevices(force) {
  if (!force && bluetoothNewCache.value && Date.now() - bluetoothNewCache.at < 120000) return Promise.resolve(bluetoothNewCache.value);
  if (bluetoothNewPending) return bluetoothNewPending;
  const script = RADIO_PREAMBLE + `
$null = [Windows.Devices.Enumeration.DeviceInformation,Windows.Devices.Enumeration,ContentType=WindowsRuntime]
$null = [Windows.Devices.Bluetooth.BluetoothDevice,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]
try {
  $sel = [Windows.Devices.Bluetooth.BluetoothDevice]::GetDeviceSelectorFromPairingState($false)
  $list = Await ([Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync($sel)) ([Windows.Devices.Enumeration.DeviceInformationCollection])
  foreach($d in $list) { if($d.Name) { 'U|' + $d.Name } }
} catch { 'UERR' }
`;
  bluetoothNewPending = runPowerShell(script, 45000).then(text => {
    bluetoothNewPending = null;
    const names = [];
    String(text || '').split(/\r?\n/).forEach(line => {
      const value = line.trim();
      if (!value.startsWith('U|')) return;
      const name = value.slice(2).trim();
      if (name && !names.includes(name)) names.push(name);
    });
    const result = { ok: names.length > 0, devices: names.slice(0, 10).map(name => ({ name })) };
    bluetoothNewCache = { at: Date.now(), value: result };
    return result;
  }).catch(() => {
    bluetoothNewPending = null;
    return { ok: false, devices: [] };
  });
  return bluetoothNewPending;
}

function ignoredNotification(item) {
  const id = String(item && item.appId || '').toLowerCase();
  const title = String(item && item.title || '');
  const body = String(item && item.body || '');
  // Microsoft To Do 的“你好，你今天想做什么”和 Windows 设置测试通知是系统自带
  // 的模板/测试内容，用户明确不需要，不进入 Lumen 通知组件。
  if (id.startsWith('microsoft.todos') || id.includes('microsoft.todo')) return true;
  if (title.includes('你好，你今天想做什么') || body.includes('你好，你今天想做什么')) return true;
  if (title === '测试通知标题' && body === '测试通知内容') return true;
  // 清理 Lumen 调试期间写入的 QQ 测试通知，避免启动时残留卡片。
  if (isQqNotificationAppId(id)
    && (title === 'QQ 测试发送者' || title === '测试发送者')
    && (body === 'QQ 测试消息' || body === '测试消息内容')) return true;
  return false;
}

function isQqNotificationAppId(appId) {
  return /^qq(?:nt)?(?:\.exe)?$/i.test(String(appId || '').trim());
}

function scanNotifications() {
  if (notificationScanBusy) return Promise.resolve(notificationCache);
  const helper = ensureSystemHelper();
  if (!helper) return Promise.resolve(notificationCache);
  notificationScanBusy = true;
  const since = Date.now() - 24 * 60 * 60 * 1000;
  return new Promise(resolve => {
    execFile(helper, ['notifications', String(since)], { windowsHide: true, timeout: 6000, maxBuffer: 512 * 1024 }, (error, stdout) => {
      notificationScanBusy = false;
      if (error) { resolve(notificationCache); return; }
      const items = [];
      String(stdout || '').split(/\r?\n/).forEach(line => {
        const parts = line.split('\t');
        if (parts[0] !== 'N' || parts.length < 6) return;
        const order = Number(parts[1]);
        const time = Number(parts[2]);
        const appId = parts[3] || '';
        const title = parts[4] || '';
        const body = parts[5] || '';
        const launch = parts[6] || '';
        if (!Number.isFinite(order) || !appId) return;
        items.push({ order, time: Number.isFinite(time) ? time : Date.now(), appId, title, body, launch });
      });
      items.sort((a, b) => b.order - a.order);
      // Windows 通知库负责 QQ 等系统通知；微信自有弹窗/消息库继续走 toast 队列。
      const now = Date.now();
      const dbItems = items
        .filter(item => !ignoredNotification(item))
        .filter(item => !isNotificationDismissed(item))
        .filter(item => Number(item.time || 0) > notificationsClearedAt)
        .map(item => ({ ...item, source: 'windowsdb' }))
        .slice(0, 24);
      // QQ 的系统 toast 在通知中心被 QQ 自己移除得很快，3 秒扫描稍晚一点条目
      // 就会从库里消失，组件里的 QQ 卡片也会被下一次扫描整批替换掉。这里把
      // 最近 10 分钟读到过的 QQ 条目留在缓存里，直到用户点掉或自然过期。
      const dbKeys = new Set(dbItems.map(notificationItemKey));
      const retainedQq = notificationCache.filter(item => item && item.source === 'windowsdb'
        && isQqNotificationAppId(item.appId)
        && !isNotificationDismissed(item)
        && !ignoredNotification(item)
        && Number(item.time || 0) > notificationsClearedAt
        && now - Number(item.time || 0) < 10 * 60 * 1000
        && !dbKeys.has(notificationItemKey(item)));
      const dbTextKeys = new Set(dbItems.map(item => `${String(item.title || '').trim()}|${String(item.body || '').trim()}`));
      const toastItems = notificationCache.filter(item => item && (item.source === 'toast' || item.source === 'wechatdb' || item.source === 'qqtoast')
        && !isNotificationDismissed(item)
        && !ignoredNotification(item)
        && Number(item.time || 0) > notificationsClearedAt
        && now - Number(item.time || 0) < 10 * 60 * 1000
        && !dbTextKeys.has(`${String(item.title || '').trim()}|${String(item.body || '').trim()}`));
      notificationCache = [...toastItems, ...dbItems, ...retainedQq]
        .sort((a, b) => Number(b.time || 0) - Number(a.time || 0))
        .slice(0, 24);
      broadcastNotificationCache();
      resolve(notificationCache);
    });
  });
}

function broadcastNotificationCache() {
  for (const target of [dockWindow, widgetWindow]) {
    if (!target || target.isDestroyed()) continue;
    try { target.webContents.send('lumen:notifications', notificationCache); } catch (error) {}
  }
}

// Windows 通知库只保存部分 toast；QQ/微信的自定义弹窗不会进库。
// 这里常驻一个 LumenSystem notifwatch，轮询可见的小通知窗口并读 UIA 文本。
function startNotifWatch() {
  if (notifWatch || CAPTURE_MODE || runtimePolicy.paused) return;
  const helper = ensureSystemHelper();
  if (!helper) return;
  try {
    notifWatch = spawn(helper, ['notifwatch', String(process.pid)], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
  } catch (error) {
    notifWatch = null;
    return;
  }
  diagLog('info', 'notifwatch', '系统通知弹窗监听已启动');
  notifWatch.stdout.setEncoding('utf8');
  let buffer = '';
  notifWatch.stdout.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    lines.forEach(handleToastLine);
  });
  const child=notifWatch;
  child.on('exit', () => { if(notifWatch===child) notifWatch = null; });
  child.on('error', () => { if(notifWatch===child) notifWatch = null; });
}

function handleToastLine(line) {
  const raw = String(line || '').replace(/\n/g, '');
  const parts = raw.split('\t');
  // T\t<hwnd>\t<pid>\t<owner>\t<proc>\t<texts...>
  if (parts[0] !== 'T' || parts.length < 5) return;
  const hwnd = Number(parts[1]) || 0;
  const pid = Number(parts[2]) || 0;
  const owner = Number(parts[3]) || 0;
  const proc = String(parts[4] || '');
  const texts = parts.slice(5).map(text => String(text || '').trim()).filter(Boolean);
  const processKey = proc.toLowerCase();
  // QQ 已改为 Windows 11 通知库（带账号级 launch）；notifwatch 只处理微信等
  // 仍不进系统通知库的应用。
  let appId = '';
  if (processKey.includes('wechat') || processKey.includes('weixin')) appId = 'wechat';
  else if (texts.some(text => /wechat|weixin|^微信$/i.test(text))) appId = 'wechat';
  if (!appId) return;
  if (ignoredNotification({ appId, title: texts[0] || '', body: texts.slice(1).join(' ') })) return;
  const appName = '微信';
  // 微信库监听可能已经推送过同一条消息，避免同一条微信消息加两次角标。
  if (appId === 'wechat' && notificationCache.some(entry => entry && entry.source === 'wechatdb'
    && Date.now() - Number(entry.time || 0) < 7000)) return;
  const cleaned = texts.filter(text => !/^(qq|微信|wechat|weixin|关闭|close|×|x|chrome legacy window)$/i.test(text)
    && !/chrome_widgetwin|chromium/i.test(text));
  // 与早期 UIA 版本保持一致：第一条是发送者/群名，其余是消息正文。
  const title = cleaned[0] || `${appName} 新消息`;
  const body = cleaned.slice(1).join(' · ') || (cleaned.length ? '新消息' : '点击打开应用');
  const key = `${appId}|${title}|${body}`;
  const now = Date.now();
  // 同一个弹窗的重复行由 helper 的 hwnd 去重处理；这里只挡 2 秒内完全相同的行。
  // 之前按 title|body 去重 5 分钟，会把后续 QQ/微信消息全部吞掉，表现为角标/组件不再新增。
  if (toastSeen.has(key) && now - toastSeen.get(key) < 2000) return;
  toastSeen.set(key, now);
  if (toastSeen.size > 200) {
    for (const [oldKey, oldAt] of toastSeen) {
      if (now - oldAt > 10 * 1000) toastSeen.delete(oldKey);
    }
  }
  const item = { order: now, time: now, appId, title, body, source: 'toast', hwnd, pid, owner };
  // 保留所有历史 toast（最多 24 条），不能只留最后一条，否则多条 QQ 消息会互相覆盖，
  // 组件里永远只剩一条，看起来像“通知队列不工作”。
  const itemKey = notificationItemKey(item);
  notificationCache = [item, ...notificationCache.filter(entry => !entry || notificationItemKey(entry) !== itemKey)].slice(0, 24);
  broadcastNotificationCache();
  diagLog('info', 'notifwatch', `${appId} ${title} | ${body}`);
}

function notificationDatabaseStamp() {
  try {
    const local = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Local');
    const dir = path.join(local, 'Microsoft', 'Windows', 'Notifications');
    let stamp = '';
    for (const name of ['wpndatabase.db', 'wpndatabase.db-wal']) {
      try {
        const stat = fs.statSync(path.join(dir, name));
        stamp += `${name}:${stat.mtimeMs}:${stat.size}|`;
      } catch (error) {}
    }
    return stamp;
  } catch (error) {
    return '';
  }
}

function stopQqPrewarm() {
  const child = qqPrewarm;
  const commandFile = qqPrewarmCommand;
  qqPrewarm = null;
  qqPrewarmCommand = null;
  qqPrewarmReady = null;
  if (commandFile) {
    try { fs.writeFileSync(commandFile, 'Q'); } catch (error) {}
    setTimeout(() => { try { fs.rmSync(commandFile, { force: true }); } catch (error) {} }, 400);
  }
  if (!child) return;
  setTimeout(() => { try { child.kill(); } catch (error) {} }, 350);
}

function startQqPrewarm() {
  if (!IS_ONE_EDITION || CAPTURE_MODE || qqPrewarm) return;
  const helper = ensureSystemHelper();
  if (!helper) return;
  const commandFile = path.join(process.env.TEMP || '.', `lumen-qq-prewarm-${process.pid}.cmd`);
  try { fs.rmSync(commandFile, { force: true }); } catch (error) {}
  try {
    qqPrewarm = spawn(helper, ['qqprewarm', commandFile, String(process.pid)], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    qqPrewarmCommand = commandFile;
  } catch (error) {
    qqPrewarm = null;
    qqPrewarmCommand = null;
    return;
  }
  const child = qqPrewarm;
  child.stdout.setEncoding('utf8');
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    lines.forEach(line => {
      const parts = line.split('\t');
      if (parts[0] === 'R') {
        qqPrewarmReady = { uin: parts[1] || '', status: parts[2] || 'empty' };
        diagLog('info', 'qq-prewarm', `cached uin=${qqPrewarmReady.uin || 'none'} status=${qqPrewarmReady.status}`);
        return;
      }
      if (parts[0] !== 'P') return;
      const result = {
        ok: ['activated', 'requested'].includes(parts[2] || ''),
        confirmed: (parts[2] || '') === 'activated',
        retracted: false,
        uin: parts[1] || '',
        status: parts[2] || 'unavailable',
        hwnd: Number(parts[3]) || 0
      };
      if (qqPrewarmFinish) qqPrewarmFinish(result);
    });
  });
  child.on('exit', () => {
    if (qqPrewarm === child) {
      qqPrewarm = null;
      qqPrewarmCommand = null;
      qqPrewarmReady = null;
    }
    if (qqPrewarmFinish) qqPrewarmFinish(null);
  });
  child.on('error', () => {
    if (qqPrewarm === child) { qqPrewarm = null; qqPrewarmCommand = null; qqPrewarmReady = null; }
    if (qqPrewarmFinish) qqPrewarmFinish(null);
  });
}

function activateQQViaPrewarm(preferred) {
  if (!qqPrewarm) return Promise.resolve(null);
  if (qqPrewarmPending) return qqPrewarmPending;
  qqPrewarmPending = new Promise(resolve => {
    let done = false;
    const finish = result => {
      if (done) return;
      done = true;
      qqPrewarmPending = null;
      qqPrewarmFinish = null;
      resolve(result);
    };
    qqPrewarmFinish = finish;
    const timer = setTimeout(() => {
      finish(null);
      stopQqPrewarm();
    }, 3000);
    const originalFinish = finish;
    qqPrewarmFinish = result => { clearTimeout(timer); originalFinish(result); };
    try {
      if (!qqPrewarmCommand) throw new Error('prewarm command channel is unavailable');
      fs.writeFileSync(qqPrewarmCommand, preferred ? `A\t${preferred}` : 'A');
    } catch (error) {
      clearTimeout(timer);
      finish(null);
    }
  });
  return qqPrewarmPending;
}

function startQQToastWatch() {
  if (qqToastWatch || CAPTURE_MODE) return;
  const helper = ensureSystemHelper();
  if (!helper) return;
  try {
    qqToastWatch = spawn(helper, ['qqtwatch', String(process.pid)], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
  } catch (error) {
    qqToastWatch = null;
    return;
  }
  diagLog('info', 'qqtwatch', 'QQ 通知历史监听已启动');
  qqToastWatch.stdout.setEncoding('utf8');
  let buffer = '';
  qqToastWatch.stdout.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    lines.forEach(handleQQToastLine);
  });
  const child = qqToastWatch;
  child.on('exit', () => { if (qqToastWatch === child) qqToastWatch = null; });
  child.on('error', () => { if (qqToastWatch === child) qqToastWatch = null; });
}

function handleQQToastLine(line) {
  const raw = String(line || '').replace(/\n/g, '');
  const parts = raw.split('\t');
  // Q\t<group>\t<tag>\t<标题/发送者>\t<正文>\t<launch>
  if (parts[0] !== 'Q' || parts.length < 6) return;
  const group = String(parts[1] || '');
  const tag = String(parts[2] || '');
  const title = String(parts[3] || '').trim() || 'QQ 新消息';
  const body = String(parts[4] || '').trim() || '点击打开应用';
  const launch = String(parts.slice(5).join('\t') || '').trim();
  // 只接受 QQ 的真实 externalCommand launch；测试 toast 的 ntqq-notification://test
  // 以及“测试发送者/测试消息内容”都不进入组件。
  if (!/^ntqq-notification:\/\/externalCommand(?:[?#]|$)/i.test(launch)) return;
  if ((title === 'QQ 测试发送者' || title === '测试发送者')
    && (body === 'QQ 测试消息' || body === '测试消息内容')) return;
  const key = `${group}|${tag}|${title}|${body}`;
  const now = Date.now();
  if (qqToastSeen.has(key) && now - qqToastSeen.get(key) < 60 * 1000) return;
  qqToastSeen.set(key, now);
  if (qqToastSeen.size > 200) {
    for (const [oldKey, at] of qqToastSeen) {
      if (now - at > 10 * 60 * 1000) qqToastSeen.delete(oldKey);
    }
  }
  const item = { order: now, time: now, appId: 'qq', title, body, source: 'qqtoast', hwnd: 0, pid: 0, owner: 0, launch, group, tag };
  // 同一接收账号只保留最新一条 QQ toast；不同账号的消息各自保留一张卡片。
  notificationCache = [item, ...notificationCache.filter(entry => !entry
    || !(entry.source === 'qqtoast' && String(entry.group || '') === group))].slice(0, 24);
  broadcastNotificationCache();
  diagLog('info', 'qqtwatch', `${group || 'QQ'} ${title} | ${body}`);
}

function startNotificationPoll() {
  if (notificationTimer) clearInterval(notificationTimer);
  if (notificationDbWatchTimer) clearInterval(notificationDbWatchTimer);
  const pollNotifications = () => {
    // Locks and sleep pause background notification work. Quiet mode, full-screen,
    // and battery saver only affect presentation/performance sampling; messages keep
    // the baseline receive cadence while the desktop is active.
    if (runtimePolicy.paused) return;
    scanNotifications();
    if (!notifWatch) startNotifWatch();
    if (!qqToastWatch) startQQToastWatch();
    if (!wechatWatchTimer) startWeChatWatch();
  };
  pollNotifications();
  // Keep the 0.9.37 database cadence so short-lived Windows notifications are read
  // promptly, including while low-power sampling is enabled.
  notificationTimer = setInterval(pollNotifications, 3000);
  // QQ 的 toast 可能只存在几秒就被 QQ 从通知中心移除，固定 3 秒扫描会漏掉。
  // 监听通知库/WAL 的写入时间戳，一有变化立刻补扫一次；项目本身仍是 3 秒基准。
  notificationDbStampValue = notificationDatabaseStamp();
  notificationDbWatchTimer = setInterval(() => {
    if (runtimePolicy.paused) return;
    const stamp = notificationDatabaseStamp();
    if (!stamp || stamp === notificationDbStampValue) return;
    notificationDbStampValue = stamp;
    scanNotifications();
  }, 1000);
}

// 微信 4.x 的消息库路径写在 %APPDATA%\Tencent\xwechat\config\*.ini 的盘符路径行里；
// 微信没有 QQ 那样的可见消息弹窗，任务栏隐藏时连托盘 toast 都不会出现。
// 这里监听 message_0.db / session.db 的主库文件变化，作为“收到消息”的兜底信号。
const wechatDbState = new Map();
let wechatWatchTimer = null;
let wechatDbNoticeAt = 0;


function findWeChatMessageDbs() {
  const dbs = [];
  const roots = new Set();
  try {
    const configDir = path.join(app.getPath('appData'), 'Tencent', 'xwechat', 'config');
    for (const name of fs.readdirSync(configDir)) {
      if (!String(name).toLowerCase().endsWith('.ini')) continue;
      let lines = [];
      try { lines = fs.readFileSync(path.join(configDir, name), 'utf8').split(/\r?\n/); } catch (error) { continue; }
      for (const line of lines) {
        const value = line.trim();
        if (!/^[A-Za-z]:[\\/]/.test(value)) continue;
        try { if (fs.statSync(value).isDirectory()) roots.add(value); } catch (error) {}
      }
    }
  } catch (error) {}
  for (const root of roots) {
    try {
      const xroot = path.join(root, 'xwechat_files');
      if (!fs.existsSync(xroot)) continue;
      for (const user of fs.readdirSync(xroot)) {
        const messageDb = path.join(xroot, user, 'db_storage', 'message', 'message_0.db');
        const sessionDb = path.join(xroot, user, 'db_storage', 'session', 'session.db');
        if (fs.existsSync(messageDb)) dbs.push(messageDb);
        if (fs.existsSync(sessionDb)) dbs.push(sessionDb);
      }
    } catch (error) {}
  }
  // 微信 3.x 兼容
  try {
    const legacy = path.join(process.env.USERPROFILE || '', 'Documents', 'WeChat Files');
    if (fs.existsSync(legacy)) {
      for (const user of fs.readdirSync(legacy)) {
        const db = path.join(legacy, user, 'Msg', 'Msg3.0.db');
        if (fs.existsSync(db)) dbs.push(db);
      }
    }
  } catch (error) {}
  return [...new Set(dbs)];
}

function pushWeChatDbNotification() {
  // 微信 4 的免打扰状态在加密库里，Aether 无法按单个群/人读取；
  // 提供全局“微信提醒”开关，关闭后不因消息库变化弹提醒。
  if (runtimePrefs.wechatNotify === false) return;
  const now = Date.now();
  // 弹窗监听已经抓到同一波微信消息时，不再重复推送。
  if (notificationCache.some(entry => entry && entry.appId === 'wechat' && entry.source === 'toast'
    && now - Number(entry.time || 0) < 7000)) {
    diagLog('info', 'wechatwatch', '近期已有微信弹窗通知，跳过');
    return;
  }
  const item = { order: now, time: now, appId: 'wechat', title: '微信 新消息', body: '点击打开应用', source: 'wechatdb', hwnd: 0, pid: 0, owner: 0 };
  notificationCache = [item, ...notificationCache.filter(entry => !entry || entry.source !== 'wechatdb')].slice(0, 24);
  broadcastNotificationCache();
  diagLog('info', 'wechatwatch', '微信消息库发生变化，已推送通知');
}

function startWeChatWatch() {
  if (wechatWatchTimer || CAPTURE_MODE) return;
  const dbs = findWeChatMessageDbs();
  if (!dbs.length) {
    diagLog('info', 'wechatwatch', '未找到微信消息库，30 秒后重试');
    setTimeout(() => { if (!wechatWatchTimer) startWeChatWatch(); }, 30000);
    return;
  }
  for (const db of dbs) {
    try {
      const stat = fs.statSync(db);
      wechatDbState.set(db, `${stat.mtimeMs}:${stat.size}`);
    } catch (error) {}
  }
  diagLog('info', 'wechatwatch', `监听 ${dbs.length} 个微信消息库`);
  wechatWatchTimer = setInterval(() => {
    let changed = false;
    for (const db of dbs) {
      try {
        const stat = fs.statSync(db);
        const key = `${stat.mtimeMs}:${stat.size}`;
        if (wechatDbState.get(db) !== key) {
          wechatDbState.set(db, key);
          changed = true;
        }
      } catch (error) {}
    }
    if (!changed) return;
    if (runtimePrefs.wechatNotify === false) return;
    const now = Date.now();
    if (now - wechatDbNoticeAt < 3000) return;
    wechatDbNoticeAt = now;
    const helper = ensureSystemHelper();
    if (!helper) { pushWeChatDbNotification(); return; }
    execFile(helper, ['fg'], { windowsHide: true, timeout: 3000, maxBuffer: 16 * 1024 }, (error, stdout) => {
      // 用户正在微信里聊天时，库变化多为自己发消息，不再弹提醒。
      if (!error && /weixin|wechat/i.test(String(stdout || '').trim())) return;
      pushWeChatDbNotification();
    });
  }, 1000);
}

function scanAttention() {
  // Keep collecting attention state while quiet/full-screen modes suppress new
  // popups; only a locked or suspended session pauses the watcher.
  if (runtimePolicy.paused) return Promise.resolve(attentionCache);
  if (attentionScanBusy) return Promise.resolve(attentionCache);
  const helper = ensureSystemHelper();
  if (!helper) return Promise.resolve(attentionCache);
  attentionScanBusy = true;
  return new Promise(resolve => {
    execFile(helper, ['attention'], { windowsHide: true, timeout: 5000, maxBuffer: 128 * 1024 }, (error, stdout) => {
      attentionScanBusy = false;
      if (error) { resolve(attentionCache); return; }
      const items = [];
      String(stdout || '').split(/\r?\n/).forEach(line => {
        const parts = line.split('\t');
        if (parts[0] !== 'A' || parts.length < 4) return;
        const name = parts[1] || '';
        const status = parts[2] || '';
        const help = parts[3] || '';
        if (!name) return;
        // QQ 的通知计数由 Windows 通知库负责；这里丢掉任务栏级的 QQ 提醒，
        // 避免应用级角标和多开账号的 Windows 通知计数重复。
        if (/^\s*qq(\.exe)?\s*$/i.test(name)) return;
        // 用户明确不需要 Microsoft To Do / 待办模板提醒。
        if (/microsoft.*(todo|to do|待办)|^\s*(to do|待办)/i.test(name)) return;
        items.push({ name, status, help });
      });
      // 任务栏被隐藏时，Windows 11 的 UIA 树读不到 TaskListButton，扫描会返回空。
      // 这并不代表“用户已读”：保留最近一次非空结果，避免刚弹出的 QQ/微信
      // 角标在 2.5 秒后自行消失；超过 10 分钟或任务栏恢复可见后正常清空。
      if (!items.length && taskbarHidden && attentionCache.length
        && Date.now() - attentionCacheAt < 10 * 60 * 1000) {
        resolve(attentionCache);
        return;
      }
      attentionCache = items;
      if (items.length) attentionCacheAt = Date.now();
      for (const target of [dockWindow, widgetWindow]) {
        if (!target || target.isDestroyed()) continue;
        try { target.webContents.send('lumen:attention', attentionCache); } catch (error) {}
      }
      resolve(attentionCache);
    });
  });
}

function startAttentionPoll() {
  if (attentionTimer) clearInterval(attentionTimer);
  scanAttention();
  attentionTimer = setInterval(scanAttention, 2500);
}

function runSystemHelper(mode) {
  const helper = ensureSystemHelper();
  if (!helper) return Promise.resolve(false);
  return new Promise(resolve => {
    execFile(helper, mode, { windowsHide: true, timeout: 3000 }, (error, stdout) => {
      resolve(!error && String(stdout || '').trim() === '1');
    });
  });
}

let showDesktopActive = false;

function showDesktop() {
  const helper = ensureSystemHelper();
  if (!helper) return Promise.resolve(false);
  const mode = showDesktopActive ? 'undesktop' : 'showdesktop';
  return new Promise(resolve => {
    execFile(helper, [mode], { windowsHide: true, timeout: 4000 }, (error, stdout) => {
      const ok = !error && String(stdout || '').trim() === '1';
      if (ok) showDesktopActive = !showDesktopActive;
      resolve(ok);
    });
  });
}

function openSystemUri(uri) {
  if (typeof uri !== 'string' || !/^ms-[a-z0-9:._-]+$/i.test(uri)) return 'unsupported uri';
  try {
    const child = spawn('explorer.exe', [uri], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return '';
  } catch (error) {
    return error && error.message ? error.message : String(error);
  }
}

function baseWindowOptions(focusable) {
  const area = currentLayerArea();
  return {
    x: area.x,
    y: area.y,
    width: area.width,
    height: area.height,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    // Dock 层必须可激活：不可激活窗口（WS_EX_NOACTIVATE）在前台被别的应用
    // 抢走时，Windows 会按 MA_NOACTIVATEANDEAT 丢弃落在它上面的左键点击，
    // 表现为「右键菜单能开、左键点什么都不灵」的整层卡死。
    focusable: Boolean(focusable),
    title: APP_NAME,
    icon: fs.existsSync(ICON_FILE) ? ICON_FILE : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  };
}

function wireLayerWindow(win, layer) {
  const key = layer === 'widgets' ? 'widgets' : 'dock';
  win.webContents.on('console-message', (event, detailsOrLevel, message) => {
    let level = 0;
    let text = '';
    if (detailsOrLevel && typeof detailsOrLevel === 'object') {
      const value = String(detailsOrLevel.level || '').toLowerCase();
      level = value === 'error' ? 3 : value === 'warning' ? 2 : 0;
      text = detailsOrLevel.message ? String(detailsOrLevel.message) : '';
    } else {
      level = typeof detailsOrLevel === 'number' ? detailsOrLevel : 0;
      text = message ? String(message) : '';
    }
    if (level >= 2) {
      console.log(`renderer console [${layer}]:`, level, text);
      diagLog(level >= 3 ? 'error' : 'warn', `renderer-${key}`, text);
    }
  });
  win.webContents.on('render-process-gone', (event, details) => {
    bootLog(`${key} renderer gone: ${details && details.reason ? details.reason : 'unknown'}`);
    diagLog('error', key, `渲染进程退出 reason=${details && details.reason ? details.reason : 'unknown'} exitCode=${details && details.exitCode}`);
    recoverLayer(key, 'render-process-gone');
  });
  win.webContents.on('unresponsive', () => {
    bootLog(`${key} renderer unresponsive`);
    diagLog('error', key, '渲染层无响应（UI 线程卡死，心跳与点击都会停止）');
    recoverLayer(key, 'unresponsive');
  });
  win.webContents.on('responsive', () => {
    diagLog('warn', key, '渲染层恢复响应');
  });
  win.webContents.on('did-fail-load', (event, code, description, url) => {
    diagLog('error', key, `页面加载失败 ${code} ${description} ${url || ''}`);
  });
  win.webContents.on('preload-error', (event, preloadPath, error) => {
    diagLog('error', key, `preload 失败 ${preloadPath}: ${error && error.message ? error.message : error}`);
  });
  win.once('ready-to-show', () => {
    win.showInactive();
    if (!CAPTURE_MODE) {
      win.setIgnoreMouseEvents(true);
      ignoreStates[layer === 'dock' ? 'dock' : 'widgets'] = true;
      if (layer === 'dock') dockIsTop = false;
      applyToolWindow(win);
      bottomWindow(win, layer === 'dock' ? 'dock' : 'widgets', 80);
      bootLog(`${layer} ready hwnd=${nativeHandle(win)} width=${win.getBounds().width}`);
      if (notificationCache.length) {
        setTimeout(() => {
          if (!win.isDestroyed()) {
            try { win.webContents.send('lumen:notifications', notificationCache); } catch (error) {}
          }
        }, 300);
      }
      if (attentionCache.length) {
        setTimeout(() => {
          if (!win.isDestroyed()) {
            try { win.webContents.send('lumen:attention', attentionCache); } catch (error) {}
          }
        }, 300);
      }
    }
  });
  win.on('focus', () => {
    // 组件层只用于桌面组件；被点击激活后马上沉回所有普通窗口之下。
    if (key === 'widgets') {
      setTimeout(() => {
        if (!win.isDestroyed()) bottomWindow(win, 'widgets', 0);
      }, 30);
    }
  });
  win.on('closed', () => {
    if (layer === 'dock') dockWindow = null;
    else widgetWindow = null;
  });
}

function createLayerWindow(layer) {
  // 组件层也必须可激活：WS_EX_NOACTIVATE 的窗口在前台被抢走后会丢弃左键，
  // 表现为截图后桌面组件无法拖拽。激活后立即沉底，保证不会被抬到应用上方。
  const win = new BrowserWindow(baseWindowOptions(true));
  const query = { edition: EDITION };
  if (layer === 'widgets') query.layer = 'widgets';
  else if (layer === 'dock') query.layer = 'dock';
  win.loadFile(UI_FILE, { query });
  wireLayerWindow(win, layer || 'dock');
  return win;
}

function updatePayload() {
  return {
    status: updateState.status,
    available: updateState.available,
    currentVersion: updateState.currentVersion,
    latestVersion: updateState.latestVersion,
    assetName: updateState.assetName,
    pageUrl: updateState.pageUrl,
    checkedAt: updateState.checkedAt,
    error: updateState.error,
    installable: updateState.installable
  };
}

function notifyUpdateState() {
  const payload = updatePayload();
  for (const win of [dockWindow, widgetWindow]) {
    if (!win || win.isDestroyed()) continue;
    try { win.webContents.send('lumen:update-status', payload); } catch (error) {}
  }
}

function sendUpdateProgress(received, total) {
  if (!dockWindow || dockWindow.isDestroyed()) return;
  const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;
  try {
    dockWindow.webContents.send('lumen:update-progress', { received, total, percent });
  } catch (error) {}
}

function isTrustedUpdateUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && UPDATE_ALLOWED_HOSTS.has(url.hostname);
  } catch (error) {
    return false;
  }
}

function fetchJson(url, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const request = net.request({ url, method: 'GET', redirect: 'follow' });
    request.setHeader('Accept', 'application/vnd.github+json');
    request.setHeader('User-Agent', `Aether-Desktop/${app.getVersion()}`);
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      try { request.abort(); } catch (error) {}
      finish(new Error('timeout'));
    }, timeoutMs);
    request.on('response', response => {
      const status = response.statusCode;
      if (status === 404) {
        const error = new Error('no-release');
        error.code = 'no-release';
        try { response.resume(); } catch (inner) {}
        finish(error);
        return;
      }
      if (status < 200 || status >= 300) {
        try { response.resume(); } catch (inner) {}
        finish(new Error(`http ${status}`));
        return;
      }
      let body = '';
      response.on('data', chunk => {
        body += chunk.toString('utf8');
        if (body.length > 1024 * 1024) {
          try { request.abort(); } catch (error) {}
          finish(new Error('response too large'));
        }
      });
      response.on('end', () => {
        try { finish(null, JSON.parse(body)); } catch (error) { finish(new Error('invalid json')); }
      });
      response.on('error', finish);
    });
    request.on('error', finish);
    request.end();
  });
}

function downloadUpdateFile(url, destination) {
  return new Promise((resolve, reject) => {
    const request = net.request({ url, method: 'GET', redirect: 'follow' });
    request.setHeader('User-Agent', `Aether-Desktop/${app.getVersion()}`);
    let settled = false;
    let output = null;
    let lastTick = Date.now();
    let lastReport = 0;
    let received = 0;
    let total = 0;
    const cleanup = () => {
      clearInterval(watchdog);
      clearTimeout(deadline);
    };
    const fail = error => {
      if (settled) return;
      settled = true;
      cleanup();
      try { request.abort(); } catch (inner) {}
      try { if (output) output.destroy(); } catch (inner) {}
      reject(error);
    };
    const watchdog = setInterval(() => {
      if (Date.now() - lastTick > UPDATE_IDLE_TIMEOUT) fail(new Error('download stalled'));
    }, 10000);
    const deadline = setTimeout(() => fail(new Error('download timeout')), UPDATE_DOWNLOAD_TIMEOUT);
    request.on('response', response => {
      if (response.statusCode !== 200) {
        try { response.resume(); } catch (error) {}
        fail(new Error(`download http ${response.statusCode}`));
        return;
      }
      total = Number(response.headers['content-length'] || 0) || 0;
      try {
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        output = fs.createWriteStream(destination);
      } catch (error) {
        fail(error);
        return;
      }
      output.on('error', fail);
      response.on('data', chunk => {
        if (settled) return;
        lastTick = Date.now();
        received += chunk.length;
        if (output && !output.write(chunk)) {
          response.pause();
          output.once('drain', () => response.resume());
        }
        if (Date.now() - lastReport > 200) {
          lastReport = Date.now();
          sendUpdateProgress(received, total);
        }
      });
      response.on('end', () => {
        if (settled) return;
        output.end(() => {
          if (settled) return;
          if (total && received !== total) {
            fail(new Error('download incomplete'));
            return;
          }
          settled = true;
          cleanup();
          sendUpdateProgress(received, total || received);
          resolve({ received, total });
        });
      });
      response.on('error', fail);
    });
    request.on('error', fail);
    request.end();
  });
}

function applyLatestRelease(release) {
  const currentVersion = app.getVersion();
  const latestVersion = normalizeVersion(release && release.tag_name);
  if (!latestVersion) throw new Error('invalid release');
  updateState.currentVersion = currentVersion;
  updateState.latestVersion = latestVersion;
  updateState.pageUrl = typeof release.html_url === 'string' ? release.html_url : '';
  updateState.checkedAt = Date.now();
  updateState.error = '';
  if (compareVersions(latestVersion, currentVersion) <= 0) {
    updateState.status = 'latest';
    updateState.available = false;
    updateState.assetName = '';
    updateState.assetUrl = '';
    updateState.assetSize = 0;
    return;
  }
  const asset = pickAsset(release.assets, EDITION_CONFIG.productName, latestVersion);
  if (!asset || !isTrustedUpdateUrl(asset.url)) {
    updateState.status = 'error';
    updateState.available = false;
    updateState.assetName = '';
    updateState.assetUrl = '';
    updateState.assetSize = 0;
    updateState.error = 'no-asset';
    return;
  }
  updateState.status = 'available';
  updateState.available = true;
  updateState.assetName = asset.name;
  updateState.assetUrl = asset.url;
  updateState.assetSize = asset.size;
}

function checkForUpdates(options = {}) {
  const force = Boolean(options.force);
  if (updateCheckPromise) return updateCheckPromise;
  if (!force && updateState.checkedAt && Date.now() - updateState.checkedAt < 60000) {
    return Promise.resolve(updatePayload());
  }
  updateCheckPromise = (async () => {
    try {
      applyLatestRelease(await fetchJson(UPDATE_API_URL));
    } catch (error) {
      updateState.checkedAt = Date.now();
      updateState.available = false;
      updateState.assetName = '';
      updateState.assetUrl = '';
      updateState.assetSize = 0;
      if (error && error.code === 'no-release') {
        updateState.status = 'latest';
        updateState.latestVersion = app.getVersion();
        updateState.error = '';
      } else {
        updateState.status = 'error';
        updateState.error = error && error.message ? String(error.message).slice(0, 120) : 'network';
        diagLog('warn', 'update', `检查更新失败: ${updateState.error}`);
      }
    } finally {
      updateCheckPromise = null;
    }
    notifyUpdateState();
    return updatePayload();
  })();
  return updateCheckPromise;
}

async function installUpdate() {
  if (updateDownloadBusy) return { ok: false, error: 'busy' };
  if (!updateState.available || !updateState.assetUrl) return { ok: false, error: 'no-update' };
  if (!updateState.installable) return { ok: false, error: 'not-installed' };
  if (!isTrustedUpdateUrl(updateState.assetUrl)) return { ok: false, error: 'bad-url' };
  updateDownloadBusy = true;
  const updateDir = path.join(process.env.TEMP || app.getPath('temp'), `aether-desktop-update-${EDITION}`);
  const installerPath = path.join(updateDir, `${EDITION_CONFIG.productName}-Setup-${updateState.latestVersion}.exe`);
  try {
    try { fs.rmSync(updateDir, { recursive: true, force: true }); } catch (error) {}
    fs.mkdirSync(updateDir, { recursive: true });
    diagLog('info', 'update', `开始下载 ${updateState.assetName || updateState.assetUrl}`);
    await downloadUpdateFile(updateState.assetUrl, installerPath);
    const stat = fs.statSync(installerPath);
    if (stat.size < 1024 * 1024) throw new Error('installer too small');
    const handle = fs.openSync(installerPath, 'r');
    const magic = Buffer.alloc(2);
    try { fs.readSync(handle, magic, 0, 2, 0); } finally { fs.closeSync(handle); }
    if (magic.toString('latin1') !== 'MZ') throw new Error('not an executable');
    const scriptPath = path.join(process.env.TEMP || app.getPath('temp'), `aether-update-${process.pid}.cmd`);
    fs.writeFileSync(scriptPath, buildInstallScript({
      installerPath,
      appPath: process.execPath,
      installerDir: updateDir
    }), 'utf8');
    const child = spawn('cmd.exe', ['/d', '/c', scriptPath], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
    updateState.status = 'installing';
    updateState.error = '';
    notifyUpdateState();
    diagLog('info', 'update', `安装程序已启动 ${installerPath}`);
    setTimeout(() => {
      isQuitting = true;
      app.quit();
    }, 700);
    return { ok: true };
  } catch (error) {
    updateState.status = 'error';
    updateState.error = error && error.message ? String(error.message).slice(0, 120) : 'download';
    updateDownloadBusy = false;
    diagLog('warn', 'update', `更新失败: ${updateState.error}`);
    notifyUpdateState();
    try { fs.rmSync(installerPath, { force: true }); } catch (cleanupError) {}
    return { ok: false, error: updateState.error };
  }
}

function startUpdateWatcher() {
  if (!PACKAGED || CAPTURE_MODE) return;
  updateStartTimer = setTimeout(() => {
    checkForUpdates().catch(() => {});
  }, 8000);
  updateAutoTimer = setInterval(() => {
    checkForUpdates({ force: true }).catch(() => {});
  }, UPDATE_CHECK_INTERVAL);
  if (updateAutoTimer.unref) updateAutoTimer.unref();
}

function createWindows() {
  if (CAPTURE_MODE) {
    dockWindow = createLayerWindow(null);
    setupCapture(dockWindow);
    return;
  }
  widgetWindow = createLayerWindow('widgets');
  dockWindow = createLayerWindow('dock');
  applyLayerBounds();
  startHitTesting();
  startFullscreenPoll();
}

function setupCapture(win) {
  win.webContents.on('did-finish-load', () => {
    setTimeout(async () => {
      try {
        for (let i = 0; i < 60; i++) {
          const ready = await win.webContents.executeJavaScript('Boolean(window.__lumenRealApps)');
          if (ready) break;
          await new Promise(resolve => setTimeout(resolve, 200));
        }
        if (!CAPTURE_DESKTOP) {
          await win.webContents.executeJavaScript('document.body.classList.remove("is-desktop")');
        }
        await new Promise(resolve => setTimeout(resolve, 800));
        const info = await win.webContents.executeJavaScript(
          '({ isElectron: document.body.classList.contains("is-electron"), bridge: !!window.lumenDesktop, apps: (window.__lumenRealApps||[]).length, rects: (window.__lumenRects||[]).length, running: [...runningAppIds], dock: state.dockOrder.slice(), dots: document.querySelectorAll("#dock .dock-dot").length, windows: (state.windowList||[]).length })'
        );
        console.log('renderer state:', JSON.stringify(info), 'main rects:', JSON.stringify(rectSets.dock));
        if (CAPTURE_LAUNCHPAD) {
          await win.webContents.executeJavaScript('if(!state.launchpadOpen) toggleLaunchpad();');
          await new Promise(resolve => setTimeout(resolve, 700));
        }
        const image = await win.webContents.capturePage();
        const target = fs.existsSync(UI_LOCAL)
          ? path.join(app.getPath('temp'), 'lumen-capture.png')
          : path.join(__dirname, '..', 'capture.png');
        fs.writeFileSync(target, image.toPNG());
        console.log('capture written:', target, 'ui:', UI_FILE);
      } catch (error) {
        console.error('capture failed', error);
      }
      isQuitting = true;
      app.quit();
    }, 300);
  });
}

function showAllWindows() {
  if (isQuitting) return;
  if (!dockWindow || dockWindow.isDestroyed()) createWindows();
  if (widgetWindow && !widgetWindow.isDestroyed()) {
    widgetWindow.showInactive();
    ignoreStates.widgets = null;
    bottomWindow(widgetWindow, 'widgets', 40);
  }
  if (dockWindow && !dockWindow.isDestroyed()) {
    dockWindow.showInactive();
    ignoreStates.dock = null;
    dockSuppressedUntil = 0;
  }
}

function hideAllWindows() {
  if (dockWindow && !dockWindow.isDestroyed()) dockWindow.hide();
  if (widgetWindow && !widgetWindow.isDestroyed()) widgetWindow.hide();
}

function toggleMainWindow() {
  const visible = (dockWindow && !dockWindow.isDestroyed() && dockWindow.isVisible())
    || (widgetWindow && !widgetWindow.isDestroyed() && widgetWindow.isVisible());
  if (visible) hideAllWindows();
  else showAllWindows();
}

function ensureDockVisible() {
  if (!dockWindow || dockWindow.isDestroyed()) createWindows();
  if (!dockWindow) return;
  if (!dockWindow.isVisible()) {
    showAllWindows();
  }
}

function sendLaunchpadToggle() {
  ensureDockVisible();
  if (dockWindow) dockWindow.webContents.send('lumen:toggle-launchpad');
}

function sendOpenSettings() {
  ensureDockVisible();
  if (dockWindow) dockWindow.webContents.send('lumen:open-settings');
}

function createTray() {
  if (!fs.existsSync(ICON_FILE)) return;
  tray = new Tray(ICON_FILE);
  tray.setToolTip(APP_NAME);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `显示 / 隐藏 ${APP_NAME}`, click: toggleMainWindow },
    { label: '打开启动台', click: sendLaunchpadToggle },
    { label: '打开设置', click: sendOpenSettings },
    { label: '重置界面（修复点击）', click: () => rescueUi('tray') },
    { type: 'separator' },
    { label: `退出 ${APP_NAME}`, click: () => { bootLog('quit via tray'); isQuitting = true; app.quit(); } }
  ]));
  tray.on('double-click', showAllWindows);
}

function isDockSender(event) {
  return Boolean(dockWindow && !dockWindow.isDestroyed() && event.sender === dockWindow.webContents);
}

// Windows 的 Electron setLoginItemSettings 用 AUMID 作为值名，和设置页的
// getLoginItemSettings 查询容易不一致；直接维护 HKCU Run 更可靠，也能同时
// 处理任务管理器把启动项标记为“已禁用”的 StartupApproved 状态。
const AUTO_LAUNCH_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const AUTO_LAUNCH_APPROVED_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';

function regQueryValue(key, name) {
  try {
    const result = spawnSync('reg.exe', ['query', key, '/v', name], { windowsHide: true, encoding: 'utf8' });
    if (!result || result.status !== 0) return null;
    const line = String(result.stdout || '').split(/\r?\n/).find(value => value.includes(name));
    if (!line) return null;
    const marker = line.indexOf('REG_SZ');
    if (marker < 0) return null;
    return line.slice(marker + 6).trim();
  } catch (error) {
    return null;
  }
}

function regDeleteValue(key, name) {
  try {
    spawnSync('reg.exe', ['delete', key, '/v', name, '/f'], { windowsHide: true, encoding: 'utf8' });
  } catch (error) {}
}

function startupApprovedEnabled(name) {
  try {
    const result = spawnSync('reg.exe', ['query', AUTO_LAUNCH_APPROVED_KEY, '/v', name], { windowsHide: true, encoding: 'utf8' });
    if (!result || result.status !== 0) return true;
    const line = String(result.stdout || '').split(/\r?\n/).find(value => value.includes(name));
    if (!line) return true;
    const marker = line.indexOf('REG_BINARY');
    if (marker < 0) return true;
    const hex = line.slice(marker + 10).replace(/[^0-9a-f]/gi, '');
    if (!hex) return true;
    const first = parseInt(hex.slice(0, 2), 16);
    return first === 2 || first === 6;
  } catch (error) {
    return true;
  }
}

function normalizeLaunchPath(value) {
  return String(value || '').replace(/"/g, '').replace(/\//g, '\\').trim().toLowerCase();
}

function otherEditionLaunchNames() {
  return IS_ONE_EDITION
    ? { name: 'Aether Desktop Multi', legacy: 'app.lumen.desktop' }
    : { name: 'Aether Desktop One', legacy: 'app.aether.desktop.one' };
}

function autoLaunchState() {
  if (!app.isPackaged) return { supported: false, enabled: false, error: 'dev-build' };
  try {
    const productValue = regQueryValue(AUTO_LAUNCH_RUN_KEY, APP_NAME);
    const legacyValue = regQueryValue(AUTO_LAUNCH_RUN_KEY, APP_ID);
    const valueName = productValue !== null ? APP_NAME : legacyValue !== null ? APP_ID : '';
    const command = productValue !== null ? productValue : legacyValue;
    const enabled = Boolean(valueName)
      && normalizeLaunchPath(command).startsWith(normalizeLaunchPath(process.execPath))
      && startupApprovedEnabled(valueName);
    return { supported: true, enabled, valueName };
  } catch (error) {
    return { supported: false, enabled: false, error: String(error && error.message || error) };
  }
}

function setAutoLaunch(enabled) {
  if (!app.isPackaged) return { supported: false, enabled: false, error: 'dev-build' };
  try {
    const command = `"${process.execPath}"`;
    if (enabled) {
      spawnSync('reg.exe', ['add', AUTO_LAUNCH_RUN_KEY, '/v', APP_NAME, '/t', 'REG_SZ', '/d', command, '/f'], { windowsHide: true, encoding: 'utf8' });
      // 清除旧 Electron API 写入的 AUMID 值，避免重复启动项。
      regDeleteValue(AUTO_LAUNCH_RUN_KEY, APP_ID);
      // 允许该启动项运行（任务管理器禁用时 StartupApproved 会写 03）。
      spawnSync('reg.exe', ['add', AUTO_LAUNCH_APPROVED_KEY, '/v', APP_NAME, '/t', 'REG_BINARY', '/d', '020000000000000000000000', '/f'], { windowsHide: true, encoding: 'utf8' });
      regDeleteValue(AUTO_LAUNCH_APPROVED_KEY, APP_ID);
      // One/Multi 不应同时开机启动；开启当前版本时清掉另一版本的旧启动项。
      const other = otherEditionLaunchNames();
      regDeleteValue(AUTO_LAUNCH_RUN_KEY, other.name);
      regDeleteValue(AUTO_LAUNCH_RUN_KEY, other.legacy);
      regDeleteValue(AUTO_LAUNCH_APPROVED_KEY, other.name);
      regDeleteValue(AUTO_LAUNCH_APPROVED_KEY, other.legacy);
    } else {
      regDeleteValue(AUTO_LAUNCH_RUN_KEY, APP_NAME);
      regDeleteValue(AUTO_LAUNCH_RUN_KEY, APP_ID);
      regDeleteValue(AUTO_LAUNCH_APPROVED_KEY, APP_NAME);
      regDeleteValue(AUTO_LAUNCH_APPROVED_KEY, APP_ID);
    }
    bootLog(`auto launch ${enabled ? 'on' : 'off'} registry ${APP_NAME}`);
    return autoLaunchState();
  } catch (error) {
    const state = autoLaunchState();
    return { ...state, error: String(error && error.message || error) };
  }
}

function registerIpc() {
  ipcMain.handle('files:pickShortcutTarget', async (event, kind, language) => {
    if (!isDockSender(event)) return { error: 'forbidden' };
    if (kind !== 'file' && kind !== 'folder') return { error: 'unsupported-kind' };
    if (!dockWindow || dockWindow.isDestroyed()) return { error: 'unavailable' };

    try {
      const titles = { zh: ['选择文件', '选择文件夹'], en: ['Choose a file', 'Choose a folder'], ja: ['ファイルを選択', 'フォルダを選択'] };
      const result = await dialog.showOpenDialog(dockWindow, {
        title: (titles[language] || titles.zh)[kind === 'file' ? 0 : 1],
        properties: [kind === 'file' ? 'openFile' : 'openDirectory']
      });
      if (!result || result.canceled) return null;

      const selectedPath = Array.isArray(result.filePaths) ? result.filePaths[0] : null;
      if (typeof selectedPath !== 'string' || !selectedPath || !path.isAbsolute(selectedPath)) {
        return { error: 'invalid-selection' };
      }
      const trimmedPath = selectedPath.replace(/[\\/]+$/, '');
      const name = path.basename(trimmedPath) || path.parse(selectedPath).root || selectedPath;
      if (!name) return { error: 'invalid-selection' };
      return { path: selectedPath, name };
    } catch (error) {
      return { error: 'picker-failed' };
    }
  });

  ipcMain.handle('shell:openPath', async (event, target, options) => {
    if (typeof target !== 'string' || !target.trim()) return '路径为空';
    // 从启动台/Dock 启动应用时保持 Dock 顶层，避免新进程窗口最大化后把 Dock 压在下面。
    // 打开文件/文件夹仍走 prepareExternalWindow，避免 Dock 挡住资源管理器。
    if (!options || options.keepDock !== true) prepareExternalWindow();
    try {
      if (/^shell:AppsFolder\\/i.test(target)) return await openUwpApp(target.slice('shell:AppsFolder\\'.length)) ? '' : '无法打开商店应用';
      return await shell.openPath(target);
    } catch (error) {
      return error && error.message ? error.message : String(error);
    } finally {
      enforceTaskbarHiddenSoon();
    }
  });

  ipcMain.handle('shell:openThisPC', () => {
    prepareExternalWindow();
    return openThisPC();
  });

  ipcMain.handle('shell:openRecycleBin', () => {
    prepareExternalWindow();
    return openRecycleBin();
  });

  ipcMain.handle('shell:setTaskbarHidden', (event, on) => {
    if (!isDockSender(event) && !CAPTURE_MODE) return false;
    setTaskbarHidden(Boolean(on));
    return taskbarHidden;
  });

  ipcMain.handle('apps:scan', (event, force) => scanApps(Boolean(force)));
  ipcMain.handle('apps:running', () => scanRunningProcesses());
  ipcMain.handle('windows:list', (event, force) => scanWindows(Boolean(force)));

  ipcMain.handle('system:quick', () => buildQuickSettings());
  ipcMain.handle('system:proxyState', () => buildProxyState());
  ipcMain.handle('system:proxyMode', (event, mode) => setClashMode(String(mode || '')));
  ipcMain.handle('system:proxyNode', (event, group, name) => setClashNode(String(group || ''), String(name || '')));
  ipcMain.handle('system:proxyTun', (event, on) => setClashTun(Boolean(on)));
  ipcMain.handle('system:proxyDelays', (event, group) => testClashDelays(String(group || '')));
  ipcMain.handle('system:proxyLaunch', () => launchProxyClient());
  ipcMain.handle('system:proxySystemProxy', async (event, on) => {
    const config = activeClashConfig || readClashConfig();
    const server = config.mixedPort ? `127.0.0.1:${config.mixedPort}` : '';
    const ok = await setSystemProxyEnabled(Boolean(on), server);
    diagLog('info', 'proxy', `系统代理 ${on ? 'on' : 'off'} ok=${ok}`);
    return { ok };
  });
  ipcMain.handle('system:autoLaunch', () => autoLaunchState());
  ipcMain.handle('system:setAutoLaunch', (event, enabled) => {
    bootLog(`auto launch ${enabled ? 'on' : 'off'}`);
    return setAutoLaunch(Boolean(enabled));
  });
  ipcMain.handle('apps:isRunning',(event,names)=>{
    const wanted=new Set((Array.isArray(names)?names:[]).filter(name=>typeof name==='string').slice(0,30).map(name=>name.toLowerCase().replace(/\.exe$/,'')));
    const helper=ensureSystemHelper();
    if(!helper || !wanted.size) return {known:false,running:false};
    return new Promise(resolve=>execFile(helper,['processes'],{windowsHide:true,timeout:5000,maxBuffer:1024*1024},(error,stdout)=>{
      if(error) return resolve({known:false,running:false});
      const rows=String(stdout || '').split(/\r?\n/).filter(Boolean);
      if(!rows.length) return resolve({known:false,running:false});
      resolve({known:true,running:rows.some(line=>wanted.has(line.split('\t')[0].trim().toLowerCase().replace(/\.exe$/,'')))});
    }));
  });
  ipcMain.handle('system:volume', async (event, value) => {
    const level = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
    return runSystemHelper(['volume', String(level)]);
  });
  ipcMain.handle('system:mute', async (event, muted) => runSystemHelper(['mute', muted ? '1' : '0']));
  ipcMain.handle('system:audioDevices', () => readAudioDevices());
  ipcMain.handle('system:setAudioDevice', async (event, deviceId) => {
    // MMDevice ID 形如 {0.0.0.00000000}.{guid}；只接受这一格式，避免把任意参数传给 helper。
    if (typeof deviceId !== 'string' || !/^\{[0-9.]+\}\.\{[0-9a-f-]{36}\}$/i.test(deviceId)) return false;
    return runSystemHelper(['audiosetdefault', deviceId]);
  });
  ipcMain.handle('system:openTaskManager', () => {
    prepareExternalWindow();
    try {
      const child = spawn('taskmgr.exe', [], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      return '';
    } catch (error) {
      return error && error.message ? error.message : String(error);
    }
  });
  ipcMain.handle('system:brightness', async (event, value) => {
    const level = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
    return runSystemHelper(['brightness', String(level)]);
  });
  ipcMain.handle('system:openPage', (event, uri) => openSystemUri(uri));
  // 设置页的代理客户端下载入口只允许这个固定地址，避免渲染层传入任意 URL。
  ipcMain.handle('system:proxyClientDownload', () => {
    const url = 'https://github.com/clash-verge-rev/clash-verge-rev/releases/download/v2.5.10/Clash.Verge_2.5.10_x64-setup.exe';
    return shell.openExternal(url).then(() => '').catch(error => {
      try {
        const child = spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' });
        child.on('error', () => {});
        child.unref();
        return '';
      } catch (inner) {
        return error && error.message ? error.message : String(error);
      }
    });
  });
  ipcMain.handle('update:state', () => updatePayload());
  ipcMain.handle('update:check', () => checkForUpdates({ force: true }));
  ipcMain.handle('update:install', () => installUpdate());
  // QQ 的 Windows 通知 payload 里带 ntqq-notification://launch，由 QQ 自己的
  // 协议处理器打开对应账号/会话。只允许这个前缀，避免通知内容注入任意 URI。
  ipcMain.handle('apps:openNotificationLaunch', (event, uri) => {
    if (typeof uri !== 'string' || uri.length > 2048 || !/^ntqq-notification:\/\//i.test(uri)) {
      return Promise.resolve('unsupported uri');
    }
    return shell.openExternal(uri).then(() => '').catch(() => {
      try {
        const child = spawn('explorer.exe', [uri], { detached: true, stdio: 'ignore' });
        child.on('error', () => {});
        child.unref();
        return '';
      } catch (error) {
        return error && error.message ? error.message : String(error);
      }
    });
  });
  ipcMain.handle('system:showDesktop', () => showDesktop());
  ipcMain.handle('system:wifiNetworks', () => scanWifiNetworks(false));
  ipcMain.handle('system:wifiConnect', (event, ssid) => connectWifi(ssid));
  ipcMain.handle('system:wifiDisconnect', () => disconnectWifi());
  ipcMain.on('system:wifiScan', () => triggerWifiScan());
  ipcMain.handle('system:bluetooth', () => readBluetoothInfo(true));
  ipcMain.handle('system:bluetoothScan', () => scanBluetoothNewDevices(true));
  ipcMain.handle('system:bluetoothDeviceAction',async(event,device,connect)=>{
    if(!isDockSender(event) || typeof connect!=='boolean') return {ok:false,message:'操作来源无效'};
    if(bluetoothActionBusy) return {ok:false,message:'另一台蓝牙设备正在操作，请稍候'};
    bluetoothActionBusy=true;
    try{
      const current=await readBluetoothInfo(true);
      const actual=current.devices.find(entry=>entry.id===device?.id && entry.address===device?.address);
      if(!actual || current.radio===false) return {ok:false,message:'设备状态已改变，请刷新后重试'};
      if(actual.actionSupport==='settings-required') return {ok:false,verified:false,message:'Windows 未提供此低功耗设备的连接/断开按钮，请在系统蓝牙设置中管理',bluetooth:current};
      const result=await connectBluetoothDevice(actual,connect);
      bluetoothCache.at=0;
      return {...result,bluetooth:await readBluetoothInfo(true)};
    }finally{bluetoothActionBusy=false;}
  });
  ipcMain.handle('system:radio', (event, kind, on) => setRadioState(kind === 'wifi' ? 'wifi' : 'bluetooth', Boolean(on)));
  ipcMain.on('system:bluetoothWatch', (event, on) => {
    if (on) startBluetoothWatch();
    else stopBluetoothWatch();
  });
  ipcMain.on('desktop:peek', (event, open) => {
    if (!isDockSender(event)) return;
    peekOpenState = Boolean(open);
    if (!peekOpenState) peekLeaveAt = 0;
    else raiseDockOverlay();
  });

  // 右键菜单打开期间强制 Dock 层置顶，关闭后由 15ms 命中检测按设置恢复层级。
  ipcMain.on('desktop:menu', (event, open) => {
    if (!isDockSender(event)) return;
    floatingMenuOpen = Boolean(open);
    if (floatingMenuOpen) raiseDockOverlay();
  });

  ipcMain.on('desktop:icons-watch', (event, on) => {
    if (!isDockSender(event)) return;
    setDesktopIconWatch(Boolean(on));
  });

  ipcMain.on('diagnostics:log', (event, payload) => {
    const fromWidget = Boolean(widgetWindow && !widgetWindow.isDestroyed() && event.sender === widgetWindow.webContents);
    if (!isDockSender(event) && !fromWidget) return;
    const level = payload && (payload.level === 'error' || payload.level === 'warn') ? payload.level : 'info';
    diagLog(level, String((payload && payload.scope) || 'renderer').slice(0, 40), String((payload && payload.message) || '').slice(0, 4000));
  });

  ipcMain.handle('diagnostics:snapshot', event => {
    if (!isDockSender(event)) return { error: 'forbidden' };
    return diagnosticsSnapshot();
  });

  ipcMain.handle('diagnostics:helper', async event => {
    if (!isDockSender(event)) return { ok: false, error: 'forbidden' };
    const helper = ensureSystemHelper();
    if (!helper) return { ok: false, error: 'helper missing' };
    const started = Date.now();
    const result = await new Promise(resolve => {
      execFile(helper, ['fullscreen', String(process.pid)], { windowsHide: true, timeout: 3000 }, (error, stdout) => {
        resolve({
          ok: !error,
          error: error ? String(error.message || error) : '',
          output: String(stdout || '').trim().slice(0, 200)
        });
      });
    });
    return { ...result, ms: Date.now() - started };
  });

  ipcMain.handle('diagnostics:openLogs', async event => {
    if (!isDockSender(event)) return { ok: false, error: 'forbidden' };
    try {
      const dir = diagLogDir();
      fs.mkdirSync(dir, { recursive: true });
      const error = await shell.openPath(dir);
      return error ? { ok: false, error } : { ok: true, path: dir };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  });

  ipcMain.handle('diagnostics:export', async event => {
    if (!isDockSender(event)) return { ok: false, error: 'forbidden' };
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').replace(/\..*$/, '');
    const snapshot = diagnosticsSnapshot();
    const logText = readDiagnosticLogText();
    const bootText = readBootLogText();
    const owner = dockWindow && !dockWindow.isDestroyed() ? dockWindow : null;
    const options = {
      title: `导出 ${APP_NAME} 诊断日志`,
      defaultPath: path.join(app.getPath('documents'), `${APP_NAME}-诊断-${stamp}.txt`),
      filters: [
        { name: '文本日志', extensions: ['txt'] },
        { name: 'JSON', extensions: ['json'] }
      ]
    };
    let result;
    try {
      result = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
    if (!result || result.canceled || !result.filePath) return { ok: false, canceled: true };
    try {
      let content;
      if (/\.json$/i.test(result.filePath)) {
        content = JSON.stringify({ generatedAt: snapshot.generatedAt, snapshot, log: logText, bootLog: bootText }, null, 2);
      } else {
        content = [
          `${APP_NAME} 诊断报告`,
          `生成时间: ${snapshot.generatedAt}`,
          `版本: ${snapshot.app.version} (Electron ${snapshot.app.electron} / Chrome ${snapshot.app.chrome})`,
          '',
          '=== 运行状态 ===',
          JSON.stringify(snapshot, null, 2),
          '',
          '=== 应用日志 ===',
          logText || '(空)',
          '',
          '=== 启动日志 ===',
          bootText || '(空)',
          ''
        ].join('\n');
      }
      fs.writeFileSync(result.filePath, redactSensitive(content), 'utf8');
      diagLog('info', 'export', `诊断日志已导出: ${result.filePath}`);
      return { ok: true, path: result.filePath };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  });

  ipcMain.handle('apps:reveal', (event, names) => revealAppWindow(names));
  // 通知卡片点击时按“收到消息的那个进程”唤醒已有窗口，避免 openPath 新开实例。
  ipcMain.handle('apps:focusPid', (event, pid) => {
    const helper = ensureSystemHelper();
    if (!helper) return Promise.resolve('无法加载窗口助手');
    const value = Number(pid);
    if (!Number.isFinite(value) || value <= 0) return Promise.resolve('进程标识无效');
    return new Promise(resolve => {
      execFile(helper, ['focuspid', String(value)], { windowsHide: true, timeout: 4000, maxBuffer: 64 * 1024 }, (error, stdout) => {
        if (error) { resolve(error.message || String(error)); return; }
        resolve(String(stdout || '').trim() === '1' ? '' : '无法唤醒该消息窗口');
      });
    });
  });
  // 直接点通知弹窗本身，避免多开 QQ 时把所有账号的托盘图标都点一遍。
  ipcMain.handle('apps:clickHwnd', (event, hwnd) => {
    const helper = ensureSystemHelper();
    const value = Number(hwnd);
    if (!helper || !Number.isFinite(value) || value <= 0) return Promise.resolve(false);
    return new Promise(resolve => {
      execFile(helper, ['clickhwnd', String(value)], { windowsHide: true, timeout: 3000, maxBuffer: 32 * 1024 }, (error, stdout) => {
        resolve(!error && String(stdout || '').trim() === '1');
      });
    });
  });
  // 不需要 pid 的托盘唤醒：按图标名称找微信/QQ 托盘按钮并点击。
  ipcMain.handle('apps:trayWake', (event, name) => {
    const helper = ensureSystemHelper();
    const value = String(name || '').trim();
    if (!helper || !value) return Promise.resolve(false);
    return new Promise(resolve => {
      // 和 trayclick 一样先暂停任务栏隐藏；否则 helper 刚显示任务栏，
      // LumenWin32 的 watcher 又把它压回去，微信托盘图标点不到。
      const paused = beginTaskbarTrayAccess();
      execFile(helper, ['traywake', value], { windowsHide: true, timeout: 6000, maxBuffer: 64 * 1024 }, (error, stdout) => {
        endTaskbarTrayAccess(paused);
        resolve(!error && String(stdout || '').trim() === '1');
      });
    });
  });
  ipcMain.handle('notifications:dismiss', (event, keys) => {
    const now = Date.now();
    const list = Array.isArray(keys) ? keys.map(key => String(key || '')).filter(Boolean) : [];
    for (const key of list) dismissedNotificationKeys.set(key, now);
    for (const [key, at] of dismissedNotificationKeys) {
      if (now - at > 24 * 60 * 60 * 1000) dismissedNotificationKeys.delete(key);
    }
    notificationCache = notificationCache.filter(item => !list.includes(notificationItemKey(item)));
    broadcastNotificationCache();
    return notificationCache;
  });
  // 一键清空：运行收纳的“全部已读”和桌面通知组件的红色计数点共用。
  ipcMain.handle('notifications:clear', () => {
    notificationsClearedAt = Date.now();
    notificationCache = [];
    broadcastNotificationCache();
    return notificationCache;
  });
  ipcMain.handle('windows:minimize', (event, handles) => minimizeWindowsByHandle(handles));
  ipcMain.handle('apps:minimize', (event, names) => minimizeAppWindows(names));
  ipcMain.handle('windows:thumbs', (event, names) => windowThumbnails(names));
  ipcMain.handle('apps:path', (event, names) => appProcessPath(names));
  ipcMain.handle('apps:taskClick', (event, names) => taskClickApp(names));
  ipcMain.handle('apps:taskPhys', (event, names, hwnd, minimize) => taskPhysicalClickApp(names, hwnd, minimize));
  ipcMain.handle('apps:hideWindows', (event, hwnds) => hideAppWindows(hwnds));
  ipcMain.handle('apps:trayClick', (event, pid, name, hwnd, single) => trayClickWindow(pid, name, hwnd, Boolean(single)));
  ipcMain.handle('apps:activateWeChat',(event,pid)=>{
    if(event.sender!==widgetWindow?.webContents && !isDockSender(event)) return false;
    if(wechatActivationPending) return wechatActivationPending;
    const helper=ensureSystemHelper();if(!helper) return false;
    const value=Number(pid) || 0;
    if(!Number.isSafeInteger(value) || value<0) return false;
    const paused=beginTaskbarTrayAccess(true);
    prepareExternalWindow();
    wechatActivationPending=new Promise(resolve=>{
      execFile(helper,['wechatactivate',String(value)],{windowsHide:true,timeout:20000,maxBuffer:64*1024},(error,stdout)=>{
        endTaskbarTrayAccess(paused);
        const ok=!error && String(stdout || '').trim()==='1';
        diagLog(ok?'info':'warn','wechat-activate',`existing instance quiet activation ok=${ok}`);
        resolve(ok);
      });
    }).finally(()=>{wechatActivationPending=null;});
    return wechatActivationPending;
  });
  ipcMain.handle('apps:qqAccounts',(event,reveal)=>{
    if(!isDockSender(event)) return {accounts:[],ok:false};
    const helper=ensureSystemHelper();if(!helper) return {accounts:[],ok:false};
    if(reveal) prepareExternalWindow();
    return new Promise(resolve=>{
      const paused=reveal?beginTaskbarTrayAccess():false;
      execFile(helper,['qqaccounts',...(reveal?['reveal']:[])],{windowsHide:true,timeout:10000,maxBuffer:128*1024},(error,stdout)=>{
        if(reveal) endTaskbarTrayAccess(paused);
        const accounts=[];
        for(const line of String(stdout || '').split(/\r?\n/)){
          const parts=line.split('\t');
          if(parts[0]==='Q' && /^[1-9][0-9]{4,11}$/.test(parts[1]) && !accounts.some(account=>account.uin===parts[1])) accounts.push({uin:parts[1],label:`QQ · ${parts[1]}`});
        }
        resolve({ok:!error,accounts});
      });
    });
  });
  ipcMain.on('apps:showQQChooser',event=>{
    if(event.sender!==widgetWindow?.webContents && !isDockSender(event)) return;
    if(dockWindow && !dockWindow.isDestroyed()) dockWindow.webContents.send('lumen:qq-chooser');
  });
  ipcMain.on('lumen:feedback',(event,text)=>{
    if(event.sender!==widgetWindow?.webContents || typeof text!=='string') return;
    if(dockWindow && !dockWindow.isDestroyed()) dockWindow.webContents.send('lumen:feedback',text.slice(0,400));
  });
  function primaryQQPath(){
    return path.join(app.getPath('userData'),'qq-primary.json');
  }
  function loadPrimaryQQ(){
    try{
      const saved=JSON.parse(fs.readFileSync(primaryQQPath(),'utf8'));
      // v1 曾按托盘首项选择，实际是最后登录的账号；v2 改为托盘末项（最早登录）。
      if(Number(saved && saved.selectionVersion) !== 2) return '';
      return /^[1-9][0-9]{4,11}$/.test(String(saved.uin || '')) ? String(saved.uin) : '';
    }catch(error){ return ''; }
  }
  function savePrimaryQQ(uin){
    if(!/^[1-9][0-9]{4,11}$/.test(String(uin || ''))) return;
    try{
      fs.mkdirSync(app.getPath('userData'),{recursive:true});
      fs.writeFileSync(primaryQQPath(),JSON.stringify({uin:String(uin),selectionVersion:2,at:Date.now()}));
    }catch(error){}
  }
  // QQ 的托盘 UIA 在 Win11 匿名图标或多实例情况下可能完全不可用。
  // 直接对已登录的隐藏主窗口做 SW_SHOW + 前台，不依赖托盘，也不会触发
  // tencent:// 的“链接有潜在风险”提示。
  async function wakeQQByWindow(helper,uin){
    const list=await scanWindows(true).catch(()=>[]);
    const candidates=(Array.isArray(list)?list:[]).filter(item=>
      item && Number(item.hwnd)>0
      && /^(qq|qqnt)$/i.test(String(item.process||'').replace(/\.exe$/i,''))
      && String(item.title||'').trim()==='QQ');
    // 优先隐藏的已登录主窗，避免误把新开的登录窗口当成主面板。
    const win=candidates.find(item=>item.hidden) || candidates.find(item=>item.minimized) || candidates[0];
    if(!win) return null;
    return new Promise(resolve=>{
      execFile(helper,['qqwakehwnd',String(win.hwnd)],{windowsHide:true,timeout:4000,maxBuffer:16*1024},(error,stdout)=>{
        const ok=!error && String(stdout||'').trim()==='1';
        if(!ok){ resolve(null); return; }
        const hwnd=Number(win.hwnd)||0;
        if(hwnd>0) qqPrimaryWindow={hwnd,uin:uin||qqPrimaryWindow.uin||'',at:Date.now()};
        diagLog('info','qq-primary',`hwnd wake uin=${uin||'none'} hwnd=${hwnd}`);
        resolve({ok:true,confirmed:true,retracted:false,uin:uin||qqPrimaryWindow.uin||'',status:'activated',hwnd,hwndWake:true});
      });
    });
  }
  // One edition only manages the first QQ account; never allow the renderer to
  // target an arbitrary secondary account.
  ipcMain.handle('apps:qqPrimaryActivate',async (event, options={})=>{
    const allowed = isDockSender(event) || event.sender === widgetWindow?.webContents;
    if(!IS_ONE_EDITION || !allowed || qqPrimaryActivationBusy) return {ok:false,confirmed:false,retracted:false,uin:''};
    const helper=ensureSystemHelper();if(!helper) return {ok:false,confirmed:false,retracted:false,uin:''};
    // 已经唤醒过一次且窗口句柄仍有效：直接聚焦/还原，跳过托盘 UIA 与任务栏表面。
    if(!(options && options.retract)){
      const cached=Number(qqPrimaryWindow.hwnd) || 0;
      if(cached>0){
        qqPrimaryActivationBusy=true;
        const error=await focusNativeWindow(cached);
        qqPrimaryActivationBusy=false;
        if(!error){
          qqPrimaryWindow.at=Date.now();
          diagLog('info','qq-primary',`fast primary focus hwnd=${cached} uin=${qqPrimaryWindow.uin||'none'}`);
          return {ok:true,confirmed:true,retracted:false,uin:qqPrimaryWindow.uin||'',hwnd:cached,fast:true};
        }
      }
    }
    if(options && options.retract){
      qqPrimaryActivationBusy=true;
      return new Promise(resolve=>{
        const hwnd=Number(qqPrimaryWindow.hwnd) || 0;
        const minimize=(value,next)=>{
          execFile(helper,['qqminimizehwnd',String(value)],{windowsHide:true,timeout:4000,maxBuffer:16*1024},(error,stdout)=>{
            if(!error && String(stdout||'').trim()==='1'){
              // 保留句柄，第三次点击可直接 restore/focus，避免再次走慢速托盘路径。
              qqPrimaryWindow.at=Date.now();
              qqPrimaryActivationBusy=false;
              diagLog('info','qq-primary',`primary retract hwnd=${value} ok=true`);
              resolve({ok:true,retracted:true,confirmed:false,uin:qqPrimaryWindow.uin||'',hwnd:value});
              return;
            }
            // Cached HWND may be stale after a QQ restart; retry the foreground QQ window.
            if(value && next){
              minimize(0,false);
              return;
            }
            qqPrimaryActivationBusy=false;
            diagLog('warn','qq-primary',`primary retract hwnd=${value} ok=false`);
            resolve({ok:false,retracted:false,confirmed:false,uin:'',hwnd:value});
          });
        };
        minimize(hwnd,true);
      });
    }
    const preferred=loadPrimaryQQ();
    // 启动时预热的托盘 UIA 树：第一次点击直接复用，避免现建透明任务栏表面。
    if(qqPrewarm && (!qqPrewarmReady || qqPrewarmReady.status !== 'unavailable')){
      qqPrimaryActivationBusy=true;
      const prewarmResult=await activateQQViaPrewarm(preferred);
      qqPrimaryActivationBusy=false;
      if(prewarmResult && prewarmResult.ok){
        if(/^[1-9][0-9]{4,11}$/.test(prewarmResult.uin)) savePrimaryQQ(prewarmResult.uin);
        if(prewarmResult.hwnd>0) qqPrimaryWindow={hwnd:prewarmResult.hwnd,uin:prewarmResult.uin,at:Date.now()};
        diagLog('info','qq-primary',`prewarm activation uin=${prewarmResult.uin||'none'} status=${prewarmResult.status} hwnd=${prewarmResult.hwnd||0}`);
        return prewarmResult;
      }
    }
    // 第 1 选择：QQ 自己的托盘唤醒。外部 ShowWindow 会让 QQ 聊天区/输入框
    // 进入半假死状态（能输入但不能删除、也无法再隐藏），只能作为最后兜底。
    // 先进入托盘访问暂停态，再下沉 Dock；否则 prepareExternalWindow 的
    // “立即隐藏任务栏”会和托盘透明表面抢时序，把刚要点击的任务栏又藏起来。
    qqPrimaryActivationBusy=true;
    const paused=beginTaskbarTrayAccess(true);
    prepareExternalWindow();
    return new Promise(resolve=>{
      execFile(helper,['qqprimaryquiet',preferred],{windowsHide:true,timeout:20000,maxBuffer:64*1024},(error,stdout)=>{
        endTaskbarTrayAccess(paused);
        const line=String(stdout||'').split(/\r?\n/).find(value=>value.startsWith('P\t')) || '';
        const parts=line.split('\t');
        const uin=parts[1] || '';
        const status=parts[2] || 'unavailable';
        const hwnd=Number(parts[3]) || 0;
        if(/^[1-9][0-9]{4,11}$/.test(uin)) savePrimaryQQ(uin);
        if(hwnd>0) qqPrimaryWindow={hwnd,uin,at:Date.now()};
        const ok=!error && ['activated','requested'].includes(status);
        const confirmed=ok && status==='activated';
        diagLog(ok?'info':'warn','qq-primary',`quiet primary activation uin=${uin||'none'} status=${status} hwnd=${hwnd} ok=${ok}`);
        const original={ok,confirmed,retracted:false,uin,status,hwnd};
        if(confirmed){ qqPrimaryActivationBusy=false; resolve(original); return; }
        // 托盘已经点击成功（requested）但前台确认失败：先复查是否有可见 QQ 窗口。
        // 有窗口就视为成功；不能立刻外部 ShowWindow，否则 QQ 聊天区会半假死。
        if(ok && status==='requested'){
          new Promise(resolve=>setTimeout(resolve,500)).then(()=>scanWindows(true)).then(list=>{
            const visible=(Array.isArray(list)?list:[]).some(item=>item && !item.hidden
              && /^(qq|qqnt)$/i.test(String(item.process||'')) && String(item.title||'').trim()==='QQ');
            diagLog('info','qq-primary',`quiet activation requested; window visible=${visible}`);
            qqPrimaryActivationBusy=false;
            resolve(visible ? {ok:true,confirmed:true,retracted:false,uin,status:'activated',hwnd} : original);
          }).catch(()=>{ qqPrimaryActivationBusy=false; resolve(original); });
          return;
        }
        // 托盘不可用时，才退回外部显示隐藏主窗口（最后兜底）。
        wakeQQByWindow(helper, uin || preferred).then(woken=>{
          qqPrimaryActivationBusy=false;
          resolve(woken || original);
        }).catch(()=>{ qqPrimaryActivationBusy=false; resolve(original); });
      });
    });
  });
  ipcMain.handle('apps:qqActivate',(event,uin)=>{
    if(IS_ONE_EDITION || !isDockSender(event) || !/^[1-9][0-9]{4,11}$/.test(String(uin)) || qqActivationBusy) return {ok:false};
    const helper=ensureSystemHelper();if(!helper) return {ok:false};
    qqActivationBusy=true;prepareExternalWindow();
    return new Promise(resolve=>{
      const paused=beginTaskbarTrayAccess();
      execFile(helper,['qqactivate',String(uin)],{windowsHide:true,timeout:10000,maxBuffer:64*1024},(error,stdout)=>{
        endTaskbarTrayAccess(paused);qqActivationBusy=false;
        const status=String(stdout || '').trim();
        const ok=!error && ['activated','requested'].includes(status);
        const confirmed=ok && status==='activated';
        diagLog(ok?'info':'warn','qq-account',`exact tray account activation status=${status}`);
        resolve({ok,confirmed});
      });
    });
  });
  // 旧 PID 接口仅处理已经可见/最小化的窗口；隐藏 QQ 必须由账号选择入口处理。
  ipcMain.handle('apps:trayTarget', (event, pid, hwnd) => {
    const helper = ensureSystemHelper();
    const value = Number(pid);
    const targetHwnd = Number(hwnd) || 0;
    if (!helper || !Number.isFinite(value) || value <= 0) return Promise.resolve(false);
    return new Promise(resolve => {
      const paused = beginTaskbarTrayAccess();
      execFile(helper, ['traytarget', String(value), String(targetHwnd)], { windowsHide: true, timeout: 12000, maxBuffer: 64 * 1024 }, (error, stdout) => {
        endTaskbarTrayAccess(paused);
        const ok = !error && String(stdout || '').trim() === '1';
        diagLog(ok ? 'info' : 'warn', 'traytarget', `pid=${value} hwnd=${targetHwnd} ok=${ok} paused=${paused}`);
        resolve(ok);
      });
    });
  });
  // 保留旧接口以兼容 preload，隐藏 QQ 不再默认猜测账号。
  ipcMain.handle('apps:trayTargetFirst', () => {
    const helper = ensureSystemHelper();
    if (!helper) return Promise.resolve(false);
    return new Promise(resolve => {
      const paused = beginTaskbarTrayAccess();
      execFile(helper, ['traytargetfirst'], { windowsHide: true, timeout: 12000, maxBuffer: 64 * 1024 }, (error, stdout) => {
        endTaskbarTrayAccess(paused);
        const ok = !error && String(stdout || '').trim() === '1';
        diagLog(ok ? 'info' : 'warn', 'traytarget', `first-account ok=${ok} paused=${paused}`);
        resolve(ok);
      });
    });
  });
  ipcMain.handle('system:openUwp', (event, appId) => openUwpApp(appId));
  ipcMain.handle('apps:iconForPath', (event, target) => iconForPath(target));
  ipcMain.handle('apps:multiLaunch', (event, target, profile) => multiLaunchApp(target, profile));
  ipcMain.handle('apps:properties', (event, target) => showFileProperties(target));
  ipcMain.handle('apps:close', (event, hwnds) => {
    const task = closeAppWindows(hwnds);
    enforceTaskbarHiddenSoon();
    return task.then(count => {
      enforceTaskbarHiddenSoon();
      return count;
    });
  });
  // MuMu 收到 WM_CLOSE 只会隐藏窗口并常驻托盘，随后 ShowWindow 会得到白屏。
  // 用官方 MuMuManager 关闭实例和主程序，失败时再按进程名兜底。
  ipcMain.handle('apps:closeMuMu', (event, target) => closeMuMu(target));
  ipcMain.handle('apps:forceClose', (event, names) => forceCloseApps(names));
  ipcMain.handle('apps:forceCloseElevated', (event, names) => forceCloseElevatedApps(names));
  ipcMain.handle('apps:launchElevated', (event, target) => launchElevated(target));
  ipcMain.handle('windows:focus', async (event, hwnd) => {
    prepareExternalWindow();
    return focusNativeWindow(hwnd);
  });

  ipcMain.on('app:quit', () => {
    bootLog('quit via ipc app:quit');
    isQuitting = true;
    app.quit();
  });

  ipcMain.on('app:rescue', () => rescueUi('ipc'));

  ipcMain.on('desktop:rects', (event, payload) => {
    const source = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.rects) ? payload.rects : []);
    let layer = payload && typeof payload.layer === 'string' ? payload.layer : '';
    if (layer !== 'dock' && layer !== 'widgets') {
      layer = widgetWindow && event.sender === widgetWindow.webContents ? 'widgets' : 'dock';
    }
    rectSets[layer] = source.filter(rect => rect
      && Number.isFinite(rect.x) && Number.isFinite(rect.y)
      && Number.isFinite(rect.w) && Number.isFinite(rect.h)
      && rect.w > 0 && rect.h > 0).slice(0, 60);
    if (layer === 'dock') {
      const area = layerArea || currentLayerArea();
      const normal = rectSets.dock.filter(rect => !isFullScreenRect(rect, area));
      if (normal.length) {
        lastDockRects = normal;
        lastDockRectsAt = Date.now();
      }
    }
  });

  ipcMain.on('desktop:heartbeat', (event, payload) => {
    let key = payload && payload.layer === 'widgets' ? 'widgets' : payload && payload.layer === 'dock' ? 'dock' : '';
    if (!key) key = widgetWindow && event.sender === widgetWindow.webContents ? 'widgets' : 'dock';
    heartbeats[key] = Date.now();
    if (payload && typeof payload === 'object') {
      heartbeatStates[key] = {
        at: Date.now(),
        panelsOpen: Boolean(payload.panelsOpen),
        dragActive: Boolean(payload.dragActive),
        contextMenu: Boolean(payload.contextMenu),
        dockVisible: payload.dockVisible !== false,
        dockAutohide: Boolean(payload.dockAutohide),
        dockPeek: Boolean(payload.dockPeek)
      };
    }
  });

  ipcMain.on('desktop:error', (event, payload) => {
    let key = payload && payload.layer === 'widgets' ? 'widgets' : payload && payload.layer === 'dock' ? 'dock' : '';
    if (!key) key = widgetWindow && event.sender === widgetWindow.webContents ? 'widgets' : 'dock';
    noteRendererError(key, payload && payload.message ? String(payload.message).slice(0, 300) : 'unknown');
  });

  ipcMain.on('desktop:panels', (event, open) => {
    if (!isDockSender(event) && !CAPTURE_MODE) return;
    setDockPanelsOpen(Boolean(open));
  });

  ipcMain.on('desktop:fullscreen-chips', (event, on) => {
    if (!isDockSender(event) && !CAPTURE_MODE) return;
    const next = Boolean(on);
    if (next === fullscreenChips) return;
    fullscreenChips = next;
    diagLog('info', 'fullscreen', `全屏时间/天气 ${next ? 'on' : 'off'}`);
    applyFullscreenChipsLayer();
  });

  ipcMain.on('window:setAlwaysOnTop', (event, on) => {
    dockSmartTop = Boolean(on);
    if (!dockWindow || dockWindow.isDestroyed() || panelsOpen) return;
    if (!dockSmartTop) {
      // 全屏显示时间/天气期间仍需要 Dock 层置顶，不能因为关闭“顶层常驻”而沉底。
      if (fullscreenActive && fullscreenChips) {
        applyFullscreenChipsLayer();
        return;
      }
      dockIsTop = false;
      dockWindow.setAlwaysOnTop(false);
      bottomWindow(dockWindow, 'dock', 40);
    }
  });

  ipcMain.on('lumen:prefs', (event, prefs) => {
    if (!isDockSender(event)) return;
    if (!prefs || typeof prefs !== 'object') return;
    runtimePrefs=prefs;updateRuntimePolicy();
    if (!widgetWindow || widgetWindow.isDestroyed()) return;
    widgetWindow.webContents.send('lumen:prefs-changed', prefs);
  });
  ipcMain.handle('lumen:runtime',()=>runtimePolicy);
  ipcMain.on('lumen:layout-command',(event,action)=>{
    if(!isDockSender(event) || !['edit','done','snap','undo','arrange','reset','left','top','clock-reset'].includes(action)) return;
    if(widgetWindow && !widgetWindow.isDestroyed()) widgetWindow.webContents.send('lumen:layout-command',action);
  });
  ipcMain.on('lumen:layout-update',(event,layout)=>{
    if(!widgetWindow || widgetWindow.isDestroyed() || event.sender!==widgetWindow.webContents) return;
    if(!layout || typeof layout!=='object') return;
    const positions={},scales={};
    for(const [id,pos] of Object.entries(layout.positions || {})) if(/^widget-[a-z]+$/.test(id) && pos && Number.isFinite(pos.left) && Number.isFinite(pos.top)) positions[id]={left:Math.max(-10000,Math.min(10000,pos.left)),top:Math.max(-10000,Math.min(10000,pos.top)),...(id==='widget-time' && pos.centered===true?{centered:true}:{})};
    for(const [id,scale] of Object.entries(layout.scales || {})) if(/^widget-[a-z]+$/.test(id) && Number.isFinite(scale)) scales[id]=Math.max(.55,Math.min(2,scale));
    if(dockWindow && !dockWindow.isDestroyed()) dockWindow.webContents.send('lumen:layout-changed',{positions,scales,editing:Boolean(layout.editing),snap:layout.snap!==false});
  });

  ipcMain.on('window:minimize', () => {});
  ipcMain.on('window:toggleMaximize', () => {});
  ipcMain.on('window:close', () => {
    bootLog('quit via ipc window:close');
    isQuitting = true;
    app.quit();
  });
}

function quitApp() {
  bootLog('quit via hotkey');
  isQuitting = true;
  app.quit();
}

function stopBackgroundForExit() {
  stopQqPrewarm();
  for (const stop of [stopBluetoothWatch, stopClickWatcher, stopPerfWatch, killDesktopIconWatch]) {
    try { stop(); } catch (error) { bootLog(`quit stop watcher: ${error.message}`); }
  }
  for (const child of [notifWatch, qqToastWatch, ...taskbarHelperJobs]) {
    if (child) { try { child.kill(); } catch (error) {} }
  }
  notifWatch = null; qqToastWatch = null; taskbarHelperJobs.clear();
  appWatchers.forEach(watcher => { try { watcher.close(); } catch (error) {} });
  appWatchers = [];
  clearTimeout(appWatchTimer);
  clearTimeout(updateStartTimer);
  clearInterval(updateAutoTimer);
  for (const timer of [fullscreenTimer, heartbeatTimer, hitTestTimer, taskbarGuardTimer, notificationTimer,
    notificationDbWatchTimer, wechatWatchTimer, attentionTimer, thumbWarmTimer, diagWatchTimer,
    dockBottomTimer, widgetBottomTimer]) clearInterval(timer);
  globalShortcut.unregisterAll();
}

const requestAppQuit = createQuitController({
  prepare: () => {
    bootLog('quit cleanup begin');
    isQuitting = true;
    const restore = { icons: desktopIconWatchWanted, taskbar: taskbarHidden };
    // Stop rehiding Explorer before restoration. Never wait on its thread here.
    desktopIconWatchWanted = false;
    taskbarHidden = false;
    setTaskbarHideFlag(false);
    stopBackgroundForExit();
    for (const win of [dockWindow, widgetWindow]) {
      if (!win || win.isDestroyed()) continue;
      try { win.setIgnoreMouseEvents(true); } catch (error) {}
      try { win.setAlwaysOnTop(false); } catch (error) {}
      try { win.hide(); } catch (error) {}
    }
    return restore;
  },
  restore: restore => Promise.allSettled([
    restore.icons ? runExitHelper(ensureSystemHelper(), ['deskicons', 'show']) : Promise.resolve(),
    restore.taskbar ? runExitHelper(ensureHelper(), ['taskbar', 'show']) : Promise.resolve(),
    closeBluetoothConnections()
  ]),
  finish: () => {
    if (tray) { try { tray.destroy(); } catch (error) {} tray = null; }
    app.exit(0);
  },
  log: bootLog,
  timeoutMs: 2000
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', showAllWindows);

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    diagLog('info', 'app', `启动 version=${app.getVersion()} electron=${process.versions.electron} chrome=${process.versions.chrome} packaged=${PACKAGED} pid=${process.pid}`);
    createWindows();
    createTray();
    enableQuietCursor();
    registerIpc();
    if (IS_ONE_EDITION) setTimeout(startQqPrewarm, 700);
    startPowerPolicy();
    startDiagnosticsWatch();
    startAppWatcher();
    startHeartbeatWatch();
    startTaskbarGuard();
    startNotificationPoll();
    startAttentionPoll();
    startClickWatcher();
    startPerfWatch();
    startUpdateWatcher();
    warmWindowThumbnails();
    registerDebugHooks();
    startDebugApi();

    screen.on('display-metrics-changed', () => {
      layerArea = null;
      applyLayerBounds();
      ignoreStates.dock = null;
      ignoreStates.widgets = null;
    });
    screen.on('display-added', () => applyLayerBounds());
    screen.on('display-removed', () => applyLayerBounds());

    const altSpace = globalShortcut.register('Alt+Space', sendLaunchpadToggle);
    bootLog(`startup pid=${process.pid} altSpace=${altSpace}`);
    if (!altSpace) console.log('global shortcut Alt+Space registration failed');
    globalShortcut.register('Control+Alt+Shift+Q', quitApp);
    globalShortcut.register('Control+Alt+Shift+R', () => rescueUi('hotkey'));

    app.on('activate', showAllWindows);
  });

  app.on('before-quit', event => {
    bootLog(`before-quit reason=${process.argv.join(' ')}`);
    diagLog('info', 'app', `退出 ${APP_NAME}`);
    event.preventDefault();
    requestAppQuit();
  });

  app.on('will-quit', () => {
    bootLog('will-quit');
    disableQuietCursorSync();
    stopBackgroundForExit();
  });

  app.on('window-all-closed', () => {
    bootLog('window-all-closed');
    if (process.platform !== 'darwin') app.quit();
  });
}
