# Aether Desktop

[简体中文](README.md) · English · [日本語](README.ja.md)

Aether Desktop organizes the Windows 10 and Windows 11 desktop. It gathers the apps you use, the windows currently open and a set of system switches into a dock at the bottom of the screen. There is a launchpad on `Alt+Space`, plus weather, clock, calendar, performance and to-do widgets you can place anywhere on the desktop. The program runs in its own transparent windows and leaves Explorer and system files alone.

Version 1.2.0, built on Electron 45. Access to windows, the tray, audio, wireless and sensors comes from the C# helpers in `app/native`.

## Features

- **Dock**: pin the apps you use, see what is running and how many windows each app has, and drag icons to reorder them.
- **Launchpad**: press `Alt+Space`, browse by category or search, and drag an app onto the Dock to pin it.
- **Desktop widgets**: weather, clock, calendar, performance, to-do, notifications and an icon shelf. They can be dragged, resized and auto-arranged.
- **Running drawer**: click the drawer button on the right side of the Dock to list open windows as cards on the left. Multiple windows of one app are grouped.
- **Quick settings**: the right side of the same panel has volume, brightness, Wi-Fi, Bluetooth, airplane mode, Bluetooth battery levels and recent reminders.
- **Network proxy**: talks to the local Clash/Mihomo controller to switch between rule, global and direct mode, choose a node, test latency, and toggle the system proxy and TUN.
- **Taskbar extension**: when the Windows taskbar is hidden, weather sits in the bottom-left corner and the clock in the bottom-right. Both step aside when the pointer approaches and return half a second after it leaves.
- **File panel**: keep frequently used files, folders and shortcuts in one panel, with categories and nested folders.

## Requirements

- Windows 10 LTSB or later, x64. Windows 11 also works.
- Node.js 20 or newer with npm.
- .NET Framework 4.x to compile the native helpers (Windows includes `csc.exe`).
- Clash is optional. The proxy panel only becomes available when a compatible client is detected.

## Run from source

```powershell
npm run setup
npm start
```

`npm run setup` installs the Electron dependencies in `app`; `npm start` launches the development build. The Dock appears at the bottom of the screen, and `Alt+Space` opens the launchpad.

You can also double-click `启动-Aether Desktop.cmd`. The first run installs dependencies before starting.

## Build an installer

```powershell
npm --prefix app run installer:one
npm --prefix app run installer:multi
```

One and Multi are separate editions. They can be installed side by side, but running both at once is not recommended. The installers are written to:

- `dist/installer-one/Aether Desktop One-Setup-<version>.exe`
- `dist/installer-multi/Aether Desktop Multi-Setup-<version>.exe`

Portable build:

```powershell
npm --prefix app run dist:multi
```

The build compiles the C# helpers in `app/native`, then uses `app/scripts/build-icon.js` to generate the multi-size icon. The compiled exe and ico files are build output and are not committed.

## Usage

### First launch

There is no setup wizard. On start, Aether reads shortcuts from the Start menu and the desktop, then lists the apps it finds in the launchpad. Pin the ones you use to the Dock. Theme, panel transparency, widget visibility and launch at login live in Settings, which opens from the gear on the right side of the Dock.

### Dock

Click an icon to launch an app or switch to a window that is already open. Running apps show a small dot underneath; multiple windows add a count in the corner of the icon. Hold and drag an icon to reorder it; right-click for the app menu.

The Dock can be set to hide itself. With auto-hide on, move the pointer to the bottom edge of the screen and the Dock slides out.

### Launchpad

`Alt+Space` opens or closes the launchpad. Search at the top, filter by category below. Click an app to launch it, or drag it onto the Dock to pin it.

### Desktop widgets

Settings → Desktop widgets lets you choose what to show. Outside Settings, widgets can be dragged directly. In layout edit mode you can resize them, align them and arrange them automatically. Positions and sizes are stored locally.

### Running drawer and quick settings

Click the running drawer button on the right side of the Dock. A two-column panel opens. The left side lists open windows; click a card to switch to that window, or use the close button on the card to end the app. The right side holds volume, brightness, Wi-Fi, Bluetooth, airplane mode, Bluetooth battery levels and recent reminders.

### Software updates

Software updates sit at the top of Settings → System. After launch, Aether checks GitHub Releases for a newer version. When one exists, the settings icon in the Dock turns red and shows a red dot. Open Settings → System and click "Update to x.y.z". Aether downloads the installer for the edition you run, quits, installs it silently and starts again.

### Network proxy

Aether does not bundle a proxy client or a subscription. To use the proxy panel, install **Clash Verge Rev** or **Mihomo Party** and import your own subscription.

Leave the client on its default `external-controller` (usually `127.0.0.1:9097`) and `secret`. Aether reads the config and connects automatically. Everything in the panel goes through the local controller; your subscription and node details are never sent anywhere else.

TUN mode needs permission to create a virtual network adapter:

- Clash Verge Rev requires its background service, or running as administrator.
- Mihomo Party usually asks for permission the first time TUN is enabled.
- The old Clash for Windows does not expose a TUN interface; the panel shows "not supported".

Settings → System has a download link for Clash Verge Rev. Aether only opens the browser; the installer is not bundled with Aether.

### Clock and weather when the taskbar is hidden

In Settings → Dock & Launchpad, turn on "Hide the Windows taskbar", then enable "Show the clock in the hidden area" and "Show weather in the hidden area" as needed. When the pointer approaches the bottom-left or bottom-right corner, the corresponding capsule fades out and comes back 0.5 seconds after the pointer leaves, so it does not block the system tray or the Show desktop hot corner.

## Data and privacy

- One edition data: `%APPDATA%\AetherDesktopOne`
- Multi edition data: `%APPDATA%\LumenDesktop`
- Development data: `%APPDATA%\LumenDesktop-Dev`
- Logs: `logs/lumen.log` inside the user data directory. They stay on the machine, and Settings → Diagnostics can export them manually.

There is no account system, and no configuration or usage data is uploaded. Update checks only read public GitHub Releases metadata and send nothing from this machine. Weather and city lookup use public endpoints such as Open-Meteo and ipwho.is. The proxy panel only talks to the control port on `127.0.0.1`. QQ and WeChat notifications are read locally as well.

## Project layout

```text
desktop.html            renderer UI and interaction
app/electron/           main process, preload, IPC and system integration
app/native/             C# native helper sources
app/scripts/            icon, helper and installer build scripts
app/assets/             icons and static assets
app/build/              NSIS installer scripts
designs/brand-production-v1.0.1/  production brand icon
```

## Known limitations

- Primarily tested on Windows 11 x64; it starts on Windows 10 LTSB. Other Windows 10 editions and ARM64 have not been tested one by one.
- Waking and closing QQ, WeChat, MuMu and UU Remote depends on Windows UI Automation and specific client versions. A major client update may require adjustments.
- TUN availability depends on the proxy core and system permissions. Aether only calls the controller API.
- Hiding the taskbar, tray access and fullscreen detection can behave differently across Windows versions, display scaling and multi-monitor setups.
- When two proxy clients are running, Aether prefers the one that can toggle TUN through its API, but running a single client is still recommended.

## License

**PolyForm Noncommercial License 1.0.0**. Personal study, research, modification and other noncommercial use are allowed; **commercial use is not**. Commercial use requires prior written permission from the author.

The full terms are in [LICENSE.md](LICENSE.md).
