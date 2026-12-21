using System;
using System.Diagnostics;
using System.Collections.Generic;
using System.Management;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Security.Cryptography;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32;

namespace GeaUpdate {
    static class InstallationReadiness {
        static string Key(string dir) {
            using (var sha = SHA256.Create())
                return @"Software\Synear GEA\InstallationReadiness\" + Payload.Version + @"\" +
                    BitConverter.ToString(sha.ComputeHash(System.Text.Encoding.UTF8.GetBytes(dir.ToUpperInvariant()))).Replace("-", "");
        }
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool GetTokenInformation(IntPtr token, int type, out int value, int size, out int needed);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint id);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint id);

        static void Interactive() {
            using (var identity = WindowsIdentity.GetCurrent())
            using (var current = Process.GetCurrentProcess()) {
                int elevated, needed;
                if (identity.IsSystem || current.SessionId == 0 || !Environment.UserInteractive ||
                    !GetTokenInformation(identity.Token, 20, out elevated, 4, out needed))
                    throw new InvalidOperationException("GEA_INSTALL_INTERACTIVE_USER_REQUIRED");
            }
        }

        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool OpenProcessToken(IntPtr process, int access, out IntPtr token);
        [DllImport("kernel32.dll")]
        static extern bool CloseHandle(IntPtr handle);

        static bool SameHelper(uint id) {
            using (var peer = Process.GetProcessById((int)id))
            using (var current = Process.GetCurrentProcess()) {
                if (peer.SessionId != current.SessionId) return false;
                IntPtr token;
                if (!OpenProcessToken(peer.Handle, 8, out token)) return false;
                try { using (var identity = new WindowsIdentity(token)) using (var ownIdentity = WindowsIdentity.GetCurrent())
                    if (identity.User != ownIdentity.User) return false;
                } finally { CloseHandle(token); }
                using (var own = File.OpenRead(Assembly.GetExecutingAssembly().Location))
                using (var other = File.OpenRead(peer.MainModule.FileName))
                using (var sha = SHA256.Create())
                    return Convert.ToBase64String(sha.ComputeHash(own)) == Convert.ToBase64String(sha.ComputeHash(other));
            }
        }

        static Func<int> Budget(int milliseconds, Func<int> parent = null) {
            var elapsed = Stopwatch.StartNew();
            return () => (int)Math.Max(0, Math.Min(milliseconds - elapsed.ElapsedMilliseconds, parent == null ? Int32.MaxValue : parent()));
        }

        static T Timed<T>(Func<T> action, Func<int> left, Action<string> record, string stage) {
            record(stage);
            int remaining = left();
            if (remaining <= 0) throw new TimeoutException();
            var operation = Task.Factory.StartNew(action);
            try {
                if (!operation.Wait(remaining)) {
                    record(stage + "-unconfirmed retain-recovery");
                    throw new TimeoutException();
                }
                T value = operation.Result;
                record(stage + "-complete");
                return value;
            } catch (AggregateException ex) { throw ex.InnerException; }
        }

        static void Close(PipeStream pipe, Func<int> left, Action<string> record) {
            record("readiness-dispose");
            var operation = Task.Factory.StartNew(() => pipe.Dispose());
            if (!operation.Wait(Math.Max(0, left()))) {
                record("readiness-dispose-unconfirmed retain-recovery");
                throw new TimeoutException();
            }
            record("readiness-disposed");
        }

        public sealed class Broker : IDisposable {
            readonly NamedPipeServerStream pipe;
            readonly Thread thread;
            volatile bool stopping;
            volatile bool unresolved;
            readonly Func<int> available;
            readonly Action<string> record;
            public readonly string Name = "SynearGEABroker-" + Guid.NewGuid().ToString("N");
            public Broker(string dir, Action<string> record, Func<int> available, Action defer = null) {
                Interactive();
                this.available = available;
                this.record = record;
                pipe = new NamedPipeServerStream(Name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
                thread = new Thread(() => {
                    try {
                        while (true) {
                            pipe.WaitForConnection();
                            uint peer;
                            if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out peer) || !SameHelper(peer)) throw new InvalidDataException();
                            try {
                                var left = Budget(310000, available);
                                string command = ReadinessChannel.Read(pipe, () => Math.Min(5000, left()), record);
                                int code;
                                try {
                                    if (command == "defer" && defer != null) { defer(); code = 0; }
                                    else code = command == "probe" ? Probe(dir, Payload.Version, true, record, available) : command == "stop" ? Finish(dir, false, record, available) : 87; }
                                catch (Exception ex) { record("readiness-request-failed " + ex.GetType().Name); code = 1618; }
                                if (code == 1618) unresolved = true;
                                ReadinessChannel.Send(pipe, code.ToString(), () => Math.Min(5000, left()), record);
                                if (ReadinessChannel.Read(pipe, () => Math.Min(5000, left()), record) != "ack") record("readiness-response-unconfirmed retain-recovery");
                            } catch (TimeoutException) { record("readiness-client-timeout retain-recovery"); }
                            catch (IOException) { record("readiness-client-disconnected"); }
                            finally { if (pipe.IsConnected) pipe.Disconnect(); }
                        }
                    } catch (Exception ex) { if (!stopping) record("readiness-broker-closed " + ex.GetType().Name); }
                });
                thread.IsBackground = true;
                thread.Start();
            }
            public void Dispose() {
                stopping = true;
                var left = Budget(5000, available);
                Close(pipe, left, record);
                if (!thread.Join(left()) || unresolved) {
                    record("readiness-broker-unresolved retain-recovery");
                    throw new TimeoutException();
                }
            }
        }

        public static int Request(string name, bool stop, bool defer = false) {
            if (!System.Text.RegularExpressions.Regex.IsMatch(name, "^SynearGEABroker-[a-f0-9]{32}$")) return 1603;
            var left = Budget(stop ? 30000 : 300000);
            Action<string> record = stage => { };
            var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
            try {
                pipe.Connect(Math.Min(5000, left()));
                uint peer;
                if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out peer) ||
                    !Timed(() => SameHelper(peer), left, record, "readiness-broker-owner")) return 1603;
                int code = Int32.Parse(ReadinessChannel.Exchange(pipe, stop ? "stop" : defer ? "defer" : "probe", left, record));
                ReadinessChannel.Send(pipe, "ack", left, record);
                return code;
            } finally { Close(pipe, left, record); }
        }

        enum ReadinessPhase { Origin, Starting, Ready, Committed }

        sealed class ReadinessState {
            public string Directory, Version, Nonce;
            public int ProcessId;
            public long Started;
            public ReadinessPhase Phase;
            public string Encode() {
                return String.Join("|", Directory, Version, Nonce, ProcessId.ToString(), Started.ToString(), Phase.ToString().ToLowerInvariant());
            }
        }

        static ReadinessState State(string dir) {
            using (var key = Registry.CurrentUser.OpenSubKey(Key(dir))) {
                string value = key == null ? null : key.GetValue("Active") as string;
                if (value == null) return null;
                var parts = value.Split('|');
                Guid nonce;
                if (parts.Length != 6 || parts[0] != dir || String.IsNullOrEmpty(parts[1]) ||
                    !Guid.TryParseExact(parts[2], "N", out nonce)) throw new InvalidDataException();
                ReadinessPhase phase;
                if (!Enum.TryParse(parts[5], true, out phase) || !Enum.IsDefined(typeof(ReadinessPhase), phase)) throw new InvalidDataException();
                return new ReadinessState { Directory = parts[0], Version = parts[1], Nonce = parts[2],
                    ProcessId = Int32.Parse(parts[3]), Started = Int64.Parse(parts[4]), Phase = phase };
            }
        }

        static Process Owner(ReadinessState state, string dir) {
            int id = state.ProcessId;
            long ticks = state.Started;
            var process = Process.GetProcessById(id);
            using (var current = Process.GetCurrentProcess()) {
                if (process.HasExited || process.StartTime.ToUniversalTime().Ticks != ticks || process.SessionId != current.SessionId ||
                    !String.Equals(process.MainModule.FileName, Path.Combine(dir, "GEA Desktop.exe"), StringComparison.OrdinalIgnoreCase)) {
                    process.Dispose();
                    throw new InvalidDataException();
                }
            }
            IntPtr token;
            if (!OpenProcessToken(process.Handle, 8, out token)) { process.Dispose(); throw new InvalidDataException(); }
            try {
                using (var peer = new WindowsIdentity(token))
                using (var own = WindowsIdentity.GetCurrent()) {
                    int peerElevation, ownElevation, needed;
                    if (peer.User != own.User || !GetTokenInformation(token, 20, out peerElevation, 4, out needed) ||
                        !GetTokenInformation(own.Token, 20, out ownElevation, 4, out needed) || peerElevation != ownElevation) {
                        process.Dispose();
                        throw new InvalidDataException();
                    }
                }
            } finally { CloseHandle(token); }
            return process;
        }

        public static int WaitOrigin(string dir, int id, Action<string> record) {
            Process origin;
            try { origin = Process.GetProcessById(id); }
            catch (ArgumentException) { return 0; }
            using (origin) {
                var state = new ReadinessState { Directory = dir, Version = Payload.Version, Nonce = Guid.NewGuid().ToString("N"),
                    ProcessId = id, Started = origin.StartTime.ToUniversalTime().Ticks, Phase = ReadinessPhase.Origin };
                using (var owner = Owner(state, dir)) {
                    if (!owner.WaitForExit(30000)) {
                        record("startup-origin-unresolved retain-recovery");
                        return 1618;
                    }
                }
            }
            record("startup-origin-exited");
            return 0;
        }

        static string Exchange(ReadinessState state, string dir, string command, int timeout, Action<string> record = null) {
            if (record == null) record = stage => { };
            var left = Budget(timeout);
            using (var owner = Timed(() => Owner(state, dir), left, record, "readiness-owner")) {
                var pipe = new NamedPipeClientStream(".", "SynearGEAReady-" + state.Nonce, PipeDirection.InOut, PipeOptions.Asynchronous);
                try {
                    record("readiness-connect");
                    if (left() == 0) throw new TimeoutException();
                    pipe.Connect(command == "status" ? Math.Min(4000, left()) : left());
                    uint peer;
                    if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out peer) || peer != owner.Id)
                        throw new InvalidDataException();
                    string response = ReadinessChannel.Exchange(pipe, command + "|" + state.Nonce, left, record);
                    if (response.EndsWith("|ack", StringComparison.Ordinal)) {
                        ReadinessChannel.Send(pipe, "ack", left, record);
                        response = response.Substring(0, response.Length - 4);
                    }
                    return response;
                } finally { Close(pipe, left, record); }
            }
        }

        public static bool Confirmed(string dir) { return Confirmed(dir, Payload.Version); }

        public static bool Confirmed(string dir, string version) {
            Interactive();
            var state = State(dir);
            if (state == null || state.Version != version || state.Phase != ReadinessPhase.Ready && state.Phase != ReadinessPhase.Committed) return false;
            try { return Exchange(state, dir, "status", 3000) == "ready|" + version; }
            catch (ArgumentException) { return false; }
        }

        static void Children(int parent, List<Process> result, int depth, Func<int> left) {
            if (left() == 0) throw new TimeoutException();
            if (depth > 8 || result.Count > 256) throw new InvalidDataException();
            using (var search = new ManagementObjectSearcher("SELECT ProcessId FROM Win32_Process WHERE ParentProcessId=" + parent)) {
                search.Options.Timeout = TimeSpan.FromMilliseconds(Math.Min(3000, left()));
                using (var rows = search.Get()) foreach (ManagementObject row in rows) using (row) {
                    Process child;
                    try { child = Process.GetProcessById(Convert.ToInt32(row["ProcessId"])); }
                    catch (ArgumentException) { continue; }
                    result.Add(child);
                    Children(child.Id, result, depth + 1, left);
                }
            }
        }

        public static int Finish(string dir, bool commit, Action<string> record, Func<int> available = null) {
            var left = Budget(25000, available);
            var state = State(dir);
            if (state == null) return commit ? 1603 : 0;
            Interactive();
            if (!commit) {
                bool gone = false;
                try { using (var prior = Process.GetProcessById(state.ProcessId)) gone = prior.HasExited || prior.StartTime.ToUniversalTime().Ticks != state.Started; }
                catch (ArgumentException) { gone = true; }
                if (gone) {
                    using (var key = Registry.CurrentUser.OpenSubKey(Key(dir), true)) if (key != null) key.DeleteValue("Active", false);
                    record("readiness-process-exited");
                    return 0;
                }
            }
            var children = new List<Process>();
            try {
                using (var owner = Timed(() => Owner(state, dir), left, record, "readiness-stop-owner")) {
                    if (!commit) children = Timed(() => {
                        var captured = new List<Process>();
                        Children(owner.Id, captured, 0, left);
                        return captured;
                    }, left, record, "readiness-children");
                    string command = commit ? "commit" : "stop";
                    if (Exchange(state, dir, command, Math.Min(5000, left()), record) != command) return 1603;
                    if (!commit && !owner.WaitForExit(left())) return 1618;
                    foreach (var child in children)
                        if (!child.WaitForExit(left())) {
                            record("readiness-stop-unconfirmed retain-recovery");
                            return 1603;
                        }
                }
            } finally { foreach (var child in children) child.Dispose(); }
            if (left() <= 0) { record("readiness-commit-unconfirmed retain-recovery"); return 1618; }
            using (var key = Registry.CurrentUser.OpenSubKey(Key(dir), true)) {
                if (key != null) {
                    if (commit) { state.Phase = ReadinessPhase.Committed; key.SetValue("Active", state.Encode()); key.Flush(); }
                    else key.DeleteValue("Active", false);
                }
            }
            record(commit ? "readiness-committed" : "readiness-stopped");
            return 0;
        }

        static bool Executable(string file) {
            using (var input = File.OpenRead(file))
            using (var reader = new BinaryReader(input)) {
                if (input.Length < 64 || reader.ReadUInt16() != 0x5a4d) return false;
                input.Position = 60;
                int offset = reader.ReadInt32();
                if (offset < 64 || offset > input.Length - 24) return false;
                input.Position = offset;
                return reader.ReadUInt32() == 0x00004550;
            }
        }

        public static bool ObserveLegacy(Func<bool> launch, Func<int> available, Action<string> record) {
            return Timed(launch, Budget(150000, available), record, "previous-startup");
        }

        static readonly List<Process> lifetimes = new List<Process>();
        static readonly List<NamedPipeServerStream> supervisors = new List<NamedPipeServerStream>();

        static void Supervise(NamedPipeServerStream pipe, Process client, Action<string> record) {
            supervisors.Add(pipe);
            pipe.BeginWaitForConnection(result => {
                try {
                    pipe.EndWaitForConnection(result);
                    uint peer;
                    if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out peer) ||
                        peer != client.Id || client.HasExited) throw new InvalidDataException();
                    using (var current = Process.GetCurrentProcess())
                        ReadinessChannel.Send(pipe, "parent-" + current.Id, Budget(5000), record);
                    record("readiness-parent-connected");
                } catch (Exception ex) {
                    pipe.Dispose();
                    record("readiness-parent-disconnected " + ex.GetType().Name);
                }
            }, null);
        }

        public static int Probe(string dir, Action<string> record) { return Probe(dir, Payload.Version, true, record); }

        public static int Probe(string dir, string version, bool updated, Action<string> record, Func<int> available = null) {
            var elapsed = Stopwatch.StartNew();
            var left = Budget(280000, available);
            Interactive();
            record("readiness-target " + version + (updated ? " updated" : " previous"));
            using (var identity = WindowsIdentity.GetCurrent()) using (var current = Process.GetCurrentProcess()) {
                int elevation, type, needed;
                if (!GetTokenInformation(identity.Token, 20, out elevation, 4, out needed) ||
                    !GetTokenInformation(identity.Token, 18, out type, 4, out needed)) return 1603;
                record("readiness-origin elevation-" + elevation + " token-type-" + type + " session-" + current.SessionId);
            }
            var prior = Timed(() => State(dir), () => Math.Max(0, left() - 20000), record, "readiness-state");
            if (prior != null) {
                bool gone = false;
                try { using (var owner = Timed(() => Owner(prior, dir), () => Math.Max(0, left() - 20000), record, "readiness-prior-owner")) { } } catch (ArgumentException) { gone = true; }
                if (!gone) throw new InvalidDataException();
                using (var key = Registry.CurrentUser.OpenSubKey(Key(dir), true)) key.DeleteValue("Active", false);
            }
            string exe = Path.Combine(dir, "GEA Desktop.exe");
            record("readiness-process-check");
            Timed(() => {
                foreach (var existing in Process.GetProcessesByName("GEA Desktop")) using (existing)
                    if (String.Equals(existing.MainModule.FileName, exe, StringComparison.OrdinalIgnoreCase))
                        throw new InvalidOperationException("GEA_INSTALL_PREVIOUS_PROCESS_RUNNING");
                return true;
            }, () => Math.Max(0, left() - 20000), record, "readiness-process-enumeration");
            if (left() <= 20000) return 1618;
            if (!Timed(() => Executable(exe), () => Math.Max(0, left() - 20000), record, "readiness-executable")) {
                record("readiness-executable-invalid");
                record("readiness-duration " + elapsed.ElapsedMilliseconds + " no-start");
                return 1603;
            }
            string nonce = Guid.NewGuid().ToString("N");
            var start = new ProcessStartInfo(exe, updated ? "--updated" : "") { UseShellExecute = false, WorkingDirectory = dir, RedirectStandardInput = true, ErrorDialog = false };
            start.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
            start.EnvironmentVariables["GEA_INSTALL_READINESS"] = nonce;
            var supervisor = new NamedPipeServerStream("SynearGEAReady-" + nonce + "-parent", PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
            Process process;
            try { process = Timed(() => Process.Start(start), () => Math.Max(0, left() - 20000), record, "readiness-launch"); }
            catch (System.ComponentModel.Win32Exception) {
                supervisor.Dispose();
                record("readiness-launch-refused Win32Exception");
                return 1603;
            }
            record("readiness-launched");
            using (var creator = Process.GetCurrentProcess()) record("readiness-process " + process.Id + " parent-" + creator.Id);
            lifetimes.Add(process);
            Supervise(supervisor, process, record);
            {
                long started = Timed(() => process.StartTime.ToUniversalTime().Ticks, () => Math.Max(0, left() - 20000), record, "readiness-process-time");
                string value = dir + "|" + version + "|" + nonce + "|" + process.Id + "|" + started;
                Timed(() => {
                    using (var key = Registry.CurrentUser.CreateSubKey(Key(dir))) { key.SetValue("Active", value + "|starting"); key.Flush(); }
                    return true;
                }, () => Math.Max(0, left() - 20000), record, "readiness-register");
                try {
                    if (ReadinessChannel.WaitForReady(version,
                        timeout => Exchange(State(dir), dir, "status", timeout, record),
                        () => left() - 20000, () => process.HasExited, record)) {
                        using (var key = Registry.CurrentUser.OpenSubKey(Key(dir), true)) { key.SetValue("Active", value + "|ready"); key.Flush(); }
                        record("readiness-observed");
                        record("readiness-duration " + elapsed.ElapsedMilliseconds + " ready");
                        return 0;
                    }
                } catch (Exception ex) {
                    record("readiness-observation-unconfirmed " + ex.GetType().Name);
                }
                if (process.HasExited) record("readiness-client-exit " + process.ExitCode);
                record("readiness-failed retain-recovery");
                try {
                    if (Finish(dir, false, record, left) == 0) {
                        record("readiness-duration " + elapsed.ElapsedMilliseconds + " failed");
                        return 1603;
                    }
                } catch (Exception) { }
                record("readiness-stop-unconfirmed retain-recovery");
                record("readiness-duration " + elapsed.ElapsedMilliseconds + " unknown");
                return 1618;
            }
        }
    }
}
