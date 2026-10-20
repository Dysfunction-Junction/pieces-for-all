Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public class WinWatcherCore {
    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr OpenDesktop(string lpszDesktop, uint dwFlags, bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool CloseDesktop(IntPtr hDesktop);

    public delegate bool EnumDesktopWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool EnumDesktopWindows(IntPtr hDesktop, EnumDesktopWindowsProc lpfn, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    public static string GetWindowsJson() {
        IntPtr hDesk = OpenDesktop("Default", 0, false, 0x0140);
        if (hDesk == IntPtr.Zero) return "[]";

        var sbOut = new StringBuilder();
        sbOut.Append("[");
        bool first = true;

        EnumDesktopWindows(hDesk, (hWnd, lParam) => {
            if (IsWindowVisible(hWnd)) {
                StringBuilder sb = new StringBuilder(512);
                GetWindowText(hWnd, sb, 512);
                string title = sb.ToString().Trim();
                if (!string.IsNullOrEmpty(title) && 
                    title != "Program Manager" && 
                    title != "Windows Input Experience" && 
                    !title.StartsWith("TF_FloatingLangBar")) {
                    
                    uint pid = 0;
                    GetWindowThreadProcessId(hWnd, out pid);
                    string proc = "";
                    try {
                        proc = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName;
                    } catch {}

                    if (!first) sbOut.Append(",");
                    first = false;

                    string cleanTitle = title.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "").Replace("\n", " ");
                    sbOut.Append("{\"title\":\"").Append(cleanTitle).Append("\",\"process\":\"").Append(proc).Append("\",\"pid\":").Append(pid).Append("}");
                }
            }
            return true;
        }, IntPtr.Zero);

        CloseDesktop(hDesk);
        sbOut.Append("]");
        return sbOut.ToString();
    }
}
"@ -ErrorAction SilentlyContinue

[WinWatcherCore]::GetWindowsJson()
