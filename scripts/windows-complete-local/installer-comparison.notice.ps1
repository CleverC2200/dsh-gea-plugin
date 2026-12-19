function Initialize-Gea360Ui {
    if (!$IsWindows) { throw 'GEA UI acceptance requires an interactive Windows desktop' }
    if (!('System.Windows.Automation.AutomationElement' -as [type])) {
        try { Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes -ErrorAction Stop }
        catch {
            $runtimeMajor = [Environment]::Version.Major
            $roots = @($PSHOME)
            $desktopRuntime = Join-Path $env:ProgramFiles 'dotnet\shared\Microsoft.WindowsDesktop.App'
            if (Test-Path -LiteralPath $desktopRuntime) {
                $roots += @(Get-ChildItem -LiteralPath $desktopRuntime -Directory |
                    Where-Object Name -Like "$runtimeMajor.*" | Sort-Object Name -Descending | ForEach-Object FullName)
            }
            $roots += Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\WPF'
            $assemblyRoot = $roots | Where-Object { Test-Path -LiteralPath (Join-Path $_ 'UIAutomationClient.dll') } |
                Select-Object -First 1
            if (!$assemblyRoot) { throw 'UIAutomation assemblies unavailable' }
            foreach ($name in 'WindowsBase', 'UIAutomationTypes', 'UIAutomationClient') {
                Add-Type -Path (Join-Path $assemblyRoot "$name.dll") -ErrorAction Stop
            }
        }
    }
}

function Get-GeaNoticeLabels([string[]]$Names) {
    $text = ($Names -join ' ') -replace '\s+', ''
    $terms = [ordered]@{
        compiler = 'd3dcom[pil1]+er.{0,3}47|d3dcompiler'; official = 'DeepSeek|深度求索'; vendor = '思念|Synear'; security = '安全|防护'; prompt = '提醒|提示|警告'; denied = '禁止|拦截|阻止|阻拦'; suspicious = '异常|可疑|危险'; extract = '7[z2]a'; localInstall = '安装|释放'; write = '写入|添加|创建|更改|修改'; dll = 'dll|动态链接'; deadline='倒计时|秒后|自动'; defaultBlock='默认阻止|自动拦截|自动阻止'; package = 'Synear.?GEA|GEADesktop|D:\\GEA|gea-new\.exe'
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
        $content = [Convert]::ToBase64String($stream.ToArray()) | node (Join-Path $PSScriptRoot 'installer-comparison.ocr.mjs') 2>$null
        if (!$LASTEXITCODE) { 'read'; Get-GeaNoticeLabels @($content) } else { 'read-failed' }
    } finally { $graphics.Dispose(); $bitmap.Dispose(); $stream.Dispose() }
}

function Start-GeaNoticeObservation {
    $tray = Get-Process -Name 360Tray -ErrorAction SilentlyContinue | Where-Object SessionId -eq (Get-Process -Id $PID).SessionId | Select-Object -First 1
    if (!$tray) { return }
    Start-Job -ArgumentList $PSScriptRoot, ([int]$tray.Id) -ScriptBlock {
        param($Directory, $TrayPid)
        $ErrorActionPreference = 'Stop'
        . (Join-Path $Directory 'installer-comparison.notice.ps1')
        Initialize-Gea360Ui
        [pscustomobject]@{ timeUtc = [datetime]::UtcNow.ToString("o"); pid = $TrayPid; labels = @("observer-ready") }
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
