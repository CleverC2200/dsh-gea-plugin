using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;

namespace GeaUpdate.Tests {
    public static class InstallWaitFixture {
        static void Require(bool condition, string message) {
            if (!condition) throw new Exception(message);
        }

        public static void Run(string node, string script) {
            HungWorker(node, script);
            PendingEngines(node, script);
            UnsettledResume(node, script);
            SettledResume(node, script);
            BusyBudget(node, script);
            StartRefused();
            ReusedWorker(node, script);
            LostIdentity(node, script);
        }

        static Process Start(string node, string script, int code, int delay) {
            return Process.Start(new ProcessStartInfo(node, "\"" + script + "\" " + code + " " + delay) { UseShellExecute = false });
        }

        static void Stop(Process process) {
            if (process == null) return;
            if (!process.HasExited) process.Kill();
            process.WaitForExit(3000);
            process.Dispose();
        }

        static void HungWorker(string node, string script) {
            var records = new List<string>();
            string active = null;
            Process worker = null;
            int starts = 0;
            var timer = Stopwatch.StartNew();
            try {
                var install = new UpdateInstallation(TimeSpan.FromMilliseconds(200), TimeSpan.FromMilliseconds(10),
                    (id, started, remaining) => new Process[0], records.Add);
                int result = install.Apply(() => {
                    starts++;
                    worker = Process.Start(new ProcessStartInfo(node, "\"" + script + "\" 0 5000") { UseShellExecute = false });
                    return Process.GetProcessById(worker.Id);
                }, () => true, value => active = value);
                Require(result == 1618, "A live installer must remain pending");
                Require(timer.ElapsedMilliseconds < 3000, "Installer waiting exceeded the total budget");
                Require(starts == 1 && worker != null && !worker.HasExited, "Timed out installer was killed or started twice");
                Require(active != null && active != "starting", "Unresolved worker identity was discarded");
                Require(records.Contains("install-wait-timeout worker retain-recovery"), "Timeout diagnostic missing");
                Console.WriteLine("hung-worker: pending, bounded, alive, no retry");
            } finally {
                Stop(worker);
            }
        }

        static void PendingEngines(string node, string script) {
            var records = new List<string>();
            string active = null;
            Process first = Start(node, script, 0, 5000);
            Process second = Start(node, script, 0, 5000);
            var timer = Stopwatch.StartNew();
            int starts = 0;
            try {
                var install = new UpdateInstallation(TimeSpan.FromMilliseconds(350), TimeSpan.FromMilliseconds(10),
                    (id, started, remaining) => new[] { Process.GetProcessById(first.Id), Process.GetProcessById(second.Id) }, records.Add);
                int result = install.Apply(() => {
                    starts++;
                    return Start(node, script, 0, 0);
                }, () => true, value => active = value);
                Require(result == 1618 && active != null, "A finished wrapper must not commit a pending MSI");
                Require(timer.ElapsedMilliseconds < 3000, "MSI waits restarted the total budget");
                Require(starts == 1 && !first.HasExited && !second.HasExited, "Pending engines were killed or a second install started");
                Require(records.Contains("install-wait-timeout engine retain-recovery"), "Engine timeout diagnostic missing");
                Console.WriteLine("pending-engines: shared budget, alive, no commit or retry");
            } finally {
                Stop(first);
                Stop(second);
            }
        }

        static void UnsettledResume(string node, string script) {
            Process worker = Start(node, script, 0, 5000);
            try {
                string identity = worker.Id + "|" + worker.StartTime.ToUniversalTime().Ticks;
                Require(UpdateInstallation.OwnedBy(identity, worker.Id), "The registered install worker cannot continue its own transaction");
                Require(!UpdateInstallation.OwnedBy(identity, Process.GetCurrentProcess().Id) &&
                    !UpdateInstallation.OwnedBy(worker.Id + "|1", worker.Id) &&
                    !UpdateInstallation.OwnedBy("starting", worker.Id), "A competing or uncertain installer acquired the transaction");
                foreach (string prior in new[] { identity, "starting", "damaged" }) {
                    string active = prior;
                    var records = new List<string>();
                    var install = new UpdateInstallation(TimeSpan.FromMilliseconds(150), TimeSpan.Zero,
                        (id, started, remaining) => new Process[0], records.Add);
                    Require(!install.Settle(active, value => active = value), "Pending or uncertain worker accepted as finished");
                    Require(active == prior && !worker.HasExited, "Resume destroyed unresolved transaction evidence");
                    Require(records.Count > 0, "Unresolved resume has no diagnostic");
                }
                Console.WriteLine("unsettled-resume: live, missing and conflicting identities retained");
            } finally {
                Stop(worker);
            }
        }

        static void SettledResume(string node, string script) {
            using (var worker = Start(node, script, 0, 0)) {
                string active = worker.Id + "|" + worker.StartTime.ToUniversalTime().Ticks;
                worker.WaitForExit(3000);
                var records = new List<string>();
                var install = new UpdateInstallation(TimeSpan.FromSeconds(2), TimeSpan.Zero,
                    (id, started, remaining) => new Process[0], records.Add);
                Require(install.Settle(active, value => active = value) && active == null, "Finished transaction remained blocked");
                Require(install.Apply(() => Start(node, script, 0, 0), () => false, value => active = value) == 0 && active == null,
                    "A settled transaction could not continue a successful update");
                Console.WriteLine("settled-resume: finished worker releases recovery, next update completes");
            }
        }

        static void BusyBudget(string node, string script) {
            if (Environment.OSVersion.Platform != PlatformID.Win32NT) {
                Console.WriteLine("busy-1618: not-run on Unix (Windows exit codes required)");
                return;
            }
            int starts = 0;
            var records = new List<string>();
            var timer = Stopwatch.StartNew();
            var install = new UpdateInstallation(TimeSpan.FromMilliseconds(700), TimeSpan.FromMilliseconds(50),
                (id, started, remaining) => new Process[0], records.Add);
            int result = install.Apply(() => { starts++; return Start(node, script, 1618, 0); },
                () => { throw new Exception("A busy engine must not confirm installation"); }, value => { });
            Require(result == 1618 && starts > 1 && starts < 90 && timer.ElapsedMilliseconds < 3000,
                "Repeated MSI busy responses ignored the total deadline");
            Console.WriteLine("busy-1618: retries bounded by one total deadline");
        }

        static void StartRefused() {
            string active = null;
            var records = new List<string>();
            var install = new UpdateInstallation(TimeSpan.FromSeconds(1), TimeSpan.Zero,
                (id, started, remaining) => new Process[0], records.Add);
            int result = install.Apply(() => { throw new Win32Exception(5); }, () => false, value => active = value);
            Require(result == 1603 && active == null, "A refused process start left an irreversible pending worker");
            Require(records.Contains("install-start-failed Win32Exception no-worker"), "Process start refusal was not diagnosed");
            Console.WriteLine("start-refused: definite no-worker failure remains retryable");
        }

        static void ReusedWorker(string node, string script) {
            using (var current = Start(node, script, 0, 5000)) {
                try {
                    string active = current.Id + "|" + current.StartTime.ToUniversalTime().AddDays(-1).Ticks;
                    var records = new List<string>();
                    var install = new UpdateInstallation(TimeSpan.FromSeconds(1), TimeSpan.Zero,
                        (id, started, remaining) => new Process[0], records.Add);
                    Require(install.Settle(active, value => active = value) && active == null && !current.HasExited,
                        "A reused PID was killed, waited on or permanently blocked recovery");
                    Require(records.Contains("install-worker-replaced verify-engines"), "PID replacement was not diagnosed");
                    Console.WriteLine("reused-worker: original process gone, engine check required, unrelated process preserved");
                } finally { Stop(current); }
            }
        }

        static void LostIdentity(string node, string script) {
            Process worker = null;
            string active = null;
            var records = new List<string>();
            var install = new UpdateInstallation(TimeSpan.FromSeconds(1), TimeSpan.Zero,
                (id, started, remaining) => new Process[0], records.Add);
            try {
                bool failed = false;
                try {
                    install.Apply(() => {
                        worker = Start(node, script, 0, 5000);
                        return Process.GetProcessById(worker.Id);
                    }, () => false, value => {
                        if (value != "starting") throw new UnauthorizedAccessException();
                        active = value;
                    });
                } catch (UnauthorizedAccessException) { failed = true; }
                Require(failed && active == "starting" && worker != null && !worker.HasExited,
                    "A created worker with unpersisted identity was incorrectly marked absent");
                Require(!install.Settle(active, value => active = value) && active == "starting",
                    "An uncertain transaction was overwritten on resume");
                Console.WriteLine("identity-write-failed: live worker and uncertain recovery state preserved");
            } finally { Stop(worker); }
        }
    }
}
