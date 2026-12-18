$ErrorActionPreference='Stop'
Add-Type -Path (Join-Path $PSScriptRoot '../../desktop/build/RebootContinuation.cs')
$folder=[IO.Directory]::CreateTempSubdirectory('gea-reboot-').FullName
try {
    $state=Join-Path $folder 'journal'
    $read=[Func[string]]{ if ([IO.File]::Exists($state)) { [IO.File]::ReadAllText($state) } else { [NullString]::Value } }
    $write=[Action[string]]{ param($value) [IO.File]::WriteAllText($state,$value) }
    $boot=[Func[string]]{ 'boot-one' }
    foreach ($code in 3010,1641) {
        if (Test-Path $state) { Remove-Item $state }
        $protocol=[GeaUpdate.RebootContinuation]::new($read,$write,$boot)
        $protocol.Arm()
        $protocol.Installed($code)
        $protocol.Installed(0)
        $resumed=[GeaUpdate.RebootContinuation]::new($read,$write,$boot)
        if ($resumed.BeforeVerify() -ne $code) { throw 'Same boot accepted pending reboot as ready' }
        if (![IO.File]::ReadAllText($state).Contains('installed-pending-reboot')) { throw 'Pending result was discarded' }
        $next=[GeaUpdate.RebootContinuation]::new($read,$write,[Func[string]]{ 'boot-two' })
        if ($next.BeforeVerify() -ne 0) { throw 'Boot transition could not resume verification' }
        $again=[GeaUpdate.RebootContinuation]::new($read,$write,[Func[string]]{ 'boot-two' })
        if ($again.BeforeVerify() -ne 0 -or ![IO.File]::ReadAllText($state).Contains('verifying')) { throw 'Second interruption lost verification progress' }
    }
    Write-Host 'PASS durable reboot continuation: 3010/1641, same boot blocked, next boot and second interruption retained'
} finally { Remove-Item $folder -Recurse -Force }
. (Join-Path $PSScriptRoot '360-reboot.ps1')
$folder=[IO.Directory]::CreateTempSubdirectory('gea-reboot inventory spaces-').FullName
try {
    $app=Join-Path $folder 'synthetic app'
    $manifest=Join-Path $folder 'bundle manifest.txt'
    $systemManifest=Join-Path $folder 'system manifest.txt'
    $null=New-Item -Type Directory (Join-Path $app 'resources') -Force
    [IO.File]::WriteAllText((Join-Path $app 'GEA Desktop.exe'),'original executable')
    [IO.File]::WriteAllText((Join-Path $app 'resources/app.asar'),'original archive')
    $differentCwd=New-Item -Type Directory (Join-Path $folder 'not a repository cwd')
    Push-Location $differentCwd.FullName
    try {
        $module=Join-Path $PSScriptRoot 'installer-recovery.mjs'
        node --input-type=module -e 'import{pathToFileURL}from"node:url";const{writeApplicationManifest}=await import(pathToFileURL(process.argv[1]).href);await writeApplicationManifest(process.argv[2],process.argv[3]);' $module $app $manifest
        if ($LASTEXITCODE) { throw 'Cannot prepare independent manifest' }
        Assert-GeaRebootInventory $app $manifest $false
        $lines=[Collections.Generic.List[string]]::new()
        $lines.AddRange([string[]]([IO.File]::ReadAllText($manifest,[Text.Encoding]::Unicode).Split([string[]]@("`r`n"),[StringSplitOptions]::None)))
        $lines.InsertRange($lines.Count-2,[string[]]@('Fa05f99734f7c4822fefc12b367af21fd0976ed6608752fb1e1e80b6ece7ecbbb','d3dcompiler_47.dll'))
        [IO.File]::WriteAllText($systemManifest,($lines -join "`r`n"),[Text.UnicodeEncoding]::new($false,$false))
        Assert-GeaRebootInventory $app $systemManifest $true
        [IO.File]::WriteAllText((Join-Path $app 'resources/app.asar'),'changed archive')
        foreach($system in $false,$true) {
            $inputManifest=if($system){$systemManifest}else{$manifest}
            try { Assert-GeaRebootInventory $app $inputManifest $system; throw 'Changed payload accepted' }
            catch { if($_.Exception.Message -ne 'REBOOT_INVENTORY_MISMATCH'){throw} }
        }
        $native=Join-Path $folder 'native log.txt'
        [IO.File]::WriteAllText($native,"prefix MainEngineThread is returning 0`r`nprefix MainEngineThread is returning 3010.`r`n")
        $codes=@(Get-GeaRebootNativeCodes $native)
        if($codes.Count -ne 2 -or $codes[0] -isnot [int] -or $codes[0] -ne 0 -or $codes[1] -isnot [int] -or $codes[1] -ne 3010){throw 'Native code type or value changed'}
        $json=@{nativeCode=$codes[-1]}|ConvertTo-Json -Compress
        if($json -notmatch '"nativeCode":3010'){throw 'Native code was serialized as a string'}
        Write-Host 'PASS reboot inventory bundled/system and numeric native codes from non-repository cwd with spaces'
    } finally { Pop-Location }
} finally { Remove-Item $folder -Recurse -Force }
