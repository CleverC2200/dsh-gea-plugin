$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '360-update.ps1')
$dir = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
$null = New-Item -ItemType Directory -Path $dir
try {
    $entry = '"C:\test\installer.exe" /S --gea-resume'
    $log = Join-Path $dir 'armed.log'
    if (Test-GeaRecoveryArmed $entry $entry $log) {throw 'registration-before-log'}
    Set-Content -LiteralPath $log '2026-12-18T04:28:54.4359013Z arm'
    if (Test-GeaRecoveryArmed $entry $entry $log) {throw 'incomplete-armed-record'}
    Add-Content -LiteralPath $log '2026-12-18T04:28:54.4359013Z armed'
    if ((Test-GeaRecoveryArmed 'another' $entry $log) -or !(Test-GeaRecoveryArmed $entry $entry $log)) {throw 'registration-and-arm-binding'}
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
            '2026-12-15T01:02:30.000Z legacy-restore-error inspect other conflict -2146232800',
            '2026-12-15T01:02:31.000Z legacy-restore-error publish main-exe access-denied 5',
            '2026-12-15T01:02:31.001Z legacy-restore-error publish main-exe access-denied win32 5',
            '2026-12-15T01:02:31.002Z legacy-restore-error archive other io hresult -2147024864',
            '2026-12-15T01:02:31.003Z legacy-restore-error write other io private 32',
            '2026-12-15T01:02:32.000Z legacy-restore-error private main-exe other 7',
            '2026-12-15T01:02:33.000Z legacy-restore-error marker token other 7',
            '2026-12-15T01:02:34.000Z legacy-restore-error cleanup none private 7',
            '2026-12-15T01:02:35.000Z legacy-restore-error archive other missing 2147483648',
            '2026-12-15T01:02:36.000Z legacy-restore-error archive other missing 5 secret',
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
    if ($failure.restoreErrors.Count -ne 4 -or $failure.restoreErrors[0].stage -ne 'inspect' -or
        $failure.restoreErrors[0].kind -ne 'conflict' -or $failure.restoreErrors[0].legacyCode -ne -2146232800 -or
        $failure.restoreErrors[1].target -ne 'main-exe' -or $failure.restoreErrors[1].legacyCode -ne 5 -or
        $failure.restoreErrors[1].ContainsKey('hresult') -or $failure.restoreErrors[2].win32 -ne 5 -or
        $failure.restoreErrors[2].ContainsKey('hresult') -or $failure.restoreErrors[3].hresult -ne -2147024864) { throw 'restore-details-missing' }
    if ($failure.restoreFailure -ne 'invalid-data') { throw 'restore-cause-missing' }
    & {
        $install = 'D:\GEA'
        $Baseline = '0.2.0-rc.2.20261125.2'
        $dir = node -p "require('node:fs').realpathSync(process.argv[1])" $dir
        $id = [guid]::NewGuid().ToString('N')
        $zip = Join-Path $dir "Synear-GEA-rollback-$id.zip"
        Set-Content $zip 'private archives are not extracted'
        $digest = (Get-FileHash $zip).Hash
        $marker = "$($candidate.version)|$install||$Baseline|$id|$digest|$digest|$digest"
        $report = @{stages=@{'build-updates'=@{candidates=@(@{version=$candidate.version;exeHash=$digest;asarHash=$digest})}}}
        function Get-ItemProperty { @{Active=$marker;RestoreRequired=$marker} }
        $observed = Get-GeaRollbackObservation $candidate.version $dir
        if (!$observed.restoreRequired -or !$observed.active -or !$observed.bound -or !$observed.present -or !$observed.digestMatches) { throw 'archive-not-confirmed' }
        if (($observed | ConvertTo-Json) -match "$id|$digest|private|GEA|recoverable") { throw 'unsafe-archive-record' }
        $report.stages['build-updates'].candidates[0].exeHash='b'*64
        if ((Get-GeaRollbackObservation $candidate.version $dir).bound) { throw 'foreign-archive-marker' }
        $report.stages['build-updates'].candidates[0].exeHash=$digest
        Set-Content $zip changed
        if ((Get-GeaRollbackObservation $candidate.version $dir).digestMatches -ne $false) { throw 'corrupt-archive-not-reported' }
        Remove-Item $zip
        if ((Get-GeaRollbackObservation $candidate.version $dir).present -ne $false) { throw 'absent-archive-not-reported' }
        $marker = $marker.Replace($id,'..\private')
        $untrusted = Get-GeaRollbackObservation $candidate.version $dir
        if ($untrusted.bound -or $null -ne $untrusted.present) { throw 'invalid-marker-used' }
        $marker = $null
        $absent = Get-GeaRollbackObservation $candidate.version $dir
        if ($absent.active -ne $false -or $null -ne $absent.present) { throw 'guessed-archive' }
    }
    $path = Join-Path $dir "Synear-GEA-$($candidate.version).log"
    $hash = 'a' * 64
    $null = New-Item -ItemType Directory -Path (Join-Path $dir $candidate.version)
    $manifest = Join-Path $dir $candidate.version 'inventory.txt'
    [IO.File]::WriteAllLines($manifest, [string[]]@('GEA_APPLICATION_MANIFEST_V1',"F$hash",'GEA Desktop.exe',"F$hash",'resources\app.asar',"F$hash",'resources\private file.dll',"F$hash",'libEGL.dll','END'), [Text.Encoding]::Unicode)
    $candidate.inventorySha256 = (Get-FileHash $manifest).Hash
    $candidate.exeHash = $candidate.asarHash = $hash
    $install = 'D:\GEA'
    Set-Content $path @(
        'MSI (s) (10:18): Note: 1: 2203 2: private 3: 5',
        'LastError = 0',
        'MSI (s) (10:18): Executing op: FileCopy(SourceName=private,DestName=GEA Desktop.exe)',
        'MSI (s) (10:18): Note: 1: 1310 2: 32 3: D:\GEA\resources\private file.dll 4: private',
        'Error 1310. Error attempting to create the destination file: D:\GEA\resources\app.asar. System error code: 5.',
        'MSI (s) (10:18): Note: 1: 1310 2: unknown 3: C:\Users\private\token.exe',
        'System error code: 999.',
        'MSI (s) (10:18): Executing op: Header(Signature=abc,Version=500,Format=1,Rollback=1)',
        'MSI (s) (10:18): Executing op: FileRemove(FileName=private.dll)',
        'Error 1310.Error writing to file: D:\GEA\GEA Desktop.exe. System error 112. Verify access.',
        'MSI (s) (10:18): Note: 1: 1310 2: 5 3: D:\GEA\unlisted.dll',
        'MSI (s) (10:18): Note: 1: 1310 2: 5 3: D:\GEA\..\private\app.asar'
    )
    $diagnosis = Get-GeaMsiObservation $path $recovery 99 $candidate
    $errors = $diagnosis.writeErrors
    if ($errors.Count -ne 6 -or $errors[0].line -ne 4 -or $errors[0].systemError -ne 32 -or $errors[0].target -ne 'dll' -or
        $errors[0].manifestLine -ne 7 -or $errors[0].precedingOperation -ne 'FileCopy' -or $errors[0].precedingTarget -ne 'main-exe' -or $errors[0].rollback) { throw 'numeric-1310-not-bound' }
    if ($errors[1].target -ne 'app-asar' -or $errors[1].systemError -ne 5 -or $errors[1].manifestLine -ne 5) { throw 'text-1310-not-bound' }
    if ($null -ne $errors[2].systemError -or $errors[2].target -ne 'unknown' -or $null -ne $errors[2].manifestLine) { throw 'unrelated-error-or-target-attributed' }
    if (!$errors[3].rollback -or $errors[3].systemError -ne 112 -or $errors[3].target -ne 'main-exe' -or $errors[3].precedingOperation -ne 'FileRemove') { throw 'rollback-error-missing' }
    if ($errors[4].manifestLine -or $errors[5].manifestLine -or $errors[5].target -ne 'unknown') { throw 'invalid-manifest-match' }
    if (($diagnosis | ConvertTo-Json -Depth 8) -match 'private|token|Users|D:|C:|unlisted|\.exe|\.dll|\.asar') { throw 'unsafe-msi-diagnosis' }
    Set-Content $path @(
        'Property(S): Rollback = 1',
        'MSI (s) (10:18): Executing op: Header(Signature=abc,Version=500,Format=1,Rollback=1)',
        'MSI (s) (10:18): Executing op: FileCopy(SourceName=private.dll)',
        'MSI (s) (10:18): Note: 1: 1310 2: 0 3: D:\GEA\resources\private file.dll',
        'MSI (s) (10:18): Rolling back action: private',
        'Rollback: private',
        'MSI (s) (10:18): Note: 1: 1310 2: 5 3: D:\GEA\resources\private file.dll'
    )
    $stages = Get-GeaMsiObservation $path $recovery 99 $candidate
    if ($stages.writeErrors[0].rollback -or !$stages.writeErrors[1].rollback -or
        $stages.rollbackStart.line -ne 5 -or $stages.rollbackStart.type -ne 'rolling-back-action') { throw 'rollback-misclassified' }
    if (($stages | ConvertTo-Json -Depth 8) -match 'private') { throw 'unsafe-rollback-marker' }
    if ($diagnosis.version -ne $candidate.version -or $diagnosis.inventorySha256 -ne $candidate.inventorySha256 -or
        $errors[0].relativePathSha256 -notmatch '^[a-f0-9]{64}$' -or $errors[0].publicDll -or $errors[4].relativePathSha256) { throw 'unverified-target-published' }
    Set-Content $path @(
        'MSI (s) (10:18): Note: 1: 1304 2: D:\GEA\resources\private file.dll 3: private',
        'Error 1304. Error writing to file: D:\GEA\GEA Desktop.exe. Verify that you have access to that directory.',
        'Error 1304. Error writing to file: D:\GEA\..\private.dll. Verify that you have access to that directory.',
        'Note: 1: 1304 2: C:\private\private.dll',
        'Note: 1: 1310 2: 0 3: D:\GEA\libEGL.dll'
    )
    $writer = [IO.File]::Open($path, [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite)
    try { $openLog = Get-GeaMsiObservation $path $recovery 99 $candidate } finally { $writer.Dispose() }
    $writes = $openLog.writeErrors
    if ($writes.Count -ne 5 -or $writes[0].code -ne 1304 -or $writes[0].manifestLine -ne 7 -or $null -ne $writes[0].systemError -or
        $writes[1].manifestLine -ne 3 -or $writes[1].target -ne 'main-exe' -or $writes[4].code -ne 1310 -or
        $writes[2].target -ne 'unknown' -or $writes[3].manifestLine -or ($writes | ConvertTo-Json -Depth 4) -match 'private|D:|C:') { throw 'open-msi-write-evidence' }
    Set-Content $path 'Note: 1: 1310 2: 0 3: D:\GEA\libEGL.dll'
    $valid = Get-GeaMsiObservation $path $recovery 99 $candidate
    if ($valid.writeErrors[0].publicDll -cne 'libEGL.dll' -or $valid.writeErrors[0].manifestLine -ne 9) { throw 'public-dll-not-bound' }
    foreach ($field in 'version','inventorySha256','exeHash','asarHash') {
        $other = $candidate.Clone()
        $other[$field] = if ($field -eq 'version') { '0.2.0-rc.2.20261215.902' } else { 'f'*64 }
        try { $null = Get-GeaMsiFileIndex $other; throw 'unbound-inventory-accepted' }
        catch { if ($_.Exception.Message -ne 'invalid-candidate-inventory') { throw } }
        $invalid = Get-GeaMsiObservation $path $recovery 99 $other
        if ($invalid.inventorySha256 -or $invalid.writeErrors[0].publicDll -or $invalid.writeErrors[0].manifestLine -or
            $invalid.writeErrors[0].target -ne 'dll') { throw 'misattributed-inventory' }
    }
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

& {
    $temp = [IO.Directory]::CreateTempSubdirectory('gea-native-').FullName
    try {
        $module = Join-Path $PSScriptRoot '360-native.mjs'
        $script = @'
import {join} from "node:path";
import {writeFile,appendFile,mkdir} from "node:fs/promises";
import {createHash} from "node:crypto";
import {pathToFileURL} from 'node:url';
const {observeNativeInstaller} = await import(pathToFileURL(process.argv[1]));
const temp = process.argv[2];
const version = "0.2.0-rc.2.20261215.927";
const log = join(temp,"Synear-GEA-"+version+".log");
const recovery = join(temp,"Synear-GEA-"+version+"-recovery.log");
const results = {};
const next = "0.2.0-rc.2.20261215.930";
const candidates = [];
for (const [index, v] of [version,next].entries()) {
  const dir = join(temp,"gea-updates",v);
  await mkdir(dir,{recursive:true});
  const exeHash=(index?"c":"a").repeat(64);
  const asarHash="e".repeat(64);
  const bytes=Buffer.from(["GEA_APPLICATION_MANIFEST_V1","F"+exeHash,"GEA Desktop.exe","F"+asarHash,"resources\\app.asar","END",""].join("\r\n"),"utf16le");
  await writeFile(join(dir,"inventory.txt"),bytes);
  candidates.push({version:v,exeHash,asarHash,inventorySha256:createHash("sha256").update(bytes).digest("hex")});
}
const run = (phase, action) => observeNativeInstaller(results,phase,phase==="second"?next:version,{...process.env,TEMP:temp,TMP:temp,RUNNER_TEMP:temp,GEA_TEST_INVENTORIES:JSON.stringify(candidates)},action);
await writeFile(log,"MainEngineThread is returning 1311\n");
await writeFile(recovery,"2026-12-15T11:52:00.000Z legacy-restore-failed\n");
await run("first",async()=>{
  await writeFile(log,"Note: 1: 1310 2: 5 3: D:\\GEA\\GEA Desktop.exe\nMainEngineThread is returning 1603\n");
  await appendFile(recovery,"2026-12-15T11:54:00.000Z legacy-restore-verified\n2026-12-15T11:54:01.000Z previous-window\n");
});
const failure = Error("native failure");
let thrown=false;
try { await run("repair",async()=>{throw failure}) }
catch (error) { if (error!==failure) throw error; thrown=true; }
if (!thrown) throw Error('original-failure-lost');
await run("second",async()=>{
  await writeFile(join(temp,"Synear-GEA-"+next+".log"),"MainEngineThread is returning 0\n");
  await writeFile(join(temp,"Synear-GEA-"+next+"-recovery.log"),"2026-12-15T11:55:00.000Z update-window\n");
});
console.log(JSON.stringify(results));
'@
        $value = node --input-type=module -e $script $module $temp
        if ($LASTEXITCODE) { throw 'native-observation-failed' }
        $data = $value | ConvertFrom-Json
        if (($data.first.returnCodes -join ',') -ne '1603' -or $data.first.writeErrors[0].systemError -ne 5 -or
            ($data.first.recovery -join ',') -ne 'legacy-restore-verified,previous-window') { throw 'first-hop-unbound' }
        if ($data.repair.status -ne 'unknown' -or $data.repair.recovery.Count -or $data.repair.returnCodes.Count) { throw 'stale-repair-log' }
        if (($data.second.returnCodes -join ',') -ne '0' -or ($data.second.recovery -join ',') -ne 'update-window') { throw 'second-hop-unbound' }
        if (!$data.first.inventorySha256 -or !$data.second.inventorySha256 -or $data.first.inventorySha256 -eq $data.second.inventorySha256 -or
            $data.first.writeErrors[0].manifestLine -ne 3 -or $data.first.version -eq $data.second.version) { throw 'native-inventory-not-bound' }
        if ($value -match 'native failure|gea-native-|restore-failed|D:|1311') { throw 'unsafe-native-observation' }
    } finally {
        [IO.Directory]::Delete($temp,$true)
    }
}
