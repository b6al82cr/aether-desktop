# Aether Desktop

[简体中文](README.md) · [English](README.en.md) · [日本語](README.ja.md)

Aether Desktop 是给 Windows 10 和 Windows 11 用的桌面整理工具。它把常用应用、正在运行的窗口和一批系统开关收进底部 Dock，再配一个 `Alt+Space` 的启动台，以及天气、时钟、日历、性能、待办这类可以摆在桌面上的小组件。程序运行在自己的透明窗口里，不替换 Explorer，也不修改系统文件。

当前版本 1.2.0，基于 Electron 45；窗口、托盘、音频、无线和传感器这些系统接口由 `app/native` 里的 C# helper 补齐。

## 功能

- **Dock**：固定常用应用，显示正在运行的程序和窗口数量，拖动图标调整顺序。
- **启动台**：`Alt+Space` 打开，按分类浏览或直接搜索应用，也可以把应用拖进 Dock。
- **桌面组件**：天气、时钟、日历、性能、待办、通知、图标收纳等，支持拖动、缩放和自动排列。
- **运行收纳**：点 Dock 右侧的收纳按钮，左侧按卡片列出运行中的窗口，多开窗口会合并显示。
- **快捷设置**：同一块面板的右侧可以调音量、亮度，开关 Wi‑Fi、蓝牙、飞行模式，查看蓝牙设备电量和最近提醒。
- **网络代理**：读取本机 Clash/Mihomo 的控制接口，切换规则、全局、直连，选择节点、测试延迟，开关系统代理和 TUN。
- **任务栏延伸**：隐藏 Windows 任务栏后，左下角显示天气，右下角显示时间；鼠标靠近时自动让开，移开半秒后恢复。
- **文件面板**：把常用文件、文件夹和快捷方式放在一个面板里，支持分类和父子目录。

## 系统要求

- Windows 10 LTSB 及以上，x64；Windows 11 也可以运行。
- Node.js 20 或更高版本，npm。
- 编译原生 helper 需要 .NET Framework 4.x（Windows 自带 `csc.exe`）。
- Aether 不要求安装 Clash。代理面板只在检测到兼容客户端时可用。

## 从源码运行

```powershell
npm run setup
npm start
```

`npm run setup` 安装 `app` 目录里的 Electron 依赖，`npm start` 启动开发版本。启动后 Dock 会出现在屏幕底部，按 `Alt+Space` 打开启动台。

想直接双击启动，也可以运行 `启动-Aether Desktop.cmd`。第一次运行会先安装依赖。

## 构建安装包

```powershell
npm --prefix app run installer:one
npm --prefix app run installer:multi
```

One 和 Multi 是两个独立版本，可以同时安装，但建议一次只运行一个。安装包输出到：

- `dist/installer-one/Aether Desktop One-Setup-<版本>.exe`
- `dist/installer-multi/Aether Desktop Multi-Setup-<版本>.exe`

便携版：

```powershell
npm --prefix app run dist:multi
```

构建会先编译 `app/native` 里的 C# helper，再用 `app/scripts/build-icon.js` 生成多尺寸图标。编译出来的 exe 和 ico 不属于源码，仓库里没有提交。

## 使用介绍

### 第一次打开

Aether 没有设置向导。启动后它会读取开始菜单和桌面上的快捷方式，把能找到的应用放进启动台；常用应用可以固定在 Dock。主题、面板透明度、组件开关和开机自启都在设置里，点 Dock 右侧的齿轮就能进去。

### Dock

点击图标启动应用，或者切换到已经打开的窗口。运行中的应用下方有一个小圆点，多开窗口会在图标右上角显示数量。按住图标拖动可以调整顺序，右键图标会打开应用菜单。

Dock 可以设为自动收起。打开自动隐藏后，把鼠标移到屏幕底部边缘，Dock 就会浮出来。

### 启动台

`Alt+Space` 打开或关闭启动台。顶部可以搜索，下面按分类筛选。找到应用后直接点击启动，也可以拖到 Dock 上固定。

### 桌面组件

设置 → 桌面组件里可以勾选要显示的内容。退出设置后，组件可以直接拖动；进入布局编辑模式后还能缩放、对齐和自动排列。组件位置和大小会保存在本地。

### 运行收纳与快捷设置

点 Dock 右侧的运行收纳按钮，会弹出一块左右分栏的面板。左边是正在运行的窗口，点击卡片切换到对应窗口，卡片上的关闭按钮可以结束应用。右边是快捷设置，包括音量、亮度、Wi‑Fi、蓝牙、飞行模式、蓝牙设备电量和最近提醒。

### 软件更新

设置 → 系统最上面是软件更新。启动后 Aether 会向 GitHub Releases 查询新版本；发现更新时，Dock 上的设置图标会变红，并带一个红点。进入系统页点“更新到 x.y.z”，程序会下载当前版本对应的安装包，退出后静默安装并重新启动。

### 网络代理

Aether 不内置代理客户端，也不附带订阅。要用代理面板，需要自己安装 **Clash Verge Rev** 或 **Mihomo Party**，导入自己的订阅。

客户端保持默认的 `external-controller`（通常是 `127.0.0.1:9097`）和 `secret` 即可，Aether 会自动读取配置并连接。面板里的事务都走本机控制接口，不会把订阅或节点信息发到别处。

TUN 模式需要客户端有创建虚拟网卡的权限：

- Clash Verge Rev 需要安装它的后台服务，或者以管理员身份运行；
- Mihomo Party 一般会在首次开启 TUN 时请求权限；
- 旧版 Clash for Windows 不暴露 TUN 接口，面板会显示“不支持”。

设置 → 系统里有 Clash Verge Rev 的下载入口，Aether 只负责打开浏览器，不会把安装包打进自己的安装程序。

### 隐藏任务栏后的时间与天气

设置 → Dock 与启动台里打开“隐藏 Windows 任务栏”，再按需打开“在隐藏区域显示时间”和“在隐藏区域显示天气”。鼠标靠近左下角或右下角时，对应的胶囊会淡出；移开 0.5 秒后恢复，不会挡住系统托盘和“显示桌面”热区。

## 数据与隐私

- One 版配置目录：`%APPDATA%\AetherDesktopOne`
- Multi 版配置目录：`%APPDATA%\LumenDesktop`
- 开发版配置目录：`%APPDATA%\LumenDesktop-Dev`
- 日志：用户数据目录下的 `logs/lumen.log`，只写在本机；设置 → 诊断里可以手动导出。

程序没有账号系统，也不会上传配置或使用记录。更新检查只读取公开的 GitHub Releases 信息，不会发送本机数据；天气和城市定位会请求 Open-Meteo、ipwho.is 等公开接口；代理面板只访问本机 `127.0.0.1` 上的控制端口。QQ、微信通知的读取也只在本机完成。

## 项目结构

```text
desktop.html            渲染层界面与交互
app/electron/           主进程、preload、IPC 与系统集成
app/native/             C# 原生 helper 源码
app/scripts/            图标、helper 和安装包构建脚本
app/assets/             图标等静态资源
app/build/              NSIS 安装器脚本
designs/brand-production-v1.0.1/  正式品牌图标
```

## 已知限制

- 主要在 Windows 11 x64 上验证；Windows 10 LTSB 可以启动。其他 Windows 10 版本和 ARM64 没有逐一测试。
- QQ、微信、MuMu、UU远程等应用的唤醒和关闭依赖 Windows UI Automation 与具体客户端版本，客户端大版本更新后可能需要调整。
- TUN 能否使用取决于代理内核和系统权限，Aether 只负责调用控制接口。
- 隐藏任务栏、托盘访问和全屏判定在不同 Windows 版本、缩放比例和多显示器组合下可能有差异。
- 双开多个代理客户端时，Aether 会优先选择能通过接口切换 TUN 的那个，但仍建议只运行一个。

## 许可证

本项目使用 **PolyForm Noncommercial License 1.0.0**。允许个人学习、研究、修改和非商业用途；**禁止任何商业用途**。商业使用需要另行取得作者书面许可。

完整条款见 [LICENSE.md](LICENSE.md)。
