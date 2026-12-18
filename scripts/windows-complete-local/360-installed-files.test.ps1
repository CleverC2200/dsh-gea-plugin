$ErrorActionPreference = 'Stop'
Add-Type -Path @(
    (Join-Path $PSScriptRoot '../../desktop/build/RollbackFiles.cs'),
    (Join-Path $PSScriptRoot '../../desktop/build/InstalledFiles.cs')
)
$root = [IO.Directory]::CreateTempSubdirectory('gea-exact-files-').FullName
try {
    $path = Join-Path $root 'resources.pak'
    [IO.File]::WriteAllBytes($path, [byte[]](1, 2, 3, 4))
    $time = [IO.File]::GetLastWriteTimeUtc($path)
    $files = [Collections.Generic.Dictionary[string,string]]::new()
    $files.Add('resources.pak', (Get-FileHash $path -Algorithm SHA256).Hash.ToLowerInvariant())
    if (-not [GeaUpdate.InstalledFiles]::Verify($root, $files, $null)) { throw 'Exact payload rejected' }
    [IO.File]::WriteAllBytes($path, [byte[]](1, 2, 3, 5))
    [IO.File]::SetLastWriteTimeUtc($path, $time)
    if ([GeaUpdate.InstalledFiles]::Verify($root, $files, $null)) { throw 'Same-size damage accepted' }
    Remove-Item $path
    if ([GeaUpdate.InstalledFiles]::Verify($root, $files, $null)) { throw 'Missing payload accepted' }
    $files.Clear()
    if ([GeaUpdate.InstalledFiles]::Verify($root, $files, $null)) { throw 'Empty manifest accepted' }
    Write-Output 'exact-payload passed; same-size-damage rejected; missing rejected; empty rejected'
} finally {
    Remove-Item -LiteralPath $root -Recurse -Force
}
