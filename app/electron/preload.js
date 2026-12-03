const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lumenDesktop', {
  openPath: (target, options) => ipcRenderer.invoke('shell:openPath', target, options),
  pickFileShortcutTarget: (kind, language) => ipcRenderer.invoke('files:pickShortcutTarget', kind, language),
  openNotificationLaunch: (uri) => ipcRenderer.invoke('apps:openNotificationLaunch', String(uri || '')),
  openThisPC: () => ipcRenderer.invoke('shell:openThisPC'),
  openRecycleBin: () => ipcRenderer.invoke('shell:openRecycleBin'),
  scanApps: (force) => ipcRenderer.invoke('apps:scan', Boolean(force)),
  scanRunning: () => ipcRenderer.invoke('apps:running'),
  getAppRunning: (names) => ipcRenderer.invoke('apps:isRunning', names),
  scanWindows: (force) => ipcRenderer.invoke('windows:list', Boolean(force)),
  taskClick: (names) => ipcRenderer.invoke('apps:taskClick', names),
  trayClick: (pid, name, hwnd, single) => ipcRenderer.invoke('apps:trayClick', pid, name, hwnd, Boolean(single)),
  listWindows: (force) => ipcRenderer.invoke('windows:list', Boolean(force)),
  getQuickSettings: () => ipcRenderer.invoke('system:quick'),
  getAutoLaunch: () => ipcRenderer.invoke('system:autoLaunch'),
  setAutoLaunch: (enabled) => ipcRenderer.invoke('system:setAutoLaunch', Boolean(enabled)),
  setVolume: (value) => ipcRenderer.invoke('system:volume', value),
  setMuted: (muted) => ipcRenderer.invoke('system:mute', muted),
  getAudioDevices: () => ipcRenderer.invoke('system:audioDevices'),
  setAudioDevice: (deviceId) => ipcRenderer.invoke('system:setAudioDevice', String(deviceId || '')),
  openTaskManager: () => ipcRenderer.invoke('system:openTaskManager'),
  setBrightness: (value) => ipcRenderer.invoke('system:brightness', value),
  openSystemPage: (uri) => ipcRenderer.invoke('system:openPage', uri),
  downloadProxyClient: () => ipcRenderer.invoke('system:proxyClientDownload'),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  getUpdateState: () => ipcRenderer.invoke('update:state'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdateStatus: (callback) => {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('lumen:update-status', (event, data) => callback(data));
  },
  onUpdateProgress: (callback) => {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('lumen:update-progress', (event, data) => callback(data));
  },
  showDesktop: () => ipcRenderer.invoke('system:showDesktop'),
  getWifiNetworks: () => ipcRenderer.invoke('system:wifiNetworks'),
  scanWifi: () => ipcRenderer.send('system:wifiScan'),
  onWifiUpdated: (callback) => {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('lumen:wifi-updated', (event, data) => callback(data));
  },
  connectWifi: (ssid) => ipcRenderer.invoke('system:wifiConnect', ssid),
  disconnectWifi: () => ipcRenderer.invoke('system:wifiDisconnect'),
  getBluetoothInfo: () => ipcRenderer.invoke('system:bluetooth'),
  connectBluetoothDevice: (device,connect) => ipcRenderer.invoke('system:bluetoothDeviceAction',device,Boolean(connect)),
  scanBluetoothNewDevices: () => ipcRenderer.invoke('system:bluetoothScan'),
  setRadio: (kind, on) => ipcRenderer.invoke('system:radio', kind, Boolean(on)),
  getProxyState: () => ipcRenderer.invoke('system:proxyState'),
  setProxyMode: (mode) => ipcRenderer.invoke('system:proxyMode', String(mode || '')),
  setProxyNode: (group, name) => ipcRenderer.invoke('system:proxyNode', String(group || ''), String(name || '')),
  setProxyTun: (on) => ipcRenderer.invoke('system:proxyTun', Boolean(on)),
  testProxyDelays: (group) => ipcRenderer.invoke('system:proxyDelays', String(group || '')),
  launchProxyClient: () => ipcRenderer.invoke('system:proxyLaunch'),
  setProxySystemProxy: (on) => ipcRenderer.invoke('system:proxySystemProxy', Boolean(on)),
  watchBluetooth: (on) => ipcRenderer.send('system:bluetoothWatch', Boolean(on)),
  onBluetoothLive: (callback) => {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('lumen:bluetooth-live', (event, data) => callback(data));
  },
  revealApp: (processNames) => ipcRenderer.invoke('apps:reveal', processNames),
  minimizeWindows: (handles) => ipcRenderer.invoke('windows:minimize', handles),
  minimizeApp: (processNames) => ipcRenderer.invoke('apps:minimize', processNames),
  windowThumbs: (processNames) => ipcRenderer.invoke('windows:thumbs', processNames),
  appPath: (processNames) => ipcRenderer.invoke('apps:path', processNames),
  taskClick: (names) => ipcRenderer.invoke('apps:taskClick', names),
  taskPhys: (names, hwnd, minimize) => ipcRenderer.invoke('apps:taskPhys', names, hwnd, Boolean(minimize)),
  hideWindows: (hwnds) => ipcRenderer.invoke('apps:hideWindows', hwnds),
  openUwp: (appId) => ipcRenderer.invoke('system:openUwp', appId),
  iconForPath: (target) => ipcRenderer.invoke('apps:iconForPath', target),
  multiLaunch: (target, profile) => ipcRenderer.invoke('apps:multiLaunch', target, profile),
  showProperties: (target) => ipcRenderer.invoke('apps:properties', target),
  closeApp: (pids) => ipcRenderer.invoke('apps:close', pids),
  closeMuMu: (target) => ipcRenderer.invoke('apps:closeMuMu', target),
  forceClose: (names) => ipcRenderer.invoke('apps:forceClose', names),
  forceCloseElevated: (names) => ipcRenderer.invoke('apps:forceCloseElevated', names),
  launchElevated: (target) => ipcRenderer.invoke('apps:launchElevated', String(target || '')),
  focusWindow: (hwnd) => ipcRenderer.invoke('windows:focus', Number(hwnd)),
  focusPid: (pid) => ipcRenderer.invoke('apps:focusPid', Number(pid)),
  activateWeChat: (pid) => ipcRenderer.invoke('apps:activateWeChat',Number(pid) || 0),
  trayWake: (name) => ipcRenderer.invoke('apps:trayWake', String(name || '')),
  trayTarget: (pid, hwnd) => ipcRenderer.invoke('apps:trayTarget', Number(pid), Number(hwnd) || 0),
  trayTargetFirst: () => ipcRenderer.invoke('apps:trayTargetFirst'),
  listQQAccounts: (reveal) => ipcRenderer.invoke('apps:qqAccounts',Boolean(reveal)),
  activateQQAccount: (uin) => ipcRenderer.invoke('apps:qqActivate',String(uin || '')),
  activatePrimaryQQ: (options) => ipcRenderer.invoke('apps:qqPrimaryActivate', options && options.retract ? {retract:true} : {}),
  showQQChooser: () => ipcRenderer.send('apps:showQQChooser'),
  showFeedback: text => ipcRenderer.send('lumen:feedback',String(text || '')),
  onFeedback: callback => {if(typeof callback==='function') ipcRenderer.on('lumen:feedback',(_event,text)=>callback(text));},
  onQQChooser: (callback) => {if(typeof callback==='function') ipcRenderer.on('lumen:qq-chooser',callback);},
  clickHwnd: (hwnd) => ipcRenderer.invoke('apps:clickHwnd', Number(hwnd)),
  dismissNotifications: (keys) => ipcRenderer.invoke('notifications:dismiss', Array.isArray(keys) ? keys : []),
  clearNotifications: () => ipcRenderer.invoke('notifications:clear'),
  setTaskbarHidden: (on) => ipcRenderer.invoke('shell:setTaskbarHidden', Boolean(on)),
  setFullscreenChips: (on) => ipcRenderer.send('desktop:fullscreen-chips', Boolean(on)),
  heartbeat: (payload) => ipcRenderer.send('desktop:heartbeat', payload),
  reportError: (payload) => ipcRenderer.send('desktop:error', payload),
  rescue: () => ipcRenderer.send('app:rescue'),
  quit: () => ipcRenderer.send('app:quit'),
  setInteractiveRects: (payload) => ipcRenderer.send('desktop:rects', payload),
  setPanelsOpen: (open) => ipcRenderer.send('desktop:panels', Boolean(open)),
  setAlwaysOnTop: (on) => ipcRenderer.send('window:setAlwaysOnTop', Boolean(on)),
  pushPrefs: (prefs) => ipcRenderer.send('lumen:prefs', prefs),
  layoutCommand: (action) => ipcRenderer.send('lumen:layout-command', action),
  pushLayout: (layout) => ipcRenderer.send('lumen:layout-update', layout),
  onLayoutCommand: (callback) => { if(typeof callback === 'function') ipcRenderer.on('lumen:layout-command', (event, action) => callback(action)); },
  onLayout: (callback) => { if(typeof callback === 'function') ipcRenderer.on('lumen:layout-changed', (event, layout) => callback(layout)); },
  getRuntime: () => ipcRenderer.invoke('lumen:runtime'),
  onRuntime: (callback) => { if(typeof callback === 'function') ipcRenderer.on('lumen:runtime-changed', (event, policy) => callback(policy)); },
  onPrefs: (callback) => {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('lumen:prefs-changed', (event, prefs) => callback(prefs));
  },
  onNotifications: (callback) => {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('lumen:notifications', (event, list) => callback(list));
  },
  onAttention: (callback) => {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('lumen:attention', (event, list) => callback(list));
  },
  onDismissFloating: (callback) => {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('lumen:dismiss-floating', () => callback());
  },
  setPeekOpen: (open) => ipcRenderer.send('desktop:peek', Boolean(open)),
  setContextMenuOpen: (open) => ipcRenderer.send('desktop:menu', Boolean(open)),
  setDesktopIconsWatch: (on) => ipcRenderer.send('desktop:icons-watch', Boolean(on)),
  diagLog: (payload) => ipcRenderer.send('diagnostics:log', payload),
  diagSnapshot: () => ipcRenderer.invoke('diagnostics:snapshot'),
  diagHelperCheck: () => ipcRenderer.invoke('diagnostics:helper'),
  diagOpenLogs: () => ipcRenderer.invoke('diagnostics:openLogs'),
  diagExport: () => ipcRenderer.invoke('diagnostics:export'),
  onPeekHide: (callback) => {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('lumen:peek-hide', () => callback());
  },
  onTaskbarAccess: (callback) => {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('lumen:taskbar-access', (event, active) => callback(Boolean(active)));
  },
  onTaskbarChipNear: (callback) => {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('lumen:taskbar-chip-near', (event, data) => callback(data));
  },
  onAutohideHide: (callback) => {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('lumen:autohide-hide', () => callback());
  },
  onAutohidePeek: (callback) => {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('lumen:autohide-peek', () => callback());
  },
  onPerf: (callback) => {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('lumen:perf', (event, data) => callback(data));
  },
  onAppsChanged: (callback) => {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('lumen:apps-changed', () => callback());
  },
  minimize: () => ipcRenderer.send('window:minimize'),
  toggleMaximize: () => ipcRenderer.send('window:toggleMaximize'),
  close: () => ipcRenderer.send('window:close'),
  onToggleLaunchpad: (callback) => {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('lumen:toggle-launchpad', () => callback());
  },
  onOpenSettings: (callback) => {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('lumen:open-settings', () => callback());
  }
});
