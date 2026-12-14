function ConvertTo-GeaProcmonEvents {
    param([Parameter(ValueFromPipeline)]$Records, [Parameter(Mandatory)][string]$Executable)
    begin { $events = [Collections.Generic.List[object]]::new(); $truncated = $false; $readable = $false }
    process {
        foreach ($row in $Records) {
            if ($row.PSObject.Properties.Name -notcontains 'Operation' -or $row.PSObject.Properties.Name -notcontains 'Detail') { continue }
            $readable = $true
            $isExit = $row.Operation -eq 'Process Exit' -and $row.'Process Name' -eq 'GEA Desktop.exe'
            $isDeniedFile = $row.'Process Name' -eq 'GEA Desktop.exe' -and $row.Result -in @('ACCESS DENIED', 'SHARING VIOLATION') -and $row.Operation -in @('CreateFile', 'ReadFile', 'WriteFile', 'Load Image', 'QueryOpen', 'QueryDirectory', 'QueryInformationFile', 'SetInformationFile', 'CreateFileMapping', 'LockFile', 'UnlockFile', 'CloseFile', 'FileSystemControl')
            if ($isExit -or $isDeniedFile) {
                if ($events.Count -ge 50) { $truncated = $true; continue }
                $number = 0
                $processId = if ([int]::TryParse([string]$row.PID, [ref]$number) -and $number -gt 0) { $number } else { $null }
                $event = [ordered]@{ timeLocal = if ([string]$row.'Time of Day' -match '^\d{1,2}:\d{2}:\d{2}(?:\.\d{1,9})?(?: [AP]M)?$') { [string]$row.'Time of Day' } else { 'unknown' }; operation = if ($isExit) { 'exit' } else { [string]$row.Operation }; pid = $processId; result = if ($isExit) { 'unknown' } elseif ($row.Result -eq 'ACCESS DENIED') { 'access-denied' } else { 'sharing-violation' } }
                if ($isExit) {
                    $event.exitCode = if ([string]$row.Detail -match '(?:^|, )Exit Status: (0x[0-9a-fA-F]{1,8}|-?\d{1,10})(?:,|$)') { $Matches[1] } else { 'unknown' }
                } else {
                    $event.resourceType = 'file'
                    $directory = $Executable -replace '[^\\]+$', ''
                    $path = [string]$row.Path
                    if ($path.StartsWith($directory, [StringComparison]::OrdinalIgnoreCase) -and $path -notmatch '(?:^|\\)\.\.(?:\\|$)' -and $path -match '\\([a-zA-Z0-9_.-]+\.dll)$') {
                        $event.resourceType = 'installation-dll'
                        $event.fileName = $Matches[1]
                    }
                }
                $events.Add([pscustomobject]$event)
                continue
            }
            if ($row.Operation -notin @('Process Create', 'Process Start')) { continue }
            $detail = [string]$row.Detail
            $command = if ($detail -match '(?:^|, )Command line: (.+)') { $Matches[1] } else { '' }
            $matchesExecutable = $row.Path -eq $Executable
            if (-not $row.Path -and $row.Operation -eq 'Process Start' -and $row.'Process Name' -eq 'GEA Desktop.exe') {
                $matchesExecutable = $command -match ('^(?:"' + [regex]::Escape($Executable) + '"|' + [regex]::Escape($Executable) + ')(?:\s|$)')
            }
            if (-not $matchesExecutable) { continue }
            if ($events.Count -ge 50) { $truncated = $true; continue }
            $processId = $null
            $parentId = $null
            $number = 0
            if ([int]::TryParse([string]$row.PID, [ref]$number) -and $number -gt 0) {
                if ($row.Operation -eq 'Process Create') { $parentId = $number } else { $processId = $number }
            }
            if ($row.Operation -eq 'Process Create' -and $detail -match '(?:^|, )PID: (\d+)(?:,|$)') { $processId = [int]$Matches[1] }
            if ($row.Operation -eq 'Process Start' -and $detail -match '(?:^|, )Parent PID: (\d+)(?:,|$)') { $parentId = [int]$Matches[1] }
            $role = Get-GeaProcessRole $command
            $result = switch ([string]$row.Result) {
                'SUCCESS' { 'success' }
                'ACCESS DENIED' { 'access-denied' }
                'NAME NOT FOUND' { 'name-not-found' }
                'PATH NOT FOUND' { 'path-not-found' }
                'PRIVILEGE NOT HELD' { 'privilege-not-held' }
                'UNSUCCESSFUL' { 'unsuccessful' }
                default { 'unknown' }
            }
            $time = if ([string]$row.'Time of Day' -match '^\d{1,2}:\d{2}:\d{2}(?:\.\d{1,9})?(?: [AP]M)?$') { [string]$row.'Time of Day' } else { 'unknown' }
            $events.Add([pscustomobject]@{ timeLocal = $time; operation = if ($row.Operation -eq 'Process Create') { 'create' } else { 'start' }; pid = $processId; parentPid = $parentId; role = $role; result = $result })
        }
    }
    end { return @{ events = @($events.ToArray()); truncated = $truncated; readable = $readable } }
}

function Start-GeaProcmon([string]$Phase = 'launch') {
    $script:geaProcmonCapture = $null
    if (!$report.procmonCaptures) { $report.procmonCaptures = [ordered]@{} }
    $captureSeconds = if ($report.group -eq 'E') { 90 } else { 45 }
    $report.procmon = [ordered]@{ phase = $Phase; coverage = 'short-window-only'; maximumCaptureSeconds = $captureSeconds; status = 'unknown'; reason = 'windows-required'; startedUtc = [DateTime]::UtcNow.ToString('o'); timezone = [TimeZoneInfo]::Local.Id; events = @(); limit = 50; attribution = 'unknown' }
    $report.procmonCaptures[$Phase] = $report.procmon
    if ($report.group -eq 'E' -and $env:GEA_LAUNCH_WITHOUT_PROCMON -eq 'true') {
        $report.procmon.status = 'not-run'
        $report.procmon.reason = 'independent-launch-control'
        return
    }
    if (-not [OperatingSystem]::IsWindows()) { return }
    try {
        $report.procmon.reason = 'collector-start-failed'
        if (Get-Process -Name Procmon, Procmon64, Procmon64a -ErrorAction SilentlyContinue) { $report.procmon.reason = 'existing-collector'; return }
        $root = Join-Path $env:RUNNER_TEMP ('gea-360-procmon-' + [Guid]::NewGuid().ToString('N'))
        $null = New-Item -ItemType Directory -Path $root
        $tool = Join-Path $root 'Procmon64.exe'
        Invoke-WebRequest -Uri 'https://live.sysinternals.com/Procmon64.exe' -OutFile $tool -TimeoutSec 15 -ErrorAction Stop
        $signature = Get-AuthenticodeSignature -LiteralPath $tool
        if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(?:^|,\s*)CN=Microsoft Corporation(?:,|$)') { $report.procmon.reason = 'signature-unverified'; return }
        $report.procmon.toolVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo($tool).FileVersion
        $pml = Join-Path $root 'capture.pml'
        $report.procmon.captureStartedUtc = [DateTime]::UtcNow.ToString('o')
        $capture = Start-Process -FilePath $tool -ArgumentList @('/AcceptEula', '/Quiet', '/Minimized', '/NoFilter', '/Runtime', [string]$captureSeconds, '/BackingFile', ('"' + $pml + '"')) -PassThru
        $script:geaProcmonCapture = @{ process = $capture; tool = $tool; pml = $pml; csv = (Join-Path $root 'capture.csv') }
        $deadline = [DateTime]::UtcNow.AddSeconds(4)
        while (-not (Test-Path -LiteralPath $pml) -and -not $capture.HasExited -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 100 }
        if (-not (Test-Path -LiteralPath $pml) -or $capture.HasExited) { $report.procmon.reason = 'capture-not-ready'; return }
        $report.procmon.status = 'observing'
        $report.procmon.reason = 'short-capture'
    } catch { $report.procmon.reason = 'collector-start-failed' }
}

function Stop-GeaProcmon {
    if (-not $report.procmon -or $report.procmon.stoppedUtc) { return }
    $summaryJob = $null
    try {
        $capture = $script:geaProcmonCapture
        if (-not $capture) { return }
        $report.procmon.status = 'unknown'
        $report.procmon.reason = 'capture-timeout'
        if (-not $capture.process.WaitForExit(($report.procmon.maximumCaptureSeconds + 2) * 1000)) { $capture.process.Kill(); return }
        $report.procmon.captureExitCode = $capture.process.ExitCode
        $report.procmon.captureCompletedUtc = [DateTime]::UtcNow.ToString('o')
        $report.procmon.pmlBytes = if (Test-Path -LiteralPath $capture.pml) { (Get-Item -LiteralPath $capture.pml).Length } else { 0 }
        if (!$report.procmon.pmlBytes) { $report.procmon.reason = 'capture-file-unavailable'; return }
        $export = Start-Process -FilePath $capture.tool -ArgumentList @('/AcceptEula', '/Quiet', '/OpenLog', ('"' + $capture.pml + '"'), '/SaveAs', ('"' + $capture.csv + '"')) -PassThru
        if (-not $export.WaitForExit(45000)) { $export.Kill(); $report.procmon.reason = 'export-timeout'; return }
        $report.procmon.exportExitCode = $export.ExitCode
        if (-not (Test-Path -LiteralPath $capture.csv)) { $report.procmon.reason = 'export-file-unavailable'; return }
        $summaryJob = Start-Job -ArgumentList $capture.csv, $exe, ${function:ConvertTo-GeaProcmonEvents}.ToString(), ${function:Get-GeaProcessRole}.ToString() -ScriptBlock {
            param($Csv, $Executable, $Summarizer, $RoleReader)
            Set-Item Function:Get-GeaProcessRole ([scriptblock]::Create($RoleReader))
            $ErrorActionPreference = 'Stop'
            Set-Item Function:ConvertTo-GeaProcmonEvents ([scriptblock]::Create($Summarizer))
            & {
                Get-Content -LiteralPath $Csv -TotalCount 1
                Select-String -LiteralPath $Csv -SimpleMatch '","Process Create","', '","Process Start","', '","Process Exit","', '","ACCESS DENIED","', '","SHARING VIOLATION","' | ForEach-Object Line
            } | ConvertFrom-Csv | ConvertTo-GeaProcmonEvents -Executable $Executable
        }
        $null = Wait-Job -Job $summaryJob -Timeout 30
        if ($summaryJob.State -ne 'Completed') { $report.procmon.reason = 'summary-timeout-or-failure'; return }
        $summary = Receive-Job -Job $summaryJob -ErrorAction Stop
        if (-not $summary.readable) { $report.procmon.reason = 'export-schema-unavailable'; return }
        $report.procmon.events = $summary.events
        $report.procmon.truncated = $summary.truncated
        $report.procmon.status = 'observed'
        $report.procmon.reason = if ($summary.events.Count) { 'gea-process-events' } else { 'no-gea-process-events-target-unconfirmed' }
    } catch { $report.procmon.status = 'unknown'; $report.procmon.reason = 'collector-unavailable' }
    finally {
        if ($summaryJob) { Remove-Job -Job $summaryJob -Force -ErrorAction SilentlyContinue }
        $report.procmon.stoppedUtc = [DateTime]::UtcNow.ToString('o')
        try { Save-GeaReport } catch {}
    }
}
