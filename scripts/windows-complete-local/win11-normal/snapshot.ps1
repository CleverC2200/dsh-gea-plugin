function Save-GuardController {
    $key=Join-Path $env:LOCALAPPDATA 'guard-controller.xml'
    $startup=Join-Path ([Environment]::GetFolderPath('Startup')) 'Guard verification.lnk'
    if((Test-Path $key) -or (Test-Path $startup)){throw 'duplicate-controller'}
    $secret=[Security.SecureString]::new()
    foreach($c in ('G!a9'+[Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))).ToCharArray()){$secret.AppendChar($c)}
    $secret.MakeReadOnly()
    $local=New-LocalUser -Name TestFresh -Password $secret
    if($local.SID.Value -notin (Get-LocalGroupMember -SID 'S-1-5-32-545').SID.Value){Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $local}
    $credential=[pscredential]::new('GEA-VM\TestFresh',$secret)
    $boot=$os.LastBootUpTime.ToUniversalTime().Ticks
    [pscustomobject]@{credential=$credential;sid=$user.User.Value;boot=$boot;parent=$Vm.ToString()} | Export-Clixml $key
    $next=(New-Object -ComObject WScript.Shell).CreateShortcut($startup)
    $next.TargetPath="$PSHOME\pwsh.exe"
    $next.Arguments="-NoProfile -NonInteractive -File `"$PSScriptRoot\resume-guard.ps1`" -AfterBoot $boot"
    $next.Save()
    if(!(Test-Path $startup) -or !(Test-Path $key)){throw 'controller'}
}

function Invoke-SnapshotCase {
    $key=Join-Path $env:LOCALAPPDATA 'guard-controller.xml'
    $startup=Join-Path ([Environment]::GetFolderPath('Startup')) 'Guard verification.lnk'
    $saved=Import-Clixml $key
    if($user.User.Value -cne $saved.sid -or $os.LastBootUpTime.ToUniversalTime().Ticks -le $saved.boot -or
        $saved.credential.UserName -ine 'GEA-VM\TestFresh' -or $Vm.ToString() -eq $saved.parent){throw 'binding'}
    $optical=@([IO.DriveInfo]::GetDrives() | Where-Object {$_.DriveType -eq 'CDRom' -and $_.IsReady -and $_.VolumeLabel -eq 'GEA_CASE'})
    if($optical.Count -ne 1){throw 'media'}
    $folder=$optical[0].RootDirectory.FullName
    $manifest=Join-Path $folder 'manifest.json'
    if((Get-FileHash -LiteralPath $manifest).Hash.Substring(0,32) -ine $Nonce){throw 'manifest'}
    $case=Get-Content -Raw -LiteralPath $manifest | ConvertFrom-Json
    $base=Get-Content -Raw -LiteralPath "$PSScriptRoot\guard-base.json" | ConvertFrom-Json
    if($case.vmId -ine $Vm.ToString() -or $case.parent -ine $saved.parent -or $case.head -cne $base.head -or
        $case.run -cne $base.run -or $case.attempt -ne 1 -or $case.scenario -cne 'Trust'){throw 'scope'}
    foreach($row in $case.files){
        if([IO.Path]::IsPathRooted($row.path) -or $row.path.Split('/') -contains '..'){throw 'path'}
        if((Get-FileHash -LiteralPath (Join-Path $folder $row.path)).Hash -ine $row.sha256){throw 'identity'}
    }
    if('trust.ps1' -cnotin $case.files.path -or 'node.exe' -cnotin $case.files.path){throw 'entry'}
    Remove-Item -LiteralPath $key,$startup
    $entry=Join-Path $folder 'trust.ps1'
    $start=[Diagnostics.ProcessStartInfo]::new("$PSHOME\pwsh.exe",('-NoProfile -NonInteractive -File "'+$entry+'" -Nonce '+$Nonce+' -Vm '+$Vm+' -Case Trust -Protected'))
    $start.WorkingDirectory=$folder
    $start.UseShellExecute=$false
    $start.UserName='TestFresh'
    $start.Domain=$env:COMPUTERNAME
    $start.Password=$saved.credential.Password
    $start.LoadUserProfile=$true
    $start.RedirectStandardOutput=$true
    Point client-before
    Send client 'Trust start'
    $child=[Diagnostics.Process]::Start($start)
    $watch=[Diagnostics.Stopwatch]::StartNew()
    $verified=$false
    do {
        $read=$child.StandardOutput.ReadLineAsync()
        if(!$read.Wait([int][Math]::Max(1L,2200000L-$watch.ElapsedMilliseconds))){throw 'timeout'}
        $line=$read.Result
        if($null -eq $line){break}
        if($line -cnotmatch '^Trust [a-zA-Z0-9 ._-]{1,230}$' -or $verified){throw 'client-event'}
        Send client $line
        if($line -ceq 'Trust verified'){
            Point file-check
            $verified=$true
        }
    }while($watch.ElapsedMilliseconds -lt 2200000)
    if(!$child.WaitForExit(15000)){throw 'exit'}
    Send client "Trust exit $($child.ExitCode)"
    if(!$verified -or $child.ExitCode -ne 0){throw 'result'}
    Point terminal
    Send client complete
}
