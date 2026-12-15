param([int]$ExpectedPid, [switch]$OpenShortcut)
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GEA_MSI_UPDATE -ne 'true') { throw 'isolated-update-required' }
. (Join-Path $PSScriptRoot '360-ui.ps1')
$exe = 'D:\GEA\GEA Desktop.exe'
$driver = ${function:Invoke-Gea360UiAction}
if ($OpenShortcut) {
    $file = $env:GEA_TEST_ORIGINAL_LINK
    if (!$file -or (Get-Gea360UiProcesses) -or (Get-FileHash -LiteralPath $file).Hash -ne $env:GEA_TEST_ORIGINAL_LINK_HASH) { throw 'original-link-not-ready' }
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut($file)
    if ($link.TargetPath -ne $exe -or $link.Arguments) { throw 'original-link-target-changed' }
    Start-Process -FilePath $file
}
$window = Wait-Gea360Ui $driver @('workspace','recovery','failed') 45
if ($window.state -ne 'workspace') { throw 'successor-workspace-unavailable' }
if ($ExpectedPid -and $window.pid -ne $ExpectedPid) { throw 'successor-pid-mismatch' }
if (!(Invoke-Gea360UiAction 'menu').passed) { throw 'successor-ui-unresponsive' }
if (!(Invoke-Gea360UiAction 'tray-exit') -and !(Request-Gea360ApplicationExit $driver $window.pid).requested) { throw 'normal-exit-unavailable' }
if ((Wait-Gea360Ui $driver @('absent') 30).running) { throw 'successor-still-running' }
if ($OpenShortcut) { [int]$window.pid }
