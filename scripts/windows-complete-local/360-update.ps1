function New-GeaUpdatePackages {
    Set-GeaProbeStage 'build-updates'
    $inputData = Get-Content -LiteralPath (Join-Path $updateRoot 'packages.json') -Raw | ConvertFrom-Json
    if ($inputData.source -ne $env:GITHUB_SHA -or $inputData.run -ne $env:GITHUB_RUN_ID -or $inputData.signed -ne $signedUpdate -or $inputData.candidates.Count -ne 2) { throw 'invalid-update-source' }
    $report.stages['build-updates'] = $inputData
    if ($signedUpdate -and !$env:GEA_WINDOWS_STORE_CERT_SHA1) { throw 'signer-required' }
    foreach ($item in $inputData.candidates) {
        if ($Qualification) {
            Assert-GeaSignedInput $item
            $null = Get-GeaMsiFileIndex $item
        }
        $location = Join-Path $updateRoot $item.version
        $installer = Join-Path $location "artifacts\$($item.artifact)"
        $payload = Join-Path $location "Synear-GEA-$($item.version).msi"
        if ((Get-FileHash -LiteralPath $installer).Hash -ne $item.sha256 -or (Get-FileHash -LiteralPath $payload).Hash -ne $item.msi) { throw 'update-package-digest-invalid' }
        if ($signedUpdate) {
            if ((Get-FileHash "$installer.blockmap").Hash -ne $item.blockmap -or (Get-FileHash (Join-Path $location 'artifacts/nightly.yml')).Hash -ne $item.feed) { throw 'update-source-digest-invalid' }
            foreach ($file in $installer,$payload) {
                $signature = Get-AuthenticodeSignature -LiteralPath $file
                if ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate -or $signature.SignerCertificate.Thumbprint -ne $env:GEA_WINDOWS_STORE_CERT_SHA1) { throw 'update-package-signature-invalid' }
            }
        }
    }
    $inputData | Add-Member -NotePropertyName status -NotePropertyValue 'passed'
    Save-GeaReport
}

function Get-GeaRollbackObservation([string]$Version, [string]$Folder = [Environment]::GetFolderPath('LocalApplicationData')) {
    $state = @{active=$null;bound=$false;present=$null;digestMatches=$null;observedUtc=[datetime]::UtcNow.ToString('o')}
    try {
        $registration = Get-ItemProperty -LiteralPath 'HKCU:\Software\Synear GEA\InstallerRollback' -ErrorAction Stop
        $value = $registration.Active
        $state.restoreRequired = [bool]$registration.RestoreRequired
        if ($state.restoreRequired) { $state.matchesActive = $registration.RestoreRequired -ceq $value }
        $state.active = $null -ne $value
        if ($value -isnot [string]) { return $state }
        $parts = $value.Split('|')
        $candidates = $report.stages['build-updates'].candidates
        $target = @($candidates | Where-Object version -eq $Version)
        if ($parts.Count -ne 8 -or $target.Count -ne 1 -or $parts[0] -ne $Version -or $parts[1] -ne $install -or
            $parts[4] -notmatch '^[a-f0-9]{32}\z' -or $parts[5] -notmatch '^[a-f0-9]{64}\z' -or
            $parts[6] -ne $target[0].exeHash -or $parts[7] -ne $target[0].asarHash -or
            !(($parts[2] -eq '' -and $Baseline -and $parts[3] -eq $Baseline) -or
              ($parts[3] -eq '' -and $parts[2] -eq $candidates[0].version))) { return $state }
        $state.bound = $true
        $file = Join-Path $Folder "Synear-GEA-rollback-$($parts[4]).zip"
        for ($part = $Folder; $part; $part = [IO.Path]::GetDirectoryName($part)) {
            if ([IO.File]::GetAttributes($part) -band [IO.FileAttributes]::ReparsePoint) { return $state }
        }
        $item = Get-Item -LiteralPath $file -Force -ErrorAction Stop
        if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $state }
        $state.present = $true
        $state.digestMatches = (Get-FileHash -LiteralPath $file -ErrorAction Stop).Hash -eq $parts[5]
    } catch [System.Management.Automation.ItemNotFoundException] {
        if ($state.bound -and $null -eq $state.present) { $state.present = $false }
        elseif ($null -eq $state.active) { $state.active = $false }
    } catch { $state.checkFailed = $true }
    return $state
}

function Get-GeaMsiFileIndex($Candidate) {
    try {
        if ($Candidate.version -notmatch '^0\.2\.0-rc\.2\.2026\d{4}\.\d{1,3}\z' -or
            $Candidate.inventorySha256 -notmatch '^[a-f0-9]{64}\z') { throw 'identity' }
        $file = Join-Path $updateRoot $Candidate.version 'inventory.txt'
        $bytes = [IO.File]::ReadAllBytes($file)
        if ([Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)) -ne $Candidate.inventorySha256) { throw 'digest' }
        $lines = [Text.Encoding]::Unicode.GetString($bytes).TrimStart([char]0xfeff) -split '\r?\n'
        if ($lines[0] -cne 'GEA_APPLICATION_MANIFEST_V1' -or $lines[-2] -cne 'END' -or $lines[-1] -ne '' -or $lines.Length % 2 -ne 1) { throw 'format' }
        $index = @{}
        for ($i=1; $i -lt $lines.Length-2; $i+=2) {
            if ($lines[$i] -ceq 'D') { continue }
            if ($lines[$i] -notmatch '^F[a-f0-9]{64}$' -or !$lines[$i+1]) { throw 'entry' }
            $index.Add($lines[$i+1], $i+2)
        }
        foreach ($name in 'GEA Desktop.exe','resources\app.asar') {
            $hash = if ($name -eq 'GEA Desktop.exe') { $Candidate.exeHash } else { $Candidate.asarHash }
            if (!$index[$name] -or $lines[$index[$name]-2] -ne "F$hash") { throw 'payload' }
        }
        return $index
    } catch { throw 'invalid-candidate-inventory' }
}

function Get-GeaMsiObservation($Log, $RecoveryLog, [int]$SkipLines, $Candidate, [int]$SkipMsiLines = 0) {
    $state = @{ status='unknown'; errors=@(); writeErrors=@(); systemErrors=@(); returnCodes=@(); failedActions=@(); precedingOperations=@(); precedingTargets=@(); affected=@(); recovery=@(); backupStages=@(); restoreErrors=@() }
    if ($RecoveryLog -and (Test-Path -LiteralPath $RecoveryLog -PathType Leaf)) {
        $events = @(Get-Content -LiteralPath $RecoveryLog | Select-Object -Skip $SkipLines)
        $state.backupStages = @($events | ForEach-Object {
            if ($_ -cmatch '^\d{4}-\d\d-\d\dT[0-9:.Z+\-]+ legacy-backup-stage (scope|snapshot|scan|capacity|write|finalize|flush|verify|digest|register)$') { $Matches[1] }
        } | Select-Object -Last 12)
        $state.restoreErrors = @($events | ForEach-Object {
            if ($_ -cmatch '^\d{4}-\d\d-\d\dT[0-9:.Z+\-]+ legacy-restore-error (marker|registration|archive|scope|inspect|write|publish|verify|cleanup) (main-exe|app-asar|uninstaller|other|none) (conflict|invalid-data|access-denied|io|missing|other) (?:(win32|hresult) )?(-?[0-9]{1,10})$') {
                $code = 0
                if ([int]::TryParse($Matches[5], [ref]$code)) {
                    $entry = @{stage=$Matches[1];target=$Matches[2];kind=$Matches[3]}
                    $field = if ($Matches[4]) { $Matches[4] } else { 'legacyCode' }
                    $entry[$field] = $code
                    $entry
                }
            }
        } | Select-Object -First 16)
        foreach ($event in $events) {
            if ($event -cmatch '^\d{4}-\d\d-\d\dT[0-9:.Z+\-]+ legacy-restore-failed ([A-Za-z0-9_]+Exception) retain-backup$') {
                $state.restoreFailure = switch ($Matches[1]) {
                    'InvalidDataException' { 'invalid-data' }
                    'UnauthorizedAccessException' { 'access-denied' }
                    'IOException' { 'io' }
                    'FileNotFoundException' { 'missing-file' }
                    'DirectoryNotFoundException' { 'missing-directory' }
                    'PathTooLongException' { 'path-length' }
                    default { 'other' }
                }
                break
            }
        }
        $state.recovery = @($events | ForEach-Object {
            if ($_ -cmatch '^\d{4}-\d\d-\d\dT[0-9:.Z+\-]+ (legacy-(?:backup|restore)-(?:verified|failed))(?: [A-Za-z0-9_]+Exception(?: retain-backup)?)?$') { $Matches[1] }
            elseif ($_ -cmatch '^\d{4}-\d\d-\d\dT[0-9:.Z+\-]+ (legacy-backup-(?:committed|retained)|launch-(?:update|previous)|(?:previous|update)-window|window-or-host-not-ready|armed|resume|install-exit \d{1,6}|finished \d{1,6})$') { $Matches[1] }
        } | Select-Object -Last 24)
    }
    if (!$Log -or !(Test-Path -LiteralPath $Log -PathType Leaf)) { return $state }
    $operation = $affected = $null
    $inventory = @{}
    if ($Candidate) {
        try {
            $inventory = Get-GeaMsiFileIndex $Candidate
            $state.version = $Candidate.version
            $state.inventorySha256 = $Candidate.inventorySha256
        } catch { $state.inventoryStatus = 'unverified' }
    }
    $rollback = $false
    $number = 0
    $stream = [IO.File]::Open($Log, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    $reader = $null
    try {
        $reader = [IO.StreamReader]::new($stream)
        while ($null -ne ($line = $reader.ReadLine())) {
            $number++
            if ($number -le $SkipMsiLines) { continue }
            if (!$rollback -and $line -match 'Rollback|Rolling back') {
                $marker = switch -Regex ($line) {
                    '^(?:MSI \([sc]\).*?: )?Rolling back action:' { 'rolling-back-action'; break }
                    '^(?:MSI \([sc]\).*?: )?Rollback started\b' { 'rollback-started'; break }
                    '^Rollback:\s' { 'rollback-action'; break }
                    'Executing op: Header\([^)]*\bRollback=1(?:,|\))' { if ($state.writeErrors.Count -or $state.failedActions.Count) { 'rollback-header' }; break }
                }
                if ($marker) {
                    $state.rollbackStart = @{line=$number;type=$marker}
                    $rollback = $true
                    $operation = $affected = $null
                }
            }
            if ($line -match 'MainEngineThread is returning (\d{1,6})\b') { $state.returnCodes += $Matches[1] }
            if ($line -match 'Action ended [0-9:]+: (InstallExecute|INSTALL|InstallFinalize|InstallFiles|RemoveFiles|RemoveExistingProducts|InstallValidate)\. Return value 3' -and
                $Matches[1] -notin $state.failedActions) { $state.failedActions += $Matches[1] }
            if ($line -match 'Executing op: (FileCopy|FileRemove|FileRename|FileMove|InstallFiles|RemoveFiles|RegAddValue|RegRemoveValue|InstallFinalize|InstallExecute|SetTargetFolder|CreateFolder|RemoveFolder)\(') {
                $operation = $Matches[1]
                $affected = if ($line -match 'GEA Desktop\.exe\b') { 'main-exe' } elseif ($line -match 'app\.asar\b') { 'app-asar' }
                continue
            }
            if ($line -notmatch '\b(?:Error|Return value)\b|Note:\s*1:') { continue }
            if ($line -match '\b(?:Error\s+|Note:\s*1:\s*)([12]\d{3})\b') {
                $code = [int]$Matches[1]
                if ($code -notin $state.errors -and $state.errors.Count -lt 20) { $state.errors += $code }
                $system = $null
                $target = ''
                if ($line -match '\bNote:\s*1:\s*1304\s+2:\s*(.*?)(?:\s+3:.*)?$') {
                    $target = $Matches[1]
                } elseif ($line -match '\bError\s+1304\b\.?\s*Error writing to file:\s*(.*?)\.\s*Verify\b') {
                    $target = $Matches[1]
                } elseif ($line -match '\bNote:\s*1:\s*1310\s+2:\s*(\d{1,9})\s+3:\s*(.*?)(?:\s+4:.*)?$') {
                    $system = [int]$Matches[1]
                    $target = $Matches[2]
                } elseif ($line -match '\bError\s+\d{4}\b.*?\bSystem error(?: code)?[:= ]+(\d{1,9})\b') {
                    $system = [int]$Matches[1]
                    if ($line -match '\bError\s+1310\b.*?(?:destination file|writing to file):?\s+(.*?)\.?\s+System error\b') { $target = $Matches[1] }
                }
                if ($null -ne $system -and $system -notin $state.systemErrors -and $state.systemErrors.Count -lt 12) { $state.systemErrors += $system }
                if ($code -in 1304,1310) {
                    if ($state.writeErrors.Count -ge 16) { $state.writeErrorsTruncated = $true; continue }
                    $entry = @{code=$code;line=$number;rollback=$rollback;systemError=$system;target='unknown';manifestLine=$null;precedingOperation=$operation;precedingTarget=$affected}
                    $target = $target.Trim().Trim('"').Replace('/','\')
                    $prefix = ([string]$install).TrimEnd('\') + '\'
                    if ($install -and $target.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)) {
                        $relative = $target.Substring($prefix.Length)
                        if ($relative -notmatch '(^|\\)\.{1,2}(\\|$)|[:*?"<>|]|\\\\') {
                            $entry.target = switch -Regex ($relative) {
                                '^GEA Desktop\.exe$' { 'main-exe'; break }
                                '^resources\\app\.asar$' { 'app-asar'; break }
                                '\.(dll|exe|node|asar|pak|json|bin|dat|js|mjs|yml|yaml|tgz)$' { $Matches[1].ToLowerInvariant(); break }
                                default { 'other' }
                            }
                            $entry.manifestLine = $inventory[$relative]
                            if ($entry.manifestLine) {
                                $key = [Text.Encoding]::UTF8.GetBytes($relative.ToLowerInvariant())
                                $entry.relativePathSha256 = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($key)).ToLowerInvariant()
                                foreach ($dll in 'd3dcompiler_47.dll','libEGL.dll','libGLESv2.dll','ffmpeg.dll','vk_swiftshader.dll','vulkan-1.dll','dxcompiler.dll','dxil.dll') {
                                    if ($relative -eq $dll) { $entry.publicDll = $dll; break }
                                }
                            }
                            if ($entry.target -notin $state.affected) { $state.affected += $entry.target }
                        }
                    }
                    $state.writeErrors += $entry
                    continue
                }
            }
            if ($line -match 'Return value 3|\bError\s+\d{3,4}\b|Note: 1: 1[23]\d\d\b') {
                if ($affected -and $affected -notin $state.precedingTargets) { $state.precedingTargets += $affected }
                if ($operation -and $operation -notin $state.precedingOperations) { $state.precedingOperations += $operation }
                if ($line -match 'GEA Desktop\.exe\b' -and 'main-exe' -notin $state.affected) { $state.affected += 'main-exe' }
                if ($line -match 'app\.asar\b' -and 'app-asar' -notin $state.affected) { $state.affected += 'app-asar' }
            }
        }
    } finally {
        if ($reader) { $reader.Dispose() } else { $stream.Dispose() }
    }
    $state.status = 'observed'
    return $state
}

function Invoke-GeaUpdatePackage($Item, [string]$Action, [string]$Parameters, [int]$Expected = 0, [switch]$BeforeGuard) {
    $file = Join-Path $updateRoot "$($Item.version)\artifacts\$($Item.artifact)"
    Assert-GeaProbeGuard "guard-before-$Action" ($guardRequired -and !$BeforeGuard)
    $log = Join-Path $env:TEMP "Synear-GEA-$($Item.version).log"
    $recoveryLog = Join-Path $env:TEMP "Synear-GEA-$($Item.version)-recovery.log"
    $skip = if (Test-Path -LiteralPath $recoveryLog) { @(Get-Content -LiteralPath $recoveryLog).Count } else { 0 }
    if (Test-Path -LiteralPath $log) { Remove-Item -LiteralPath $log }
    try {
        Install-GeaProbePackage $file $Action $Parameters 720000 @($Expected)
    } finally {
        try {
            $msi = Get-GeaMsiObservation $log $recoveryLog $skip $Item
            $report.stages[$Action].msi = $msi
            $report.stages[$Action].returnCodes = $msi.returnCodes
            $report.stages[$Action].failedActions = $msi.failedActions
        }
        catch { $report.stages[$Action].msi = @{ status='unknown'; reason='diagnostics-unavailable' } }
    }
    if ($Action -eq 'reject-downgrade') {
        $state = $report.stages[$Action]
        $state.versionBlocked = (Test-Path -LiteralPath $log) -and (Select-String -LiteralPath $log -Pattern '^(?!Property\().*\bGEA_MSI_DOWNGRADE_BLOCKED\s*$' -Quiet)
        if (!$state.versionBlocked) { $state.status = 'failed'; throw 'downgrade-reason-missing' }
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
    Invoke-GeaDesktop -Phase new -Shortcut $shortcut -UpdatedPid $process.ProcessId | Out-Null
    $ui = $report.stages.new
    $record.interaction = $ui
    if ($ui.launch.source -ne 'installer' -or $ui.launch.pid -ne $process.ProcessId -or $ui.status -ne 'passed') { throw 'installer-relaunch-not-verified' }
    Assert-GeaProbeInstalled 'verify-new' $Item.version $Item.exeHash $Item.asarHash
    if ((Get-FileHash -LiteralPath $shortcut).Hash -ne $report.originalShortcut.sha256) { throw 'shortcut-changed' }
    Assert-GeaMigrated
    Assert-GeaPreservationFixture $Action
    $record.status = 'passed'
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
        $sample = Join-Path $install 'LICENSE.electron.txt'
        $before = (Get-FileHash -LiteralPath $sample).Hash
        Remove-Item -LiteralPath $sample -Force
        Invoke-GeaUpdatePackage $first 'same-version-repair' '/S'
        if ((Get-FileHash -LiteralPath $sample).Hash -ne $before) { throw 'repair-file-not-restored' }
        $report.stages['same-version-repair'].restored = $true
        Assert-GeaPreservationFixture 'after-repair'
        Test-GeaDirectUpdate $last 'direct-next'
    }
    Invoke-GeaUpdatePackage $first 'reject-downgrade' '/S' 1603
    Assert-GeaProbeInstalled 'verify-new' $last.version $last.exeHash $last.asarHash
    Assert-GeaMigrated
    if ($signedUpdate) {
        $installedSignature = Get-AuthenticodeSignature -LiteralPath $exe
        if ($installedSignature.Status -ne 'Valid' -or !$installedSignature.TimeStamperCertificate -or $installedSignature.SignerCertificate.Thumbprint -ne $env:GEA_WINDOWS_STORE_CERT_SHA1) { throw 'installed-client-signature-invalid' }
    }
    Set-GeaProbeStage 'verify-payload'
    $count = node (Join-Path $PSScriptRoot '360-msi.mjs') verify $last.version $last.inventorySha256
    if ($LASTEXITCODE -ne 0 -or [int]$count -lt 1) { throw 'msi-inventory-mismatch' }
    $report.stages[$stage].files = [int]$count
    $report.stages[$stage].status = 'passed'
    $report.shortcutAfterInstall = Get-GeaProbeShortcutRecord $shortcut
    if ($report.shortcutAfterInstall.sha256 -ne $report.originalShortcut.sha256) { throw 'original-shortcut-changed-after-install' }
    Invoke-GeaProbeDesktop 'reopen' $shortcut
    Assert-GeaPreservationFixture 'after-reopen'
    Test-GeaHistory 'migrated'
    Test-GeaMsiRemoval
    if (!$Qualification) { Test-GeaEmptyInstall $first }
    Assert-GeaProbeGuard 'final-security-state'
    if ($report.preservation.workspaceHistory -ne 'passed') { throw 'history-check-failed' }
    $report.acceptance = @{status='partial'; reasons=@('windows-10-not-tested','employee-device-not-tested','existing-exceptions-not-verified','default-protection-not-verified')}
    if ($signedUpdate) { $report.acceptance.reasons += 'account-resumption-not-verified' }
    if (!$signedUpdate) { $report.acceptance.reasons += @('unsigned-test-build','not-downloaded-by-updater','workspace-draft-not-verified') }
    $report.execution = @{status='passed'; nativeUpdater=$signedUpdate}
    $report.status = 'partial'
}

function Invoke-GeaNativeChain {
    Assert-GeaProbeGuard 'guard-before-native'
    Set-GeaProbeStage 'native'
    $output = Join-Path $updateRoot 'native'
    $record = $report.stages.native
    $script:geaNativeFeed = $null
    try {
        $record.previousDigest = Get-GeaPreviousDigest
        if ($Qualification -and $report.group -eq 'E' -and $signedUpdate -and $env:RUNNER_ENVIRONMENT -eq 'github-hosted') {
            $feed = Get-Item -LiteralPath (Join-Path $install 'resources/app-update.yml') -Force -ErrorAction Stop
            if (!$feed.LinkType -and $feed.Length -gt 0 -and $feed.Length -le 65536) {
                $script:geaNativeFeed = @{bytes=[IO.File]::ReadAllBytes($feed.FullName);attributes=$feed.Attributes}
            }
        }
    } catch { $record.previousDigest = $null }
    $env:GEA_TEST_INVENTORIES = @($first,$last) | Select-Object version,inventorySha256,exeHash,asarHash | ConvertTo-Json -Compress
    $env:GEA_TEST_ORIGINAL_LINK = $shortcut
    $env:GEA_TEST_ORIGINAL_LINK_HASH = $report.originalShortcut.sha256
    try {
        node (Join-Path $PSScriptRoot 'certum-migration.mjs') (Join-Path $updateRoot $first.version) (Join-Path $updateRoot $last.version) $output 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'native-update-failed' }
    } finally {
        Remove-Item Env:GEA_TEST_ORIGINAL_LINK,Env:GEA_TEST_ORIGINAL_LINK_HASH,Env:GEA_TEST_INVENTORIES -ErrorAction SilentlyContinue
        if ($LASTEXITCODE -ne 0) {
            try { $record.retained = Get-GeaPreviousFiles }
            catch { $record.retained = @{status='unknown'} }
        }
        $path = Join-Path $output 'certum-migration-result.json'
        if (Test-Path -LiteralPath $path) {
            try { $native = Get-Content $path -Raw | ConvertFrom-Json }
            catch { $native = $null; $record.resultUnreadable = $true }
            $record.hops = @($native.hops | ForEach-Object {
                @{ from=$_.from; to=$_.to; pid=$_.successorPid; updated=$_.updatedArgument; workspace=$_.workspaceReady; history=$_.data.history.status; configuration=$_.data.configuration.status; draft=$_.composerDraftRetained; signature=$_.signature; sha256=$_.installerSha256; restartFeedback=$_.ui.restartFeedback; progressHandoff=$_.ui.progressHandoff }
            })
            if ($script:geaNativeFeed -and $native.firstFeed.previous -match '^[a-f0-9]{64}\z' -and $native.firstFeed.staged -match '^[a-f0-9]{64}\z') {
                $script:geaNativeFeed.previous = $native.firstFeed.previous
                $script:geaNativeFeed.staged = $native.firstFeed.staged
            }
            $record.installations = $native.installations
            $record.repair = $native.sameVersionRepair
            $record.acceptance = $native.acceptance
            $record.recovery = $native.recovery
            $record.failureStages = @($native.journal | Where-Object phase -eq 'error' | ForEach-Object failedOperation | Select-Object -Unique -First 4)
        }
        Save-GeaReport
    }
    if ($native.status -ne 'passed' -or $record.hops.Count -ne 2 -or !$record.repair) { throw 'native-chain-incomplete' }
    if (!$record.recovery.independentDownloadVerified -or !$record.recovery.signatureVerified -or !$record.recovery.coverInstallVerified -or
        !$record.recovery.composerDraftRetained -or $record.recovery.data.history.status -ne 'passed' -or $record.recovery.data.configuration.status -ne 'passed') { throw 'repair-not-verified' }
    if (!$record.acceptance.platforms.'win-x64'.ui.originalShortcutPid) { throw 'first-version-shortcut-not-verified' }
    foreach ($index in 0,1) {
        $hop = $record.hops[$index]
        $package = $report.stages['build-updates'].candidates[$index]
        if (!$hop.updated -or !$hop.workspace -or !$hop.draft -or $hop.history -ne 'passed' -or $hop.configuration -ne 'passed' -or $hop.signature -ne $env:GEA_WINDOWS_STORE_CERT_SHA1 -or $hop.sha256 -ne $package.sha256 -or $hop.to -ne $package.version) { throw 'native-hop-invalid' }
    }
    $record.status = 'passed'
    $report.stages.new = @{status='passed'; source='native-update'; pid=$record.hops[1].pid }
    $report.preservation.workspaceDraft = 'passed'
    Assert-GeaProbeGuard 'guard-after-native'
}

function Test-GeaEarlierInstall($LegacyInstaller) {
    $install = 'D:\Earlier GEA'
    $exe = Join-Path $install 'GEA Desktop.exe'
    if (Test-Path -LiteralPath $install) { throw 'unexpected-existing-install' }
    Install-GeaProbePackage $LegacyInstaller 'install-earlier' "/S /D=$install" 300000
    $shortcut = Get-GeaProbeShortcut
    $original = Get-GeaProbeShortcutRecord $shortcut
    if ((Get-GeaProbeInstalledVersion) -ne '0.2.0-rc.2.20261207.3') { throw 'wrong-earlier-version' }
    $items = $report.stages['build-updates'].candidates
    if (!$Qualification) { $items = @($items[0]) }
    $action = 'migrate-earlier'
    foreach ($item in $items) {
        $inputReceipt = $item
        $folder = Join-Path $updateRoot $item.version
        $file = Join-Path $folder "artifacts\$($item.artifact)"
        if ($Qualification) {
            $menu = Join-Path ([Environment]::GetFolderPath('Programs')) 'Synear GEA.lnk'
            if (Test-Path -LiteralPath $menu) {
                $null = Get-GeaProbeShortcutRecord $menu
                [IO.File]::Move($menu, (Join-Path $env:RUNNER_TEMP "$action.lnk"))
            }
        }
        Install-GeaProbePackage $file $action '/S' 720000
        Set-GeaProbeStage $(if ($action -eq 'migrate-earlier') { 'verify-earlier' } else { 'verify-upgrade-earlier' })
        $products = @(Get-GeaMsiProducts)
        if ($products.Count -ne 1 -or $products[0] -ne 5 -or (Get-GeaRegistration)) { throw 'earlier-registration-mismatch' }
        if ((Get-GeaProbeShortcutRecord $shortcut).sha256 -ne $original.sha256 -or (Get-GeaProbeInstalledVersion) -ne $item.version -or (Get-FileHash -LiteralPath $exe).Hash -ne $item.exeHash) { throw 'earlier-install-changed' }
        if ($Qualification -and (Get-GeaProbeShortcutRecord $menu).target -ne $exe) { throw 'missing-upgrade-menu' }
        $report.stages[$stage] = @{status='passed'; directory=$install; shortcutPreserved=$true; version=$item.version}
        if ($Qualification) { $report.stages[$stage].menuRestored = $true }
        $action = 'upgrade-earlier'
    }
    $package = Join-Path $folder "Synear-GEA-$($item.version).msi"
    Install-GeaProbePackage (Join-Path $env:SystemRoot 'System32\msiexec.exe') 'remove-earlier' "/x `"$package`" /qn /norestart" 300000
    if ((Test-Path -LiteralPath $exe) -or (Test-Path -LiteralPath $shortcut) -or @(Get-GeaMsiProducts).Count) { throw 'earlier-removal-failed' }
}

function Get-GeaInstalledRedirectCount([string]$Directory) {
    $root = Get-Item -LiteralPath $Directory -Force -ErrorAction Stop
    if ($root.Attributes -band [IO.FileAttributes]::ReparsePoint) { return 1 }
    return @(Get-ChildItem -LiteralPath $Directory -Force -Recurse -Attributes ReparsePoint -ErrorAction Stop).Count
}

function Test-GeaEmptyInstall($Item, [string]$Variant = 'empty') {
    $install = switch ($Variant) {
        'empty' { 'D:\GEA Clean' }
        'default' { Join-Path $env:LOCALAPPDATA 'Programs\Synear GEA' }
        'existing' { 'D:\GEA Empty' }
    }
    $exe = Join-Path $install 'GEA Desktop.exe'
    if ((Test-Path -LiteralPath $install) -ne ($Variant -eq 'existing')) { throw 'unexpected-existing-install' }
    $parameters = if ($Variant -eq 'default') { '/S' } else { "/S /D=$install" }
    Invoke-GeaUpdatePackage $Item "install-$Variant" $parameters
    Set-GeaProbeStage "verify-$Variant"
    $link = Get-GeaProbeShortcutRecord (Get-GeaProbeShortcut)
    if ($link.target -ne $exe -or (Get-GeaProbeInstalledVersion) -ne $Item.version -or (Get-FileHash -LiteralPath $exe).Hash -ne $Item.exeHash -or (Get-FileHash -LiteralPath (Join-Path $install 'resources\app.asar')).Hash -ne $Item.asarHash) { throw 'empty-install-mismatch' }
    $redirects = Get-GeaInstalledRedirectCount $install
    if ($redirects -ne 0) { throw 'unexpected-install-redirect' }
    $report.stages[$stage] = @{status='passed'; redirects=$redirects; directory=$(if ($Variant -eq 'default') { '<default>' } else { $install }); shortcutCreated=$true; version=$Item.version}
    if ($Qualification) { $report.stages[$stage].compiler = Assert-GeaSystemCompiler $install }
    $package = Join-Path $updateRoot "$($Item.version)\Synear-GEA-$($Item.version).msi"
    Install-GeaProbePackage (Join-Path $env:SystemRoot 'System32\msiexec.exe') "remove-$Variant" "/x `"$package`" /qn /norestart" 300000
    if ((Test-Path -LiteralPath $exe) -or @(Get-GeaMsiProducts).Count) { throw 'empty-removal-failed' }
    Assert-GeaPreservationFixture "after-clean-install-$Variant"
}

function Test-GeaRecoveryArmed([string]$CommandLine, [string]$Expected, [string]$Log) {
    return $CommandLine -ceq $Expected -and [IO.File]::Exists($Log) -and
        (Select-String -LiteralPath $Log -Pattern '^[0-9T:.Z-]+ armed$' -CaseSensitive -Quiet)
}
