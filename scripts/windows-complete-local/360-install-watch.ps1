$geaObservedNames = @('chrome_100_percent.pak','chrome_200_percent.pak','d3dcompiler_47.dll','dxcompiler.dll','dxil.dll','ffmpeg.dll','GEA Desktop.exe','icudtl.dat','resources.pak','vulkan-1.dll','vk_swiftshader.dll')

function Start-GeaInstallWatch([string]$Destination, $Record) {
    $parent = Split-Path $Destination
    $leaf = Split-Path -Leaf $Destination
    $stages = @(Get-ChildItem -LiteralPath $parent -Directory -Filter "$leaf.new-*" -ErrorAction Stop |
        Where-Object { $_.Name -match ('^' + [regex]::Escape($leaf) + '\.new-\{?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}?$') -and !($_.Attributes -band [IO.FileAttributes]::ReparsePoint) })
    if ($stages.Count -ne 1) { return }
    $source = 'gea-files-' + [guid]::NewGuid()
    $watcher = [IO.FileSystemWatcher]::new($stages[0].FullName)
    $watcher.NotifyFilter = [IO.NotifyFilters]::FileName
    foreach ($kind in 'Created','Deleted','Renamed','Error') {
        Register-ObjectEvent -InputObject $watcher -EventName $kind -SourceIdentifier "$source-$kind" | Out-Null
    }
    $watcher.EnableRaisingEvents = $true
    $Record.startedUtc = [datetime]::UtcNow.ToString('o')
    $Record.status = 'observing'
    $Record.initial = @(Get-ChildItem -LiteralPath $stages[0].FullName -File -ErrorAction SilentlyContinue | Where-Object Name -In $geaObservedNames | ForEach-Object Name)
    return @{ watcher = $watcher; source = $source }
}

function Stop-GeaInstallWatch($Watch, $Record) {
    if (!$Watch) { return }
    $Watch.watcher.EnableRaisingEvents = $false
    $Watch.watcher.Dispose()
    $Record.status = 'observed'
    $Record.events = @(foreach ($event in @(Get-Event | Where-Object SourceIdentifier -Like "$($Watch.source)-*")) {
        if ($event.SourceIdentifier -like '*-Error') { $Record.status = 'partial' }
        elseif ($event.SourceEventArgs.Name -in $geaObservedNames) {
            @{ file = $event.SourceEventArgs.Name; action = [string]$event.SourceEventArgs.ChangeType; timeUtc = $event.TimeGenerated.ToUniversalTime().ToString('o') }
        }
        Remove-Event -EventIdentifier $event.EventIdentifier
    })
    Unregister-Event -SourceIdentifier "$($Watch.source)-*" -ErrorAction SilentlyContinue
}

function Get-GeaNoticeLabels([string[]]$Names) {
    $text = $Names -join ' '
    $terms = [ordered]@{
        compiler = 'd3dcompiler_47\.dll'; package = 'Synear.GEA|GEA Desktop|D:\\GEA|gea-new\.exe'
        extractor = 'dsh-7za\.exe'; library = '\.dll\b|动态链接库'; hijacking = '劫持'
        creation = '创建|新建'; writing = '写入|修改文件'; risk = '风险|可疑|危险'
        block = '阻止|拦截'; allow = '允许|放行'; quarantine = '隔离'
        install = '安装软件|软件安装'; trust = '信任'; notification = '安全提示|防护提醒|安全警告'
    }
    foreach ($key in $terms.Keys) { if ($text -match $terms[$key]) { $key } }
}

function Start-GeaNoticeObservation {
    Start-Job -ArgumentList $PSScriptRoot -ScriptBlock {
        param($Directory)
        $ErrorActionPreference = 'Stop'
        . (Join-Path $Directory '360-ui.ps1')
        . (Join-Path $Directory '360-install-watch.ps1')
        Initialize-Gea360Ui
        $seen = @{}
        while ($true) {
            $windows = [System.Windows.Automation.AutomationElement]::RootElement.FindAll(
                [System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
            foreach ($window in $windows) {
                try {
                    $id = $window.Current.ProcessId
                    $name = (Get-Process -Id $id).ProcessName
                    if ($name -notmatch '^(360|ZhuDongFangYu|QHSafe)' -or $window.Current.IsOffscreen) { continue }
                    $nodes = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
                    $labels = @(Get-GeaNoticeLabels (@($window.Current.Name) + @($nodes | ForEach-Object { $_.Current.Name })))
                    $key = "$id-" + ($labels -join ',')
                    if (!$seen[$key] -and $seen.Count -lt 20) {
                        $seen[$key] = $true
                        [pscustomobject]@{ timeUtc = [datetime]::UtcNow.ToString('o'); pid = $id; labels = $labels }
                    }
                } catch {}
            }
            Start-Sleep -Seconds 2
        }
    }
}
