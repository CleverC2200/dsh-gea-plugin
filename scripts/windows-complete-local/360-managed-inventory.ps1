$ErrorActionPreference='Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$IsWindows -or $env:CASE -ne 'rollback' -or
    $env:GITHUB_REF_NAME -ne 'codex/gea-360-signed-1215' -or $env:GITHUB_REPOSITORY -ne 'CleverC2200/dsh-gea-plugin' -or
    $env:GITHUB_EVENT_NAME -ne 'workflow_dispatch' -or $env:GITHUB_ACTOR -ne 'CleverC2200') { throw 'Isolated inventory runner required' }
$script:inventoryPhase='preflight'
$script:inventoryCode=0
$script:inventoryFailureRecorded=$false
$script:inventoryClock=[Diagnostics.Stopwatch]::StartNew()
$script:receipt=$null
function WriteInventoryEvent([string]$status,[string]$reason) {
    $data=[ordered]@{status=$status;phase=$script:inventoryPhase;reason=$reason;nativeCode=$script:inventoryCode;count=15000;elapsedMs=$script:inventoryClock.ElapsedMilliseconds;scope='real-test-msi-equivalent-inventory'}
    if ($script:receipt) {
        $data.inventoryBytes=[int]$script:receipt.inventoryBytes
        $data.inventorySha256=[string]$script:receipt.inventorySha256
    }
    $line=[ordered]@{time=[datetime]::UtcNow.ToString('o');action='native-large-managed-inventory';data=$data} | ConvertTo-Json -Compress
    Write-Host $line
    Add-Content -LiteralPath (Join-Path $PWD 'resume.jsonl') -Value $line
}
function StopInventoryFixture([string]$reason,[int]$code=0,[string]$status='failed') {
    $script:inventoryCode=$code
    WriteInventoryEvent $status $reason
    $script:inventoryFailureRecorded=$true
    throw 'Native inventory fixture failed; see safe JSONL event'
}
trap {
    if (!$script:inventoryFailureRecorded) { WriteInventoryEvent failed unhandled-fixture-error }
    throw 'Native inventory fixture stopped; no raw diagnostic output is exported'
}
$root=Join-Path $env:RUNNER_TEMP 'gea-native-managed-inventory'
if (Test-Path $root) { StopInventoryFixture occupied-fixture }
$installer='HKCU:\Software\Synear GEA\Installer'
$protectedKeys=@($installer,'HKCU:\Software\Synear GEA\InstallerRollback','HKCU:\Software\Synear GEA\PendingUpdate',
    'HKCU:\Software\6a6743eb-e8a2-51c1-bd58-37428caebe5c',
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\6a6743eb-e8a2-51c1-bd58-37428caebe5c')
$protectedLinks=@((Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Synear GEA.lnk'),
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'Synear GEA.lnk'))
foreach($path in @($protectedKeys)+@($protectedLinks)) { if (Test-Path $path) { StopInventoryFixture occupied-user-state } }
$null=New-Item -Type Directory $root
$target=Join-Path $root 'installed'
$seed=Join-Path $root 'seed.exe'
$driver=Join-Path $root 'inventory-driver.exe'
$compiler=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$seedSource=Join-Path $root 'seed.cs'
[IO.File]::WriteAllText($seedSource,'public static class Seed { public static int Main() { return 0; } }')
& $compiler /nologo /langversion:5 /platform:x64 /target:exe /out:$seed $seedSource *> (Join-Path $root 'seed-compile.log')
if ($LASTEXITCODE) { StopInventoryFixture seed-compile-failed $LASTEXITCODE }
& $compiler /nologo /langversion:5 /platform:x64 /target:exe /out:$driver /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll (Join-Path $PSScriptRoot '360-managed-inventory-driver.cs') (Join-Path $PSScriptRoot '../../desktop/build/ManagedInstallation.cs') (Join-Path $PSScriptRoot '../../desktop/build/RollbackFiles.cs') *> (Join-Path $root 'driver-compile.log')
if ($LASTEXITCODE) { StopInventoryFixture driver-compile-failed $LASTEXITCODE }
& $driver clean $target unused 15000 0 unused *> (Join-Path $root 'preflight.driver.log')
if ($LASTEXITCODE) { StopInventoryFixture occupied-products $LASTEXITCODE }
WriteInventoryEvent passed preconditions-clean
$script:inventoryPhase='build'
node "$PSScriptRoot/360-managed-inventory.mjs" (Join-Path $PWD 'runtime') $root $seed *> (Join-Path $root 'build.log')
if ($LASTEXITCODE) { StopInventoryFixture msi-build-failed $LASTEXITCODE }
$candidateReceipt=Get-Content -Raw (Join-Path $root 'fixture.json') | ConvertFrom-Json
if ($candidateReceipt.count -ne 15000 -or $candidateReceipt.inventoryBytes -lt 1000000 -or
    $candidateReceipt.inventoryBytes -gt 33554432 -or $candidateReceipt.inventorySha256 -cnotmatch '^[a-f0-9]{64}$' -or
    $candidateReceipt.msi -ne (Join-Path $root 'managed-inventory-fixture.msi')) { StopInventoryFixture fixture-identity-mismatch }
$script:receipt=$candidateReceipt
WriteInventoryEvent passed fixture-built
$installed=$false
$resolved=$true
$stopwatch=[Diagnostics.Stopwatch]::StartNew()
function InvokeInventoryMsi([string]$action,[string]$log) {
    $arguments=if($action -eq 'install') { "/i `"$($receipt.msi)`" /qn /norestart ALLUSERS=2 MSIINSTALLPERUSER=1 GEA_FRESH=1 APPLICATIONFOLDER=`"$target`" /L*v `"$log`"" } else { "/x `"$($receipt.msi)`" /qn /norestart APPLICATIONFOLDER=`"$target`" /L*v `"$log`"" }
    $task=Start-Process msiexec.exe -ArgumentList $arguments -PassThru
    if (!$task.WaitForExit(180000)) { $script:resolved=$false; StopInventoryFixture msi-timeout -1 unknown }
    if ($task.ExitCode -ne 0) { StopInventoryFixture unexpected-msi-result $task.ExitCode }
}
function InvokeInventoryDriver([string]$name) {
    $output=Join-Path $root ($name+'.driver.log')
    $errorLog=Join-Path $root ($name+'.driver-errors.log')
    $arguments="verify `"$target`" $($receipt.version) $($receipt.count) $($receipt.inventoryBytes) $($receipt.inventorySha256)"
    $task=Start-Process $driver -ArgumentList $arguments -RedirectStandardOutput $output -RedirectStandardError $errorLog -PassThru
    if (!$task.WaitForExit(120000)) { $script:resolved=$false; StopInventoryFixture reader-timeout -1 unknown }
    $script:inventoryCode=$task.ExitCode
    return $task.ExitCode
}
try {
    $installed=$true
    $script:inventoryPhase='install'
    InvokeInventoryMsi install (Join-Path $root 'install.log')
    WriteInventoryEvent passed installed
    $script:inventoryPhase='intact'
    if ((InvokeInventoryDriver intact) -ne 0) { StopInventoryFixture intact-inventory-rejected $script:inventoryCode }
    WriteInventoryEvent passed cache-and-files-verified
    $file=Join-Path $target 'old-managed-only.dll'
    $bytes=[IO.File]::ReadAllBytes($file)
    if ([Text.Encoding]::UTF8.GetString($bytes) -cne 'managed predecessor') { StopInventoryFixture old-only-fixture-mismatch }
    $metadata=Get-Item -LiteralPath $file
    $attributes=$metadata.Attributes
    $timestamp=$metadata.LastWriteTimeUtc
    $changed=[byte[]]$bytes.Clone()
    $changed[0]=$changed[0]-bxor 1
    try {
        [IO.File]::SetAttributes($file,($attributes-band (-bnot [IO.FileAttributes]::ReadOnly)))
        [IO.File]::WriteAllBytes($file,$changed)
        [IO.File]::SetLastWriteTimeUtc($file,$timestamp)
        [IO.File]::SetAttributes($file,$attributes)
        $script:inventoryPhase='tampered'
        $rejected=InvokeInventoryDriver tampered
        if ($rejected -ne 1603 -or [Convert]::ToBase64String([IO.File]::ReadAllBytes($file)) -cne [Convert]::ToBase64String($changed)) { StopInventoryFixture tampering-not-rejected $rejected }
        WriteInventoryEvent passed same-length-tampering-rejected
    } finally {
        [IO.File]::SetAttributes($file,($attributes-band (-bnot [IO.FileAttributes]::ReadOnly)))
        try { [IO.File]::WriteAllBytes($file,$bytes); [IO.File]::SetLastWriteTimeUtc($file,$timestamp) }
        finally { [IO.File]::SetAttributes($file,$attributes) }
    }
    $script:inventoryPhase='restored'
    if ((InvokeInventoryDriver restored) -ne 0) { StopInventoryFixture restored-inventory-rejected $script:inventoryCode }
    WriteInventoryEvent passed trusted-fixture-restored
} catch {
    if (!$script:inventoryFailureRecorded) { WriteInventoryEvent failed unhandled-fixture-error; $script:inventoryFailureRecorded=$true }
    throw 'Native inventory validation failed; see safe JSONL event'
} finally {
    if ($installed -and $resolved) {
        $script:inventoryPhase='uninstall'
        InvokeInventoryMsi uninstall (Join-Path $root 'uninstall.log')
        $script:inventoryCode=0
        WriteInventoryEvent passed uninstalled
    }
}
$script:inventoryPhase='clean'
& $driver clean $target $receipt.version $receipt.count $receipt.inventoryBytes $receipt.inventorySha256 *> (Join-Path $root 'clean.driver.log')
$remainingFiles=if (Test-Path $target) { @(Get-ChildItem -LiteralPath $target -File -Recurse).Count } else { 0 }
if ($LASTEXITCODE -or $remainingFiles -ne 0 -or (Test-Path $installer) -or (Test-Path (Join-Path $target 'GEA Desktop.exe')) -or
    (Test-Path (Join-Path $target 'old-managed-only.dll'))) { StopInventoryFixture uninstall-not-clean $LASTEXITCODE }
foreach($path in @($protectedKeys)+@($protectedLinks)) { if (Test-Path $path) { StopInventoryFixture user-state-not-clean } }
$script:inventoryCode=0
WriteInventoryEvent passed products-and-user-state-clean
$script:inventoryPhase='complete'
WriteInventoryEvent passed verified
