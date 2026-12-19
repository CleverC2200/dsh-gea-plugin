using System;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Threading;

namespace GeaUpdate {
    static class Payload {
        public const string Version = "0.2.0-rc.2.20261215.914";
    }

    static partial class Launcher {
        static readonly string root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GEA Directory Study");
        static readonly string media = AppDomain.CurrentDomain.BaseDirectory;
        static readonly string state = Path.Combine(root, "selection");
        static readonly string trail = Path.Combine(root, "events");
        static readonly string[] files = { "GEA Desktop.exe", @"resources\app.asar", "version", "study.dll" };

        static void Plain(string path) {
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException();
        }

        static void Verify(string folder, bool next) {
            Plain(folder);
            Plain(Path.Combine(folder, "resources"));
            if (Directory.GetFileSystemEntries(folder).Length != 4 ||
                Directory.GetFileSystemEntries(Path.Combine(folder, "resources")).Length != 1) throw new InvalidDataException();
            string[] expected = next ? Catalog.Next : Catalog.Old;
            for (int i = 0; i < files.Length; i++) {
                string path = Path.Combine(folder, files[i]);
                Plain(path);
                using (var sha = SHA256.Create())
                using (var input = File.OpenRead(path))
                    if (BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "") != expected[i]) throw new InvalidDataException();
            }
        }

        static string Folder(bool next) {
            return Path.Combine(root, next ? "914" : "913");
        }

        static void Stage(bool next) {
            string source = Path.Combine(media, next ? "914" : "913");
            Verify(source, next);
            string staging = Path.Combine(root, Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(Path.Combine(staging, "resources"));
            foreach (var name in files) File.Copy(Path.Combine(source, name), Path.Combine(staging, name));
            Verify(staging, next);
            Directory.Move(staging, Folder(next));
        }

        static void SelectVersion(string value) {
            string temporary = Path.Combine(root, Guid.NewGuid().ToString("N"));
            using (var output = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                byte[] bytes = System.Text.Encoding.ASCII.GetBytes(value);
                output.Write(bytes, 0, bytes.Length);
                output.Flush(true);
            }
            if (File.Exists(state)) File.Replace(temporary, state, null);
            else File.Move(temporary, state);
            File.AppendAllText(trail, value + Environment.NewLine);
        }

        static int Open(bool next) {
            string path = Folder(next);
            try { Verify(path, next); }
            catch (IOException) { return 1603; }
            catch (InvalidDataException) { return 1603; }
            return StartVerified(path, next, true);
        }

        static int StartVerified(string path, bool next, bool trial) {
            if (next && trial) SelectVersion("trying");
            var watch = Stopwatch.StartNew();
            Action<string> log = value => {
                if (value == "readiness-observed") File.AppendAllText(trail, "ready" + Environment.NewLine);
            };
            int result = InstallationReadiness.Probe(path, next ? Payload.Version : "0.2.0-rc.2.20261215.913", next, log, () => (int)Math.Max(0, 60000-watch.ElapsedMilliseconds));
            if (result != 0) return result;
            if (next && trial && File.Exists(Path.Combine(root, "interrupt"))) {
                File.WriteAllText(Path.Combine(root, "ready-before-selection"), Process.GetCurrentProcess().Id.ToString());
                Thread.Sleep(30000);
                return 1618;
            }
            result = InstallationReadiness.Finish(path, true, log);
            if (result == 0) SelectVersion(!trial ? "registered" : next ? "current" : "old");
            return result;
        }

        static int Run(string action) {
            Directory.CreateDirectory(root);
            Plain(root);
            using (var lease = File.Open(Path.Combine(root, "lease"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None)) {
                if (action == "init" && !File.Exists(state)) {
                    Stage(false);
                    return Open(false);
                }
                Plain(state);
                string selection = File.ReadAllText(state);
                if (action == "stage" && selection == "old") {
                    Verify(Folder(false), false);
                    if (Latest()[2]!="ordinary") return 13;
                    File.WriteAllText(target,"914");
                    Stage(true);
                    SelectVersion("pending");
                    return 0;
                }
                if (action != "open") return 87;
                if (File.Exists(target)) {
                    if (File.Exists(Path.Combine(root, "required")) || selection == "registered") return RetryOnline();
                    if (Latest()[2] == "required" || DateTime.UtcNow - File.GetLastWriteTimeUtc(target) > TimeSpan.FromMinutes(10)) {
                        File.WriteAllText(Path.Combine(root, "required"),"914");
                        return RetryOnline();
                    }
                }
                if (selection == "pending" || selection == "current") {
                    int result = Open(true);
                    if (result != 1603) return result;
                } else if (selection != "trying" && selection != "old") return 87;
                if (selection != "old") SelectVersion("old");
                return Open(false);
            }
        }
    }
}
