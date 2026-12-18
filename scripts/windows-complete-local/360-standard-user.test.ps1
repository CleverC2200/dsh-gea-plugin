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
