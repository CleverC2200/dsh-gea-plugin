if ((Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o') -eq (Get-Content C:\GeaTest\initial.txt)) {return}
. "$PSScriptRoot\common.ps1"
try {
    Boot
    SendPolicy
    if (!(Test-Path $exe) -and (Test-Path "C:\GeaTest\previous.exe") -and !(Test-Path "C:\GeaTest\seeded")) {
        Set-Content C:\GeaTest\seeded (BootId)
        Seed
        return
    }
    $media=Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=5' | Where-Object VolumeName -eq 'INITUPDATE' | Select-Object -First 1
    if ($media) {
        $drive=$media.DeviceID
        $scenario=Get-Content "$drive\phase.txt"
        & "$drive\arm.ps1" $scenario
        if ($scenario -ne 'owner-normal') {return}
    }
    $protected=Test-Path 'C:\GeaTest\protected'
    $install=if($protected){Join-Path $env:LOCALAPPDATA 'GEA-Desktop'}else{'C:\GEA'}
    $exe=Join-Path $install 'GEA Desktop.exe'
    Send observer @{mediaAbsent=(!$media);registration=(Registration);protected=$protected}
    $receipt='C:\GeaTest\verified.txt'
    if (Test-Path $receipt) {
        Start-Sleep -Seconds 60
        $unchanged=(Get-Content $receipt) -eq (Get-FileHash $events).Hash
        $clients=@(Get-CimInstance Win32_Process -Filter "Name='GEA Desktop.exe'" | Where-Object ExecutablePath -eq $exe)
        Send relogin @{unchanged=$unchanged;clients=$clients.Count;pending=(Test-Path $plan);entry=[bool](Command);version=(Status)}
        return
    }
    $limit=(Get-Date).AddMinutes(43)
    $tick=0
    $last=''
    do {
        WatchProgress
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
        if ($state.ready -and ($state.resumed -or $media) -and $v -eq $version -and $windows.Count -eq 1 -and $hosts.Count -eq 1 -and $started.Count -eq 1 -and !$pending -and !$runonce) {break}
        if ($tick%10 -eq 0 -and (Test-Path $events)) {
            $stage=[string](Get-Content $events -Tail 1 -ErrorAction SilentlyContinue)
            if ($stage -match ' (resume|armed|user-install|install-exit|shortcuts-ready|registration-unconfirmed|finished|error|shortcut-error|progress-error|launch-update|update-window|owner-mismatch|waiting-for-engine)( [a-zA-Z0-9.-]+)?$') {Send status @{last=[string]$Matches[0]}}
        }
        if ($tick -gt 12 -and !$state.ready -and (HasLog ' finished [1-9]')) {break}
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
        $file=Join-Path $install $list[$i+1]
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
    $state.archiveHash=(Get-FileHash -LiteralPath (Join-Path $install 'resources\app.asar') -ErrorAction SilentlyContinue).Hash
    $state.protected=$protected
    $state.location=([string](Get-ItemProperty $registry -ErrorAction SilentlyContinue).InstallLocation).TrimEnd('\') -eq $install
    $state.consent=$script:seenConsent
    $state.links=CheckLinks
    $state.closed=!(Get-Process 'GEA-Recovery' -ErrorAction SilentlyContinue)
    $state.userOwned=if(Test-Path $exe){(Get-Acl $exe).Owner.EndsWith('\GeaTest')}else{$false}
    if ($protected) {
        $state.originalExe=(Get-FileHash 'C:\GEA\GEA Desktop.exe').Hash
        $state.originalArchive=(Get-FileHash 'C:\GEA\resources\app.asar').Hash
    }
    $state.verified=[bool](HasLog ' verified-files 15507$')
    $state.repaired=(HasLog ' payload-damaged$') -and (HasLog ' repair-start$')
    $state.retained=[IO.File]::ReadAllText('C:\GEA\local-user-note.test') -eq 'keep-me'
    Send result $state
    if ($state.ready) {Set-Content $receipt (Get-FileHash $events).Hash}
    $wire.Close()
    shutdown.exe /s /t 10 /d p:0:0
} catch {Fail $_;throw}
