using System;
using System.Collections.Generic;
using System.IO;
using System.ComponentModel;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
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
            return Save(root, archive, files, available, stage, new Dictionary<string, string>());
        }

        static string InvalidCore(IDictionary<string, string> expected, IDictionary<string, string> saved) {
            foreach (var pair in expected) {
                string hash;
                if (!saved.TryGetValue(pair.Key, out hash) || (pair.Value != null && hash != pair.Value)) return pair.Key;
            }
            return null;
        }

        internal static string Original(string root, string relative) {
            return Current(Resolve(root, relative, false));
        }

        public static void CheckReusable(string root, string relative, string expected, bool required = false) {
            string current = Original(root, relative);
            if ((required || current != null) && current != expected) throw new InvalidDataException();
        }

        public static bool Matches(string root, IDictionary<string, string> manifest) {
            if (manifest.Count == 0) return false;
            foreach (var pair in manifest)
                if (String.IsNullOrEmpty(pair.Value) || Original(root, pair.Key) != pair.Value) return false;
            return true;
        }

        static string Current(string path) {
            if (!Exists(path, false)) return null;
            using (var stream = File.OpenRead(path)) return Digest(stream);
        }

        static void VerifyFile(string root, string relative, string expected) {
            if (Original(root, relative) != expected) throw new InvalidDataException();
        }

        public static string Save(string root, string archive, IDictionary<string, string> files, long available,
            Action<string> stage, IDictionary<string, string> core) {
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
            if (InvalidCore(core, saved) != null) throw new InvalidDataException();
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
                string digest = Digest(check);
                foreach (var pair in core) VerifyFile(root, pair.Key, pair.Value);
                return digest;
            }
        }

        public static bool RequiresRestore(string active, string required) {
            if (String.IsNullOrEmpty(required)) return false;
            if (required != active) throw new InvalidDataException();
            return true;
        }

        public static void VerifyPriorCommit(string[] marker, string root, string location, string version, string archive) {
            VerifyPriorCommit(RollbackMarker.Parse(String.Join("|", marker)), root, location, version, archive);
        }

        public static void VerifyPriorCommit(RollbackMarker marker, string root, string location, string version, string archive) {
            if (marker.IncomingFiles == null || String.IsNullOrEmpty(version) || version != marker.Version ||
                !String.Equals(root, marker.Directory, StringComparison.OrdinalIgnoreCase) ||
                !String.Equals(root, location, StringComparison.OrdinalIgnoreCase) || !Exists(archive, false))
                throw new InvalidDataException();
            using (var stream = File.OpenRead(archive)) if (Digest(stream) != marker.SnapshotDigest) throw new InvalidDataException();
            if (!Matches(root, marker.IncomingFiles)) throw new InvalidDataException();
        }

        sealed class ConflictException : IOException { }

        static string Target(string name) {
            if (name == null) return "none";
            if (String.Equals(name, "GEA Desktop.exe", StringComparison.OrdinalIgnoreCase)) return "main-exe";
            if (String.Equals(name, Path.Combine("resources", "app.asar"), StringComparison.OrdinalIgnoreCase)) return "app-asar";
            if (String.Equals(name, "Uninstall GEA Desktop.exe", StringComparison.OrdinalIgnoreCase)) return "uninstaller";
            return "other";
        }

        internal static string Diagnostic(string stage, string name, Exception ex) {
            string kind = ex is ConflictException ? "conflict" :
                ex is InvalidDataException ? "invalid-data" :
                ex is UnauthorizedAccessException || (ex is Win32Exception && ((Win32Exception)ex).NativeErrorCode == 5) ? "access-denied" :
                ex is FileNotFoundException || ex is DirectoryNotFoundException ? "missing" :
                ex is IOException || ex is Win32Exception ? "io" : "other";
            int code = ex is Win32Exception ? ((Win32Exception)ex).NativeErrorCode : ex.HResult;
            return "legacy-restore-error " + stage + " " + Target(name) + " " + kind + " " +
                (ex is Win32Exception ? "win32 " : "hresult ") + code.ToString(System.Globalization.CultureInfo.InvariantCulture);
        }

        [StructLayout(LayoutKind.Sequential)]
        struct FileInformation {
            public FileAttributes Attributes;
            public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
            public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInformation info);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint length, uint flags);

        static void CheckExclusiveTarget(FileStream output, string path) {
            FileInformation info;
            if (!GetFileInformationByHandle(output.SafeFileHandle, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if (info.Links != 1 || (info.Attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.ReadOnly)) != 0)
                throw new ConflictException();
            var resolved = new StringBuilder(32768);
            uint length = GetFinalPathNameByHandle(output.SafeFileHandle, resolved, (uint)resolved.Capacity, 0);
            if (length == 0) throw new Win32Exception(Marshal.GetLastWin32Error());
            string expected = path.StartsWith(@"\\?\", StringComparison.Ordinal) ? path : @"\\?\" + path;
            if (length >= resolved.Capacity || !String.Equals(resolved.ToString(), expected, StringComparison.OrdinalIgnoreCase))
                throw new ConflictException();
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, FileMode mode, uint flags, IntPtr template);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetFileInformationByHandle(SafeFileHandle handle, int kind, byte[] data, uint length);

        static FileStream Exclusive(string path, FileMode mode) {
            const uint genericReadWriteDelete = 0xc0010000;
            const uint openReparsePoint = 0x00200000;
            var handle = CreateFile(path, genericReadWriteDelete, 0, IntPtr.Zero, mode, openReparsePoint, IntPtr.Zero);
            if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
            try { return new FileStream(handle, FileAccess.ReadWrite); }
            catch { handle.Dispose(); throw; }
        }

        static void DeleteOnClose(FileStream stream) {
            const int disposition = 4;
            if (!SetFileInformationByHandle(stream.SafeFileHandle, disposition, new byte[] { 1 }, 1))
                throw new Win32Exception(Marshal.GetLastWin32Error());
        }

        static void Publish(FileStream staged, string path) {
            const int rename = 3;
            int lengthOffset = IntPtr.Size * 2;
            byte[] name = Encoding.Unicode.GetBytes(path);
            var data = new byte[lengthOffset + sizeof(int) + name.Length + sizeof(char)];
            BitConverter.GetBytes(name.Length).CopyTo(data, lengthOffset);
            name.CopyTo(data, lengthOffset + sizeof(int));
            if (!SetFileInformationByHandle(staged.SafeFileHandle, rename, data, (uint)data.Length))
                throw new Win32Exception(Marshal.GetLastWin32Error());
        }

        static void RestoreFile(string root, string relative, ZipArchiveEntry entry, string incoming, string previous,
            ref string stage, Action<string> checkpoint) {
            bool windows = Path.DirectorySeparatorChar == '\\';
            if (!windows && incoming != null) throw new ConflictException();
            stage = "write";
            string name = Guid.NewGuid().ToString("N") + ".tmp";
            string temporary = relative.Substring(0, relative.LastIndexOf(Path.DirectorySeparatorChar) + 1) + name;
            string staging = Resolve(root, temporary, true);
            using (var output = windows ? Exclusive(staging, FileMode.CreateNew) : new FileStream(staging, FileMode.CreateNew)) {
                try {
                    if (windows) CheckExclusiveTarget(output, staging);
                    using (var stream = entry.Open()) stream.CopyTo(output);
                    output.Flush(true);
                    output.Position = 0;
                    if (Digest(output) != previous) throw new InvalidDataException();
                    checkpoint("staged");
                    stage = "publish";
                    if (incoming != null) {
                        string path = Resolve(root, relative, false);
                        using (var candidate = Exclusive(path, FileMode.Open)) {
                            CheckExclusiveTarget(candidate, path);
                            if (Digest(candidate) != incoming) throw new ConflictException();
                            CheckExclusiveTarget(candidate, path);
                            DeleteOnClose(candidate);
                        }
                    }
                    checkpoint("publish");
                    string target = Resolve(root, relative, false);
                    if (windows) {
                        CheckExclusiveTarget(output, staging);
                        Publish(output, target);
                    } else {
                        File.Move(staging, target);
                    }
                } catch {
                    if (windows) {
                        try { DeleteOnClose(output); } catch (Win32Exception) { }
                    }
                    throw;
                }
            }
        }

        public static void Restore(string root, string archive, string digest, IDictionary<string, string> files) {
            Restore(root, archive, digest, files, new Dictionary<string, string>(), delegate { });
        }

        public static void Restore(string root, string archive, string digest, IDictionary<string, string> files,
            IDictionary<string, string> core, Action<string> record) {
            Restore(root, archive, digest, files, core, record, delegate { });
        }

        public static void Restore(string root, string archive, string digest, IDictionary<string, string> files,
            IDictionary<string, string> core, Action<string> record, Action<string> checkpoint) {
            string stage = "archive";
            string item = null;
            Exception failure = null;
            try {
                if (!Exists(archive, false)) throw new FileNotFoundException();
                using (var input = File.OpenRead(archive)) {
                    if (Digest(input) != digest) throw new InvalidDataException();
                    input.Position = 0;
                    using (var zip = new ZipArchive(input, ZipArchiveMode.Read)) {
                        var originals = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                        var entries = new Dictionary<string, ZipArchiveEntry>(StringComparer.OrdinalIgnoreCase);
                        foreach (var entry in zip.Entries) {
                            item = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                            if (!files.ContainsKey(item) || entries.ContainsKey(item)) throw new InvalidDataException();
                            entries.Add(item, entry);
                            using (var stream = entry.Open()) originals.Add(item, Digest(stream));
                        }
                        item = InvalidCore(core, originals);
                        if (item != null) throw new InvalidDataException();
                        var blocked = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                        foreach (string relative in entries.Keys.OrderBy(name => Target(name) == "other")) {
                            item = relative;
                            stage = "inspect";
                            try {
                                string path = Resolve(root, relative, false);
                                string current = Current(path);
                                if (current == originals[relative]) continue;
                                if (current != null && current != files[relative]) throw new ConflictException();
                                RestoreFile(root, relative, entries[relative], current, originals[relative], ref stage, checkpoint);
                            } catch (Exception ex) {
                                if (!(ex is IOException || ex is UnauthorizedAccessException || ex is InvalidDataException || ex is Win32Exception)) throw;
                                blocked.Add(item);
                                record(Diagnostic(stage, item, ex));
                                if (failure == null) failure = ex;
                            }
                        }
                        stage = "verify";
                        foreach (var pair in originals) {
                            item = pair.Key;
                            if (blocked.Contains(item)) continue;
                            VerifyFile(root, item, pair.Value);
                        }
                    }
                }
            } catch (Exception ex) {
                record(Diagnostic(stage, item, ex));
                throw;
            }
            if (failure != null) throw failure;
        }
    }
}

namespace GeaUpdate {
    public sealed class RollbackMarker {
        public string Version, Directory, PreviousVersion, LegacyVersion, SnapshotDigest, ExecutableDigest, ArchiveDigest;
        public Guid SnapshotId;
        public string ManifestDigest;
        public Dictionary<string, string> IncomingFiles, PreviousFiles;

        static bool Digest(string value) {
            return value != null && value.Length == 64 && value.All(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'));
        }

        public static void ValidatePath(string name) {
            if (String.IsNullOrEmpty(name) || name.IndexOfAny(new [] { '/', ':', '|', '\r', '\n', '<', '>', '"', '*', '?', '\0' }) >= 0)
                throw new InvalidDataException();
            foreach (string part in name.Split('\\')) {
                string stem = part.Split('.')[0].ToUpperInvariant();
                if (part.Length == 0 || part.EndsWith(".") || part.EndsWith(" ") || stem == "CON" || stem == "PRN" ||
                    stem == "AUX" || stem == "NUL" || (stem.Length == 4 && (stem.StartsWith("COM") || stem.StartsWith("LPT")) &&
                    stem[3] >= '1' && stem[3] <= '9')) throw new InvalidDataException();
            }
        }

        static string Pack(IDictionary<string, string> files) {
            if (files == null) throw new InvalidDataException();
            var lines = new List<string>();
            foreach (var pair in files) {
                string name = pair.Key.Replace(Path.DirectorySeparatorChar, '\\');
                ValidatePath(name);
                if (!Digest(pair.Value)) throw new InvalidDataException();
                lines.Add(pair.Value + "|" + name);
            }
            return Convert.ToBase64String(Encoding.UTF8.GetBytes(String.Join("\n", lines)));
        }

        static Dictionary<string, string> Unpack(string value, bool required = true) {
            var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (value.Length == 0 && !required) return result;
            foreach (string line in Encoding.UTF8.GetString(Convert.FromBase64String(value)).Split('\n')) {
                int split = line.IndexOf('|');
                if (split != 64 || !Digest(line.Substring(0, split))) throw new InvalidDataException();
                string name = line.Substring(split + 1);
                ValidatePath(name);
                result.Add(name.Replace('\\', Path.DirectorySeparatorChar), line.Substring(0, split));
            }
            if (required && (!result.ContainsKey("GEA Desktop.exe") || !result.ContainsKey(Path.Combine("resources", "app.asar"))))
                throw new InvalidDataException();
            return result;
        }

        public static RollbackMarker Create(string version, string directory, string previousVersion, string legacyVersion,
            Guid id, string digest, IDictionary<string, string> incoming, IDictionary<string, string> previous) {
            return new RollbackMarker { Version = version, Directory = directory, PreviousVersion = previousVersion,
                LegacyVersion = legacyVersion, SnapshotId = id, SnapshotDigest = digest,
                ExecutableDigest = incoming["GEA Desktop.exe"], ArchiveDigest = incoming[Path.Combine("resources", "app.asar")],
                IncomingFiles = Unpack(Pack(incoming)), PreviousFiles = Unpack(Pack(previous), false) };
        }

        static string Hash(byte[] bytes) {
            using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
        }

        public void SaveManifest(string path) {
            byte[] bytes = Encoding.UTF8.GetBytes(Pack(IncomingFiles) + "\n" + Pack(PreviousFiles));
            using (var stream = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                stream.Write(bytes, 0, bytes.Length); stream.Flush(true);
            }
            ManifestDigest = Hash(bytes);
            LoadManifest(path);
        }

        public void LoadManifest(string path) {
            if (ManifestDigest == null) return;
            var info = new FileInfo(path);
            if (info.Length > 33554432 || (info.Attributes & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException();
            byte[] bytes = File.ReadAllBytes(path);
            if (Hash(bytes) != ManifestDigest) throw new InvalidDataException();
            string[] parts = Encoding.UTF8.GetString(bytes).Split('\n');
            if (parts.Length != 2) throw new InvalidDataException();
            IncomingFiles = Unpack(parts[0]); PreviousFiles = Unpack(parts[1], false);
            if (IncomingFiles["GEA Desktop.exe"] != ExecutableDigest ||
                IncomingFiles[Path.Combine("resources", "app.asar")] != ArchiveDigest) throw new InvalidDataException();
        }

        public Dictionary<string, string> VerifiedPreviousFiles(string archive) {
            if (ManifestDigest == null) throw new InvalidDataException();
            LoadManifest(archive + ".manifest");
            if (PreviousFiles == null || !PreviousFiles.ContainsKey("GEA Desktop.exe") ||
                !PreviousFiles.ContainsKey(Path.Combine("resources", "app.asar")) ||
                (new FileInfo(archive).Attributes & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException();
            using (var stream = File.OpenRead(archive))
            using (var sha = SHA256.Create()) {
                string actual = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
                if (actual != SnapshotDigest) throw new InvalidDataException();
            }
            return new Dictionary<string, string>(PreviousFiles, StringComparer.OrdinalIgnoreCase);
        }

        public static RollbackMarker Parse(string value) {
            string[] parts = value.Split('|');
            if ((parts.Length != 6 && parts.Length != 8 && parts.Length != 10) || String.IsNullOrEmpty(parts[0]) ||
                String.IsNullOrEmpty(parts[1]) || !Digest(parts[5])) throw new InvalidDataException();
            var result = new RollbackMarker { Version = parts[0], Directory = parts[1], PreviousVersion = parts[2],
                LegacyVersion = parts[3], SnapshotId = Guid.ParseExact(parts[4], "N"), SnapshotDigest = parts[5] };
            if (parts.Length >= 8) {
                if (!Digest(parts[6]) || !Digest(parts[7])) throw new InvalidDataException();
                result.ExecutableDigest = parts[6]; result.ArchiveDigest = parts[7];
            }
            if (parts.Length == 10) {
                if (parts[8] != "M1" || !Digest(parts[9])) throw new InvalidDataException();
                result.ManifestDigest = parts[9];
            }
            return result;
        }

        public string Encode() {
            string value = String.Join("|", Version, Directory, PreviousVersion, LegacyVersion,
                SnapshotId.ToString("N"), SnapshotDigest) + (ExecutableDigest == null ? "" : "|" + ExecutableDigest + "|" + ArchiveDigest);
            if (ManifestDigest != null) value += "|M1|" + ManifestDigest;
            else if (IncomingFiles != null) throw new InvalidDataException();
            return value;
        }

        public Dictionary<string, string> RestoreScope() {
            if (IncomingFiles == null || PreviousFiles == null) throw new InvalidDataException();
            var files = new Dictionary<string, string>(IncomingFiles, StringComparer.OrdinalIgnoreCase);
            foreach (var pair in PreviousFiles) if (!files.ContainsKey(pair.Key)) files.Add(pair.Key, "");
            return files;
        }
    }
}
