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

        public sealed class Broker : IDisposable {
            readonly NamedPipeServerStream pipe;
            readonly Thread thread;
            volatile bool stopping;
            public readonly string Name = "SynearGEABroker-" + Guid.NewGuid().ToString("N");
            public Broker(string dir, Action<string> record) {
                Interactive();
                pipe = new NamedPipeServerStream(Name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
                thread = new Thread(() => {
                    try {
                        while (true) {
                            pipe.WaitForConnection();
                            uint peer;
                            if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out peer) || !SameHelper(peer)) throw new InvalidDataException();
                            try {
                                var reader = new StreamReader(pipe, System.Text.Encoding.UTF8, false, 1024, true);
                                var writer = new StreamWriter(pipe, new System.Text.UTF8Encoding(false), 1024, true) { AutoFlush = true };
                                string command = reader.ReadLine();
                                int code;
                                try { code = command == "probe" ? Probe(dir, record) : command == "stop" ? Finish(dir, false, record) : 87; }
                                catch (Exception ex) { record("readiness-request-failed " + ex.GetType().Name); code = 1603; }
                                writer.WriteLine(code);
                                if (reader.ReadLine() != "ack") record("readiness-response-unconfirmed retain-recovery");
                            } catch (IOException) { record("readiness-client-disconnected"); }
                            finally { if (pipe.IsConnected) pipe.Disconnect(); }
                        }
                    } catch (Exception ex) { if (!stopping) record("readiness-broker-closed " + ex.GetType().Name); }
                });
                thread.IsBackground = true;
                thread.Start();
            }
            public void Dispose() { stopping = true; pipe.Dispose(); thread.Join(1000); }
        }

        public static int Request(string name, bool stop) {
            if (!System.Text.RegularExpressions.Regex.IsMatch(name, "^SynearGEABroker-[a-f0-9]{32}$")) return 1603;
            using (var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous)) {
                pipe.Connect(5000);
                uint peer;
                if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out peer) || !SameHelper(peer)) return 1603;
                var writer = new StreamWriter(pipe, new System.Text.UTF8Encoding(false), 1024, true) { AutoFlush = true };
                writer.WriteLine(stop ? "stop" : "probe");
                var reader = new StreamReader(pipe, System.Text.Encoding.UTF8, false, 1024, true);
                var pending = reader.ReadLineAsync();
                if (!pending.Wait(stop ? 25000 : 140000)) return 1603;
                int code = Int32.Parse(pending.Result);
                writer.WriteLine("ack");
                return code;
            }
        }

        static string[] State(string dir) {
            using (var key = Registry.CurrentUser.OpenSubKey(Key(dir))) {
                string value = key == null ? null : key.GetValue("Active") as string;
                if (value == null) return null;
                var parts = value.Split('|');
                Guid nonce;
                if (parts.Length != 6 || parts[0] != dir || String.IsNullOrEmpty(parts[1]) ||
                    !Guid.TryParseExact(parts[2], "N", out nonce)) throw new InvalidDataException();
                return parts;
            }
        }

        static Process Owner(string[] state, string dir) {
            int id = Int32.Parse(state[3]);
            long ticks = Int64.Parse(state[4]);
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

        static string Exchange(string[] state, string dir, string command, int timeout) {
            using (var owner = Owner(state, dir))
            using (var pipe = new NamedPipeClientStream(".", "SynearGEAReady-" + state[2], PipeDirection.InOut, PipeOptions.Asynchronous)) {
                pipe.Connect(timeout);
                uint peer;
                if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out peer) || peer != owner.Id)
                    throw new InvalidDataException();
                var bytes = System.Text.Encoding.UTF8.GetBytes(command + "|" + state[2] + "\n");
                pipe.Write(bytes, 0, bytes.Length);
                var buffer = new byte[1024];
                var result = pipe.BeginRead(buffer, 0, buffer.Length, null, null);
                if (!result.AsyncWaitHandle.WaitOne(timeout)) throw new TimeoutException();
                string response = System.Text.Encoding.UTF8.GetString(buffer, 0, pipe.EndRead(result)).Trim();
                if (response.IndexOf('\n') >= 0) throw new InvalidDataException();
                return response;
            }
        }

        public static bool Confirmed(string dir) { return Confirmed(dir, Payload.Version); }

        public static bool Confirmed(string dir, string version) {
            Interactive();
            var state = State(dir);
            if (state == null || state[1] != version || state[5] != "ready" && state[5] != "committed") return false;
            try { return Exchange(state, dir, "status", 3000) == "ready|" + version; }
            catch (ArgumentException) { return false; }
        }

        static void Children(int parent, List<Process> result, int depth) {
            if (depth > 8 || result.Count > 256) throw new InvalidDataException();
            using (var search = new ManagementObjectSearcher("SELECT ProcessId FROM Win32_Process WHERE ParentProcessId=" + parent)) {
                search.Options.Timeout = TimeSpan.FromSeconds(3);
                using (var rows = search.Get()) foreach (ManagementObject row in rows) using (row) {
                    Process child;
                    try { child = Process.GetProcessById(Convert.ToInt32(row["ProcessId"])); }
                    catch (ArgumentException) { continue; }
                    result.Add(child);
                    Children(child.Id, result, depth + 1);
                }
            }
        }

        public static int Finish(string dir, bool commit, Action<string> record) {
            var state = State(dir);
            if (state == null) return commit ? 1603 : 0;
            Interactive();
            if (!commit) {
                bool gone = false;
                try { using (var prior = Process.GetProcessById(Int32.Parse(state[3]))) gone = prior.HasExited || prior.StartTime.ToUniversalTime().Ticks != Int64.Parse(state[4]); }
                catch (ArgumentException) { gone = true; }
                if (gone) {
                    using (var key = Registry.CurrentUser.OpenSubKey(Key(dir), true)) if (key != null) key.DeleteValue("Active", false);
                    record("readiness-process-exited");
                    return 0;
                }
            }
            var children = new List<Process>();
            try {
                using (var owner = Owner(state, dir)) {
                    if (!commit) Children(owner.Id, children, 0);
                    string command = commit ? "commit" : "stop";
                    if (Exchange(state, dir, command, 5000) != command) return 1603;
                    var elapsed = Stopwatch.StartNew();
                    if (!commit && !owner.WaitForExit(15000)) return 1603;
                    foreach (var child in children)
                        if (!child.WaitForExit((int)Math.Max(0, 15000 - elapsed.ElapsedMilliseconds))) {
                            record("readiness-stop-unconfirmed retain-recovery");
                            return 1603;
                        }
                }
            } finally { foreach (var child in children) child.Dispose(); }
            using (var key = Registry.CurrentUser.OpenSubKey(Key(dir), true)) {
                if (key != null) {
                    if (commit) { state[5] = "committed"; key.SetValue("Active", String.Join("|", state)); key.Flush(); }
                    else key.DeleteValue("Active", false);
                }
            }
            record(commit ? "readiness-committed" : "readiness-stopped");
            return 0;
        }

        static readonly List<Process> lifetimes = new List<Process>();

        public static int Probe(string dir, Action<string> record) { return Probe(dir, Payload.Version, true, record); }

        public static int Probe(string dir, string version, bool updated, Action<string> record) {
            Interactive();
            using (var identity = WindowsIdentity.GetCurrent()) using (var current = Process.GetCurrentProcess()) {
                int elevation, type, needed;
                if (!GetTokenInformation(identity.Token, 20, out elevation, 4, out needed) ||
                    !GetTokenInformation(identity.Token, 18, out type, 4, out needed)) return 1603;
                record("readiness-origin elevation-" + elevation + " token-type-" + type + " session-" + current.SessionId);
            }
            var prior = State(dir);
            if (prior != null) {
                bool gone = false;
                try { using (var owner = Owner(prior, dir)) { } } catch (ArgumentException) { gone = true; }
                if (!gone) throw new InvalidDataException();
                using (var key = Registry.CurrentUser.OpenSubKey(Key(dir), true)) key.DeleteValue("Active", false);
            }
            string exe = Path.Combine(dir, "GEA Desktop.exe");
            foreach (var existing in Process.GetProcessesByName("GEA Desktop")) using (existing)
                if (String.Equals(existing.MainModule.FileName, exe, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("GEA_INSTALL_PREVIOUS_PROCESS_RUNNING");
            string nonce = Guid.NewGuid().ToString("N");
            var start = new ProcessStartInfo(exe, updated ? "--updated" : "") { UseShellExecute = false, WorkingDirectory = dir, RedirectStandardInput = true };
            start.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
            start.EnvironmentVariables["GEA_INSTALL_READINESS"] = nonce;
            var process = Process.Start(start);
            lifetimes.Add(process);
            {
                string value = dir + "|" + version + "|" + nonce + "|" + process.Id + "|" + process.StartTime.ToUniversalTime().Ticks;
                using (var key = Registry.CurrentUser.CreateSubKey(Key(dir))) { key.SetValue("Active", value + "|starting"); key.Flush(); }
                var timer = Stopwatch.StartNew();
                try {
                    while (timer.Elapsed < TimeSpan.FromSeconds(120) && !process.HasExited) {
                        try {
                            if (Exchange(State(dir), dir, "status", 1000) == "ready|" + version) {
                                using (var key = Registry.CurrentUser.OpenSubKey(Key(dir), true)) { key.SetValue("Active", value + "|ready"); key.Flush(); }
                                record("readiness-observed");
                                return 0;
                            }
                        } catch (TimeoutException) { }
                        Thread.Sleep(250);
                    }
                    record("readiness-failed retain-recovery");
                    return 1603;
                } finally {
                    if (State(dir)[5] != "ready") {
                        try { Finish(dir, false, record); }
                        catch (Exception) { record("readiness-stop-unconfirmed retain-recovery"); }
                    }
                }
            }
        }
    }
}
