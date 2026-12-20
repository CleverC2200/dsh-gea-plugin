param([Parameter(Mandatory)][string]$Helper)
$ErrorActionPreference = 'Stop'
$compiler = Get-ChildItem $env:ELECTRON_BUILDER_CACHE -Recurse -Filter makensis.exe | Select-Object -First 1
if (!$compiler) { throw 'NSIS compiler not found' }
$exe = Join-Path $env:RUNNER_TEMP 'gea-retry-smoke.exe'
& $compiler.FullName /V2 "/DOUTPUT=$exe" "/DHELPER=$((Resolve-Path $Helper).Path)" "$PSScriptRoot/retry-smoke.nsi"
if ($LASTEXITCODE) { throw 'NSIS retry fixture build failed' }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
function Test-InstallationChoice([string]$Scenario, [int]$Expected, [string]$Button) {
    $process = Start-Process -FilePath $exe -ArgumentList $Scenario -PassThru
    try {
        $clicked = $false
        $end = [DateTime]::UtcNow.AddSeconds(25)
        $owned = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, $process.Id)
        $named = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $Button)
        while (!$process.HasExited -and [DateTime]::UtcNow -lt $end) {
            Start-Sleep -Milliseconds 200
            if (!$Button -or $clicked -or $process.HasExited) { continue }
            $windows = [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children, $owned)
            foreach ($window in $windows) {
                $control = $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $named)
                if ($control -and $control.Current.IsEnabled) {
                    $control.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
                    $clicked = $true
                    break
                }
            }
        }
        if (!$process.HasExited -or $process.ExitCode -ne $Expected -or ($Button -and !$clicked)) {
            throw "Scenario $Scenario failed, clicked=$clicked code=$($process.ExitCode)"
        }
        Write-Output "PASS $Scenario button=$Button code=$Expected"
    } finally {
        if (!$process.HasExited) { $process.Kill() }
        $process.Dispose()
    }
}
Test-InstallationChoice 'retry' 0 '重试安装'
Test-InstallationChoice 'cancel' 12 '取消'
Test-InstallationChoice '/S' 2 ''
Test-InstallationChoice 'other' 2 ''
