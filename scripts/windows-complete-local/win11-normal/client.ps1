param([string]$Action,[string]$Version,[string]$Kind,[string]$PathHint)
$ErrorActionPreference='Stop'
. "$PSScriptRoot\360-standard-user.ps1"
. "$PSScriptRoot\360-ui.ps1"
$token=Get-GeaStandardToken
if($token.isElevated -or $token.integrity -ne 8192 -or $token.elevationType -ne 1 -or $env:COMPUTERNAME -ne 'GEA-VM' -or $env:USERNAME -notmatch '^Test(Fresh|Old|Recent|Retry)$'){throw 'standard'}
$link=Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Synear GEA.lnk'
if($Action -eq 'settled'){
    if($Kind -eq 'msi'){
        $state=Get-ItemProperty -LiteralPath 'HKCU:\Software\Synear GEA\Installer' -ErrorAction SilentlyContinue
        return [int]($state.Version -eq $Version -and !(Test-Path -LiteralPath 'HKCU:\Software\Synear GEA\PendingUpdate'))
    }
    $state=Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\6a6743eb-e8a2-51c1-bd58-37428caebe5c' -ErrorAction SilentlyContinue
    return [int]($state.DisplayVersion -eq $Version)
}
if($Action -eq 'nsis-diagnostic'){
    $plan=Get-Content "$PSScriptRoot\identity.json" -Raw | ConvertFrom-Json
    if($plan.diagnostic -cne 'nsis-b' -or $plan.acceptance -ne $false -or $plan.target.signed -ne $false){throw 'profile'}
    $id='6a6743eb-e8a2-51c1-bd58-37428caebe5c'
    $uninstall=Get-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$id"
    $location=(Get-ItemProperty "HKCU:\Software\$id").InstallLocation
    $target=(New-Object -ComObject WScript.Shell).CreateShortcut($link).TargetPath
    if(!(Test-Path $link) -or !$location -or $uninstall.DisplayVersion -ne $Version -or
        $target -ine (Join-Path $location 'GEA Desktop.exe') -or !(Test-Path $target)){throw 'registration'}
    $sign=Get-AuthenticodeSignature -LiteralPath $target
    if($Version -eq $plan.target.version){
        if($env:USERNAME -ne 'TestFresh' -or $sign.Status -ne 'NotSigned'){throw 'fresh'}
    }elseif($sign.SignerCertificate.Thumbprint -ne 'E99B9C940D9687EE20540E0B9A5D06D7089A06AD' -or !$sign.TimeStamperCertificate -or $sign.Status -ne 'Valid'){throw 'signature'}
    return $target
}
if($Action -eq 'registration'){
    $reg=Get-GeaStandardRegistration
    $target=(New-Object -ComObject WScript.Shell).CreateShortcut($link).TargetPath
    if(!(Test-Path -LiteralPath $link) -or (Split-Path $target -Leaf) -ine 'GEA Desktop.exe'){throw 'shortcut'}
    $dir=Split-Path $target
    if($Kind -eq 'msi'){
        if((Test-Path -LiteralPath 'HKCU:\Software\Synear GEA\PendingUpdate') -or $reg.hkcu.version -ne $Version -or $reg.hkcu.location.TrimEnd('\') -ine $dir -or $reg.msi.Count -ne 1 -or $reg.msi[0].mainPath -ine $target){throw 'msi'}
    }elseif($reg.hkcu.legacyVersion -ne $Version -or $reg.hkcu.legacyLocation.TrimEnd('\') -ine $dir){throw 'legacy'}
    $sign=Get-AuthenticodeSignature -LiteralPath $target
    if($sign.SignerCertificate.Thumbprint -ne 'E99B9C940D9687EE20540E0B9A5D06D7089A06AD' -or !$sign.TimeStamperCertificate -or $sign.Status -ne 'Valid'){throw 'signature'}
    return $target
}
$exe=$PathHint
if($Action -eq 'responsive'){
    $app=Get-Process -Id ([int]$Version)
    return [int]($app.Path -ieq $exe -and $app.MainWindowHandle -ne 0 -and $app.Responding)
}
if($Action -eq 'compiler'){
    $file=Join-Path (Split-Path $exe) 'd3dcompiler_47.dll'
    $source=(Get-ItemProperty -LiteralPath 'HKCU:\Software\Synear GEA\Installer').CompilerSource
    if($source -eq 'system'){
        $system=Join-Path $env:SystemRoot 'System32\d3dcompiler_47.dll'
        if((Test-Path $file) -or (Get-AuthenticodeSignature $system).Status -ne 'Valid'){throw 'system-compiler'}
        return 'system'
    }
    return (Get-FileHash -LiteralPath $file).Hash.ToLowerInvariant()
}
if($Action -eq 'launch'){
    if((New-Object -ComObject WScript.Shell).CreateShortcut($link).TargetPath -ine $exe){throw 'shortcut'}
    Start-Process -FilePath $link
    return
}
if($Action -eq 'exit'){
    $driver=Get-Command Invoke-Gea360UiAction
    $uiDriver=$driver.ScriptBlock
    try { $window=Wait-Gea360Ui $uiDriver @('workspace','failed','recovery') 90 } catch { return ('driver-'+$_.Exception.GetType().Name+'-'+$_.InvocationInfo.ScriptLineNumber) }
    if($window.state -ne 'workspace' -or $window.pid -ne [int]$Version){return ('window-'+$window.state)}
    $quit=Request-Gea360NormalExit $uiDriver $window.pid
    if(!$quit.requested){return ('quit-'+$quit.reason)}
    return $quit.method
}
$rows=Get-CimInstance Win32_Process
$parents=@($rows | Where-Object {$_.ExecutablePath -ieq $exe -and $_.CommandLine -notmatch '--type=|--expose-internals'})
if($Action -eq 'closed'){return [int]($parents.Count -eq 0)}
foreach($app in $parents){
    $window=Get-Process -Id $app.ProcessId -ErrorAction SilentlyContinue
    if(!$window -or !$window.MainWindowHandle -or $window.MainWindowTitle -notmatch 'GEA|DeepSeek'){continue}
    $backend=$rows | Where-Object {$_.ParentProcessId -eq $app.ProcessId -and $_.CommandLine -match 'dsh-desktop-host[\\/]lib[\\/]index.js'} | Select-Object -First 1
    if(!$backend){continue}
    foreach($id in $app.ProcessId,$backend.ProcessId){
        $info=Get-GeaStandardToken $id
        if($info.sid -ne $token.sid -or $info.sessionId -ne $token.sessionId -or $info.isElevated -or $info.integrity -ne 8192){throw 'identity'}
    }
    $ports=@(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object {$_.OwningProcess -eq $backend.ProcessId} | Select-Object -ExpandProperty LocalPort)
    if($ports.Count -eq 0){continue}
    if($Kind -eq 'msi' -and $Action -eq 'successor' -and ![GeaStandardToken]::Ready((Split-Path $exe),$Version,$app.ProcessId)){continue}
    return (@{client=$app.ProcessId;backend=$backend.ProcessId;ports=$ports;updated=($app.CommandLine -match '(?:^|\s)--updated(?:\s|$)')}|ConvertTo-Json -Compress)
}
return 'null'
