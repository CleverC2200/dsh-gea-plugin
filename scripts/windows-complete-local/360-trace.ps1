function Get-GeaProcessRole([string]$Command) {
    if (-not $Command) { return 'unknown' }
    if ($Command -match '(?:^|\s)--type=gpu-process(?:\s|$)') { return 'gpu' }
    if ($Command -match '(?:^|\s)--type=renderer(?:\s|$)') { return 'renderer' }
    if ($Command -match '--utility-sub-type=network\.mojom\.NetworkService(?:\s|$)') { return 'network' }
    if ($Command -match '(?:^|\s)--type=utility(?:\s|$)') { return 'utility' }
    if ($Command -match 'company-bootstrap\.mjs') {
        if ($Command -match '(?:^|\s)--recover-installation(?:\s|$)') { return 'bootstrap-recovery' }
        return 'bootstrap'
    }
    if ($Command -notmatch '(?:^|\s)--type=') { return 'untyped' }
    return 'unknown'
}

function Get-GeaRetainedFiles($Files) {
    $result = @{status='observed';states=@{}}
    foreach ($key in $Files.Keys) {
        $source = $Files[$key]
        try {
            if (!$source.file -or $source.hash -notmatch '^[a-f0-9]{64}$') { throw 'unverified-source' }
            $state = if (!(Test-Path -LiteralPath $source.file -PathType Leaf -ErrorAction Stop)) { 'missing' }
                elseif ((Get-FileHash -LiteralPath $source.file -ErrorAction Stop).Hash -eq $source.hash) { 'matched' }
                else { 'changed' }
            $result[$key] = $state -eq 'matched'
            $result.states[$key] = $state
        } catch {
            $result.states[$key] = 'unknown'
            $result.status = 'partial'
        }
    }
    return $result
}

function Get-GeaLaunchFailure($Exception, [string]$File) {
    $errorInfo = @{type=$Exception.GetType().Name; hresult=$Exception.HResult; nativeCode=$null; file='unknown'}
    $cause = $Exception.GetBaseException()
    if ($cause -is [ComponentModel.Win32Exception]) { $errorInfo.nativeCode = $cause.NativeErrorCode; $errorInfo.nativeHresult = $cause.HResult }
    if ($File) {
        try {
            $errorInfo.file = if (Test-Path -LiteralPath $File -PathType Leaf -ErrorAction Stop) { 'present' } else { 'missing' }
            if ($errorInfo.file -eq 'present') { $errorInfo.sha256 = (Get-FileHash -LiteralPath $File -ErrorAction Stop).Hash }
        } catch { $errorInfo.readable = $false }
    }
    return $errorInfo
}

function Start-GeaResumeInstaller([string]$Setup, $Record, [scriptblock]$Launch = { [Diagnostics.Process]::Start($args[0]) }) {
    $start = [Diagnostics.ProcessStartInfo]::new($Setup, '--updated /S --force-run')
    $start.UseShellExecute = $true
    $start.WorkingDirectory = $PWD.Path
    $Record.parentPid = $PID
    $Record.returned = $false
    $Record.startedUtc = [DateTime]::UtcNow.ToString('o')
    try { $process = & $Launch $start }
    catch {
        $Record.failure = Get-GeaLaunchFailure $_.Exception $Setup
        throw
    }
    if (!$process) { throw 'resume-no-process-returned' }
    $Record.returned = $true
    $Record.pid = $process.Id
    return $process
}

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
        $installers = @($report.stages['build-updates'].candidates.artifact | Where-Object { $_ -cmatch '^Synear-GEA-0\.2\.0-rc\.2\.2026\d{4}\.\d{1,3}-win-x64-signed\.exe$' })
        $traceNames = @('GEA Desktop.exe','dsh-7za.exe','GEA-Recovery.exe','msiexec.exe') + $installers
        $filter = ($traceNames | ForEach-Object { "ProcessName = '$_'" }) -join ' OR '
        $script:geaTraceJob = Start-Job -ArgumentList $exe, $filter, ${function:Get-GeaProcessRole}.ToString(), ($installers -join '|') -ScriptBlock {
            param($Executable, $Filter, $RoleReader, $Candidates)
            $names = $Candidates -split '\|'
            Set-Item Function:Get-GeaProcessRole ([scriptblock]::Create($RoleReader))
            $ErrorActionPreference = 'Stop'
            $subscriptions = @()
            try {
                foreach ($entry in @(@('create', 'Win32_ProcessStartTrace'), @('exit', 'Win32_ProcessStopTrace'))) {
                    $subscriptions += Register-CimIndicationEvent -Query ("SELECT * FROM " + $entry[1] + " WHERE " + $Filter) -SourceIdentifier ('gea-trace-' + $entry[0])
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
                            if ($item.ProcessName -eq 'dsh-7za.exe') {
                                $role = 'installer-extractor'
                                $known[$processId] = $role
                            } elseif ($item.ProcessName -ne 'GEA Desktop.exe') {
                                $role = switch ($item.ProcessName) {
                                    'GEA-Recovery.exe' { 'recovery-helper-name' }
                                    'msiexec.exe' { 'msi-engine-name' }
                                    default { 'candidate-installer-name' }
                                }
                                $known[$processId] = $role
                            } elseif ($process -and $process.ExecutablePath -eq $Executable) {
                                $command = [string]$process.CommandLine
                                $role = Get-GeaProcessRole $command
                                $known[$processId] = $role
                            }
                        } elseif ($known.ContainsKey($processId)) { $role = $known[$processId] }
                        $exitCode = $null
                        if ($event.SourceIdentifier -eq 'gea-trace-exit') { $exitCode = [uint32]$item.ExitStatus }
                        $index = [array]::IndexOf($names, [string]$item.ProcessName)
                        [pscustomobject]@{
                            kind = 'process'
                            candidate = if ($index -ge 0) { $index + 1 }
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
            $report.trace.processes.events = @($observations | Where-Object kind -eq 'process' | Select-Object timeUtc, action, role, pid, parentPid, exitCode, candidate)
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


function ConvertTo-GeaInstallerFailure([string[]]$Lines) {
    $summary = @{ resultKind = 'unknown'; resultCode = $null; failureKinds = @(); fileTypes = @(); dllFailures = @() }
    $guid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
    $dllPath = '\s+:\s+(?:\\\\\?\\)?D:\\GEA(?:\.new-(?:[0-9a-f]{16}|' + $guid + '|\{' + $guid + '\}))?\\(?:\.\\)?(?:(?![. ]+\\)[^\\/:*?"<>|\r\n]+\\)*(?<file>[a-z0-9._-]{1,120}\.dll)\s*$'
    foreach ($line in $Lines) {
        if ($line -match '^Result: 7-Zip exit code (\d{1,3})(?: |$)') { $summary.resultKind = 'sevenzip-exit'; $summary.resultCode = [int]$Matches[1] }
        elseif ($line -match '^Result: Windows error (\d{1,5}) while running 7-Zip') { $summary.resultKind = 'windows-error'; $summary.resultCode = [int]$Matches[1] }
        elseif ($line -match '^Result: 7-Zip terminated with status (0x[0-9A-Fa-f]{8})$') { $summary.resultKind = 'process-status'; $summary.resultCode = $Matches[1].ToLowerInvariant() }
        $dllFailureKinds = @()
        if ($line -match '\b(GEA_NATIVE_EXTRACTION_ERROR|GEA_APPLICATION_(?:MANIFEST_INVALID|MANIFEST_TRUNCATED|FILE_HASH_MISMATCH|ENTRY_MISSING_OR_UNREADABLE|ENTRY_REPARSE_POINT|DIRECTORY_EXPECTED|FILE_EXPECTED))\b') {
            $kind = $Matches[1]
            $summary.resultKind = 'native-extraction'
            if ($kind -eq 'GEA_APPLICATION_ENTRY_MISSING_OR_UNREADABLE' -and $line -match '; win32=(\d{1,5})\s*$') { $summary.attributeError = [int]$Matches[1] }
            $summary.failureKinds += $kind
            if ($line -match ':\s*d3dcompiler_47\.dll(?:;|$)') { $summary.dllFailures += @{ fileName = 'd3dcompiler_47.dll'; failureKinds = @($kind) } }
            continue
        }
        if ($line -match 'Access is denied|Access denied|拒绝访问') { $dllFailureKinds += 'access-denied' }
        if ($line -match 'Can ?not open output file|无法打开输出文件') { $dllFailureKinds += 'cannot-open-output' }
        $summary.failureKinds += $dllFailureKinds
        if ($dllFailureKinds.Count -and $line -match '^\s*ERROR:' -and $line -match $dllPath) {
            $summary.dllFailures += @{ fileName = $Matches.file; failureKinds = $dllFailureKinds }
        }
        if ($line -match 'Data Error|CRC Failed|数据错误') { $summary.failureKinds += 'archive-data-error' }
        if ($line -match 'Unsupported Method|不支持的') { $summary.failureKinds += 'unsupported-method' }
        if ($line -match 'Not enough space|空间不足') { $summary.failureKinds += 'disk-space' }
        if ($line -match 'being used by another process|另一个程序|另一个进程') { $summary.failureKinds += 'file-in-use' }
        if ($line -match 'ERROR|错误') {
            $summary.fileTypes += @([regex]::Matches($line, '\.(exe|asar|dll|pak|bin|dat|json|node|7z)(?=[\s"'':]|$)') | ForEach-Object { $_.Groups[1].Value.ToLowerInvariant() })
        }
    }
    $summary.failureKinds = @($summary.failureKinds | Select-Object -Unique)
    $summary.fileTypes = @($summary.fileTypes | Select-Object -Unique)
    return $summary
}

function Get-GeaInstallerEvidence([string]$StartedUtc) {
    return Invoke-GeaTraceBoundedJob -Seconds 8 -Arguments @($StartedUtc, $install, $env:LOCALAPPDATA, $env:GEA_DIAG_DIR, ${function:ConvertTo-GeaInstallerFailure}.ToString()) -Collector {
        param($StartedUtc, $Install, $LocalData, $StageDirectory, $Summarizer)
        $ErrorActionPreference = 'Stop'
        Set-Item Function:ConvertTo-GeaInstallerFailure ([scriptblock]::Create($Summarizer))
        $started = [DateTime]::Parse($StartedUtc).ToUniversalTime()
        $result = @{ status = 'observed'; extraction = @{ status = 'unknown'; reason = 'no-current-failure-report'; events = @() }; stageMarkers = @{ status = 'unknown'; reason = 'no-current-stage-markers'; events = @() }; directories = @() }
        $caches = @(Get-ChildItem -LiteralPath $LocalData -Filter '*-updater' -Directory | Select-Object -First 50)
        $result.extraction.cacheDirectoryLimit = 50
        foreach ($cache in $caches) {
            $directory = Join-Path $cache.FullName 'installer-logs'
            if (!(Test-Path -LiteralPath $directory)) { continue }
            $files = @(Get-ChildItem -LiteralPath $directory -Filter 'extract-failure-*.log' -File | Where-Object { $_.LastWriteTimeUtc -ge $started } | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 5)
            foreach ($file in $files) {
                if ($file.Length -gt 1048576) { $result.extraction.reason = 'failure-report-over-size-limit'; continue }
                $lines = @(Get-Content -LiteralPath $file.FullName -TotalCount 500)
                $event = ConvertTo-GeaInstallerFailure $lines
                $event.modifiedUtc = $file.LastWriteTimeUtc.ToString('o')
                $event.readLimitLines = 500
                $result.extraction.events += $event
                $result.extraction.status = 'observed'
                $result.extraction.reason = 'current-failure-report-redacted'
            }
        }
        if ($StageDirectory -and (Test-Path -LiteralPath $StageDirectory)) {
            $files = @(Get-ChildItem -LiteralPath $StageDirectory -Filter 'stages-*.log' -File | Where-Object { $_.LastWriteTimeUtc -ge $started } | Select-Object -First 5)
            foreach ($file in $files) {
                foreach ($line in (Get-Content -LiteralPath $file.FullName -TotalCount 200)) {
                    if ($line -match '^(\d{4}-\d{1,2}-\d{1,2}T\d{2}:\d{2}:\d{2}) \[GEA-INSTALL-DIAG\] pid=\d+ tickMs=\d+ errors=([01]) ([a-z][a-z0-9-]{0,79})(?: |$)') {
                        $result.stageMarkers.events += @{ timeLocal = $Matches[1]; errors = [int]$Matches[2]; stage = $Matches[3] }
                    }
                }
            }
            if ($result.stageMarkers.events.Count) { $result.stageMarkers.status = 'observed'; $result.stageMarkers.reason = 'current-stage-markers' }
        }
        $paths = @($Install)
        $parent = Split-Path -Parent $Install
        if (Test-Path -LiteralPath $parent) {
            $paths += @(Get-ChildItem -LiteralPath $parent -Filter 'GEA.new-*' -Directory | Where-Object { $_.LastWriteTimeUtc -ge $started } | Select-Object -First 10 | ForEach-Object FullName)
        }
        foreach ($path in $paths) {
            $result.directories += @{ kind = if ($path -eq $Install) { 'install' } else { 'staging' }; exists = [bool](Test-Path -LiteralPath $path); exeExists = [bool](Test-Path -LiteralPath (Join-Path $path 'GEA Desktop.exe')); appAsarExists = [bool](Test-Path -LiteralPath (Join-Path $path 'resources\app.asar')) }
        }
        return $result
    }
}
