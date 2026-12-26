// Kevin - Virtual Airline Scheduler: the Windows tray launcher.
//
// One small program that (1) starts the bot, with no window, using the Node.js shipped beside it, (2) shows a
// tray icon with its status, and (3) opens the bot's local setup page. Nothing is packed inside it or unpacked
// when it runs: it comes in a folder with runtime\node.exe (the official, signed Node.js) and app\bot.mjs.
// Written for the C# 5 compiler that ships with Windows, so it needs nothing installed.

using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

namespace FlightPanelBot
{
    internal static class Paths
    {
        public static string AppHome
        {
            get
            {
                string env = Environment.GetEnvironmentVariable("FPB_HOME");
                if (!string.IsNullOrEmpty(env)) return Path.GetFullPath(env);
                // A test build keeps everything in a folder of its own, so it never touches the real bot's settings, database or log.
                return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), BuildInfo.Test ? "FlightPanelBot-TEST" : "FlightPanelBot");
            }
        }
        public static string Status { get { return Path.Combine(AppHome, "status.json"); } }
        /// <summary>Left by "Reset everything" on the settings page (see src/host/reset.ts).</summary>
        public static string ResetMarker { get { return Path.Combine(AppHome, "reset-done"); } }
        public static string LogsDir { get { return Path.Combine(AppHome, "logs"); } }
        public static string BotLog { get { return Path.Combine(LogsDir, BuildInfo.Debug ? "bot-debug.log" : "bot.log"); } }
        /// <summary>The name shown in the tray tooltip; a diagnostic build says so, so nobody mistakes it for a release.</summary>
        public static string Title { get { return BuildInfo.Test ? "Kevin - Virtual Airline Scheduler TEST" : BuildInfo.Debug ? "Kevin - Virtual Airline Scheduler DEBUG" : "Kevin - Virtual Airline Scheduler"; } }
        public static string LauncherLog { get { return Path.Combine(LogsDir, "launcher.log"); } }
        /// <summary>The folder this program is in; the bot and its Node.js are in folders beside it.</summary>
        public static string Install { get { return Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location); } }
    }

    internal static class Log
    {
        private static readonly object Gate = new object();
        public static void Write(string line)
        {
            try
            {
                lock (Gate)
                {
                    Directory.CreateDirectory(Paths.LogsDir);
                    FileInfo fi = new FileInfo(Paths.LauncherLog);
                    if (fi.Exists && fi.Length > 500000) fi.Delete();
                    File.AppendAllText(Paths.LauncherLog, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + line + Environment.NewLine);
                }
            }
            catch (Exception) { }
        }
    }

    internal static class Shell
    {
        /// <summary>Open a link or folder with the default program. FPB_NO_BROWSER=1 only logs it (for automated tests).</summary>
        public static void Open(string target)
        {
            if (Environment.GetEnvironmentVariable("FPB_NO_BROWSER") == "1") { Log.Write("(would open) " + target); return; }
            try { Process.Start(new ProcessStartInfo(target) { UseShellExecute = true }); }
            catch (Exception e) { Log.Write("Could not open " + target + ": " + e.Message); }
        }
    }

    internal static class Native
    {
        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool DestroyIcon(IntPtr handle);
    }

    /// <summary>What the bot says about itself, read from status.json.</summary>
    internal class BotStatus
    {
        public string Phase = "starting";
        /// <summary>The version of the program that is running, or empty.</summary>
        public string Version = "";
        public string Message = "Starting…";
        /// <summary>Something wrong while the bot is online, or empty.</summary>
        public string Warning = "";
        public string BotName = "";
        public string InviteUrl = "";
        public int Port;
        public string Key = "";
        public int Servers;
        /// <summary>A newer release exists on GitHub (the bot checks; nothing is downloaded).</summary>
        public bool UpdateAvailable;
        public string UpdateLatest = "";
        public string UpdateUrl = "";
        /// <summary>True during the run that first found this release, so the pop-up appears once per release.</summary>
        public bool UpdateAnnounce;

        /// <summary>Only ever hand the shell an address inside GitHub, whatever the status file says.</summary>
        public string SafeUpdateUrl
        {
            get { return UpdateAvailable && UpdateUrl.StartsWith("https://github.com/", StringComparison.Ordinal) ? UpdateUrl : null; }
        }

        public string SettingsUrl
        {
            get { return Port > 0 && Key.Length > 0 ? "http://127.0.0.1:" + Port + "/?k=" + Uri.EscapeDataString(Key) : null; }
        }

        public static BotStatus Read()
        {
            try
            {
                if (!File.Exists(Paths.Status)) return null;
                string text;
                // Delete sharing too, or the bot could not put a new status in place of this one while it is being read.
                using (FileStream fs = new FileStream(Paths.Status, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (StreamReader sr = new StreamReader(fs, Encoding.UTF8)) text = sr.ReadToEnd();
                Dictionary<string, object> d = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(text);
                BotStatus s = new BotStatus();
                s.Phase = Str(d, "phase", "starting");
                s.Version = Str(d, "version", "");
                s.Message = Str(d, "message", "");
                s.Warning = Str(d, "warning", "");
                s.BotName = Str(d, "botName", "");
                s.InviteUrl = Str(d, "inviteUrl", "");
                s.Key = Str(d, "key", "");
                object port;
                if (d.TryGetValue("port", out port) && port != null) int.TryParse(port.ToString(), out s.Port);
                object servers;
                if (d.TryGetValue("servers", out servers) && servers is ArrayList) s.Servers = ((ArrayList)servers).Count;
                object update;
                Dictionary<string, object> u = d.TryGetValue("update", out update) ? update as Dictionary<string, object> : null;
                if (u != null)
                {
                    s.UpdateAvailable = Bool(u, "available");
                    s.UpdateAnnounce = Bool(u, "announce");
                    s.UpdateLatest = Str(u, "latest", "");
                    s.UpdateUrl = Str(u, "url", "");
                }
                return s;
            }
            catch (Exception) { return null; }
        }

        private static string Str(Dictionary<string, object> d, string key, string fallback)
        {
            object v;
            return d.TryGetValue(key, out v) && v != null ? v.ToString() : fallback;
        }

        private static bool Bool(Dictionary<string, object> d, string key)
        {
            object v;
            return d.TryGetValue(key, out v) && v is bool && (bool)v;
        }
    }

    /// <summary>
    /// The bot and the Node.js that runs it: files shipped beside this program, used where they are. Nothing is unpacked or copied.
    /// </summary>
    internal static class Runtime
    {
        public static string NodeExe { get { return Path.Combine(Path.Combine(Paths.Install, "runtime"), "node.exe"); } }
        public static string BotScript { get { return Path.Combine(Path.Combine(Paths.Install, "app"), "bot.mjs"); } }

        /// <summary>Why the bot can't be started from this folder, or null when all is there and belongs together.</summary>
        public static string Problem()
        {
            if (!File.Exists(NodeExe) || !File.Exists(BotScript))
            {
                return "Some of the program's files are missing from this folder:\n" + Paths.Install +
                    "\n\n" + Path.GetFileName(Assembly.GetExecutingAssembly().Location) + " has to stay beside its \"runtime\" and \"app\" folders. " +
                    "If you opened it from inside the zip file, right-click the zip, choose \"Extract All\", and run it from the folder that makes.";
            }
            // An update that copied only some of the files over leaves a program and a bot that do not belong together.
            if (!string.Equals(Sha256(BotScript), BuildInfo.BotSha256, StringComparison.OrdinalIgnoreCase))
            {
                return "The files in this folder are not all from the same version of Kevin:\n" + Paths.Install +
                    "\n\nQuit the bot, then extract the whole of the newest zip, either to the same place as before (replacing the files) or somewhere new, and run it again. Your settings and data are kept elsewhere and are not affected.";
            }
            return null;
        }

        /// <summary>Throws, saying why, unless the bot can be started.</summary>
        public static void Ensure()
        {
            string problem = Problem();
            if (problem != null) throw new InvalidOperationException(problem);
        }

        private static string Sha256(string file)
        {
            using (SHA256 sha = SHA256.Create())
            using (FileStream stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read))
                return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "");
        }
    }

    /// <summary>
    /// The password of a protected build (src/host/access.ts). The setup page asks for it and the bot is the judge of it: this program holds nothing to
    /// compare it with. It only keeps the one the bot accepted, encrypted for this Windows user, and writes it to the bot's standard input at each start.
    /// </summary>
    internal static class Access
    {
        /// <summary>Starts the line on which the bot hands over a password it has accepted. Such a line is never logged.</summary>
        private const string KeepLine = "FPB-KEEP-PASSWORD ";

        /// <summary>What the bot is started with; null until there is one.</summary>
        public static string Password;

        /// <summary>False only while testing a build without a data folder of its own, so that the test leaves nothing behind on this computer.</summary>
        public static bool OnDisk = true;

        private static string FilePath { get { return Path.Combine(Paths.AppHome, "access.dat"); } }

        /// <summary>The password kept from an earlier run, or null.</summary>
        public static string Saved()
        {
            try
            {
                if (!File.Exists(FilePath)) return null;
                return Encoding.UTF8.GetString(ProtectedData.Unprotect(File.ReadAllBytes(FilePath), null, DataProtectionScope.CurrentUser));
            }
            catch (Exception e) { Log.Write("The kept password could not be read, so it is asked for: " + e.Message); return null; }
        }

        /// <summary>True when this line of the bot's output hands over a password, which is then kept.</summary>
        public static bool Take(string line)
        {
            if (!line.StartsWith(KeepLine, StringComparison.Ordinal)) return false;
            try
            {
                Password = Encoding.UTF8.GetString(Convert.FromBase64String(line.Substring(KeepLine.Length).Trim()));
                if (!OnDisk) return true;
                Directory.CreateDirectory(Paths.AppHome);
                File.WriteAllBytes(FilePath, ProtectedData.Protect(Encoding.UTF8.GetBytes(Password), null, DataProtectionScope.CurrentUser));
            }
            catch (Exception e) { Log.Write("Could not keep the password, so it will be asked for again: " + e.Message); }
            return true;
        }

        /// <summary>Write the password to a bot just started, as one line of base64; an empty line when there is none yet.</summary>
        public static void Send(Process p)
        {
            try
            {
                byte[] line = Encoding.ASCII.GetBytes(Convert.ToBase64String(Encoding.UTF8.GetBytes(Password ?? "")) + "\n");
                p.StandardInput.BaseStream.Write(line, 0, line.Length);
                p.StandardInput.BaseStream.Flush();
                p.StandardInput.Close();
            }
            catch (IOException) { } // the bot has already stopped, and its exit code says why
        }
    }

    /// <summary>The user manual (a PDF) shipped beside this program, opened from the tray menu.</summary>
    internal static class Manual
    {
        private static string FilePath { get { return Path.Combine(Paths.Install, "FlightPanelBot-Server-Owner-Manual.pdf"); } }

        /// <summary>False where there is no manual beside the program; the menu then has no manual entry.</summary>
        public static bool Available { get { return File.Exists(FilePath); } }

        /// <summary>Open the manual in the PC's PDF viewer. False if it is not there.</summary>
        public static bool Open()
        {
            if (!Available) return false;
            Shell.Open(FilePath);
            return true;
        }
    }

    /// <summary>Runs the bot as a hidden child process, and restarts it if it dies.</summary>
    internal class BotProcess
    {
        private Process proc;
        private readonly List<DateTime> starts = new List<DateTime>();
        private bool stopping;
        /// <summary>"restarting", "gaveup" (too many quick failures) or "stopped" (we asked it to stop).</summary>
        public event Action<string> Exited;
        public bool GaveUp { get; private set; }

        public bool Running
        {
            get { try { return proc != null && !proc.HasExited; } catch (Exception) { return false; } }
        }

        public void Start()
        {
            // Looked at before every start, not only the first: the files can be moved or partly replaced while this program is open.
            Runtime.Ensure();
            stopping = false;
            GaveUp = false;
            try { File.Delete(Paths.Status); } catch (Exception) { }
            Directory.CreateDirectory(Paths.AppHome);

            ProcessStartInfo psi = new ProcessStartInfo(Runtime.NodeExe, "--disable-warning=ExperimentalWarning \"" + Runtime.BotScript + "\"");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WorkingDirectory = Paths.AppHome;
            psi.RedirectStandardInput = BuildInfo.Locked;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;
            psi.EnvironmentVariables["FPB_PARENT_PID"] = Process.GetCurrentProcess().Id.ToString();
            psi.EnvironmentVariables["FPB_VERSION"] = BuildInfo.Version;

            Process p = new Process();
            p.StartInfo = psi;
            p.EnableRaisingEvents = true;
            p.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null && !Access.Take(e.Data)) Log.Write("bot: " + e.Data); };
            p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Log.Write("bot!: " + e.Data); };
            p.Exited += delegate(object s, EventArgs e) { OnExited(p); };
            p.Start();
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            if (BuildInfo.Locked) Access.Send(p);
            proc = p;
            starts.Add(DateTime.UtcNow);
            Log.Write("Started the bot (pid " + p.Id + ")");
        }

        private void OnExited(Process p)
        {
            if (!object.ReferenceEquals(p, proc)) return;
            int code = -1;
            try { code = p.ExitCode; } catch (Exception) { }
            Log.Write("The bot exited with code " + code);
            // Exit code 0 is always a clean, asked-for stop (see src/host/main.ts's quit()): whether this program asked for it (Quit on
            // the tray menu) or the settings page did (its "Close the bot" button, which this program is not told about beforehand),
            // it must not be restarted as if it had crashed.
            if (stopping || code == 0) { if (Exited != null) Exited("stopped"); return; }

            // Too many quick restarts means something is badly wrong; stop and let the host look at the log.
            DateTime cutoff = DateTime.UtcNow.AddMinutes(-2);
            starts.RemoveAll(delegate(DateTime t) { return t < cutoff; });
            if (starts.Count >= 5)
            {
                GaveUp = true;
                Log.Write("The bot keeps stopping; giving up until it is restarted by hand.");
                if (Exited != null) Exited("gaveup");
                return;
            }
            if (Exited != null) Exited("restarting");
            ThreadPool.QueueUserWorkItem(delegate(object state)
            {
                Thread.Sleep(3000);
                if (stopping) return;
                try { Start(); }
                catch (Exception ex)
                {
                    Log.Write("Could not restart the bot: " + ex.Message);
                    GaveUp = true;
                    if (Exited != null) Exited("gaveup");
                }
            });
        }

        /// <summary>Ask the bot to shut down cleanly, then insist if it doesn't.</summary>
        public void Stop(BotStatus status)
        {
            stopping = true;
            Process p = proc;
            if (p == null) return;
            try
            {
                if (status != null && status.Port > 0 && status.Key.Length > 0)
                {
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + status.Port + "/api/quit");
                    req.Method = "POST";
                    req.ContentType = "application/json";
                    req.Headers["X-FPB-Key"] = status.Key;
                    req.Timeout = 3000;
                    req.Proxy = null;
                    byte[] body = Encoding.UTF8.GetBytes("{}");
                    req.ContentLength = body.Length;
                    using (Stream s = req.GetRequestStream()) s.Write(body, 0, body.Length);
                    using (req.GetResponse()) { }
                }
            }
            catch (Exception) { }
            try { if (!p.WaitForExit(9000)) p.Kill(); } catch (Exception) { }
        }

        public void Restart(BotStatus status)
        {
            Stop(status);
            Start();
        }
    }

    internal class TrayApp : IDisposable
    {
        private readonly NotifyIcon tray = new NotifyIcon();
        private readonly ContextMenuStrip menu = new ContextMenuStrip();
        private readonly ToolStripMenuItem statusItem = new ToolStripMenuItem();
        private readonly ToolStripMenuItem startupItem = new ToolStripMenuItem("Start with Windows");
        private readonly ToolStripMenuItem inviteItem = new ToolStripMenuItem("Add the bot to a Discord server…");
        private readonly ToolStripMenuItem copyItem = new ToolStripMenuItem("Copy the invite link");
        private readonly ToolStripMenuItem updateItem = new ToolStripMenuItem("A new version is available");
        private readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
        private readonly BotProcess bot = new BotProcess();
        private readonly Control ui = new Control();
        private readonly Bitmap baseIcon;
        private BotStatus status;
        private string shownKey = "";
        private bool openedSetup;
        private bool announcedOnline;
        private bool quitting;
        private bool crashed;
        private Icon currentIcon;
        private string lastBalloonKind = "";
        private bool announcedWarning;
        private string announcedUpdate = "";

        public TrayApp()
        {
            using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("tray.png")) baseIcon = new Bitmap(s);
            IntPtr force = ui.Handle; // makes sure callbacks from other threads can be marshalled to this one

            statusItem.Enabled = false;
            ToolStripMenuItem settings = new ToolStripMenuItem("Open settings");
            settings.Font = new Font(settings.Font, FontStyle.Bold);
            settings.Click += delegate { OpenSettings(); };
            inviteItem.Click += delegate { if (status != null && status.InviteUrl.Length > 0) Open(status.InviteUrl); };
            copyItem.Click += delegate
            {
                if (status != null && status.InviteUrl.Length > 0)
                {
                    try { Clipboard.SetText(status.InviteUrl); tray.ShowBalloonTip(3000, "Kevin", "The invite link is on your clipboard.", ToolTipIcon.Info); } catch (Exception) { }
                }
            };
            ToolStripMenuItem log = new ToolStripMenuItem("Open the log");
            log.Click += delegate { Open(File.Exists(Paths.BotLog) ? Paths.BotLog : Paths.AppHome); };
            ToolStripMenuItem data = new ToolStripMenuItem("Open the data folder");
            data.Click += delegate { Directory.CreateDirectory(Paths.AppHome); Open(Paths.AppHome); };
            ToolStripMenuItem restart = new ToolStripMenuItem("Restart the bot");
            restart.Click += delegate { RestartBot(); };
            startupItem.Click += delegate { ToggleStartup(); };
            ToolStripMenuItem manual = new ToolStripMenuItem("User manual");
            manual.Visible = Manual.Available;
            manual.Click += delegate
            {
                if (!Manual.Open()) tray.ShowBalloonTip(4000, "Kevin", "The manual could not be opened. The log has the reason.", ToolTipIcon.Warning);
            };
            ToolStripMenuItem about = new ToolStripMenuItem("About");
            about.Click += delegate { About(); };
            ToolStripMenuItem quit = new ToolStripMenuItem("Quit");
            quit.Click += delegate { Quit(); };

            updateItem.Font = new Font(updateItem.Font, FontStyle.Bold);
            updateItem.Visible = false;
            updateItem.Click += delegate { OpenUpdatePage(); };

            menu.Items.Add(statusItem);
            menu.Items.Add(updateItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(settings);
            menu.Items.Add(inviteItem);
            menu.Items.Add(copyItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(log);
            menu.Items.Add(data);
            menu.Items.Add(restart);
            menu.Items.Add(startupItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(manual);
            menu.Items.Add(about);
            menu.Items.Add(quit);
            menu.Opening += delegate { RefreshMenu(); };

            tray.ContextMenuStrip = menu;
            tray.DoubleClick += delegate { OpenSettings(); };
            tray.BalloonTipClicked += delegate
            {
                if (lastBalloonKind == "setup" || lastBalloonKind == "error" || lastBalloonKind == "warning") OpenSettings();
                else if (lastBalloonKind == "update") OpenUpdatePage();
            };
            SetIcon("starting");
            tray.Text = Paths.Title + ": starting";
            tray.Visible = true;

            bot.Exited += delegate(string kind)
            {
                ui.BeginInvoke(new MethodInvoker(delegate
                {
                    if (quitting) return;
                    crashed = kind == "gaveup";
                    if (crashed) Balloon("error", "The bot stopped", "It kept stopping. Open the log from the tray menu to see why, then choose Restart the bot.", ToolTipIcon.Error);
                    Tick();
                }));
            };

            timer.Interval = 2000;
            timer.Tick += delegate { Tick(); };
        }

        public void Run()
        {
            try
            {
                Runtime.Ensure();
                if (BuildInfo.Locked) Access.Password = Access.Saved();
                bot.Start();
            }
            catch (Exception e)
            {
                Log.Write("Start-up failed: " + e);
                MessageBox.Show("Kevin could not start.\n\n" + e.Message + "\n\nThe log is in " + Paths.LogsDir, "Kevin - Virtual Airline Scheduler", MessageBoxButtons.OK, MessageBoxIcon.Error);
                tray.Visible = false;
                return;
            }
            KeepStartupHere();
            SystemEventsHook();
            timer.Start();
            Application.Run();
        }

        private void SystemEventsHook()
        {
            // Windows is signing out or shutting down: let the bot disconnect properly first.
            Microsoft.Win32.SystemEvents.SessionEnding += delegate { if (!quitting) { quitting = true; bot.Stop(status); } };
        }

        /// <summary>
        /// Everything was reset from the settings page. "Start with Windows" is one of the settings and only the launcher keeps it. A test
        /// or debug build, or one pointed at another folder, shares the entry with the real bot and leaves it alone.
        /// </summary>
        private void NoticeReset()
        {
            try
            {
                if (!File.Exists(Paths.ResetMarker)) return;
                File.Delete(Paths.ResetMarker);
                bool ownEntry = !BuildInfo.Test && !BuildInfo.Debug && string.IsNullOrEmpty(Environment.GetEnvironmentVariable("FPB_HOME"));
                if (ownEntry && StartupEnabled()) ToggleStartup();
                openedSetup = true; // the settings page is what asked, so it is already open
                announcedOnline = false;
                Log.Write("Everything was reset from the settings page");
            }
            catch (Exception e) { Log.Write("Could not finish the reset: " + e.Message); }
        }

        private void Tick()
        {
            NoticeReset();
            BotStatus s = BotStatus.Read();
            if (s != null) status = s;
            string phase;
            string text;
            if (crashed || bot.GaveUp) { phase = "error"; text = "The bot stopped. Open the log, then restart it."; }
            else if (!bot.Running && status == null) { phase = "starting"; text = "Starting…"; }
            else if (status == null) { phase = "starting"; text = "Starting…"; }
            else { phase = status.Phase; text = status.Message; }

            string key = phase + "|" + text;
            if (key != shownKey)
            {
                shownKey = key;
                SetIcon(phase);
                tray.Text = Truncate(Paths.Title + ": " + Friendly(phase), 63);
                OnPhase(phase, text);
            }
            // Said once each time it appears: the owner may never open the settings page.
            bool warned = status != null && status.Warning.Length > 0;
            if (warned && !announcedWarning) Balloon("warning", "Kevin needs attention", Truncate(status.Warning, 200), ToolTipIcon.Warning);
            announcedWarning = warned;
            AnnounceUpdate();
            RefreshMenu();
        }

        /// <summary>Tell the host, once per release, that a newer version is out. The menu item stays until they update.</summary>
        private void AnnounceUpdate()
        {
            if (status == null || status.SafeUpdateUrl == null || !status.UpdateAnnounce) return;
            if (status.UpdateLatest == announcedUpdate) return;
            announcedUpdate = status.UpdateLatest;
            Log.Write("A newer version is available (" + status.UpdateLatest + "); showing the notice.");
            Balloon("update", "A new version of Kevin is available", "Version " + Truncate(status.UpdateLatest, 20) + " is out. Click here to open the download page.", ToolTipIcon.Info);
        }

        private void OpenUpdatePage()
        {
            string url = status != null ? status.SafeUpdateUrl : null;
            if (url != null) Open(url);
        }

        private void OnPhase(string phase, string text)
        {
            // The settings page (the Status tab first, so its own built-in connection test is seen running) is opened once,
            // automatically, the moment the bot has anything to show: every time it is closed and run again, not only while
            // it is locked or not yet set up. A protected build still shows its password box there first; nothing here skips it.
            if (!openedSetup && status != null && status.SettingsUrl != null) { openedSetup = true; OpenSettings(); }

            if (phase == "locked")
            {
                Balloon("setup", "Password needed", "Click here to enter the password.", ToolTipIcon.Info);
            }
            else if (phase == "needs-setup")
            {
                Balloon("setup", "Finish setting up", "Click here to enter your Discord bot token.", ToolTipIcon.Info);
            }
            else if (phase == "online" && !announcedOnline)
            {
                announcedOnline = true;
                Balloon("online", "Kevin is online", status != null && status.BotName.Length > 0 ? status.BotName + " is running. It keeps working while this icon is here." : "The bot is running.", ToolTipIcon.Info);
                ShowStartupTipOnce();
            }
            else if (phase == "error")
            {
                Balloon("error", "Kevin needs attention", Truncate(text, 200), ToolTipIcon.Warning);
            }
        }

        private void ShowStartupTipOnce()
        {
            try
            {
                string marker = Path.Combine(Paths.AppHome, ".startup-tip");
                if (File.Exists(marker) || StartupEnabled()) return;
                File.WriteAllText(marker, "shown");
                Balloon("tip", "Keep the bot running", "Right-click this icon and choose Start with Windows so it comes back after a restart.", ToolTipIcon.Info);
            }
            catch (Exception) { }
        }

        private void RefreshMenu()
        {
            string line;
            if (crashed || bot.GaveUp) line = "The bot has stopped";
            else if (status == null) line = "Starting…";
            else if (status.Phase == "online" && status.Warning.Length > 0) line = "Online, but needs attention (open the settings)";
            else if (status.Phase == "online") line = "Online" +(status.BotName.Length > 0 ? " as " + status.BotName : "") + " (" + status.Servers + (status.Servers == 1 ? " server)" : " servers)");
            else line = Friendly(status.Phase) + (status.Message.Length > 0 ? ": " + status.Message : "");
            statusItem.Text = Truncate(line, 70);
            bool hasUpdate = status != null && status.SafeUpdateUrl != null;
            updateItem.Visible = hasUpdate;
            if (hasUpdate) updateItem.Text = Truncate("A new version is available: " + status.UpdateLatest, 60);
            bool hasInvite = status != null && status.InviteUrl.Length > 0;
            inviteItem.Enabled = hasInvite;
            copyItem.Enabled = hasInvite;
            startupItem.Checked = StartupEnabled();
        }

        private static string Friendly(string phase)
        {
            switch (phase)
            {
                case "online": return "online";
                case "locked": return "waiting for the password";
                case "needs-setup": return "needs setup";
                case "starting": return "starting";
                case "retrying": return "not online yet, trying again";
                case "error": return "needs attention";
                case "stopped": return "stopped";
                default: return phase;
            }
        }

        private void Balloon(string kind, string title, string text, ToolTipIcon icon)
        {
            lastBalloonKind = kind;
            try { tray.ShowBalloonTip(6000, title, text, icon); } catch (Exception) { }
        }

        private void SetIcon(string phase)
        {
            Color dot;
            switch (phase)
            {
                case "online": dot = Color.FromArgb(46, 160, 67); break;
                case "error": dot = Color.FromArgb(214, 64, 69); break;
                case "stopped": dot = Color.FromArgb(140, 140, 140); break;
                default: dot = Color.FromArgb(232, 162, 0); break;
            }
            using (Bitmap b = new Bitmap(baseIcon))
            {
                using (Graphics g = Graphics.FromImage(b))
                {
                    g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                    int d = Math.Max(8, b.Width / 2 - 2);
                    Rectangle r = new Rectangle(b.Width - d - 1, b.Height - d - 1, d, d);
                    using (SolidBrush ring = new SolidBrush(Color.White)) g.FillEllipse(ring, r.X - 2, r.Y - 2, r.Width + 4, r.Height + 4);
                    using (SolidBrush fill = new SolidBrush(dot)) g.FillEllipse(fill, r);
                }
                IntPtr h = b.GetHicon();
                Icon previous = currentIcon;
                currentIcon = (Icon)Icon.FromHandle(h).Clone();
                Native.DestroyIcon(h);
                tray.Icon = currentIcon;
                if (previous != null) previous.Dispose();
            }
        }

        private void OpenSettings()
        {
            BotStatus s = status ?? BotStatus.Read();
            if (s != null && s.SettingsUrl != null) Open(s.SettingsUrl);
            else tray.ShowBalloonTip(3000, "Kevin", "The bot is still starting. Try again in a moment.", ToolTipIcon.Info);
        }

        private static void Open(string target)
        {
            Shell.Open(target);
        }

        private void RestartBot()
        {
            crashed = false;
            shownKey = "";
            status = null;
            ThreadPool.QueueUserWorkItem(delegate
            {
                try { bot.Restart(BotStatus.Read()); }
                catch (Exception e) { Log.Write("Restart failed: " + e.Message); }
            });
        }

        private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string RunValue = "FlightPanelBot";

        private static bool StartupEnabled()
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RunKey, false)) return k != null && k.GetValue(RunValue) != null;
            }
            catch (Exception) { return false; }
        }

        /// <summary>
        /// "Start with Windows" starts whichever copy was run last: the program is a folder, and a new version may be put somewhere new.
        /// Only an entry that is already there is changed, and never by a test or debug build or one pointed at another folder.
        /// </summary>
        private static void KeepStartupHere()
        {
            if (BuildInfo.Test || BuildInfo.Debug || !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("FPB_HOME"))) return;
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RunKey, true))
                {
                    if (k == null) return;
                    string at = k.GetValue(RunValue) as string;
                    string here = "\"" + Application.ExecutablePath + "\"";
                    if (at == null || string.Equals(at, here, StringComparison.OrdinalIgnoreCase)) return;
                    k.SetValue(RunValue, here);
                    Log.Write("Start with Windows now starts this copy: " + Application.ExecutablePath);
                }
            }
            catch (Exception e) { Log.Write("Could not update start-with-Windows: " + e.Message); }
        }

        private void ToggleStartup()
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RunKey))
                {
                    if (StartupEnabled()) k.DeleteValue(RunValue, false);
                    else k.SetValue(RunValue, "\"" + Application.ExecutablePath + "\"");
                }
            }
            catch (Exception e) { Log.Write("Could not change start-with-Windows: " + e.Message); }
            RefreshMenu();
        }

        private void About()
        {
            MessageBox.Show(
                "Kevin - Virtual Airline Scheduler " + BuildInfo.Version + "\nBy UncappingBadger\n\n" +
                "Keeps your virtual airline's flight panel running in your own Discord server.\n" +
                "Unofficial: not affiliated with, endorsed by, or sponsored by FsHub, Aeroconomy, AeroDAQ, VATSIM or Discord.\n\n" +
                "Settings, data and logs: " + Paths.AppHome + "\n" +
                "Licence: MIT. Includes Node.js and other open-source software; see THIRD_PARTY_NOTICES.txt that came with this program.",
                "About Kevin - Virtual Airline Scheduler", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        private void Quit()
        {
            if (quitting) return;
            quitting = true;
            tray.Text = Paths.Title + ": stopping";
            ThreadPool.QueueUserWorkItem(delegate
            {
                try { bot.Stop(status ?? BotStatus.Read()); } catch (Exception) { }
                ui.BeginInvoke(new MethodInvoker(delegate { tray.Visible = false; Application.Exit(); }));
            });
        }

        private static string Truncate(string s, int max)
        {
            if (s == null) return "";
            return s.Length <= max ? s : s.Substring(0, max - 1) + "…";
        }

        public void Dispose()
        {
            timer.Dispose();
            tray.Visible = false;
            tray.Dispose();
            menu.Dispose();
            if (currentIcon != null) currentIcon.Dispose();
            baseIcon.Dispose();
        }
    }

    internal static class Program
    {
        private static string HomeHash()
        {
            using (MD5 md5 = MD5.Create())
            {
                byte[] h = md5.ComputeHash(Encoding.UTF8.GetBytes(Paths.AppHome.ToLowerInvariant()));
                return BitConverter.ToString(h).Replace("-", "").Substring(0, 16);
            }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            if (args.Length >= 2 && args[0] == "--selftest") return SelfTest(args[1]);

            bool created;
            using (Mutex single = new Mutex(true, "Local\\FlightPanelBot.Host." + HomeHash(), out created))
            {
                if (!created)
                {
                    // Already running: bring up its setup page instead of starting a second bot. When what is running is another version, say so: opening
                    // its page alone would look as if the new one had started.
                    BotStatus s = BotStatus.Read();
                    if (s != null && s.Version.Length > 0 && s.Version != BuildInfo.Version)
                    {
                        MessageBox.Show("Kevin - Virtual Airline Scheduler " + s.Version + " is still running, so version " + BuildInfo.Version + " has not started.\n\n" +
                            "Quit the one that is running (right-click its icon near the clock, then Quit), then start this one again.", "Kevin - Virtual Airline Scheduler", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    }
                    else if (s != null && s.SettingsUrl != null) Shell.Open(s.SettingsUrl);
                    else MessageBox.Show("Kevin is already running. Look for its icon near the clock (it may be under the ^ arrow).", "Kevin - Virtual Airline Scheduler", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return 0;
                }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                using (TrayApp app = new TrayApp()) app.Run();
                GC.KeepAlive(single);
            }
            return 0;
        }

        /// <summary>
        /// A headless check for the build: check the files beside it, start the bot, wait for its setup page, ask it for its
        /// state, ask it to quit, and write what happened to a file. No window, no tray icon.
        /// </summary>
        private static int SelfTest(string outFile)
        {
            StringBuilder report = new StringBuilder();
            int result = 1;
            BotProcess bot = new BotProcess();
            BotStatus status = null;
            try
            {
                report.AppendLine("folder=" + Paths.Install);
                report.AppendLine("node_exists=" + File.Exists(Runtime.NodeExe));
                report.AppendLine("bot_exists=" + File.Exists(Runtime.BotScript));
                report.AppendLine("manual_exists=" + Manual.Available);
                Runtime.Ensure();
                report.AppendLine("files_ok=True");
                report.AppendLine("locked=" + BuildInfo.Locked);
                string given = Environment.GetEnvironmentVariable("FPB_PASSWORD");
                if (BuildInfo.Locked && string.IsNullOrEmpty(given)) throw new Exception("Set FPB_PASSWORD to the build's password to test a protected build.");
                Access.OnDisk = !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("FPB_HOME"));
                status = StartAndWait(bot);
                report.AppendLine("phase=" + status.Phase);
                report.AppendLine("message=" + status.Message);
                report.AppendLine("port=" + status.Port);

                string baseUrl = "http://127.0.0.1:" + status.Port;
                report.AppendLine("page=" + Get(baseUrl + "/?k=" + Uri.EscapeDataString(status.Key), null));
                report.AppendLine("page_without_key=" + Get(baseUrl + "/", null));
                report.AppendLine("state=" + Get(baseUrl + "/api/state", status.Key));
                if (BuildInfo.Locked)
                {
                    report.AppendLine("wrong_password=" + Unlock(baseUrl, status.Key, "not the password"));
                    report.AppendLine("right_password=" + Unlock(baseUrl, status.Key, given));
                    for (int i = 0; i < 80 && Access.Password != given; i++) Thread.Sleep(250);
                    report.AppendLine("password_handed_over=" + (Access.Password == given));
                    report.AppendLine("state_unlocked=" + Get(baseUrl + "/api/state", status.Key));
                    bot.Stop(status);

                    // Started again, as the next launch would be: with what was kept, if this test has a data folder to keep it in.
                    if (Access.OnDisk) Access.Password = Access.Saved();
                    report.AppendLine("kept_on_disk=" + (Access.OnDisk && Access.Password == given));
                    status = StartAndWait(bot);
                    report.AppendLine("phase_next_start=" + status.Phase);
                }
                result = 0;
            }
            catch (Exception e) { report.AppendLine("error=" + e.Message); }
            finally
            {
                try { bot.Stop(status); } catch (Exception) { }
                report.AppendLine("bot_running_after_quit=" + bot.Running);
                try { File.WriteAllText(outFile, report.ToString()); } catch (Exception) { }
            }
            return result;
        }

        /// <summary>Start the bot and wait until it says how to reach its setup page.</summary>
        private static BotStatus StartAndWait(BotProcess bot)
        {
            bot.Start();
            BotStatus status = null;
            for (int i = 0; i < 160 && (status == null || status.Port == 0); i++) { Thread.Sleep(250); status = BotStatus.Read(); }
            if (status == null || status.Port == 0) throw new Exception("The bot never published its status.");
            return status;
        }

        /// <summary>What the setup page's password screen does; returns the status code of the answer.</summary>
        private static string Unlock(string baseUrl, string key, string password)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(baseUrl + "/api/unlock");
                req.Method = "POST";
                req.ContentType = "application/json";
                req.Headers["X-FPB-Key"] = key;
                req.Timeout = 10000;
                req.Proxy = null;
                Dictionary<string, object> answer = new Dictionary<string, object>();
                answer["password"] = password;
                byte[] body = Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(answer));
                req.ContentLength = body.Length;
                using (Stream s = req.GetRequestStream()) s.Write(body, 0, body.Length);
                using (HttpWebResponse res = (HttpWebResponse)req.GetResponse()) return ((int)res.StatusCode).ToString();
            }
            catch (WebException we)
            {
                HttpWebResponse r = we.Response as HttpWebResponse;
                return r != null ? ((int)r.StatusCode).ToString() : "failed: " + we.Message;
            }
        }

        private static string Get(string url, string key)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                req.Timeout = 5000;
                req.Proxy = null;
                if (key != null) req.Headers["X-FPB-Key"] = key;
                using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
                using (StreamReader sr = new StreamReader(res.GetResponseStream(), Encoding.UTF8))
                {
                    string body = sr.ReadToEnd();
                    return (int)res.StatusCode + " " + (body.Length > 160 ? body.Substring(0, 160) : body).Replace("\r", " ").Replace("\n", " ");
                }
            }
            catch (WebException we)
            {
                HttpWebResponse r = we.Response as HttpWebResponse;
                return r != null ? ((int)r.StatusCode).ToString() : "failed: " + we.Message;
            }
        }
    }
}
