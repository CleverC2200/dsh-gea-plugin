$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '360-recovery-log.ps1')
$folder = [IO.Directory]::CreateTempSubdirectory('gea-recovery-log-').FullName
$log = Join-Path $folder 'recovery.log'
function Append([string]$value) { [IO.File]::AppendAllText($log, $value) }
try {
    Append "2026-12-18T07:00:00.0000000Z resume`r`n2026-12-18T07:00:01.0000000Z finished 0`r`n2026-12-18T07:00:02.0000000Z finished 1618`r`n"
    $offset = Get-GeaRecoveryLogOffset $log
    $state = Get-GeaRecoveryAttempt $log $offset
    if ($state.Resumed -or $state.Completed -or $state.Succeeded) { throw 'Historical resume or terminal contaminated a new dispatch' }
    Append "2026-12-18T07:00:03.0000000Z resume`r`n"
    $state = Get-GeaRecoveryAttempt $log $offset
    if (!$state.Resumed -or $state.Completed -or $state.Succeeded) { throw 'Historical terminal completed a newly resumed attempt' }
    Append "2026-12-18T07:00:04.0000000Z finished 0`r`n"
    $state = Get-GeaRecoveryAttempt $log $offset
    if (!$state.Resumed -or !$state.Completed -or !$state.Succeeded) { throw 'The new attempt did not accept its own success terminal' }
    Write-Host 'dispatch-boundary: historical success and failure ignored, new resume requires its own terminal'

    foreach ($terminal in @('finished 1618', 'error IOException')) {
        $offset = Get-GeaRecoveryLogOffset $log
        Append "2026-12-18T07:01:00.0000000Z finished 0`r`n2026-12-18T07:01:01.0000000Z resume`r`n2026-12-18T07:01:02.0000000Z $terminal`r`n2026-12-18T07:01:03.0000000Z finished 0`r`n"
        $state = Get-GeaRecoveryAttempt $log $offset
        if (!$state.Resumed -or !$state.Completed -or $state.Succeeded) { throw 'An earlier or later success hid the current failure' }
    }
    Write-Host 'failure-boundary: current nonzero and error remain failures despite other success lines'

    $offset = Get-GeaRecoveryLogOffset $log
    Append "2026-12-18T07:02:00.0000000Z finished 1618`r`n"
    $state = Get-GeaRecoveryAttempt $log $offset
    if ($state.Completed -or $state.Resumed) { throw 'Terminal before the current resume was accepted' }
    Append "2026-12-18T07:02:01.0000000Z resume`r`n2026-12-18T07:02:02.0000000Z finished 0"
    $state = Get-GeaRecoveryAttempt $log $offset
    if (!$state.Resumed -or $state.Completed) { throw 'A partial terminal line was accepted before it completed' }
    Append "`r`n"
    if (!(Get-GeaRecoveryAttempt $log $offset).Succeeded) { throw 'The completed new terminal was missed' }
    Write-Host 'append-boundary: pre-resume terminal and unfinished line ignored'

    Append "2026-12-18T07:02:03.0000000Z resume`r`n"
    $ambiguous = $false
    try { Get-GeaRecoveryAttempt $log $offset | Out-Null } catch { $ambiguous = $true }
    if (!$ambiguous) { throw 'Multiple resumes were treated as one successful dispatch' }
    Write-Host 'ambiguous-boundary: multiple resume markers cannot report success'
} finally { Remove-Item -LiteralPath $folder -Recurse -Force }
