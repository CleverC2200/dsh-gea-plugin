param([Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{32}$')][string]$Nonce,[Parameter(Mandatory)][guid]$Vm,[switch]$Setup)
$ErrorActionPreference='Stop'
$port=[IO.Ports.SerialPort]::new('COM1',115200)
$port.WriteTimeout=4000
$port.ReadTimeout=30000
function Report([string]$Line){
    if($Line -cnotmatch '^(Trust [a-zA-Z0-9 ._-]{1,180}|complete)$'){throw 'event'}
    $ticket=[guid]::NewGuid().ToString('N')
    $port.WriteLine("`n$Nonce report $ticket $Line")
    if($port.ReadLine().Trim() -cne "ACK $Nonce $ticket"){throw 'ack'}
}
$owner=$false
$code=1
try {
    $machine=Get-CimInstance Win32_ComputerSystemProduct
    $os=Get-CimInstance Win32_OperatingSystem
    $user=[Security.Principal.WindowsIdentity]::GetCurrent()
    if(!$Setup -or $env:COMPUTERNAME -ne 'GEA-VM' -or $user.Name -ine 'GEA-VM\GeaSetup' -or $env:GITHUB_ACTIONS -or
        ![Security.Principal.WindowsPrincipal]::new($user).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or
        $machine.UUID -ine $Vm.ToString() -or $machine.IdentifyingNumber -cne "GEA-WIN11-$Nonce" -or
        $os.ProductType -ne 1 -or $os.BuildNumber -ne '26100' -or (Get-ExecutionPolicy) -notin 'RemoteSigned','AllSigned'){throw 'environment'}
    $port.Open()
    $owner=$true
    Report 'Trust start'
    $secret=[Security.SecureString]::new()
    foreach($c in ('G!a9'+[Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))).ToCharArray()){$secret.AppendChar($c)}
    $secret.MakeReadOnly()
    $local=New-LocalUser -Name TestFresh -Password $secret
    if($local.SID.Value -notin (Get-LocalGroupMember -SID 'S-1-5-32-545').SID.Value){Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $local}
    $start=[Diagnostics.ProcessStartInfo]::new("$PSHOME\pwsh.exe",('-NoProfile -NonInteractive -File "'+$PSScriptRoot+'\trust.ps1" -Nonce '+$Nonce+' -Vm '+$Vm+' -Case Trust -Standalone'))
    $start.WorkingDirectory=$PSScriptRoot
    $start.UseShellExecute=$false
    $start.UserName='TestFresh'
    $start.Domain=$env:COMPUTERNAME
    $start.Password=$secret
    $start.LoadUserProfile=$true
    $start.RedirectStandardOutput=$true
    $child=[Diagnostics.Process]::Start($start)
    $output=$child.StandardOutput.ReadToEndAsync()
    if(!$child.WaitForExit(720000) -or !$output.Wait(15000)){throw 'timeout'}
    foreach($line in $output.Result.Trim().Split("`n")){Report $line.Trim()}
    Report "Trust exit $($child.ExitCode)"
    if($child.ExitCode -ne 0){throw 'verification'}
    Report complete
    $code=0
}catch{
    if($owner){Report "Trust error $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.GetType().Name)"}
}finally{
    $port.Dispose()
    if($owner){
        Start-Sleep -Seconds 4
        & "$env:SystemRoot\System32\shutdown.exe" /s /t 0
    }
}
exit $code
