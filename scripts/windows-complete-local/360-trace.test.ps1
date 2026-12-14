$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '360-trace.ps1')
$report = [ordered]@{ stages = [ordered]@{} }
$exe = 'D:\GEA\GEA Desktop.exe'
$evidence = Join-Path ([IO.Path]::GetTempPath()) ('gea-trace-test-' + [Guid]::NewGuid().ToString('N'))
function Save-GeaReport {}
try {
    Start-GeaTrace
    Stop-GeaTrace
    if ($null -eq $report.trace) { throw 'Trace result missing' }
    if (-not [OperatingSystem]::IsWindows()) {
        if ($report.trace.processes.status -ne 'unknown' -or $report.trace.processes.reason -ne 'windows-required') { throw 'Unsupported environment must remain unknown' }
        if ($report.trace.guard.status -ne 'unknown' -or $report.trace.crashes.status -ne 'unknown') { throw 'Unavailable observations must remain unknown' }
    }
    Stop-GeaTrace
    'GEA trace unavailable-environment contract passed'
} finally {
    if (Test-Path -LiteralPath $evidence) { Remove-Item -LiteralPath $evidence -Recurse -Force }
}
