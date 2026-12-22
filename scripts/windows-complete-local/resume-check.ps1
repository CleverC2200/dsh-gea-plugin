param([ValidateSet('prepare','exercise')][string]$Step, $SignedCandidate, [hashtable]$Interruption)
$ErrorActionPreference='Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$IsWindows -or $env:GITHUB_REF_NAME -ne 'codex/gea-360-signed-1215' -or
    $env:GITHUB_REPOSITORY -ne 'CleverC2200/dsh-gea-plugin' -or $env:GITHUB_EVENT_NAME -ne 'workflow_dispatch' -or $env:GITHUB_ACTOR -ne 'CleverC2200' -or
    $env:CASE -notin 'full','small','committed','rollback','logon' -or ($env:CASE -eq 'full') -ne [bool]$SignedCandidate) { throw 'Dedicated Windows runner required' }
$dest='D:\GEA'
if ($Step -eq "prepare" -and !$SignedCandidate -and (Test-Path $dest)) { throw 'Target occupied' }
$main="$dest\GEA Desktop.exe"
$asar="$dest\resources\app.asar"
$log=Join-Path $env:GITHUB_WORKSPACE 'resume.jsonl'
function Record($action,$data) {
    $entry=[ordered]@{time=[datetime]::UtcNow.ToString('o');action=$action;data=$data}
    $line=$entry | ConvertTo-Json -Depth 8 -Compress
    Write-Host $line
    Add-Content -LiteralPath $log -Value $line
}
function Package($version) {
    $row=Get-Content "$PSScriptRoot/windows-predecessors.json" -Raw | ConvertFrom-Json | Where-Object version -eq $version
    if (!$row) {throw 'Missing version'}
    $name="Synear-GEA-$version-win-x64-signed.exe"
    $path=Join-Path $env:RUNNER_TEMP $name
    if (!(Test-Path -LiteralPath $path)) {
        curl.exe --fail --silent --show-error --max-time 240 --retry 3 --retry-all-errors -o $path $row.url
        if ($LASTEXITCODE) {throw 'Download failed'}
    }
    if ((Get-FileHash $path).Hash -ne $row.sha256) {throw 'Package identity mismatch'}
    $signature=Get-AuthenticodeSignature -LiteralPath $path
    if ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate) {throw 'Invalid baseline signature'}
    Record package @{version=$version;sha256=$row.sha256;signature=[string]$signature.Status}
    return $path
}
function State {
    $items=foreach ($d in Get-ChildItem D:\ -Directory -Filter 'GEA*' | Where-Object Name -Match '^GEA($|\.(old|new)-\{)') {
        [ordered]@{name=$d.Name;main=[IO.File]::Exists("$d\GEA Desktop.exe");asar=[IO.File]::Exists("$d\resources\app.asar");tail=[IO.File]::Exists("$d\vulkan-1.dll");uninstaller=[IO.File]::Exists("$d\Uninstall GEA Desktop.exe");license=[IO.File]::Exists("$d\7zip-installer-LICENSE.txt")}
    }
    return @{dirs=@($items);hash=if(Test-Path $asar){(Get-FileHash $asar).Hash};launch=@(Get-Process 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object Path -eq $main).Count}
}
function InstallBase($path) {
    $p=Start-Process -FilePath $path -ArgumentList "/S /D=$dest" -PassThru
    if (!$p.WaitForExit(300000) -or $p.ExitCode -ne 0 -or !(Test-Path $asar)) { throw 'Baseline failed' }
    Record baseline (State)
}
$version=if ($SignedCandidate) { $SignedCandidate.version } else { '0.2.0-rc.2.20261215.913' }
$journal=Join-Path $env:TEMP "Synear-GEA-$version.log"
$events=Join-Path $env:TEMP "Synear-GEA-$version-recovery.log"
$setup=if ($SignedCandidate) {
    Assert-GeaSignedInput $SignedCandidate
    $path=Join-Path $env:RUNNER_TEMP "gea-updates\$version\artifacts\$($SignedCandidate.artifact)"
    if ((Get-FileHash $path).Hash -ne $SignedCandidate.sha256) {throw 'Candidate identity mismatch'}
    $path
} else {Join-Path $PWD 'candidate\replay.exe'}
$registry='HKCU:\Software\Synear GEA\Installer'
$compilerPath=Join-Path $dest 'd3dcompiler_47.dll'
$compilerDigest='A05F99734F7C4822FEFC12B367AF21FD0976ED6608752FB1E1E80B6ECE7ECBBB'
function AssertPreservedRuntime {
    $file=Get-Item -LiteralPath $compilerPath
    if ($file.LastWriteTimeUtc -ne [datetime]::new(2020,1,2,3,4,6,[DateTimeKind]::Utc) -or
        (Get-FileHash $compilerPath).Hash -ne $compilerDigest) { throw 'Unchanged runtime was replaced' }
    Record runtime-preserved @{originalTimestamp=$true;sha256=$compilerDigest}
}
function SmallPayload {
    $null=New-Item -Type Directory 'payload/resources'
    @'
using System;
using System.Windows.Forms;
class Desktop {
    [STAThread] static void Main(string[] args) {
        if (args.Length > 0 && args[0] == "dsh-desktop-host/lib/index.js") {
            System.Diagnostics.Process.GetProcessById(Int32.Parse(args[1])).WaitForExit();
            return;
        }
        var current=System.Diagnostics.Process.GetCurrentProcess();
        if (Environment.GetEnvironmentVariable("GEA_INSTALL_READINESS") == null &&
            System.IO.File.Exists(System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Synear-GEA-pending-installation.json"))) {
            var command = new System.Diagnostics.ProcessStartInfo(@"@NODE_PATH@", "\"" + @"@STARTUP_SCRIPT@" + "\" \"" + Application.ExecutablePath + "\" " + current.Id + " \"" + @"@READINESS_MODULE@" + "\"") { UseShellExecute = false };
            using (var handoff = System.Diagnostics.Process.Start(command)) {
                if (!handoff.WaitForExit(60000)) { Environment.Exit(1618); return; }
                if (handoff.ExitCode != 0) Environment.Exit(handoff.ExitCode);
            }
            return;
        }
        System.Diagnostics.Process host=null;
        if (@HOST_ENABLED@) host=System.Diagnostics.Process.Start(Application.ExecutablePath, "dsh-desktop-host/lib/index.js " + current.Id);
        var form = new Form { Text = String.Join(" ", args) + " Ready" };
        string nonce = Environment.GetEnvironmentVariable("GEA_INSTALL_READINESS");
        if (nonce != null) {
            int committed=0;
            var lifetime = new System.Threading.Thread(() => {
                try { Console.In.ReadLine(); if (System.Threading.Thread.VolatileRead(ref committed) == 0) form.BeginInvoke(new Action(() => Application.Exit())); } catch { }
            });
            lifetime.IsBackground=true;
            var worker = new System.Threading.Thread(() => {
                try {
                    using (var pipe = new System.IO.Pipes.NamedPipeServerStream("SynearGEAReady-"+nonce, System.IO.Pipes.PipeDirection.InOut)) {
                        while (true) {
                            pipe.WaitForConnection();
                            var reader = new System.IO.StreamReader(pipe, System.Text.Encoding.UTF8, false, 1024, true);
                            var writer = new System.IO.StreamWriter(pipe, new System.Text.UTF8Encoding(false), 1024, true) { AutoFlush = true };
                            string command = reader.ReadLine();
                            if (command == "status|"+nonce) writer.WriteLine(form.Visible && host != null && !host.HasExited ? "ready|@DESKTOP_VERSION@|ack" : "starting|ack");
                            else if (command == "commit|"+nonce) { System.Threading.Interlocked.Exchange(ref committed,1); writer.WriteLine("commit|ack"); }
                            else if (command == "stop|"+nonce) {
                                writer.WriteLine("stop|ack");
                                try { reader.ReadLine(); } finally { form.BeginInvoke(new Action(() => Application.Exit())); }
                                break;
                            }
                            reader.ReadLine();
                            pipe.Disconnect();
                        }
                    }
                } catch { }
            });
            worker.IsBackground = true;
            form.Shown += (sender, evt) => { if (!@PAGE_ENABLED@) form.Hide(); worker.Start(); lifetime.Start(); };
        }
        Application.Run(form);
    }
}
'@ | Set-Content fixture.cs
    $source=Get-Content fixture.cs -Raw
    $source.Replace('@NODE_PATH@',((Get-Command node).Source.Replace('"','""'))).Replace('@STARTUP_SCRIPT@',((Join-Path $PWD 'startup-recovery-fixture.cjs').Replace('"','""'))).Replace('@READINESS_MODULE@',((Join-Path $PSScriptRoot '../../desktop/installation-readiness.cjs').Replace('"','""'))) | Set-Content fixture.cs
    (Get-Content fixture.cs -Raw).Replace('@HOST_ENABLED@','true').Replace('@PAGE_ENABLED@','true').Replace('@DESKTOP_VERSION@',$version) | Set-Content initial-fixture.cs
    & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe '/out:payload\GEA Desktop.exe' /r:System.Windows.Forms.dll initial-fixture.cs
    if ($LASTEXITCODE) { throw 'Window fixture' }
    Set-Content payload/resources/app.asar 'test'
    Set-Content payload/version 'marker'
    if ($env:CASE -eq 'small') { [IO.File]::WriteAllText((Join-Path $PWD 'payload/old-managed-only.dll'), 'managed predecessor') }
    if ((Get-FileHash $compilerPath).Hash -ne $compilerDigest) { throw 'Unexpected baseline compiler' }
    Copy-Item -LiteralPath $compilerPath -Destination payload
    [IO.File]::SetLastWriteTimeUtc($compilerPath,[datetime]::new(2020,1,2,3,4,6,[DateTimeKind]::Utc))
}
if ($Step -eq 'prepare') {
    if ($SignedCandidate) {
        if (!(Test-Path $asar) -or (Get-FileHash $asar).Hash -ne $report.stages['verify-old'].appAsarSha256) { throw 'Baseline changed' }
        Record candidate @{source=$SignedCandidate.source;version=$version;sha256=$SignedCandidate.sha256}
    } else {
        $old=Package '0.2.0-rc.2.20261211.2'
        $new=Package '0.2.0-rc.2.20261214.1'
        if ($env:CASE -eq 'rollback') { & "$PSScriptRoot/360-managed-inventory.ps1" }
        InstallBase $old
        SmallPayload
        Record build-start (Get-PSDrive D).Free
        node "$PSScriptRoot/resume-check.mjs" $old $new
        if ($LASTEXITCODE) {throw 'Package failed'}
        if ($env:CASE -eq 'small') {
            Remove-Item -LiteralPath 'payload/old-managed-only.dll'
            node "$PSScriptRoot/resume-check.mjs" $old $new rollback-next
            if ($LASTEXITCODE) {throw 'Rollback successor package failed'}
            node "$PSScriptRoot/resume-check.mjs" $old $new next
            if ($LASTEXITCODE) {throw 'Successor package failed'}
            foreach($fault in 'host-next','page-next','version-next') {
                node "$PSScriptRoot/resume-check.mjs" $old $new $fault
                if ($LASTEXITCODE) {throw 'Readiness fault package failed'}
            }
        }
        if ($env:CASE -eq 'logon') {
            foreach ($fixture in 'reboot-3010','reboot-1641','reboot-native') {
                node "$PSScriptRoot/resume-check.mjs" $old $new $fixture
                if ($LASTEXITCODE) { throw 'Controlled reboot package failed' }
            }
        }
        Record build-end @{wrap=(Get-FileHash $setup).Hash;free=(Get-PSDrive D).Free}
        AssertPreservedRuntime
    }
    foreach($i in 1..3){
        $dir="$dest.new-{$([guid]::NewGuid())}"
        New-Item -ItemType Directory "$dir\resources" | Out-Null
        Copy-Item $main "$dir\GEA Desktop.exe"
        Copy-Item $asar "$dir\resources\app.asar"
        if ($i -eq 2) {Copy-Item "$dest\7zip-installer-LICENSE.txt" $dir}
    }
    return
}
$baseline=(Get-FileHash $asar).Hash
$expected=if ($SignedCandidate) { $SignedCandidate.asarHash } else { (Get-FileHash 'payload/resources/app.asar').Hash }
$pending='HKCU:\Software\Synear GEA\PendingUpdate'
$login='HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce'
$key='!Synear GEA Update'
function Command {
    if (Test-Path -LiteralPath $login) {
        $entry=Get-Item -LiteralPath $login
        try { return $entry.GetValue($key) } finally { $entry.Close() }
    }
}
function Until($name,[scriptblock]$check,[int]$seconds) {
    $end=(Get-Date).AddSeconds($seconds)
    do {
        if (& $check) {return}
        Start-Sleep -Milliseconds 100
    }while((Get-Date) -lt $end)
    throw "Timeout $name"
}
function ChildOf($owner,$name) {
    Get-CimInstance Win32_Process -Filter "Name='$name' AND ParentProcessId=$($owner.Id)" | Select-Object -First 1
}
function WaitChild($owner,$name) {
    . (Join-Path $PSScriptRoot '360-recovery-process.ps1')
    Wait-GeaRecoveryChild $owner $name { param($parent,$childName) ChildOf $parent $childName }
}
function StartUpdate {
    if ($SignedCandidate) { return Start-GeaResumeInstaller $setup $Interruption }
    Start-Process $setup -ArgumentList '--updated /S --force-run' -PassThru
}
function WaitArmed {
    . (Join-Path $PSScriptRoot '360-update.ps1')
    Until 'startup entry and recovery log' {
        $state=Get-ItemProperty -LiteralPath $pending -ErrorAction SilentlyContinue
        if (!$state -or !$state.RecoverySource -or $state.Source -ne $setup) { return $false }
        if ((Get-FileHash $state.RecoverySource).Hash -ne (Get-FileHash $setup).Hash) { throw 'Retained startup source changed' }
        Test-GeaRecoveryArmed (Command) ('"'+$state.RecoverySource+'" /S --gea-resume') $events
    } 40
}
function ResumeAfterLogon {
    . (Join-Path $PSScriptRoot '360-recovery-log.ps1')
    $cmd=Command
    $state=Get-ItemProperty $pending
    if ($cmd -ne ('"'+$state.RecoverySource+'" /S --gea-resume') -or
        (Get-FileHash $state.RecoverySource).Hash -ne (Get-FileHash $setup).Hash) {throw 'unexpected logon command'}
    $offset=Get-GeaRecoveryLogOffset $events
    Record logon-command @{action='windows-startup';sourcePresent=(Test-Path $setup);recoveryLogOffset=$offset}
    $dispatcher=Start-Process -FilePath "$env:SystemRoot\System32\runonce.exe" -ArgumentList '/AlternateShellStartup' -PassThru
    Until 'Windows dispatched recovery' { (Get-GeaRecoveryAttempt $events $offset).Resumed } 120
    Until 'recovery result' { (Get-GeaRecoveryAttempt $events $offset).Completed } 1000
    $attempt=Get-GeaRecoveryAttempt $events $offset
    Record recovery-attempt @{offset=$offset;resumed=$attempt.Resumed;completed=$attempt.Completed;code=$attempt.Code;failure=$attempt.Failure}
    if (!$attempt.Resumed -or !$attempt.Completed -or !$attempt.Succeeded) {throw 'Recovery failed'}
    Until 'Windows consumed login entry' { !(Command) } 90
    if(!$dispatcher.WaitForExit(30000)) { throw 'Windows startup dispatcher is unresolved; do not dispatch another recovery' }
    Record windows-dispatch @{started=$true;removed=!(Command);exited=$dispatcher.HasExited}
}
function AssertHost([int]$ExpectedPid) {
    Until 'desktop host' {
        $desktop=@(Get-Process 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $main -and $_.MainWindowHandle -ne 0})
        if ($desktop.Count -ne 1 -or ($ExpectedPid -and $desktop[0].Id -ne $ExpectedPid)) {return $false}
        $children=Get-CimInstance Win32_Process -Filter "ParentProcessId=$($desktop[0].Id)"
        return @($children | Where-Object CommandLine -Match 'dsh-desktop-host[\\/]lib[\\/]index.js').Count -eq 1
    } 120
    Record desktop-host @{visible=$true;host=$true}
}
function AssertApp($phase, [switch]$CoordinatorDraft) {
    if ($env:CASE -eq 'full') { AssertHost }
    Until 'visible GEA' { @(Get-Process 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $main -and $_.MainWindowHandle -ne 0}).Count -eq 1 } 120
    $snap=State
    $snap.version=(Get-ItemProperty $registry).Version
    $snap.pending=Test-Path $pending
    $snap.updated=@(Get-CimInstance Win32_Process -Filter "Name='GEA Desktop.exe'" | Where-Object { $_.ExecutablePath -eq $main -and $_.CommandLine -match '(?:^|\s)--updated(?:\s|$)' }).Count
    if ($snap.updated -ne 1) {throw 'Expected one automatically relaunched process'}
    $snap.autorun=[bool](Command)
    Record $phase $snap
    if ($snap.pending -or $snap.autorun -or $snap.version -ne $version -or $snap.hash -ne $expected) { throw "incomplete $phase" }
    if ($SignedCandidate) {
        node "$PSScriptRoot/360-msi.mjs" verify $SignedCandidate.version $SignedCandidate.inventorySha256
    } else {
        AssertPreservedRuntime
        if ($CoordinatorDraft) {
            node "$PSScriptRoot/resume-check.mjs" verify-coordinator
        } else {
            node "$PSScriptRoot/resume-check.mjs" verify
        }
    }
    if ($LASTEXITCODE) {throw 'payload changed'}
}
function CloseSample([switch]$Previous) {
    $windows=@(Get-Process 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $main -and $_.MainWindowHandle -ne 0})
    $title=if ($Previous) { ' Ready' } else { '--updated Ready' }
    if ($windows.Count -ne 1 -or $windows[0].MainWindowTitle -cne $title) {throw 'Unexpected sample window'}
    $null=$windows[0].CloseMainWindow()
    if (!$windows[0].WaitForExit(10000)) {throw 'Sample remained open'}
}
function TestSystemCompiler {
    . (Join-Path $PSScriptRoot '360-source.ps1')
    $msi=Join-Path $PWD "candidate\Synear-GEA-$version.msi"
    $uninstall=Start-Process "$env:SystemRoot\System32\msiexec.exe" -ArgumentList "/x `"$msi`" /qn /norestart" -PassThru
    if (!$uninstall.WaitForExit(180000) -or $uninstall.ExitCode -ne 0 -or (Test-Path $main)) {throw 'Bundled fixture uninstall failed'}
    Record system-compiler-input (Get-GeaCompilerIdentity (Join-Path ([Environment]::SystemDirectory) 'd3dcompiler_47.dll'))
    $target='D:\GEA Fresh'
    if (Test-Path -LiteralPath $target) {throw 'System fixture occupied'}
    foreach ($mode in 'fresh','repair','upgrade') {
        if ($mode -eq 'upgrade') {
            $userDirectory=Join-Path $target 'AppData'
            if (Test-Path $userDirectory) { throw 'Occupied synthetic user data directory' }
            $null=New-Item -ItemType Directory $userDirectory
            [IO.File]::WriteAllText((Join-Path $userDirectory 'synthetic-draft.txt'), 'original user draft')
            [IO.File]::WriteAllText((Join-Path $target 'synthetic-user-note.txt'), 'original user note')
        }
        $package=if ($mode -eq 'upgrade') {Join-Path $PWD 'successor\replay.exe'} else {$setup}
        $expectedVersion=if ($mode -eq 'upgrade') { '0.2.0-rc.2.20261215.914' } else { $version }
        $phaseRecovery=Join-Path $env:TEMP "Synear-GEA-$expectedVersion-recovery.log"
        $phaseJournal=Join-Path $env:TEMP "Synear-GEA-$expectedVersion.log"
        $offset=if (Test-Path $phaseRecovery) { @(Get-Content -LiteralPath $phaseRecovery).Count } else { 0 }
        $finished=$false
        $proc=$null
        Record system-compiler-start @{phase=$mode;version=$expectedVersion}
        try {
            $proc=Start-Process $package -ArgumentList "/S /D=$target" -PassThru
            $finished=$proc.WaitForExit(180000)
            if (!$finished -or $proc.ExitCode -ne 0) {throw "System fixture $mode failed $($proc.ExitCode)"}
        } finally {
            Record system-compiler-result @{phase=$mode;version=$expectedVersion;exited=$finished;exitCode=if($finished){$proc.ExitCode}else{$null};localCompilerPresent=(Test-Path "$target\d3dcompiler_47.dll")}
            if (Test-Path $phaseRecovery) {
                Get-Content -LiteralPath $phaseRecovery | Select-Object -Skip $offset | ForEach-Object {
                    if ($_ -match '^[0-9T:.Z-]+ [a-zA-Z0-9. -]+$') { Record system-compiler-recovery @{phase=$mode;version=$expectedVersion;event=$_} }
                }
            }
            if (Test-Path $phaseJournal) {
                Select-String -LiteralPath $phaseJournal -Pattern 'MainEngineThread is returning (\d+)' | ForEach-Object {
                    Record system-compiler-msi @{phase=$mode;version=$expectedVersion;code=$_.Matches[0].Groups[1].Value}
                }
            }
        }
        $compiler=Assert-GeaSystemCompiler $target
        if (!(Test-Path "$target\version") -or (Get-FileHash "$target\resources\app.asar").Hash -ne $expected) {throw 'Broken system fixture'}
        $compiler.versionInstalled=(Get-ItemProperty $registry).Version
        $expectedVersion=if ($mode -eq 'upgrade') { '0.2.0-rc.2.20261215.914' } else { $version }
        if ($compiler.versionInstalled -ne $expectedVersion) { throw 'Unexpected system fixture version' }
        if ($mode -eq 'upgrade') {
            if ([IO.File]::ReadAllText((Join-Path $target 'AppData/synthetic-draft.txt')) -ne 'original user draft' -or
                [IO.File]::ReadAllText((Join-Path $target 'synthetic-user-note.txt')) -ne 'original user note') { throw 'System upgrade changed non-managed user data' }
            $compiler.userDataPreserved=$true
        }
        Record "system-compiler-$mode" $compiler
        $windows=@(Get-Process 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq "$target\GEA Desktop.exe" -and $_.MainWindowHandle -ne 0})
        if ($windows.Count -ne 1 -or $windows[0].MainWindowTitle -cne '--updated Ready') {throw 'System fixture candidate not ready'}
        $null=$windows[0].CloseMainWindow()
        if (!$windows[0].WaitForExit(15000)) {throw 'System fixture candidate remained open'}
        Record system-compiler-window @{phase=$mode;version=$expectedVersion;pid=$windows[0].Id;closed=$true}
        if ($mode -eq 'fresh') { Remove-Item -LiteralPath "$target\version" -Force }
    }
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class GeaShaderFixture {
    [DllImport("d3dcompiler_47.dll", ExactSpelling=true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    static extern int D3DCompile(byte[] input, UIntPtr size, string name, IntPtr macros, IntPtr include,
        string entry, string target, uint flags, uint effectFlags, out IntPtr output, out IntPtr error);
    public static void Compile() {
        byte[] shader = System.Text.Encoding.ASCII.GetBytes("float4 main() : SV_Target { return float4(1,0,0,1); }");
        IntPtr result, error;
        int code = D3DCompile(shader, (UIntPtr)shader.Length, null, IntPtr.Zero, IntPtr.Zero,
            "main", "ps_5_0", 0, 0, out result, out error);
        if (result != IntPtr.Zero) Marshal.Release(result);
        if (error != IntPtr.Zero) Marshal.Release(error);
        if (code != 0 || result == IntPtr.Zero) throw new InvalidOperationException();
    }
}
'@
    [GeaShaderFixture]::Compile()
    Record system-shader-compiled @{status='passed'}
}

function GetMsiProducts {
    if (!('Gea.ReadinessProductLookup' -as [type])) {
        Add-Type -Namespace Gea -Name ReadinessProductLookup -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("msi.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode, ExactSpelling=true)]
public static extern uint MsiEnumRelatedProductsW(string code, uint reserved, uint index, System.Text.StringBuilder product);
[System.Runtime.InteropServices.DllImport("msi.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode, ExactSpelling=true)]
public static extern int MsiQueryProductStateW(string product);
[System.Runtime.InteropServices.DllImport("msi.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode, ExactSpelling=true)]
public static extern uint MsiGetProductInfoW(string product, string property, System.Text.StringBuilder value, ref uint length);
'@
    }
    for ($i=0; $i -lt 256; $i++) {
        $product=[Text.StringBuilder]::new(39)
        $code=[Gea.ReadinessProductLookup]::MsiEnumRelatedProductsW('{7E98AC80-167F-59F5-BF5A-36E69C34FFED}',0,$i,$product)
        if ($code -eq 259) { return }
        if ($code -ne 0) { throw 'Cannot enumerate real MSI products' }
        $value=[Text.StringBuilder]::new(256)
        [uint32]$length=256
        if ([Gea.ReadinessProductLookup]::MsiGetProductInfoW($product.ToString(),'VersionString',$value,[ref]$length) -ne 0) { throw 'Cannot query real MSI version' }
        [ordered]@{productCode=$product.ToString();state=[Gea.ReadinessProductLookup]::MsiQueryProductStateW($product.ToString());version=$value.ToString()}
    }
    throw 'Too many related products'
}
function TestManagedPredecessorRollback($Folder = 'successor-rollback', $Fault = 'candidate-cannot-start', [bool]$BreakOldManaged = $true) {
    $oldOnly=Join-Path $dest 'old-managed-only.dll'
    if ([IO.File]::ReadAllText($oldOnly) -ne 'managed predecessor') { throw 'Missing managed predecessor fixture' }
    $draft=Join-Path $dest 'synthetic-draft.txt'
    $history=Join-Path $dest 'synthetic-history.json'
    if ((Test-Path $draft) -or (Test-Path $history)) { throw 'Occupied synthetic data fixture' }
    [IO.File]::WriteAllText($draft,'original draft')
    [IO.File]::WriteAllText($history,'original history')
    $desk=Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Synear GEA.lnk'
    $shortcutHash=(Get-FileHash $desk).Hash
    $oldMsi=@(GetMsiProducts)
    if ($oldMsi.Count -ne 1 -or $oldMsi[0].state -ne 5) { throw 'Expected real installed predecessor MSI' }
    $previousExeHash=(Get-FileHash $main).Hash
    $previousAsarHash=(Get-FileHash $asar).Hash
    $failedPackage=Join-Path $PWD "$Folder/replay.exe"
    $failedHelper=Join-Path $PWD "$Folder/GEA-Recovery.exe"
    if ($BreakOldManaged) {
        if (Get-ItemProperty 'HKCU:\Software\Synear GEA\InstallerRollback' -Name Active -ErrorAction SilentlyContinue) { throw 'Occupied tampering transaction' }
        $original=[IO.File]::ReadAllBytes($oldOnly)
        $metadata=Get-Item -LiteralPath $oldOnly
        $attributes=$metadata.Attributes
        $timestamp=$metadata.LastWriteTimeUtc
        $changed=[byte[]]$original.Clone()
        $changed[0]=$changed[0]-bxor 1
        try {
            [IO.File]::SetAttributes($oldOnly,($attributes-band (-bnot [IO.FileAttributes]::ReadOnly)))
            [IO.File]::WriteAllBytes($oldOnly,$changed)
            [IO.File]::SetLastWriteTimeUtc($oldOnly,$timestamp)
            [IO.File]::SetAttributes($oldOnly,$attributes)
            $denied=Start-Process $failedHelper -ArgumentList "`"$failedPackage`" `"$dest`" protect" -PassThru
            if (!$denied.WaitForExit(180000) -or $denied.ExitCode -ne 1603) { throw 'Tampered old-only DLL was accepted for backup' }
            if (Get-ItemProperty 'HKCU:\Software\Synear GEA\InstallerRollback' -Name Active -ErrorAction SilentlyContinue) { throw 'Tampered old-only DLL was registered as trusted backup' }
            if ([Convert]::ToBase64String([IO.File]::ReadAllBytes($oldOnly)) -cne [Convert]::ToBase64String($changed) -or
                [IO.File]::GetAttributes($oldOnly) -ne $attributes -or [IO.File]::GetLastWriteTimeUtc($oldOnly) -ne $timestamp -or
                ($oldMsi | ConvertTo-Json -Compress) -ne (@(GetMsiProducts) | ConvertTo-Json -Compress)) { throw 'Rejected tampering changed original MSI facts' }
            Record managed-predecessor-tampering-rejected @{sameLength=$true;sameTimestamp=$true;sameAttributes=$true;changedOneByte=$true;exitCode=$denied.ExitCode;backupAbsent=$true;nativeMsiUnchanged=$true}
        } finally {
            [IO.File]::SetAttributes($oldOnly,($attributes-band (-bnot [IO.FileAttributes]::ReadOnly)))
            try { [IO.File]::WriteAllBytes($oldOnly,$original); [IO.File]::SetLastWriteTimeUtc($oldOnly,$timestamp) }
            finally { [IO.File]::SetAttributes($oldOnly,$attributes) }
        }
    }
    $reserve=Start-Process $failedHelper -ArgumentList "`"$failedPackage`" `"$dest`" protect" -PassThru
    if (!$reserve.WaitForExit(180000) -or $reserve.ExitCode -ne 0) { throw 'Cannot protect old MSI managed files' }
    $interrupted=Join-Path $env:RUNNER_TEMP 'interrupted-old-managed-only.dll'
    if ($BreakOldManaged) {
        if (Test-Path $interrupted) { throw 'Occupied interruption fixture' }
        [IO.File]::Move($oldOnly,$interrupted)
    }
    $rollback=Start-Process $failedPackage -ArgumentList '--updated /S --force-run' -PassThru
    $phaseVersion=switch ($Folder) { 'successor-rollback' {'0.2.0-rc.2.20261215.915'} 'host-failure' {'0.2.0-rc.2.20261215.916'} 'page-failure' {'0.2.0-rc.2.20261215.917'} 'version-failure' {'0.2.0-rc.2.20261215.918'} default {throw 'Unknown readiness package'} }
    $finished=$false
    $phaseStarted=[datetime]::UtcNow
    try {
        $finished=$rollback.WaitForExit(600000)
        if (!$finished -or $rollback.ExitCode -ne 1603) { throw 'MSI predecessor rollback did not fail safely' }
    } finally {
        Record readiness-attempt @{version=$phaseVersion;fault=$Fault;wrapperPid=$rollback.Id;waitBudgetMs=600000;elapsedMs=[long]([datetime]::UtcNow-$phaseStarted).TotalMilliseconds;exited=$finished;exitCode=if($finished){$rollback.ExitCode}else{$null};wrapperAlive=(!$rollback.HasExited);outcome=if(!$finished -or $rollback.ExitCode -eq 1618){'unknown'}else{'process-exited'}}
        $phaseRecovery=Join-Path $env:TEMP "Synear-GEA-$phaseVersion-recovery.log"
        if (Test-Path $phaseRecovery) {
            Get-Content $phaseRecovery | ForEach-Object { if ($_ -match '^[0-9T:.Z-]+ [a-zA-Z0-9. -]+$') { Record readiness-recovery @{version=$phaseVersion;fault=$Fault;event=$_} } }
        }
        $phaseJournal=Join-Path $env:TEMP "Synear-GEA-$phaseVersion.log"
        $nativeCodes=@()
        if (Test-Path $phaseJournal) {
            $nativeCodes=@(Select-String $phaseJournal -Pattern 'MainEngineThread is returning (\d+)' | ForEach-Object { [int]$_.Matches[0].Groups[1].Value })
            foreach($code in $nativeCodes) {Record readiness-msi @{version=$phaseVersion;fault=$Fault;code=$code}}
        }
    }
    if (!$nativeCodes.Count -or $nativeCodes[-1] -ne 1603) {throw 'Readiness failure did not produce a native MSI rollback result'}
    if ((Get-ItemProperty $registry).Version -ne $version -or [IO.File]::ReadAllText($oldOnly) -ne 'managed predecessor' -or
        [IO.File]::ReadAllText($draft) -ne 'original draft' -or [IO.File]::ReadAllText($history) -ne 'original history' -or
        (Get-FileHash $desk).Hash -ne $shortcutHash) { throw 'Managed predecessor or original user data lost' }
    $restoredMsi=@(GetMsiProducts)
    if (($oldMsi | ConvertTo-Json -Compress) -ne ($restoredMsi | ConvertTo-Json -Compress)) { throw 'Native MSI registration not restored' }
    AssertHost
    $restoredPid=(Get-Process 'GEA Desktop' | Where-Object {$_.Path -eq $main -and $_.MainWindowHandle -ne 0}).Id
    CloseSample -Previous
    Start-Process $desk
    AssertHost
    $client=Get-Process 'GEA Desktop' | Where-Object {$_.Path -eq $main -and $_.MainWindowHandle -ne 0}
    if ($client.MainWindowTitle -cne ' Ready' -or $client.Id -eq $restoredPid) { throw 'Original shortcut did not reopen restored predecessor' }
    if ((Get-FileHash $desk).Hash -ne $shortcutHash -or (Get-ItemProperty $registry).Version -ne $version -or
        (Get-FileHash $main).Hash -ne $previousExeHash -or (Get-FileHash $asar).Hash -ne $previousAsarHash -or
        [IO.File]::ReadAllText($oldOnly) -ne 'managed predecessor' -or [IO.File]::ReadAllText($draft) -ne 'original draft' -or
        [IO.File]::ReadAllText($history) -ne 'original history') { throw 'Restored predecessor changed after shortcut reopen' }
    CloseSample -Previous
    $event=if ($BreakOldManaged) {'msi-predecessor-rollback'} else {'readiness-failure-rollback'}
    Record $event @{fault=$Fault;nativeMsiRestored=$true;oldOnlyRestored=$true;draftPreserved=$true;historyPreserved=$true;originalShortcut=$true;host=$true;window=$true;previousPid=$restoredPid;pid=$client.Id}
    Remove-Item -LiteralPath $draft,$history
}
function CheckInterruption {
    $outer=StartUpdate
    $helper=WaitChild $outer 'GEA-Recovery.exe'
    WaitArmed
    $inner=WaitChild $helper 'replay.exe'
    $outer.Kill()
    $outer.WaitForExit()
    $duplicate=StartUpdate
    if (!$duplicate.WaitForExit(30000) -or $duplicate.ExitCode -ne 1618) { throw 'Duplicate not rejected' }
    Record duplicate $duplicate.ExitCode
    $engine=WaitChild $inner 'msiexec.exe'
    Record engine-started @{id=$engine.Id;worker=$inner.Id}
    $inner.Kill()
    $inner.WaitForExit()
    if (!$helper.WaitForExit(720000)) {throw 'Helper timeout'}
    Record helper-exit @{code=$helper.ExitCode}
    if ($helper.ExitCode -ne 0 -or !(Select-String -Path $events -Pattern ' finished 0$' -Quiet)) {throw 'No helper success receipt'}
    if (!(Select-String -Path $events -SimpleMatch 'waiting-for-engine' -Quiet)) {throw 'Missing engine handoff'}
    AssertApp 'outer-and-worker-interrupted'
    CloseSample
    $before=(Get-Item $journal).LastWriteTimeUtc
    $second=StartUpdate
    if (!$second.WaitForExit(120000) -or $second.ExitCode -ne 0) {throw 'Reopen failed'}
    AssertApp 'already-complete'
    if ((Get-Item $journal).LastWriteTimeUtc -ne $before) {throw 'Reinstalled complete target'}
    CloseSample
    Remove-Item -LiteralPath "$dest\version" -Force
    $repair=StartUpdate
    if (!$repair.WaitForExit(180000) -or $repair.ExitCode -ne 0) {throw 'Incomplete payload repair failed'}
    AssertApp 'missing-file-repaired'
    CloseSample
    $before=(Get-Item $journal).LastWriteTimeUtc
    $originalCompiler=Join-Path $env:RUNNER_TEMP 'fixture-original-compiler.dll'
    [IO.File]::Move($compilerPath,$originalCompiler)
    [IO.File]::WriteAllText($compilerPath,'mismatch-fixture')
    $mismatch=StartUpdate
    if (!$mismatch.WaitForExit(120000) -or $mismatch.ExitCode -ne 1603 -or (State).launch -or
        (Get-Item $journal).LastWriteTimeUtc -ne $before -or [IO.File]::ReadAllText($compilerPath) -ne 'mismatch-fixture') {
        throw 'Unexpected MSI, relaunch or change after mismatch'
    }
    Record mismatch-refused @{unchanged=$true;launched=$false}
    [IO.File]::Delete($compilerPath)
    $missing=StartUpdate
    if (!$missing.WaitForExit(180000) -or $missing.ExitCode -ne 0 -or (Get-FileHash $compilerPath).Hash -ne $compilerDigest) {
        throw 'Missing runtime was not repaired'
    }
    AssertHost
    node "$PSScriptRoot/resume-check.mjs" verify
    if ($LASTEXITCODE -or (Test-Path $pending) -or (Command)) { throw 'Incomplete repair after mismatch' }
    Record missing-runtime-repaired @{verified=$true}
    CloseSample
    $stale=Start-Process $setup -ArgumentList '/S --gea-resume' -PassThru
    if (!$stale.WaitForExit(30000) -or $stale.ExitCode -ne 1605 -or (Test-Path $pending)) {throw 'Stale activation'}
    Record stale-rejected $stale.ExitCode
    $installed=Get-ItemProperty -LiteralPath $registry
    $retained=$installed.RecoverySource
    $digest=$installed.RecoverySourceDigest
    if (!$retained -or $retained -eq $setup -or !(Test-Path -LiteralPath $retained) -or
        (Get-FileHash -LiteralPath $retained).Hash.ToLowerInvariant() -cne $digest -or (Command)) { throw 'Invalid registered completed source fixture' }
    $productBefore=@(GetMsiProducts) | ConvertTo-Json -Compress
    $payloadBefore=(Get-FileHash -LiteralPath $asar).Hash
    $exeBefore=(Get-FileHash -LiteralPath $main).Hash
    $journalBefore=(Get-Item -LiteralPath $journal).LastWriteTimeUtc
    $sequence=@(Get-Content -LiteralPath $events).Count
    $resumeCommand="`"$retained`" /S --gea-resume"
    $null=New-Item -Path $login -Force
    Set-ItemProperty -LiteralPath $login -Name $key -Value $resumeCommand
    $completed=Start-Process -FilePath $retained -ArgumentList '/S --gea-resume' -PassThru
    if (!$completed.WaitForExit(120000) -or $completed.ExitCode -ne 0 -or (Test-Path $pending) -or (Command) -or (State).launch -or
        (Get-Item -LiteralPath $journal).LastWriteTimeUtc -ne $journalBefore -or
        (Get-FileHash -LiteralPath $asar).Hash -ne $payloadBefore -or (Get-FileHash -LiteralPath $main).Hash -ne $exeBefore -or
        ((@(GetMsiProducts) | ConvertTo-Json -Compress) -cne $productBefore)) { throw 'Completed retained source did not clean its entry without reinstall' }
    $completedSteps=@(Get-Content -LiteralPath $events | Select-Object -Skip $sequence)
    if (!($completedSteps -match ' completed-resume-entry-cleared no-reinstall$')) { throw 'Completed entry cleanup was not proven by production helper' }
    node "$PSScriptRoot/resume-check.mjs" verify
    if ($LASTEXITCODE) { throw 'Completed entry changed managed inventory' }
    Record completed-entry-idempotent @{nativeCode=[int]$completed.ExitCode;source='registered-retained-source';sourceDigest=$digest;pending='absent';runOnce='cleared';installer='not-run';payload='unchanged';msi='unchanged';processes='none';priorStaleCode=[int]$stale.ExitCode}
    TestManagedPredecessorRollback
    TestManagedPredecessorRollback 'host-failure' 'host-not-ready' $false
    TestManagedPredecessorRollback 'page-failure' 'page-not-ready' $false
    TestManagedPredecessorRollback 'version-failure' 'version-mismatch' $false
    TestSystemCompiler
}
function TestRebootContinuation {
    . (Join-Path $PSScriptRoot '360-reboot.ps1')
    $boot=Join-Path $env:LOCALAPPDATA 'GEA-controlled-boot.txt'
    if (Test-Path $boot) { throw 'Controlled boot input occupied' }
    $cases=@(@{kind='upgrade';code=3010},@{kind='upgrade';code=1641},@{kind='fresh';code=3010},@{kind='fresh';code=1641},@{kind='upgrade';code=3010;native=$true})
    foreach ($case in $cases) {
            $kind=$case.kind
            $code=$case.code
            $nativeReboot=[bool]$case.native
            if ($kind -eq 'fresh') {
                $products=@(GetMsiProducts)
                if ($products.Count -ne 1) { throw 'Expected one installed fixture before uninstall' }
                $uninstall=Start-Process "$env:SystemRoot/System32/msiexec.exe" -ArgumentList "/x $($products[0].productCode) /qn /norestart REBOOT=ReallySuppress" -PassThru
                if (!$uninstall.WaitForExit(180000) -or $uninstall.ExitCode -ne 0) { throw 'Controlled fixture uninstall failed' }
                $dest="D:\GEA Reboot Fresh $code"
                if (Test-Path $dest) { throw 'Fresh reboot target occupied' }
            }
            $main=Join-Path $dest 'GEA Desktop.exe'
            $asar=Join-Path $dest 'resources/app.asar'
            $fixture=if ($nativeReboot) {'reboot-native'} else {"reboot-$code"}
            $package=Join-Path $PWD "$fixture/replay.exe"
            $version=if ($nativeReboot) {'0.2.0-rc.2.20261215.921'} elseif ($code -eq 3010) {'0.2.0-rc.2.20261215.919'} else {'0.2.0-rc.2.20261215.920'}
            $native=Join-Path $env:TEMP "Synear-GEA-$version.log"
            [IO.File]::WriteAllText($boot,"before-$kind-$code")
            $attempt=Start-Process $package -ArgumentList "/S /D=$dest" -PassThru
            if (!$attempt.WaitForExit(600000) -or $attempt.ExitCode -ne $code) { throw "Controlled reboot initial result $kind $code actual=$($attempt.ExitCode)" }
            $expectedNativeCode=if ($nativeReboot) {3010} else {0}
            $nativeCodes=@(Get-GeaRebootNativeCodes $native)
            if ($nativeCodes.Count -eq 0 -or $nativeCodes[-1] -ne $expectedNativeCode) { throw 'Controlled source native MSI did not reach the expected terminal result' }
            $nativeCode=[int]$nativeCodes[-1]
            $saved=Get-ItemProperty $pending
            if ($saved.Phase -ne 'installed-pending-reboot' -or $saved.LastInstallerResult -ne $code -or
                $saved.Target -ne $dest -or (State).launch -ne 0) { throw 'Reboot state or probe shutdown missing' }
            $backup=if (Test-Path 'HKCU:\Software\Synear GEA\InstallerRollback') { (Get-ItemProperty 'HKCU:\Software\Synear GEA\InstallerRollback').Active }
            if ($kind -eq 'upgrade' -and !$backup) { throw 'Upgrade lost recovery backup' }
            $stamp=(Get-Item $native).LastWriteTimeUtc
            $retained=$saved.RecoverySource
            if (!$retained -or (Get-FileHash $retained).Hash -ne (Get-FileHash $package).Hash) { throw 'Durable reboot source mismatch' }
            $held=$package+'.saved'
            if (Test-Path $held) { throw 'Source retention test occupied' }
            Move-Item -LiteralPath $package -Destination $held
            $same=Start-Process $retained -ArgumentList '/S --gea-resume' -PassThru
            if (!$same.WaitForExit(60000) -or $same.ExitCode -ne $code -or (State).launch -ne 0 -or
                (Get-Item $native).LastWriteTimeUtc -ne $stamp -or (Get-ItemProperty $pending).Restart -ne $saved.Restart) { throw 'Same boot consumed or rewrote reboot transaction' }
            Record reboot-pending @{kind=$kind;code=$code;phase=$saved.Phase;targetMatches=$true;backupRetained=[bool]$backup;evidenceKind=if($nativeReboot){'native-msi-suppressed-reboot-and-controlled-boot-identity'}else{'controlled-exit-and-boot-identity'};nativeCode=$nativeCode;realRestart=$false}
            [IO.File]::WriteAllText($boot,"after-$kind-$code")
            if ($nativeReboot) {
                foreach ($phase in 'verifying-files','verifying-registration','verifying-readiness','repairing-shortcuts') {
                    $trigger=Join-Path $env:LOCALAPPDATA "GEA-controlled-progress-$phase"
                    if ((Test-Path $trigger) -or (Test-Path ($trigger+'.ready'))) { throw 'Progress interruption fixture occupied' }
                    [IO.File]::WriteAllText($trigger,'interrupt once')
                    $interrupted=Start-Process $retained -ArgumentList '/S --gea-resume' -PassThru
                    $coordinator=WaitChild $interrupted 'GEA-Recovery.exe'
                    Until 'controlled recovery progress' { (Test-Path ($trigger+'.ready')) -and [IO.File]::ReadAllText($trigger+'.ready') -eq [string]$coordinator.Id } 30
                    if ((ChildOf $coordinator 'replay.exe') -or (Get-ItemProperty $pending).ActiveWorker -or $coordinator.HasExited) { throw 'Cannot safely interrupt recovery coordinator' }
                    $coordinator.Kill()
                    if (!$coordinator.WaitForExit(10000) -or !$interrupted.WaitForExit(30000) -or !(Test-Path $pending) -or
                        (Get-Item $native).LastWriteTimeUtc -ne $stamp) { throw 'Second interruption lost transaction or rewrote MSI' }
                    if ($backup -and (Get-ItemProperty 'HKCU:\Software\Synear GEA\InstallerRollback').Active -ne $backup) { throw 'Second interruption lost backup' }
                    Record reboot-second-interruption @{phase=$phase;coordinatorExited=$true;pendingRetained=$true;backupRetained=[bool]$backup;msiReapplied=$false;realRestart=$false}
                    Remove-Item ($trigger+'.ready')
                }
            }
            $menu=Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Synear GEA.lnk'
            if ($nativeReboot) {
                . (Join-Path $PSScriptRoot '360-recovery-log.ps1')
                $phaseEvents=Join-Path $env:TEMP "Synear-GEA-$version-recovery.log"
                $offset=Get-GeaRecoveryLogOffset $phaseEvents
                $launch=[Diagnostics.ProcessStartInfo]::new($menu)
                $launch.UseShellExecute=$true
                $null=[Diagnostics.Process]::Start($launch)
                Until 'original shortcut recovery completed' { (Get-GeaRecoveryAttempt $phaseEvents $offset).Completed } 600
                $receipt=Get-GeaRecoveryAttempt $phaseEvents $offset
                if (!$receipt.Succeeded) { throw 'Original shortcut recovery failed' }
                $resultCode=$receipt.Code
                Record reboot-shortcut-recovery @{code=$receipt.Code;source='original-shortcut';unsignedFixture=$true;realRestart=$false}
            } else {
                $resume=Start-Process $retained -ArgumentList '/S --gea-resume' -PassThru
                if (!$resume.WaitForExit(600000)) { throw 'Controlled continuation timed out' }
                $resultCode=$resume.ExitCode
            }
            if ($resultCode -ne 0 -or (Test-Path $pending) -or (Command) -or
                (Get-Item $native).LastWriteTimeUtc -ne $stamp) { throw 'Controlled boot continuation reinstalled or failed' }
            if ((Get-ItemProperty $registry).Version -ne $version -or @(GetMsiProducts).Count -ne 1) { throw 'Continuation registration mismatch' }
            $windows=@(Get-Process 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $main -and $_.MainWindowHandle -ne 0})
            if ($windows.Count -ne 1 -or $windows[0].MainWindowTitle -cne '--updated Ready') { throw 'Continuation window missing' }
            $systemCompiler=(Get-ItemProperty $registry).CompilerSource -eq 'system'
            if ($systemCompiler) {
                . (Join-Path $PSScriptRoot '360-source.ps1')
                $compiler=Assert-GeaSystemCompiler $dest
                Record reboot-system-compiler $compiler
            }
            Assert-GeaRebootInventory $dest (Join-Path $PWD "$fixture/manifest.txt") $systemCompiler
            $menu=Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Synear GEA.lnk'
            $shell=New-Object -ComObject WScript.Shell
            if ($shell.CreateShortcut($menu).TargetPath -ne $main) { throw 'Reboot original shortcut target mismatch' }
            Record reboot-resumed @{kind=$kind;code=$code;version=$version;pid=$windows[0].Id;realRestart=$false;msiReapplied=$false;ready=$true;registered=$true;removedOriginalSource=$true;retainedByteIdentity=$true}
            $sources=@(Get-ChildItem 'HKCU:\Software\Synear GEA\InstallerSources')
            if ($sources.Count -ne 1 -or (Get-ItemProperty $sources[0].PSPath).Source -ne $retained) { throw 'Completed transaction retained unreferenced installer sources' }
            Record reboot-source-cache @{knownSources=$sources.Count;currentRetained=$true}
            Move-Item -LiteralPath $held -Destination $package
            CloseSample
            if ($nativeReboot) {
                if (Test-Path (Join-Path $env:LOCALAPPDATA 'Synear-GEA-pending-installation.json')) { throw 'Startup recovery projection not cleared' }
                $priorPid=$windows[0].Id
                $launch=[Diagnostics.ProcessStartInfo]::new($menu)
                $launch.UseShellExecute=$true
                $null=[Diagnostics.Process]::Start($launch)
                Until 'original shortcut cold reopen' { @(Get-Process 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $main -and $_.MainWindowHandle -ne 0 -and $_.Id -ne $priorPid}).Count -eq 1 } 60
                $reopened=@(Get-Process 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $main -and $_.MainWindowHandle -ne 0})[0]
                AssertHost $reopened.Id
                Record reboot-shortcut-cold-reopened @{pid=$reopened.Id;previousPid=$priorPid;host=$true;realRestart=$false}
                CloseSample -Previous
            }
    }
    Remove-Item $boot
}
function TestCommitted {
    $outer=StartUpdate
    $helper=WaitChild $outer 'GEA-Recovery.exe'
    WaitArmed
    $inner=WaitChild $helper 'replay.exe'
    $engine=WaitChild $inner 'msiexec.exe'
    $point=Join-Path $env:TEMP "Synear-GEA-$version-committed.ready"
    Until 'real MSI commit and single ready candidate' { (Test-Path $point) -and (Get-Content $point -Raw) -eq [string]$inner.Id -and $engine.HasExited } 240
    $candidateWindow=@(Get-Process 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $main -and $_.MainWindowHandle -ne 0})
    if ($candidateWindow.Count -ne 1) {throw 'Expected exactly one ready candidate'}
    $candidatePid=$candidateWindow[0].Id
    $outer.Kill()
    $helper.Kill()
    $helper.WaitForExit()
    $outer.WaitForExit()
    if (!$inner.WaitForExit(720000) -or $engine.HasExited -eq $false) {throw 'MSI did not settle'}
    if ((Get-FileHash $asar).Hash -ne $expected -or (State).launch -eq 0) {throw 'Expected committed ready payload'}
    $commit=(Get-Item $journal).LastWriteTimeUtc
    $menu = Join-Path ([Environment]::GetFolderPath('Programs')) 'Synear GEA.lnk'
    $desk = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Synear GEA.lnk'
    $original = (Get-FileHash -LiteralPath $desk).Hash
    $shell = New-Object -ComObject WScript.Shell
    if ($shell.CreateShortcut($menu).TargetPath -ne $main) { throw 'Unexpected committed menu' }
    [IO.File]::Move($menu, (Join-Path $env:RUNNER_TEMP 'committed-menu.lnk'))
    Record committed-before-coordinator-interruption @{client=(State);pid=$candidatePid;msiSettled=$true}
    ResumeAfterLogon
    AssertApp 'resumed-after-commit'
    if (!(Get-Process -Id $candidatePid -ErrorAction SilentlyContinue)) {throw 'Committed candidate was started twice'}
    if ($shell.CreateShortcut($menu).TargetPath -ne $main -or (Get-FileHash -LiteralPath $desk).Hash -ne $original) { throw 'Resume shortcut mismatch' }
    Record resume-shortcuts @{desktopPreserved=$true;menuRestored=$true}
    if ((Get-Item $journal).LastWriteTimeUtc -ne $commit) {throw 'Duplicate installation on resume'}
    CloseSample
}
function TestSameLengthDamageRecovery {
    . "$PSScriptRoot/360-standard-user.ps1"
    if((Test-Path $pending) -or (Command) -or (State).launch) { throw 'Previous committed scenario left an active transaction or client' }
    if(Test-Path -LiteralPath (Join-Path $dest 'coordinator-loss-draft.txt')) { throw 'Previous coordinator draft still present' }
    $target=Join-Path $dest 'version'
    $intact=(Get-FileHash -LiteralPath $target).Hash
    $beforeNative=@(GetMsiProducts) | ConvertTo-Json -Compress
    $shortcut=Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Synear GEA.lnk'
    $shortcutHash=(Get-FileHash -LiteralPath $shortcut).Hash
    $draft=Join-Path $dest 't6-damage-preserved-draft.txt'
    if(Test-Path -LiteralPath $draft) { throw 'Occupied damage fixture user data' }
    [IO.File]::WriteAllText($draft,'preserved during single-byte interrupted repair')
    $draftHash=(Get-FileHash -LiteralPath $draft).Hash
    . "$PSScriptRoot/360-payload-damage.ps1"
    $damage=Invoke-GeaSingleByteDamage -Root $dest -ExpectedFile (Join-Path $PWD 'payload/version') -Manifest (Join-Path $PWD 'candidate/manifest.txt')
    if($damage.intactHash-ine $intact) { throw 'Damage receipt does not match the observed intact marker' }
    $outer=StartUpdate
    $helper=WaitChild $outer 'GEA-Recovery.exe'
    WaitArmed
    $inner=WaitChild $helper 'replay.exe'
    $point=Join-Path $env:TEMP "Synear-GEA-$version-preengine-$($inner.Id).ready"
    Until 'single-byte repair preengine interruption' {Test-Path -LiteralPath $point} 90
    if([Environment]::TickCount-[int](Get-Content -LiteralPath $point -Raw)-gt 5000) { throw 'Missed single-byte controlled preengine interval' }
    $outer.Kill()
    $helper.Kill()
    $outer.WaitForExit()
    $helper.WaitForExit()
    if(!$inner.WaitForExit(720000) -or $inner.ExitCode-ne 1603) { throw 'Interrupted repair did not settle naturally' }
    if((@(GetMsiProducts) | ConvertTo-Json -Compress)-ne $beforeNative -or (Get-FileHash -LiteralPath $draft).Hash-ne $draftHash -or !(Test-Path $pending)) { throw 'Interrupted repair lost native registration, user data or recovery state' }
    Record t6-damage-interrupted @{sameLength=$true;sameTimestamp=$true;sameAttributes=$true;changedOneByte=$true;coordinatorOnlyInterrupted=$true;msiNotKilled=$true;realRestart=$false;nativeRegistrationPreserved=$true;userDataPreserved=$true}
    ResumeAfterLogon
    Until 'repaired candidate visible' { @(Get-Process 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object {$_.Path-eq $main -and $_.MainWindowHandle-ne 0}).Count-eq 1 } 120
    AssertHost
    node "$PSScriptRoot/resume-check.mjs" verify-damage
    if($LASTEXITCODE -or (Get-FileHash -LiteralPath $target).Hash-ne $intact -or (Get-FileHash -LiteralPath $draft).Hash-ne $draftHash -or (Get-FileHash -LiteralPath $shortcut).Hash-ne $shortcutHash -or (Test-Path $pending) -or (Command)) { throw 'Native repair did not restore exact files, data and original entry' }
    $after=Get-GeaStandardRegistration
    if($after.hkcu.location.TrimEnd('\')-ine $dest -or $after.hkcu.version-ne $version -or
        @($after.msi | Where-Object { $_.mainPath-ieq $main }).Count-ne 1 -or
        ((@(GetMsiProducts) | ConvertTo-Json -Compress)-ne $beforeNative)) { throw 'Repaired MSI registration or real component target mismatched' }
    $prior=@(Get-Process 'GEA Desktop' | Where-Object {$_.Path-eq $main -and $_.MainWindowHandle-ne 0})[0]
    $priorPid=$prior.Id
    CloseSample
    Start-Process -FilePath $shortcut
    Until 'original shortcut cold reopen after exact repair' { @(Get-Process 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object {$_.Path-eq $main -and $_.Id-ne $priorPid -and $_.MainWindowHandle-ne 0}).Count-eq 1 } 120
    AssertHost
    Record t6-damage-recovered @{realMsiRepair=$true;fullManifest=$true;exactPath=$true;nativeRegistration=$true;oldEntryPreserved=$true;userDataPreserved=$true;originalShortcutColdReopened=$true;realRestart=$false}
    CloseSample -Previous
    Remove-Item -LiteralPath $draft
    node "$PSScriptRoot/resume-check.mjs" verify
    if($LASTEXITCODE -or (Test-Path $pending) -or (Command) -or (State).launch) { throw 'Damage fixture did not restore its clean terminal state' }
}
function TestPreCommitCoordinatorLoss {
    $mainHash=(Get-FileHash $main).Hash
    $archiveHash=(Get-FileHash $asar).Hash
    $registered=@(GetMsiProducts) | ConvertTo-Json -Compress
    $draft=Join-Path $dest 'coordinator-loss-draft.txt'
    if (Test-Path $draft) {throw 'Occupied coordinator fixture'}
    [IO.File]::WriteAllText($draft,'original coordinator draft')
    if ([IO.File]::ReadAllText("$dest\version").Trim() -ne 'marker') {throw 'Unexpected coordinator version fixture'}
    Remove-Item -LiteralPath "$dest\version" -Force
    $outer=StartUpdate
    $helper=WaitChild $outer 'GEA-Recovery.exe'
    WaitArmed
    $inner=WaitChild $helper 'replay.exe'
    $point=Join-Path $env:TEMP "Synear-GEA-$version-preengine-$($inner.Id).ready"
    Until 'precommit coordinator cut' {Test-Path $point} 90
    $outer.Kill()
    $helper.Kill()
    $outer.WaitForExit()
    $helper.WaitForExit()
    $active=(Get-ItemProperty $pending).ActiveWorker
    if ([Environment]::TickCount - [int](Get-Content $point -Raw) -gt 5000) {throw 'Missed controlled preengine interval'}
    $duplicate=StartUpdate
    $duplicateFinished=$duplicate.WaitForExit(5000)
    Record precommit-duplicate @{exited=$duplicateFinished;exitCode=if($duplicateFinished){$duplicate.ExitCode}else{$null};workerUnresolved=(!$inner.HasExited);activeWorkerPreserved=((Get-ItemProperty $pending).ActiveWorker -eq $active);launched=((State).launch -ne 0)}
    if (!$duplicateFinished -or $duplicate.ExitCode -ne 1618 -or $inner.HasExited -or
        (Get-ItemProperty $pending).ActiveWorker -ne $active -or (State).launch) {
        throw 'Unresolved coordinator loss did not reject the second update safely'
    }
    if ([Environment]::TickCount - [int](Get-Content $point -Raw) -gt 10000) {throw 'Missed controlled preengine interval'}
    $finished=$inner.WaitForExit(720000)
    Record precommit-installer @{exited=$finished;exitCode=if($finished){$inner.ExitCode}else{$null};outcome=if($finished){'process-exited'}else{'unknown'}}
    if (!$finished -or $inner.ExitCode -ne 1603) {throw 'Lost coordinator did not fail before native commit'}
    if ((Get-FileHash $main).Hash -ne $mainHash -or (Get-FileHash $asar).Hash -ne $archiveHash -or
        [IO.File]::ReadAllText($draft) -ne 'original coordinator draft' -or (State).launch -or
        ((@(GetMsiProducts) | ConvertTo-Json -Compress) -ne $registered)) {throw 'Precommit rollback changed predecessor or registration'}
    Record precommit-native-rollback @{filesPreserved=$true;nativeMsiPreserved=$true;draftPreserved=$true;candidateRunning=$false}
    $retry=StartUpdate
    $finished=$retry.WaitForExit(720000)
    Record precommit-retry @{exited=$finished;exitCode=if($finished){$retry.ExitCode}else{$null};outcome=if($finished){'process-exited'}else{'unknown'}}
    if (!$finished -or $retry.ExitCode -ne 0) {throw 'Known terminated transaction could not retry'}
    AssertApp 'precommit-coordinator-retry' -CoordinatorDraft
    if ([IO.File]::ReadAllText($draft) -ne 'original coordinator draft') {throw 'Retry changed draft'}
    CloseSample
    Remove-Item $draft
}
function TestFailedMigration {
    $empty=New-Item -Type Directory (Join-Path $env:RUNNER_TEMP 'unrelated')
    $junction="$dest\replay-external"
    $null=New-Item -Type Junction -Path $junction -Target $empty.FullName
    $entry=Start-Process $setup -ArgumentList '/S' -PassThru
    if (!$entry.WaitForExit(180000) -or $entry.ExitCode -ne 1605 -or (Test-Path $journal)) {throw 'Expected path rejection'}
    Record path-rejected $entry.ExitCode
    [IO.Directory]::Delete($junction)
    $desk=Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Synear GEA.lnk'
    $original=(Get-FileHash -LiteralPath $desk).Hash
    $before=(Get-FileHash -LiteralPath $main).Hash
    $marker='HKCU:\Software\Synear GEA\InstallerRollback'
    $helper=Join-Path $PWD 'candidate\GEA-Recovery.exe'
    $fixture=Join-Path $dest 'unrelated.txt'
    [IO.File]::WriteAllText($fixture,'must survive')
    node "$PSScriptRoot/resume-check.mjs" snapshot
    if ($LASTEXITCODE) { throw 'Cannot snapshot previous files' }
    $reserve=Start-Process $helper -ArgumentList "`"$setup`" `"$dest\.`" protect" -PassThru
    if (!$reserve.WaitForExit(180000) -or $reserve.ExitCode -ne 0 -or !(Get-ItemPropertyValue $marker Active)) {throw 'Could not arm interrupted fixture'}
    [IO.File]::Move($main,(Join-Path $PWD 'interrupted-original.exe'))
    Record simulated-interruption @{missing=!(Test-Path $main);saved=$true}
    . (Join-Path $PSScriptRoot '360-ui.ps1')
    . (Join-Path $PSScriptRoot '360-shortcut.ps1')
    Initialize-Gea360Ui
    foreach ($mode in 'manual','interactive','update') {
        $sequence=@(Get-Content -LiteralPath $events).Count
        $entry=if ($mode -eq 'manual') { Start-Process $setup -ArgumentList '/S' -PassThru }
        elseif ($mode -eq 'interactive') { Start-Process $setup -PassThru }
        else { StartUpdate }
        if ($mode -eq 'interactive') {
            $notice=Confirm-GeaShortcutNotice $entry
            if ($notice -ne 'install-failure') {throw 'Installer failure notice missing'}
            Record interactive-install-failure @{confirmed=$true}
        }
        if (!$entry.WaitForExit(720000) -or $entry.ExitCode -ne 1603) {throw "Expected rollback $mode"}
        $steps=@(Get-Content -LiteralPath $events | Select-Object -Skip $sequence)
        if (!($steps -match ' legacy-backup-(verified|reused)$') -or !($steps -match ' legacy-restore-verified$') -or
            !(Select-String -LiteralPath $journal -SimpleMatch 'GEA_MIGRATION_TEST_ROLLBACK' -Quiet) -or
            !(Select-String -LiteralPath $journal -Pattern 'Action ended .+ InstallExecute\. Return value 1' -Quiet)) {throw "Unproven transaction $mode"}
        $launches=(State).launch
        $restores=@($steps -match ' legacy-restore-verified$').Count
        Record rollback-observation @{mode=$mode;launches=$launches;restores=$restores;pending=(Test-Path $pending)}
        if ($restores -lt 1 -or ($mode -ne 'update' -and $launches)) {throw 'Missing file restore or unexpected relaunch'}
        if ($mode -eq 'update') { AssertHost }
        $rollbackKey=Get-Item -LiteralPath $marker -ErrorAction Stop
        try { $markerPresent=$rollbackKey.GetValueNames() -contains 'Active' }
        finally { $rollbackKey.Close() }
        if ((Get-FileHash -LiteralPath $desk).Hash -ne $original -or (Get-FileHash -LiteralPath $main).Hash -ne $before -or
            (Get-FileHash -LiteralPath $asar).Hash -ne $baseline -or !(Test-Path $pending) -or !$markerPresent) {throw "Previous files or retained recovery material missing $mode"}
        AssertPreservedRuntime
        node "$PSScriptRoot/resume-check.mjs" previous
        if ($LASTEXITCODE) {throw 'Previous payload differed'}
        Record "transaction-rollback-$mode" @{msi=1603;installationExecuted=$true;inventoryMatches=$true;shortcutMatches=$true;client=(State)}
        Move-Item -LiteralPath $journal -Destination (Join-Path $env:RUNNER_TEMP "transaction-$mode.log")
    }
    $exe=$main
    $ready=Wait-Gea360Ui ${function:Invoke-Gea360UiAction} @('workspace','recovery','failed') 150
    if ($ready.state -ne 'workspace') { throw 'Old workspace unavailable after rollback' }
    AssertHost $ready.pid
    $exit=Request-Gea360NormalExit ${function:Invoke-Gea360UiAction} $ready.pid
    Record rollback-exit $exit
    if (!$exit.requested) { throw 'Could not exit restored client' }
    Until 'restored exit' { (State).launch -eq 0 } 60
    Record rollback-stopped @{pid=$ready.pid;exited=$true}
    if ((Get-FileHash -LiteralPath $desk).Hash -ne $original) {throw 'Original shortcut changed'}
    Invoke-Gea360UiAction shortcut $desk
    $reopen=Wait-Gea360Ui ${function:Invoke-Gea360UiAction} @('workspace','recovery','failed') 150
    if ($reopen.state -ne 'workspace' -or $reopen.pid -eq $ready.pid) { throw 'Old shortcut did not open workspace' }
    AssertHost $reopen.pid
    Record rollback-reopened @{source='original-shortcut';host=$true;workspace=$true;pid=$reopen.pid}
}
try {
    if ($env:CASE -eq 'rollback') { TestFailedMigration; return }
    if ($env:CASE -eq 'committed') {
        $failedGroups=[Collections.Generic.List[string]]::new()
        $baselinePassed=$false
        try {
            TestCommitted
            TestPreCommitCoordinatorLoss
            $baselinePassed=$true
            Record committed-group @{group='existing-recovery';status='passed'}
        } catch {
            $failedGroups.Add('existing-recovery')
            Record committed-group @{group='existing-recovery';status='failed';errorType=$_.Exception.GetType().Name;errorCode=$_.Exception.HResult;line=$_.InvocationInfo.ScriptLineNumber}
        }
        if($baselinePassed) {
            try {
                TestSameLengthDamageRecovery
                Record committed-group @{group='single-byte-recovery';status='passed'}
            } catch {
                $failedGroups.Add('single-byte-recovery')
                Record committed-group @{group='single-byte-recovery';status='failed';errorType=$_.Exception.GetType().Name;errorCode=$_.Exception.HResult;line=$_.InvocationInfo.ScriptLineNumber}
            }
        } else {
            $failedGroups.Add('single-byte-recovery')
            Record committed-group @{group='single-byte-recovery';status='not-run';reason='existing-recovery-prerequisite-failed'}
        }
        try {
            . "$PSScriptRoot/360-standard-user.ps1"
            $standard=Invoke-GeaStandardUserCase -SyntheticUser -CaseRoot (Join-Path $env:RUNNER_TEMP ('gea-t6-standard-'+[guid]::NewGuid().ToString('N'))) -OldTarget $dest -CandidateSource $setup -ExpectedVersion $version -Manifest (Join-Path $PWD 'candidate/manifest.txt') -DesktopShortcut (Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Synear GEA.lnk') -ProgramsShortcut (Join-Path ([Environment]::GetFolderPath('Programs')) 'Synear GEA.lnk') -SeedBaselineSource (Package '0.2.0-rc.2.20261211.2') -TimeoutSeconds 240
            Record t6-standard-user (Get-GeaStandardPublicEvidence $standard)
            if($standard.status-ne 'passed') { throw 'Standard user fixture is unconfirmed' }
            Record committed-group @{group='standard-user';status='passed'}
        } catch {
            $failedGroups.Add('standard-user')
            Record committed-group @{group='standard-user';status='failed';errorType=$_.Exception.GetType().Name;errorCode=$_.Exception.HResult;line=$_.InvocationInfo.ScriptLineNumber}
        }
        if($failedGroups.Count) { throw ('Committed groups failed: '+($failedGroups-join ',')) }
        return
    }
    if ($env:CASE -eq 'small') { CheckInterruption; return }
    function RecoverySnapshot {
        $values = foreach ($path in @($pending, $login, 'HKCU:\Software\Synear GEA\InstallerRollback', $registry)) {
            if (!(Test-Path -LiteralPath $path)) { "$path|absent"; continue }
            $item = Get-Item -LiteralPath $path
            try {
                foreach ($name in @($item.GetValueNames() | Sort-Object)) { "$path|$name|$($item.GetValue($name))" }
            } finally { $item.Close() }
        }
        $backups = @(Get-ChildItem -LiteralPath $env:LOCALAPPDATA -Filter 'Synear-GEA-rollback-*' -File |
            Sort-Object Name | ForEach-Object { "$($_.Name)|$((Get-FileHash -LiteralPath $_.FullName).Hash)" })
        $state = State
        [ordered]@{ registry = @($values); backups = $backups; state = [ordered]@{hash=$state.hash;launch=$state.launch;dirs=$state.dirs} } | ConvertTo-Json -Depth 8 -Compress
    }
    $beforeBusy = RecoverySnapshot
    $gate=[Threading.Mutex]::new($true,'Local\SynearGEAInstallWorker')
    try {
        foreach ($arguments in @('/S', '--updated /S --force-run')) {
            $busy = Start-Process $setup -ArgumentList $arguments -PassThru
            if (!$busy.WaitForExit(30000) -or $busy.ExitCode -ne 1618) { throw 'Busy installation was not refused' }
            if ((RecoverySnapshot) -cne $beforeBusy) { throw 'Busy installation changed recovery state, backup or payload' }
            Record busy-refused @{code=$busy.ExitCode;manual=($arguments -eq '/S');recoveryUnchanged=$true;backupUnchanged=$true;payloadUnchanged=$true}
        }
    } finally {
        $gate.ReleaseMutex()
        $gate.Dispose()
    }
    $p=StartUpdate
    $helper=WaitChild $p 'GEA-Recovery.exe'
    WaitArmed
    $inner=WaitChild $helper ([IO.Path]::GetFileName($setup))
    Until 'persisted worker identity' {
        $active = (Get-ItemProperty -LiteralPath $pending).ActiveWorker
        $active -eq "$($inner.Id)|$($inner.StartTime.ToUniversalTime().Ticks)"
    } 20
    if ($SignedCandidate) {
        $identity=Get-AuthenticodeSignature -LiteralPath $helper.Path
        $digest=(Get-FileHash -LiteralPath $helper.Path).Hash
        if ($identity.Status -ne 'Valid' -or !$identity.TimeStamperCertificate -or $identity.SignerCertificate.Thumbprint -ne $SignedCandidate.timestampedSigner -or $digest -ne $SignedCandidate.recoverySha256) { throw 'Recovery helper identity mismatch' }
        Record recovery-identity @{sha256=$digest;signer=$identity.SignerCertificate.Thumbprint;timestamped=$true}
        $engine=WaitChild $inner 'msiexec.exe'
        $window='signed-msi-running'
        Record interruption-window @{kind=$window;worker=$inner.Id;started=$inner.StartTime.ToUniversalTime().ToString('o');engine=$engine.Id;engineStarted=$engine.StartTime.ToUniversalTime().ToString('o');activeWorkerVerified=$true}
    } else {
        $ready=Join-Path $env:TEMP "Synear-GEA-$version-preengine-$($inner.Id).ready"
        Until 'fixture pre-engine delay' { Test-Path -LiteralPath $ready } 30
        $tick=[uint32][IO.File]::ReadAllText($ready)
        $age=([Environment]::TickCount64 - $tick) -band 0xffffffffL
        if ($age -ge 5000 -or (Get-Item -LiteralPath $ready).CreationTimeUtc -lt $inner.StartTime.ToUniversalTime() -or
            (ChildOf $inner 'msiexec.exe') -or (Test-Path $journal)) { throw 'Missed controlled pre-engine interval' }
        $window='fixture-before-msi'
        Record interruption-window @{kind=$window;worker=$inner.Id;started=$inner.StartTime.ToUniversalTime().ToString('o');activeWorkerVerified=$true;delayMilliseconds=15000;elapsedMilliseconds=$age;msiJournalAbsent=$true;engineAbsent=$true}
    }
    if ($SignedCandidate) { $Interruption.requested=$true }
    $p.Kill()
    $p.WaitForExit()
    if ($SignedCandidate) { $Interruption.outerStopped=$true }
    $helper.Kill()
    $helper.WaitForExit()
    if ($SignedCandidate) {
        if (!$inner.WaitForExit(720000) -or !$engine.HasExited) { throw 'Interrupted signed MSI did not settle naturally' }
        $Interruption.triggered=$true
    } else {
        $age=([Environment]::TickCount64 - $tick) -band 0xffffffffL
        if ($age -ge 10000 -or (ChildOf $inner 'msiexec.exe') -or (Test-Path $journal)) { throw 'Pre-engine interval expired before interruption' }
        $inner.Kill()
        $inner.WaitForExit()
        if ((Test-Path $journal) -or (Get-FileHash $asar).Hash -ne $baseline) { throw 'Pre-engine interruption changed installed payload' }
    }
    Record outer-stopped @{helper=$helper.Id;worker=$inner.Id;armed=[bool](Command);window=$window}
    Record all-stopped (State)
    ResumeAfterLogon
    AssertApp $(if ($SignedCandidate) { 'resumed-after-signed-msi-interruption' } else { 'resumed-before-msi' })
    if ($env:CASE -eq 'logon') { CloseSample; TestRebootContinuation }
} finally {
    $clients=@(Get-CimInstance Win32_Process -Filter "Name='GEA Desktop.exe'" | Where-Object ExecutablePath -eq $main)
    foreach($client in $clients) {
        $window=Get-Process -Id $client.ProcessId -ErrorAction SilentlyContinue
        Record process @{id=$client.ProcessId;parent=$client.ParentProcessId;host=($client.CommandLine -match 'dsh-desktop-host');visible=($null -ne $window -and $window.MainWindowHandle -ne 0);dialog=($window.MainWindowTitle -match '失败|错误|Error|Failed')}
    }
    if (Test-Path $events) { Get-Content $events | ForEach-Object { if ($_ -match '^[0-9T:.Z-]+ [a-zA-Z0-9. -]+$') {Record recovery $_} } }
    if (Test-Path $journal) {Select-String -Path $journal -Pattern 'MainEngineThread is returning (\d+)' | ForEach-Object {Record msi $_.Matches[0].Groups[1].Value}}
}
