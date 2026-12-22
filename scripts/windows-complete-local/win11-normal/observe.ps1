param([Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{32}$')][string]$Nonce,[Parameter(Mandatory)][guid]$Vm,[ValidateSet('A','Install','B')][string]$Probe,[switch]$Resume)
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
    $standard=$Probe -in 'A','B'
    $admin=[Security.Principal.WindowsPrincipal]::new($user).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $account=if($standard){'GeaControl'}else{'GeaSetup'}
    $boot=$os.LastBootUpTime.ToUniversalTime().ToString('yyyyMMddHHmmss')
    if($env:COMPUTERNAME -ne 'GEA-VM' -or $user.Name -ine "GEA-VM\$account" -or
        ($standard -and ($admin -or 'S-1-5-32-544' -in $user.Groups.Value -or 'S-1-5-4' -notin $user.Groups.Value)) -or
        (!$standard -and !$Resume -and !$admin) -or
        $machine.UUID -ine $Vm.ToString() -or $machine.IdentifyingNumber -cne "GEA-WIN11-$Nonce" -or
        $os.ProductType -ne 1 -or $os.BuildNumber -ne '26100' -or $env:GITHUB_ACTIONS -or
        (Get-ExecutionPolicy) -notin 'RemoteSigned','AllSigned') { throw 'environment' }
    $volume=@([IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady -and $_.VolumeLabel -eq 'GEA_DIAG' -and [IO.File]::Exists(($_.RootDirectory.FullName+"GEA_DIAG_$Nonce.tag")) })
    if($volume.Count -ne 1){throw 'diagnostics'}
    $disk=$volume[0].RootDirectory.FullName
    if(!$Probe){
        Send step supervisor
        $profileFile=Join-Path $env:LOCALAPPDATA 'control.xml'
        $link=Join-Path ([Environment]::GetFolderPath('Startup')) 'Win11 control.lnk'
        $arguments="-NoProfile -NonInteractive -File `"$PSCommandPath`" -Nonce $Nonce -Vm $Vm"
        if($Resume){
            $credential=Import-Clixml $profileFile
            Remove-Item -LiteralPath $link,$profileFile
            $cases=@('B')
        }else{
            $secret=[Security.SecureString]::new()
            foreach($c in ('G!a9'+[Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))).ToCharArray()){$secret.AppendChar($c)}
            $secret.MakeReadOnly()
            $local=New-LocalUser -Name GeaControl -Password $secret
            if($local.SID.Value -notin (Get-LocalGroupMember -SID 'S-1-5-32-545').SID.Value){Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $local}
            $credential=[pscredential]::new('GEA-VM\GeaControl',$secret)
            $credential | Export-Clixml $profileFile
            $cases=@('A','Install')
        }
        foreach($mode in $cases){
            if($mode -eq 'Install'){
                $startup=(New-Object -ComObject WScript.Shell).CreateShortcut($link)
                $startup.TargetPath="$PSHOME\pwsh.exe"
                $startup.Arguments="$arguments -Resume"
                $startup.Save()
            }
            $plan=[Diagnostics.ProcessStartInfo]::new("$PSHOME\pwsh.exe","$arguments -Probe $mode")
            $plan.WorkingDirectory=$PSScriptRoot
            $plan.UseShellExecute=$false
            if($mode -ne 'Install'){
                $plan.UserName='GeaControl'
                $plan.Domain=$env:COMPUTERNAME
                $plan.Password=$credential.Password
                $plan.LoadUserProfile=$true
            }
            $child=[Diagnostics.Process]::Start($plan)
            do {
                Send pulse "$($child.Id) $([Environment]::TickCount64)"
            } until ($child.WaitForExit(2000))
            if(!$child.HasExited -or $null -eq $child.ExitCode){throw 'child-exit-unavailable'}
            $code=$child.ExitCode
            $child.Dispose()
            if($code -ne 0){break}
        }
        if(!$Resume -and $code -eq 0){
            Send step reboot
            & "$env:SystemRoot\System32\shutdown.exe" /r /t 0
            exit $LASTEXITCODE
        }
        Send exit "$code"
        Start-Sleep -Seconds 4
        & "$env:SystemRoot\System32\shutdown.exe" /s /t 0
        exit $code
    }
    if($standard){
        $env:TEMP=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Temp'
        $env:TMP=$env:TEMP
        $null=[IO.Directory]::CreateDirectory($env:TEMP)
    }
    . "$PSScriptRoot\state.ps1"
    function Phase([string]$Name){
        $script:step=$Name
        Send step $Name
    }
    $seq=@{A=0;Install=13;B=16}[$Probe]
    if($standard){Send standard "$Probe $boot"}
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
    $setup=Join-Path $env:TEMP '360.exe'
    if($Probe -eq 'Install'){Copy-Item "$PSScriptRoot\360.exe" $setup}
    else{$setup=Join-Path $PSScriptRoot '360.exe'}
    $package=Join-Path $PSScriptRoot 'sample.msi'
    $hash=(Get-FileHash $package).Hash
    $msi="$env:SystemRoot\System32\msiexec.exe"
    $product='{3B76F18A-3895-4532-9E32-A4A599608DA0}'
    $component='{01EED582-88FA-4389-83A0-5C37E2397232}'
    $group=if($Probe -eq 'A'){'A'}else{'B'}
    if($Probe -ne 'B'){
        Point prepared
        Phase signature
        $signature=Get-AuthenticodeSignature $setup
        Send signature "$($signature.Status)"
        if((Get-FileHash $setup).Hash -ne 'DB9420AB547A8E8EAAD1C11524325AB2E5D12B442C74B3E99F69A46A59C61373' -or
            $signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '^CN="?Beijing Qihu Technology Co\., Ltd\.') {throw 'signature'}
        Point verified
        if($Probe -eq 'Install'){
            Phase installing
            $proc=Start-Process $setup -ArgumentList '/S' -PassThru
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
        if(!$state.activeDefenseRunning -or $status -ne 'Valid' -or $main.VersionInfo.FileVersion -ne '14.0.1.1410'){throw 'version'}
    }
    if($standard){
        Point ready
        foreach($n in 1..5){
            Phase sleep
            Start-Sleep -Seconds 60
            Point "minute$n"
        }
        Phase preflight
        $target=Join-Path $env:TEMP "text-$group"
        if((Test-Path $target) -or (Get-FileHash $package).Hash -ne $hash -or [Gea.TextSample]::MsiQueryProductStateW($product) -ne -1){throw 'occupied'}
        Point msi-before
        Phase install
        $proc=Start-Process $msi -ArgumentList "/i `"$package`" /qn /norestart CONTROLROOT=`"$target`"" -PassThru
        if(!$proc.WaitForExit(180000)){throw 'timeout'}
        Point msi-returned $proc.ExitCode
        if($proc.ExitCode -ne 0){throw 'msi'}
        Phase content
        $path=[Text.StringBuilder]::new(512)
        [uint32]$length=$path.Capacity
        $file=Join-Path $target 'sample.txt'
        if([Gea.TextSample]::MsiGetComponentPathExW($product,$component,[IntPtr]::Zero,2,$path,[ref]$length) -ne 3 -or
            $path.ToString() -ne $file -or [IO.File]::ReadAllText($file) -cne 'Windows Installer per-user text control' -or
            @(Get-ChildItem $target -Force).Count -ne 1){throw 'content'}
        Point msi-verified
        Phase remove
        $proc=Start-Process $msi -ArgumentList "/x $product /qn /norestart" -PassThru
        if(!$proc.WaitForExit(180000) -or $proc.ExitCode -ne 0 -or (Test-Path $file) -or [Gea.TextSample]::MsiQueryProductStateW($product) -ne -1){throw 'removal'}
        Point msi-removed
        Point terminal
    }
    if($Probe -eq 'B'){Phase complete}
}catch{
    Send failed "$step $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.HResult)"
    exit 1
}finally{
    $port.Dispose()
}
