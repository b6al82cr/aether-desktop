'use strict';

// 更新检查只依赖 GitHub Releases 的公开数据；这里放可单测的纯函数，
// 网络、下载与安装交给主进程。

function normalizeVersion(value) {
  const raw = String(value == null ? '' : value).trim();
  const match = raw.match(/(\d+(?:\.\d+){0,3})/);
  return match ? match[1] : '';
}

function compareVersions(left, right) {
  const a = normalizeVersion(left).split('.').map(part => Number(part) || 0);
  const b = normalizeVersion(right).split('.').map(part => Number(part) || 0);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const x = a[index] || 0;
    const y = b[index] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

function normalizeAsset(asset) {
  return {
    name: String(asset.name || ''),
    url: String(asset.browser_download_url || ''),
    size: Number(asset.size) || 0
  };
}

// GitHub 上传后会把文件名里的空格换成点，重新打包后也可能用连字符，
// 因此比较时忽略空格、点和连字符，只保留字母与数字。
function comparableName(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// 安装包名由 electron-builder 的 artifactName 决定：
// Aether Desktop One-Setup-1.2.0.exe / Aether Desktop Multi-Setup-1.2.0.exe
function pickAsset(assets, productName, version) {
  const list = Array.isArray(assets) ? assets : [];
  const wanted = normalizeVersion(version);
  const prefix = `${productName}-Setup-`;
  const executables = list.filter(asset => asset && /\.exe$/i.test(String(asset.name || '')));
  const exactKey = comparableName(`${prefix}${wanted}.exe`);
  const exact = executables.find(asset => comparableName(asset.name) === exactKey);
  if (exact) return normalizeAsset(exact);
  const prefixKey = comparableName(prefix);
  const versionKey = comparableName(wanted);
  const fallback = executables.find(asset => {
    const key = comparableName(asset.name);
    return key.startsWith(prefixKey) && (!versionKey || key.includes(versionKey));
  });
  return fallback ? normalizeAsset(fallback) : null;
}

function quote(value) {
  return `"${String(value == null ? '' : value).replace(/"/g, '')}"`;
}

// 由独立的 cmd 进程等待应用退出，静默安装完成后重新启动应用。
// 这样即使 Aether 自己已经退出，更新流程也不会中断。
function buildInstallScript({ installerPath, appPath, installerDir }) {
  const lines = [
    '@echo off',
    'setlocal',
    // 用 ping 等待而不是 timeout：更新脚本的 stdin 是 NUL，timeout 会直接报错退出。
    'ping -n 3 127.0.0.1 >nul',
    `start "" /wait ${quote(installerPath)} /S`,
    `start "" ${quote(appPath)}`
  ];
  if (installerDir) lines.push(`rmdir /s /q ${quote(installerDir)} >nul 2>nul`);
  lines.push('del "%~f0" >nul 2>nul');
  return `${lines.join('\r\n')}\r\n`;
}

module.exports = {
  normalizeVersion,
  compareVersions,
  pickAsset,
  buildInstallScript
};
