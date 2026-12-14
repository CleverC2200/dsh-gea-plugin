function Get-GeaCompilerIdentity([string]$Path) {
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    return @{
        sha256 = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
        version = (Get-Item -LiteralPath $Path).VersionInfo.FileVersion
        signature = [string]$signature.Status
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

function Test-GeaSourceBootstrap {
    Set-GeaProbeStage 'source-bootstrap'
    $result = $report.stages['source-bootstrap']
    $result.commit = $env:GITHUB_SHA
    $source = (Resolve-Path (Join-Path $PSScriptRoot '../../desktop/company-bootstrap.mjs')).Path
    $result.sourceSha256 = (Get-FileHash -LiteralPath $source).Hash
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
    $process = [Diagnostics.Process]::Start($start)
    $result.pid = $process.Id
    $stdout = $process.StandardOutput.ReadToEndAsync()
    $stderr = $process.StandardError.ReadToEndAsync()
    Save-GeaReport
    try {
        if (!$process.WaitForExit(240000)) { throw 'bootstrap-observation-timeout' }
        $result.exitCode = $process.ExitCode
        $result.markers = @(Get-Gea360UiRecoveryMarkers @($stderr.GetAwaiter().GetResult()))
        $result.bootReported = $stdout.GetAwaiter().GetResult() -match '(?m)^GEA_INSTALLATION_BOOT '
    } finally {
        $result.receipt = Get-GeaBootstrapObservation
        $result.cache = Get-GeaSeedObservation
        $process.Dispose()
        Save-GeaReport
    }
    if ($result.exitCode -ne 0 -or !$result.bootReported -or $result.receipt.status -ne 'installed') { throw 'bootstrap-incomplete' }
    $result.status = 'passed'
    Save-GeaReport
}
