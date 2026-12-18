using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices.ComTypes;
using System.Runtime.InteropServices;

namespace GeaUpdate {
    static class UserInstall {
        internal static readonly string Destination = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GEA-Desktop");

        internal static bool Available(string original) {
            return !String.Equals(original, Destination, StringComparison.OrdinalIgnoreCase) &&
                !Destination.StartsWith(original + "\\", StringComparison.OrdinalIgnoreCase) &&
                !File.Exists(Destination) && !Directory.Exists(Destination);
        }

        [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
        class ShellLink {}

        [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IShortcut {
            void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int size, IntPtr data, int flags);
            void GetIDList(out IntPtr id);
            void SetIDList(IntPtr id);
            void GetDescription(IntPtr text, int size);
            void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string text);
            void GetWorkingDirectory(IntPtr text, int size);
            void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string path);
            void GetArguments(IntPtr text, int size);
            void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string text);
            void GetHotkey(out short key);
            void SetHotkey(short key);
            void GetShowCmd(out int command);
            void SetShowCmd(int command);
            void GetIconLocation(IntPtr path, int size, out int index);
            void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string path, int index);
            void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path, int reserved);
            void Resolve(IntPtr window, int flags);
            void SetPath([MarshalAs(UnmanagedType.LPWStr)] string path);
        }

        static string Target(string path) {
            var link = (IShortcut)new ShellLink();
            ((IPersistFile)link).Load(path, 0);
            var text = new StringBuilder(1024);
            link.GetPath(text, text.Capacity, IntPtr.Zero, 0);
            return text.ToString();
        }

        static bool Link(string folder, string original) {
            string path = Path.Combine(folder, "Synear GEA.lnk");
            string exe = Path.Combine(Destination, "GEA Desktop.exe");
            if (File.Exists(path)) {
                if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) return false;
                string target = Target(path);
                if (String.Equals(target, exe, StringComparison.OrdinalIgnoreCase)) return true;
                if (!String.Equals(target, Path.Combine(original, "GEA Desktop.exe"), StringComparison.OrdinalIgnoreCase)) return false;
            }
            var link = (IShortcut)new ShellLink();
            link.SetPath(exe);
            link.SetWorkingDirectory(Destination);
            link.SetIconLocation(exe, 0);
            ((IPersistFile)link).Save(path, true);
            return String.Equals(Target(path), exe, StringComparison.OrdinalIgnoreCase);
        }

        internal static bool Connect(string original) {
            bool desktop = Link(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), original);
            bool programs = Link(Environment.GetFolderPath(Environment.SpecialFolder.Programs), original);
            return desktop && programs;
        }
    }
}
