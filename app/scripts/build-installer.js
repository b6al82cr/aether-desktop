const fs = require('fs');
const path = require('path');

const appRoot = path.join(__dirname, '..');
const repoRoot = path.join(appRoot, '..');
const { getEdition, normalizeEdition } = require('../electron/edition');
const edition = getEdition(normalizeEdition(process.argv[2]) || process.env.AETHER_EDITION || 'multi');
const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
const outputDir = path.join(repoRoot, 'dist', edition.installerDir);
const stagedUi = path.join(appRoot, 'desktop.html');

const { buildIcon } = require('./build-icon');

// 原生 helper 运行时从 assets/ 读取，打包前把 native/ 的编译产物同步过去。
function syncNativeHelpers() {
  for (const name of ['LumenSystem.exe', 'LumenSystemOne.exe', 'LumenWin32.exe']) {
    const src = path.join(appRoot, 'native', name);
    if (!fs.existsSync(src)) continue;
    try { fs.copyFileSync(src, path.join(appRoot, 'assets', name)); } catch (error) {}
  }
}

async function main() {
  buildIcon();
  require('./build-native').buildNative();
  syncNativeHelpers();
  // electron-builder 打包时读取 app/desktop.html；与便携版一样在构建后删除。
  fs.copyFileSync(path.join(repoRoot, 'desktop.html'), stagedUi);
  // 国内网络优先走 npmmirror，避免 Electron / NSIS 二进制下载超时。
  process.env.ELECTRON_MIRROR = process.env.ELECTRON_MIRROR
    || 'https://npmmirror.com/mirrors/electron/';
  process.env.ELECTRON_BUILDER_BINARIES_MIRROR = process.env.ELECTRON_BUILDER_BINARIES_MIRROR
    || 'https://npmmirror.com/mirrors/electron-builder-binaries/';
  const electronCache = path.join(process.env.LOCALAPPDATA || '', 'electron', 'Cache');
  if (!process.env.ELECTRON_CACHE && fs.existsSync(electronCache)) {
    process.env.ELECTRON_CACHE = electronCache;
  }
  try {
    const { build, Platform, Arch } = require('electron-builder');
    const base = pkg.build || {};
    const config = {
      ...base,
      appId: edition.appId,
      productName: edition.productName,
      artifactName: '${productName}-Setup-${version}.${ext}',
      directories: { ...(base.directories || {}), output: outputDir },
      win: {
        ...(base.win || {}),
        icon: path.join(appRoot, 'assets', 'icon.ico'),
        executableName: edition.productName
      },
      nsis: {
        ...(base.nsis || {}),
        shortcutName: edition.productName,
        include: path.join(appRoot, 'build', `installer-${edition.id}.nsh`)
      },
      extraMetadata: {
        ...(base.extraMetadata || {}),
        name: edition.packageName
      }
    };
    await build({
      projectDir: appRoot,
      config,
      targets: Platform.WINDOWS.createTarget(['nsis'], Arch.x64)
    });
    console.log('installer:', path.join(outputDir, `${edition.productName}-Setup-${pkg.version}.exe`));
  } finally {
    fs.rmSync(stagedUi, { force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
