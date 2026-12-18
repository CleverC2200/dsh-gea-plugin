using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using GeaUpdate;

public static class FrameworkRollback {
    static void CompareOriginalWriter(string source, string archive) {
        string stage = "stream";
        try {
            using (var output = new FileStream(archive, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            using (var sha = SHA256.Create())
            using (var writer = new CryptoStream(output, sha, CryptoStreamMode.Write)) {
                stage = "create";
                using (var zip = new ZipArchive(writer, ZipArchiveMode.Create, true)) {
                    stage = "entry";
                    using (var input = File.OpenRead(source))
                    using (var entry = zip.CreateEntry("sample", CompressionLevel.NoCompression).Open()) input.CopyTo(entry);
                    stage = "finalize";
                }
                stage = "flush";
                writer.FlushFinalBlock();
                output.Flush(true);
            }
            Console.WriteLine("control completed");
        } catch (Exception ex) {
            if (ex.TargetSite != null && ex.TargetSite.Name == "get_Position") stage = "position";
            Console.WriteLine("control " + stage + " " + ex.GetType().Name + " " + ex.HResult);
        }
    }

    public static int Main() {
        string stage = "setup";
        try {
            string root = Path.GetFullPath("fixture");
            string main = Path.Combine(root, "GEA Desktop.exe");
            string tail = Path.Combine(new string('a', 90), new string('b', 90), new string('c', 90), "app.asar");
            string nested = Path.Combine("resources", tail);
            string prior = Path.Combine("restore", tail);
            string prefix = Path.DirectorySeparatorChar == '\\' ? @"\\?\" : "";
            string payload = prefix + Path.Combine(root, nested);
            string missing = prefix + Path.Combine(root, prior);
            string archive = Path.Combine(root, "prior.zip");
            string content = new string('x', 512 * 1024);
            File.WriteAllText(main, content);
            if (Path.DirectorySeparatorChar == '\\') {
                stage = "compiler-trust";
                using (var unsigned = File.OpenRead(main))
                    if (WindowsCompiler.MicrosoftSigned(unsigned)) throw new InvalidDataException();
                if (!WindowsCompiler.Ready(Console.WriteLine)) throw new InvalidDataException();
            }
            CompareOriginalWriter(main, Path.Combine(root, "control.zip"));
            stage = "long-read";
            if (File.ReadAllText(payload) != "sample" || File.ReadAllText(missing) != "prior") throw new InvalidDataException();
            stage = "long-attributes";
            if ((File.GetAttributes(payload) & FileAttributes.ReadOnly) == 0) throw new InvalidDataException();
            string owned = Path.Combine(root, "runtime.dll");
            File.WriteAllText(owned, "old payload");
            string candidate;
            using (var sha = SHA256.Create())
                candidate = BitConverter.ToString(sha.ComputeHash(System.Text.Encoding.UTF8.GetBytes("incoming"))).Replace("-", "").ToLowerInvariant();
            var files = new Dictionary<string, string> { { "GEA Desktop.exe", "" }, { nested, "" }, { prior, "" }, { "runtime.dll", candidate } };
            string digest = RollbackFiles.Save(root, archive, files, long.MaxValue, step => stage = step);
            stage = "deny-other-library";
            var errors = new List<string>();
            File.Delete(owned);
            bool denied = false;
            try {
                RollbackFiles.Restore(root, archive, digest, files, new Dictionary<string, string>(), errors.Add,
                    step => { if (step == "publish") throw new UnauthorizedAccessException(); });
            } catch (UnauthorizedAccessException) { denied = true; }
            if (!denied || errors.Count != 1 || !errors[0].StartsWith("legacy-restore-error publish other access-denied ") ||
                File.Exists(owned) || File.ReadAllText(main) != content) throw new InvalidDataException();
            RollbackFiles.Restore(root, archive, digest, files);
            if (File.ReadAllText(owned) != "old payload") throw new InvalidDataException();
            stage = "interrupt";
            File.Move(main, Path.Combine(root, "prior.exe"));
            stage = "move-tree";
            Directory.Move(Path.Combine(root, "restore"), Path.Combine(root, "interrupted"));
            if (Path.DirectorySeparatorChar == '\\') File.WriteAllText(owned, "incoming");
            stage = "restore";
            RollbackFiles.Restore(root, archive, digest, files);
            stage = "check";
            if (File.ReadAllText(owned) != "old payload" || File.ReadAllText(main) != content || File.ReadAllText(payload) != "sample" ||
                (File.GetAttributes(payload) & FileAttributes.ReadOnly) == 0) throw new InvalidDataException();
            stage = "restored-tree";
            if (File.ReadAllText(missing) != "prior") throw new InvalidDataException();
            Console.WriteLine("framework rollback verified");
            return 0;
        } catch (Exception ex) {
            Console.WriteLine("framework " + stage + " " + ex.GetType().Name + " " + ex.HResult);
            return 1;
        }
    }
}
