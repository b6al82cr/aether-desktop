using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.IO.MemoryMappedFiles;
using System.Management;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Xml;
using Microsoft.Win32.SafeHandles;
using System.Windows.Automation;
using Windows.UI.Notifications;

internal static class LumenSystem
{
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, uint attribute, out int value, int size);
    private static bool IsCloakedWindow(IntPtr hwnd)
    {
        try { int value; return DwmGetWindowAttribute(hwnd, 14, out value, 4) == 0 && value != 0; }
        catch (Exception) { return false; }
    }

    private static bool IsLifecycleSurface(IntPtr hwnd, uint pid)
    {
        string cls = WindowClass(hwnd);
        string name = ProcessNames.ContainsKey(pid) ? ProcessNames[pid] : "";
        return cls == "ApplicationFrameWindow" || cls == "Windows.UI.Core.CoreWindow"
            || String.Equals(name, "SystemSettings", StringComparison.OrdinalIgnoreCase)
            || ProcessAppId(pid).Length > 0;
    }
    [DllImport("wlanapi.dll")] private static extern uint WlanOpenHandle(uint version, IntPtr reserved, out uint negotiated, out IntPtr handle);
    [DllImport("wlanapi.dll")] private static extern uint WlanEnumInterfaces(IntPtr handle, IntPtr reserved, out IntPtr list);
    [DllImport("wlanapi.dll")] private static extern uint WlanGetAvailableNetworkList(IntPtr handle, ref Guid id, uint flags, IntPtr reserved, out IntPtr list);
    [DllImport("wlanapi.dll")] private static extern uint WlanCloseHandle(IntPtr handle, IntPtr reserved);
    [DllImport("wlanapi.dll")] private static extern void WlanFreeMemory(IntPtr memory);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WLAN_INTERFACE_INFO
    {
        public Guid Id;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string Description;
        public uint State;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct DOT11_SSID
    {
        public uint Length;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 32)] public byte[] Bytes;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WLAN_AVAILABLE_NETWORK
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string Profile;
        public DOT11_SSID Ssid;
        public uint BssType, BssidCount, Connectable, NotConnectableReason, PhyCount;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 8)] public uint[] PhyTypes;
        public uint MorePhyTypes, Signal, Security, Auth, Cipher, Flags, Reserved;
    }

    // Native signal quality is a percentage on both Windows 10 and 11, independent of netsh's language/code page.
    private static void WriteWifiNetworks()
    {
        IntPtr handle = IntPtr.Zero, interfaces = IntPtr.Zero;
        var output = new StringBuilder();
        try
        {
            uint negotiated;
            uint error = WlanOpenHandle(2, IntPtr.Zero, out negotiated, out handle);
            if (error != 0) { WriteOutput("E\t" + error + "\n"); return; }
            error = WlanEnumInterfaces(handle, IntPtr.Zero, out interfaces);
            if (error != 0) { WriteOutput("E\t" + error + "\n"); return; }
            int count = Marshal.ReadInt32(interfaces);
            bool connected = false;
            for (int i = 0; i < count; i++)
            {
                var info = (WLAN_INTERFACE_INFO)Marshal.PtrToStructure(
                    IntPtr.Add(interfaces, 8 + i * Marshal.SizeOf(typeof(WLAN_INTERFACE_INFO))), typeof(WLAN_INTERFACE_INFO));
                connected = connected || info.State == 1;
                IntPtr networks = IntPtr.Zero;
                try
                {
                    uint listError = WlanGetAvailableNetworkList(handle, ref info.Id, 0, IntPtr.Zero, out networks);
                    if (listError != 0) { output.Append("E\t").Append(listError).Append('\n'); continue; }
                    int size = Marshal.SizeOf(typeof(WLAN_AVAILABLE_NETWORK));
                    int networkCount = Marshal.ReadInt32(networks);
                    for (int j = 0; j < networkCount; j++)
                    {
                        var net = (WLAN_AVAILABLE_NETWORK)Marshal.PtrToStructure(IntPtr.Add(networks, 8 + j * size), typeof(WLAN_AVAILABLE_NETWORK));
                        int length = (int)Math.Min(net.Ssid.Length, 32u);
                        if (length == 0) continue;
                        string name;
                        try { name = new UTF8Encoding(false, true).GetString(net.Ssid.Bytes, 0, length); }
                        catch (Exception) { name = Encoding.Default.GetString(net.Ssid.Bytes, 0, length); }
                        output.Append("N\t").Append(Convert.ToBase64String(Encoding.UTF8.GetBytes(name))).Append('\t')
                            .Append(Math.Min(100u, net.Signal)).Append('\t').Append(net.Security != 0 ? "1" : "0").Append('\t')
                            .Append((net.Flags & 2) != 0 ? "1" : "0").Append('\t').Append((net.Flags & 1) != 0 ? "1" : "0").Append('\n');
                    }
                }
                finally { if (networks != IntPtr.Zero) WlanFreeMemory(networks); }
            }
            output.Insert(0, "S\t" + (connected ? "connected" : count > 0 ? "disconnected" : "unavailable") + "\n");
        }
        catch (Exception) { output.Append("E\tfailed\n"); }
        finally
        {
            if (interfaces != IntPtr.Zero) WlanFreeMemory(interfaces);
            if (handle != IntPtr.Zero) WlanCloseHandle(handle, IntPtr.Zero);
        }
        WriteOutput(output.ToString());
    }

    [DllImport("kernel32.dll")] private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern int GetApplicationUserModelId(IntPtr process, ref uint length, StringBuilder id);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern int GetPackageFamilyName(IntPtr process, ref uint length, StringBuilder family);
    private static readonly Dictionary<uint, string> ProcessAppIds = new Dictionary<uint, string>();
    private static string ProcessAppId(uint pid)
    {
        string cached;
        if (ProcessAppIds.TryGetValue(pid, out cached)) return cached;
        string value = "";
        IntPtr process = OpenProcess(0x1000, false, pid); // QUERY_LIMITED_INFORMATION
        if (process != IntPtr.Zero)
        {
            try
            {
                uint length = 0;
                if (GetApplicationUserModelId(process, ref length, null) == 122 && length > 0 && length < 4096)
                {
                    var id = new StringBuilder((int)length);
                    if (GetApplicationUserModelId(process, ref length, id) == 0) value = id.ToString();
                }
                if (value.Length == 0)
                {
                    length = 0;
                    if (GetPackageFamilyName(process, ref length, null) == 122 && length > 0 && length < 4096)
                    {
                        var family = new StringBuilder((int)length);
                        if (GetPackageFamilyName(process, ref length, family) == 0) value = family.ToString();
                    }
                }
            }
            catch (Exception) { }
            finally { CloseHandle(process); }
        }
        ProcessAppIds[pid] = value;
        return value;
    }

    private static string WindowAppId(IntPtr hwnd, uint pid)
    {
        string id = ProcessAppId(pid);
        if (id.Length > 0 || !String.Equals(WindowClass(hwnd), "ApplicationFrameWindow", StringComparison.OrdinalIgnoreCase)) return id;
        // Windows 10 UWP frames belong to ApplicationFrameHost; the app identity is on a child process.
        EnumChildWindows(hwnd, delegate(IntPtr child, IntPtr unused)
        {
            uint childPid;
            GetWindowThreadProcessId(child, out childPid);
            if (childPid != 0 && childPid != pid) id = ProcessAppId(childPid);
            return id.Length == 0;
        }, IntPtr.Zero);
        return id;
    }

    private const int GWL_EXSTYLE = -20;
    private const int GWL_STYLE = -16;
    private const long WS_CAPTION = 0x00C00000L;
    private const long WS_EX_TOOLWINDOW = 0x80L;
    private const long WS_EX_NOACTIVATE = 0x08000000L;
    private const int SW_RESTORE = 9;
    private const int SW_SHOW = 5;
    private const int SW_SHOWNA = 8;
    private const int SW_MINIMIZE = 6;
    private const int SW_HIDE = 0;
    private const uint SWP_NOSIZE = 0x0001;
    private const uint SWP_NOMOVE = 0x0002;
    private const uint SWP_SHOWWINDOW = 0x0040;
    private const uint MONITOR_DEFAULTTONEAREST = 2;

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct MONITORINFO
    {
        public uint cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
    }

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    private struct SYSTEM_POWER_STATUS
    {
        public byte ACLineStatus;
        public byte BatteryFlag;
        public byte BatteryLifePercent;
        public byte SystemStatusFlag;
        public int BatteryLifeTime;
        public int BatteryFullLifeTime;
    }

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    private class MMDeviceEnumerator
    {
    }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceEnumerator
    {
        [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, [MarshalAs(UnmanagedType.Interface)] out IMMDeviceCollection devices);
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
        int GetDevice(string id, out IMMDevice device);
        int RegisterEndpointNotificationCallback(IntPtr client);
        int UnregisterEndpointNotificationCallback(IntPtr client);
    }

    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceCollection
    {
        [PreserveSig] int GetCount(out uint count);
        [PreserveSig] int Item(uint index, [MarshalAs(UnmanagedType.Interface)] out IMMDevice device);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDevice
    {
        int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object interfacePointer);
        [PreserveSig] int OpenPropertyStore(int access, [MarshalAs(UnmanagedType.Interface)] out IPropertyStore propertyStore);
        [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
        [PreserveSig] int GetState(out int state);
    }

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    private struct PROPERTYKEY
    {
        public Guid fmtid;
        public int pid;
    }

    // PROPVARIANT 在 x64 上占 24 字节（联合体最大成员 16 字节 + 头 8 字节）。
    // 结构体声明小了会被 COM 写越界，直接导致 helper 崩溃。
    [StructLayout(LayoutKind.Explicit, Size = 24)]
    private struct PROPVARIANT
    {
        [FieldOffset(0)] public ushort vt;
        [FieldOffset(2)] public ushort wReserved1;
        [FieldOffset(4)] public ushort wReserved2;
        [FieldOffset(6)] public ushort wReserved3;
        [FieldOffset(8)] public IntPtr pointerValue;
        [FieldOffset(8)] public int intValue;
        [FieldOffset(8)] public long longValue;
    }

    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPropertyStore
    {
        [PreserveSig] int GetCount(out uint propertyCount);
        [PreserveSig] int GetAt(uint propertyIndex, out PROPERTYKEY key);
        [PreserveSig] int GetValue(ref PROPERTYKEY key, out PROPVARIANT value);
        [PreserveSig] int SetValue(ref PROPERTYKEY key, ref PROPVARIANT value);
        [PreserveSig] int Commit();
    }

    [ComImport, Guid("870AF99C-171D-4F9E-AF0D-E63DF40C2BC9")]
    private class CPolicyConfigClient
    {
    }

    // IPolicyConfig 是未公开接口，方法顺序必须与系统 vtable 完全一致，
    // 这里只调用 SetDefaultEndpoint，前面的占位方法不能删。
    [ComImport, Guid("F8679F50-850A-41CF-9C72-430F290290C8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPolicyConfig
    {
        [PreserveSig] int GetMixFormat([MarshalAs(UnmanagedType.LPWStr)] string deviceId, out IntPtr format);
        [PreserveSig] int GetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string deviceId, [MarshalAs(UnmanagedType.Bool)] bool isDefault, out IntPtr format);
        [PreserveSig] int ResetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string deviceId);
        [PreserveSig] int SetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string deviceId, IntPtr endpointFormat, IntPtr mixFormat);
        [PreserveSig] int GetProcessingPeriod([MarshalAs(UnmanagedType.LPWStr)] string deviceId, [MarshalAs(UnmanagedType.Bool)] bool isDefault, out long defaultPeriod, out long minimumPeriod);
        [PreserveSig] int SetProcessingPeriod([MarshalAs(UnmanagedType.LPWStr)] string deviceId, ref long period);
        [PreserveSig] int GetShareMode([MarshalAs(UnmanagedType.LPWStr)] string deviceId, out IntPtr mode);
        [PreserveSig] int SetShareMode([MarshalAs(UnmanagedType.LPWStr)] string deviceId, IntPtr mode);
        [PreserveSig] int GetPropertyValue([MarshalAs(UnmanagedType.LPWStr)] string deviceId, ref PROPERTYKEY key, out PROPVARIANT value);
        [PreserveSig] int SetPropertyValue([MarshalAs(UnmanagedType.LPWStr)] string deviceId, ref PROPERTYKEY key, ref PROPVARIANT value);
        [PreserveSig] int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string deviceId, int role);
        [PreserveSig] int SetEndpointVisibility([MarshalAs(UnmanagedType.LPWStr)] string deviceId, [MarshalAs(UnmanagedType.Bool)] bool visible);
    }

    [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioEndpointVolume
    {
        int RegisterControlChangeNotify(IntPtr notify);
        int UnregisterControlChangeNotify(IntPtr notify);
        int GetChannelCount(out int channelCount);
        int SetMasterVolumeLevel(float levelDb, IntPtr eventContext);
        int SetMasterVolumeLevelScalar(float level, IntPtr eventContext);
        int GetMasterVolumeLevel(out float levelDb);
        int GetMasterVolumeLevelScalar(out float level);
        int SetChannelVolumeLevel(int channel, float levelDb, IntPtr eventContext);
        int SetChannelVolumeLevelScalar(int channel, float level, IntPtr eventContext);
        int GetChannelVolumeLevel(int channel, out float levelDb);
        int GetChannelVolumeLevelScalar(int channel, out float level);
        int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, IntPtr eventContext);
        int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
    }

    [DllImport("kernel32.dll")]
    private static extern bool GetSystemPowerStatus(out SYSTEM_POWER_STATUS status);

    [DllImport("ole32.dll")]
    private static extern int PropVariantClear(ref PROPVARIANT value);

    private const int SQLITE_OK = 0;
    private const int SQLITE_ROW = 100;
    private const int SQLITE_DONE = 101;

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_open_v2(string filename, out IntPtr db, int flags, IntPtr vfs);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_prepare_v2(IntPtr db, string sql, int numBytes, out IntPtr stmt, IntPtr tail);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_step(IntPtr stmt);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_column_type(IntPtr stmt, int column);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern long sqlite3_column_int64(IntPtr stmt, int column);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern IntPtr sqlite3_column_text(IntPtr stmt, int column);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern IntPtr sqlite3_column_blob(IntPtr stmt, int column);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_column_bytes(IntPtr stmt, int column);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_finalize(IntPtr stmt);
    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_close(IntPtr db);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")]
    private static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr GetParent(IntPtr hWnd);

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT
    {
        public int X;
        public int Y;
    }

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int key);

    [DllImport("user32.dll")]
    private static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint flags);

    [StructLayout(LayoutKind.Sequential)]
    private struct WINDOWPLACEMENT
    {
        public int length;
        public int flags;
        public int showCmd;
        public POINT ptMinPosition;
        public POINT ptMaxPosition;
        public RECT rcNormalPosition;
    }

    [DllImport("user32.dll")]
    private static extern bool GetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT placement);

    [DllImport("user32.dll")]
    private static extern bool GetCursorPos(out POINT point);

    [DllImport("user32.dll")]
    private static extern bool SetCursorPos(int x, int y);

    [DllImport("user32.dll")]
    private static extern void mouse_event(uint flags, uint dx, uint dy, uint data, uint extra);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsZoomed(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr FindWindowEx(IntPtr parent, IntPtr child, string className, string windowName);

    [DllImport("user32.dll")]
    private static extern IntPtr WindowFromPoint(POINT point);

    [DllImport("user32.dll")]
    private static extern uint GetDoubleClickTime();

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    [StructLayout(LayoutKind.Sequential)]
    private struct FILETIME
    {
        public uint Low;
        public uint High;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MEMORYSTATUSEX
    {
        public uint dwLength;
        public uint dwMemoryLoad;
        public ulong ullTotalPhys;
        public ulong ullAvailPhys;
        public ulong ullTotalPageFile;
        public ulong ullAvailPageFile;
        public ulong ullTotalVirtual;
        public ulong ullAvailVirtual;
        public ulong ullAvailExtendedVirtual;
    }

    [DllImport("kernel32.dll")]
    private static extern bool GetSystemTimes(out FILETIME idleTime, out FILETIME kernelTime, out FILETIME userTime);

    [DllImport("kernel32.dll")]
    private static extern bool GlobalMemoryStatusEx(ref MEMORYSTATUSEX buffer);

    [DllImport("dwmapi.dll")]
    private static extern int DwmFlush();

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern bool SHObjectProperties(IntPtr hwnd, uint objectType, string objectName, string propertyPage);

    // Chrome 在最大化状态下进入视频全屏时会保留 WS_MAXIMIZE，仅靠 IsZoomed
    // 无法识别；再用系统的通知状态确认它确实处于全屏/演示，避免误判普通最大化。
    private enum QueryUserNotificationState
    {
        QUNS_NOT_PRESENT = 1,
        QUNS_BUSY = 2,
        QUNS_RUNNING_D3D_FULL_SCREEN = 3,
        QUNS_PRESENTATION_MODE = 4,
        QUNS_ACCEPTS_NOTIFICATIONS = 5,
        QUNS_QUIET_TIME = 6,
        QUNS_APP = 7
    }

    [DllImport("shell32.dll")]
    private static extern int SHQueryUserNotificationState(out QueryUserNotificationState state);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextLength(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hWnd, StringBuilder text, int count);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
    private static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int index);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW", SetLastError = true)]
    private static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int index, IntPtr value);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint color, byte alpha, uint flags);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool GetLayeredWindowAttributes(IntPtr hwnd, out uint color, out byte alpha, out uint flags);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

    private delegate bool EnumChildWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool EnumChildWindows(IntPtr hWnd, EnumChildWindowsProc callback, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint flags);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO info);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr FindWindow(string className, string windowName);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int cmd);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool SwitchToThisWindow(IntPtr hWnd, bool altTab);

    // 外部进程把托盘里隐藏的窗口显示出来后，Windows 的前台锁会阻止 SetForegroundWindow；
    // 临时附加到当前前台线程再激活，QQ 第二个账号这类窗口才能真正到最前。
    [DllImport("user32.dll")]
    private static extern bool AttachThreadInput(int idAttach, int idAttachTo, bool attach);

    [DllImport("user32.dll")]
    private static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr SetFocus(IntPtr hWnd);

    [DllImport("kernel32.dll")]
    private static extern int GetCurrentThreadId();

    // Shell 的 128px 图标：Electron getFileIcon 对部分 exe 只返回 16/32px
    // 或通用空白图标；IImageList 的 JUMBO 又只把小图标画在左上角。
    // IShellItemImageFactory 会返回正确缩放/居中的透明图标。
    private const int SIIGBF_ICONONLY = 0x4;
    private const int SIIGBF_BIGGERSIZEOK = 0x1;

    [StructLayout(LayoutKind.Sequential)]
    public struct SIZE
    {
        public int cx;
        public int cy;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAP
    {
        public int bmType;
        public int bmWidth;
        public int bmHeight;
        public int bmWidthBytes;
        public short bmPlanes;
        public short bmBitsPixel;
        public IntPtr bmBits;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAPINFOHEADER
    {
        public uint biSize;
        public int biWidth;
        public int biHeight;
        public ushort biPlanes;
        public ushort biBitCount;
        public uint biCompression;
        public uint biSizeImage;
        public int biXPelsPerMeter;
        public int biYPelsPerMeter;
        public uint biClrUsed;
        public uint biClrImportant;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAPINFO
    {
        public BITMAPINFOHEADER bmiHeader;
    }

    [ComImport, Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IShellItemImageFactory
    {
        [PreserveSig] int GetImage([In] SIZE size, [In] int flags, out IntPtr bitmap);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHCreateItemFromParsingName(string path, IntPtr bindContext, ref Guid iid,
        [MarshalAs(UnmanagedType.Interface)] out IShellItemImageFactory factory);

    [DllImport("gdi32.dll")]
    private static extern bool DeleteObject(IntPtr obj);

    [DllImport("gdi32.dll")]
    private static extern int GetObject(IntPtr obj, int size, out BITMAP bitmap);

    [DllImport("gdi32.dll")]
    private static extern IntPtr CreateCompatibleDC(IntPtr hdc);

    [DllImport("gdi32.dll")]
    private static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);

    [DllImport("gdi32.dll")]
    private static extern bool DeleteDC(IntPtr hdc);

    [DllImport("gdi32.dll")]
    private static extern int GetDIBits(IntPtr hdc, IntPtr bitmap, uint start, uint lines, IntPtr bits,
        ref BITMAPINFO info, uint usage);

    [DllImport("ole32.dll")]
    private static extern int CoInitializeEx(IntPtr reserved, int coInit);

    [DllImport("ole32.dll")]
    private static extern void CoUninitialize();

    // 模拟一次 Alt 键松开，解除 Windows 的前台锁，再 SetForegroundWindow。
    private const int VK_MENU = 0x12;
    private const int VK_ESCAPE = 0x1B;
    private const uint KEYEVENTF_KEYUP = 0x0002;

    [DllImport("user32.dll")]
    private static extern void keybd_event(byte bVk, byte bScan, uint flags, uint extra);

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);

    private static readonly HashSet<uint> VisiblePids = new HashSet<uint>();
    // 已拥有可见窗口的进程；这些进程的隐藏窗口不再重复上报。
    private static readonly HashSet<uint> WindowPids = new HashSet<uint>();
    // 每个进程只保留面积最大的一个“隐藏主窗口”作为代表（QQ 多账号/多实例）。
    private static readonly Dictionary<uint, KeyValuePair<long, string>> HiddenCandidates =
        new Dictionary<uint, KeyValuePair<long, string>>();
    private static readonly List<string> WindowLines = new List<string>();
    private static readonly Dictionary<uint, string> ProcessNames = new Dictionary<uint, string>();
    private static uint ExcludePid = 0;
    private static readonly List<string> RevealTargets = new List<string>();
    private static readonly List<KeyValuePair<long, IntPtr>> RevealHits = new List<KeyValuePair<long, IntPtr>>();
    private static readonly List<IntPtr> MinimizeHits = new List<IntPtr>();
    private static uint TrayPid = 0;
    private static bool TrayPidVisible = false;
    private static uint TrayRestorePid = 0;
    private static IntPtr TrayRestoreTarget = IntPtr.Zero;

    private static void Main(string[] args)
    {
        try { SetProcessDPIAware(); } catch (Exception) { }
        string mode = args.Length > 0 ? args[0].ToLowerInvariant() : "";
        if (mode == "wifi") WriteWifiNetworks();
        else if (mode == "temperatures") WriteOutput(SampleHardwareTemperatures());
        else if (mode == "minimizewindows" && args.Length > 1) WriteOutput(MinimizeWindowsByHandle(args[1]).ToString());
        else if (mode == "processes") WriteProcesses();
        else if (mode == "windows")
        {
            ExcludePid = args.Length > 1 ? ParsePid(args[1]) : 0;
            WriteWindows();
        }
        else if (mode == "fullscreen")
        {
            ExcludePid = args.Length > 1 ? ParsePid(args[1]) : 0;
            WriteFlag(IsForegroundFullscreen());
        }
        else if (mode == "attention")
        {
            WriteOutput(ReadTaskbarAttention());
        }
        else if (mode == "focus" && args.Length > 1)
        {
            WriteFlag(FocusWindow(args[1]));
        }
        else if (mode == "icon" && args.Length > 1)
        {
            WriteOutput(ExtractIconBase64(args[1]));
        }
        else if (mode == "props" && args.Length > 1)
        {
            WriteFlag(ShowFileProperties(args[1]));
        }
        else if (mode == "close" && args.Length > 1)
        {
            WriteOutput(CloseWindows(args[1]));
        }
        else if (mode == "hide" && args.Length > 1)
        {
            WriteOutput(HideWindows(args[1]));
        }
        else if (mode == "deskicons" && args.Length > 1)
        {
            string action = args[1].ToLowerInvariant();
            if (action == "state") WriteFlag(DesktopIconsVisible());
            else if (action == "hide") WriteFlag(SetDesktopIconsVisible(false));
            else if (action == "show") WriteFlag(SetDesktopIconsVisible(true));
            else WriteFlag(ToggleDesktopIcons());
        }
        else if (mode == "deskwatch" && args.Length > 1)
        {
            DeskIconsWatch(args[1]);
        }
        else if (mode == "perfwatch" && args.Length > 1)
        {
            int interval, temperatureInterval;
            if (args.Length < 3 || !Int32.TryParse(args[2], out interval)) interval = 1000;
            if (args.Length < 4 || !Int32.TryParse(args[3], out temperatureInterval)) temperatureInterval = 5000;
            PerfWatch(args[1], Math.Max(1000, Math.Min(30000, interval)), Math.Max(5000, Math.Min(60000, temperatureInterval)), args.Length < 5 || args[4] != "0");
        }
        else if (mode == "reveal" && args.Length > 1)
        {
            WriteOutput(RevealProcesses(args[1]));
        }
        else if (mode == "clickwatch")
        {
            ClickWatch(args.Length > 1 ? args[1] : "");
        }
        else if (mode == "minimize" && args.Length > 1)
        {
            WriteOutput(MinimizeProcesses(args[1]));
        }
        else if (mode == "thumbs" && args.Length > 1)
        {
            WriteOutput(WindowThumbnails(args[1]));
        }
        else if (mode == "path" && args.Length > 1)
        {
            ParseTargets(args[1]);
            string image = "";
            if (RevealTargets.Count > 0)
            {
                CacheProcessNames();
                image = FindProcessImage(RevealTargets);
            }
            if (image.Length > 0) WriteOutput("P\t" + image + "\n");
        }
        else if (mode == "taskclick" && args.Length > 1)
        {
            WriteFlag(TaskClick(args[1]));
        }
        else if (mode == "taskphys" && args.Length > 3)
        {
            WriteFlag(TaskPhysicalClick(args[1], args[2], args[3] == "1"));
        }
        else if (mode == "qqtwatch" && args.Length > 1)
        {
            RunQqToastWatch(args[1]);
            return;
        }
        else if (mode == "qqtoastdump")
        {
            WriteOutput(DumpQqToasts());
            return;
        }
        else if (mode == "notifwatch" && args.Length > 1)
        {
            RunNotifWatch(args[1]);
            return;
        }
        else if (mode == "focuspid" && args.Length > 1)
        {
            WriteFlag(FocusProcessPid(args[1]));
        }
        else if (mode == "wechatactivate") { WriteFlag(ActivateExistingWeChat(args.Length > 1 ? args[1] : "0")); }
        else if (mode == "clickhwnd" && args.Length > 1)
        {
            WriteFlag(ClickWindowCenter(args[1]));
        }
        else if (mode == "traywake" && args.Length > 1)
        {
            WriteFlag(TrayWakeByName(args[1]));
        }
        else if (mode == "traytarget" && args.Length > 1)
        {
            WriteFlag(TrayTargetPid(args[1], args.Length > 2 ? args[2] : "0"));
        }
        else if (mode == "traytargetfirst")
        {
            WriteFlag(TrayTargetFirst());
        }
        else if (mode == "qqaccounts") { WriteOutput(ReadQqTrayAccounts(args.Length > 1 && args[1] == "reveal")); }
        else if (mode == "qqaccountsquiet") { WriteOutput(ReadQqTrayAccountsQuiet()); }
        else if (mode == "qqactivate" && args.Length > 1) { WriteOutput(ActivateQqTrayAccount(args[1])); }
        else if (mode == "qqprimaryquiet") { WriteOutput(ActivateQqPrimaryQuiet(args.Length > 1 ? args[1] : "")); }
        else if (mode == "qqminimizehwnd" && args.Length > 1) { WriteFlag(MinimizeQqWindow(args[1])); }
        else if (mode == "qqwakehwnd" && args.Length > 1) { WriteFlag(WakeQqWindow(args[1])); }
        else if (mode == "qqprewarm" && args.Length > 2) { RunQqPrewarm(args[1], args[2]); return; }
        else if (mode == "fg")
        {
            WriteOutput(ForegroundProcessName() + "\n");
        }
        else if (mode == "trayclick" && args.Length > 2)
        {
            WriteFlag(TrayClick(args[1], args[2], args.Length > 3 ? args[3] : "0", args.Length > 4 && args[4] == "1"));
        }
        else if (mode == "quick")
        {
            WriteOutput(QuickStatusLine());
        }
        else if (mode == "volume" && args.Length > 1)
        {
            int value = ParsePercent(args[1]);
            WriteFlag(SetAudioVolume(value));
        }
        else if (mode == "mute" && args.Length > 1)
        {
            WriteFlag(SetAudioMute(args[1] == "1"));
        }
        else if (mode == "audiodevices")
        {
            WriteOutput(AudioDeviceLines());
        }
        else if (mode == "audiosetdefault" && args.Length > 1)
        {
            WriteFlag(SetDefaultAudioDevice(args[1]));
        }
        else if (mode == "brightness" && args.Length > 1)
        {
            int value = ParsePercent(args[1]);
            WriteFlag(SetBrightness(value));
        }
        else if (mode == "notifications")
        {
            long since = args.Length > 1 ? ParseLong(args[1]) : 0;
            WriteOutput(ReadWindowsNotifications(since));
        }
        else if (mode == "showdesktop")
        {
            WriteFlag(MinimizeDesktop(false));
        }
        else if (mode == "undesktop")
        {
            WriteFlag(MinimizeDesktop(true));
        }
    }

    // 任务栏“显示桌面”的等价实现：MinimizeAll 收起全部窗口，UndoMinimizeAll 恢复。
    // 不用 ToggleDesktop：从后台进程连续调用时第二次不会恢复。
    private static bool MinimizeDesktop(bool undo)
    {
        try
        {
            Type shellType = Type.GetTypeFromProgID("Shell.Application");
            if (shellType == null) return false;
            object shell = Activator.CreateInstance(shellType);
            shellType.InvokeMember(undo ? "UndoMinimizeAll" : "MinimizeAll",
                System.Reflection.BindingFlags.InvokeMethod, null, shell, null);
            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static uint ParsePid(string value)
    {
        long parsed;
        if (!long.TryParse(value, out parsed) || parsed <= 0) return 0;
        return (uint)parsed;
    }

    private static void WriteFlag(bool value)
    {
        WriteOutput(value ? "1\n" : "0\n");
    }

    private static void WriteOutput(string text)
    {
        using (Stream stream = Console.OpenStandardOutput())
        using (StreamWriter writer = new StreamWriter(stream, new UTF8Encoding(false)))
        {
            writer.Write(text);
            writer.Flush();
        }
    }

    private static void CacheProcessNames()
    {
        Process[] processes;
        try
        {
            processes = Process.GetProcesses();
        }
        catch (Exception)
        {
            return;
        }
        foreach (Process process in processes)
        {
            try
            {
                ProcessNames[(uint)process.Id] = process.ProcessName;
            }
            catch (Exception) { }
        }
    }

    private static bool CollectVisibleWindow(IntPtr hWnd, IntPtr lParam)
    {
        if (!IsWindowVisible(hWnd)) return true;
        if (IsCloakedWindow(hWnd)) return true;
        if (GetWindowTextLength(hWnd) < 1) return true;
        long style = GetWindowLongPtr(hWnd, GWL_EXSTYLE).ToInt64();
        if ((style & WS_EX_TOOLWINDOW) == WS_EX_TOOLWINDOW) return true;
        RECT rect;
        if (!GetWindowRect(hWnd, out rect)) return true;
        // 最小化窗口（Chromium 会移到 -32000）仍然代表应用在运行；
        // 只有“未最小化却跑到屏幕外”的窗口才是托盘辅助窗口，需要排除。
        if (!IsIconic(hWnd) && (rect.Left <= -10000 || rect.Top <= -10000
            || rect.Right - rect.Left < 40 || rect.Bottom - rect.Top < 40)) return true;
        uint processId;
        GetWindowThreadProcessId(hWnd, out processId);
        if (processId != 0) VisiblePids.Add(processId);
        return true;
    }

    private static bool CollectWindowLine(IntPtr hWnd, IntPtr lParam)
    {
        if (!IsWindowVisible(hWnd)) return true;
        if (IsCloakedWindow(hWnd)) return true;
        int titleLength = GetWindowTextLength(hWnd);
        if (titleLength < 1) return true;
        long style = GetWindowLongPtr(hWnd, GWL_EXSTYLE).ToInt64();
        if ((style & WS_EX_TOOLWINDOW) == WS_EX_TOOLWINDOW) return true;
        uint processId;
        GetWindowThreadProcessId(hWnd, out processId);
        if (processId == 0 || processId == ExcludePid) return true;
        string processName = ProcessNames.ContainsKey(processId) ? ProcessNames[processId] : "";
        if (processName.Length == 0) return true;
        if (IsHelperWindow(WindowClass(hWnd), WindowText(hWnd))) return true;
        RECT rect;
        if (!GetWindowRect(hWnd, out rect)) return true;
        // 最小化窗口（Chromium 会移到 -32000）仍然代表应用在运行；
        // 只有“未最小化却跑到屏幕外”的窗口才是托盘辅助窗口，需要排除。
        if (!IsIconic(hWnd) && (rect.Left <= -10000 || rect.Top <= -10000
            || rect.Right - rect.Left < 40 || rect.Bottom - rect.Top < 40)) return true;
        string title = WindowText(hWnd);
        if (title.Length == 0) return true;
        WindowPids.Add(processId);
        WindowLines.Add(string.Format("W\t{0}\t{1}\t{2}\t{3}\t0\t{4}",
            hWnd.ToInt64(), processId, processName, IsIconic(hWnd) ? "1" : "0", title) + "\t" + WindowAppId(hWnd, processId));
        return true;
    }

    // 托盘状态的应用（如 QQ 两个账号）主窗口是隐藏的，但任务栏仍然挂着它。
    // 为每个没有可见窗口的进程挑一个最像主窗口的隐藏窗口上报，带 hidden=1。
    private static bool CollectHiddenWindow(IntPtr hWnd, IntPtr lParam)
    {
        if (IsWindowVisible(hWnd)) return true;
        if (IsIconic(hWnd)) return true;
        uint processId;
        GetWindowThreadProcessId(hWnd, out processId);
        if (processId == 0 || processId == ExcludePid) return true;
        if (WindowPids.Contains(processId)) return true;
        string processName = ProcessNames.ContainsKey(processId) ? ProcessNames[processId] : "";
        if (processName.Length == 0) return true;
        // Suspended package/CoreWindow surfaces are not tray windows. Showing them creates inert white windows.
        if (IsLifecycleSurface(hWnd, processId) && !IsTraySensitiveProcess(processName)) return true;
        long style = GetWindowLongPtr(hWnd, GWL_STYLE).ToInt64();
        if ((style & WS_CAPTION) != WS_CAPTION) return true;
        long exStyle = GetWindowLongPtr(hWnd, GWL_EXSTYLE).ToInt64();
        if ((exStyle & WS_EX_TOOLWINDOW) == WS_EX_TOOLWINDOW) return true;
        if ((exStyle & WS_EX_NOACTIVATE) == WS_EX_NOACTIVATE) return true;
        if (GetParent(hWnd) != IntPtr.Zero) return true;
        int titleLength = GetWindowTextLength(hWnd);
        if (titleLength < 1) return true;
        RECT rect;
        if (!GetWindowRect(hWnd, out rect)) return true;
        if (rect.Left <= -10000 || rect.Top <= -10000) return true;
        int width = rect.Right - rect.Left;
        int height = rect.Bottom - rect.Top;
        if (width < 300 || height < 200) return true;
        string title = WindowText(hWnd);
        if (IsHelperWindow(WindowClass(hWnd), title)) return true;
        long area = (long)width * height;
        string line = string.Format("W\t{0}\t{1}\t{2}\t0\t1\t{3}",
            hWnd.ToInt64(), processId, processName, title) + "\t" + ProcessAppId(processId);
        KeyValuePair<long, string> current;
        if (!HiddenCandidates.TryGetValue(processId, out current) || area > current.Key)
        {
            HiddenCandidates[processId] = new KeyValuePair<long, string>(area, line);
        }
        return true;
    }

    private static string WindowText(IntPtr hWnd)
    {
        int length = GetWindowTextLength(hWnd);
        if (length < 1) return "";
        var builder = new StringBuilder(length + 2);
        GetWindowText(hWnd, builder, builder.Capacity);
        return builder.ToString().Replace('\t', ' ').Replace('\r', ' ').Replace('\n', ' ').Trim();
    }

    private static void WriteProcesses()
    {
        try
        {
            EnumWindows(CollectVisibleWindow, IntPtr.Zero);
        }
        catch (Exception) { }

        var builder = new StringBuilder(4096);
        Process[] processes;
        try
        {
            processes = Process.GetProcesses();
        }
        catch (Exception)
        {
            return;
        }
        foreach (Process process in processes)
        {
            try
            {
                builder.Append(process.ProcessName)
                    .Append(VisiblePids.Contains((uint)process.Id) ? "\t1" : "\t0")
                    .Append('\t').Append(ProcessAppId((uint)process.Id))
                    .Append('\n');
            }
            catch (Exception) { }
        }
        // Include the package identity behind Windows 10's generic ApplicationFrameHost.
        EnumWindows(delegate(IntPtr hwnd, IntPtr unused)
        {
            if (!IsWindowVisible(hwnd) || WindowClass(hwnd) != "ApplicationFrameWindow") return true;
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            string id = WindowAppId(hwnd, pid);
            if (id.Length > 0) builder.Append("applicationframehost\t1\t").Append(id).Append('\n');
            return true;
        }, IntPtr.Zero);
        WriteOutput(builder.ToString());
    }

    private static void WriteWindows()
    {
        CacheProcessNames();
        WindowLines.Clear();
        WindowPids.Clear();
        HiddenCandidates.Clear();
        try
        {
            EnumWindows(CollectWindowLine, IntPtr.Zero);
            EnumWindows(CollectHiddenWindow, IntPtr.Zero);
        }
        catch (Exception) { }
        var builder = new StringBuilder(4096);
        foreach (string line in WindowLines) builder.Append(line).Append('\n');
        foreach (KeyValuePair<long, string> hidden in HiddenCandidates.Values)
        {
            builder.Append(hidden.Value).Append('\n');
        }
        WriteOutput(builder.ToString());
    }

    // 托盘/后台常驻应用的主窗口通常是隐藏的，普通窗口枚举（只认 IsWindowVisible）看不到，
    // Dock 只能拿到空列表从而新开一个实例。这里把隐藏的顶层窗口也纳入候选，
    // 按“有标题 > 面积大”排序，显示并激活最优的那个。
    // 托盘图标消息窗口、IME、显示同步等隐藏辅助窗口一旦被 ShowWindow 会显示成
    // 一片白色且无法操作（微信的 TrayIcon/MessageWindow 就是典型），必须排除。
    private static bool IsHelperWindow(string className, string title)
    {
        string key = (className ?? "").ToLowerInvariant();
        string name = (title ?? "").ToLowerInvariant();
        if (key.Contains("trayicon") || key.Contains("messagewindow") || key.Contains("messagemonly")
            || key.Contains("systemmessage") || key.Contains("displayicc") || key.Contains("msctfime")
            || key == "ime" || key.Contains("default ime")) return true;
        if (name.Contains("messagewindow") || name.Contains("trayicon")) return true;
        return false;
    }

    private static void ParseTargets(string list)
    {
        RevealTargets.Clear();
        foreach (string raw in (list ?? "").Split(','))
        {
            string name = raw.Trim().ToLowerInvariant();
            if (name.EndsWith(".exe")) name = name.Substring(0, name.Length - 4);
            if (name.Length > 0 && !RevealTargets.Contains(name)) RevealTargets.Add(name);
        }
    }

    private static bool CollectRevealWindow(IntPtr hWnd, IntPtr lParam)
    {
        uint processId;
        GetWindowThreadProcessId(hWnd, out processId);
        if (processId == 0 || processId == ExcludePid) return true;
        string processName = ProcessNames.ContainsKey(processId) ? ProcessNames[processId].ToLowerInvariant() : "";
        if (processName.Length == 0 || !RevealTargets.Contains(processName)) return true;
        if (IsCloakedWindow(hWnd) || (!IsWindowVisible(hWnd) && IsLifecycleSurface(hWnd, processId))) return true;
        long exStyle = GetWindowLongPtr(hWnd, GWL_EXSTYLE).ToInt64();
        if ((exStyle & WS_EX_TOOLWINDOW) == WS_EX_TOOLWINDOW) return true;
        // 不可激活的浮层/录制条永远无法获得焦点，直接跳过。
        if ((exStyle & WS_EX_NOACTIVATE) == WS_EX_NOACTIVATE) return true;
        // GetParent 对顶层窗口返回 owner，有 owner 的通常是对话框/弹出层。
        if (GetParent(hWnd) != IntPtr.Zero) return true;
        RECT rect;
        if (!GetWindowRect(hWnd, out rect)) return true;
        // 托盘辅助窗口经常被摆在屏幕外 (-32000 左右)，不能拿来当主窗口。
        if (rect.Left <= -10000 || rect.Top <= -10000) return true;
        int width = rect.Right - rect.Left;
        int height = rect.Bottom - rect.Top;
        int titleLength = GetWindowTextLength(hWnd);
        // 消息循环窗口通常没有标题且极小。
        if (titleLength < 1 && width < 120 && height < 60) return true;
        if (width < 40 || height < 30) return true;
        string className = WindowClass(hWnd);
        string title = titleLength >= 1 ? WindowText(hWnd) : "";
        if (IsHelperWindow(className, title)) return true;
        // 不再优先“当前可见”：托盘的辅助窗口往往是可见的，真正的
        // 主窗口反而处于隐藏状态，优先可见会选错窗口。
        long score = (titleLength >= 1 ? 1073741824L : 0)
            + (long)Math.Min(width, 4000) * Math.Min(height, 4000);
        RevealHits.Add(new KeyValuePair<long, IntPtr>(score, hWnd));
        return true;
    }

    private static string WindowClass(IntPtr hWnd)
    {
        var builder = new StringBuilder(128);
        GetClassName(hWnd, builder, builder.Capacity);
        return builder.ToString();
    }

    private static string RevealProcesses(string list)
    {
        ParseTargets(list);
        RevealHits.Clear();

        IntPtr found = IntPtr.Zero;
        bool shown = false;
        if (RevealTargets.Count > 0)
        {
            CacheProcessNames();
            try { EnumWindows(CollectRevealWindow, IntPtr.Zero); } catch (Exception) { }
            long best = long.MinValue;
            foreach (KeyValuePair<long, IntPtr> hit in RevealHits)
            {
                if (hit.Key > best) { best = hit.Key; found = hit.Value; }
            }
            if (found != IntPtr.Zero) shown = FocusWindowHandle(found);
        }

        var builder = new StringBuilder(256);
        builder.Append("W\t").Append(found.ToInt64()).Append('\n');
        builder.Append("R\t").Append(shown ? "1" : "0").Append('\n');
        string image = FindProcessImage(RevealTargets);
        if (image.Length > 0) builder.Append("P\t").Append(image).Append('\n');
        return builder.ToString();
    }

    // Dock 再次点击同一应用时把它的所有窗口最小化（系统会播放最小化动画）。
    private static bool CollectMinimizeWindow(IntPtr hWnd, IntPtr lParam)
    {
        if (!IsWindowVisible(hWnd)) return true;
        if (IsIconic(hWnd)) return true;
        uint processId;
        GetWindowThreadProcessId(hWnd, out processId);
        if (processId == 0 || processId == ExcludePid) return true;
        string processName = ProcessNames.ContainsKey(processId) ? ProcessNames[processId].ToLowerInvariant() : "";
        if (processName.Length == 0 || !RevealTargets.Contains(processName)) return true;
        long exStyle = GetWindowLongPtr(hWnd, GWL_EXSTYLE).ToInt64();
        if ((exStyle & WS_EX_TOOLWINDOW) == WS_EX_TOOLWINDOW) return true;
        if (GetParent(hWnd) != IntPtr.Zero) return true;
        RECT rect;
        if (!GetWindowRect(hWnd, out rect)) return true;
        if (rect.Left <= -10000 || rect.Top <= -10000) return true;
        if (rect.Right - rect.Left < 40 || rect.Bottom - rect.Top < 30) return true;
        MinimizeHits.Add(hWnd);
        return true;
    }

    private static string MinimizeProcesses(string list)
    {
        ParseTargets(list);
        MinimizeHits.Clear();
        if (RevealTargets.Count > 0)
        {
            CacheProcessNames();
            try { EnumWindows(CollectMinimizeWindow, IntPtr.Zero); } catch (Exception) { }
        }
        // 先抓每个窗口的最小化前画面：最小化后 PrintWindow 往往只能拿到黑屏，
        // 把这一帧交给主进程缓存，悬停预览就始终有内容。
        var builder = new StringBuilder(4096);
        foreach (IntPtr hWnd in MinimizeHits)
        {
            bool blank = false;
            string data = CaptureThumbnail(hWnd, 360, out blank);
            builder.Append("T\t").Append(hWnd.ToInt64()).Append("\t0\t")
                .Append(blank ? "1" : "0").Append('\t')
                .Append(CleanField(WindowText(hWnd))).Append('\t')
                .Append(data).Append('\n');
        }
        int count = 0;
        foreach (IntPtr hWnd in MinimizeHits)
        {
            try
            {
                ShowWindow(hWnd, SW_MINIMIZE);
                count += 1;
            }
            catch (Exception) { }
        }
        builder.Append("M\t").Append(count).Append('\n');
        return builder.ToString();
    }

    // Dock 悬停预览：抓取该应用每个顶层窗口的画面，缩成小图交给渲染层显示。
    private static readonly List<IntPtr> ThumbHits = new List<IntPtr>();

    private static bool CollectThumbWindow(IntPtr hWnd, IntPtr lParam)
    {
        if (!IsWindowVisible(hWnd)) return true;
        uint processId;
        GetWindowThreadProcessId(hWnd, out processId);
        if (processId == 0 || processId == ExcludePid) return true;
        string processName = ProcessNames.ContainsKey(processId) ? ProcessNames[processId].ToLowerInvariant() : "";
        if (processName.Length == 0 || !RevealTargets.Contains(processName)) return true;
        long exStyle = GetWindowLongPtr(hWnd, GWL_EXSTYLE).ToInt64();
        if ((exStyle & WS_EX_TOOLWINDOW) == WS_EX_TOOLWINDOW) return true;
        if (GetParent(hWnd) != IntPtr.Zero) return true;
        if (GetWindowTextLength(hWnd) < 1) return true;
        RECT rect;
        if (!GetWindowRect(hWnd, out rect)) return true;
        // 最小化窗口会停在 -32000，但仍然要出现在预览里。
        if (!IsIconic(hWnd) && (rect.Left <= -10000 || rect.Top <= -10000
            || rect.Right - rect.Left < 40 || rect.Bottom - rect.Top < 30)) return true;
        string title = WindowText(hWnd);
        if (IsHelperWindow(WindowClass(hWnd), title)) return true;
        ThumbHits.Add(hWnd);
        return true;
    }

    private static string WindowThumbnails(string list)
    {
        ParseTargets(list);
        ThumbHits.Clear();
        if (RevealTargets.Count > 0)
        {
            CacheProcessNames();
            try { EnumWindows(CollectThumbWindow, IntPtr.Zero); } catch (Exception) { }
        }
        var builder = new StringBuilder(4096);
        foreach (IntPtr hWnd in ThumbHits)
        {
            bool blank = false;
            string data = CaptureThumbnail(hWnd, 360, out blank);
            builder.Append("T\t").Append(hWnd.ToInt64()).Append('\t')
                .Append(IsIconic(hWnd) ? "1" : "0").Append('\t')
                .Append(blank ? "1" : "0").Append('\t')
                .Append(CleanField(WindowText(hWnd))).Append('\t')
                .Append(data).Append('\n');
        }
        return builder.ToString();
    }

    private static ImageCodecInfo JpegCodec()
    {
        foreach (ImageCodecInfo codec in ImageCodecInfo.GetImageEncoders())
        {
            if (codec.FormatID == ImageFormat.Jpeg.Guid) return codec;
        }
        return null;
    }

    // 最小化的窗口 PrintWindow 通常只返回大片黑色（偶有标题栏残影），
    // 用亮度跨度和暗部占比判断“几乎无内容”，让前端保留上一帧有效画面。
    private static bool IsBlankBitmap(Bitmap bitmap)
    {
        int samples = 0;
        int dark = 0;
        int minimum = 255;
        int maximum = 0;
        int stepX = Math.Max(1, bitmap.Width / 16);
        int stepY = Math.Max(1, bitmap.Height / 16);
        for (int x = 0; x < bitmap.Width; x += stepX)
        {
            for (int y = 0; y < bitmap.Height; y += stepY)
            {
                Color pixel = bitmap.GetPixel(x, y);
                int luminance = (pixel.R * 299 + pixel.G * 587 + pixel.B * 114) / 1000;
                samples += 1;
                if (luminance < 18) dark += 1;
                if (luminance < minimum) minimum = luminance;
                if (luminance > maximum) maximum = luminance;
            }
        }
        if (samples == 0) return true;
        // 几乎均匀（全黑/全白/纯灰），或 92% 以上是黑色（最小化后只剩标题栏亮块）。
        if ((maximum - minimum) < 18) return true;
        return dark > samples * 0.92;
    }

    private static string CaptureThumbnail(IntPtr hWnd, int maxWidth, out bool blank)
    {
        blank = true;
        try
        {
            RECT rect;
            if (!GetWindowRect(hWnd, out rect)) return "";
            int width = rect.Right - rect.Left;
            int height = rect.Bottom - rect.Top;
            if (IsIconic(hWnd))
            {
                WINDOWPLACEMENT placement = new WINDOWPLACEMENT();
                placement.length = Marshal.SizeOf(typeof(WINDOWPLACEMENT));
                if (GetWindowPlacement(hWnd, ref placement))
                {
                    width = placement.rcNormalPosition.Right - placement.rcNormalPosition.Left;
                    height = placement.rcNormalPosition.Bottom - placement.rcNormalPosition.Top;
                }
            }
            if (width < 40 || height < 30) return "";
            using (Bitmap full = new Bitmap(width, height, PixelFormat.Format24bppRgb))
            {
                using (Graphics graphics = Graphics.FromImage(full))
                {
                    IntPtr hdc = graphics.GetHdc();
                    bool printed;
                    try { printed = PrintWindow(hWnd, hdc, 2); }
                    finally { graphics.ReleaseHdc(hdc); }
                    if (!printed) return "";
                }
                int targetWidth = Math.Min(maxWidth, width);
                int targetHeight = Math.Max(1, (int)Math.Round((double)height * targetWidth / width));
                using (Bitmap thumb = new Bitmap(targetWidth, targetHeight, PixelFormat.Format24bppRgb))
                {
                    using (Graphics graphics = Graphics.FromImage(thumb))
                    {
                        graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
                        graphics.DrawImage(full, 0, 0, targetWidth, targetHeight);
                    }
                    blank = IsBlankBitmap(thumb);
                    using (MemoryStream stream = new MemoryStream())
                    {
                        ImageCodecInfo codec = JpegCodec();
                        EncoderParameters parameters = new EncoderParameters(1);
                        parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 72L);
                        if (codec != null) thumb.Save(stream, codec, parameters);
                        else thumb.Save(stream, ImageFormat.Jpeg);
                        return Convert.ToBase64String(stream.ToArray());
                    }
                }
            }
        }
        catch (Exception)
        {
            return "";
        }
    }

    // 找到进程的可执行文件路径：窗口唤不起来时用它重新拉起，单实例应用会自行激活旧实例。
    private static string FindProcessImage(List<string> targets)
    {
        try
        {
            foreach (Process process in Process.GetProcesses())
            {
                try
                {
                    string name = process.ProcessName.ToLowerInvariant();
                    if (!targets.Contains(name)) continue;
                    ProcessModule module = process.MainModule;
                    string path = module != null ? module.FileName : "";
                    if (path != null && path.Length > 0 && File.Exists(path)) return path;
                }
                catch (Exception) { }
            }
        }
        catch (Exception) { }
        return "";
    }

    // 桌面和其他应用上的左键点击不经过 Lumen 的透明层，渲染层收不到 click，
    // 浮动面板（右键菜单、运行收纳）因此无法“点外面关闭”。
    // 这里常驻轮询全局左键状态，把每次按下的屏幕坐标输出给主进程判定。
    private static void ClickWatch(string parentPidValue)
    {
        uint parentPid = ParsePid(parentPidValue);
        using (StreamWriter writer = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)))
        {
            bool pressed = false;
            int ticks = 0;
            while (true)
            {
                bool down = (GetAsyncKeyState(0x01) & 0x8000) != 0; // VK_LBUTTON
                if (down && !pressed)
                {
                    POINT point;
                    if (GetCursorPos(out point))
                    {
                        writer.Write("C\t");
                        writer.Write(point.X);
                        writer.Write('\t');
                        writer.Write(point.Y);
                        writer.Write('\n');
                        writer.Flush();
                    }
                }
                pressed = down;
                ticks += 1;
                // 父进程被强杀时自动退出，避免遗留无主的监听进程。
                if (parentPid != 0 && ticks % 400 == 0)
                {
                    try
                    {
                        Process.GetProcessById((int)parentPid);
                    }
                    catch (Exception)
                    {
                        return;
                    }
                }
                System.Threading.Thread.Sleep(12);
            }
        }
    }

    // Windows 任务栏被 Lumen 隐藏时，UIA 里根本没有任务栏按钮/托盘图标，
    // 唤醒会失败并退回“二次启动”，QQ 就会弹登录窗。交互前临时显示任务栏，
    // 完成点击后再隐藏，避免依赖任何会启动新实例的回退路径。
    private static void PrepareTrayAccess(out bool taskbarWasHidden)
    {
        taskbarWasHidden = false;
        try
        {
            IntPtr tray = FindWindow("Shell_TrayWnd", null);
            if (tray == IntPtr.Zero) return;
            if (!IsWindowVisible(tray))
            {
                taskbarWasHidden = true;
                ShowWindow(tray, SW_SHOW);
            }
            // 主进程可能已经提前 ShowWindow 了，但 Explorer 的 UIA 按钮树还没重建；
            // 之前看到“可见”就立刻枚举，拿到 0 个托盘按钮，traytarget 必然失败。
            System.Threading.Thread.Sleep(650);
        }
        catch (Exception) { }
    }

    private static void FinishTrayAccess(bool taskbarWasHidden)
    {
        if (!taskbarWasHidden) return;
        try
        {
            System.Threading.Thread.Sleep(250);
            IntPtr tray = FindWindow("Shell_TrayWnd", null);
            if (tray != IntPtr.Zero) ShowWindow(tray, SW_HIDE);
        }
        catch (Exception) { }
    }

    // 模拟点击 Windows 任务栏/托盘里的应用按钮：这是 QQ/微信这类常驻程序
    // 自己的唤醒路径，不会出现“窗口能拖动但聊天区假死”的问题。
    private static bool TaskClick(string list)
    {
        bool taskbarWasHidden = false;
        PrepareTrayAccess(out taskbarWasHidden);
        try
        {
            var containers = GetTrayContainers();
            PropertyCondition buttonCondition = new PropertyCondition(
                AutomationElement.ControlTypeProperty, ControlType.Button);
            foreach (string raw in (list ?? "").Split(','))
            {
                string target = raw.Trim();
                if (target.Length == 0) continue;
                AutomationElement fallback = null;
                foreach (AutomationElement container in containers)
                {
                    AutomationElementCollection buttons = container.FindAll(TreeScope.Descendants, buttonCondition);
                    foreach (AutomationElement button in buttons)
                    {
                        string name = (button.Current.Name ?? "").Replace("\r", " ").Replace("\n", " ").Trim();
                        if (name.Length == 0) continue;
                        if (name.StartsWith("显示隐藏", StringComparison.Ordinal)) continue;
                        if (name.StartsWith("显示桌面", StringComparison.Ordinal)) continue;
                        // 精确匹配应用名，避免 "QQ" 误点 "QQ音乐"/"QQ浏览器"。
                        bool matches = name.Equals(target, StringComparison.OrdinalIgnoreCase)
                            || name.StartsWith(target + " - ", StringComparison.OrdinalIgnoreCase)
                            || name.StartsWith(target + ":", StringComparison.OrdinalIgnoreCase)
                            || name.StartsWith(target + " ", StringComparison.OrdinalIgnoreCase);
                        if (!matches) continue;
                        // 任务栏应用按钮优先（名字形如 "QQ - 1 个运行窗口"）。
                        if (name.Contains("运行窗口"))
                        {
                            ClickAutomationButton(button);
                            return true;
                        }
                        if (fallback == null) fallback = button;
                    }
                }
                if (fallback != null)
                {
                    ClickAutomationButton(fallback);
                    return true;
                }
            }
        }
        catch (Exception) { }
        finally
        {
            FinishTrayAccess(taskbarWasHidden);
        }
        return false;
    }

    // 任务管理器等以高完整性运行的窗口会拒绝 WM_CLOSE / ShowWindow（UIPI）。
    // 唯一可靠的路径是让 Explorer 自己的任务栏按钮执行“最小化/还原”：
    // 用真实鼠标点击任务栏按钮，而不是 InvokePattern。任务栏隐藏时先临时显示。
    private static bool TaskPhysicalClick(string names, string hwndValue, bool wantMinimize)
    {
        long value;
        if (!long.TryParse((hwndValue ?? "").Trim(), out value) || value == 0) return false;
        IntPtr target = new IntPtr(value);
        if(wantMinimize ? (IsIconic(target) || !IsWindowVisible(target)) : (IsWindow(target) && IsWindowVisible(target) && !IsIconic(target) && !IsCloakedWindow(target))) return true;

        List<string> targets = new List<string>();
        foreach (string raw in (names ?? "").Split(','))
        {
            string name = raw.Trim();
            if (name.Length > 0) targets.Add(name);
        }
        string title = WindowText(target).Trim();
        if (title.Length > 0 && !targets.Contains(title)) targets.Add(title);

        bool taskbarWasHidden = false;
        PrepareTrayAccess(out taskbarWasHidden);
        try
        {
            List<AutomationElement> containers = GetTrayContainers();
            PropertyCondition buttonCondition = new PropertyCondition(
                AutomationElement.ControlTypeProperty, ControlType.Button);
            AutomationElement matched = null;
            foreach (AutomationElement container in containers)
            {
                AutomationElementCollection buttons = container.FindAll(TreeScope.Descendants, buttonCondition);
                foreach (AutomationElement button in buttons)
                {
                    string name = (button.Current.Name ?? "").Replace("\r", " ").Replace("\n", " ").Trim();
                    if (name.Length == 0) continue;
                    bool isMatch = false;
                    foreach (string targetName in targets)
                    {
                        if (name.Equals(targetName, StringComparison.OrdinalIgnoreCase)
                            || name.StartsWith(targetName + " - ", StringComparison.OrdinalIgnoreCase)
                            || name.StartsWith(targetName + " ", StringComparison.OrdinalIgnoreCase)
                            || name.StartsWith(targetName + ":", StringComparison.OrdinalIgnoreCase)
                            || (name.Contains("运行窗口") && name.IndexOf(targetName, StringComparison.OrdinalIgnoreCase) >= 0))
                        {
                            isMatch = true;
                            break;
                        }
                    }
                    if (!isMatch) continue;
                    matched = button;
                    break;
                }
                if (matched != null) break;
            }
            if (matched == null) return false;

            for (int i = 0; i < 3; i++)
            {
                if (wantMinimize ? (IsIconic(target) || !IsWindowVisible(target)) : (IsWindow(target) && IsWindowVisible(target) && !IsIconic(target) && !IsCloakedWindow(target))) return true;
                PhysicalClickButton(matched);
                System.Threading.Thread.Sleep(320);
            }
            return wantMinimize ? (IsIconic(target) || !IsWindowVisible(target)) : (IsWindow(target) && IsWindowVisible(target) && !IsIconic(target) && !IsCloakedWindow(target));
        }
        catch (Exception)
        {
            return wantMinimize ? (IsIconic(target) || !IsWindowVisible(target)) : (IsWindow(target) && IsWindowVisible(target) && !IsIconic(target) && !IsCloakedWindow(target));
        }
        finally
        {
            FinishTrayAccess(taskbarWasHidden);
        }
    }

    private static void PhysicalClickButton(AutomationElement button)
    {
        try
        {
            System.Windows.Rect rect = button.Current.BoundingRectangle;
            if (rect.IsEmpty || rect.Width <= 0 || rect.Height <= 0) return;
            POINT original;
            bool hasOriginal = GetCursorPos(out original);
            SetCursorPos((int)(rect.X + rect.Width / 2.0), (int)(rect.Y + rect.Height / 2.0));
            System.Threading.Thread.Sleep(60);
            mouse_event(0x0002, 0, 0, 0, 0);
            System.Threading.Thread.Sleep(50);
            mouse_event(0x0004, 0, 0, 0, 0);
            System.Threading.Thread.Sleep(160);
            if (hasOriginal) SetCursorPos(original.X, original.Y);
        }
        catch (Exception) { }
    }

    private static void ClickAutomationButton(AutomationElement button)
    {
        try
        {
            object pattern = button.GetCurrentPattern(InvokePattern.Pattern);
            ((InvokePattern)pattern).Invoke();
            return;
        }
        catch (Exception) { }
        try
        {
            System.Windows.Rect rect = button.Current.BoundingRectangle;
            if (rect.IsEmpty) return;
            POINT original;
            bool hasOriginal = GetCursorPos(out original);
            SetCursorPos((int)(rect.X + rect.Width / 2.0), (int)(rect.Y + rect.Height / 2.0));
            System.Threading.Thread.Sleep(60);
            mouse_event(0x0002, 0, 0, 0, 0);
            System.Threading.Thread.Sleep(50);
            mouse_event(0x0004, 0, 0, 0, 0);
            System.Threading.Thread.Sleep(140);
            if (hasOriginal) SetCursorPos(original.X, original.Y);
        }
        catch (Exception) { }
    }

    // QQ 多账号时任务栏组按钮只会激活“另一个”账号；而每个 QQ 实例都有自己的托盘图标。
    // 按目标进程依次点击同名托盘图标，直到这个进程的真实主窗口被 QQ 自己带出来：
    // 走应用自身的恢复逻辑，不会出现外部 ShowWindow 导致的白屏/假死。
    private static List<AutomationElement> GetTrayContainers()
    {
        var containers = new List<AutomationElement>();
        foreach (string cls in new[] { "Shell_TrayWnd", "NotifyIconOverflowWindow", "TopLevelWindowForOverflowX", "TopLevelWindowForOverflowXamlIsland", "Shell_SecondaryTrayWnd" })
        {
            try
            {
                IntPtr hWnd = FindWindow(cls, null);
                if (hWnd == IntPtr.Zero) continue;
                AutomationElement element = AutomationElement.FromHandle(hWnd);
                if (element != null) containers.Add(element);
                // Windows 11 的任务栏/托盘图标实际在 XAML 岛里，Shell_TrayWnd
                // 自身的 UIA 树看不到任何按钮；必须从 DesktopWindowContentBridge
                // 进入，否则 QQ/微信的托盘唤醒在 Win11 上永远返回 unavailable。
                IntPtr bridge = FindWindowEx(hWnd, IntPtr.Zero, "Windows.UI.Composition.DesktopWindowContentBridge", null);
                if (bridge != IntPtr.Zero)
                {
                    AutomationElement bridgeElement = AutomationElement.FromHandle(bridge);
                    if (bridgeElement != null) containers.Add(bridgeElement);
                }
            }
            catch (Exception) { }
        }
        return containers;
    }

    // QQ/微信等应用收到消息时会让任务栏按钮进入“已请求注意”状态。
    // 这比 Windows 通知库更可靠：这些聊天应用经常不把消息写入 Action Center。
    private static string ReadTaskbarAttention()
    {
        var output = new StringBuilder();
        try
        {
            AutomationElement root = AutomationElement.RootElement;
            if (root == null) return "";
            IntPtr trayHandle = FindWindow("Shell_TrayWnd", null);
            if (trayHandle == IntPtr.Zero) return "";
            AutomationElement tray = AutomationElement.FromHandle(trayHandle);
            if (tray == null) return "";
            PropertyCondition buttonCondition = new PropertyCondition(
                AutomationElement.ControlTypeProperty, ControlType.Button);
            AutomationElementCollection buttons = tray.FindAll(TreeScope.Descendants, buttonCondition);
            foreach (AutomationElement button in buttons)
            {
                try
                {
                    string className = button.Current.ClassName ?? "";
                    if (className.IndexOf("TaskListButton", StringComparison.OrdinalIgnoreCase) < 0) continue;
                    string name = (button.Current.Name ?? "").Replace("\r", " ").Replace("\n", " ").Trim();
                    string status = (button.Current.ItemStatus ?? "").Replace("\r", " ").Replace("\n", " ").Trim();
                    string help = (button.Current.HelpText ?? "").Replace("\r", " ").Replace("\n", " ").Trim();
                    string attention = status + " " + help;
                    if (attention.IndexOf("注意", StringComparison.OrdinalIgnoreCase) < 0
                        && attention.IndexOf("attention", StringComparison.OrdinalIgnoreCase) < 0) continue;
                    output.Append("A\t").Append(CleanField(name)).Append('\t')
                        .Append(CleanField(status)).Append('\t').Append(CleanField(help)).Append('\n');
                }
                catch (Exception) { }
            }
        }
        catch (Exception) { }
        return output.ToString();
    }

    private static bool TrayNameMatches(string rawName, string targetName)
    {
        if (rawName.Equals(targetName, StringComparison.OrdinalIgnoreCase)) return true;
        if (rawName.StartsWith(targetName + " ", StringComparison.OrdinalIgnoreCase)
            || rawName.StartsWith(targetName + ":", StringComparison.OrdinalIgnoreCase)
            || rawName.StartsWith(targetName + "：", StringComparison.OrdinalIgnoreCase)
            || rawName.StartsWith(targetName + " - ", StringComparison.OrdinalIgnoreCase)) return true;
        // 百度网盘等托盘提示会把状态拼在名字里，如“百度网盘：上传 0B/s”。
        return targetName.Length >= 4 && rawName.IndexOf(targetName, StringComparison.OrdinalIgnoreCase) >= 0;
    }

    private static List<AutomationElement> CollectTrayIcons(List<AutomationElement> containers, string targetName)
    {
        var icons = new List<AutomationElement>();
        var named = new List<AutomationElement>();
        var seen = new HashSet<string>();
        PropertyCondition buttonCondition = new PropertyCondition(
            AutomationElement.ControlTypeProperty, ControlType.Button);
        foreach (AutomationElement container in containers)
        {
            try
            {
                AutomationElementCollection buttons = container.FindAll(TreeScope.Descendants, buttonCondition);
                foreach (AutomationElement button in buttons)
                {
                    string className = button.Current.ClassName ?? "";
                    if (!className.Contains("SystemTray") && !className.Contains("NotifyItem")) continue;
                    string rawName = (button.Current.Name ?? "").Replace("\r", " ").Replace("\n", " ").Trim();
                    if (rawName.Length == 0)
                    {
                        continue;
                    }
                    if (!TrayNameMatches(rawName, targetName)) continue;
                    // Win11 可能同时从 Shell_TrayWnd 和 XAML 桥接树暴露同一个图标，
                    // 不去重会被误判成“多个同名图标”并直接放弃激活。
                    string identity = String.Join(".", Array.ConvertAll(button.GetRuntimeId(), value => value.ToString()));
                    if (seen.Add(identity)) named.Add(button);
                }
            }
            catch (Exception) { }
        }
        icons.AddRange(named);
        return icons;
    }

    // 托盘图标在“隐藏图标”溢出区时，UIA 里默认没有按钮；先点任务栏的
    // “显示隐藏的图标”，等溢出面板展开后再找一次同名图标。
    private static bool OpenTrayOverflow(List<AutomationElement> containers)
    {
        // Win11's overflow chevron accepts a physical click but its InvokePattern
        // is a no-op on several builds. Never toggle an already-visible flyout.
        if (OverflowVisible()) return true;
        PropertyCondition buttonCondition = new PropertyCondition(
            AutomationElement.ControlTypeProperty, ControlType.Button);
        foreach (AutomationElement container in containers)
        {
            try
            {
                AutomationElementCollection buttons = container.FindAll(TreeScope.Descendants, buttonCondition);
                foreach (AutomationElement button in buttons)
                {
                    string name = (button.Current.Name ?? "").Trim();
                    if (name.StartsWith("显示隐藏", StringComparison.OrdinalIgnoreCase)
                        || name.StartsWith("Show hidden", StringComparison.OrdinalIgnoreCase)
                        || name.Contains("隐藏的图标")
                        || name.Contains("hidden icons"))
                    {
                        PhysicalClickButton(button);
                        for (int i = 0; i < 12; i++)
                        {
                            Thread.Sleep(100);
                            if (OverflowVisible()) return true;
                        }
                        return false;
                    }
                }
            }
            catch (Exception) { }
        }
        return false;
    }

    private static bool TrayClick(string pidValue, string name, string hwndValue, bool single)
    {
        uint targetPid = ParsePid(pidValue);
        string targetName = (name ?? "").Trim();
        IntPtr targetWindow = new IntPtr(ParseLong(hwndValue));
        if (targetWindow != IntPtr.Zero)
        {
            uint windowPid;
            GetWindowThreadProcessId(targetWindow, out windowPid);
            if (windowPid != targetPid) targetWindow = IntPtr.Zero;
        }
        if (targetPid == 0 || targetName.Length == 0) return false;
        if (targetName.StartsWith("QQ", StringComparison.OrdinalIgnoreCase)) return false;
        bool taskbarWasHidden = false;
        PrepareTrayAccess(out taskbarWasHidden);
        try
        {
            if (TargetWindowReady(targetWindow, targetPid, targetWindow == IntPtr.Zero)) return true;
            List<AutomationElement> containers = GetTrayContainers();
            List<AutomationElement> icons = CollectTrayIcons(containers, targetName);
            if (icons.Count == 0 && OpenTrayOverflow(containers))
            {
                System.Threading.Thread.Sleep(650);
                containers = GetTrayContainers();
                icons = CollectTrayIcons(containers, targetName);
            }
            if (icons.Count == 0) return false;
            if (TargetWindowReady(targetWindow, targetPid, targetWindow == IntPtr.Zero)) return true;
            for (int i = 0; i < icons.Count; i++)
            {
                AutomationElement icon = icons[i];
                if (TargetWindowReady(targetWindow, targetPid, targetWindow == IntPtr.Zero)) return true;
                ClickAutomationButton(icon);
                int waited = 0;
                while (waited < 1200)
                {
                    System.Threading.Thread.Sleep(100);
                    waited += 100;
                    if (TargetWindowReady(targetWindow, targetPid, true)) return true;
                }
                // 通知卡片只允许点一个托盘图标，避免多开 QQ 时把所有账号都弹出来。
                if (single) return false;
            }
            return TargetWindowReady(targetWindow, targetPid, true);
        }
        catch (Exception)
        {
            return TargetWindowReady(targetWindow, targetPid, true);
        }
        finally
        {
            FinishTrayAccess(taskbarWasHidden);
        }
    }

    // 只按托盘图标名称唤醒（不需要 pid）：微信隐藏后窗口列表里可能拿不到 pid，
    // 这时仍能点同名托盘图标让应用自己把窗口带出来。
    private static bool TrayWakeByName(string name)
    {
        string target = (name ?? "").Trim();
        if (target.Length == 0 || target.StartsWith("QQ", StringComparison.OrdinalIgnoreCase)) return false;
        bool verify = target.IndexOf("微信", StringComparison.Ordinal) >= 0
            || target.IndexOf("wechat", StringComparison.OrdinalIgnoreCase) >= 0
            || target.IndexOf("weixin", StringComparison.OrdinalIgnoreCase) >= 0;
        bool taskbarWasHidden = false;
        PrepareTrayAccess(out taskbarWasHidden);
        try
        {
            List<AutomationElement> containers = GetTrayContainers();
            List<AutomationElement> icons = CollectTrayIcons(containers, target);
            if (icons.Count == 0 && OpenTrayOverflow(containers))
            {
                System.Threading.Thread.Sleep(650);
                containers = GetTrayContainers();
                icons = CollectTrayIcons(containers, target);
            }
            if (icons.Count == 0) return false;
            for (int attempt = 0; attempt < 2; attempt++)
            {
                // 微信对 UIA Invoke 不一定响应，物理点击更可靠。
                PhysicalClickButton(icons[0]);
                System.Threading.Thread.Sleep(750);
                if (!verify || AnyVisibleWindowForName(target)) return true;
            }
            return !verify || AnyVisibleWindowForName(target);
        }
        catch (Exception) { return false; }
        finally { FinishTrayAccess(taskbarWasHidden); }
    }

    // Explorer omits its UIA icon tree while the taskbar is hidden. Stage only
    // that shell surface transparently, without resizing windows or showing it.
    // We never ShowWindow on the hidden chat window itself.
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    private static extern bool SetProp(IntPtr hWnd, string name, IntPtr value);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    private static extern IntPtr RemoveProp(IntPtr hWnd, string name);

    private sealed class QuietTraySurface : IDisposable
    {
        private const long Layered = 0x80000L;
        private IntPtr tray;
        private bool hidden, addedLayered, changed;
        private string quietFlag;
        private uint color, flags;
        private byte alpha;
        public bool Ready;
        public QuietTraySurface() : this(FindWindow("Shell_TrayWnd", null), true) { }
        public QuietTraySurface(IntPtr shell, bool lease)
        {
            tray = shell;
            if (tray == IntPtr.Zero) return;
            hidden = !IsWindowVisible(tray);
            if (!hidden) { Ready = true; return; }
            if(lease) {
                quietFlag=System.IO.Path.Combine(System.IO.Path.GetTempPath(), "lumen-taskbar-quiet.flag");
                try { System.IO.File.WriteAllText(quietFlag, "1"); } catch (Exception) { return; }
            }
            long style = GetWindowLongPtr(tray, GWL_EXSTYLE).ToInt64();
            addedLayered = (style & Layered) == 0;
            if (!addedLayered && !GetLayeredWindowAttributes(tray, out color, out alpha, out flags)) return;
            // An out-of-job taskbar watcher can undo only our mutation if this
            // helper is killed together with Electron before its finally executes.
            bool saved=SetProp(tray, "LumenQuietStyle", new IntPtr(style+1))
                && SetProp(tray, "LumenQuietAlpha", new IntPtr((long)alpha+1))
                && SetProp(tray, "LumenQuietColor", new IntPtr((long)color+1))
                && SetProp(tray, "LumenQuietFlags", new IntPtr((long)flags+1));
            if (!saved || !SetProp(tray, "LumenQuietOwner", new IntPtr(Process.GetCurrentProcess().Id))) {
                foreach(string key in new[]{"LumenQuietOwner","LumenQuietStyle","LumenQuietAlpha","LumenQuietColor","LumenQuietFlags"}) RemoveProp(tray,key);
                ClearQuietFlag(); return;
            }
            if (addedLayered) SetWindowLongPtr(tray, GWL_EXSTYLE, new IntPtr(style | Layered));
            changed = true;
            // 不能把透明度设成 0：Layered 窗口 alpha=0 的区域不参与命中测试，
            // 托盘图标的右键菜单探测与物理点击会直接穿透，QQ/微信唤醒永远失败。
            // 1/255 在视觉上仍然不可见，但能让 Explorer 的托盘接收鼠标。
            if (!SetLayeredWindowAttributes(tray, 0, 1, 2)) { Dispose(); return; }
            ShowWindow(tray, 8); // SW_SHOWNA: rebuild UIA without stealing foreground.
            Thread.Sleep(200);
            Ready = true;
        }
        public void Dispose()
        {
            Ready = false;
            if (!changed) { ClearQuietFlag(); return; }
            if (hidden) ShowWindow(tray, SW_HIDE);
            if (addedLayered) {
                long current = GetWindowLongPtr(tray, GWL_EXSTYLE).ToInt64();
                SetWindowLongPtr(tray, GWL_EXSTYLE, new IntPtr(current & ~Layered));
            } else SetLayeredWindowAttributes(tray, color, alpha, flags);
            // Explorer can rebuild/show its surface when the layered style changes.
            if (hidden) ShowWindow(tray, SW_HIDE);
            // Explorer can schedule shell recreation after a style update.
            if (hidden) { Thread.Sleep(100); ShowWindow(tray, SW_HIDE); }
            changed = false;
            foreach (string key in new [] {"LumenQuietOwner","LumenQuietStyle","LumenQuietAlpha","LumenQuietColor","LumenQuietFlags"}) RemoveProp(tray,key);
            ClearQuietFlag();
        }
        private void ClearQuietFlag() {
            if (quietFlag==null) return;
            try { System.IO.File.Delete(quietFlag); } catch (Exception) { }
            quietFlag=null;
        }
    }

    private static bool IsWeChatProcess(uint pid)
    {
        string name = ProcessNameOf(pid);
        return name.Equals("Weixin", StringComparison.OrdinalIgnoreCase) || name.Equals("WeChat", StringComparison.OrdinalIgnoreCase);
    }

    private static bool WeChatForeground(uint requestedPid)
    {
        IntPtr hwnd = GetForegroundWindow();
        uint pid; GetWindowThreadProcessId(hwnd, out pid);
        if (!IsWeChatProcess(pid) || (requestedPid != 0 && pid != requestedPid) || !IsWindowVisible(hwnd) || IsIconic(hwnd)) return false;
        RECT rect;
        return GetWindowRect(hwnd, out rect) && rect.Right - rect.Left >= 360 && rect.Bottom - rect.Top >= 260;
    }

    // 微信主窗可能被恢复到别的微信进程，单纯比对 requestedPid 会漏判。
    // 只要出现了可见的微信大窗口，就说明托盘点击已经成功。
    private static IntPtr weChatVisibleWindow = IntPtr.Zero;
    private static long weChatVisibleArea = 0;
    private static bool CollectVisibleWeChatWindow(IntPtr hwnd, IntPtr unused)
    {
        if (!IsWindowVisible(hwnd) || IsIconic(hwnd) || IsCloakedWindow(hwnd)) return true;
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        if (pid == 0 || !IsWeChatProcess(pid)) return true;
        RECT rect;
        if (!GetWindowRect(hwnd, out rect)) return true;
        int width = rect.Right - rect.Left, height = rect.Bottom - rect.Top;
        if (width < 360 || height < 260) return true;
        long area = (long)width * height;
        if (area > weChatVisibleArea) {
            weChatVisibleArea = area;
            weChatVisibleWindow = hwnd;
        }
        return true;
    }

    private static IntPtr FindVisibleWeChatMainWindow()
    {
        weChatVisibleWindow = IntPtr.Zero;
        weChatVisibleArea = 0;
        try { EnumWindows(CollectVisibleWeChatWindow, IntPtr.Zero); } catch (Exception) { }
        return weChatVisibleWindow;
    }

    private static bool ActivateExistingWeChat(string pidValue)
    {
        uint requestedPid = ParsePid(pidValue);
        if (requestedPid != 0 && !IsWeChatProcess(requestedPid)) return false;
        if (requestedPid != 0 && FocusProcessPid(requestedPid.ToString())) return true;
        if (requestedPid == 0) {
            foreach (Process process in Process.GetProcesses()) {
                try { if (IsWeChatProcess((uint)process.Id) && FocusProcessPid(process.Id.ToString())) return true; }
                catch (Exception) { }
                finally { process.Dispose(); }
            }
        }
        return ActivateWeChatTray(requestedPid);
    }

    // Run UIA on a background STA. A stuck Explorer provider must not prevent
    // the owning thread from restoring the shell's original style and visibility.
    private static bool RunBoundedTrayAction(Func<bool> action, int timeout)
    {
        bool result = false;
        var worker = new Thread(delegate() { try { result = action(); } catch (Exception) { } });
        worker.IsBackground = true;
        worker.SetApartmentState(ApartmentState.STA);
        worker.Start();
        return worker.Join(timeout) && result;
    }

    private static bool ActivateWeChatTray(uint requestedPid)
    {
        using (var surface = new QuietTraySurface()) {
            if (!surface.Ready) return false;
            var overflow = new List<QuietTraySurface>();
            try {
                // Existing overflow hosts can expose their icon tree while fully
                // transparent. Never press the chevron and flash a new popup.
                foreach(string cls in new[]{"NotifyIconOverflowWindow","TopLevelWindowForOverflowX","TopLevelWindowForOverflowXamlIsland"}) {
                    IntPtr window=FindWindow(cls,null);
                    if(window!=IntPtr.Zero) overflow.Add(new QuietTraySurface(window,false));
                }
                return RunBoundedTrayAction(delegate() {
                var icons = new List<AutomationElement>();
                for (int attempt = 0; attempt < 4 && icons.Count == 0; attempt++) {
                    icons = CollectTrayIcons(GetTrayContainers(), "微信");
                    if (icons.Count == 0) icons = CollectTrayIcons(GetTrayContainers(), "WeChat");
                    if (icons.Count == 0) icons = CollectTrayIcons(GetTrayContainers(), "Weixin");
                    if (icons.Count == 0) Thread.Sleep(150);
                }
                if (icons.Count == 0) return false;
                // 同一图标可能同时挂在多个 UIA 容器下；优先点可见且有矩形的那一个。
                var clickable = icons.FindAll(item => {
                    try { return !item.Current.IsOffscreen && item.Current.BoundingRectangle.Width > 0; }
                    catch (Exception) { return false; }
                });
                if (clickable.Count == 0) clickable = icons;
                AutomationElement icon = clickable[0];
                try {
                    ((InvokePattern)icon.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
                } catch (Exception) {
                    PhysicalClickButton(icon);
                }
                for (int i = 0; i < 10; i++) {
                    Thread.Sleep(100);
                    if (WeChatForeground(requestedPid) || FindVisibleWeChatMainWindow() != IntPtr.Zero) return true;
                }
                return false;
                }, 6500);
            } finally {
                for(int i=overflow.Count-1;i>=0;i--) overflow[i].Dispose();
            }
        }
    }

    private static string QqTrayUin(string text)
    {
        // QQ uses either "QQ: UIN" or "QQ: nickname(UIN)". Nicknames can
        // themselves be numeric; only the explicit parentheses identify that form.
        string firstLine = (text ?? "").Split(new char[] {'\r', '\n'})[0];
        Match match = Regex.Match(firstLine, @"^\s*QQ\s*[:：]\s*[^\r\n]*[（(]([1-9][0-9]{4,11})[)）]\s*$", RegexOptions.IgnoreCase);
        if (match.Success) return match.Groups[1].Value;
        match = Regex.Match(firstLine, @"^\s*QQ\s*[:：]\s*([1-9][0-9]{4,11})(?=$|\s)", RegexOptions.IgnoreCase);
        return match.Success ? match.Groups[1].Value : "";
    }
    // ---- QQ tray fallback -------------------------------------------------
    // Some QQ builds expose empty UIA names inside the Win11 XAML overflow
    // island. The icons are still real tray buttons, so recover the account by
    // right-clicking the icon (which opens a QQ-owned context menu), mapping
    // that PID to a logged-in UIN through QQ's per-account LevelDB LOCK files,
    // then reusing the same icon for activation.
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmStartSession(out uint session, int flags, string key);
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmRegisterResources(uint session, uint fileCount, string[] files, uint appCount, IntPtr apps, uint serviceCount, IntPtr services);
    [DllImport("rstrtmgr.dll")]
    private static extern int RmGetList(uint session, out uint needed, ref uint count, IntPtr apps, out uint reason);
    [DllImport("rstrtmgr.dll")]
    private static extern int RmEndSession(uint session);
    [StructLayout(LayoutKind.Sequential)]
    private struct RM_UNIQUE_PROCESS
    {
        public int ProcessId;
        public long ProcessStartTime;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct RM_PROCESS_INFO
    {
        public RM_UNIQUE_PROCESS Process;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string AppName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string ServiceName;
        public int ApplicationType;
        public uint AppStatus;
        public uint Restartable;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct PROCESSENTRY32
    {
        public uint Size;
        public uint Usage;
        public uint ProcessId;
        public IntPtr DefaultHeapId;
        public uint ModuleId;
        public uint Threads;
        public uint ParentProcessId;
        public int PriorityClass;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string ExeName;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern bool Process32First(IntPtr snapshot, ref PROCESSENTRY32 entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern bool Process32Next(IntPtr snapshot, ref PROCESSENTRY32 entry);

    private static bool IsQqProcessName(string name)
    {
        return name.Equals("QQ", StringComparison.OrdinalIgnoreCase)
            || name.Equals("QQNT", StringComparison.OrdinalIgnoreCase);
    }

    private static Dictionary<uint, uint> ProcessParentMap()
    {
        var parents = new Dictionary<uint, uint>();
        IntPtr snapshot = CreateToolhelp32Snapshot(0x2, 0);
        if (snapshot == IntPtr.Zero || snapshot == new IntPtr(-1)) return parents;
        try
        {
            var entry = new PROCESSENTRY32();
            entry.Size = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
            bool ok = Process32First(snapshot, ref entry);
            while (ok)
            {
                if (entry.ProcessId != 0) parents[entry.ProcessId] = entry.ParentProcessId;
                ok = Process32Next(snapshot, ref entry);
            }
        }
        catch (Exception) { }
        finally { CloseHandle(snapshot); }
        return parents;
    }

    private static uint QqMainPid(uint pid, Dictionary<uint, uint> parents)
    {
        uint current = pid;
        for (int i = 0; i < 8; i++)
        {
            uint parent;
            if (!parents.TryGetValue(current, out parent) || parent == 0 || parent == current) break;
            if (!IsQqProcessName(ProcessNameOf(parent))) break;
            current = parent;
        }
        return current;
    }

    private static List<uint> RestartManagerPids(string file)
    {
        var pids = new List<uint>();
        uint session = 0;
        if (RmStartSession(out session, 0, Guid.NewGuid().ToString()) != 0) return pids;
        try
        {
            string[] files = new string[] { file };
            if (RmRegisterResources(session, 1, files, 0, IntPtr.Zero, 0, IntPtr.Zero) != 0) return pids;
            uint needed = 0, count = 0, reason = 0;
            int rc = 234;
            for (int attempt = 0; attempt < 4 && rc != 0; attempt++)
            {
                rc = RmGetList(session, out needed, ref count, IntPtr.Zero, out reason);
                if (rc == 0) break;
                if (rc != 234 || needed == 0 || needed > 64) break;
                count = needed;
                IntPtr buffer = Marshal.AllocHGlobal((int)(needed * (uint)Marshal.SizeOf(typeof(RM_PROCESS_INFO))));
                try
                {
                    rc = RmGetList(session, out needed, ref count, buffer, out reason);
                    if (rc == 0)
                    {
                        for (int i = 0; i < count; i++)
                        {
                            var info = (RM_PROCESS_INFO)Marshal.PtrToStructure(
                                IntPtr.Add(buffer, i * Marshal.SizeOf(typeof(RM_PROCESS_INFO))), typeof(RM_PROCESS_INFO));
                            uint pid = (uint)info.Process.ProcessId;
                            if (pid != 0 && !pids.Contains(pid)) pids.Add(pid);
                        }
                    }
                }
                finally { Marshal.FreeHGlobal(buffer); }
            }
        }
        catch (Exception) { }
        finally { RmEndSession(session); }
        return pids;
    }

    // Account partitions are named qqnt_<uin>; the held LevelDB LOCK lets the
    // Restart Manager report the process that currently owns that account.
    private static Dictionary<uint, string> QqPidsByUin()
    {
        var byPid = new Dictionary<uint, string>();
        try
        {
            string partitions = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "QQ", "Partitions");
            if (!Directory.Exists(partitions)) return byPid;
            foreach (string dir in Directory.GetDirectories(partitions, "qqnt_*"))
            {
                string uin = Path.GetFileName(dir).Substring(5);
                if (!Regex.IsMatch(uin, @"^[1-9][0-9]{4,11}$")) continue;
                string lockFile = Path.Combine(dir, "Local Storage", "leveldb", "LOCK");
                if (!File.Exists(lockFile)) continue;
                foreach (uint pid in RestartManagerPids(lockFile))
                    if (IsQqProcessName(ProcessNameOf(pid))) byPid[pid] = uin;
            }
        }
        catch (Exception) { }
        return byPid;
    }

    private static Dictionary<uint, string> QqUinByMainPid(Dictionary<uint, uint> parents)
    {
        var byPid = QqPidsByUin();
        var byMain = new Dictionary<uint, string>();
        foreach (var pair in byPid)
        {
            uint main = QqMainPid(pair.Key, parents);
            if (!byMain.ContainsKey(main)) byMain[main] = pair.Value;
        }
        return byMain;
    }

    private static bool OverflowVisible()
    {
        foreach (string cls in new[] { "NotifyIconOverflowWindow", "TopLevelWindowForOverflowX", "TopLevelWindowForOverflowXamlIsland" })
        {
            IntPtr hwnd = FindWindow(cls, null);
            if (hwnd != IntPtr.Zero && IsWindowVisible(hwnd)) return true;
        }
        return false;
    }

    private static RECT probeIconRect;
    private static uint probeMenuPid;
    private static long probeMenuArea;
    private static bool CollectQqMenuWindow(IntPtr hwnd, IntPtr unused)
    {
        if (!IsWindowVisible(hwnd)) return true;
        RECT rect;
        if (!GetWindowRect(hwnd, out rect)) return true;
        int width = rect.Right - rect.Left, height = rect.Bottom - rect.Top;
        if (width < 60 || height < 60 || width > 600 || height > 900) return true;
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        if (pid == 0 || !IsQqProcessName(ProcessNameOf(pid))) return true;
        int iconCenter = (probeIconRect.Left + probeIconRect.Right) / 2;
        int menuCenter = (rect.Left + rect.Right) / 2;
        if (Math.Abs(menuCenter - iconCenter) > 320) return true;
        if (rect.Bottom < probeIconRect.Top - 120 || rect.Top > probeIconRect.Bottom + 120) return true;
        long area = (long)width * height;
        if (probeMenuArea == 0 || area < probeMenuArea)
        {
            probeMenuArea = area;
            probeMenuPid = pid;
        }
        return true;
    }

    private static uint ProbeQqMenuOwner(RECT iconRect)
    {
        probeIconRect = iconRect;
        probeMenuPid = 0;
        probeMenuArea = 0;
        try { EnumWindows(CollectQqMenuWindow, IntPtr.Zero); } catch (Exception) { }
        return probeMenuPid;
    }

    // Right-click opens the owning app's menu (no main window is activated).
    // The menu's process ID identifies the QQ account icon without relying on
    // the missing UIA name, and Escape closes the menu again.
    private static uint TrayIconOwnerPid(AutomationElement icon)
    {
        RECT rect;
        try
        {
            System.Windows.Rect bounds = icon.Current.BoundingRectangle;
            if (bounds.IsEmpty || bounds.Width <= 0 || bounds.Height <= 0) return 0;
            rect = new RECT();
            rect.Left = (int)bounds.X;
            rect.Top = (int)bounds.Y;
            rect.Right = (int)(bounds.X + bounds.Width);
            rect.Bottom = (int)(bounds.Y + bounds.Height);
        }
        catch (Exception) { return 0; }
        POINT original;
        bool hasOriginal = GetCursorPos(out original);
        try
        {
            SetCursorPos((rect.Left + rect.Right) / 2, (rect.Top + rect.Bottom) / 2);
            Thread.Sleep(60);
            mouse_event(0x0008, 0, 0, 0, 0);
            Thread.Sleep(40);
            mouse_event(0x0010, 0, 0, 0, 0);
            uint pid = 0;
            for (int i = 0; i < 10 && pid == 0; i++)
            {
                Thread.Sleep(100);
                pid = ProbeQqMenuOwner(rect);
            }
            return pid;
        }
        catch (Exception) { return 0; }
        finally
        {
            keybd_event(VK_ESCAPE, 0, 0, 0);
            Thread.Sleep(40);
            keybd_event(VK_ESCAPE, 0, KEYEVENTF_KEYUP, 0);
            Thread.Sleep(80);
            if (hasOriginal) SetCursorPos(original.X, original.Y);
        }
    }

    private static string QqTrayText(AutomationElement item)
    {
        string text = item.Current.Name ?? "";
        if (QqTrayUin(text).Length > 0) return text;
        try {
            foreach (string value in new [] { item.Current.HelpText, item.Current.ItemStatus })
                if (QqTrayUin(value).Length > 0) return value;
        } catch (Exception) { }
        return text;
    }

    private static Dictionary<string, List<AutomationElement>> QqTrayAccounts(bool allowUnnamedFallback = false)
    {
        var result = new Dictionary<string, List<AutomationElement>>();
        var seen = new HashSet<string>();
        var unnamed = new List<AutomationElement>();
        foreach (AutomationElement container in GetTrayContainers()) {
            try {
                var items = container.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));
                foreach (AutomationElement item in items) {
                    try {
                        string cls = item.Current.ClassName ?? "";
                        if (!cls.Contains("SystemTray") && !cls.Contains("NotifyItem")) continue;
                        string uin = QqTrayUin(QqTrayText(item));
                        if (uin.Length == 0) {
                            // Windows 11 XAML overflow can expose QQ icons with no
                            // accessible name; probe them only when needed.
                            if (allowUnnamedFallback && (item.Current.Name ?? "").Trim().Length == 0) unnamed.Add(item);
                            continue;
                        }
                        string identity = String.Join(".", Array.ConvertAll(item.GetRuntimeId(), value => value.ToString()));
                        if (!seen.Add(identity)) continue;
                        if (!result.ContainsKey(uin)) result[uin] = new List<AutomationElement>();
                        result[uin].Add(item);
                    } catch (Exception) { }
                }
            } catch (Exception) { }
        }
        if (allowUnnamedFallback && unnamed.Count > 0) {
            try {
                var parents = ProcessParentMap();
                var uinByPid = QqUinByMainPid(parents);
                if (uinByPid.Count > result.Count) {
                    foreach (AutomationElement item in unnamed) {
                        if (result.Count >= uinByPid.Count) break;
                        uint owner = TrayIconOwnerPid(item);
                        if (owner == 0) continue;
                        uint main = QqMainPid(owner, parents);
                        string uin;
                        if (!uinByPid.TryGetValue(main, out uin) || result.ContainsKey(uin)) continue;
                        result[uin] = new List<AutomationElement>();
                        result[uin].Add(item);
                    }
                }
            } catch (Exception) { }
        }
        return result;
    }

    private static string ReadQqTrayAccounts(bool reveal)
    {
        // QQNT exposes logged-in accounts through the per-account LevelDB locks.
        // This path needs no tray UIA, no taskbar flash and no context-menu probe.
        var uinByPid = QqUinByMainPid(ProcessParentMap());
        if (uinByPid.Count > 0) {
            var seen = new HashSet<string>();
            var direct = new StringBuilder();
            foreach (var pair in uinByPid) {
                if (!seen.Add(pair.Value)) continue;
                direct.Append("Q\t").Append(pair.Value).Append('\t')
                    .Append(Convert.ToBase64String(Encoding.UTF8.GetBytes(CleanField(pair.Value)))).Append('\n');
            }
            return direct.ToString();
        }
        // Legacy fallback for QQ builds without Partitions\qqnt_<uin>.
        bool hidden = false;
        if (reveal) PrepareTrayAccess(out hidden);
        try {
            if (reveal && OpenTrayOverflow(GetTrayContainers())) Thread.Sleep(900);
            var output = new StringBuilder();
            foreach (var entry in QqTrayAccounts(reveal)) {
                string label = entry.Value.Count > 0 ? QqTrayText(entry.Value[0]) : "";
                output.Append("Q\t").Append(entry.Key).Append('\t').Append(Convert.ToBase64String(Encoding.UTF8.GetBytes(CleanField(label)))).Append('\n');
            }
            return output.ToString();
        } finally { if (reveal) FinishTrayAccess(hidden); }
    }

    private static List<QuietTraySurface> QuietOverflowSurfaces()
    {
        var surfaces = new List<QuietTraySurface>();
        foreach (string cls in new[]{"NotifyIconOverflowWindow", "TopLevelWindowForOverflowX", "TopLevelWindowForOverflowXamlIsland"}) {
            IntPtr window = FindWindow(cls, null);
            if (window != IntPtr.Zero) surfaces.Add(new QuietTraySurface(window, false));
        }
        return surfaces;
    }

    private static void DisposeQuietSurfaces(List<QuietTraySurface> surfaces)
    {
        for (int index = surfaces.Count - 1; index >= 0; index--) {
            try { surfaces[index].Dispose(); } catch (Exception) { }
        }
    }

    // One edition: read QQ tray accounts on the same transparent shell surface used
    // by WeChat, so enumerating the tray never flashes the Windows taskbar.
    private static string ReadQqTrayAccountsQuiet()
    {
        using (var surface = new QuietTraySurface()) {
            if (!surface.Ready) return "";
            var overflow = QuietOverflowSurfaces();
            var output = new StringBuilder();
            try {
                RunBoundedTrayAction(delegate() {
                    foreach (var entry in QqTrayAccounts())
                        output.Append("Q\t").Append(entry.Key).Append('\t')
                            .Append(Convert.ToBase64String(Encoding.UTF8.GetBytes(CleanField(QqTrayText(entry.Value[0])))))
                            .Append('\n');
                    return true;
                }, 6500);
                return output.ToString();
            } finally { DisposeQuietSurfaces(overflow); }
        }
    }

    private static bool QqForeground()
    {
        IntPtr foreground = GetForegroundWindow();
        if (foreground == IntPtr.Zero) return false;
        uint pid;
        GetWindowThreadProcessId(foreground, out pid);
        string name = ProcessNameOf(pid);
        return (name.Equals("QQ", StringComparison.OrdinalIgnoreCase)
                || name.Equals("QQNT", StringComparison.OrdinalIgnoreCase))
            && IsWindowVisible(foreground) && !IsIconic(foreground)
            && WindowText(foreground).Trim() == "QQ";
    }

    // One edition: always manage the first detected account. A preferred UIN is
    // persisted by the app so the primary account survives tray reordering; if it
    // is no longer present, the first currently available account becomes primary.
    private static string ActivateQqPrimaryQuiet(string preferredUin)
    {
        string preferred = Regex.IsMatch(preferredUin ?? "", @"^[1-9][0-9]{4,11}$") ? preferredUin : "";
        string selected = preferred;
        string status = "unavailable";
        IntPtr activatedHwnd = IntPtr.Zero;
        using (var surface = new QuietTraySurface()) {
            if (!surface.Ready) return ActivateQqPrimarySafe(preferred);
            var overflow = QuietOverflowSurfaces();
            try {
                // Windows 11 的 QQ 托盘图标通常没有 UIA 名称；One 版只管理
                // 首个账号，单图标场景直接点它，跳过 UIN/LevelDB 与右键探测。
                string quick = null;
                RunBoundedTrayAction(delegate() { quick = ActivateQqUnnamedTrayIconCore(); return quick != null; }, 4000);
                if (quick != null && (quick.StartsWith("activated") || quick.StartsWith("requested"))) {
                    string[] quickParts = quick.Split('\t');
                    return "P\t" + (selected.Length > 0 ? selected : preferred) + "\t" + quickParts[0] + "\t" + (quickParts.Length > 1 ? quickParts[1] : "0");
                }
                RunBoundedTrayAction(delegate() {
                    var accounts = QqTrayAccounts();
                    if (selected.Length == 0 || !accounts.ContainsKey(selected)) {
                        // Windows 11 UIA enumerates notification-area icons newest-first.
                        // The last QQ tray entry therefore belongs to the first logged-in
                        // account, which is the account One must manage.
                        selected = "";
                        foreach (string key in accounts.Keys) { selected = key; }
                    }
                    if (selected.Length == 0) return false;
                    var icons = accounts[selected];
                    // Quiet surfaces can expose a valid icon while UIA still marks it
                    // offscreen; the selected primary account has exactly one tray icon,
                    // so use it even when that flag is stale.
                    var clickable = icons.FindAll(item => item.Current.BoundingRectangle.Width > 0);
                    if (clickable.Count == 0) clickable = icons;
                    if (clickable.Count == 0) { status = "unavailable"; return true; }
                    IntPtr before = GetForegroundWindow();
                    try {
                        ((InvokePattern)clickable[0].GetCurrentPattern(InvokePattern.Pattern)).Invoke();
                    } catch (Exception) {
                        // QQ 某些版本不支持 tray Invoke；透明表面上的物理点击仍不会显示任务栏。
                        PhysicalClickButton(clickable[0]);
                    }
                    for (int i = 0; i < 20; i++) {
                        Thread.Sleep(50);
                        IntPtr foreground = GetForegroundWindow();
                        if (QqForeground()) {
                            activatedHwnd = foreground;
                            if (foreground != before) { status = "activated"; return true; }
                        }
                    }
                    status = "requested";
                    return true;
                }, 6500);
            } finally { DisposeQuietSurfaces(overflow); }
            if (status == "unavailable") return ActivateQqPrimarySafe(preferred);
            return "P\t" + selected + "\t" + status + "\t" + activatedHwnd.ToInt64();
        }
    }

    // One 的兜底：QQ 重启后 Win11 溢出区图标可能没有 UIA Name，此时改用
    // QQNT 的 LevelDB LOCK 映射账号，并用与 Multi 相同的安全激活路径。
    // 只允许可见/最小化窗口 focus 或 QQ 自己的托盘还原，绝不 ShowWindow 隐藏窗口。
    private static string ActivateQqPrimarySafe(string preferredUin)
    {
        var parents = ProcessParentMap();
        var uinByPid = QqUinByMainPid(parents);
        string selected = Regex.IsMatch(preferredUin ?? "", @"^[1-9][0-9]{4,11}$") ? preferredUin : "";
        if (selected.Length == 0 || !uinByPid.ContainsValue(selected)) {
            selected = "";
            DateTime earliest = DateTime.MaxValue;
            foreach (var pair in uinByPid) {
                try {
                    DateTime started = Process.GetProcessById((int)pair.Key).StartTime;
                    if (started < earliest) {
                        earliest = started;
                        selected = pair.Value;
                    }
                } catch (Exception) { }
            }
        }
        if (selected.Length == 0) return "P\t\tunavailable\t0";
        string status = ActivateQqTrayAccount(selected);
        if (!(status == "activated" || status == "requested")) {
            // Windows 11 可能把 QQ 图标提升到主托盘且不带任何 UIA 名称，
            // 账号映射会失效；最后按右键菜单所属进程找出 QQ 图标直接点击。
            string unnamed = ActivateQqUnnamedTrayIcon();
            if (unnamed.StartsWith("activated") || unnamed.StartsWith("requested")) {
                string[] parts = unnamed.Split('\t');
                return "P\t" + selected + "\t" + parts[0] + "\t" + (parts.Length > 1 ? parts[1] : "0");
            }
            return "P\t" + selected + "\tunavailable\t0";
        }
        IntPtr hwnd = QqForeground() ? GetForegroundWindow() : IntPtr.Zero;
        return "P\t" + selected + "\t" + status + "\t" + hwnd.ToInt64();
    }

    // 无名称的 QQ 托盘图标：逐个右击探测菜单所属进程，确认是 QQ 后直接点击。
    // 这条路径不依赖 UIN、HelpText 或 LevelDB 映射，专门处理 Win11 的匿名托盘图标。
    private static List<AutomationElement> CollectUnnamedTrayIcons(List<AutomationElement> containers)
    {
        var candidates = new List<AutomationElement>();
        foreach (AutomationElement container in containers) {
            try {
                var items = container.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));
                foreach (AutomationElement item in items) {
                    try {
                        string cls = item.Current.ClassName ?? "";
                        if (!cls.Contains("SystemTray") && !cls.Contains("NotifyItem")) continue;
                        if ((item.Current.Name ?? "").Trim().Length > 0) continue;
                        candidates.Add(item);
                    } catch (Exception) { }
                }
            } catch (Exception) { }
        }
        return candidates;
    }

    // 调用前任务栏必须已可见（QuietTraySurface 或 PrepareTrayAccess）。
    // 只有一个匿名图标时直接点击；多个时才用右键菜单归属 PID 识别 QQ。
    private static string ActivateQqUnnamedTrayIconCore()
    {
        try {
            var containers = GetTrayContainers();
            var candidates = CollectUnnamedTrayIcons(containers);
            if (candidates.Count == 0) return "unavailable\t0";
            var parents = ProcessParentMap();
            foreach (AutomationElement icon in candidates) {
                if (candidates.Count > 1) {
                    uint owner = TrayIconOwnerPid(icon);
                    if (owner == 0) continue;
                    uint main = QqMainPid(owner, parents);
                    string ownerName = ProcessNameOf(owner);
                    string mainName = main != 0 ? ProcessNameOf(main) : "";
                    bool isQq = ownerName.Equals("QQ", StringComparison.OrdinalIgnoreCase)
                        || ownerName.Equals("QQNT", StringComparison.OrdinalIgnoreCase)
                        || mainName.Equals("QQ", StringComparison.OrdinalIgnoreCase)
                        || mainName.Equals("QQNT", StringComparison.OrdinalIgnoreCase);
                    if (!isQq) continue;
                }
                try {
                    ((InvokePattern)icon.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
                } catch (Exception) {
                    PhysicalClickButton(icon);
                }
                for (int i = 0; i < 20; i++) {
                    Thread.Sleep(100);
                    IntPtr visible = FindVisibleQqMainWindow();
                    if (visible != IntPtr.Zero) return "activated\t" + visible.ToInt64();
                }
                return "requested\t0";
            }
            return "unavailable\t0";
        } catch (Exception) {
            return "unavailable\t0";
        }
    }

    private static string ActivateQqUnnamedTrayIcon()
    {
        bool hidden = false;
        PrepareTrayAccess(out hidden);
        try {
            var containers = GetTrayContainers();
            var candidates = CollectUnnamedTrayIcons(containers);
            // 图标可能在“隐藏的图标”溢出区里；静默表面/主托盘都找不到时再展开一次。
            if (candidates.Count == 0 && OpenTrayOverflow(containers)) {
                Thread.Sleep(650);
            }
            return ActivateQqUnnamedTrayIconCore();
        } catch (Exception) {
            return "unavailable\t0";
        } finally {
            FinishTrayAccess(hidden);
        }
    }

    // One-shot prewarm: keep the transparent shell surface and QQ tray element
    // tree alive while Aether starts. The first Dock click then only has to
    // Invoke the cached icon instead of rebuilding the whole UIA tree.
    private static bool ParentProcessAlive(string value)
    {
        int processId;
        if (!Int32.TryParse((value ?? "").Trim(), out processId) || processId <= 0) return true;
        try { using (Process.GetProcessById(processId)) return true; }
        catch (Exception) { return false; }
    }

    private static void RunQqPrewarm(string commandPath, string parentPid)
    {
        var writer = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
        using (var surface = new QuietTraySurface()) {
            if (!surface.Ready) {
                writer.WriteLine("R\t\tunavailable");
                writer.Flush();
                return;
            }
            var overflow = QuietOverflowSurfaces();
            Dictionary<string, List<AutomationElement>> accounts = null;
            try {
                RunBoundedTrayAction(delegate() { accounts = QqTrayAccounts(); return true; }, 6500);
                string selected = "";
                if (accounts != null) {
                    // Newest login is enumerated first; the last entry is the earliest.
                    foreach (string key in accounts.Keys) selected = key;
                }
                writer.WriteLine("R\t" + selected + "\t" + (selected.Length > 0 ? "ready" : "empty"));
                writer.Flush();
                string lastCommand = "";
                while (true) {
                    Thread.Sleep(50);
                    if (!ParentProcessAlive(parentPid)) return;
                    string command = "";
                    try { command = File.ReadAllText(commandPath); }
                    catch (FileNotFoundException) { command = ""; }
                    catch (Exception) { continue; }
                    command = (command ?? "").Trim();
                    if (command == lastCommand) continue;
                    lastCommand = command;
                    if (command == "Q") return;
                    if (command != "A" && !command.StartsWith("A\t")) continue;
                    string preferred = command.Length > 1 ? command.Substring(2).Trim() : "";
                    string selectedUin = Regex.IsMatch(preferred ?? "", @"^[1-9][0-9]{4,11}$") ? preferred : "";
                    string status = "unavailable";
                    IntPtr activatedHwnd = IntPtr.Zero;
                    RunBoundedTrayAction(delegate() {
                        if (accounts == null) accounts = QqTrayAccounts();
                        List<AutomationElement> icons = null;
                        if (selectedUin.Length > 0 && accounts != null && accounts.ContainsKey(selectedUin)) icons = accounts[selectedUin];
                        if ((icons == null || icons.Count == 0) && accounts != null) {
                            accounts = QqTrayAccounts();
                            if (selectedUin.Length == 0 || !accounts.ContainsKey(selectedUin)) {
                                selectedUin = "";
                                foreach (string key in accounts.Keys) selectedUin = key;
                            }
                            if (selectedUin.Length > 0) icons = accounts[selectedUin];
                        }
                        if (selectedUin.Length == 0 || icons == null || icons.Count == 0) return false;
                        var clickable = icons.FindAll(item => item.Current.BoundingRectangle.Width > 0);
                        if (clickable.Count == 0) clickable = icons;
                        if (clickable.Count == 0) return false;
                        IntPtr before = GetForegroundWindow();
                        try {
                            ((InvokePattern)clickable[0].GetCurrentPattern(InvokePattern.Pattern)).Invoke();
                        } catch (Exception) {
                            PhysicalClickButton(clickable[0]);
                        }
                        for (int i = 0; i < 20; i++) {
                            Thread.Sleep(50);
                            IntPtr foreground = GetForegroundWindow();
                            if (QqForeground()) {
                                activatedHwnd = foreground;
                                if (foreground != before) { status = "activated"; return true; }
                            }
                        }
                        status = "requested";
                        return true;
                    }, 6500);
                    writer.WriteLine("P\t" + selectedUin + "\t" + status + "\t" + activatedHwnd.ToInt64());
                    writer.Flush();
                    return;
                }
            } finally { DisposeQuietSurfaces(overflow); }
        }
    }

    // One edition toggle: only minimize a verified QQ window. A missing/stale
    // HWND is resolved by scanning visible QQ main windows, never by foreground.
    private static IntPtr qqMinimizeWindow = IntPtr.Zero;
    private static long qqMinimizeArea = 0;
    private static bool qqMinimizeExact = false;

    private static bool CollectQqMainWindow(IntPtr hwnd, IntPtr unused)
    {
        if (!IsWindowVisible(hwnd) || IsIconic(hwnd) || IsCloakedWindow(hwnd)) return true;
        long style = GetWindowLongPtr(hwnd, GWL_EXSTYLE).ToInt64();
        if ((style & WS_EX_TOOLWINDOW) == WS_EX_TOOLWINDOW) return true;
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        if (pid == 0 || !IsQqProcessName(ProcessNameOf(pid))) return true;
        RECT rect;
        if (!GetWindowRect(hwnd, out rect)) return true;
        int width = rect.Right - rect.Left;
        int height = rect.Bottom - rect.Top;
        if (width < 320 || height < 240) return true;
        long area = (long)width * height;
        string title = WindowText(hwnd).Trim();
        if (title.Equals("QQ", StringComparison.OrdinalIgnoreCase))
        {
            qqMinimizeWindow = hwnd;
            qqMinimizeArea = area;
            qqMinimizeExact = true;
            return true;
        }
        if (qqMinimizeExact) return true;
        if (area > qqMinimizeArea)
        {
            qqMinimizeArea = area;
            qqMinimizeWindow = hwnd;
        }
        return true;
    }

    private static IntPtr FindVisibleQqMainWindow()
    {
        qqMinimizeWindow = IntPtr.Zero;
        qqMinimizeArea = 0;
        qqMinimizeExact = false;
        try { EnumWindows(CollectQqMainWindow, IntPtr.Zero); } catch (Exception) { }
        return qqMinimizeWindow;
    }

    private static bool IsMinimizableQqWindow(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd) || !IsWindowVisible(hwnd) || IsCloakedWindow(hwnd) || IsIconic(hwnd)) return false;
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        return pid != 0 && IsQqProcessName(ProcessNameOf(pid));
    }

    private static bool MinimizeQqWindow(string hwndValue)
    {
        long raw;
        IntPtr hwnd = Int64.TryParse((hwndValue ?? "").Trim(), out raw) && raw > 0 ? new IntPtr(raw) : IntPtr.Zero;
        if (!IsMinimizableQqWindow(hwnd))
        {
            // 缓存句柄为空/失效时不能退回 GetForegroundWindow：点 Dock 后前台是 Aether，
            // 会一直收不回 QQ。按进程名找可见主窗口，保证第二击能最小化。
            hwnd = FindVisibleQqMainWindow();
        }
        if (!IsMinimizableQqWindow(hwnd)) return false;
        ShowWindow(hwnd, SW_MINIMIZE);
        return true;
    }

    // 直接激活一个已知的 QQ 窗口。QQ 9.9 的主面板隐藏后用 SW_SHOW 能正常重绘；
    // 这条路径不依赖匿名托盘图标，也不会触发 tencent:// 的风险提示。
    private static bool WakeQqWindow(string hwndValue)
    {
        long raw;
        IntPtr hwnd = Int64.TryParse((hwndValue ?? "").Trim(), out raw) && raw > 0 ? new IntPtr(raw) : IntPtr.Zero;
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return false;
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        if (pid == 0 || !IsQqProcessName(ProcessNameOf(pid))) return false;
        // Aether 用 windowsHide 启动 helper（CREATE_NO_WINDOW），第一次 ShowWindow
        // 可能被 STARTUPINFO 的 SW_HIDE 覆盖，窗口仍是隐藏的。这里用 SetWindowPos
        // 的 SWP_SHOWWINDOW 显式显示，并最多重试 1 秒确认结果。
        for (int attempt = 0; attempt < 20; attempt++)
        {
            if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
            else ShowWindow(hwnd, SW_SHOW);
            SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_SHOWWINDOW);
            if (IsWindowVisible(hwnd)) break;
            Thread.Sleep(50);
        }
        if (!IsWindowVisible(hwnd)) return false;
        FocusWindowHandle(hwnd);
        return IsWindowVisible(hwnd);
    }

    private static uint QqMainPidForUin(string uin, Dictionary<uint, uint> parents)
    {
        var uinByPid = QqUinByMainPid(parents);
        foreach (var pair in uinByPid)
            if (pair.Value == uin) return pair.Key;
        return 0;
    }

    // Results distinguish an exact-account click from observed foreground activation.
    // An already foreground QQ window does not prove that a different account opened.
    private static string ActivateQqTrayAccount(string uin)
    {
        if (!Regex.IsMatch(uin ?? "", @"^[1-9][0-9]{4,11}$")) return "unavailable";
        // Only use the safe visible/minimized window path. Never externally
        // ShowWindow a hidden QQ window: that causes the known white-screen/fake
        // hang state. Hidden accounts must be restored by QQ's own tray click.
        try {
            uint targetPid = QqMainPidForUin(uin, ProcessParentMap());
            if (targetPid != 0 && FocusProcessPid(targetPid.ToString())) return "activated";
        } catch (Exception) { }
        bool hidden = false;
        PrepareTrayAccess(out hidden);
        try {
            var accounts = QqTrayAccounts(true);
            List<AutomationElement> icons;
            if (!accounts.TryGetValue(uin, out icons) || !icons.Exists(item => !item.Current.IsOffscreen)) {
                if (OpenTrayOverflow(GetTrayContainers())) Thread.Sleep(900);
                accounts = QqTrayAccounts(true);
            }
            if (!accounts.TryGetValue(uin, out icons)) return "unavailable";
            var clickable = icons.FindAll(item => !item.Current.IsOffscreen && item.Current.BoundingRectangle.Width > 0);
            // No index, login-order, neighbour or generic QQ-name fallback is allowed.
            if (clickable.Count != 1) return "unavailable";
            IntPtr before = GetForegroundWindow();
            PhysicalClickButton(clickable[0]);
            for (int i = 0; i < 15; i++) {
                Thread.Sleep(100);
                IntPtr foreground = GetForegroundWindow();
                if (foreground == before) continue;
                uint pid; GetWindowThreadProcessId(foreground, out pid);
                try {
                    string name = Process.GetProcessById((int)pid).ProcessName;
                    if ((name.Equals("QQ", StringComparison.OrdinalIgnoreCase) || name.Equals("QQNT", StringComparison.OrdinalIgnoreCase)) && IsWindowVisible(foreground) && !IsIconic(foreground) && WindowText(foreground).Trim() == "QQ") return "activated";
                } catch (Exception) { }
            }
            // The selected icon was clicked once; never activate another account as fallback.
            return "requested";
        } catch (Exception) { return "unavailable"; }
        finally { FinishTrayAccess(hidden); }
    }

    private static bool TrayTargetPid(string value, string hwndValue)
    {
        uint targetPid = ParsePid(value);
        if (targetPid == 0) return false;
        IntPtr targetWindow = new IntPtr(ParseLong(hwndValue));
        if (targetWindow != IntPtr.Zero)
        {
            uint windowPid;
            GetWindowThreadProcessId(targetWindow, out windowPid);
            if (windowPid != targetPid) targetWindow = IntPtr.Zero;
        }
        bool taskbarWasHidden = false;
        PrepareTrayAccess(out taskbarWasHidden);
        try
        {
            // 已经可见/最小化：直接还原，不点托盘。
            if (TargetWindowReady(targetWindow, targetPid, targetWindow == IntPtr.Zero)) return true;
            // PID has no verified UIN mapping. Legacy callers must choose an exact account.
            return false;
        }
        catch (Exception) { return false; }
        finally { FinishTrayAccess(taskbarWasHidden); }
    }

    private static bool TrayTargetFirst()
    {
        return false;
    }

    private static bool AnyVisibleWindowForName(string name)
    {
        string key = (name ?? "").ToLowerInvariant();
        bool wechat = key.Contains("微信") || key.Contains("wechat") || key.Contains("weixin");
        if (!wechat) return true;
        foreach (Process process in Process.GetProcesses())
        {
            try
            {
                string proc = process.ProcessName.ToLowerInvariant();
                if (proc.Contains("weixin") || proc.Contains("wechat"))
                {
                    if (HasVisibleMainWindow((uint)process.Id)) return true;
                }
            }
            catch (Exception) { }
        }
        return false;
    }

    // 指定了 hwnd 时优先认这一扇窗：QQ 多账号/多窗口下，不能把同 pid 的其它
    // 可见窗口误判成“已经打开”。点击后如果 hwnd 已被应用重建，再退回 pid 级
    // 检测。点击后如果窗口是“可见但最小化”，做 SW_RESTORE；真正隐藏的窗口
    // 仍然只由应用自己的托盘逻辑负责显示。
    private static bool TargetWindowReady(IntPtr targetWindow, uint targetPid, bool allowPidFallback)
    {
        if (targetWindow != IntPtr.Zero)
        {
            if (IsWindowVisible(targetWindow) && IsIconic(targetWindow))
                return RestoreMinimizedWindow(targetWindow);
            if (IsWindowVisible(targetWindow))
            {
                RECT targetRect;
                bool mainSized = GetWindowRect(targetWindow, out targetRect)
                    && targetRect.Right - targetRect.Left >= 360
                    && targetRect.Bottom - targetRect.Top >= 260;
                // 通知弹窗本身也是“可见窗口”，不能把它当成主窗口已打开。
                if (mainSized)
                {
                    if (IsIconic(targetWindow)) return RestoreMinimizedWindow(targetWindow);
                    return true;
                }
            }
            if (!allowPidFallback) return false;
        }
        if (HasVisibleMainWindow(targetPid)) return true;
        return RestorePidMinimizedWindows(targetPid);
    }

    private static bool CollectPidVisibleWindow(IntPtr hWnd, IntPtr lParam)
    {
        uint processId;
        GetWindowThreadProcessId(hWnd, out processId);
        if (processId != TrayPid || !IsWindowVisible(hWnd)) return true;
        string proc = ProcessNameOf(processId).ToLowerInvariant();
        // QQ 同进程可能还有通知壳/其它大窗口；只有标题为 QQ 的主窗口才算账号已打开。
        if ((proc == "qq" || proc == "qqnt")
            && !WindowText(hWnd).Trim().Equals("QQ", StringComparison.OrdinalIgnoreCase)) return true;
        long exStyle = GetWindowLongPtr(hWnd, GWL_EXSTYLE).ToInt64();
        if ((exStyle & WS_EX_TOOLWINDOW) == WS_EX_TOOLWINDOW) return true;
        RECT rect;
        if (!GetWindowRect(hWnd, out rect)) return true;
        if (rect.Right - rect.Left < 360 || rect.Bottom - rect.Top < 260) return true;
        TrayPidVisible = true;
        return false;
    }

    private static bool HasVisibleMainWindow(uint pid)
    {
        TrayPid = pid;
        TrayPidVisible = false;
        try { EnumWindows(CollectPidVisibleWindow, IntPtr.Zero); } catch (Exception) { }
        return TrayPidVisible;
    }

    // 点击托盘后，QQ 可能把窗口还原成“可见但最小化”。外部 ShowWindow 只对
    // 最小化窗口做 SW_RESTORE，不再碰真正隐藏的窗口，避免聊天区假死。
    private static bool RestorePidMinimizedWindows(uint pid)
    {
        TrayRestorePid = pid;
        TrayRestoreTarget = IntPtr.Zero;
        try { EnumWindows(CollectPidMinimizedWindow, IntPtr.Zero); } catch (Exception) { }
        if (TrayRestoreTarget == IntPtr.Zero) return false;
        return RestoreMinimizedWindow(TrayRestoreTarget);
    }

    // 只做 SW_RESTORE + 前台尝试，不 AttachThreadInput/SetFocus。
    // QQ 最小化窗口的 UI 线程可能不响应附加输入，重流程会导致 helper 卡死。
    private static bool RestoreMinimizedWindow(IntPtr hWnd)
    {
        try
        {
            ShowWindow(hWnd, SW_RESTORE);
            SetForegroundWindow(hWnd);
            return true;
        }
        catch (Exception) { return false; }
    }

    private static bool CollectPidMinimizedWindow(IntPtr hWnd, IntPtr lParam)
    {
        uint processId;
        GetWindowThreadProcessId(hWnd, out processId);
        if (processId != TrayRestorePid) return true;
        if (!IsWindowVisible(hWnd) || !IsIconic(hWnd)) return true;
        long exStyle = GetWindowLongPtr(hWnd, GWL_EXSTYLE).ToInt64();
        if ((exStyle & WS_EX_TOOLWINDOW) == WS_EX_TOOLWINDOW) return true;
        if (GetParent(hWnd) != IntPtr.Zero) return true;
        if (WindowText(hWnd).Trim().Length == 0) return true;
        TrayRestoreTarget = hWnd;
        return false;
    }

    private static bool IsForegroundFullscreen()
    {
        IntPtr foreground = GetForegroundWindow();
        if (foreground == IntPtr.Zero) return false;
        uint processId;
        GetWindowThreadProcessId(foreground, out processId);
        if (processId == 0 || processId == ExcludePid) return false;
        if (!IsWindowVisible(foreground)) return false;
        // Windows 11 解锁后锁屏 LockApp 仍可能保持前台；它是铺满屏幕的
        // CoreWindow，但不是全屏应用。误判会让 Dock 永久沉到普通窗口后面。
        try
        {
            using (var process = System.Diagnostics.Process.GetProcessById((int)processId))
            {
                if (string.Equals(process.ProcessName, "LockApp", StringComparison.OrdinalIgnoreCase)) return false;
            }
        }
        catch (Exception) { }
        var classBuilder = new StringBuilder(64);
        GetClassName(foreground, classBuilder, classBuilder.Capacity);
        string className = classBuilder.ToString();
        if (className == "Progman" || className == "WorkerW" || className == "Shell_TrayWnd"
            || className == "Shell_SecondaryTrayWnd" || className == "DV2ControlHost") return false;
        long style = GetWindowLongPtr(foreground, GWL_EXSTYLE).ToInt64();
        if ((style & WS_EX_TOOLWINDOW) == WS_EX_TOOLWINDOW) return false;
        // 最大化窗口通常只铺满工作区，但 Chrome 在最大化状态下进入视频全屏时
        // 仍保留 WS_MAXIMIZE；先记录状态，铺满整块显示器后再用通知状态复核。
        bool zoomed = IsZoomed(foreground);
        // 不能只信 SHQueryUserNotificationState：窗口化的 D3D 游戏（MuMu 等）
        // 也会让它返回 D3D_FULL_SCREEN。是否全屏只以前景窗口真实覆盖所在
        // 显示器为准，避免把普通窗口误判成全屏而让 Dock 下沉被挡住。
        IntPtr monitor = MonitorFromWindow(foreground, MONITOR_DEFAULTTONEAREST);
        if (monitor == IntPtr.Zero) return false;
        MONITORINFO info = new MONITORINFO();
        info.cbSize = (uint)Marshal.SizeOf(typeof(MONITORINFO));
        if (!GetMonitorInfo(monitor, ref info)) return false;
        RECT rect;
        if (!GetWindowRect(foreground, out rect)) return false;
        const int tolerance = 2;
        bool coversMonitor = rect.Left <= info.rcMonitor.Left + tolerance
            && rect.Top <= info.rcMonitor.Top + tolerance
            && rect.Right >= info.rcMonitor.Right - tolerance
            && rect.Bottom >= info.rcMonitor.Bottom - tolerance;
        if (!coversMonitor) return false;
        return !zoomed || IsFullscreenNotificationState();
    }

    // 仅用于“已最大化但仍铺满整块显示器”的窗口复核；普通最大化窗口返回
    // QUNS_ACCEPTS_NOTIFICATIONS，不会把 Dock 误压到窗口下面。
    private static bool IsFullscreenNotificationState()
    {
        try
        {
            QueryUserNotificationState state;
            if (SHQueryUserNotificationState(out state) != 0) return false;
            return state == QueryUserNotificationState.QUNS_BUSY
                || state == QueryUserNotificationState.QUNS_RUNNING_D3D_FULL_SCREEN
                || state == QueryUserNotificationState.QUNS_PRESENTATION_MODE;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static int ParsePercent(string value)
    {
        int parsed;
        if (!int.TryParse(value, out parsed)) return 50;
        if (parsed < 0) return 0;
        if (parsed > 100) return 100;
        return parsed;
    }

    private static long ParseLong(string value)
    {
        long parsed;
        return long.TryParse(value, out parsed) ? parsed : 0;
    }

    private static string CleanField(string value)
    {
        if (value == null) return "";
        return value.Replace('\t', ' ').Replace('\r', ' ').Replace('\n', ' ').Trim();
    }

    private static void CopyIfExists(string source, string destination)
    {
        if (File.Exists(source)) File.Copy(source, destination, true);
    }

    private static string ReadSqliteText(IntPtr stmt, int column)
    {
        IntPtr pointer = sqlite3_column_text(stmt, column);
        int length = sqlite3_column_bytes(stmt, column);
        if (pointer == IntPtr.Zero || length <= 0) return "";
        byte[] buffer = new byte[length];
        Marshal.Copy(pointer, buffer, 0, length);
        return Encoding.UTF8.GetString(buffer);
    }

    private static byte[] ReadSqliteBlob(IntPtr stmt, int column)
    {
        IntPtr pointer = sqlite3_column_blob(stmt, column);
        int length = sqlite3_column_bytes(stmt, column);
        if (pointer == IntPtr.Zero || length <= 0) return new byte[0];
        byte[] buffer = new byte[length];
        Marshal.Copy(pointer, buffer, 0, length);
        return buffer;
    }

    private static string DecodeXml(string value)
    {
        return value.Replace("&amp;", "&").Replace("&lt;", "<").Replace("&gt;", ">")
            .Replace("&quot;", "\"").Replace("&#39;", "'").Replace("&apos;", "'");
    }

    // QQ 的 toast XML 在中文系统上可能是 GBK；按 UTF-8 解码出现替换字符时回退到 936。
    private static string DecodeNotificationXml(byte[] payload)
    {
        if (payload == null || payload.Length == 0) return "";
        string xml = "";
        try { xml = Encoding.UTF8.GetString(payload); }
        catch (Exception) { return ""; }
        if (xml.IndexOf('\uFFFD') >= 0)
        {
            try { xml = Encoding.GetEncoding(936).GetString(payload); } catch (Exception) { }
        }
        return xml;
    }

    // Windows 通知的 launch 属性带应用自己的激活参数（QQ 用它区分账号/会话）；
    // 只把这一段交给主进程用于“点击通知打开对应账号”。
    private static string ExtractNotificationLaunch(byte[] payload)
    {
        string xml = DecodeNotificationXml(payload);
        if (xml.Length == 0) return "";
        Match match = Regex.Match(xml, "<toast[^>]*\\blaunch=\"([^\"]*)\"", RegexOptions.IgnoreCase);
        if (!match.Success) return "";
        return CleanField(DecodeXml(match.Groups[1].Value));
    }

    private static void ExtractNotificationText(byte[] payload, out string title, out string body)
    {
        title = "";
        body = "";
        if (payload == null || payload.Length == 0) return;
        string xml = DecodeNotificationXml(payload);
        if (xml.Length == 0) return;
        var parts = new List<string>();
        foreach (Match match in Regex.Matches(xml, "<text[^>]*>(.*?)</text>", RegexOptions.Singleline))
        {
            string text = Regex.Replace(match.Groups[1].Value, "<[^>]+>", " ");
            text = CleanField(DecodeXml(text));
            if (text.Length > 0) parts.Add(text);
        }
        if (parts.Count > 0) title = parts[0];
        if (parts.Count > 1)
        {
            var builder = new StringBuilder();
            for (int i = 1; i < parts.Count; i++)
            {
                if (builder.Length > 0) builder.Append(' ');
                builder.Append(parts[i]);
            }
            body = builder.ToString();
        }
    }

    private static string ReadWindowsNotifications(long sinceMs)
    {
        string sourceDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Microsoft", "Windows", "Notifications");
        string sourceDb = Path.Combine(sourceDir, "wpndatabase.db");
        if (!File.Exists(sourceDb)) return "";
        string tempDir = Path.Combine(Path.GetTempPath(), "lumen-wpn-" + Process.GetCurrentProcess().Id + "-" + DateTime.Now.Ticks);
        var output = new StringBuilder();
        IntPtr db = IntPtr.Zero;
        IntPtr stmt = IntPtr.Zero;
        try
        {
            Directory.CreateDirectory(tempDir);
            string dbCopy = Path.Combine(tempDir, "wpndatabase.db");
            CopyIfExists(sourceDb, dbCopy);
            CopyIfExists(sourceDb + "-wal", dbCopy + "-wal");
            CopyIfExists(sourceDb + "-shm", dbCopy + "-shm");
            if (sqlite3_open_v2(dbCopy, out db, 2, IntPtr.Zero) != SQLITE_OK) return "";
            long sinceTicks = sinceMs > 0 ? (sinceMs + 11644473600000L) * 10000L : 0;
            string sql = "SELECT n.[Order], n.ArrivalTime, n.Payload, h.PrimaryId "
                + "FROM Notification n JOIN NotificationHandler h ON h.RecordId = n.HandlerId "
                + "WHERE n.ArrivalTime >= " + sinceTicks + " ORDER BY n.[Order] DESC LIMIT 24";
            if (sqlite3_prepare_v2(db, sql, -1, out stmt, IntPtr.Zero) != SQLITE_OK) return "";
            while (sqlite3_step(stmt) == SQLITE_ROW)
            {
                long order = sqlite3_column_int64(stmt, 0);
                long arrival = sqlite3_column_int64(stmt, 1);
                byte[] payload = ReadSqliteBlob(stmt, 2);
                string primaryId = ReadSqliteText(stmt, 3);
                string title;
                string body;
                ExtractNotificationText(payload, out title, out body);
                string launch = ExtractNotificationLaunch(payload);
                long epochMs = arrival > 0 ? (arrival / 10000L) - 11644473600000L : 0;
                output.Append("N\t").Append(order).Append('\t').Append(epochMs).Append('\t')
                    .Append(CleanField(primaryId)).Append('\t').Append(CleanField(title)).Append('\t')
                    .Append(CleanField(body)).Append('\t').Append(launch).Append('\n');
            }
            sqlite3_finalize(stmt);
            stmt = IntPtr.Zero;
        }
        catch (Exception) { }
        finally
        {
            if (stmt != IntPtr.Zero) { try { sqlite3_finalize(stmt); } catch (Exception) { } }
            if (db != IntPtr.Zero) { try { sqlite3_close(db); } catch (Exception) { } }
            try { Directory.Delete(tempDir, true); } catch (Exception) { }
        }
        return output.ToString();
    }

    private static IAudioEndpointVolume GetAudioEndpoint()
    {
        IMMDeviceEnumerator enumerator = null;
        IMMDevice device = null;
        try
        {
            enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
            enumerator.GetDefaultAudioEndpoint(0, 1, out device);
            if (device == null) return null;
            Guid iid = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A");
            object instance;
            device.Activate(ref iid, 23, IntPtr.Zero, out instance);
            return instance as IAudioEndpointVolume;
        }
        catch (Exception)
        {
            return null;
        }
        finally
        {
            if (device != null) { try { Marshal.ReleaseComObject(device); } catch (Exception) { } }
            if (enumerator != null) { try { Marshal.ReleaseComObject(enumerator); } catch (Exception) { } }
        }
    }

    private static int GetAudioVolume(out bool muted)
    {
        muted = false;
        IAudioEndpointVolume volume = GetAudioEndpoint();
        if (volume == null) return -1;
        try
        {
            float level = 0f;
            volume.GetMasterVolumeLevelScalar(out level);
            volume.GetMute(out muted);
            return (int)Math.Round(level * 100f);
        }
        catch (Exception)
        {
            return -1;
        }
        finally
        {
            try { Marshal.ReleaseComObject(volume); } catch (Exception) { }
        }
    }

    private static bool SetAudioVolume(int value)
    {
        IAudioEndpointVolume volume = GetAudioEndpoint();
        if (volume == null) return false;
        try
        {
            volume.SetMasterVolumeLevelScalar(value / 100f, IntPtr.Zero);
            return true;
        }
        catch (Exception)
        {
            return false;
        }
        finally
        {
            try { Marshal.ReleaseComObject(volume); } catch (Exception) { }
        }
    }

    private static bool SetAudioMute(bool muted)
    {
        IAudioEndpointVolume volume = GetAudioEndpoint();
        if (volume == null) return false;
        try
        {
            volume.SetMute(muted, IntPtr.Zero);
            return true;
        }
        catch (Exception)
        {
            return false;
        }
        finally
        {
            try { Marshal.ReleaseComObject(volume); } catch (Exception) { }
        }
    }

    private static string DefaultRenderDeviceId(IMMDeviceEnumerator enumerator)
    {
        IMMDevice device = null;
        try
        {
            enumerator.GetDefaultAudioEndpoint(0, 1, out device);
            if (device == null) return "";
            string id;
            return device.GetId(out id) == 0 ? (id ?? "") : "";
        }
        catch (Exception)
        {
            return "";
        }
        finally
        {
            if (device != null) { try { Marshal.ReleaseComObject(device); } catch (Exception) { } }
        }
    }

    private static string AudioDeviceName(IMMDevice device)
    {
        IPropertyStore store = null;
        try
        {
            if (device.OpenPropertyStore(0, out store) != 0 || store == null) return "";
            PROPERTYKEY key = new PROPERTYKEY();
            key.fmtid = new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0");
            key.pid = 14;
            PROPVARIANT value;
            if (store.GetValue(ref key, out value) != 0) return "";
            try
            {
                // VT_LPWSTR
                if (value.vt == 31 && value.pointerValue != IntPtr.Zero) return Marshal.PtrToStringUni(value.pointerValue) ?? "";
                return "";
            }
            finally
            {
                PropVariantClear(ref value);
            }
        }
        catch (Exception)
        {
            return "";
        }
        finally
        {
            if (store != null) { try { Marshal.ReleaseComObject(store); } catch (Exception) { } }
        }
    }

    // 输出：A\t设备ID\t友好名称\t是否默认设备
    private static string AudioDeviceLines()
    {
        StringBuilder output = new StringBuilder();
        IMMDeviceEnumerator enumerator = null;
        IMMDeviceCollection collection = null;
        try
        {
            enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
            string defaultId = DefaultRenderDeviceId(enumerator);
            if (enumerator.EnumAudioEndpoints(0, 1, out collection) != 0 || collection == null) return output.ToString();
            uint count;
            if (collection.GetCount(out count) != 0) return output.ToString();
            for (uint index = 0; index < count; index++)
            {
                IMMDevice device = null;
                try
                {
                    if (collection.Item(index, out device) != 0 || device == null) continue;
                    string id = "";
                    device.GetId(out id);
                    if (String.IsNullOrEmpty(id)) continue;
                    string name = AudioDeviceName(device);
                    if (name.Length == 0) name = id;
                    output.Append("A\t").Append(id).Append('\t').Append(name).Append('\t')
                        .Append(id == defaultId ? "1" : "0").Append('\n');
                }
                catch (Exception) { }
                finally
                {
                    if (device != null) { try { Marshal.ReleaseComObject(device); } catch (Exception) { } }
                }
            }
        }
        catch (Exception) { }
        finally
        {
            if (collection != null) { try { Marshal.ReleaseComObject(collection); } catch (Exception) { } }
            if (enumerator != null) { try { Marshal.ReleaseComObject(enumerator); } catch (Exception) { } }
        }
        return output.ToString();
    }

    private static bool SetDefaultAudioDevice(string deviceId)
    {
        if (String.IsNullOrEmpty(deviceId)) return false;
        object client = null;
        try
        {
            client = new CPolicyConfigClient();
            IPolicyConfig config = client as IPolicyConfig;
            if (config == null) return false;
            bool ok = true;
            // 0=Console 1=Multimedia 2=Communications，与 Windows 设置切默认设备行为一致。
            for (int role = 0; role <= 2; role++)
            {
                if (config.SetDefaultEndpoint(deviceId, role) != 0) ok = false;
            }
            return ok;
        }
        catch (Exception)
        {
            return false;
        }
        finally
        {
            if (client != null) { try { Marshal.ReleaseComObject(client); } catch (Exception) { } }
        }
    }

    private static int GetBrightness()
    {
        try
        {
            using (var searcher = new ManagementObjectSearcher("root\\wmi", "SELECT CurrentBrightness FROM WmiMonitorBrightness"))
            {
                foreach (ManagementObject item in searcher.Get())
                {
                    object value = item["CurrentBrightness"];
                    if (value != null) return Convert.ToInt32(value);
                }
            }
        }
        catch (Exception) { }
        return -1;
    }

    private static bool SetBrightness(int value)
    {
        try
        {
            using (var searcher = new ManagementObjectSearcher("root\\wmi", "SELECT * FROM WmiMonitorBrightnessMethods"))
            {
                foreach (ManagementObject item in searcher.Get())
                {
                    item.InvokeMethod("WmiSetBrightness", new object[] { 1u, (byte)value });
                    return true;
                }
            }
        }
        catch (Exception) { }
        return false;
    }

    private static string QuickStatusLine()
    {
        bool muted;
        int volume = GetAudioVolume(out muted);
        int brightness = GetBrightness();
        int battery = -1;
        int charging = 0;
        SYSTEM_POWER_STATUS power = new SYSTEM_POWER_STATUS();
        if (GetSystemPowerStatus(out power))
        {
            if (power.BatteryLifePercent != 255) battery = power.BatteryLifePercent;
            if (power.ACLineStatus == 1 || (power.BatteryFlag & 8) != 0) charging = 1;
        }
        return string.Format("Q\t{0}\t{1}\t{2}\t{3}\t{4}\t{5}\n",
            volume, muted ? 1 : 0, brightness, battery, charging, -1);
    }

    private static bool FocusWindow(string value)
    {
        long raw;
        if (!long.TryParse(value, out raw) || raw == 0) return false;
        return FocusWindowHandle(new IntPtr(raw));
    }

    // 打开 Windows 原生“属性”对话框。快捷方式路径会显示快捷方式属性；
    // 传入目标 exe 时与资源管理器右键“属性”一致。
    // ProcessStartInfo 的 "properties" verb 对 exe 无效，必须走 Shell 的
    // SHObjectProperties（SHOP_FILEPATH = 2）。属性页是 modeless 的，
    // helper 进程必须保持并泵消息，否则进程一退出对话框就会消失。
    private static bool ShowFileProperties(string path)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(path) || !File.Exists(path)) return false;
            if (!SHObjectProperties(IntPtr.Zero, 2, path, null)) return false;
            uint pid = (uint)Process.GetCurrentProcess().Id;
            bool seen = false;
            long started = Environment.TickCount;
            while (true)
            {
                bool open = HasVisibleWindowOfProcess(pid);
                if (open) seen = true;
                if (seen && !open) break;
                long elapsed = Environment.TickCount - started;
                if (!seen && elapsed > 5000) break;
                if (elapsed > 90000) break;
                System.Windows.Forms.Application.DoEvents();
                System.Threading.Thread.Sleep(40);
            }
            return true;
        }
        catch (Exception) { return false; }
    }

    // Explorer 的桌面图标视图通常挂在 Progman 下；启用壁纸轮播时
    // 可能被移到某个 WorkerW 子窗口，因此找不到时再枚举顶层 WorkerW。
    private static IntPtr FindDesktopView()
    {
        IntPtr progman = FindWindow("Progman", null);
        IntPtr view = FindWindowEx(progman, IntPtr.Zero, "SHELLDLL_DefView", null);
        if (view != IntPtr.Zero) return view;
        IntPtr found = IntPtr.Zero;
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
        {
            IntPtr child = FindWindowEx(hWnd, IntPtr.Zero, "SHELLDLL_DefView", null);
            if (child != IntPtr.Zero) { found = child; return false; }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    // Explorer 的“显示桌面图标”状态保存在 HideIcons（0=显示，1=隐藏）。
    // 不能看 SHELLDLL_DefView 的 IsWindowVisible：隐藏图标后 DefView 仍然可见。
    private static bool DesktopIconsVisible()
    {
        try
        {
            object value = Microsoft.Win32.Registry.GetValue(
                @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced",
                "HideIcons", 0);
            return value == null || Convert.ToInt32(value) == 0;
        }
        catch (Exception) { return true; }
    }

    // 0x7402 是 Explorer 桌面“显示桌面图标”菜单命令，切换时不需要重启 Explorer。
    private static bool ToggleDesktopIcons()
    {
        IntPtr view = FindDesktopView();
        if (view == IntPtr.Zero) return false;
        SendMessage(view, 0x0111, (IntPtr)0x7402, IntPtr.Zero);
        return true;
    }

    private static bool SetDesktopIconsVisible(bool visible)
    {
        if (DesktopIconsVisible() == visible) return true;
        return ToggleDesktopIcons();
    }

    // 快速判断某点是否落在桌面根窗口上：只做命中测试与祖先遍历，不调用 UIA。
    // 双击监听的第一击必须用它，避免 UIA 延迟把第二击吞掉。
    private static bool IsDesktopRootPoint(int x, int y)
    {
        POINT point;
        point.X = x;
        point.Y = y;
        IntPtr hWnd = WindowFromPoint(point);
        if (hWnd == IntPtr.Zero) return false;
        IntPtr root = hWnd;
        IntPtr current = hWnd;
        for (int i = 0; i < 16 && current != IntPtr.Zero; i++)
        {
            root = current;
            current = GetParent(current);
        }
        string rootClass = WindowClass(root);
        return rootClass == "Progman" || rootClass == "WorkerW";
    }

    // 双击监听：只有落在桌面空白处才切换图标；点桌面图标本身应让 Explorer 打开它。
    // 用 UI Automation 判断光标下是否是 ListItem（图标），避免误触。
    private static bool IsDesktopEmptyPoint(int x, int y)
    {
        // 不能只看祖先里有没有 SysListView32：文件资源管理器（此电脑/文件夹）
        // 的文件列表也是 SysListView32，双击红色内容区会误触“隐藏桌面图标”。
        // 只有顶层窗口是桌面 Progman/WorkerW 时才算桌面。
        if (!IsDesktopRootPoint(x, y)) return false;
        try
        {
            AutomationElement element = AutomationElement.FromPoint(new System.Windows.Point(x, y));
            if (element == null) return false;
            // FromPoint 可能返回图标内部的 Text/Image 子元素，需要向上找几层，
            // 命中 ListItem / DataItem 就说明点到了桌面图标，不能切换。
            AutomationElement elementNode = element;
            for (int i = 0; i < 5 && elementNode != null; i++)
            {
                object controlType = elementNode.GetCurrentPropertyValue(AutomationElement.ControlTypeProperty, true);
                if (controlType is ControlType)
                {
                    ControlType type = (ControlType)controlType;
                    if (type == ControlType.ListItem || type == ControlType.DataItem) return false;
                }
                elementNode = TreeWalker.ControlViewWalker.GetParent(elementNode);
            }
        }
        catch (Exception) { return false; }
        return true;
    }

    private static void DeskIconsWatch(string parentPidValue)
    {
        uint parentPid = ParsePid(parentPidValue);
        int comResult = CoInitializeEx(IntPtr.Zero, 2);
        try
        {
            bool pressed = false;
            int ticks = 0;
            int lastClickAt = 0;
            POINT lastPoint = new POINT();
            // 双击标题栏最大化/还原时，窗口会在两次点击之间移动或缩小，
            // 第二击读到的位置可能已经变成桌面。只有两次点击都落在桌面空白处才切换。
            bool lastClickWasDesktop = false;
            uint doubleClickTime = GetDoubleClickTime();
            int doubleClickX = Math.Max(4, GetSystemMetrics(36) / 2); // SM_CXDOUBLECLK
            int doubleClickY = Math.Max(4, GetSystemMetrics(37) / 2); // SM_CYDOUBLECLK
            while (true)
            {
                bool down = (GetAsyncKeyState(0x01) & 0x8000) != 0; // VK_LBUTTON
                if (down && !pressed)
                {
                    POINT point;
                    if (GetCursorPos(out point))
                    {
                        int now = Environment.TickCount;
                        bool doubleClick = lastClickAt != 0
                            && (now - lastClickAt) <= (int)doubleClickTime
                            && Math.Abs(point.X - lastPoint.X) <= doubleClickX
                            && Math.Abs(point.Y - lastPoint.Y) <= doubleClickY;
                        if (doubleClick)
                        {
                            lastClickAt = 0;
                            if (lastClickWasDesktop && IsDesktopEmptyPoint(point.X, point.Y))
                            {
                                if (ToggleDesktopIcons())
                                {
                                    // 输出给主进程写诊断日志：哪一刻因双击桌面切换了图标。
                                    Console.Out.WriteLine("T\t" + (DesktopIconsVisible() ? "1" : "0"));
                                    Console.Out.Flush();
                                }
                            }
                        }
                        else
                        {
                            lastClickAt = now;
                            lastPoint = point;
                            lastClickWasDesktop = IsDesktopRootPoint(point.X, point.Y);
                        }
                    }
                }
                pressed = down;
                ticks += 1;
                if (parentPid != 0 && ticks % 400 == 0)
                {
                    try { Process.GetProcessById((int)parentPid); }
                    catch (Exception) { return; }
                }
                System.Threading.Thread.Sleep(12);
            }
        }
        finally
        {
            if (comResult >= 0) CoUninitialize();
        }
    }

    private static ulong FiletimeToUlong(FILETIME time)
    {
        return ((ulong)time.High << 32) | time.Low;
    }

    private static ulong TotalNetworkBytes()
    {
        ulong total = 0;
        try
        {
            foreach (NetworkInterface adapter in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (adapter.OperationalStatus != OperationalStatus.Up) continue;
                if (adapter.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                try
                {
                    IPInterfaceStatistics stats = adapter.GetIPStatistics();
                    total += (ulong)stats.BytesReceived + (ulong)stats.BytesSent;
                }
                catch (Exception) { }
            }
        }
        catch (Exception) { }
        return total;
    }

    private static double MeasureDisplayFps(int durationMs)
    {
        try
        {
            int frames = 0;
            int start = Environment.TickCount;
            while (Environment.TickCount - start < durationMs)
            {
                if (DwmFlush() != 0) break;
                frames++;
            }
            int elapsed = Environment.TickCount - start;
            if (elapsed <= 0) return 0;
            return frames * 1000.0 / elapsed;
        }
        catch (Exception) { return 0; }
    }

    private static double ReadGpuUsage(ManagementObjectSearcher searcher)
    {
        if (searcher == null) return 0;
        try
        {
            double max = 0;
            using (ManagementObjectCollection results = searcher.Get())
            {
                foreach (ManagementBaseObject item in results)
                {
                    try
                    {
                        object value = item["UtilizationPercentage"];
                        if (value == null) continue;
                        double current = Convert.ToDouble(value);
                        if (current > max) max = current;
                    }
                    catch (Exception) { }
                }
            }
            return Math.Round(Math.Max(0, Math.Min(100, max)));
        }
        catch (Exception) { return 0; }
    }

    // 监听仍不进 Windows 通知库的自定义弹窗（微信等）；QQ 已改为直接读 Windows 通知，
    // 不再在这里跟踪 QQ 窗口。
    private static uint notifWatchParentPid = 0;
    private static List<IntPtr> notifWatchCandidates = new List<IntPtr>();

    private static string ClassNameOf(IntPtr hwnd)
    {
        StringBuilder builder = new StringBuilder(256);
        GetClassName(hwnd, builder, builder.Capacity);
        return builder.ToString();
    }

    private static string ProcessNameOf(uint pid)
    {
        try { return Process.GetProcessById((int)pid).ProcessName; }
        catch (Exception) { return ""; }
    }

    private static string ForegroundProcessName()
    {
        try
        {
            IntPtr foreground = GetForegroundWindow();
            if (foreground == IntPtr.Zero) return "";
            uint pid;
            GetWindowThreadProcessId(foreground, out pid);
            return ProcessNameOf(pid);
        }
        catch (Exception) { return ""; }
    }

    private static bool CollectNotificationWindow(IntPtr hwnd, IntPtr lParam)
    {
        try
        {
            bool visible = IsWindowVisible(hwnd);
            if (IsIconic(hwnd)) return true;
            RECT rect;
            if (!GetWindowRect(hwnd, out rect)) return true;
            if (rect.Left < -20000 || rect.Top < -20000) return true;
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            if (pid == 0 || pid == notifWatchParentPid) return true;
            int width = rect.Right - rect.Left;
            int height = rect.Bottom - rect.Top;
            string cls = ClassNameOf(hwnd);
            string proc = ProcessNameOf(pid).ToLowerInvariant();
            // QQ 已改为直接读 Windows 通知库（带账号级 launch），不再跟踪 QQ
            // 自定义/隐藏弹窗；notifwatch 只保留微信等仍不进库的应用。
            if (proc == "qq" || proc == "qqnt") return true;
            if (!visible) return true;
            bool messageApp = proc.Contains("wechat") || proc.Contains("weixin")
                || proc.Contains("telegram") || proc.Contains("dingtalk") || proc.Contains("feishu") || proc.Contains("lark");
            bool toastHost = cls.IndexOf("XamlExplorerHostIslandWindow", StringComparison.OrdinalIgnoreCase) >= 0
                || cls.IndexOf("Windows.UI.Core.CoreWindow", StringComparison.OrdinalIgnoreCase) >= 0
                || cls.IndexOf("ApplicationFrameWindow", StringComparison.OrdinalIgnoreCase) >= 0
                || cls.IndexOf("ToastChildWindow", StringComparison.OrdinalIgnoreCase) >= 0;
            // 消息应用的弹窗通常 300×80 左右；主窗口/聊天窗口更大，排除掉。
            if (messageApp && !toastHost)
            {
                if (width < 180 || width > 620 || height < 36 || height > 240) return true;
            }
            else
            {
                if (width < 120 || width > 760 || height < 36 || height > 400) return true;
            }
            if (!messageApp && !toastHost) return true;
            notifWatchCandidates.Add(hwnd);
        }
        catch (Exception) { }
        return true;
    }

    // UIA 在部分 Electron/Chromium 消息窗口上会长时间阻塞，所以每次读取都放在
    // 独立线程里并设超时；超时的窗口只记一次，后续直接用标题，不再反复卡住。
    private static readonly Dictionary<IntPtr, string[]> notifTextCache = new Dictionary<IntPtr, string[]>();
    private static readonly Dictionary<IntPtr, long> notifTextCacheAt = new Dictionary<IntPtr, long>();
    private static readonly HashSet<IntPtr> notifUiaBusy = new HashSet<IntPtr>();
    private const int NOTIF_UIA_TIMEOUT_MS = 900;

    private sealed class ChildTextBuffer
    {
        public List<string> Items = new List<string>();
        public bool Collect(IntPtr hWnd, IntPtr lParam)
        {
            try
            {
                string text = WindowText(hWnd).Trim();
                if (text.Length > 0 && text.Length < 500 && !Items.Contains(text)) Items.Add(text);
            }
            catch (Exception) { }
            return true;
        }
    }

    private sealed class UiaTextBox
    {
        public string[] Texts;
        public volatile bool Done;
    }

    private static bool IsGenericNotificationText(string value)
    {
        string text = (value == null ? "" : value).Trim().ToLowerInvariant();
        if (text.Length == 0) return true;
        if (text == "chrome legacy window" || text.IndexOf("chrome_widgetwin", StringComparison.Ordinal) >= 0) return true;
        if (text == "qq" || text == "微信" || text == "wechat" || text == "weixin") return true;
        if (text == "关闭" || text == "close" || text == "×" || text == "x") return true;
        return false;
    }

    private static string[] ReadUiaNames(IntPtr hwnd)
    {
        AutomationElement root = AutomationElement.FromHandle(hwnd);
        if (root == null) return null;
        List<string> names = new List<string>();
        try
        {
            // 用 TrueCondition 遍历整棵 UIA 树：QQ 弹窗的联系人/正文不一定
            // 是 Text/Button 控件，只按控件类型过滤会只剩 "Chrome Legacy Window"。
            AutomationElementCollection all = root.FindAll(TreeScope.Descendants, Condition.TrueCondition);
            int scanned = 0;
            foreach (AutomationElement element in all)
            {
                if (names.Count >= 18 || scanned >= 120) break;
                scanned++;
                try
                {
                    string name = element.Current.Name;
                    name = name == null ? "" : name.Trim();
                    if (name.Length > 0 && name.Length < 500 && !IsGenericNotificationText(name) && !names.Contains(name))
                    {
                        names.Add(name);
                    }
                }
                catch (Exception) { }
            }
        }
        catch (Exception) { }
        return names.ToArray();
    }

    private static string[] TryReadNotificationUia(IntPtr hwnd, long now)
    {
        lock (notifUiaBusy)
        {
            if (notifUiaBusy.Contains(hwnd)) return null;
            // 卡死的读取线程无法强制终止，最多保留 4 个，避免越积越多。
            if (notifUiaBusy.Count >= 4) return null;
            notifUiaBusy.Add(hwnd);
        }
        UiaTextBox box = new UiaTextBox();
        try
        {
            Thread worker = new Thread(() =>
            {
                try
                {
                    box.Texts = ReadUiaNames(hwnd);
                    // 即使调用方已经超时返回，也把结果缓存下来，下一轮直接复用。
                    if (box.Texts != null && box.Texts.Length > 0)
                    {
                        lock (notifTextCache)
                        {
                            notifTextCache[hwnd] = box.Texts;
                            notifTextCacheAt[hwnd] = DateTime.Now.Ticks / TimeSpan.TicksPerMillisecond;
                        }
                    }
                }
                catch (Exception) { box.Texts = null; }
                finally
                {
                    box.Done = true;
                    lock (notifUiaBusy) { notifUiaBusy.Remove(hwnd); }
                }
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            worker.Join(NOTIF_UIA_TIMEOUT_MS);
        }
        catch (Exception)
        {
            lock (notifUiaBusy) { notifUiaBusy.Remove(hwnd); }
        }
        return box.Done ? box.Texts : null;
    }

    private static List<string> ReadNotificationTexts(IntPtr hwnd, string title)
    {
        long now = DateTime.Now.Ticks / TimeSpan.TicksPerMillisecond;
        string[] cached = null;
        bool hasCache = false;
        lock (notifTextCache)
        {
            if (notifTextCache.TryGetValue(hwnd, out cached)
                && notifTextCacheAt.ContainsKey(hwnd)
                && now - notifTextCacheAt[hwnd] < 2000) hasCache = true;
        }
        if (hasCache && cached != null) return new List<string>(cached);

        List<string> texts = new List<string>();
        // 先读子窗口文本：原生消息弹窗通常能直接拿到正文，而且不会阻塞。
        ChildTextBuffer buffer = new ChildTextBuffer();
        try { EnumChildWindows(hwnd, buffer.Collect, IntPtr.Zero); }
        catch (Exception) { }
        if (buffer.Items.Count > 0)
        {
            texts.AddRange(buffer.Items);
        }
        // 用户要求不再为 QQ 发送者/正文做 UIA 探测：只保留窗口标题/子窗口文本，
        // 读不到就退回通用“新消息”，避免 watcher 被 UIA 拖慢。
        // 标题通常就是联系人/群名，放最前面；Chromium 的 "Chrome Legacy Window"
        // 是窗口壳的名字，不能当发送者。
        if (title.Length > 0 && !IsGenericNotificationText(title) && !texts.Contains(title)) texts.Insert(0, title);

        string[] result = texts.ToArray();
        lock (notifTextCache)
        {
            notifTextCache[hwnd] = result;
            notifTextCacheAt[hwnd] = now;
        }
        return texts;
    }

    private static string DumpQqToasts()
    {
        var output = new StringBuilder();
        try
        {
            var history = ToastNotificationManager.History.GetHistory("QQ");
            foreach (ToastNotification toast in history)
            {
                try
                {
                    string xml = toast.Content.GetXml();
                    string title, body, launch;
                    ExtractToastXml(xml, out title, out body, out launch);
                    if (!IsRealQqToast(title, body, launch)) continue;
                    output.Append("Q\t").Append(CleanField(toast.Group ?? "")).Append('\t')
                        .Append(CleanField(toast.Tag ?? "")).Append('\t').Append(title).Append('\t')
                        .Append(body).Append('\t').Append(launch).Append('\n');
                }
                catch (Exception) { }
            }
        }
        catch (Exception ex) { output.Append("E\t").Append(CleanField(ex.Message)).Append('\n'); }
        return output.ToString();
    }

    private static void RunQqToastWatch(string parentPidValue)
    {
        // QQ 的真实消息弹窗不在 wpndatabase 里，但会在 Windows 通知历史中留下
        // 完整的 toast（含 sender/正文/接收账号/ntqq-notification:// launch）。
        // 这里直接读 ToastNotificationManager.History，实时输出新增的真实 QQ 通知。
        uint parentPid = ParsePid(parentPidValue);
        HashSet<string> seen = new HashSet<string>();
        try
        {
            var history = ToastNotificationManager.History.GetHistory("QQ");
            foreach (ToastNotification toast in history)
            {
                try
                {
                    string xml = toast.Content.GetXml();
                    string title, body, launch;
                    ExtractToastXml(xml, out title, out body, out launch);
                    seen.Add(QqToastKey(toast, title, body, launch));
                }
                catch (Exception) { }
            }
        }
        catch (Exception) { }
        using (StreamWriter writer = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)))
        {
            int ticks = 0;
            while (true)
            {
                try
                {
                    var history = ToastNotificationManager.History.GetHistory("QQ");
                    foreach (ToastNotification toast in history)
                    {
                        try
                        {
                            string xml = toast.Content.GetXml();
                            string title, body, launch;
                            ExtractToastXml(xml, out title, out body, out launch);
                            string key = QqToastKey(toast, title, body, launch);
                            if (!seen.Add(key)) continue;
                            // 只输出真实 QQ 消息；测试/普通 toast 没有 externalCommand。
                            if (!IsRealQqToast(title, body, launch)) continue;
                            writer.Write("Q\t");
                            writer.Write(CleanField(toast.Group ?? ""));
                            writer.Write('\t');
                            writer.Write(CleanField(toast.Tag ?? ""));
                            writer.Write('\t');
                            writer.Write(title);
                            writer.Write('\t');
                            writer.Write(body);
                            writer.Write('\t');
                            writer.Write(launch);
                            writer.Write('\n');
                            writer.Flush();
                        }
                        catch (Exception) { }
                    }
                }
                catch (Exception) { }
                ticks++;
                if (ticks % 40 == 0)
                {
                    try
                    {
                        if (parentPid == 0) return;
                        Process.GetProcessById((int)parentPid);
                    }
                    catch (Exception) { return; }
                }
                Thread.Sleep(500);
            }
        }
    }

    private static string QqToastKey(ToastNotification toast, string title, string body, string launch)
    {
        return (toast.Group ?? "") + "|" + (toast.Tag ?? "") + "|" + title + "|" + body + "|" + (launch ?? "");
    }

    private static bool IsRealQqToast(string title, string body, string launch)
    {
        if (!Regex.IsMatch(launch ?? "", "^ntqq-notification://externalCommand(?:[?#]|$)", RegexOptions.IgnoreCase)) return false;
        // Lumen 调试期间通过 ToastNotifier 创建过的测试 toast，永远不进入通知组件。
        if ((title == "QQ 测试发送者" || title == "测试发送者")
            && (body == "QQ 测试消息" || body == "测试消息内容")) return false;
        return true;
    }

    private static void ExtractToastXml(string xml, out string title, out string body, out string launch)
    {
        title = "";
        body = "";
        launch = "";
        if (xml == null || xml.Length == 0) return;
        Match launchMatch = Regex.Match(xml, "<toast[^>]*\\blaunch=\"([^\"]*)\"", RegexOptions.IgnoreCase);
        if (launchMatch.Success) launch = CleanField(DecodeXml(launchMatch.Groups[1].Value));
        var parts = new List<string>();
        foreach (Match match in Regex.Matches(xml, "<text[^>]*>(.*?)</text>", RegexOptions.Singleline))
        {
            string text = Regex.Replace(match.Groups[1].Value, "<[^>]+>", " ");
            text = CleanField(DecodeXml(text));
            if (text.Length > 0) parts.Add(text);
        }
        if (parts.Count > 0) title = parts[0];
        if (parts.Count > 1)
        {
            var builder = new StringBuilder();
            for (int i = 1; i < parts.Count; i++)
            {
                if (builder.Length > 0) builder.Append(' ');
                builder.Append(parts[i]);
            }
            body = builder.ToString();
        }
    }

    private static void RunNotifWatch(string parentPidValue)
    {
        notifWatchParentPid = ParsePid(parentPidValue);
        using (StreamWriter writer = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)))
        {
            Dictionary<string, long> lastSeen = new Dictionary<string, long>();
            Dictionary<string, long> lastEmit = new Dictionary<string, long>();
            int ticks = 0;
            while (true)
            {
                notifWatchCandidates.Clear();
                EnumWindows(CollectNotificationWindow, IntPtr.Zero);
                long now = DateTime.Now.Ticks / TimeSpan.TicksPerMillisecond;
                foreach (IntPtr hwnd in notifWatchCandidates)
                {
                    try
                    {
                        uint pid;
                        GetWindowThreadProcessId(hwnd, out pid);
                        string proc = ProcessNameOf(pid);
                        bool messageProc = proc.ToLowerInvariant().Contains("wechat")
                            || proc.ToLowerInvariant().Contains("weixin") || proc.ToLowerInvariant().Contains("telegram")
                            || proc.ToLowerInvariant().Contains("dingtalk") || proc.ToLowerInvariant().Contains("feishu")
                            || proc.ToLowerInvariant().Contains("lark");
                        if (!messageProc) continue;
                        string title = WindowText(hwnd).Trim();
                        IntPtr owner = GetParent(hwnd);
                        List<string> texts = ReadNotificationTexts(hwnd, title);
                        string key = hwnd.ToString() + "|" + String.Join("|", texts.ToArray());
                        lastSeen[key] = now;
                        long last;
                        // 常驻的“新消息”壳不会自己关，完全“只推一次”会导致后续
                        // 消息永远收不到；这里改为同一窗口/文本最多 60 秒重推一次，
                        // 既不会像 9 秒冷却那样每 10 秒刷屏，也不会彻底静默。
                        if (lastEmit.TryGetValue(key, out last) && now - last < 60000) continue;
                        lastEmit[key] = now;
                        writer.Write("T\t");
                        writer.Write(hwnd.ToString());
                        writer.Write('\t');
                        writer.Write(pid.ToString());
                        writer.Write('\t');
                        writer.Write(owner.ToInt64().ToString());
                        writer.Write('\t');
                        writer.Write(proc.Replace('\t', ' ').Replace('\n', ' '));
                        foreach (string text in texts)
                        {
                            writer.Write('\t');
                            writer.Write(text.Replace('\t', ' ').Replace('\n', ' '));
                        }
                        writer.Write('\n');
                        writer.Flush();
                    }
                    catch (Exception) { }
                }
                ticks++;
                if (ticks % 40 == 0)
                {
                    List<string> stale = new List<string>();
                    foreach (KeyValuePair<string, long> pair in lastSeen)
                    {
                        if (now - pair.Value > 15000) stale.Add(pair.Key);
                    }
                    foreach (string key in stale)
                    {
                        lastSeen.Remove(key);
                        lastEmit.Remove(key);
                    }
                    List<IntPtr> staleHwnd = new List<IntPtr>();
                    lock (notifTextCache)
                    {
                        foreach (KeyValuePair<IntPtr, long> pair in notifTextCacheAt)
                        {
                            if (now - pair.Value > 20000) staleHwnd.Add(pair.Key);
                        }
                        foreach (IntPtr hWnd in staleHwnd)
                        {
                            notifTextCache.Remove(hWnd);
                            notifTextCacheAt.Remove(hWnd);
                        }
                    }
                    try
                    {
                        if (notifWatchParentPid == 0) return;
                        Process.GetProcessById((int)notifWatchParentPid);
                    }
                    catch (Exception) { return; }
                }
                System.Threading.Thread.Sleep(800);
            }
        }
    }

    private static uint focusPidTargetPid = 0;
    private static IntPtr focusPidTarget = IntPtr.Zero;
    private static long focusPidScore = long.MinValue;

    private static bool FocusProcessPid(string value)
    {
        uint pid = ParsePid(value);
        if (pid == 0) return false;
        focusPidTargetPid = pid;
        focusPidTarget = IntPtr.Zero;
        focusPidScore = long.MinValue;
        try { EnumWindows(CollectFocusPidWindow, IntPtr.Zero); } catch (Exception) { }
        // 对 QQ/微信只用“SW_RESTORE + 前台”这套轻流程；AttachThreadInput/SetFocus
        // 会让 QQ 的 UI 线程卡住，外部 SW_SHOW 隐藏窗口会让聊天区白屏。
        // 只有隐藏窗口时返回 false，让渲染层改点托盘图标，由应用自己还原。
        if (focusPidTarget != IntPtr.Zero)
        {
            RestoreMinimizedWindow(focusPidTarget);
            System.Threading.Thread.Sleep(120);
            // 必须确认真实可见：微信隐藏到托盘时 SW_RESTORE 可能“调用成功”但窗口没出来，
            // 不能据此返回成功，否则渲染层不会再走托盘点击。
            return IsWindowVisible(focusPidTarget) && !IsIconic(focusPidTarget);
        }
        return false;
    }

    // 直接点击通知弹窗本身：QQ/微信的弹窗属于“收到消息的那个账号”，
    // 点它等于用户点通知，应用会打开对应会话，也不会把多个 QQ 账号一起弹出来。
    private static bool ClickWindowCenter(string value)
    {
        long parsed;
        if (!long.TryParse(value, out parsed) || parsed <= 0) return false;
        IntPtr hwnd = new IntPtr(parsed);
        try
        {
            // 只点仍然可见的提示框。绝不能把已消失/隐藏的弹窗重新 ShowWindow，
            // 否则 QQ 的原生卡片会被我们“复活”并永远留在右下角。
            if (!IsWindow(hwnd) || !IsWindowVisible(hwnd) || IsIconic(hwnd)) return false;
            RECT rect;
            if (!GetWindowRect(hwnd, out rect)) return false;
            int width = rect.Right - rect.Left;
            int height = rect.Bottom - rect.Top;
            if (width < 40 || height < 20) return false;
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            POINT original;
            bool hasOriginal = GetCursorPos(out original);
            SetCursorPos(rect.Left + width / 2, rect.Top + height / 2);
            System.Threading.Thread.Sleep(80);
            mouse_event(0x0002, 0, 0, 0, 0);
            System.Threading.Thread.Sleep(60);
            mouse_event(0x0004, 0, 0, 0, 0);
            // 点完必须看到该进程的主窗口/聊天窗口真的出现，否则让渲染层走托盘兜底。
            for (int i = 0; i < 10; i++)
            {
                System.Threading.Thread.Sleep(120);
                if (pid != 0 && HasVisibleMainWindow(pid)) break;
            }
            bool opened = pid != 0 && HasVisibleMainWindow(pid);
            if (opened) RestorePidMinimizedWindows(pid);
            if (hasOriginal) SetCursorPos(original.X, original.Y);
            return opened;
        }
        catch (Exception) { return false; }
    }

    private static bool CollectFocusPidWindow(IntPtr hWnd, IntPtr lParam)
    {
        uint pid;
        GetWindowThreadProcessId(hWnd, out pid);
        if (pid != focusPidTargetPid) return true;
        long exStyle = GetWindowLongPtr(hWnd, GWL_EXSTYLE).ToInt64();
        if ((exStyle & WS_EX_TOOLWINDOW) == WS_EX_TOOLWINDOW) return true;
        if ((exStyle & WS_EX_NOACTIVATE) == WS_EX_NOACTIVATE) return true;
        if (GetParent(hWnd) != IntPtr.Zero) return true;
        RECT rect;
        if (!GetWindowRect(hWnd, out rect)) return true;
        bool iconic = IsIconic(hWnd);
        if (!iconic && (rect.Left <= -10000 || rect.Top <= -10000)) return true;
        int width = rect.Right - rect.Left;
        int height = rect.Bottom - rect.Top;
        if (iconic) {
            WINDOWPLACEMENT placement = new WINDOWPLACEMENT();
            placement.length = Marshal.SizeOf(typeof(WINDOWPLACEMENT));
            if (!GetWindowPlacement(hWnd, ref placement)) return true;
            width = placement.rcNormalPosition.Right - placement.rcNormalPosition.Left;
            height = placement.rcNormalPosition.Bottom - placement.rcNormalPosition.Top;
        }
        // 通知弹窗本身也是小窗口；聚焦进程时优先选主窗口/聊天窗口，避免只把弹窗点亮。
        if (width < 360 || height < 260) return true;
        if (GetWindowTextLength(hWnd) < 1) return true;
        bool visible = IsWindowVisible(hWnd);
        // 真正隐藏到托盘的窗口不能外部 SW_SHOW：QQ 的 Chromium 聊天区会白屏假死。
        // 这种窗口交给渲染层点托盘图标，由 QQ 自己还原。
        if (!visible && !iconic) return true;
        long score = (visible ? 1099511627776L : 0)
            + (long)Math.Min(width, 4000) * Math.Min(height, 4000);
        if (score > focusPidScore)
        {
            focusPidScore = score;
            focusPidTarget = hWnd;
        }
        return true;
    }

    private static volatile string TemperatureValues = "\t\t\t\t";
    private static int TemperatureInterval = 5000;
    private static string SampleHardwareTemperatures() { return TemperatureSensors.Sample(); }
    private static void ReadHardwareTemperatures()
    {
        while (true)
        {
            try { TemperatureValues = TemperatureSensors.Sample(); } catch (Exception) { TemperatureValues = "\t\t\t\t"; }
            Thread.Sleep(TemperatureInterval);
        }
    }

    // P fps cpu gpu mem net cpuTemp gpuTemp diskTemp memTemp temperatureSource (tab separated).
    private static void PerfWatch(string parentPidValue, int interval, int temperatureInterval, bool temperaturesEnabled)
    {
        uint parentPid = ParsePid(parentPidValue);
        TemperatureInterval = temperatureInterval;
        if (temperaturesEnabled) {
            var temperatureThread = new Thread(ReadHardwareTemperatures);
            temperatureThread.IsBackground = true;
            temperatureThread.Start();
        }
        ManagementObjectSearcher gpuSearcher = null;
        try
        {
            gpuSearcher = new ManagementObjectSearcher(
                "SELECT UtilizationPercentage FROM Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine WHERE Name LIKE '%engtype_3D%'");
        }
        catch (Exception) { }
        using (StreamWriter writer = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)))
        {
            ulong previousIdle = 0;
            ulong previousTotal = 0;
            ulong previousNet = 0;
            int previousNetAt = 0;
            bool primed = false;
            int ticks = 0;
            while (true)
            {
                int started = Environment.TickCount;
                double cpu = 0;
                FILETIME idleTime, kernelTime, userTime;
                if (GetSystemTimes(out idleTime, out kernelTime, out userTime))
                {
                    ulong idle = FiletimeToUlong(idleTime);
                    ulong total = FiletimeToUlong(kernelTime) + FiletimeToUlong(userTime);
                    if (primed)
                    {
                        ulong deltaTotal = total - previousTotal;
                        ulong deltaIdle = idle - previousIdle;
                        if (deltaTotal > 0) cpu = Math.Round((deltaTotal - deltaIdle) * 100.0 / deltaTotal);
                    }
                    previousIdle = idle;
                    previousTotal = total;
                }
                MEMORYSTATUSEX memory = new MEMORYSTATUSEX();
                memory.dwLength = (uint)Marshal.SizeOf(typeof(MEMORYSTATUSEX));
                double memoryPercent = 0;
                if (GlobalMemoryStatusEx(ref memory)) memoryPercent = memory.dwMemoryLoad;
                ulong net = TotalNetworkBytes();
                double netRate = 0;
                if (primed && previousNetAt != 0)
                {
                    int elapsed = Environment.TickCount - previousNetAt;
                    if (elapsed > 0) netRate = Math.Max(0, (double)(net - previousNet) * 1000 / elapsed);
                }
                previousNet = net;
                previousNetAt = Environment.TickCount;
                double gpu = ReadGpuUsage(gpuSearcher);
                double fps = MeasureDisplayFps(360);
                writer.Write("P\t");
                writer.Write(Math.Round(fps));
                writer.Write('\t');
                writer.Write((long)Math.Round(cpu));
                writer.Write('\t');
                writer.Write((long)gpu);
                writer.Write('\t');
                writer.Write((long)Math.Round(memoryPercent));
                writer.Write('\t');
                writer.Write((long)Math.Round(netRate));
                writer.Write('\t');
                writer.Write(TemperatureValues);
                writer.Write('\n');
                writer.Flush();
                primed = true;
                ticks++;
                if (parentPid != 0 && ticks % 10 == 0)
                {
                    try { Process.GetProcessById((int)parentPid); }
                    catch (Exception) { return; }
                }
                int elapsedTotal = Environment.TickCount - started;
                System.Threading.Thread.Sleep(Math.Max(240, interval - elapsedTotal));
            }
        }
    }

    // 给应用的每个顶层窗口发 WM_CLOSE，等价于逐一点击窗口右上角关闭。
    // 不能对 exe 用 taskkill：多数应用（Windows 11 记事本、Store 应用等）
    // 不带 /F 无法结束，而 /F 又会跳过保存/退出确认。
    private static string CloseWindows(string handles)
    {
        int closed = 0;
        foreach (string raw in String.IsNullOrWhiteSpace(handles) ? new string[0] : handles.Split(','))
        {
            long value;
            if (!long.TryParse(raw.Trim(), out value) || value == 0) continue;
            IntPtr hwnd = new IntPtr(value);
            // 不能给隐藏窗口发 WM_CLOSE：微信/QQ 的托盘辅助窗、CEF 宿主窗收到关闭
            // 消息后主界面会卡死，而且进程不会退出。只关闭用户能看到的窗口。
            if (!IsWindow(hwnd) || !IsWindowVisible(hwnd)) continue;
            if (PostMessage(hwnd, 0x0010, IntPtr.Zero, IntPtr.Zero)) closed++;
        }
        return closed.ToString();
    }

    // 任务管理器等系统级工具会拒绝 WM_CLOSE / 最小化（常以更高完整性运行）。
    // “关闭”对它们改为隐藏窗口：进程保留，但窗口从屏幕消失，可再次从 Dock 唤起。
    private static string HideWindows(string handles)
    {
        int hidden = 0;
        foreach (string raw in String.IsNullOrWhiteSpace(handles) ? new string[0] : handles.Split(','))
        {
            long value;
            if (!long.TryParse(raw.Trim(), out value) || value == 0) continue;
            IntPtr hwnd = new IntPtr(value);
            try
            {
                if (!IsWindow(hwnd)) continue;
                ShowWindow(hwnd, SW_HIDE);
                if (!IsWindowVisible(hwnd)) hidden++;
            }
            catch (Exception) { }
        }
        return hidden.ToString();
    }

    private static bool HasVisibleWindowOfProcess(uint pid)
    {
        bool found = false;
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
        {
            uint windowPid;
            GetWindowThreadProcessId(hWnd, out windowPid);
            if (windowPid == pid && IsWindowVisible(hWnd))
            {
                RECT rect;
                if (GetWindowRect(hWnd, out rect) && rect.Right > rect.Left && rect.Bottom > rect.Top)
                {
                    found = true;
                    return false;
                }
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    private static string ExtractIconBase64(string path)
    {
        if (string.IsNullOrWhiteSpace(path)) return "";
        int comResult = CoInitializeEx(IntPtr.Zero, 2);
        try
        {
            Guid iid = typeof(IShellItemImageFactory).GUID;
            IShellItemImageFactory factory = null;
            if (SHCreateItemFromParsingName(path, IntPtr.Zero, ref iid, out factory) != 0 || factory == null) return "";
            SIZE size = new SIZE();
            size.cx = 256;
            size.cy = 256;
            IntPtr bitmapHandle = IntPtr.Zero;
            if (factory.GetImage(size, SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK, out bitmapHandle) != 0
                || bitmapHandle == IntPtr.Zero) return "";
            try
            {
                BITMAP source = new BITMAP();
                if (GetObject(bitmapHandle, Marshal.SizeOf(typeof(BITMAP)), out source) == 0) return "";
                int width = source.bmWidth;
                int height = source.bmHeight;
                if (width <= 0 || height <= 0) return "";
                using (Bitmap bitmap = new Bitmap(width, height, PixelFormat.Format32bppArgb))
                {
                    Rectangle rect = new Rectangle(0, 0, width, height);
                    BitmapData data = bitmap.LockBits(rect, ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
                    try
                    {
                        BITMAPINFO info = new BITMAPINFO();
                        info.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER));
                        info.bmiHeader.biWidth = width;
                        info.bmiHeader.biHeight = -height;
                        info.bmiHeader.biPlanes = 1;
                        info.bmiHeader.biBitCount = 32;
                        IntPtr dc = CreateCompatibleDC(IntPtr.Zero);
                        IntPtr previous = SelectObject(dc, bitmapHandle);
                        GetDIBits(dc, bitmapHandle, 0, (uint)height, data.Scan0, ref info, 0);
                        SelectObject(dc, previous);
                        DeleteDC(dc);
                    }
                    finally
                    {
                        bitmap.UnlockBits(data);
                    }
                    using (MemoryStream stream = new MemoryStream())
                    {
                        bitmap.Save(stream, ImageFormat.Png);
                        return Convert.ToBase64String(stream.ToArray());
                    }
                }
            }
            finally
            {
                DeleteObject(bitmapHandle);
            }
        }
        catch (Exception) { }
        finally
        {
            if (comResult >= 0) CoUninitialize();
        }
        return "";
    }

    private static bool IsTraySensitiveProcess(string name)
    {
        return System.Text.RegularExpressions.Regex.IsMatch(name ?? "", @"^(QQ|QQNT|Weixin|WeChat|BaiduNetdisk)(\.exe)?$", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
    }

    private static int MinimizeWindowsByHandle(string handles)
    {
        int count = 0;
        var seen = new HashSet<long>();
        foreach (string item in (handles ?? "").Split(','))
        {
            long raw;
            if (!Int64.TryParse(item, out raw) || raw <= 0 || !seen.Add(raw)) continue;
            IntPtr hwnd = new IntPtr(raw);
            if (!IsWindow(hwnd) || !IsWindowVisible(hwnd) || IsCloakedWindow(hwnd) || IsIconic(hwnd)) continue;
            ShowWindow(hwnd, SW_MINIMIZE);
            count++;
        }
        return count;
    }

    private static bool FocusWindowHandle(IntPtr hWnd)
    {
        if (hWnd == IntPtr.Zero || !IsWindow(hWnd) || IsCloakedWindow(hWnd)) return false;
        try
        {
            uint ownerPid;
            GetWindowThreadProcessId(hWnd, out ownerPid);
            string ownerName = "";
            try { using (var ownerProcess = Process.GetProcessById((int)ownerPid)) ownerName = ownerProcess.ProcessName; } catch (Exception) { }
            if (!IsWindowVisible(hWnd) && (IsLifecycleSurface(hWnd, ownerPid) || IsTraySensitiveProcess(ownerName))) return false;
            if (IsIconic(hWnd)) ShowWindow(hWnd, SW_RESTORE);
            else ShowWindow(hWnd, SW_SHOW);
            SetWindowPos(hWnd, IntPtr.Zero, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_SHOWWINDOW);
            IntPtr foreground = GetForegroundWindow();
            uint foregroundPid;
            int foregroundThread = foreground != IntPtr.Zero
                ? (int)GetWindowThreadProcessId(foreground, out foregroundPid) : 0;
            uint targetPid;
            int targetThread = (int)GetWindowThreadProcessId(hWnd, out targetPid);
            int currentThread = GetCurrentThreadId();
            bool foregroundAttached = false;
            bool targetAttached = false;
            if (foregroundThread != 0 && foregroundThread != currentThread)
            {
                foregroundAttached = AttachThreadInput(currentThread, foregroundThread, true);
            }
            if (targetThread != 0 && targetThread != currentThread)
            {
                targetAttached = AttachThreadInput(currentThread, targetThread, true);
            }
            try
            {
                BringWindowToTop(hWnd);
                SetFocus(hWnd);
                if (!SetForegroundWindow(hWnd))
                {
                    keybd_event(VK_MENU, 0, 0, 0);
                    keybd_event(VK_MENU, 0, KEYEVENTF_KEYUP, 0);
                    if (!SetForegroundWindow(hWnd)) SwitchToThisWindow(hWnd, true);
                }
            }
            finally
            {
                if (targetAttached) AttachThreadInput(currentThread, targetThread, false);
                if (foregroundAttached) AttachThreadInput(currentThread, foregroundThread, false);
            }
            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }
}
