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
        if ($args[1] -eq 'overwrite') { Add-Content -LiteralPath $recovery -Value @('2026-12-15T01:02:00.000Z legacy-backup-verified',
            '2026-12-15T01:03:00.000Z legacy-restore-failed InvalidDataException retain-backup',
            '2026-12-15T01:03:01.000Z legacy-backup-stage write',
            '2026-12-15T01:03:02.000Z legacy-backup-stage verify',
            '2026-12-15T01:03:03.000Z legacy-backup-stage private',
            '2026-12-15T01:03:04.000Z legacy-backup-stage register token',
            '2026-12-15T01:04:00.000Z legacy-backup-failed IOException',
            '2026-12-15T01:05:00.000Z legacy-restore-failed private token',
            'private') }
    }
    $fresh = @(
        'MSI (s) (10:18): Executing op: FileCopy(SourceName=private,DestName=GEA Desktop.exe,SourceCabKey=token)',
        'MSI (s) (10:18): Note: 1: 1303 2: D:\GEA\private 3: 5',
        'Error 1303. Insufficient privileges. System error 5.',
        'Action ended 15:01:02: InstallExecute. Return value 3.',
        'MSI (s) (10:18): Executing op: FileRemove(FileName=secret.dll)',
        'Action ended 15:01:03: INSTALL. Return value 3.'
    )
    $recovery = Join-Path $dir "Synear-GEA-$($candidate.version)-recovery.log"
    Set-Content $recovery @('old legacy-restore-verified','2026-12-15T01:00:01.000Z legacy-backup-stage digest')
    Invoke-GeaUpdatePackage $candidate 'overwrite' '/S'
    $failure = $report.stages.overwrite.msi
    if ($failure.errors -notcontains 1303 -or $failure.systemErrors -notcontains 5 -or $failure.precedingOperations[0] -ne 'FileCopy' -or $failure.precedingTargets -notcontains 'main-exe' -or $failure.affected.Count) { throw 'msi-details-missing' }
    if (($failure.recovery -join ',') -ne 'legacy-backup-verified,legacy-restore-failed,legacy-backup-failed') { throw 'missing-recovery-steps' }
    if (($failure.backupStages -join ',') -ne 'write,verify') { throw 'missing-or-stale-backup-stages' }
    if (($failure | ConvertTo-Json) -match 'private|token|secret|Exception|retain-backup|legacy-restore-verified|D:') { throw 'unsafe-or-stale-evidence' }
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
