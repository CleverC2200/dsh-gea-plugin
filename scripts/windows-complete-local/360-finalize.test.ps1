$ErrorActionPreference = 'Stop'
Add-Type -Path (Join-Path $PSScriptRoot '../../desktop/build/UpdateInstallation.cs') -CompilerOptions '/langversion:5'
$root = [IO.Directory]::CreateTempSubdirectory('gea-final-budget-').FullName
try {
    $backup = Join-Path $root 'previous.zip'
    [IO.File]::WriteAllText($backup, 'previous trusted payload')
    $events = [Collections.Generic.List[string]]::new()
    $transaction = [GeaUpdate.UpdateInstallation]::new([TimeSpan]::FromMilliseconds(80), [TimeSpan]::Zero, [Func[int,DateTime,TimeSpan,Collections.Generic.IEnumerable[Diagnostics.Process]]]{ @() }, [Action[string]]{ param($value) $events.Add($value) })
    $commit = Join-Path $root 'committed'
    $code = $transaction.Complete([Func[int]]{ Start-Sleep -Milliseconds 120; 0 }, [Func[int]]{ [IO.File]::WriteAllText($commit,'committed'); 0 }, [Func[int]]{ [IO.File]::Delete($backup); 0 })
    if ($code -ne 1618 -or !(Test-Path $backup) -or (Test-Path $commit)) { throw 'Expired final verification committed or destroyed recovery materials' }
    $transaction = [GeaUpdate.UpdateInstallation]::new([TimeSpan]::FromSeconds(2), [TimeSpan]::Zero, [Func[int,DateTime,TimeSpan,Collections.Generic.IEnumerable[Diagnostics.Process]]]{ @() }, [Action[string]]{})
    $code = $transaction.Complete([Func[int]]{ 0 }, [Func[int]]{ [IO.File]::WriteAllText($commit,'committed'); 0 }, [Func[int]]{ [IO.File]::Delete($backup); 0 })
    if ($code -ne 0 -or !(Test-Path $commit) -or (Test-Path $backup)) { throw 'Retained transaction could not complete on reentry' }
    Write-Host 'PASS final verification shares deadline, retains backup and can reenter'
} finally { Remove-Item $root -Recurse -Force }
$root=[IO.Directory]::CreateTempSubdirectory('gea-completion-entry-').FullName
try {
    $pending=Join-Path $root 'pending'
    $entry=Join-Path $root 'run-once'
    [IO.File]::WriteAllText($pending,'pending')
    [IO.File]::WriteAllText($entry,'entry')
    $short=[GeaUpdate.UpdateInstallation]::new([TimeSpan]::FromMilliseconds(80), [TimeSpan]::Zero, [Func[int,DateTime,TimeSpan,Collections.Generic.IEnumerable[Diagnostics.Process]]]{ @() }, [Action[string]]{})
    $closed=$short.CompleteRecovery([Action]{ Start-Sleep -Milliseconds 120 },[Action]{[IO.File]::Delete($pending)},[Action]{[IO.File]::Delete($entry)})
    if ($closed -or !(Test-Path $pending) -or !(Test-Path $entry)) { throw 'Expired completion lost pending or automatic entry' }
    $short=[GeaUpdate.UpdateInstallation]::new([TimeSpan]::FromSeconds(2), [TimeSpan]::Zero, [Func[int,DateTime,TimeSpan,Collections.Generic.IEnumerable[Diagnostics.Process]]]{ @() }, [Action[string]]{})
    try { $null=$short.CompleteRecovery([Action]{},[Action]{[IO.File]::Delete($pending)},[Action]{throw 'interrupted-entry-cleanup'}) } catch { }
    if ((Test-Path $pending) -or !(Test-Path $entry)) { throw 'Completion interruption did not preserve truthful committed state' }
    if (!$short.CompleteRecovery([Action]{},[Action]{[IO.File]::Delete($pending)},[Action]{[IO.File]::Delete($entry)}) -or (Test-Path $entry)) { throw 'Completed entry cleanup was not idempotent' }
    Write-Host 'PASS bounded completion preserves pending plus entry and interrupted entry cleanup can reenter'
} finally { Remove-Item $root -Recurse -Force }
$root=[IO.Directory]::CreateTempSubdirectory('gea-completed-verification-').FullName
try {
    $entry=Join-Path $root 'run-once'
    [IO.File]::WriteAllText($entry,'trusted completed source')
    $short=[GeaUpdate.UpdateInstallation]::new([TimeSpan]::FromMilliseconds(40), [TimeSpan]::Zero, [Func[int,DateTime,TimeSpan,Collections.Generic.IEnumerable[Diagnostics.Process]]]{ @() }, [Action[string]]{})
    Start-Sleep -Milliseconds 70
    $code=$short.ResumeCompletedRecovery([Func[bool]]{throw 'Payload verification started after source budget exhausted'},[Action]{},[Action]{[IO.File]::Delete($entry)})
    if ($code -ne 1618 -or !(Test-Path $entry)) { throw 'Unverified completed source returned success or lost its entry' }
    $short=[GeaUpdate.UpdateInstallation]::new([TimeSpan]::FromSeconds(2), [TimeSpan]::Zero, [Func[int,DateTime,TimeSpan,Collections.Generic.IEnumerable[Diagnostics.Process]]]{ @() }, [Action[string]]{})
    if ($short.ResumeCompletedRecovery([Func[bool]]{$false},[Action]{},[Action]{[IO.File]::Delete($entry)}) -ne 1605 -or !(Test-Path $entry)) { throw 'Damaged installed payload was accepted' }
    $short=[GeaUpdate.UpdateInstallation]::new([TimeSpan]::FromMilliseconds(40), [TimeSpan]::Zero, [Func[int,DateTime,TimeSpan,Collections.Generic.IEnumerable[Diagnostics.Process]]]{ @() }, [Action[string]]{})
    if ($short.ResumeCompletedRecovery([Func[bool]]{Start-Sleep -Milliseconds 70; $true},[Action]{},[Action]{[IO.File]::Delete($entry)}) -ne 0 -or !(Test-Path $entry)) { throw 'Verified optional cleanup expiry lost successful result' }
    $short=[GeaUpdate.UpdateInstallation]::new([TimeSpan]::FromSeconds(2), [TimeSpan]::Zero, [Func[int,DateTime,TimeSpan,Collections.Generic.IEnumerable[Diagnostics.Process]]]{ @() }, [Action[string]]{})
    if ($short.ResumeCompletedRecovery([Func[bool]]{$true},[Action]{},[Action]{[IO.File]::Delete($entry)}) -ne 0 -or (Test-Path $entry)) { throw 'Verified completed source did not clean entry on reentry' }
    Write-Host 'PASS unverified expiry is pending; damaged payload refused; verified optional cleanup is successful and reentrant'
} finally { Remove-Item $root -Recurse -Force }
