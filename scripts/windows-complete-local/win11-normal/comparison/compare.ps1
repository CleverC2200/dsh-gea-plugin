param([Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{32}$')][string]$Nonce,[Parameter(Mandatory)][guid]$Vm,[switch]$Setup)
$ErrorActionPreference='Stop'
$port=[IO.Ports.SerialPort]::new('COM1',115200)
$port.ReadTimeout=45000
$port.WriteTimeout=8000
$port.Open()
$phase='entry'
$clock=[Diagnostics.Stopwatch]::StartNew()
function Report([string]$Step,$Data=@{}){
    $script:phase=$Step
    $row=@{stage=$Step;ms=[long]$clock.ElapsedMilliseconds;boot=$boot;case=$case;facts=$Data}
    $port.WriteLine([char]10+$Nonce+' '+($row|ConvertTo-Json -Compress -Depth 6))
}
function EndMachine([string]$Action){
    Start-Sleep -Seconds 2
    & "$env:SystemRoot\System32\shutdown.exe" $Action /t 0
    if($LASTEXITCODE){throw 'shutdown'}
}
function InvokeTool([string]$Path,[string]$Arguments,[int]$Timeout=240000){
    $proc=Start-Process -FilePath $Path -ArgumentList $Arguments -PassThru
    if(!$proc.WaitForExit($Timeout)){throw 'timeout'}
    return [int]$proc.ExitCode
}
function Link([string]$Path,[string]$Target,[string]$Arguments){
    if(Test-Path $Path){throw 'link'}
    $shortcut=$shell.CreateShortcut($Path)
    $shortcut.TargetPath=$Target
    if($Arguments){$shortcut.Arguments=$Arguments}
    $shortcut.WorkingDirectory=Split-Path $Target
    $shortcut.Save()
}
function StateOfMsi {
    $products=@(GetMsiProducts)
    $v=(Get-ItemProperty $registration -ErrorAction SilentlyContinue).Version
    $registered=if($v -eq ($prefix+'913')){913}elseif($v -eq ($prefix+'914')){914}elseif($v){-1}else{0}
    $version=if($products.Count -eq 1){$products[0].version}else{''}
    if($version -notmatch '^[0-9.]{0,30}$'){throw 'version'}
    return @{registered=$registered;count=$products.Count;state=if($products.Count -eq 1){$products[0].state}else{0};version=$version;pending=[bool](Test-Path 'HKCU:\Software\Synear GEA\PendingUpdate')}
}
function DataIntact {
    return [bool]([IO.File]::ReadAllText($draft) -ceq 'unchanged draft' -and [IO.File]::ReadAllText($history) -ceq 'unchanged history')
}
function Opened([string]$Arm,[int]$Wait=20){
    $watch=[Diagnostics.Stopwatch]::StartNew()
    $result=@{version=0;window=$false;host=$false;process=0;child=0}
    do {
        $live=@(Get-Process 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object {
            $_.MainWindowHandle -ne 0 -and $(if($Arm -eq 'msi'){$_.Path -eq "$target\GEA Desktop.exe"}else{$_.Path -in "$side\913\GEA Desktop.exe","$side\914\GEA Desktop.exe","$side\registered\914\GEA Desktop.exe"})
        })
        if($live.Count -eq 1){
            $item=$live[0]
            $result.process=$item.Id
            $result.window=$item.MainWindowTitle.EndsWith(' Ready')
            $sha=(Get-FileHash -LiteralPath $item.Path).Hash
            $result.version=if($sha -eq $oldHash){913}elseif($sha -eq $newHash){914}else{-1}
            $children=@(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($item.Id)" | Where-Object {$_.ExecutablePath -eq $item.Path -and $_.CommandLine -match 'dsh-desktop-host/lib/index.js'})
            if($children.Count -eq 1 -and $result.window){
                $result.child=[int]$children[0].ProcessId
                $result.host=$true
                break
            }
        }
        Start-Sleep -Milliseconds 250
    }while($watch.Elapsed.TotalSeconds -lt $Wait)
    return $result
}
function CloseWindow($Observation){
    if(!$Observation.process){return}
    $p=Get-Process -Id $Observation.process -ErrorAction SilentlyContinue
    if($p -and (!$p.CloseMainWindow() -or !$p.WaitForExit(15000))){throw 'close'}
    if($Observation.child){
        $child=Get-Process -Id $Observation.child -ErrorAction SilentlyContinue
        if($child -and !$child.WaitForExit(10000)){throw 'child'}
    }
}
function TryLink([string]$Arm,[string]$Stage){
    $watch=[Diagnostics.Stopwatch]::StartNew()
    $lnk=if($Arm -eq 'msi'){$desktop}else{$stable}
    $expected=if($Arm -eq 'msi'){$baseline.msi}else{$baseline.side}
    $exists=Test-Path $lnk
    $exact=$exists -and (Get-FileHash $lnk).Hash -eq $expected
    $destination=if($Arm -eq 'msi'){"$target\GEA Desktop.exe"}else{$launcher}
    $bound=$exists -and $shell.CreateShortcut($lnk).TargetPath -eq $destination
    $opened=$null
    if($bound -and (Test-Path $destination)){
        $started=Start-Process -FilePath $lnk -PassThru
        if($Arm -eq 'side' -and $started){$null=$started.WaitForExit(90000)}
        $opened=Opened $Arm
    }
    $elapsed=$watch.ElapsedMilliseconds
    $result=@{original=$exact;bound=$bound;opened=$opened;elapsed=$elapsed;data=(DataIntact);msi=(StateOfMsi)}
    if($Arm -eq 'side'){
        $result.selection=[IO.File]::ReadAllText("$side\selection")
        $result.attempts=@(Get-Content "$side\events" | Where-Object {$_ -eq 'trying'}).Count
        $result.readyCount=@(Get-Content "$side\events" | Where-Object {$_ -eq 'ready'}).Count
        $result.notice=@(Get-Content "$side\channel" -ErrorAction SilentlyContinue | Where-Object {$_ -eq 'temporary-notice'}).Count
        $result.both=(Test-Path "$side\913\GEA Desktop.exe") -and (Test-Path "$side\914\GEA Desktop.exe")
    }
    Report "$Stage-$Arm" $result
    CloseWindow $opened
    return $result
}
function TestService {
    $marker=Join-Path $side 'listening'
    if(Test-Path $marker){Remove-Item $marker}
    [IO.File]::WriteAllText("$side\service",'ordinary')
    $script:server=Start-Process "$PSScriptRoot\node.exe" -ArgumentList "`"$PSScriptRoot\channel.cjs`"" -PassThru -WindowStyle Hidden
    $end=[datetime]::UtcNow.AddSeconds(10)
    while(!(Test-Path $marker)){
        if($server.HasExited -or [datetime]::UtcNow -gt $end){throw 'feed'}
        Start-Sleep -Milliseconds 100
    }
}
function DirectoryProduct {
    $productId='{24062D3B-E36A-458F-810A-ABACDBD2C914}'
    $state=[Gea.ReadinessProductLookup]::MsiQueryProductStateW($productId)
    $value=[Text.StringBuilder]::new(256)
    [uint32]$length=256
    $rc=[Gea.ReadinessProductLookup]::MsiGetProductInfoW($productId,'VersionString',$value,[ref]$length)
    $version=if($rc -eq 0 -and $value.ToString() -eq '26.12.15914'){914}else{0}
    return @{state=$state;version=$version}
}
function ChannelOpen([string]$Stage,[string]$Mode){
    [IO.File]::WriteAllText("$side\service",$Mode)
    $log="$side\channel"
    $offset=@(Get-Content $log).Count
    $watch=[Diagnostics.Stopwatch]::StartNew()
    $same=$shell.CreateShortcut($stable).TargetPath -eq $launcher -and (Get-FileHash $stable).Hash -eq $baseline.side
    if(!$same){throw 'channel-entry'}
    $proc=Start-Process $stable -PassThru
    if($Stage -eq 'resume'){
        $end=[datetime]::UtcNow.AddSeconds(12)
        while(@(Get-Content $log | Select-Object -Skip $offset) -notcontains 'waiting'){
            if([datetime]::UtcNow -gt $end){throw 'retry-missing'}
            Start-Sleep -Milliseconds 100
        }
        [IO.File]::WriteAllText("$side\service",'required')
    }
    if($proc -and !$proc.WaitForExit(180000)){throw 'retry-timeout'}
    $code=if($proc){$proc.ExitCode}else{$null}
    $app=Opened side 3
    $marks=@(Get-Content $log | Select-Object -Skip $offset)
    $result=@{code=$code;elapsed=$watch.ElapsedMilliseconds;original=$same;opened=$app;native=(DirectoryProduct);data=(DataIntact)
        target=[int][IO.File]::ReadAllText("$side\target");selection=[IO.File]::ReadAllText("$side\selection")
        offline=$marks -contains 'offline';invalid=$marks -contains 'untrusted';checked=$marks -contains 'required'
        fetched=$marks -contains 'package';engine=$marks -contains 'updater';installed=$marks -contains 'install-0';repaired=$marks -contains 'repair-0'
        bound=$marks -contains 'registered';ready=$marks -contains 'ready';blocked=$marks -contains 'startup-failed'
        retry=$marks -contains 'waiting';notice=$marks -contains 'blocked-notice'
        originalCache=if(Test-Path "$side\downloads\Update.exe"){(Get-FileHash "$side\downloads\Update.exe").Hash -eq (Get-FileHash "$PSScriptRoot\Update.exe").Hash}else{$false}}
    Report $Stage $result
    CloseWindow $app
    return $result
}
function ExerciseChannel {
    $null=New-Item -Type Directory "$side\downloads" -Force
    [IO.File]::WriteAllText("$side\downloads\Update.exe",'damaged cache')
    [IO.File]::WriteAllText($block,'fail-914')
    $first=ChannelOpen check-required required
    if($first.opened.host -or !$first.checked -or !$first.notice -or !$first.blocked -or !$first.originalCache -or !$first.installed){throw 'required'}
    $off=ChannelOpen offline offline
    $invalid=ChannelOpen invalid invalid
    if(!$off.offline -or !$invalid.invalid -or $off.opened.host -or $invalid.opened.host){throw 'deny'}
    [IO.File]::WriteAllText("$side\downloads\Update.exe",'damaged again')
    Remove-Item -LiteralPath "$side\registered\914\resources\app.asar" -Force
    $bad=ChannelOpen corrupt corrupt
    if(!$bad.invalid -or $bad.opened.host){throw 'invalid-package'}
    Remove-Item -LiteralPath $block
    $retried=ChannelOpen resume offline
    $cold=ChannelOpen cold required
    foreach($result in $retried,$cold){
        if(!$result.checked -or !$result.ready -or !$result.bound -or !$result.data -or !$result.opened.host -or $result.opened.version -ne 914 -or $result.native.version -ne 914 -or $result.native.state -ne 5){throw 'latest'}
    }
    if(!$retried.retry -or !$retried.originalCache -or !$retried.repaired -or !$retried.fetched -or $retried.opened.process -eq $cold.opened.process){throw 'channel'}
    Report latest @{version=914;ready=$true}
    $code=InvokeTool "$env:SystemRoot\System32\msiexec.exe" '/x {24062D3B-E36A-458F-810A-ABACDBD2C914} /qn /norestart'
    Report channel-uninstall @{code=$code;native=(DirectoryProduct);data=(DataIntact);body=[bool](Test-Path "$side\registered\914\GEA Desktop.exe");entry=[bool](Test-Path $stable)}
}
function InterruptMsi {
    $outer=Start-Process "$PSScriptRoot\paused\replay.exe" -ArgumentList '--updated /S --force-run' -PassThru
    $file=Join-Path $env:TEMP "Synear-GEA-${prefix}914-committed.ready"
    $end=[datetime]::UtcNow.AddSeconds(180)
    do {
        $helper=Get-CimInstance Win32_Process -Filter "ParentProcessId=$($outer.Id) AND Name='GEA-Recovery.exe'" | Select-Object -First 1
        if($helper -and (Test-Path $file)){
            $inner=Get-CimInstance Win32_Process -Filter "ParentProcessId=$($helper.ProcessId) AND Name='replay.exe'" | Select-Object -First 1
            if($inner -and $inner.ProcessId -eq [int](Get-Content $file -Raw)){break}
        }
        if($outer.HasExited -or [datetime]::UtcNow -gt $end){throw 'marker'}
        Start-Sleep -Milliseconds 300
    }while($true)
    $ready=Opened msi 3
    if(!$ready.host -or $ready.version -ne 914){throw 'interrupt-ready'}
    $coordinator=Get-Process -Id $helper.ProcessId
    $worker=Get-Process -Id $inner.ProcessId
    $outer.Kill()
    $coordinator.Kill()
    if(!$outer.WaitForExit(10000) -or !$coordinator.WaitForExit(10000) -or !$worker.WaitForExit(90000)){throw 'settle'}
    Report interrupted-msi @{opened=$ready;msi=(StateOfMsi);innerCode=$worker.ExitCode}
    CloseWindow $ready
}
function InterruptSide {
    [IO.File]::WriteAllText("$side\interrupt",'1')
    $p=Start-Process $launcher -PassThru
    $end=[datetime]::UtcNow.AddSeconds(80)
    while(!(Test-Path "$side\ready-before-selection")){
        if($p.HasExited -or [datetime]::UtcNow -gt $end){throw 'marker'}
        Start-Sleep -Milliseconds 250
    }
    $ready=Opened side 3
    if(!$ready.host -or $ready.version -ne 914 -or [int](Get-Content "$side\ready-before-selection") -ne $p.Id){throw 'interrupt-ready'}
    $p.Kill()
    if(!$p.WaitForExit(10000)){throw 'settle'}
    Report interrupted-side @{opened=$ready}
    Start-Sleep -Seconds 2
    if(Get-Process -Id $ready.process -ErrorAction SilentlyContinue){throw 'lifetime'}
}
try{
    $product=Get-CimInstance Win32_ComputerSystemProduct
    $os=Get-CimInstance Win32_OperatingSystem
    $boot=$os.LastBootUpTime.ToUniversalTime().ToString('yyyyMMddHHmmss')
    $case='base'
    if($env:COMPUTERNAME -ne 'GEA-VM' -or $env:USERNAME -ne 'GeaSetup' -or $product.UUID -ine $Vm.ToString() -or $product.IdentifyingNumber -cne "GEA-WIN11-$Nonce" -or $os.ProductType -ne 1 -or $os.BuildNumber -ne '26100' -or $env:GITHUB_ACTIONS -or (Get-ExecutionPolicy) -notin 'RemoteSigned','AllSigned' -or $PSScriptRoot -ine 'C:\Program Files\GEA Study'){throw 'environment'}
    $shell=New-Object -ComObject WScript.Shell
    if($Setup){
        Report setup
        $startup=[Environment]::GetFolderPath('Startup')
        Link "$startup\Directory study.lnk" "$PSHOME\pwsh.exe" "-NoProfile -NonInteractive -File `"$PSCommandPath`" -Nonce $Nonce -Vm $Vm"
        Report provisioned
        EndMachine /s
        return
    }
    $port.DiscardInBuffer()
    $port.ReadTimeout=8000
    foreach($attempt in 1..6){
        Report connected @{attempt=$attempt}
        try{$request=$port.ReadLine().Trim()}catch [TimeoutException]{continue}
        if($request -cnotmatch "^$Nonce (locked|missing|interrupted|failed|restart)$"){throw 'case'}
        $case=$Matches[1]
        break
    }
    if($case -eq 'base'){throw 'no-selection'}
    Report begin @{admin=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)}
    . "$PSScriptRoot/products.ps1"
    $target=Join-Path $env:LOCALAPPDATA 'Programs\GEA Study MSI'
    $side=Join-Path $env:LOCALAPPDATA 'GEA Directory Study'
    $registration='HKCU:\Software\Synear GEA\Installer'
    $desktop=Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Synear GEA.lnk'
    $stable=Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'GEA Directory Study.lnk'
    $prefix='0.2.0-rc.2.20261215.'
    $draft=Join-Path $env:LOCALAPPDATA 'StudyDraft'
    $history=Join-Path $env:LOCALAPPDATA 'StudyHistory'
    $block=Join-Path $env:LOCALAPPDATA 'StudyBlock914'
    $journal=Join-Path $env:LOCALAPPDATA 'StudyBaseline.json'
    $launcher="$PSScriptRoot\Launcher.exe"
    $oldHash=(Get-FileHash "$PSScriptRoot\913\GEA Desktop.exe").Hash
    $newHash=(Get-FileHash "$PSScriptRoot\914\GEA Desktop.exe").Hash
    if(Test-Path $journal){
        $baseline=Get-Content $journal -Raw | ConvertFrom-Json
        if($case -ne 'restart' -or $baseline.boot -eq $boot -or !(Test-Path $block)){throw 'boot'}
        TestService
        Report restarted @{msi=(StateOfMsi)}
    }else{
        if((Test-Path $target) -or (Test-Path $side) -or (Test-Path $desktop) -or (Test-Path $registration) -or @(GetMsiProducts).Count){throw 'occupied'}
        [IO.File]::WriteAllText($draft,'unchanged draft')
        [IO.File]::WriteAllText($history,'unchanged history')
        Report baseline
        $code=InvokeTool "$PSScriptRoot\old\replay.exe" "/S /D=$target"
        Report installed-msi @{code=$code;msi=(StateOfMsi);shortcut=[bool](Test-Path $desktop)}
        if($code){throw 'baseline'}
        $app=Opened msi
        if(!$app.host -or $app.version -ne 913){throw 'window'}
        CloseWindow $app
        Link $stable $launcher ''
        $code=InvokeTool $launcher 'init'
        Report installed-side @{code=$code}
        if($code){throw 'baseline'}
        $app=Opened side
        if(!$app.host -or $app.version -ne 913){throw 'window'}
        CloseWindow $app
        $baseline=@{boot=$boot;msi=(Get-FileHash $desktop).Hash;side=(Get-FileHash $stable).Hash}
        $baseline|ConvertTo-Json|Set-Content $journal
        foreach($arm in 'msi','side'){
            $opened=TryLink $arm before
            if(!$opened.opened.host -or $opened.opened.version -ne 913){throw 'link-ready'}
        }
        if($case -eq 'locked'){
            $locks=foreach($file in "$target\study.dll","$side\913\study.dll"){
                [IO.File]::Open($file,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
            }
            Report locked @{handles=$locks.Count}
        }
        TestService
        Report updating-side
        $watch=[Diagnostics.Stopwatch]::StartNew()
        $code=InvokeTool $launcher stage
        if($code){throw 'stage'}
        if($case -eq 'interrupted'){InterruptSide}
        else{
            $code=InvokeTool $launcher open
            $elapsed=$watch.ElapsedMilliseconds
            $app=Opened side
            Report updated-side @{code=$code;opened=$app;elapsed=$elapsed}
            CloseWindow $app
        }
        Report updating-msi
        $watch.Restart()
        if($case -eq 'interrupted'){InterruptMsi}
        else{
            $code=InvokeTool "$PSScriptRoot\next\replay.exe" '--updated /S --force-run'
            $elapsed=$watch.ElapsedMilliseconds
            $app=Opened msi 5
            Report updated-msi @{code=$code;opened=$app;elapsed=$elapsed;msi=(StateOfMsi)}
            CloseWindow $app
        }
        if($case -eq 'missing'){
            foreach($dir in $target,"$side\914"){
                if((Get-FileHash "$dir\GEA Desktop.exe").Hash -ne $newHash){throw 'wrong-version'}
                Remove-Item -LiteralPath "$dir\resources\app.asar" -Force
            }
            Report removed
        }
        if($case -in 'failed','restart'){
            [IO.File]::WriteAllText($block,'fail-914')
            Report armed
        }
        if($case -eq 'restart'){
            Report reboot
            EndMachine /r
            return
        }
    }
    $msiResult=TryLink msi after
    $sideResult=TryLink side after
    $second=TryLink side repeat
    if($case -eq 'locked'){
        Report held @{handles=@($locks|Where-Object CanRead).Count}
        foreach($handle in $locks){$handle.Dispose()}
    }
    if(Test-Path $block){Remove-Item $block}
    $registered=StateOfMsi
    if(!$registered.pending -and $registered.count -eq 1 -and $registered.registered -in 913,914){
        Report servicing
        $folder=if($registered.registered -eq 913){'old'}else{'next'}
        $code=InvokeTool "$PSScriptRoot\$folder\replay.exe" "/S /D=$target"
        $fixed=Opened msi 5
        Report repair @{code=$code;opened=$fixed;msi=(StateOfMsi);data=(DataIntact)}
        CloseWindow $fixed
        $reopened=TryLink msi reopened
        if($code -eq 0){
            $item=@(GetMsiProducts)
            if($item.Count -ne 1){throw 'products'}
            $code=InvokeTool "$env:SystemRoot\System32\msiexec.exe" "/x $($item[0].productCode) /qn /norestart"
            Report uninstall @{code=$code;msi=(StateOfMsi);exe=[bool](Test-Path "$target\GEA Desktop.exe");shortcut=[bool](Test-Path $desktop);data=(DataIntact)}
        }
    }
    ExerciseChannel
    Report complete @{data=(DataIntact)}
    EndMachine /s
}catch{
    $token=if($_.Exception.Message -cmatch '^[a-z-]{1,36}$'){$_.Exception.Message}else{'exception'}
    Report failed @{where=$phase;line=$_.InvocationInfo.ScriptLineNumber;code=$_.Exception.HResult;type=$_.Exception.GetType().Name;reason=$token;inner=$_.Exception.GetBaseException().GetType().Name}
    EndMachine /s
    exit 1
}finally{$port.Dispose()}
