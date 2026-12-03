'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const readline = require('readline');

const SETTINGS_URI = 'ms-settings:bluetooth';
const ACTION_TIMEOUT_MS = 25000;
const SETTINGS_ACTION_TIMEOUT_MS = 18000;

function normalizeAddress(value) {
  if (typeof value !== 'string') return '';
  const input = value.trim();
  if (/^[0-9a-f]{12}$/i.test(input)) return input.toUpperCase();
  if (/^(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(input)) {
    return input.replace(/[:-]/g, '').toUpperCase();
  }
  return '';
}

function validateDevice(device) {
  if (!device || typeof device !== 'object' || Array.isArray(device)) {
    return { error: result(false, false, 'invalid-device', '蓝牙设备信息无效。') };
  }
  const id = typeof device.id === 'string' ? device.id : '';
  const address = normalizeAddress(device.address);
  if (!id || id.trim() !== id || id.length > 512 || /[\u0000-\u001f]/.test(id) || !address) {
    return { error: result(false, false, 'invalid-device', '需要有效的 Windows 设备 ID 和蓝牙地址；不会按设备名称操作。') };
  }
  if (device.actionSupport === 'settings-uia') {
    const name = typeof device.name === 'string' ? device.name : '';
    if (!name || name.trim() !== name || name.length > 256 || /[\u0000-\u001f]/.test(name)) {
      return { error: result(false, false, 'invalid-device', 'Windows 设置辅助操作需要设备 ID、地址和准确设备名称。') };
    }
    return { value: { id, address, name, actionSupport: 'settings-uia' } };
  }
  if (device.actionSupport !== 'le-gatt') {
    const knownClassic = device.transport === 'classic' || device.actionSupport === 'unsupported-profile';
    return { error: result(false, false, knownClassic ? 'unsupported-profile' : 'transport-unknown', knownClassic
      ? 'Windows 没有公开通用的经典蓝牙音频连接/断开 API；请在 Windows 蓝牙设置中操作。'
      : '设备传输类型未确认，无法安全执行 BLE GATT 操作。') };
  }
  return { value: { id, address, actionSupport: 'le-gatt' } };
}

function result(ok, supported, code, message, extra) {
  return Object.assign({ ok, supported, code, message, settingsUri: SETTINGS_URI }, extra || {});
}

function createBluetoothActions(options) {
  const config = options || {};
  const platform = config.platform || process.platform;
  const spawnProcess = config.spawn || spawn;
  const scriptPath = config.scriptPath || path.join(__dirname, 'bluetooth-connection.ps1');
  const workers = new Map();

  function materializePowerShellScript() {
    let source;
    try {
      source = fs.readFileSync(scriptPath, 'utf8');
    } catch (error) {
      return { error };
    }
    let tempDirectory = '';
    try {
      tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumen-bt-'));
      const tempScriptPath = path.join(tempDirectory, 'bluetooth-connection.ps1');
      // Windows PowerShell 5.1 needs a BOM to read UTF-8 source containing Chinese labels.
      fs.writeFileSync(tempScriptPath, `\uFEFF${source}`, { encoding: 'utf8', flag: 'wx' });
      return { scriptPath: tempScriptPath, tempDirectory };
    } catch (error) {
      if (tempDirectory) {
        try { fs.rmSync(tempDirectory, { recursive: true, force: true }); } catch (cleanupError) {}
      }
      return { error };
    }
  }

  function makeWorker(device) {
    if (platform !== 'win32') return { error: '此操作仅支持 Windows。', code: 'platform-unsupported' };
    const materialized = materializePowerShellScript();
    if (materialized.error) return { error: '蓝牙连接脚本不可用。', code: 'helper-missing' };
    let child;
    try {
      child = spawnProcess('powershell.exe', [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', materialized.scriptPath
      ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      try { fs.rmSync(materialized.tempDirectory, { recursive: true, force: true }); } catch (cleanupError) {}
      return { error: String(error && error.message || error), code: 'helper-start-failed' };
    }
    const worker = { child, device, pending: null, connectPromise: null, disconnectPromise: null, lastConnectResult: null, tempDirectory: materialized.tempDirectory, finished: false };
    const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    function finishProcess(code, signal) {
      if (worker.finished) return;
      worker.finished = true;
      lines.close();
      if (worker.pending) {
        const pending = worker.pending;
        worker.pending = null;
        clearTimeout(pending.timer);
        pending.reject(new Error(`PowerShell exited (${code === null ? signal : code}).`));
      }
      if (workers.get(device.address) === worker) workers.delete(device.address);
      try { fs.rmSync(worker.tempDirectory, { recursive: true, force: true }); } catch (error) {}
    }
    lines.on('line', line => {
      if (!worker.pending || !line || line[0] !== '{') return;
      let response;
      try { response = JSON.parse(line); } catch (error) { return; }
      const pending = worker.pending;
      worker.pending = null;
      clearTimeout(pending.timer);
      pending.resolve(response);
    });
    child.on('error', error => {
      if (worker.pending) {
        const pending = worker.pending;
        worker.pending = null;
        clearTimeout(pending.timer);
        pending.reject(error);
      }
    });
    child.on('exit', finishProcess);
    child.on('close', finishProcess);
    return { worker };
  }

  function request(worker, payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (worker.pending) {
        reject(new Error('A Bluetooth request is already pending for this device.'));
        return;
      }
      const timer = setTimeout(() => {
        if (worker.pending && worker.pending.resolve === resolve) worker.pending = null;
        try { worker.child.kill(); } catch (error) {}
        reject(new Error('Windows Bluetooth request timed out.'));
      }, timeoutMs || ACTION_TIMEOUT_MS);
      worker.pending = { resolve, reject, timer };
      try {
        worker.child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8', error => {
          if (!error || !worker.pending || worker.pending.resolve !== resolve) return;
          const pending = worker.pending;
          worker.pending = null;
          clearTimeout(pending.timer);
          pending.reject(error);
        });
      } catch (error) {
        worker.pending = null;
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  function withDevice(response, device, action) {
    return Object.assign({ settingsUri: SETTINGS_URI }, response, {
      action, deviceId: device.id, address: device.address
    });
  }

  async function runSettingsAction(device, connect) {
    const created = makeWorker(device);
    if (created.error) return withDevice(result(false, true, created.code, created.error, { assisted: true }), device, connect ? 'connect' : 'disconnect');
    const worker = created.worker;
    try {
      const response = await request(worker, {
        action: connect ? 'connect' : 'disconnect',
        transport: 'settings-uia',
        id: device.id,
        address: device.address,
        name: device.name
      }, SETTINGS_ACTION_TIMEOUT_MS);
      return withDevice(response, device, connect ? 'connect' : 'disconnect');
    } catch (error) {
      return withDevice(result(false, true, 'settings-assist-failed', 'Windows 设置辅助操作未能完成，蓝牙状态未确认。', {
        assisted: true,
        verified: false,
        detail: String(error && error.message || error).slice(0, 240)
      }), device, connect ? 'connect' : 'disconnect');
    } finally {
      try { worker.child.kill(); } catch (error) {}
    }
  }

  async function connectBluetoothDevice(device, connect) {
    if (typeof connect !== 'boolean') {
      return result(false, false, 'invalid-action', '连接状态必须是布尔值。');
    }
    const checked = validateDevice(device);
    if (checked.error) return checked.error;
    const target = checked.value;
    if (platform !== 'win32') return result(false, false, 'platform-unsupported', '此操作仅支持 Windows。');
    if (target.actionSupport === 'settings-uia') return runSettingsAction(target, connect);
    const existing = workers.get(target.address);

    if (connect) {
      if (existing) {
        if (existing.device.id !== target.id) {
          return withDevice(result(false, false, 'address-conflict', '此地址已由另一 Windows 设备 ID 占用，已取消操作。'), target, 'connect');
        }
        if (existing.connectPromise) return existing.connectPromise;
        if (existing.lastConnectResult) {
          return withDevice(Object.assign({}, existing.lastConnectResult, {
            message: '本应用已持有此设备的 BLE GATT 连接请求。'
          }), target, 'connect');
        }
      }
      const created = makeWorker(target);
      if (created.error) return withDevice(result(false, true, created.code, created.error), target, 'connect');
      const worker = created.worker;
      workers.set(target.address, worker);
      worker.connectPromise = request(worker, {
        action: 'connect', transport: 'le-gatt', id: target.id, address: target.address
      }, ACTION_TIMEOUT_MS)
        .then(response => {
          const enriched = withDevice(response, target, 'connect');
          if (response && response.ok && response.supported) {
            worker.lastConnectResult = enriched;
            return enriched;
          }
          if (workers.get(target.address) === worker) workers.delete(target.address);
          try { worker.child.kill(); } catch (error) {}
          return enriched;
        })
        .catch(error => {
          if (workers.get(target.address) === worker) workers.delete(target.address);
          try { worker.child.kill(); } catch (killError) {}
          return withDevice(result(false, true, 'native-operation-failed', 'Windows 未能完成 BLE GATT 连接请求。', {
            detail: String(error && error.message || error).slice(0, 240)
          }), target, 'connect');
        });
      return worker.connectPromise;
    }

    if (!existing || existing.device.id !== target.id) {
      return withDevice(result(false, false, 'no-managed-connection', '本应用当前没有此设备的 BLE GATT 连接请求；Windows 公共 API 无法强制断开由系统或其他程序维持的连接。'), target, 'disconnect');
    }
    if (existing.disconnectPromise) return existing.disconnectPromise;
    if (existing.connectPromise) await existing.connectPromise;
    if (workers.get(target.address) !== existing || !existing.lastConnectResult) {
      return withDevice(result(false, false, 'no-managed-connection', '本应用当前没有此设备的 BLE GATT 连接请求；Windows 公共 API 无法强制断开由系统或其他程序维持的连接。'), target, 'disconnect');
    }
    existing.disconnectPromise = request(existing, { action: 'disconnect' }, 10000)
      .then(response => {
        if (workers.get(target.address) === existing) workers.delete(target.address);
        return withDevice(response, target, 'disconnect');
      })
      .catch(error => {
        if (workers.get(target.address) === existing) workers.delete(target.address);
        try { existing.child.kill(); } catch (killError) {}
        return withDevice(result(false, true, 'native-operation-failed', 'Windows 未能释放本应用的 BLE GATT 会话。', {
          detail: String(error && error.message || error).slice(0, 240)
        }), target, 'disconnect');
      });
    return existing.disconnectPromise;
  }

  async function closeBluetoothConnections() {
    const targets = [...workers.values()].map(worker => worker.device);
    const results = await Promise.all(targets.map(device => connectBluetoothDevice(device, false)));
    return { ok: results.every(item => item.ok), results };
  }

  return { connectBluetoothDevice, closeBluetoothConnections };
}

const defaultActions = createBluetoothActions();

module.exports = {
  connectBluetoothDevice: defaultActions.connectBluetoothDevice,
  closeBluetoothConnections: defaultActions.closeBluetoothConnections,
  createBluetoothActions,
  normalizeAddress
};
