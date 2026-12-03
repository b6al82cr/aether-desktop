'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const MANAGER_NAME = 'MuMuManager.exe';
const MAIN_PROCESS = 'MuMuNxMain.exe';
const DEVICE_PROCESS = 'MuMuNxDevice.exe';
const CEF_PROCESS = 'CefViewWing.exe';

function run(file, args, timeout) {
  return new Promise(resolve => {
    execFile(file, args, { windowsHide: true, timeout, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({
        error: error ? String(error.message || error) : '',
        code: error ? (typeof error.code === 'number' ? error.code : -1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || '')
      });
    });
  });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// 安装目录可能不是默认路径，所以先从快捷方式解析出的 exe 同目录找；
// 找不到再从正在运行的 MuMuNxMain 进程路径反推，避免硬编码盘符。
function findManager(target) {
  const value = String(target || '');
  if (/\.exe$/i.test(value)) {
    const candidate = path.join(path.dirname(value), MANAGER_NAME);
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch (error) {}
  }
  return '';
}

async function findManagerFromProcess() {
  const result = await run('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    "Get-Process MuMuNxMain -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path"
  ], 6000);
  const exe = String(result.stdout || '').trim().split(/\r?\n/).pop() || '';
  return findManager(exe);
}

async function isRunning(name) {
  const result = await run('tasklist.exe', ['/FI', `IMAGENAME eq ${name}`, '/NH'], 5000);
  return !result.error && String(result.stdout || '').toLowerCase().includes(name.toLowerCase());
}

/**
 * 关闭 MuMu：先让 MuMuManager 正常关掉所有模拟器实例，再关闭主程序。
 * 主程序异常驻留时按进程名兜底，避免 Dock 上永远挂着一个已“关闭”的图标。
 */
async function closeMuMu(target) {
  let manager = findManager(target) || await findManagerFromProcess();
  if (!manager) {
    return { ok: false, reason: 'manager-not-found', manager: '' };
  }
  const shutdown = await run(manager, ['control', '-v', 'all', 'shutdown'], 30000);
  const close = await run(manager, ['main', 'close'], 20000);
  await sleep(1200);

  let mainRunning = await isRunning(MAIN_PROCESS);
  let forced = false;
  if (mainRunning) {
    forced = true;
    await run('taskkill.exe', ['/F', '/IM', MAIN_PROCESS, '/T'], 10000);
    await run('taskkill.exe', ['/F', '/IM', DEVICE_PROCESS, '/T'], 10000);
    await run('taskkill.exe', ['/F', '/IM', CEF_PROCESS, '/T'], 10000);
    await sleep(1000);
    mainRunning = await isRunning(MAIN_PROCESS);
  }
  return {
    ok: !mainRunning,
    reason: mainRunning ? 'still-running' : '',
    manager,
    forced,
    shutdownCode: shutdown.code,
    closeCode: close.code
  };
}

module.exports = { closeMuMu, findManager, isRunning };
