param([Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{32}$')][string]$Nonce,[Parameter(Mandatory)][guid]$Vm,[switch]$Setup)
$ErrorActionPreference='Stop'
$port=[IO.Ports.SerialPort]::new('COM1',115200)
$port.WriteTimeout=4000
$port.ReadTimeout=30000
function Report([string]$Line){
    if($Line -cnotmatch '^[a-zA-Z0-9 ._-]{1,210}$'){throw 'report'}
    $ticket=[guid]::NewGuid().ToString('N')
    $port.WriteLine("`n$Nonce report $ticket $Line")
    if($port.ReadLine().Trim() -cne "ACK $Nonce $ticket"){throw 'ack'}
}
function Write-Layers([string]$Native,[string]$Recovery,[string]$Target){
    $row=Read-GeaStandardInstallAttempt $Native $Recovery @{msi=0;recovery=0} 'unused' $Target
    foreach($field in 'nativeMsiCode','innerWrapperMsiCode','coordinatorChildCode','coordinatorCode','progressResult','effectiveDisableMsi'){
        $value=if($null -eq $row[$field]){'unknown'}else{[int]$row[$field]}
        Report "layer $field $value"
    }
    Report "boundary $($row.logBoundary.native) $($row.logBoundary.coordinator)"
    $msi=$row.nativeTrace
    Report "msi fresh-$($msi.fresh) gate-$($msi.checkExecutedBeforeFailure) rollback-$($msi.rollbackObserved) denied-$($msi.accessDenied) policy-$($msi.policyRejected)"
    foreach($action in @($msi.returnValue3|Select-Object -First 6)){Report "msi failure $action"}
    foreach($number in @($msi.errors|Select-Object -First 10)){Report "msi note $number"}
    if(Test-Path -LiteralPath $Native){
        $actions=@(Get-Content -LiteralPath $Native -Encoding Unicode -Tail 2500|Where-Object {$_ -match 'Action (?:start|ended) [0-9:]+: [a-zA-Z0-9_.-]+'}|Select-Object -Last 6)
        foreach($line in $actions){
            if($line -match 'Action (start|ended) ([0-9:]+): ([a-zA-Z0-9_-]+)'){
                $label=Get-GeaStandardMsiAction $Matches[3]
                Report "action $($Matches[1]) $($Matches[2].Replace(':','-')) $label"
            }
        }
    }
    if(Test-Path -LiteralPath $Recovery){
        $rows=@(Get-Content -LiteralPath $Recovery -Encoding UTF8 |ForEach-Object {
            if($_ -cmatch '^native-msi-result ([0-9]+) pid-([0-9]+)'){ "native $($Matches[1]) pid-$($Matches[2])" }
            elseif($_ -cmatch '^\d{4}-\d\d-\d\dT(\d\d:\d\d:\d\d\.\d+)\S* ((?:installer-source-retained|armed|phase-[a-z-]+|managed-[a-z-]+|shortcut|install-[a-z-]+|waiting-for-engine|readiness-[a-z-]+|window-or-host-not-ready|progress-[a-z-]+|launch-update|update-window|error|finished)(?: [A-Za-z0-9_. -]{1,134})?)$'){
                "$($Matches[1].Replace(':','-')) $($Matches[2])"
            }
        })
        Report "trace-count $($rows.Count)"
        $timeouts=@($rows | Where-Object {$_ -match ' readiness-status-timeout$'})
        $io=@($rows | Where-Object {$_ -match ' readiness-status-io -?[0-9]+$'})
        Report "retries timeout-$($timeouts.Count) io-$($io.Count)"
        foreach($entry in @($io|Select-Object -First 3)){Report "retry $entry"}
        foreach($entry in @($rows|Where-Object {$_ -match ' readiness-(parent-connected|parent-disconnected|duration|observed|failed|committed|broker-unresolved|client-exit|observation-unconfirmed)\b'}|Select-Object -Last 8)){Report "checkpoint $entry"}
        if($rows.Count -gt 64){$rows=@($rows[0..14]) + @($rows[-49..-1])}
        foreach($line in $rows){Report "trace $line"}
    }
}
function Sample([int]$Seconds){
    $parts=foreach($image in 'next','GEA-Recovery','msiexec','GEA Desktop'){
        $ids=@(Get-Process -Name $image -ErrorAction SilentlyContinue|Select-Object -First 4 -ExpandProperty Id)
        if($ids.Count){$ids -join '-'}else{'none'}
    }
    $kinds=if($parts[3] -ne 'none'){
        try{
            foreach($item in Get-CimInstance Win32_Process -Filter "Name='GEA Desktop.exe'" -OperationTimeoutSec 3 | Select-Object -First 5){
                $role=if($item.CommandLine -match 'company-bootstrap\.mjs'){'bootstrap'}
                    elseif($item.CommandLine -match 'dsh-desktop-host'){'host'}
                    elseif($item.CommandLine -match '--type=renderer'){'page'}
                    elseif($item.CommandLine -match '--type='){'child'}
                    elseif($item.CommandLine -match '--updated'){'main'}else{'other'}
                "$role-$($item.ProcessId)"
            }
        }catch{'unavailable'}
    }else{'absent'}
    Report "sample $Seconds $($parts -join ' ') $($kinds -join ' ')"
}
$owner=$false
$code=1
try{
    $port.Open()
    $machine=Get-CimInstance Win32_ComputerSystemProduct
    $os=Get-CimInstance Win32_OperatingSystem
    $user=[Security.Principal.WindowsIdentity]::GetCurrent()
    $admin=[Security.Principal.WindowsPrincipal]::new($user).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $name=if($Setup){'GeaSetup'}else{'TestFresh'}
    $plan=Get-Content "$PSScriptRoot\identity.json" -Raw|ConvertFrom-Json
    if($env:COMPUTERNAME -ne 'GEA-VM' -or $user.Name -ine "GEA-VM\$name" -or $env:GITHUB_ACTIONS -or
        $admin -ne [bool]$Setup -or $machine.UUID -ine $Vm.ToString() -or $machine.IdentifyingNumber -cne "GEA-WIN11-$Nonce" -or
        $os.ProductType -ne 1 -or $os.BuildNumber -ne '26100' -or (Get-ExecutionPolicy) -notin 'RemoteSigned','AllSigned' -or
        $plan.diagnostic -cne 'fresh-1618' -or $plan.signed -ne $false -or $plan.version -cne '0.2.0-rc.2.20261218.906'){throw 'environment'}
    if($Setup){
        $owner=$true
        Report "setup 26100 $(Get-ExecutionPolicy)"
        $secret=[Security.SecureString]::new()
        foreach($c in ('G!a9'+[Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))).ToCharArray()){$secret.AppendChar($c)}
        $secret.MakeReadOnly()
        $local=New-LocalUser -Name TestFresh -Password $secret
        if($local.SID.Value -notin (Get-LocalGroupMember -SID 'S-1-5-32-545').SID.Value){Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $local}
        $start=[Diagnostics.ProcessStartInfo]::new("$PSHOME\pwsh.exe",('-NoProfile -NonInteractive -File "'+$PSCommandPath+'" -Nonce '+$Nonce+' -Vm '+$Vm))
        $start.WorkingDirectory=$PSScriptRoot
        $start.UseShellExecute=$false
        $start.UserName='TestFresh'
        $start.Domain=$env:COMPUTERNAME
        $start.Password=$secret
        $start.LoadUserProfile=$true
        $port.Close()
        $child=[Diagnostics.Process]::Start($start)
        if(!$child.WaitForExit(1800000)){throw 'timeout'}
        $port.Open()
        Report "worker $($child.ExitCode)"
        if($child.ExitCode -ne 0){throw 'worker'}
        Report complete
    }else{
        . "$PSScriptRoot\360-standard-user.ps1"
        $token=Get-GeaStandardToken
        if($token.isElevated -or $token.integrity -ne 8192 -or $token.elevationType -ne 1 -or
            'S-1-5-32-544' -in $user.Groups.Value -or 'S-1-5-4' -notin $user.Groups.Value){throw 'token'}
        $env:LOCALAPPDATA=[Environment]::GetFolderPath('LocalApplicationData')
        $env:APPDATA=[Environment]::GetFolderPath('ApplicationData')
        $env:USERPROFILE=[Environment]::GetFolderPath('UserProfile')
        $env:TEMP=$env:TMP=Join-Path $env:LOCALAPPDATA 'Temp'
        $null=[IO.Directory]::CreateDirectory($env:TEMP)
        if((Split-Path $env:USERPROFILE -Leaf) -ine $name){throw 'profile'}
        $env:USERNAME=$name
        Report 'standard 8192'
        $version=$plan.version
        $native="$env:TEMP\Synear-GEA-$version.log"
        $recovery="$env:TEMP\Synear-GEA-$version-recovery.log"
        $target="$env:LOCALAPPDATA\Programs\Synear GEA"
        $exe="$target\GEA Desktop.exe"
        $desktop=Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Synear GEA.lnk'
        $pending='HKCU:\Software\Synear GEA\PendingUpdate'
        $source="$PSScriptRoot\next.exe"
        foreach($file in @($native,$recovery,$target,$desktop,$pending,'HKCU:\Software\Synear GEA\Installer')){
            if(Test-Path -LiteralPath $file){throw 'not-fresh'}
        }
        if((Get-FileHash $source).Hash -ine $plan.sha256 -or (Get-AuthenticodeSignature $source).Status -ne 'NotSigned'){throw 'input'}
        Report 'unsigned verified'
        Sample 0
        $start=[Diagnostics.ProcessStartInfo]::new($source,'/S')
        $start.UseShellExecute=$false
        $start.WorkingDirectory=$PSScriptRoot
        $started=Get-Date
        $watch=[Diagnostics.Stopwatch]::StartNew()
        $task=[Diagnostics.Process]::Start($start)
        $spawned=$task.StartTime
        Report "started $($task.Id)"
        $deadline=$false
        while(!$task.HasExited){
            $left=600000-$watch.ElapsedMilliseconds
            if($left -le 0){$deadline=$true;break}
            if($task.WaitForExit([int][Math]::Min([long]20000,$left))){break}
            if($watch.ElapsedMilliseconds -lt 600000){Sample ([int]$watch.Elapsed.TotalSeconds)}
        }
        if($task.HasExited){$deadline=($task.ExitTime-$spawned).TotalMilliseconds -gt 600000}
        if($deadline){
            Report 'outer timeout'
            if($task.WaitForExit(300000)){Report "late-exit $($task.ExitCode)"}
        }else{Report "outer $($task.ExitCode)"}
        Report "elapsed $($watch.ElapsedMilliseconds)"
        if($task.HasExited){Report "process-ms $([long]($task.ExitTime-$spawned).TotalMilliseconds)"}
        $logs=@(Get-ChildItem -LiteralPath $env:TEMP -File -Filter 'Synear-GEA-ready-*.log' | Where-Object {$_.LastWriteTime -ge $started -and $_.Name -cmatch '^Synear-GEA-ready-\d+\.log$'} | Select-Object -First 2)
        foreach($log in $logs){
            $clientId=$log.BaseName.Split('-')[-1]
            foreach($entry in @(Get-Content -LiteralPath $log.FullName -TotalCount 10)){
                if($entry -cmatch '^(\d{13}) (startup|parent-lost|parent-confirmed|stop|commit|server-error|primary-window|page-ready|host-ready|quit)$'){
                    Report "client $clientId $entry"
                }
            }
        }
        try{Write-Layers $native $recovery $target}catch{Report "log-error $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.GetType().Name)"}
        $faults=Get-WinEvent -FilterHashtable @{LogName='Application';Id=1000,1001,1002;StartTime=$started} -MaxEvents 16 -ErrorAction SilentlyContinue
        foreach($event in @($faults|Where-Object {$_.Message -match 'GEA Desktop\.exe'}|Select-Object -First 3)){
            $reason=if($event.Message -match '\b0x[cC][0-9A-Fa-f]{7}\b'){$Matches[0]}else{'unknown'}
            Report "app-event $($event.Id) $reason"
        }
        $state=Get-ItemProperty -LiteralPath $pending -ErrorAction SilentlyContinue
        if($state -and $state.Phase -cmatch '^[a-z-]{1,64}$'){Report "pending $($state.Phase)"}
        try{$reg=Get-GeaStandardRegistration}
        catch{
            $installed=Get-ItemProperty -LiteralPath 'HKCU:\Software\Synear GEA\Installer' -ErrorAction SilentlyContinue
            Report "registration-unconfirmed $($_.Exception.GetType().Name) $($_.Exception.HResult) version-$($installed.Version -eq $version) shortcut-$(Test-Path $desktop) pending-$([bool]$state)"
            throw
        }
        $registered=$reg.hkcu.version -eq $version -and $reg.hkcu.location -and $reg.hkcu.location.TrimEnd('\') -ieq $target -and $reg.msi.Count -eq 1 -and $reg.msi[0].mainPath -ieq $exe
        $shortcut=(Test-Path $desktop) -and (New-Object -ComObject WScript.Shell).CreateShortcut($desktop).TargetPath -ieq $exe
        Report "end-state registration-$registered desktop-$shortcut pending-$([bool]$state) msi-$($reg.msi.Count)"
        if(!$task.HasExited -or $task.ExitCode -ne 0 -or $state -or !$registered -or !$shortcut){throw 'install'}
        if((Get-FileHash $exe).Hash -ine $plan.executable -or (Get-FileHash "$target\resources\app.asar").Hash -ine $plan.asar){throw 'installed-identity'}
        Report 'application verified'
        $ready=& "$PSScriptRoot\client.ps1" ready $version msi $exe | ConvertFrom-Json
        if(!$ready.client -or !$ready.backend -or !(Get-Process -Id $ready.client).Responding){throw 'readiness'}
        Report "window-host $($ready.client) $($ready.backend)"
        if($deadline){throw 'deadline'}
        Report verified
    }
    $code=0
}catch{
    if(!$port.IsOpen){$port.Open()}
    Report "failed $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.GetType().Name) $($_.Exception.HResult)"
}finally{
    $port.Dispose()
    if($owner){
        Start-Sleep -Seconds 4
        & "$env:SystemRoot\System32\shutdown.exe" /s /t 0
    }
}
exit $code
