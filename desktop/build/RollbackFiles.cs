using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;

namespace GeaUpdate {
    public static class RollbackFiles {
        static string Hex(byte[] hash) {
            return BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant();
        }

        static string Digest(Stream source) {
            using (var sha = SHA256.Create()) return Hex(sha.ComputeHash(source));
        }

        static bool Exists(string path, bool folder) {
            try {
                var attributes = File.GetAttributes(path);
                if ((attributes & FileAttributes.ReparsePoint) != 0 || folder != ((attributes & FileAttributes.Directory) != 0))
                    throw new InvalidDataException();
                return true;
            } catch (FileNotFoundException) { return false; }
            catch (DirectoryNotFoundException) { return false; }
        }

        static string LocalPath(string path) {
            if (Path.DirectorySeparatorChar != '\\' || path.Length < 248) return path;
            if (path[1] != ':' || path[2] != '\\') throw new InvalidDataException();
            return @"\\?\" + path;
        }

        static string Resolve(string root, string relative, bool create) {
            if (String.IsNullOrEmpty(relative) || Path.IsPathRooted(relative) || relative.IndexOf(':') >= 0 ||
                Path.GetFullPath(root) != root || !Exists(root, true)) throw new InvalidDataException();
            string[] parts = relative.Split(Path.DirectorySeparatorChar);
            foreach (var part in parts)
                if (part.Length == 0 || part.EndsWith(".", StringComparison.Ordinal) || part.EndsWith(" ", StringComparison.Ordinal) ||
                    part.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0) throw new InvalidDataException();
            string parent = root;
            for (int i = 0; i < parts.Length - 1; i++) {
                parent += Path.DirectorySeparatorChar + parts[i];
                string folder = LocalPath(parent);
                if (!Exists(folder, true) && create) {
                    Directory.CreateDirectory(folder);
                    if (!Exists(folder, true)) throw new InvalidDataException();
                }
            }
            return LocalPath(parent + Path.DirectorySeparatorChar + parts[parts.Length - 1]);
        }

        public static string Save(string root, string archive, IDictionary<string, string> files, long available) {
            return Save(root, archive, files, available, delegate { });
        }

        public static string Save(string root, string archive, IDictionary<string, string> files, long available, Action<string> stage) {
            stage("scan");
            var present = new List<string>();
            long required = 65536;
            long largest = 0;
            foreach (string relative in files.Keys) {
                string path = Resolve(root, relative, false);
                if (!Exists(path, false)) continue;
                long length = new FileInfo(path).Length;
                required = checked(required + length + length / 500 + 256 + 6 * relative.Length);
                largest = Math.Max(largest, length);
                present.Add(relative);
            }
            if (String.Equals(Path.GetPathRoot(root), Path.GetPathRoot(archive), StringComparison.OrdinalIgnoreCase))
                required = checked(required + largest);
            stage("capacity");
            if (required > available) throw new IOException("Insufficient space");
            stage("write");
            var saved = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var buffer = new byte[81920];
            using (var output = new FileStream(archive, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                using (var zip = new ZipArchive(output, ZipArchiveMode.Create, true)) {
                    foreach (string relative in present) {
                        string path = Resolve(root, relative, false);
                        if (!Exists(path, false)) throw new InvalidDataException();
                        using (var source = File.OpenRead(path))
                        using (var entry = zip.CreateEntry(relative, CompressionLevel.NoCompression).Open())
                        using (var sha = SHA256.Create()) {
                            int length;
                            while ((length = source.Read(buffer, 0, buffer.Length)) > 0) {
                                entry.Write(buffer, 0, length);
                                sha.TransformBlock(buffer, 0, length, buffer, 0);
                            }
                            sha.TransformFinalBlock(buffer, 0, 0);
                            saved.Add(relative, Hex(sha.Hash));
                        }
                    }
                    stage("finalize");
                }
                stage("flush");
                output.Flush(true);
            }
            stage("verify");
            if (!Exists(archive, false)) throw new InvalidDataException();
            using (var check = File.OpenRead(archive)) {
                using (var zip = new ZipArchive(check, ZipArchiveMode.Read, true)) {
                    foreach (var entry in zip.Entries) {
                        string relative = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                        string expected;
                        if (!saved.TryGetValue(relative, out expected)) throw new InvalidDataException();
                        using (var content = entry.Open()) if (Digest(content) != expected) throw new InvalidDataException();
                        saved.Remove(relative);
                    }
                    if (saved.Count != 0) throw new InvalidDataException();
                }
                stage("digest");
                check.Position = 0;
                return Digest(check);
            }
        }

        public static void VerifyPriorCommit(string[] marker, string root, string location, string version, string archive) {
            if (marker.Length != 8 || String.IsNullOrEmpty(version) || version != marker[0] ||
                !String.Equals(root, marker[1], StringComparison.OrdinalIgnoreCase) ||
                !String.Equals(root, location, StringComparison.OrdinalIgnoreCase) || !Exists(archive, false))
                throw new InvalidDataException();
            using (var stream = File.OpenRead(archive)) if (Digest(stream) != marker[5]) throw new InvalidDataException();
            var targets = new [] { "GEA Desktop.exe", Path.Combine("resources", "app.asar") };
            for (int i = 0; i < targets.Length; i++) {
                var file = Resolve(root, targets[i], false);
                if (!Exists(file, false)) throw new InvalidDataException();
                using (var stream = File.OpenRead(file)) if (Digest(stream) != marker[6 + i]) throw new InvalidDataException();
            }
        }

        public static void Restore(string root, string archive, string digest, IDictionary<string, string> files) {
            if (!Exists(archive, false)) throw new InvalidDataException();
            using (var input = File.OpenRead(archive)) {
                if (Digest(input) != digest) throw new InvalidDataException();
                input.Position = 0;
                using (var zip = new ZipArchive(input, ZipArchiveMode.Read)) {
                    foreach (var entry in zip.Entries) {
                        string incoming;
                        string relative = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                        if (!files.TryGetValue(relative, out incoming)) throw new InvalidDataException();
                        string path = Resolve(root, relative, true);
                        string previous;
                        using (var stream = entry.Open()) previous = Digest(stream);
                        bool replace = Exists(path, false);
                        if (replace) {
                            string current;
                            using (var stream = File.OpenRead(path)) current = Digest(stream);
                            if (current == previous) continue;
                            if (current != incoming) throw new InvalidDataException();
                        }
                        string name = Guid.NewGuid().ToString("N") + ".tmp";
                        string staging = Resolve(root, relative.Substring(0, relative.LastIndexOf(Path.DirectorySeparatorChar) + 1) + name, false);
                        using (var stream = entry.Open())
                        using (var output = new FileStream(staging, FileMode.CreateNew)) stream.CopyTo(output);
                        if (replace) File.Replace(staging, path, null);
                        else File.Move(staging, path);
                        using (var stream = File.OpenRead(path)) if (Digest(stream) != previous) throw new InvalidDataException();
                    }
                }
            }
        }
    }
}
