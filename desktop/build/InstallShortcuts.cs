using System;
using System.IO;
using System.Threading;

namespace GeaUpdate {
    public static class InstallShortcuts {
        public static bool Ensure(string source, string desktop, string menu, Action<string> record) {
            bool desktopReady = Save(source, desktop, "desktop", record);
            bool menuReady = Save(source, menu, "menu", record);
            if (!desktopReady || !menuReady) record("shortcut-failed rerun-same-installer");
            return desktopReady && menuReady;
        }

        static bool Save(string source, string folder, string name, Action<string> record) {
            var reason = Publish(source, folder);
            if (reason == null) return true;
            for (int attempt = 1; attempt <= 2; attempt++) {
                record("shortcut " + name + " retry " + reason);
                Thread.Sleep(500 * attempt);
                reason = Publish(source, folder);
                if (reason == null) {
                    record("shortcut " + name + " recovered");
                    return true;
                }
            }
            record("shortcut " + name + " failed " + reason);
            return false;
        }

        static string Publish(string source, string folder) {
            if (String.IsNullOrEmpty(folder)) return "folder-unavailable";
            try {
                string path = Path.Combine(folder, "Synear GEA.lnk");
                try {
                    var attributes = File.GetAttributes(path);
                    if ((attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0) return "occupied";
                    return new FileInfo(path).Length == 0 ? "empty-link" : null;
                } catch (FileNotFoundException) { }
                if (new FileInfo(source).Length == 0) return "empty-link";
                string staging = Path.Combine(folder, "Synear GEA-" + Guid.NewGuid().ToString("N") + ".lnk");
                File.Copy(source, staging, false);
                try { File.Move(staging, path); }
                catch { File.Delete(staging); throw; }
                return new FileInfo(path).Length == 0 ? "empty-link" : null;
            } catch (UnauthorizedAccessException) { return "access-denied"; }
            catch (DirectoryNotFoundException) { return "folder-unavailable"; }
            catch (IOException) { return "write-error"; }
        }
    }
}
