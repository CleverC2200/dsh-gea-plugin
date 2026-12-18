using System;
using System.IO;
using System.Linq;
using System.Collections.Generic;
using System.Web.Script.Serialization;
using GeaDiagnostics;

internal static class LogRegression {
    static int Main(string[] args) {
        var failures = new List<string>();
        Check(failures, "restart-caller-and-reason-without-user-or-comment", delegate {
            var item = RestartEvidence.Project("User32", 1074, new [] { @"C:\Users\private-canary\shutdown.exe (private-host)", "private-host", "private-reason", "0x80020010", "重新启动", "private-comment", "private-user" }, DateTime.UtcNow, 45);
            string text = Privacy.Json.Serialize(item);
            return text.Contains("shutdown.exe") && text.Contains("0x80020010") && text.Contains("restart") && !text.Contains("private-")
                && RestartEvidence.Project("unrelated", 1074, new string[0], DateTime.UtcNow, null) == null;
        });
        Check(failures, "unexpected-reboot-and-bugcheck", delegate {
            var items = new [] {
                RestartEvidence.Project("Microsoft-Windows-Kernel-Power", 41, new [] { "159" }, DateTime.UtcNow, 42),
                RestartEvidence.Project("Microsoft-Windows-WER-SystemErrorReporting", 1001, new [] { "0x0000009f (private-address)", "private-dump" }, DateTime.UtcNow, 43),
                RestartEvidence.Project("EventLog", 6008, new string[0], DateTime.UtcNow, 44)
            };
            string text = Privacy.Json.Serialize(items);
            return items.All(x => x != null) && text.Contains("159") && text.Contains("0x0000009f") && !text.Contains("private-");
        });
        Check(failures, "guard-matched-events-only", delegate {
            string data = Privacy.Json.Serialize(RestartEvidence.Related("Microsoft-Windows-Windows Defender", 1123, @"C:\Users\private-user\Synear GEA\d3dcompiler_47.dll private-message", DateTime.UtcNow, 89));
            return data.Contains("d3dcompiler_47.dll") && data.Contains("1123") && !data.Contains("private-") &&
                RestartEvidence.Related("360", 1000, @"C:\private\d3dcompiler_47.dll", DateTime.UtcNow, 88) == null;
        });
        Check(failures, "extract-and-msi-targets", delegate {
            string log = Path.Combine(args[0], "Synear-GEA-0.2.0-rc.2.20261218.901.log");
            File.WriteAllText(log, "Result: 7-Zip exit code 2 (fatal error)\r\nDestination: D:\\private-canary.new-{abc}\r\nERROR: Cannot open output file : 拒绝访问。 : D:\\private-canary\\d3dcompiler_47.dll\r\nERROR: CRC Failed : private-custom.dll");
            string output = Privacy.Json.Serialize(FailureDetails.Extraction(log));
            File.WriteAllText(log, "Note: 1: 1310 2: 5 3: D:\\private-canary\\d3dcompiler_47.dll\r\nMainEngineThread is returning 1603", System.Text.Encoding.Unicode);
            string msi = Privacy.Json.Serialize(FailureDetails.Msi(log));
            return output.Contains("archive-data") && output.Contains("access-denied") && output.Contains("d3dcompiler_47.dll") &&
                output.Contains("\"staged\":true") && msi.Contains("1603") && msi.Contains("\"systemCode\":\"5\"") && msi.Contains("d3dcompiler_47.dll") && !(output + msi).Contains("private-");
        });
        Check(failures, "unregistered-location-and-package", delegate {
            string dir = Path.Combine(args[0], "unregistered-private");
            Directory.CreateDirectory(dir + ".new-" + Guid.NewGuid().ToString("B"));
            string record = Privacy.Json.Serialize(InstallationSurvey.Inspect(dir, "test"));
            string name = Path.Combine(args[0], "Synear-GEA-0.2.0-rc.2.20261214.1-win-x64-signed.exe");
            File.WriteAllBytes(name, new byte[0]);
            string package = Privacy.Json.Serialize(InstallationSurvey.Package(new FileInfo(name), "test", true));
            return record.Contains("\"new\"") && record.Contains("\"absent\"") && !record.Contains("private") &&
                package.Contains("0.2.0-rc.2.20261214.1") && package.Contains("e3b0c44298fc1c149afbf4c8996fb924");
        });
        Check(failures, "custom-install-folder-local-only", delegate {
            string root = Directory.CreateDirectory(Path.Combine(args[0], "private-folder")).FullName;
            string target = Directory.CreateDirectory(Path.Combine(root, "private-install")).FullName;
            var plan = CollectionPlan.Discover(root, root);
            plan.SelectedFolder = target;
            plan.Save();
            return InstallationSurvey.LocalFolder(CollectionPlan.Load(root).SelectedFolder) &&
                !InstallationSurvey.LocalFolder(@"\\private-server\share") && !InstallationSurvey.LocalFolder(Path.GetPathRoot(root)) &&
                !Privacy.Json.Serialize(InstallationSurvey.Inspect(target, "selected")).Contains("private-");
        });
        Check(failures, "open-file-survey-is-read-only", delegate {
            string root = Directory.CreateDirectory(Path.Combine(args[0], "busy")).FullName;
            string path = Path.Combine(root, "d3dcompiler_47.dll");
            File.WriteAllText(path, "private-canary");
            using (var handle = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.None)) {
                string output = Privacy.Json.Serialize(InstallationSurvey.Inspect(root, "test"));
                return output.Contains("d3dcompiler_47.dll") && !output.Contains("private-") && handle.ReadByte() == 'p';
            }
        });
        Check(failures, "production-and-legacy-profile-roots", delegate {
            var plan = CollectionPlan.Discover(args[0], args[0]);
            return plan.Profiles[0].EndsWith(Path.Combine("Synear GEA", "DSH", "profiles", "desktop")) &&
                plan.Profiles.Any(p => p.EndsWith(Path.Combine(".dsh", "profiles", "desktop"))) &&
                plan.Profiles.Any(p => p.EndsWith(Path.Combine("Synear GEA Test", "DSH", "profiles", "desktop"))) &&
                plan.UpdaterCache.EndsWith("synear-gea-desktop-updater");
        });
        Check(failures, "new-profile-and-extract-log-privacy", delegate {
            string run = Path.Combine(args[0], "installer");
            var plan = CollectionPlan.Discover(run, run);
            plan.Fixture = true;
            plan.InstallerLogs = Path.Combine(run, "stages");
            plan.AppRoots = new string[0];
            plan.Profiles = new [] { Path.Combine(run, "Synear GEA", "DSH", "profiles", "desktop") };
            plan.UpdaterCache = Path.Combine(run, "cache");
            var logs = Directory.CreateDirectory(Path.Combine(plan.UpdaterCache, "installer-logs"));
            var update = Directory.CreateDirectory(Path.Combine(plan.Profiles[0], "gea", "bootstrap"));
            File.WriteAllText(Path.Combine(update.FullName, "receipt.json"), "{\"phase\":\"updated\",\"body\":\"private-canary\"}");
            File.WriteAllText(Path.Combine(logs.FullName, "extract-failure-20261215-115955.log"), "Result: Windows error 32 while running 7-Zip\r\nDestination: private-canary\r\n");
            string failure = Path.Combine(logs.FullName, "install-failure-45-1-backup.log");
            File.WriteAllText(failure, "0.2.0-rc.2.20261215.1|45|backup|5\r\n");
            File.SetLastWriteTimeUtc(failure, DateTime.UtcNow.AddDays(-2));
            File.WriteAllText(Path.Combine(logs.FullName, "install-failure-45-2-recovery-timeout.log"), "0.2.0|45|recovery-timeout|-");
            File.WriteAllText(Path.Combine(logs.FullName, "install-failure-45-3-restore.log"), "0.2.0|45|restore|4294967296\r\nprivate-canary");
            string output = Path.Combine(run, "updates");
            new Probe(plan, "updates", output).Run();
            string data = String.Join("\n", Directory.GetFiles(output).Select(File.ReadAllText));
            string records = File.ReadAllText(Path.Combine(output, "install-failures.txt"));
            return records.Contains("\"win32Error\":5") && records.Contains("backup") && records.Contains("recovery-timeout") &&
                records.Contains("\"win32Error\":null") && !records.Contains("restore") && data.Contains("InvalidDataException") &&
                data.Contains("Windows error 32") && data.Contains("updated") && data.Contains("production") && !data.Contains("private-canary")
                && InstallerEvidence.FailureResult("Result: 7-Zip exit code 2 (fatal error)") == "7-Zip exit code 2"
                && InstallerEvidence.FailureResult("Result: 7-Zip terminated with status 0xC0000005") == "7-Zip terminated with status 0xC0000005";
        });
        Check(failures, "installation-transaction-folders", delegate {
            string target = Path.Combine(args[0], "GEA");
            Directory.CreateDirectory(target);
            string id = Guid.NewGuid().ToString("B");
            Directory.CreateDirectory(target + ".new-" + id);
            Directory.CreateDirectory(target + ".old-" + id);
            Directory.CreateDirectory(target + ".old-{unrelated}");
            File.WriteAllText(Path.Combine(target, "GEA Desktop.exe"), "");
            var states = InstallerEvidence.Directories(target);
            string output = Privacy.Json.Serialize(states);
            return states.Length == 3 && output.Contains("installed") && output.Contains("new") && output.Contains("old") && !output.Contains(target);
        });
        Check(failures, "update-process-ownership", delegate {
            return InstallerEvidence.Role("Synear-GEA-0.2.0-rc.2.20261214.1-win-x64-signed.exe", false) == "installer" &&
                InstallerEvidence.Role("powershell.exe", false) == null && InstallerEvidence.Role("dsh-7za.exe", false) == null &&
                InstallerEvidence.Role("powershell.exe", true) == "recovery-watch" && InstallerEvidence.Role("dsh-7za.exe", true) == "extractor";
        });
        Check(failures, "pretty-json", delegate {
            string output = Privacy.TechnicalText("{\n  \"stage\": \"completed\",\n  \"exitCode\": 0,\n  \"body\": \"private-body-canary\"\n}");
            return output.Contains("completed") && !output.Contains("incomplete") && !output.Contains("private-body-canary");
        });
        Check(failures, "bracket-prefix", delegate {
            string output = Privacy.TechnicalText("[stderr] ERR_PNPM_FETCH_503 private-body-canary\n[stdout] Progress: resolved 12, reused 8, downloaded 4, added 12, done\n[stdout] Done in 2.4s using pnpm v11.27.0");
            return output.Contains("ERR_PNPM_FETCH_503") && output.Contains("resolved 12") && !output.Contains("incomplete") && !output.Contains("private-body-canary");
        });
        Check(failures, "receipt-projection", delegate {
            string output = Privacy.Json.Serialize(Privacy.Project(Privacy.Json.DeserializeObject("{\"schema\":1,\"status\":\"completed\",\"result\":{\"exitCode\":0},\"targets\":[{\"name\":\"@cleverc2200/gea-dsh-prototype\",\"version\":\"0.0.290\"}],\"body\":\"private-body-canary\"}")));
            return output.Contains("exitCode") && output.Contains("@cleverc2200/gea-dsh-prototype") && !output.Contains("private-body-canary");
        });
        Check(failures, "eligible-file-limit", delegate {
            string run = Path.Combine(args[0], "file-limit"); Directory.CreateDirectory(run);
            string profile = Path.Combine(run, "profile"), updates = Path.Combine(profile, "gea", "plugin-updates"); Directory.CreateDirectory(updates);
            File.WriteAllText(Path.Combine(updates, "receipt.json"), "{\"stage\":\"completed\",\"operationId\":\"public-operation\"}");
            for (int index = 0; index < 65; index++) File.WriteAllText(Path.Combine(updates, "archive-" + index + ".tgz"), "not-a-log");
            var plan = new CollectionPlan { Run = run, Output = run, AppRoots = new string[0], Profiles = new [] { profile }, Fixture = true, InstallerLogs = Path.Combine(run, "installer") };
            string output = Path.Combine(run, "output"); new Probe(plan, "updates", output).Run();
            string combined = String.Join("\n", Directory.GetFiles(output).Select(File.ReadAllText));
            if (!combined.Contains("public-operation") || combined.Contains("FILE_COUNT_LIMIT")) return false;
            for (int index = 0; index < 59; index++) File.WriteAllText(Path.Combine(updates, "receipt-" + index + ".json"), "{\"stage\":\"completed\"}");
            string exact = Path.Combine(run, "exact-limit"); new Probe(plan, "updates", exact).Run();
            return !File.ReadAllText(Path.Combine(exact, "coverage.json")).Contains("FILE_COUNT_LIMIT");
        });
        Check(failures, "latest-historical-startup-log", delegate {
            string run = Path.Combine(args[0], "historical"); Directory.CreateDirectory(run);
            string app = Path.Combine(run, "app"); Directory.CreateDirectory(Path.Combine(app, "logs"));
            string log = Path.Combine(app, "logs", "crash-old.log"); File.WriteAllText(log, "source: renderer\nTypeError: private-body-canary\n"); File.SetLastWriteTimeUtc(log, DateTime.UtcNow.AddDays(-3));
            var plan = new CollectionPlan { Run = run, Output = run, AppRoots = new [] { app }, Profiles = new string[0], Fixture = true, InstallerLogs = Path.Combine(run, "installer") };
            string output = Path.Combine(run, "output"); new Probe(plan, "startup", output).Run();
            string combined = String.Join("\n", Directory.GetFiles(output).Select(File.ReadAllText));
            return combined.Contains("TypeError") && combined.Contains("historical-client-log") && !combined.Contains("private-body-canary");
        });
        Check(failures, "custom-user-data-directory", delegate {
            string root = ClientStartup.UserDataArgument("GEA.exe --type=renderer --user-data-dir=\"C:\\Users\\fixture-user\\Custom App\" --token=private-token-canary");
            return root == @"C:\Users\fixture-user\Custom App" && ClientStartup.UserDataArgument("GEA.exe --user-data-dir=relative") == null;
        });
        Check(failures, "host-exit-code-with-private-stderr", delegate {
            string output = Privacy.TechnicalText("Error: dsh desktop host exited with 3221225786: private-body-canary token=private-token-canary\n    at ChildProcess.<anonymous> (C:\\Users\\fixture-user\\app\\lib\\main.js:4012:64)");
            return output.Contains("3221225786") && output.Contains("host-exit") && !output.Contains("private-body-canary") && !output.Contains("private-token-canary") && !output.Contains("fixture-user");
        });
        Check(failures, "durable-update-state-outside-log-window", delegate {
            string run = Path.Combine(args[0], "durable-state"), profile = Path.Combine(run, "profile"), updates = Path.Combine(profile, "gea", "plugin-updates");
            Directory.CreateDirectory(updates);
            string id = "11111111-1111-4111-8111-111111111111", operation = Path.Combine(updates, "operations", id);
            Directory.CreateDirectory(operation);
            string company = Path.Combine(updates, "company-update.json"), latest = Path.Combine(updates, "latest.json"), receipt = Path.Combine(operation, "receipt.json");
            File.WriteAllText(company, "{\"phase\":\"prepared\",\"desktopVersion\":\"0.2.0-rc.2.20261112.3\",\"body\":\"private-body-canary\"}");
            File.WriteAllText(latest, "{\"id\":\"" + id + "\"}");
            File.WriteAllText(receipt, "{\"stage\":\"unknown\",\"diagnostic\":\"PREVIOUS_OPERATION_INTERRUPTED\",\"body\":\"private-body-canary\"}");
            foreach (string file in new [] { company, latest, receipt }) File.SetLastWriteTimeUtc(file, DateTime.UtcNow.AddDays(-3));
            var plan = new CollectionPlan { Run = run, Output = run, AppRoots = new string[0], Profiles = new [] { profile }, Fixture = true, InstallerLogs = Path.Combine(run, "installer") };
            string output = Path.Combine(run, "output"); new Probe(plan, "updates", output).Run();
            string combined = String.Join("\n", Directory.GetFiles(output).Select(File.ReadAllText));
            return combined.Contains("20261112.3") && combined.Contains(id) && combined.Contains("PREVIOUS_OPERATION_INTERRUPTED") && !combined.Contains("private-body-canary");
        });
        File.WriteAllText(Path.Combine(args[0], "log-regression.json"), new JavaScriptSerializer().Serialize(new { failed = failures.ToArray(), passed = failures.Count == 0 }));
        foreach (string failure in failures) Console.WriteLine("FAILED " + failure);
        return failures.Count == 0 ? 0 : 1;
    }
    static void Check(List<string> failures, string name, Func<bool> test) { try { if (!test()) failures.Add(name); } catch (Exception error) { failures.Add(name + ":" + error.GetType().Name); } }
}
