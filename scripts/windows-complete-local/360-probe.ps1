param(
    [Parameter(Mandatory)][ValidateSet('A', 'B', 'C', 'D', 'E', 'F', 'OldDll', 'Seed', 'GuardedSeed', 'G', 'H')][string]$Group,
    [switch]$Qualification,
    [switch]$Preflight,
    [switch]$GuardOnly,
    [switch]$Checkpoints,
    [string]$Baseline,
    [switch]$Candidate
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '360-matrix.ps1')
$evidence = Join-Path $env:RUNNER_TEMP $(if ($Preflight) { 'gea-360-input' } else { 'gea-360-evidence' })
$downloads = Join-Path $env:RUNNER_TEMP 'gea-360-downloads'
$install = 'D:\GEA'
$exe = 'D:\GEA\GEA Desktop.exe'
$plan = Get-GeaProbePlan $Group -Qualification:$Qualification
if ($GuardOnly) {
    $plan.mode = 'guard-only'
    $plan.scenario = 'environment'
    $plan.launch = $false
    $plan.guard = if ($Group -eq 'B') { 'before-observation' } else { 'none' }
}
$guardRequired = $plan.guard -ne 'none'
$sourceCheck = $plan.scenario -eq 'seed'
$launchUi = $plan.launch
$firstLaunchAfterGuard = $plan.guard -eq 'before-first-launch'
$guardAfterOld = $plan.guard -eq 'after-old'
$upgrade = $plan.upgrade
$migrate = $Candidate -and $env:GEA_MSI_MIGRATE -eq 'true'
$updateChain = $migrate -and $env:GEA_MSI_UPDATE -eq 'true'
$signedUpdate = $updateChain -and $env:GEA_WINDOWS_SIGNED -eq '1'
$stage = 'runner'
$report = [ordered]@{
    schemaVersion = 1
    group = $Group
    mode = $plan.mode
    scope = if ($GuardOnly) { 'guard-only' } elseif ($Preflight) { 'input-only' } else { 'execution' }
    scenario = $plan.scenario
    baseline = $Baseline
    status = 'incomplete'
    startedUtc = [DateTime]::UtcNow.ToString('o')
    runner = [ordered]@{}
    guard = [ordered]@{
        expected = $guardRequired
        plannedInstall = $plan.guard
        defaultProtection = 'unknown'
        exceptions = 'unknown'
        updateState = 'unknown'
        restartRequired = 'unknown'
        geaExceptionsAdded = 0
    }
    stages = [ordered]@{
        runner = @{ status = 'started' }
        old = @{ status = $(if ($upgrade) { 'not-run' } else { 'not-applicable' }) }
        new = @{ status = $(if ($launchUi) { 'not-run' } else { 'not-applicable' }) }
        reopen = @{ status = $(if ($launchUi) { 'not-run' } else { 'not-applicable' }) }
    }
}

function Save-GeaReport {
    New-Item -ItemType Directory -Path $evidence -Force | Out-Null
    $temporary = Join-Path $evidence 'result.tmp.json'
    ConvertTo-GeaPublicReceipt $report | Set-Content -LiteralPath $temporary -Encoding utf8
    Move-Item -LiteralPath $temporary -Destination (Join-Path $evidence 'result.json') -Force
}

function Set-GeaProbeStage([string]$Name) {
    Write-Host "GEA stage $Name"
    $script:stage = $Name
    $report.stages[$Name] = [ordered]@{ status = 'started'; startedUtc = [DateTime]::UtcNow.ToString('o') }
    Save-GeaReport
}

function Receive-GeaProbeInstaller([string]$Url, [string]$Name, [string]$Hash, [string]$Publisher) {
    if (!$Url -or $Url -notmatch '^https://' -or $Hash -notmatch '^[a-fA-F0-9]{64}$') { throw 'installer-input-invalid' }
    Set-GeaProbeStage "download-$Name"
    $file = Join-Path $downloads "$Name.exe"
    Invoke-WebRequest -Uri $Url -OutFile $file -TimeoutSec 240 -MaximumRetryCount 1 -RetryIntervalSec 3
    $actualHash = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
    $signature = Get-AuthenticodeSignature -LiteralPath $file
    $subject = if ($signature.SignerCertificate) { $signature.SignerCertificate.Subject } else { '' }
    $report.stages[$stage].sha256 = $actualHash
    $report.stages[$stage].signature = [string]$signature.Status
    $report.stages[$stage].publisherVerified = [bool]($subject -match $Publisher)
    if ($actualHash -ne $Hash.ToLowerInvariant() -or $signature.Status -ne 'Valid' -or $subject -notmatch $Publisher) { throw 'installer-verification-failed' }
    $report.stages[$stage].status = 'passed'
    Save-GeaReport
    return $file
}

function Get-GeaPreviousFiles {
    $old = $report.stages['verify-old']
    return Get-GeaRetainedFiles @{
        exe=@{file=$exe;hash=$old.exeSha256}
        asar=@{file=(Join-Path $install 'resources/app.asar');hash=$old.appAsarSha256}
        shortcut=@{file=$shortcut;hash=$report.originalShortcut.sha256}
        fixture=@{file=$script:geaPreservationPath;hash=$script:geaPreservationHash}
    }
}

function Install-GeaProbePackage([string]$File, [string]$Name, [string]$Arguments, [int]$TimeoutMs, [int[]]$AllowedExitCodes = @(0)) {
    Set-GeaProbeStage $Name
    if ($Qualification -and $Group -eq 'D' -and $Name -eq 'overwrite') {
        try { $report.stages[$Name].previousDigest = Get-GeaPreviousDigest }
        catch { $report.stages[$Name].previousDigest = $null }
    }
    $isGeaInstaller = $Name -ne 'install-360'
    $watch = $noticeJob = $null
    $observe = $isGeaInstaller -and $env:GEA_INSTALL_WATCH -eq 'true'
    if ($observe) {
        $sample = @{ status = 'stage-not-observed'; notices = @() }
        $report.stages[$Name].files = $sample
        if ($guardRequired -and !($guardAfterOld -and $Name -eq 'install-old')) {
            try { $noticeJob = Start-GeaNoticeObservation } catch { $sample.noticeStatus = 'unavailable' }
        }
    }
    $beforePids = if ($isGeaInstaller) { @(Get-Process -Name 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe } | ForEach-Object Id) } else { @() }
    try {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        try { $process = Start-Process -FilePath $File -ArgumentList $Arguments -PassThru -ErrorAction Stop }
        catch {
            $report.stages[$Name].elapsedMs = $timer.ElapsedMilliseconds
            $report.stages[$Name].launchFailure = Get-GeaLaunchFailure $_.Exception $File
            throw 'installer-launch-failed'
        }
        $report.stages[$Name].installerPid = $process.Id
        if ($Checkpoints -and $Group -in 'A','B','D' -and $Name -in 'install-new','overwrite') { Write-GeaCheckpoint launched }
        if ($observe) {
            try {
                while (!$watch -and $timer.ElapsedMilliseconds -lt 60000 -and !$process.WaitForExit(100)) {
                    $watch = Start-GeaInstallWatch $install $sample
                }
            } catch { $sample.status = 'unavailable' }
        }
        if (!$process.WaitForExit([Math]::Max(0, [int]($TimeoutMs - $timer.ElapsedMilliseconds)))) {
            $report.stages[$Name].status = 'timeout'
            throw 'installer-timeout'
        }
        if ($isGeaInstaller) {
            $afterPids = @(Get-Process -Name 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe } | ForEach-Object Id)
            $report.stages[$Name].installerAutoLaunch = @{ status = 'observed-at-installer-exit'; newPids = @($afterPids | Where-Object { $_ -notin $beforePids }); observedCount = @($afterPids | Where-Object { $_ -notin $beforePids }).Count }
        }
        $report.stages[$Name].exitCode = $process.ExitCode
        $report.stages[$Name].elapsedMs = $timer.ElapsedMilliseconds
        if ($process.ExitCode -notin $AllowedExitCodes) { throw 'installer-nonzero-exit' }
        $report.stages[$Name].status = 'passed'
        Save-GeaReport
    } finally {
        if ($Name -eq 'overwrite' -and $report.stages[$Name].status -ne 'passed') {
            $report.stages[$Name].retained = Get-GeaPreviousFiles
        }
        if ($watch) {
            try { Stop-GeaInstallWatch $watch $sample } catch { $sample.status = 'partial' }
        }
        if ($noticeJob) {
            $sample.noticeStatus = [string]$noticeJob.State
            $sample.notices = @(Receive-Job $noticeJob -ErrorAction SilentlyContinue | Select-Object timeUtc,pid,labels)
            Remove-Job $noticeJob -Force -ErrorAction SilentlyContinue
        }
        if ($isGeaInstaller) {
            try { $report.stages[$Name].installerEvidence = Get-GeaInstallerEvidence $report.stages[$Name].startedUtc }
            catch { $report.stages[$Name].installerEvidence = @{ status = 'unknown'; reason = 'installer-evidence-unavailable' } }
        }
        Save-GeaReport
    }
}

function Get-GeaProbeGuardState {
    $roots = @(@($env:ProgramFiles, [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')) |
        Where-Object { $_ } | ForEach-Object { Join-Path $_ '360\360safe' } |
        Where-Object { Test-Path -LiteralPath $_ })
    $processes = @(Get-Process -Name 'ZhuDongFangYu', '360Tray', '360Safe' -ErrorAction SilentlyContinue)
    $services = @(Get-CimInstance Win32_Service | Where-Object { $_.Name -match '360|ZhuDongFangYu' -or $_.PathName -match '\\360safe\\' })
    $drivers = @(Get-CimInstance Win32_SystemDriver | Where-Object { $_.Name -match '^360|^QH' -or $_.PathName -match '\\360safe\\' })
    return @{
        componentsPresent = [bool]($roots.Count -or $processes.Count -or $services.Count -or $drivers.Count)
        activeDefenseRunning = [bool](@($processes | Where-Object ProcessName -eq 'ZhuDongFangYu').Count -or @($services | Where-Object { $_.Name -match 'ZhuDongFangYu' -and $_.State -eq 'Running' }).Count)
        processes = @($processes | Select-Object ProcessName, Id, SessionId)
        services = @($services | Select-Object Name, State, StartMode)
        drivers = @($drivers | Select-Object Name, State, StartMode)
        roots = $roots
    }
}

function Assert-GeaProbeGuard([string]$Name, [bool]$Expected = $guardRequired) {
    Set-GeaProbeStage $Name
    $state = Get-GeaProbeGuardState
    $report.stages[$Name] = @{
        status = 'started'
        activeDefenseRunning = $state.activeDefenseRunning
        componentsPresent = $state.componentsPresent
        processes = $state.processes
        services = $state.services
        drivers = $state.drivers
    }
    if ($Expected -and !$state.activeDefenseRunning) { throw 'guard-active-defense-unavailable' }
    if (!$Expected -and $state.componentsPresent) { throw 'unexpected-guard-components' }
    $report.stages[$Name].status = 'passed'
    Save-GeaReport
}

function Install-GeaProbeGuard {
    if ($GuardOnly -or $Qualification) {
        $env:GEA_GUARD_URL = 'https://dl.360safe.com/pclianmeng/s/1__3112986__3f7372633d6c6d266c733d6e30663439316433316134__68616f2e3336302e636f6d__0cd1.exe'
        $env:GEA_GUARD_SHA256 = 'DB9420AB547A8E8EAAD1C11524325AB2E5D12B442C74B3E99F69A46A59C61373'
    }
    Write-GeaCheckpoint prepared
    $guardInstaller = Receive-GeaProbeInstaller $env:GEA_GUARD_URL '360' $env:GEA_GUARD_SHA256 '^CN="?Beijing Qihu Technology Co\., Ltd\.'
    Write-GeaCheckpoint verified
    if ($GuardOnly -and !$guardRequired) {
        Assert-GeaProbeGuard 'guard-ready' $false
        Write-GeaCheckpoint ready
        return
    }
    Install-GeaProbePackage $guardInstaller 'install-360' '/S' 300000 @(0, 1)
    Write-GeaCheckpoint returned
    $deadline = [DateTime]::UtcNow.AddSeconds(75)
    do {
        $guardState = Get-GeaProbeGuardState
        if ($guardState.activeDefenseRunning) { break }
        Start-Sleep -Seconds 3
    } while ([DateTime]::UtcNow -lt $deadline)
    Assert-GeaProbeGuard 'guard-ready'
    Set-GeaProbeStage 'verify-360'
    $main = @($guardState.roots | ForEach-Object { Get-Item -LiteralPath (Join-Path $_ '360Safe.exe') -ErrorAction SilentlyContinue }) | Select-Object -First 1
    if (!$main) { throw 'installed-guard-missing' }
    $guardSignature = Get-AuthenticodeSignature -LiteralPath $main.FullName
    $report.guard.installedVersion = $main.VersionInfo.FileVersion
    $report.guard.signature = [string]$guardSignature.Status
    $report.guard.publisher = $(if ($guardSignature.SignerCertificate) { $guardSignature.SignerCertificate.Subject } else { '' })
    $report.guard.publisherVerified = 'unknown'
    if ($guardSignature.Status -ne 'Valid') { throw 'installed-guard-verification-failed' }
    $report.stages['verify-360'].status = 'passed'
    Save-GeaReport
    Write-GeaCheckpoint ready
}

function Start-GeaFirstLaunchObservation {
    Set-GeaProbeStage 'first-launch-observation'
    $report.firstLaunch = [ordered]@{
        status = 'unknown'; source = 'cim-process-start-trace'; processName = 'GEA Desktop.exe'
        startedUtc = [DateTime]::UtcNow.ToString('o'); launches = @(); checkpoints = @()
        firstClick = 'not-executed'
    }
    $script:geaFirstLaunchSource = 'gea-first-launch-' + [Guid]::NewGuid().ToString('N')
    try {
        Register-CimIndicationEvent -Namespace 'root/cimv2' -Query "SELECT * FROM Win32_ProcessStartTrace WHERE ProcessName = 'GEA Desktop.exe'" -SourceIdentifier $script:geaFirstLaunchSource | Out-Null
        $report.firstLaunch.status = 'observing'
        Assert-GeaFirstLaunchNotStarted 'before-install'
        $report.stages['first-launch-observation'].status = 'passed'
        Save-GeaReport
    } catch {
        if ($report.firstLaunch.status -ne 'blocked') { $report.firstLaunch.status = 'unknown' }
        throw
    }
}

function Assert-GeaFirstLaunchNotStarted([string]$Checkpoint) {
    if (!(Get-EventSubscriber -SourceIdentifier $script:geaFirstLaunchSource -ErrorAction SilentlyContinue)) {
        $report.firstLaunch.status = 'unknown'
        throw 'first-launch-observer-unavailable'
    }
    try { $current = @(Get-CimInstance Win32_Process -Filter "Name = 'GEA Desktop.exe'") }
    catch {
        $report.firstLaunch.status = 'unknown'
        throw 'first-launch-process-query-failed'
    }
    $null = Wait-Event -SourceIdentifier $script:geaFirstLaunchSource -Timeout 1
    foreach ($event in @(Get-Event -SourceIdentifier $script:geaFirstLaunchSource -ErrorAction SilentlyContinue)) {
        $process = $event.SourceEventArgs.NewEvent
        $report.firstLaunch.launches += @{
            pid = [int]$process.ProcessID; parentPid = [int]$process.ParentProcessID
            sessionId = [int]$process.SessionID; observedUtc = $event.TimeGenerated.ToUniversalTime().ToString('o')
            identity = 'gea-executable-name'; executablePath = 'unknown'
        }
        Remove-Event -EventIdentifier $event.EventIdentifier
    }
    $report.firstLaunch.checkpoints += @{
        name = $Checkpoint; observedUtc = [DateTime]::UtcNow.ToString('o')
        runningPids = @($current | ForEach-Object { [int]$_.ProcessId })
    }
    if ($report.firstLaunch.launches.Count -or $current.Count) {
        $report.firstLaunch.status = 'blocked'
        Save-GeaReport
        throw 'gea-process-observed-before-first-click'
    }
    Save-GeaReport
}

function Stop-GeaFirstLaunchObservation {
    if (!$script:geaFirstLaunchSource) { return }
    Unregister-Event -SourceIdentifier $script:geaFirstLaunchSource -ErrorAction SilentlyContinue
    Get-Event -SourceIdentifier $script:geaFirstLaunchSource -ErrorAction SilentlyContinue | Remove-Event
    if ($report.firstLaunch.status -eq 'observing') { $report.firstLaunch.status = 'incomplete' }
    $report.firstLaunch.subscriptionClosedUtc = [DateTime]::UtcNow.ToString('o')
}

function Get-GeaProbeInstalledVersion {
    $reader = [IO.BinaryReader]::new([IO.File]::OpenRead((Join-Path $install 'resources\app.asar')))
    try {
        $reader.BaseStream.Position = 4
        $headerSize = $reader.ReadUInt32()
        $reader.BaseStream.Position = 12
        $jsonSize = $reader.ReadUInt32()
        $header = [Text.Encoding]::UTF8.GetString($reader.ReadBytes([int]$jsonSize)) | ConvertFrom-Json
        $package = $header.files.'package.json'
        $reader.BaseStream.Position = 8 + $headerSize + [long]$package.offset
        return ([Text.Encoding]::UTF8.GetString($reader.ReadBytes([int]$package.size)) | ConvertFrom-Json).version
    } finally { $reader.Dispose() }
}

function Assert-GeaProbeInstalled([string]$Name, [string]$Version, [string]$ExeHash, [string]$AsarHash, $Predecessor) {
    Set-GeaProbeStage $Name
    $signature = Get-AuthenticodeSignature -LiteralPath $exe
    $subject = if ($signature.SignerCertificate) { $signature.SignerCertificate.Subject } else { '' }
    $actualVersion = Get-GeaProbeInstalledVersion
    $actualExeHash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
    $actualAsarHash = (Get-FileHash -LiteralPath (Join-Path $install 'resources\app.asar') -Algorithm SHA256).Hash.ToLowerInvariant()
    $report.stages[$Name] = @{
        status = 'started'
        version = $actualVersion
        signature = [string]$signature.Status
        publisherVerified = [bool]($subject -match '^CN=思念食品有限公司(?:,|$)')
        exeSha256 = $actualExeHash
        appAsarSha256 = $actualAsarHash
    }
    if ($actualVersion -ne $Version -or $actualExeHash -ne $ExeHash -or $actualAsarHash -ne $AsarHash) { throw 'installed-package-verification-failed' }
    if ($Predecessor) {
        Assert-GeaPredecessorSignature $Predecessor $signature
        $report.stages[$Name].publisherVerified = $true
    } elseif ($Candidate -and $Name -in 'verify-new','verify-new-after-360') {
        if ($signedUpdate -and ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate -or $signature.SignerCertificate.Thumbprint -ne $env:GEA_WINDOWS_STORE_CERT_SHA1)) { throw 'installed-client-signature-invalid' }
        if ($Qualification -and !$upgrade) {
            $report.stages[$Name].compiler = Assert-GeaSystemCompiler $install
        } else {
            $dll = Get-GeaCompilerIdentity (Join-Path $install 'd3dcompiler_47.dll')
            $report.stages[$Name].compiler = $dll
            if ($dll.signature -ne 'Valid' -or $dll.sha256 -ne 'A05F99734F7C4822FEFC12B367AF21FD0976ED6608752FB1E1E80B6ECE7ECBBB') { throw 'compiler-origin-not-verified' }
        }
    } elseif ($signature.Status -ne 'Valid' -or !$report.stages[$Name].publisherVerified) { throw 'installed-signature-invalid' }
    $report.stages[$Name].status = 'passed'
    Save-GeaReport
    if ($Checkpoints -and $Name -eq $(if ($firstLaunchAfterGuard) { 'verify-new-after-360' } else { 'verify-new' })) {
        Assert-GeaProbeGuard 'guard-after-install'
        Write-GeaCheckpoint installed
    }
}

function Get-GeaProbeShortcut {
    $shell = New-Object -ComObject WScript.Shell
    foreach ($folder in 'DesktopDirectory', 'CommonDesktopDirectory') {
        $directory = [Environment]::GetFolderPath($folder)
        if (!$directory -or !(Test-Path -LiteralPath $directory)) { continue }
        foreach ($file in (Get-ChildItem -LiteralPath $directory -Filter '*.lnk' -File)) {
            if ($shell.CreateShortcut($file.FullName).TargetPath -eq $exe) { return $file.FullName }
        }
    }
    throw 'original-desktop-shortcut-missing'
}

function Get-GeaProbeShortcutRecord([string]$Path) {
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut($Path)
    $record = @{
        path = $(if ($Path.StartsWith([Environment]::GetFolderPath('CommonDesktopDirectory'))) { '<common-desktop>\' } else { '<desktop>\' }) + [IO.Path]::GetFileName($Path)
        target = $(if ($link.TargetPath -eq $exe) { $exe } else { '<unexpected-target>' })
        arguments = $(if (!$link.Arguments) { '' } else { '<nonempty-redacted>' })
        workingDirectory = $(if (!$link.WorkingDirectory) { '' } elseif ($link.WorkingDirectory -eq $install) { $install } else { '<other-directory>' })
        sha256 = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    if ($link.TargetPath -ne $exe) { throw 'original-shortcut-target-changed' }
    return $record
}

function Get-GeaBootstrapObservation {
    $path = Join-Path $env:APPDATA 'Synear GEA\DSH\profiles\desktop\gea\bootstrap\receipt.json'
    try {
        if (!(Test-Path -LiteralPath $path -PathType Leaf)) { return @{ status = 'missing' } }
        $receipt = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
        $state = switch -CaseSensitive ($receipt.status) {
            installed { 'installed' }
            installing { 'installing' }
            failed { 'failed' }
            default { 'unknown' }
        }
        $markers = @('GEA_COMPANY_INSTALL_FAILED', 'GEA_COMPANY_INSTALL_INCOMPLETE', 'EPERM', 'EACCES', 'ENOENT', 'EBUSY', 'ETIMEDOUT', 'ENOSPC') |
            Where-Object { [string]$receipt.diagnostic -match "\b$_\b" }
        return @{ status = $state; markers = @($markers); modifiedUtc = (Get-Item -LiteralPath $path).LastWriteTimeUtc.ToString('o') }
    } catch { return @{ status = 'unknown' } }
}

function Get-GeaSeedObservation {
    $cache = Join-Path $env:APPDATA 'Synear GEA\DSH\desktop-company-cache'
    try {
        $local = Join-Path $env:APPDATA 'Synear GEA\DSH\profiles\desktop\gea\seed-stores'
        $inProfile = Test-Path -LiteralPath $local -PathType Container
        $root = if ($inProfile) { $local } else { Join-Path $cache 'seed-stores' }
        $stores = @(Get-ChildItem -LiteralPath $root -Directory | Where-Object Name -Match '^[a-f0-9]{64}$')
        $content = Join-Path $cache 'installation\content-files'
        $links = @(foreach ($store in $stores) {
            $link = Join-Path $store.FullName 'v11\files'
            if (!(Test-Path -LiteralPath $link)) { 'missing-or-unresolved' }
            elseif ((Get-Item -LiteralPath $link).LinkType -eq 'Junction') { 'junction' }
            elseif ((Test-Path -LiteralPath $link -PathType Container) -and !((Get-Item -LiteralPath $link).Attributes -band [IO.FileAttributes]::ReparsePoint)) { 'directory' }
            else { 'other' }
        })
        $observation = @{ status = 'observed'; inProfile = $inProfile; contentExists = (Test-Path -LiteralPath $content -PathType Container); storeLinks = $links }
        if ($stores.Count -eq 1) {
            $index = Join-Path $stores[0].FullName 'v11/index.db'
            if (Test-Path -LiteralPath $index -PathType Leaf) { $observation.indexReadOnly = (Get-Item -LiteralPath $index).IsReadOnly }
        }
        if (($sourceCheck -or $Candidate) -and $stores.Count -eq 1) {
            $projects = Join-Path $stores[0].FullName 'v11\projects'
            $profile = Join-Path $env:APPDATA 'Synear GEA\DSH\profiles\desktop'
            if (Test-Path -LiteralPath $projects -PathType Container) {
                $observation.projectEntries = @(Get-ChildItem -LiteralPath $projects -Force | ForEach-Object {
                    if ($_.LinkType -eq 'Junction' -and $_.LinkTarget -eq $profile) { 'desktop-junction' }
                    elseif ($_.LinkType) { 'other-link' }
                    else { 'not-link' }
                })
            }
        }
        return $observation
    } catch { return @{ status = 'unknown' } }
}

function Invoke-GeaProbeDesktop([string]$Phase, [string]$Shortcut) {
    Assert-GeaProbeGuard "guard-before-$Phase" ($guardRequired -and !($guardAfterOld -and $Phase -eq 'old'))
    Set-GeaProbeStage $Phase
    try { Start-GeaProcmon $Phase | Out-Null }
    catch { $report.procmonCaptures[$Phase] = @{ status = 'unknown'; reason = 'start-failed' } }
    try {
        if ($firstLaunchAfterGuard -and $Phase -eq 'new') {
            Assert-GeaFirstLaunchNotStarted 'before-first-click'
            $report.firstLaunch.status = 'no-launch-observed-before-first-click'
            $report.firstLaunch.firstClick = 'delegated-to-original-shortcut'
            $report.firstLaunch.firstClickNotBeforeUtc = [DateTime]::UtcNow.ToString('o')
            Save-GeaReport
        }
        Invoke-GeaDesktop -Phase $Phase -Shortcut $Shortcut -ExitAfterReopen:$migrate | Out-Null
    }
    finally {
        if ($Phase -ne 'old') { $report.stages[$Phase].bootstrapReceipt = Get-GeaBootstrapObservation }
        if ($Candidate -and $Phase -ne 'old') { $report.stages[$Phase].layout = Get-GeaCandidateLayout }
        if ($firstLaunchAfterGuard -and $report.stages[$Phase].status -eq 'recovery') {
            $report.stages[$Phase].seed = Get-GeaSeedObservation
        }
        try { Stop-GeaProcmon | Out-Null }
        catch { $report.procmonCaptures[$Phase].status = 'unknown'; $report.procmonCaptures[$Phase].reason = 'stop-failed' }
    }
    Save-GeaReport
    if ($report.stages[$Phase].status -ne 'passed') { throw 'desktop-stage-not-passed' }
    if ($Qualification -and $report.stages[$Phase].launch.source -ne 'original-shortcut') { throw 'shortcut-launch-unverified' }
    if ($Candidate -and $Phase -ne 'old' -and !$upgrade) {
        $layout = $report.stages[$Phase].layout
        if ($report.stages[$Phase].bootstrapReceipt.status -ne 'installed' -or $layout.modules -ne 'directory' -or $layout.linkedDirectories -ne 0 -or
            $layout.seed.storeLinks.Count -ne 1 -or $layout.seed.storeLinks[0] -ne 'directory' -or $layout.seed.projectEntries.Count) { throw 'fresh-install-layout-unverified' }
    }
    if ($Checkpoints -and $Phase -eq 'reopen') {
        Assert-GeaProbeGuard 'guard-after-reopen'
        Write-GeaCheckpoint reopened
    }
}

try {
    Save-GeaReport
    if ($Preflight -and !$Qualification) { throw 'signed-qualification-required' }
    if (!$IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'github-hosted-windows-required' }
    if (!(Test-Path 'D:\') -or (Test-Path -LiteralPath $install)) { throw 'clean-fixed-install-path-required' }
    $os = Get-CimInstance Win32_OperatingSystem
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    $report.runner = @{
        os = $os.Caption
        build = $os.BuildNumber
        imageOS = $env:ImageOS
        imageVersion = $env:ImageVersion
        bootUtc = $os.LastBootUpTime.ToUniversalTime().ToString('o')
        freeBytes = @{ C=(Get-PSDrive C).Free; D=(Get-PSDrive D).Free }
        session = (Get-Process -Id $PID).SessionId
        interactive = [Environment]::UserInteractive
        elevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        install = $install
        timeZone = [TimeZoneInfo]::Local.Id
    }
    if ($os.Caption -notmatch 'Windows Server 2025' -or !$report.runner.interactive -or $report.runner.session -eq 0) { throw 'interactive-windows-2025-required' }
    $report.stages.runner.status = 'passed'
    Save-GeaReport
    New-Item -ItemType Directory -Path $downloads -Force | Out-Null
    if ($GuardOnly) {
        if ($Group -notin 'A','B' -or $Candidate -or $Qualification -or !$Checkpoints -or $env:GEA_GUARD_ONLY -ne 'true' -or
            $env:GITHUB_EVENT_NAME -ne 'workflow_dispatch' -or $env:GITHUB_REF -ne 'refs/heads/codex/gea-360-signed-1215' -or
            $env:GITHUB_REPOSITORY -ne 'CleverC2200/dsh-gea-plugin' -or $env:GITHUB_ACTOR -ne 'CleverC2200' -or
            $env:GITHUB_TRIGGERING_ACTOR -ne 'CleverC2200') { throw 'invalid-guard-control' }
        Assert-GeaProbeGuard 'initial-security-state' $false
        Install-GeaProbeGuard
        foreach ($minute in 1..5) {
            Start-Sleep -Seconds 60
            Assert-GeaProbeGuard "minute$minute"
            Write-GeaCheckpoint "minute$minute"
        }
        Invoke-GeaControlMsi
        $report.status = 'observed'
        return
    }
    $env:GEA_DIAG_DIR = Join-Path $env:RUNNER_TEMP 'gea-360-installer-stages'
    Set-GeaProbeStage 'modules'
    . (Join-Path $PSScriptRoot '360-ui.ps1')
    . (Join-Path $PSScriptRoot '360-trace.ps1')
    . (Join-Path $PSScriptRoot '360-install-watch.ps1')
    . (Join-Path $PSScriptRoot '360-procmon.ps1')
    $report.stages.modules.status = 'passed'
    Assert-GeaProbeGuard 'initial-security-state' $false
    if ($Qualification) {
        if (!$signedUpdate -or $env:GEA_MSI_CHECK -ne 'true' -or $env:GITHUB_REF_NAME -ne 'codex/gea-360-signed-1215' -or
            $env:GITHUB_EVENT_NAME -ne 'workflow_dispatch' -or $env:GITHUB_REPOSITORY -ne 'CleverC2200/dsh-gea-plugin' -or
            $env:GITHUB_ACTOR -ne 'CleverC2200' -or $env:GITHUB_TRIGGERING_ACTOR -ne 'CleverC2200') { throw 'signed-qualification-required' }
        . (Join-Path $PSScriptRoot '360-candidate.ps1')
        . (Join-Path $PSScriptRoot '360-update.ps1')
        . (Join-Path $PSScriptRoot '360-migration.ps1')
        . (Join-Path $PSScriptRoot '360-source.ps1')
        $updateRoot = Join-Path $env:RUNNER_TEMP 'gea-updates'
        New-GeaUpdatePackages
        if ($Preflight) {
            $report.execution = @{ status='not-started' }
            $report.status = 'verified-inputs'
            return
        }
        Invoke-GeaSignedCase
        return
    }
    if ($plan.guard -eq 'before-install') { Install-GeaProbeGuard }
    $publisher = '^CN=思念食品有限公司(?:,|$)'
    if ($migrate -and ($env:GEA_MSI_CHECK -ne 'true' -or $Group -notin 'C','F')) { throw 'migration-case-required' }
    if ($updateChain) {
        . (Join-Path $PSScriptRoot '360-candidate.ps1')
        . (Join-Path $PSScriptRoot '360-update.ps1')
        $updateRoot = Join-Path $env:RUNNER_TEMP 'gea-updates'
    } elseif ($Candidate) {
        if (!$launchUi) { throw 'candidate-desktop-required' }
        Set-GeaProbeStage 'candidate'
        . (Join-Path $PSScriptRoot '360-candidate.ps1')
        $build = Read-GeaCandidate (Join-Path $env:GITHUB_WORKSPACE 'core/apps/desktop/.desktop-build/targets/win-x64') $env:GITHUB_SHA $env:GITHUB_RUN_ID
        $newInstaller = $build.path
        $report.stages.candidate = @{ status = 'passed'; sha256 = $build.sha256; source = $env:GITHUB_SHA; version = $build.version; unsigned = $true }
        $verifyNew = @{ Version = $build.version; ExeHash = $build.exeHash; AsarHash = $build.asarHash }
        Save-GeaReport
    }
    if ((!$Candidate -and $plan.scenario -ne 'compiler') -or $migrate) {
        $signed = @{ Version = '0.2.0-rc.2.20261207.3'; ExeHash = '3cc56e402c87a5b5168bc105bcf2364fc293200ff3559a70cd4668509d7c0540'; AsarHash = 'd56ee0d4ab78a4d86afd3750cb7ddd9556ead14535dfd05c680112160f8ad1e4' }
        $signedInstaller = Receive-GeaProbeInstaller 'https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/raw/255eaa9294db7c6375c56660f95cc900cf94c2f9/desktop/Synear-GEA-0.2.0-rc.2.20261207.3-win-x64-signed.exe' 'gea-new' 'a3a341f383184ffd53ba09f3187534ac1f234626f9a4f6ab2d59587e9901876b' $publisher
        if ($migrate) {
            . (Join-Path $PSScriptRoot '360-migration.ps1')
            if ($updateChain) {
                New-GeaUpdatePackages
                Test-GeaEarlierInstall $signedInstaller
                $signed = @{ Version='0.2.0-rc.2.20261214.1'; ExeHash='761fe7b063cdf4ee76e7f8a5ccb069b3790dbac3302ce17f9b46ee3c9004fd50'; AsarHash='16aa16e45b810f8e4eac584cf0ff04d941d31277e87743259f2d4fd6f3e11e7f' }
                $signedInstaller = Receive-GeaProbeInstaller 'https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/raw/7ba3781d9c8fd4da4297d36393b6e9c445566f34/desktop/Synear-GEA-0.2.0-rc.2.20261214.1-win-x64-signed.exe' 'gea-current' '28ec19376b9573dda1ac59facfaff13e50ac45097c8b232d7bb56924ba591a6d' $publisher
            }
            else {
                Set-GeaProbeStage 'package-migration'
                node (Join-Path $PSScriptRoot '360-msi.mjs') package $signedInstaller
                if ($LASTEXITCODE -ne 0) { throw 'migration-build-failed' }
                $report.stages[$stage].status = 'passed'
            }
            $oldInstaller = $signedInstaller
            $verifyOld = $signed
        } else {
            $newInstaller = $signedInstaller
            $verifyNew = $signed
        }
    }
    if (!$migrate -and ($upgrade -or $plan.scenario -eq 'compiler')) {
        $verifyOld = @{ Version = '0.2.0-rc.2.20261130.2'; ExeHash = 'f558bddb55e7ad7cf68b1dfd8c6ece6815f24d0723ea62639917099ada031cfb'; AsarHash = '79e55a7c63c7f923983054ed90868d64797a6e7a429858257a9ef601f15bd819' }
        $oldInstaller = Receive-GeaProbeInstaller 'https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/raw/4e362d85b47641f3390490a2adec20895f132173/desktop/Synear-GEA-0.2.0-rc.2.20261130.2-win-x64-signed.exe' 'gea-old' '5ecb8750f4d49517829439080edc20181407f7ea34759797dc13b1ac38ed1819' $publisher
    }
    try { Start-GeaTrace | Out-Null } catch { $report.trace = @{ status = 'unavailable'; reason = 'trace-start-failed' } }
    Save-GeaReport
    if (!$launchUi -or $Candidate) { . (Join-Path $PSScriptRoot '360-source.ps1') }
    if ($upgrade -or $plan.scenario -eq 'compiler') {
        Install-GeaProbePackage $oldInstaller 'install-old' "/S /D=$install" 240000
        Assert-GeaProbeInstalled 'verify-old' @verifyOld
        if ($migrate) { Get-GeaLegacyInstall }
        if ($plan.scenario -eq 'compiler') {
            Test-GeaCompilerOrigin
            if ($report.stages['compiler-origin'].status -ne 'passed') { throw 'compiler-origin-not-verified' }
            $report.status = 'partial'
            return
        }
        Set-GeaProbeStage 'shortcut-old'
        $shortcut = Get-GeaProbeShortcut
        $report.originalShortcut = Get-GeaProbeShortcutRecord $shortcut
        $report.stages['shortcut-old'].status = 'passed'
        Invoke-GeaProbeDesktop 'old' $shortcut
        New-GeaPreservationFixture
        if ($migrate) { Test-GeaHistory 'create' }
        if ($guardAfterOld) { Install-GeaProbeGuard }
    }
    if ($updateChain) {
        Invoke-GeaUpdateChain
        return
    }
    if ($firstLaunchAfterGuard) { Start-GeaFirstLaunchObservation }
    if ($Candidate -and $env:GEA_MSI_CHECK -eq 'true') {
        if (!$migrate -and ($Group -notin 'A','B' -or (Test-Path -LiteralPath $install))) { throw 'msi-clean-install-only' }
        Set-GeaProbeStage 'msi'
        $folder = Join-Path $env:GITHUB_WORKSPACE 'core/apps/desktop/.desktop-build/targets/win-x64/msi-candidate'
        $msi = Join-Path $folder 'Synear-GEA-unsigned.msi'
        $inputReceipt = Get-Content -Raw -LiteralPath (Join-Path $folder 'receipt.json') | ConvertFrom-Json
        $hash = (Get-FileHash -LiteralPath $msi).Hash
        if ($inputReceipt.migrate -ne $migrate -or $inputReceipt.sha256 -ne $hash -or $inputReceipt.source -ne $env:GITHUB_SHA -or $inputReceipt.run -ne $env:GITHUB_RUN_ID) { throw 'invalid-test-msi' }
        $report.stages.msi = @{ status = 'passed'; sha256 = $hash; scope = 'per-user'; unsigned = $true }
        $log = Join-Path $env:RUNNER_TEMP 'gea-msi.log'
        $engine = Join-Path $env:SystemRoot 'System32\msiexec.exe'
        $options = "/i `"$msi`" /qn /norestart ALLUSERS=2 MSIINSTALLPERUSER=1"
        if ($migrate) {
            $report.stages.msi.obsoleteFiles = $inputReceipt.obsoleteFiles
            if (!$report.preservation.created) { throw 'profile-fixture-required' }
            Assert-GeaProbeGuard 'guard-before-migration'
            if ($Group -eq 'C') { Test-GeaMigrationRollback }
        } else {
            $options += " APPLICATIONFOLDER=$install"
        }
        try {
            Install-GeaProbePackage $engine 'install-new' "$options /L*v `"$log`"" 600000
        } finally {
            if (Test-Path -LiteralPath $log) {
                if ($migrate) {
                    $report.stages.msi.failureActions = @(Select-String -LiteralPath $log -Pattern 'Action ended [0-9:]+: ([A-Za-z0-9_]+)\. Return value 3' | ForEach-Object { $_.Matches[0].Groups[1].Value } | Select-Object -Unique -First 6)
                }
                $report.stages.msi.errors = @(Select-String -LiteralPath $log -Pattern '\bError (1\d{3}|2\d{3})\b' | ForEach-Object { $_.Matches[0].Groups[1].Value } | Select-Object -Unique -First 8)
            }
        }
        if ($migrate) { Assert-GeaMigrated }
        Set-GeaProbeStage 'verify-payload'
        $report.stages['verify-payload'].seedIndexReadOnly = (Get-Item -LiteralPath (Join-Path $install 'resources/company-seed/store/v11/index.db')).IsReadOnly
        $count = node (Join-Path $PSScriptRoot '360-msi.mjs') verify
        if ($LASTEXITCODE -ne 0 -or [int]$count -lt 1) { throw 'msi-inventory-mismatch' }
        $report.stages['verify-payload'].files = [int]$count
        $report.stages['verify-payload'].status = 'passed'
    } else {
        Install-GeaProbePackage $newInstaller $(if ($upgrade) { 'overwrite' } else { 'install-new' }) "/S /D=$install" $(if ($Candidate) { 600000 } else { 240000 })
    }
    Assert-GeaProbeInstalled 'verify-new' @verifyNew
    if ($env:GEA_LEGACY_CHECK -eq 'true') {
        . (Join-Path $PSScriptRoot '360-migration.ps1')
        Get-GeaLegacyInstall
        $report.status = 'partial'
        return
    }
    if ($env:GEA_INSTALL_ONLY -eq 'true') {
        Assert-GeaProbeGuard 'final-security-state'
        $report.status = 'partial'
        return
    }
    if ($sourceCheck) {
        if ($guardRequired) { Install-GeaProbeGuard } else { Test-GeaCompilerOrigin }
        Assert-GeaProbeGuard 'guard-before-source'
        Test-GeaSourceBootstrap
        Assert-GeaProbeGuard 'guard-after-source'
        if (!$guardRequired -and $report.stages['compiler-origin'].status -ne 'passed') { throw 'compiler-origin-not-verified' }
        $report.status = 'partial'
        return
    }
    Set-GeaProbeStage 'shortcut-new'
    if (!$upgrade) {
        $shortcut = Get-GeaProbeShortcut
        $report.originalShortcut = Get-GeaProbeShortcutRecord $shortcut
    }
    if (!(Test-Path -LiteralPath $shortcut)) { throw 'original-shortcut-missing-after-install' }
    $report.shortcutAfterInstall = Get-GeaProbeShortcutRecord $shortcut
    if ($report.shortcutAfterInstall.sha256 -ne $report.originalShortcut.sha256) { throw 'original-shortcut-changed-after-install' }
    $report.stages['shortcut-new'].status = 'passed'
    if ($firstLaunchAfterGuard) {
        Set-GeaProbeStage 'first-launch-after-install'
        Assert-GeaFirstLaunchNotStarted 'after-gea-install'
        $report.stages['first-launch-after-install'].status = 'passed'
        Install-GeaProbeGuard
        Assert-GeaProbeInstalled 'verify-new-after-360' @verifyNew
        $report.shortcutAfterGuardInstall = Get-GeaProbeShortcutRecord $shortcut
        if ($report.shortcutAfterGuardInstall.sha256 -ne $report.originalShortcut.sha256) { throw 'original-shortcut-changed-after-guard-install' }
    }
    if ($upgrade) { Assert-GeaPreservationFixture 'after-overwrite' }
    Invoke-GeaProbeDesktop 'new' $shortcut
    Invoke-GeaProbeDesktop 'reopen' $shortcut
    if ($upgrade) { Assert-GeaPreservationFixture 'after-reopen' }
    if ($migrate) {
        Test-GeaHistory 'migrated'
        Test-GeaMsiRemoval
    }
    Assert-GeaProbeGuard 'final-security-state'
    if ($migrate -and $report.preservation.workspaceHistory -ne 'passed') {
        Set-GeaProbeStage 'history-verification'
        throw 'history-check-failed'
    }
    $report.execution = @{ status = 'passed' }
    $report.acceptance = @{ status = 'partial'; reasons = @('windows-10-not-tested', 'employee-device-not-tested') }
    if ($migrate) { $report.acceptance.reasons += 'workspace-draft-not-verified' }
    elseif ($upgrade) { $report.acceptance.reasons += 'workspace-draft-and-history-not-verified' }
    if ($Candidate) { $report.acceptance.reasons += 'unsigned-test-build' }
    if ($guardRequired) { $report.acceptance.reasons += @('default-protection-not-verified', 'existing-exceptions-not-verified') }
    $report.status = 'partial'
} catch {
    $report.status = 'failed'
    $failureCode = if ($_.Exception.Message -match '^[a-z][a-z0-9-]{1,79}$') { $_.Exception.Message } else { 'probe-stage-failed' }
    $report.failure = @{ stage = $stage; reason = $failureCode; line = $_.InvocationInfo.ScriptLineNumber; errorType = $_.Exception.GetType().Name }
    $cause = $_.Exception.GetBaseException()
    if ($cause -is [ComponentModel.Win32Exception]) { $report.failure.nativeCode = $cause.NativeErrorCode }
    Write-Host "Failure code: $failureCode; source line: $($report.failure.line)"
    if ($report.stages.Contains($stage) -and $report.stages[$stage].status -eq 'started') { $report.stages[$stage].status = 'failed' }
    foreach ($dependent in @('old', 'new', 'reopen')) {
        if ($report.stages[$dependent].status -eq 'not-run') { $report.stages[$dependent] = @{ status = 'blocked'; blockedBy = $stage } }
    }
} finally {
    if ($Qualification -and $report.failure -and $report.stages['build-updates'].status -eq 'passed') {
        $candidates = $report.stages['build-updates'].candidates
        $version = if ($Group -eq 'G' -or $report.stages.native.installations.second) { $candidates[1].version } else { $candidates[0].version }
        Save-GeaReport
        try { $report.failure.rollback = Get-GeaRollbackObservation $version }
        catch { $report.failure.rollback = @{active=$null;bound=$false;present=$null;digestMatches=$null} }
    }
    if ($Qualification -and $report.failure.stage -in 'overwrite','native' -and $Group -in 'D','E') {
        $attempt = $report.stages[$report.failure.stage]
        Save-GeaReport
        try { Test-GeaPreviousDesktop }
        catch {
            if (!$attempt.previousDesktop) { $attempt.previousDesktop = @{status='unverified'} }
            $attempt.previousDesktop.checkFailed = $true
        }
    }
    try { Stop-GeaFirstLaunchObservation } catch {
        if ($firstLaunchAfterGuard) { $report.firstLaunch.cleanup = 'unknown' }
    }
    Save-GeaReport
    if (Get-Command Stop-GeaTrace -ErrorAction SilentlyContinue) {
        try { Stop-GeaTrace | Out-Null } catch { $report.traceStop = @{ status = 'unavailable'; reason = 'trace-stop-failed' } }
    }
    $report.completedUtc = [DateTime]::UtcNow.ToString('o')
    Save-GeaReport
    Write-Host "GEA probe group $Group status: $($report.status); terminal stage: $stage"
}
if ($report.status -in @('passed', 'partial')) { exit 0 }
exit 1
