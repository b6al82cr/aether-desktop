using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class LumenWin32
{
    private const int GwlExStyle = -20;
    private const long WsExToolWindow = 0x80L;
    private const long WsExAppWindow = 0x40000L;
    private const long WsExTopmost = 0x8L;
    private const int HwndBottom = 1;
    private const int HwndTopmost = -1;
    private const int SwHide = 0;
    private const int SwShow = 5;
    private const string WatcherPidFile = "lumen-taskbar-watch.pid";
    private const string HideFlagFile = "lumen-taskbar-hide.flag";

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
    private static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")]
    private static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hWnd, StringBuilder text, int count);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int cmd);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr LoadCursor(IntPtr hInstance, int cursor);

    [DllImport("user32.dll")]
    private static extern IntPtr CopyIcon(IntPtr hIcon);

    [DllImport("user32.dll")]
    private static extern bool SetSystemCursor(IntPtr hcur, uint id);

    [DllImport("user32.dll")]
    private static extern bool SystemParametersInfo(uint action, uint param, IntPtr value, uint winIni);

    private const int IdcArrow = 32512;
    private const uint OcrAppStarting = 32650;
    private const uint SpiSetCursors = 0x0057;

    [DllImport("user32.dll",CharSet=CharSet.Unicode)] private static extern IntPtr FindWindow(string cls,string title);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] private static extern IntPtr GetProp(IntPtr hwnd,string name);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] private static extern IntPtr RemoveProp(IntPtr hwnd,string name);
    [DllImport("user32.dll")] private static extern bool SetLayeredWindowAttributes(IntPtr hwnd,uint color,byte alpha,uint flags);

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    private static bool hideTaskbar = false;

    private static void Main(string[] args)
    {
        if (args.Length < 1)
        {
            // 由 Explorer 启动时没有参数：作为任务栏守护进程运行。
            RunTaskbarWatcher();
            return;
        }

        string mode = args[0].ToLowerInvariant();

        if (mode == "taskbar")
        {
            hideTaskbar = args.Length > 1 && args[1].ToLowerInvariant() == "hide";
            EnumWindows(VisitTaskbar, IntPtr.Zero);
            return;
        }

        if (mode == "taskbarwatch")
        {
            RunTaskbarWatcher();
            return;
        }

        // 把系统“Working in Background”光标（鼠标旁蓝色圆圈）临时换成普通箭头。
        // Aether 的透明窗口与任务栏操作会让 Explorer 频繁切到这个系统光标，
        // 用户反馈闪烁刺眼；恢复时只需重新加载注册表中的指针方案。
        if (mode == "cursorquiet")
        {
            SetQuietCursor(args.Length > 1 && args[1].ToLowerInvariant() == "on");
            return;
        }

        // 显式置顶：Electron 的 setAlwaysOnTop 在窗口被手工改过扩展样式后
        // 可能只更新内部状态、不真正写 WS_EX_TOPMOST，这里直接从原生侧兜底。
        if (mode == "top")
        {
            long target;
            if (args.Length < 2 || !long.TryParse(args[1], out target) || target == 0) return;
            SetWindowPos(new IntPtr(target), new IntPtr(HwndTopmost), 0, 0, 0, 0, 0x0013u);
            return;
        }

        string handleValue = mode == "tool" && args.Length > 1 ? args[1] : args[0];
        long value;
        if (!long.TryParse(handleValue, out value) || value == 0) return;

        IntPtr hwnd = new IntPtr(value);
        long style = GetWindowLongPtr(hwnd, GwlExStyle).ToInt64();
        bool wasTopmost = (style & WsExTopmost) == WsExTopmost;
        style = (style | WsExToolWindow) & ~WsExAppWindow;
        SetWindowLongPtr(hwnd, GwlExStyle, new IntPtr(style));
        if (mode == "tool") return;
        // HWND_BOTTOM 会让 topmost 窗口丢掉 WS_EX_TOPMOST。Dock 的延迟置底
        // 如果撞上重新置顶，窗口会悄悄失去顶层属性，主进程却仍以为它在最上面，
        // 之后就被普通窗口盖住。这里只把窗口放到原层级最底部，保留置顶状态。
        SetWindowPos(hwnd, new IntPtr(HwndBottom), 0, 0, 0, 0, 0x0013u);
        if (wasTopmost) SetWindowPos(hwnd, new IntPtr(HwndTopmost), 0, 0, 0, 0, 0x0013u);
    }

    private static void RunTaskbarWatcher()
    {
        uint processId = ReadWatchedProcessId();
        if (processId == 0) return;

        // Explorer 在应用启动/关闭、切换前台时会把任务栏重新显示出来；
        // 一次性的 SW_HIDE 会留下几秒“任务栏突然冒出”的空窗。只要 Lumen 还活着，
        // 并且隐藏标志仍存在，就持续把任务栏压回去；关闭隐藏开关时标志会被删除。
        while (ProcessAlive(processId))
        {
            RecoverAbandonedQuietSurface(false);
            if (HideFlagExists())
            {
                // Quiet UIA access keeps the hide flag: pausing must never show the shell.
                if (QuietAccessActive()) { Thread.Sleep(50); continue; }
                hideTaskbar = true;
                EnumWindows(VisitTaskbar, IntPtr.Zero);
            }
            else if (hideTaskbar)
            {
                hideTaskbar = false;
                EnumWindows(VisitTaskbar, IntPtr.Zero);
            }
            Thread.Sleep(350);
        }

        try { if (File.Exists(CursorQuietFlag())) SetQuietCursor(false); } catch (Exception) { }
        RecoverAbandonedQuietSurface(true);
        hideTaskbar = false;
        EnumWindows(VisitTaskbar, IntPtr.Zero);
        try
        {
            string temp = Environment.GetEnvironmentVariable("TEMP");
            if (!string.IsNullOrEmpty(temp)) File.Delete(Path.Combine(temp, HideFlagFile));
        }
        catch (Exception) { }
    }

    private static void RecoverAbandonedQuietSurface(bool parentExited)
    {
        foreach(string cls in new[]{"Shell_TrayWnd","NotifyIconOverflowWindow","TopLevelWindowForOverflowX","TopLevelWindowForOverflowXamlIsland"}) {
            IntPtr window=FindWindow(cls,null);
            if(window!=IntPtr.Zero) RecoverQuietWindow(window,parentExited);
        }
    }

    private static void RecoverQuietWindow(IntPtr tray,bool parentExited)
    {
        long owner=GetProp(tray,"LumenQuietOwner").ToInt64();
        if(owner<=0 || (!parentExited && ProcessAlive((uint)owner))) return;
        long original=GetProp(tray,"LumenQuietStyle").ToInt64()-1;
        if(original<0) return;
        ShowWindow(tray,SwHide);
        const long layered=0x80000;
        if((original&layered)!=0) {
            long flags=GetProp(tray,"LumenQuietFlags").ToInt64()-1;
            long alpha=GetProp(tray,"LumenQuietAlpha").ToInt64()-1;
            long color=GetProp(tray,"LumenQuietColor").ToInt64()-1;
            SetLayeredWindowAttributes(tray,(uint)Math.Max(0,color),(byte)Math.Max(0,alpha),(uint)Math.Max(0,flags));
        } else {
            long current=GetWindowLongPtr(tray,GwlExStyle).ToInt64();
            SetWindowLongPtr(tray,GwlExStyle,new IntPtr(current&~layered));
        }
        ShowWindow(tray,SwHide);
        foreach(string key in new[]{"LumenQuietOwner","LumenQuietStyle","LumenQuietAlpha","LumenQuietColor","LumenQuietFlags"})RemoveProp(tray,key);
        try { File.Delete(Path.Combine(Path.GetTempPath(),"lumen-taskbar-quiet.flag")); } catch(Exception) { }
    }

    private static bool QuietAccessActive()
    {
        try {
            string file=Path.Combine(Path.GetTempPath(), "lumen-taskbar-quiet.flag");
            return File.Exists(file) && DateTime.UtcNow-File.GetLastWriteTimeUtc(file)<TimeSpan.FromSeconds(25);
        } catch (Exception) { return false; }
    }

    private static bool HideFlagExists()
    {
        try
        {
            string temp = Environment.GetEnvironmentVariable("TEMP");
            if (string.IsNullOrEmpty(temp)) return false;
            return File.Exists(Path.Combine(temp, HideFlagFile));
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static uint ReadWatchedProcessId()
    {
        try
        {
            string temp = Environment.GetEnvironmentVariable("TEMP");
            if (string.IsNullOrEmpty(temp)) return 0;
            string value = File.ReadAllText(Path.Combine(temp, WatcherPidFile)).Trim();
            return ParsePid(value);
        }
        catch (Exception)
        {
            return 0;
        }
    }

    private static bool ProcessAlive(uint processId)
    {
        try
        {
            Process.GetProcessById((int)processId);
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

    private static string CursorQuietFlag()
    {
        try { return Path.Combine(Path.GetTempPath(), "lumen-cursor-quiet.flag"); }
        catch (Exception) { return ""; }
    }

    private static void SetQuietCursor(bool on)
    {
        try
        {
            string flag = CursorQuietFlag();
            if (!on)
            {
                if (flag.Length == 0 || !File.Exists(flag)) return;
                try { File.Delete(flag); } catch (Exception) { }
                // 重新加载注册表中的指针方案，恢复系统原本的“启动中”光标。
                SystemParametersInfo(SpiSetCursors, 0, IntPtr.Zero, 0);
                return;
            }
            IntPtr arrow = LoadCursor(IntPtr.Zero, IdcArrow);
            IntPtr copy = arrow == IntPtr.Zero ? IntPtr.Zero : CopyIcon(arrow);
            if (copy != IntPtr.Zero) SetSystemCursor(copy, OcrAppStarting);
            if (flag.Length > 0) { try { File.WriteAllText(flag, "1"); } catch (Exception) { } }
        }
        catch (Exception) { }
    }

    private static bool VisitTaskbar(IntPtr hWnd, IntPtr lParam)
    {
        var className = new StringBuilder(64);
        GetClassName(hWnd, className, className.Capacity);
        string name = className.ToString();
        if (name != "Shell_TrayWnd" && name != "Shell_SecondaryTrayWnd") return true;

        // 只在可见性真的需要变化时调用 ShowWindow。守护进程每 350ms 扫描一次，
        // 对已经隐藏的任务栏重复 SW_HIDE 会持续惊动 Explorer，导致系统“启动中”
        // 光标（鼠标旁蓝色圆圈）频繁闪烁。
        if (hideTaskbar)
        {
            if (IsWindowVisible(hWnd)) ShowWindow(hWnd, SwHide);
        }
        else if (!IsWindowVisible(hWnd))
        {
            ShowWindow(hWnd, SwShow);
        }
        return true;
    }
}
