function Start-GeaTrace {
    $script:geaTraceJob = $null
    $report.trace = [ordered]@{
        startedUtc = [DateTime]::UtcNow.ToString('o')
        timezone = [TimeZoneInfo]::Local.Id
        processes = @{ status = 'unknown'; reason = 'windows-required'; events = @() }
        guard = @{ status = 'unknown'; reason = 'windows-required'; events = @() }
        crashes = @{ status = 'unknown'; reason = 'windows-required'; events = @() }
        attribution = 'unknown'
    }
    if (-not [OperatingSystem]::IsWindows()) { return }
    $report.trace.processes.reason = 'subscription-unavailable'
    $report.trace.guard.reason = 'not-collected'
    $report.trace.crashes.reason = 'not-collected'
    try {
        $script:geaTraceJob = Start-Job -ArgumentList $exe -ScriptBlock {
            param($Executable)
            $ErrorActionPreference = 'Stop'
            $subscriptions = @()
            try {
                foreach ($entry in @(@('create', 'Win32_ProcessStartTrace'), @('exit', 'Win32_ProcessStopTrace'))) {
                    $subscriptions += Register-CimIndicationEvent -Query ("SELECT * FROM " + $entry[1] + " WHERE ProcessName = 'GEA Desktop.exe'") -SourceIdentifier ('gea-trace-' + $entry[0])
                }
                [pscustomobject]@{ kind = 'ready' }
                $known = @{}
                $limit = [DateTime]::UtcNow.AddMinutes(30)
                $count = 0
                while ([DateTime]::UtcNow -lt $limit -and $count -lt 1000) {
                    $event = Wait-Event -Timeout 1 | Select-Object -First 1
                    if (-not $event) { continue }
                    try {
                        $item = $event.SourceEventArgs.NewEvent
                        $processId = [int]$item.ProcessID
                        $role = 'unknown'
                        $parentId = $null
                        if ($event.SourceIdentifier -eq 'gea-trace-create') {
                            $parentId = [int]$item.ParentProcessID
                            $process = Get-CimInstance Win32_Process -Filter "ProcessId=$processId" -OperationTimeoutSec 2 -ErrorAction SilentlyContinue
                            if ($process -and $process.ExecutablePath -eq $Executable) {
                                $command = [string]$process.CommandLine
                                $role = if (-not $command) { 'unknown' }
                                elseif ($command -match '(?:^|\s)--type=gpu-process(?:\s|$)') { 'gpu' }
                                elseif ($command -match '(?:^|\s)--type=renderer(?:\s|$)') { 'renderer' }
                                elseif ($command -match '--utility-sub-type=network\.mojom\.NetworkService(?:\s|$)') { 'network' }
                                elseif ($command -match '(?:^|\s)--type=utility(?:\s|$)') { 'utility' }
                                elseif ($command -match 'company-bootstrap\.mjs') { 'bootstrap' }
                                elseif ($command -notmatch '(?:^|\s)--type=') { 'main' }
                                else { 'unknown' }
                                $known[$processId] = $role
                            }
                        } elseif ($known.ContainsKey($processId)) { $role = $known[$processId] }
                        $exitCode = $null
                        if ($event.SourceIdentifier -eq 'gea-trace-exit') { $exitCode = [uint32]$item.ExitStatus }
                        [pscustomobject]@{
                            kind = 'process'
                            timeUtc = [DateTime]::FromFileTimeUtc([long]$item.TIME_CREATED).ToString('o')
                            action = if ($event.SourceIdentifier -eq 'gea-trace-create') { 'create' } else { 'exit' }
                            role = $role
                            pid = $processId
                            parentPid = $parentId
                            exitCode = $exitCode
                        }
                        $count++
                    } finally { Remove-Event -EventIdentifier $event.EventIdentifier -ErrorAction SilentlyContinue }
                }
                [pscustomobject]@{ kind = 'limit'; reason = 'observation-limit-reached' }
            } catch {
                [pscustomobject]@{ kind = 'unavailable'; reason = 'process-events-unavailable' }
            } finally {
                foreach ($subscription in $subscriptions) { Unregister-Event -SourceIdentifier $subscription.SourceIdentifier -ErrorAction SilentlyContinue }
            }
        }
        $deadline = [DateTime]::UtcNow.AddSeconds(10)
        do {
            $ready = @(Receive-Job -Job $script:geaTraceJob -Keep -ErrorAction SilentlyContinue)
            if (@($ready | Where-Object kind -eq 'ready').Count) {
                $report.trace.processes = @{ status = 'observing'; events = @(); source = 'cim-process-trace'; limit = 1000 }
                break
            }
            if ($script:geaTraceJob.State -in @('Completed', 'Failed', 'Stopped')) { break }
            Start-Sleep -Milliseconds 100
        } while ([DateTime]::UtcNow -lt $deadline)
    } catch {
        $report.trace.processes.reason = 'collector-start-failed'
    }
}

function Invoke-GeaTraceBoundedJob {
    param([scriptblock]$Collector, [object[]]$Arguments, [int]$Seconds = 10)
    $job = $null
    try {
        $job = Start-Job -ScriptBlock $Collector -ArgumentList $Arguments
        $null = Wait-Job -Job $job -Timeout $Seconds
        if ($job.State -ne 'Completed') { return @{ status = 'unknown'; reason = 'collector-timeout-or-failure'; events = @() } }
        $values = @(Receive-Job -Job $job -ErrorAction Stop)
        if ($values.Count -ne 1) { return @{ status = 'unknown'; reason = 'collector-result-unavailable'; events = @() } }
        return $values[0]
    } catch {
        return @{ status = 'unknown'; reason = 'collector-unavailable'; events = @() }
    } finally {
        if ($job) { Remove-Job -Job $job -Force -ErrorAction SilentlyContinue }
    }
}

function Stop-GeaTrace {
    if (-not $report.trace -or $report.trace.stoppedUtc) { return }
    try {
        if ($script:geaTraceJob) {
            $observations = @(Receive-Job -Job $script:geaTraceJob -Keep -ErrorAction SilentlyContinue)
            $report.trace.processes.events = @($observations | Where-Object kind -eq 'process' | Select-Object timeUtc, action, role, pid, parentPid, exitCode)
            if (@($observations | Where-Object kind -eq 'ready').Count) {
                $report.trace.processes.status = 'observed'
                $report.trace.processes.coverage = if (@($observations | Where-Object kind -eq 'limit').Count) { 'limited' } else { 'until-stop' }
                if (@($observations | Where-Object kind -eq 'unavailable').Count) {
                    $report.trace.processes.status = 'partial'
                    $report.trace.processes.coverage = 'interrupted'
                }
            }
            Remove-Job -Job $script:geaTraceJob -Force -ErrorAction SilentlyContinue
            $script:geaTraceJob = $null
        }
        if (-not [OperatingSystem]::IsWindows()) { return }
        $report.trace.crashes = Invoke-GeaTraceBoundedJob -Arguments @($report.trace.startedUtc) -Collector {
            param($StartedUtc)
            try {
                $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Id = 1000, 1001; StartTime = [DateTime]::Parse($StartedUtc).ToLocalTime() } -MaxEvents 200 -ErrorAction Stop)
                $matching = @(foreach ($event in $events) {
                    if ($event.ProviderName -notin @('Application Error', 'Windows Error Reporting')) { continue }
                    $xml = [xml]$event.ToXml()
                    $data = @{}
                    foreach ($field in $xml.Event.EventData.Data) { $data[[string]$field.Name] = [string]$field.InnerText }
                    if ($data.AppName -ne 'GEA Desktop.exe' -and $data.P1 -ne 'GEA Desktop.exe') { continue }
                    $code = 'unknown'
                    if ($data.ExceptionCode -match '^[0-9a-fA-F]{8}$') { $code = $data.ExceptionCode.ToLowerInvariant() }
                    $processId = $null
                    if ($data.ProcessId -match '^0x[0-9a-fA-F]{1,8}$') { $processId = [Convert]::ToUInt32($data.ProcessId.Substring(2), 16) }
                    [pscustomobject]@{ timeUtc = $event.TimeCreated.ToUniversalTime().ToString('o'); eventId = [int]$event.Id; role = 'unknown'; pid = $processId; exceptionCode = $code }
                })
                @{ status = 'observed'; events = $matching; queryLimit = 200; scanLimitReached = ($events.Count -eq 200); source = 'application-event-log' }
            } catch {
                if ($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound*') { @{ status = 'observed'; events = @(); source = 'application-event-log' } }
                else { @{ status = 'unknown'; reason = 'application-events-unavailable'; events = @() } }
            }
        }
        $report.trace.guard = Invoke-GeaTraceBoundedJob -Arguments @($report.trace.startedUtc) -Seconds 15 -Collector {
            param($StartedUtc)
            $ErrorActionPreference = 'Stop'
            try {
                $process = Get-Process -Name '360LogCenter' -ErrorAction SilentlyContinue | Where-Object MainWindowHandle -ne 0 | Select-Object -First 1
                if (-not $process) {
                    $roots = @($env:ProgramFiles, [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')) | Where-Object { $_ } | ForEach-Object { Join-Path $_ '360\360safe' } | Where-Object { Test-Path -LiteralPath $_ }
                    $logCenter = $roots | ForEach-Object { Get-ChildItem -LiteralPath $_ -Filter '360LogCenter.exe' -File -Recurse -ErrorAction SilentlyContinue } | Select-Object -First 1
                    if (-not $logCenter) { return @{ status = 'unknown'; reason = 'log-center-missing'; events = @() } }
                    $signature = Get-AuthenticodeSignature -LiteralPath $logCenter.FullName
                    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Qihu|Qihoo|360') { return @{ status = 'unknown'; reason = 'log-center-signature-unverified'; events = @() } }
                    try { $null = Start-Process -FilePath $logCenter.FullName -WorkingDirectory $logCenter.DirectoryName -PassThru }
                    catch { return @{ status = 'unknown'; reason = 'log-center-launch-denied'; events = @() } }
                    $deadline = [DateTime]::UtcNow.AddSeconds(4)
                    do {
                        $process = Get-Process -Name '360LogCenter' -ErrorAction SilentlyContinue | Where-Object MainWindowHandle -ne 0 | Select-Object -First 1
                        if ($process) { break }
                        Start-Sleep -Milliseconds 200
                    } while ([DateTime]::UtcNow -lt $deadline)
                }
                if (-not $process) { return @{ status = 'unknown'; reason = 'log-center-window-unavailable'; events = @() } }
                $signature = Get-AuthenticodeSignature -LiteralPath $process.Path
                if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Qihu|Qihoo|360') { return @{ status = 'unknown'; reason = 'log-center-signature-unverified'; events = @() } }
                Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
                $window = [System.Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
                $nodes = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
                $selected = $false
                foreach ($node in $nodes) {
                    if ($node.Current.Name -ne '拦截记录') { continue }
                    $pattern = $null
                    if ($node.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) { $pattern.Select(); $selected = $true; break }
                    if ($node.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke(); $selected = $true; break }
                }
                if (-not $selected) { return @{ status = 'unknown'; reason = 'intercept-tab-unreadable'; events = @() } }
                Start-Sleep -Milliseconds 300
                $nodes = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
                $matching = @(foreach ($node in $nodes) {
                    if ($node.Current.ControlType -notin @([System.Windows.Automation.ControlType]::DataItem, [System.Windows.Automation.ControlType]::ListItem)) { continue }
                    $text = $node.Current.Name
                    $children = $node.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
                    foreach ($child in $children) { $text += "`n" + $child.Current.Name }
                    if ($text -notmatch '(?i)GEA Desktop\.exe' -or $text -notmatch '(?<time>\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})') { continue }
                    $time = [DateTime]::MinValue
                    if (-not [DateTime]::TryParseExact($Matches.time, 'yyyy-MM-dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeLocal, [ref]$time)) { continue }
                    if ($time.ToUniversalTime() -lt [DateTime]::Parse($StartedUtc).ToUniversalTime()) { continue }
                    [pscustomobject]@{ timeUtc = $time.ToUniversalTime().ToString('o'); action = if ($text -match '自动阻止|已阻止') { 'blocked' } else { 'unknown' }; operation = if ($text -match '进程创建') { 'process-create' } else { 'unknown' }; initiatorRole = 'unknown'; targetRole = 'unknown'; pid = $null }
                })
                $matching = @($matching | Select-Object -First 100)
                @{ status = if ($matching.Count) { 'observed' } else { 'unknown' }; reason = if ($matching.Count) { 'gea-mentioned-target-unconfirmed' } else { 'no-readable-gea-rows' }; source = 'log-center-ui'; events = $matching }
            } catch { @{ status = 'unknown'; reason = 'log-center-unreadable'; events = @() } }
        }
    } catch {
        $report.trace.collectorFailure = 'unknown'
    } finally {
        $report.trace.stoppedUtc = [DateTime]::UtcNow.ToString('o')
        try { Save-GeaReport } catch {}
    }
}
