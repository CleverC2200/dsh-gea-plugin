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
