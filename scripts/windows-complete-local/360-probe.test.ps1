$ErrorActionPreference = 'Stop'
$probe = Join-Path $PSScriptRoot '360-probe.ps1'
$root = Join-Path ([IO.Path]::GetTempPath()) ('gea-probe-test-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $root | Out-Null
try {
    $env:RUNNER_TEMP = $root
    $env:GITHUB_ACTIONS = 'false'
    foreach ($group in @('D', 'E')) {
        & $probe -Group $group
        $result = Get-Content (Join-Path $root 'gea-360-evidence/result.json') -Raw | ConvertFrom-Json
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
