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
