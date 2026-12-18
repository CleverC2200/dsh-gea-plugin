$ErrorActionPreference='Stop'
Add-Type -Path (Join-Path $PSScriptRoot '../../desktop/build/InstallerSource.cs') -CompilerOptions '/langversion:5'
$folder=[IO.Directory]::CreateTempSubdirectory('gea-source-').FullName
if (!$IsWindows) { $folder=(& node -p 'require("node:fs").realpathSync(process.argv[1])' $folder).Trim() }
try {
    $original=Join-Path $folder 'original/replay.exe'
    $cache=Join-Path $folder 'retained'
    $null=New-Item -ItemType Directory (Split-Path $original)
    [IO.File]::WriteAllText($original,'trusted installer source')
    try { [GeaUpdate.InstallerSource]::Retain($original,$cache,[Func[string,long]]{param($path) 0}); throw 'No space accepted' } catch { if ($_.Exception.ToString() -notmatch 'GEA_INSTALL_SOURCE_SPACE') { throw } }
    if ([IO.File]::ReadAllText($original) -ne 'trusted installer source') { throw 'Space failure changed original' }
    $saved=[GeaUpdate.InstallerSource]::Retain($original,$cache)
    $hash=[GeaUpdate.InstallerSource]::Digest($saved)
    Remove-Item $original
    if ([IO.File]::ReadAllText($saved) -ne 'trusted installer source') { throw 'Lost durable source after download was removed' }
    if ([GeaUpdate.InstallerSource]::Retain($saved,$cache) -ne $saved) { throw 'Same retained source changed identity' }
    [IO.File]::WriteAllText($original,'trusted installer source')
    [IO.File]::WriteAllText($saved,'conflicting retained bytes')
    try { [GeaUpdate.InstallerSource]::Retain($original,$cache); throw 'Conflict accepted' } catch { if ($_.Exception.ToString() -notmatch 'GEA_INSTALL_SOURCE_MISMATCH') { throw } }
    if ([IO.File]::ReadAllText($saved) -ne 'conflicting retained bytes') { throw 'Conflicting source overwritten' }
    if ([GeaUpdate.InstallerSource]::Release($saved,$cache,$hash)) { throw 'Conflicting source removed' }
    [IO.File]::WriteAllText($saved,'trusted installer source')
    $unknown=Join-Path (Split-Path $saved) 'unknown'
    [IO.File]::WriteAllText($unknown,'preserve')
    if ([GeaUpdate.InstallerSource]::Release($saved,$cache,$hash)) { throw 'Unknown cache files removed' }
    Remove-Item $unknown
    if (![GeaUpdate.InstallerSource]::Release($saved,$cache,$hash) -or (Test-Path $saved)) { throw 'Known unreferenced retained source not released' }
    Write-Host 'PASS durable source retention, removed download, repeat reentry, digest conflict preserved'
} finally { Remove-Item $folder -Recurse -Force }
