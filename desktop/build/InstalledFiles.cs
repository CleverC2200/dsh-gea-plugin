using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;
using System.Text;

namespace GeaUpdate {
    static class InstalledFiles {
        static List<string> Load() {
            var files = new List<string>();
            using (var source = typeof(InstalledFiles).Assembly.GetManifestResourceStream("GeaUpdate.Inventory"))
            using (var input = new StreamReader(source, Encoding.Unicode)) {
                if (input.ReadLine() != "GEA_APPLICATION_MANIFEST_V1") throw new InvalidDataException();
                for (;;) {
                    string key = input.ReadLine();
                    if (key == "END") break;
                    string path = input.ReadLine();
                    if (String.IsNullOrEmpty(path) || Path.IsPathRooted(path) || path.Contains(":") ||
                        String.IsNullOrEmpty(key)) throw new InvalidDataException();
                    if (key == "D") continue;
                    if (key.Length != 65 || key[0] != 'F') throw new InvalidDataException();
                    files.Add(key.Substring(1) + path);
                }
                if (files.Count == 0 || !input.EndOfStream) throw new InvalidDataException();
            }
            return files;
        }

        static bool Regular(string root, string file, HashSet<string> dirs) {
            if (!file.StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase)) return false;
            for (var dir = Path.GetDirectoryName(file); !dirs.Contains(dir); dir = Path.GetDirectoryName(dir)) {
                if ((File.GetAttributes(dir) & FileAttributes.ReparsePoint) != 0) return false;
                dirs.Add(dir);
            }
            return (File.GetAttributes(file) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) == 0;
        }

        internal static bool Verify(string dir, UpdateProgress progress) {
            var files = Load();
            progress.Verified = 0;
            progress.Total = files.Count;
            progress.Current = UpdateProgress.Stage.Verifying;
            var dirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { dir };
            try {
                using (var sha = SHA256.Create()) {
                    foreach (string item in files) {
                        string path = Path.GetFullPath(Path.Combine(dir, item.Substring(64)));
                        if (!Regular(dir, path, dirs)) throw new InvalidDataException();
                        using (var stream = File.OpenRead(path)) {
                            var hash = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "");
                            if (!hash.Equals(item.Substring(0, 64), StringComparison.OrdinalIgnoreCase)) return false;
                        }
                        progress.Verified++;
                    }
                }
            } catch (FileNotFoundException) { return false; }
            catch (DirectoryNotFoundException) { return false; }
            Recovery.Record("verified-files " + files.Count);
            return true;
        }
    }
}
