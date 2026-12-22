function Invoke-GeaSingleByteDamage {
    param([Parameter(Mandatory)][string]$Root,[Parameter(Mandatory)][string]$ExpectedFile,[Parameter(Mandatory)][string]$Manifest)
    $ErrorActionPreference='Stop'
    $rootPath=[IO.Path]::GetFullPath($Root).TrimEnd([IO.Path]::DirectorySeparatorChar)
    $target=Join-Path $rootPath 'version'
    foreach($file in @($target,[IO.Path]::GetFullPath($ExpectedFile),[IO.Path]::GetFullPath($Manifest))) {
        if(![IO.File]::Exists($file)) { throw 'Damage fixture input is missing' }
        for($item=$file;$item;$item=Split-Path $item) {
            if((Get-Item -LiteralPath $item -Force).Attributes-band [IO.FileAttributes]::ReparsePoint) { throw 'Damage fixture input crosses a link' }
        }
    }
    $metadata=Get-Item -LiteralPath $target -Force
    $attributes=$metadata.Attributes
    $allowed=[IO.FileAttributes]::ReadOnly-bor [IO.FileAttributes]::Archive-bor [IO.FileAttributes]::Normal
    if($attributes-band (-bnot $allowed)) { throw 'Damage fixture marker has unexpected attributes' }
    $timestamp=$metadata.LastWriteTimeUtc
    $bytes=[IO.File]::ReadAllBytes($target)
    $expected=[IO.File]::ReadAllBytes($ExpectedFile)
    if([Convert]::ToBase64String($bytes)-cne [Convert]::ToBase64String($expected) -or
        [Text.Encoding]::UTF8.GetString($expected)-cnotmatch '^marker\r?\n$') { throw 'Damage fixture is not the intact synthetic version marker' }
    $hash=(Get-FileHash -LiteralPath $ExpectedFile -Algorithm SHA256).Hash.ToLowerInvariant()
    $lines=[IO.File]::ReadAllText($Manifest,[Text.Encoding]::Unicode).Split(@("`r`n"),[StringSplitOptions]::None)
    $positions=@(for($i=1;$i-lt $lines.Length-1;$i+=2) { if($lines[$i+1]-ceq 'version') { $i } })
    if($lines[0]-cne 'GEA_APPLICATION_MANIFEST_V1' -or $positions.Count-ne 1 -or $lines[$positions[0]]-cne "F$hash" -or $lines[-2]-cne 'END') { throw 'Damage marker is not bound to this exact package inventory' }
    $changed=[byte[]]$bytes.Clone()
    $changed[0]=$changed[0]-bxor 1
    try {
        [IO.File]::SetAttributes($target,($attributes-band (-bnot [IO.FileAttributes]::ReadOnly)))
        [IO.File]::WriteAllBytes($target,$changed)
    } finally {
        try { [IO.File]::SetLastWriteTimeUtc($target,$timestamp) }
        finally { [IO.File]::SetAttributes($target,$attributes) }
    }
    $actual=[IO.File]::ReadAllBytes($target)
    if([Convert]::ToBase64String($actual)-cne [Convert]::ToBase64String($changed) -or
        [IO.File]::GetLastWriteTimeUtc($target)-ne $timestamp -or [IO.File]::GetAttributes($target)-ne $attributes) { throw 'Damage fixture metadata or bytes are unconfirmed' }
    @{sameLength=$true;sameTimestamp=$true;sameAttributes=$true;changedOneByte=$true;intactHash=$hash;changedHash=(Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLowerInvariant()}
}
