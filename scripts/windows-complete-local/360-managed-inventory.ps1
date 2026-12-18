$ErrorActionPreference='Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$IsWindows -or $env:CASE -ne 'rollback' -or
    $env:GITHUB_REF_NAME -ne 'codex/gea-360-signed-1215' -or $env:GITHUB_REPOSITORY -ne 'CleverC2200/dsh-gea-plugin' -or
    $env:GITHUB_EVENT_NAME -ne 'workflow_dispatch' -or $env:GITHUB_ACTOR -ne 'CleverC2200') { throw 'Isolated inventory runner required' }
$root=Join-Path $env:RUNNER_TEMP 'gea-native-managed-inventory'
if (Test-Path $root) { throw 'Inventory fixture occupied' }
$installer='HKCU:\Software\Synear GEA\Installer'
$protectedKeys=@($installer,'HKCU:\Software\Synear GEA\InstallerRollback','HKCU:\Software\Synear GEA\PendingUpdate',
    'HKCU:\Software\6a6743eb-e8a2-51c1-bd58-37428caebe5c',
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\6a6743eb-e8a2-51c1-bd58-37428caebe5c')
$protectedLinks=@((Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Synear GEA.lnk'),
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'Synear GEA.lnk'))
foreach($path in @($protectedKeys)+@($protectedLinks)) { if (Test-Path $path) { throw 'Existing GEA user state must remain untouched' } }
$null=New-Item -Type Directory $root
$target=Join-Path $root 'installed'
$seed=Join-Path $root 'seed.exe'
$driver=Join-Path $root 'inventory-driver.exe'
$compiler=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$seedSource=Join-Path $root 'seed.cs'
[IO.File]::WriteAllText($seedSource,'public static class Seed { public static int Main() { return 0; } }')
& $compiler /nologo /langversion:5 /platform:x64 /target:exe /out:$seed $seedSource
if ($LASTEXITCODE) { throw 'Inventory seed compile failed' }
& $compiler /nologo /langversion:5 /platform:x64 /target:exe /out:$driver /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll (Join-Path $PSScriptRoot '360-managed-inventory-driver.cs') (Join-Path $PSScriptRoot '../../desktop/build/ManagedInstallation.cs') (Join-Path $PSScriptRoot '../../desktop/build/RollbackFiles.cs')
if ($LASTEXITCODE) { throw 'Inventory driver compile failed' }
& $driver clean $target unused 15000 0 unused
if ($LASTEXITCODE) { throw 'Related products already occupied' }
node "$PSScriptRoot/360-managed-inventory.mjs" (Join-Path $PWD 'runtime') $root $seed
if ($LASTEXITCODE) { throw 'Inventory MSI build failed' }
$receipt=Get-Content -Raw (Join-Path $root 'fixture.json') | ConvertFrom-Json
if ($receipt.count -ne 15000 -or $receipt.inventoryBytes -lt 1000000 -or
    $receipt.msi -ne (Join-Path $root 'managed-inventory-fixture.msi')) { throw 'Inventory fixture identity mismatch' }
$installed=$false
$resolved=$true
$stopwatch=[Diagnostics.Stopwatch]::StartNew()
function InvokeInventoryMsi([string]$action,[string]$log) {
    $arguments=if($action -eq 'install') { "/i `"$($receipt.msi)`" /qn /norestart ALLUSERS=2 MSIINSTALLPERUSER=1 GEA_FRESH=1 APPLICATIONFOLDER=`"$target`" /L*v `"$log`"" } else { "/x `"$($receipt.msi)`" /qn /norestart APPLICATIONFOLDER=`"$target`" /L*v `"$log`"" }
    $task=Start-Process msiexec.exe -ArgumentList $arguments -PassThru
    if (!$task.WaitForExit(180000)) { $script:resolved=$false; throw 'Inventory MSI still active; retain all fixture materials' }
    if ($task.ExitCode -ne 0) { throw "Inventory MSI $action failed code $($task.ExitCode)" }
}
function InvokeInventoryDriver([string]$name) {
    $output=Join-Path $root ($name+'.driver.log')
    $errorLog=Join-Path $root ($name+'.driver-errors.log')
    $arguments="verify `"$target`" $($receipt.version) $($receipt.count) $($receipt.inventoryBytes) $($receipt.inventorySha256)"
    $task=Start-Process $driver -ArgumentList $arguments -RedirectStandardOutput $output -RedirectStandardError $errorLog -PassThru
    if (!$task.WaitForExit(120000)) { $script:resolved=$false; throw 'Inventory reader still active; retain fixture materials' }
    Write-Host ([IO.File]::ReadAllText($output))
    return $task.ExitCode
}
try {
    $installed=$true
    InvokeInventoryMsi install (Join-Path $root 'install.log')
    if ((InvokeInventoryDriver intact) -ne 0) { throw 'Production Files rejected intact cached 15000-file inventory' }
    $file=Join-Path $target 'old-managed-only.dll'
    $bytes=[IO.File]::ReadAllBytes($file)
    if ([Text.Encoding]::UTF8.GetString($bytes) -cne 'managed predecessor') { throw 'Unexpected old-only fixture bytes' }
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
        $rejected=InvokeInventoryDriver tampered
        if ($rejected -ne 1603 -or [Convert]::ToBase64String([IO.File]::ReadAllBytes($file)) -cne [Convert]::ToBase64String($changed)) { throw 'Production Files accepted or overwrote same-length old DLL tampering' }
    } finally {
        [IO.File]::SetAttributes($file,($attributes-band (-bnot [IO.FileAttributes]::ReadOnly)))
        try { [IO.File]::WriteAllBytes($file,$bytes); [IO.File]::SetLastWriteTimeUtc($file,$timestamp) }
        finally { [IO.File]::SetAttributes($file,$attributes) }
    }
    if ((InvokeInventoryDriver restored) -ne 0) { throw 'Production Files could not verify restored trusted fixture' }
} finally {
    if ($installed -and $resolved) { InvokeInventoryMsi uninstall (Join-Path $root 'uninstall.log') }
}
& $driver clean $target $receipt.version $receipt.count $receipt.inventoryBytes $receipt.inventorySha256
if ($LASTEXITCODE -or (Test-Path $installer) -or (Test-Path (Join-Path $target 'GEA Desktop.exe')) -or
    (Test-Path (Join-Path $target 'old-managed-only.dll'))) { throw 'Inventory fixture did not leave registration and managed files clean' }
foreach($path in @($protectedKeys)+@($protectedLinks)) { if (Test-Path $path) { throw 'Inventory fixture left user state occupied' } }
$record=[ordered]@{time=[datetime]::UtcNow.ToString('o');action='native-large-managed-inventory';data=@{status='passed';count=$receipt.count;inventoryBytes=$receipt.inventoryBytes;inventorySha256=$receipt.inventorySha256;elapsedMs=$stopwatch.ElapsedMilliseconds;cachedStreamVerified=$true;productionFilesVerified=$true;sameLengthTamperingRejected=$true;trustedFixtureRestored=$true;nativeUninstallVerified=$true;scope='real-test-msi-equivalent-inventory-not-production-package'}}
$line=$record | ConvertTo-Json -Compress
Write-Host $line
Add-Content -LiteralPath (Join-Path $PWD 'resume.jsonl') -Value $line
