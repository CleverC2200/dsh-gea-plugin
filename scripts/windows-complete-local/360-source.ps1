function Get-GeaCompilerIdentity([string]$Path) {
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    return @{
        sha256 = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
        version = (Get-Item -LiteralPath $Path).VersionInfo.FileVersion
        signature = [string]$signature.Status
        signatureType = [string]$signature.SignatureType
        signer = if ($signature.SignerCertificate) { $signature.SignerCertificate.GetNameInfo('SimpleName', $false) }
    }
}

function Test-GeaCompilerOrigin {
    Set-GeaProbeStage 'compiler-origin'
    $result = $report.stages['compiler-origin']
    $name = 'd3dcompiler_47.dll'
    $result.installed = Get-GeaCompilerIdentity (Join-Path $install $name)
    $archive = Join-Path $downloads 'electron-v44.0.0-win32-x64.zip'
    Invoke-WebRequest -Uri 'https://github.com/electron/electron/releases/download/v44.0.0/electron-v44.0.0-win32-x64.zip' -OutFile $archive -TimeoutSec 150
    $result.archiveSha256 = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash
    if ($result.archiveSha256 -ne 'e61aa3bcea8152bc0730abd015e47c032d778a0ef10e2a1c78ba3c4ea47942f9') { throw 'electron-release-mismatch' }
    $zip = [IO.Compression.ZipFile]::OpenRead($archive)
    $reference = Join-Path $downloads $name
    try { [IO.Compression.ZipFileExtensions]::ExtractToFile($zip.GetEntry($name), $reference) }
    finally { $zip.Dispose() }
    $result.upstream = Get-GeaCompilerIdentity $reference
    $result.identical = $result.installed.sha256 -eq $result.upstream.sha256
    $result.status = if ($result.identical -and $result.installed.signature -eq 'Valid') { 'passed' } else { 'unverified' }
    Save-GeaReport
}

function Get-GeaPnpmObservation([string]$TargetHome) {
    try {
        $path = $TargetHome
        foreach ($part in '.', 'profiles', 'desktop', '.plugin-manager', 'logs') {
            $path = Join-Path $path $part
            if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { return @{ status = 'unexpected-path' } }
        }
        $operations = @(Get-ChildItem -LiteralPath $path -Directory -Force | Where-Object Name -Match '^operation-[a-zA-Z0-9_-]+$')
        if ($operations.Count -ne 1) { return @{ status = 'no-unique-operation' } }
        if ($operations[0].Attributes -band [IO.FileAttributes]::ReparsePoint) { return @{ status = 'unexpected-path' } }
        $log = Get-Item -LiteralPath (Join-Path $operations[0].FullName 'pnpm.log') -Force
        if ($log.PSIsContainer -or ($log.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return @{ status = 'unexpected-path' } }
        $lines = @(Get-Content -LiteralPath $log.FullName -Tail 120)
        $markers = @(Get-Gea360UiRecoveryMarkers $lines)
        if ($lines -match 'attempt to write a readonly database|SQLITE_READONLY|read-only database') { $markers += 'sqlite-readonly' }
        if ($lines -match 'ERR_SQLITE_ERROR|database is locked|unable to open database file') { $markers += 'sqlite-error' }
        foreach ($label in 'EBUSY','ENOSPC','EEXIST','ETIMEDOUT','EINVAL','ENOTEMPTY','ENOEXEC','EIO','ENOTDIR','EXDEV','EISDIR','ERR_PNPM_LINKING_FAILED','ERR_PNPM_EPERM','ERR_PNPM_EACCES','ERR_PNPM_ENOENT','ERR_PNPM_EBUSY','ERR_PNPM_TARBALL_INTEGRITY','ERR_PNPM_OUTDATED_LOCKFILE','ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL','ERR_PNPM_META_FETCH_FAIL','ERR_PNPM_FETCH_403','ERR_PNPM_UNSUPPORTED_ENGINE','ERR_PNPM_IGNORED_BUILDS','ERR_PNPM_PEER_DEP_ISSUES') {
            if ($lines -match "\b$label\b") { $markers += $label }
        }
        if ($lines -match 'pnpm printed nothing for') { $markers += 'idle-timeout' }
        if ($lines -match 'operation not permitted, symlink .*?node_modules.*? -> .*?node_modules') { $markers += 'dependency-link' }
        $normalized = $lines -replace '\\', '/'
        if ($normalized -match '\b(?:EPERM|EACCES)\b.*\bsymlink [^>]+/profiles/desktop/?''?\s+->\s+.+/desktop-company-cache/seed-stores/[a-f0-9]{64}/v11/projects/[^/]+$') { $markers += 'profile-to-projects' }
        foreach ($frame in 'registerProject','getContext','symlinkDir') {
            if ($lines -match "\bat (?:async )?$frame\b") { $markers += $frame }
        }
        return @{ status = 'observed'; markers = $markers; modifiedUtc = $log.LastWriteTimeUtc.ToString('o'); bytes = $log.Length }
    } catch { return @{ status = 'unavailable' } }
}

function Test-GeaBootReceipt([string]$OutputText) {
    $line = $OutputText -split '\r?\n' | Where-Object { $_.StartsWith('GEA_INSTALLATION_BOOT ') } | Select-Object -Last 1
    if (!$line) { return $false }
    try { $boot = $line.Substring('GEA_INSTALLATION_BOOT '.Length) | ConvertFrom-Json -ErrorAction Stop -NoEnumerate }
    catch { return $false }
    return $boot.schema -is [long] -and $boot.schema -eq 1 -and $boot.profile -is [string] -and $boot.coreHead -is [string] -and $boot.graphId -is [string] -and $boot.trial -is [bool]
}

function Test-GeaSourceBootstrap {
    Set-GeaProbeStage 'source-bootstrap'
    $result = $report.stages['source-bootstrap']
    $result.commit = $env:GITHUB_SHA
    $source = (Resolve-Path (Join-Path $PSScriptRoot '../../desktop/company-bootstrap.mjs')).Path
    $result.sourceSha256 = (Get-FileHash -LiteralPath $source).Hash
    $manifest = Join-Path $install 'resources\runtime\pnpm\package.json'
    if (Test-Path -LiteralPath $manifest -PathType Leaf) {
        $version = (Get-Content -Raw -LiteralPath $manifest | ConvertFrom-Json).version
        if ($version -match '^\d+\.\d+\.\d+$') { $result.pnpmVersion = $version }
    }
    $cli = Join-Path $install 'resources\runtime\pnpm\dist\pnpm.mjs'
    if (Test-Path -LiteralPath $cli -PathType Leaf) { $result.pnpmSha256 = (Get-FileHash -LiteralPath $cli).Hash }
    $targetHome = Join-Path $env:APPDATA 'Synear GEA\DSH'
    if ((Test-Path -LiteralPath $targetHome) -or (Get-Gea360UiProcesses)) { throw 'unexpected-existing-profile' }
    $start = [Diagnostics.ProcessStartInfo]::new($exe)
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.Environment['DSH_HOME'] = $targetHome
    $start.Environment['ELECTRON_RUN_AS_NODE'] = '1'
    $start.Environment['GEA_DESKTOP_VERSION'] = $report.stages['verify-new'].version
    foreach ($arg in '--expose-internals', $source, "$install\resources\app.asar", "$install\resources\runtime", "$install\resources\company-seed", '--workspace=production') {
        $start.ArgumentList.Add($arg)
    }
    if ($env:GEA_READONLY_INDEX -eq 'true') {
        $fixture = Join-Path $downloads 'readonly-test-seed'
        Copy-Item -LiteralPath "$install\resources\company-seed" -Destination $fixture -Recurse
        $index = Get-Item -LiteralPath (Join-Path $fixture 'store/v11/index.db')
        $index.IsReadOnly = $true
        $result.sourceIndexReadOnly = (Get-Item -LiteralPath $index.FullName).IsReadOnly
        $start.ArgumentList[4] = $fixture
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $process = [Diagnostics.Process]::Start($start)
    $result.pid = $process.Id
    $stdout = $process.StandardOutput.ReadToEndAsync()
    $stderr = $process.StandardError.ReadToEndAsync()
    Save-GeaReport
    try {
        $result.desktopLimitMs = 150000
        $result.exitedWithinDesktopLimit = $process.WaitForExit([Math]::Max(0, [int]($result.desktopLimitMs - $timer.ElapsedMilliseconds)))
        if (!$result.exitedWithinDesktopLimit) {
            $result.atDesktopLimit = Get-GeaBootstrapObservation
            Save-GeaReport
            if (!$process.WaitForExit(90000)) { throw 'bootstrap-observation-timeout' }
        }
        $result.exitCode = $process.ExitCode
        $result.markers = @(Get-Gea360UiRecoveryMarkers @($stderr.GetAwaiter().GetResult()))
        $result.bootReported = Test-GeaBootReceipt ($stdout.GetAwaiter().GetResult())
    } finally {
        $result.observedMs = $timer.ElapsedMilliseconds
        $result.receipt = Get-GeaBootstrapObservation
        $result.pnpm = Get-GeaPnpmObservation $targetHome
        $result.cache = Get-GeaSeedObservation
        try { $result.activeDefenseAtEnd = (Get-GeaProbeGuardState).activeDefenseRunning }
        catch { $result.activeDefenseAtEnd = $null }
        $process.Dispose()
        Save-GeaReport
    }
    if (!$result.exitedWithinDesktopLimit) { throw 'desktop-bootstrap-timeout' }
    if ($result.exitCode -ne 0 -or !$result.bootReported -or $result.receipt.status -ne 'installed') { throw 'bootstrap-incomplete' }
    $result.status = 'passed'
    Save-GeaReport
}

function Assert-GeaSystemCompiler([string]$Directory) {
    $registration = Get-ItemProperty 'HKCU:\Software\Synear GEA\Installer'
    if ($registration.CompilerSource -cne 'system' -or $registration.InstallLocation.TrimEnd('\') -ne $Directory -or
        (Test-Path -LiteralPath (Join-Path $Directory 'd3dcompiler_47.dll'))) { throw 'unexpected-compiler-layout' }
    $path = Join-Path ([Environment]::SystemDirectory) 'd3dcompiler_47.dll'
    $identity = Get-GeaCompilerIdentity $path
    if ($identity.signature -ne 'Valid' -or $identity.signer -notmatch '^Microsoft (Windows|Corporation)$') { throw 'untrusted-system-compiler' }
    $identity.source = 'system'
    return $identity
}

function Get-GeaLoadedCompiler([string]$Executable) {
    $observed = @{system=0;local=0;unexpected=0;unreadable=0}
    $system = Join-Path ([Environment]::SystemDirectory) 'd3dcompiler_47.dll'
    $local = Join-Path (Split-Path $Executable) 'd3dcompiler_47.dll'
    foreach ($child in @(Get-Process 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object Path -eq $Executable)) {
        try {
            foreach ($module in $child.Modules) {
                if ($module.ModuleName -ne 'd3dcompiler_47.dll') { continue }
                if ($module.FileName -eq $system) { $observed.system++ }
                elseif ($module.FileName -eq $local) { $observed.local++ }
                else { $observed.unexpected++ }
            }
        } catch { $observed.unreadable++ }
    }
    return $observed
}
