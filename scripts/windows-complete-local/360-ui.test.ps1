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
        'tray-exit' { $fake.running = $false; $fake.state = 'absent'; $true }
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
        'tray-exit' { $dialog.state = 'absent'; $true }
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
        'tray-exit' { $true }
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
        'tray-exit' { $fake.state = 'absent'; $fake.running = $false; $true }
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
        'tray-exit' { $false }
        'application-exit' { $fake.state = 'absent'; $fake.running = $false; @{ requested = $true; method = 'application-menu-keyboard' } }
        default { throw "Unexpected UI action $Action" }
    }
}
Invoke-GeaDesktop -Phase old -Shortcut 'D:\Desktop\GEA.lnk' -Driver $driver
Assert-UiResult $report.stages.old.status 'passed'
Assert-UiResult $report.stages.old.trayExit.status 'not-available'
Assert-UiResult $report.stages.old.normalExit.method 'application-menu-keyboard'
Assert-UiResult $report.stages.old.normalExit.exited $true
'PASS unavailable tray exits through the application menu with its actual path recorded'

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
        'tray-exit' { $false }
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
        'tray-exit' { $pending.closed=$true; $true }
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
            'tray-exit' { $false }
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

$restored = {
    param($Action, $Value)
    switch ($Action) {
        'tray-exit' { $false }
        'application-exit' { @{ requested = ($Value.pid -eq 7256 -and $Value.attempt -eq 1) } }
        default { throw "Unexpected restored UI action $Action" }
    }
}
Assert-UiResult (Request-Gea360NormalExit $restored 7256) $true
