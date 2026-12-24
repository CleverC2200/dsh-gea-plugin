using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;

namespace GeaDiagnostics {
    internal sealed class StartupLoad {
        [DllImport("kernel32.dll")]
        static extern bool GetSystemTimes(out long idle, out long kernel, out long user);
        [StructLayout(LayoutKind.Sequential)]
        struct Io { public ulong Reads, Writes, Other, ReadBytes, WriteBytes, OtherBytes; }
        [DllImport("kernel32.dll")]
        static extern bool GetProcessIoCounters(IntPtr handle, out Io counters);
        static readonly HashSet<string> Known = new HashSet<string>(new [] {
            "GEA Desktop","Synear GEA","Feishu","Lark","WorkBuddy","msedge","chrome","wps","et","DingTalk","WeChat","Weixin",
            "MsMpEng","360tray","360sd","360safe","360rp","HipsDaemon","HipsTray","System","explorer","SearchIndexer","WmiPrvSE"
        }, StringComparer.OrdinalIgnoreCase);
        readonly Stopwatch clock = Stopwatch.StartNew();
        Dictionary<int, Tuple<long,double>> previous = new Dictionary<int, Tuple<long,double>>();
        long lastIdle, lastTotal, lastMs;
        internal object Sample() {
            var at = DateTime.UtcNow;
            long now = clock.ElapsedMilliseconds, idle, kernel, user;
            double? systemCpu = null;
            if (GetSystemTimes(out idle, out kernel, out user)) {
                long total = kernel + user;
                if (lastTotal > 0 && total > lastTotal)
                    systemCpu = Math.Round(100.0 * (1.0 - (double)(idle-lastIdle)/(total-lastTotal)), 1);
                lastTotal = total; lastIdle = idle;
            }
            var current = new Dictionary<int, Tuple<long,double>>();
            var gea = new List<object>();
            var busy = new List<Tuple<double,object>>();
            int unavailable = 0, threads = 0;
            var processes = Process.GetProcesses();
            foreach (var process in processes) using (process) {
                try {
                    if (process.Id == 0) continue;
                    string name = process.ProcessName;
                    int count = process.Threads.Count;
                    threads += count;
                    long start = process.StartTime.ToUniversalTime().Ticks;
                    double ms = process.TotalProcessorTime.TotalMilliseconds;
                    current[process.Id] = Tuple.Create(start, ms);
                    Tuple<long,double> old;
                    double? cpu = null;
                    if (previous.TryGetValue(process.Id, out old) && old.Item1 == start && now > lastMs && ms >= old.Item2)
                        cpu = Math.Round(100 * (ms-old.Item2) / (now-lastMs) / Environment.ProcessorCount, 2);
                    var info = new { pid=process.Id, name=Known.Contains(name) ? name : "other", threads=count, cpuMs=ms, cpuPercent=cpu, workingBytes=process.WorkingSet64 };
                    if (name.Equals("GEA Desktop",StringComparison.OrdinalIgnoreCase) || name.Equals("Synear GEA",StringComparison.OrdinalIgnoreCase)) {
                        var times = new List<Tuple<int,double>>();
                        foreach (ProcessThread thread in process.Threads) using (thread) {
                            try { times.Add(Tuple.Create(thread.Id,thread.TotalProcessorTime.TotalMilliseconds)); }
                            catch (InvalidOperationException) {} catch (System.ComponentModel.Win32Exception) {}
                        }
                        Io io;
                        bool valid = GetProcessIoCounters(process.Handle,out io);
                        gea.Add(new { process=info, startedUtc=new DateTime(start, DateTimeKind.Utc).ToString("o"),
                            reads=valid ? (ulong?)io.Reads : null, readBytes=valid ? (ulong?)io.ReadBytes : null,
                            topThreads=times.OrderByDescending(t=>t.Item2).Take(5).Select(t=>new { tid=t.Item1,cpuMs=t.Item2 }).ToArray() });
                    } else if (cpu > 0) busy.Add(Tuple.Create(cpu.Value,(object)info));
                } catch (InvalidOperationException) { unavailable++; } catch (System.ComponentModel.Win32Exception) { unavailable++; } catch (NotSupportedException) { unavailable++; }
            }
            previous=current; lastMs=now;
            return new { timeUtc=at.ToString("o"), elapsedMs=now, systemCpuPercent=systemCpu, processCount=processes.Length,
                threadCount=threads, unavailable, gea, busiest=busy.OrderByDescending(t=>t.Item1).Take(8).Select(t=>t.Item2).ToArray() };
        }
        internal static object[] Trace(Action<string,int> progress, CancellationToken cancel, int seconds) {
            var load = new StartupLoad();
            var samples = new List<object>();
            do {
                cancel.ThrowIfCancellationRequested();
                int elapsed=(int)load.clock.Elapsed.TotalSeconds;
                progress("请正常启动 GEA，正在记录进程负载，剩余约 " + Math.Max(0, seconds-elapsed) + " 秒。", Math.Min(50, elapsed*50/seconds));
                samples.Add(load.Sample());
                if (elapsed >= seconds) break;
                cancel.WaitHandle.WaitOne(3000);
            } while (samples.Count < 64);
            return samples.ToArray();
        }
    }
}
