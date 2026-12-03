const fs = require('fs');
const os = require('os');
const path = require('path');

const appRoot = path.join(__dirname, '..');
const repoRoot = path.join(appRoot, '..');
const outDir = path.join(repoRoot, 'dist');
const { getEdition, normalizeEdition } = require('../electron/edition');
const edition = getEdition(normalizeEdition(process.argv[2]) || process.env.AETHER_EDITION || 'multi');
const stagingOut = fs.mkdtempSync(path.join(os.tmpdir(), `aether-packager-${edition.id}-`));
const uiCopy = path.join(appRoot, 'desktop.html');
const iconIco = path.join(appRoot, 'assets', 'icon.ico');

const { buildIcon } = require('./build-icon');

// 原生 helper 的源文件在 native/ 下编译，运行时从 assets/ 读取；
// 打包前自动同步，避免改了 native 却漏拷到 assets 导致新命令不生效。
function syncNativeHelpers() {
  for (const name of ['LumenSystem.exe', 'LumenSystemOne.exe', 'LumenWin32.exe']) {
    const src = path.join(appRoot, 'native', name);
    if (!fs.existsSync(src)) continue;
    try { fs.copyFileSync(src, path.join(appRoot, 'assets', name)); } catch (error) {}
  }
}

async function main() {
  const { packager } = require('@electron/packager');
  buildIcon();
  require('./build-native').buildNative();
  syncNativeHelpers();
  fs.copyFileSync(path.join(repoRoot, 'desktop.html'), uiCopy);
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
    const electronVersion = JSON.parse(
      fs.readFileSync(path.join(appRoot, 'node_modules', 'electron', 'package.json'), 'utf8')
    ).version;
    const electronCache = process.env.ELECTRON_CACHE
      || path.join(process.env.LOCALAPPDATA || '', 'electron', 'Cache');
    const zipName = `electron-v${electronVersion}-win32-x64.zip`;
    let electronZipDir = '';
    if (fs.existsSync(path.join(electronCache, zipName))) {
      electronZipDir = electronCache;
    } else {
      try {
        for (const entry of fs.readdirSync(electronCache, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const candidate = path.join(electronCache, entry.name, zipName);
          if (fs.existsSync(candidate)) { electronZipDir = path.join(electronCache, entry.name); break; }
        }
      } catch (error) {}
    }
    const packagerOptions = {
      dir: appRoot,
      name: edition.productName,
      platform: 'win32',
      arch: 'x64',
      out: stagingOut,
      overwrite: true,
      icon: iconIco,
      appVersion: pkg.version,
      win32metadata: {
        CompanyName: 'Aether Desktop',
        FileDescription: edition.productName,
        ProductName: edition.productName,
        OriginalFilename: `${edition.productName}.exe`
      },
      ignore: [/^\/capture\.png$/, /^\/scripts($|\/)/, /^\/native($|\/)/, /^\/README\.md$/, /^\/\.gitignore$/]
    };
    // 优先使用本机已有的 Electron 压缩包，避免离线或 GitHub 不可达时打包失败。
    if (electronZipDir) packagerOptions.electronZipDir = electronZipDir;
    const paths = await packager(packagerOptions);
    const builtDir = Array.isArray(paths) ? paths[0] : paths;
    const destination = path.join(outDir, edition.productName);
    if (path.dirname(path.resolve(destination)) !== path.resolve(outDir)
      || (fs.existsSync(destination) && fs.lstatSync(destination).isSymbolicLink())) {
      throw new Error('Refusing to replace a build directory outside dist');
    }
    fs.mkdirSync(outDir, { recursive: true });
    fs.rmSync(destination, { recursive: true, force: true });
    fs.cpSync(builtDir, destination, { recursive: true });
    console.log('packaged:', destination);
  } finally {
    if (path.dirname(stagingOut) === path.resolve(os.tmpdir()) && path.basename(stagingOut).startsWith('aether-packager-')) {
      fs.rmSync(stagingOut, { recursive: true, force: true });
    }
    fs.rmSync(uiCopy, { force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
