using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;
using NativeTime = System.Runtime.InteropServices.ComTypes.FILETIME;

namespace GeaDiagnostics {
    internal static class InstallationSurvey {
        [StructLayout(LayoutKind.Sequential)]
        struct UniqueProcess { public int pid; public NativeTime created; }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct LockOwner {
            public UniqueProcess process;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string name;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string service;
            public uint type, status, session, restartable;
        }

        [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
        static extern int RmStartSession(out uint handle, uint flags, StringBuilder key);
        [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
        static extern int RmRegisterResources(uint handle, uint count, string[] paths, uint appCount, IntPtr apps, uint serviceCount, IntPtr services);
        [DllImport("rstrtmgr.dll")]
        static extern int RmGetList(uint handle, out uint required, ref uint count, [In, Out] LockOwner[] owners, ref uint reasons);
        [DllImport("rstrtmgr.dll")]
        static extern int RmEndSession(uint handle);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern SafeFileHandle CreateFile(string path, uint access, FileShare share, IntPtr security, FileMode mode, uint flags, IntPtr template);

        static int DirectoryAccess(string path, uint access) {
            const uint BackupSemantics = 0x02000000, OpenReparsePoint = 0x00200000;
            using (var handle = CreateFile(path, access, FileShare.ReadWrite | FileShare.Delete, IntPtr.Zero, FileMode.Open, BackupSemantics | OpenReparsePoint, IntPtr.Zero)) {
                int error = Marshal.GetLastWin32Error();
                return handle.IsInvalid ? error : 0;
            }
        }

        static object Owner(UniqueProcess owner) {
            string image = null;
            try {
                using (var process = Process.GetProcessById(owner.pid)) {
                    long started = ((long)owner.created.dwHighDateTime << 32) | (uint)owner.created.dwLowDateTime;
                    if (process.StartTime.ToFileTimeUtc() == started)
                        image = RestartEvidence.ProcessImage(process.ProcessName + ".exe");
                }
            } catch (Exception) { }
            return new { pid = owner.pid, image };
        }

        internal static object Locks(string directory) {
            var files = new [] { "GEA Desktop.exe", @"resources\app.asar", "d3dcompiler_47.dll", "Uninstall GEA Desktop.exe", "vulkan-1.dll" }
                .Select(name => Path.Combine(directory, name))
                .Where(path => InstallerEvidence.Physical(Path.GetDirectoryName(path)) && File.Exists(path) && (File.GetAttributes(path) & FileAttributes.ReparsePoint) == 0).ToArray();
            if (files.Length == 0) return new { state = "no-files" };
            uint session;
            int code = RmStartSession(out session, 0, new StringBuilder(33));
            if (code != 0) return new { state = "unavailable", code };
            try {
                code = RmRegisterResources(session, (uint)files.Length, files, 0, IntPtr.Zero, 0, IntPtr.Zero);
                if (code != 0) return new { state = "unavailable", code };
                uint count = 64, needed, reasons = 0;
                var owners = new LockOwner[count];
                code = RmGetList(session, out needed, ref count, owners, ref reasons);
                if (code != 0) return new { state = "unavailable", code };
                return new { state = count == 0 ? "no-match" : "observed", checkedFiles = files.Select(Path.GetFileName).ToArray(),
                    owners = owners.Take((int)count).Select(x => Owner(x.process)).ToArray() };
            } finally { RmEndSession(session); }
        }

        internal static string Version(string raw) {
            return Regex.Match(raw ?? "", @"(?i)\b[0-9]+\.[0-9]+\.[0-9]+(?:-rc\.\d+)?(?:\.[0-9]+)*\b").Value;
        }

        internal static string Product(string path) {
            try { return Version(FileVersionInfo.GetVersionInfo(path).ProductVersion); }
            catch (Exception) { return null; }
        }

        internal static bool LocalFolder(string path) {
            try {
                return !String.IsNullOrEmpty(path) && Regex.IsMatch(path, @"^[A-Za-z]:\\") &&
                    InstallerEvidence.Physical(path) && Directory.Exists(path) && new DirectoryInfo(path).Parent != null;
            } catch (Exception) { return false; }
        }

        internal static object Inspect(string path, string source) {
            if (!InstallerEvidence.Physical(path)) return new { source, state = "skipped" };
            var target = new DirectoryInfo(path);
            if (target.Parent == null) return new { source, state = "invalid" };
            const uint AddDirectory = 4, DeleteAccess = 0x10000;
            var dirs = InstallerEvidence.Directories(path);
            return new { source, drive = target.Root.Name.Substring(0, 1), directories = dirs,
                parentAddDirectoryError = DirectoryAccess(target.Parent.FullName, AddDirectory),
                targetDeleteAccessError = DirectoryAccess(path, DeleteAccess),
                locks = target.Exists ? Locks(path) : null };
        }

        internal static string[] Fallbacks(string local) {
            var names = new List<string> { Path.Combine(local, "Programs", "Synear GEA"), Path.Combine(local, "Programs", "GEA Desktop"),
                Path.Combine(local, "Programs", "synear-gea-desktop"), Path.Combine(local, "GEA-Desktop") };
            foreach (var drive in DriveInfo.GetDrives().Where(d => d.DriveType == DriveType.Fixed && d.IsReady).Take(8))
                foreach (var name in new [] { "GEA", "Synear GEA", "GEA Desktop" }) names.Add(Path.Combine(drive.Name, name));
            return names.ToArray();
        }

        internal static object Package(FileInfo file, string source, bool digest) {
            string hash = null;
            if (digest && file.Length <= 536870912) {
                using (var input = new FileStream(file.FullName, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (var sha = SHA256.Create()) hash = BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
            }
            return new { source, version = Version(file.Name), bytes = file.Length, modifiedUtc = file.LastWriteTimeUtc.ToString("o"), sha256 = hash };
        }
    }

    internal sealed partial class Probe {
        void Locations() {
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var records = new List<object>();
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            foreach (var hive in new [] { Registry.CurrentUser, Registry.LocalMachine }) {
                foreach (string key in new [] { InstallerEvidence.Registration, @"Software\Synear GEA\Installer" }) {
                    string label = (hive == Registry.CurrentUser ? "user" : "machine") + (key == InstallerEvidence.Registration ? "-nsis" : "-msi");
                    try {
                        using (var registration = hive.OpenSubKey(key)) {
                            if (registration == null) continue;
                            string path = registration.GetValue("InstallLocation", null, RegistryValueOptions.DoNotExpandEnvironmentNames) as string;
                            if (String.IsNullOrWhiteSpace(path)) { records.Add(new { source = label, state = "no-location" }); continue; }
                            if (seen.Add(path)) records.Add(InstallationSurvey.Inspect(path, label));
                        }
                    } catch (Exception e) { coverage.Add(new { source = label, state = "unavailable", code = ErrorCode(e) }); }
                }
            }
            if (plan.SelectedFolder != null) {
                try {
                    if (!InstallationSurvey.LocalFolder(plan.SelectedFolder)) throw new InvalidDataException();
                    records.Add(InstallationSurvey.Inspect(plan.SelectedFolder, "selected"));
                    seen.Add(plan.SelectedFolder);
                } catch (Exception e) { coverage.Add(new { source = "selected", state = "unavailable", code = ErrorCode(e) }); }
            }
            foreach (string path in InstallationSurvey.Fallbacks(local)) {
                try {
                    if (!seen.Add(path) || !InstallerEvidence.Physical(path)) continue;
                    if (InstallerEvidence.Directories(path).Length <= 1 && !File.Exists(Path.Combine(path, "GEA Desktop.exe")) &&
                        !File.Exists(Path.Combine(path, "Uninstall GEA Desktop.exe")) && !path.StartsWith(local + "\\", StringComparison.OrdinalIgnoreCase)) continue;
                    string source = path.StartsWith(local + "\\", StringComparison.OrdinalIgnoreCase) ? "local-appdata" : "drive-root";
                    records.Add(InstallationSurvey.Inspect(path, source + "-" + Path.GetFileName(path)));
                } catch (Exception e) { coverage.Add(new { source = "known-location", state = "unavailable", code = ErrorCode(e) }); }
            }
            Json("install-locations", new { capturedUtc = DateTime.UtcNow.ToString("o"), scope = "registered-and-common-local-paths", folderSupplied = plan.SelectedFolder != null, records });
        }

        void Packages() {
            var rows = new List<object>();
            var folders = new Dictionary<string, string> {
                { "pending", Path.Combine(plan.UpdaterCache, "pending") },
                { "desktop", Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory) },
                { "downloads", Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads") }
            };
            bool hash = true;
            foreach (var folder in folders) {
                try {
                    if (!InstallerEvidence.Physical(folder.Value) || !Directory.Exists(folder.Value)) continue;
                    var files = new DirectoryInfo(folder.Value).EnumerateFiles("Synear-GEA-*.exe")
                        .Where(file => InstallerEvidence.Role(file.Name, false) == "installer" &&
                            (file.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Offline)) == 0)
                        .OrderByDescending(file => file.LastWriteTimeUtc).Take(4);
                    foreach (var file in files) {
                        rows.Add(InstallationSurvey.Package(file, folder.Key, hash));
                        hash = false;
                    }
                } catch (Exception e) { coverage.Add(new { source = folder.Key, state = "unavailable", code = ErrorCode(e) }); }
            }
            Json("installer-packages", new { scope = "pending-desktop-downloads", records = rows });
        }
    }
}
