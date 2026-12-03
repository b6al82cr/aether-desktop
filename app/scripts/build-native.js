const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
function buildNative() {
  const appRoot = path.join(__dirname, '..');
  const framework = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET/Framework64/v4.0.30319');
  const winSource = path.join(appRoot, 'native/LumenWin32.cs');
  const winOutput = path.join(appRoot, 'native/LumenWin32.exe');
  if (!fs.existsSync(winOutput) || Math.max(fs.statSync(winSource).mtimeMs, fs.statSync(__filename).mtimeMs) > fs.statSync(winOutput).mtimeMs)
    execFileSync(path.join(framework, 'csc.exe'), ['/nologo', '/target:winexe', '/platform:x64', `/out:${winOutput}`, winSource], { stdio: 'inherit', windowsHide: true });
  fs.copyFileSync(winOutput, path.join(appRoot, 'assets/LumenWin32.exe'));

  // QQ 通知内容通过 Windows ToastNotificationManager.History 读取；.NET Framework
  // 需要引用系统 WinRT 元数据和 WindowsRuntime 桥接程序集。
  const winMeta = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'WinMetadata');
  const winmd = ['Windows.Foundation.winmd', 'Windows.Data.winmd', 'Windows.UI.winmd']
    .map(name => path.join(winMeta, name))
    .filter(file => fs.existsSync(file));
  const systemRuntime = (() => {
    const base = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'assembly', 'GAC_MSIL', 'System.Runtime');
    try {
      for (const dir of fs.readdirSync(base)) {
        const file = path.join(base, dir, 'System.Runtime.dll');
        if (fs.existsSync(file)) return file;
      }
    } catch (error) {}
    return '';
  })();
  const winRuntime = path.join(framework, 'System.Runtime.WindowsRuntime.dll');
  const references = ['System.Drawing.dll', 'System.Management.dll', 'System.Xml.dll', ...['UIAutomationClient.dll', 'UIAutomationTypes.dll', 'WindowsBase.dll'].map(name => path.join(framework, 'WPF', name)), ...winmd, systemRuntime, winRuntime]
    .filter(Boolean);
  const temperature = path.join(appRoot, 'native/TemperatureSensors.cs');

  // One and Multi keep separate native helpers so QQ tray/wake changes in one
  // edition can never change the other edition's behavior.
  const targets = [
    { source: path.join(appRoot, 'native/LumenSystem.cs'), output: path.join(appRoot, 'native/LumenSystem.exe') },
    { source: path.join(appRoot, 'native/LumenSystemOne.cs'), output: path.join(appRoot, 'native/LumenSystemOne.exe') }
  ];
  for (const target of targets) {
    const sources = [target.source, temperature];
    if (fs.existsSync(target.output) && sources.every(source => fs.statSync(source).mtimeMs <= fs.statSync(target.output).mtimeMs)) continue;
    execFileSync(path.join(framework, 'csc.exe'), ['/nologo', '/target:exe', '/platform:x64', `/out:${target.output}`, ...references.map(name => `/reference:${name}`), ...sources], { stdio: 'inherit', windowsHide: true });
  }
  for (const name of ['LumenSystem.exe', 'LumenSystemOne.exe']) {
    const output = path.join(appRoot, 'native', name);
    if (fs.existsSync(output)) fs.copyFileSync(output, path.join(appRoot, 'assets', name));
  }
}
module.exports = { buildNative };
if (require.main === module) buildNative();
