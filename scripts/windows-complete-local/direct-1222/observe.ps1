param([string]$Executable)
$ErrorActionPreference='Stop'
if($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_REPOSITORY -ne 'CleverC2200/dsh-gea-plugin'){throw 'scope'}
. "$PSScriptRoot\..\360-ui.ps1"
$profileFolder=Join-Path $env:APPDATA 'Synear GEA\DSH\profiles\desktop'
$records=Join-Path $profileFolder 'gea\plugin-updates'
$items=@(Get-CimInstance Win32_Process | Where-Object {$_.ExecutablePath -ieq $Executable})
$ports=@(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object {$_.OwningProcess -in $items.ProcessId})
$rows=@(foreach($i in $items){
    $p=Get-Process -Id $i.ProcessId -ErrorAction SilentlyContinue
    $kind=if ($i.CommandLine -match 'dsh-desktop-host'){'host'}elseif($i.CommandLine -match 'company-bootstrap'){'prepare'}elseif($i.CommandLine -match '--type=([a-z-]+)'){$Matches[1]}else{'other'}
    $updated=$i.CommandLine -match '(?:^|\s)--updated(?:\s|$)'
    $title=if ($p.MainWindowTitle -match 'GEA|DeepSeek'){'product'}elseif($p.MainWindowTitle){'other'}else{'none'}
    [ordered]@{pid=$i.ProcessId;parent=$i.ParentProcessId;kind=$kind;updated=$updated;session=$i.SessionId;title=$title;responsive=$p.Responding;listens=@($ports|Where-Object OwningProcess -eq $i.ProcessId).Count}
})
$stages=@(foreach($n in 'startup-trial','startup-regular','trial-observation'){
    $f=Join-Path $records "$n.json"
    if(Test-Path $f){
        $r=Get-Content $f -Raw | ConvertFrom-Json
        [ordered]@{name=$n;version=$r.desktopVersion;processes=@($r.processes|Select-Object stage,elapsedMs);stage=$r.stage}
    }
})
try{$ui=Invoke-Gea360UiAction 'snapshot'}catch{$ui=@{state='unavailable'}}
$os=Get-CimInstance Win32_OperatingSystem
[ordered]@{os=$os.Caption;build=$os.BuildNumber;explorer=[bool](Get-Process explorer -ErrorAction SilentlyContinue);app=$rows;stages=$stages;window=$ui.state;controls=$ui.controls;markers=$ui.errorMarkers}|ConvertTo-Json -Depth 5 -Compress
