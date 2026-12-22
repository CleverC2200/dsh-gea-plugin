$ErrorActionPreference='Stop'
$fixtureSource=@'
using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Threading;
public static class ReadinessChannelFixture {
    public static void Startup() {
        int attempts = 0;
        bool ready = GeaUpdate.ReadinessChannel.WaitForReady("candidate", timeout => {
            if (timeout != (attempts >= 4 ? 4000 : 5000)) throw new Exception("status timeout");
            switch (++attempts) {
                case 1: throw new TimeoutException();
                case 2: throw new IOException("pipe busy", unchecked((int)0x800700E7));
                case 3: throw new EndOfStreamException();
                case 4: return "starting";
                case 5: return "ready|other";
                default: return "ready|candidate";
            }
        }, () => 5000, () => attempts > 6, stage => {});
        if (!ready || attempts != 6) throw new Exception("lost startup after disconnect");
        if (!GeaUpdate.ReadinessChannel.WaitForReady("candidate", timeout => {
            if (timeout != 180000) throw new Exception("unbounded first response");
            return "ready|candidate";
        }, () => 245000, () => false, stage => {})) throw new Exception("initial response");
        int budget = 15;
        if (GeaUpdate.ReadinessChannel.WaitForReady("candidate", timeout => {
            if (timeout > 15) throw new Exception("deadline");
            budget = 0;
            throw new IOException("disconnected");
        }, () => budget, () => false, stage => {})) throw new Exception("deadline accepted");
        bool exited = false;
        if (GeaUpdate.ReadinessChannel.WaitForReady("candidate", timeout => {
            exited = true;
            return "ready|candidate";
        }, () => 5000, () => exited, stage => {})) throw new Exception("exit accepted");
        foreach (Exception failure in new Exception[] { new InvalidDataException(), new UnauthorizedAccessException(),
            new IOException("denied", unchecked((int)0x80070005)), new IOException("disk", unchecked((int)0x80070070)) }) {
            int calls = 0;
            try {
                GeaUpdate.ReadinessChannel.WaitForReady("candidate", timeout => {
                    calls++;
                    throw failure;
                }, () => 5000, () => calls > 0, stage => {});
            } catch (Exception ex) {
                if (ex == failure && calls == 1) continue;
                throw;
            }
            throw new Exception("non-transport failure ignored");
        }
        Console.WriteLine("bounded startup retry and rejection controls passed");
    }
    public static void Run(string mode) {
        string name="gr"+Guid.NewGuid().ToString("N").Substring(0,8);
        using (var stopped=new ManualResetEvent(false))
        using (var server=new NamedPipeServerStream(name,PipeDirection.InOut,1,PipeTransmissionMode.Byte,PipeOptions.Asynchronous,4096,4096)) {
            var thread=new Thread(() => {
                try {
                    server.WaitForConnection();
                    if (mode == "backpressure") { stopped.WaitOne(1500); return; }
                    new StreamReader(server).ReadLine();
                    if (mode == "silent") { stopped.WaitOne(1500); return; }
                    if (mode == "initializing") Thread.Sleep(4500);
                    byte[] response=System.Text.Encoding.UTF8.GetBytes("ready|candidate\n");
                    server.Write(response,0,response.Length);
                    stopped.WaitOne(1500);
                } catch (IOException) { } catch (ObjectDisposedException) { }
                finally { server.Dispose(); }
            });
            thread.IsBackground=true;
            thread.Start();
            using (var client=new NamedPipeClientStream(".",name,PipeDirection.InOut,PipeOptions.Asynchronous)) {
                client.Connect(1000);
                var elapsed=Stopwatch.StartNew();
                if (mode == "initializing") {
                    int queries = 0;
                    try {
                        bool ready = GeaUpdate.ReadinessChannel.WaitForReady("candidate", timeout => {
                            queries++;
                            return GeaUpdate.ReadinessChannel.Exchange(client,"status",()=>timeout-(int)elapsed.ElapsedMilliseconds,stage=>{});
                        }, () => 8000-(int)elapsed.ElapsedMilliseconds, () => queries > 1, stage => {});
                        if (!ready || queries != 1) throw new Exception("abandoned live startup pipe");
                        Console.WriteLine("initializing: one query elapsed-"+elapsed.ElapsedMilliseconds);
                    } finally { stopped.Set(); thread.Join(1000); }
                    return;
                }
                bool timedOut=false;
                string response=null;
                try {
                    response=GeaUpdate.ReadinessChannel.Exchange(client,mode == "backpressure" ? new string('x',8388608) : "status",()=>200-(int)elapsed.ElapsedMilliseconds,stage=>{});
                } catch (TimeoutException) { timedOut=true; }
                finally { stopped.Set(); thread.Join(1000); }
                if (mode == "responsive" && (timedOut || response != "ready|candidate")) throw new Exception("Responsive readiness pipe failed");
                if (mode != "responsive" && (!timedOut || elapsed.ElapsedMilliseconds > 1200)) throw new Exception("Readiness pipe exceeded shared deadline");
                Console.WriteLine(mode+": elapsed-"+elapsed.ElapsedMilliseconds+" timeout-"+timedOut);
            }
        }
    }
}
'@
$fixtureDirectory=[IO.Directory]::CreateTempSubdirectory('gea-channel-test-').FullName
try {
    $fixturePath=Join-Path $fixtureDirectory 'fixture.cs'
    [IO.File]::WriteAllText($fixturePath,$fixtureSource)
    Add-Type -Path @((Join-Path $PSScriptRoot '../../desktop/build/ReadinessChannel.cs'),$fixturePath) -CompilerOptions '/langversion:5'
    [ReadinessChannelFixture]::Startup()
    [ReadinessChannelFixture]::Run('backpressure')
    [ReadinessChannelFixture]::Run('silent')
    [ReadinessChannelFixture]::Run('responsive')
    [ReadinessChannelFixture]::Run('initializing')
} finally { Remove-Item $fixtureDirectory -Recurse -Force }
