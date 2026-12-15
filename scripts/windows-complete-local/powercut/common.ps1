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
