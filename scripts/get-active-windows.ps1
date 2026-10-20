Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public class WinWatcherCore {
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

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

    private static bool IsValidTitle(string title) {
        if (string.IsNullOrWhiteSpace(title)) return false;
        if (title == "Program Manager" || 
            title == "Windows Input Experience" || 
            title.StartsWith("TF_FloatingLangBar") ||
            title == "MSCTFIME UI") {
            return false;
        }
        return true;
    }

    private static string EscapeJson(string s) {
        if (string.IsNullOrEmpty(s)) return "";
        var sb = new StringBuilder(s.Length + 16);
        foreach (char c in s) {
            switch (c) {
                case '\\': sb.Append("\\\\"); break;
                case '"':  sb.Append("\\\""); break;
                case '\n': case '\r': case '\t': sb.Append(' '); break;
                default:
                    if (c < 0x20) {
                        sb.AppendFormat("\\u{0:x4}", (int)c);
                    } else {
                        sb.Append(c);
                    }
                    break;
            }
        }
        return sb.ToString();
    }

    public static string GetWindowsJson() {
        var sbOut = new StringBuilder();
        sbOut.Append("[");
        bool first = true;
        var seenHwnds = new HashSet<IntPtr>();

        // 1. Explicitly check Foreground Window first to guarantee topmost active focus
        IntPtr fgWnd = GetForegroundWindow();
        if (fgWnd != IntPtr.Zero && IsWindowVisible(fgWnd)) {
            StringBuilder fgSb = new StringBuilder(512);
            GetWindowText(fgWnd, fgSb, 512);
            string fgTitle = fgSb.ToString().Trim();
            if (IsValidTitle(fgTitle)) {
                uint fgPid = 0;
                GetWindowThreadProcessId(fgWnd, out fgPid);
                string fgProc = "";
                try {
                    using (var proc = System.Diagnostics.Process.GetProcessById((int)fgPid)) {
                        fgProc = proc.ProcessName;
                    }
                } catch {}

                if (!string.IsNullOrEmpty(fgProc)) {
                    sbOut.Append("{\"title\":\"").Append(EscapeJson(fgTitle))
                         .Append("\",\"process\":\"").Append(EscapeJson(fgProc))
                         .Append("\",\"pid\":").Append(fgPid).Append("}");
                    first = false;
                    seenHwnds.Add(fgWnd);
                }
            }
        }

        // 2. Enumerate remaining desktop windows
        IntPtr hDesk = OpenDesktop("Default", 0, false, 0x0140);
        if (hDesk != IntPtr.Zero) {
            EnumDesktopWindows(hDesk, (hWnd, lParam) => {
                if (seenHwnds.Contains(hWnd)) return true;
                if (IsWindowVisible(hWnd)) {
                    StringBuilder sb = new StringBuilder(512);
                    GetWindowText(hWnd, sb, 512);
                    string title = sb.ToString().Trim();
                    if (IsValidTitle(title)) {
                        uint pid = 0;
                        GetWindowThreadProcessId(hWnd, out pid);
                        string procName = "";
                        try {
                            using (var proc = System.Diagnostics.Process.GetProcessById((int)pid)) {
                                procName = proc.ProcessName;
                            }
                        } catch {}

                        if (!string.IsNullOrEmpty(procName)) {
                            if (!first) sbOut.Append(",");
                            first = false;
                            sbOut.Append("{\"title\":\"").Append(EscapeJson(title))
                                 .Append("\",\"process\":\"").Append(EscapeJson(procName))
                                 .Append("\",\"pid\":").Append(pid).Append("}");
                            seenHwnds.Add(hWnd);
                        }
                    }
                }
                return true;
            }, IntPtr.Zero);

            CloseDesktop(hDesk);
        }

        sbOut.Append("]");
        return sbOut.ToString();
    }
}
"@ -ErrorAction SilentlyContinue

[WinWatcherCore]::GetWindowsJson()
