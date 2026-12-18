function Remove-GeaReceiptLinks($Value) {
    if ($Value -is [Collections.IDictionary]) {
        foreach ($key in @($Value.Keys)) {
            if ($key -match '(?:Url|Uri)$') { $Value.Remove($key) }
            else { Remove-GeaReceiptLinks $Value[$key] }
        }
    } elseif ($Value -is [array]) {
        foreach ($entry in $Value) { Remove-GeaReceiptLinks $entry }
    }
}

function ConvertTo-GeaPublicReceipt($Report) {
    $json = ConvertTo-Json -InputObject $Report -Depth 24
    if ($json -match 'https?://') {
        $copy = ConvertFrom-Json -InputObject $json -AsHashtable -DateKind String
        Remove-GeaReceiptLinks $copy
        $json = ConvertTo-Json -InputObject $copy -Depth 24
        if ($json -match 'https?://') { throw 'unexpected-receipt-link' }
    }
    return $json
}

function Get-GeaProbePlan([string]$Group, [switch]$Qualification) {
    if ($Qualification) {
        $mode = 'qualification'
        $plans = @{
            A = 'fresh','none'
            B = 'fresh','before-install'
            C = 'fresh','before-first-launch'
            D = 'overwrite','after-old'
            E = 'native','after-old'
            F = 'repair','before-install'
            G = 'resume','after-old'
            H = 'paths','after-path-migration'
        }
    } else {
        $mode = 'control'
        $plans = @{
            A = 'fresh','none'
            B = 'fresh','before-install'
            C = 'overwrite','none'
            D = 'overwrite','before-install'
            E = 'fresh','before-first-launch'
            F = 'overwrite','after-old'
            OldDll = 'compiler','none'
            Seed = 'seed','none'
            GuardedSeed = 'seed','after-install'
        }
    }
    if (!$plans.ContainsKey($Group)) { throw 'invalid-probe-mode' }
    $scenario, $guard = $plans[$Group]
    return @{
        mode = $mode
        scenario = $scenario
        guard = $guard
        upgrade = $scenario -in 'overwrite','native','resume'
        launch = $scenario -notin 'compiler','seed','paths'
    }
}

function Get-GeaSignedCases([string[]]$Versions) {
    $required = '20261125.1','20261125.4','20261130.2','20261207.3','20261211.2','20261214.1'
    if (@($required | Where-Object { "0.2.0-rc.2.$_" -notin $Versions }).Count -or
        $Versions[-1] -ne '0.2.0-rc.2.20261214.1' -or ($Versions -cnotmatch '^0\.2\.0-rc\.2\.2026\d{4}\.\d{1,3}$') -or
        @($Versions | Sort-Object -Unique).Count -ne $Versions.Count) { throw 'invalid-signed-baselines' }
    @{ id='E-I'; group='E'; baseline=$Versions[-1] }
    @{ id='B'; group='B'; baseline='' }
    @{ id='G'; group='G'; baseline='0.2.0-rc.2.20261211.2' }
    @{ id='D-20261211.2'; group='D'; baseline='0.2.0-rc.2.20261211.2' }
    foreach ($name in 'A','C') { @{ id=$name; group=$name; baseline='' } }
    foreach ($version in $Versions[0..($Versions.Count - 2)]) {
        if ($version -eq '0.2.0-rc.2.20261211.2') { continue }
        @{ id='D-' + $version.Substring('0.2.0-rc.2.'.Length); group='D'; baseline=$version }
    }
    @{ id='F'; group='F'; baseline='' }
    @{ id='H'; group='H'; baseline='' }
}

function Assert-GeaPredecessorSignature($Row, $Signature) {
    $bridge = $Row.version -eq '0.2.0-rc.2.20261125.1' -and $Row.signer -eq 'bridge'
    $expected = if ($bridge) { 'CF9D9B12FE43DA6DF5411A00AAE2C0DD0ED280E2' } else { $env:GEA_WINDOWS_STORE_CERT_SHA1 }
    if (!$expected -or $Signature.Status -ne 'Valid' -or !$Signature.TimeStamperCertificate -or $Signature.SignerCertificate.Thumbprint -ne $expected) { throw 'invalid-predecessor-signature' }
}

function Initialize-GeaBridgeTrust($Row) {
    if (!$IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
        !$Qualification -or !$signedUpdate -or $Group -ne 'D' -or $Baseline -ne '0.2.0-rc.2.20261125.1' -or
        $env:GEA_SIGNED_GROUP -ne $Group -or $env:GEA_SIGNED_BASELINE -ne $Baseline -or
        $Row.version -ne $Baseline -or $Row.signer -ne 'bridge' -or
        $Row.sha256 -ne '93b9ef17ed5f393a99d03ce828139160847fd8851964ed51d133e90e9c19a73e') { throw 'isolated-bridge-required' }
    $build = Join-Path $PSScriptRoot '../../desktop/build'
    $certificate = Join-Path $build 'codesign.cer'
    if ((Get-FileHash -LiteralPath $certificate).Hash -ne '5c92aed94a898073e90c7472e5ff4749b0308b2359e7d49acaae525cd1885fd7') { throw 'bridge-certificate-mismatch' }
    $public = [Security.Cryptography.X509Certificates.X509Certificate2]::new($certificate)
    if ($public.Thumbprint -ne 'CF9D9B12FE43DA6DF5411A00AAE2C0DD0ED280E2' -or $public.HasPrivateKey) { throw 'bridge-certificate-mismatch' }
    & (Join-Path $build 'install-certificate.ps1') -CertificatePath $certificate -StoreLocation LocalMachine
}

function Get-GeaProfileKind([string]$Version) {
    if ($Version -in '0.2.0-rc.2.20261125.1','0.2.0-rc.2.20261125.2','0.2.0-rc.2.20261125.4',
        '0.2.0-rc.2.20261126.2','0.2.0-rc.2.20261127.1','0.2.0-rc.2.20261130.2','0.2.0-rc.2.20261202.1') { return 'legacy' }
    return 'company'
}

function New-GeaPreservationFixture([string]$Version) {
    $kind = if ($migrate) { Get-GeaProfileKind $Version } else { 'electron' }
    $directory = switch ($kind) {
        'legacy' {
            if (Test-Path -LiteralPath (Join-Path $env:APPDATA 'Synear GEA/DSH')) { throw 'migration-destination-exists' }
            Join-Path $env:USERPROFILE '.dsh/profiles/desktop'
        }
        'company' { Join-Path $env:APPDATA 'Synear GEA/DSH/profiles/desktop' }
        'electron' { Join-Path $env:APPDATA 'GEA Desktop' }
    }
    $report.preservation = @{ status = 'partial'; profile = $kind; scope = 'synthetic-file-only'; created = $false; checks = [ordered]@{}; workspaceDraft = 'not-verified'; workspaceHistory = 'not-verified' }
    if (!(Test-Path -LiteralPath $directory -PathType Container)) {
        $report.preservation.reason = 'application-data-directory-not-created'
        Save-GeaReport
        return
    }
    if ($Version -and (!(Test-Path -LiteralPath (Join-Path $directory 'package.json') -PathType Leaf) -or
        !(Test-Path -LiteralPath (Join-Path $directory 'cordis.patch.yml') -PathType Leaf) -or
        (!(Test-Path -LiteralPath (Join-Path $directory 'gea/installation.json') -PathType Leaf) -and
        !(Test-Path -LiteralPath (Join-Path $directory 'gea/bootstrap/receipt.json') -PathType Leaf)))) { throw 'old-profile-incomplete' }
    $script:geaPreservationPath = Join-Path $directory ('360-file-preservation-' + [Guid]::NewGuid().ToString('N') + '.json')
    $script:geaPreservationContent = '{"fixture":"synthetic-file-only","purpose":"overwrite-and-reopen-preservation"}'
    if ($migrate) {
        $drafts = Join-Path $directory 'gea\approval-drafts'
        $null = New-Item -ItemType Directory -Path $drafts -Force
        $script:geaPreservationPath = Join-Path $drafts ('migration-' + [guid]::NewGuid().ToString('N') + '.json')
        $script:geaPreservationContent = '{"draft":{"text":"GEA migration QA"},"storage":"host"}'
        $report.preservation.scope = 'synthetic-approval-draft-file'
    }
    [IO.File]::WriteAllText($script:geaPreservationPath, $script:geaPreservationContent)
    $script:geaPreservationHash = (Get-FileHash -LiteralPath $script:geaPreservationPath).Hash
    $report.preservation.created = $true
    Save-GeaReport
}

function Assert-GeaPreservationFixture([string]$Phase) {
    if (!$report.preservation.created) {
        $report.preservation.checks[$Phase] = @{ status = 'unknown'; reason = 'file-fixture-not-created' }
        Save-GeaReport
        return
    }
    $preserved = (Test-Path -LiteralPath $script:geaPreservationPath) -and [IO.File]::ReadAllText($script:geaPreservationPath) -ceq $script:geaPreservationContent
    $check = @{ original = $preserved }
    if ($report.preservation.profile -eq 'legacy') {
        $destinationHome = Join-Path $env:APPDATA 'Synear GEA/DSH'
        if ($Phase -eq 'after-overwrite' -and (Test-Path -LiteralPath $destinationHome)) { throw 'migration-destination-exists' }
        if ($Phase -in 'after-reopen','after-removal') {
            $copy = Join-Path $destinationHome 'profiles/desktop/gea/approval-drafts' ([IO.Path]::GetFileName($script:geaPreservationPath))
            $check.migratedCopy = (Test-Path -LiteralPath $copy -PathType Leaf) -and [IO.File]::ReadAllText($copy) -ceq $script:geaPreservationContent
            $preserved = $preserved -and $check.migratedCopy
        }
    }
    $check.status = if ($preserved) { 'passed' } else { 'failed' }
    $report.preservation.checks[$Phase] = $check
    Save-GeaReport
    if (!$preserved) { throw 'synthetic-file-preservation-failed' }
}

function Install-GeaPredecessor($Row) {
    Set-GeaProbeStage 'download-old'
    $file = Join-Path $downloads 'baseline.exe'
    if ($Row.url -cnotmatch '^https://synear-gea\.oss-cn-hangzhou\.aliyuncs\.com/client-release/raw/' -or $Row.sha256 -notmatch '^[a-f0-9]{64}$') { throw 'invalid-baseline' }
    Invoke-WebRequest -Uri $Row.url -OutFile $file -TimeoutSec 240 -MaximumRetryCount 1 -MaximumRedirection 0
    $signature = Get-AuthenticodeSignature -LiteralPath $file
    $report.stages[$stage].sha256 = (Get-FileHash $file).Hash
    $report.stages[$stage].signature = [string]$signature.Status
    $report.stages[$stage].signer = $signature.SignerCertificate.Thumbprint
    if ($report.stages[$stage].sha256 -ne $Row.sha256) { throw 'baseline-hash-mismatch' }
    if ($Row.version -eq '0.2.0-rc.2.20261125.1' -and $Row.signer -eq 'bridge' -and
        $signature.SignerCertificate.Thumbprint -eq 'CF9D9B12FE43DA6DF5411A00AAE2C0DD0ED280E2' -and
        $signature.Status -in 'NotTrusted','UnknownError') {
        Initialize-GeaBridgeTrust $Row
        $signature = Get-AuthenticodeSignature -LiteralPath $file
        $report.stages[$stage].signatureAfterTrust = [string]$signature.Status
        if ((Get-FileHash -LiteralPath $file).Hash -ne $Row.sha256) { throw 'baseline-hash-mismatch' }
    }
    Assert-GeaPredecessorSignature $Row $signature
    $report.stages[$stage].status = 'passed'
    Install-GeaProbePackage $file 'install-old' "/S /D=$install" 300000
    Assert-GeaProbeInstalled 'verify-old' $Row.version $Row.exeHash $Row.asarHash -Predecessor $Row
    Get-GeaLegacyInstall
    Set-GeaProbeStage 'shortcut-old'
    $shortcut = Get-GeaProbeShortcut
    $report.originalShortcut = Get-GeaProbeShortcutRecord $shortcut
    $report.stages[$stage].status = 'passed'
    Invoke-GeaProbeDesktop 'old' $shortcut
    Set-GeaProbeStage 'profile-old'
    New-GeaPreservationFixture $Row.version
    if (!$report.preservation.created) { throw 'profile-fixture-required' }
    $report.stages[$stage].status = 'passed'
    Test-GeaHistory 'create'
}

function Assert-GeaSignedInput($Item) {
    if ($Item.run -ne $env:GITHUB_RUN_ID -or $Item.source -ne $env:GITHUB_SHA -or $Item.signed -isnot [bool] -or !$Item.signed -or
        $Item.timestampedSigner -ne $env:GEA_WINDOWS_STORE_CERT_SHA1 -or $Item.recoverySha256 -notmatch '^[a-f0-9]{64}$' -or
        $Item.version -notmatch '^0\.2\.0-rc\.2\.2026\d{4}\.\d{1,3}$' -or $Item.artifact -cne "Synear-GEA-$($Item.version)-win-x64-signed.exe") { throw 'signed-input-mismatch' }
}

function Test-GeaSignedPaths($Item, $Legacy) {
    $installer = Receive-GeaProbeInstaller $Legacy.url 'gea-earlier' $Legacy.sha256 '^CN=思念食品有限公司(?:,|$)'
    Test-GeaEarlierInstall $installer
    Install-GeaProbeGuard
    $inputReceipt = $Item
    Set-GeaProbeStage 'prepare-paths'
    $report.stages['reject-redirect'] = @{ status='not-applicable'; scope='isolated-preflight-only' }
    $occupied = 'D:\GEA Occupied'
    $empty = 'D:\GEA Empty'
    $null = New-Item -ItemType Directory -Path $occupied,$empty
    Set-Content "$occupied\example" 'fixture'
    $report.stages[$stage].status = 'passed'
    Invoke-GeaUpdatePackage $Item 'reject-occupied' "/S /D=$occupied" 1605
    if ((Get-Content "$occupied\example") -ne 'fixture' -or @(Get-ChildItem $empty -Force).Count -or @(Get-GeaMsiProducts).Count) { throw 'unexpected-path-write' }
    $null = New-Item -Type Directory -Path "$env:APPDATA\Synear GEA\DSH\profiles\desktop" -Force
    New-GeaPreservationFixture
    foreach ($variant in 'default','existing','empty') {
        Test-GeaEmptyInstall $Item $variant
    }
}

function Test-GeaSignedResume($Item) {
    $env:CASE = 'full'
    $tool = Join-Path $PSScriptRoot 'resume-check.ps1'
    Set-GeaProbeStage 'prepare-recovery'
    & $tool prepare -SignedCandidate $Item
    $report.stages[$stage].status = 'passed'
    Assert-GeaProbeGuard 'guard-before-interruption'
    Set-GeaProbeStage 'interrupted-update'
    $interruption = @{candidate=2;requested=$false;triggered=$false}
    $report.stages[$stage].interruption = $interruption
    try {
        & $tool exercise -SignedCandidate $Item -Interruption $interruption
        $report.stages[$stage].status = 'passed'
    } finally {
        $log = Join-Path $env:GITHUB_WORKSPACE 'resume.jsonl'
        if (Test-Path $log) { $report.stages[$stage].events = @(Get-Content $log | ConvertFrom-Json) }
        Save-GeaReport
    }
    $processes = @(Get-CimInstance Win32_Process -Filter "Name='GEA Desktop.exe'" | Where-Object {
        $_.ExecutablePath -eq $exe -and $_.CommandLine -match '(?:^|\s)--updated(?:\s|$)' -and $_.CommandLine -notmatch '--type='
    })
    if ($processes.Count -ne 1) { throw 'recovered-successor-missing' }
    Assert-GeaProbeGuard 'guard-after-recovery'
    Set-GeaProbeStage 'new'
    Invoke-GeaDesktop -Phase new -Shortcut $shortcut -UpdatedPid $processes[0].ProcessId | Out-Null
    if ($report.stages.new.status -ne 'passed') { throw 'recovered-workspace-missing' }
}

function Invoke-GeaSignedCase {
    Set-GeaProbeStage 'signed-case'
    $rows = Get-Content -Raw (Join-Path $PSScriptRoot 'windows-predecessors.json') | ConvertFrom-Json
    $case = @(Get-GeaSignedCases $rows.version | Where-Object { $_.group -eq $Group -and $_.baseline -eq $Baseline })
    if ($case.Count -ne 1) { throw 'wrong-signed-case' }
    $item = $report.stages['build-updates'].candidates[0]
    if ($plan.scenario -eq 'resume') { $item = $report.stages['build-updates'].candidates[1] }
    $inputReceipt = $item
    $installer = Join-Path $updateRoot "$($item.version)\artifacts\$($item.artifact)"
    $report.stages[$stage] = @{status='passed';id=$case[0].id;version=$item.version}
    $report.acceptance = @{status='partial';reasons=@('account-resumption-not-verified','windows-10-not-tested','employee-device-not-tested')}
    if ($guardRequired) { $report.acceptance.reasons += @('default-protection-not-verified','existing-exceptions-not-verified') }
    try { Start-GeaTrace | Out-Null } catch { $report.trace = @{ status='unavailable'; reason='trace-start-failed' } }
    if ($plan.scenario -eq 'paths') {
        Test-GeaSignedPaths $item ($rows | Where-Object version -eq '0.2.0-rc.2.20261207.3')
    } else {
        if ($upgrade) {
            Install-GeaPredecessor ($rows | Where-Object version -eq $Baseline)
            $shortcut = Get-GeaProbeShortcut
        }
        if ($plan.guard -in 'before-install','after-old') {
            Install-GeaProbeGuard
        }
        if ($plan.scenario -eq 'native') {
            Invoke-GeaUpdateChain
            return
        }
        if ($firstLaunchAfterGuard) { Start-GeaFirstLaunchObservation }
        if ($plan.scenario -eq 'repair') {
            . (Join-Path $PSScriptRoot '360-shortcut.ps1')
            Assert-GeaProbeGuard 'guard-before-shortcut-install'
            Set-GeaProbeStage 'shortcut-install'
            $report.stages[$stage] = Invoke-GeaShortcutInstall -Installer $installer -InstallDir $install -Version $item.version
            if ($report.stages[$stage].status -ne 'passed') { throw 'shortcut-install-not-verified' }
        } elseif ($plan.scenario -eq 'resume') {
            Test-GeaSignedResume $item
        } elseif ($upgrade) {
            Invoke-GeaUpdatePackage $item 'overwrite' '/S'
        } else {
            Invoke-GeaUpdatePackage $item 'install-new' "/S /D=$install" -BeforeGuard:$firstLaunchAfterGuard
        }
        Assert-GeaProbeInstalled 'verify-new' $item.version $item.exeHash $item.asarHash
        if ($upgrade) {
            Assert-GeaMigrated
            Assert-GeaPreservationFixture 'after-overwrite'
        } else {
            $shortcut = Get-GeaProbeShortcut
            $report.originalShortcut = Get-GeaProbeShortcutRecord $shortcut
        }
        $report.shortcutAfterInstall = Get-GeaProbeShortcutRecord $shortcut
        if ($report.shortcutAfterInstall.sha256 -ne $report.originalShortcut.sha256) { throw 'shortcut-changed' }
        if ($firstLaunchAfterGuard) {
            Assert-GeaFirstLaunchNotStarted 'after-gea-install'
            Install-GeaProbeGuard
            Assert-GeaProbeInstalled 'verify-new-after-360' $item.version $item.exeHash $item.asarHash
            $report.shortcutAfterGuardInstall = Get-GeaProbeShortcutRecord $shortcut
            if ($report.shortcutAfterGuardInstall.sha256 -ne $report.originalShortcut.sha256) { throw 'shortcut-changed-by-guard' }
        }
        if ($plan.scenario -ne 'resume') { Invoke-GeaProbeDesktop 'new' $shortcut }
        Invoke-GeaProbeDesktop 'reopen' $shortcut
        if ($plan.scenario -eq 'repair') {
            Assert-GeaProbeGuard 'guard-before-repair'
            Set-GeaProbeStage 'shortcut-repair'
            $report.stages[$stage] = Invoke-GeaShortcutRepair -Installer $installer -InstallDir $install -Version $item.version
            if ($report.stages[$stage].status -ne 'passed') { throw 'shortcut-repair-not-verified' }
            Assert-GeaProbeInstalled 'verify-new' $item.version $item.exeHash $item.asarHash
            $report.repairedShortcut = Get-GeaProbeShortcutRecord $shortcut
            $report.stages['before-repair-reopen'] = $report.stages.reopen
            Invoke-GeaProbeDesktop 'reopen' $shortcut
        }
        if ($upgrade) {
            Assert-GeaPreservationFixture 'after-reopen'
            Test-GeaHistory 'migrated'
            if ($report.preservation.workspaceHistory -ne 'passed') { throw 'history-check-failed' }
        }
        $report.acceptance.reasons += 'workspace-draft-not-verified'
    }
    Assert-GeaProbeGuard 'final-security-state'
    $report.execution = @{status='passed';nativeUpdater=$false}
    $report.status = 'partial'
}

function Get-GeaPreviousDigest([string]$OriginalFeedHash) {
    if ((Get-GeaInstalledRedirectCount $install) -ne 0) { throw 'previous-install-redirect' }
    $files = Get-ChildItem -LiteralPath $install -File -Recurse -Force -ErrorAction Stop | Sort-Object FullName | ForEach-Object {
        $hash = if ($OriginalFeedHash -and $_.FullName -eq (Join-Path $install 'resources/app-update.yml')) {
            $OriginalFeedHash
        } else { (Get-FileHash -LiteralPath $_.FullName -ErrorAction Stop).Hash }
        $hash + ' ' + $_.FullName
    }
    if (!$files) { throw 'previous-install-empty' }
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($files -join "`n")))
}

function Restore-GeaNativeTestFeed($Attempt) {
    $snapshot = $script:geaNativeFeed
    if (!$Qualification -or !$signedUpdate -or $report.group -ne 'E' -or !$snapshot.previous -or !$snapshot.staged -or
        $snapshot.previous -eq $snapshot.staged -or !(Get-GeaProbeGuardState).activeDefenseRunning -or
        (Invoke-Gea360UiAction snapshot).running) { return $false }
    $original = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($snapshot.bytes))
    if ($original -ne $snapshot.previous -or (Get-GeaPreviousDigest $original) -ne $Attempt.previousDigest) { return $false }
    $feed = Get-Item -LiteralPath (Join-Path $install 'resources/app-update.yml') -Force -ErrorAction Stop
    if ($feed.LinkType -or ($feed.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
    $stream = [IO.File]::Open($feed.FullName,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
    try {
        if ([Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)) -ne $snapshot.staged) { return $false }
        $stream.Position = 0
        $stream.Write($snapshot.bytes, 0, $snapshot.bytes.Length)
        $stream.SetLength($snapshot.bytes.Length)
        $stream.Flush($true)
    } finally { $stream.Dispose() }
    [IO.File]::SetAttributes($feed.FullName, $snapshot.attributes)
    return $true
}

function Test-GeaPreviousDesktop {
    $attempt = $report.stages[$report.failure.stage]
    $state = @{status='unverified';reason='files';registration=$false;identity=$false;workspace=$false;desktopHost=$false}
    $attempt.previousDesktop = $state
    if (!$attempt.retained.exe -or !$attempt.retained.asar) { return }
    $state.status = 'files-only'
    $state.reason = 'transaction'
    if ($report.failure.stage -eq 'native') {
        $first = $attempt.installations.first
        if (!$first -or $first.status -ne 'observed' -or !$first.version -or
            $first.returnCodes -isnot [array] -or !$first.returnCodes.Count -or $first.recovery -isnot [array] -or !$first.recovery.Count) {
            $state.reason = 'diagnostics-incomplete'
            return
        }
        if ($first.version -ne $report.stages['build-updates'].candidates[0].version -or
            $attempt.installations.second -or $attempt.installations.repair -or $first.returnCodes[-1] -ne '1603' -or
            'legacy-restore-verified' -notin $first.recovery -or 'legacy-restore-failed' -in $first.recovery) { return }
    } elseif ($attempt.exitCode -ne 1603 -and $report.failure.reason -ne 'installer-launch-failed') { return }
    $rollback = 'HKCU:\Software\Synear GEA\InstallerRollback'
    if ((Test-Path -LiteralPath 'HKCU:\Software\Synear GEA\Installer') -or
        (Test-Path -LiteralPath 'HKCU:\Software\Synear GEA\PendingUpdate')) { return }
    if (Test-Path -LiteralPath $rollback) {
        $marker = Get-ItemProperty -LiteralPath $rollback -ErrorAction Stop
        if ($marker.Active -or $marker.RestoreRequired) { return }
    }
    $inputReceipt = $report.stages['build-updates'].candidates[0]
    $state.reason = 'registration'
    $legacy = $report.stages['legacy-registration']
    $registration = @(Get-GeaRegistration)
    if ($legacy.status -ne 'passed' -or $legacy.displayVersion -ne $Baseline -or $registration.Count -ne 1 -or
        $registration[0].PSChildName -ne $legacy.id -or $registration[0].DisplayVersion -ne $Baseline -or
        $registration[0].UninstallString -ne ('"' + $install + '\' + $legacy.uninstaller + '" /currentuser') -or
        (Get-ItemPropertyValue -LiteralPath "HKCU:\Software\$($legacy.id)" -Name InstallLocation) -ne $install -or
        @(Get-GeaMsiProducts).Count) { return }
    $state.registration = $true
    $state.reason = 'identity'
    $old = $report.stages['verify-old']
    if ($old.status -ne 'passed' -or $old.version -ne $Baseline -or !$attempt.previousDigest) { return }
    $tree = Get-GeaPreviousDigest
    if ((Get-FileHash -LiteralPath $exe).Hash -ne $old.exeSha256 -or
        (Get-FileHash -LiteralPath (Join-Path $install 'resources/app.asar')).Hash -ne $old.appAsarSha256 -or
        (Get-GeaProbeInstalledVersion) -ne $Baseline) { return }
    $row = Get-Content (Join-Path $PSScriptRoot 'windows-predecessors.json') -Raw | ConvertFrom-Json | Where-Object version -eq $Baseline
    if (!$row) { return }
    try { Assert-GeaPredecessorSignature $row (Get-AuthenticodeSignature -LiteralPath $exe) } catch { return }
    if ($tree -ne $attempt.previousDigest) {
        if ($report.failure.stage -ne 'native' -or !(Restore-GeaNativeTestFeed $attempt)) { return }
        if ((Get-GeaPreviousDigest) -ne $attempt.previousDigest) { return }
        $state.testFeedRestored = $true
    }
    $state.identity = $true
    $state.reason = 'shortcut'
    if (!$attempt.retained.shortcut -or !$attempt.retained.fixture) { return }
    $shortcut = Get-GeaProbeShortcut
    $link = Get-GeaProbeShortcutRecord $shortcut
    if ($link.path -ne $report.originalShortcut.path -or $link.sha256 -ne $report.originalShortcut.sha256 -or $link.target -ne $exe -or $link.arguments) { return }
    $state.reason = 'launch'
    if (!(Get-GeaProbeGuardState).activeDefenseRunning -or (Invoke-Gea360UiAction snapshot).running) { return }
    Save-GeaReport
    Invoke-Gea360UiAction shortcut $shortcut
    $state.source = 'original-shortcut'
    $state.reason = 'workspace'
    $window = Wait-Gea360Ui ${function:Invoke-Gea360UiAction} @('workspace','recovery','failed') 120
    if ($window.state -ne 'workspace' -or !$window.pid -or !(Invoke-Gea360UiAction menu).passed) { return }
    if (@(Get-Gea360UiProcesses | Where-Object { $_.Id -eq $window.pid -and $_.MainWindowHandle -ne 0 }).Count -ne 1) { return }
    $state.workspace = $true
    $state.pid = [int]$window.pid
    $state.reason = 'desktop-host'
    $children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($state.pid)" | Where-Object {
        $_.ParentProcessId -eq $state.pid -and $_.CommandLine -match 'dsh-desktop-host[\\/]lib[\\/]index\.js'
    })
    if ($children.Count -ne 1) { return }
    $state.desktopHost = $true
    $state.hostPid = [int]$children[0].ProcessId
    $state.status = 'usable'
    $state.reason = $null
}

function Write-GeaCheckpoint([ValidatePattern('^(prepared|verified|returned|ready|launched|minute[1-5]|msi-(before|returned|verified|removed)|installed|reopened)$')][string]$Name) {
    if (!$Checkpoints) { return }
    $directory = Join-Path $env:RUNNER_TEMP 'gea-checkpoints'
    $path = Join-Path $directory "$Name.json"
    if (Test-Path -LiteralPath $path) { return }
    $stages = $report.stages
    $security = switch ($Name) {
        'prepared' { 'initial-security-state' }
        'verified' { 'initial-security-state' }
        'returned' { 'install-360' }
        'launched' { if ($Group -eq 'D') { 'guard-before-overwrite' } else { 'guard-before-install-new' } }
        'installed' { 'guard-after-install' }
        'reopened' { 'guard-after-reopen' }
        'ready' { 'guard-ready' }
        default { $Name }
    }
    $record = [ordered]@{
        source=$env:GITHUB_SHA; run=$env:GITHUB_RUN_ID; attempt=$env:GITHUB_RUN_ATTEMPT; job=$env:GITHUB_JOB; case=$env:GEA_CASE_ID
        probePid=$PID; stage=$Name; scope=$report.scope; status=$report.status; started=$report.startedUtc; observed=[datetime]::UtcNow.ToString('o')
        image=$report.runner.imageVersion; boot=$report.runner.bootUtc; session=$report.runner.session; free=$report.runner.freeBytes
        guardExpected=$report.guard.expected; guardVersion=$report.guard.installedVersion; installedSignature=$report.guard.signature
        sha256=$stages['download-360'].sha256; signature=$stages['download-360'].signature; publisherVerified=$stages['download-360'].publisherVerified
        exitCode=$stages['install-360'].exitCode; active=$stages[$security].activeDefenseRunning; present=$stages[$security].componentsPresent
        candidates=@($stages['build-updates'].candidates | Where-Object sha256 | ForEach-Object sha256)
        baseline=$report.baseline; old=$stages.old.status; shortcut=$report.originalShortcut.sha256; fixture=$report.preservation.created
        previous=@{
            installer=$stages['download-old'].sha256; version=$stages['verify-old'].version; signature=$stages['verify-old'].signature
            pid=$stages.old.launch.pid; exited=$stages.old.exited; profile=$report.preservation.profile
            fixtureHash=$script:geaPreservationHash; history=$stages['history-create'].status
        }
        installerPid=$(if ($Group -eq 'D') { $stages.overwrite.installerPid } else { $stages['install-new'].installerPid })
        new=$stages.new.status; reopen=$stages.reopen.status; version=$stages['verify-new'].version
    }
    if ($Name -like 'msi-*') { $record.msiControl = $report.msiControl }
    ConvertTo-GeaPublicReceipt $record | Set-Content -LiteralPath "$path.tmp" -Encoding utf8
    Move-Item -LiteralPath "$path.tmp" -Destination $path
    if ($Name -eq 'launched') { return }
    $limit = [datetime]::UtcNow.AddSeconds(90)
    while (!(Test-Path -LiteralPath (Join-Path $directory "$Name.done"))) {
        if (Test-Path -LiteralPath (Join-Path $directory 'upload.failed')) { throw 'checkpoint-unconfirmed' }
        if ([datetime]::UtcNow -gt $limit) { throw 'checkpoint-upload-timeout' }
        Start-Sleep -Milliseconds 250
    }
}

function Get-GeaControlMsiSource {
    return @'
<Wix xmlns="http://schemas.microsoft.com/wix/2006/wi">
  <Product Id="3B76F18A-3895-4532-9E32-A4A599608DA0" Name="Text Install Control" Manufacturer="Isolated QA" Version="1.0.0" Language="1033">
    <Package InstallerVersion="500" InstallScope="perUser" InstallPrivileges="limited" Compressed="yes" />
    <Media Id="1" Cabinet="sample.cab" EmbedCab="yes" />
    <Condition Message="Missing test directory">Installed OR CONTROLROOT</Condition>
    <Directory Id="TARGETDIR" Name="SourceDir">
      <Directory Id="CONTROLROOT" Name="Control">
        <Component Id="Sample" Guid="01EED582-88FA-4389-83A0-5C37E2397232">
          <File Id="Text" Source="sample.txt" KeyPath="yes" />
        </Component>
      </Directory>
    </Directory>
    <Feature Id="Control" Title="Text" Level="1"><ComponentRef Id="Sample" /></Feature>
  </Product>
</Wix>
'@
}

function Invoke-GeaControlMsi {
    if (!$IsWindows -or !$GuardOnly -or $Qualification -or $Candidate -or !$Checkpoints -or
        $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_JOB -ne 'windows-guard-only' -or
        $env:GEA_CASE_ID -ne "guard-$Group" -or $report.stages.minute5.status -ne 'passed' -or
        $report.runner.session -ne (Get-Process -Id $PID).SessionId -or $identity.IsSystem -or !$identity.IsAuthenticated) { throw 'isolated-msi-control-required' }
    Set-GeaProbeStage 'msi-build'
    $source = Get-GeaControlMsiSource
    $product = ([xml]$source).Wix.Product
    $code = '{' + $product.Id + '}'
    $component = '{' + $product.Directory.Directory.Component.Guid + '}'
    Add-Type -Namespace Gea -Name TextSample -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("msi.dll",CharSet=System.Runtime.InteropServices.CharSet.Unicode,ExactSpelling=true)]
public static extern int MsiQueryProductStateW(string product);
[System.Runtime.InteropServices.DllImport("msi.dll",CharSet=System.Runtime.InteropServices.CharSet.Unicode,ExactSpelling=true)]
public static extern int MsiGetComponentPathExW(string product,string component,System.IntPtr user,int context,System.Text.StringBuilder path,ref uint length);
'@
    $root = Join-Path $env:RUNNER_TEMP "text-msi-$env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT"
    if ((Test-Path -LiteralPath $root) -or [Gea.TextSample]::MsiQueryProductStateW($code) -ne -1) { throw 'msi-control-occupied' }
    $null = New-Item -ItemType Directory -Path $root
    $target = Join-Path $root 'installed'
    $package = Join-Path $root 'sample.msi'
    if (!$env:WIX) { throw 'msi-control-toolset-unavailable' }
    $tools = Join-Path $env:WIX 'bin'
    $engine = Join-Path $env:SystemRoot 'System32\msiexec.exe'
    $state = $report.msiControl = @{status='incomplete'}
    Push-Location $root
    try {
        [IO.File]::WriteAllText((Join-Path $root 'control.wxs'),$source)
        [IO.File]::WriteAllText((Join-Path $root 'sample.txt'),'Windows Installer per-user text control')
        $state.definition = (Get-FileHash control.wxs).Hash
        $state.payload = (Get-FileHash sample.txt).Hash
        & "$tools\candle.exe" -nologo control.wxs
        if ($LASTEXITCODE) { throw 'msi-control-compile' }
        & "$tools\light.exe" -nologo -sval -out sample.msi control.wixobj
        if ($LASTEXITCODE) { throw 'msi-control-link' }
        $state.package = (Get-FileHash $package).Hash
    } finally { Pop-Location }
    $report.stages[$stage].status = 'passed'
    Assert-GeaProbeGuard 'msi-before'
    Write-GeaCheckpoint 'msi-before'
    Set-GeaProbeStage 'msi-install'
    if ((Test-Path -LiteralPath $target) -or (Get-FileHash -LiteralPath $package).Hash -ne $state.package) { throw 'msi-control-input-changed' }
    $installProcess = Start-Process -FilePath $engine -ArgumentList "/i `"$package`" /qn /norestart CONTROLROOT=`"$target`"" -PassThru
    $state.pid = $installProcess.Id
    if (!$installProcess.WaitForExit(180000)) { throw 'msi-control-install-timeout' }
    $state.installCode = $installProcess.ExitCode
    $report.stages[$stage].status = if ($state.installCode -eq 0) { 'passed' } else { 'failed' }
    $failure = $null
    $file = Join-Path $target 'sample.txt'
    try {
        Assert-GeaProbeGuard 'msi-returned'
        Write-GeaCheckpoint 'msi-returned'
        if ($state.installCode -ne 0) { throw 'msi-control-install-failed' }
        Set-GeaProbeStage 'msi-content'
        $path = [Text.StringBuilder]::new(512)
        [uint32]$length = $path.Capacity
        $state.perUser = [Gea.TextSample]::MsiGetComponentPathExW($code,$component,[IntPtr]::Zero,2,$path,[ref]$length) -eq 3 -and $path.ToString() -eq $file
        $state.content = (Get-FileHash -LiteralPath $file).Hash -eq $state.payload -and @(Get-ChildItem -LiteralPath $target -Force).Count -eq 1
        if (!$state.content -or !$state.perUser) { throw 'msi-control-content-failed' }
        $report.stages[$stage].status = 'passed'
        Assert-GeaProbeGuard 'msi-verified'
        Write-GeaCheckpoint 'msi-verified'
    } catch { $failure = $_ }
    if ($state.installCode -eq 0) {
        try {
            if (!$failure) { Set-GeaProbeStage 'msi-uninstall' }
            $remove = Start-Process -FilePath $engine -ArgumentList "/x $code /qn /norestart" -PassThru
            if (!$remove.WaitForExit(180000)) { throw 'msi-control-uninstall-timeout' }
            $state.removeCode = $remove.ExitCode
            $state.removed = $state.removeCode -eq 0 -and !(Test-Path -LiteralPath $file) -and [Gea.TextSample]::MsiQueryProductStateW($code) -eq -1
            if (!$state.removed) { throw 'msi-control-uninstall-failed' }
        } catch { $state.removed = $false; if (!$failure) { throw } }
    }
    if ($failure) { throw $failure }
    $report.stages[$stage].status = 'passed'
    Assert-GeaProbeGuard 'msi-removed'
    $state.status = 'passed'
    Write-GeaCheckpoint 'msi-removed'
}

function Test-GeaGuardService([string]$Name, [string]$Path) {
    $baseName = $Name -replace '_[0-9a-f]{4,16}$',''
    return $baseName -match '360|ZhuDongFangYu' -or $Path -match '\\360safe\\'
}
