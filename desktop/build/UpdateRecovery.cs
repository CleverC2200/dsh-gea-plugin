using System;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Threading;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

[assembly: System.Reflection.AssemblyProduct("Synear GEA")]
[assembly: System.Reflection.AssemblyTitle("GEA Update Recovery")]
namespace GeaUpdate {
    static class Recovery {
        const string Install = @"Software\Synear GEA\Installer";
        const string Pending = @"Software\Synear GEA\PendingUpdate";
        const string Login = @"Software\Microsoft\Windows\CurrentVersion\RunOnce";
        const string LoginName = "!Synear GEA Update";
        const string LegacyId = "6a6743eb-e8a2-51c1-bd58-37428caebe5c";
        const string Legacy = @"Software\" + LegacyId;
        static readonly string Log = Path.Combine(Path.GetTempPath(), "Synear-GEA-" + Payload.Version + "-recovery.log");

        [DllImport("advapi32.dll")]
        static extern int RegFlushKey(SafeRegistryHandle key);

        static int Arm(string installer, string dir, string command) {
            using (var login = Registry.CurrentUser.CreateSubKey(Login)) {
                login.SetValue(LoginName, command);
                int error = RegFlushKey(login.Handle);
                if (error != 0) return error;
            }
            if (Read(Pending, "Version") != Payload.Version || Read(Pending, "Target") != dir ||
                Read(Pending, "Source") != installer || Read(Login, LoginName) != command) return 1605;
            return 0;
        }

        internal static void Record(string stage) {
            try {
                using (var file = new FileStream(Log, FileMode.Append, FileAccess.Write, FileShare.ReadWrite))
                using (var writer = new StreamWriter(file)) {
                    writer.WriteLine(DateTime.UtcNow.ToString("o") + " " + stage);
                    writer.Flush();
                    if (stage == "armed" || stage == "resume" || stage == "install-exit 0") file.Flush(true);
                }
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }

        static string Read(string key, string name) {
            using (var k = Registry.CurrentUser.OpenSubKey(key)) return k == null ? null : k.GetValue(name) as string;
        }

        static bool Local(string path) {
            if (String.IsNullOrEmpty(path) || path.Length < 4 || path[1] != ':' || path[2] != '\\' ||
                Path.GetFullPath(path) != path || new DriveInfo(path.Substring(0, 3)).DriveType != DriveType.Fixed) return false;
            for (var item = path; item != null; item = Path.GetDirectoryName(item))
                if ((File.GetAttributes(item) & FileAttributes.ReparsePoint) != 0) return false;
            return true;
        }

        static string Hash(string path) {
            if (!File.Exists(path) || !Local(path)) return null;
            using (var stream = File.OpenRead(path))
            using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
        }

        static bool Registered(string dir) {
            var location = Read(Install, "InstallLocation") ?? Read(Legacy, "InstallLocation");
            return location != null && String.Equals(location.TrimEnd('\\'), dir, StringComparison.OrdinalIgnoreCase);
        }

        static bool CanReplace(string exe, string archive) {
            using (var identity = WindowsIdentity.GetCurrent()) {
                if (new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator)) return true;
                foreach (string path in new string[] { exe, archive }) {
                    if (!File.Exists(path)) continue;
                    try {
                        var owner = File.GetAccessControl(path, AccessControlSections.Owner).GetOwner(typeof(SecurityIdentifier));
                        if (!owner.Equals(identity.User)) return false;
                    } catch (UnauthorizedAccessException) { return false; }
                }
                return true;
            }
        }

        static bool InterruptedMigration(string dir) {
            if (Read(Install, "InstallLocation") != null || Read(Install, "Version") != null ||
                Read(Legacy, "InstallLocation") != null || String.IsNullOrEmpty(Read(Pending, "LegacyVersion"))) return false;
            string exe = Hash(Path.Combine(dir, "GEA Desktop.exe"));
            string archive = Hash(Path.Combine(dir, @"resources\app.asar"));
            return (exe != null && (exe == Payload.Exe || exe == Read(Pending, "PreviousExe"))) ||
                (archive != null && (archive == Payload.Archive || archive == Read(Pending, "PreviousArchive")));
        }

        static bool Complete(string dir) {
            return Registered(dir) && Read(Install, "Version") == Payload.Version &&
                Hash(Path.Combine(dir, "GEA Desktop.exe")) == Payload.Exe &&
                Hash(Path.Combine(dir, @"resources\app.asar")) == Payload.Archive;
        }

        static bool Verified(string dir, UpdateProgress view) {
            if (!Registered(dir) || Read(Install, "Version") != Payload.Version) return false;
            if (InstalledFiles.Verify(dir, view)) return true;
            Record("payload-damaged");
            view.Repairing = true;
            return false;
        }

        static bool HasDesktopHost(int pid) {
            string query = "SELECT CommandLine FROM Win32_Process WHERE ParentProcessId=" + pid;
            using (var search = new ManagementObjectSearcher(query)) {
                search.Options.Timeout = TimeSpan.FromSeconds(5);
                using (var rows = search.Get()) foreach (ManagementObject row in rows) using (row) {
                    string command = Convert.ToString(row["CommandLine"]).Replace('\\', '/');
                    if (command.IndexOf("dsh-desktop-host/lib/index.js", StringComparison.OrdinalIgnoreCase) >= 0) return true;
                }
            }
            return false;
        }

        static bool Visible(string exe) {
            foreach (var p in Process.GetProcessesByName("GEA Desktop")) using (p) {
                try {
                    if (p.MainWindowHandle != IntPtr.Zero && String.Equals(p.MainModule.FileName, exe, StringComparison.OrdinalIgnoreCase) && HasDesktopHost(p.Id)) return true;
                } catch (InvalidOperationException) { } catch (System.ComponentModel.Win32Exception) { }
            }
            return false;
        }

        static bool Launch(string dir, bool updated) {
            string exe = Path.Combine(dir, "GEA Desktop.exe");
            if (Visible(exe)) return true;
            Record(updated ? "launch-update" : "launch-previous");
            using (var process = Process.Start(new ProcessStartInfo(exe, updated ? "--updated" : "") {
                UseShellExecute = false, WorkingDirectory = dir
            })) {
                var waiting = Stopwatch.StartNew();
                while (waiting.Elapsed < TimeSpan.FromMinutes(10)) {
                    if (Visible(exe)) {
                        Thread.Sleep(1200);
                        if (Visible(exe)) return true;
                    }
                    if (process.HasExited) return false;
                    Thread.Sleep(1000);
                }
            }
            return false;
        }

        static bool EngineFinished(int workerId, DateTime started) {
            string query = "SELECT ProcessId,CommandLine FROM Win32_Process WHERE Name='msiexec.exe' AND ParentProcessId=" + workerId;
            using (var search = new ManagementObjectSearcher(query)) {
                search.Options.Timeout = TimeSpan.FromSeconds(5);
                using (var rows = search.Get()) foreach (ManagementObject row in rows) using (row) {
                    string command = Convert.ToString(row["CommandLine"]);
                    if (command.IndexOf(@"\Synear-GEA.msi", StringComparison.OrdinalIgnoreCase) < 0) continue;
                    try {
                        using (var engine = Process.GetProcessById(Convert.ToInt32(row["ProcessId"]))) {
                            if (engine.StartTime < started || engine.SessionId != Process.GetCurrentProcess().SessionId) continue;
                            Record("waiting-for-engine");
                            if (!engine.WaitForExit(900000)) return false;
                        }
                    } catch (ArgumentException) { }
                }
            }
            return true;
        }

        static int Apply(string installer, string dir, bool resume, UpdateProgress view) {
            bool interrupted = false;
            for (int i = 0; i < 90; i++) {
                view.BeginInstall();
                using (var task = Process.Start(new ProcessStartInfo(installer, resume ? "/S --gea-replay" : "/S --gea-apply") {
                    UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(installer)
                })) {
                    var started = task.StartTime;
                    while (!task.WaitForExit(600)) view.ReadInstaller();
                    if (task.ExitCode == 0 && (!Registered(dir) || Read(Install, "Version") != Payload.Version)) {
                        Record("registration-unconfirmed");
                        return 1603;
                    }
                    Record("install-exit " + task.ExitCode);
                    if (task.ExitCode == 0) return 0;
                    view.Current = UpdateProgress.Stage.Waiting;
                    if (!EngineFinished(task.Id, started)) return 1618;
                    if (task.ExitCode != 1618) {
                        if (task.ExitCode != 1 && task.ExitCode >= 0) return task.ExitCode;
                        if (Complete(dir)) return 0;
                        if (interrupted) return task.ExitCode;
                        interrupted = true;
                    }
                }
                Thread.Sleep(5000);
            }
            return 1618;
        }

        static int Run(string installer, string dir, bool resume, UpdateProgress view) {
            if (!Local(installer) || !Local(dir) || (!Registered(dir) && !resume)) return 1605;
            string command = "\"" + installer + "\" /S --gea-resume";
            if (command.Length > 260) return 206;
            string exe = Path.Combine(dir, "GEA Desktop.exe");
            string archive = Path.Combine(dir, @"resources\app.asar");
            int code = 0;
            using (var pending = resume ? Registry.CurrentUser.OpenSubKey(Pending) : Registry.CurrentUser.CreateSubKey(Pending)) {
                if (pending == null) return 1605;
                string original = dir;
                bool relocate = false;
                if (resume) {
                    original = (string)pending.GetValue("Target");
                    relocate = (string)pending.GetValue("UserInstall") == UserInstall.Destination;
                    if (original != dir && !(relocate && dir == UserInstall.Destination && Registered(dir))) return 1605;
                    if ((string)pending.GetValue("Version") != Payload.Version ||
                        (string)pending.GetValue("Source") != installer) return 1605;
                    if (!Registered(dir) && !InterruptedMigration(dir)) return 1605;
                    Record("resume");
                } else {
                    pending.SetValue("Version", Payload.Version);
                    pending.SetValue("Source", installer);
                    pending.SetValue("Target", dir);
                    pending.SetValue("PreviousExe", Hash(exe) ?? "");
                    pending.SetValue("PreviousArchive", Hash(archive) ?? "");
                    pending.SetValue("PreviousVersion", Read(Install, "Version") ?? "");
                    string legacyVersion = Read(Legacy, "InstallLocation") == null ? null :
                        Read(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\" + LegacyId, "DisplayVersion");
                    pending.SetValue("LegacyVersion", legacyVersion ?? "");
                    relocate = !String.IsNullOrEmpty(legacyVersion) && !CanReplace(exe, archive) && UserInstall.Available(dir);
                    pending.SetValue("UserInstall", relocate ? UserInstall.Destination : "");
                    code = RegFlushKey(pending.Handle);
                    if (code == 0) code = Arm(installer, dir, command);
                    Record(code == 0 ? "armed" : "registration-error " + code);
                }
                if (relocate && code == 0) {
                    view.Migrating = true;
                    Record("user-install");
                    try {
                        Directory.CreateDirectory(UserInstall.Destination);
                        if (!Local(UserInstall.Destination)) code = 5;
                        else dir = UserInstall.Destination;
                    } catch (UnauthorizedAccessException) { code = 5; }
                    catch (IOException) { code = 5; }
                }
                bool updated = Verified(dir, view);
                if (!updated && code == 0) {
                    string installed = Read(Install, "Version") ?? "";
                    if (resume && installed != Payload.Version && installed != (string)pending.GetValue("PreviousVersion")) return 1605;
                    if (!CanReplace(Path.Combine(dir, "GEA Desktop.exe"), Path.Combine(dir, @"resources\app.asar"))) {
                        Record("owner-mismatch");
                        code = 5;
                    } else {
                        if (view.Repairing) Record("repair-start");
                        code = Apply(installer, dir, resume || relocate, view);
                    }
                    if (code == 1618 || code == 3010 || code == 1641) return code;
                    bool repairing = view.Repairing;
                    updated = Verified(dir, view);
                    if (!updated && !repairing && view.Repairing && code == 0) {
                        Record("repair-start");
                        code = Apply(installer, dir, true, view);
                        updated = Verified(dir, view);
                    }
                }
                if (!updated && relocate) dir = original;
                bool previous = !updated && code != 0 && Registered(dir) &&
                    (Read(Install, "Version") ?? "") == (string)pending.GetValue("PreviousVersion") &&
                    Hash(exe) == (string)pending.GetValue("PreviousExe") && Hash(archive) == (string)pending.GetValue("PreviousArchive");
                if (!updated && !previous) return code == 0 ? 1603 : code;
                bool linked = true;
                if (updated && relocate) {
                    view.Current = UpdateProgress.Stage.Shortcuts;
                    try { linked = UserInstall.Connect(original); }
                    catch (Exception ex) { Record("shortcut-error " + ex.GetType().Name); linked = false; }
                    Record(linked ? "shortcuts-ready" : "shortcuts-incomplete");
                }
                view.Current = updated ? UpdateProgress.Stage.Opening : UpdateProgress.Stage.Previous;
                if (!Launch(dir, updated)) {
                    Record("window-or-host-not-ready");
                    return 1603;
                }
                if (!linked) return 1603;
                if (updated) code = 0;
                Record(updated ? "update-window" : "previous-window");
            }
            if (!resume) using (var login = Registry.CurrentUser.OpenSubKey(Login, true)) {
                if (login != null && (string)login.GetValue(LoginName) == command) login.DeleteValue(LoginName, false);
            }
            Registry.CurrentUser.DeleteSubKey(Pending, false);
            return code;
        }

        [STAThread]
        static int Main(string[] args) {
            try {
                if (args.Length != 3 || (args[2] != "begin" && args[2] != "resume")) return 87;
                using (var gate = new Mutex(false, @"Local\SynearGEAUpdateRecovery")) {
                    try { if (!gate.WaitOne(0)) return 1618; } catch (AbandonedMutexException) { }
                    try {
                        using (var view = new UpdateProgress(args[2] == "resume")) {
                            int result = Run(args[0], Path.GetFullPath(args[1]).TrimEnd('\\'), args[2] == "resume", view);
                            Record("finished " + result);
                            return result;
                        }
                    }
                    finally { gate.ReleaseMutex(); }
                }
            } catch (Exception ex) {
                Record("error " + ex.GetType().Name);
                return 1603;
            }
        }
    }
}
