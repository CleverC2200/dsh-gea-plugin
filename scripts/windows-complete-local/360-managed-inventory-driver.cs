using System;
using System.IO;
using System.Text;
using System.Security.Cryptography;
using System.Runtime.InteropServices;
using GeaUpdate;

public static class ManagedInventoryDriver {
    [DllImport("msi.dll", CharSet = CharSet.Unicode)]
    static extern uint MsiEnumRelatedProducts(string upgrade, uint reserved, uint index, StringBuilder product);
    [DllImport("msi.dll", CharSet = CharSet.Unicode)]
    static extern uint MsiGetProductInfo(string product, string property, StringBuilder value, ref uint size);
    [DllImport("msi.dll", CharSet = CharSet.Unicode)]
    static extern uint MsiOpenDatabase(string path, IntPtr persist, out uint database);
    [DllImport("msi.dll", CharSet = CharSet.Unicode)]
    static extern uint MsiDatabaseOpenView(uint database, string query, out uint view);
    [DllImport("msi.dll")]
    static extern uint MsiViewExecute(uint view, uint record);
    [DllImport("msi.dll")]
    static extern uint MsiViewFetch(uint view, out uint record);
    [DllImport("msi.dll")]
    static extern uint MsiRecordReadStream(uint record, uint field, byte[] buffer, ref uint size);
    [DllImport("msi.dll")]
    static extern uint MsiCloseHandle(uint handle);

    static void Check(uint code) { if (code != 0) throw new InvalidDataException("native-cache-" + code); }

    static string Product() {
        var first = new StringBuilder(39);
        uint code = MsiEnumRelatedProducts("{7E98AC80-167F-59F5-BF5A-36E69C34FFED}", 0, 0, first);
        if (code == 259) return null;
        Check(code);
        var second = new StringBuilder(39);
        if (MsiEnumRelatedProducts("{7E98AC80-167F-59F5-BF5A-36E69C34FFED}", 0, 1, second) != 259)
            throw new InvalidDataException("fixture-product-not-exclusive");
        return first.ToString();
    }

    static void Cache(string product, int expectedBytes, string expectedDigest) {
        var path = new StringBuilder(32768);
        uint capacity = 32767;
        Check(MsiGetProductInfo(product, "LocalPackage", path, ref capacity));
        uint database;
        Check(MsiOpenDatabase(path.ToString(), IntPtr.Zero, out database));
        try {
            uint view;
            Check(MsiDatabaseOpenView(database, "SELECT `Data` FROM `Binary` WHERE `Name` = 'GeaManagedInventory'", out view));
            try {
                Check(MsiViewExecute(view, 0));
                uint row;
                Check(MsiViewFetch(view, out row));
                try {
                    using (var stream = new MemoryStream()) {
                        var buffer = new byte[4096];
                        while (true) {
                            uint length = (uint)buffer.Length;
                            Check(MsiRecordReadStream(row, 1, buffer, ref length));
                            if (length == 0) break;
                            stream.Write(buffer, 0, (int)length);
                            if (stream.Length > expectedBytes) throw new InvalidDataException("fixture-cache-stream-too-long");
                        }
                        stream.Position = 0;
                        using (var sha = SHA256.Create()) {
                            string digest = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
                            if (stream.Length != expectedBytes || digest != expectedDigest) throw new InvalidDataException("fixture-cache-stream-mismatch");
                        }
                    }
                    Console.WriteLine("native-cache-binary-verified bytes-" + expectedBytes + " sha256-" + expectedDigest);
                } finally { MsiCloseHandle(row); }
            } finally { MsiCloseHandle(view); }
        } finally { MsiCloseHandle(database); }
    }

    public static int Main(string[] args) {
        try {
            if (args.Length != 6) return 87;
            string product = Product();
            if (args[0] == "clean") {
                if (product != null) return 1605;
                Console.WriteLine("native-fixture-products-empty");
                return 0;
            }
            if (args[0] != "verify" || product == null) return 1605;
            int count = Int32.Parse(args[3]);
            int bytes = Int32.Parse(args[4]);
            if (count != 15000 || bytes < 1000000 || bytes > 33554432) return 87;
            Cache(product, bytes, args[5]);
            var files = ManagedInstallation.Files(args[1], args[2], false, Console.WriteLine);
            if (files.Count != count || !files.ContainsKey("old-managed-only.dll")) return 1603;
            Console.WriteLine("native-managed-inventory-verified files-" + files.Count);
            return 0;
        } catch (Exception ex) {
            Console.WriteLine("native-managed-inventory-rejected " + ex.GetType().Name);
            return 1603;
        }
    }
}
