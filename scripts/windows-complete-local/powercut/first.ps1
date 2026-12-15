. "$PSScriptRoot\common.ps1"
try {
    Boot
    SendPolicy
    if ($null -ne (Get-ItemProperty $policy -ErrorAction SilentlyContinue).DisableMSI) {throw 'unexpected-managed-guest'}
    if (!(Test-Path $policy)) { $null=New-Item -Path $policy -Force }
    $null=New-ItemProperty -Path $policy -Name DisableMSI -PropertyType DWord -Value 0
    SendPolicy
    $tools=New-Item -Type Directory 'C:\GeaTest'
    Copy-Item "$PSScriptRoot\observe.ps1","$PSScriptRoot\common.ps1","$PSScriptRoot\replay.exe","$PSScriptRoot\manifest.txt" -Destination $tools
    Set-Content C:\GeaTest\initial.txt (BootId)
    $startup=[Environment]::GetFolderPath('Startup')
    Set-Content (Join-Path $startup 'ObserveGEA.cmd') '@powershell.exe -NoProfile -NonInteractive -File C:\GeaTest\observe.ps1' -Encoding Ascii
    $null=New-Item -ItemType Directory 'C:\GEA'
    & icacls.exe 'C:\GEA' /grant 'GeaTest:(OI)(CI)M' | Out-Null
    if ($LASTEXITCODE) {throw 'test-folder'}
    Send baseline-start @{installer=(Get-FileHash $setup).Hash}
    $p=Start-Process "$PSScriptRoot\previous.exe" -ArgumentList '/S /D=C:\GEA' -PassThru
    if (!$p.WaitForExit(780000) -or $p.ExitCode -ne 0 -or !(Test-Path $exe)) {throw 'baseline-failed'}
    $hash=(Get-FileHash 'C:\GEA\resources\app.asar').Hash
    if ($hash -ne 'F7D12312C63B335002FDABBDE49CC2BF99ACE37C26AD52273A5B4CD336483B78') {throw 'baseline-hash'}
    foreach ($i in 1..3) {
        $dir="C:\GEA.new-{$([Guid]::NewGuid())}"
        $null=New-Item -Type Directory "$dir\resources"
        Copy-Item $exe "$dir\GEA Desktop.exe"
        Copy-Item 'C:\GEA\resources\app.asar' "$dir\resources\app.asar"
        if ($i -eq 2) {Copy-Item 'C:\GEA\7zip-installer-LICENSE.txt' $dir}
    }
    Send baseline-ready @{hash=$hash;pending=(Test-Path $plan)}
    $wire.Close()
    shutdown.exe /s /t 5 /d p:0:0
} catch {Fail $_;throw}
