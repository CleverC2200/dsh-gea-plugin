. "$PSScriptRoot/replay-common.ps1"
$old=Package '0.2.0-rc.2.20261211.2'
$new=Package '0.2.0-rc.2.20261214.1'
InstallBase $old
$original=(Get-FileHash $asar).Hash
function TryFault($mode){
    $timer=[Diagnostics.Stopwatch]::StartNew()
    $lock=$null
    $stopped=$false
    $children=@()
    $duplicate=$null
    $triggerMs=$null
    try {
        if ($mode -eq 'held-file') {$lock=[IO.File]::Open($asar,'Open','Read','Read')}
        $p=Start-Process $new -ArgumentList '--updated /S --force-run' -PassThru
        while (!$p.HasExited -and $timer.Elapsed.TotalSeconds -lt 325) {
            $items=@(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($p.Id)")
            foreach ($item in $items) {
                if ($item.Name -notin @('dsh-7za.exe','powershell.exe')) {continue}
                if ($item.Name -notin $children){$children+=$item.Name}
                $extract=$mode -eq 'extract-exit' -and $item.Name -eq 'dsh-7za.exe'
                $watch=$mode -eq 'watch-exit' -and $item.Name -eq 'powershell.exe' -and $item.CommandLine -match 'gea-installer-recovery\.ps1'
                if (!$stopped -and ($extract -or $watch)){
                    $child=Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue
                    if ($child -and $child.Path -eq $item.ExecutablePath -and $child.StartTime -ge $p.StartTime) {
                        $child.Kill()
                        $child.WaitForExit()
                        $stopped=$true
                        $triggerMs=$timer.ElapsedMilliseconds
                        Record injected @{case=$mode;at=$triggerMs;child=$item.Name}
                    }
                }
                if ($mode -eq 'held-file' -and !$duplicate -and $item.Name -eq 'dsh-7za.exe'){
                    $duplicate=Start-Process $new -ArgumentList '--updated /S --force-run' -PassThru
                    $done=$duplicate.WaitForExit(5000)
                    Record duplicate @{returned=$done;exit=$duplicate.ExitCode;dirs=(State).dirs.Count}
                }
            }
            Start-Sleep -Milliseconds 120
        }
    }finally{if ($lock){$lock.Dispose()}}
    if (!$p.HasExited){Record deadline (State);throw 'Did not exit in 325 s'}
    $elapsed=$timer.ElapsedMilliseconds
    Start-Sleep -Seconds 3
    $s=State
    $fails=@(Get-ChildItem "$env:LOCALAPPDATA\synear-gea-desktop-updater\installer-logs" -Filter 'extract-failure-*.log' -ErrorAction SilentlyContinue)
    Record $mode @{ms=$elapsed;exit=$p.ExitCode;injected=$stopped;seen=$children;extractReports=$fails.Count;state=$s}
    if ($mode -ne 'held-file' -and !$stopped) {throw 'Missed injection'}
    if ($s.hash -ne $original){throw 'Version changed'}
}
TryFault extract-exit
TryFault watch-exit
TryFault held-file
