$ErrorActionPreference='Stop'
$fixtureSource=@'
using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Threading;
public static class ReadinessChannelFixture {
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
    [ReadinessChannelFixture]::Run('backpressure')
    [ReadinessChannelFixture]::Run('silent')
    [ReadinessChannelFixture]::Run('responsive')
} finally { Remove-Item $fixtureDirectory -Recurse -Force }
