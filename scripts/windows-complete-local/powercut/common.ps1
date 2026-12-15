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
