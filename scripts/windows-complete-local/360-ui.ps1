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
    if (!('Gea360UiNative' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Gea360UiNative {
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr handle);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr handle, out uint processId);
    public static bool IsForegroundProcess(int expectedId) {
        uint processId;
        GetWindowThreadProcessId(GetForegroundWindow(), out processId);
        return processId == expectedId;
    }
}
'@
    }
}

function Get-Gea360UiProcesses {
    @(Get-Process -Name 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object {
        try { $_.Path -eq $exe -and $_.SessionId -eq (Get-Process -Id $PID).SessionId } catch { $false }
    })
}

function Get-Gea360UiNodes($ExpectedWindow) {
    $processes = @(Get-Gea360UiProcesses)
    $windows = [System.Windows.Automation.AutomationElement]::RootElement.FindAll(
        [System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($window in $windows) {
        try {
            if ($window.Current.ProcessId -notin $processes.Id -or $window.Current.IsOffscreen) { continue }
            if ($ExpectedWindow -and ($window.Current.ProcessId -ne $ExpectedWindow.Id -or
                [long]$window.Current.NativeWindowHandle -ne [long]$ExpectedWindow.MainWindowHandle)) { continue }
            $window
            foreach ($node in $window.FindAll([System.Windows.Automation.TreeScope]::Descendants,
                [System.Windows.Automation.Condition]::TrueCondition)) {
                if (!$node.Current.IsOffscreen) { $node }
            }
        } catch [System.Windows.Automation.ElementNotAvailableException] {}
    }
}

function Find-Gea360UiControl([string]$Name, $Nodes = $null) {
    if ($null -eq $Nodes) { $Nodes = @(Get-Gea360UiNodes) }
    $Nodes | Where-Object {
        $_.Current.Name -match $Name -and $_.Current.IsEnabled -and !$_.Current.IsOffscreen -and
        $_.Current.ControlType.ProgrammaticName -in 'ControlType.Button','ControlType.MenuItem'
    } | Select-Object -First 1
}

function Invoke-Gea360UiControl($Node, [switch]$RightClick, [switch]$Click, [switch]$UiOnly, [switch]$Expand) {
    if (!$Node) { return $false }
    if (!$RightClick -and !$Click) {
        $pattern = $null
        if ($Expand -and $Node.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
            $pattern.Expand()
            return $true
        }
        if ($Node.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
            $pattern.Invoke()
            return $true
        }
    }
    if ($UiOnly) { return $false }
    $rect = $Node.Current.BoundingRectangle
    if ($rect.IsEmpty -or $rect.Width -lt 1 -or $rect.Height -lt 1) { return $false }
    $point = [System.Windows.Point]::new($rect.Left + $rect.Width / 2, $rect.Top + $rect.Height / 2)
    $hit = [System.Windows.Automation.AutomationElement]::FromPoint($point)
    while ($hit -and ![System.Windows.Automation.Automation]::Compare($Node, $hit)) {
        if ($hit.Current.ProcessId -ne $Node.Current.ProcessId) { return $false }
        $hit = [System.Windows.Automation.TreeWalker]::RawViewWalker.GetParent($hit)
    }
    if (!$hit -or ![Gea360UiNative]::SetCursorPos([int]$point.X, [int]$point.Y)) { return $false }
    $down = if ($RightClick) { 0x0008 } else { 0x0002 }
    $up = if ($RightClick) { 0x0010 } else { 0x0004 }
    [Gea360UiNative]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
    [Gea360UiNative]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
    return $true
}

$geaBackgroundNotice = '正在运行的任务不会中断，可在系统托盘中重新打开窗口|Running tasks will continue\. You can reopen the window from the system tray\.'

function Get-Gea360UiState([string[]]$Names, [hashtable]$Controls, [bool]$Running, [int]$NodeCount) {
    if ($Names -match '启动恢复|GEA_BOOTSTRAP_FAILED|Startup recovery') { return 'recovery' }
    if ($Names -match $geaBackgroundNotice) { return 'background-notice' }
    if ($Controls.sidebar -or $Controls.newSession) { return 'workspace' }
    if ($Names -match '无法使用|无法启动|工作台已停止|not available|failed to start') { return 'failed' }
    if ($Names -match '欢迎使用|Welcome to|添加 API Key|稍后配置|Sign in|Add API Key') { return 'welcome' }
    if ($NodeCount) { return 'unknown-window' }
    if ($Running) { return 'background' }
    return 'absent'
}

function Get-Gea360UiRecoveryMarkers([string[]]$Names) {
    $text = $Names -join "`n"
    foreach ($marker in @('GEA_BOOTSTRAP_FAILED', 'GEA_BOOTSTRAP_TIMEOUT', 'GEA_BOOTSTRAP_RECEIPT_INVALID',
        'GEA_COMPANY_INSTALL_FAILED', 'GEA_TRIAL_STARTUP_TIMEOUT', 'EACCES', 'EPERM', 'ENOENT',
        'GEA_INSTALLATION_INCOMPLETE', 'GEA_COMPANY_INSTALL_INCOMPLETE', 'GEA_INSTALLATION_GRAPH_MISMATCH',
        'GEA_SEED_STORE_UNSAFE_PATH', 'GEA_COMPANY_STORE_INVALID', 'GEA_INSTALLATION_LINK_UNOWNED',
        'GEA_INSTALLATION_PATH_INVALID', 'GEA_INSTALLATION_RECOVERY_UNAVAILABLE', 'GEA_INSTALLATION_BASE_CHANGED',
        'ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'EBUSY', 'ENOTDIR', 'ELOOP', 'EEXIST', 'ENAMETOOLONG',
        'ERR_DLOPEN_FAILED', 'ACCESS DENIED', 'ERR_PNPM_NO_OFFLINE_TARBALL', 'ERR_PNPM_NO_OFFLINE_META',
        'ERR_PNPM_UNEXPECTED_STORE', 'ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION', 'ERR_PNPM_LOCKFILE_VERIFICATION_FAILED')) {
        if ($text -match ('(?i)(?<![A-Z0-9_])' + [regex]::Escape($marker) + '(?![A-Z0-9_])')) { $marker }
    }
    if ($text -match '(?i)\bERR_PNPM_[A-Z0-9_]+\b') { 'ERR_PNPM_ERROR' }
    if ($text -match '\b(EPERM|EACCES|EBUSY|ENOENT)\b') {
        foreach ($operation in 'open','copyfile','mkdir','rename','link','symlink','unlink','rmdir','rm','lstat','stat','scandir','read','write','chmod','spawn','spawnSync','access','realpath','utime','readlink') {
            if ($text -match ("(?i)(?:syscall['""]?\s*:\s*['""]|,\s*|\bError:\s*|\bEPERM:\s*)" + $operation + '\b')) { $operation }
        }
        foreach ($component in 'seed-stores','content-files','seed-recovery','prepareCompanySeedStore','recoverCompanySeedStore','desktop-company-cache','company-seed','profiles','node_modules','app.asar','d3dcompiler_47.dll','company-bootstrap.mjs','plugin-updates','pnpm','receipt.json','installation.json','GEA Desktop.exe') {
            if ($text -match ('(?i)(?<![\w.-])' + [regex]::Escape($component) + '(?![\w.-])')) { $component }
        }
        foreach ($frame in 'company-bootstrap.mjs:435','company-bootstrap.mjs:501','company-installation.mjs:433') {
            if ($text -match ([regex]::Escape($frame) + '\b')) { $frame }
        }
        foreach ($extension in '.dll','.node','.exe','.json','.asar','.tgz','.js','.mjs','.yaml','.yml','.bin','.pak') {
            if ($text -match ([regex]::Escape($extension) + '\b')) { $extension }
        }
    }
}

function Get-Gea360UiSnapshot {
    $processes = @(Get-Gea360UiProcesses)
    $nodes = @(Get-Gea360UiNodes)
    $names = @($nodes | ForEach-Object { $_.Current.Name })
    $controls = @{
        newSession = [bool](Find-Gea360UiControl '^(新建会话|New session)$' $nodes)
        sidebar = [bool](Find-Gea360UiControl '^(展开业务菜单|收起侧边栏|Expand business menu|Collapse sidebar)$' $nodes)
    }
    $state = Get-Gea360UiState -Names $names -Controls $controls -Running ([bool]$processes.Count) -NodeCount $nodes.Count
    $window = $nodes | Where-Object {
        $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Window
    } | Select-Object -First 1
    $owner = if ($window) { $window.Current.ProcessId } else { ($processes | Select-Object -First 1).Id }
    return @{
        state = $state; running = [bool]$processes.Count; pid = $owner
        errorMarkers = @(if ($state -eq 'recovery') { Get-Gea360UiRecoveryMarkers $names })
        controls = @{
            newSession = [bool](Find-Gea360UiControl '^(新建会话|New session)$' $nodes)
            sidebar = [bool](Find-Gea360UiControl '^(展开业务菜单|收起侧边栏|Expand business menu|Collapse sidebar)$' $nodes)
            application = [bool](Find-Gea360UiControl '^(应用|Application)$' $nodes)
            login = [bool](Find-Gea360UiControl '^(登录|Sign in)$' $nodes)
            apiKey = [bool](Find-Gea360UiControl '^(添加 API Key|Add API Key)$' $nodes)
            later = [bool](Find-Gea360UiControl '^(稍后配置|Set up later)$' $nodes)
            confirm = [bool](Find-Gea360UiControl '^(确认|Confirm)$' $nodes)
            quit = [bool](Find-Gea360UiControl '^(退出|Exit|Quit)(\s+(Synear GEA|GEA Desktop|DeepSeek Harness))?$' $nodes)
        }
    }
}

function Find-Gea360UiTray {
    $explorers = @(Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object {
        $_.SessionId -eq (Get-Process -Id $PID).SessionId
    })
    foreach ($explorer in $explorers) {
        $condition = [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$explorer.Id)
        for ($attempt = 0; $attempt -lt 4; $attempt++) {
            if ($attempt) { Start-Sleep -Milliseconds 300 }
            $nodes = [System.Windows.Automation.AutomationElement]::RootElement.FindAll(
                [System.Windows.Automation.TreeScope]::Descendants, $condition)
            $regions = @($nodes | Where-Object {
                !$_.Current.IsOffscreen -and ($_.Current.ClassName -match '^(TrayNotifyWnd|NotifyIconOverflowWindow|TopLevelWindowForOverflowXamlIsland)$' -or
                    $_.Current.Name -match '^(通知区域|系统托盘|用户提示通知区域|用户提升的通知区域|Notification area|System tray|System Promoted Notification Area|User Promoted Notification Area)$')
            })
            $trayNodes = @($regions | ForEach-Object {
                $_
                $_.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
            })
            $icon = Find-Gea360UiControl '^(Synear GEA|GEA Desktop|DeepSeek Harness)(\s|$)' $trayNodes
            if ($icon) { return $icon }
            if ($attempt) { continue }
            $overflow = Find-Gea360UiControl '^(显示隐藏的图标|显示隐藏图标|Show hidden icons)$' $nodes
            if (!(Invoke-Gea360UiControl $overflow)) { break }
        }
    }
    return $null
}

function Set-Gea360UiForeground($Window) {
    if ([Gea360UiNative]::IsForegroundProcess($Window.Id)) { return $true }
    $null = [Gea360UiNative]::SetForegroundWindow($Window.MainWindowHandle)
    for ($poll = 0; $poll -lt 6; $poll++) {
        Start-Sleep -Milliseconds 150
        if ([Gea360UiNative]::IsForegroundProcess($Window.Id)) { return $true }
    }
    return $false
}

function Invoke-Gea360QuitItem([int]$OwnerId, $Result) {
    $label = if ($Result.method -eq 'tray-menu') { '^(退出|Exit|Quit)\s+(Synear GEA|GEA Desktop|DeepSeek Harness)$' } else { '^(退出|Exit|Quit)$' }
    for ($poll = 0; $poll -lt 8; $poll++) {
        Start-Sleep -Milliseconds 250
        $items = @(Get-Gea360UiNodes | Where-Object {
            $_.Current.ProcessId -eq $OwnerId -and $_.Current.ControlType.ProgrammaticName -eq 'ControlType.MenuItem'
        })
        $quit = Find-Gea360UiControl $label $items
        if ($quit) { break }
    }
    if (!$quit) { return $Result }
    $Result.reason = 'exit-item-not-invokable'
    $uiOnly = $Result.foreground -eq $false
    if (!(Invoke-Gea360UiControl $quit -UiOnly:$uiOnly)) { return $Result }
    $Result.reason = $null
    $Result.requested = $true
    for ($poll = 0; $poll -lt 20; $poll++) {
        Start-Sleep -Milliseconds 250
        if ($OwnerId -notin @(Get-Gea360UiProcesses).Id) { break }
        $nodes = @(Get-Gea360UiNodes | Where-Object { $_.Current.ProcessId -eq $OwnerId })
        if (!($nodes | Where-Object { $_.Current.Name -match '正在运行的任务将会中断|应用关闭期间|Running tasks will be interrupted|Scheduled tasks will not run' })) { continue }
        $buttons = @($nodes | Where-Object { $_.Current.ControlType.ProgrammaticName -eq 'ControlType.Button' })
        $confirm = Find-Gea360UiControl '^(退出|Exit|Quit)$' $buttons
        $Result.reason = 'quit-confirmation-failed'
        $Result.requested = $false
        if (!$confirm) { continue }
        if (Invoke-Gea360UiControl $confirm -UiOnly:$uiOnly) {
            $Result.requested = $true
            $Result.reason = $null
        }
        break
    }
    return $Result
}

function Invoke-Gea360UiAction([string]$Action, $Value) {
    Initialize-Gea360Ui
    switch ($Action) {
        snapshot { return Get-Gea360UiSnapshot }
        wait { Start-Sleep -Seconds 1 }
        shortcut { Start-Process -FilePath $Value | Out-Null }
        menu {
            $toggle = Find-Gea360UiControl '^(展开业务菜单|收起侧边栏|Expand business menu|Collapse sidebar)$'
            if ($toggle) {
                $originalLabel = $toggle.Current.Name
                if (!(Invoke-Gea360UiControl $toggle)) { return $false }
                Start-Sleep -Milliseconds 500
                $changed = Find-Gea360UiControl '^(展开业务菜单|收起侧边栏|Expand business menu|Collapse sidebar)$'
                if ($changed -and $changed.Current.Name -ne $originalLabel) {
                    if (!(Invoke-Gea360UiControl $changed)) { return $false }
                    Start-Sleep -Milliseconds 500
                    $restored = Find-Gea360UiControl ('^' + [regex]::Escape($originalLabel) + '$')
                    return @{ passed = [bool]$restored; method = 'sidebar-toggle-restored' }
                }
                return $false
            }
            $window = @(Get-Gea360UiNodes) | Where-Object {
                $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Window
            } | Select-Object -First 1
            if (!$window -or ![Gea360UiNative]::SetForegroundWindow([IntPtr]$window.Current.NativeWindowHandle)) { return $false }
            if (!(Invoke-Gea360UiControl (Find-Gea360UiControl '^(应用|Application)$'))) { return $false }
            Start-Sleep -Milliseconds 500
            $opened = [bool](Find-Gea360UiControl '^(关于|About|退出|Exit|Quit)(\s+(Synear GEA|GEA Desktop|DeepSeek Harness))?$')
            if ($opened -and [Gea360UiNative]::IsForegroundProcess($window.Current.ProcessId)) {
                (New-Object -ComObject WScript.Shell).SendKeys('{ESC}')
            }
            return @{ passed = $opened; method = 'application-menu' }
        }
        close {
            $window = @(Get-Gea360UiNodes) | Where-Object {
                $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Window
            } | Select-Object -First 1
            if (!$window) { return $false }
            $pattern = $null
            if (!$window.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern, [ref]$pattern)) { return $false }
            $pattern.Close()
            return $true
        }
        'confirm-background' {
            $nodes = @(Get-Gea360UiNodes | Where-Object { $_.Current.ProcessId -eq $Value })
            if (!($nodes | Where-Object { $_.Current.Name -match $geaBackgroundNotice })) { return $false }
            return Invoke-Gea360UiControl (Find-Gea360UiControl '^(确认|Confirm)$' $nodes)
        }
        tray-exit {
            $failure = @{requested=$false;method='tray-menu';reason='tray-icon-unavailable'}
            $icon = Find-Gea360UiTray
            if (!(Invoke-Gea360UiControl $icon -RightClick)) { return $failure }
            $failure.reason = 'tray-quit-unavailable'
            return Invoke-Gea360QuitItem $Value.pid $failure
        }
        application-exit {
            $failed = @{ requested = $false; method = 'application-menu-control'; reason = 'window-missing' }
            $ownerId = $Value.pid
            $window = Get-Gea360UiProcesses | Where-Object { $_.Id -eq $ownerId -and $_.MainWindowHandle -ne 0 }
            if (!$window) { return $failed }
            $failed.foreground = Set-Gea360UiForeground $window
            $uiOnly = !$failed.foreground
            $scope = if ($uiOnly) { $window }
            $nodes = @(Get-Gea360UiNodes $scope | Where-Object { $_.Current.ProcessId -eq $ownerId })
            $application = Find-Gea360UiControl '^(应用|Application)$' $nodes
            if (!$application) { $failed.reason = 'application-control-missing'; return $failed }
            $click = !$uiOnly -and $Value.attempt -eq 2
            if ($click) { $failed.method = 'application-menu-click' }
            if ($uiOnly) { $failed.method = 'application-menu-uia' }
            if (!(Invoke-Gea360UiControl $application -UiOnly:$uiOnly -Expand:($Value.attempt -ne 2) -Click:$click)) {
                $failed.reason = 'application-control-not-invokable'
                return $failed
            }
            $failed.reason = 'exit-control-missing-menu-not-open'
            return Invoke-Gea360QuitItem $ownerId $failed
        }
        default { throw 'Unsupported GEA UI action' }
    }
}

function Request-Gea360NormalExit([scriptblock]$Driver, [int]$OwnerId) {
    $outcome = @{pid=$OwnerId;requested=$false;attempts=0;method='application-menu-control';trials=@();reason='window-owner-changed'}
    try {
        for ($attempt = 1; $attempt -le 4; $attempt++) {
            if ($attempt -gt 1) { & $Driver wait | Out-Null }
            $active = & $Driver snapshot
            if (!$OwnerId -or $active.pid -ne $OwnerId -or $active.state -ne 'workspace') {
                $outcome.reason = if (!$OwnerId -or $active.pid -ne $OwnerId) { 'window-owner-changed' } else { 'workspace-not-ready' }
                break
            }
            $action = if ($attempt -eq 4) { 'tray-exit' } else { 'application-exit' }
            $timer = [Diagnostics.Stopwatch]::StartNew()
            $outcome.attempts = $attempt
            $exit = & $Driver $action @{pid=$OwnerId;attempt=$attempt}
            $outcome.trials += @{
                method=$exit.method; reason=$exit.reason; requested=$exit.requested; foreground=$exit.foreground
                elapsedMs=$timer.ElapsedMilliseconds; application=[bool]$active.controls.application
            }
            if ($exit.requested -or $attempt -lt 4 -or $exit.reason -eq 'quit-confirmation-failed') {
                $outcome.requested = [bool]$exit.requested
                $outcome.method = $exit.method
                $outcome.reason = $exit.reason
            }
            if ($exit.requested -or $exit.reason -notin 'exit-control-missing-menu-not-open','application-control-missing','application-control-not-invokable') { break }
        }
    } catch {
        $outcome.reason = 'exit-ui-error'
        $outcome.errorLine = $_.InvocationInfo.ScriptLineNumber
    }
    return $outcome
}

function Wait-Gea360Ui([scriptblock]$Driver, [string[]]$States, [int]$Attempts) {
    $previousOwner = $null
    for ($i = 0; $i -lt $Attempts; $i++) {
        $snapshot = & $Driver snapshot
        if ($snapshot.state -in $States) {
            if ($snapshot.state -ne 'workspace' -or ($snapshot.pid -and $snapshot.pid -eq $previousOwner)) { return $snapshot }
        }
        $previousOwner = if ($snapshot.state -eq 'workspace') { $snapshot.pid }
        & $Driver wait | Out-Null
    }
    if ($snapshot.state -eq 'workspace') { $snapshot.state = 'unstable-window' }
    return $snapshot
}

function Invoke-GeaDesktop {
    param(
        [Parameter(Mandatory)][ValidateSet('old', 'new', 'reopen')][string]$Phase,
        [Parameter(Mandatory)][string]$Shortcut,
        [scriptblock]$Driver = ${function:Invoke-Gea360UiAction},
        [switch]$ExitAfterReopen,
        [int]$UpdatedPid
    )
    $result = [ordered]@{
        status = 'incomplete'; startedUtc = [DateTime]::UtcNow.ToString('o'); exited = $false
        launch = [ordered]@{ status = 'not-executed'; source = 'existing-instance' }
        menu = @{ status = 'not-executed' }
        backgroundRecall = @{ status = 'not-executed' }
        trayExit = @{ status = 'not-executed' }
        normalExit = @{ status = 'not-executed' }
        draft = @{ status = 'not-verified'; reason = 'no-reliable-public-draft-verification' }
    }
    $report.stages[$Phase] = $result
    Save-GeaReport
    try {
        $initial = & $Driver snapshot
        if ($Phase -eq 'reopen' -and $initial.running) {
            $result.status = 'blocked-existing-instance'
            return
        }
        if ($UpdatedPid) {
            $result.launch.source = 'installer'
        } elseif (!$initial.running -or $initial.state -eq 'background') {
            & $Driver shortcut $Shortcut | Out-Null
            $result.launch.source = 'original-shortcut'
        }
        $snapshot = Wait-Gea360Ui $Driver @('workspace', 'recovery', 'failed') 165
        $result.launch = @{ status = $snapshot.state; source = $result.launch.source; pid = $snapshot.pid }
        $result.observation = $snapshot
        if ($snapshot.state -ne 'workspace') {
            $result.status = switch ($snapshot.state) {
                welcome { 'welcome-only' }
                recovery { 'recovery' }
                failed { 'failed' }
                default { 'blocked' }
            }
            return
        }
        if ($Qualification -and $Phase -ne 'old' -and !$upgrade -and $IsWindows -and $exe -and (Get-Command Get-GeaLoadedCompiler -ErrorAction SilentlyContinue)) {
            $result.compilerModules = Get-GeaLoadedCompiler $exe
            if ($result.compilerModules.local -or $result.compilerModules.unexpected) { throw 'unexpected-compiler-module' }
        }
        if ($UpdatedPid -and $snapshot.pid -ne $UpdatedPid) {
            $result.status = 'unexpected-successor'
            return
        }
        $interaction = & $Driver menu
        $interactive = if ($interaction -is [System.Collections.IDictionary]) { $interaction.passed } else { [bool]$interaction }
        $result.menu.status = if ($interactive) { 'passed' } else { 'not-verified' }
        if ($interaction -is [System.Collections.IDictionary]) { $result.menu.method = $interaction.method }
        Save-GeaReport
        if ($Phase -eq 'new') {
            $closed = [bool](& $Driver close)
            $background = Wait-Gea360Ui $Driver @('background-notice', 'background', 'absent', 'recovery', 'failed') 20
            $confirmed = $null
            if ($closed -and $background.state -eq 'background-notice') {
                $confirmed = [bool](& $Driver confirm-background $snapshot.pid)
                if ($confirmed) { $background = Wait-Gea360Ui $Driver @('background', 'absent', 'recovery', 'failed') 20 }
            }
            $result.observation = $background
            $result.backgroundRecall = @{ status = 'failed'; closeRequested = $closed; noticeConfirmed = $confirmed; hiddenState = $background.state }
            if (!$closed -or $background.state -ne 'background') {
                $result.status = 'background-failed'
                return
            }
            & $Driver shortcut $Shortcut | Out-Null
            $recalled = Wait-Gea360Ui $Driver @('workspace', 'recovery', 'failed') 60
            $result.observation = $recalled
            $result.backgroundRecall.pidBefore = $snapshot.pid
            $result.backgroundRecall.pidAfter = $recalled.pid
            if ($recalled.state -ne 'workspace' -or $recalled.pid -ne $snapshot.pid) {
                $result.status = 'background-recall-failed'
                return
            }
            $result.backgroundRecall.status = 'passed'
            Save-GeaReport
        }
        if ($Phase -ne 'reopen' -or $ExitAfterReopen) {
            $exit = Request-Gea360NormalExit $Driver $snapshot.pid
            $result.normalExit = $exit
            $exit.status = 'failed'
            Save-GeaReport
            $stopped = if ($exit.requested) { Wait-Gea360Ui $Driver @('absent') 30 } else { & $Driver snapshot }
            $result.observation = $stopped
            $exit.exited = $result.exited = !$stopped.running
            if ($exit.requested -and !$exit.exited) { $exit.reason = 'client-still-running' }
            if ($exit.trials.Count -and $exit.trials[-1].method -eq 'tray-menu') {
                $tray = $exit.trials[-1]
                $result.trayExit = @{status='not-available';requested=$tray.requested;reason=$tray.reason;exited=$exit.exited}
                if ($tray.requested) { $result.trayExit.status = if ($exit.exited) { 'passed' } else { 'failed' } }
            }
            if (!$exit.requested -or !$exit.exited) {
                $result.status = 'exit-failed'
                return
            }
            $exit.status = 'passed'
        }
        $result.status = if ($result.menu.status -eq 'passed') { 'passed' } else { 'interaction-not-verified' }
    } catch {
        $result.status = 'ui-error'
        $result.errorType = $_.Exception.GetType().Name
        $result.errorLine = $_.InvocationInfo.ScriptLineNumber
    } finally {
        $result.finishedUtc = [DateTime]::UtcNow.ToString('o')
        Save-GeaReport
    }
}
