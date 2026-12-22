using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Threading;
using Microsoft.Win32;

namespace GeaUpdate {
    static partial class Recovery {
        [DllImport("msi.dll", CharSet = CharSet.Unicode)]
        static extern uint MsiBeginTransaction(string name, uint options, out uint handle, out IntPtr changed);
        [DllImport("msi.dll")]
        static extern uint MsiEndTransaction(uint state);
        [DllImport("msi.dll")]
        static extern uint MsiCloseHandle(uint handle);
        [DllImport("msi.dll")]
        static extern uint MsiSetInternalUI(uint level, IntPtr window);
        [DllImport("msi.dll", CharSet = CharSet.Unicode)]
        static extern uint MsiConfigureProductEx(string product, int level, int state, string options);
        [DllImport("msi.dll", CharSet = CharSet.Unicode)]
        static extern uint MsiInstallProduct(string file, string options);
        [DllImport("kernel32.dll")]
        static extern bool CloseHandle(IntPtr handle);

        static void RequireRestore(bool condition) {
            if (!condition) throw new InvalidDataException("GEA_PREVIOUS_INSTALLATION_UNCONFIRMED");
        }

        static string PreviousEntry(bool menu) {
            return Path.Combine(Environment.GetFolderPath(menu ? Environment.SpecialFolder.Programs :
                Environment.SpecialFolder.DesktopDirectory), "Synear GEA.lnk");
        }

        static byte[] OriginalEntry(string dir, string path) {
            if (!File.Exists(path) || !Local(path) || new FileInfo(path).Length > 1048576) return null;
            var item = InstallShortcuts.ReadShell(path);
            if (item == null || !String.Equals(item.Target, Path.Combine(dir, "GEA Desktop.exe"), StringComparison.OrdinalIgnoreCase) ||
                !String.IsNullOrEmpty(item.Arguments) || !String.IsNullOrEmpty(item.Hotkey)) return null;
            return File.ReadAllBytes(path);
        }

        static byte[] Registration(string path) {
            using (var key = Registry.CurrentUser.OpenSubKey(path))
            using (var bytes = new MemoryStream())
            using (var output = new BinaryWriter(bytes)) {
                RequireRestore(key != null && key.SubKeyCount == 0 && key.ValueCount <= 64);
                var names = key.GetValueNames();
                Array.Sort(names, StringComparer.OrdinalIgnoreCase);
                foreach (string name in names) {
                    var kind = key.GetValueKind(name);
                    RequireRestore(kind == RegistryValueKind.String || kind == RegistryValueKind.DWord);
                    output.Write(name);
                    output.Write((int)kind);
                    if (kind == RegistryValueKind.String) output.Write((string)key.GetValue(name));
                    else output.Write((int)key.GetValue(name));
                }
                output.Flush();
                RequireRestore(bytes.Length > 0 && bytes.Length <= 65536);
                return bytes.ToArray();
            }
        }

        static bool SameBytes(byte[] actual, byte[] expected) {
            if (actual == null || expected == null || actual.Length != expected.Length) return false;
            using (var sha = SHA256.Create())
                return Convert.ToBase64String(sha.ComputeHash(actual)) == Convert.ToBase64String(sha.ComputeHash(expected));
        }

        static void SavePrevious(RegistryKey pending, string original) {
            string legacy = (string)pending.GetValue("PreviousLegacyVersion");
            string version = (string)pending.GetValue("PreviousVersion");
            if (legacy == "" && (version == "" || version == Payload.Version)) return;
            try {
                foreach (bool menu in new[] { false, true }) {
                    var bytes = OriginalEntry(original, PreviousEntry(menu));
                    if (bytes != null) pending.SetValue(menu ? "PriorMenu" : "PriorDesktop", bytes);
                    else RequireRestore(menu && !File.Exists(PreviousEntry(menu)));
                }
                if (legacy != "") {
                    RequireRestore(version == "" && (Read(Legacy, "InstallLocation") ?? "").TrimEnd('\\') == original &&
                        Read(Uninstall, "UninstallString") == "\"" + Path.Combine(original, "Uninstall GEA Desktop.exe") + "\" /currentuser");
                    pending.SetValue("PriorLegacyInstall", Registration(Legacy));
                    pending.SetValue("PriorLegacyUninstall", Registration(Uninstall));
                } else {
                    pending.SetValue("PriorIdentity", ManagedInstallation.Identity(true));
                    pending.SetValue("PriorPackage", Read(Install, "RecoveryPackageDigest") ?? "");
                    pending.SetValue("PriorCompiler", Read(Install, "CompilerSource") ?? "");
                }
                pending.SetValue("PriorLocation", original);
                pending.Flush();
                Record("previous-registration-captured");
            } catch (Exception ex) {
                Record("previous-registration-unavailable " + ex.GetType().Name);
            }
        }

        static void ReturnEntry(RegistryKey pending, string dir, bool menu, bool restore) {
            string path = PreviousEntry(menu);
            var expected = pending.GetValue(menu ? "PriorMenu" : "PriorDesktop") as byte[];
            if (expected == null && menu && !File.Exists(path)) return;
            RequireRestore(expected != null && expected.Length > 0 && expected.Length <= 1048576);
            if (restore && !File.Exists(path)) {
                RequireRestore(Local(Path.GetDirectoryName(path)));
                using (var stream = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                    stream.Write(expected, 0, expected.Length);
                    stream.Flush(true);
                }
            }
            RequireRestore(SameBytes(OriginalEntry(dir, path), expected));
        }

        static void ReturnRegistration(RegistryKey pending, string name, string field) {
            var bytes = pending.GetValue(field) as byte[];
            RequireRestore(bytes != null && bytes.Length > 0 && bytes.Length <= 65536);
            using (var existing = Registry.CurrentUser.OpenSubKey(name)) {
                if (existing != null) {
                    RequireRestore(SameBytes(Registration(name), bytes));
                    return;
                }
            }
            using (var reader = new BinaryReader(new MemoryStream(bytes)))
            using (var key = Registry.CurrentUser.CreateSubKey(name)) {
                RequireRestore(key.ValueCount == 0 && key.SubKeyCount == 0);
                pending.SetValue(field + "Created", 1);
                pending.Flush();
                while (reader.BaseStream.Position < bytes.Length) {
                    string property = reader.ReadString();
                    var kind = (RegistryValueKind)reader.ReadInt32();
                    RequireRestore(kind == RegistryValueKind.String || kind == RegistryValueKind.DWord);
                    object value = kind == RegistryValueKind.String ? (object)reader.ReadString() : reader.ReadInt32();
                    key.SetValue(property, value, kind);
                }
                key.Flush();
            }
            RequireRestore(SameBytes(Registration(name), bytes));
        }

        static string Prior(RegistryKey pending, string key) {
            var value = pending.GetValue(key) as string;
            RequireRestore(!String.IsNullOrEmpty(value));
            return value;
        }

        static void CheckPublisher(string file) {
            using (var self = new X509Certificate2(X509Certificate.CreateFromSignedFile(typeof(Recovery).Assembly.Location)))
            using (var stream = File.OpenRead(file))
                RequireRestore(WindowsCompiler.SameSigner(stream, self.Thumbprint));
        }

        static string VerifiedWrapper(RegistryKey pending) {
            string file = Prior(pending, "PreviousSource");
            string digest = Prior(pending, "PreviousSourceDigest");
            string root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Synear-GEA-install-sources");
            RequireRestore(Local(file) && Path.GetDirectoryName(file) == Path.Combine(root, digest) && Hash(file) == digest &&
                FileVersionInfo.GetVersionInfo(file).FileVersion == Prior(pending, "PreviousVersion"));
            CheckPublisher(file);
            return file;
        }

        static void RequireIdle(string dir) {
            using (var current = Process.GetCurrentProcess())
            foreach (var process in Process.GetProcessesByName("GEA Desktop")) using (process) {
                if (process.SessionId == current.SessionId && !process.HasExited &&
                    String.Equals(process.MainModule.FileName, Path.Combine(dir, "GEA Desktop.exe"), StringComparison.OrdinalIgnoreCase))
                    throw new IOException("GEA_PREVIOUS_PROCESS_ACTIVE");
            }
        }

        static void RestoreLegacy(RegistryKey pending, string dir, RollbackMarker marker, string file) {
            if (marker != null) {
                Directory.CreateDirectory(dir);
                RequireRestore(Local(dir));
                RollbackFiles.Restore(dir, file, marker.SnapshotDigest, marker.RestoreScope(), marker.PreviousFiles, Record);
                RequireRestore(RollbackFiles.Matches(dir, marker.PreviousFiles));
            }
            Scope(dir, Prior(pending, "PreviousLegacyVersion"), true, launching: true);
            RequireRestore(Hash(Path.Combine(dir, "GEA Desktop.exe")) == Prior(pending, "PreviousExe") &&
                Hash(Path.Combine(dir, @"resources\app.asar")) == Prior(pending, "PreviousArchive"));
            ReturnRegistration(pending, Legacy, "PriorLegacyInstall");
            ReturnRegistration(pending, Uninstall, "PriorLegacyUninstall");
        }

        static void UndoRegistration(RegistryKey pending, string name, string field) {
            if (pending.GetValue(field + "Created") as int? != 1) return;
            using (var existing = Registry.CurrentUser.OpenSubKey(name)) {
                if (existing != null) {
                    RequireRestore(SameBytes(Registration(name), pending.GetValue(field) as byte[]));
                    Registry.CurrentUser.DeleteSubKey(name);
                }
            }
            pending.DeleteValue(field + "Created", false);
        }

        static bool ReconcileRollback(RegistryKey pending, string target) {
            if ((string)pending.GetValue("Restoration") != "applying" || !Complete(target)) return false;
            RequireRestore(ManagedInstallation.Identity(true) == Prior(pending, "ReplacingIdentity"));
            ManagedInstallation.Files(target, Payload.Version, Read(Install, "CompilerSource") == "system", Record);
            UndoRegistration(pending, Uninstall, "PriorLegacyUninstall");
            UndoRegistration(pending, Legacy, "PriorLegacyInstall");
            pending.DeleteValue("Restoration");
            pending.Flush();
            Record("previous-transaction-reverted retain-recovery");
            return true;
        }

        static void VerifyPrevious(RegistryKey pending, string dir) {
            string version = (string)pending.GetValue("PreviousVersion");
            if (version == "") {
                ManagedInstallation.Identity(false);
                RequireRestore(Read(Install, "Version") == null && Read(Uninstall, "DisplayVersion") == Prior(pending, "PreviousLegacyVersion") &&
                    (Read(Legacy, "InstallLocation") ?? "").TrimEnd('\\') == dir &&
                    SameBytes(Registration(Legacy), (byte[])pending.GetValue("PriorLegacyInstall")) &&
                    SameBytes(Registration(Uninstall), (byte[])pending.GetValue("PriorLegacyUninstall")));
                Scope(dir, Prior(pending, "PreviousLegacyVersion"), true, launching: true);
            } else {
                RequireRestore(ManagedInstallation.Identity(true) == Prior(pending, "PriorIdentity") && Read(Install, "Version") == version &&
                    (Read(Install, "InstallLocation") ?? "").TrimEnd('\\') == dir && (Read(Install, "CompilerSource") ?? "") == (string)pending.GetValue("PriorCompiler"));
                ManagedInstallation.Files(dir, version, Read(Install, "CompilerSource") == "system", Record);
            }
            RequireRestore(Hash(Path.Combine(dir, "GEA Desktop.exe")) == Prior(pending, "PreviousExe") &&
                Hash(Path.Combine(dir, @"resources\app.asar")) == Prior(pending, "PreviousArchive"));
            ReturnEntry(pending, dir, false, false);
            ReturnEntry(pending, dir, true, false);
        }

        static void ReinstallMsi(RegistryKey pending, string dir, string msi, Func<int> left) {
            RequireRestore(Payload.Version == Prior(pending, "PreviousVersion") && Local(msi) &&
                Hash(msi) == Prior(pending, "PriorPackage"));
            CheckPublisher(msi);
            string arguments = "ALLUSERS=2 MSIINSTALLPERUSER=1 GEA_FRESH=1 REBOOT=ReallySuppress APPLICATIONFOLDER=\"" + dir + "\"";
            if ((string)pending.GetValue("PriorCompiler") != "system")
                pending.SetValue("RestoreLocalCompiler", Payload.Version);
            else RequireRestore(WindowsCompiler.Ready(Record));
            try {
                using (var broker = new InstallationReadiness.Broker(dir, Record, left)) {
                    uint code = MsiInstallProduct(msi, arguments + " GEA_READY_BROKER=" + broker.Name);
                    Record("previous-msi-result " + code);
                    RequireRestore(code == 0 && InstallationReadiness.Confirmed(dir));
                }
                VerifyPreviousMsi(pending, dir);
                RequireRestore(InstallationReadiness.Finish(dir, false, Record, left) == 0);
            } finally {
                pending.DeleteValue("RestoreLocalCompiler", false);
            }
        }

        static void VerifyPreviousMsi(RegistryKey pending, string dir) {
            RequireRestore(ManagedInstallation.Identity(true) == Prior(pending, "PriorIdentity") &&
                Complete(dir) && Payload.Version == Prior(pending, "PreviousVersion"));
            ManagedInstallation.Files(dir, Payload.Version, Read(Install, "CompilerSource") == "system", Record);
        }

        static void Reinstate(RegistryKey pending, string previousMsi, Func<int> left) {
            string dir = Prior(pending, "PriorLocation"), target = Prior(pending, "Target");
            bool legacy = previousMsi == null;
            string product = Prior(pending, "ReplacingIdentity");
            RequireRestore(product == ManagedInstallation.Identity(true) && Read(Install, "Version") == Prior(pending, "Version"));
            RequireRestore(dir == target || legacy && dir == (string)pending.GetValue("MigrationOrigin") && target == UserInstall.Destination);
            RequireIdle(dir);
            if (dir != target) RequireIdle(target);
            ReturnEntry(pending, dir, false, false);
            ReturnEntry(pending, dir, true, false);
            RollbackMarker marker = null;
            string archive = null;
            if (dir == target) {
                marker = RollbackMarker.Parse(Read(Rollback, "Active"));
                RequireRestore(marker.Version == Prior(pending, "Version") && marker.Directory == dir &&
                    marker.PreviousVersion == (string)pending.GetValue("PreviousVersion") &&
                    marker.LegacyVersion == (string)pending.GetValue("PreviousLegacyVersion"));
                archive = Snapshot(marker.SnapshotId);
                RequireRestore(Local(archive) && Local(archive + ".manifest"));
                var prior = marker.VerifiedPreviousFiles(archive);
                RequireRestore(prior["GEA Desktop.exe"] == Prior(pending, "PreviousExe") &&
                    prior[@"resources\app.asar"] == Prior(pending, "PreviousArchive"));
                RequireRestore(RollbackFiles.Matches(target, marker.IncomingFiles));
            }
            if (legacy) {
                RequireRestore(pending.GetValue("PriorLegacyInstall") is byte[] && pending.GetValue("PriorLegacyUninstall") is byte[]);
                if (dir != target) Scope(dir, Prior(pending, "PreviousLegacyVersion"), true, launching: true);
            } else {
                RequireRestore(Hash(previousMsi) == Prior(pending, "PriorPackage") && !String.IsNullOrEmpty(Prior(pending, "PriorIdentity")));
                CheckPublisher(previousMsi);
            }
            RequireRestore(left() > 0);
            uint handle;
            IntPtr changed;
            uint old = MsiSetInternalUI(2, IntPtr.Zero);
            try {
                uint begin = MsiBeginTransaction("Synear GEA previous installation", 0, out handle, out changed);
                Record("previous-transaction-begin " + begin);
                RequireRestore(begin == 0);
                bool ended = false;
                try {
                    uint removed = MsiConfigureProductEx(Guid.Parse(product.Split('|')[0]).ToString("B"), 0, 2,
                        "REMOVE=ALL REBOOT=ReallySuppress");
                    Record("previous-transaction-remove " + removed);
                    RequireRestore(removed == 0 && left() > 0);
                    ManagedInstallation.Identity(false);
                    if (legacy) RestoreLegacy(pending, dir, marker, archive);
                    else ReinstallMsi(pending, dir, previousMsi, left);
                    ReturnEntry(pending, dir, false, true);
                    ReturnEntry(pending, dir, true, true);
                    VerifyPrevious(pending, dir);
                    RequireRestore(left() > 0);
                    uint committed = MsiEndTransaction(1);
                    ended = true;
                    Record("previous-transaction-commit " + committed);
                    RequireRestore(committed == 0);
                    pending.SetValue("Restoration", "committed");
                    pending.Flush();
                } finally {
                    if (!ended) {
                        try {
                            if (!legacy) InstallationReadiness.Finish(dir, false, Record, left);
                        } finally {
                            Record("previous-transaction-rollback " + MsiEndTransaction(0));
                        }
                    }
                    MsiCloseHandle(handle);
                    if (changed != IntPtr.Zero) CloseHandle(changed);
                }
            } finally { MsiSetInternalUI(old, IntPtr.Zero); }
        }

        static int RestorePackage(string installer, string dir) {
            using (var pending = Registry.CurrentUser.OpenSubKey(Pending, true)) {
                RequireRestore(pending != null && (string)pending.GetValue("Restoration") == "applying" &&
                    dir == Prior(pending, "PriorLocation") && Payload.Version == Prior(pending, "PreviousVersion") &&
                    UpdateInstallation.OwnedBy(Prior(pending, "ActiveWorker"), Parent()) &&
                    installer == VerifiedWrapper(pending));
                var time = Stopwatch.StartNew();
                var budget = (int)pending.GetValue("RestorationBudget");
                RequireRestore(budget > 0 && budget <= 900000);
                string package = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "Synear-GEA.msi");
                using (File.OpenRead(package)) Reinstate(pending, package, () => (int)Math.Max(0, budget - time.ElapsedMilliseconds));
                return 0;
            }
        }

        static void RecordRestored(RegistryKey pending, string dir) {
            VerifyPrevious(pending, dir);
            if ((string)pending.GetValue("PreviousVersion") != "") {
                using (var installed = Registry.CurrentUser.OpenSubKey(Install, true)) {
                    installed.SetValue("RecoverySource", VerifiedWrapper(pending));
                    installed.SetValue("RecoverySourceDigest", Prior(pending, "PreviousSourceDigest"));
                    installed.SetValue("RecoveryPackageDigest", Prior(pending, "PriorPackage"));
                    installed.Flush();
                }
            }
            string active = Read(Rollback, "Active");
            if (active != null) {
                var marker = RollbackMarker.Parse(active);
                RequireRestore(marker.Directory == dir && marker.Version == Prior(pending, "Version") &&
                    marker.PreviousVersion == (string)pending.GetValue("PreviousVersion") && marker.LegacyVersion == (string)pending.GetValue("PreviousLegacyVersion"));
                using (var key = Registry.CurrentUser.OpenSubKey(Rollback, true))
                using (var retained = key.CreateSubKey("Retained")) {
                    retained.SetValue(marker.SnapshotId.ToString("N"), active);
                    retained.Flush();
                    RequireRestore((string)key.GetValue("Active") == active && key.GetValue("RestoreRequired") == null);
                    key.DeleteValue("Active");
                    key.Flush();
                }
            }
            pending.SetValue("Restoration", "registered");
            pending.Flush();
            Record("previous-registration-verified");
        }

        static int ReturnToPrevious(RegistryKey pending, UpdateInstallation transaction, Action<string> persist) {
            string dir = Prior(pending, "PriorLocation");
            string target = Prior(pending, "Target");
            string retained = Prior(pending, "RecoverySource");
            string digest = Prior(pending, "SourceDigest");
            RequireRestore(Hash(retained) == digest && Payload.Version == Prior(pending, "Version"));
            string phase = (string)pending.GetValue("Restoration");
            if (phase == null) {
                RequireRestore(transaction.Continue() && Complete(target));
                ManagedInstallation.Files(target, Payload.Version, Read(Install, "CompilerSource") == "system", Record);
                var identity = ManagedInstallation.Identity(true);
                string previous = (string)pending.GetValue("PreviousVersion");
                string wrapper = null;
                if (previous != "") {
                    RequireRestore(previous != Payload.Version && Prior(pending, "PriorPackage").Length == 64);
                    wrapper = VerifiedWrapper(pending);
                }
                pending.SetValue("ReplacingIdentity", identity);
                pending.SetValue("RestorationBudget", transaction.Remaining);
                pending.SetValue("Restoration", "applying");
                pending.Flush();
                try {
                    if (wrapper == null) Reinstate(pending, null, () => transaction.Remaining);
                    else using (File.OpenRead(wrapper)) {
                        int result = transaction.Apply(() => Process.Start(new ProcessStartInfo(wrapper, "/S --gea-apply --gea-restore-previous") {
                            UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(wrapper)
                        }), () => false, persist);
                        if (result != 0) return result;
                    }
                } finally {
                    if (pending.GetValue("ActiveWorker") == null && transaction.Continue())
                        ReconcileRollback(pending, target);
                }
            } else if (ReconcileRollback(pending, target)) return 1603;
            if (!transaction.Continue()) return 1618;
            RecordRestored(pending, dir);
            ClearStartup(target, digest);
            ClearLogin("\"" + retained + "\" /S --gea-resume", (string)pending.GetValue("Source"));
            if (Visible(Path.Combine(dir, "GEA Desktop.exe"))) {
                Record("previous-window-reconfirmed");
                Registry.CurrentUser.DeleteSubKey(Pending, false);
                return 1603;
            }
            RequireIdle(dir);
            if (!transaction.Continue()) return 1618;
            using (var launched = Process.Start(new ProcessStartInfo(PreviousEntry(false)) { UseShellExecute = true })) {
                var limit = Stopwatch.StartNew();
                while (limit.ElapsedMilliseconds < 240000 && transaction.Continue()) {
                    if (Visible(Path.Combine(dir, "GEA Desktop.exe"))) {
                        VerifyPrevious(pending, dir);
                        Record("previous-original-shortcut-reopened");
                        Registry.CurrentUser.DeleteSubKey(Pending, false);
                        return 1603;
                    }
                    Thread.Sleep(500);
                }
            }
            Record("previous-cold-open-unconfirmed retain-recovery");
            return 1603;
        }
    }
}
