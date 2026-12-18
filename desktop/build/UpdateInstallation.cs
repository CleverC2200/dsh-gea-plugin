using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Threading;

namespace GeaUpdate {
    public sealed class UpdateInstallation {
        readonly Stopwatch elapsed = Stopwatch.StartNew();
        readonly TimeSpan budget;
        readonly TimeSpan retryDelay;
        readonly Func<int, DateTime, TimeSpan, IEnumerable<Process>> engines;
        readonly Action<string> record;

        public UpdateInstallation(TimeSpan budget, TimeSpan retryDelay,
            Func<int, DateTime, TimeSpan, IEnumerable<Process>> engines, Action<string> record) {
            if (budget <= TimeSpan.Zero || retryDelay < TimeSpan.Zero) throw new ArgumentOutOfRangeException();
            this.budget = budget;
            this.retryDelay = retryDelay;
            this.engines = engines;
            this.record = record;
        }

        public int Remaining {
            get { return (int)Math.Max(0, Math.Min(Int32.MaxValue, (budget - elapsed.Elapsed).TotalMilliseconds)); }
        }

        public int Complete(Func<int> verify, Func<int> commit, Func<int> settle) {
            foreach (var step in new[] { verify, commit, settle }) {
                if (!Continue()) return 1618;
                int code = step();
                if (code != 0) return code;
                if (!Continue()) return 1618;
            }
            return 0;
        }

        public int ResumeCompletedRecovery(Func<bool> verify, Action clearProjection, Action clearEntry) {
            if (!Continue()) {
                record("completed-resume-entry-unverified retain-entry");
                return 1618;
            }
            if (!verify()) return 1605;
            bool closed = CompleteRecovery(clearProjection, () => { }, clearEntry);
            record(closed ? "completed-resume-entry-cleared no-reinstall" : "completed-resume-entry-deferred no-reinstall");
            return 0;
        }

        public bool CompleteRecovery(Action clearProjection, Action clearPending, Action clearEntry) {
            if (!Continue()) return false;
            clearProjection();
            if (!Continue()) return false;
            clearPending();
            clearEntry();
            return true;
        }

        public bool Continue() {
            if (Remaining > 0) return true;
            record("install-budget-exhausted finalization retain-recovery");
            return false;
        }

        bool Wait(Process process, string stage) {
            int remaining = Remaining;
            if (remaining > 0 && process.WaitForExit(remaining)) return true;
            record("install-wait-timeout " + stage + " retain-recovery");
            return false;
        }

        bool EngineFinished(int worker, DateTime started) {
            try {
                int remaining = Remaining;
                if (remaining == 0) {
                    record("install-wait-timeout engine retain-recovery");
                    return false;
                }
                foreach (var process in engines(worker, started, TimeSpan.FromMilliseconds(remaining))) using (process) {
                    record("waiting-for-engine");
                    if (!Wait(process, "engine")) return false;
                }
                if (Remaining > 0) return true;
                record("install-wait-timeout engine retain-recovery");
            } catch (Exception ex) {
                record("install-engine-unconfirmed " + ex.GetType().Name + " retain-recovery");
            }
            return false;
        }

        static void Identity(string active, out int id, out DateTime started) {
            string[] parts = active.Split('|');
            long ticks;
            if (parts.Length != 2 || !Int32.TryParse(parts[0], NumberStyles.None, CultureInfo.InvariantCulture, out id) || id <= 0 ||
                !Int64.TryParse(parts[1], NumberStyles.None, CultureInfo.InvariantCulture, out ticks)) throw new InvalidOperationException();
            started = new DateTime(ticks, DateTimeKind.Utc);
        }

        public static bool OwnedBy(string active, int caller) {
            if (active == null) return false;
            try {
                int id;
                DateTime started;
                Identity(active, out id, out started);
                if (id != caller) return false;
                using (var worker = Process.GetProcessById(id)) return worker.StartTime.ToUniversalTime() == started && !worker.HasExited;
            } catch (Exception) { return false; }
        }

        public bool Settle(string active, Action<string> persist) {
            if (active == null) return true;
            try {
                int id;
                DateTime started;
                Identity(active, out id, out started);
                Process worker = null;
                try { worker = Process.GetProcessById(id); }
                catch (ArgumentException) { }
                if (worker != null) using (worker) {
                    if (worker.StartTime.ToUniversalTime() != started) record("install-worker-replaced verify-engines");
                    else if (!Wait(worker, "worker")) return false;
                }
                if (!EngineFinished(id, started)) return false;
                persist(null);
                record("install-worker-settled");
                return true;
            } catch (Exception ex) {
                record("install-worker-unconfirmed " + ex.GetType().Name + " retain-recovery manual-verification-required");
                return false;
            }
        }

        public int Apply(Func<Process> start, Func<bool> complete, Action<string> persist) {
            bool interrupted = false;
            for (int i = 0; i < 90 && Remaining > 0; i++) {
                persist("starting");
                Process task;
                try { task = start(); }
                catch (System.ComponentModel.Win32Exception) {
                    persist(null);
                    record("install-start-failed Win32Exception no-worker");
                    return 1603;
                }
                using (task) {
                    DateTime started = task.StartTime.ToUniversalTime();
                    persist(task.Id.ToString(CultureInfo.InvariantCulture) + "|" + started.Ticks.ToString(CultureInfo.InvariantCulture));
                    if (!Wait(task, "worker")) return 1618;
                    int code = task.ExitCode;
                    record("install-exit " + code);
                    if (!EngineFinished(task.Id, started)) return 1618;
                    persist(null);
                    if (code == 0) return 0;
                    if (code != 1618) {
                        if (code != 1 && code >= 0) return code;
                        if (complete()) return 0;
                        if (interrupted) return code;
                        interrupted = true;
                    }
                }
                Thread.Sleep(Math.Min(Remaining, (int)Math.Min(Int32.MaxValue, retryDelay.TotalMilliseconds)));
            }
            record("install-budget-exhausted retry retain-recovery");
            return 1618;
        }
    }
}
