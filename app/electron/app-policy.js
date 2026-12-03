// Discovery keeps system identities for visible-window tracking without filling the launchpad/background drawer.
const SYSTEM_PACKAGES = /^(?:windows\.immersivecontrolpanel_|Microsoft(?:Windows)?\.(?:WindowsStore|WindowsCalculator|WindowsNotepad|Windows\.Photos|WindowsCamera|WindowsAlarms|WindowsSoundRecorder|WindowsFeedbackHub|WindowsTerminal|Windows\.DevHome|SecHealthUI|BingNews|BingWeather|GetHelp|Getstarted|YourPhone|ScreenSketch|Paint|ZuneMusic|ZuneVideo|MicrosoftStickyNotes|MicrosoftOfficeHub|MicrosoftSolitaireCollection|GamingApp|Xbox[^_]*|Todos|PowerAutomateDesktop|WindowsMaps|WindowsCommunicationsApps|Client\.[^_]+)_|MicrosoftCorporationII\.(?:MicrosoftFamily|QuickAssist|WindowsSubsystemForLinux)_|Clipchamp\.Clipchamp_)/i;
const DEVICE_PANELS = /^(?:RealtekSemiconductorCorp\.RealtekAudioControl_|NVIDIACorp\.NVIDIAControlPanel_|AppUp\.IntelGraphics)/i;
const SUPPORT_ENTRY = /^(?:(?:install|configure|setup|update|repair|uninstall)\b.*\b(?:driver|runtime|redistributable)|(?:readme|release\s*notes|help|manual|documentation|uninstall)\b|卸载|安装驱动|配置虚拟串口)/i;
// Eltima 的“Configure Virtual Serial Port Driver”是用户主动使用的正式工具，
// 不能被通用“配置驱动”支持项规则误杀。
const APP_ENTRY_EXCEPTIONS = /^configure\s+virtual\s+serial\s+port\s+driver$/i;

function classifyApp(entry) {
  const family = String(entry.packageFamily || entry.aumid || '');
  const system = Boolean(entry.isFramework || entry.isSystem || SYSTEM_PACKAGES.test(family) || DEVICE_PANELS.test(family));
  const name = String(entry.name || '').trim();
  const support = !APP_ENTRY_EXCEPTIONS.test(name) && SUPPORT_ENTRY.test(name);
  return { ...entry, launchpad: !system && !support, backgroundEligible: !system && !support };
}

module.exports = { classifyApp };
