function Read-GeaMsiTable {
    param($Database,[string]$Table,[string[]]$Columns)
    $quote=[char]96
    $fields=($Columns | ForEach-Object { "$quote$_$quote" }) -join ', '
    $view=$Database.OpenView("SELECT $fields FROM $quote$Table$quote")
    try {
        $null=$view.Execute()
        while($record=$view.Fetch()) {
            try {
                $row=@{}
                for($i=0;$i-lt $Columns.Count;$i++) {
                    $key=$Columns[$i]
                    $row[$key]=if($key-in @('Root','Type','Sequence')){[int]$record.IntegerData($i+1)}else{[string]$record.StringData($i+1)}
                }
                $row
            } finally { $null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($record) }
        }
    } finally { $null=$view.Close();$null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($view) }
}

function Assert-GeaMsiRouting {
    param([Collections.IDictionary]$Tables)
    if(@($Tables.AppSearch | Where-Object Property -eq 'APPLICATIONFOLDER').Count) { throw 'win11-msi-direct-target-search' }
    $legacy='6a6743eb-e8a2-51c1-bd58-37428caebe5c'
    $pending='Software\Synear GEA\PendingUpdate'
    $required=@{
        GEA_OLD_LOCATION=@('FindGeaLocation',"Software\$legacy",'InstallLocation')
        GEA_OLD_VERSION=@('FindGeaVersion',"Software\Microsoft\Windows\CurrentVersion\Uninstall\$legacy",'DisplayVersion')
        GEA_MIGRATION_TARGET=@('FindGeaMigrationTarget',$pending,'MigrationTarget')
        GEA_MIGRATION_ORIGIN=@('FindGeaMigrationOrigin',$pending,'MigrationOrigin')
        GEA_MIGRATION_PREPARED=@('FindGeaMigrationPrepared',$pending,'MigrationPrepared')
        GEA_PENDING_VERSION=@('FindGeaPendingVersion',$pending,'Version')
    }
    $reset=@{}
    foreach($property in $required.Keys) {
        $id,$key,$name=$required[$property]
        $search=@($Tables.AppSearch | Where-Object Property -ceq $property)
        if($search.Count-ne 1 -or $search[0].Signature_-cne $id) {throw 'win11-msi-search-invalid'}
        $locator=@($Tables.RegLocator | Where-Object Signature_ -ceq $id)
        if($locator.Count-ne 1 -or $locator[0].Root-ne 1 -or $locator[0].Key-cne $key -or $locator[0].Name-cne $name -or $locator[0].Type-ne 18) {throw 'win11-msi-locator-invalid'}
        $clear=@($Tables.CustomAction | Where-Object { $_.Source-ceq $property -and $_.Type-eq 307 -and $_.Target-ceq '[GeaUnset]' })
        if($clear.Count-ne 1){throw 'win11-msi-property-reset-invalid'}
        $reset[$clear[0].Action]=$property
    }
    $fallback=@($Tables.CustomAction | Where-Object Source -ceq 'APPLICATIONFOLDER')
    if($fallback.Count-ne 1 -or $fallback[0].Target-cne '[GEA_OLD_LOCATION]' -or $fallback[0].Type-ne 51) {throw 'win11-msi-fallback-invalid'}
    $admission=@($Tables.LaunchCondition | Where-Object { $_.Condition.Contains('GEA_OLD_LOCATION') })
    if($admission.Count-ne 1){throw 'win11-msi-admission-missing'}
    foreach($term in @('Installed OR','APPLICATIONFOLDER ~= GEA_OLD_LOCATION','GEA_MIGRATION_PREPARED = "1"','GEA_PENDING_VERSION = "0.2.0-rc.2.20261215.913"','GEA_MIGRATION_ORIGIN ~= GEA_OLD_LOCATION','APPLICATIONFOLDER ~= GEA_MIGRATION_TARGET','GEA_OLD_VERSION = "0.2.0-rc.2.20261211.2"','GEA_FRESH = "1"')) {
        if(!$admission[0].Condition.Contains($term)) {throw 'win11-msi-admission-invalid'}
    }
    foreach($name in @('InstallUISequence','InstallExecuteSequence')) {
        $sequence=@{}
        foreach($action in $Tables[$name]) { $sequence[$action.Action]=$action }
        $search=$sequence.AppSearch.Sequence
        $copy=$sequence[$fallback[0].Action]
        if(!$search -or $copy.Sequence-le $search -or $copy.Sequence-ge $sequence.LaunchConditions.Sequence -or
            $sequence.LaunchConditions.Sequence-ge $sequence.CostFinalize.Sequence -or
            $copy.Condition-cne 'NOT Installed AND NOT APPLICATIONFOLDER AND GEA_OLD_LOCATION AND GEA_OLD_VERSION AND NOT GEA_FRESH AND NOT GEA_MIGRATION_TARGET AND NOT GEA_MIGRATION_ORIGIN AND NOT GEA_MIGRATION_PREPARED') {throw 'win11-msi-route-order-invalid'}
        foreach($action in $reset.Keys) {
            if(!$sequence[$action] -or $sequence[$action].Sequence-ge $search -or $sequence[$action].Condition-cne $reset[$action]){throw 'win11-msi-reset-order-invalid'}
        }
    }
    $guard=$sequence.GeaRejectMigrationTarget
    if(!$guard -or $guard.Sequence-ge $sequence.InstallValidate.Sequence -or
        $guard.Condition-cne 'NOT Installed AND GEA_MIGRATION_TARGET AND NOT (APPLICATIONFOLDER ~= GeaLocalDestination OR APPLICATIONFOLDER ~= GeaLocalDirectory)' -or
        @($Tables.CustomAction | Where-Object { $_.Action-ceq 'GeaRejectMigrationTarget' -and $_.Type-eq 19 -and $_.Target-ceq 'GEA_MIGRATION_TARGET_MISMATCH' }).Count-ne 1) { throw 'win11-msi-final-target-guard-invalid' }
    foreach($property in @('GeaLocalDirectory','GeaLocalDestination')){
        $expected=if($property-eq 'GeaLocalDirectory'){'[LocalAppDataFolder]GEA-Desktop'}else{'[LocalAppDataFolder]GEA-Desktop\'}
        $setter=@($Tables.CustomAction | Where-Object { $_.Source-ceq $property -and $_.Type-eq 51 -and $_.Target-ceq $expected })
        if($setter.Count-ne 1){throw 'win11-msi-destination-invalid'}
        $step=$sequence[$setter[0].Action]
        if($step.Condition-cne 'GEA_MIGRATION_TARGET' -or $step.Sequence-le $sequence.CostFinalize.Sequence -or $step.Sequence-ge $guard.Sequence){throw 'win11-msi-destination-order-invalid'}
    }
    return @{appSearch=$true;regLocator=$true;customAction=$true;launchCondition=$true;uiSequence=$true;executeSequence=$true}
}

function Assert-GeaCompilerRouting {
    param([object[]]$Files,[object[]]$Components,[type]$Verifier,[string]$Version)
    $runtime=@($Files | Where-Object {($_.FileName -split '\|')[-1] -ieq 'd3dcompiler_47.dll'})
    if($runtime.Count -ne 1){throw 'win11-msi-compiler-file'}
    $rows=@($Components | Where-Object {$_.Component -ceq $runtime[0].Component_})
    if($rows.Count -ne 1 -or $rows[0].Directory_ -cne 'APPLICATIONFOLDER' -or
        $rows[0].KeyPath -cne $runtime[0].File -or
        @($Files | Where-Object {$_.Component_ -ceq $rows[0].Component}).Count -ne 1 -or
        !$rows[0].Condition.Contains('GEA_RESTORE_LOCAL') -or
        !$Verifier::LocalCompilerCondition($rows[0].Condition,$Version)){throw 'win11-msi-compiler-condition'}
}

function Get-GeaMsiRouting {
    param([string]$Path,[type]$Verifier,[string]$Version)
    $engine=New-Object -ComObject WindowsInstaller.Installer
    $database=$null
    try {
        $database=$engine.OpenDatabase([IO.Path]::GetFullPath($Path),0)
        $tables=@{}
        $layout=@{
            File=@('File','FileName','Component_')
            Component=@('Component','KeyPath','Directory_','Condition')
            AppSearch=@('Property','Signature_')
            RegLocator=@('Signature_','Root','Key','Name','Type')
            CustomAction=@('Action','Type','Source','Target')
            LaunchCondition=@('Condition')
            InstallUISequence=@('Action','Condition','Sequence')
            InstallExecuteSequence=@('Action','Condition','Sequence')
        }
        foreach($table in $layout.Keys) { $tables[$table]=@(Read-GeaMsiTable $database $table $layout[$table]) }
        Assert-GeaCompilerRouting $tables.File $tables.Component $Verifier $Version
        return Assert-GeaMsiRouting $tables
    } finally {
        if($database){$null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($database)}
        $null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($engine)
    }
}
if($MyInvocation.InvocationName-eq '.') { return }
$ErrorActionPreference='Stop'
if (!$IsWindows -or $env:RUNNER_ENVIRONMENT-ne 'github-hosted' -or $env:GITHUB_REPOSITORY-ne 'CleverC2200/dsh-gea-plugin' -or $env:GITHUB_REF_NAME-ne 'codex/gea-360-signed-1215' -or $env:GITHUB_EVENT_NAME-ne 'workflow_dispatch' -or $env:GITHUB_ACTOR-ne 'CleverC2200' -or $env:GITHUB_TRIGGERING_ACTOR-ne 'CleverC2200' -or $env:GEA_WINDOWS_SIGNED-ne '0') { throw 'Dedicated unsigned preparation required' }
$product='f7fa1be1859b7ded8155e6f813b6cf95e6cd5185'
& git -C gea merge-base --is-ancestor $product $env:GITHUB_SHA
if($LASTEXITCODE) { throw 'Verified product ancestor required' }
& git -C gea diff --exit-code $product -- src package.json pnpm-lock.yaml desktop/build scripts/windows-complete-local/360-candidate.json scripts/windows-complete-local/resume-check.mjs scripts/windows-complete-local/resume-check.ps1 scripts/windows-complete-local/resume-fixture.mjs scripts/windows-complete-local/windows-update.mjs scripts/windows-complete-local/360-msi.mjs scripts/windows-complete-local/360-migration.mjs scripts/windows-complete-local/installer-recovery.mjs scripts/windows-complete-local/windows-predecessors.json
if($LASTEXITCODE) { throw 'Comparable product source required' }
$tree=(node (Join-Path $PSScriptRoot 'source-tree.mjs') gea $env:GITHUB_SHA)
if($LASTEXITCODE -or $tree-cnotmatch '^[a-f0-9]{64}$') { throw 'Source tree digest required' }
$version='0.2.0-rc.2.20261215.913'
$rows=Get-Content -LiteralPath "$PSScriptRoot/../windows-predecessors.json" -Raw | ConvertFrom-Json
$packages=@{}
foreach($v in '0.2.0-rc.2.20261211.2','0.2.0-rc.2.20261214.1') {
 $row=@($rows | Where-Object version -eq $v)
 if($row.Count-ne 1) { throw 'Pinned predecessor required' }
 $file=Join-Path $env:RUNNER_TEMP "$v.exe"
 curl.exe --fail --silent --show-error --max-time 240 --retry 3 --retry-all-errors -o $file $row[0].url
 if($LASTEXITCODE -or (Get-FileHash -LiteralPath $file).Hash-ne $row[0].sha256) { throw 'Predecessor digest mismatch' }
 $signature=Get-AuthenticodeSignature -LiteralPath $file
 if($signature.Status-ne 'Valid' -or !$signature.TimeStamperCertificate) { throw 'Timestamped signed predecessor required' }
 $packages[$v]=$file
}
$extract=Join-Path $env:RUNNER_TEMP 'win11-compiler'
$null=New-Item -ItemType Directory -Path $extract
& 7z.exe e $packages['0.2.0-rc.2.20261211.2'] -r app-64.7z "-o$extract" | Out-Null
if($LASTEXITCODE) { throw 'Baseline archive extraction failed' }
& 7z.exe e (Join-Path $extract 'app-64.7z') d3dcompiler_47.dll "-o$extract" | Out-Null
if($LASTEXITCODE) { throw 'Baseline compiler extraction failed' }
$dest=$extract
$compilerPath=Join-Path $extract 'd3dcompiler_47.dll'
$compilerDigest='A05F99734F7C4822FEFC12B367AF21FD0976ED6608752FB1E1E80B6ECE7ECBBB'
if((Get-FileHash -LiteralPath $compilerPath).Hash-ne $compilerDigest) { throw 'Baseline compiler digest mismatch' }
$errors=$null;$tokens=$null
$ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot '../resume-check.ps1'),[ref]$tokens,[ref]$errors)
if($errors.Count) { throw 'Fixture source parse failed' }
$functions=@($ast.FindAll({param($node) $node-is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name-eq 'SmallPayload'},$false))
if($functions.Count-ne 1) { throw 'Unique shared small fixture required' }
$fixtureRoot=Split-Path $PSScriptRoot
. ([scriptblock]::Create($functions[0].Extent.Text.Replace('$PSScriptRoot','$fixtureRoot')))
$env:CASE='committed'
SmallPayload
if(Test-Path -LiteralPath 'payload/old-managed-only.dll') { throw 'Small fault payload forbidden' }
$env:CASE='small'
if($env:GEA_DIRECTORY_STUDY -ceq 'true'){
    & "$PSScriptRoot/comparison/build.ps1" -Packages $packages
    return
}
node "$PSScriptRoot/../resume-check.mjs" $packages['0.2.0-rc.2.20261211.2'] $packages['0.2.0-rc.2.20261214.1']
if($LASTEXITCODE) { throw 'Comparable candidate build failed' }
$recovery=[Reflection.Assembly]::Load([IO.File]::ReadAllBytes((Resolve-Path 'candidate/GEA-Recovery.exe').Path))
$postCommit=$recovery.GetType('GeaUpdate.Recovery',$true).GetMethod('PostCommitBlocked',[Reflection.BindingFlags]'NonPublic, Static')
$old=$packages['0.2.0-rc.2.20261214.1']
$oldHash=(Get-FileHash -LiteralPath $old).Hash.ToLowerInvariant()
$cache=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) "Synear-GEA-install-sources\$oldHash"
$testKey='Software\GEA-PostCommit-Test-'+[guid]::NewGuid().ToString('N')
if(Test-Path -LiteralPath $cache){throw 'unexpected-existing-source'}
$null=New-Item -ItemType Directory -Path $cache
$copy=Join-Path $cache 'previous.exe'
$pending=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($testKey)
try {
    Copy-Item -LiteralPath $old -Destination $copy
    foreach($present in $false,$true){
        if($present){
            $pending.SetValue('PreviousSource',$copy)
            $pending.SetValue('PreviousSourceDigest',$oldHash)
        }
        $result=$postCommit.Invoke($null,[object[]]@($pending,[int]1603))
        $phase=$pending.GetValue('Phase')
        $reason=$pending.GetValue('RollbackBlockReason')
        if($result -ne 1603 -or $phase -ne 'postcommit-recovery-blocked' -or $reason -notin 'trusted-previous-source-unavailable','postcommit-reinstallation-protocol-unavailable'){throw 'postcommit-observation'}
        if($present -ne ($pending.GetValue('PreviousSourceAvailability') -eq 'digest-pinned')){throw 'postcommit-source'}
        Write-Host "T5-4 isolated helper only: previous=$present code=$result phase=$phase reason=$reason release=blocked"
    }
} finally {
    $pending.Dispose()
    [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKey($testKey)
    if(Test-Path -LiteralPath $copy){Remove-Item -LiteralPath $copy}
    [IO.Directory]::Delete($cache)
}
$fixture=Get-Content -Raw fixture.cs
$anchor='var current=System.Diagnostics.Process.GetCurrentProcess();'
if($fixture.Split([string[]]@($anchor),[StringSplitOptions]::None).Length -ne 2){throw 'postcommit-anchor'}
$fixture.Replace($anchor,$anchor+' if(System.IO.File.Exists(System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"postcommit-fault"))){System.Threading.Thread.Sleep(2000);return;}') | Set-Content fixture.cs
node "$PSScriptRoot/../resume-check.mjs" $packages['0.2.0-rc.2.20261211.2'] $packages['0.2.0-rc.2.20261214.1'] next
if($LASTEXITCODE){throw 'successor-build'}
node "$PSScriptRoot/postcommit-fixture.mjs"
if($LASTEXITCODE){throw 'postcommit-wrapper'}
$verifier=$recovery.GetType('GeaUpdate.ManagedInstallation',$true)
$msiRouting=Get-GeaMsiRouting (Join-Path $PWD "candidate/Synear-GEA-$version.msi") $verifier $version
$media=Join-Path $env:RUNNER_TEMP 'win11-input'
$null=New-Item -ItemType Directory -Path (Join-Path $media 'candidate')
Copy-Item -LiteralPath 'candidate/replay.exe','candidate/manifest.txt',"candidate/Synear-GEA-$version.msi" -Destination (Join-Path $media 'candidate')
Copy-Item -LiteralPath $packages['0.2.0-rc.2.20261211.2'] -Destination (Join-Path $media 'previous.exe')
Copy-Item -LiteralPath 'successor/replay.exe' -Destination (Join-Path $media 'postcommit.exe')
$hashes=@{'postcommit.exe'=(Get-FileHash -LiteralPath 'successor/replay.exe').Hash.ToLowerInvariant()}
foreach($file in Get-ChildItem -LiteralPath candidate -File | Where-Object Extension -in '.exe','.msi','.txt') { $hashes[$file.Name]=(Get-FileHash -LiteralPath $file.FullName).Hash.ToLowerInvariant() }
@{schema='gea-win11-prepared/v1';msiRouting=$msiRouting;sourceTreeSha256=$tree;head=$env:GITHUB_SHA;productSource=$product;run=$env:GITHUB_RUN_ID;attempt=$env:GITHUB_RUN_ATTEMPT;version=$version;unsigned=$true;limited=$true;scope='per-user-non-managed';files=$hashes;baseline=@{version='0.2.0-rc.2.20261211.2';sha256=(Get-FileHash -LiteralPath $packages['0.2.0-rc.2.20261211.2']).Hash.ToLowerInvariant();signature='Valid';timestamped=$true}} | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $media 'prepared.json')
& "$env:WINDIR/System32/tar.exe" -cf "$env:RUNNER_TEMP/gea-updates.tar" -C $media .
if($LASTEXITCODE) { throw 'Encrypted input archive failed' }
