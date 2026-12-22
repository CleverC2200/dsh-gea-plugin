using System;
using System.IO;
using System.Security.Principal;

namespace GeaUpdate {
    public static class UserInstall {
        public static readonly string Destination = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GEA-Desktop");

        public static bool Required(string original) {
            using (var identity = WindowsIdentity.GetCurrent()) {
                if (new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator)) return false;
            }
            foreach (string name in new[] { "GEA Desktop.exe", @"resources\app.asar", "Uninstall GEA Desktop.exe" }) {
                string file = Path.Combine(original, name);
                if (!File.Exists(file)) continue;
                try { using (var probe = new FileStream(file, FileMode.Open, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete)) { } }
                catch (UnauthorizedAccessException) { return true; }
            }
            return false;
        }

        public static bool Available(string original) {
            string source = Path.GetFullPath(original).TrimEnd('\\');
            return !String.Equals(source, Destination, StringComparison.OrdinalIgnoreCase) &&
                !Destination.StartsWith(source + "\\", StringComparison.OrdinalIgnoreCase) &&
                !File.Exists(Destination) && !Directory.Exists(Destination);
        }
    }
}
