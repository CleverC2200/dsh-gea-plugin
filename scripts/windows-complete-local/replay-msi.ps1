. "$PSScriptRoot/replay-common.ps1"
$old=Package '0.2.0-rc.2.20261211.2'
$new=Package '0.2.0-rc.2.20261214.1'
$version='0.2.0-rc.2.20261215.913'
$journal=Join-Path $env:TEMP "Synear-GEA-$version.log"
$setup=Join-Path $PWD 'candidate\replay.exe'
$registry='HKCU:\Software\Synear GEA\Installer'
7z e $new -r app-64.7z -oassets -y | Out-Null
if ($LASTEXITCODE) {throw 'Read payload failed'}
7z x assets/app-64.7z -opayload -y | Out-Null
if ($LASTEXITCODE) {throw 'Extract payload failed'}
Record build-start (Get-PSDrive D).Free
node "$PSScriptRoot/replay-msi.mjs" $old $new
if ($LASTEXITCODE) {throw 'Package failed'}
Record build-end @{wrap=(Get-FileHash $setup).Hash;free=(Get-PSDrive D).Free}
InstallBase $old
$baseline=(Get-FileHash $asar).Hash
$expected=(Get-FileHash 'payload/resources/app.asar').Hash
foreach($i in 1..3){
    $dir="$dest.new-{$([guid]::NewGuid())}"
    New-Item -ItemType Directory "$dir\resources" | Out-Null
    Copy-Item $main "$dir\GEA Desktop.exe"
    Copy-Item $asar "$dir\resources\app.asar"
    if ($i -eq 2) {Copy-Item "$dest\7zip-installer-LICENSE.txt" $dir}
}
function Observe {
    $data=State
    $data.version=(Get-ItemProperty $registry -ErrorAction SilentlyContinue).Version
    $data.msiLog=Test-Path $journal
    $data.engine=@(Get-CimInstance Win32_Process -Filter "Name='msiexec.exe'" | Where-Object CommandLine -Match 'Synear-GEA\.msi').Count
    return $data
}
function StopWrapper($when){
    $known=@(Get-ChildItem $env:TEMP -Filter 'ns*.tmp' -Directory | ForEach-Object FullName)
    $p=Start-Process $setup -ArgumentList '--updated /S --force-run' -PassThru
    $clock=[Diagnostics.Stopwatch]::StartNew()
    while (!$p.HasExited -and $clock.Elapsed.TotalSeconds -lt 240){
        if ($when -eq 'before-engine') {
            $temp=Get-ChildItem $env:TEMP -Filter 'ns*.tmp' -Directory | Where-Object FullName -notin $known
            $match=@($temp | Where-Object {[IO.File]::Exists("$($_.FullName)\Synear-GEA.msi")}).Count -gt 0
        } else {
            $match=(Test-Path $journal) -and (Select-String -Path $journal -SimpleMatch 'Action start' -Quiet) -and (Select-String -Path $journal -Pattern 'InstallFiles|InstallExecute:' -Quiet)
        }
        if ($match){
            $p.Kill()
            $p.WaitForExit()
            Record $when @{stoppedAfterMs=$clock.ElapsedMilliseconds;state=Observe}
            return
        }
        Start-Sleep -Milliseconds 40
    }
    Record missed (Observe)
    throw "Could not reach $when"
}
StopWrapper before-engine
Start-Sleep -Seconds 15
$before=Observe
Record before-settled $before
if ($before.hash -ne $baseline -or $before.msiLog) {throw 'Early interruption unexpected'}
StopWrapper during-engine
$deadline=(Get-Date).AddMinutes(10)
do {
    Start-Sleep -Seconds 5
    $returned=Select-String -Path $journal -Pattern 'MainEngineThread is returning (\d+)' | ForEach-Object {$_.Matches[0].Groups[1].Value}
    $busy=@(Get-CimInstance Win32_Process -Filter "Name='msiexec.exe'" | Where-Object CommandLine -Match 'Synear-GEA\.msi').Count
} while ($busy -and (Get-Date) -lt $deadline)
Start-Sleep -Seconds 15
Record after-interruption @{engineExit=@($returned);state=Observe}
if ($busy) {throw 'Installer busy'}
if ((Get-ItemProperty $registry -ErrorAction SilentlyContinue).Version -eq $version){
    node "$PSScriptRoot/replay-msi.mjs" verify
    Record automatic-integrity $LASTEXITCODE
}
$p=Start-Process $setup -ArgumentList '--updated /S --force-run' -PassThru
if (!$p.WaitForExit(600000)) {throw 'Retry timeout'}
Start-Sleep -Seconds 15
$last=Observe
Record retry @{exit=$p.ExitCode;state=$last}
if ($p.ExitCode -ne 0 -or $last.version -ne $version -or $last.hash -ne $expected) {throw 'Retry failed'}
node "$PSScriptRoot/replay-msi.mjs" verify
Record retry-integrity $LASTEXITCODE
if ($LASTEXITCODE) {throw 'Files changed'}
