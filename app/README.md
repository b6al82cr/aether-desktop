# Aether Desktop 开发说明

这个目录是 Electron 应用本体。界面源文件在仓库根目录的 `desktop.html`，构建时由脚本复制到 `app/` 再打包；日常改界面请改根目录那一份。

## 目录

- `electron/`：主进程、preload、IPC、代理、更新检查和系统集成。
- `native/`：C# 原生 helper 源码。`LumenSystem.cs` 给 Multi 版，`LumenSystemOne.cs` 给 One 版，`LumenWin32.cs` 负责任务栏和窗口操作，`TemperatureSensors.cs` 读取硬件温度。
- `scripts/`：图标、原生 helper、便携版和安装包构建脚本。
- `assets/`：图标和运行时资源。编译出来的 exe、ico 不提交。
- `build/`：NSIS 安装器脚本。

## 开发运行

在仓库根目录执行：

```powershell
npm run setup
npm start
```

或者直接在本目录执行：

```powershell
npm install
npm start
```

应用默认使用开发配置目录，不会覆盖已经安装的正式版本配置。

## 构建

```powershell
npm run installer:one
npm run installer:multi
```

安装包写到 `../dist/installer-one/` 和 `../dist/installer-multi/`。便携版用 `npm run dist:multi`，输出在 `../dist/` 下。

`build-installer.js` 会调用 `build-native.js` 编译 helper，再用 `build-icon.js` 生成多尺寸图标。需要安装 .NET Framework 4.x，Windows 自带 `csc.exe` 即可。

## 界面与主进程的约定

- 渲染层通过 `window.lumenDesktop` 调用 IPC，接口定义在 `electron/preload.js`。
- 主进程维护窗口命中区域、鼠标穿透、全屏判定、任务栏隐藏和 Dock 层级。
- 原生 helper 的命令通过标准输出按行返回，主进程解析后再发给渲染层。
- 代理面板只访问本机 `127.0.0.1` 上的控制端口，不读取或上传订阅内容。

## 发布更新

设置里的“软件更新”读取 `b6al82cr/aether-desktop` 的 GitHub Releases。发版时：

1. 同时修改 `app/package.json` 和根目录 `package.json` 的版本号。
2. 构建 One 与 Multi 两个安装包。
3. 创建 tag（例如 `v1.2.0`）并发布 Release，上传两个安装包。上传时建议把文件名写成 `Aether-Desktop-One-Setup-<版本>.exe` 和 `Aether-Desktop-Multi-Setup-<版本>.exe`；GitHub 会把空格换成点，客户端匹配时会忽略空格、点和连字符。

只有当 Release 的版本高于当前版本时才会提示更新；找不到对应 edition 的安装包会显示错误，不会下载别的文件。

## 许可证

PolyForm Noncommercial License 1.0.0，禁止商业使用。完整条款见仓库根目录的 [LICENSE.md](../LICENSE.md)。
