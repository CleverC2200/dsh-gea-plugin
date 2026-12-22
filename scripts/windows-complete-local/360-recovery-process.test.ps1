$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '360-recovery-process.ps1')
$worker = [Diagnostics.Process]::Start([Diagnostics.ProcessStartInfo]@{
    FileName = (Get-Command node).Source
    Arguments = '-e "setTimeout(() => {}, 5000)"'
    UseShellExecute = $false
})
try {
    $script:samples = 0
    $found = Wait-GeaRecoveryChild $worker 'fixture-child' {
        param($owner, $name)
        $script:samples++
        if ($script:samples -eq 1) { return @{ ProcessId = [int]::MaxValue } }
        return @{ ProcessId = $worker.Id }
    } 2
    try {
        if ($found.Id -ne $worker.Id -or $found.HasExited) { throw 'A vanished process snapshot prevented finding the live child' }
        Write-Host 'vanished-child-snapshot: retried until live process handle acquired'
    } finally { $found.Dispose() }
} finally {
    if (!$worker.HasExited) { $worker.Kill(); $null = $worker.WaitForExit(3000) }
    $worker.Dispose()
}
