$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '360-ui.ps1')

function Save-GeaReport {}
function Assert-UiResult($Actual, $Expected) {
    if ($Actual -ne $Expected) { throw "Expected $Expected, received $Actual" }
}

$report = [ordered]@{ stages = [ordered]@{} }
$fake = @{ state = 'welcome'; running = $true; pid = 101; starts = 0; exited = $false }
$driver = {
    param($Action, $Value)
    switch ($Action) {
        snapshot { @{ state = $fake.state; running = $fake.running; pid = $fake.pid } }
        wait {}
        shortcut { $fake.starts++ }
        welcome { $false }
        default { throw "Unexpected UI action $Action" }
    }
}
Invoke-GeaDesktop -Phase old -Shortcut 'D:\Desktop\GEA.lnk' -Driver $driver
Assert-UiResult $report.stages.old.status 'welcome-only'
Assert-UiResult $report.stages.old.exited $false
Assert-UiResult $fake.starts 0

$fake.state = 'recovery'
Invoke-GeaDesktop -Phase new -Shortcut 'D:\Desktop\GEA.lnk' -Driver $driver
Assert-UiResult $report.stages.new.status 'recovery'

$fake = @{ state = 'absent'; running = $false; pid = 101; starts = 0; exited = $false }
$driver = {
    param($Action, $Value)
    switch ($Action) {
        snapshot { @{ state = $fake.state; running = $fake.running; pid = $fake.pid } }
        wait {}
        shortcut { $fake.starts++; $fake.running = $true; $fake.state = 'workspace' }
        menu { $true }
        close { $fake.state = 'background'; $true }
        'application-exit' { $fake.running = $false; $fake.state = 'absent'; @{requested=$true;method='application-menu-control'} }
        default { throw "Unexpected UI action $Action" }
    }
}
Invoke-GeaDesktop -Phase new -Shortcut 'D:\Desktop\GEA.lnk' -Driver $driver
Assert-UiResult $report.stages.new.status 'passed'
Assert-UiResult $report.stages.new.exited $true
Assert-UiResult $report.stages.new.backgroundRecall.status 'passed'
Assert-UiResult $fake.starts 2

Assert-UiResult (Get-Gea360UiState @('Running tasks will continue. You can reopen the window from the system tray.') @{ sidebar = $true } $true 2) 'background-notice'
Assert-UiResult (Get-Gea360UiState @('Confirm') @{ sidebar = $true } $true 2) 'workspace'
$dialog = @{ state = 'absent'; confirmations = 0; waits = 0 }
$delayedNotice = {
    param($Action, $Value)
    switch ($Action) {
        snapshot { @{ state = $dialog.state; running = ($dialog.state -ne 'absent'); pid = 102 } }
        wait {
            if ($dialog.state -eq 'closing' -and ++$dialog.waits -ge 3) { $dialog.state = 'background-notice' }
        }
        shortcut { $dialog.state = 'workspace' }
        menu { $true }
        close { $dialog.state = 'closing'; $true }
        'confirm-background' { $dialog.confirmations++; $dialog.state = 'background'; $true }
        'application-exit' { $dialog.state = 'absent'; @{requested=$true;method='application-menu-control'} }
        default { throw "Unexpected UI action $Action" }
    }
}
Invoke-GeaDesktop -Phase new -Shortcut 'D:\Desktop\GEA.lnk' -Driver $delayedNotice
Assert-UiResult $report.stages.new.status 'passed'
Assert-UiResult $dialog.confirmations 1
Invoke-GeaDesktop -Phase reopen -Shortcut 'D:\Desktop\GEA.lnk' -Driver $delayedNotice -ExitAfterReopen
Assert-UiResult $report.stages.reopen.normalExit.status 'passed'
Assert-UiResult $dialog.state 'absent'
Assert-UiResult $report.stages.new.backgroundRecall.noticeConfirmed $true

$fake = @{ state = 'workspace'; running = $true; pid = 101; starts = 0 }
$driver = {
    param($Action, $Value)
    switch ($Action) {
        snapshot { @{ state = $fake.state; running = $fake.running; pid = $fake.pid } }
        wait {}
        menu { $true }
        'application-exit' { @{requested=$true;method='application-menu-control'} }
        default { throw "Unexpected UI action $Action" }
    }
}
Invoke-GeaDesktop -Phase old -Shortcut 'D:\Desktop\GEA.lnk' -Driver $driver
Assert-UiResult $report.stages.old.status 'exit-failed'
Assert-UiResult $report.stages.old.exited $false

$fake.state = 'absent'
$fake.running = $false
$driver = {
    param($Action, $Value)
    switch ($Action) {
        snapshot { @{ state = $fake.state; running = $fake.running; pid = $fake.pid } }
        wait {}
        shortcut { $fake.running = $true; $fake.state = 'workspace' }
        menu { $true }
        default { throw "Unexpected UI action $Action" }
    }
}
Invoke-GeaDesktop -Phase reopen -Shortcut 'D:\Desktop\GEA.lnk' -Driver $driver
Assert-UiResult $report.stages.reopen.status 'passed'
Assert-UiResult $fake.running $true
Assert-UiResult $report.stages.reopen.draft.status 'not-verified'

Invoke-GeaDesktop -Phase reopen -Shortcut 'D:\Desktop\GEA.lnk' -Driver $driver
Assert-UiResult $report.stages.reopen.status 'blocked-existing-instance'

$driver = {
    param($Action, $Value)
    switch ($Action) {
        snapshot { @{ state = 'workspace'; running = $true; pid = 101 } }
        menu { throw 'secret content must not reach report' }
        default { throw "Unexpected UI action $Action" }
    }
}
Invoke-GeaDesktop -Phase old -Shortcut 'D:\Desktop\GEA.lnk' -Driver $driver
Assert-UiResult $report.stages.old.status 'ui-error'
if ((ConvertTo-Json $report -Depth 12) -match 'secret content') { throw 'Raw error content leaked' }
if (!$report.stages.old.errorLine) { throw 'Safe error location missing' }
Write-Host '360 UI public entry tests passed'

$state = Get-Gea360UiState -Names @('Welcome to Synear GEA') -Controls @{ sidebar = $true; newSession = $false } -Running $true -NodeCount 3
Assert-UiResult $state 'workspace'
$state = Get-Gea360UiState -Names @('GEA_BOOTSTRAP_FAILED') -Controls @{ sidebar = $true } -Running $true -NodeCount 3
Assert-UiResult $state 'recovery'
'PASS operable sidebar identifies workspace while recovery remains authoritative'

$fake = @{ state = 'workspace'; running = $true; pid = 101; recalled = $false; polls = 0 }
$driver = {
    param($Action, $Value)
    switch ($Action) {
        snapshot {
            if ($fake.recalled -and $fake.polls++ -lt 2) { return @{ state = 'welcome'; running = $true; pid = 101 } }
            @{ state = $fake.state; running = $fake.running; pid = $fake.pid }
        }
        wait {}
        menu { $true }
        close { $fake.state = 'background'; $true }
        shortcut { $fake.recalled = $true; $fake.state = 'workspace' }
        'application-exit' { $fake.state = 'absent'; $fake.running = $false; @{requested=$true;method='application-menu-control'} }
        default { throw "Unexpected UI action $Action" }
    }
}
Invoke-GeaDesktop -Phase new -Shortcut 'D:\Desktop\GEA.lnk' -Driver $driver
Assert-UiResult $report.stages.new.status 'passed'
Assert-UiResult $report.stages.new.backgroundRecall.status 'passed'
'PASS background recall waits for an operable workspace after transient welcome text'

$fake = @{ state = 'workspace'; running = $true; pid = 101 }
$driver = {
    param($Action, $Value)
    switch ($Action) {
        snapshot { @{ state = $fake.state; running = $fake.running; pid = $fake.pid } }
        wait {}
        menu { $true }
        'tray-exit' { @{requested=$false;method='tray-menu';reason='tray-icon-unavailable'} }
        'application-exit' { $fake.state = 'absent'; $fake.running = $false; @{ requested = $true; method = 'application-menu-control' } }
        default { throw "Unexpected UI action $Action" }
    }
}
Invoke-GeaDesktop -Phase old -Shortcut 'D:\Desktop\GEA.lnk' -Driver $driver
Assert-UiResult $report.stages.old.status 'passed'
Assert-UiResult $report.stages.old.trayExit.status 'not-executed'
Assert-UiResult $report.stages.old.normalExit.method 'application-menu-control'
Assert-UiResult $report.stages.old.normalExit.exited $true
'PASS visible workspace exits through the application menu with its actual path recorded'

$markers = @(Get-Gea360UiRecoveryMarkers @('GEA_BOOTSTRAP_FAILED private-token C:\Users\private', 'EACCES ERR_PNPM_NO_OFFLINE_TARBALL ERR_PNPM_PRIVATE_TOKEN'))
Assert-UiResult ($markers -join ',') 'GEA_BOOTSTRAP_FAILED,EACCES,ERR_PNPM_NO_OFFLINE_TARBALL,ERR_PNPM_ERROR'
if (($markers -join ',') -match 'private|TOKEN|Users') { throw 'Recovery marker output leaked raw content' }
'PASS recovery details contain only fixed error markers'

$details = @(Get-Gea360UiRecoveryMarkers @("EPERM: operation not permitted, copyfile 'C:\Users\private\desktop-company-cache\secret.dll' -> 'D:\GEA\d3dcompiler_47.dll'"))
foreach ($expected in 'EPERM', 'copyfile', 'desktop-company-cache', '.dll', 'd3dcompiler_47.dll') {
    if ($expected -notin $details) { throw "Missing public recovery marker $expected" }
}
if (($details -join ',') -match 'private|secret|Users|\\') { throw 'Unexpected private recovery detail' }
$link = @(Get-Gea360UiRecoveryMarkers @("EPERM: operation not permitted, symlink 'C:\Users\private\desktop-company-cache\installation\content-files' -> 'C:\Users\private\desktop-company-cache\seed-stores\secret\v11\files'", 'at prepareCompanySeedStore (file:///D:/GEA/resources/app.asar/company-bootstrap.mjs:435:5)'))
foreach ($expected in 'seed-stores', 'content-files', 'prepareCompanySeedStore', 'company-bootstrap.mjs:435') {
    if ($expected -notin $link) { throw "Missing diagnostic marker $expected" }
}
if (($link -join ',') -match 'secret|private|Users|file:') { throw 'Unexpected path in link diagnostic' }

$driver = {
    param($Action, $Value)
    switch ($Action) {
        snapshot { @{ state = 'workspace'; running = $true; pid = 101 } }
        wait {}
        menu { $true }
        'tray-exit' { @{requested=$false;method='tray-menu';reason='tray-icon-unavailable'} }
        'application-exit' { @{ requested = $false; method = 'application-menu-control'; reason = 'exit-control-missing-menu-not-open' } }
        default { throw "Unexpected UI action $Action" }
    }
}
Invoke-GeaDesktop -Phase old -Shortcut 'D:\Desktop\GEA.lnk' -Driver $driver
Assert-UiResult $report.stages.old.status 'exit-failed'
Assert-UiResult $report.stages.old.normalExit.reason 'exit-control-missing-menu-not-open'
'PASS normal exit preserves the safe specific failure reason'

$pending = @{ snapshot = 0; shortcuts = 0; closed = $false }
$installer = {
    param($Action, $Value)
    switch ($Action) {
        snapshot {
            $pending.snapshot++
            if ($pending.closed) { return @{ state='absent'; running=$false } }
            return @{ state=$(if ($pending.snapshot -lt 3) { 'background' } else { 'workspace' }); running=$true; pid=450 }
        }
        wait {}
        shortcut { $pending.shortcuts++ }
        menu { $true }
        'application-exit' { $pending.closed=$true; @{requested=$true;method='application-menu-control'} }
        default { throw "Unexpected UI action $Action" }
    }
}
Invoke-GeaDesktop -Phase old -Shortcut 'D:\Desktop\GEA.lnk' -Driver $installer -UpdatedPid 450
Assert-UiResult $pending.shortcuts 0
Assert-UiResult $report.stages.old.launch.source 'installer'
Assert-UiResult $report.stages.old.status 'passed'
$pending.closed = $false
Invoke-GeaDesktop -Phase old -Shortcut 'D:\Desktop\GEA.lnk' -Driver $installer -UpdatedPid 999
Assert-UiResult $report.stages.old.status 'unexpected-successor'
Assert-UiResult $pending.shortcuts 0

foreach ($scenario in 'retry','other-window','never-open') {
    $sample = @{state='workspace';pid=1632;attempts=0}
    $driver = {
        param($Action, $Value)
        switch ($Action) {
            snapshot { @{state=$sample.state;running=$sample.state -ne 'absent';pid=$sample.pid} }
            wait {}
            menu { $true }
            close { $sample.state='background'; $true }
            shortcut { $sample.state='workspace' }
            'tray-exit' { @{requested=$false;method='tray-menu';reason='tray-icon-unavailable'} }
            'application-exit' {
                $sample.attempts++
                if ($sample.attempts -gt 1 -and $scenario -eq 'retry') {
                    $sample.state='absent'
                    return @{requested=$true;method='application-menu-control'}
                }
                if ($scenario -eq 'other-window') { $sample.pid=999 }
                return @{requested=$false;method='application-menu-control';reason='exit-control-missing-menu-not-open'}
            }
            default { throw "Unexpected UI action $Action" }
        }
    }
    Invoke-GeaDesktop -Phase new -Shortcut 'D:\Desktop\GEA.lnk' -Driver $driver
    if ($scenario -eq 'retry') {
        Assert-UiResult $report.stages.new.status 'passed'
        Assert-UiResult $report.stages.new.normalExit.attempts 2
        Assert-UiResult $report.stages.new.normalExit.exited $true
    } else {
        Assert-UiResult $report.stages.new.status 'exit-failed'
        Assert-UiResult $sample.attempts $(if ($scenario -eq 'other-window') { 1 } else { 3 })
    }
}

foreach ($scenario in 'application','fallback','lost-owner','confirmation','exception') {
    $actions = [Collections.Generic.List[string]]::new()
    $restored = {
        param($Action, $Value)
        switch ($Action) {
            snapshot { @{ state='workspace'; pid=$(if ($scenario -eq 'lost-owner' -and $actions.Count) {999} else {7256}) } }
            wait {}
            'application-exit' {
                $actions.Add("app-$($Value.pid)-$($Value.attempt)")
                if ($scenario -eq 'exception') { throw 'secret content' }
                if ($scenario -eq 'application') { return @{requested=$true;method='application-menu-control'} }
                $reason = if ($scenario -eq 'confirmation') { 'quit-confirmation-failed' } else { 'application-control-missing' }
                return @{requested=$false;method='application-menu-control';reason=$reason}
            }
            'tray-exit' {
                $actions.Add("tray-$($Value.pid)")
                return @{requested=$true;method='tray-menu'}
            }
            default { throw "Unexpected restored UI action $Action" }
        }
    }
    $outcome = Request-Gea360NormalExit $restored 7256
    Assert-UiResult $outcome.requested ($scenario -in 'application','fallback')
    if ($scenario -eq 'fallback') {
        Assert-UiResult ($actions -join ',') 'app-7256-1,app-7256-2,app-7256-3,tray-7256'
        Assert-UiResult $outcome.trials[0].reason 'application-control-missing'
        Assert-UiResult $outcome.method 'tray-menu'
    } else {
        Assert-UiResult ($actions -join ',') 'app-7256-1'
        if ($scenario -eq 'lost-owner') { Assert-UiResult $outcome.reason 'window-owner-changed' }
        if ($scenario -eq 'confirmation') { Assert-UiResult $outcome.reason 'quit-confirmation-failed' }
        if ($scenario -eq 'exception' -and (($outcome | ConvertTo-Json -Depth 5) -match 'secret' -or !$outcome.reason)) { throw 'unsafe-exit-diagnostic' }
    }
}

& {
    function Initialize-Gea360Ui {}
    function Start-Sleep {}
    function Find-Gea360UiTray { @{Current=@{Name='tray'}} }
    function Get-Gea360UiProcesses { if (!$trial.closed) { @{Id=7256} } }
    function Get-Gea360UiNodes {
        $trial.polls++
        $type = @{ProgrammaticName='ControlType.MenuItem'}
        @{Current=@{ProcessId=999;Name='Quit Synear GEA';ControlType=$type;IsEnabled=$true}}
        if ($trial.polls -ge 3 -and !$trial.clicked -and $allow) {
            @{Current=@{ProcessId=7256;Name='Quit Synear GEA';ControlType=$type;IsEnabled=$true}}
        }
        if ($trial.clicked -and $trial.polls -gt 6) {
            @{Current=@{ProcessId=7256;Name='Running tasks will be interrupted.'}}
            @{Current=@{ProcessId=7256;Name='Quit';ControlType=@{ProgrammaticName='ControlType.Button'};IsEnabled=$true}}
        }
    }
    function Invoke-Gea360UiControl($Node, [switch]$RightClick) {
        if ($RightClick) { return $true }
        if ($Node.Current.ProcessId -ne 7256) { throw 'unowned-item' }
        if ($Node.Current.Name -eq 'Quit Synear GEA') { $trial.clicked=$true }
        if ($Node.Current.Name -eq 'Quit') { $trial.closed=$true }
        $true
    }
    foreach ($allow in $false,$true) {
        $trial = @{polls=0;clicked=$false;closed=$false}
        $response = Invoke-Gea360UiAction tray-exit @{pid=7256}
        Assert-UiResult $response.requested $allow
        Assert-UiResult $trial.closed $allow
    }
}

& {
    $case = @{clicks=0;menu=$false;closed=$false}
    function Initialize-Gea360Ui {}
    function Start-Sleep {}
    function Get-Gea360UiSnapshot { @{state='workspace';pid=7256} }
    function Get-Gea360UiProcesses { if (!$case.closed) { @{Id=7256;MainWindowHandle=72} } }
    function Set-Gea360UiForeground($Window) { $Window.Id -eq 7256 }
    function Get-Gea360UiNodes {
        $type = @{ProgrammaticName='ControlType.MenuItem'}
        @{Current=@{ProcessId=7256;Name='Application';ControlType=$type;IsEnabled=$true}}
        if ($case.menu) { @{Current=@{ProcessId=7256;Name='Exit';ControlType=$type;IsEnabled=$true}} }
    }
    function Invoke-Gea360UiControl($Node, [switch]$Click) {
        if ($Node.Current.Name -eq 'Application') { $case.clicks++; $case.menu=[bool]$Click }
        if ($Node.Current.Name -eq 'Exit') { $case.closed=$true }
        $true
    }
    $actual = Request-Gea360NormalExit ${function:Invoke-Gea360UiAction} 7256
    Assert-UiResult $actual.method 'application-menu-click'
    Assert-UiResult $actual.requested $true
    Assert-UiResult $case.clicks 2
    Assert-UiResult $case.closed $true
}

$changing = @{index=0}
$windowDriver = {
    param($Action)
    if ($Action -eq 'snapshot') {
        $changing.index++
        return @{state='workspace';running=$true;pid=$(if ($changing.index -eq 1) {999} else {7256})}
    }
}
$stable = Wait-Gea360Ui $windowDriver @('workspace') 5
Assert-UiResult $changing.index 3
Assert-UiResult $stable.pid 7256

& {
    function Initialize-Gea360Ui {}
    function Start-Sleep {}
    function Get-Gea360UiSnapshot { @{state='workspace';pid=6172;controls=@{application=$true}} }
    function Get-Gea360UiProcesses { if (!$trial.closed) { @{Id=6172;MainWindowHandle=72} } }
    function Set-Gea360UiForeground { $scenario -eq 'foreground' }
    function Find-Gea360UiTray {}
    function Get-Gea360UiNodes($ExpectedWindow) {
        $type = @{ProgrammaticName='ControlType.MenuItem'}
        if (!$trial.menu) {
            if ($scenario -ne 'foreground' -and ($ExpectedWindow.Id -ne 6172 -or $ExpectedWindow.MainWindowHandle -ne 72)) { throw 'missing-owner-binding' }
            @{Current=@{ProcessId=6172;Name='Application';ControlType=$type;IsEnabled=$true}}
        } elseif (!$trial.confirm) {
            @{Current=@{ProcessId=$(if ($scenario -eq 'foreign-menu') {9000} else {6172});Name='Exit';ControlType=$type;IsEnabled=$true}}
        } else {
            @{Current=@{ProcessId=6172;Name='Running tasks will be interrupted.'}}
            @{Current=@{ProcessId=6172;Name='Quit';ControlType=@{ProgrammaticName='ControlType.Button'};IsEnabled=$true}}
        }
    }
    function Invoke-Gea360UiControl($Node, [switch]$UiOnly, [switch]$Click, [switch]$RightClick, [switch]$Expand) {
        if (!$Node) { return $false }
        if ($Node.Current.ProcessId -ne 6172 -or $Click -or $RightClick -or $UiOnly.IsPresent -ne ($scenario -ne 'foreground')) { throw 'unverified-input' }
        if ($scenario -eq 'unsupported') { return $false }
        switch ($Node.Current.Name) {
            Application { $trial.menu=$true }
            Exit { $trial.confirm=$true }
            Quit { $trial.closed=$true }
        }
        return $true
    }
    foreach ($scenario in 'background','foreground','foreign-menu','unsupported') {
        $trial = @{menu=$false;confirm=$false;closed=$false}
        $actual = Request-Gea360NormalExit ${function:Invoke-Gea360UiAction} 6172
        $expected = $scenario -in 'foreground','background'
        Assert-UiResult $actual.requested $expected
        Assert-UiResult $trial.closed $expected
        Assert-UiResult $actual.trials[0].foreground ($scenario -eq 'foreground')
        if ($expected) { Assert-UiResult $actual.attempts 1 }
        if ($scenario -eq 'foreground') { Assert-UiResult $actual.method 'application-menu-control' }
        if ($scenario -eq 'unsupported') { Assert-UiResult $actual.trials[0].reason 'application-control-not-invokable' }
    }
}
