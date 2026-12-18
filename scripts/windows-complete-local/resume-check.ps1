param([ValidateSet('prepare','exercise')][string]$Step)
$ErrorActionPreference='Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$IsWindows -or $env:GITHUB_REF_NAME -notin @('codex/gea-msi-resume-1215','codex/gea-360-accept-1214')) { throw 'Dedicated Windows runner required' }
$dest='D:\GEA'
if ($Step -eq "prepare" -and (Test-Path $dest)) { throw 'Target occupied' }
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
        curl.exe --fail --silent --show-error --max-time 240 --retry 3 --retry-all-errors -o $path "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/raw/$($row.source)/desktop/$name"
        if ($LASTEXITCODE) {throw 'Download failed'}
    }
    if ((Get-FileHash $path).Hash -ne $row.sha256) {throw 'Package identity mismatch'}
    Record package $row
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
$version=if ($env:CASE -eq 'full') { $env:DSH_DESKTOP_BUILD_VERSION } else { '0.2.0-rc.2.20261215.913' }
$journal=Join-Path $env:TEMP "Synear-GEA-$version.log"
$events=Join-Path $env:TEMP "Synear-GEA-$version-recovery.log"
$setup=Join-Path $PWD 'candidate\replay.exe'
$registry='HKCU:\Software\Synear GEA\Installer'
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
        System.Diagnostics.Process.Start(Application.ExecutablePath, "dsh-desktop-host/lib/index.js " + current.Id);
        Application.Run(new Form { Text = String.Join(" ", args) + " Ready" });
    }
}
'@ | Set-Content fixture.cs
    & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe '/out:payload\GEA Desktop.exe' /r:System.Windows.Forms.dll fixture.cs
    if ($LASTEXITCODE) { throw 'Window fixture' }
    Set-Content payload/resources/app.asar 'test'
    Set-Content payload/version 'marker'
}
if ($Step -eq 'prepare') {
    $old=Package '0.2.0-rc.2.20261211.2'
    $new=Package '0.2.0-rc.2.20261214.1'
    if ($env:CASE -ne 'full') {
        SmallPayload
    } else {
        $target=Join-Path $PWD 'core/apps/desktop/.desktop-build/targets/win-x64'
        $receipt=Get-Content -Raw "$target/gea-local/result.json" | ConvertFrom-Json
        if (!$receipt.unsigned -or $receipt.geaSha -ne $env:GITHUB_SHA -or $receipt.packaged.version -ne $version) {throw 'Candidate identity mismatch'}
        [IO.Directory]::Move("$target\unsigned-artifacts\win-unpacked","$PWD\payload")
        Record candidate @{source=$receipt.geaSha;version=$version}
    }
    Record build-start (Get-PSDrive D).Free
    node "$PSScriptRoot/resume-check.mjs" $old $new
    if ($LASTEXITCODE) {throw 'Package failed'}
    Record build-end @{wrap=(Get-FileHash $setup).Hash;free=(Get-PSDrive D).Free}
    InstallBase $old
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
$expected=(Get-FileHash 'payload/resources/app.asar').Hash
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
    $end=(Get-Date).AddSeconds(40)
    while (!$owner.HasExited -and (Get-Date) -lt $end) {
        $row=ChildOf $owner $name
        if ($row) {
            $child=[Diagnostics.Process]::GetProcessById($row.ProcessId)
            $null=$child.Handle
            return $child
        }
        Start-Sleep -Milliseconds 60
    }
    throw "No $name under $($owner.Id)"
}
function StartUpdate {
    Start-Process $setup -ArgumentList '--updated /S --force-run' -PassThru
}
function WaitArmed {
    Until 'startup entry' { (Command) -eq ('"'+$setup+'" /S --gea-resume') } 40
}
function ResumeAfterLogon {
    $cmd=Command
    if ($cmd -ne ('"'+$setup+'" /S --gea-resume')) {throw 'unexpected logon command'}
    Record logon-command @{action='windows-startup';sourcePresent=(Test-Path $setup)}
    $dispatcher=Start-Process -FilePath "$env:SystemRoot\System32\runonce.exe" -ArgumentList '/AlternateShellStartup' -PassThru
    Until 'Windows dispatched recovery' { (Test-Path $events) -and (Select-String -Path $events -Pattern ' resume$' -Quiet) } 120
    Until 'recovery result' { Select-String -Path $events -Pattern ' finished [0-9]+$| error ' -Quiet } 730
    if (!(Select-String -Path $events -Pattern ' finished 0$' -Quiet)) {throw 'Recovery failed'}
    Until 'progress window closed' { !(Get-Process 'GEA-Recovery' -ErrorAction SilentlyContinue) } 30
    Until 'Windows consumed login entry' { !(Command) } 90
    Record windows-dispatch @{started=$true;removed=!(Command);exited=$dispatcher.HasExited}
}
function AssertHost {
    Until 'desktop host' {
        $desktop=@(Get-Process 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $main -and $_.MainWindowHandle -ne 0})
        if ($desktop.Count -ne 1) {return $false}
        $children=Get-CimInstance Win32_Process -Filter "ParentProcessId=$($desktop[0].Id)"
        return @($children | Where-Object CommandLine -Match 'dsh-desktop-host[\\/]lib[\\/]index.js').Count -eq 1
    } 120
    Record desktop-host @{visible=$true;host=$true}
}
function AssertApp($phase) {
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
    node "$PSScriptRoot/resume-check.mjs" verify
    if ($LASTEXITCODE) {throw 'payload changed'}
}
function CloseSample {
    $windows=@(Get-Process 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $main -and $_.MainWindowHandle -ne 0})
    if ($windows.Count -ne 1 -or $windows[0].MainWindowTitle -notmatch 'updated Ready') {throw 'Unexpected sample window'}
    $null=$windows[0].CloseMainWindow()
    if (!$windows[0].WaitForExit(10000)) {throw 'Sample remained open'}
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
    if (!$helper.WaitForExit(360000)) {throw 'Helper timeout'}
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
    $stale=Start-Process $setup -ArgumentList '/S --gea-resume' -PassThru
    if (!$stale.WaitForExit(30000) -or $stale.ExitCode -ne 1605 -or (Test-Path $pending)) {throw 'Stale activation'}
    Record stale-rejected $stale.ExitCode
}
function TestCommitted {
    $outer=StartUpdate
    $helper=WaitChild $outer 'GEA-Recovery.exe'
    WaitArmed
    $inner=WaitChild $helper 'replay.exe'
    $engine=WaitChild $inner 'msiexec.exe'
    $outer.Kill()
    $helper.Kill()
    $helper.WaitForExit()
    $outer.WaitForExit()
    if (!$inner.WaitForExit(420000) -or $engine.HasExited -eq $false) {throw 'MSI did not settle'}
    if ((Get-FileHash $asar).Hash -ne $expected -or (State).launch -ne 0) {throw 'Expected committed payload without restart'}
    $commit=(Get-Item $journal).LastWriteTimeUtc
    Record committed-no-start (State)
    $repair=$env:CASE -eq 'payload-repair'
    if ($repair) {
        $file="$dest\version"
        $bytes=[IO.File]::ReadAllBytes($file)
        $bytes[0]=$bytes[0] -bxor 1
        $attributes=[IO.File]::GetAttributes($file)
        $stamp=[IO.File]::GetLastWriteTimeUtc($file)
        try {
            [IO.File]::SetAttributes($file,($attributes -band (-bnot [IO.FileAttributes]::ReadOnly)))
            [IO.File]::WriteAllBytes($file,$bytes)
            [IO.File]::SetLastWriteTimeUtc($file,$stamp)
        } finally {[IO.File]::SetAttributes($file,$attributes)}
        Record damaged-marker @{bytes=$bytes.Length;changed=1}
    }
    ResumeAfterLogon
    AssertApp 'resumed-after-commit'
    if ($repair) {
        $actions=@(Get-Content $events | ForEach-Object {($_ -split ' ',2)[1]})
        $damaged=$actions.IndexOf('payload-damaged')
        $fixed=$actions.IndexOf('repair-start')
        $verified=$actions.IndexOf('verified-files 3')
        if ($damaged -lt 0 -or $fixed -le $damaged -or $verified -le $fixed -or $actions.IndexOf('launch-update') -lt $verified) {throw 'Repair and verification required before launch'}
        Record repair-confirmed @{verified=$true}
    } elseif ((Get-Item $journal).LastWriteTimeUtc -ne $commit) {throw 'Duplicate installation on resume'}
    CloseSample
}
function TestRejectedUpdate {
    $empty=New-Item -Type Directory (Join-Path $env:RUNNER_TEMP 'unrelated')
    $null=New-Item -Type Junction -Path "$dest\replay-external" -Target $empty.FullName
    $entry=StartUpdate
    if (!$entry.WaitForExit(180000) -or $entry.ExitCode -ne 1605) {throw 'Expected path rejection'}
    AssertHost
    $snap=State
    Record preserved-previous $snap
    if ($snap.hash -ne $baseline -or (Test-Path $pending) -or (Command) -or (Test-Path $journal)) {throw 'Expected previous client without installation'}
}
try {
    if ($env:CASE -eq 'rollback') { TestRejectedUpdate; return }
    if ($env:CASE -in @('committed','payload-repair')) { TestCommitted; return }
    if ($env:CASE -eq 'small') { CheckInterruption; return }
    $gate=[Threading.Mutex]::new($true,'Local\SynearGEAInstallWorker')
    try {
        $p=StartUpdate
        $helper=WaitChild $p 'GEA-Recovery.exe'
        WaitArmed
        Until 'responsive progress window' {
            $helper.Refresh()
            $helper.MainWindowHandle -ne 0 -and $helper.Responding -and $helper.MainWindowTitle -like 'Synear GEA*'
        } 40
        Record progress-window @{visible=$true;responsive=$true}
        Until 'busy installer' { Select-String -Path $events -Pattern ' install-exit 1618$' -Quiet } 45
        $p.Kill()
        $p.WaitForExit()
        $helper.Kill()
        $helper.WaitForExit()
        Record 'outer-stopped' @{helper=$helper.Id;armed=[bool](Command)}
    } finally {
        $gate.ReleaseMutex()
        $gate.Dispose()
    }
    if ((Test-Path $journal) -or (Get-FileHash $asar).Hash -ne $baseline) { throw 'missed pre-engine interval' }
    Record 'all-stopped' (State)
    if ($env:CASE -eq 'interrupted-migration') {
        $legacy='6a6743eb-e8a2-51c1-bd58-37428caebe5c'
        $location="HKCU:\Software\$legacy"
        $registration="HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$legacy"
        $plan=Get-ItemProperty $pending
        if ($plan.Version -ne $version -or $plan.Target -ne $dest -or $plan.Source -ne $setup -or $plan.LegacyVersion -ne '0.2.0-rc.2.20261211.2' -or (Get-ItemProperty $location).InstallLocation -ne $dest -or (Get-ItemProperty $registration).DisplayVersion -ne $plan.LegacyVersion) { throw 'Unverified test installation' }
        $uninstaller=Join-Path $dest 'Uninstall GEA Desktop.exe'
        Move-Item -LiteralPath $uninstaller -Destination (Join-Path $env:RUNNER_TEMP 'interrupted-uninstaller.exe')
        Set-ItemProperty -LiteralPath $pending -Name Source -Value "$setup.unrelated"
        $stale=Start-Process $setup -ArgumentList '/S --gea-resume' -PassThru
        if (!$stale.WaitForExit(45000) -or $stale.ExitCode -ne 1605 -or (Test-Path $journal)) {throw 'Wrong pending source accepted'}
        Set-ItemProperty -LiteralPath $pending -Name Source -Value $setup
        Set-ItemProperty -LiteralPath $pending -Name UserInstall -Value "$dest.unrelated"
        $redirect=Start-Process $setup -ArgumentList '/S --gea-replay' -PassThru
        if (!$redirect.WaitForExit(45000) -or $redirect.ExitCode -ne 1605 -or (Test-Path $journal) -or (Test-Path "$dest.unrelated")) {throw 'Unrelated migration path accepted'}
        Set-ItemProperty -LiteralPath $pending -Name UserInstall -Value ''
        Record rejected-redirect $redirect.ExitCode
        Remove-Item -LiteralPath $location,$registration -Recurse
        Record migration-interrupted @{legacy=(Test-Path $location);uninstaller=(Test-Path $uninstaller);rejected=$stale.ExitCode}
    }
    ResumeAfterLogon
    if ($env:CASE -eq 'interrupted-migration') {AssertApp 'resumed-without-legacy-registration'}
    else {AssertApp 'resumed-before-msi'}
} finally {
    $clients=@(Get-CimInstance Win32_Process -Filter "Name='GEA Desktop.exe'" | Where-Object ExecutablePath -eq $main)
    foreach($client in $clients) {
        $window=Get-Process -Id $client.ProcessId -ErrorAction SilentlyContinue
        Record process @{id=$client.ProcessId;parent=$client.ParentProcessId;host=($client.CommandLine -match 'dsh-desktop-host');visible=($null -ne $window -and $window.MainWindowHandle -ne 0);dialog=($window.MainWindowTitle -match '失败|错误|Error|Failed')}
    }
    if (Test-Path $events) { Get-Content $events | ForEach-Object {Record recovery $_} }
    if (Test-Path $journal) {Select-String -Path $journal -Pattern 'MainEngineThread is returning (\d+)' | ForEach-Object {Record msi $_.Matches[0].Groups[1].Value}}
}
