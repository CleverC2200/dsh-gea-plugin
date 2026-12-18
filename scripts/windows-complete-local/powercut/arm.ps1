param([string]$phase)
$hold=$null
if ($phase -in @('before','repeat')) { $hold=[Threading.Mutex]::new($true,'Local\SynearGEAInstallWorker') }
if (Test-Path $plan) {throw 'baseline-not-clean'}
Start-Sleep -Seconds 10
CheckAccess
if ($phase -like 'owner*') {
    $groups=& whoami.exe /groups /fo csv
    $member=[bool]($groups -match 'S-1-5-32-544')
    Send account @{adminGroup=$member}
    if ($member) {throw 'administrator-member'}
}
Send begin @{phase=$phase;previous=(Get-FileHash 'C:\GEA\resources\app.asar').Hash}
$process=Start-Process -FilePath $setup -ArgumentList '--updated /S --force-run' -PassThru
if ($phase -eq 'owner-normal') {return}
$limit=(Get-Date).AddMinutes(28)
$expected='"'+$setup+'" /S --gea-resume'
$armed=$false
$last=0
while ((Get-Date) -lt $limit) {
    WatchProgress
    if (!$armed -and (Command) -eq $expected -and (Test-Path $plan)) {
        Send armed @{phase=$phase}
        $armed=$true
    }
    $cut=$false
    if ($armed -and $phase -in @('before','repeat')) {
        $cut=HasLog 'install-exit 1618'
    } elseif ($armed -and $phase -in @('owner','during') -and (Test-Path $journal)) {
        $tail=Get-Content -LiteralPath $journal -Tail 350 -ErrorAction SilentlyContinue
        $size=(Get-Item $journal).Length
        $copying=@($tail | Where-Object {$_ -match 'Executing op: FileCopy\('}).Count
        if ($size -gt $last+700000) { Send progress @{length=$size;copyOps=$copying};$last=$size }
        $cut=($copying -ge 3 -and $size -gt 950000 -and !(HasLog 'install-exit 0'))
    } elseif ($armed -and $phase -in @('after','owner-after','owner-again')) {
        $cut=HasLog 'install-exit 0'
    }
    if ($cut) {
        Send cut @{registration=(Registration);phase=$phase;writeOperations=$copying;logBytes=$size;ownerAlive=(!$process.HasExited);armed=$armed}
        Start-Sleep -Seconds 30
        throw 'cut-missed'
    }
    if ($process.HasExited) {Diagnostic;throw "early-exit-$($process.ExitCode)"}
    Start-Sleep -Milliseconds 80
}
Diagnostic
throw 'cut-deadline'
