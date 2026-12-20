param([Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{32}$')][string]$Nonce,[Parameter(Mandatory)][guid]$Vm,[switch]$Probe)
$ErrorActionPreference='Stop'
$port=[IO.Ports.SerialPort]::new($(if($Probe){'COM2'}else{'COM1'}),115200)
$port.ReadTimeout=90000
$port.WriteTimeout=2000
$port.Open()
function Send([string]$Kind,[string]$Data) {
    $port.WriteLine("$Nonce $Kind $([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) $Data")
}
$step='entry'
try {
    Send step entry
    $machine=Get-CimInstance Win32_ComputerSystemProduct
    $os=Get-CimInstance Win32_OperatingSystem
    $user=[Security.Principal.WindowsIdentity]::GetCurrent()
    if($env:COMPUTERNAME -ne 'GEA-VM' -or $user.Name -ine 'GEA-VM\GeaSetup' -or
        ![Security.Principal.WindowsPrincipal]::new($user).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or
        $machine.UUID -ine $Vm.ToString() -or $machine.IdentifyingNumber -cne "GEA-WIN11-$Nonce" -or
        $os.ProductType -ne 1 -or $os.BuildNumber -ne '26100' -or $env:GITHUB_ACTIONS -or
        (Get-ExecutionPolicy) -notin 'RemoteSigned','AllSigned') { throw 'environment' }
    $volume=@([IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady -and $_.VolumeLabel -eq 'GEA_DIAG' -and [IO.File]::Exists(($_.RootDirectory.FullName+"GEA_DIAG_$Nonce.tag")) })
    if($volume.Count -ne 1){throw 'diagnostics'}
    $disk=$volume[0].RootDirectory.FullName
    if(!$Probe){
        Send step supervisor
        $child=Start-Process -FilePath "$PSHOME\pwsh.exe" -ArgumentList "-NoProfile -NonInteractive -File `"$PSCommandPath`" -Nonce $Nonce -Vm $Vm -Probe" -PassThru
        $null=$child.Handle
        do {
            Send pulse "$($child.Id) $([Environment]::TickCount64)"
        } until ($child.WaitForExit(2000))
        Send exit "$($child.ExitCode)"
        Start-Sleep -Seconds 4
        & "$env:SystemRoot\System32\shutdown.exe" /s /t 0
        exit $child.ExitCode
    }
    . "$PSScriptRoot\state.ps1"
    function Phase([string]$Name){
        $script:step=$Name
        Send step $Name
    }
    $seq=0
    function Point([string]$Name,[int]$Code=0){
        Phase inspect
        $state=Get-GeaProbeGuardState
        $active=[int]$state.activeDefenseRunning
        $present=[int]$state.componentsPresent
        $script:seq++
        $row="$seq $group $Name $active $present $Code"
        $path=Join-Path $disk "P$seq"
        [IO.File]::WriteAllText("$path.DAT",$row,[Text.Encoding]::ASCII)
        Phase written
        Send point $row
        Phase waiting
        if($port.ReadLine().Trim() -cne "ACK $Nonce $seq"){throw 'transfer'}
        [IO.File]::WriteAllText("$path.ACK","$seq",[Text.Encoding]::ASCII)
        Phase confirmed
        if($Name -eq 'returned'){return}
        if($group -eq 'B' -and $Name -notin 'prepared','verified'){
            if(!$active){throw 'inactive'}
        }elseif($present){throw 'unexpected'}
    }
    $crash='HKLM:\SYSTEM\CurrentControlSet\Control\CrashControl'
    Set-ItemProperty $crash -Name CrashDumpEnabled -Type DWord -Value 3
    Phase sleep
    for($j=0;$j -lt 12;$j++){
        Start-Sleep -Seconds 10
        if(!(Get-Process explorer -ErrorAction SilentlyContinue)){throw 'shell'}
        Send probe "check $j"
    }
    $setup=Join-Path $env:TEMP '360.exe'
    Copy-Item "$PSScriptRoot\360.exe" $setup
    foreach($group in 'B'){
        Point prepared
        Phase signature
        $signature=Get-AuthenticodeSignature $setup
        Send signature "$($signature.Status)"
        if((Get-FileHash $setup).Hash -ne 'DB9420AB547A8E8EAAD1C11524325AB2E5D12B442C74B3E99F69A46A59C61373' -or
            $signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '^CN="?Beijing Qihu Technology Co\., Ltd\.') {throw 'signature'}
        Point verified
        if($group -eq 'B'){
            Phase installing
            $proc=Start-Process $setup -ArgumentList '/S' -PassThru
            $null=$proc.Handle
            Send installer "$($proc.Id)"
            $timer=[Diagnostics.Stopwatch]::StartNew()
            while(!$proc.WaitForExit(5000)){
                Phase disk
                $files=[IO.Directory]::GetFiles($disk,'P*.DAT').Count
                $acks=[IO.Directory]::GetFiles($disk,'P*.ACK').Count
                Phase processes
                $shell=[int][bool](Get-Process explorer -ErrorAction SilentlyContinue)
                $guard=[int][bool](Get-Process ZhuDongFangYu -ErrorAction SilentlyContinue)
                Send sample "$shell $guard $files $acks"
                if($timer.Elapsed.TotalSeconds -ge 300){throw 'timeout'}
            }
            Send result "$($proc.ExitCode)"
            Point returned $proc.ExitCode
            if($proc.ExitCode -notin 0,1){throw 'install'}
            Phase defense
            $watch=[Diagnostics.Stopwatch]::StartNew()
            do {
                $state=Get-GeaProbeGuardState
                if($state.activeDefenseRunning){break}
                Start-Sleep -Seconds 3
            }while($watch.Elapsed.TotalSeconds -lt 75)
            $main=$state.roots | ForEach-Object {Get-Item (Join-Path $_ '360Safe.exe') -ErrorAction SilentlyContinue} | Select-Object -First 1
            $status=(Get-AuthenticodeSignature $main.FullName).Status
            Send signature "$status"
            Send version "$($main.VersionInfo.FileVersion)"
            if($status -ne 'Valid' -or $main.VersionInfo.FileVersion -ne '14.0.1.1410'){throw 'version'}
        }
        Point ready
        $qualification=[Diagnostics.Stopwatch]::StartNew()
        $lastDrivers=''
        $stableCount=0
        foreach($minute in 1..5){
            foreach($tick in 1..6){
                Phase sleep
                Start-Sleep -Seconds 10
                $poll=[Diagnostics.Stopwatch]::StartNew()
                $defense=[bool]((Get-Process ZhuDongFangYu -ErrorAction SilentlyContinue) -or (Get-Service ZhuDongFangYu -ErrorAction SilentlyContinue | Where-Object Status -eq Running))
                $devices=[System.ServiceProcess.ServiceController]::GetDevices()
                try {
                    $running=@($devices | Where-Object { $_.ServiceName -match '^(360|QH)' -and $_.Status -eq 'Running' } | ForEach-Object ServiceName | Sort-Object)
                } finally {
                    foreach($device in $devices){$device.Dispose()}
                }
                Send probe "pollms $($poll.ElapsedMilliseconds)"
                Send probe "active $([int]$defense)"
                Send probe "drivercount $($running.Count)"
                Send probe "sensor $([int]('360Sensor' -in $running))"
                Send probe "fsfilter $([int]('360FsFlt' -in $running))"
                if(!$defense -or '360FsFlt' -notin $running -or !(Get-Process explorer -ErrorAction SilentlyContinue)){throw 'protection lost'}
                $list=$running -join ','
                if($lastDrivers -eq $list){$stableCount++}else{$lastDrivers=$list;$stableCount=1}
                $sample=Join-Path $env:TEMP 'probe-io.txt'
                [IO.File]::WriteAllText($sample,"$minute-$tick")
                if([IO.File]::ReadAllText($sample) -ne "$minute-$tick"){throw 'IO'}
                Send probe 'diskok 1'
            }
            Point "minute$minute"
        }
        if($stableCount -lt 6 -or $qualification.Elapsed.TotalSeconds -lt 300){throw 'unstable'}
        $products=Get-Content "$PSScriptRoot\input.json" -Raw | ConvertFrom-Json
        foreach($slot in 0){
            Phase preflight
            Send probe "slot $slot"
            $leaf='GEA'
            $target="C:\$leaf"
            $inputFile=$products[$slot]
            $source=Join-Path $env:TEMP "Source$slot"
            [void][IO.Directory]::CreateDirectory($source)
            $file=Join-Path $source $inputFile.name
            Copy-Item "$PSScriptRoot\installer$slot.exe" $file
            if((Get-FileHash $file).Hash -ne $inputFile.sha -or (Test-Path $target)){throw 'input'}
            Send signature "$((Get-AuthenticodeSignature $file).Status)"
            Point client-before
            Phase install
            $clock=[Diagnostics.Stopwatch]::StartNew()
            $start=[DateTime]::UtcNow
            try {
                $app=Start-Process $file -ArgumentList "/S /D=$target" -PassThru
            }catch{
                Send probe "launch $($_.Exception.HResult)"
                throw
            }
            $null=$app.Handle
            Send probe "child $($app.Id)"
            $seen=@{}
            $next=0
            while(!$app.WaitForExit(500)){
                $elapsed=[int]$clock.Elapsed.TotalSeconds
                if($elapsed -ge 600){Send probe "seconds $elapsed"; throw 'timeout'}
                if($elapsed -ge $next){
                    Send probe "seconds $elapsed"
                    $next=$elapsed+15
                }
                if(!$seen.compressor -and (Get-Process dsh-7za -ErrorAction SilentlyContinue)){
                    Send probe "compressor $elapsed"
                    $seen.compressor=1
                }
                $stage=Get-ChildItem C:\ -Directory -Filter "$leaf.new-*" -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName
                if ($stage) {
                    $names=@{dll='d3dcompiler_47.dll'; app=$inputFile.app; pak='chrome_200_percent.pak'; dx='dxcompiler.dll'}
                    foreach($k in $names.Keys){
                        if(!$seen[$k] -and [IO.File]::Exists((Join-Path $stage $names[$k]))){
                            Send probe "$k $elapsed"
                            $seen[$k]=1
                        }
                    }
                }
            }
            Send probe "exit $($app.ExitCode)"
            Point client-end
            Phase content
            $denied=0
            foreach($f in (Get-ChildItem "$env:LOCALAPPDATA\*-updater\installer-logs\extract-failure-*.log" -File -ErrorAction SilentlyContinue | Where-Object LastWriteTimeUtc -ge $start)){
                foreach($line in (Get-Content $f.FullName -TotalCount 500)){
                    if($line -match 'access (is )?denied'){
                        $denied=1
                        if($line -match 'd3dcompiler_47\.dll'){$denied=2;break}
                    }
                }
            }
            Send probe "denied $denied"
            $pass=$app.ExitCode -eq 0
            foreach($k in 'app','dll'){
                $name=if($k -eq 'app'){$inputFile.app}else{'d3dcompiler_47.dll'}
                $expected=if($k -eq 'app'){$inputFile.exe}else{$inputFile.compiler}
                $ok=(Test-Path "$target\$name") -and (Get-FileHash "$target\$name").Hash -eq $expected
                Send probe "exact$k $([int]$ok)"
                $pass=$pass -and $ok
            }
            Point file-check
            Send probe "match $([int]$pass)"
            if($pass){
                $executable=Join-Path $target $inputFile.app
                $client=Start-Process $executable -WorkingDirectory $target -PassThru
                $null=$client.Handle
                Send probe "geapid $($client.Id)"
                $name=[IO.Path]::GetFileNameWithoutExtension($executable)
                $shown=0
                $watch=[Diagnostics.Stopwatch]::StartNew()
                $next=0
                while($watch.Elapsed.TotalSeconds -lt 240){
                    Start-Sleep -Seconds 2
                    $apps=@(Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.Path -ieq $executable })
                    if($watch.Elapsed.TotalSeconds -ge $next){
                        Send probe "geacount $($apps.Count)"
                        $next+=20
                    }
                    $window=$apps | Where-Object MainWindowHandle -ne 0 | Select-Object -First 1
                    if($window){
                        $shown=1
                        Send probe "title $([int]($window.MainWindowTitle -match 'GEA|DeepSeek'))"
                        break
                    }
                    if($client.HasExited -and !$apps.Count -and $watch.Elapsed.TotalSeconds -gt 30){break}
                }
                if($client.HasExited){Send probe "geaexit $($client.ExitCode)"}
                Send probe "window $shown"
                Start-Sleep -Seconds 10
                $alive=[bool](Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.Path -ieq $executable -and $_.MainWindowHandle -ne 0 -and $_.Responding })
                Send probe "stable $([int]$alive)"
            }
            Point terminal
        }
    }
    Phase complete
}catch{
    Send failed "$step $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.HResult)"
    exit 1
}finally{
    $port.Dispose()
}
