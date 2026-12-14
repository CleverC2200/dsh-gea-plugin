$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '360-trace.ps1')
. (Join-Path $PSScriptRoot '360-procmon.ps1')
$exe = 'D:\GEA\GEA Desktop.exe'
$records = @(
    [pscustomobject]@{ 'Time of Day' = '11:53:14.1234567'; 'Process Name' = 'GEA Desktop.exe'; PID = '1024'; Operation = 'Process Create'; Path = $exe; Result = 'ACCESS DENIED'; Detail = 'Command line: "D:\GEA\GEA Desktop.exe" --type=gpu-process --token=private' },
    [pscustomobject]@{ 'Time of Day' = '11:53:14.1240000'; 'Process Name' = 'GEA Desktop.exe'; PID = '2048'; Operation = 'Process Start'; Path = $exe; Result = 'SUCCESS'; Detail = 'Parent PID: 1024, Command line: "D:\GEA\GEA Desktop.exe" --type=utility --utility-sub-type=network.mojom.NetworkService --user-data-dir=C:\Users\private' },
    [pscustomobject]@{ 'Time of Day' = '11:53:14.1250000'; 'Process Name' = 'other.exe'; PID = '3000'; Operation = 'Process Create'; Path = 'C:\private\other.exe'; Result = 'SUCCESS'; Detail = 'PID: 3001, Command line: private' }
)
$summary = ConvertTo-GeaProcmonEvents -Records $records -Executable $exe
if ($summary.events.Count -ne 2) { throw 'Only GEA process creation records should be reported' }
$blocked = $summary.events[0]
if ($blocked.role -ne 'gpu' -or $blocked.result -ne 'access-denied' -or $blocked.parentPid -ne 1024 -or $null -ne $blocked.pid) { throw 'Blocked creation must retain the initiator without inventing a child PID' }
$started = $summary.events[1]
if ($started.role -ne 'network' -or $started.pid -ne 2048 -or $started.parentPid -ne 1024) { throw 'Started process must retain its actual parent and role' }
$json = $summary | ConvertTo-Json -Depth 5
if ($json -match 'private|Command line|GEA Desktop|D:|C:') { throw 'Raw commands, details and paths must not enter the summary' }
'PASS process creation summary preserves failures and removes private details'
$many = 1..51 | ForEach-Object { $records[0] }
$limited = $many | ConvertTo-GeaProcmonEvents -Executable $exe
if ($limited.events.Count -ne 50 -or -not $limited.truncated) { throw 'The public summary must be capped at 50 events' }
if (-not [OperatingSystem]::IsWindows()) {
    $report = [ordered]@{ stages = @{ launch = @{ status = 'failed' } } }
    function Save-GeaReport {}
    Start-GeaProcmon
    Stop-GeaProcmon
    Stop-GeaProcmon
    if ($report.procmon.status -ne 'unknown' -or $report.procmon.reason -ne 'windows-required') { throw 'Unavailable capture must be explicitly unknown' }
    if ($report.procmon.maximumCaptureSeconds -ne 45) { throw 'Default collection must remain 45 seconds' }
    $report.group = 'E'
    Start-GeaProcmon
    if ($report.procmon.maximumCaptureSeconds -ne 90) { throw 'Group E collection must cover 90 seconds' }
    if ($report.stages.launch.status -ne 'failed') { throw 'Capture failure must preserve the original launch result' }
}
'PASS event limit and unavailable capture preserve the launch result'
$emptyPath = [pscustomobject]@{ 'Time of Day' = '11:53:14.1260000'; 'Process Name' = 'GEA Desktop.exe'; PID = '2049'; Operation = 'Process Start'; Path = ''; Result = 'SUCCESS'; Detail = 'Parent PID: 1024, Command line: "D:\GEA\GEA Desktop.exe" company-bootstrap.mjs' }
$startedWithEmptyPath = ConvertTo-GeaProcmonEvents -Records @($emptyPath) -Executable $exe
if ($startedWithEmptyPath.events.Count -ne 1 -or $startedWithEmptyPath.events[0].role -ne 'bootstrap') { throw 'An empty start path must be checked against the exact command executable' }
'PASS empty start path can be verified from the command executable'

$roles = @(
    @('"D:\GEA\GEA Desktop.exe" company-bootstrap.mjs', 'bootstrap'),
    @('"D:\GEA\GEA Desktop.exe" company-bootstrap.mjs --recover-installation', 'bootstrap-recovery'),
    @('"D:\GEA\GEA Desktop.exe" --inspect', 'untyped'),
    @('', 'unknown')
)
foreach ($case in $roles) {
    $row = [pscustomobject]@{ Operation = 'Process Create'; Path = $exe; Detail = ('Command line: ' + $case[0]); Result = 'SUCCESS'; PID = '1' }
    $actual = ConvertTo-GeaProcmonEvents -Records @($row) -Executable $exe
    if ($actual.events[0].role -ne $case[1]) { throw "Expected role $($case[1])" }
}
'PASS shared roles distinguish recovery bootstrap and untyped processes'

$diagnostics = @(
    [pscustomobject]@{ 'Time of Day' = '11:53:15.000'; 'Process Name' = 'GEA Desktop.exe'; PID = '2048'; Operation = 'Process Exit'; Path = ''; Result = 'SUCCESS'; Detail = 'Exit Status: 0x80000003, User Time: 0'; },
    [pscustomobject]@{ 'Time of Day' = '11:53:15.001'; 'Process Name' = 'GEA Desktop.exe'; PID = '2048'; Operation = 'CreateFile'; Path = 'D:\GEA\resources\native.dll'; Result = 'ACCESS DENIED'; Detail = 'private' },
    [pscustomobject]@{ 'Time of Day' = '11:53:15.002'; 'Process Name' = 'GEA Desktop.exe'; PID = '2048'; Operation = 'ReadFile'; Path = 'C:\Users\private\secret.dll'; Result = 'SHARING VIOLATION'; Detail = 'private' },
    [pscustomobject]@{ 'Time of Day' = '11:53:15.003'; 'Process Name' = 'other.exe'; PID = '2049'; Operation = 'CreateFile'; Path = 'D:\GEA\other.dll'; Result = 'ACCESS DENIED'; Detail = 'private' }
)
$diagnosticSummary = ConvertTo-GeaProcmonEvents -Records $diagnostics -Executable $exe
if ($diagnosticSummary.events.Count -ne 3) { throw 'Only GEA exit and denied file operations should be retained' }
if ($diagnosticSummary.events[0].exitCode -ne '0x80000003' -or $diagnosticSummary.events[0].operation -ne 'exit') { throw 'Exit code must be retained without raw detail' }
if ($diagnosticSummary.events[1].fileName -ne 'native.dll' -or $diagnosticSummary.events[1].result -ne 'access-denied') { throw 'Installation DLL denial must retain the safe filename' }
if ($diagnosticSummary.events[2].resourceType -ne 'file' -or $diagnosticSummary.events[2].result -ne 'sharing-violation') { throw 'Other denied file operations must retain only the resource type' }
if (($diagnosticSummary | ConvertTo-Json -Depth 5) -match 'private|secret|Command line|D:|C:') { throw 'Diagnostic summary must not expose raw data or user paths' }
'PASS exit and denied file summary preserves safe diagnostic fields'
