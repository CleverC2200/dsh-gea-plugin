function New-GeaUpdatePackages {
    Set-GeaProbeStage 'build-updates'
    node (Join-Path $PSScriptRoot '360-update.mjs') $signedInstaller $updateRoot
    if ($LASTEXITCODE -ne 0) { throw 'update-packaging-failed' }
    $inputData = Get-Content -LiteralPath (Join-Path $updateRoot 'packages.json') -Raw | ConvertFrom-Json
    if ($inputData.source -ne $env:GITHUB_SHA -or $inputData.run -ne $env:GITHUB_RUN_ID -or $inputData.signed -ne $signedUpdate -or $inputData.candidates.Count -ne 2) { throw 'invalid-update-source' }
    $report.stages['build-updates'] = $inputData
    foreach ($item in $inputData.candidates) {
        $location = Join-Path $updateRoot $item.version
        $installer = Join-Path $location "artifacts\$($item.artifact)"
        $payload = Join-Path $location "Synear-GEA-$($item.version).msi"
        if ((Get-FileHash -LiteralPath $installer).Hash -ne $item.sha256 -or (Get-FileHash -LiteralPath $payload).Hash -ne $item.msi) { throw 'update-package-digest-invalid' }
        if ($signedUpdate) {
            foreach ($file in $installer,$payload) {
                $signature = Get-AuthenticodeSignature -LiteralPath $file
                if ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate -or $signature.SignerCertificate.Thumbprint -ne $env:GEA_WINDOWS_STORE_CERT_SHA1) { throw 'update-package-signature-invalid' }
            }
        }
    }
    $inputData | Add-Member -NotePropertyName status -NotePropertyValue 'passed'
    Save-GeaReport
}

function Invoke-GeaUpdatePackage($Item, [string]$Action, [string]$Parameters, [int]$Expected = 0) {
    $file = Join-Path $updateRoot "$($Item.version)\artifacts\$($Item.artifact)"
    Assert-GeaProbeGuard "guard-before-$Action"
    try {
        Install-GeaProbePackage $file $Action $Parameters 720000 @($Expected)
    } finally {
        $log = Join-Path $env:TEMP "Synear-GEA-$($Item.version).log"
        if (Test-Path -LiteralPath $log) {
            $report.stages[$Action].returnCodes = @(Select-String -LiteralPath $log -Pattern 'MainEngineThread is returning (\d+)' | ForEach-Object { $_.Matches[0].Groups[1].Value })
            $report.stages[$Action].failedActions = @(Select-String -LiteralPath $log -Pattern 'Action ended [0-9:]+: ([A-Za-z0-9_]+)\. Return value 3' | ForEach-Object { $_.Matches[0].Groups[1].Value } | Select-Object -Unique -First 6)
        }
    }
}

function Test-GeaDirectUpdate($Item, [string]$Action) {
    Invoke-GeaUpdatePackage $Item $Action '--updated /S --force-run'
    Set-GeaProbeStage "$Action-launch"
    $record = $report.stages[$stage]
    $process = Get-CimInstance Win32_Process -Filter "Name='GEA Desktop.exe'" | Where-Object {
        $_.ExecutablePath -eq $exe -and $_.CommandLine -match '(?:^|\s)--updated(?:\s|$)' -and $_.CommandLine -notmatch '--type='
    } | Select-Object -First 1
    if (!$process) { throw 'installer-did-not-relaunch' }
    $record.pid = $process.ProcessId
    $record.status = 'passed'
    Invoke-GeaDesktop -Phase new -Shortcut $shortcut | Out-Null
    $ui = $report.stages.new
    $record.interaction = $ui
    if ($ui.launch.source -ne 'existing-instance' -or $ui.launch.pid -ne $process.ProcessId -or $ui.status -ne 'passed') { throw 'installer-relaunch-not-verified' }
    Assert-GeaProbeInstalled 'verify-new' $Item.version $Item.exeHash $Item.asarHash
    if ((Get-FileHash -LiteralPath $shortcut).Hash -ne $report.originalShortcut.sha256) { throw 'shortcut-changed' }
    Assert-GeaMigrated
    Assert-GeaPreservationFixture $Action
}

function Invoke-GeaUpdateChain {
    $first, $last = $report.stages['build-updates'].candidates
    $inputReceipt = $last
    $engine = Join-Path $env:SystemRoot 'System32\msiexec.exe'
    $msi = Join-Path $updateRoot "$($last.version)\Synear-GEA-$($last.version).msi"
    if ($signedUpdate) {
        Invoke-GeaNativeChain
    } else {
        Test-GeaDirectUpdate $first 'direct-first'
        Invoke-GeaUpdatePackage $first 'same-version-repair' '/S'
        Assert-GeaPreservationFixture 'after-repair'
        Test-GeaDirectUpdate $last 'direct-next'
    }
    Invoke-GeaUpdatePackage $first 'reject-downgrade' '/S' 1603
    Assert-GeaProbeInstalled 'verify-new' $last.version $last.exeHash $last.asarHash
    Assert-GeaMigrated
    Set-GeaProbeStage 'verify-payload'
    $count = node (Join-Path $PSScriptRoot '360-msi.mjs') verify
    if ($LASTEXITCODE -ne 0 -or [int]$count -lt 1) { throw 'msi-inventory-mismatch' }
    $report.stages[$stage].files = [int]$count
    $report.stages[$stage].status = 'passed'
    $report.shortcutAfterInstall = Get-GeaProbeShortcutRecord $shortcut
    if ($report.shortcutAfterInstall.sha256 -ne $report.originalShortcut.sha256) { throw 'original-shortcut-changed-after-install' }
    Invoke-GeaProbeDesktop 'reopen' $shortcut
    Assert-GeaPreservationFixture 'after-reopen'
    Test-GeaHistory 'migrated'
    Test-GeaMsiRemoval
    Assert-GeaProbeGuard 'final-security-state'
    if ($report.preservation.workspaceHistory -ne 'passed') { throw 'history-check-failed' }
    $report.execution = @{status='passed'; nativeUpdater=$signedUpdate}
    $report.status = 'partial'
}
