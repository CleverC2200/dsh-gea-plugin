using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace GeaUpdate {
    public static class ManagedInstallation {
        const string UpgradeCode = "{7E98AC80-167F-59F5-BF5A-36E69C34FFED}";
        const string InstallerKey = @"Software\Synear GEA\Installer";

        [DllImport("msi.dll", CharSet = CharSet.Unicode)]
        static extern uint MsiEnumRelatedProducts(string upgrade, uint reserved, uint index, StringBuilder product);
        [DllImport("msi.dll", CharSet = CharSet.Unicode)]
        static extern uint MsiGetProductInfo(string product, string property, StringBuilder value, ref uint length);
        [DllImport("msi.dll", CharSet = CharSet.Unicode)]
        static extern uint MsiOpenDatabase(string path, IntPtr persist, out uint database);
        [DllImport("msi.dll", CharSet = CharSet.Unicode)]
        static extern uint MsiDatabaseOpenView(uint database, string query, out uint view);
        [DllImport("msi.dll")]
        static extern uint MsiViewExecute(uint view, uint record);
        [DllImport("msi.dll")]
        static extern uint MsiViewFetch(uint view, out uint record);
        [DllImport("msi.dll", CharSet = CharSet.Unicode)]
        static extern uint MsiRecordGetString(uint record, uint field, StringBuilder value, ref uint length);
        [DllImport("msi.dll")]
        static extern uint MsiCloseHandle(uint handle);
        [DllImport("msi.dll")]
        static extern uint MsiRecordReadStream(uint record, uint field, byte[] buffer, ref uint size);
        [DllImport("msi.dll", CharSet = CharSet.Unicode)]
        static extern int MsiGetComponentPath(string product, string component, StringBuilder path, ref uint length);

        static void Check(uint code) { if (code != 0) throw new Win32Exception((int)code); }

        static List<string[]> Rows(uint database, string query, int columns) {
            uint view;
            Check(MsiDatabaseOpenView(database, query, out view));
            try {
                Check(MsiViewExecute(view, 0));
                var rows = new List<string[]>();
                while (true) {
                    uint record;
                    uint code = MsiViewFetch(view, out record);
                    if (code == 259) return rows;
                    if (rows.Count >= 100000) throw new InvalidDataException();
                    Check(code);
                    try {
                        var row = new string[columns];
                        for (uint field = 1; field <= columns; field++) {
                            uint length = 32767;
                            var value = new StringBuilder((int)length + 1);
                            Check(MsiRecordGetString(record, field, value, ref length));
                            row[field - 1] = value.ToString();
                        }
                        rows.Add(row);
                    } finally { MsiCloseHandle(record); }
                }
            } finally { MsiCloseHandle(view); }
        }

        [DllImport("msi.dll", CharSet = CharSet.Unicode)]
        static extern uint MsiGetProductInfoEx(string product, string sid, uint context, string property, StringBuilder value, ref uint length);

        static string PerUser(string product, string property) {
            uint length = 32767;
            var value = new StringBuilder((int)length + 1);
            Check(MsiGetProductInfoEx(product, null, 2, property, value, ref length));
            return value.ToString();
        }

        public static string Identity(bool required) {
            var product = new StringBuilder(39);
            uint result = MsiEnumRelatedProducts(UpgradeCode, 0, 0, product);
            if (!required && result == 259) return "";
            Check(result);
            if (!required || MsiEnumRelatedProducts(UpgradeCode, 0, 1, new StringBuilder(39)) != 259)
                throw new InvalidDataException();
            string id = product.ToString();
            string cached = PerUser(id, "LocalPackage");
            if (PerUser(id, "Transforms") != "" ||
                !String.Equals(Path.GetDirectoryName(cached), Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "Installer"), StringComparison.OrdinalIgnoreCase) ||
                (File.GetAttributes(cached) & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException();
            uint database;
            Check(MsiOpenDatabase(cached, IntPtr.Zero, out database));
            try {
                foreach (var entry in Rows(database, "SELECT `Action` FROM `InstallExecuteSequence`", 1))
                    if (entry[0] == "ScheduleReboot" || entry[0] == "ForceReboot") throw new InvalidDataException();
                foreach (var entry in Rows(database, "SELECT `Cabinet` FROM `Media`", 1))
                    if (!entry[0].StartsWith("#", StringComparison.Ordinal)) throw new InvalidDataException();
            } finally { MsiCloseHandle(database); }
            return Guid.Parse(id).ToString("B") + "|" + Guid.Parse(PerUser(id, "PackageCode")).ToString("B") + "|" + PerUser(id, "VersionString");
        }

        static byte[] Inventory(uint database) {
            uint view;
            Check(MsiDatabaseOpenView(database, "SELECT `Data` FROM `Binary` WHERE `Name` = 'GeaManagedInventory'", out view));
            try {
                Check(MsiViewExecute(view, 0));
                uint row;
                Check(MsiViewFetch(view, out row));
                try {
                    using (var stream = new MemoryStream()) {
                        byte[] buffer = new byte[8192];
                        while (true) {
                            uint size = (uint)buffer.Length;
                            Check(MsiRecordReadStream(row, 1, buffer, ref size));
                            if (size == 0) break;
                            if (stream.Length + size > 33554432) throw new InvalidDataException();
                            stream.Write(buffer, 0, (int)size);
                        }
                        return stream.ToArray();
                    }
                } finally { MsiCloseHandle(row); }
            } finally { MsiCloseHandle(view); }
        }

        static string LongName(string name) {
            string[] parts = name.Split('|');
            if (parts.Length > 2) throw new InvalidDataException();
            return parts[parts.Length - 1];
        }

        public static bool LocalCompilerCondition(string condition, string version) {
            if (String.IsNullOrEmpty(version) || version.IndexOf('"') >= 0) return false;
            return condition == "NOT ((GEA_FRESH = \"1\" AND NOT GEA_RESTORE_LOCAL = \"" + version + "\") OR GEA_COMPILER_SOURCE = \"system\")" ||
                condition == "NOT (GEA_FRESH = \"1\" OR GEA_COMPILER_SOURCE = \"system\")";
        }

        public static Dictionary<string, string> Files(string root, string version, bool systemCompiler, Action<string> record) {
            record("managed-scope-stage products");
            Dictionary<string, string> result = null;
            for (uint index = 0; index < 256; index++) {
                var product = new StringBuilder(39);
                uint code = MsiEnumRelatedProducts(UpgradeCode, 0, index, product);
                if (code == 259) break;
                Check(code);
                uint length = 32767;
                var package = new StringBuilder((int)length + 1);
                Check(MsiGetProductInfo(product.ToString(), "LocalPackage", package, ref length));
                string cached = Path.GetFullPath(package.ToString());
                string cacheRoot = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "Installer");
                if (!String.Equals(Path.GetDirectoryName(cached), cacheRoot, StringComparison.OrdinalIgnoreCase) ||
                    !String.Equals(Path.GetExtension(cached), ".msi", StringComparison.OrdinalIgnoreCase) ||
                    (File.GetAttributes(cached) & FileAttributes.ReparsePoint) != 0 ||
                    (File.GetAttributes(cacheRoot) & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException();
                record("managed-scope-stage package");
                uint database;
                Check(MsiOpenDatabase(cached, IntPtr.Zero, out database));
                try {
                    record("managed-scope-stage registration");
                    var properties = new Dictionary<string, string>(StringComparer.Ordinal);
                    foreach (var row in Rows(database, "SELECT `Property`, `Value` FROM `Property`", 2)) properties.Add(row[0], row[1]);
                    if (!String.Equals(properties["ProductCode"], product.ToString(), StringComparison.OrdinalIgnoreCase) ||
                        !String.Equals(properties["UpgradeCode"], UpgradeCode, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
                    bool registeredVersion = false;
                    bool declaredSystem = false;
                    foreach (var row in Rows(database, "SELECT `Root`, `Key`, `Name`, `Value` FROM `Registry`", 4)) {
                        if (row[0] != "1" || row[1] != InstallerKey) continue;
                        if (row[2] == "Version" && row[3] == version) registeredVersion = true;
                        if (row[2] == "CompilerSource" && row[3] == "system") declaredSystem = true;
                    }
                    if (!registeredVersion) continue;
                    if (result != null) throw new InvalidDataException();
                    record("managed-scope-stage tables");
                    var componentRows = Rows(database, "SELECT `Component`, `ComponentId`, `KeyPath`, `Condition`, `Directory_` FROM `Component`", 5);
                    var fileRows = Rows(database, "SELECT `File`, `Component_`, `FileName` FROM `File`", 3);
                    var keys = new Dictionary<string, string[]>();
                    var componentFileCounts = new Dictionary<string, int>();
                    foreach (var row in fileRows) {
                        keys.Add(row[0], row);
                        if (!componentFileCounts.ContainsKey(row[1])) componentFileCounts.Add(row[1], 0);
                        componentFileCounts[row[1]]++;
                    }
                    var targets = new Dictionary<string, string>();
                    var fileKeyComponents = new HashSet<string>();
                    record("managed-scope-stage components");
                    foreach (var component in componentRows) {
                        string[] key;
                        if (!keys.TryGetValue(component[2], out key)) continue;
                        fileKeyComponents.Add(component[0]);
                        if (String.IsNullOrEmpty(component[1]) || key[1] != component[0]) throw new InvalidDataException();
                        var target = new StringBuilder(32768);
                        uint capacity = 32767;
                        int state = MsiGetComponentPath(product.ToString(), component[1], target, ref capacity);
                        bool compiler = String.Equals(LongName(key[2]), "d3dcompiler_47.dll", StringComparison.OrdinalIgnoreCase);
                        bool excludedCompiler = systemCompiler && declaredSystem && compiler && component[4] == "APPLICATIONFOLDER" &&
                            componentFileCounts[component[0]] == 1 &&
                            LocalCompilerCondition(component[3], version) &&
                            RollbackFiles.Original(root, "d3dcompiler_47.dll") == null;
                        if (state == 2 || (excludedCompiler && (state == -7 || state == -1))) {
                            if (compiler) record("managed-component compiler excluded " + state.ToString(System.Globalization.CultureInfo.InvariantCulture));
                            continue;
                        }
                        if (state != 3) {
                            record("managed-component " + (compiler ? "compiler" : "other") + " rejected " + state.ToString(System.Globalization.CultureInfo.InvariantCulture));
                            throw new InvalidDataException();
                        }
                        string prefix = root.TrimEnd('\\') + "\\";
                        string path = target.ToString();
                        if (!path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ||
                            !String.Equals(Path.GetFileName(path), LongName(key[2]), StringComparison.OrdinalIgnoreCase)) {
                            record("managed-scope-rejected target");
                            throw new InvalidDataException();
                        }
                        RollbackMarker.ValidatePath(path.Substring(prefix.Length));
                        targets.Add(component[0], Path.GetDirectoryName(path));
                    }
                    var names = new List<string>();
                    foreach (var row in fileRows) {
                        string directory;
                        if (!targets.TryGetValue(row[1], out directory)) {
                            if (!fileKeyComponents.Contains(row[1])) throw new InvalidDataException();
                            continue;
                        }
                        string name = LongName(row[2]);
                        RollbackMarker.ValidatePath(name);
                        if (name.IndexOf('\\') >= 0) throw new InvalidDataException();
                        string path = Path.Combine(directory, name);
                        names.Add(path.Substring(root.TrimEnd('\\').Length + 1));
                    }
                    record("managed-scope-stage capture");
                    using (var inventory = new MemoryStream(Inventory(database)))
                        result = Verify(root, names, inventory, version, systemCompiler && declaredSystem);
                    record("managed-scope-verified");
                } finally { MsiCloseHandle(database); }
            }
            if (result == null) { record("managed-scope-rejected unregistered"); throw new InvalidDataException(); }
            return result;
        }

        public static Dictionary<string, string> Verify(string root, IEnumerable<string> managedNames, Stream inventory, string version, bool systemCompiler) {
            var trusted = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            using (var reader = new StreamReader(inventory, new UTF8Encoding(false, true))) {
                if (reader.ReadLine() != version) throw new InvalidDataException();
                string line;
                while ((line = reader.ReadLine()) != null) {
                    if (line.IndexOf('|') != 64 || trusted.Count >= 100000) throw new InvalidDataException();
                    trusted.Add(line.Substring(65), line.Substring(0, 64));
                }
            }
            return Verify(root, managedNames, trusted, systemCompiler);
        }

        public static Dictionary<string, string> Verify(string root, IEnumerable<string> managedNames, IDictionary<string, string> trusted, bool systemCompiler) {
            foreach (var pair in trusted) {
                RollbackMarker.ValidatePath(pair.Key);
                if (!System.Text.RegularExpressions.Regex.IsMatch(pair.Value ?? "", "^[a-f0-9]{64}$")) throw new InvalidDataException();
            }
            var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (string name in managedNames) {
                RollbackMarker.ValidatePath(name);
                string relative = name.Replace('\\', Path.DirectorySeparatorChar);
                string hash = RollbackFiles.Original(root, relative);
                string expected;
                if (!trusted.TryGetValue(name, out expected) || hash == null || hash != expected) throw new InvalidDataException();
                result.Add(relative, expected);
            }
            foreach (var pair in trusted) {
                if (result.ContainsKey(pair.Key.Replace('\\', Path.DirectorySeparatorChar))) continue;
                if (!systemCompiler || !String.Equals(pair.Key, "d3dcompiler_47.dll", StringComparison.OrdinalIgnoreCase) ||
                    pair.Value != "a05f99734f7c4822fefc12b367af21fd0976ed6608752fb1e1e80b6ece7ecbbb" ||
                    RollbackFiles.Original(root, "d3dcompiler_47.dll") != null) throw new InvalidDataException();
            }
            if (!result.ContainsKey("GEA Desktop.exe") || !result.ContainsKey(Path.Combine("resources", "app.asar"))) throw new InvalidDataException();
            return result;
        }
    }
}
