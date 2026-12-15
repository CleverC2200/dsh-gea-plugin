param(
    [Parameter(Mandatory)][ValidateSet('Start','Worker','Wait','Continue','Finish')][string]$Operation,
    [ValidateSet('prepared','verified','returned','ready','launched','installed','reopened','minute1','minute2','minute3','minute4','minute5')][string]$Phase
)

$ErrorActionPreference = 'Stop'
$directory = Join-Path $env:RUNNER_TEMP 'gea-checkpoints'
$exitFile = Join-Path $directory 'exit'
$stateFile = Join-Path $directory 'worker.json'
if ($Operation -eq 'Start') {
    $null = New-Item -Type Directory -Path $directory
    $process = Start-Process -FilePath (Join-Path $PSHOME $(if ($IsWindows) { 'pwsh.exe' } else { 'pwsh' })) -ArgumentList "-NoProfile -NonInteractive -File `"$PSCommandPath`" Worker" -PassThru -RedirectStandardOutput "$directory/worker.out" -RedirectStandardError "$directory/worker.err"
    $minutes = if ($env:GEA_GUARD_ONLY -eq 'true') { 19 } else { 44 }
    @{id=$process.Id; limit=[datetime]::UtcNow.AddMinutes($minutes).Ticks} | ConvertTo-Json | Set-Content -LiteralPath $stateFile
    return
}
if ($Operation -eq 'Worker') {
    $script = Join-Path $PSScriptRoot '360-probe.ps1'
    if ($env:GEA_GUARD_ONLY -eq 'true') {
        & $script -Checkpoints -GuardOnly -Group $env:GEA_SIGNED_GROUP
    } else {
        & $script -Checkpoints -Candidate -Qualification -Group $env:GEA_SIGNED_GROUP -Baseline $env:GEA_SIGNED_BASELINE
    }
    [IO.File]::WriteAllText("$exitFile.tmp", [string][int]$LASTEXITCODE)
    Move-Item -LiteralPath "$exitFile.tmp" -Destination $exitFile
    exit $LASTEXITCODE
}
if ($Operation -ne 'Finish' -and !$Phase) { throw 'checkpoint-required' }
$path = Join-Path $directory "$Phase.json"
if ($Operation -eq 'Continue') {
    if (!(Test-Path -LiteralPath $path)) { throw 'checkpoint-missing' }
    $null = New-Item -Type File -Path (Join-Path $directory "$Phase.done")
    return
}
$worker = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
while (!(Test-Path -LiteralPath $exitFile)) {
    if ($Operation -eq 'Wait' -and (Test-Path -LiteralPath $path)) { return }
    if ([datetime]::UtcNow.Ticks -ge $worker.limit) { throw 'probe-timeout' }
    if (!(Get-Process -Id $worker.id -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 500
}
if ($Operation -eq 'Wait') {
    if (Test-Path -LiteralPath $path) { return }
    throw 'probe-exited-before-checkpoint'
}
$result = Get-Content -LiteralPath (Join-Path $env:RUNNER_TEMP 'gea-360-evidence/result.json') -Raw | ConvertFrom-Json
$complete = if ($env:GEA_GUARD_ONLY -eq 'true') {
    $result.scope -eq 'guard-only' -and $result.status -eq 'observed'
} else {
    $result.scope -eq 'execution' -and $result.status -eq 'partial' -and $result.execution.status -eq 'passed'
}
if (!$complete -or !$result.completedUtc -or !(Test-Path -LiteralPath $exitFile) -or [IO.File]::ReadAllText($exitFile) -ne '0') { throw 'probe-execution-failed' }
