function Get-GeaShortcutFixture([string]$Installer, [string]$InstallDir, [string]$Version) {
    if (!$IsWindows -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_ACTIONS -ne 'true' -or
        $InstallDir -ne 'D:\GEA' -or $Version -notmatch '^0\.2\.0-rc\.2\.20\d{6}\.\d{1,3}$' -or
        (Get-Item -LiteralPath $Installer).Name -ne "Synear-GEA-$Version-win-x64-signed.exe") { throw 'signed-runner-fixture-required' }
    $signature = Get-AuthenticodeSignature -LiteralPath $Installer
    if ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate -or
        $signature.SignerCertificate.Thumbprint -ne $env:GEA_WINDOWS_STORE_CERT_SHA1) { throw 'shortcut-fixture-signature-invalid' }
    return @{
        desktop = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Synear GEA.lnk'
        menu = Join-Path ([Environment]::GetFolderPath('Programs')) 'Synear GEA.lnk'
        journal = Join-Path $env:TEMP "Synear-GEA-$Version.log"
        events = Join-Path $env:TEMP "Synear-GEA-$Version-recovery.log"
        registry = 'HKCU:\Software\Synear GEA\Installer'
        main = Join-Path $InstallDir 'GEA Desktop.exe'
    }
}

function Assert-GeaShortcutTarget($Fixture, $Version) {
    $entry = Get-ItemProperty -LiteralPath $Fixture.registry
    if ($entry.Version -ne $Version -or $entry.InstallLocation.TrimEnd('\') -ne 'D:\GEA') { throw 'unexpected-repair-registration' }
    $shell = New-Object -ComObject WScript.Shell
    foreach ($link in $Fixture.desktop,$Fixture.menu) {
        if (![IO.File]::Exists($link) -or $shell.CreateShortcut($link).TargetPath -ne $Fixture.main) { throw 'missing-or-changed-shortcut-target' }
    }
}

function Confirm-GeaShortcutNotice($Process) {
    $deadline = [DateTime]::UtcNow.AddMinutes(10)
    $installerPath=$Process.Path
    while (!$Process.HasExited -and [DateTime]::UtcNow -lt $deadline) {
        $owners=@($Process.Id)
        $helpers=@(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($Process.Id) AND Name='GEA-Recovery.exe'")
        $allowed=@($installerPath)
        $pending=Get-ItemProperty -LiteralPath 'HKCU:\Software\Synear GEA\PendingUpdate' -ErrorAction SilentlyContinue
        if ($pending -and $pending.Source -eq $installerPath -and $pending.SourceDigest -match '^[a-f0-9]{64}$' -and
            $pending.RecoverySource -and [IO.File]::Exists($pending.RecoverySource) -and
            (Get-FileHash -LiteralPath $installerPath).Hash -eq $pending.SourceDigest -and
            (Get-FileHash -LiteralPath $pending.RecoverySource).Hash -eq $pending.SourceDigest) {
            $allowed+=@($pending.RecoverySource)
        }
        foreach($helper in $helpers) {
            $owners+=@(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($helper.ProcessId)" | Where-Object ExecutablePath -in $allowed | ForEach-Object ProcessId)
        }
        $windows = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
        foreach ($window in $windows) {
            if ($window.Current.ProcessId -notin $owners) {continue}
            if ($window.Current.IsOffscreen) { continue }
            $nodes = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
            $words = @($nodes | ForEach-Object { $_.Current.Name }) -join ' '
            $failure = $words -match 'GEA 安装未完成（错误 [0-9]+）'
            if (!$failure -and $words -notmatch '快捷方式.*重新运行同一安装包修复') { continue }
            $button = Find-Gea360UiControl '^(确定|OK)$' $nodes
            if (!$button -or !(Invoke-Gea360UiControl $button)) { throw 'repair-notice-unconfirmed' }
            if ($failure) { return 'install-failure' }
            return 'shortcut-failure'
        }
        Start-Sleep -Milliseconds 300
    }
    throw 'no-repair-notice'
}

function Invoke-GeaShortcutInstall([string]$Installer, [string]$InstallDir, [string]$Version) {
    $fixture = Get-GeaShortcutFixture $Installer $InstallDir $Version
    foreach ($path in $InstallDir,$fixture.registry,$fixture.desktop,$fixture.menu,$fixture.journal,$fixture.events) {
        if (Test-Path -LiteralPath $path) { throw 'nonempty-shortcut-fixture' }
    }
    Initialize-Gea360Ui
    $process = Start-Process -FilePath $Installer -ArgumentList "/D=$InstallDir" -PassThru
    $evidence = $report.stages[$stage]
    $evidence.installerPid = $process.Id
    try {
        $deadline = [DateTime]::UtcNow.AddMinutes(3)
        while (![IO.File]::Exists($fixture.journal)) {
            if ($process.HasExited -or [DateTime]::UtcNow -ge $deadline) { throw 'shortcut-install-before-msi' }
            Start-Sleep -Milliseconds 100
        }
        $null = New-Item -ItemType Directory -Path $fixture.menu
        $notice = Confirm-GeaShortcutNotice $process
        if (!$process.WaitForExit(30000)) { throw 'shortcut-failure-not-reported' }
        if ($notice -eq 'install-failure') { throw 'install-before-shortcut-failed' }
        if ($process.ExitCode -ne 1603) { throw 'shortcut-failure-not-reported' }
    } catch {
        try {
            if ($process.HasExited) { $evidence.exitCode = $process.ExitCode }
            $evidence.msi = Get-GeaMsiObservation $fixture.journal $fixture.events 0 $inputReceipt
            if ($evidence.msi.returnCodes.Count -and $evidence.msi.returnCodes[-1] -eq '1603') { $evidence.earlierFailure = 'msi' }
        } catch { $evidence.msi = @{status='unknown';reason='diagnostics-unavailable'} }
        throw
    }
    $events = Get-Content -LiteralPath $fixture.events
    if (@($events -match ' shortcut menu retry occupied$').Count -ne 2 -or !($events -match ' shortcut menu failed occupied$') -or
        !($events -match '^shortcut-install-failed 1603 rerun-same-installer$') -or ($events -match '[\\/]|@')) { throw 'unsafe-or-incomplete-shortcut-events' }
    $logs = Join-Path $env:LOCALAPPDATA 'synear-gea-desktop-updater\installer-logs'
    $failure = @(Get-ChildItem -LiteralPath $logs -Filter "install-failure-$($process.Id)-*-shortcut.log" -File)
    if ($failure.Count -ne 1 -or [IO.File]::ReadAllText($failure[0].FullName).TrimEnd() -ne "$Version|$($process.Id)|shortcut|-") { throw 'missing-or-unsafe-install-record' }
    $original = (Get-FileHash -LiteralPath $fixture.desktop).Hash
    [IO.Directory]::Delete($fixture.menu)
    $repair = Start-Process -FilePath $Installer -ArgumentList '/S' -PassThru
    if (!$repair.WaitForExit(600000) -or $repair.ExitCode -ne 0) { throw 'shortcut-install-retry-failed' }
    Assert-GeaShortcutTarget $fixture $Version
    if ((Get-FileHash -LiteralPath $fixture.desktop).Hash -ne $original) { throw 'shortcut-overwritten-on-retry' }
    return @{status='passed'; failureCode=$process.ExitCode; reason='menu-occupied'; retries=2; notice=$true; redacted=$true; menuRestored=$true; desktopPreserved=$true}
}

function Invoke-GeaShortcutRepair([string]$Installer, [string]$InstallDir, [string]$Version) {
    $fixture = Get-GeaShortcutFixture $Installer $InstallDir $Version
    Assert-GeaShortcutTarget $fixture $Version
    if (Get-Process -Name 'GEA Desktop' -ErrorAction SilentlyContinue) { throw 'app-running-before-repair' }
    $menuBefore = (Get-FileHash -LiteralPath $fixture.menu).Hash
    $asar = Join-Path $InstallDir 'resources\app.asar'
    $before = (Get-FileHash -LiteralPath $asar).Hash
    $snapshot = New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP 'shortcut-repair-sample')
    [IO.File]::Move($fixture.desktop, (Join-Path $snapshot.FullName 'original.lnk'))
    [IO.File]::Move($asar, (Join-Path $snapshot.FullName 'original.asar'))
    [IO.File]::WriteAllText($asar, 'repair-fixture')
    $null = New-Item -ItemType Directory -Path $fixture.desktop
    $seen = @(Get-Content -LiteralPath $fixture.events).Count
    $repair = Start-Process -FilePath $Installer -ArgumentList '/S' -PassThru
    $deadline = [DateTime]::UtcNow.AddMinutes(10)
    while (!(Get-Content -LiteralPath $fixture.events | Select-Object -Skip $seen | Select-String ' shortcut desktop retry occupied$' -Quiet)) {
        if ($repair.HasExited -or [DateTime]::UtcNow -ge $deadline) { throw 'shortcut-retry-unobserved' }
        Start-Sleep -Milliseconds 100
    }
    [IO.Directory]::Delete($fixture.desktop)
    if (!$repair.WaitForExit(60000) -or $repair.ExitCode -ne 0 -or
        !(Get-Content -LiteralPath $fixture.events | Select-Object -Skip $seen | Select-String ' shortcut desktop recovered$' -Quiet)) { throw 'shortcut-repair-failed' }
    Assert-GeaShortcutTarget $fixture $Version
    if ((Get-FileHash -LiteralPath $asar).Hash -ne $before -or (Get-FileHash -LiteralPath $fixture.menu).Hash -ne $menuBefore) { throw 'payload-or-menu-changed' }
    $shell = New-Object -ComObject WScript.Shell
    foreach ($path in $fixture.desktop,$fixture.menu) {
        $other = if ($path -eq $fixture.desktop) { $fixture.menu } else { $fixture.desktop }
        $otherHash = (Get-FileHash -LiteralPath $other).Hash
        foreach ($damage in '', 'invalid managed shortcut fixture') {
            [IO.File]::WriteAllText($path, $damage)
            $repair = Start-Process -FilePath $Installer -ArgumentList '/S' -PassThru
            if (!$repair.WaitForExit(600000) -or $repair.ExitCode -ne 0) { throw 'damaged-managed-shortcut-repair-failed' }
            Assert-GeaShortcutTarget $fixture $Version
            if ((Get-FileHash -LiteralPath $other).Hash -ne $otherHash) { throw 'repair-changed-other-entry' }
        }
        $original = [IO.File]::ReadAllBytes($path)
        try {
            $custom = $shell.CreateShortcut($path)
            $custom.Arguments = '--user-custom-shortcut-fixture'
            $custom.WorkingDirectory = $InstallDir
            $custom.Description = 'User customized entry'
            $custom.Save()
            $hash = (Get-FileHash -LiteralPath $path).Hash
            $repair = Start-Process -FilePath $Installer -ArgumentList '/S' -PassThru
            if (!$repair.WaitForExit(600000) -or $repair.ExitCode -ne 0 -or
                (Get-FileHash -LiteralPath $path).Hash -ne $hash) { throw 'repair-changed-custom-entry' }
        } finally { [IO.File]::WriteAllBytes($path, $original) }
    }
    return @{status='passed'; version=$Version; desktopRestored=$true; transientFailureRecovered=$true; menuPreserved=$true; payloadRestored=$true; ownedInvalidLinksRestored=$true; sameTargetCustomPropertiesPreserved=$true}
}
