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
foreach($pair in @(@('not digitally signed','script-unsigned-standard'),@('running scripts is disabled','script-disabled-standard'),@('PSSecurityException','script-security-standard'))) {
    $blocked=Read-GeaStandardBootEvidence -OutputText '' -ErrorText ('C:\private\360-standard-user.ps1 '+$pair[0]) -WorkerExit 1
    if($blocked.stderrKind-cne $pair[1] -or $blocked.workerExit-ne 1 -or ($blocked|ConvertTo-Json)-match 'private') { throw 'Worker policy cause must remain specific and private' }
}
Write-Output 'PASS native worker refusal distinguishes unsigned, disabled and security without raw text'
foreach($pair in @(@("`r`n","crlf"),@("#< CLIXML`r`n<Objs>private</Objs>","clixml"),@(" ","whitespace"),@("access denied private","access-denied"))) {
    $boot=Read-GeaStandardBootEvidence -OutputText ('GEA_T6_WORKER_STDERR '+$pair[1]) -ErrorText $pair[0] -WorkerExit 0
    if($boot.stderrKind-cne $pair[1] -or $boot.nativeWorkerStderrKind-cne $pair[1] -or ($boot|ConvertTo-Json)-match 'private') { throw 'Native and observer stderr must both be classified without private text' }
}
$boot=Read-GeaStandardBootEvidence -OutputText 'GEA_T6_WORKER_STDERR crlf' -ErrorText '' -WorkerExit 0
if($boot.stderrKind-ceq 'none' -or $boot.nativeWorkerStderrKind-cne 'crlf') {throw 'Native stderr was lost in line-based forwarding'}
$boot=Read-GeaStandardBootEvidence -OutputText 'GEA_T6_WORKER_STDERR none' -ErrorText 'private' -WorkerExit 0
if($boot.stderrKind-ceq 'none' -or $boot.nativeWorkerStderrKind-cne 'none') {throw 'Observer stderr was lost after a clean native worker'}
foreach($text in @('','GEA_T6_WORKER_STDERR private',("GEA_T6_WORKER_STDERR none"+[Environment]::NewLine+"GEA_T6_WORKER_STDERR none"))){
    $boot=Read-GeaStandardBootEvidence -OutputText $text -ErrorText '' -WorkerExit 0
    if($boot.stderrKind-ceq 'none' -or $boot.nativeWorkerStderrKind-cne 'not-observed' -or ($boot|ConvertTo-Json)-match 'private') {throw 'Missing, duplicate or unknown native stderr markers must not pass'}
}
Write-Output 'PASS native and credential worker stderr require separate clean evidence including whitespace and CLIXML'
foreach($pair in @(
    @('WARNING: Unable to write ModuleAnalysisCache to C:\Users\Private\AppData\Local\Microsoft\PowerShell','module-cache'),
    @('Failed to initialize the PowerShell console for C:\Users\Private','console-startup'),
    @('The process cannot access the file because it is being used by another process','sharing-conflict'),
    @('WARNING: Failed to load private module','warning'),
    @('PowerShell detected that you might be using a screen reader and has disabled PSReadLine','psreadline'),
    @('System.PrivateException: private','runtime-exception'),
    @('User profile cannot be loaded','profile-startup'),
    @('Cannot create temporary directory','temp-startup'),
    @('Failed to create CoreCLR, HRESULT: 0x80070005','runtime-loader'),
    @('private','unclassified')
)) {
    $boot=Read-GeaStandardBootEvidence -OutputText ('GEA_T6_WORKER_STDERR '+$pair[1]) -ErrorText $pair[0] -WorkerExit 0
    if($boot.stderrKind-cne $pair[1] -or $boot.nativeWorkerStderrKind-cne $pair[1] -or $boot.stderrShape.lines-ne 1 -or
        ($boot|ConvertTo-Json -Depth 6)-match 'private|C:\\Users'){throw 'Diagnostic shape must identify both error layers without copying log text'}
}
$driveMessage='The specified drive root "C:\Users\GeaSetup\AppData\Local\Temp\" either does not exist, or it is not a folder.'+"`r`n"
$drive=Read-GeaStandardBootEvidence -OutputText 'GEA_T6_WORKER_STDERR none' -ErrorText $driveMessage -WorkerExit 0
if($drive.stderrKind-cne 'drive-root' -or $drive.nativeWorkerStderrKind-cne 'none' -or $drive.stderrShape.chars-ne 112 -or $drive.stderrShape.lines-ne 1 -or
    !$drive.stderrShape.profileReference -or !$drive.stderrShape.tempReference -or ($drive | ConvertTo-Json)-match 'GeaSetup|specified drive root') { throw 'Unusable startup Temp drive was hidden or leaked' }
if((Get-GeaStandardErrorKind ($driveMessage+'another failure'))-eq 'drive-root'){throw 'Only one exact drive diagnostic may use its dedicated category'}
Write-Output 'PASS a Temp drive startup failure with exit zero remains a private error'
$blank=Read-GeaStandardBootEvidence -OutputText 'GEA_T6_WORKER_STDERR none' -ErrorText ([string][char]65279) -WorkerExit 0
if($blank.stderrKind-ne 'bom-only' -or !$blank.stderrShape.bom -or $blank.nativeWorkerStderrKind-ne 'none'){throw 'An outer BOM must never become an empty error stream'}
Write-Output 'PASS worker and credential startup categories and shape never suppress or expose stderr'
$privateProfile=Join-Path $tempRoot ('gea credential '+[guid]::NewGuid().ToString('N'))
$ownedTemp=Join-Path $privateProfile 'AppData/Local/Temp'
$null=New-Item -ItemType Directory -Path $ownedTemp -Force
try {
    $parentTemp=$env:TEMP
    $parentTmp=$env:TMP
    Assert-GeaCredentialTemp $privateProfile $ownedTemp $ownedTemp $ownedTemp
    foreach($index in 0..2) {
        $paths=@($ownedTemp,$ownedTemp,$ownedTemp)
        $paths[$index]=$tempRoot
        $blocked=$false
        try { Assert-GeaCredentialTemp $privateProfile $paths[0] $paths[1] $paths[2] } catch { $blocked=$true }
        if(!$blocked) {throw 'An unrelated startup temporary directory was accepted'}
    }
    if($env:TEMP-cne $parentTemp -or $env:TMP-cne $parentTmp -or @(Get-ChildItem -LiteralPath $ownedTemp -Force).Count){throw 'Startup verification changed parent environment or left probe files'}
    Write-Output 'PASS credential startup requires owned and writable TEMP, TMP and runtime temp without changing the parent'
} finally { Remove-Item -LiteralPath $privateProfile -Recurse -Force }
$missingExit=Read-GeaStandardBootEvidence -OutputText 'GEA_T6_WORKER_STDERR none' -ErrorText '' -WorkerExit $null
if($null-ne $missingExit.workerExit -or $missingExit.stderrKind-cne 'none') {throw 'Unavailable worker exit must remain null and an empty error stream must bind correctly'}
Write-Output 'PASS null process exit is not a successful worker code'
$missingRequest=Join-Path ([IO.Path]::GetTempPath()) ('gea-absent-request-'+[guid]::NewGuid().ToString('N')+'.json')
$executable=Join-Path $PSHOME $(if($IsWindows){'pwsh.exe'}else{'pwsh'})
$startupOutput=(& $executable -NoProfile -File "$PSScriptRoot/360-standard-user.ps1" -ChildRequest $missingRequest 2>&1 | Out-String)
$startupCode=$LASTEXITCODE
$startupReceipt=Read-GeaStandardBootEvidence -OutputText $startupOutput -WorkerExit $startupCode
if($startupCode-ne 1 -or $startupReceipt.stages.Count-ne 2 -or $startupReceipt.stages[-1].stage-ne 'request-read' -or $startupReceipt.stages[-1].status-ne 'failed' -or $startupOutput.Contains($missingRequest)) { throw 'Actual child request failure was not classified without disclosing its path' }
Write-Output 'PASS actual child process reports request-read failure and exit code without raw exception or path'
$capture=Join-Path $tempRoot ('gea-observer-'+[guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path $capture
try {
    $outFile=Join-Path $capture 'child.stdout'
    $errFile=Join-Path $capture 'child.stderr'
    $terminal=Join-Path $capture 'result.json'
    $case=New-GeaStandardResult
    $case.caseStage='readiness-check'
    $case.caseFacts.candidateMediaMatched=$true
    $case.status='unknown'
    $case.reason='retained-evidence-requires-readiness-verification'
    $case|ConvertTo-Json -Depth 12|Set-Content -LiteralPath $terminal
    $startupLines=@()
    foreach($stage in @('entered','request-read','identity-verified','inputs-verified','user-environment-built','user-environment-worker','entered','request-read','identity-verified','inputs-verified','profile-verified','environment-ready','case-running','case-finished','receipt-written')){
        $startupLines+='GEA_T6_BOOT '+(@{stage=$stage;status='passed'}|ConvertTo-Json -Compress)
    }
    $startupLines+='GEA_T6_NATIVE True 0 True True 21 3'
    $startupLines+='GEA_T6_WORKER_STDERR none'
    [IO.File]::WriteAllLines($outFile,[string[]]$startupLines,[Text.UTF8Encoding]::new($true))
    [IO.File]::WriteAllText($errFile,'')
    $bom=Join-Path $capture 'bom-only'
    [IO.File]::WriteAllBytes($bom,[byte[]]@(239,187,191))
    if((Get-GeaStandardErrorKind -ErrorText (Read-GeaStandardObservationFile $bom -PreservePreamble))-eq 'none'){throw 'Nonempty stderr preamble was discarded'}
    foreach($mode in @('normal','denied-stderr','missing-stdout','bad-result','nonzero','timeout','null-exit','shared-writer','truncated','drain-timeout','native-unknown')) {
        $log=New-GeaStandardResult
        $log.launch=@{scriptHashMatches=$true}
        $log.workerExit=if($mode-eq 'nonzero'){17}elseif($mode-ne 'null-exit'){0}
        $clock=[Diagnostics.Stopwatch]::StartNew()
        $log.observer=New-GeaStandardObserver
        $log.observer.waitCompleted=($mode-ne 'timeout')
        $stdoutPath=if($mode-eq 'missing-stdout'){Join-Path $capture 'missing'}else{$outFile}
        if($mode-in @('truncated','drain-timeout','native-unknown')){
            $stdoutPath=Join-Path $capture $mode
            $body=[IO.File]::ReadAllText($outFile)
            if($mode-eq 'truncated') {$body=$body.Replace('receipt-written','unknown')}
            if($mode-eq 'drain-timeout') {$body=$body.Replace('True 0 True True','True 0 True False')}
            if($mode-eq 'native-unknown') {$body=$body.Replace('True 0 True True','True - True True')}
            [IO.File]::WriteAllText($stdoutPath,$body)
        }
        $reportPath=if($mode-eq 'bad-result'){$outFile}else{$terminal}
        $lock=$null
        try {
            if($mode-eq 'shared-writer') { $lock=[IO.File]::Open($outFile,[IO.FileMode]::Open,[IO.FileAccess]::Write,[IO.FileShare]::ReadWrite) }
            if($mode-eq 'denied-stderr') { $lock=[IO.File]::Open($errFile,[IO.FileMode]::Open,[IO.FileAccess]::Write,[IO.FileShare]::None) }
            $result=Read-GeaStandardObserverResult $log $clock $stdoutPath $errFile $reportPath
        } finally { if($lock){$lock.Dispose()} }
        $public=Get-GeaStandardPublicEvidence $result
        if($public.workerExit-ne $log.workerExit -or !$public.launch.scriptHashMatches -or ($public|ConvertTo-Json -Depth 14).Contains($capture)) {throw 'Lost exit or leaked observer path'}
        if($mode-ne 'bad-result' -and (!$public.caseFacts.candidateMediaMatched -or $public.caseStage-ne 'readiness-check')) {throw 'Independent case receipt was discarded'}
        if($mode-ne 'missing-stdout' -and $public.startup.stages[0].stage-ne 'entered') {throw 'Available startup sequence was discarded'}
        if($mode-in @('normal','shared-writer')) {
            if(!$public.observer.complete -or $public.status-ne 'unknown' -or $public.observer.errors.Count) {throw 'Valid observation must not promote unknown case'}
        } elseif($public.observer.complete -or $public.status-eq 'passed') {throw 'Incomplete observation was accepted'}
        if($mode-in @('denied-stderr','missing-stdout','bad-result')) {
            $fault=$public.observer.errors[0]
            if(!$fault.errorType -or !$fault.category -or !$fault.kind -or $null-eq $fault.errorCode -or !$fault.line -or !$fault.stage) {throw 'Observer failure location or category was lost'}
        }
    }
    Write-Output 'PASS startup, exit and independent case receipt survive a locked, absent or malformed observation input'
} finally { Remove-Item -LiteralPath $capture -Recurse -Force }
$budget=Get-GeaStandardObserverBudget 240 $true
if($budget.workerMs-ne 900000 -or $budget.credentialMs-ne 930000) {throw 'Win11 observation budget must include profile setup, original ACL inventory and cold reopen'}
$hostedBudget=Get-GeaStandardObserverBudget 240 $false
if($hostedBudget.workerMs-ne 525000 -or $hostedBudget.credentialMs-ne 555000) {throw 'Other observation budgets must not change'}
Write-Output 'PASS Win11 observation covers fixture preparation independently of bounded installer timeouts'
if(!$IsWindows) {
    $plan=[Diagnostics.ProcessStartInfo]::new('/bin/sh')
    $plan.UseShellExecute=$false
    $plan.RedirectStandardOutput=$true
    $plan.RedirectStandardError=$true
    $plan.ArgumentList.Add('-c')
    $plan.ArgumentList.Add('sleep 2 & echo marker; exit 11')
    $process=[Diagnostics.Process]::Start($plan)
    try {
        $out=$process.StandardOutput.ReadToEndAsync()
        $err=$process.StandardError.ReadToEndAsync()
        $observed=Wait-GeaStandardNativeWorker $process $out $err 1000 50
        if(!$observed.waitCompleted -or $observed.exitCode-ne 11 -or $observed.stdoutComplete -or $observed.stderrComplete) { throw 'Worker exit was conflated with completion of inherited diagnostic pipes' }
        if(!$out.Wait(5000) -or !$err.Wait(5000) -or $out.Result.Trim()-ne 'marker') { throw 'Descendant output did not complete naturally' }
    } finally { $process.Dispose() }
    Write-Output 'PASS process exit remains available when a live descendant holds both output pipes'
}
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
$shortcutEvents=(Convert-GeaStandardInstallLogs -MsiText '' -RecoveryText @'
2026-12-19T06:12:44Z shortcut desktop legacy verified
2026-12-19T06:12:44Z shortcut menu legacy-conflict arguments
2026-12-19T06:12:44Z shortcut menu retry ownership-conflict
2026-12-19T06:12:44Z shortcut desktop failed private
2026-12-19T06:12:44Z shortcut private failed access-denied
2026-12-19T06:12:44Z shortcut source failed legacy-registration
'@).recoveryTrace.shortcutEvents
if($shortcutEvents.Count-ne 4 -or $shortcutEvents[0].role-ne 'desktop' -or $shortcutEvents[1].reason-ne 'arguments' -or $shortcutEvents[2].outcome-ne 'retry' -or ($shortcutEvents|ConvertTo-Json)-match 'private') {throw 'Shortcut diagnostics lost role and reason or disclosed arbitrary text'}
$folder=Join-Path $tempRoot ('gea-legacy-probe-'+[guid]::NewGuid().ToString('N'))
$exe=Join-Path $folder 'GEA Desktop.exe'
$legacyLink=@{TargetPath=$exe;Arguments='';WorkingDirectory=$folder;IconLocation=$exe+', 0';Description='Electron desktop shell for a bundled dsh runtime and external plugins';Hotkey='';WindowStyle=1}
$metadata=Get-GeaStandardShortcutFields $legacyLink $folder $true
if($metadata.Count-ne 7 -or $metadata.Values-contains $false) {throw 'Published NSIS metadata did not match'}
$legacyLink.Arguments='--private'
$legacyLink.IconLocation='private,0'
$metadata=Get-GeaStandardShortcutFields $legacyLink $folder $true
if($metadata.arguments -or $metadata.icon -or ($metadata|ConvertTo-Json)-match 'private') { throw 'Custom metadata escaped diagnostics or was disclosed' }
$newLink=@{TargetPath=$exe;Arguments='';WorkingDirectory=$folder;IconLocation=$exe+',0';Description='';Hotkey='';WindowStyle=1}
$newFields=Get-GeaStandardShortcutFields $newLink $folder $false
if($newFields.Values-contains $false){throw 'Recovery shortcut defaults did not match'}
$path=Join-Path $folder 'Synear GEA.lnk'
$state=Join-Path $folder 'state'
$key=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes([IO.Path]::GetFullPath($path).ToUpperInvariant()))).ToLowerInvariant()
$entry=Join-Path $state $key
$null=New-Item -ItemType Directory -Path $entry -Force
try {
    $oldDigest='ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    $newDigest='a'*64
    [IO.File]::WriteAllText((Join-Path $entry ($oldDigest+'.lnk')),'abc')
    [IO.File]::WriteAllLines((Join-Path $entry 'identity'),[string[]]@('gea-shortcut-v1','YWJj',$oldDigest,$newDigest))
    $proof=Get-GeaStandardShortcutProof $path @{digest=$oldDigest} @{digest=$newDigest} $state
    if(!$proof.backupMatches -or !$proof.ledgerMatches -or ($proof|ConvertTo-Json)-match 'YWJj|Synear GEA|ba7816bf'){throw 'Shortcut ownership proof was missing or exposed private details'}
    $proof=Get-GeaStandardShortcutProof $path @{digest=$newDigest} @{digest=$oldDigest} $state
    if($proof.backupMatches -or $proof.ledgerMatches){throw 'Old and new shortcut identities were not distinguished'}
} finally {Remove-Item $folder -Recurse -Force}
Write-Output 'PASS bounded desktop/menu shortcut events and seven-field matching'
$msiFailure=Convert-GeaStandardInstallLogs -OldTarget 'C:\private\old' -Destination 'C:\private\new' -MsiText @'
MSI (c) (18:22) [10:30:00]: Command Line: APPLICATIONFOLDER=C:\private\new GEA_FRESH=1 GEA_READY_BROKER=secret
MSI (s) (20:14) [10:30:00]: PROPERTY CHANGE: Adding APPLICATIONFOLDER property. Its value is 'C:\private\new'.
Action start 10:30:02: AppSearch.
MSI (s) (20:14) [10:30:02]: PROPERTY CHANGE: Modifying APPLICATIONFOLDER property. Its current value is 'C:\private\new'. Its new value: 'C:\private\old'.
MSI (s) (20:14) [10:30:02]: Dir (target): Key: APPLICATIONFOLDER , Object: C:\private\old\
Action start 10:30:03: InstallFiles.
Error 1310. Error writing to file: C:\private\old\GEA Desktop.exe. System error 5.
Action ended 10:30:03: InstallFiles. Return value 3.
Action ended 10:30:03: INSTALL. Return value 3.
Property(S): APPLICATIONFOLDER = C:\private\old\
Property(S): GEA_OLD_VERSION = 0.2.0-rc.2.20261211.2
Property(S): GEA_FRESH = 1
MSI (s) (20:14) [10:30:04]: MainEngineThread is returning 1603
'@ -RecoveryText ''
$trace=$msiFailure.nativeTrace
if(($trace.returnValue3 -join ',')-cne 'InstallFiles,INSTALL' -or !$trace.accessDenied -or $trace.errors[0]-ne 1310 -or
    $trace.targets[0].target-ne 'destination' -or $trace.targets[-1].target-ne 'previous' -or $trace.targets[-1].origin-ne 'server-property' -or
    $trace.targets[2].action-ne 'AppSearch' -or !$trace.fresh -or !$trace.legacyMatched -or $trace.fileRoles-notcontains 'desktop' -or
    ($trace|ConvertTo-Json -Depth 6)-match 'private|secret|[a-z]:\\'){throw 'MSI failure lost the exact action, registry redirection or bounded access diagnosis'}
$caFailure=Convert-GeaStandardInstallLogs -MsiText @'
Action start 10:30:02: GeaCheckCandidate.
MSI (s) (44:0C) [10:30:02]: Executing op: CustomActionSchedule(Action=GeaCheckCandidate,ActionType=1026,Source=private)
CustomAction GeaCheckCandidate returned actual error code 1603 (note this may not be 100% accurate if translation happened inside sandbox)
Error 1722. private
Action ended 10:30:02: InstallExecuteAgain. Return value 3.
Action ended 10:30:02: PRIVATE_ACTION. Return value 3.
MSI (s) (20:14) [10:30:04]: MainEngineThread is returning 1603
'@ -RecoveryText ''
if(!$caFailure.nativeTrace.checkExecutedBeforeFailure -or !$caFailure.nativeTrace.checkBeforeFailure -or $caFailure.nativeTrace.customActions[0].action-cne 'GeaCheckCandidate' -or $caFailure.nativeTrace.customActions[0].code-ne 1603 -or
    $caFailure.nativeTrace.errors[0]-ne 1722 -or $caFailure.nativeTrace.accessDenied -or ($caFailure|ConvertTo-Json -Depth 6)-match 'private') {throw 'CA failure must remain distinct from a direct permission denial'}
if(!$installEvidence.nativeTrace.policyRejected -or $wrapperOnly.nativeTrace.policyRejected) {throw 'Native policy evidence must not be inferred from a wrapper result'}
Write-Output 'PASS MSI action, evaluated target, policy, file and custom action diagnostics are bounded and private'
$boundaryRoot=Join-Path $tempRoot ('gea-msi-boundary-'+[guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory $boundaryRoot
try {
    $nativeLog=Join-Path $boundaryRoot 'native.log'
    [IO.File]::WriteAllText($nativeLog,"MainEngineThread is returning 1625`r`n",[Text.Encoding]::Unicode)
    $offset=[IO.FileInfo]::new($nativeLog).Length
    [IO.File]::AppendAllText($nativeLog,"MainEngineThread is returning 0`r`n",[Text.Encoding]::Unicode)
    $recoveryLog=Join-Path $boundaryRoot 'recovery.log'
    [IO.File]::WriteAllText($recoveryLog,"2026-12-18T00:00:00Z finished 1625"+[Environment]::NewLine)
    $offsets=@{msi=$offset;recovery=[IO.FileInfo]::new($recoveryLog).Length}
    [IO.File]::AppendAllText($recoveryLog,@'
2026-12-18T00:00:01Z installer-source-retained bytes-342 elapsed-21
2026-12-18T00:00:01Z armed
2026-12-18T00:00:01Z phase-verifying-files
2026-12-18T00:00:01Z readiness-target 0.2.0-rc.2.20261215.913 updated
2026-12-18T00:00:01Z readiness-process 1234 parent-987
2026-12-18T00:00:01Z readiness-observation-unconfirmed IOException private
2026-12-18T00:00:01Z readiness-failed retain-recovery
2026-12-18T00:00:01Z arbitrary-secret
native-msi-result 1603 pid-765
2026-12-18T00:00:01Z install-exit 1603
2026-12-18T00:00:02Z user-install-incomplete retain-original retain-recovery
2026-12-18T00:00:02Z finished 1603
'@)
    [IO.File]::AppendAllText($nativeLog,("Machine policy value 'DisableMsi' is 0"+[Environment]::NewLine+"Action start 12:01:01: AppSearch."+[Environment]::NewLine+(('private'+[Environment]::NewLine)*320000)+"Action ended 12:01:02: InstallFiles. Return value 3."),[Text.Encoding]::Unicode)
    $fresh=Read-GeaStandardInstallAttempt $nativeLog $recoveryLog $offsets
    if($fresh.nativeMsiCode-ne 0 -or $fresh.nativeTrace.returnValue3[0]-ne 'InstallFiles' -or $fresh.nativeTrace.failedAfter-ne 'AppSearch' -or
        $fresh.nativeTrace.policyRejected -or $null-eq $fresh.effectiveDisableMsi -or $fresh.effectiveDisableMsi-ne 0 -or $fresh.logBoundary.native-ne 'observed'){throw 'A large MSI log must retain head and tail but exclude preceding attempts'}
    $trace=$fresh.recoveryTrace
    if($trace.stages[0]-ne 'installer-source-retained' -or $trace.stages[-1]-ne 'finished' -or $trace.stages-notcontains 'user-install-incomplete' -or
        $trace.processes[0].pid-ne 1234 -or $trace.processes[0].parentPid-ne 987 -or $trace.exceptions[0].kind-ne 'IOException' -or
        ($fresh|ConvertTo-Json -Depth 8)-match 'private|secret|1625') { throw 'Bound recovery chronology and process evidence must be preserved without raw text' }
    [IO.File]::WriteAllText($nativeLog,'short',[Text.Encoding]::Unicode)
    if((Read-GeaStandardInstallAttempt $nativeLog $recoveryLog $offsets).logBoundary.native-ne 'truncated') { throw 'Truncated native evidence should remain unconfirmed' }
    Write-Output 'PASS actual UTF16 native log boundaries exclude prior attempts and reject truncation'
} finally { Remove-Item -LiteralPath $boundaryRoot -Recurse -Force }
try { $null=Get-GeaStandardToken } catch { if(!('GeaStandardToken'-as [type])) { throw } }
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.IO.Pipes;
using System.Threading.Tasks;
public static class StandardReadyContract {
    public static bool Run(bool ack, Func<PipeStream,string,string,bool> confirm) {
        string name="g"+Guid.NewGuid().ToString("N").Substring(0,8);
        using(var server=new NamedPipeServerStream(name,PipeDirection.InOut,1,PipeTransmissionMode.Byte,PipeOptions.Asynchronous)) {
            var serving=Task.Run(()=> {
                if(!server.WaitForConnectionAsync().Wait(3000)) return false;
                using(var writer=new StreamWriter(server,new System.Text.UTF8Encoding(false),1024,true))
                using(var reader=new StreamReader(server,System.Text.Encoding.UTF8,false,1024,true)) {
                    writer.AutoFlush=true; writer.WriteLine("ready|fixture"+(ack?"|ack":""));
                    if(!ack) return true;
                    var line=reader.ReadLineAsync();
                    return line.Wait(3000) && line.Result=="ack";
                }
            });
            using(var client=new NamedPipeClientStream(".",name,PipeDirection.InOut,PipeOptions.Asynchronous)) {
                client.Connect(3000);
                using(var reader=new StreamReader(client,System.Text.Encoding.UTF8,false,1024,true)) {
                    var line=reader.ReadLineAsync();
                    if(!line.Wait(3000) || !confirm(client,line.Result,"fixture")) return false;
                }
            }
            return serving.Wait(3000) && serving.Result;
        }
    }
}
'@
$confirm=[Func[IO.Pipes.PipeStream,string,string,bool]]{param($pipe,$reply,$version) [GeaStandardToken]::ReadyResponse($pipe,$reply,$version)}
if(![StandardReadyContract]::Run($true,$confirm) -or ![StandardReadyContract]::Run($false,$confirm)) { throw 'Ready observation must acknowledge fixture protocol and also retain exact no-ack production response support' }
Write-Output 'PASS actual named-pipe readiness accepts exact version and acknowledges only the ack fixture protocol'
$reject=Convert-GeaStandardInstallLogs -MsiText 'Action ended 01:23:45: GeaRejectMigrationTarget. Return value 3.' -RecoveryText ''
if($reject.nativeTrace.returnValue3[0]-cne 'GeaRejectMigrationTarget'){throw 'Missing precise post-cost target guard projection'}
Write-Output 'PASS post-cost migration refusal is classified without exposing a path'
$mediaTest=Join-Path $tempRoot ('gea-media-contract-'+[guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory $mediaTest
try {
    $files=@()
    foreach($role in @('guest','standard','candidate','manifest','msi','baseline','pwsh','bootstrap')) {
        $name=if($role-eq 'bootstrap'){'normal-launch.cmd'}else{$role+'.bin'};[IO.File]::WriteAllText((Join-Path $mediaTest $name),$role)
        $files+=@{role=$role;path=$name;sha256=(Get-FileHash (Join-Path $mediaTest $name)).Hash.ToLowerInvariant()}
    }
    $mediaCase=@{schema='gea-win11-normal/v1';intent='normal-no-cut-no-reboot';repository='CleverC2200/dsh-gea-plugin';ref='codex/gea-360-signed-1215';bootstrapUser='GeaSetup';head=('a'*40);productSource='77dde93b3f11f010a0d7a1c6c770ab549a9acba3';run='1';attempt='1';nonce=('b'*32);vmId=[guid]::NewGuid().ToString('D');version='0.2.0-rc.2.20261215.913';files=$files}
    $facts=@{productType=1;build=26100;caption='Windows 11 Enterprise';name='GEA-VM';manufacturer='QEMU';model='GEA-WIN11-NORMAL';vmId=$mediaCase.vmId;serial=('GEA-WIN11-'+$mediaCase.nonce);x64=$true}
    $accepted=Test-GeaWin11MediaContract $mediaCase $mediaTest $facts
    if($accepted.head-ne $mediaCase.head) {throw 'Dedicated media lost its source binding'}
    foreach($name in @('serial','name','manufacturer','productType')) {
        $bad=$facts.Clone();$bad[$name]=if($name-eq 'productType'){3}else{'other'}
        $rejected=$false;try{$null=Test-GeaWin11MediaContract $mediaCase $mediaTest $bad}catch{$rejected=$true}
        if(!$rejected){throw 'A non-dedicated computer was accepted as the Win11 guest'}
    }
    [IO.File]::WriteAllText((Join-Path $mediaTest 'candidate.bin'),'modified')
    $rejected=$false;try{$null=Test-GeaWin11MediaContract $mediaCase $mediaTest $facts}catch{$rejected=$true}
    if(!$rejected){throw 'Changed guest input escaped the media digest check'}
    $guestBlocked=Invoke-GeaStandardUserCase -GuestMedia $mediaTest -CaseRoot $root -OldTarget $root -CandidateSource missing -ExpectedVersion fixture -Manifest missing -DesktopShortcut missing -ProgramsShortcut missing -SyntheticUser
    if($guestBlocked.status-ne 'blocked' -or $guestBlocked.reason-ne 'dedicated-win11-media-unconfirmed') {throw 'An ordinary filesystem directory cannot authorize guest installation'}
    Write-Output 'PASS dedicated guest metadata binds QEMU Win11 identity, nonce and all input hashes; ordinary local invocation remains blocked'
} finally {Remove-Item $mediaTest -Recurse -Force}
$candidateRoot=Join-Path $tempRoot ('gea-fixed-candidate-'+[guid]::NewGuid().ToString('N'))
$media=Join-Path $candidateRoot 'media'
$local=Join-Path $candidateRoot 'Local'
$null=New-Item -ItemType Directory -Path (Join-Path $media 'candidate'),$local -Force
try {
    $exe=Join-Path $media 'candidate/replay.exe'
    [IO.File]::WriteAllText($exe,'abc')
    $row=@{role='candidate';path='candidate/replay.exe';bytes=3;sha256='ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'}
    $manifest=Join-Path $media 'manifest.json'
    @{files=@($row)}|ConvertTo-Json -Depth 3|Set-Content -LiteralPath $manifest
    $admission=@{roles=@{candidate=$exe};mediaHash=(Get-FileHash -LiteralPath $manifest).Hash}
    $facts=@{}
    [IO.File]::WriteAllText($exe,'abd')
    $rejected=$false;try{$null=Copy-GeaWin11UpdateCandidate $admission $media $local $facts}catch{$rejected=$_.Exception.Message-eq 'win11-candidate-source-invalid'}
    if(!$rejected -or $facts.Count) { throw 'Same-length source substitution must fail before local staging' }
    [IO.File]::WriteAllText($exe,'abc')
    $invalid=$admission.Clone();$invalid.mediaHash='0'*64
    $rejected=$false;try{$null=Copy-GeaWin11UpdateCandidate $invalid $media $local $facts}catch{$rejected=$_.Exception.Message-eq 'win11-candidate-media-mismatch'}
    if(!$rejected -or $facts.Count) { throw 'Wrong original media binding was accepted' }
    $link=Join-Path $local 'synear-gea-desktop-updater'
    $null=New-Item -ItemType SymbolicLink -Path $link -Target $media
    try {
        $rejected=$false;try{$null=Copy-GeaWin11UpdateCandidate $admission $media $local $facts}catch{$rejected=$_.Exception.Message-eq 'fixture-directory-not-physical'}
        if(!$rejected -or (Test-Path -LiteralPath (Join-Path $media 'pending'))) {throw 'Linked cache escaped user directory'}
    } finally { Remove-Item -LiteralPath $link -Force }
    $staged=Copy-GeaWin11UpdateCandidate $admission $media $local $facts
    if($staged-ne (Join-Path $local 'synear-gea-desktop-updater/pending/replay.exe') -or [IO.File]::ReadAllText($staged)-cne 'abc' -or
        !$facts.candidateFixedDrive -or !$facts.candidateMediaMatched -or !$facts.candidateMetadataPreserved) { throw 'Installer must start from a verified fixed-drive user cache, never the optical drive' }
    $rejected=$false;try{$null=Copy-GeaWin11UpdateCandidate $admission $media $local @{}}catch{$rejected=$_.Exception.Message-eq 'win11-candidate-cache-occupied'}
    if(!$rejected -or [IO.File]::ReadAllText($staged)-cne 'abc'){throw 'An occupied pending cache was reused'}
    Write-Output 'PASS Win11 installs only the verified fixed-drive update while retaining the optical source and rejecting occupied caches'
} finally { Remove-Item -LiteralPath $candidateRoot -Recurse -Force }
$win11Valid=@{observer=@{complete=$true;errors=@()};startup=@{stderrKind='none';nativeWorkerStderrKind='none'};status='passed';scope='unsigned-small-fixture-standard-user';user=@{isAdmin=$false;isElevated=$false;integrity=8192;elevationType=1};writeProbes=@(@{result='access-denied'},@{result='access-denied'},@{result='access-denied'});manifest=@{status='matched';expected=3;matched=3};windowHostStatus='version-and-owner-confirmed-ready';cleanup=@{account='removed';reason='verified-installer-terminal'};pending=@{exists=$false};installation=@{terminalVerified=$true};caseFacts=@{};installerEvidence=@{nativeMsiCode=0;innerWrapperMsiCode=0;coordinatorChildCode=0;coordinatorCode=0};coldReopen=@{normalExit=$true;originalShortcut=$true;sameUser=$true;host=$true;window=$true;versionFiles='matched';pid=2;priorPid=1;createdUtc='2026-12-18T00:00:00.0000000Z'}}
foreach($name in @('candidateFixedDrive','candidateMediaMatched','candidateMetadataPreserved','oldPreserved','userDataPreserved','registeredVersionMatches','actualTargetMatches','msiMainTargetMatches','originalEntriesMatch','readyConfirmed','normalExitConfirmed')) {$win11Valid.caseFacts[$name]=$true}
if(!(Assert-GeaWin11NormalSuccess $win11Valid)){throw 'Complete exact public evidence should pass guest final verification'}
foreach($field in @('stderrKind','nativeWorkerStderrKind')){
    $win11Valid.startup[$field]='crlf'
    $rejected=$false;try{$null=Assert-GeaWin11NormalSuccess $win11Valid}catch{$rejected=$true}
    if(!$rejected){throw 'Unexpected worker stderr was accepted'}
    $win11Valid.startup[$field]='none'
}
$win11Valid.caseFacts.candidateFixedDrive=$false
$rejected=$false;try{$null=Assert-GeaWin11NormalSuccess $win11Valid}catch{$rejected=$true}
if(!$rejected){throw 'Optical candidate was accepted'}
$win11Valid.caseFacts.candidateFixedDrive=$true
$win11Valid.installerEvidence.nativeMsiCode=1625
$rejected=$false;try{$null=Assert-GeaWin11NormalSuccess $win11Valid}catch{$rejected=$true}
if(!$rejected){throw 'Policy-blocked native MSI must never pass the guest final gate'}
$win11Valid.installerEvidence.nativeMsiCode=0;$win11Valid.caseFacts.readyConfirmed=$false
$rejected=$false;try{$null=Assert-GeaWin11NormalSuccess $win11Valid}catch{$rejected=$true}
if(!$rejected){throw 'Missing real Ready confirmation must not pass final guest gate'}
Write-Output 'PASS guest final gate requires real nonadmin facts, exact manifest, native success, Ready cold reopen and terminal cleanup'
. "$PSScriptRoot/win11-normal/prepare.ps1"
$rejected=$false
try { $null=Assert-GeaMsiRouting @{AppSearch=@(@{Property='APPLICATIONFOLDER';Signature_='FindGeaLocation'})} } catch { $rejected=$_.Exception.Message-eq 'win11-msi-direct-target-search' }
if(!$rejected){ throw 'A compiled MSI with AppSearch writing to APPLICATIONFOLDER was accepted' }
Write-Output 'PASS compiled MSI audit refuses direct target overrides'
