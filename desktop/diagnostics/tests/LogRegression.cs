using System;
using System.IO;
using System.Linq;
using System.Collections.Generic;
using System.Web.Script.Serialization;
using GeaDiagnostics;

internal static class LogRegression {
    static int Main(string[] args) {
        var failures = new List<string>();
        Check(failures, "production-and-legacy-profile-roots", delegate {
            var plan = CollectionPlan.Discover(args[0], args[0]);
            return plan.Profiles[0].EndsWith(Path.Combine("Synear GEA", "DSH", "profiles", "desktop")) &&
                plan.Profiles.Any(p => p.EndsWith(Path.Combine(".dsh", "profiles", "desktop"))) &&
                plan.Profiles.Any(p => p.EndsWith(Path.Combine("Synear GEA Test", "DSH", "profiles", "desktop"))) &&
                plan.UpdaterCache.EndsWith("synear-gea-desktop-updater");
        });
        Check(failures, "previous-startup-failure-survives-later-updates", delegate {
            string run = Path.Combine(args[0], "trial");
            var plan = CollectionPlan.Discover(run, run);
            plan.Fixture = true;
            plan.InstallerLogs = Path.Combine(run, "stages");
            plan.AppRoots = new string[0];
            plan.Profiles = new [] { Path.Combine(run, "Synear GEA", "DSH", "profiles", "desktop") };
            plan.UpdaterCache = Path.Combine(run, "cache");
            string root = Path.Combine(plan.Profiles[0], "gea", "plugin-updates");
            string folder = Directory.CreateDirectory(Path.Combine(root, "startup-failures")).FullName;
            string old = Path.Combine(folder, "attempt.json");
            File.WriteAllText(old, "{\"code\":\"GEA_TRIAL_USER_ROLLBACK\",\"operationId\":\"previous\",\"problem\":{\"stage\":\"client-missing\",\"password\":\"canary-private\"}}");
            File.SetLastWriteTimeUtc(old, DateTime.UtcNow.AddDays(-90));
            for (int i = 0; i < 75; i++) File.WriteAllText(Path.Combine(root, i + ".json"), "{\"stage\":\"completed\"}");
            string output = Path.Combine(run, "updates");
            new Probe(plan, "updates", output).Run();
            string data = String.Join("\n", Directory.GetFiles(output).Select(File.ReadAllText));
            return data.Contains("GEA_TRIAL_USER_ROLLBACK") && data.Contains("client-missing") && !data.Contains("canary-private");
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
            File.WriteAllText(Path.Combine(logs.FullName, "install-failure-45-4-shortcut.log"), "0.2.0-rc.2.20261215.1|45|shortcut|-\r\n");
            File.WriteAllText(Path.Combine(logs.FullName, "install-failure-45-5-shortcut.log"), "0.2.0|45|shortcut|5\r\nprivate-canary");
            string output = Path.Combine(run, "updates");
            new Probe(plan, "updates", output).Run();
            string data = String.Join("\n", Directory.GetFiles(output).Select(File.ReadAllText));
            string records = File.ReadAllText(Path.Combine(output, "install-failures.txt"));
            return records.Contains("\"win32Error\":5") && records.Contains("backup") && records.Contains("recovery-timeout") && records.Contains("shortcut") &&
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
            Directory.CreateDirectory(target + ".new-28CDF80A7E368CB7");
            Directory.CreateDirectory(target + ".old-28CDF80A7E368CB7");
            Directory.CreateDirectory(target + ".new-28CDF80A7E368CBZ");
            File.WriteAllText(Path.Combine(target, "GEA Desktop.exe"), "");
            var states = InstallerEvidence.Directories(target);
            string output = Privacy.Json.Serialize(states);
            return states.Length == 4 && !output.Contains("28CDF80A") && output.Contains("installed") && output.Contains("new") && output.Contains("old") && !output.Contains(target);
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
        Check(failures, "startup-load", delegate {
            var probe = new StartupLoad();
            var first = Privacy.Json.Serialize(probe.Sample());
            System.Threading.Thread.Sleep(250);
            var second = Privacy.Json.Serialize(probe.Sample());
            return first.Contains("systemCpuPercent") && second.Contains("busiest") && second.Contains("threadCount") && !second.Contains("CommandLine") && !second.Contains("ExecutablePath");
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
