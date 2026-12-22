function Get-GeaRegistration {
    $root = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
    $key = Join-Path $root '6a6743eb-e8a2-51c1-bd58-37428caebe5c'
    if (Test-Path -LiteralPath $key) { Get-ItemProperty -LiteralPath $key }
}

function Get-GeaMsiProducts {
    if (!('Gea.ProductLookup' -as [type])) {
        Add-Type -Namespace Gea -Name ProductLookup -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("msi.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode, ExactSpelling=true)]
public static extern uint MsiEnumRelatedProductsW(string code, uint reserved, uint index, System.Text.StringBuilder product);
[System.Runtime.InteropServices.DllImport("msi.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode, ExactSpelling=true)]
public static extern int MsiQueryProductStateW(string product);
'@
    }
    $code = ([guid]$inputReceipt.upgradeCode).ToString('B').ToUpperInvariant()
    for ($n = 0; ; $n++) {
        $product = [Text.StringBuilder]::new(39)
        $result = [Gea.ProductLookup]::MsiEnumRelatedProductsW($code, 0, $n, $product)
        if ($result -eq 259) { break }
        if ($result -ne 0) { throw 'msi-enumeration-failed' }
        [Gea.ProductLookup]::MsiQueryProductStateW($product.ToString())
    }
}

function Get-GeaLegacyInstall {
    Set-GeaProbeStage 'legacy-registration'
    $record = $report.stages['legacy-registration']
    $keys = @(Get-GeaRegistration)
    $record.entries = $keys.Count
    if ($keys.Count -ne 1) { throw 'legacy-registration-missing' }
    $key = $keys[0]
    $id = $key.PSChildName
    if ($id -notmatch '^[0-9a-f-]{36}$') { throw 'legacy-registration-id' }
    $record.id = $id
    $record.displayVersion = $key.DisplayVersion
    $record.installLocationMatches = (Get-ItemPropertyValue -LiteralPath "HKCU:\Software\$id" -Name InstallLocation) -eq $install
    $record.rootFiles = @(Get-ChildItem -LiteralPath $install -File -Force | Where-Object { $_.Name -match '^(Uninstall .*\.exe|uninstallerIcon\.ico|7zip-.*\.txt)$' } | ForEach-Object Name)
    if ($key.UninstallString -notmatch '^"D:\\GEA\\(Uninstall [a-zA-Z ]+\.exe)" /currentuser$' -or !$record.installLocationMatches) { throw 'legacy-registration-mismatch' }
    $record.uninstaller = $Matches[1]
    $record.status = 'passed'
    Save-GeaReport
}

function Test-GeaMigrationRollback {
    $tool = Join-Path $PSScriptRoot '360-msi.mjs'
    $rollbackLog = Join-Path $env:RUNNER_TEMP 'gea-rollback.log'
    node $tool snapshot
    if ($LASTEXITCODE -ne 0) { throw 'legacy-snapshot-failed' }
    Install-GeaProbePackage $engine 'inject-rollback' "$options GEA_TEST_ROLLBACK=1 /L*v `"$rollbackLog`"" 600000 @(1603)
    Set-GeaProbeStage 'rollback'
    $state = $report.stages.rollback
    $state.injected = Select-String -LiteralPath $rollbackLog -Pattern 'GEA_MIGRATION_TEST_ROLLBACK' -Quiet
    $state.executed = Select-String -LiteralPath $rollbackLog -Pattern 'InstallExecute\. Return value 1\.' -Quiet
    $state.shortcut = (Get-FileHash -LiteralPath $shortcut).Hash -eq $report.originalShortcut.sha256
    $state.registration = @(Get-GeaMsiProducts).Count -eq 0 -and (Get-GeaRegistration).DisplayVersion -eq $report.stages['legacy-registration'].displayVersion -and (Get-ItemPropertyValue -LiteralPath "HKCU:\Software\$($report.stages['legacy-registration'].id)" -Name InstallLocation) -eq $install
    $count = node $tool rollback
    if ($LASTEXITCODE -ne 0 -or [int]$count -lt 1) { throw 'legacy-rollback-payload-changed' }
    $state.files = [int]$count
    if (!$state.injected -or !$state.executed -or !$state.shortcut -or !$state.registration) { throw 'legacy-rollback-unverified' }
    Assert-GeaPreservationFixture 'after-rollback'
    $state.status = 'passed'
    $report.stages['old-before-rollback'] = $report.stages.old
    Invoke-GeaProbeDesktop 'old' $shortcut
    Test-GeaHistory 'rollback'
}

function Assert-GeaMigrated {
    Set-GeaProbeStage 'migration'
    $state = $report.stages.migration
    $old = $report.stages['legacy-registration']
    $registrations = @(Get-GeaMsiProducts)
    $state.entries = $registrations.Count
    $state.windowsInstaller = $registrations.Count -eq 1 -and $registrations[0] -eq 5
    $state.legacyRemoved = !(Test-Path -LiteralPath "HKCU:\Software\$($old.id)") -and !(Test-Path -LiteralPath "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$($old.id)")
    $state.filesRemoved = @($old.rootFiles | Where-Object { Test-Path -LiteralPath (Join-Path $install $_) }).Count -eq 0
    if (!$state.windowsInstaller -or !$state.legacyRemoved -or !$state.filesRemoved) { throw 'legacy-registration-not-replaced' }
    $state.status = 'passed'
    Save-GeaReport
}

function Test-GeaHistory([string]$Phase) {
    Set-GeaProbeStage "history-$Phase"
    if (Get-Gea360UiProcesses) { throw 'profile-still-in-use' }
    $receipt = node (Join-Path $PSScriptRoot '360-history.mjs') $Phase $report.preservation.profile $report.stages['verify-old'].version
    $report.stages[$stage] = $receipt | ConvertFrom-Json -AsHashtable
    if ($LASTEXITCODE -ne 0 -or $report.stages[$stage].status -ne 'passed') {
        $report.preservation.workspaceHistory = 'failed'
        Save-GeaReport
        throw 'history-check-failed'
    } elseif ($Phase -eq 'migrated' -and $report.preservation.workspaceHistory -ne 'failed') {
        $report.preservation.workspaceHistory = 'passed'
    }
    Save-GeaReport
}

function Test-GeaMsiRemoval {
    Assert-GeaProbeGuard 'guard-before-removal'
    Install-GeaProbePackage $engine 'remove-msi' "/x `"$msi`" /qn /norestart" 300000
    Set-GeaProbeStage 'verify-removal'
    $state = $report.stages[$stage]
    $state.registrations = @(Get-GeaRegistration).Count + @(Get-GeaMsiProducts).Count
    $state.shortcutRemoved = !(Test-Path -LiteralPath $shortcut)
    $state.files = if (Test-Path -LiteralPath $install) { @(Get-ChildItem -LiteralPath $install -Recurse -Force -File).Count } else { 0 }
    Assert-GeaPreservationFixture 'after-removal'
    if ($state.registrations -or !$state.shortcutRemoved -or $state.files) { throw 'msi-removal-incomplete' }
    $state.status = 'passed'
}
