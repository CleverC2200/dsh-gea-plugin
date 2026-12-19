using System;
using System.Diagnostics;
using System.IO;

static class Update {
    static int Main(string[] args) {
        if (Environment.MachineName != "GEA-VM" || Environment.UserName != "GeaSetup" || args.Length != 1 ||
            (args[0] != "install" && args[0] != "repair")) return 5;
        string file = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "study.msi");
        string command = args[0] == "install" ? "/i" : "/fa";
        using (var msi = Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "msiexec.exe"),
            command+" \"" + file + "\" /qn /norestart") { UseShellExecute = false })) {
            return msi.WaitForExit(120000) ? msi.ExitCode : 1618;
        }
    }
}
