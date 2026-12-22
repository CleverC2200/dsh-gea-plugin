param([Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{32}$')][string]$Nonce,[Parameter(Mandatory)][guid]$Vm,[switch]$Setup,[switch]$Protected,[ValidateSet('Fresh','Old','Recent','Retry')][string]$Case)
$ErrorActionPreference='Stop'
$port=[IO.Ports.SerialPort]::new('COM1',115200)
$port.WriteTimeout=4000
function Send([string]$Line) {
    if($Line -cnotmatch '^[a-zA-Z0-9 ._-]{1,230}$'){throw 'format'}
    if($Protected){[Console]::WriteLine($Line);return}
    $port.WriteLine("$Nonce $Line")
}
$code=1
try {
    if(!$Protected){$port.Open()}
    $machine=Get-CimInstance Win32_ComputerSystemProduct
    $os=Get-CimInstance Win32_OperatingSystem
    $user=[Security.Principal.WindowsIdentity]::GetCurrent()
    $admin=[Security.Principal.WindowsPrincipal]::new($user).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $name=if($Setup){'GeaSetup'}else{"Test$Case"}
    if($env:COMPUTERNAME -ne 'GEA-VM' -or $user.Name -ine "GEA-VM\$name" -or $env:GITHUB_ACTIONS -or
        $admin -ne [bool]$Setup -or $machine.UUID -ine $Vm.ToString() -or $machine.IdentifyingNumber -cne "GEA-WIN11-$Nonce" -or
        $os.ProductType -ne 1 -or $os.BuildNumber -ne '26100' -or (Get-ExecutionPolicy) -notin 'RemoteSigned','AllSigned'){throw 'environment'}
    $plan=Get-Content "$PSScriptRoot\identity.json" -Raw | ConvertFrom-Json
    if([bool]$Protected -ne [bool]$plan.protected){throw "profile"}
    if($Setup){
        Send "setup 26100 $(Get-ExecutionPolicy)"
        foreach($mode in $plan.cases){
            $account="Test$mode"
            $secret=[Security.SecureString]::new()
            foreach($c in ('G!a9'+[Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))).ToCharArray()){$secret.AppendChar($c)}
            $secret.MakeReadOnly()
            $local=New-LocalUser -Name $account -Password $secret
            if($local.SID.Value -notin (Get-LocalGroupMember -SID 'S-1-5-32-545').SID.Value){Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $local}
            $start=[Diagnostics.ProcessStartInfo]::new("$PSHOME\pwsh.exe",('-NoProfile -NonInteractive -File "'+$PSCommandPath+'" -Nonce '+$Nonce+' -Vm '+$Vm+' -Case '+$mode))
            $start.WorkingDirectory=$PSScriptRoot
            $start.UseShellExecute=$false
            $start.UserName=$account
            $start.Domain=$env:COMPUTERNAME
            $start.Password=$secret
            $start.LoadUserProfile=$true
            Send "$mode start"
            if($Protected){
                $start.Arguments+=' -Protected'
                $start.RedirectStandardOutput=$true
            }else{$port.Close()}
            $child=[Diagnostics.Process]::Start($start)
            if($Protected){
                $watch=[Diagnostics.Stopwatch]::StartNew()
                do{
                    $read=$child.StandardOutput.ReadLineAsync()
                    if(!$read.Wait([int][Math]::Max(1L,2200000L-$watch.ElapsedMilliseconds))){throw 'timeout'}
                    if($null -eq $read.Result){break}
                    Send $read.Result
                }while($watch.ElapsedMilliseconds -lt 2200000)
                if(!$child.WaitForExit(15000)){throw 'exit'}
            }else{
                if(!$child.WaitForExit(1800000)){throw 'timeout'}
                $port.Open()
            }
            Send "$mode exit $($child.ExitCode)"
            if($child.ExitCode -ne 0){throw 'child'}
        }
        Send complete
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
        Send "$Case standard $($token.integrity)"
        $source=if($Case -eq 'Fresh'){'next'}elseif($Case -eq 'Recent'){'recent'}else{'old'}
        $diagnostic=$Protected -and $plan.diagnostic -ceq 'nsis-b'
        if($diagnostic){
            if($plan.acceptance -ne $false -or $plan.target.signed -ne $false -or $plan.cases.Count -ne 1 -or $plan.cases[0] -cne $Case){throw 'diagnostic'}
            if((Get-FileHash "$PSScriptRoot\next.exe").Hash -ine $plan.target.sha256 -or
                (Get-AuthenticodeSignature "$PSScriptRoot\next.exe").Status -ne 'NotSigned'){throw 'unsigned-identity'}
            Send "$Case unsigned-checked"
        }
        foreach($id in @($source,'next') | Select-Object -Unique){
            if($diagnostic -and $id -eq 'next'){continue}
            $sign=Get-AuthenticodeSignature "$PSScriptRoot\$id.exe"
            Send "$Case $id $($sign.Status) $($sign.SignerCertificate.Thumbprint)"
            if($sign.SignerCertificate.Thumbprint -ne 'E99B9C940D9687EE20540E0B9A5D06D7089A06AD' -or !$sign.TimeStamperCertificate -or $sign.Status -ne 'Valid'){throw 'signature'}
        }
        & "$PSScriptRoot\node.exe" "$PSScriptRoot\installed.mjs" $Case $source "$PSHOME\pwsh.exe" 2> "$env:TEMP\diagnostics.log" | ForEach-Object {Send "$Case $_"}
        if($LASTEXITCODE -ne 0){throw 'client'}
        if($diagnostic){Send "$Case diagnosed"}else{Send "$Case passed"}
    }
    $code=0
}catch{
    if(!$Protected -and !$port.IsOpen){$port.Open()}
    Send "failed $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.GetType().Name)"
}finally{
    $port.Dispose()
    if($Setup -and !$Protected){
        Start-Sleep -Seconds 4
        & "$env:SystemRoot\System32\shutdown.exe" /s /t 0
    }
}
exit $code
