function Get-GeaProbeGuardState {
    $roots = @(@($env:ProgramFiles, [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')) |
        Where-Object { $_ } | ForEach-Object { Join-Path $_ '360\360safe' } |
        Where-Object { Test-Path -LiteralPath $_ })
    $processes = @(Get-Process -Name 'ZhuDongFangYu', '360Tray', '360Safe' -ErrorAction SilentlyContinue)
    $services = @(Get-CimInstance Win32_Service | Where-Object { Test-GeaGuardService $_.Name $_.PathName })
    $drivers = @(Get-CimInstance Win32_SystemDriver | Where-Object { $_.Name -match '^360|^QH' -or $_.PathName -match '\\360safe\\' })
    return @{
        componentsPresent = [bool]($roots.Count -or $processes.Count -or $services.Count -or $drivers.Count)
        activeDefenseRunning = [bool](@($processes | Where-Object ProcessName -eq 'ZhuDongFangYu').Count -or @($services | Where-Object { $_.Name -match 'ZhuDongFangYu' -and $_.State -eq 'Running' }).Count)
        processes = @($processes | Select-Object ProcessName, Id, SessionId)
        services = @($services | Select-Object Name, State, StartMode)
        drivers = @($drivers | Select-Object Name, State, StartMode)
        roots = $roots
    }
}
function Test-GeaGuardService([string]$Name, [string]$Path) {
    $baseName = $Name -replace '_[0-9a-f]{4,16}$',''
    return $baseName -match '360|ZhuDongFangYu' -or $Path -match '\\360safe\\'
}
