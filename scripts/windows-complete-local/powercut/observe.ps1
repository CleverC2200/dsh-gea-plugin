if ((Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o') -eq (Get-Content C:\GeaTest\initial.txt)) {return}
. "$PSScriptRoot\common.ps1"
try {
    Boot
    SendPolicy
    if (!(Test-Path $exe) -and (Test-Path "C:\GeaTest\previous.exe") -and !(Test-Path "C:\GeaTest\seeded")) {
        Set-Content C:\GeaTest\seeded (BootId)
        Send baseline-start @{installer=(Get-FileHash $setup).Hash}
        $p=Start-Process "$PSScriptRoot\previous.exe" -ArgumentList '/S /D=C:\GEA' -PassThru
        if (!$p.WaitForExit(780000) -or $p.ExitCode -ne 0 -or !(Test-Path $exe)) {throw 'baseline-failed'}
        $hash=(Get-FileHash 'C:\GEA\resources\app.asar').Hash
        if ($hash -ne 'F7D12312C63B335002FDABBDE49CC2BF99ACE37C26AD52273A5B4CD336483B78') {throw 'baseline-hash'}
        foreach ($i in 1..3) {
            $dir="C:\GEA.new-{$([Guid]::NewGuid())}"
            $null=New-Item -Type Directory "$dir\resources"
            Copy-Item $exe "$dir\GEA Desktop.exe"
            Copy-Item 'C:\GEA\resources\app.asar' "$dir\resources\app.asar"
            if ($i -eq 2) {Copy-Item 'C:\GEA\7zip-installer-LICENSE.txt' $dir}
        }
        Send baseline-ready @{hash=$hash;pending=(Test-Path $plan)}
        $wire.Close()
        shutdown.exe /s /t 5 /d p:0:0
        return
    }
    $media=Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=5' | Where-Object VolumeName -eq 'INITUPDATE' | Select-Object -First 1
    if ($media) {
        $drive=$media.DeviceID
        & "$drive\arm.ps1" (Get-Content "$drive\phase.txt")
        return
    }
    Send observer @{mediaAbsent=$true;registration=(Registration)}
    $receipt='C:\GeaTest\verified.txt'
    if (Test-Path $receipt) {
        Start-Sleep -Seconds 60
        $unchanged=(Get-Content $receipt) -eq (Get-FileHash $events).Hash
        $clients=@(Get-CimInstance Win32_Process -Filter "Name='GEA Desktop.exe'" | Where-Object ExecutablePath -eq $exe)
        Send relogin @{unchanged=$unchanged;clients=$clients.Count;pending=(Test-Path $plan);entry=[bool](Command);version=(Status)}
        return
    }
    $limit=(Get-Date).AddMinutes(20)
    $tick=0
    $last=''
    do {
        $clients=@(Get-CimInstance Win32_Process -Filter "Name='GEA Desktop.exe'" | Where-Object ExecutablePath -eq $exe)
        $started=@($clients | Where-Object { $_.CommandLine -match '(?:^|\s)--updated(?:\s|$)' -and $_.CommandLine -notmatch '--type=' })
        $windows=@(Get-Process 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe -and $_.MainWindowHandle -ne 0 })
        $hosts=@($clients | Where-Object { $_.CommandLine -match 'dsh-desktop-host[\\/]lib[\\/]index.js' -and $_.ParentProcessId -in $windows.Id })
        $pending=Test-Path $plan
        $runonce=[bool](Command)
        $v=Status
        $state=[ordered]@{version=$v;windows=$windows.Count;updated=$started.Count;host=$hosts.Count;pending=$pending;entry=$runonce;resumed=[bool](HasLog ' resume$');ready=[bool](HasLog 'update-window')}
        $json=$state|ConvertTo-Json -Compress
        if ($last -ne $json -or $tick%10 -eq 0) {Send observation $state; $last=$json}
        if ($state.ready -and $state.resumed -and $v -eq $version -and $windows.Count -eq 1 -and $hosts.Count -eq 1 -and $started.Count -eq 1 -and !$pending -and !$runonce) {break}
        if (!$pending -and (HasLog 'previous-window')) {break}
        $tick++
        Start-Sleep -Seconds 3
    }while ((Get-Date) -lt $limit)
    Diagnostic
    Send registered (Registration)
    $list=[IO.File]::ReadAllLines('C:\GeaTest\manifest.txt',[Text.Encoding]::Unicode)
    $checked=0
    $mismatches=0
    $unreadable=0
    $sha=[Security.Cryptography.SHA256]::Create()
    for ($i=1;$i -lt $list.Length-1;$i+=2) {
        if (!$list[$i].StartsWith('F')) {continue}
        $file='C:\GEA\'+$list[$i+1]
        try {
            $stream=[IO.File]::OpenRead($file)
            try {$value=[BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','')} finally {$stream.Dispose()}
            if($value -ne $list[$i].Substring(1)) {$mismatches++}
            $checked++
        } catch {$unreadable++}
    }
    $state.checked=$checked
    $state.mismatches=$mismatches
    $state.unreadable=$unreadable
    $state.mainHash=(Get-FileHash -LiteralPath $exe -ErrorAction SilentlyContinue).Hash
    $state.archiveHash=(Get-FileHash -LiteralPath 'C:\GEA\resources\app.asar' -ErrorAction SilentlyContinue).Hash
    Send result $state
    if ($state.ready) {Set-Content $receipt (Get-FileHash $events).Hash}
    $wire.Close()
    shutdown.exe /s /t 10 /d p:0:0
} catch {Fail $_;throw}
