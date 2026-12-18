$ErrorActionPreference='Stop'
if (!$IsWindows -or $env:RUNNER_ENVIRONMENT-ne 'github-hosted' -or $env:GITHUB_REPOSITORY-ne 'CleverC2200/dsh-gea-plugin' -or $env:GITHUB_REF_NAME-ne 'codex/gea-360-signed-1215' -or $env:GITHUB_EVENT_NAME-ne 'workflow_dispatch' -or $env:GITHUB_ACTOR-ne 'CleverC2200' -or $env:GITHUB_TRIGGERING_ACTOR-ne 'CleverC2200' -or $env:GEA_WINDOWS_SIGNED-ne '0') { throw 'Dedicated unsigned preparation required' }
$product='ebb4103ce028722079adf410207b26826b778cb9'
& git -C gea diff --exit-code $product -- desktop/build scripts/windows-complete-local/resume-check.mjs scripts/windows-complete-local/resume-check.ps1 scripts/windows-complete-local/resume-fixture.mjs scripts/windows-complete-local/windows-update.mjs scripts/windows-complete-local/360-msi.mjs scripts/windows-complete-local/360-migration.mjs scripts/windows-complete-local/installer-recovery.mjs scripts/windows-complete-local/windows-predecessors.json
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
node "$PSScriptRoot/../resume-check.mjs" $packages['0.2.0-rc.2.20261211.2'] $packages['0.2.0-rc.2.20261214.1']
if($LASTEXITCODE) { throw 'Comparable candidate build failed' }
$media=Join-Path $env:RUNNER_TEMP 'win11-input'
$null=New-Item -ItemType Directory -Path (Join-Path $media 'candidate')
Copy-Item -LiteralPath 'candidate/replay.exe','candidate/manifest.txt',"candidate/Synear-GEA-$version.msi" -Destination (Join-Path $media 'candidate')
Copy-Item -LiteralPath $packages['0.2.0-rc.2.20261211.2'] -Destination (Join-Path $media 'previous.exe')
$hashes=@{}
foreach($file in Get-ChildItem -LiteralPath candidate -File | Where-Object Extension -in '.exe','.msi','.txt') { $hashes[$file.Name]=(Get-FileHash -LiteralPath $file.FullName).Hash.ToLowerInvariant() }
@{schema='gea-win11-prepared/v1';sourceTreeSha256=$tree;head=$env:GITHUB_SHA;productSource=$product;run=$env:GITHUB_RUN_ID;attempt=$env:GITHUB_RUN_ATTEMPT;version=$version;unsigned=$true;limited=$true;scope='per-user-non-managed';files=$hashes;baseline=@{version='0.2.0-rc.2.20261211.2';sha256=(Get-FileHash -LiteralPath $packages['0.2.0-rc.2.20261211.2']).Hash.ToLowerInvariant();signature='Valid';timestamped=$true}} | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $media 'prepared.json')
& "$env:WINDIR/System32/tar.exe" -cf "$env:RUNNER_TEMP/gea-updates.tar" -C $media .
if($LASTEXITCODE) { throw 'Encrypted input archive failed' }
