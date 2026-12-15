param([int]$ExpectedPid)
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GEA_MSI_UPDATE -ne 'true') { throw 'isolated-update-required' }
. (Join-Path $PSScriptRoot '360-ui.ps1')
$exe = 'D:\GEA\GEA Desktop.exe'
$driver = ${function:Invoke-Gea360UiAction}
$window = Wait-Gea360Ui $driver @('workspace','recovery','failed') 45
if ($window.state -ne 'workspace') { throw 'successor-workspace-unavailable' }
if ($ExpectedPid -and $window.pid -ne $ExpectedPid) { throw 'successor-pid-mismatch' }
if (!(Invoke-Gea360UiAction 'menu').passed) { throw 'successor-ui-unresponsive' }
if (!(Invoke-Gea360UiAction 'tray-exit') -and !(Invoke-Gea360UiAction 'application-exit').requested) { throw 'normal-exit-unavailable' }
if ((Wait-Gea360Ui $driver @('absent') 30).running) { throw 'successor-still-running' }
