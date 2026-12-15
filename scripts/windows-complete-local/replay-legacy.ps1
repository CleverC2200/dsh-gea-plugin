. "$PSScriptRoot/replay-common.ps1"
$old=Package '0.2.0-rc.2.20261211.2'
$new=Package '0.2.0-rc.2.20261214.1'
InstallBase $old
$baseHash=(Get-FileHash $asar).Hash
function Replay([string]$mode) {
    $before=@(Get-ChildItem D:\ -Directory -Filter 'GEA.new-*' | ForEach-Object FullName)
    $watch=[Diagnostics.Stopwatch]::StartNew()
    $p=Start-Process $new -ArgumentList '--updated /S --force-run' -PassThru
    $stage=$null
    $interrupted=$false
    $seen=$null
    $limit=0
    while (!$p.HasExited -and $watch.Elapsed.TotalSeconds -lt 320) {
        if (!$stage) {$stage=Get-ChildItem D:\ -Directory -Filter 'GEA.new-*' | Where-Object {$_.FullName -notin $before} | Select-Object -First 1 -ExpandProperty FullName}
        if ($stage) {
            $mid=[IO.File]::Exists("$stage\resources\app.asar")
            $end=[IO.File]::Exists("$stage\7zip-installer-LICENSE.txt")
            if (($mode -like 'early*' -and $mid -and ![IO.File]::Exists("$stage\vulkan-1.dll")) -or ($mode -eq 'staged' -and $end -and [IO.Directory]::Exists($dest))) {
                $p.Kill()
                $interrupted=$true
                break
            }
            $now="$mid/$end"
            if ($seen -ne $now) { Record $mode @{tick=$watch.ElapsedMilliseconds;archive=$mid;license=$end}; $seen=$now }
        }
        if ($watch.Elapsed.TotalSeconds -gt $limit) {
            $limit+=20
            Record progress @{phase=$mode;seconds=[int]$watch.Elapsed.TotalSeconds;extract=@(Get-Process dsh-7za -ErrorAction SilentlyContinue).Count;cpu=$p.CPU}
        }
        Start-Sleep -Milliseconds $(if ($mode -eq 'staged' -and $mid) {5} else {100})
    }
    if (!$p.WaitForExit(8000)) {Record stalled (State); throw 'No process exit at deadline'}
    Start-Sleep -Seconds 5
    $after=State
    Record $mode @{exit=$p.ExitCode;ms=$watch.ElapsedMilliseconds;injected=$interrupted;state=$after}
    if ($mode -ne 'retry' -and (!$interrupted -or $after.hash -ne $baseHash)) {throw 'Interrupted before-switch case missed'}
    if ($mode -eq 'retry' -and ($p.ExitCode -ne 0 -or $after.hash -ne '16aa16e45b810f8e4eac584cf0ff04d941d31277e87743259f2d4fd6f3e11e7f')) {throw 'Retry did not activate expected payload'}
}
Replay early1
Replay staged
Replay early2
Replay retry
Start-Sleep -Seconds 15
Record settled (State)
