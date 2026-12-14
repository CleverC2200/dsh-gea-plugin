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
$extract = ConvertTo-GeaInstallerFailure @(
    'DeepSeek Harness installer: extraction failed',
    'Time: 2026-12-14 09:51:22',
    'Result: 7-Zip exit code 2 (fatal error)',
    'Archive: C:\Users\private\token.7z',
    'ERROR: Access is denied : D:\GEA.new-private\resources\app.asar',
    'ERROR: Cannot open output file : D:\GEA.new-private\GEA Desktop.exe'
)
if ($extract.resultCode -ne 2 -or $extract.resultKind -ne 'sevenzip-exit') { throw '7-Zip result must survive redaction' }
if ('access-denied' -notin $extract.failureKinds -or 'cannot-open-output' -notin $extract.failureKinds) { throw 'Known extraction failures must be classified' }
if ('asar' -notin $extract.fileTypes -or 'exe' -notin $extract.fileTypes) { throw 'Only affected file types should remain' }
if (($extract | ConvertTo-Json -Depth 6) -match 'private|token|C:|D:') { throw 'Raw extraction paths leaked' }
'PASS installer failure result and affected file types remain without paths'
$root = Join-Path ([IO.Path]::GetTempPath()) ('gea-installer-evidence-' + [Guid]::NewGuid().ToString('N'))
$previousLocalData = $env:LOCALAPPDATA
$previousStageDirectory = $env:GEA_DIAG_DIR
try {
    $env:LOCALAPPDATA = $root
    $env:GEA_DIAG_DIR = Join-Path $root 'stages'
    $install = Join-Path $root 'GEA'
    $logs = Join-Path $root 'some-package-updater/installer-logs'
    New-Item -ItemType Directory -Path $logs, $install, $env:GEA_DIAG_DIR -Force | Out-Null
    $started = [DateTime]::UtcNow.AddSeconds(-2).ToString('o')
    Set-Content -LiteralPath (Join-Path $logs 'extract-failure-current.log') -Value @('Result: Windows error 5 while running 7-Zip (Access is denied.)', 'ERROR: Access is denied : C:\private\token.dll')
    Set-Content -LiteralPath (Join-Path $env:GEA_DIAG_DIR 'stages-1.log') -Value @('2026-12-14T10:12:13 [GEA-INSTALL-DIAG] pid=1 tickMs=20 errors=1 extract-failed', 'private raw content')
    $result = Get-GeaInstallerEvidence $started
    if ($result.status -ne 'observed' -or $result.extraction.events.Count -ne 1) { throw 'Current failure logs in package-derived caches must be discovered' }
    if ($result.extraction.events[0].resultCode -ne 5) { throw 'Current result code was lost' }
    if ($result.stageMarkers.events[0].stage -ne 'extract-failed') { throw 'Safe stage marker was lost' }
    if ($result.directories[0].exeExists -or $result.directories[0].appAsarExists) { throw 'Missing installed files must stay missing' }
    if (($result | ConvertTo-Json -Depth 8) -match 'private|token|some-package|C:') { throw 'Raw installer content leaked' }
    $empty = Get-GeaInstallerEvidence ([DateTime]::UtcNow.AddMinutes(1).ToString('o'))
    if ($empty.extraction.status -ne 'unknown') { throw 'Earlier logs must not be attributed to the current installation' }
    'PASS bounded installer evidence discovers current logs and excludes stale logs'
} finally {
    $env:LOCALAPPDATA = $previousLocalData
    $env:GEA_DIAG_DIR = $previousStageDirectory
    Remove-Item -LiteralPath $root -Recurse -Force
}
