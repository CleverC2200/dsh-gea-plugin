using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Security.Cryptography;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Threading;
using Microsoft.Win32;

[assembly: System.Reflection.AssemblyProduct("Synear GEA")]
[assembly: System.Reflection.AssemblyTitle("GEA Update Recovery")]
namespace GeaUpdate {
    static partial class Recovery {
        const string Install = @"Software\Synear GEA\Installer";
        const string Pending = @"Software\Synear GEA\PendingUpdate";
        const string Login = @"Software\Microsoft\Windows\CurrentVersion\RunOnce";
        const string LoginName = "!Synear GEA Update";
        const string Legacy = @"Software\6a6743eb-e8a2-51c1-bd58-37428caebe5c";
        static string Log { get { return Path.Combine(Path.GetTempPath(), "Synear-GEA-" + Payload.Version + "-recovery.log"); } }

        static UpdateProgress view;
        internal static void Record(string stage) {
            if (view != null) {
                if (stage.StartsWith("phase-verifying-files")) view.Current = UpdateProgress.Stage.Verifying;
                else if (stage.StartsWith("phase-repairing-shortcuts")) view.Current = UpdateProgress.Stage.Shortcuts;
                else if (stage.StartsWith("phase-verifying-readiness")) view.Current = UpdateProgress.Stage.Opening;
                else if (stage.StartsWith("installed-pending-reboot")) view.Current = UpdateProgress.Stage.Reboot;
                else if (stage.StartsWith("waiting-for-engine")) view.Current = UpdateProgress.Stage.Waiting;
            }
            try { File.AppendAllText(Log, DateTime.UtcNow.ToString("o") + " " + stage + Environment.NewLine); }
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

        static bool Complete(string dir) {
            if (!Registered(dir) || Read(Install, "Version") != Payload.Version) return false;
            var manifest = Scope(dir, "", false, launching: true);
            return manifest["GEA Desktop.exe"] == Payload.Exe && manifest[@"resources\app.asar"] == Payload.Archive &&
                InstalledFiles.Verify(dir, manifest, view == null ? null : view.VerifiedFiles);
        }

        const string Rollback = @"Software\Synear GEA\InstallerRollback";
        const string Uninstall = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\6a6743eb-e8a2-51c1-bd58-37428caebe5c";

        static Dictionary<string, string> Scope(string dir, string legacy, bool check, Dictionary<string, string> core = null, bool launching = false) {
            if (core == null) core = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var files = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            bool known = legacy == "";
            bool system = known && Read(Install, "CompilerSource") == "system";
            using (var lines = new StreamReader(typeof(Recovery).Assembly.GetManifestResourceStream("Rollback.txt"))) {
                string line;
                while ((line = lines.ReadLine()) != null) {
                    var parts = line.Split('|');
                    if (parts[0] == "P" || parts[0] == "I") {
                        if (parts[0] == "I" && system) {
                            if (parts[2] != "d3dcompiler_47.dll") throw new InvalidDataException();
                            if ((check || launching) && (RollbackFiles.Original(dir, parts[2]) != null || !WindowsCompiler.Ready(Record)))
                                throw new InvalidDataException();
                            continue;
                        }
                        if (check && parts[0] == "I") RollbackFiles.CheckReusable(dir, parts[2], parts[1], launching);
                        files.Add(parts[2], parts[1]);
                    }
                    else if (parts[1] == legacy) {
                        if (parts[0] == "F") files.Add(parts[2], "");
                        else if (parts[0] == "V") {
                            known = true;
                            core.Add("GEA Desktop.exe", parts[2]);
                            core.Add(@"resources\app.asar", parts[3]);
                            core.Add("Uninstall GEA Desktop.exe", null);
                        }
                    }
                }
            }
            if (!known || !files.ContainsKey("GEA Desktop.exe") || !files.ContainsKey(@"resources\app.asar")) throw new InvalidDataException();
            bool repair = legacy == "" && Read(Install, "Version") == Payload.Version;
            if (legacy == "") {
                core.Add("GEA Desktop.exe", null);
                core.Add(@"resources\app.asar", null);
            }
            foreach (string relative in new List<string>(core.Keys)) {
                if (check) {
                    string original = RollbackFiles.Original(dir, relative);
                    if (repair && original == null) core.Remove(relative);
                    else if (original == null || (core[relative] != null && original != core[relative])) throw new InvalidDataException();
                    else core[relative] = original;
                } else if (repair) core.Remove(relative);
            }
            if (legacy == "" && check && Read(Install, "Version") != Payload.Version) {
                var previous = ManagedInstallation.Files(dir, Read(Install, "Version"), system, Record);
                foreach (string relative in files.Keys)
                    if (!previous.ContainsKey(relative) && RollbackFiles.Original(dir, relative) != null) throw new InvalidDataException();
                foreach (var pair in previous) {
                    if (!files.ContainsKey(pair.Key)) files.Add(pair.Key, "");
                    core[pair.Key] = pair.Value;
                }
            }
            return files;
        }

        static string Snapshot(Guid id) {
            string folder = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (!Local(folder)) throw new InvalidDataException();
            return Path.Combine(folder, "Synear-GEA-rollback-" + id.ToString("N") + ".zip");
        }

        static bool Settle(string dir, string action, ref string phase, Func<int> available = null) {
            phase = "marker";
            string marker = Read(Rollback, "Active");
            bool required = RollbackFiles.RequiresRestore(marker, Read(Rollback, "RestoreRequired"));
            if (marker == null && action == "protect") return false;
            if (marker == null) throw new InvalidDataException();
            var saved = RollbackMarker.Parse(marker);
            if (!String.Equals(saved.Directory, dir, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException();
            phase = "archive";
            string file = Snapshot(saved.SnapshotId);
            if (!Local(file)) throw new InvalidDataException();
            saved.LoadManifest(file + ".manifest");
            if (required && action == "protect" && saved.Version != Payload.Version) {
                phase = "registration";
                VerifyRegistration(dir, saved);
                if (saved.PreviousFiles == null || Hash(file) != saved.SnapshotDigest ||
                    !RollbackFiles.Matches(dir, saved.PreviousFiles)) throw new InvalidDataException();
                if (saved.PreviousVersion != "") ManagedInstallation.Files(dir, saved.PreviousVersion, Read(Install, "CompilerSource") == "system", Record);
                else Scope(dir, saved.LegacyVersion, true, launching: true);
                using (var retained = Registry.CurrentUser.CreateSubKey(Rollback + @"\Retained")) {
                    string name = saved.SnapshotId.ToString("N");
                    string previous = retained.GetValue(name) as string;
                    if (previous != null && previous != marker) throw new InvalidDataException();
                    retained.SetValue(name, marker);
                    retained.Flush();
                }
                using (var key = Registry.CurrentUser.OpenSubKey(Rollback, true)) {
                    if (key.GetValue("Active") as string != marker || key.GetValue("RestoreRequired") as string != marker) throw new InvalidDataException();
                    key.DeleteValue("RestoreRequired");
                    key.DeleteValue("Active");
                    key.Flush();
                }
                Record("legacy-recovered-retry retain-backup readiness-unverified");
                return false;
            }
            if (saved.Version != Payload.Version) {
                if (required || action != "protect" || Read(Legacy, "InstallLocation") != null || Read(Uninstall, "DisplayVersion") != null)
                    throw new InvalidDataException();
                string location = (Read(Install, "InstallLocation") ?? "").TrimEnd('\\');
                RollbackFiles.VerifyPriorCommit(saved, dir, location, Read(Install, "Version"), file);
                Record("legacy-backup-committed");
            } else if ((!required || action == "settle") && action != "failed" && Complete(dir)) {
                if (!InstallationReadiness.Confirmed(dir) || Hash(file) != saved.SnapshotDigest ||
                    saved.IncomingFiles != null && !RollbackFiles.Matches(dir, saved.IncomingFiles)) throw new InvalidDataException();
                Record("legacy-backup-committed");
            } else if (!required && saved.ExecutableDigest != null && saved.PreviousVersion != Payload.Version &&
                Read(Install, "Version") == Payload.Version && Read(Legacy, "InstallLocation") == null &&
                Read(Uninstall, "DisplayVersion") == null) {
                if (action != "protect" || saved.ExecutableDigest != Payload.Exe || saved.ArchiveDigest != Payload.Archive ||
                    Hash(file) != saved.SnapshotDigest) throw new InvalidDataException();
                Scope(dir, "", true);
                Record("legacy-backup-retained");
                return true;
            } else if (action == "restored") {
                phase = "registration";
                VerifyRegistration(dir, saved);
                string version = saved.PreviousVersion == "" ? saved.LegacyVersion : saved.PreviousVersion;
                if (saved.PreviousFiles == null || !RollbackFiles.Matches(dir, saved.PreviousFiles) ||
                    Hash(file) != saved.SnapshotDigest || !InstallationReadiness.Confirmed(dir, version)) throw new InvalidDataException();
                if (saved.PreviousVersion != "") ManagedInstallation.Files(dir, saved.PreviousVersion, Read(Install, "CompilerSource") == "system", Record);
                Record("previous-runtime-confirmed");
            } else {
                phase = "marker";
                using (var key = Registry.CurrentUser.OpenSubKey(Rollback, true)) {
                    if (key == null || key.GetValue("Active") as string != marker) throw new InvalidDataException();
                    key.SetValue("RestoreRequired", marker);
                    key.Flush();
                }
                phase = "registration";
                VerifyRegistration(dir, saved);
                phase = "scope";
                var core = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                var files = Scope(dir, saved.LegacyVersion, false, core);
                if (saved.PreviousFiles != null) {
                    files = saved.RestoreScope();
                    core = saved.PreviousFiles;
                }
                phase = null;
                RollbackFiles.Restore(dir, file, saved.SnapshotDigest, files, core, Record);
                phase = "registration";
                VerifyRegistration(dir, saved);
                Record("legacy-restore-verified");
                if (action == "failed" || action == "protect" && required) {
                    if (action == "protect" && (saved.ExecutableDigest != Payload.Exe || saved.ArchiveDigest != Payload.Archive))
                        throw new InvalidDataException();
                    Record("legacy-restored-pending-readiness retain-backup");
                    return true;
                }
            }
            phase = "cleanup";
            if (available != null && available() <= 0) throw new TimeoutException();
            using (var key = Registry.CurrentUser.OpenSubKey(Rollback, true)) {
                if (key == null || key.GetValue("Active") as string != marker) throw new InvalidDataException();
                RollbackFiles.RequiresRestore(marker, key.GetValue("RestoreRequired") as string);
                key.DeleteValue("RestoreRequired", false);
                key.DeleteValue("Active");
                key.Flush();
            }
            try { File.Delete(file); File.Delete(file + ".manifest"); }
            catch (IOException) { Record("legacy-backup-retained"); }
            catch (UnauthorizedAccessException) { Record("legacy-backup-retained"); }
            return false;
        }

        static void VerifyRegistration(string dir, RollbackMarker saved) {
            if (!Registered(dir) || (Read(Install, "Version") ?? "") != saved.PreviousVersion ||
                (Read(Uninstall, "DisplayVersion") ?? "") != saved.LegacyVersion) throw new InvalidDataException();
        }

        static int Protect(string dir, string action, Func<int> available = null) {
            string phase = "registration";
            try {
                if (!Local(dir) || !Registered(dir)) {
                    if (action == "protect") return 1605;
                    throw new InvalidDataException();
                }
                if (action == "settle" && !InstallationReadiness.Confirmed(dir)) return 1603;
                if (action == "settle") ManagedInstallation.Files(dir, Payload.Version, Read(Install, "CompilerSource") == "system", Record);
                if (Settle(dir, action, ref phase, available)) {
                    if (action == "protect") Record("legacy-backup-reused");
                    return 0;
                }
            } catch (TimeoutException) {
                Record("install-budget-exhausted cleanup retain-recovery");
                return 1618;
            } catch (Exception ex) {
                if (phase != null) Record(RollbackFiles.Diagnostic(phase, null, ex));
                Record("legacy-restore-failed " + ex.GetType().Name + " retain-backup");
                return 1603;
            }
            if (action != "protect") return 0;
            string version = Read(Install, "Version") ?? "";
            string legacy = Read(Uninstall, "DisplayVersion") ?? "";
            if ((version == "") == (legacy == "")) return 1605;
            try {
                Record("legacy-backup-stage scope");
                var core = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                var files = Scope(dir, legacy, true, core);
                var previous = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                foreach (string relative in files.Keys) {
                    string hash;
                    if (!core.TryGetValue(relative, out hash) || hash == null) hash = RollbackFiles.Original(dir, relative);
                    if (hash != null) previous.Add(relative, hash);
                }
                Record("legacy-backup-stage snapshot");
                var id = Guid.NewGuid();
                string file = Snapshot(id);
                string digest = RollbackFiles.Save(dir, file, files, new DriveInfo(Path.GetPathRoot(file)).AvailableFreeSpace,
                    stage => Record("legacy-backup-stage " + stage), previous);
                Record("legacy-backup-stage register");
                using (var key = Registry.CurrentUser.CreateSubKey(Rollback)) {
                    var incoming = Scope(dir, "", false);
                    var saved = RollbackMarker.Create(Payload.Version, dir, version, legacy, id, digest, incoming, previous);
                    saved.SaveManifest(file + ".manifest");
                    key.SetValue("Active", saved.Encode());
                    key.Flush();
                }
                Record("legacy-backup-verified");
                return 0;
            } catch (Exception ex) {
                Record("legacy-backup-failed " + ex.GetType().Name);
                return 1603;
            }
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
            if (updated) return InstallationReadiness.Confirmed(dir);
            if (Visible(exe)) return true;
            Record(updated ? "launch-update" : "launch-previous");
            using (var process = Process.Start(new ProcessStartInfo(exe, updated ? "--updated" : "") {
                UseShellExecute = false, WorkingDirectory = dir
            })) {
                for (int i = 0; i < 300; i++) {
                    if (Visible(exe)) {
                        Thread.Sleep(1200);
                        if (Visible(exe)) return true;
                    }
                    if (process.HasExited) return false;
                    Thread.Sleep(500);
                }
            }
            return false;
        }

        static IEnumerable<Process> Engines(int workerId, DateTime started, TimeSpan remaining) {
            string query = "SELECT ProcessId,CommandLine FROM Win32_Process WHERE Name='msiexec.exe' AND ParentProcessId=" + workerId;
            using (var search = new ManagementObjectSearcher(query)) {
                search.Options.Timeout = remaining < TimeSpan.FromSeconds(5) ? remaining : TimeSpan.FromSeconds(5);
                using (var rows = search.Get()) foreach (ManagementObject row in rows) using (row) {
                    string command = Convert.ToString(row["CommandLine"]);
                    if (command.IndexOf(@"\Synear-GEA.msi", StringComparison.OrdinalIgnoreCase) < 0) continue;
                    Process engine;
                    try { engine = Process.GetProcessById(Convert.ToInt32(row["ProcessId"])); }
                    catch (ArgumentException) { continue; }
                    bool matches;
                    try {
                        using (var current = Process.GetCurrentProcess())
                            matches = engine.StartTime.ToUniversalTime() >= started && engine.SessionId == current.SessionId;
                    } catch { engine.Dispose(); throw; }
                    if (!matches) { engine.Dispose(); continue; }
                    yield return engine;
                }
            }
        }

        static int Apply(string installer, string dir, UpdateInstallation transaction, Action<string> persist, bool interactive) {
            using (var broker = new InstallationReadiness.Broker(dir, Record, () => transaction.Remaining, () => {
                using (var pending = Registry.CurrentUser.OpenSubKey(Pending, true)) {
                    if (pending == null || pending.GetValue("Version") as string != Payload.Version || pending.GetValue("Target") as string != dir)
                        throw new InvalidDataException();
                    Restart(pending).Installed(3010);
                    pending.SetValue("RebootReason", "msi-replaced-in-use");
                    pending.Flush();
                    Record("installed-pending-reboot msi-replaced-in-use retain-recovery");
                }
            }))
            return transaction.Apply(() => {
                var start = new ProcessStartInfo(installer, (interactive ? "" : "/S ") + "--gea-apply /D=" + dir) {
                    UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(installer)
                };
                start.EnvironmentVariables["GEA_INSTALL_BROKER"] = broker.Name;
                return Process.Start(start);
            }, () => Complete(dir), persist);
        }

        static int Parent() {
            using (var current = Process.GetCurrentProcess())
            using (var search = new ManagementObjectSearcher("SELECT ParentProcessId FROM Win32_Process WHERE ProcessId=" + current.Id)) {
                search.Options.Timeout = TimeSpan.FromSeconds(5);
                using (var rows = search.Get()) foreach (ManagementObject row in rows) using (row)
                    return Convert.ToInt32(row["ParentProcessId"]);
            }
            return 0;
        }

        static int GuardWrite(Func<int> action) {
            string active = Read(Pending, "ActiveWorker");
            if (active != null) {
                bool owned = false;
                try { owned = UpdateInstallation.OwnedBy(active, Parent()); }
                catch (Exception ex) { Record("install-parent-unconfirmed " + ex.GetType().Name + " retain-recovery"); }
                if (owned) return action();
            }
            using (var gate = new Mutex(false, @"Local\SynearGEAUpdateRecovery")) {
                try { if (!gate.WaitOne(0)) return 1618; } catch (AbandonedMutexException) { }
                try {
                    using (var pending = Registry.CurrentUser.OpenSubKey(Pending, true)) {
                        if (pending != null) {
                            object state = pending.GetValue("ActiveWorker");
                            var transaction = new UpdateInstallation(TimeSpan.FromMinutes(15), TimeSpan.FromSeconds(5), Engines, Record);
                            if (state != null && !(state is string)) {
                                Record("install-worker-unconfirmed invalid-state retain-recovery manual-verification-required");
                                return 1618;
                            }
                            if (!transaction.Settle(state as string, value => {
                                if (value == null) pending.DeleteValue("ActiveWorker", false);
                                else pending.SetValue("ActiveWorker", value);
                                pending.Flush();
                            })) return 1618;
                        }
                    }
                    return action();
                } finally { gate.ReleaseMutex(); }
            }
        }

        static bool EnsureShortcuts() {
            string source = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "Synear GEA.lnk");
            string original = Read(Pending, "MigrationOrigin");
            string target = Read(Pending, "MigrationTarget");
            if (target != null && original != null) return InstallShortcuts.Relocate(source, original, target,
                Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                Environment.GetFolderPath(Environment.SpecialFolder.Programs), Record);
            return InstallShortcuts.Ensure(source,
                Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                Environment.GetFolderPath(Environment.SpecialFolder.Programs), Record);
        }

        [DataContract]
        sealed class StartupRecovery {
            [DataMember] public string Target;
            [DataMember] public string RecoverySource;
            [DataMember] public string SourceDigest;
            [DataMember] public string Phase;
            [DataMember] public string Version;
            [DataMember] public string PreviousVersion;
            [DataMember] public string PreviousLegacyVersion;
            [DataMember] public string PreviousExe;
            [DataMember] public string PreviousArchive;
            [DataMember] public string PreviousSource;
            [DataMember] public string PreviousSourceDigest;
            [DataMember] public string RebootReason;
            [DataMember] public string RollbackBlockReason;
            [DataMember] public string InstalledCompilerSource;
            [DataMember] public string DesktopShortcut;
            [DataMember] public string ProgramsShortcut;
            [DataMember] public bool BackupActive;
            [DataMember] public bool RestoreRequired;
        }

        static string StartupPath() {
            string root = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (!Local(root)) throw new InvalidDataException();
            return Path.Combine(root, "Synear-GEA-pending-installation.json");
        }

        static StartupRecovery ReadStartup(string path) {
            if (!File.Exists(path)) return null;
            if (!Local(path)) throw new InvalidDataException();
            using (var file = File.OpenRead(path)) {
                if (file.Length > 16384) throw new InvalidDataException();
                return (StartupRecovery)new DataContractJsonSerializer(typeof(StartupRecovery)).ReadObject(file);
            }
        }

        static void PublishStartup(RegistryKey pending) {
            var state = new StartupRecovery {
                Target = pending.GetValue("Target") as string,
                RecoverySource = pending.GetValue("RecoverySource") as string,
                SourceDigest = pending.GetValue("SourceDigest") as string,
                Phase = pending.GetValue("Phase") as string,
                Version = pending.GetValue("Version") as string,
                PreviousVersion = pending.GetValue("PreviousVersion") as string,
                PreviousLegacyVersion = pending.GetValue("PreviousLegacyVersion") as string,
                PreviousExe = pending.GetValue("PreviousExe") as string,
                PreviousArchive = pending.GetValue("PreviousArchive") as string,
                PreviousSource = pending.GetValue("PreviousSource") as string,
                PreviousSourceDigest = pending.GetValue("PreviousSourceDigest") as string,
                RebootReason = pending.GetValue("RebootReason") as string,
                RollbackBlockReason = pending.GetValue("RollbackBlockReason") as string,
                InstalledCompilerSource = Read(Install, "CompilerSource"),
                DesktopShortcut = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Synear GEA.lnk"),
                ProgramsShortcut = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Synear GEA.lnk"),
                BackupActive = Read(Rollback, "Active") != null,
                RestoreRequired = Read(Rollback, "RestoreRequired") != null
            };
            if (String.IsNullOrEmpty(state.RecoverySource) || String.IsNullOrEmpty(state.SourceDigest)) return;
            string path = StartupPath();
            var prior = ReadStartup(path);
            if (prior != null && (prior.Target != state.Target || prior.SourceDigest != state.SourceDigest)) throw new InvalidDataException();
            string staged = path + "." + Guid.NewGuid().ToString("N") + ".pending";
            using (var file = new FileStream(staged, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                new DataContractJsonSerializer(typeof(StartupRecovery)).WriteObject(file, state);
                file.Flush(true);
            }
            if (File.Exists(path)) File.Replace(staged, path, null);
            else File.Move(staged, path);
        }

        static void ClearStartup(string dir, string digest) {
            string path = StartupPath();
            var state = ReadStartup(path);
            if (state != null && state.Target == dir && state.SourceDigest == digest) File.Delete(path);
        }

        static void ClearLogin(string command, string original = null) {
            using (var login = Registry.CurrentUser.OpenSubKey(Login, true)) {
                if (login == null) return;
                string value = login.GetValue(LoginName) as string;
                if (value == command ||
                    original != null && value == "\"" + original + "\" /S --gea-resume") login.DeleteValue(LoginName, false);
            }
        }

        static void Progress(RegistryKey pending, string phase) {
            pending.SetValue("Phase", phase);
            pending.Flush();
            PublishStartup(pending);
            Record("phase-" + phase);
        }

        static bool RetainedSourceReferenced(string version) {
            if (String.IsNullOrEmpty(version)) return true;
            using (var key = Registry.CurrentUser.OpenSubKey(Rollback + @"\Retained")) {
                if (key == null) return false;
                foreach (string name in key.GetValueNames()) {
                    try {
                        var marker = RollbackMarker.Parse(key.GetValue(name) as string);
                        if (marker.Version == version || marker.PreviousVersion == version || marker.LegacyVersion == version ||
                            String.IsNullOrEmpty(marker.PreviousVersion) && String.IsNullOrEmpty(marker.LegacyVersion)) return true;
                    } catch (Exception) { return true; }
                }
            }
            return false;
        }

        static void RegisterSource(string source, string digest, string version = null) {
            if (String.IsNullOrEmpty(source) || String.IsNullOrEmpty(version) && version != null ||
                !System.Text.RegularExpressions.Regex.IsMatch(digest ?? "", "^[a-f0-9]{64}$")) return;
            if (version != null) using (var existing = Registry.CurrentUser.OpenSubKey(@"Software\Synear GEA\InstallerSources\" + digest))
                if (existing != null) return;
            using (var key = Registry.CurrentUser.CreateSubKey(@"Software\Synear GEA\InstallerSources\" + digest)) {
                key.SetValue("Source", source);
                key.SetValue("Version", version ?? Payload.Version);
                key.Flush();
            }
        }

        static bool PruneSources(string current, string root, Func<int> available) {
            using (var catalog = Registry.CurrentUser.OpenSubKey(@"Software\Synear GEA\InstallerSources", true)) {
                if (catalog == null) return true;
                foreach (string digest in catalog.GetSubKeyNames()) {
                    if (available() <= 0) { Record("source-cleanup-deferred budget-exhausted"); return false; }
                    if (digest == current) continue;
                    try {
                        string source, version;
                        using (var key = catalog.OpenSubKey(digest)) {
                            if (key == null || key.ValueCount != 2 || key.SubKeyCount != 0) continue;
                            source = key.GetValue("Source") as string;
                            version = key.GetValue("Version") as string;
                        }
                        bool referenced = RetainedSourceReferenced(version);
                        if (available() <= 0) { Record("source-cleanup-deferred budget-exhausted"); return false; }
                        if (!referenced && InstallerSource.Release(source, root, digest, available)) {
                            if (available() <= 0) { Record("source-cleanup-deferred budget-exhausted"); return false; }
                            catalog.DeleteSubKey(digest, false);
                            Record("unreferenced-source-released");
                        }
                    } catch (Exception ex) { Record("unreferenced-source-retained " + ex.GetType().Name); }
                    if (available() <= 0) { Record("source-cleanup-deferred budget-exhausted"); return false; }
                }
            }
            return true;
        }

        static void BindPreviousSnapshot(RegistryKey pending, string dir) {
            if (pending.GetValue("PreviousBaseline") as string == "verified-snapshot") return;
            string active = Read(Rollback, "Active");
            if (active == null) return;
            var saved = RollbackMarker.Parse(active);
            if (saved.Version != Payload.Version || !String.Equals(saved.Directory, dir, StringComparison.OrdinalIgnoreCase) ||
                saved.ManifestDigest == null) return;
            if (saved.ExecutableDigest != Payload.Exe || saved.ArchiveDigest != Payload.Archive) throw new InvalidDataException();
            if (saved.PreviousVersion != Payload.Version && Read(Install, "Version") == Payload.Version &&
                String.IsNullOrEmpty(Read(Uninstall, "DisplayVersion"))) return;
            VerifyRegistration(dir, saved);
            string snapshot = Snapshot(saved.SnapshotId);
            if (!Local(snapshot) || !Local(snapshot + ".manifest")) throw new InvalidDataException();
            var files = saved.VerifiedPreviousFiles(snapshot);
            if (pending.GetValue("ObservedPreviousExe") == null) pending.SetValue("ObservedPreviousExe", pending.GetValue("PreviousExe") as string ?? "");
            if (pending.GetValue("ObservedPreviousArchive") == null) pending.SetValue("ObservedPreviousArchive", pending.GetValue("PreviousArchive") as string ?? "");
            pending.SetValue("PreviousExe", files["GEA Desktop.exe"]);
            pending.SetValue("PreviousArchive", files[Path.Combine("resources", "app.asar")]);
            pending.SetValue("PreviousVersion", saved.PreviousVersion);
            pending.SetValue("PreviousLegacyVersion", saved.LegacyVersion);
            pending.SetValue("PreviousBaseline", "verified-snapshot");
            pending.Flush();
            Record("previous-baseline-verified-snapshot");
        }

        static int PostCommitBlocked(RegistryKey pending, int result) {
            string previous = pending.GetValue("PreviousSource") as string;
            string expected = pending.GetValue("PreviousSourceDigest") as string;
            bool pinned = false;
            try {
                string root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Synear-GEA-install-sources");
                pinned = !String.IsNullOrEmpty(previous) && !String.IsNullOrEmpty(expected) &&
                    String.Equals(Path.GetDirectoryName(Path.GetDirectoryName(previous)), root, StringComparison.OrdinalIgnoreCase) &&
                    Path.GetFileName(Path.GetDirectoryName(previous)) == expected && Hash(previous) == expected;
            } catch (Exception) { }
            pending.SetValue("PreviousSourceAvailability", pinned ? "digest-pinned" : "unavailable-or-unverified");
            pending.SetValue("RollbackBlockReason", pinned ? "postcommit-reinstallation-protocol-unavailable" : "trusted-previous-source-unavailable");
            pending.SetValue("ReadinessFailure", result);
            pending.Flush();
            Progress(pending, result == 1618 ? "readiness-unresolved" : "postcommit-recovery-blocked");
            Record(pinned ? "postcommit-recovery-blocked previous-source-digest-pinned retain-recovery" : "postcommit-recovery-blocked previous-source-unavailable retain-recovery");
            return result;
        }

        static string BootIdentity() {
            using (var query = new ManagementObjectSearcher("SELECT LastBootUpTime FROM Win32_OperatingSystem")) {
                query.Options.Timeout = TimeSpan.FromSeconds(5);
                using (var rows = query.Get()) foreach (ManagementObject row in rows) using (row) {
                    string value = Convert.ToString(row["LastBootUpTime"]);
                    if (!String.IsNullOrEmpty(value)) return value;
                }
            }
            throw new InvalidDataException("GEA_BOOT_IDENTITY_UNCONFIRMED");
        }

        static RebootContinuation Restart(RegistryKey pending) {
            return new RebootContinuation(() => pending.GetValue("Restart") as string, value => {
                pending.SetValue("Restart", value);
                pending.SetValue("Phase", value.Split('|')[2]);
                pending.Flush();
                PublishStartup(pending);
            }, BootIdentity);
        }

        static int Run(string installer, string dir, bool resume, bool fresh, bool interactive) {
            var transaction = new UpdateInstallation(TimeSpan.FromMinutes(15), TimeSpan.FromSeconds(5), Engines, Record);
            bool explicitResume = resume;
            bool manualInvocation = fresh;
            string original = Read(Pending, "MigrationOrigin") ?? dir;
            string migration = Read(Pending, "MigrationTarget");
            bool relocate = migration != null;
            if (relocate && migration != UserInstall.Destination) return 1605;
            string source = Read(Pending, "Source");
            if (resume && source == null) {
                using (var unresolved = Registry.CurrentUser.OpenSubKey(Pending)) if (unresolved != null) return 1605;
                string installedSource = Read(Install, "RecoverySource");
                string installedDigest = Read(Install, "RecoverySourceDigest");
                if (!Registered(dir) || Read(Install, "Version") != Payload.Version || installer != installedSource ||
                    String.IsNullOrEmpty(installedDigest) || Hash(installer) != installedDigest) return 1605;
                return transaction.ResumeCompletedRecovery(() => Complete(dir), () => ClearStartup(dir, installedDigest),
                    () => ClearLogin("\"" + installer + "\" /S --gea-resume"));
            }
            if (source != null) {
                string digest = Read(Pending, "SourceDigest");
                if ((digest == null ? source != installer : Hash(installer) != digest) ||
                    (Read(Pending, "Target") != dir && original != dir) || Read(Pending, "Version") != Payload.Version) return 1618;
                dir = Read(Pending, "Target");
                resume = true;
                fresh = Read(Pending, "Fresh") == "1";
                if (explicitResume) using (var existing = Registry.CurrentUser.OpenSubKey(Pending))
                    interactive = existing.GetValue("Interactive") as int? == 1;
            }
            if (!Local(installer) || (!fresh && !relocate && (!Local(dir) || !Registered(dir)))) return 1605;
            if (!resume && !fresh && UserInstall.Required(dir)) {
                string legacy = Read(Uninstall, "DisplayVersion");
                if (Read(Install, "Version") != null || String.IsNullOrEmpty(legacy) || !UserInstall.Available(dir)) {
                    Record("user-install-unavailable retain-original");
                    return 5;
                }
                Scope(dir, legacy, true, launching: true);
                string shortcutName = Read(Legacy, "ShortcutName");
                if (!String.Equals((Read(Legacy, "InstallLocation") ?? "").TrimEnd('\\'), dir, StringComparison.OrdinalIgnoreCase) ||
                    (!String.IsNullOrEmpty(shortcutName) && shortcutName != "Synear GEA") || !String.IsNullOrEmpty(Read(Legacy, "MenuDirectory"))) {
                    Record("shortcut source failed legacy-registration");
                    return 1603;
                }
                if (!InstallShortcuts.CaptureLegacy(dir, Read(Uninstall, "Comments"),
                    Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                    Environment.GetFolderPath(Environment.SpecialFolder.Programs), Record)) return 1603;
                relocate = true;
                migration = UserInstall.Destination;
            }
            if (view != null) view.Migrating = relocate;
            using (var worker = new Mutex(false, @"Local\SynearGEAInstallWorker")) {
                try {
                    if (!worker.WaitOne(0)) {
                        Record("install-worker-busy retain-recovery");
                        return 1618;
                    }
                } catch (AbandonedMutexException) { }
                worker.ReleaseMutex();
            }
            string command = null;
            string previousSource = Read(Pending, "PreviousSource");
            string previousSourceDigest = Read(Pending, "PreviousSourceDigest");
            string previousSourceVersion = Read(Pending, "PreviousVersion") ?? Read(Pending, "PreviousLegacyVersion");
            string sourceRoot = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Synear-GEA-install-sources");
            string exe = Path.Combine(dir, "GEA Desktop.exe");
            string archive = Path.Combine(dir, @"resources\app.asar");
            int code = 0;
            using (var pending = resume ? Registry.CurrentUser.OpenSubKey(Pending, true) : Registry.CurrentUser.CreateSubKey(Pending)) {
                if (pending == null) return 1605;
                Action<string> persist = value => {
                    if (value == null) pending.DeleteValue("ActiveWorker", false);
                    else pending.SetValue("ActiveWorker", value);
                    pending.Flush();
                };
                object active = pending.GetValue("ActiveWorker");
                if (active != null && !(active is string)) {
                    Record("install-worker-unconfirmed invalid-state retain-recovery manual-verification-required");
                    return 1618;
                }
                if (!transaction.Settle(active as string, persist)) return 1618;
                if (resume && pending.GetValue("Restoration") != null)
                    return ReturnToPrevious(pending, transaction, persist);
                if (resume && !explicitResume) {
                    pending.SetValue("Automatic", manualInvocation ? 0 : 1);
                    pending.SetValue("Interactive", interactive ? 1 : 0);
                    pending.Flush();
                    Record(interactive ? "resumed-explicit-interactive" : manualInvocation ? "resumed-explicit-manual" : "resumed-explicit-automatic");
                }
                if (!resume) {
                    pending.SetValue("Source", installer);
                    pending.SetValue("Target", dir);
                    pending.SetValue("Version", Payload.Version);
                    pending.SetValue("Fresh", fresh ? "1" : "0");
                    pending.SetValue("Automatic", fresh ? 0 : 1);
                    pending.SetValue("Interactive", interactive ? 1 : 0);
                    pending.SetValue("Phase", "retaining-source");
                    pending.Flush();
                }
                string retained = Read(Pending, "RecoverySource");
                if (!Local(Path.GetDirectoryName(sourceRoot))) return 1605;
                var retaining = Stopwatch.StartNew();
                string actual = InstallerSource.Retain(installer, sourceRoot);
                Record("installer-source-retained bytes-" + new FileInfo(actual).Length + " elapsed-" + retaining.ElapsedMilliseconds);
                if (transaction.Remaining == 0) return 1618;
                if (retained != null && (retained != actual || Hash(retained) != Read(Pending, "SourceDigest"))) return 1603;
                retained = actual;
                command = "\"" + retained + "\" /S --gea-resume";
                if (command.Length > 260) return 206;
                if (resume) {
                    if ((string)pending.GetValue("Version") != Payload.Version || (string)pending.GetValue("Target") != dir ||
                        ((string)pending.GetValue("SourceDigest") == null && (string)pending.GetValue("Source") != installer)) return 1605;
                    Record("resume");
                } else {
                    pending.SetValue("Fresh", fresh ? "1" : "0");
                    pending.SetValue("Automatic", fresh ? 0 : 1);
                    pending.SetValue("Interactive", interactive ? 1 : 0);
                    pending.SetValue("Version", Payload.Version);
                    pending.SetValue("Source", installer);
                    pending.SetValue("Target", dir);
                    pending.SetValue("PreviousExe", Hash(exe) ?? "");
                    pending.SetValue("PreviousArchive", Hash(archive) ?? "");
                    pending.SetValue("PreviousVersion", Read(Install, "Version") ?? "");
                    pending.SetValue("PreviousLegacyVersion", Read(Uninstall, "DisplayVersion") ?? "");
                    pending.SetValue("PreviousSource", Read(Install, "RecoverySource") ?? "");
                    pending.SetValue("PreviousSourceDigest", Read(Install, "RecoverySourceDigest") ?? "");
                    SavePrevious(pending, original);
                    previousSource = pending.GetValue("PreviousSource") as string;
                    previousSourceDigest = pending.GetValue("PreviousSourceDigest") as string;
                    previousSourceVersion = pending.GetValue("PreviousVersion") as string;
                    if (String.IsNullOrEmpty(previousSourceVersion)) previousSourceVersion = pending.GetValue("PreviousLegacyVersion") as string;
                    pending.SetValue("RecoverySource", retained);
                    pending.SetValue("SourceDigest", Hash(retained));
                    pending.Flush();
                    using (var login = Registry.CurrentUser.CreateSubKey(Login)) {
                        login.SetValue(LoginName, command);
                        login.Flush();
                    }
                    Record("armed");
                }
                if (relocate) {
                    if (pending.GetValue("MigrationTarget") == null) {
                        pending.SetValue("MigrationOrigin", original);
                        pending.SetValue("MigrationTarget", migration);
                        pending.SetValue("Target", migration);
                        pending.Flush();
                    }
                    if (pending.GetValue("MigrationPrepared") as string != "1") {
                        if (File.Exists(migration) || Directory.Exists(migration) && Directory.GetFileSystemEntries(migration).Length != 0) {
                            Record("user-install-target-conflict retain-original retain-recovery");
                            return 183;
                        }
                        Directory.CreateDirectory(migration);
                        if (!Local(migration) || Directory.GetFileSystemEntries(migration).Length != 0) return 1605;
                        pending.SetValue("MigrationPrepared", "1");
                        pending.Flush();
                    }
                    if (!Local(migration)) return 1605;
                    dir = migration;
                }
                BindPreviousSnapshot(pending, dir);
                pending.SetValue("RecoverySource", retained);
                pending.SetValue("SourceDigest", Hash(retained));
                pending.Flush();
                PublishStartup(pending);
                RegisterSource(retained, pending.GetValue("SourceDigest") as string);
                var restart = Restart(pending);
                int reboot = restart.BeforeVerify(() => {
                    if (!Complete(dir)) return false;
                    ManagedInstallation.Files(dir, Payload.Version, Read(Install, "CompilerSource") == "system", Record);
                    pending.SetValue("InstallerResultObservation", "unobserved-before-boot-boundary");
                    pending.Flush();
                    Record("installer-result-unobserved installed-payload-verified retain-recovery");
                    return true;
                });
                if (reboot != 0) {
                    Record((reboot == 3010 || reboot == 1641 ? "installed-pending-reboot " : "installer-result-unresolved ") + reboot + " retain-recovery");
                    return reboot;
                }
                Progress(pending, "verifying-files");
                bool updated = Complete(dir);
                if (updated) {
                    Progress(pending, "verifying-registration");
                    ManagedInstallation.Files(dir, Payload.Version, Read(Install, "CompilerSource") == "system", Record);
                }
                if (updated && !InstallationReadiness.Confirmed(dir)) {
                    Progress(pending, "verifying-readiness");
                    int ready = InstallationReadiness.Probe(dir, Payload.Version, true, Record, () => transaction.Remaining);
                    if (ready != 0) {
                        if (ready != 1603 || pending.GetValue("PriorLocation") == null || !transaction.Continue())
                            return PostCommitBlocked(pending, ready);
                        pending.SetValue("ReadinessFailure", ready);
                        Progress(pending, "restoring-previous");
                        return ReturnToPrevious(pending, transaction, persist);
                    }
                    int committed = InstallationReadiness.Finish(dir, true, Record, () => transaction.Remaining);
                    if (committed != 0) return committed;
                }
                if (!updated) {
                    string installed = Read(Install, "Version") ?? "";
                    if (resume && installed != Payload.Version && installed != (string)pending.GetValue("PreviousVersion")) return 1605;
                    restart.Arm();
                    if (view != null) view.BeginInstall();
                    code = Apply(retained, dir, transaction, persist, interactive);
                    if (code == 3010 || code == 1641) {
                        restart.Installed(code);
                        Record("installed-pending-reboot " + code + " retain-recovery");
                        return code;
                    }
                    if (code == 1618) return code;
                    updated = Complete(dir);
                }
                if (updated && !InstallationReadiness.Confirmed(dir)) return 1603;
                if (updated && code != 0) return 1603;
                if (!updated && relocate) {
                    Record("user-install-incomplete retain-original retain-recovery");
                    return code == 0 ? 1603 : code;
                }
                if (updated) {
                    int finalized = transaction.Complete(() => {
                        ManagedInstallation.Files(dir, Payload.Version, Read(Install, "CompilerSource") == "system", Record);
                        if (!transaction.Continue()) return 1618;
                        Progress(pending, "repairing-shortcuts");
                        return EnsureShortcuts() ? 0 : 1603;
                    }, () => {
                        Progress(pending, "committing");
                        return InstallationReadiness.Finish(dir, true, Record, () => transaction.Remaining);
                    }, () => {
                        if (Read(Rollback, "Active") == null) return 0;
                        if (code != 0 || !Complete(dir)) return 1603;
                        if (!transaction.Continue()) return 1618;
                        return Protect(dir, "settle", () => transaction.Remaining);
                    });
                    if (finalized != 0) return finalized;
                }
                if (updated && Read(Rollback, "RestoreRequired") != null) return 1603;
                bool previous = !updated && code != 0 && Registered(dir) &&
                    (Read(Install, "Version") ?? "") == (string)pending.GetValue("PreviousVersion") &&
                    Hash(exe) == (string)pending.GetValue("PreviousExe") && Hash(archive) == (string)pending.GetValue("PreviousArchive");
                if (!updated && !previous) return code == 0 ? 1603 : code;
                if (previous) {
                    bool legacyInstall = (string)pending.GetValue("PreviousVersion") == "";
                    string legacy = Read(Uninstall, "DisplayVersion") ?? "";
                    if (legacyInstall != (legacy != "")) return 1605;
                    Scope(dir, legacy, true, launching: true);
                }
                if (previous && (pending.GetValue("Automatic") as int? ?? 1) == 0) {
                    using (var login = Registry.CurrentUser.OpenSubKey(Login, true))
                        if (login != null && login.GetValue(LoginName) as string == command) login.DeleteValue(LoginName, false);
                    Record("previous-files-restored readiness-unverified retain-backup");
                    return code;
                }
                if (previous && Read(Rollback, "Active") != null) {
                    string activeMarker = Read(Rollback, "Active");
                    if (!RollbackFiles.RequiresRestore(activeMarker, Read(Rollback, "RestoreRequired"))) return 1603;
                    var saved = RollbackMarker.Parse(activeMarker);
                    if (saved.Directory != dir || saved.Version != Payload.Version) return 1603;
                    saved.LoadManifest(Snapshot(saved.SnapshotId) + ".manifest");
                    VerifyRegistration(dir, saved);
                    if (saved.PreviousFiles == null || !RollbackFiles.Matches(dir, saved.PreviousFiles)) return 1603;
                    if (saved.PreviousVersion != "") ManagedInstallation.Files(dir, saved.PreviousVersion, Read(Install, "CompilerSource") == "system", Record);
                    string previousVersion = saved.PreviousVersion == "" ? saved.LegacyVersion : saved.PreviousVersion;
                    if (saved.LegacyVersion != "") {
                        try {
                            bool visible = InstallationReadiness.ObserveLegacy(() => Launch(dir, false), () => transaction.Remaining, Record);
                            Record(visible ? "previous-window-observed readiness-unverified retain-backup" : "previous-window-unconfirmed retain-backup");
                        } catch (TimeoutException) { Record("previous-readiness-unconfirmed retain-backup"); }
                        return code;
                    }
                    int ready;
                    try { ready = InstallationReadiness.Probe(dir, previousVersion, false, Record, () => transaction.Remaining); }
                    catch (TimeoutException) {
                        Record("previous-readiness-unconfirmed retain-backup");
                        return code;
                    }
                    if (ready != 0 || transaction.Remaining == 0) {
                        Record("previous-readiness-unconfirmed retain-backup");
                        return code;
                    }
                    if (Protect(dir, "restored", () => transaction.Remaining) != 0 || InstallationReadiness.Finish(dir, true, Record, () => transaction.Remaining) != 0) return 1603;
                }
                if (!transaction.Continue()) return 1618;
                if (!Launch(dir, updated)) {
                    Record("window-or-host-not-ready");
                    return 1603;
                }
                if (!transaction.Continue()) return 1618;
                if (updated) using (var installed = Registry.CurrentUser.OpenSubKey(Install, true)) {
                    installed.SetValue("RecoverySource", retained);
                    installed.SetValue("RecoverySourceDigest", Hash(retained));
                    string package = pending.GetValue("PackageDigest") as string;
                    if (!String.IsNullOrEmpty(package)) installed.SetValue("RecoveryPackageDigest", package);
                    else installed.DeleteValue("RecoveryPackageDigest", false);
                    installed.Flush();
                }
                Record(updated ? "update-window" : "previous-window");
                if (!transaction.Continue()) return 1618;
            }
            if (!transaction.Continue()) return 1618;
            string completedDigest = Read(Pending, "SourceDigest");
            try {
                if (!String.IsNullOrEmpty(previousSourceVersion) && previousSource != Read(Install, "RecoverySource") && previousSourceDigest != completedDigest)
                    RegisterSource(previousSource, previousSourceDigest, previousSourceVersion);
            } catch (Exception ex) { Record("previous-source-cleanup-deferred " + ex.GetType().Name); }
            if (!transaction.CompleteRecovery(() => ClearStartup(dir, completedDigest),
                () => Registry.CurrentUser.DeleteSubKey(Pending, false), () => ClearLogin(command, source))) return 1618;
            if (code == 0) try {
                if (Read(Rollback, "Active") == null &&
                    !PruneSources(Read(Install, "RecoverySourceDigest"), sourceRoot, () => transaction.Remaining))
                    Record("installation-complete source-cleanup-deferred");
            } catch (Exception ex) { Record("installation-complete source-cleanup-deferred " + ex.GetType().Name); }
            return code;
        }

        static int Main(string[] args) {
            try {
                var context = typeof(object).Assembly.GetType("System.AppContext");
                var setSwitch = context == null ? null : context.GetMethod("SetSwitch", System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Static);
                if (setSwitch == null) return 1603;
                setSwitch.Invoke(null, new object[] { "Switch.System.IO.UseLegacyPathHandling", false });
                setSwitch.Invoke(null, new object[] { "Switch.System.IO.BlockLongPaths", false });
                if (args.Length != 3 && !(args.Length == 4 && (args[2] == "gate" || args[2] == "resume-startup"))) return 87;
                if (args[2] == "gate" || args[2] == "gate-stop" || args[2] == "gate-commit") {
                    string directory = Path.GetFullPath(args[1]).TrimEnd('\\');
                    if (!Local(directory)) return 1603;
                    if (args[2] == "gate-stop") return InstallationReadiness.Request(args[0], true);
                    if (args[2] == "gate-commit") {
                        ManagedInstallation.Files(directory, Payload.Version, Read(Install, "CompilerSource") == "system", Record);
                        return InstallationReadiness.Finish(directory, true, Record);
                    }
                    if (args.Length == 4 && args[3] != "") {
                        if (args[3] != "1") return 1603;
                        return InstallationReadiness.Request(args[0], false, true);
                    }
                    if (!Complete(directory)) return 1603;
                    int ready = InstallationReadiness.Request(args[0], false);
                    return ready == 0 && !Complete(directory) ? 1603 : ready;
                }
                if (args[2] == "restore-previous") return RestorePackage(args[0], Path.GetFullPath(args[1]).TrimEnd('\\'));
                if (args[2] == "installed" || args[2] == "reboot-3010" || args[2] == "reboot-1641") return GuardWrite(() => {
                    using (var pending = Registry.CurrentUser.OpenSubKey(Pending, true)) {
                        if (pending == null || pending.GetValue("Version") as string != Payload.Version ||
                            pending.GetValue("Target") as string != Path.GetFullPath(args[1]).TrimEnd('\\')) return 1603;
                        int result = args[2] == "installed" ? 0 : args[2] == "reboot-3010" ? 3010 : 1641;
                        string package = Hash(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "Synear-GEA.msi"));
                        if (!String.IsNullOrEmpty(package)) pending.SetValue("PackageDigest", package);
                        Restart(pending).Installed(result);
                        pending.SetValue("LastInstallerResult", result);
                        pending.Flush();
                        if (result == 0) return Restart(pending).BeforeVerify();
                        Record("installed-pending-reboot retain-recovery");
                        return InstallationReadiness.Finish(Path.GetFullPath(args[1]).TrimEnd('\\'), false, Record);
                    }
                });
                if (args[2] == "migration-target") {
                    string target = Path.GetFullPath(args[1]).TrimEnd('\\');
                    if (Read(Pending, "Version") != Payload.Version || target != UserInstall.Destination ||
                        Read(Pending, "MigrationTarget") != target || Read(Pending, "Target") != target ||
                        Read(Pending, "SourceDigest") != Hash(args[0])) return 1605;
                    string original = Read(Pending, "MigrationOrigin");
                    if (String.IsNullOrEmpty(original) || !Local(original) ||
                        Hash(Path.Combine(original, "GEA Desktop.exe")) != Read(Pending, "PreviousExe") ||
                        Hash(Path.Combine(original, @"resources\app.asar")) != Read(Pending, "PreviousArchive")) return 1605;
                    return 0;
                }
                if (args[2] == "system-compiler") return WindowsCompiler.Ready(Record) ? 0 : 1157;
                if (args[2] == "protect" || args[2] == "settle" || args[2] == "failed" || args[2] == "restored")
                    return GuardWrite(() => Protect(Path.GetFullPath(args[1]).TrimEnd('\\'), args[2]));
                if (args[2] == "shortcuts") {
                    return GuardWrite(() => {
                        string dir = Path.GetFullPath(args[1]).TrimEnd('\\');
                        if (!Local(dir) || !Complete(dir)) {
                            Record("shortcut payload-mismatch");
                            return 1605;
                        }
                        return EnsureShortcuts() ? 0 : 1603;
                    });
                }
                if (args[2] == "resume-startup") {
                    int origin;
                    if (!Int32.TryParse(args[3], out origin) || origin <= 0) return 87;
                    string target = Path.GetFullPath(args[1]).TrimEnd('\\');
                    if (!Local(target) || Read(Pending, "Target") != target) return 1605;
                    int stopped = InstallationReadiness.WaitOrigin(target, origin, Record);
                    if (stopped != 0) return stopped;
                }
                if (args[2] != "resume-startup" && args[2] != "begin" && args[2] != "resume" && args[2] != "install" && args[2] != "install-ui") return 87;
                using (var gate = new Mutex(false, @"Local\SynearGEAUpdateRecovery")) {
                    try { if (!gate.WaitOne(0)) return 1618; } catch (AbandonedMutexException) { }
                    try {
                        using (view = new UpdateProgress(args[2] == "resume" || args[2] == "resume-startup", Hash(args[0]) ?? "")) {
                        int result = Run(args[0], Path.GetFullPath(args[1]).TrimEnd('\\'), args[2] == "resume" || args[2] == "resume-startup", args[2] == "install" || args[2] == "install-ui", args[2] == "install-ui");
                        if (result != 0) {
                            view.Current = result == 3010 || result == 1641 ? UpdateProgress.Stage.Reboot : result == 1618 ? UpdateProgress.Stage.Pending : UpdateProgress.Stage.Failed;
                            Record("progress-terminal " + result);
                            Thread.Sleep(2000);
                        }
                        Record("finished " + result);
                        return result;
                        }
                    }
                    finally { view = null; gate.ReleaseMutex(); }
                }
            } catch (TimeoutException) {
                Record("readiness-unresolved TimeoutException retain-recovery");
                return 1618;
            } catch (IOException ex) {
                if ((ex.HResult & 0xffff) == 112 || ex.Message == "GEA_INSTALL_SOURCE_SPACE") {
                    Record("installer-source-insufficient-space retain-recovery");
                    return 112;
                }
                Record("error IOException retain-recovery");
                return 1603;
            } catch (Exception ex) {
                Record("error " + ex.GetType().Name);
                return 1603;
            }
        }
    }
}
