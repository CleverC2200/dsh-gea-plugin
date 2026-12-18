$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '360-standard-user.ps1')
$tempRoot=if($IsMacOS){'/private/tmp'}else{[IO.Path]::GetTempPath()}
$root = Join-Path $tempRoot ('gea-standard-user-test-' + [guid]::NewGuid())
$env:GEA_STANDARD_TEST_SENTINEL = 'unchanged'
$result = Invoke-GeaStandardUserCase -CaseRoot $root -OldTarget $root -CandidateSource "$root/missing.exe" -ExpectedVersion 'fixture' -Manifest "$root/missing.txt" -DesktopShortcut "$root/desktop.lnk" -ProgramsShortcut "$root/programs.lnk" -SyntheticUser
if ($result.status -ne 'blocked' -or $result.reason -ne 'dedicated-unsigned-runner-required') { throw 'Unsupported hosts must be blocked before environment mutation' }
if (Test-Path -LiteralPath $root) { throw 'Admission failure must not create a case directory' }
if ($env:GEA_STANDARD_TEST_SENTINEL -ne 'unchanged') { throw 'Admission must preserve environment' }
Write-Host 'PASS untrusted host refuses account creation, installation and filesystem changes'
$null=New-Item -ItemType Directory -Path $root
try {
    [IO.File]::WriteAllText((Join-Path $root 'owned.dll'),'abc')
    $manifest=Join-Path $root 'inventory.txt'
    $lines="GEA_APPLICATION_MANIFEST_V1`r`nFba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad`r`nowned.dll`r`nEND`r`n"
    [IO.File]::WriteAllText($manifest,$lines,[Text.Encoding]::Unicode)
    if ((Measure-GeaStandardManifest $root $manifest).status-ne 'matched') { throw 'Literal known-good SHA must match' }
    [IO.File]::WriteAllText((Join-Path $root 'owned.dll'),'abd')
    if ((Measure-GeaStandardManifest $root $manifest).status-ne 'mismatch') { throw 'Same-length corruption must be detected' }
    [IO.File]::WriteAllText($manifest,($lines.Replace('owned.dll','../outside.dll')),[Text.Encoding]::Unicode)
    if ((Measure-GeaStandardManifest $root $manifest).status-ne 'invalid') { throw 'Inventory must not escape installation root' }
    [IO.File]::WriteAllText($manifest,$lines,[Text.Encoding]::Unicode)
    $alias=$root+'-link'
    $null=New-Item -ItemType SymbolicLink -Path $alias -Target $root
    try {
        if ((Measure-GeaStandardManifest $alias $manifest).status-ne 'invalid') { throw 'A linked installation root is not a trusted file inventory' }
    } finally { Remove-Item -LiteralPath $alias -Force }
    Write-Host 'PASS full manifest detects same-length corruption and rejects escaping paths'
} finally { Remove-Item -LiteralPath $root -Recurse -Force }
$projection=Get-GeaStandardPublicEvidence @{status='unknown';windowHost=@{processes=@(@{path='C:\Users\secret\GEA.exe';pid=42})};registration=@{private='secret'};baseline=@{target='C:\Users\secret\GEA'};newTarget='C:\Users\secret\new'}
if (($projection | ConvertTo-Json -Depth 10) -match 'secret|C:\\Users') { throw 'Private path leaked into public projection' }
Write-Output 'PASS standard-user public evidence omits profile and private paths'
$boot=Read-GeaStandardBootEvidence -OutputText @'
private C:\Users\secret
GEA_T6_BOOT {"stage":"entered","status":"passed","path":"C:\\Users\\secret"}
GEA_T6_BOOT {"stage":"request-read","status":"failed","errorType":"ItemNotFoundException","errorCode":-2146233087}
GEA_T6_BOOT {"stage":"credential-secret","status":"failed","message":"secret"}
'@ -ErrorText 'secret Access is denied C:\Users\secret' -WorkerExit 1
if($boot.workerExit-ne 1 -or $boot.stages.Count-ne 2 -or $boot.stages[-1].stage-ne 'request-read' -or ($boot | ConvertTo-Json -Depth 8)-match 'secret|C:\\Users') { throw 'Boot evidence did not retain only allowed stage and exception metadata' }
Write-Output 'PASS startup evidence is classified without private stdout or stderr'
$missingRequest=Join-Path ([IO.Path]::GetTempPath()) ('gea-absent-request-'+[guid]::NewGuid().ToString('N')+'.json')
$executable=Join-Path $PSHOME $(if($IsWindows){'pwsh.exe'}else{'pwsh'})
$startupOutput=(& $executable -NoProfile -File "$PSScriptRoot/360-standard-user.ps1" -ChildRequest $missingRequest 2>&1 | Out-String)
$startupCode=$LASTEXITCODE
$startupReceipt=Read-GeaStandardBootEvidence -OutputText $startupOutput -WorkerExit $startupCode
if($startupCode-ne 1 -or $startupReceipt.stages.Count-ne 2 -or $startupReceipt.stages[-1].stage-ne 'request-read' -or $startupReceipt.stages[-1].status-ne 'failed' -or $startupOutput.Contains($missingRequest)) { throw 'Actual child request failure was not classified without disclosing its path' }
Write-Output 'PASS actual child process reports request-read failure and exit code without raw exception or path'
$observerFailure=@{status='failed';reason='standard-user-observation-failed';wrapper=@{pid=42;exited=$false};pending=$null;installation=@{baseline='settled';candidate='starting';terminalVerified=$false}}
$decision=Get-GeaStandardCleanupDecision -Evidence $observerFailure -ObserverLaunched $true -ObserverExited $true -ReceiptVerified $true
if($decision.remove) { throw 'Exited observer incorrectly permits removing an unresolved wrapper identity' }
$observerFailure.wrapper.exited=$true
$observerFailure.wrapper.exitCode=0
if((Get-GeaStandardCleanupDecision -Evidence $observerFailure -ObserverLaunched $true -ObserverExited $true -ReceiptVerified $true).remove) { throw 'Wrapper exit alone cannot replace missing installer terminal verification' }
$confirmed=@{status='passed';wrapper=@{exited=$true;exitCode=0};pending=@{exists=$false;activeWorker=$null;runOncePresent=$false};installation=@{baseline='settled';candidate='settled';terminalVerified=$true}}
if(!(Get-GeaStandardCleanupDecision -Evidence $confirmed -ObserverLaunched $true -ObserverExited $true -ReceiptVerified $true).remove) { throw 'Verified normal terminal state should permit synthetic-account removal' }
foreach($change in @('missing-receipt','pending','missing-phase','active-worker','observer-pending','runonce-pending')) {
    $case=@{status='passed';wrapper=@{exited=$true;exitCode=0};pending=@{exists=$false;activeWorker=$null;runOncePresent=$false};installation=@{baseline='settled';candidate='settled';terminalVerified=$true}}
    if($change-eq 'runonce-pending'){$case.pending.runOncePresent=$true}
    if($change-eq 'pending'){$case.pending.exists=$true}
    if($change-eq 'missing-phase'){$case.Remove('installation')}
    if($change-eq 'active-worker'){$case.pending.activeWorker='42|123'}
    if((Get-GeaStandardCleanupDecision -Evidence $case -ObserverLaunched $true -ObserverExited ($change-ne 'observer-pending') -ReceiptVerified ($change-ne 'missing-receipt')).remove) { throw "Unknown cleanup state was treated as completed: $change" }
}
if(!(Get-GeaStandardCleanupDecision -Evidence @{} -ObserverLaunched $false -ObserverExited $false -ReceiptVerified $false).remove) { throw 'Account before any process launch can be reclaimed' }
$notStarted=@{installation=@{baseline='not-started';candidate='not-started';terminalVerified=$false}}
if(!(Get-GeaStandardCleanupDecision -Evidence $notStarted -ObserverLaunched $true -ObserverExited $true -ReceiptVerified $true).remove) { throw 'Verified no-install receipt should permit cleanup' }
Write-Output 'PASS synthetic cleanup retains unresolved wrappers, missing observations and active workers; only verified terminal or no-start permits cleanup'
$environmentRoot=Join-Path ([IO.Path]::GetTempPath()) ('gea clean user env '+[guid]::NewGuid().ToString('N'))
$null=New-Item -Type Directory $environmentRoot
try {
    $probe=Join-Path $environmentRoot 'probe worker.ps1'
    [IO.File]::WriteAllText($probe,'[Console]::WriteLine(($env:USERPROFILE -eq "native-profile") -and ($env:LOCALAPPDATA -eq "native-local") -and ($env:TEMP -eq "native-temp") -and ($env:GITHUB_SHA -eq "case-sha") -and !$env:GITHUB_TOKEN -and !$env:UNRELATED_PARENT_VALUE -and ($args[1] -eq "probe input with spaces"))')
    $native=@{USERPROFILE='native-profile';LOCALAPPDATA='native-local';TEMP='native-temp';TMP='native-temp';PATH=$env:PATH}
    $polluted=@{USERPROFILE='runner-profile';LOCALAPPDATA='runner-local';TEMP='runner-temp';GITHUB_SHA='case-sha';GITHUB_TOKEN='secret';UNRELATED_PARENT_VALUE='secret'}
    $plan=New-GeaStandardChildStartInfo -Executable $executable -Script $probe -Request 'probe input with spaces' -WorkingDirectory $environmentRoot -UserEnvironment $native -ParentEnvironment $polluted
    $worker=[Diagnostics.Process]::Start($plan)
    $output=$worker.StandardOutput.ReadToEnd()
    if(!$worker.WaitForExit(10000) -or $worker.ExitCode-ne 0 -or $output.Trim()-cne 'True') { throw 'Fresh user process inherited runner profile or unrelated credentials' }
    $worker.Dispose()
    Write-Output 'PASS actual fresh worker uses native-user environment and explicit case metadata, excluding polluted profile and credentials'
} finally { Remove-Item -LiteralPath $environmentRoot -Recurse -Force }
$hiddenRoot=Join-Path $tempRoot ('gea-hidden-profile-'+[guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path (Join-Path $hiddenRoot '.AppData/Local/fixture') -Force
try {
    $hidden=Join-Path $hiddenRoot '.AppData'
    if($IsWindows) { [IO.File]::SetAttributes($hidden,[IO.FileAttributes]::Hidden) }
    $legacyLookupFailed=$false
    try { $null=Get-Item -LiteralPath $hidden -ErrorAction Stop } catch { $legacyLookupFailed=$true }
    if(!(Test-GeaStandardPhysicalTree (Join-Path $hidden 'Local/fixture'))) { throw 'A real hidden profile ancestor is not a link and must remain traversable' }
    $link=$hiddenRoot+'-alias'
    $null=New-Item -ItemType SymbolicLink -Path $link -Target $hiddenRoot
    try {
        $rejected=$false
        try { $null=Test-GeaStandardPhysicalTree (Join-Path $link '.AppData/Local/fixture') } catch { $rejected=$true }
        if(!$rejected) { throw 'Hidden-directory handling must not weaken link rejection' }
    } finally { Remove-Item -LiteralPath $link -Force }
    Write-Output "PASS actual hidden profile directories are readable while linked ancestors remain rejected; original no-Force lookup failed=$legacyLookupFailed"
} finally { Remove-Item -LiteralPath $hiddenRoot -Force -Recurse }
$caseResult=@{caseStages=@();caseFacts=@{}}
Set-GeaStandardCaseStage $caseResult 'baseline-directory'
try { throw [UnauthorizedAccessException]::new('private C:\Users\secret') } catch { $caseError=Get-GeaStandardCaseFailure 'baseline-directory' $_ }
if($caseError.stage-ne 'baseline-directory' -or $caseError.errorType-ne 'UnauthorizedAccessException' -or $caseError.line-le 0 -or ($caseError | ConvertTo-Json)-match 'secret|C:\\Users') { throw 'Case error classification leaked message or lost stage/type/line' }
Write-Output 'PASS case-stage exception type/code/line diagnostics omit raw error text and paths'
foreach($sample in @(
    @{exception=[IO.DirectoryNotFoundException]::new('private profile');kind='path-not-found'},
    @{exception=[TimeoutException]::new('private timeout');kind='timeout'},
    @{exception=[Runtime.InteropServices.COMException]::new('private component');kind='com'},
    @{exception=[ComponentModel.Win32Exception]::new(5);kind='native'}
)) {
    try { throw $sample.exception } catch { $classification=Get-GeaStandardCaseFailure 'baseline-snapshot' $_ }
    if($classification.kind-ne $sample.kind -or ($classification | ConvertTo-Json)-match 'private profile|private component|private timeout') { throw 'A native, COM, timeout or path failure lost classification or privacy' }
}
Write-Output 'PASS case error classifier distinguishes native COM path and timeout failures without private messages'
$installEvidence=Convert-GeaStandardInstallLogs -MsiText @'
private C:\Users\secret and token=secret
MSI (s) (10:20) [12:00:00]: Machine policy value 'DisableMsi' is 1
MSI (c) (10:20) [12:00:01]: MainEngineThread is returning 1625
'@ -RecoveryText @'
2026-12-18T00:00:00Z phase-applying
native-msi-result 1625 pid-123
2026-12-18T00:00:01Z install-exit 1625
2026-12-18T00:00:02Z user-install-incomplete retain-original retain-recovery
2026-12-18T00:00:03Z progress-terminal 1625
2026-12-18T00:00:04Z finished 1625
'@
if($installEvidence.nativeMsiCode-ne 1625 -or $installEvidence.innerWrapperMsiCode-ne 1625 -or $installEvidence.coordinatorChildCode-ne 1625 -or $installEvidence.coordinatorCode-ne 1625 -or $installEvidence.effectiveDisableMsi-ne 1 -or $installEvidence.blockReason-ne 'unmanaged-policy-restriction' -or ($installEvidence|ConvertTo-Json)-match 'secret|C:\\Users') { throw 'Install evidence lost distinct result layers or leaked raw logs' }
$wrapperOnly=Convert-GeaStandardInstallLogs -MsiText '' -RecoveryText '2026-12-18T00:00:00Z finished 1625'
if($null-ne $wrapperOnly.nativeMsiCode -or $wrapperOnly.blockReason-ne 'unconfirmed') { throw 'Wrapper result was incorrectly promoted to native policy evidence' }
Write-Output 'PASS installer evidence separates native inner coordinator codes and fixed policy reasons without raw logs'
$boundaryRoot=Join-Path $tempRoot ('gea-msi-boundary-'+[guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory $boundaryRoot
try {
    $nativeLog=Join-Path $boundaryRoot 'native.log'
    [IO.File]::WriteAllText($nativeLog,"MainEngineThread is returning 1625`r`n",[Text.Encoding]::Unicode)
    $offset=[IO.FileInfo]::new($nativeLog).Length
    [IO.File]::AppendAllText($nativeLog,"MainEngineThread is returning 0`r`n",[Text.Encoding]::Unicode)
    $slice=Read-GeaStandardLogBoundary $nativeLog $offset ([Text.Encoding]::Unicode)
    $fresh=Convert-GeaStandardInstallLogs $slice.text ''
    if($slice.state-ne 'observed' -or $fresh.nativeMsiCode-ne 0 -or $slice.text-match '1625') { throw 'Prior native attempt was mixed into the current boundary' }
    [IO.File]::WriteAllText($nativeLog,'short',[Text.Encoding]::Unicode)
    if((Read-GeaStandardLogBoundary $nativeLog $offset ([Text.Encoding]::Unicode)).state-ne 'truncated') { throw 'Truncated native evidence should remain unconfirmed' }
    Write-Output 'PASS actual UTF16 native log boundaries exclude prior attempts and reject truncation'
} finally { Remove-Item -LiteralPath $boundaryRoot -Recurse -Force }
