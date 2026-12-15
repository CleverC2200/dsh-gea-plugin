$ErrorActionPreference = 'Stop'
Add-Type -Path (Join-Path $PSScriptRoot '../../desktop/build/InstallShortcuts.cs')
$root = [IO.Directory]::CreateTempSubdirectory('gea-shortcut-').FullName
try {
    $source = Join-Path $root 'source.lnk'
    $desktop = Join-Path $root 'Desktop'
    $menu = Join-Path $root 'Programs'
    $null = New-Item -ItemType Directory -Path $desktop,$menu
    $deskLink = Join-Path $desktop 'Synear GEA.lnk'
    $menuLink = Join-Path $menu 'Synear GEA.lnk'
    [IO.File]::WriteAllText($source, 'original-target')
    $events = [Collections.Generic.List[string]]::new()
    $record = [Action[string]]{ param($eventText) $events.Add($eventText) }
    $null = New-Item -ItemType Directory -Path $deskLink
    if ([GeaUpdate.InstallShortcuts]::Ensure($source, $desktop, $menu, $record)) { throw 'Failed creation reported success' }
    if ([IO.File]::ReadAllText($menuLink) -ne 'original-target') { throw 'Other shortcut was not created' }
    if ($events[-1] -ne 'shortcut-failed rerun-same-installer' -or $events -notcontains 'shortcut desktop failed occupied') { throw 'No actionable diagnosis' }
    if (($events -join ' ') -match '[:\\/]|gea-shortcut-|original-target|Synear GEA') { throw 'Private diagnostic content' }
    [IO.Directory]::Delete($deskLink)
    [IO.File]::WriteAllText($menuLink, 'custom-target')
    if (![GeaUpdate.InstallShortcuts]::Ensure($source, $desktop, $menu, $record)) { throw 'Repair failed' }
    if ([IO.File]::ReadAllText($deskLink) -ne 'original-target' -or [IO.File]::ReadAllText($menuLink) -ne 'custom-target') { throw 'Missing shortcut not restored or existing shortcut changed' }
    [IO.File]::Delete($menuLink)
    $null = New-Item -ItemType Directory -Path $menuLink
    $release = [Action[string]]{
        param($eventText)
        $events.Add($eventText)
        if ($eventText -eq 'shortcut menu retry occupied' -and [IO.Directory]::Exists($menuLink)) { [IO.Directory]::Delete($menuLink) }
    }
    if (![GeaUpdate.InstallShortcuts]::Ensure($source, $desktop, $menu, $release)) { throw 'Transient creation failure did not recover' }
    if ([IO.File]::ReadAllText($menuLink) -ne 'original-target' -or $events -notcontains 'shortcut menu recovered') { throw 'Missing retry evidence' }
    [IO.File]::Delete($menuLink)
    [IO.File]::WriteAllText($source, '')
    if ([GeaUpdate.InstallShortcuts]::Ensure($source, $desktop, $menu, $record) -or [IO.File]::Exists($menuLink)) { throw 'Empty shortcut published on upgrade' }
    [IO.File]::WriteAllText($source, 'updated-target')
    if (![GeaUpdate.InstallShortcuts]::Ensure($source, $desktop, $menu, $record)) { throw 'Missing menu not restored on resume' }
    if ([IO.File]::ReadAllText($deskLink) -ne 'original-target' -or [IO.File]::ReadAllText($menuLink) -ne 'updated-target') { throw 'Upgrade changed original desktop or restored wrong menu' }
} finally {
    [IO.Directory]::Delete($root, $true)
}
& {
    . (Join-Path $PSScriptRoot '360-update.ps1')
    . (Join-Path $PSScriptRoot '360-shortcut.ps1')
    function Initialize-Gea360Ui {}
    function Get-GeaShortcutFixture {
        @{desktop="$root/desktop";menu="$root/menu";registry="$root/registry";journal="$root/test.log";events="$root/test-recovery.log"}
    }
    function Start-Process {
        Set-Content -LiteralPath $fixture.journal -Value $entry
        @{Id=8412;HasExited=$true;ExitCode=1603}
    }
    function Confirm-GeaShortcutNotice { throw 'no-repair-notice' }
    $observe = ${function:Get-GeaMsiObservation}
    function Get-GeaMsiObservation {
        if ($case -eq 'unreadable') { throw 'private' }
        & $observe @args
    }
    foreach ($case in 'msi','notice','restart','inconclusive','unreadable') {
        $root = [IO.Directory]::CreateTempSubdirectory('gea-early-').FullName
        try {
            $stage = 'shortcut-install'
            $report = @{stages=@{'shortcut-install'=@{status='started'}}}
            $entry = switch ($case) {
                'msi' { 'Note: 1: 1310 2: 5 3: D:\GEA\private.dll'; 'Action ended 12:18:01: InstallExecute. Return value 3.'; 'MainEngineThread is returning 1603' }
                'notice' { 'MainEngineThread is returning 0' }
                'restart' { 'MainEngineThread is returning 3010' }
                'inconclusive' { 'private' }
                'unreadable' { 'unknown' }
            }
            $install = "$root/install"
            try { Invoke-GeaShortcutInstall 'fixture' $install 'test'; throw 'missing-failure' }
            catch { if ($_.Exception.Message -ne 'no-repair-notice') { throw } }
            $evidence = $report.stages[$stage]
            if ($evidence.installerPid -ne 8412 -or $evidence.exitCode -ne 1603) { throw 'wrapper-evidence-missing' }
            if ($case -eq 'msi' -and ($evidence.msi.failedActions -notcontains 'InstallExecute' -or $evidence.msi.writeErrors[0].systemError -ne 5)) { throw 'msi-evidence-missing' }
            if (($evidence.earlierFailure -eq 'msi') -ne ($case -eq 'msi')) { throw 'wrapper-exit-misattributed' }
            if (($evidence | ConvertTo-Json -Depth 8) -match 'private|gea-early|D:') { throw 'shortcut-evidence-unsafe' }
        } finally { [IO.Directory]::Delete($root,$true) }
    }
}
