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
        $lines=@(Get-Content $journal -TotalCount 250 -ErrorAction SilentlyContinue)+(Get-Content $journal -Tail 500 -ErrorAction SilentlyContinue)
        $codes=foreach($line in $lines) {
            if ($line -match "MainEngineThread is returning \d+|[Pp]olicy value '[A-Za-z]+' is \d+|[Aa]ction ended [\d:]+: [a-zA-Z0-9_]+\. Return value 3|[Ee]rror \d{4}|Installation success or error status: \d+|This installation is forbidden by system policy|not permitted by software restriction policy|Installation forbidden by system policy") {$Matches[0]}
        }
        Send msi @{markers=@($codes | Select-Object -Unique -Last 24)}
    }
    foreach($line in Get-Content -LiteralPath $events -ErrorAction SilentlyContinue | Select-Object -Last 14) {
        if ($line -match '^\d{4}-.* (armed|resume|window-or-host-not-ready|install-exit|launch-update|finished|launch-previous|previous-window|update-window|waiting-for-engine|error)') {Send recovery @{stage=$line}}
    }
}
