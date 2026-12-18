using System;
using System.IO;
using System.Text;
using System.Security.Cryptography;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;

namespace GeaUpdate {
    public sealed class ShortcutDetails {
        public readonly string Target, Arguments, WorkingDirectory, Icon, Description, Hotkey;
        public readonly int WindowStyle;
        public ShortcutDetails(string target, string arguments, string workingDirectory, string icon, string description, string hotkey, int windowStyle) {
            Target = target; Arguments = arguments; WorkingDirectory = workingDirectory; Icon = icon;
            Description = description; Hotkey = hotkey; WindowStyle = windowStyle;
        }
        public string Identity() {
            return String.Join("\n", new string[] { Target.ToUpperInvariant(), Arguments, WorkingDirectory, Icon, Description, Hotkey, WindowStyle.ToString() });
        }
    }

    public static class InstallShortcuts {
        public static bool Ensure(string source, string desktop, string menu, Action<string> record) {
            return Ensure(source, desktop, menu, record,
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "synear-gea-desktop-updater", "shortcut-ownership"));
        }

        public static bool Ensure(string source, string desktop, string menu, Action<string> record, string state) {
            return Ensure(source, desktop, menu, record, state, ReadShell);
        }

        public static bool Ensure(string source, string desktop, string menu, Action<string> record, string state, Func<string, ShortcutDetails> read) {
            ShortcutDetails expected;
            try { expected = read(source); }
            catch { expected = null; }
            if (expected == null || String.IsNullOrEmpty(expected.Target)) {
                record("shortcut source failed invalid-link");
                return false;
            }
            bool desktopReady = Save(source, desktop, "desktop", record, state, read, expected);
            bool menuReady = Save(source, menu, "menu", record, state, read, expected);
            if (!desktopReady || !menuReady) record("shortcut-failed rerun-same-installer");
            return desktopReady && menuReady;
        }

        public static bool Relocate(string source, string original, string destination, string desktop, string menu, Action<string> record) {
            ShortcutDetails baseline = ReadShell(source);
            if (baseline == null || (!String.Equals(baseline.Target, Path.Combine(original, "GEA Desktop.exe"), StringComparison.OrdinalIgnoreCase) &&
                !String.Equals(baseline.Target, Path.Combine(destination, "GEA Desktop.exe"), StringComparison.OrdinalIgnoreCase))) return false;
            baseline = new ShortcutDetails(Path.Combine(original, "GEA Desktop.exe"), baseline.Arguments,
                baseline.WorkingDirectory == destination ? original : baseline.WorkingDirectory,
                baseline.Icon.Replace(destination, original), baseline.Description, baseline.Hotkey, baseline.WindowStyle);
            string state = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "synear-gea-desktop-updater", "shortcut-ownership");
            for (string parent = state; parent != null; parent = Path.GetDirectoryName(parent))
                if (Directory.Exists(parent) && (File.GetAttributes(parent) & FileAttributes.ReparsePoint) != 0) return false;
            foreach (string folder in new[] { desktop, menu }) {
                string path = Path.Combine(folder, "Synear GEA.lnk");
                if (!File.Exists(path)) continue;
                if (!Plain(path)) return false;
                var existing = ReadShell(path);
                if (existing == null || existing.Identity() != baseline.Identity()) continue;
                string key = Digest(Encoding.UTF8.GetBytes(Path.GetFullPath(path).ToUpperInvariant()));
                string entry = Path.Combine(state, key);
                if (!Directory.Exists(entry)) {
                    Directory.CreateDirectory(entry);
                    WriteOwnership(Path.Combine(entry, "identity"), existing.Identity(), Digest(File.ReadAllBytes(path)));
                }
            }
            object shell = null, link = null;
            try {
                shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
                link = shell.GetType().InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { source });
                foreach (var pair in new[] {
                    new[] { "TargetPath", Path.Combine(destination, "GEA Desktop.exe") },
                    new[] { "WorkingDirectory", destination },
                    new[] { "IconLocation", Path.Combine(destination, "GEA Desktop.exe") + ",0" }
                }) link.GetType().InvokeMember(pair[0], BindingFlags.SetProperty, null, link, new object[] { pair[1] });
                link.GetType().InvokeMember("Save", BindingFlags.InvokeMethod, null, link, null);
            } finally {
                if (link != null && Marshal.IsComObject(link)) Marshal.FinalReleaseComObject(link);
                if (shell != null && Marshal.IsComObject(shell)) Marshal.FinalReleaseComObject(shell);
            }
            return Ensure(source, desktop, menu, record);
        }

        static object Property(object value, string name) {
            return value.GetType().InvokeMember(name, BindingFlags.GetProperty, null, value, null);
        }

        static ShortcutDetails ReadShell(string path) {
            object shell = null, link = null;
            try {
                if (!File.Exists(path) || new FileInfo(path).Length == 0) return null;
                shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
                link = shell.GetType().InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { path });
                return new ShortcutDetails((string)Property(link, "TargetPath"), (string)Property(link, "Arguments"),
                    (string)Property(link, "WorkingDirectory"), (string)Property(link, "IconLocation"),
                    (string)Property(link, "Description"), (string)Property(link, "Hotkey"), (int)Property(link, "WindowStyle"));
            } catch { return null; }
            finally {
                if (link != null && Marshal.IsComObject(link)) Marshal.FinalReleaseComObject(link);
                if (shell != null && Marshal.IsComObject(shell)) Marshal.FinalReleaseComObject(shell);
            }
        }

        static bool Save(string source, string folder, string name, Action<string> record, string state, Func<string, ShortcutDetails> read, ShortcutDetails expected) {
            var reason = Publish(source, folder, state, read, expected);
            if (reason == null) return true;
            if (reason == "custom-preserved") { record("shortcut " + name + " custom-preserved"); return true; }
            for (int attempt = 1; attempt <= 2; attempt++) {
                record("shortcut " + name + " retry " + reason);
                Thread.Sleep(500 * attempt);
                reason = Publish(source, folder, state, read, expected);
                if (reason == null || reason == "custom-preserved") { record("shortcut " + name + " recovered"); return true; }
            }
            record("shortcut " + name + " failed " + reason);
            return false;
        }

        static string Digest(byte[] bytes) {
            using (var hash = SHA256.Create()) return BitConverter.ToString(hash.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
        }

        static bool Plain(string path) {
            return (File.GetAttributes(path) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) == 0;
        }

        static string ReadOwnership(string path, out string linkHash) {
            linkHash = null;
            string[] lines = File.ReadAllLines(path, Encoding.UTF8);
            if (lines.Length != 4 || lines[0] != "gea-shortcut-v1") return null;
            try {
                byte[] bytes = Convert.FromBase64String(lines[1]);
                string identity = Encoding.UTF8.GetString(bytes);
                if (Digest(bytes) != lines[2] || identity.Split('\n').Length != 7 || lines[3].Length != 64) return null;
                foreach (char digit in lines[3]) if ("0123456789abcdef".IndexOf(digit) < 0) return null;
                linkHash = lines[3];
                return identity;
            } catch (FormatException) { return null; }
        }

        static void WriteOwnership(string path, string identity, string linkHash) {
            byte[] bytes = Encoding.UTF8.GetBytes(identity);
            string temp = path + "." + Guid.NewGuid().ToString("N");
            try {
                File.WriteAllLines(temp, new string[] { "gea-shortcut-v1", Convert.ToBase64String(bytes), Digest(bytes), linkHash }, Encoding.UTF8);
                if (File.Exists(path)) File.Replace(temp, path, null);
                else File.Move(temp, path);
            } finally { if (File.Exists(temp)) File.Delete(temp); }
        }

        static string Publish(string source, string folder, string state, Func<string, ShortcutDetails> read, ShortcutDetails expected) {
            if (String.IsNullOrEmpty(folder)) return "folder-unavailable";
            string staging = null;
            try {
                string path = Path.Combine(folder, "Synear GEA.lnk");
                if (Directory.Exists(state) && (File.GetAttributes(state) & FileAttributes.ReparsePoint) != 0) return "ownership-conflict";
                string key = Digest(Encoding.UTF8.GetBytes(Path.GetFullPath(path).ToUpperInvariant()));
                string entry = Path.Combine(state, key);
                string ledger = Path.Combine(entry, "identity");
                string baseline = null, baselineHash = null;
                if (Directory.Exists(entry) && (File.GetAttributes(entry) & FileAttributes.ReparsePoint) != 0) return "ownership-conflict";
                if (File.Exists(ledger)) {
                    if (!Plain(ledger)) return "ownership-conflict";
                    baseline = ReadOwnership(ledger, out baselineHash);
                    if (baseline == null) return "ownership-conflict";
                }
                bool exists = false;
                byte[] before = null;
                try {
                    if (!Plain(path)) return "occupied";
                    exists = true;
                    before = File.ReadAllBytes(path);
                } catch (FileNotFoundException) { }
                if (exists) {
                    ShortcutDetails current;
                    try { current = read(path); } catch { current = null; }
                    bool valid = current != null && !String.IsNullOrEmpty(current.Target);
                    if (valid && current.Identity() == expected.Identity()) {
                        Directory.CreateDirectory(entry);
                        if (baseline == null) {
                            if (Digest(before) != Digest(File.ReadAllBytes(source))) return "custom-preserved";
                            WriteOwnership(ledger, current.Identity(), Digest(before));
                        } else if (baseline != current.Identity() || baselineHash != Digest(before)) return "custom-preserved";
                        return null;
                    }
                    if (valid && String.Equals(current.Target, expected.Target, StringComparison.OrdinalIgnoreCase)) return "custom-preserved";
                    if (baseline == null) return valid ? "custom-conflict" : "unowned-invalid-link";
                    if (valid && (current.Identity() != baseline || Digest(before) != baselineHash)) {
                        return "custom-conflict";
                    }
                }
                Directory.CreateDirectory(entry);
                if ((File.GetAttributes(entry) & FileAttributes.ReparsePoint) != 0) return "ownership-conflict";
                if (exists) {
                    string backup = Path.Combine(entry, Digest(before) + ".lnk");
                    if (File.Exists(backup)) {
                        if (!Plain(backup) || Digest(File.ReadAllBytes(backup)) != Digest(before)) return "backup-conflict";
                    } else File.WriteAllBytes(backup, before);
                }
                staging = Path.Combine(folder, "Synear GEA-" + Guid.NewGuid().ToString("N") + ".lnk");
                File.Copy(source, staging, false);
                var candidate = read(staging);
                if (candidate == null || candidate.Identity() != expected.Identity()) return "invalid-source";
                if (exists) {
                    if (!Plain(path) || Digest(File.ReadAllBytes(path)) != Digest(before)) return "changed-during-repair";
                    File.Replace(staging, path, null);
                } else File.Move(staging, path);
                staging = null;
                WriteOwnership(ledger, expected.Identity(), Digest(File.ReadAllBytes(path)));
                return null;
            } catch (UnauthorizedAccessException) { return "access-denied"; }
            catch (DirectoryNotFoundException) { return "folder-unavailable"; }
            catch (IOException) { return "write-error"; }
            finally { if (staging != null) { try { File.Delete(staging); } catch { } } }
        }
    }
}
