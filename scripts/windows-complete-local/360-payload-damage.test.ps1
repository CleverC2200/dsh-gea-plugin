$ErrorActionPreference='Stop'
. "$PSScriptRoot/360-payload-damage.ps1"
$tempRoot=if($IsWindows){[IO.Path]::GetTempPath()}else{'/private/tmp'}
$root=[IO.Path]::Combine($tempRoot,'gea-marker-damage-'+[guid]::NewGuid().ToString('N'))
$null=[IO.Directory]::CreateDirectory($root)
try {
    $app=Join-Path $root 'app'
    $null=New-Item -ItemType Directory $app
    $target=Join-Path $app 'version'
    $source=Join-Path $root 'source'
    [IO.File]::WriteAllBytes($source,[Text.Encoding]::UTF8.GetBytes("marker`r`n"))
    Copy-Item $source $target
    $hash=(Get-FileHash $source).Hash.ToLowerInvariant()
    $manifest=Join-Path $root 'manifest.txt'
    [IO.File]::WriteAllText($manifest,"GEA_APPLICATION_MANIFEST_V1`r`nF$hash`r`nversion`r`nEND`r`n",[Text.Encoding]::Unicode)
    $time=[datetime]::new(2020,1,2,3,4,6,[DateTimeKind]::Utc)
    [IO.File]::SetLastWriteTimeUtc($target,$time)
    [IO.File]::SetAttributes($target,[IO.FileAttributes]::ReadOnly)
    $attributes=[IO.File]::GetAttributes($target)
    $result=Invoke-GeaSingleByteDamage -Root $app -ExpectedFile $source -Manifest $manifest
    $after=[IO.File]::ReadAllBytes($target)
    $expected=[IO.File]::ReadAllBytes($source)
    if($after.Length-ne $expected.Length -or $after[0]-ne ($expected[0]-bxor 1) -or
        [Convert]::ToBase64String($after[1..($after.Length-1)])-ne [Convert]::ToBase64String($expected[1..($expected.Length-1)]) -or
        [IO.File]::GetLastWriteTimeUtc($target)-ne $time -or [IO.File]::GetAttributes($target)-ne $attributes) { throw 'Readonly damage did not preserve exact metadata or one-byte contract' }
    $failed=$false
    try { $null=Invoke-GeaSingleByteDamage -Root $app -ExpectedFile $source -Manifest $manifest } catch { $failed=$true }
    if(!$failed -or [IO.File]::GetAttributes($target)-ne $attributes -or [IO.File]::GetLastWriteTimeUtc($target)-ne $time) { throw 'Already modified marker was not safely rejected' }
    if(!$result.sameLength -or !$result.sameTimestamp -or !$result.sameAttributes -or !$result.changedOneByte) { throw 'Wrong damage receipt' }
    [IO.File]::SetAttributes($target,[IO.FileAttributes]::Normal)
    [IO.File]::WriteAllBytes($target,$expected)
    [IO.File]::SetLastWriteTimeUtc($target,$time)
    [IO.File]::SetAttributes($target,$attributes)
    $wrongManifest=Join-Path $root 'wrong-manifest.txt'
    [IO.File]::WriteAllText($wrongManifest,"GEA_APPLICATION_MANIFEST_V1`r`nF$('0'*64)`r`nversion`r`nEND`r`n",[Text.Encoding]::Unicode)
    $failed=$false
    try { $null=Invoke-GeaSingleByteDamage -Root $app -ExpectedFile $source -Manifest $wrongManifest } catch { $failed=$true }
    if(!$failed -or (Get-FileHash $target).Hash.ToLowerInvariant()-ne $hash -or [IO.File]::GetAttributes($target)-ne $attributes -or [IO.File]::GetLastWriteTimeUtc($target)-ne $time) { throw 'Package inventory mismatch changed the marker' }
    if($IsWindows) {
    $locked=[IO.File]::Open($target,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
    try {
        $failed=$false
        try { $null=Invoke-GeaSingleByteDamage -Root $app -ExpectedFile $source -Manifest $manifest } catch { $failed=$true }
        if(!$failed) { throw 'Locked fixture was unexpectedly writable' }
    } finally { $locked.Dispose() }
    if([IO.File]::GetAttributes($target)-ne $attributes -or [IO.File]::GetLastWriteTimeUtc($target)-ne $time) { throw 'Write failure did not restore metadata in finally' }
    }
    Write-Output "PASS actual readonly marker: single-byte metadata contract; changed payload and wrong inventory rejected; Windows write-failure check=$IsWindows" 
} finally {
    if(Test-Path -LiteralPath $target) { [IO.File]::SetAttributes($target,[IO.FileAttributes]::Normal) }
    Remove-Item -LiteralPath $root -Recurse -Force
}
