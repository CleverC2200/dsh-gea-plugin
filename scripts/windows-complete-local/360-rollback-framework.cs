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
            string root = Directory.CreateDirectory(Path.GetRandomFileName()).FullName;
            string main = Path.Combine(root, "GEA Desktop.exe");
            string nested = Path.Combine("resources", new string('a', 90), new string('b', 90), new string('c', 90), "app.asar");
            string payload = Path.Combine(root, nested);
            string archive = Path.Combine(root, "prior.zip");
            string content = new string('x', 512 * 1024);
            File.WriteAllText(main, content);
            CompareOriginalWriter(main, Path.Combine(root, "control.zip"));
            stage = "long-path";
            Directory.CreateDirectory(Path.GetDirectoryName(payload));
            File.WriteAllText(payload, "sample");
            File.SetAttributes(payload, FileAttributes.ReadOnly);
            var files = new Dictionary<string, string> { { "GEA Desktop.exe", "" }, { nested, "" } };
            string digest = RollbackFiles.Save(root, archive, files, long.MaxValue, step => stage = step);
            stage = "interrupt";
            File.Move(main, Path.Combine(root, "prior.exe"));
            stage = "restore";
            RollbackFiles.Restore(root, archive, digest, files);
            stage = "check";
            if (File.ReadAllText(main) != content || File.ReadAllText(payload) != "sample" ||
                (File.GetAttributes(payload) & FileAttributes.ReadOnly) == 0) throw new InvalidDataException();
            File.SetAttributes(payload, FileAttributes.Normal);
            Console.WriteLine("framework rollback verified");
            return 0;
        } catch (Exception ex) {
            Console.WriteLine("framework " + stage + " " + ex.GetType().Name + " " + ex.HResult);
            return 1;
        }
    }
}
