. "$PSScriptRoot\common.ps1"
try {
    Boot
    SendPolicy
    $tools=New-Item -Type Directory 'C:\GeaTest'
    Copy-Item "$PSScriptRoot\observe.ps1","$PSScriptRoot\common.ps1","$PSScriptRoot\previous.exe","$PSScriptRoot\replay.exe","$PSScriptRoot\manifest.txt" -Destination $tools
    & icacls.exe 'C:\GeaTest' /grant 'GeaTest:(OI)(CI)M' | Out-Null
    if ($LASTEXITCODE) {throw 'test-receipt'}
    Set-Content C:\GeaTest\initial.txt (BootId)
    $startup=[Environment]::GetFolderPath('Startup')
    Set-Content (Join-Path $startup 'ObserveGEA.cmd') '@powershell.exe -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File C:\GeaTest\observe.ps1' -Encoding Ascii
    if (Test-Path "$PSScriptRoot\owner.txt") {
        $null=New-Item -ItemType Directory 'C:\GEA'
        & icacls.exe 'C:\GEA' /grant 'GeaTest:(OI)(CI)M' | Out-Null
        if ($LASTEXITCODE) {throw 'test-folder'}
        Set-Content C:\GeaTest\seeded (BootId)
        Seed
        return
    }
    $wire.Close()
    shutdown.exe /r /t 5 /d p:0:0
} catch {Fail $_;throw}
