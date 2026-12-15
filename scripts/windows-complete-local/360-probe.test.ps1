$ErrorActionPreference = 'Stop'
$probe = Join-Path $PSScriptRoot '360-probe.ps1'
$root = Join-Path ([IO.Path]::GetTempPath()) ('gea-probe-test-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $root | Out-Null
try {
    . (Join-Path $PSScriptRoot '360-candidate.ps1')
    $fixture = Join-Path $root 'candidate'
    $null = New-Item -ItemType Directory -Path "$fixture/gea-local","$fixture/unsigned-artifacts"
    $build = @{ status = 'packaged-and-runtime-smoke-passed'; geaSha = ('a' * 40); runner = @{runId = '123'}; packaged = @{version = '0.2.0-rc.2.20261214.3601'; geaBrandingCommit = ('a' * 40); dshLocalTestBuild = $true}; unsigned = $true; publish = $false; artifact = 'Synear-GEA-0.2.0-rc.2.20261214.3601-win-x64-complete-local-unsigned.exe'; executable = @{sha256 = ('e' * 64)}; appAsar = @{sha256 = ('c' * 64)} }
    $installer = Join-Path "$fixture/unsigned-artifacts" $build.artifact
    Set-Content -LiteralPath $installer -Value 'fixture'
    $build.sha256 = (Get-FileHash $installer).Hash
    $build | ConvertTo-Json | Set-Content "$fixture/gea-local/result.json"
    if ((Read-GeaCandidate $fixture $build.geaSha '123').sha256 -ne $build.sha256) { throw 'Valid build rejected' }
    foreach ($bad in 'run','commit','bytes') {
        if ($bad -eq 'bytes') { Set-Content -LiteralPath $installer -Value 'changed' }
        try { Read-GeaCandidate $fixture $(if ($bad -eq 'commit') { 'wrong' } else { $build.geaSha }) $(if ($bad -eq 'run') { 'other' } else { '123' }) }
        catch { if ($_.Exception.Message -eq 'invalid-candidate-build') { continue }; throw }
        throw 'Unbound test build accepted'
    }
    . (Join-Path $PSScriptRoot '360-source.ps1')
    . (Join-Path $PSScriptRoot '360-ui.ps1')
    function Get-GeaSeedObservation { return @{ status = 'observed' } }
    $env:APPDATA = $root
    $modules = Join-Path $root 'Synear GEA/DSH/profiles/desktop/node_modules'
    $null = New-Item -ItemType Directory -Path "$modules/inner" -Force
    $layout = Get-GeaCandidateLayout
    if ($layout.modules -ne 'directory' -or $layout.linkedDirectories -ne 0) { throw 'Physical node_modules not observed' }
    New-Item -ItemType SymbolicLink -Path "$modules/inner/link" -Target $root | Out-Null
    if ((Get-GeaCandidateLayout).linkedDirectories -ne 1) { throw 'Nested directory link not observed' }
    $logs = Join-Path $root 'profiles/desktop/.plugin-manager/logs'
    $operation = New-Item -ItemType Directory -Path (Join-Path $logs 'operation-test') -Force
    Set-Content -LiteralPath (Join-Path $operation.FullName 'pnpm.log') -Value 'EPERM: operation not permitted, symlink private-name to node_modules'
    $details = Get-GeaPnpmObservation $root
    if ($details.markers -notcontains 'symlink' -or ($details | ConvertTo-Json) -match 'private-name|operation-test') { throw 'Expected fixed pnpm error labels only' }
    $line = "EPERM: operation not permitted, symlink 'C:\private\profiles\desktop' -> 'C:\private\desktop-company-cache\seed-stores\$('a' * 64)\v11\projects\private-id'"
    $log = Join-Path $operation.FullName 'pnpm.log'
    Set-Content -LiteralPath $log -Value 'ERR_SQLITE_ERROR: attempt to write a readonly database'
    if ((Get-GeaPnpmObservation $root).markers -notcontains 'sqlite-readonly') { throw 'Missing SQLite read-only diagnosis' }
    Set-Content -LiteralPath $log -Value $line
    $details = Get-GeaPnpmObservation $root
    if ($details.markers -notcontains 'profile-to-projects' -or ($details | ConvertTo-Json) -match 'private') { throw 'Expected redacted project registration failure' }
    Set-Content -LiteralPath $log -Value ($line -replace ' -> ', [Environment]::NewLine)
    if ((Get-GeaPnpmObservation $root).markers -contains 'profile-to-projects') { throw 'Unrelated paths cannot establish a project registration failure' }
    $other = Join-Path $root 'other'
    Move-Item -LiteralPath $operation.FullName -Destination $other
    New-Item -ItemType SymbolicLink -Path (Join-Path $logs 'operation-link') -Target $other | Out-Null
    if ((Get-GeaPnpmObservation $root).status -eq 'observed') { throw 'Unexpected pnpm log' }
    $boot = 'GEA_INSTALLATION_BOOT {"schema":1,"profile":"test","coreHead":"test","graphId":"test","trial":false}'
    if (!(Test-GeaBootReceipt $boot)) { throw 'Valid desktop bootstrap receipt rejected' }
    foreach ($invalid in 'GEA_INSTALLATION_BOOT {', 'GEA_INSTALLATION_BOOT {}', ($boot + "`nGEA_INSTALLATION_BOOT null")) {
        if (Test-GeaBootReceipt $invalid) { throw 'Malformed desktop bootstrap receipt accepted' }
    }
    $env:RUNNER_TEMP = $root
    $env:GITHUB_ACTIONS = 'false'
    $timing = @{A='none';B='before-install';C='none';D='before-install';E='before-first-launch';F='after-old'}
    foreach ($group in $timing.Keys) {
        & $probe -Group $group
        $result = Get-Content (Join-Path $root 'gea-360-evidence/result.json') -Raw | ConvertFrom-Json
        if ($result.mode -ne 'control' -or $result.guard.plannedInstall -ne $timing[$group] -or ($result.stages.old.status -eq 'blocked') -ne ($group -in 'C','D','F')) { throw 'wrong-control-order' }
        if ($group -eq 'E' -and ($result.group -ne 'E' -or !$result.guard.expected -or $result.stages.old.status -ne 'not-applicable')) { throw 'Group E must be an independent guarded new-install trial' }
        if ($result.status -ne 'failed') { throw 'Unsupported runner must fail' }
        if ($result.failure.stage -ne 'runner') { throw 'The runner failure stage must survive' }
        if ($result.stages.new.status -ne 'blocked' -or $result.stages.reopen.status -ne 'blocked') { throw 'Dependent launches must be blocked' }
        if ($result.guard.defaultProtection -ne 'unknown' -or $result.guard.exceptions -ne 'unknown') { throw 'Unverified protection and exceptions must stay unknown' }
        if ($result.failure.PSObject.Properties.Name -contains 'message') { throw 'Raw failure messages must not enter the public report' }
    }
    Write-Host 'PASS unsupported runner preserves failure and blocks dependent launches'
    foreach ($case in 'OldDll', 'Seed', 'GuardedSeed') {
        & $probe -Group $case
        $result = Get-Content (Join-Path $root 'gea-360-evidence/result.json') -Raw | ConvertFrom-Json
        if ($result.group -ne $case -or $result.failure.stage -ne 'runner') { throw 'Candidate checks require an isolated hosted VM' }
        if ($result.guard.expected -ne ($case -eq 'GuardedSeed')) { throw 'Wrong default protection expectation' }
        if ($result.stages.new.status -ne 'not-applicable' -or $result.stages.reopen.status -ne 'not-applicable') { throw 'Source checks cannot assert desktop acceptance' }
    }
} finally {
    Remove-Item -LiteralPath $root -Recurse -Force
}
