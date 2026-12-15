$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '360-update.ps1')
$dir = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
$null = New-Item -ItemType Directory -Path $dir
try {
    $root = New-Item -Type Directory -Path (Join-Path $dir 'root')
    $target = New-Item -Type Directory -Path (Join-Path $dir 'target')
    if ((Get-GeaInstalledRedirectCount $root.FullName) -ne 0) { throw 'plain-directory-rejected' }
    $link = Join-Path $root.FullName 'redirect'
    $null = New-Item -Type SymbolicLink -Path $link -Target $target.FullName
    if ((Get-GeaInstalledRedirectCount $root.FullName) -ne 1 -or (Get-GeaInstalledRedirectCount $link) -ne 1) { throw 'redirect-accepted' }
    $env:TEMP = $dir
    $updateRoot = $dir
    $report = @{stages=@{}}
    $candidate = @{version='0.2.0-rc.2.20261215.901'; artifact='fixture.exe'}
    function Assert-GeaProbeGuard {}
    function Install-GeaProbePackage {
        $report.stages[$args[1]] = @{}
        if ($fresh) { Set-Content -LiteralPath $log -Value $fresh }
    }
    $path = Join-Path $dir "Synear-GEA-$($candidate.version).log"
    foreach ($fresh in @('', 'MainEngineThread is returning 1603', 'Property(S): GEA_MSI_DOWNGRADE_BLOCKED = 1')) {
        Set-Content -LiteralPath $path -Value 'Product: Synear GEA -- GEA_MSI_DOWNGRADE_BLOCKED'
        try { Invoke-GeaUpdatePackage $candidate 'reject-downgrade' '/S' 1603 }
        catch { if ($_.Exception.Message -eq 'downgrade-reason-missing') { continue }; throw }
        throw 'generic or stale installer error accepted as downgrade'
    }
    $fresh = 'Product: Synear GEA -- GEA_MSI_DOWNGRADE_BLOCKED'
    Invoke-GeaUpdatePackage $candidate 'reject-downgrade' '/S' 1603
    if (!$report.stages['reject-downgrade'].versionBlocked) { throw 'downgrade not detected' }
} finally {
    Remove-Item -LiteralPath $dir -Recurse -Force
}
