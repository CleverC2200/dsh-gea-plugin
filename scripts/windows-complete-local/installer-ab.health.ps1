param([Parameter(Mandatory)][ValidateRange(0,11)][int]$Index)
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or (Test-Path 'D:\GEA')) { throw 'isolated machine required' }
$rec=Get-Content observation.json -Raw | ConvertFrom-Json
if ($rec.package -ne 'B' -or $rec.nsExec -or $rec.run -ne $env:GITHUB_RUN_ID -or $rec.sha -ne $env:GITHUB_SHA) { throw 'wrong input' }
if ($Index -gt 0 -and ($rec.stage -ne 'defense-verified' -or $rec.installedGuard.status -ne 'Valid' -or $rec.installedGuard.sha256 -ne '4bf3d9299f170f9b968608584cda9757b26aff187cfc4f51fdcbd5e23b49dddc')) { throw 'wrong security software' }
$os=Get-CimInstance Win32_OperatingSystem
$cpu=Get-CimInstance Win32_Processor | Select-Object -First 1
$worker=@(Get-Process 'Runner.Worker' -ErrorAction SilentlyContinue)
if ($worker.Count -ne 1) { throw 'runner observer missing' }
$start=([datetime]$rec.time).ToUniversalTime()
$boot=Get-WinEvent -FilterHashtable @{LogName="System";ProviderName="Microsoft-Windows-Kernel-General";Id=12} -MaxEvents 1 -ErrorAction SilentlyContinue
$bootId=if ($boot) { $boot.RecordId } else { (Get-Process -Id 4).StartTime.ToFileTimeUtc().ToString() }
$delay=if ($Index -eq 0) { 30 } elseif ($Index -eq 1) { 0 } else { 10 }
$health=[ordered]@{index=$Index;run=$env:GITHUB_RUN_ID;sha=$env:GITHUB_SHA;boot=$bootId;worker=$worker[0].Id;cpu=$cpu.Name;processors=[Environment]::ProcessorCount;build=$os.BuildNumber;patch=(Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').UBR;guardVersion=[string]$rec.installedGuard.version;defense=$false;storage=$true;probes=0;https=$false;resets=0;drivers=@();samples=@()}
foreach ($i in 1..3) {
    if ($delay) { Start-Sleep -Seconds $delay }
    $file=Join-Path $env:RUNNER_TEMP "disk-$Index-$i.txt"
    $mark=[guid]::NewGuid().ToString('N')
    [IO.File]::WriteAllText($file,$mark)
    if ([IO.File]::ReadAllText($file) -ne $mark) { $health.storage=$false }
    $active=[bool]((Get-Process -Name ZhuDongFangYu -ErrorAction SilentlyContinue) -or (Get-Service -Name ZhuDongFangYu -ErrorAction SilentlyContinue | Where-Object Status -eq Running))
    $drivers=@(Get-CimInstance Win32_SystemDriver | Where-Object { $_.Name -match '^(360|QH)' -and $_.State -eq 'Running' } | ForEach-Object Name | Sort-Object)
    $health.samples+=@{ticks=[Environment]::TickCount64;active=$active;drivers=$drivers}
    $health.probes++
    $health.drivers=$drivers
    if ($active -ne ($Index -gt 0)) { break }
}
$health.defense=$active
try {
    $response=Invoke-WebRequest -Method Head -Uri 'https://github.com/' -TimeoutSec 8 -MaximumRetryCount 0
    $health.https=$response.StatusCode -eq 200
} catch { $health.connectionError=$_.Exception.GetBaseException().GetType().Name }
$health.events=@(Get-WinEvent -FilterHashtable @{LogName='System';Id=41,1001,1074,6008,7031,7034;StartTime=$start} -ErrorAction SilentlyContinue | Select-Object -First 12 | ForEach-Object { @{id=$_.Id;source=$_.ProviderName;stamp=$_.TimeCreated.ToUniversalTime().ToString('o')} })
$health.resets=@($health.events|Where-Object { $_.id -in 41,6008 }).Count
$health.uptime=[Environment]::TickCount64
$health.utc=[datetime]::UtcNow.ToString('o')
$health | ConvertTo-Json -Depth 7 | Set-Content "health-$Index.json" -Encoding utf8
Write-Host ("HEALTH "+($health | ConvertTo-Json -Depth 7 -Compress))
if ($health.probes -ne 3 -or !$health.storage -or $health.resets -or $active -ne ($Index -gt 0)) { throw 'health check failed' }
