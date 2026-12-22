using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;
using System.Text;

namespace GeaUpdate {
    public static class WindowsCompiler {
        [StructLayout(LayoutKind.Sequential)]
        struct TrustData {
            public uint Size;
            public IntPtr Policy, Sip;
            public uint Ui, Revocation, Choice;
            public IntPtr Subject;
            public uint Action;
            public IntPtr State, Url;
            public uint Flags, Context;
            public IntPtr Settings;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct FileSubject {
            public uint Size;
            public string Path;
            public IntPtr File, KnownSubject;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct CatalogSubject {
            public uint Size, Version;
            public string Catalog, Tag, Path;
            public IntPtr File, Hash;
            public uint Length;
            public IntPtr Context, Admin;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct CatalogInfo {
            public uint Size;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Path;
        }

        [DllImport("wintrust.dll", ExactSpelling = true)]
        static extern int WinVerifyTrust(IntPtr window, ref Guid policy, ref TrustData data);

        [DllImport("wintrust.dll")]
        static extern IntPtr WTHelperProvDataFromStateData(IntPtr state);

        [DllImport("wintrust.dll")]
        static extern IntPtr WTHelperGetProvSignerFromChain(IntPtr data, uint signer, bool counter, uint index);

        [DllImport("wintrust.dll")]
        static extern IntPtr WTHelperGetProvCertFromChain(IntPtr signer, uint index);

        [DllImport("wintrust.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        static extern bool CryptCATAdminAcquireContext2(out IntPtr admin, IntPtr subsystem, string algorithm, IntPtr policy, uint flags);

        [DllImport("wintrust.dll")]
        static extern bool CryptCATAdminCalcHashFromFileHandle2(IntPtr admin, IntPtr file, ref uint length, [Out] byte[] hash, uint flags);

        [DllImport("wintrust.dll")]
        static extern IntPtr CryptCATAdminEnumCatalogFromHash(IntPtr admin, byte[] hash, uint length, uint flags, IntPtr previous);

        [DllImport("wintrust.dll")]
        static extern bool CryptCATCatalogInfoFromContext(IntPtr catalog, ref CatalogInfo info, uint flags);

        [DllImport("wintrust.dll")]
        static extern bool CryptCATAdminReleaseCatalogContext(IntPtr admin, IntPtr catalog, uint flags);

        [DllImport("wintrust.dll")]
        static extern bool CryptCATAdminReleaseContext(IntPtr admin, uint flags);

        static bool Trusted<T>(T subject, uint choice, string expectedSigner = null) where T : struct {
            Guid policy = new Guid("00AAC56B-CD44-11D0-8CC2-00C04FC295EE");
            var window = new IntPtr(-1);
            var data = new TrustData {
                Size = (uint)Marshal.SizeOf(typeof(TrustData)), Ui = 2, Choice = choice,
                Action = 1, Subject = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(T)))
            };
            try {
                Marshal.StructureToPtr(subject, data.Subject, false);
                if (WinVerifyTrust(window, ref policy, ref data) != 0 || data.State == IntPtr.Zero) return false;
                IntPtr provider = WTHelperProvDataFromStateData(data.State);
                if (provider == IntPtr.Zero) return false;
                IntPtr signer = WTHelperGetProvSignerFromChain(provider, 0, false, 0);
                if (signer == IntPtr.Zero) return false;
                IntPtr cert = WTHelperGetProvCertFromChain(signer, 0);
                if (cert == IntPtr.Zero || Marshal.ReadInt32(cert) < 2 * IntPtr.Size) return false;
                IntPtr context = Marshal.ReadIntPtr(cert, IntPtr.Size);
                if (context == IntPtr.Zero) return false;
                using (var leaf = new X509Certificate2(context)) {
                    if (expectedSigner != null) return String.Equals(leaf.Thumbprint, expectedSigner, StringComparison.OrdinalIgnoreCase);
                    string publisher = leaf.GetNameInfo(X509NameType.SimpleName, false);
                    return publisher == "Microsoft Windows" || publisher == "Microsoft Corporation";
                }
            } finally {
                if (data.State != IntPtr.Zero) {
                    data.Action = 2;
                    WinVerifyTrust(window, ref policy, ref data);
                }
                Marshal.DestroyStructure(data.Subject, typeof(T));
                Marshal.FreeHGlobal(data.Subject);
            }
        }

        static bool CatalogSigned(string path, IntPtr file) {
            IntPtr admin;
            if (!CryptCATAdminAcquireContext2(out admin, IntPtr.Zero, "SHA256", IntPtr.Zero, 0)) return false;
            try {
                byte[] hash = new byte[32];
                uint length = (uint)hash.Length;
                if (!CryptCATAdminCalcHashFromFileHandle2(admin, file, ref length, hash, 0) || length != hash.Length) return false;
                IntPtr catalog = CryptCATAdminEnumCatalogFromHash(admin, hash, length, 0, IntPtr.Zero);
                if (catalog == IntPtr.Zero) return false;
                try {
                    var info = new CatalogInfo { Size = (uint)Marshal.SizeOf(typeof(CatalogInfo)) };
                    if (!CryptCATCatalogInfoFromContext(catalog, ref info, 0)) return false;
                    var subject = new CatalogSubject {
                        Size = (uint)Marshal.SizeOf(typeof(CatalogSubject)), Admin = admin, File = file,
                        Catalog = info.Path, Path = path, Tag = BitConverter.ToString(hash).Replace("-", "")
                    };
                    return Trusted(subject, 2);
                } finally { CryptCATAdminReleaseCatalogContext(admin, catalog, 0); }
            } finally { CryptCATAdminReleaseContext(admin, 0); }
        }

        public static bool SameSigner(FileStream file, string thumbprint) {
            return !String.IsNullOrEmpty(thumbprint) && Trusted(new FileSubject {
                Size = (uint)Marshal.SizeOf(typeof(FileSubject)), Path = file.Name, File = file.SafeFileHandle.DangerousGetHandle()
            }, 1, thumbprint);
        }

        public static bool MicrosoftSigned(FileStream stream) {
            IntPtr handle = stream.SafeFileHandle.DangerousGetHandle();
            if (CatalogSigned(stream.Name, handle)) return true;
            stream.Position = 0;
            return Trusted(new FileSubject {
                Size = (uint)Marshal.SizeOf(typeof(FileSubject)), Path = stream.Name, File = handle
            }, 1);
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr LoadLibraryEx(string path, IntPtr file, uint flags);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        static extern int GetModuleFileName(IntPtr module, StringBuilder name, int size);

        [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Ansi)]
        static extern IntPtr GetProcAddress(IntPtr module, string export);

        [DllImport("kernel32.dll")]
        static extern bool FreeLibrary(IntPtr module);

        public static bool Ready(Action<string> record) {
            const uint searchSystem32 = 0x800;
            string file = Path.Combine(Environment.SystemDirectory, "d3dcompiler_47.dll");
            if (!Environment.Is64BitProcess || !File.Exists(file)) return false;
            for (string part = file; part != null; part = Path.GetDirectoryName(part))
                if ((File.GetAttributes(part) & FileAttributes.ReparsePoint) != 0) return false;
            using (var pinned = File.OpenRead(file)) {
                if (!MicrosoftSigned(pinned)) {
                    record("system-compiler-untrusted");
                    return false;
                }
                IntPtr module = LoadLibraryEx(file, IntPtr.Zero, searchSystem32);
                if (module == IntPtr.Zero) {
                    record("system-compiler-load-error " + Marshal.GetLastWin32Error());
                    return false;
                }
                try {
                    var actual = new StringBuilder(32768);
                    return GetModuleFileName(module, actual, actual.Capacity) > 0 &&
                        String.Equals(actual.ToString(), file, StringComparison.OrdinalIgnoreCase) &&
                        GetProcAddress(module, "D3DCompile") != IntPtr.Zero &&
                        GetProcAddress(module, "D3DDisassemble") != IntPtr.Zero;
                } finally { FreeLibrary(module); }
            }
        }
    }
}
