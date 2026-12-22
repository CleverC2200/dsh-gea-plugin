using System;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace GeaUpdate {
    public static class ReadinessChannel {
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool CancelIoEx(IntPtr handle, IntPtr overlapped);

        static void Wait(PipeStream pipe, IAsyncResult operation, Func<int> remaining, string stage, Action<string> record) {
            int budget = Math.Max(0, remaining());
            if (budget > 0 && operation.AsyncWaitHandle.WaitOne(budget)) return;
            record("readiness-" + stage + "-timeout retain-recovery");
            if (Environment.OSVersion.Platform == PlatformID.Win32NT)
                CancelIoEx(pipe.SafePipeHandle.DangerousGetHandle(), IntPtr.Zero);
            else pipe.Dispose();
            throw new TimeoutException();
        }

        public static bool WaitForReady(string version, Func<int, string> query, Func<int> remaining, Func<bool> exited, Action<string> record) {
            bool connected = false;
            while (!exited()) {
                int budget = remaining();
                if (budget <= 0) break;
                try {
                    string reply = query(Math.Min(connected ? 4000 : 180000, budget));
                    connected = true;
                    if (reply == "ready|" + version) return !exited() && remaining() > 0;
                } catch (TimeoutException) {
                    record("readiness-status-timeout");
                } catch (IOException ex) {
                    int code = ex.HResult & 0xffff;
                    if (!(ex is EndOfStreamException) && ex.HResult != unchecked((int)0x80131620) &&
                        code != 2 && code != 38 && code != 109 && code != 121 && code != 231 && code != 232 && code != 233 && code != 995) throw;
                    record("readiness-status-io " + ex.HResult);
                }
                int pause = Math.Min(250, remaining());
                if (pause <= 0) break;
                Thread.Sleep(pause);
            }
            return false;
        }

        public static void Send(PipeStream pipe, string request, Func<int> remaining, Action<string> record) {
            if (remaining() <= 0) throw new TimeoutException();
            byte[] bytes = Encoding.UTF8.GetBytes(request + "\n");
            record("readiness-write");
            var write = pipe.BeginWrite(bytes, 0, bytes.Length, null, null);
            Wait(pipe, write, remaining, "write", record);
            pipe.EndWrite(write);
        }

        public static string Exchange(PipeStream pipe, string request, Func<int> remaining, Action<string> record) {
            Send(pipe, request, remaining, record);
            return Read(pipe, remaining, record);
        }

        public static string Read(PipeStream pipe, Func<int> remaining, Action<string> record) {
            var buffer = new byte[1024];
            int count = 0;
            record("readiness-read");
            while (count < buffer.Length) {
                if (remaining() <= 0) throw new TimeoutException();
                var read = pipe.BeginRead(buffer, count, buffer.Length - count, null, null);
                Wait(pipe, read, remaining, "read", record);
                int received = pipe.EndRead(read);
                if (received == 0) throw new EndOfStreamException();
                count += received;
                if (Array.IndexOf(buffer, (byte)'\n', 0, count) >= 0) {
                    record("readiness-reply");
                    return Encoding.UTF8.GetString(buffer, 0, count).Trim();
                }
            }
            throw new InvalidDataException();
        }
    }
}
