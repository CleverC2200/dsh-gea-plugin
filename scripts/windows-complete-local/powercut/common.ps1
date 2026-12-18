$ErrorActionPreference='Stop'
if ($env:COMPUTERNAME -ne 'GEA-VM' -or $env:USERNAME -ne 'GeaTest') {throw 'Test guest only'}
$wire=[IO.Ports.SerialPort]::new('COM1',115200,'None',8,'One')
$wire.Open()
function Send($action,$data) {
    $msg=@{action=$action;data=$data;at=[DateTime]::UtcNow.ToString('o')} | ConvertTo-Json -Depth 5 -Compress
    $wire.WriteLine("GEA $msg")
}
function Boot {
    $os=Get-CimInstance Win32_OperatingSystem
    $event=Get-WinEvent -FilterHashtable @{LogName='System';Id=41,6008;StartTime=$os.LastBootUpTime.AddSeconds(-10)} -ErrorAction SilentlyContinue
    Send boot @{time=$os.LastBootUpTime.ToUniversalTime().ToString('o');user=$env:USERNAME;version=$os.Version;power=@($event | ForEach-Object Id);volume=(Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='C:'").VolumeSerialNumber}
}
$version='0.2.0-rc.2.20261215.907'
$exe='C:\GEA\GEA Desktop.exe'
$setup='C:\GeaTest\replay.exe'
$entry='HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce'
$plan='HKCU:\Software\Synear GEA\PendingUpdate'
$registry='HKCU:\Software\Synear GEA\Installer'
$journal=Join-Path $env:TEMP "Synear-GEA-$version.log"
$events=Join-Path $env:TEMP "Synear-GEA-$version-recovery.log"
function Command {
    if (Test-Path $entry) {return (Get-Item $entry).GetValue('!Synear GEA Update')}
}
function Status {
    return (Get-ItemProperty -LiteralPath $registry -ErrorAction SilentlyContinue).Version
}
function HasLog($text) {
    return (Test-Path $events) -and (Select-String -LiteralPath $events -Pattern $text -Quiet -ErrorAction SilentlyContinue)
}
function BootId {
    (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')
}
function Fail($err) {
    Send fail @{line=$err.InvocationInfo.ScriptLineNumber;script=$err.InvocationInfo.MyCommand.Name;type=$err.Exception.GetType().Name;code=$err.Exception.HResult;reason=$err.FullyQualifiedErrorId.Split(',')[0].Substring(0,[Math]::Min(65,$err.FullyQualifiedErrorId.Split(',')[0].Length))}
}

$policy='HKLM:\Software\Policies\Microsoft\Windows\Installer'
function SendPolicy {
    $principal=[Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    $configured=(Get-ItemProperty $policy -ErrorAction SilentlyContinue).DisableMSI
    Send environment @{disableMsi=$configured;elevated=$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)}
}
function Diagnostic {
    $len=(Get-Item $journal -ErrorAction SilentlyContinue).Length
    Send diagnostic @{bytes=$len;pending=(Test-Path $plan);entry=[bool](Command);target=(Status)}
    if ($len) {
        if ((Status) -ne $version -or (HasLog ' finished [1-9]')) {FailureTrace}
        $lines=@(Get-Content $journal -TotalCount 250 -ErrorAction SilentlyContinue)+(Get-Content $journal -Tail 500 -ErrorAction SilentlyContinue)
        $codes=foreach($line in $lines) {
            if ($line -match "MainEngineThread is returning \d+|[Pp]olicy value '[A-Za-z]+' is \d+|[Aa]ction ended [\d:]+: [a-zA-Z0-9_]+\. Return value 3|[Ee]rror \d{4}|Installation success or error status: \d+|This installation is forbidden by system policy|not permitted by software restriction policy|Installation forbidden by system policy") {$Matches[0]}
        }
        Send msi @{markers=@($codes | Select-Object -Unique -Last 24)}
    }
    foreach($line in Get-Content -LiteralPath $events -ErrorAction SilentlyContinue | Select-Object -Last 14) {
        $line=([string]$line).TrimStart([char]0)
        if ($line -match '^\d{4}-.* (user-install|shortcuts-ready|shortcuts-incomplete|shortcut-error|progress-error|armed|verified-files|payload-damaged|repair-start|registration-error|owner-mismatch|resume|window-or-host-not-ready|install-exit|launch-update|finished|launch-previous|previous-window|update-window|waiting-for-engine|error)') {Send recovery @{stage=[string]$line}}
    }
}

function CheckAccess {
    $checks=foreach ($path in @('C:\GEA','C:\GEA\resources','C:\GEA\GEA Desktop.exe','C:\GEA\resources\app.asar','C:\GEA\Uninstall GEA Desktop.exe')) {
        if (!(Test-Path $path)) {continue}
        $acl=Get-Acl -LiteralPath $path
        $writable=$null
        if ([IO.File]::Exists($path)) {
            try {
                $h=[IO.File]::Open($path,'Open','Write','ReadWrite')
                $h.Dispose()
                $writable=$true
            } catch {$writable=$false}
        }
        @{file=$path;owned=$acl.Owner.EndsWith('\GeaTest');writable=$writable;acl=@($acl.Access | ForEach-Object {$_.IdentityReference.Value.Split('\')[-1]+' '+$_.FileSystemRights})}
    }
    Send access @{checks=$checks}
}
function FailureTrace {
    if (!(Test-Path $journal)) {return}
    $pattern='Return value 3|Error [1-9]\d{3}|Product: Synear GEA --|Error \d+\.|Access is denied|insufficient privileges|disallowed|failed to|cannot (?:create|write|delete|open|access)|blocked by|not permitted|bad configuration|forbidden by|system error [1-9]|Note: 1: (?:130[0-9]|13[1-9][0-9]|14[0-9]{2}|2[35][0-9]{2})'
    $fail=Select-String -LiteralPath $journal -Pattern 'Return value 3|Product: Synear GEA --|Error [1-9]\d{3}\.' -Context 12,1 -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($fail) {
        foreach($row in @($fail.Context.PreContext)+@($fail.Line)) {
            if ($row -match 'PROPERTY CHANGE|Command Line|PASSWORD|CustomActionData|Property\(') {continue}
            if ($row -match 'Executing op:|Error|Product:|Note:|failed|Return value|access|rejected|denied|requires|warning') {
                $clean=([string]$row -replace '([A-Za-z0-9+/]{48,})','*' -replace '([A-Z_]+=[^ ]+ )+','* ')
                Send firstFailure @{line=$clean.Substring(0,[Math]::Min(400,$clean.Length))}
            }
        }
    }
    $found=Select-String -LiteralPath $journal -Pattern $pattern -Context 4,1 -ErrorAction SilentlyContinue | Select-Object -First 12
    foreach ($hit in $found) {
        $before=@($hit.Context.PreContext | ForEach-Object {if($_ -match 'Executing op: ([a-zA-Z]+)|Action (?:start|ended) [\d:]+: (\w+)|Note: 1: (\d+)|Error (\d+)') {$Matches[0]}})
        $label=([string]$hit.Line -replace '([A-Za-z0-9+/]{48,})','*' -replace '([A-Z_]+=[^ ]+ )+','* ')
        if ($label -match 'PROPERTY CHANGE|Command Line|PASSWORD|CustomActionData|Property\(') {continue}
        Send failureTrace @{line=$hit.LineNumber;issue=$label.Substring(0,[Math]::Min(400,$label.Length));prior=$before}
    }
}

function Registration {
    $id='6a6743eb-e8a2-51c1-bd58-37428caebe5c'
    $legacy=(Get-ItemProperty "HKCU:\Software\$id" -ErrorAction SilentlyContinue).InstallLocation
    $uninstall=(Get-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$id" -ErrorAction SilentlyContinue)
    $saved=(Get-ItemProperty $plan -ErrorAction SilentlyContinue).LegacyVersion
    return @{legacy=[bool]$legacy;legacyVersion=$uninstall.DisplayVersion;command=[bool]$uninstall.UninstallString;uninstaller=(Test-Path 'C:\GEA\Uninstall GEA Desktop.exe');exe=(Test-Path $exe);saved=$saved;version=(Status)}
}

function Seed {
    Send baseline-start @{installer=(Get-FileHash $setup).Hash}
    $p=Start-Process "C:\GeaTest\previous.exe" -ArgumentList '/S /D=C:\GEA' -PassThru
    if (!$p.WaitForExit(780000) -or $p.ExitCode -ne 0 -or !(Test-Path $exe)) {throw 'baseline-failed'}
    $hash=(Get-FileHash 'C:\GEA\resources\app.asar').Hash
    if ($hash -ne 'F7D12312C63B335002FDABBDE49CC2BF99ACE37C26AD52273A5B4CD336483B78') {throw 'baseline-hash'}
    foreach ($i in 1..3) {
        $dir="C:\GEA.new-{$([Guid]::NewGuid())}"
        $null=New-Item -Type Directory "$dir\resources"
        Copy-Item $exe "$dir\GEA Desktop.exe"
        Copy-Item 'C:\GEA\resources\app.asar' "$dir\resources\app.asar"
        if ($i -eq 2) {Copy-Item 'C:\GEA\7zip-installer-LICENSE.txt' $dir}
    }
    [IO.File]::WriteAllText('C:\GEA\local-user-note.test','keep-me')
    if (Test-Path 'C:\GeaTest\protected') {
        & icacls.exe 'C:\GEA' /deny 'GeaTest:(OI)(CI)(WD,AD,DC,DE,WA,WEA)' | Out-Null
        if ($LASTEXITCODE) {throw 'old-access'}
        & net.exe localgroup Administrators GeaTest /delete | Out-Null
        if ($LASTEXITCODE) {throw 'standard-user'}
    }
    Send baseline-ready @{hash=$hash;pending=(Test-Path $plan)}
    $wire.Close()
    shutdown.exe /s /t 5 /d p:0:0

}

$script:seenTitle=''
$script:seenConsent=$false
$script:probeTime=[datetime]::MinValue
function WatchProgress {
    if ((Get-Date) -lt $script:probeTime) {return}
    $script:probeTime=(Get-Date).AddMilliseconds(500)
    if (Get-Process consent -ErrorAction SilentlyContinue) {
        if (!$script:seenConsent) {Send consent @{detected=$true}}
        $script:seenConsent=$true
    }
    $p=Get-Process -Name GEA-Recovery -ErrorAction SilentlyContinue | Where-Object MainWindowHandle -ne 0 | Select-Object -First 1
    if ($p -and $p.MainWindowTitle -like 'Synear GEA*' -and $script:seenTitle -ne $p.MainWindowTitle) {
        $script:seenTitle=[string]$p.MainWindowTitle
        Send window @{title=$script:seenTitle;responding=$p.Responding;pid=$p.Id}
    }
}
function CheckLinks {
    $shell=New-Object -ComObject WScript.Shell
    $desktop=Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Synear GEA.lnk'
    $menu=Join-Path ([Environment]::GetFolderPath('Programs')) 'Synear GEA.lnk'
    $links=foreach ($linkPath in $desktop,$menu) {
        (Test-Path $linkPath) -and $shell.CreateShortcut($linkPath).TargetPath -eq $exe
    }
    Send shortcuts @{desktop=$links[0];programs=$links[1]}
    return ($links[0] -and $links[1])
}
