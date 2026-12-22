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
$dll = ConvertTo-GeaInstallerFailure @(
    'ERROR: Cannot open output file : Access is denied. : D:\GEA.new-{12345678-1234-1234-1234-123456789abc}\resources\vulkan-1.dll',
    'ERROR: Access is denied : D:\GEA\libEGL.dll',
    'ERROR: Can not open output file : D:\GEA.new-12345678-1234-1234-1234-123456789abc\_helper.dll'
)
if ($dll.dllFailures.Count -ne 3 -or $dll.dllFailures[0].fileName -cne 'vulkan-1.dll' -or $dll.dllFailures[1].fileName -cne 'libEGL.dll' -or $dll.dllFailures[2].fileName -cne '_helper.dll') { throw 'Windows installer paths must retain only DLL basenames on every host' }
if (($dll.dllFailures[0].failureKinds -join ',') -ne 'access-denied,cannot-open-output' -or ($dll.dllFailures[1].failureKinds -join ',') -ne 'access-denied' -or ($dll.dllFailures[2].failureKinds -join ',') -ne 'cannot-open-output') { throw 'Each DLL must retain only failures from its own output line' }
if (($dll | ConvertTo-Json -Depth 6) -match 'D:|resources|12345678') { throw 'DLL evidence leaked an installation path' }
'PASS installer DLL names retain their own failure kinds without paths'
$compact = ConvertTo-GeaInstallerFailure @(
    'ERROR: Access is denied : D:\GEA.new-28CDF80A7E368CB7\resources\vulkan-1.dll',
    'ERROR: Access is denied : D:\GEA.new-28CDF80A7E368CB\secret.dll'
)
if ($compact.dllFailures.Count -ne 1 -or $compact.dllFailures[0].fileName -cne 'vulkan-1.dll') { throw 'Invalid compact staging evidence' }
$filteredDll = ConvertTo-GeaInstallerFailure @(
    'ERROR: Cannot open output file : Access is denied. : C:\Users\private\secret.dll',
    'ERROR: Cannot open output file : D:\GEA.new-private\secret.dll',
    'ERROR: Access is denied : D:\GEA-other\secret.dll',
    'ERROR: Access is denied : D:\GEA.new-{12345678-1234-1234-1234-123456789abc\secret.dll',
    'ERROR: Access is denied : D:\GEA\..\private\secret.dll',
    'ERROR: Access is denied : D:\GEA\.. \private\secret.dll',
    'ERROR: Access is denied : D:\GEA\resources\private name.dll',
    'ERROR: Access is denied : D:\GEA\resources\private@name.dll',
    ('ERROR: Access is denied : D:\GEA\' + ('x' * 125) + '.dll'),
    'ERROR: Access is denied : D:\GEA\secret.dll:stream',
    'ERROR: Access is denied : D:\GEA\secret.dll C:\private',
    'ERROR: Data Error : D:\GEA\unrelated.dll',
    'ERROR: Access is denied',
    'D:\GEA\adjacent.dll',
    'ERROR: D:\GEA\archive.dll',
    'ERROR: Cannot open output file',
    'Archive: D:\GEA\header.dll',
    'ERROR: Cannot open output file : D:\GEA\next-valid.dll'
)
if ($filteredDll.dllFailures.Count -ne 1 -or $filteredDll.dllFailures[0].fileName -cne 'next-valid.dll') { throw 'Only bounded DLL names from recognized installation output failures may survive' }
if (($filteredDll.dllFailures[0].failureKinds -join ',') -ne 'cannot-open-output') { throw 'Adjacent errors must not be attributed to a DLL' }
if (($filteredDll | ConvertTo-Json -Depth 6) -match 'private|secret|unrelated[.]dll|adjacent|archive[.]dll|header|C:|D:') { throw 'Rejected DLL evidence leaked into the public report' }
'PASS DLL filtering rejects sensitive paths, invalid names and unrelated lines'
$native = ConvertTo-GeaInstallerFailure @('GEA_APPLICATION_FILE_HASH_MISMATCH: private\secret.dat; actual=untrusted', 'GEA_APPLICATION_ENTRY_MISSING_OR_UNREADABLE: d3dcompiler_47.dll; win32=2')
if ($native.attributeError -ne 2) { throw 'Missing Win32 metadata error' }
if ($native.failureKinds.Count -ne 2 -or $native.dllFailures[0].fileName -ne 'd3dcompiler_47.dll' -or ($native | ConvertTo-Json -Depth 6) -match 'private|untrusted|secret') { throw 'Native extraction reasons must be recognized without paths' }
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
$dir = [IO.Directory]::CreateTempSubdirectory('gea-retention-').FullName
try {
    $asar = Join-Path $dir 'private.asar'
    $link = Join-Path $dir 'private.lnk'
    $draft = Join-Path $dir 'private.json'
    foreach ($file in $asar,$link,$draft) { [IO.File]::WriteAllText($file,'synthetic') }
    $hash = (Get-FileHash $asar).Hash
    $files = @{
        exe=@{file=(Join-Path $dir 'missing.exe');hash=$hash}
        asar=@{file=$asar;hash=$hash}
        shortcut=@{file=$link;hash=$hash}
        fixture=@{file=$draft;hash=$hash}
    }
    $result = Get-GeaRetainedFiles $files
    if ($result.exe -ne $false -or !$result.asar -or !$result.shortcut -or !$result.fixture -or $result.status -ne 'observed') { throw 'incomplete-rollback-diagnosis' }
    if ($result.states.exe -ne 'missing' -or $result.states.asar -ne 'matched') { throw 'wrong-rollback-state' }
    [IO.File]::WriteAllText($asar,'changed')
    if ((Get-GeaRetainedFiles $files).states.asar -ne 'changed') { throw 'changed-archive-accepted' }
    $failure = [InvalidOperationException]::new('private-path-secret',[ComponentModel.Win32Exception]::new(5))
    $observation = Get-GeaLaunchFailure $failure $link
    if ($observation.nativeCode -ne 5 -or $observation.sha256 -ne $hash -or $observation.file -ne 'present') { throw 'incomplete-launch-failure' }
    $tracking = @{attempts=0}
    $launch = {
        param($start)
        $tracking.attempts++
        if (!$start.UseShellExecute -or $start.Arguments -cne '--updated /S --force-run' -or $start.FileName -ne $link -or $start.UserName -or $start.WorkingDirectory -ne $PWD.Path) { throw 'resume-launch-changed' }
        throw $failure
    }
    $resume = @{}
    try { Start-GeaResumeInstaller $link $resume $launch; throw 'original-exception-lost' }
    catch { if ($_.Exception.GetBaseException().NativeErrorCode -ne 5) { throw } }
    if ($tracking.attempts -ne 1 -or $resume.returned -ne $false -or $resume.failure.nativeCode -ne 5 -or $resume.failure.sha256 -ne $hash -or $resume.parentPid -ne $PID -or $resume.pid) { throw 'invalid-start-result' }
    if (($resume | ConvertTo-Json -Depth 6) -match 'private|secret|synthetic|gea-retention|missing.exe') { throw 'unsafe-resume-start' }
    $resume = @{}
    $process = Start-GeaResumeInstaller $link $resume { @{Id=7572} }
    if ($process.Id -ne 7572 -or !$resume.returned -or $resume.pid -ne 7572 -or $resume.failure) { throw 'returned-process-not-tracked' }
    if (((@($result,$observation) | ConvertTo-Json -Depth 6)) -match 'private|secret|synthetic|gea-retention|missing.exe') { throw 'retention-private-data' }
} finally {
    Remove-Item -LiteralPath $dir -Recurse -Force
}
