using System;
using System.IO;
using System.Security.Cryptography;

namespace GeaUpdate {
    public static class InstallerSource {
        public static string Digest(string path) {
            using (var input = File.OpenRead(path))
            using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
        }

        static void Plain(string path) {
            for (string item = Path.GetFullPath(path); item != null; item = Path.GetDirectoryName(item))
                if (Directory.Exists(item) && (File.GetAttributes(item) & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidDataException("GEA_INSTALL_SOURCE_REPARSE");
            if (File.Exists(path) && (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                throw new InvalidDataException("GEA_INSTALL_SOURCE_REPARSE");
        }

        public static bool Release(string source, string root, string digest, Func<int> available = null) {
            if (available != null && available() <= 0) return false;
            if (String.IsNullOrEmpty(source) || String.IsNullOrEmpty(digest)) return false;
            string parent = Path.GetDirectoryName(Path.GetFullPath(source));
            if (!String.Equals(Path.GetDirectoryName(parent), Path.GetFullPath(root), StringComparison.OrdinalIgnoreCase) ||
                Path.GetFileName(parent) != digest) return false;
            Plain(source);
            if (!Directory.Exists(parent)) return !File.Exists(source);
            var entries = Directory.GetFileSystemEntries(parent);
            if (entries.Length == 0 && !File.Exists(source)) {
                if (available != null && available() <= 0) return false;
                Directory.Delete(parent, false);
                return true;
            }
            if (entries.Length != 1 || !File.Exists(source) || Digest(source) != digest) return false;
            if (available != null && available() <= 0) return false;
            File.Delete(source);
            if (available != null && available() <= 0) return false;
            Directory.Delete(parent, false);
            return true;
        }

        public static string Retain(string source, string root, Func<string, long> available = null) {
            Plain(source);
            Plain(root);
            string digest = Digest(source);
            string folder = Path.Combine(root, digest);
            Directory.CreateDirectory(folder);
            Plain(folder);
            string target = Path.Combine(folder, Path.GetFileName(source));
            Plain(target);
            if (!File.Exists(target)) {
                long needed = new FileInfo(source).Length + 16L * 1024 * 1024;
                long free = available == null ? new DriveInfo(Path.GetPathRoot(folder)).AvailableFreeSpace : available(folder);
                if (free < needed) throw new IOException("GEA_INSTALL_SOURCE_SPACE");
                string staged = target + "." + Guid.NewGuid().ToString("N") + ".pending";
                using (var input = File.OpenRead(source))
                using (var output = new FileStream(staged, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                    input.CopyTo(output);
                    output.Flush(true);
                }
                if (Digest(staged) != digest || Digest(source) != digest) throw new InvalidDataException("GEA_INSTALL_SOURCE_CHANGED");
                File.Move(staged, target);
            }
            Plain(target);
            if (Digest(target) != digest || Digest(source) != digest) throw new InvalidDataException("GEA_INSTALL_SOURCE_MISMATCH");
            return target;
        }
    }
}
