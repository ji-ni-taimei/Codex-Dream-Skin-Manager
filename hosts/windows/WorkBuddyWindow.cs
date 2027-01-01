using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows;
using Forms = System.Windows.Forms;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace DreamSkin.SharedHost
{
    // This window belongs to Dream Skin. Never change the client's HWND, its
    // installation, or its input queue. Follow only the verified main window.
    internal sealed class WorkBuddyWindow : Forms.Form
    {
        private readonly WebView2 view = new WebView2 { Dock = Forms.DockStyle.Fill, TabStop = false };
        private readonly DispatcherTimer follow = new DispatcherTimer();
        private readonly WinEventProc windowChanged;
        private readonly Process client;
        private readonly string target, executable, mediaDirectory;
        private IntPtr window, handle, locationHook, foregroundHook;
        private bool positioning;
        private TaskCompletionSource<string> rendered;

        private Forms.NotifyIcon tray;
        private Forms.ContextMenuStrip menu;
        private System.Drawing.Icon trayIcon;

        internal static async void Run(Application app, string target, string pid, string startTime)
        {
            WorkBuddyWindow skin = null;
            NamedPipeServerStream pipe = null;
            // Application.Shutdown can also come from the tray, a failed WebView
            // or the client exiting while WaitForConnectionAsync is pending.
            app.Exit += (s, e) => {
                pipe?.Dispose();
                if (skin == null) return;
                skin.StopFollowing();
                skin.tray?.Dispose();
                skin.menu?.Dispose();
                skin.trayIcon?.Dispose();
                skin.client.Dispose();
                skin.Dispose();
            };
            try {
                if ((target != "workbuddy" && target != "workbuddy-ai") ||
                    !Regex.IsMatch(pid, @"\A[1-9][0-9]{0,9}\z") || !Regex.IsMatch(startTime, @"\A[1-9][0-9]{0,18}\z")) throw new IOException();
                var security = new PipeSecurity();
                security.SetAccessRuleProtection(true, false);
                security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null), PipeAccessRights.FullControl, AccessControlType.Deny));
                using (var identity = WindowsIdentity.GetCurrent())
                    security.AddAccessRule(new PipeAccessRule(identity.User, PipeAccessRights.FullControl, AccessControlType.Allow));
                // Hold the only server instance for this client's whole lifetime.
                // A second host cannot show a duplicate layer, even during startup.
                var name = "DreamSkin.Window." + target + "." + pid + "." + startTime;
                pipe = new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 16384, 1024, security);
                var startup = Task.Delay(6000);
                var confirmed = false;
                while (true) {
                    var connected = pipe.WaitForConnectionAsync();
                    if (skin == null && await Task.WhenAny(connected, startup) != connected) break;
                    await connected;
                    var remove = false;
                    try {
                        var request = await ReadRequest(pipe);
                        if ((string)request["target"] != target || (string)request["pid"] != pid ||
                            (string)request["startTime"] != startTime) throw new IOException();
                        var action = (string)request["action"];
                        skin?.CheckIdentity(request);
                        string result;
                        if (action == "apply") {
                            if (skin == null) {
                                skin = new WorkBuddyWindow(request);
                                if (!await skin.Initialize()) { await Reply(pipe, "hidden"); break; }
                            }
                            if (!skin.Position()) result = "hidden";
                            else {
                                await skin.Apply(request);
                                result = await skin.Inspect();
                                if (result == (string)request["revision"]) skin.ShowTray();
                            }
                        } else if (action == "inspect") {
                            result = skin == null ? "removed" : await skin.Inspect();
                        } else if (action == "remove") {
                            remove = true;
                            skin?.Hide();
                            result = "removed";
                        } else throw new IOException();
                        await Reply(pipe, result ?? "unverified");
                        confirmed = skin?.tray != null;
                    } catch (Exception) {
                        // Reject a broken request without dropping an earlier skin.
                        if (!confirmed) throw;
                    } finally { pipe.Disconnect(); }
                    if (remove || (skin != null && !confirmed)) break;
                }
            }
            catch (Exception) { Environment.ExitCode = 1; }
            finally { app.Shutdown(); }
        }

        private static async Task<JObject> ReadRequest(NamedPipeServerStream pipe)
        {
            var buffer = new byte[16385];
            var deadline = Task.Delay(3000);
            var size = 0;
            while (size < buffer.Length) {
                var read = pipe.ReadAsync(buffer, size, buffer.Length - size);
                if (await Task.WhenAny(read, deadline) != read) throw new IOException();
                var count = await read;
                if (count == 0) throw new IOException();
                size += count;
                if (buffer[size - 1] == 10)
                    return NativeBackend.Parse(new UTF8Encoding(false, true).GetString(buffer, 0, size - 1));
            }
            throw new IOException();
        }

        private static async Task Reply(NamedPipeServerStream pipe, string value)
        {
            var data = Encoding.ASCII.GetBytes(value + "\n");
            await pipe.WriteAsync(data, 0, data.Length);
            // DisconnectNamedPipe drops unread bytes. A one-byte acknowledgement
            // ensures even the last "removed" reply reached the manager.
            var ack = new byte[1];
            var read = pipe.ReadAsync(ack, 0, 1);
            if (await Task.WhenAny(read, Task.Delay(2000)) != read || await read != 1 || ack[0] != 10) throw new IOException();
        }

        private void ShowTray()
        {
            if (tray != null) return;
            var chinese = System.Globalization.CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh";
            var file = typeof(WorkBuddyWindow).Assembly.Location;
            void OpenManager(object sender, EventArgs args) {
                try {
                    Process.Start(new ProcessStartInfo(file) { WorkingDirectory = Path.GetDirectoryName(file), UseShellExecute = false })?.Dispose();
                } catch {
                    Forms.MessageBox.Show(chinese ? "无法打开 Dream Skin，请检查程序目录。" : "Cannot open Dream Skin. Check the application folder.", Text);
                }
            }
            menu = new Forms.ContextMenuStrip();
            menu.Items.Add(chinese ? "打开 Dream Skin" : "Open Dream Skin", null, OpenManager);
            menu.Items.Add(chinese ? "移除窗口贴肤并退出" : "Remove overlay and exit", null, (s, e) => { Hide(); Application.Current.Shutdown(); });
            trayIcon = System.Drawing.Icon.ExtractAssociatedIcon(file);
            tray = new Forms.NotifyIcon { Icon = trayIcon, Text = chinese ? Text + " · 窗口贴肤" :
                "Dream Skin · " + (target == "workbuddy" ? "WorkBuddy China" : "WorkBuddy International") + " overlay", ContextMenuStrip = menu, Visible = true };
            tray.DoubleClick += OpenManager;
        }

        private WorkBuddyWindow(JObject request)
        {
            target = (string)request["target"];
            if (target != "workbuddy" && target != "workbuddy-ai") throw new IOException();
            client = Process.GetProcessById((int)request["pid"]);
            using (var host = Process.GetCurrentProcess())
                if (client.SessionId != host.SessionId) throw new IOException();
            var name = target == "workbuddy" ? "WorkBuddy" : "WorkBuddyAI";
            var module = client.MainModule;
            executable = module.FileName;
            if (!string.Equals(module.ModuleName, name + "-app.exe", StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(module.FileVersionInfo.ProductName, target == "workbuddy" ? "WorkBuddy" : "WorkBuddy AI", StringComparison.OrdinalIgnoreCase)) throw new IOException();
            CheckIdentity(request);
            var local = Environment.GetEnvironmentVariable("LOCALAPPDATA");
            if (string.IsNullOrEmpty(local) || !Path.IsPathRooted(local)) throw new IOException();
            mediaDirectory = Path.Combine(local, "CodexDreamSkin", target, "media");
            Text = "Dream Skin · " + (target == "workbuddy" ? "WorkBuddy 国内版" : "WorkBuddy 国际版");
            windowChanged = OnWindowChanged;
            FormBorderStyle = Forms.FormBorderStyle.None;
            ShowInTaskbar = false; Opacity = 0;
            Width = Height = 1;
            Controls.Add(view);
        }

        protected override bool ShowWithoutActivation => true;
        protected override Forms.CreateParams CreateParams {
            get {
                var value = base.CreateParams;
                value.ExStyle |= WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
                return value;
            }
        }

        private void CheckIdentity(JObject request)
        {
            if (client.HasExited || (int)request["pid"] != client.Id || (string)request["target"] != target ||
                !string.Equals(executable, (string)request["executable"], StringComparison.OrdinalIgnoreCase) ||
                (string)request["startTime"] != client.StartTime.ToUniversalTime().ToFileTimeUtc().ToString()) throw new IOException();
        }

        private async Task<bool> Initialize()
        {
            handle = Handle;
            const int flags = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
            Show();
            if ((GetWindowLong(handle, GWL_EXSTYLE) & flags) != flags) throw new InvalidOperationException();
            if (!Position()) return false;
            // Out-of-context notifications arrive on this UI thread. Move now,
            // without queuing a dispatcher job for each intermediate position.
            locationHook = Listen(EVENT_OBJECT_LOCATIONCHANGE);
            foregroundHook = Listen(EVENT_SYSTEM_FOREGROUND);
            SetFollowInterval(VisibleInterval);
            follow.Tick += (s, e) => FollowWindow();
            follow.Start();

            var profile = Path.Combine(Environment.GetEnvironmentVariable("LOCALAPPDATA"), "CodexDreamSkin", "manager", "webview");
            var environment = await CoreWebView2Environment.CreateAsync(null, profile);
            await view.EnsureCoreWebView2Async(environment);
            var web = view.CoreWebView2;
            web.Settings.AreDevToolsEnabled = false; web.Settings.AreDefaultContextMenusEnabled = false;
            web.Settings.AreHostObjectsAllowed = false; web.Settings.IsStatusBarEnabled = false;
            var first = true;
            web.NavigationStarting += (s, e) => { e.Cancel = !first; first = false; };
            web.FrameNavigationStarting += (s, e) => e.Cancel = true;
            web.NewWindowRequested += (s, e) => e.Handled = true;
            web.DownloadStarting += (s, e) => e.Cancel = true;
            web.PermissionRequested += (s, e) => e.State = CoreWebView2PermissionState.Deny;
            web.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
            web.WebResourceRequested += (s, e) => {
                if (!e.Request.Uri.StartsWith("blob:", StringComparison.Ordinal))
                    e.Response = environment.CreateWebResourceResponse(new MemoryStream(), 403, "Blocked", "");
            };
            web.ProcessFailed += (s, e) => Application.Current.Shutdown();
            web.WebMessageReceived += (s, e) => {
                if (e.Source == "about:blank") rendered?.TrySetResult(JsonConvert.DeserializeObject<string>(e.WebMessageAsJson));
            };
            var loaded = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            web.NavigationCompleted += (s, e) => loaded.TrySetResult(e.IsSuccess);
            using (var source = new StreamReader(typeof(WorkBuddyWindow).Assembly.GetManifestResourceStream("DreamSkin.SharedHost.WorkBuddySkin.html")))
                web.NavigateToString(source.ReadToEnd());
            if (await Task.WhenAny(loaded.Task, Task.Delay(5000)) != loaded.Task || !await loaded.Task) throw new InvalidDataException();
            return true;
        }

        private IntPtr Listen(uint eventId) =>
            SetWinEventHook(eventId, eventId, IntPtr.Zero, windowChanged, client.Id, 0, WINEVENT_OUTOFCONTEXT);

        private int VisibleInterval => locationHook == IntPtr.Zero ? 16 : 100;

        private void SetFollowInterval(int milliseconds)
        {
            if (follow.Interval.TotalMilliseconds != milliseconds) follow.Interval = TimeSpan.FromMilliseconds(milliseconds);
        }

        private void OnWindowChanged(IntPtr hook, uint eventId, IntPtr hwnd, int objectId, int childId, uint thread, uint time)
        {
            if (hwnd == window && objectId == 0 && childId == 0 && follow.IsEnabled) FollowWindow();
        }

        private void FollowWindow()
        {
            if (positioning) return;
            positioning = true;
            try {
                if (client.HasExited) { Application.Current.Shutdown(); return; }
                Position();
            } catch { Application.Current.Shutdown(); }
            finally { positioning = false; }
        }

        private void StopFollowing()
        {
            follow.Stop();
            if (locationHook != IntPtr.Zero) UnhookWinEvent(locationHook);
            if (foregroundHook != IntPtr.Zero) UnhookWinEvent(foregroundHook);
        }

        private string Media(string filename)
        {
            if (!Regex.IsMatch(filename ?? "", @"\A[a-f0-9]{64}\.(jpg|png|webp|gif|apng|mp4)\z")) throw new IOException();
            var file = Path.Combine(mediaDirectory, filename);
            SafeFiles.Check(file, mediaDirectory);
            if (new FileInfo(file).Length > 128 * 1024 * 1024) throw new IOException();
            return file;
        }

        private async Task Apply(JObject request)
        {
            if (!Regex.IsMatch((string)request["revision"] ?? "", @"\A[a-f0-9]{64}\z") ||
                !(request["parameters"] is JObject parameters)) throw new IOException();
            var file = Media((string)request["file"]);
            var startup = (string)request["startup"];
            string intro = null;
            if (startup != null && startup != "default") {
                if (!startup.EndsWith(".mp4", StringComparison.Ordinal)) throw new IOException();
                intro = Media(startup);
            }
            // Bind only the selected snapshots in our own offline WebView.
            var web = view.CoreWebView2;
            var doc = JObject.Parse(await web.CallDevToolsProtocolMethodAsync("DOM.getDocument", "{}"));
            var input = JObject.Parse(await web.CallDevToolsProtocolMethodAsync("DOM.querySelector",
                JsonConvert.SerializeObject(new { nodeId = (int)doc["root"]["nodeId"], selector = "input" })));
            await web.CallDevToolsProtocolMethodAsync("DOM.setFileInputFiles", JsonConvert.SerializeObject(new {
                nodeId = (int)input["nodeId"], files = intro == null ? new[] { file } : new[] { file, intro }
            }));
            rendered = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            web.PostWebMessageAsJson(JsonConvert.SerializeObject(new { revision = (string)request["revision"], parameters, animate = startup != null }));
            if (await Task.WhenAny(rendered.Task, Task.Delay(9000)) != rendered.Task ||
                await rendered.Task != (string)request["revision"]) throw new IOException();
            // This window also covers the client's text. Cap the blend and
            // mirror it in the manager preview, independently of native panels.
            var strength = Math.Max(.01, Math.Min(1, (double?)parameters["surfaceOpacity"] ?? .3));
            Opacity = .5 * Math.Sqrt(strength);
            if (!GetLayeredWindowAttributes(handle, out _, out var alpha, out var flags) || (flags & 2) == 0 || alpha == 0)
                throw new IOException();
        }

        private async Task<string> Inspect()
        {
            if (client.HasExited) return null;
            // A verified skin stays loaded when the client is minimized or in
            // the tray. Position hides our HWND and resumes it on restore.
            if (!Position()) return "hidden";
            return JsonConvert.DeserializeObject<string>(await view.CoreWebView2.ExecuteScriptAsync("inspectSkin()"));
        }

        private bool Position()
        {
            if (window == IntPtr.Zero || !IsWindow(window) || !IsWindowVisible(window)) {
                client.Refresh();
                window = client.MainWindowHandle;
            }
            var type = new StringBuilder(64);
            GetWindowThreadProcessId(window, out var pid);
            if (pid != client.Id || GetClassName(window, type, type.Capacity) == 0 || type.ToString() != "Chrome_WidgetWin_1" ||
                !IsWindowVisible(window) || IsIconic(window) ||
                (DwmGetWindowAttribute(window, 14, out var cloaked, sizeof(int)) == 0 && cloaked != 0) ||
                !GetClientRect(window, out var rect) || rect.Right <= 0 || rect.Bottom <= 0 ||
                !ClientToScreen(window, ref rect)) {
                if (IsWindowVisible(handle)) ShowWindow(handle, 0);
                SetFollowInterval(250);
                return false;
            }
            // Poll only to recover from missed notifications, z-order or tray changes.
            SetFollowInterval(VisibleInterval);
            // Insert immediately above WorkBuddy, below other apps and dialogs.
            // HWND_TOP is the top of the normal band; never request HWND_TOPMOST.
            var previous = GetWindow(window, GW_HWNDPREV);
            var flags = SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_NOOWNERZORDER;
            if (previous == handle) flags |= SWP_NOZORDER;
            else if ((GetWindowLong(previous, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0) previous = IntPtr.Zero;
            if (GetWindowRect(handle, out var current)) {
                if (current.Right - current.Left == rect.Right && current.Bottom - current.Top == rect.Bottom) flags |= SWP_NOSIZE;
                if (current.Left == rect.Left && current.Top == rect.Top) flags |= SWP_NOMOVE;
                if ((flags & (SWP_NOSIZE | SWP_NOMOVE)) == (SWP_NOSIZE | SWP_NOMOVE) && previous == handle && IsWindowVisible(handle)) return true;
            }
            if (!SetWindowPos(handle, previous, rect.Left, rect.Top, rect.Right, rect.Bottom, flags)) throw new IOException();
            return true;
        }

        private const int GWL_EXSTYLE = -20, WS_EX_LAYERED = 0x80000, WS_EX_TRANSPARENT = 0x20, WS_EX_TOOLWINDOW = 0x80, WS_EX_NOACTIVATE = 0x08000000, WS_EX_TOPMOST = 8;
        private const int GW_HWNDPREV = 3, SWP_NOSIZE = 1, SWP_NOMOVE = 2, SWP_NOZORDER = 4, SWP_NOACTIVATE = 16, SWP_SHOWWINDOW = 64, SWP_NOOWNERZORDER = 512;
        private const uint EVENT_OBJECT_LOCATIONCHANGE = 0x800B, EVENT_SYSTEM_FOREGROUND = 3, WINEVENT_OUTOFCONTEXT = 0;
        private delegate void WinEventProc(IntPtr hook, uint eventId, IntPtr hwnd, int objectId, int childId, uint thread, uint time);
        [DllImport("user32.dll")] private static extern IntPtr SetWinEventHook(uint first, uint last, IntPtr module, WinEventProc callback, int pid, uint thread, uint flags);
        [DllImport("user32.dll")] private static extern bool UnhookWinEvent(IntPtr hook);
        [StructLayout(LayoutKind.Sequential)] private struct Rect { internal int Left, Top, Right, Bottom; }
        [DllImport("user32.dll")] private static extern int GetWindowLong(IntPtr hwnd, int index);
        [DllImport("user32.dll")] private static extern bool GetLayeredWindowAttributes(IntPtr hwnd, out uint color, out byte alpha, out uint flags);
        [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hwnd, int cmd);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd, StringBuilder name, int length);
        [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hwnd);
        [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hwnd);
        [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32.dll")] private static extern bool GetClientRect(IntPtr hwnd, out Rect rect);
        [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
        [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr hwnd, ref Rect point);
        [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hwnd, int cmd);
        [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int width, int height, int flags);
        [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);
    }
}
