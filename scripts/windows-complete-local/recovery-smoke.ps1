param([Parameter(Mandatory)][string]$Desktop, [string]$Package)
$ErrorActionPreference = 'Stop'
$compiler = Get-ChildItem $env:ELECTRON_BUILDER_CACHE -Recurse -Filter makensis.exe | Select-Object -First 1
if (!$compiler) { throw 'NSIS compiler not found' }
function Test-Archive([string]$File, [string]$Expected) {
    $lines = & 7z l -ba $File
    if ($LASTEXITCODE -or !($lines -match $Expected)) { throw "Missing expected installer payload $Expected" }
    if ($lines -match 'nsExec\.dll\s*$') { throw 'Unexpected NSIS nsExec dependency' }
    Write-Output "PASS nsExec absent from $(Split-Path $File -Leaf)"
}
if ($Package) {
    $files = @(Get-ChildItem $Package -File -Filter '*.exe')
    if ($files.Count -ne 1) { throw 'Expected one setup executable' }
    Test-Archive $files[0].FullName 'window-frame\.dll'
    $outer = Join-Path $env:RUNNER_TEMP ([guid]::NewGuid().ToString('N'))
    & 7z e -bso0 "-o$outer" $files[0].FullName -r 'app-64.7z'
    if ($LASTEXITCODE) { throw 'Cannot inspect packaged application' }
    Test-Archive (Join-Path $outer 'app-64.7z') 'GEA Desktop\.exe'
}
$id = [guid]::NewGuid().ToString('N')
$root = Join-Path $env:RUNNER_TEMP "gea-$id"
$registry = "HKCU:\Software\GEA-Recovery-Test-$id"
$validate = Join-Path $root 'validate.nsh'
$marker = 'GeaPendingDirectoryRollback'
$app = 'GEA Desktop.exe'
New-Item -ItemType Directory $root | Out-Null
$source = Get-Content -Raw (Join-Path $Desktop 'installer/path.nsh')
$stop = $source.IndexOf('Function InstallerPreflight')
if ($stop -lt 0) { throw 'Core path validation changed' }
Set-Content -Encoding utf8BOM -LiteralPath $validate -Value $source.Substring(0,$stop)
$fixture = Join-Path $root 'restore.exe'
& $compiler.FullName /V2 "/DOUTPUT=$fixture" "/DVALIDATE=$validate" "/DTEST_ID=$id" "$PSScriptRoot/recovery-smoke.nsi"
if ($LASTEXITCODE) { throw 'NSIS recovery fixture build failed' }
Test-Archive $fixture 'gea-install-certificate\.ps1'
New-Item $registry | Out-Null
try {
    foreach ($scenario in 'missing','empty','absent-backup','occupied','existing','invalid','junction','wrong-location','interrupted') {
        $folder = Join-Path $root $scenario
        $target = Join-Path $folder 'GEA'
        $backup = "$target.old-$([guid]::NewGuid().ToString('B'))"
        if ($scenario -eq 'invalid') { $backup = "$target.old-{00000000-0000-0000-0000-00000000000Z}" }
        New-Item -ItemType Directory $folder | Out-Null
        Copy-Item $fixture $folder
        if ($scenario -eq 'junction') {
            $other = New-Item -ItemType Directory (Join-Path $folder 'separate')
            New-Item -ItemType Junction -Path $backup -Target $other.FullName | Out-Null
        } elseif ($scenario -ne 'absent-backup') { New-Item -ItemType Directory $backup | Out-Null }
        if ($scenario -ne 'absent-backup') { Set-Content (Join-Path $backup $app) 'previous' }
        if ($scenario -in 'empty','occupied','existing','interrupted') { New-Item -ItemType Directory $target | Out-Null }
        if ($scenario -eq 'occupied') { Set-Content (Join-Path $target 'keep.txt') 'retain' }
        if ($scenario -in 'existing','interrupted') { Set-Content (Join-Path $target $app) 'current' }
        if ($scenario -eq 'interrupted') { Set-Content (Join-Path $folder 'interrupt') 'stop' }
        $registered = if ($scenario -eq 'wrong-location') { "$target.other" } else { $target }
        Set-ItemProperty $registry InstallLocation $registered
        Set-ItemProperty $registry $marker $backup
        $process = Start-Process (Join-Path $folder 'restore.exe') -ArgumentList '/S' -PassThru
        if (!$process.WaitForExit(50000)) { throw "Timed out in $scenario" }
        $expected = if ($scenario -eq 'interrupted') { 21 } elseif ($scenario -in 'occupied','invalid','junction') { 2 } else { 0 }
        if ($process.ExitCode -ne $expected) {
            Get-ChildItem $folder -Filter '*.log' -Recurse | Get-Content
            throw "$scenario unexpected exit $($process.ExitCode), expected $expected"
        }
        $file = Join-Path $target $app
        $pending = (Get-ItemProperty $registry).$marker
        if ($scenario -in 'missing','empty') {
            if ((Get-Content $file) -ne 'previous' -or (Test-Path $backup) -or $pending) { throw "$scenario restore failed" }
        } elseif ($scenario -eq 'absent-backup') {
            if ((Test-Path $file) -or (Test-Path $backup)) { throw 'Unexpected files created' }
        } elseif ($scenario -eq 'interrupted') {
            for ($i=0; $i -lt 80 -and !(Test-Path $file); $i++) { Start-Sleep -Milliseconds 125 }
            if ((Get-Content $file) -ne 'current' -or !$pending -or (Test-Path $pending)) { throw 'Watcher failed to restore interrupted switch' }
        } else {
            if ($pending -ne $backup -or (Get-Content (Join-Path $backup $app)) -ne 'previous') { throw "$scenario backup changed" }
            if ($scenario -eq 'existing' -and (Get-Content $file) -ne 'current') { throw 'Existing installation overwritten' }
            if ($scenario -ne 'existing' -and (Test-Path $file)) { throw "$scenario unexpected restore" }
            if ($scenario -eq 'occupied' -and (Get-Content (Join-Path $target 'keep.txt')) -ne 'retain') { throw 'Lost unrelated file' }
        }
        Write-Output "PASS recovery $scenario exit=$expected"
    }
} finally {
    Remove-Item -LiteralPath $registry
}
