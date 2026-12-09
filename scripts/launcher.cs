// Heyang CloudDrive Studio - Zero-Window Win32 GUI Launcher
// Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
// 微信: Merziller | QQ: 1411574209 | 邮箱: k26789228@gmail.com
//
// Build (zero external SDK, uses built-in Windows .NET Framework 4.x csc.exe):
//   powershell -ExecutionPolicy Bypass -File scripts\build-launcher.ps1

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace HeyangPanLauncher
{
    internal static class Program
    {
        private const string AppTitle = "禾杨云盘工坊";
        private const string ExpectedService = "heyang-pan-workbench";
        private const int DefaultPort = 43120;
        private const int StartupTimeoutMs = 20000;

        // Win32 MessageBox flags
        private const uint MB_OK = 0x00000000;
        private const uint MB_ICONERROR = 0x00000010;
        private const uint MB_ICONWARNING = 0x00000030;
        private const uint MB_SYSTEMMODAL = 0x00001000;

        // Win32 CreateProcess / CreateFile flags
        private const uint DETACHED_PROCESS = 0x00000008;
        private const uint CREATE_NO_WINDOW = 0x08000000;
        private const int STARTF_USESHOWWINDOW = 0x00000001;
        private const int STARTF_USESTDHANDLES = 0x00000100;
        private const short SW_HIDE = 0;

        private const uint GENERIC_READ = 0x80000000;
        private const uint FILE_APPEND_DATA = 0x00000004;
        private const uint FILE_SHARE_READ = 0x00000001;
        private const uint FILE_SHARE_WRITE = 0x00000002;
        private const uint FILE_SHARE_DELETE = 0x00000004;
        private const uint OPEN_EXISTING = 3;
        private const uint OPEN_ALWAYS = 4;
        private const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;
        private const uint WAIT_OBJECT_0 = 0x00000000;
        private const int STD_INPUT_HANDLE = -10;
        private const int STD_OUTPUT_HANDLE = -11;
        private const int STD_ERROR_HANDLE = -12;
        private const uint HANDLE_FLAG_INHERIT = 0x00000001;
        private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

        [StructLayout(LayoutKind.Sequential)]
        private struct SECURITY_ATTRIBUTES
        {
            public int nLength;
            public IntPtr lpSecurityDescriptor;
            public int bInheritHandle;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public int dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public int dwProcessId;
            public int dwThreadId;
        }

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int MessageBoxW(IntPtr hWnd, string lpText, string lpCaption, uint uType);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateFileW(
            string lpFileName,
            uint dwDesiredAccess,
            uint dwShareMode,
            ref SECURITY_ATTRIBUTES lpSecurityAttributes,
            uint dwCreationDisposition,
            uint dwFlagsAndAttributes,
            IntPtr hTemplateFile);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcessW(
            string lpApplicationName,
            string lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFO lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GetStdHandle(int nStdHandle);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        private enum HealthStatus
        {
            Offline,
            Healthy,
            OccupiedByOther
        }

        private sealed class LaunchOptions
        {
            public string Mode = "local";
            public int Port = DefaultPort;
            public string DataDir = "";
            public bool NoOpen = false;
            public bool CheckOnly = false;
            public bool Silent = false;
        }

        [STAThread]
        private static int Main(string[] args)
        {
            LaunchOptions opts = ParseArgs(args);
            string rootDir = (AppDomain.CurrentDomain.BaseDirectory ?? Environment.CurrentDirectory)
                .TrimEnd('\\', '/');

            string scriptRel = (opts.Mode == "spare-laptop" || opts.Mode == "laptop")
                ? Path.Combine("scripts", "start-spare-laptop.mjs")
                : Path.Combine("scripts", "start-local.mjs");
            string scriptPath = Path.Combine(rootDir, scriptRel);

            if (!File.Exists(scriptPath))
            {
                ShowPopup(opts,
                    "未找到启动脚本：\n" + scriptPath + "\n\n请确认完整解压整个《禾杨云盘工坊》目录后再启动。",
                    MB_OK | MB_ICONERROR | MB_SYSTEMMODAL);
                return 1;
            }

            string baseUrl = "http://127.0.0.1:" + opts.Port;

            // 1. <50ms 直连探测（绕过一切系统代理 / WinHTTP / WPAD）
            //    连接超时 200ms（本机 loopback 正常 <6ms），已连上后给足 1500ms 读取 /api/health 防误判冷启
            HealthStatus initial = ProbeHealthDirect("127.0.0.1", opts.Port, 200, 1500);
            if (initial == HealthStatus.Healthy)
            {
                if (!opts.NoOpen && !opts.CheckOnly)
                {
                    OpenBrowser(baseUrl);
                }
                return 0;
            }
            if (initial == HealthStatus.OccupiedByOther)
            {
                ShowPopup(opts,
                    "本机端口 " + opts.Port + " 已被其他程序占用，并非《禾杨云盘工坊》。\n\n" +
                    "请先关闭占用端口 " + opts.Port + " 的旧程序（如旧版工作台），或通过环境变量 PORT 指定新端口后再试。",
                    MB_OK | MB_ICONWARNING | MB_SYSTEMMODAL);
                return 2;
            }
            if (opts.CheckOnly)
            {
                return 3;
            }

            // 2. 定位 Node.js（优先随包便携 runtime\node\node.exe，再扫描 PATH 与常见安装目录，绝不调用 where.exe）
            string nodeExe = ResolveNodeExe(rootDir);
            if (string.IsNullOrEmpty(nodeExe))
            {
                ShowPopup(opts,
                    "未检测到 Node.js 22.13+ 运行环境，且当前目录不含便携运行时 (runtime\\node\\node.exe)。\n\n" +
                    "解决方法（二选一）：\n" +
                    "1. 下载安装 Node.js 22.13+：https://nodejs.org/\n" +
                    "2. 直接使用《禾杨云盘工坊》Win64 全内置免安装绿色版。",
                    MB_OK | MB_ICONERROR | MB_SYSTEMMODAL);
                return 1;
            }

            // 3. 准备数据目录与日志文件 <dataDir>\launcher.log
            string dataDir = ResolveDataDir(rootDir, opts.DataDir);
            try
            {
                Directory.CreateDirectory(dataDir);
            }
            catch (Exception ex)
            {
                ShowPopup(opts,
                    "无法创建数据目录：\n" + dataDir + "\n\n错误：" + ex.Message,
                    MB_OK | MB_ICONERROR | MB_SYSTEMMODAL);
                return 1;
            }

            string logPath = Path.Combine(dataDir, "launcher.log");
            PrepareChildEnvironment(rootDir, dataDir, opts.Port, opts.Mode);

            string childArgs = (opts.Mode == "spare-laptop" || opts.Mode == "laptop")
                ? Quote(scriptPath) + " --foreground --no-open --port " + opts.Port
                : Quote(scriptPath) + " --foreground --no-open --port " + opts.Port + " --data-dir " + Quote(dataDir);

            AppendLauncherHeader(logPath, nodeExe, childArgs, dataDir);

            // 4. Win32 CreateProcessW + DETACHED_PROCESS (0x00000008) + 继承日志文件句柄
            //    实测 Win11 26H2 + Windows Terminal 下：0 个 conhost.exe、0 个 OpenConsole.exe、0 个 WindowsTerminal.exe；
            //    若极端环境 DETACHED_PROCESS 失败，自动回退 CREATE_NO_WINDOW (0x08000000)。
            PROCESS_INFORMATION pi;
            int win32Err;
            if (!StartDetachedNode(nodeExe, childArgs, rootDir, logPath, out pi, out win32Err))
            {
                ShowPopup(opts,
                    "启动后台 Node.js 进程失败（Win32 错误码 " + win32Err + "）。\n\n" +
                    "Node 路径：" + nodeExe + "\n日志路径：" + logPath,
                    MB_OK | MB_ICONERROR | MB_SYSTEMMODAL);
                return 1;
            }

            try
            {
                // 5. 轮询等待 /api/health 就绪（最多 20 秒），进程早退立刻感知
                Stopwatch sw = Stopwatch.StartNew();
                bool exitedEarly = false;
                uint exitCode = 0;

                while (sw.ElapsedMilliseconds < StartupTimeoutMs)
                {
                    HealthStatus st = ProbeHealthDirect("127.0.0.1", opts.Port, 250, 1200);
                    if (st == HealthStatus.Healthy)
                    {
                        if (!opts.NoOpen)
                        {
                            OpenBrowser(baseUrl);
                        }
                        return 0;
                    }

                    if (WaitForSingleObject(pi.hProcess, 0) == WAIT_OBJECT_0)
                    {
                        GetExitCodeProcess(pi.hProcess, out exitCode);
                        exitedEarly = true;
                        break;
                    }

                    Thread.Sleep(200);
                }

                // 最后补查一次（防止后台守护或并发拉起刚就绪）
                if (ProbeHealthDirect("127.0.0.1", opts.Port, 300, 1500) == HealthStatus.Healthy)
                {
                    if (!opts.NoOpen)
                    {
                        OpenBrowser(baseUrl);
                    }
                    return 0;
                }

                string tail = ReadLogTail(logPath, 8);
                string reason = exitedEarly
                    ? "后台服务启动后意外退出（退出码 " + exitCode + "）。"
                    : "后台服务在 20 秒内未能就绪（端口 " + opts.Port + " 无响应）。";

                string msg = reason + "\n\n日志文件：\n" + logPath;
                if (!string.IsNullOrEmpty(tail))
                {
                    msg += "\n\n最近日志：\n" + tail;
                }
                ShowPopup(opts, msg, MB_OK | MB_ICONERROR | MB_SYSTEMMODAL);
                return 1;
            }
            finally
            {
                if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
                if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
            }
        }

        private static LaunchOptions ParseArgs(string[] args)
        {
            LaunchOptions opts = new LaunchOptions();

            string envPort = Environment.GetEnvironmentVariable("PORT");
            int parsedEnvPort;
            if (!string.IsNullOrEmpty(envPort) && int.TryParse(envPort.Trim(), out parsedEnvPort) && parsedEnvPort > 0 && parsedEnvPort <= 65535)
            {
                opts.Port = parsedEnvPort;
            }

            if (args == null) return opts;

            for (int i = 0; i < args.Length; i++)
            {
                string a = (args[i] ?? "").Trim();
                if (a.Length == 0) continue;
                string lower = a.ToLowerInvariant();

                if (lower == "local" || lower == "spare-laptop" || lower == "laptop")
                {
                    opts.Mode = lower;
                }
                else if (lower == "--no-open")
                {
                    opts.NoOpen = true;
                }
                else if (lower == "--check-only")
                {
                    opts.CheckOnly = true;
                }
                else if (lower == "--silent")
                {
                    opts.Silent = true;
                }
                else if (lower == "--port" && i + 1 < args.Length)
                {
                    int p;
                    if (int.TryParse(args[++i], out p) && p > 0 && p <= 65535) opts.Port = p;
                }
                else if (lower.StartsWith("--port="))
                {
                    int p;
                    if (int.TryParse(a.Substring(7), out p) && p > 0 && p <= 65535) opts.Port = p;
                }
                else if (lower == "--data-dir" && i + 1 < args.Length)
                {
                    opts.DataDir = args[++i];
                }
                else if (lower.StartsWith("--data-dir="))
                {
                    opts.DataDir = a.Substring(11);
                }
            }

            return opts;
        }

        private static string ResolveDataDir(string rootDir, string explicitDir)
        {
            string candidate = !string.IsNullOrEmpty(explicitDir)
                ? explicitDir.Trim()
                : (Environment.GetEnvironmentVariable("PAN_DATA_DIR") ?? "").Trim();

            if (!string.IsNullOrEmpty(candidate) && !Regex.IsMatch(candidate, @"\$\{[^}]+\}"))
            {
                try
                {
                    return Path.GetFullPath(candidate);
                }
                catch { }
            }

            return Path.Combine(rootDir, "data");
        }

        private static void PrepareChildEnvironment(string rootDir, string dataDir, int port, string mode)
        {
            List<string> extra = new List<string>();
            string bundledNodeDir = Path.Combine(rootDir, "runtime", "node");
            string bundledBinDir = Path.Combine(rootDir, "bin");
            if (Directory.Exists(bundledNodeDir)) extra.Add(bundledNodeDir);
            if (Directory.Exists(bundledBinDir)) extra.Add(bundledBinDir);

            // 合并进程/用户/系统 PATH，确保无需重启电脑也能找到刚安装的依赖
            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            List<string> merged = new List<string>();

            Action<string> addPathList = delegate (string raw)
            {
                if (string.IsNullOrEmpty(raw)) return;
                foreach (string part in raw.Split(';'))
                {
                    string clean = Environment.ExpandEnvironmentVariables(part.Trim().Trim('"'));
                    if (string.IsNullOrEmpty(clean)) continue;
                    string norm = clean.TrimEnd('\\', '/');
                    if (seen.Add(norm)) merged.Add(clean);
                }
            };

            foreach (string d in extra) addPathList(d);
            addPathList(Environment.GetEnvironmentVariable("PATH"));
            try { addPathList(Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.User)); } catch { }
            try { addPathList(Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.Machine)); } catch { }

            if (merged.Count > 0)
            {
                Environment.SetEnvironmentVariable("PATH", string.Join(";", merged.ToArray()));
            }
            Environment.SetEnvironmentVariable("PAN_DATA_DIR", dataDir);
            Environment.SetEnvironmentVariable("PORT", port.ToString());
            Environment.SetEnvironmentVariable("PAN_DEPLOY_MODE", (mode == "spare-laptop" || mode == "laptop") ? "spare-laptop" : "local");
        }

        private static string ResolveNodeExe(string rootDir)
        {
            // 1. 优先随包便携 runtime\node\node.exe
            string bundled = Path.Combine(rootDir, "runtime", "node", "node.exe");
            if (File.Exists(bundled)) return bundled;

            // 2. 遍历进程 + 注册表用户/系统 PATH
            List<string> dirs = new List<string>();
            Action<string> collect = delegate (string raw)
            {
                if (string.IsNullOrEmpty(raw)) return;
                foreach (string seg in raw.Split(';'))
                {
                    string clean = Environment.ExpandEnvironmentVariables(seg.Trim().Trim('"'));
                    if (!string.IsNullOrEmpty(clean)) dirs.Add(clean);
                }
            };

            collect(Environment.GetEnvironmentVariable("PATH"));
            try { collect(Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.User)); } catch { }
            try { collect(Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.Machine)); } catch { }

            // 3. 常见默认安装路径兜底
            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string pfx86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (!string.IsNullOrEmpty(pf)) dirs.Add(Path.Combine(pf, "nodejs"));
            if (!string.IsNullOrEmpty(pfx86)) dirs.Add(Path.Combine(pfx86, "nodejs"));
            if (!string.IsNullOrEmpty(localApp)) dirs.Add(Path.Combine(localApp, "Programs", "nodejs"));

            HashSet<string> visited = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string dir in dirs)
            {
                if (!visited.Add(dir.TrimEnd('\\', '/'))) continue;
                try
                {
                    string candidate = Path.Combine(dir, "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }

            return null;
        }

        private static HealthStatus ProbeHealthDirect(string host, int port, int connectTimeoutMs, int readTimeoutMs)
        {
            try
            {
                using (TcpClient client = new TcpClient())
                {
                    IAsyncResult iar = client.BeginConnect(IPAddress.Loopback, port, null, null);
                    if (!iar.AsyncWaitHandle.WaitOne(connectTimeoutMs, false))
                    {
                        return HealthStatus.Offline;
                    }
                    client.EndConnect(iar);

                    client.ReceiveTimeout = readTimeoutMs;
                    client.SendTimeout = readTimeoutMs;

                    using (NetworkStream stream = client.GetStream())
                    {
                        string req = "GET /api/health HTTP/1.1\r\n" +
                                     "Host: " + host + ":" + port + "\r\n" +
                                     "Accept: application/json\r\n" +
                                     "Connection: close\r\n\r\n";
                        byte[] reqBytes = Encoding.ASCII.GetBytes(req);
                        stream.Write(reqBytes, 0, reqBytes.Length);
                        stream.Flush();

                        byte[] buf = new byte[4096];
                        MemoryStream ms = new MemoryStream();
                        int read;
                        while ((read = stream.Read(buf, 0, buf.Length)) > 0)
                        {
                            ms.Write(buf, 0, read);
                            if (ms.Length > 65536) break;
                        }

                        string resp = Encoding.UTF8.GetString(ms.ToArray());
                        int headerEnd = resp.IndexOf("\r\n\r\n", StringComparison.Ordinal);
                        if (headerEnd < 0)
                        {
                            return HealthStatus.OccupiedByOther;
                        }

                        string statusLine = resp.Substring(0, resp.IndexOf("\r\n", StringComparison.Ordinal));
                        string body = resp.Substring(headerEnd + 4);

                        bool is200 = statusLine.Contains(" 200 ");
                        bool hasService = Regex.IsMatch(body, "\"service\"\\s*:\\s*\"" + ExpectedService + "\"");
                        bool notFailed = !Regex.IsMatch(body, "\"ok\"\\s*:\\s*false");

                        if (is200 && hasService && notFailed)
                        {
                            return HealthStatus.Healthy;
                        }
                        return HealthStatus.OccupiedByOther;
                    }
                }
            }
            catch
            {
                return HealthStatus.Offline;
            }
        }

        private static bool StartDetachedNode(
            string nodeExe,
            string arguments,
            string workingDir,
            string logPath,
            out PROCESS_INFORMATION pi,
            out int lastError)
        {
            pi = new PROCESS_INFORMATION();
            lastError = 0;

            // 防止父进程（如命令行/CI）的管道句柄被子守护进程意外继承导致父调用卡住
            foreach (int stdId in new int[] { STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE })
            {
                IntPtr hStd = GetStdHandle(stdId);
                if (hStd != IntPtr.Zero && hStd != INVALID_HANDLE_VALUE)
                {
                    SetHandleInformation(hStd, HANDLE_FLAG_INHERIT, 0);
                }
            }

            SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
            sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
            sa.lpSecurityDescriptor = IntPtr.Zero;
            sa.bInheritHandle = 1;

            IntPtr hNul = CreateFileW(
                "NUL",
                GENERIC_READ,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                ref sa,
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                IntPtr.Zero);

            IntPtr hLog = CreateFileW(
                logPath,
                FILE_APPEND_DATA,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                ref sa,
                OPEN_ALWAYS,
                FILE_ATTRIBUTE_NORMAL,
                IntPtr.Zero);

            try
            {
                STARTUPINFO si = new STARTUPINFO();
                si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
                si.dwFlags = STARTF_USESHOWWINDOW;
                si.wShowWindow = SW_HIDE;

                bool inherit = false;
                if (hLog != INVALID_HANDLE_VALUE)
                {
                    si.dwFlags |= STARTF_USESTDHANDLES;
                    si.hStdInput = (hNul != INVALID_HANDLE_VALUE) ? hNul : IntPtr.Zero;
                    si.hStdOutput = hLog;
                    si.hStdError = hLog;
                    inherit = true;
                }

                string cmdLine = Quote(nodeExe) + " " + arguments;

                // 优先使用 DETACHED_PROCESS（0 conhost.exe + 0 WindowsTerminal.exe），失败则回退 CREATE_NO_WINDOW
                if (CreateProcessW(
                    nodeExe,
                    cmdLine,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    inherit,
                    DETACHED_PROCESS,
                    IntPtr.Zero,
                    workingDir,
                    ref si,
                    out pi))
                {
                    return true;
                }

                if (CreateProcessW(
                    nodeExe,
                    cmdLine,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    inherit,
                    CREATE_NO_WINDOW,
                    IntPtr.Zero,
                    workingDir,
                    ref si,
                    out pi))
                {
                    return true;
                }

                lastError = Marshal.GetLastWin32Error();
                return false;
            }
            finally
            {
                if (hNul != IntPtr.Zero && hNul != INVALID_HANDLE_VALUE) CloseHandle(hNul);
                if (hLog != IntPtr.Zero && hLog != INVALID_HANDLE_VALUE) CloseHandle(hLog);
            }
        }

        private static void AppendLauncherHeader(string logPath, string nodeExe, string childArgs, string dataDir)
        {
            try
            {
                string line = string.Format(
                    "[{0}] [HeyangPanLauncher] Start node=\"{1}\" args={2} dataDir=\"{3}\"{4}",
                    DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss"),
                    nodeExe,
                    childArgs,
                    dataDir,
                    Environment.NewLine);
                File.AppendAllText(logPath, line, new UTF8Encoding(false));
            }
            catch { }
        }

        private static string ReadLogTail(string logPath, int maxLines)
        {
            try
            {
                if (!File.Exists(logPath)) return "";
                using (FileStream fs = new FileStream(logPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (StreamReader sr = new StreamReader(fs, Encoding.UTF8, true))
                {
                    Queue<string> q = new Queue<string>();
                    string line;
                    while ((line = sr.ReadLine()) != null)
                    {
                        if (q.Count >= maxLines) q.Dequeue();
                        q.Enqueue(line);
                    }
                    return string.Join("\n", q.ToArray()).Trim();
                }
            }
            catch
            {
                return "";
            }
        }

        private static void OpenBrowser(string url)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(url);
                psi.UseShellExecute = true;
                Process.Start(psi);
            }
            catch { }
        }

        private static void ShowPopup(LaunchOptions opts, string text, uint flags)
        {
            if (opts != null && opts.Silent) return;
            try
            {
                MessageBoxW(IntPtr.Zero, text, AppTitle, flags);
            }
            catch { }
        }

        private static string Quote(string s)
        {
            if (string.IsNullOrEmpty(s)) return "\"\"";
            // Windows CommandLineToArgvW 兼容转义，防止路径末尾反斜杠吃掉闭合引号
            string escaped = Regex.Replace(s, @"(\\*)" + "\"", "$1$1\\\"");
            escaped = Regex.Replace(escaped, @"(\\+)$", "$1$1");
            return "\"" + escaped + "\"";
        }
    }
}
