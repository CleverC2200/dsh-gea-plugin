if ((Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o') -eq (Get-Content C:\GeaTest\initial.txt)) {return}
. "$PSScriptRoot\common.ps1"
try {
    Boot
    $media=Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=5' | Where-Object VolumeName -eq 'INITUPDATE' | Select-Object -First 1
    if ($media) {
        $drive=$media.DeviceID
        & "$drive\arm.ps1" (Get-Content "$drive\phase.txt")
        return
    }
    Send observer @{mediaAbsent=$true}
    $limit=(Get-Date).AddMinutes(14)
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
        $tick++
        Start-Sleep -Seconds 3
    }while ((Get-Date) -lt $limit)
    foreach($line in Get-Content -LiteralPath $events -ErrorAction SilentlyContinue | Select-Object -Last 14) {
        if ($line -match '^\d{4}-.* (armed|resume|window-or-host-not-ready|install-exit|launch-update|finished|launch-previous|previous-window|update-window|waiting-for-engine|error)') {Send recovery @{stage=$line}}
    }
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
} catch {Fail $_;throw}
