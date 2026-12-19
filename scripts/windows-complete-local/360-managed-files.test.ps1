$ErrorActionPreference = 'Stop'
Add-Type -Path @((Join-Path $PSScriptRoot '../../desktop/build/RollbackFiles.cs'), (Join-Path $PSScriptRoot '../../desktop/build/ManagedInstallation.cs')) -CompilerOptions '/langversion:5'
$root = [IO.Directory]::CreateTempSubdirectory('gea-trusted-managed-').FullName
try {
    $null = New-Item -Type Directory (Join-Path $root 'resources')
    [string[]]$names = @('GEA Desktop.exe', 'resources\app.asar', 'old-only.dll')
    $trusted = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($name in $names) {
        $path = Join-Path $root ($name.Replace('\', [IO.Path]::DirectorySeparatorChar))
        [IO.File]::WriteAllText($path, 'original')
        $trusted.Add($name, (Get-FileHash $path).Hash.ToLowerInvariant())
    }
    $verified = [GeaUpdate.ManagedInstallation]::Verify($root, $names, $trusted, $false)
    if ($verified.Count -ne 3) { throw 'Full old package scope was lost' }
    [IO.File]::WriteAllText((Join-Path $root 'old-only.dll'), 'tampered')
    $refused = $false
    try { [GeaUpdate.ManagedInstallation]::Verify($root, $names, $trusted, $false) } catch { $refused = $true }
    if (!$refused) { throw 'Same-length old-only DLL tampering was trusted' }
    if ([IO.File]::ReadAllText((Join-Path $root 'old-only.dll')) -ne 'tampered') { throw 'Unknown DLL was overwritten' }
    [IO.File]::WriteAllText((Join-Path $root 'old-only.dll'), 'original')
    $trusted.Add('d3dcompiler_47.dll', 'a05f99734f7c4822fefc12b367af21fd0976ed6608752fb1e1e80b6ece7ecbbb')
    $verified = [GeaUpdate.ManagedInstallation]::Verify($root, $names, $trusted, $true)
    if ($verified.Count -ne 3) { throw 'System32 layout was rejected' }
    $refused = $false
    try { [GeaUpdate.ManagedInstallation]::Verify($root, $names, $trusted, $false) } catch { $refused = $true }
    if (!$refused) { throw 'Missing local compiler was trusted' }
    [IO.File]::WriteAllText((Join-Path $root 'd3dcompiler_47.dll'), 'original')
    $trusted['d3dcompiler_47.dll'] = (Get-FileHash (Join-Path $root 'd3dcompiler_47.dll')).Hash.ToLowerInvariant()
    $names += 'd3dcompiler_47.dll'
    $verified = [GeaUpdate.ManagedInstallation]::Verify($root, $names, $trusted, $false)
    if ($verified.Count -ne 4) { throw 'Verified local compiler layout was rejected' }
    $trusted.Remove('d3dcompiler_47.dll') > $null
    [IO.File]::Delete((Join-Path $root 'old-only.dll'))
    $refused = $false
    try { [GeaUpdate.ManagedInstallation]::Verify($root, $names, $trusted, $false) } catch { $refused = $true }
    if (!$refused) { throw 'Missing old-only file was trusted' }
    Write-Host 'PASS trusted old inventory rejects same-length/missing DLL and preserves system/local layouts'

} finally { Remove-Item $root -Recurse -Force }
$root = [IO.Directory]::CreateTempSubdirectory('gea-managed-15000-').FullName
try {
    $version = '0.2.0-rc.2.20261215.1'
    $largeNames = [Collections.Generic.List[string]]::new()
    $lines = [Collections.Generic.List[string]]::new()
    $lines.Add($version)
    $hash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    $null = New-Item -Type Directory (Join-Path $root 'resources')
    for ($index = 0; $index -lt 15000; $index++) {
        $name = if ($index -eq 0) { 'GEA Desktop.exe' } elseif ($index -eq 1) { 'resources\app.asar' } else { "resources\部门-$index.dll" }
        $largeNames.Add($name)
        $lines.Add("$hash|$name")
        [IO.File]::WriteAllBytes((Join-Path $root ($name.Replace('\', [IO.Path]::DirectorySeparatorChar))), [byte[]]@())
    }
    $bytes = [Text.Encoding]::UTF8.GetBytes(($lines -join "`r`n"))
    $stream = [IO.MemoryStream]::new($bytes, $false)
    $verified = [GeaUpdate.ManagedInstallation]::Verify($root, $largeNames, $stream, $version, $false)
    if ($verified.Count -ne 15000) { throw 'Full Binary inventory was truncated' }
    $stream = [IO.MemoryStream]::new($bytes, $false)
    $refused = $false
    try { [GeaUpdate.ManagedInstallation]::Verify($root, $largeNames, $stream, 'wrong-version', $false) } catch { $refused = $true }
    if (!$refused) { throw 'Wrong old package identity accepted' }
    Write-Host 'PASS 15000-file Unicode CRLF trusted stream, actual file hashes and wrong-version rejection'
} finally { Remove-Item $root -Recurse -Force }
