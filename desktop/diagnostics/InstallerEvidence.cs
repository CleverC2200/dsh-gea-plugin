using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Management;
using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace GeaDiagnostics {
    internal static class InstallerEvidence {
        const string Registration = @"Software\6a6743eb-e8a2-51c1-bd58-37428caebe5c";
        internal static string FailureResult(string text) {
            var match = Regex.Match(text, @"(?im)^Result: (7-Zip exit code [0-9]{1,3}|Windows error [0-9]{1,10}|7-Zip terminated with status 0x[0-9a-f]{8})\b");
            return match.Success ? match.Groups[1].Value : "unrecognized";
        }
        internal static object InstallFailure(string file) {
            var match = Regex.Match(Privacy.ReadBounded(file, 512), @"\A([0-9]+(?:\.[0-9]+){2}(?:-rc\.[0-9]+)?(?:\.[0-9]+)*)\|([0-9]{1,10})\|(stage|backup|activate|restore|running|recover|recovery-start|recovery-timeout|recovery-register|shortcut)\|(-|[1-9][0-9]{0,9})\r?\n?\z");
            uint pid, code = 0;
            if (!match.Success || !UInt32.TryParse(match.Groups[2].Value, out pid) ||
                (match.Groups[4].Value != "-" && !UInt32.TryParse(match.Groups[4].Value, out code))) throw new InvalidDataException();
            return new { modifiedUtc = File.GetLastWriteTimeUtc(file).ToString("o"), version = match.Groups[1].Value, pid,
                stage = match.Groups[3].Value, win32Error = code == 0 ? (uint?)null : code };
        }
        internal static string Role(string name, bool installerChild) {
            if (Regex.IsMatch(name, @"(?i)^Synear-GEA-[0-9][a-z0-9.-]*-win-x64-signed(?: \(\d+\))?\.exe$")) return "installer";
            if (!installerChild) return null;
            if (String.Equals(name, "powershell.exe", StringComparison.OrdinalIgnoreCase)) return "recovery-watch";
            if (String.Equals(name, "dsh-7za.exe", StringComparison.OrdinalIgnoreCase)) return "extractor";
            return null;
        }
        internal static bool Physical(string path) {
            if (String.IsNullOrEmpty(path) || !Path.IsPathRooted(path) || path.StartsWith(@"\\", StringComparison.Ordinal)) return false;
            if (Path.DirectorySeparatorChar == '\\' && (!Regex.IsMatch(path, @"^[A-Za-z]:\\") || new DriveInfo(Path.GetPathRoot(path)).DriveType != DriveType.Fixed)) return false;
            for (var dir = new DirectoryInfo(path); dir != null; dir = dir.Parent)
                if (dir.Exists && (dir.Attributes & FileAttributes.ReparsePoint) != 0) return false;
            return true;
        }
        static object DirectoryState(string path, string role) {
            if (!Physical(path)) return new { role, state = "skipped" };
            if (!Directory.Exists(path)) return new { role, state = "absent" };
            string executable = Path.Combine(path, "GEA Desktop.exe");
            string resources = Path.Combine(path, "resources");
            string archive = Path.Combine(resources, "app.asar");
            var app = new FileInfo(executable);
            var file = new FileInfo(archive);
            bool hasExe = app.Exists && (app.Attributes & FileAttributes.ReparsePoint) == 0;
            bool hasArchive = Physical(resources) && file.Exists && (file.Attributes & FileAttributes.ReparsePoint) == 0;
            return new { role, state = "present", hasExe, hasArchive, archiveBytes = hasArchive ? file.Length : 0, modifiedUtc = Directory.GetLastWriteTimeUtc(path).ToString("o") };
        }
        internal static object[] Directories(string target) {
            var result = new List<object>();
            if (!Physical(target)) return result.ToArray();
            var root = new DirectoryInfo(target);
            if (root.Parent == null || !root.Parent.Exists) return result.ToArray();
            result.Add(DirectoryState(root.FullName, "installed"));
            foreach (string role in new [] { "new", "old" }) {
                string prefix = root.Name + "." + role + "-";
                foreach (var item in root.Parent.EnumerateDirectories(prefix + (role == "new" ? "*" : "{*}")).Take(8)) {
                    Guid id;
                    if (!item.Name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) continue;
                    string suffix = item.Name.Substring(prefix.Length);
                    if (Guid.TryParseExact(suffix, "B", out id) || (role == "new" && Regex.IsMatch(suffix, @"\A[0-9a-fA-F]{16}\z")))
                        result.Add(DirectoryState(item.FullName, role));
                }
            }
            return result.ToArray();
        }
        internal static object Pending(string cache) {
            string path = Path.Combine(cache, "pending");
            if (!Physical(path)) return new { state = "skipped" };
            if (!Directory.Exists(path)) return new { state = "absent" };
            var files = new DirectoryInfo(path).EnumerateFiles("*.exe")
                .Where(file => (file.Attributes & FileAttributes.ReparsePoint) == 0 && Role(file.Name, false) == "installer")
                .Take(4).Select(file => new { bytes = file.Length, modifiedUtc = file.LastWriteTimeUtc.ToString("o") }).ToArray();
            return new { state = "present", packages = files, hasUpdateInfo = File.Exists(Path.Combine(path, "update-info.json")) };
        }
        internal static object RegistrationState() {
            using (var key = Registry.CurrentUser.OpenSubKey(Registration)) {
                if (key == null) return new { state = "not-registered" };
                string target = key.GetValue("InstallLocation") as string;
                if (String.IsNullOrWhiteSpace(target) || !Physical(target)) return new { state = "location-unavailable" };
                string backup = key.GetValue("GeaPendingDirectoryRollback") as string;
                return new { state = "registered", drive = Path.GetPathRoot(target).Substring(0, 1), rollbackPending = !String.IsNullOrWhiteSpace(backup), directories = Directories(target) };
            }
        }
        internal static bool? RecoveryReady(string command, string temp) {
            var match = Regex.Match(command ?? "", @"(?i)\s-Ready\s+""([^""]+\\gea-directory-recovery-ready)""");
            if (!match.Success || String.IsNullOrEmpty(temp)) return null;
            string marker = Path.GetFullPath(match.Groups[1].Value);
            if (!marker.StartsWith(Path.GetFullPath(temp).TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase) || !Physical(Path.GetDirectoryName(marker))) return null;
            return File.Exists(marker);
        }
        static object ThreadState(int pid) {
            try {
                using (var process = Process.GetProcessById(pid)) {
                    var reasons = new Dictionary<string, int>();
                    foreach (ProcessThread thread in process.Threads) using (thread) {
                        string reason = thread.ThreadState == System.Diagnostics.ThreadState.Wait ? "wait-" + thread.WaitReason : thread.ThreadState.ToString();
                        int count;
                        reasons.TryGetValue(reason, out count);
                        reasons[reason] = count + 1;
                    }
                    return reasons;
                }
            } catch (Exception) { return null; }
        }
        internal static object[] Processes(string temp) {
            var samples = new List<object>();
            int session;
            using (var self = Process.GetCurrentProcess()) session = self.SessionId;
            string query = "SELECT Name,ProcessId,ParentProcessId,CreationDate,KernelModeTime,UserModeTime,ReadTransferCount,WriteTransferCount,CommandLine FROM Win32_Process WHERE SessionId=" + session +
                " AND (Name LIKE 'Synear-GEA-%.exe' OR Name='dsh-7za.exe' OR (Name='powershell.exe' AND CommandLine LIKE '%gea-installer-recovery.ps1%'))";
            using (var search = new ManagementObjectSearcher(query)) {
                search.Options.Timeout = TimeSpan.FromSeconds(3);
                using (var rows = search.Get()) {
                    var items = rows.Cast<ManagementObject>().ToArray();
                    try {
                        var installers = new HashSet<int>(items.Where(row => Role((string)row["Name"], false) == "installer").Select(row => Convert.ToInt32(row["ProcessId"])));
                        foreach (var row in items) {
                            int pid = Convert.ToInt32(row["ProcessId"]), parent = Convert.ToInt32(row["ParentProcessId"]);
                            string name = Convert.ToString(row["Name"]);
                            bool linked = installers.Contains(parent);
                            string role = Role(name, linked);
                            if (String.Equals(name, "powershell.exe", StringComparison.OrdinalIgnoreCase) && Regex.IsMatch(Convert.ToString(row["CommandLine"]), @"(?i)\\gea-installer-recovery\.ps1""?\s")) role = "recovery-watch";
                            if (role == null) continue;
                            DateTime started = ManagementDateTimeConverter.ToDateTime((string)row["CreationDate"]).ToUniversalTime();
                            samples.Add(new { role, pid, parentPid = parent, installerParentObserved = linked,
                                startedUtc = started.ToString("o"), elapsedSeconds = (long)(DateTime.UtcNow - started).TotalSeconds,
                                cpuMs = (Convert.ToUInt64(row["KernelModeTime"]) + Convert.ToUInt64(row["UserModeTime"])) / 10000,
                                threadStates = ThreadState(pid), readBytes = row["ReadTransferCount"], writtenBytes = row["WriteTransferCount"],
                                recoveryReady = role == "recovery-watch" ? RecoveryReady(row["CommandLine"] as string, temp) : null });
                        }
                    } finally { foreach (var row in items) row.Dispose(); }
                }
            }
            return samples.ToArray();
        }
    }
}
