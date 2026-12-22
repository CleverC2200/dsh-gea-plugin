param([Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{32}$')][string]$Nonce,[Parameter(Mandatory)][guid]$Vm,[switch]$Setup,[switch]$Resume,[long]$AfterBoot)
$ErrorActionPreference='Stop'
if($Setup -and $Resume){
    if($AfterBoot -le 0){throw 'prior-boot-required'}
    if((Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().Ticks -le $AfterBoot){return}
}
$ownsShutdown=$false
$port=[IO.Ports.SerialPort]::new('COM1',115200)
$port.WriteTimeout=4000
$port.ReadTimeout=30000
function Report([string]$Line){
    if($Line -cnotmatch '^[a-zA-Z0-9 ._-]{1,210}$'){throw 'report'}
    $ticket=[guid]::NewGuid().ToString('N')
    $port.WriteLine("`n$Nonce report $ticket $Line")
    if($port.ReadLine().Trim() -cne "ACK $Nonce $ticket"){throw 'ack'}
}
function Confirm-ResumeController($Token,[bool]$Admin,[string]$Sid,[long]$Previous,[long]$Current){
    if(!$Sid -or $Token.sid -cne $Sid){throw 'controller-identity'}
    if($Previous -le 0 -or $Current -le $Previous){throw 'controller-boot'}
    if($Admin -or $Token.isElevated -or $Token.elevationType -ne 3 -or $Token.integrity -ne 8192){
        throw 'controller-token'
    }
}
function RunPackage([string]$Path,[string]$Options){
    $start=[Diagnostics.ProcessStartInfo]::new($Path,$Options)
    $start.UseShellExecute=$false
    $start.WorkingDirectory=$PSScriptRoot
    $worker=[Diagnostics.Process]::Start($start)
    if(!$worker.WaitForExit(750000)){throw 'timeout'}
    return $worker.ExitCode
}
$code=1
try{
    $port.Open()
    $machine=Get-CimInstance Win32_ComputerSystemProduct
    $os=Get-CimInstance Win32_OperatingSystem
    $user=[Security.Principal.WindowsIdentity]::GetCurrent()
    $admin=[Security.Principal.WindowsPrincipal]::new($user).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $name=if($Setup){'GeaSetup'}else{'TestRestore'}
    $boot=$os.LastBootUpTime.ToUniversalTime().Ticks
    if($env:COMPUTERNAME -ne 'GEA-VM' -or $env:GITHUB_ACTIONS){throw 'machine'}
    if($user.Name -ine "GEA-VM\$name" -or 'S-1-5-4' -notin $user.Groups.Value){throw 'account'}
    if($machine.UUID -ine $Vm.ToString() -or $machine.IdentifyingNumber -cne "GEA-WIN11-$Nonce"){throw 'vm'}
    if($os.ProductType -ne 1 -or $os.BuildNumber -ne '26100'){throw 'os'}
    if((Get-ExecutionPolicy) -notin 'RemoteSigned','AllSigned'){throw 'policy'}
    if($Setup -and !$Resume -and !$admin){throw 'bootstrap-token'}
    if(!$Setup -and $admin){throw 'worker-token'}
    if($Setup){
        $key=Join-Path $env:LOCALAPPDATA 'restore.xml'
        $startup=Join-Path ([Environment]::GetFolderPath('Startup')) 'Resume verification.lnk'
        $options='-NoProfile -NonInteractive -File "'+$PSCommandPath+'" -Nonce '+$Nonce+' -Vm '+$Vm
        Report "boot $boot"
        if($Resume){
            . "$PSScriptRoot\360-standard-user.ps1"
            $token=Get-GeaStandardToken
            Report "trace resume-controller $($token.elevationType) $($token.integrity)"
            $saved=Import-Clixml $key
            Confirm-ResumeController $token $admin $saved.sid $saved.boot $boot
            if($saved.boot -ne $AfterBoot -or $saved.credential.UserName -ine 'GEA-VM\TestRestore'){throw 'resume-binding'}
            $credential=$saved.credential
            Remove-Item -LiteralPath $key,$startup
            $options+=' -Resume'
        }else{
            $secret=[Security.SecureString]::new()
            foreach($c in ('G!a9'+[Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))).ToCharArray()){$secret.AppendChar($c)}
            $secret.MakeReadOnly()
            $local=New-LocalUser -Name TestRestore -Password $secret
            if($local.SID.Value -notin (Get-LocalGroupMember -SID 'S-1-5-32-545').SID.Value){Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $local}
            $credential=[pscredential]::new('GEA-VM\TestRestore',$secret)
        }
        $ownsShutdown=$true
        $start=[Diagnostics.ProcessStartInfo]::new("$PSHOME\pwsh.exe",$options)
        $start.WorkingDirectory=$PSScriptRoot
        $start.UseShellExecute=$false
        $start.UserName='TestRestore'
        $start.Domain=$env:COMPUTERNAME
        $start.Password=$credential.Password
        $start.LoadUserProfile=$true
        $port.Close()
        $child=[Diagnostics.Process]::Start($start)
        if(!$child.WaitForExit(1500000)){throw 'worker'}
        $port.Open()
        Report "step worker-exit $($child.ExitCode)"
        if($child.ExitCode -ne 0){throw 'worker'}
        if(!$Resume){
            [pscustomobject]@{credential=$credential;sid=$user.User.Value;boot=$boot} | Export-Clixml $key
            $next=(New-Object -ComObject WScript.Shell).CreateShortcut($startup)
            $next.TargetPath="$PSHOME\pwsh.exe"
            $next.Arguments="$options -Setup -Resume -AfterBoot $boot"
            $next.Save()
            Report reboot
            Start-Sleep -Seconds 2
            & "$env:SystemRoot\System32\shutdown.exe" /r /t 0
            if($LASTEXITCODE -ne 0){throw 'restart-command'}
            $code=0
            return
        }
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
        $pending='HKCU:\Software\Synear GEA\PendingUpdate'
        $before=Join-Path $env:LOCALAPPDATA 'before.json'
        $desktop=Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Synear GEA.lnk'
        $menu=Join-Path ([Environment]::GetFolderPath('Programs')) 'Synear GEA.lnk'
        $draft=Join-Path $env:APPDATA 'GEA-recovery-draft.txt'
        $baseline="$PSScriptRoot\previous.exe"
        $candidate="$PSScriptRoot\postcommit.exe"
        $old='0.2.0-rc.2.20261211.2'
        $new='0.2.0-rc.2.20261215.914'
        if(!$Resume){
            Report 'step legacy-signature'
            $signature=Get-AuthenticodeSignature -LiteralPath $baseline
            Report "step legacy-signature $($signature.Status)"
            if($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate -or
                $signature.SignerCertificate.Thumbprint -ne 'E99B9C940D9687EE20540E0B9A5D06D7089A06AD'){throw 'baseline'}
            Report 'step legacy-install'
            $result=RunPackage $baseline '/S'
            Report "step legacy-exit $result"
            if($result -ne 0){throw 'legacy-exit'}
            Report 'step legacy-registration'
            $reg=Get-GeaStandardRegistration
            if($reg.hkcu.legacyVersion -ne $old -or $reg.msi.Count -ne 0){throw 'legacy'}
            Report 'step legacy-registered'
            Set-Content -LiteralPath $draft -Value ([guid]::NewGuid().ToString())
            $dir=$reg.hkcu.legacyLocation.TrimEnd('\')
            $snapshot=@{boot=$boot;sid=$token.sid;directory=$dir;hashes=@{}}
            $index=0
            foreach($file in @($desktop,$menu,$draft,"$dir\GEA Desktop.exe","$dir\resources\app.asar","$dir\Uninstall GEA Desktop.exe")){
                Report "step legacy-hash $index"
                $index++
                $snapshot.hashes[$file]=(Get-FileHash -LiteralPath $file).Hash
            }
            $snapshot | ConvertTo-Json | Set-Content -LiteralPath $before
            Report 'legacy-seeded'
            Report 'step candidate-install'
            $result=RunPackage $candidate '--updated /S --force-run'
            Report "install $result"
            $reg=Get-GeaStandardRegistration
            if($result -ne 3010 -or $reg.msi.Count -ne 1 -or $reg.hkcu.version -ne $new -or $reg.hkcu.legacyVersion){throw 'not-committed'}
            if((Get-ItemProperty $pending).Phase -ne 'installed-pending-reboot' -or (Get-ItemProperty $pending).PriorLocation -ine $dir){throw 'pending'}
            Set-Content -LiteralPath "$env:LOCALAPPDATA\postcommit-fault" -Value 'refuse test desktop only'
            Report 'committed'
        }else{
            $snapshot=Get-Content $before -Raw|ConvertFrom-Json -AsHashtable
            if($boot -le $snapshot.boot){throw 'same-boot'}
            if($token.sid -cne $snapshot.sid){throw 'worker-identity'}
            $state=Get-ItemProperty $pending
            if($state.Version -ne $new -or (Get-FileHash $state.RecoverySource).Hash -ne (Get-FileHash $candidate).Hash){throw 'source'}
            Report 'resuming'
            $result=RunPackage $state.RecoverySource '/S --gea-resume'
            Report "resume $result"
            $log=Join-Path $env:TEMP "Synear-GEA-$new-recovery.log"
            foreach($line in Get-Content -LiteralPath $log -Tail 150){
                if($line -match '^\S+ ((?:previous-|postcommit-|readiness-|managed-scope-|error |finished |phase-)[a-zA-Z0-9 ._-]{1,135})$'){Report "trace $($Matches[1])"}
            }
            if($result -ne 1603 -or (Test-Path $pending) -or (Test-Path "$env:LOCALAPPDATA\Synear-GEA-pending-installation.json")){throw 'restore'}
            $reg=Get-GeaStandardRegistration
            if($reg.msi.Count -ne 0 -or $reg.hkcu.version -or $reg.hkcu.legacyVersion -ne $old -or $reg.hkcu.legacyLocation.TrimEnd('\') -ne $snapshot.directory){throw 'registration'}
            foreach($file in $snapshot.hashes.Keys){
                if((Get-FileHash -LiteralPath $file).Hash -ne $snapshot.hashes[$file]){throw 'bytes'}
            }
            Report 'legacy-registration-files-entries-data'
            $exe=Join-Path $snapshot.directory 'GEA Desktop.exe'
            . "$PSScriptRoot\360-ui.ps1"
            $driver=(Get-Command Invoke-Gea360UiAction).ScriptBlock
            $prior=0
            foreach($stage in 'automatic','cold'){
                if($prior){Start-Process -FilePath $desktop}
                $window=Wait-Gea360Ui $driver @('workspace','failed','recovery') 240
                if($window.state -ne 'workspace' -or $window.pid -eq $prior){throw 'window'}
                $app=Get-Process -Id $window.pid
                $owner=Get-GeaStandardToken $app.Id
                $service=@(Get-CimInstance Win32_Process | Where-Object {$_.ParentProcessId -eq $app.Id -and $_.CommandLine -match 'dsh-desktop-host[\\/]lib[\\/]index.js'})
                if(!$service.Count -or $owner.sid -ne $token.sid -or $owner.isElevated -or $app.Path -ine $exe -or !$app.Responding){throw 'host'}
                Report "$stage $($app.Id) $($service[0].ProcessId)"
                if(!(Request-Gea360NormalExit $driver $app.Id).requested -or !$app.WaitForExit(30000)){throw 'exit'}
                $prior=$app.Id
            }
            Report restored
        }
    }
    $code=0
}catch{
    if(!$port.IsOpen){$port.Open()}
    Report "failed $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.GetType().Name) $($_.Exception.HResult)"
}finally{
    $port.Dispose()
    if($ownsShutdown -and ($Resume -or $code -ne 0)){
        Start-Sleep -Seconds 3
        & "$env:SystemRoot\System32\shutdown.exe" /s /t 0
    }
}
exit $code
