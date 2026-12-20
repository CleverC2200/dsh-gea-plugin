$ErrorActionPreference = 'Stop'
if (!$IsWindows) { return }
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'isolated-runner-required' }
$tools = Join-Path $env:RUNNER_TEMP 'nsis'
$file = Join-Path $env:RUNNER_TEMP 'nsis.7z'
Invoke-WebRequest -Uri 'https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis-3.0.4.1/nsis-3.0.4.1.7z' -OutFile $file -TimeoutSec 90
if ((Get-FileHash $file).Hash -ne '9877df902530f96357d13a7a31ae2b9df67f48b11ffc9a1700a7c961574ec5fa') { throw 'nsis-hash' }
7z.exe x $file "-o$tools" | Out-Null
if ($LASTEXITCODE) { throw 'nsis-extract' }
$env:NSISDIR = $tools
$template = Get-Content -LiteralPath (Join-Path $PSScriptRoot '../../desktop/build/msi-update.nsi')
$dir = Join-Path $env:RUNNER_TEMP 'installer-preflight'
$null = New-Item -ItemType Directory -Path $dir
$exe = Join-Path $dir 'preflight.exe'
$fixture = Join-Path $dir 'fixture.msi'
Set-Content $fixture 'preflight-only'
Set-Content "$fixture.config" '<configuration/>'
$nsi = Join-Path $dir 'preflight.nsi'
$lines = for ($n=0; $n -lt $template.Count; $n++) {
    $line = $template[$n]
    if ($line.Trim() -eq 'Call Refuse') { 'SetErrorLevel ' + ($n+1); 'Quit' }
    else {
        if ($line.Trim() -eq 'InitPluginsDir') { 'SetErrorLevel 0'; 'Quit' }
        $line.Replace('@EXE@',$exe).Replace('@FILENAME@','preflight.exe').Replace('@MSI@',$fixture).Replace('@RECOVERY@',$fixture).Replace('@VERSION@','26.12.15001').Replace('@DISPLAY@','0.2.0-rc.2.20261215.1')
    }
}
$lines | Set-Content $nsi -Encoding utf8BOM
& "$tools\Bin\makensis.exe" /V2 $nsi
if ($LASTEXITCODE) { throw 'preflight-compile' }
$empty = 'D:\GEA Empty'
$occupied = 'D:\GEA Occupied'
$null = New-Item -ItemType Directory -Path $empty,$occupied
Set-Content "$occupied\example" 'fixture'
$link = 'D:\GEA Redirect'
$null = New-Item -ItemType Junction -Path $link -Target $empty
$bad = 0
foreach ($target in 'D:\GEA Clean', 'D:\GEA', $empty, $occupied, 'D:\', $link, "$link\New", 'default') {
    $arguments = if ($target -eq 'default') { '/S' } else { "/S /D=$target" }
    $result = Start-Process $exe -ArgumentList $arguments -Wait -PassThru
    Write-Host "$target -> $($result.ExitCode)"
    if (($target -in @($occupied,'D:\',$link,"$link\New")) -ne ($result.ExitCode -ne 0)) { $bad++ }
}
if ($bad -or @(Get-ChildItem $empty -Force).Count -or (Get-Content "$occupied\example") -ne 'fixture') { throw 'directory-preflight-failed' }
Write-Host 'PASS isolated path preflight rejected junction and child without writing to target'
