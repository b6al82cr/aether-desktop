'use strict';

const path = require('node:path');

// One: Lumen 只托管首个 QQ 账号，所有 QQ 唤醒走微信同款静默托盘路径。
// Multi: 保留现有 QQ 多账号选择器与精确 UIN 激活。
const EDITIONS = {
  one: {
    id: 'one',
    productName: 'Aether Desktop One',
    packageName: 'aether-desktop-one',
    appId: 'app.aether.desktop.one',
    userDataDir: 'AetherDesktopOne',
    devUserDataDir: 'AetherDesktopOne-Dev',
    systemHelper: 'LumenSystemOne.exe',
    installerDir: 'installer-one',
    legacyInstallerDir: 'installer'
  },
  multi: {
    id: 'multi',
    productName: 'Aether Desktop Multi',
    packageName: 'aether-desktop-multi',
    appId: 'app.lumen.desktop',
    userDataDir: 'LumenDesktop',
    devUserDataDir: 'LumenDesktop-Dev',
    systemHelper: 'LumenSystem.exe',
    installerDir: 'installer-multi',
    legacyInstallerDir: 'installer'
  }
};

function normalizeEdition(value) {
  const key = String(value || '').trim().toLowerCase();
  return EDITIONS[key] ? key : null;
}

function detectEdition(exePath = process.execPath, env = process.env) {
  const explicit = normalizeEdition(env && env.AETHER_EDITION);
  if (explicit) return explicit;
  const exe = path.basename(String(exePath || '')).toLowerCase();
  if (exe.includes('aether desktop one') || exe.includes('aether-desktop-one')) return 'one';
  if (exe.includes('aether desktop multi') || exe.includes('aether-desktop-multi')) return 'multi';
  return 'multi';
}

function getEdition(value) {
  return EDITIONS[normalizeEdition(value) || 'multi'];
}

const EDITION = detectEdition();

module.exports = {
  EDITIONS,
  EDITION,
  EDITION_CONFIG: EDITIONS[EDITION],
  IS_ONE_EDITION: EDITION === 'one',
  detectEdition,
  getEdition,
  normalizeEdition
};
