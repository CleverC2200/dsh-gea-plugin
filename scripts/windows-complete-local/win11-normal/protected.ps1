param([Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{32}$')][string]$Nonce,[Parameter(Mandatory)][guid]$Vm,[switch]$Probe,[switch]$Resume)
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
    $snapshotBase=Test-Path "$PSScriptRoot\guard-base.json"
    $admin=[Security.Principal.WindowsPrincipal]::new($user).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if($env:COMPUTERNAME -ne 'GEA-VM' -or $user.Name -ine 'GEA-VM\GeaSetup' -or
        $admin -eq [bool]$Resume -or ($Resume -and !$snapshotBase) -or
        $machine.UUID -ine $Vm.ToString() -or $machine.IdentifyingNumber -cne "GEA-WIN11-$Nonce" -or
        $os.ProductType -ne 1 -or $os.BuildNumber -ne '26100' -or $env:GITHUB_ACTIONS -or
        (Get-ExecutionPolicy) -notin 'RemoteSigned','AllSigned') { throw 'environment' }
    $volume=@([IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady -and $_.VolumeLabel -eq 'GEA_DIAG' -and [IO.File]::Exists(($_.RootDirectory.FullName+"GEA_DIAG_$Nonce.tag")) })
    if($volume.Count -ne 1){throw 'diagnostics'}
    $disk=$volume[0].RootDirectory.FullName
    if(!$Probe){
        Send step supervisor
        $mode=if($Resume){' -Resume'}else{''}
        $child=Start-Process -FilePath "$PSHOME\pwsh.exe" -ArgumentList "-NoProfile -NonInteractive -File `"$PSCommandPath`" -Nonce $Nonce -Vm $Vm -Probe$mode" -PassThru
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
    if($snapshotBase){. "$PSScriptRoot\snapshot.ps1"}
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
            if($Name -in 'client-before','client-end','apply','file-check','terminal'){
                if(!($state.drivers | Where-Object {$_.Name -eq '360FsFlt' -and $_.State -eq 'Running'})){throw 'filter'}
                if(!(Get-Process explorer -ErrorAction SilentlyContinue)){throw 'desktop'}
            }
        }elseif($present){throw 'unexpected'}
    }
    Phase sleep
    for($j=0;$j -lt 12;$j++){
        Start-Sleep -Seconds 10
        if(!(Get-Process explorer -ErrorAction SilentlyContinue)){throw 'shell'}
        Send probe "check $j"
    }
    foreach($group in 'B'){
        if(!$Resume){
            $setup=Join-Path $env:TEMP '360.exe'
            Copy-Item "$PSScriptRoot\360.exe" $setup
            Point prepared
            Phase signature
            $signature=Get-AuthenticodeSignature $setup
            Send signature "$($signature.Status)"
            if((Get-FileHash $setup).Hash -ne 'DB9420AB547A8E8EAAD1C11524325AB2E5D12B442C74B3E99F69A46A59C61373' -or
                $signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '^CN="?Beijing Qihu Technology Co\., Ltd\.') {throw 'signature'}
            Point verified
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
        }
        if($group -eq 'B'){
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
        if($snapshotBase){
            if($Resume){
                Phase install
                Invoke-SnapshotCase
            }else{
                Save-GuardController
            }
            continue
        }
        $plan=Get-Content "$PSScriptRoot\identity.json" -Raw | ConvertFrom-Json
        $diagnostic=$plan.diagnostic -ceq 'nsis-b'
        if($diagnostic){
            if($plan.acceptance -ne $false -or $plan.target.signed -ne $false -or $plan.cases.Count -ne 1 -or $plan.cases[0] -cnotin 'Fresh','Recent','Retry'){throw 'diagnostic'}
        }elseif($plan.rehearsal -or ($plan.cases -join ',') -cne 'Fresh,Recent,Old,Retry'){throw 'cases'}
        $target=$plan.target.version
        $index=0
        $step='install'
        & "$PSHOME\pwsh.exe" -NoProfile -NonInteractive -File "$PSScriptRoot\installed.ps1" -Nonce $Nonce -Vm $Vm -Setup -Protected | ForEach-Object {
            $event=[string]$_
            if($event -cnotmatch '^[a-zA-Z0-9 ._-]{1,240}$'){throw 'client-event'}
            Send client $event
            $case=$plan.cases[$index]
            if($event -ceq "$case start"){
                Point client-before
            }elseif($event -ceq "$case installer-exit 0"){
                Point client-end
            }elseif($event -ceq "$case restart-confirmed $target"){
                Point apply
            }elseif($event -ceq "$case verified $target" -or ($diagnostic -and $event -ceq "$case blocked-signature")){
                Point file-check
            }elseif($event -ceq "$case exit 0"){
                Point terminal
                $index++
            }
        }
        if($LASTEXITCODE -ne 0 -or $index -ne $plan.cases.Count){throw 'installed'}
    }
    Phase complete
}catch{
    Send failed "$step $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.HResult)"
    exit 1
}finally{
    $port.Dispose()
}
