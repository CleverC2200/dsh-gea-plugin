param(
    [switch]$GuardLogOnly,
    [switch]$WithoutGuard,
    [string]$ExpectedImageVersion
)

$ErrorActionPreference = 'Stop'

$evidence = Join-Path $env:RUNNER_TEMP 'gea-360-evidence'
$downloads = Join-Path $env:RUNNER_TEMP 'gea-360-downloads'
New-Item -ItemType Directory -Path $evidence, $downloads -Force | Out-Null
$install = if (Test-Path 'D:\') { 'D:\GEA' } else { Join-Path $env:RUNNER_TEMP 'GEA' }
$exe = Join-Path $install 'GEA Desktop.exe'
$started = Get-Date
$stage = 'runner'
$report = [ordered]@{
    status = 'incomplete'
    without360 = [bool]$WithoutGuard
    expectedImageVersion = $ExpectedImageVersion
    runner = @{
        os = (Get-CimInstance Win32_OperatingSystem).Caption
        build = (Get-CimInstance Win32_OperatingSystem).BuildNumber
        imageVersion = $env:ImageVersion
        session = (Get-Process -Id $PID).SessionId
        install = $install
    }
    geaExceptionsAdded = 0
    stages = [ordered]@{}
}
$guardRoots = @()
$shell = New-Object -ComObject WScript.Shell

function Save-Json($Value, [string]$Name) {
    ConvertTo-Json -InputObject $Value -Depth 12 | Set-Content -LiteralPath (Join-Path $evidence $Name) -Encoding utf8
}

function Get-GuardRoots {
    @($env:ProgramFiles, [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')) |
        Where-Object { $_ } | ForEach-Object { Join-Path $_ '360\360safe' } |
        Where-Object { Test-Path -LiteralPath $_ }
}

function Save-InstallerStages {
    foreach ($file in (Get-ChildItem -LiteralPath $env:GEA_DIAG_DIR -Filter 'stages-*.log' -File -ErrorAction SilentlyContinue)) {
        $stages = Get-Content -LiteralPath $file.FullName |
            Where-Object { $_ -match '^\d{4}-\d{1,2}-\d{1,2}T\d{2}:\d{2}:\d{2} \[GEA-INSTALL-DIAG\] pid=\d+ tickMs=\d+ errors=[01] [a-z][a-z0-9-]*(?: [a-z][a-z0-9]*=[a-z0-9-]+)*$' }
        if ($stages) { Set-Content -LiteralPath (Join-Path $evidence $file.Name) -Value $stages -Encoding utf8 }
    }
}

function Save-GuardFileEvidence {
    $files = @(foreach ($root in $guardRoots) {
        foreach ($file in (Get-ChildItem -LiteralPath (Join-Path $root 'ipc') -Filter 'galaxy*.dat' -File -ErrorAction SilentlyContinue)) {
            $entry = @{ name = $file.Name; size = $file.Length; modifiedUtc = $file.LastWriteTimeUtc }
            try {
                if ($file.Length -le 4MB) {
                    $bytes = [IO.File]::ReadAllBytes($file.FullName)
                    $utf8 = [Text.Encoding]::UTF8.GetString($bytes)
                    $utf16 = [Text.Encoding]::Unicode.GetString($bytes)
                    $utf16Odd = if ($bytes.Length -gt 1) { [Text.Encoding]::Unicode.GetString($bytes, 1, $bytes.Length - 1) }
                    $entry.geaPathMarker = [bool](@($utf8, $utf16, $utf16Odd) -match 'GEA Desktop\.exe|Synear GEA')
                    $entry.blockLabelMarker = [bool](@($utf8, $utf16, $utf16Odd) -match '自动阻止|已阻止')
                }
            } catch {
                $entry.readError = $_.Exception.Message
            }
            $entry
        }
    })
    Save-Json $files '360-log-files.json'
}

function Download-Installer([string]$Url, [string]$Name, [string]$ExpectedHash) {
    $file = Join-Path $downloads $Name
    & curl.exe --fail --silent --show-error --location --retry 2 --retry-delay 2 --connect-timeout 20 --max-time 180 --output $file $Url
    if ($LASTEXITCODE -ne 0) { throw "Download failed for $Name with curl exit $LASTEXITCODE" }
    $hash = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash
    if ($ExpectedHash -and $hash -ne $ExpectedHash) { throw "Unexpected installer SHA-256 for $Name" }
    $signature = Get-AuthenticodeSignature -LiteralPath $file
    $report.stages[$Name] = @{
        size = (Get-Item -LiteralPath $file).Length
        sha256 = $hash
        signature = [string]$signature.Status
        signer = $signature.SignerCertificate.Subject
    }
    if ($signature.Status -ne 'Valid') { throw "Installer signature failed for $Name with status $($signature.Status)" }
    Write-Host "Verified $Name"
    return $file
}

function Start-Installer([string]$File, [string]$Arguments, [int]$TimeoutMs, [int[]]$AllowedExitCodes = @(0)) {
    $appProcess = Start-Process -FilePath $File -ArgumentList $Arguments -PassThru
    if (!$appProcess.WaitForExit($TimeoutMs)) { throw "Installer timed out: $([IO.Path]::GetFileName($File))" }
    if ($appProcess.ExitCode -notin $AllowedExitCodes) { throw "Installer exited with $($appProcess.ExitCode): $([IO.Path]::GetFileName($File))" }
    return $appProcess.ExitCode
}

function Get-GuardState {
    $processes = @(Get-Process -Name 'ZhuDongFangYu', '360Tray', '360Safe' -ErrorAction SilentlyContinue |
        Select-Object ProcessName, Id, SessionId, Path)
    $services = @(Get-CimInstance Win32_Service |
        Where-Object { $_.Name -match '360|ZhuDongFangYu' -or $_.PathName -match '\\360safe\\' } |
        Select-Object Name, State, StartMode)
    $drivers = @(Get-CimInstance Win32_SystemDriver |
        Where-Object { $_.Name -match '^360|^QH' -or $_.PathName -match '\\360safe\\' } |
        Select-Object Name, State, StartMode)
    $logFiles = @(foreach ($root in $guardRoots) {
        Get-ChildItem -LiteralPath (Join-Path $root 'ipc') -Filter 'galaxy*.dat' -File -ErrorAction SilentlyContinue |
            ForEach-Object { @{ name = $_.Name; size = $_.Length; modifiedUtc = $_.LastWriteTimeUtc } }
    })
    return @{
        activeDefenseRunning = [bool](@($processes | Where-Object ProcessName -eq 'ZhuDongFangYu').Count -or
            @($services | Where-Object { $_.Name -match 'ZhuDongFangYu' -and $_.State -eq 'Running' }).Count)
        processes = $processes
        services = $services
        drivers = $drivers
        logFiles = $logFiles
    }
}

function Assert-GuardState([string]$Phase) {
    $guardRoots = @(Get-GuardRoots)
    $state = Get-GuardState
    $state.installRoots = $guardRoots
    $report.stages[$Phase] = $state
    if ($WithoutGuard) {
        if ($guardRoots.Count -or $state.processes.Count -or $state.services.Count -or $state.drivers.Count) {
            throw "360 components were found at $Phase"
        }
    } elseif (!$state.activeDefenseRunning) {
        throw "360 active defense process or service is absent at $Phase"
    }
}

function Get-InstalledVersion {
    $reader = [IO.BinaryReader]::new([IO.File]::OpenRead((Join-Path $install 'resources\app.asar')))
    try {
        $reader.BaseStream.Position = 4
        $headerSize = $reader.ReadUInt32()
        $reader.BaseStream.Position = 12
        $jsonSize = $reader.ReadUInt32()
        $header = [Text.Encoding]::UTF8.GetString($reader.ReadBytes([int]$jsonSize)) | ConvertFrom-Json
        $package = $header.files.'package.json'
        $reader.BaseStream.Position = 8 + $headerSize + [long]$package.offset
        return ([Text.Encoding]::UTF8.GetString($reader.ReadBytes([int]$package.size)) | ConvertFrom-Json).version
    } finally {
        $reader.Dispose()
    }
}

function Get-GeaProcess {
    return Get-Process -Name 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }
}

function Start-GeaShortcut([string]$Phase, [string]$Shortcut) {
    Write-Host "Starting $Phase via the existing shortcut"
    Start-Process -FilePath $Shortcut
    $deadline = (Get-Date).AddSeconds(165)
    do {
        $processes = @(Get-GeaProcess)
        $window = $processes | Where-Object { $_.MainWindowTitle -match '^(Synear GEA|GEA Desktop|DeepSeek Harness)' } |
            Select-Object -First 1
        if ($window) {
            Start-Sleep -Seconds 5
            $window.Refresh()
            if (!$window.HasExited -and $window.MainWindowHandle -ne 0) {
                $report.stages[$Phase] = @{ status = 'window-opened'; title = $window.MainWindowTitle; pid = $window.Id }
                Write-Host "Window open at $Phase"
                return $window
            }
        }
        $otherWindows = @($processes | Where-Object MainWindowHandle -ne 0 | Select-Object Id, MainWindowTitle)
        if (@($otherWindows | Where-Object MainWindowTitle -match '启动恢复|recovery|Error').Count) { break }
        Start-Sleep -Seconds 2
    } while ((Get-Date) -lt $deadline)
    $report.stages[$Phase] = @{ status = 'window-not-opened'; otherWindows = $otherWindows }
    Write-Host "Window unavailable at $Phase"
    return $null
}

function Close-Gea([string]$Phase, $Window) {
    $requestedClose = $false
    if ($Window -and !$Window.HasExited) { $requestedClose = $Window.CloseMainWindow() }
    $deadline = (Get-Date).AddSeconds(15)
    while (@(Get-GeaProcess).Count -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 1 }
    $left = @(Get-GeaProcess)
    $remaining = $left
    if ($left.Count) {
        $deadline = (Get-Date).AddSeconds(30)
        $quietChecks = 0
        do {
            if ($remaining.Count) {
                $quietChecks = 0
                foreach ($process in $remaining) {
                    & taskkill.exe /PID $process.Id /T /F 2>$null | Out-Null
                }
            } else {
                $quietChecks++
            }
            Start-Sleep -Seconds 1
            $remaining = @(Get-GeaProcess)
        } while (($remaining.Count -or $quietChecks -lt 3) -and (Get-Date) -lt $deadline)
    }
    $report.stages[$Phase] = @{
        closeRequested = $requestedClose
        forced = [bool]$left.Count
        exited = ($remaining.Count -eq 0)
        remainingPids = @($remaining | ForEach-Object Id)
    }
    if ($remaining.Count) { throw 'GEA processes did not exit' }
}

function Get-OriginalShortcut {
    foreach ($folder in 'DesktopDirectory', 'CommonDesktopDirectory', 'Programs', 'CommonPrograms') {
        $dir = [Environment]::GetFolderPath($folder)
        if (!$dir -or !(Test-Path -LiteralPath $dir)) { continue }
        foreach ($file in (Get-ChildItem -LiteralPath $dir -Filter '*.lnk' -File -Recurse -ErrorAction SilentlyContinue)) {
            if ($shell.CreateShortcut($file.FullName).TargetPath -eq $exe) { return $file.FullName }
        }
    }
    throw 'The old installer created no shortcut for the GEA executable under test'
}

function Save-WindowImage($Window, [string]$Name) {
    Add-Type -AssemblyName System.Drawing
    $rect = $Window.Current.BoundingRectangle
    if ($rect.IsEmpty -or $rect.Width -lt 1 -or $rect.Height -lt 1 -or $rect.Width -gt 3000 -or $rect.Height -gt 2200) { return }
    $bmp = [Drawing.Bitmap]::new([int]$rect.Width, [int]$rect.Height)
    $graphics = [Drawing.Graphics]::FromImage($bmp)
    try {
        $graphics.CopyFromScreen([int]$rect.X, [int]$rect.Y, 0, 0, $bmp.Size)
        $bmp.Save((Join-Path $evidence $Name), [Drawing.Imaging.ImageFormat]::Png)
    } finally {
        $graphics.Dispose()
        $bmp.Dispose()
    }
}

function Invoke-GuardControl($Window, [string]$Name) {
    $nodes = $Window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($node in $nodes) {
        if ($node.Current.Name -ne $Name) { continue }
        $pattern = $null
        if ($node.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
            $pattern.Invoke()
            return $true
        }
        if ($node.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
            $pattern.Select()
            return $true
        }
    }
    return $false
}

function Save-GuardLogEvidence {
    $report.stages.guardLog = @{ status = 'unavailable' }
    $logCenter = $guardRoots | ForEach-Object {
        Get-ChildItem -LiteralPath $_ -Filter '360LogCenter.exe' -File -Recurse -ErrorAction SilentlyContinue
    } | Select-Object -First 1
    if (!$logCenter) { $report.stages.guardLog.reason = 'log-center-executable-missing'; return }
    if ((Get-AuthenticodeSignature -LiteralPath $logCenter.FullName).Status -ne 'Valid') { $report.stages.guardLog.reason = 'log-center-signature-unverified'; return }
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    try {
        Start-Process -FilePath $logCenter.FullName -WorkingDirectory $logCenter.DirectoryName
    } catch {
        $report.stages.guardLog.directLaunchError = $_.Exception.Message
        Save-Json $report.stages.guardLog '360-log-center.json'
        $desktopShell = New-Object -ComObject Shell.Application
        $desktopShell.ShellExecute($logCenter.FullName, '', $logCenter.DirectoryName, 'open', 1)
    }
    $deadline = (Get-Date).AddSeconds(15)
    do {
        $proc = Get-Process -Name '360LogCenter' -ErrorAction SilentlyContinue |
            Where-Object MainWindowHandle -ne 0 | Select-Object -First 1
        if ($proc) { break }
        Start-Sleep -Seconds 1
    } while ((Get-Date) -lt $deadline)
    if (!$proc) { $report.stages.guardLog.reason = 'log-center-window-unavailable'; return }
    $null = $shell.AppActivate($proc.Id)
    $window = [System.Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)
    $didSelect = Invoke-GuardControl $window '拦截记录'
    Start-Sleep -Seconds 1
    $report.stages.guardLog.status = 'window-opened'
    $report.stages.guardLog.interceptTabSelected = $didSelect
    try { Save-WindowImage $window '360-log-center.png' } catch { $report.stages.guardLog.imageError = $_.Exception.Message }
    if (!$didSelect) { return }
    Set-Clipboard -Value 'GEA_360_PROBE_EMPTY'
    if (!(Invoke-GuardControl $window '复制全部日志')) { return }
    Start-Sleep -Seconds 1
    $clip = Get-Clipboard -Raw
    if (!$clip -or $clip -eq 'GEA_360_PROBE_EMPTY') { return }
    $matching = @([regex]::Split($clip, '(?m)(?=^\s*\d{4}-\d{2}-\d{2}\s+\d\d:\d\d:\d\d)') |
        Where-Object { $_ -match 'GEA Desktop\.exe|Synear GEA' } |
        ForEach-Object {
            [regex]::Matches($_, '(?im)^\s*(?:\d{4}-\d{2}-\d{2}\s+\d\d:\d\d:\d\d[^\r\n]*|(?:进程|动作|路径|防护信息)[：:][^\r\n]*)') |
                ForEach-Object { $_.Value -replace '(?i)(token|password|secret|cookie)=\S+', '$1=<redacted>' }
        })
    $report.stages.guardLog.status = 'exported'
    $report.stages.guardLog.matchingLines = $matching.Count
    if ($matching.Count) { Set-Content -LiteralPath (Join-Path $evidence '360-gea-intercepts.txt') -Value $matching -Encoding utf8 }
}

if ($GuardLogOnly) {
    $guardRoots = @(Get-GuardRoots)
    $report.stages.guardLog = @{ status = 'started' }
    Save-Json $report.stages.guardLog '360-log-center.json'
    try { Save-GuardLogEvidence } catch { $report.stages.guardLog.error = $_.Exception.Message }
    Save-Json $report.stages.guardLog '360-log-center.json'
    exit 0
}

$env:GEA_DIAG_DIR = Join-Path $env:RUNNER_TEMP 'gea-360-installer-stages'
try {
    if ($ExpectedImageVersion -and $env:ImageVersion -ne $ExpectedImageVersion) {
        throw "Runner image $env:ImageVersion differs from the expected $ExpectedImageVersion"
    }
    if ($WithoutGuard) {
        if ($install -ne 'D:\GEA') { throw 'The comparison requires D:\GEA' }
        Assert-GuardState 'initial-security-state'
    }
    if (Test-Path -LiteralPath $install) { throw 'The test installation directory already exists' }
    if (!$WithoutGuard) {
        $stage = 'download-360'
        Write-Host 'Downloading official 360 Security Guard'
        $guard = Download-Installer 'https://dl.360scdn.com/pclianmeng/s/1__3113081__3f7372633d6c6d266c733d6e31623639323931656136__68616f2e3336302e636f6d__0cda.exe' '360-security-guard.exe' 'db9420ab547a8e8eaad1c11524325ab2e5d12b442c74b3e99f69a46a59c61373'
        if ($report.stages['360-security-guard.exe'].signer -notmatch '^CN="Beijing Qihu Technology Co\., Ltd\."') { throw 'Unexpected 360 installer publisher' }
    }
    $stage = 'download-gea'
    Write-Host 'Downloading and verifying the formally released GEA installers'
    $baselineVersion = '0.2.0-rc.2.20261130.2'
    $old = Download-Installer "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/raw/4e362d85b47641f3390490a2adec20895f132173/desktop/Synear-GEA-$baselineVersion-win-x64-signed.exe" 'gea-old.exe' '5ecb8750f4d49517829439080edc20181407f7ea34759797dc13b1ac38ed1819'
    $new = Download-Installer 'https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/raw/255eaa9294db7c6375c56660f95cc900cf94c2f9/desktop/Synear-GEA-0.2.0-rc.2.20261207.3-win-x64-signed.exe' 'gea-current.exe' 'a3a341f383184ffd53ba09f3187534ac1f234626f9a4f6ab2d59587e9901876b'
    Save-Json $report 'result.json'
    if (!$WithoutGuard) {
        $stage = 'install-360'
        Write-Host 'Installing 360 with its default protection'
        $report.stages.guardInstallation = @{ exitCode = Start-Installer $guard '/S' 300000 @(0, 1) }
        $deadline = (Get-Date).AddSeconds(75)
        do {
            $guardRoots = @(Get-GuardRoots)
            $state = Get-GuardState
            if ($state.activeDefenseRunning) { break }
            Start-Sleep -Seconds 3
        } while ((Get-Date) -lt $deadline)
        Assert-GuardState 'after-360-install'
        $guardMain = $guardRoots | ForEach-Object { Get-Item -LiteralPath (Join-Path $_ '360Safe.exe') -ErrorAction SilentlyContinue } | Select-Object -First 1
        if (!$guardMain -or (Get-AuthenticodeSignature -LiteralPath $guardMain.FullName).Status -ne 'Valid') {
            throw 'Installed 360 Security Guard executable could not be verified'
        }
        $report.stages.guardInstallation.installedVersion = $guardMain.VersionInfo.FileVersion
        $report.stages.guardInstallation.installedSignature = 'Valid'
        Write-Host '360 active defense process or service is running'
        Save-Json $report 'result.json'
    }
    $stage = 'install-old'
    Write-Host "Installing the signed $baselineVersion baseline"
    $null = Start-Installer $old ("/S /D=$install") 240000
    $installedBaseline = Get-InstalledVersion
    $report.stages.baselineVersion = $installedBaseline
    if ($installedBaseline -ne $baselineVersion) { throw 'Unexpected baseline version' }
    $shortcut = Get-OriginalShortcut
    $oldLink = $shell.CreateShortcut($shortcut)
    $report.originalShortcut = @{ name = Split-Path -Leaf $shortcut; path = $shortcut; target = $oldLink.TargetPath; sha256 = (Get-FileHash -LiteralPath $shortcut).Hash }
    $stage = 'launch-old'
    $oldWindow = Start-GeaShortcut 'launch-old' $shortcut
    $stage = 'close-old'
    Close-Gea 'close-old' $oldWindow
    $stage = 'overwrite'
    Assert-GuardState 'before-overwrite'
    Write-Host 'Applying the signed 20261207.3 installer over the baseline'
    $null = Start-Installer $new ("/S /D=$install") 240000
    if ((Get-InstalledVersion) -ne '0.2.0-rc.2.20261207.3') { throw 'Unexpected client version after overwrite' }
    $installed = Get-AuthenticodeSignature -LiteralPath $exe
    $exeHash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash
    $report.stages.overwrite = @{ version = '0.2.0-rc.2.20261207.3'; signature = [string]$installed.Status; sha256 = $exeHash }
    if ($installed.Status -ne 'Valid' -or $exeHash -ne '3cc56e402c87a5b5168bc105bcf2364fc293200ff3559a70cd4668509d7c0540') { throw 'Installed EXE does not match the signed release' }
    if (!(Test-Path -LiteralPath $shortcut) -or $shell.CreateShortcut($shortcut).TargetPath -ne $exe) { throw 'The original shortcut path or target changed' }
    $report.stages.shortcutAfterOverwrite = @{ target = $exe; sha256 = (Get-FileHash -LiteralPath $shortcut).Hash }
    $stage = 'launch-new'
    $firstWindow = Start-GeaShortcut 'launch-new' $shortcut
    $stage = 'close-new'
    Close-Gea 'close-new' $firstWindow
    $stage = 'reopen-original-shortcut'
    Assert-GuardState 'before-reopen'
    $reopened = Start-GeaShortcut 'reopen-original-shortcut' $shortcut
    Assert-GuardState 'after-reopen'
    if (!$oldWindow -or !$firstWindow -or !$reopened) { throw 'At least one launch did not reach its expected window' }
    $report.status = 'window-reopened'
} catch {
    $report.failure = @{ stage = $stage; message = $_.Exception.Message }
    throw
} finally {
    Save-Json $report 'result.json'
    try { Save-InstallerStages } catch { Write-Warning 'Unable to collect GEA installer stage markers' }
    if (!$WithoutGuard) {
        try { Save-GuardFileEvidence } catch { Write-Warning 'Unable to collect 360 log file metadata' }
    }
    try {
        $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Id = 1000, 1001; StartTime = $started } -ErrorAction SilentlyContinue |
            Where-Object Message -match 'GEA Desktop\.exe' | Select-Object TimeCreated, Id, ProviderName)
        Save-Json $events 'windows-gea-crashes.json'
    } finally {
        Save-Json $report 'result.json'
        Write-Host "GEA 360 probe status: $($report.status)"
        if ($report.failure) { Write-Host "Terminal stage: $($report.failure.stage)" }
    }
}

exit 0
