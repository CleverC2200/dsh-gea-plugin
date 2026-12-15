. "$PSScriptRoot\common.ps1"
try {
    Boot
    $tools=New-Item -Type Directory 'C:\GeaTest'
    Copy-Item "$PSScriptRoot\observe.ps1","$PSScriptRoot\common.ps1" -Destination $tools
    $startup=[Environment]::GetFolderPath('Startup')
    Set-Content (Join-Path $startup 'ObserveGEA.cmd') '@powershell.exe -NoProfile -NonInteractive -File C:\GeaTest\observe.ps1' -Encoding Ascii
    Start-Sleep -Seconds 20
    Send cut @{phase='boot-probe'}
    Start-Sleep -Seconds 90
} catch {Send fail @{line=$_.InvocationInfo.ScriptLineNumber;type=$_.Exception.GetType().Name;code=$_.Exception.HResult};throw}
