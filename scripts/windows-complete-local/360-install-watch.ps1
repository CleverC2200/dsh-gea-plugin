$geaObservedNames = @('chrome_100_percent.pak','chrome_200_percent.pak','d3dcompiler_47.dll','dxcompiler.dll','dxil.dll','ffmpeg.dll','GEA Desktop.exe','icudtl.dat','resources.pak','vulkan-1.dll','vk_swiftshader.dll')

function Start-GeaInstallWatch([string]$Destination, $Record) {
    $parent = Split-Path $Destination
    $leaf = Split-Path -Leaf $Destination
    $stages = @(Get-ChildItem -LiteralPath $parent -Directory -Filter "$leaf.new-*" -ErrorAction Stop |
        Where-Object { $_.Name -match ('^' + [regex]::Escape($leaf) + '\.new-(?:[0-9a-f]{16}|\{?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}?)$') -and !($_.Attributes -band [IO.FileAttributes]::ReparsePoint) })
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
        if ($event.SourceIdentifier -like '*-Error') {
            $Record.status = 'partial'
            $Record.interruptedUtc = $event.TimeGenerated.ToUniversalTime().ToString('o')
            $Record.interruption = $event.SourceEventArgs.GetException().GetType().Name
        }
        elseif ($event.SourceEventArgs.Name -in $geaObservedNames) {
            @{ file = $event.SourceEventArgs.Name; action = [string]$event.SourceEventArgs.ChangeType; timeUtc = $event.TimeGenerated.ToUniversalTime().ToString('o') }
        }
        Remove-Event -EventIdentifier $event.EventIdentifier
    })
    Unregister-Event -SourceIdentifier "$($Watch.source)-*" -ErrorAction SilentlyContinue
}

function Get-GeaNoticeLabels([string[]]$Names) {
    $text = ($Names -join ' ') -replace '\s+', ''
    $terms = [ordered]@{
        compiler = 'd3dcompiler_47\.dll'; package = 'Synear.?GEA|GEADesktop|D:\\GEA|gea-new\.exe'
        extractor = 'dsh-7za\.exe'; library = '\.dll\b|动态链接库'; hijacking = '劫持'
        creation = '创建|新建'; writing = '写入|修改文件'; risk = '风险|可疑|危险'
        block = '阻止|拦截'; allow = '允许|放行'; quarantine = '隔离'
        install = '安装软件|软件安装'; trust = '信任'; notification = '安全提示|防护提醒|安全警告'
        systemFile = '系统文件|系统组件'; replace = '替换|覆盖'; sensitive = '敏感|关键位置'
        suspiciousProgram = '可疑程序|未知程序'; programDirectory = '程序目录|安装目录'
        unsigned = '无数字签名|没有数字签名|未经签名'; automaticBlock = '自动阻止'
    }
    foreach ($key in $terms.Keys) { if ($text -match $terms[$key]) { $key } }
}

function Read-GeaNoticeWindow($Window, $Process, [int]$TrayPid) {
    if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_ACTIONS -ne 'true' -or $env:GEA_NOTICE_CHECK -ne 'true') { return }
    if ($Process.ProcessName -ne '360Tray' -or $Process.Id -ne $TrayPid -or $Process.SessionId -ne (Get-Process -Id $PID).SessionId) { return 'unmatched-window' }
    $box = $Window.Current.BoundingRectangle
    if ($box.Width -lt 200 -or $box.Height -lt 90 -or $box.Width -gt 1200 -or $box.Height -gt 950) { return 'other-window-size' }
    Add-Type -AssemblyName System.Drawing
    $bitmap = [Drawing.Bitmap]::new([int]$box.Width, [int]$box.Height)
    $stream = [IO.MemoryStream]::new()
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    try {
        if ($Window.Current.IsOffscreen -or $Window.Current.ProcessId -ne $Process.Id) { return 'no-visible-window' }
        $graphics.CopyFromScreen([int]$box.Left,[int]$box.Top,0,0,$bitmap.Size)
        $bitmap.Save($stream,[Drawing.Imaging.ImageFormat]::Png)
        $content = [Convert]::ToBase64String($stream.ToArray()) | node (Join-Path $PSScriptRoot '360-notice.mjs') 2>$null
        if (!$LASTEXITCODE) { 'read'; Get-GeaNoticeLabels @($content) } else { 'read-failed' }
    } finally { $graphics.Dispose(); $bitmap.Dispose(); $stream.Dispose() }
}

function Start-GeaNoticeObservation {
    if ($report.stages['verify-360'].status -ne 'passed' -or $report.guard.signature -ne 'Valid') { throw 'unverified-guard' }
    $tray = $report.stages['guard-ready'].processes | Where-Object ProcessName -eq '360Tray' | Select-Object -First 1
    Start-Job -ArgumentList $PSScriptRoot, ([int]$tray.Id) -ScriptBlock {
        param($Directory, $TrayPid)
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
                    $owner = Get-Process -Id $id
                    $name = $owner.ProcessName
                    if ($name -notmatch '^(360|ZhuDongFangYu|QHSafe)' -or $window.Current.IsOffscreen) { continue }
                    $time = [datetime]::UtcNow.ToString('o')
                    $labels = @()
                    $handleKey = "window-$($window.Current.NativeWindowHandle)"
                    if (!$seen[$handleKey] -and $seen.Count -lt 16) {
                        $seen[$handleKey] = $true
                        Start-Sleep -Milliseconds 750
                        try { $labels += @(Read-GeaNoticeWindow $window $owner $TrayPid) } catch { $labels += 'read-unavailable' }
                    }
                    try {
                        $nodes = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
                        $labels += @(Get-GeaNoticeLabels (@($window.Current.Name) + @($nodes | ForEach-Object { $_.Current.Name })))
                    } catch {}
                    $key = "$id-" + ($labels -join ',')
                    if (!$seen[$key] -and $seen.Count -lt 20) {
                        $seen[$key] = $true
                        [pscustomobject]@{ timeUtc = $time; pid = $id; labels = $labels }
                    }
                } catch {}
            }
            Start-Sleep -Seconds 2
        }
    }
}
