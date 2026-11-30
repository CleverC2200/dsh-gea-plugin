param([Parameter(Mandatory=$true)][int]$InstallerProcess)
$ErrorActionPreference = 'Stop'
$process = [Diagnostics.Process]::GetProcessById($InstallerProcess)
try {
    $null = $process.Handle
    if ($process.WaitForExit(185000)) { $process.ExitCode }
} finally {
    $process.Dispose()
}
