$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '360-matrix.ps1')
foreach ($service in 'BluetoothUserService_b3603','cbdhsvc_360ab','CaptureService_ab360','Svc_12360ab') {
    if (Test-GeaGuardService $service 'C:\Windows\System32\svchost.exe') { throw 'windows-service-suffix-is-not-guard' }
}
foreach ($service in '360Safe','360rp','ZhuDongFangYu','QH360Cloud_12345') {
    if (!(Test-GeaGuardService $service '')) { throw 'missing-guard-service' }
}
if (!(Test-GeaGuardService 'Other_b3603' '"C:\Program Files\360\360safe\service.exe"')) { throw 'missing-guard-service-path' }
$sample = @{status='partial'; stages=@{native=@{acceptance=@{downloadUrl='http://127.0.0.1:1234/private';pid=742};hops=@(@{candidateFeedUrl='https://example.invalid?secret';draft=$true})}}}
$output = ConvertTo-GeaPublicReceipt $sample
$restored = $output | ConvertFrom-Json
if ($output -match 'http|private|secret|downloadUrl|candidateFeedUrl' -or $restored.stages.native.acceptance.pid -ne 742 -or !$restored.stages.native.hops[0].draft) { throw 'unsafe-or-incomplete-receipt' }
$versions = '20261125.1','20261125.4','20261130.2','20261207.3','20261211.2','20261214.1' | ForEach-Object { "0.2.0-rc.2.$_" }
$cases = @(Get-GeaSignedCases $versions)
if (($cases.id -join ',') -ne 'E-I,B,G,D-20261211.2,A,C,D-20261125.1,D-20261125.4,D-20261130.2,D-20261207.3,F,H') { throw 'signed-case-missing' }
if (($cases | Where-Object id -eq 'E-I').baseline -ne $versions[-1]) { throw 'wrong-live-baseline' }
foreach ($invalid in @(@($versions[1..5]),@($versions+$versions[0]),@($versions[0..4]))) {
    try { Get-GeaSignedCases $invalid }
    catch { if ($_.Exception.Message -eq 'invalid-signed-baselines') { continue }; throw }
    throw 'invalid-baselines-accepted'
}
$env:RUNNER_TEMP = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid())
$env:GITHUB_ACTIONS = 'false'
try {
    & (Join-Path $PSScriptRoot '360-probe.ps1') -Candidate -Qualification -Preflight -Group 'B'
    $early = Get-Content (Join-Path $env:RUNNER_TEMP 'gea-360-input/result.json') -Raw | ConvertFrom-Json
    if ($early.scope -ne 'input-only' -or $early.status -ne 'failed' -or (Test-Path (Join-Path $env:RUNNER_TEMP 'gea-360-evidence/result.json'))) { throw 'preflight-not-isolated' }
    foreach ($case in $cases) {
        & (Join-Path $PSScriptRoot '360-probe.ps1') -Candidate -Qualification -Group $case.group -Baseline $case.baseline
        $receipt = Get-Content (Join-Path $env:RUNNER_TEMP 'gea-360-evidence/result.json') -Raw | ConvertFrom-Json
        $timing = @{A='none';B='before-install';C='before-first-launch';D='after-old';E='after-old';F='before-install';G='after-old';H='after-path-migration'}
        if ($receipt.mode -ne 'qualification' -or $receipt.guard.plannedInstall -ne $timing[$case.group]) { throw 'wrong-signed-guard-order' }
        if ($receipt.failure.stage -ne 'runner' -or $receipt.status -ne 'failed' -or $receipt.baseline -ne $case.baseline -or $receipt.group -ne $case.group) { throw 'wrong-signed-case' }
        if ($receipt.guard.expected -ne ($case.group -ne 'A') -or ($receipt.stages.old.status -eq 'blocked') -ne ($case.group -in 'D','E','G')) { throw 'wrong-security-or-upgrade-expectation' }
    }
} finally {
    Remove-Item -LiteralPath $env:RUNNER_TEMP -Recurse -Force -ErrorAction SilentlyContinue
}
$bridge = @{version='0.2.0-rc.2.20261125.1';signer='bridge'}
$signature = @{Status='NotTrusted';SignerCertificate=@{Thumbprint='CF9D9B12FE43DA6DF5411A00AAE2C0DD0ED280E2'};TimeStamperCertificate=$true}
foreach ($errorCase in 'installed','modern','thumbprint','tampered') {
    $row = $bridge.Clone()
    $sample = $signature.Clone()
    if ($errorCase -eq 'modern') { $row.version='0.2.0-rc.2.20261214.1' }
    if ($errorCase -eq 'thumbprint') { $sample.SignerCertificate=@{Thumbprint='wrong'} }
    if ($errorCase -eq 'tampered') { $sample.Status='HashMismatch' }
    try { Assert-GeaPredecessorSignature $row $sample }
    catch { if ($_.Exception.Message -eq 'invalid-predecessor-signature') { continue }; throw }
    throw 'unexpected-legacy-signer-accepted'
}
$env:GITHUB_SHA = 'a' * 40
$env:GITHUB_RUN_ID = '55'
$env:GEA_WINDOWS_STORE_CERT_SHA1 = 'e' * 40
$item = @{run='55';source=$env:GITHUB_SHA;signed=$true;timestampedSigner=$env:GEA_WINDOWS_STORE_CERT_SHA1;recoverySha256=('b' * 64);version='0.2.0-rc.2.20261215.921';artifact='Synear-GEA-0.2.0-rc.2.20261215.921-win-x64-signed.exe'}
Assert-GeaSignedInput $item
foreach ($key in 'run','source','signed','timestampedSigner','recoverySha256','artifact') {
    $invalid = $item.Clone()
    $invalid[$key] = 'wrong'
    try { Assert-GeaSignedInput $invalid }
    catch { if ($_.Exception.Message -eq 'signed-input-mismatch') { continue }; throw }
    throw 'candidate-identity-not-verified'
}
& {
    $row = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'windows-predecessors.json') -Raw | ConvertFrom-Json)[0]
    $downloads = $PSScriptRoot
    $stage = 'download-old'
    $report = @{stages=@{'download-old'=@{}}}
    function Set-GeaProbeStage {}
    function Invoke-WebRequest {}
    function Get-FileHash { @{Hash=$row.sha256} }
    $check = @{prepared=$false; after='NotTrusted'}
    function Get-AuthenticodeSignature {
        $result = $signature.Clone()
        if ($check.prepared) { $result.Status = $check.after }
        $result
    }
    function Install-GeaProbePackage { throw 'install-started' }
    try { Install-GeaPredecessor $row; throw 'bridge-requires-isolation' }
    catch { if ($_.Exception.Message -ne 'isolated-bridge-required') { throw } }
    function Initialize-GeaBridgeTrust { $check.prepared = $true }
    try { Install-GeaPredecessor $row; throw 'bridge-requires-valid-status' }
    catch { if ($_.Exception.Message -ne 'invalid-predecessor-signature' -or !$check.prepared) { throw } }
    $check.prepared = $false
    $signature = $signature.Clone()
    $signature.Status = 'UnknownError'
    $signature.TimeStamperCertificate = $null
    $check.after = 'UnknownError'
    try { Install-GeaPredecessor $row; throw 'unknown-bridge-accepted' }
    catch { if ($_.Exception.Message -ne 'invalid-predecessor-signature' -or !$check.prepared) { throw } }
    $check.prepared = $false
    $check.after = 'Valid'
    try { Install-GeaPredecessor $row; throw 'untimestamped-bridge-accepted' }
    catch { if ($_.Exception.Message -ne 'invalid-predecessor-signature' -or !$check.prepared) { throw } }
    $check.prepared = $false
    $signature.TimeStamperCertificate = $true
    try { Install-GeaPredecessor $row; throw 'missing-install' }
    catch { if ($_.Exception.Message -ne 'install-started' -or $report.stages[$stage].signatureAfterTrust -ne 'Valid') { throw } }
}
& {
    $root = [IO.Directory]::CreateTempSubdirectory('gea-profile-').FullName
    $priorApp = $env:APPDATA
    $priorUser = $env:USERPROFILE
    try {
        $env:APPDATA = Join-Path $root 'Roaming'
        $env:USERPROFILE = $root
        $old = Join-Path $root '.dsh/profiles/desktop'
        $current = Join-Path $env:APPDATA 'Synear GEA/DSH/profiles/desktop'
        $report = @{stages=@{}}
        $migrate = $true
        function Save-GeaReport {}
        $versions = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'windows-predecessors.json') -Raw | ConvertFrom-Json).version
        foreach ($version in $versions[0..6]) {
            if ((Get-GeaProfileKind $version) -ne 'legacy') { throw 'legacy-profile-mismatch' }
        }
        foreach ($version in $versions[7..10]) {
            if ((Get-GeaProfileKind $version) -ne 'company') { throw 'company-profile-mismatch' }
        }
        New-GeaPreservationFixture $versions[6]
        if ($report.preservation.created -or (Test-Path $old) -or (Test-Path $current)) { throw 'fabricated-profile' }
        $null = New-Item -Type Directory -Path "$old/gea/bootstrap" -Force
        Set-Content "$old/cordis.patch.yml" '[]'
        Set-Content "$old/package.json" '{}'
        Set-Content "$old/gea/bootstrap/receipt.json" '{"status":"installed"}'
        New-GeaPreservationFixture $versions[6]
        if (!$report.preservation.created -or (Test-Path $current)) { throw 'legacy-draft-not-created-in-original-profile' }
        Assert-GeaPreservationFixture 'after-overwrite'
        try { Assert-GeaPreservationFixture 'after-reopen'; throw 'missing-migrated-draft-accepted' }
        catch { if ($_.Exception.Message -ne 'synthetic-file-preservation-failed') { throw } }
        $null = New-Item -Type Directory -Path (Split-Path $current) -Force
        Copy-Item $old $current -Recurse
        Assert-GeaPreservationFixture 'after-reopen'
        if (!$report.preservation.checks['after-reopen'].migratedCopy) { throw 'migration-not-verified' }
        [IO.File]::WriteAllText($script:geaPreservationPath,'changed')
        try { Assert-GeaPreservationFixture 'after-reopen'; throw 'damaged-original-draft-accepted' }
        catch { if ($_.Exception.Message -ne 'synthetic-file-preservation-failed') { throw } }
        try { New-GeaPreservationFixture $versions[0]; throw 'existing-destination-accepted' }
        catch { if ($_.Exception.Message -ne 'migration-destination-exists') { throw } }
        New-GeaPreservationFixture $versions[7]
        Assert-GeaPreservationFixture 'after-reopen'
        if ($report.preservation.profile -ne 'company') { throw 'company-home-required' }
    } finally {
        $env:APPDATA = $priorApp
        $env:USERPROFILE = $priorUser
        Remove-Item -LiteralPath $root -Recurse -Force
    }
}
& {
    . (Join-Path $PSScriptRoot '360-ui.ps1')
    . (Join-Path $PSScriptRoot '360-update.ps1')
    $install = [IO.Directory]::CreateTempSubdirectory('previous-').FullName
    try {
        $exe = Join-Path $install 'GEA Desktop.exe'
        $null = New-Item -ItemType Directory -Path "$install/resources"
        Set-Content $exe old
        Set-Content "$install/resources/app.asar" previous
        $Baseline = $bridge.version
        $id = '6a6743eb-e8a2-51c1-bd58-37428caebe5c'
        $original = @{target=$exe;path='desktop.lnk';sha256='e'*64;arguments=''}
        $report = @{
            status='failed';failure=@{stage='overwrite';reason='installer-nonzero-exit'}
            originalShortcut=$original
            stages=@{
                overwrite=@{status='failed';exitCode=1603;retained=@{exe=$true;asar=$true;shortcut=$true;fixture=$true}}
                'verify-old'=@{status='passed';version=$Baseline;exeSha256=(Get-FileHash $exe).Hash;appAsarSha256=(Get-FileHash "$install/resources/app.asar").Hash}
                'legacy-registration'=@{status='passed';displayVersion=$Baseline;id=$id;uninstaller='Uninstall GEA Desktop.exe'}
                'build-updates'=@{candidates=@(@{upgradeCode='7E98AC80-167F-59F5-BF5A-36E69C34FFED'})}
            }
        }
        $report.stages.overwrite.previousDigest = Get-GeaPreviousDigest
        function Get-GeaRegistration {
            @{PSChildName=$id;DisplayVersion=$(if ($case -ne 'registration') {$Baseline});UninstallString=('"'+$install+'\Uninstall GEA Desktop.exe" /currentuser')}
        }
        function Get-GeaMsiProducts { if ($case -eq 'msi') { 5 } }
        function Get-ItemPropertyValue { $install }
        function Get-ItemProperty { if ($case -eq 'required') { @{RestoreRequired='previous'} } else { @{Active='previous'} } }
        function Test-Path { param($LiteralPath) $case -eq 'pending' -or ($case -in 'active','required' -and $LiteralPath -like '*InstallerRollback') }
        function Get-GeaProbeInstalledVersion { $Baseline }
        function Get-GeaProbeShortcut { 'desktop.lnk' }
        function Get-GeaProbeShortcutRecord {
            $link = $original.Clone()
            if ($case -eq 'shortcut') { $link.sha256='changed' }
            $link
        }
        function Get-AuthenticodeSignature {
            @{Status=$(if ($case -eq 'signature') {'UnknownError'} else {'Valid'});SignerCertificate=$signature.SignerCertificate;TimeStamperCertificate=$true}
        }
        function Get-GeaProbeGuardState { @{activeDefenseRunning=$case -ne 'guard'} }
        function Get-Gea360UiProcesses { @{Id=555;MainWindowHandle=$(if ($case -eq 'hidden') {0} else {1})} }
        function Get-CimInstance {
            if ($case -ne 'host') { @{ProcessId=777;ParentProcessId=$(if ($case -eq 'unrelated') {888} else {555});CommandLine='dsh-desktop-host/lib/index.js'} }
        }
        function Invoke-Gea360UiAction($Action, $Value) {
            switch ($Action) {
                snapshot { @{running=$ui.started;pid=555;state=$(if (!$ui.started) {'absent'} elseif ($case -eq 'window') {'recovery'} else {'workspace'})} }
                wait {}
                shortcut { if ($Value -ne 'desktop.lnk') { throw 'not-original-link' };$ui.started=$true }
                menu { @{passed=$true} }
                default { throw 'unexpected-action' }
            }
        }
        function Save-GeaReport { if ($report.status -ne 'failed' -or $report.failure.stage -notin 'native','overwrite') { throw 'lost-first-failure' } }
        foreach ($case in 'ok','registration','pending','active','required','signature','shortcut','msi','guard','window','hidden','host','unrelated','asar','missing') {
            $ui = @{started=$false}
            if ($case -eq 'asar') { Set-Content "$install/resources/app.asar" changed }
            if ($case -eq 'missing') { $report.stages.overwrite.retained.exe=$false }
            Test-GeaPreviousDesktop
            $result = $report.stages.overwrite.previousDesktop
            $expected = if ($case -eq 'ok') {'usable'} elseif ($case -eq 'missing') {'unverified'} else {'files-only'}
            if ($result.status -ne $expected -or $ui.started -ne ($case -in 'ok','window','hidden','host','unrelated')) { throw "unexpected-old-launch-$case-$($result.reason)" }
            if ($report.status -ne 'failed' -or $report.failure.reason -ne 'installer-nonzero-exit' -or $report.stages.overwrite.exitCode -ne 1603) { throw 'first-failure-replaced' }
        }
        Set-Content "$install/resources/app.asar" previous
        $report.failure = @{stage='native';reason='native-update-failed'}
        $report.stages['build-updates'].candidates[0].version='0.2.0-rc.2.20261215.929'
        $feed = Join-Path $install 'resources/app-update.yml'
        $report.group = 'E'
        $Qualification = $signedUpdate = $true
        $originalFeed = "url: https://example.invalid/previous/`r`n"
        $injectedFeed = "url: http://127.0.0.1:49153/legacy/`r`n"
        foreach ($case in 'unavailable','empty-codes','no-recovery','ok','unchanged','unbound','pending','repair','earlier','failed-restore','changed','foreign-feed','foreign-tree','wrong-original','no-evidence','wrong-group','active','guard','hardlink') {
            [IO.File]::WriteAllText($feed, $originalFeed)
            $before = Get-GeaPreviousDigest
            $script:geaNativeFeed = @{bytes=[IO.File]::ReadAllBytes($feed);attributes=[IO.File]::GetAttributes($feed)}
            $originalHash = (Get-FileHash $feed).Hash
            [IO.File]::WriteAllText($feed, $injectedFeed)
            $script:geaNativeFeed.staged = (Get-FileHash $feed).Hash
            $script:geaNativeFeed.previous = $originalHash
            if ($case -eq 'unchanged') { [IO.File]::WriteAllText($feed, $originalFeed) }
            if ($case -eq 'hardlink') { $null = New-Item -ItemType HardLink -Path "$install-owner" -Target $feed }
            if ($case -eq 'wrong-original') { $script:geaNativeFeed.previous = 'a'*64 }
            if ($case -eq 'no-evidence') { $script:geaNativeFeed = $null }
            if ($case -eq 'foreign-feed') { [IO.File]::AppendAllText($feed, 'other') }
            if ($case -eq 'foreign-tree') { [IO.File]::WriteAllText("$install/unrelated.txt", 'other') }
            $report.group = if ($case -eq 'wrong-group') { 'D' } else { 'E' }
            $atFailure = [IO.File]::ReadAllText($feed)
            $ui = @{started=$false}
            $first = @{version='0.2.0-rc.2.20261215.929';status='observed';returnCodes=@('1603');recovery=@('legacy-restore-verified')}
            $native = @{status='failed';installations=@{first=$first};previousDigest=$before;retained=@{exe=$true;asar=$true;shortcut=$true;fixture=$true}}
            $report.stages.native=$native
            if ($case -eq 'unavailable') {
                $native.installations.first = @{version='0.2.0-rc.2.20261215.929';status='unknown';reason='diagnostics-unavailable'}
            }
            if ($case -eq 'empty-codes') { $first.returnCodes = @() }
            if ($case -eq 'no-recovery') { $first.Remove('recovery') }
            if ($case -eq 'unbound') { $first.version='other' }
            if ($case -eq 'repair') { $native.installations.repair=@{status='unknown'} }
            if ($case -eq 'earlier') { $first.returnCodes=@('1603','0') }
            if ($case -eq 'failed-restore') { $first.recovery=@('legacy-restore-failed') }
            if ($case -eq 'changed') { $native.previousDigest='changed' }
            Test-GeaPreviousDesktop
            if ($case -eq 'hardlink') { [IO.File]::Delete("$install-owner") }
            if ($case -in 'unavailable','empty-codes','no-recovery' -and $native.previousDesktop.reason -ne 'diagnostics-incomplete') { throw 'missing-diagnostics-not-identified' }
            $usable = $case -in 'ok','unchanged'
            if (($native.previousDesktop.status -eq 'usable') -ne $usable -or $ui.started -ne $usable) { throw "wrong-native-validation-$case" }
            if ($case -eq 'ok') {
                if (!$native.previousDesktop.testFeedRestored -or (Get-GeaPreviousDigest) -ne $before) { throw 'wrong-restored-tree' }
            } elseif ([IO.File]::ReadAllText($feed) -cne $atFailure) { throw "unexpected-test-feed-change-$case" }
            if ($case -eq 'foreign-tree') { [IO.File]::Delete("$install/unrelated.txt") }
            if ((ConvertTo-GeaPublicReceipt $report) -match 'example.invalid|127.0.0.1|49153') { throw 'test-feed-leaked' }
            if ($report.status -ne 'failed' -or $report.failure.reason -ne 'native-update-failed') { throw 'native-failure-overwritten' }
        }
    } finally { [IO.Directory]::Delete($install,$true) }
}
& {
    $Checkpoints = $true
    $env:GEA_CASE_ID = 'D-20261211.2'
    $env:RUNNER_TEMP = [IO.Directory]::CreateTempSubdirectory('checkpoint-test-').FullName
    try {
        $root = New-Item -Type Directory (Join-Path $env:RUNNER_TEMP 'gea-checkpoints')
        $report = @{
            group='D'; status='incomplete'; scope='execution'; runner=@{imageVersion='20261207.335.1';user='private'}
            guard=@{expected=$true;installedVersion='14.0';signature='Valid'}
            preservation=@{created=$true;profile='legacy';path='private'}
            originalShortcut=@{sha256=('a' * 64);path='private'}
            stages=@{
                'download-360'=@{sha256=('b' * 64);signature='Valid';url='https://private.invalid'}
                'install-360'=@{exitCode=1;command='private'}
                'guard-ready'=@{activeDefenseRunning=$true}
                'verify-old'=@{version='0.2.0-rc.2.20261211.2';signature='Valid'}
                'history-create'=@{status='passed'}
                'build-updates'=@{candidates=@(@{sha256=('c' * 64);input='private'})}
                old=@{status='passed';launch=@{pid=1234}}
            }
        }
        $null = New-Item -Type File (Join-Path $root 'ready.done')
        Write-GeaCheckpoint ready
        $json = Get-Content (Join-Path $root 'ready.json') -Raw
        $checkpoint = $json | ConvertFrom-Json
        if ($checkpoint.probePid -ne $PID -or $checkpoint.previous.signature -ne 'Valid' -or $checkpoint.previous.history -ne 'passed' -or !$checkpoint.fixture) { throw 'old-data-checkpoint-missing' }
        if ($json -match 'private|https?://|command' -or $checkpoint.stage -ne 'ready' -or !$checkpoint.active -or
            $checkpoint.exitCode -ne 1 -or $checkpoint.shortcut -ne ('a' * 64) -or $checkpoint.candidates[0] -ne ('c' * 64) -or
            $checkpoint.source -ne $env:GITHUB_SHA -or $checkpoint.status -ne 'incomplete') { throw 'unsafe-or-missing-observation' }
        $null = New-Item -Type File (Join-Path $root 'upload.failed')
        try { Write-GeaCheckpoint installed; throw 'unconfirmed-step-passed' }
        catch { if ($_.Exception.Message -ne 'checkpoint-unconfirmed') { throw } }
        $report.status = 'passed'
        Write-GeaCheckpoint ready
        if ((Get-Content (Join-Path $root 'ready.json') -Raw) -ne $json) { throw 'overwrote-immutable-checkpoint' }
    } finally { Remove-Item $env:RUNNER_TEMP -Recurse -Force }
}
& {
    $env:RUNNER_TEMP = [IO.Directory]::CreateTempSubdirectory('guard-test-').FullName
    try {
        foreach ($group in 'A','B') {
            & (Join-Path $PSScriptRoot '360-probe.ps1') -GuardOnly -Group $group
            $result = Get-Content (Join-Path $env:RUNNER_TEMP 'gea-360-evidence/result.json') -Raw | ConvertFrom-Json
            if ($result.scope -ne 'guard-only' -or $result.failure.reason -ne 'github-hosted-windows-required' -or
                $result.guard.expected -ne ($group -eq 'B') -or $result.stages.new.status -ne 'not-applicable' -or
                $result.stages.reopen.status -ne 'not-applicable') { throw 'guard-observation-claims-acceptance' }
        }
    } finally { Remove-Item $env:RUNNER_TEMP -Recurse -Force }
}
& {
    $sample = Get-GeaControlMsiSource
    $product = ([xml]$sample).Wix.Product
    if ($product.Package.InstallScope -ne 'perUser' -or $product.Package.InstallPrivileges -ne 'limited' -or
        @($product.SelectNodes('.//*[local-name()="File"]')).Count -ne 1 -or
        $product.Directory.Directory.Component.File.Source -ne 'sample.txt' -or
        $sample -match 'CustomAction|Registry|ServiceInstall|Shortcut|Environment|https://|Binary|RunOnce') { throw 'unsafe-msi-sample' }
    try { Invoke-GeaControlMsi; throw 'unguarded-client-install' }
    catch { if ($_.Exception.Message -ne 'isolated-msi-control-required') { throw } }
}
& {
    $env:RUNNER_TEMP = [IO.Directory]::CreateTempSubdirectory('msi-checkpoint-').FullName
    $Checkpoints = $true
    try {
        $root = New-Item -Type Directory (Join-Path $env:RUNNER_TEMP 'gea-checkpoints')
        $report = @{scope='guard-only';stages=@{};msiControl=@{status='incomplete';installCode=0;pid=79}}
        foreach ($name in 'msi-before','msi-returned','msi-verified','msi-removed') {
            $null = New-Item -Type File (Join-Path $root "$name.done")
            $report.stages[$name] = @{activeDefenseRunning=$true}
            Write-GeaCheckpoint $name
            $record = Get-Content -Raw (Join-Path $root "$name.json") | ConvertFrom-Json
            if (!$record.active -or $record.msiControl.pid -ne 79) { throw 'msi-probe-state-missing' }
        }
    } finally { Remove-Item $env:RUNNER_TEMP -Recurse -Force }
}
