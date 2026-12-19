$ErrorActionPreference = 'Stop'
Add-Type -Path (Join-Path $PSScriptRoot '../../desktop/build/InstallShortcuts.cs')
$root = [IO.Directory]::CreateTempSubdirectory('gea-shortcut-').FullName
try {
    $source = Join-Path $root 'source.lnk'
    $desktop = Join-Path $root 'Desktop'
    $menu = Join-Path $root 'Programs'
    $state = Join-Path $root 'state'
    $null = New-Item -ItemType Directory -Path $desktop,$menu
    $deskLink = Join-Path $desktop 'Synear GEA.lnk'
    $menuLink = Join-Path $menu 'Synear GEA.lnk'
    [IO.File]::WriteAllText($source, 'canonical')
    $events = [Collections.Generic.List[string]]::new()
    $record = [Action[string]]{ param($eventText) $events.Add($eventText) }
    $reader = [Func[string,GeaUpdate.ShortcutDetails]]{
        param($path)
        $text = [IO.File]::ReadAllText($path)
        if ($text -eq 'broken' -or !$text) { return $null }
        $target = if ($text.StartsWith('old')) { 'E:\\Previous GEA\\GEA Desktop.exe' } else { 'D:\\New GEA\\GEA Desktop.exe' }
        $arguments = if ($text -eq 'custom') { '--user-custom' } else { '' }
        return [GeaUpdate.ShortcutDetails]::new($target, $arguments, '', '', '', '', 1)
    }
    function Repair { [GeaUpdate.InstallShortcuts]::Ensure($source, $desktop, $menu, $record, $state, $reader) }
    if (!(Repair)) { throw 'Missing shortcuts not created' }
    [IO.File]::WriteAllText($deskLink, 'broken')
    if (!(Repair) -or [IO.File]::ReadAllText($deskLink) -ne 'canonical') { throw 'Nonempty damaged managed shortcut falsely accepted' }
    [IO.File]::Delete($menuLink)
    [IO.File]::WriteAllText($menuLink, 'custom')
    [IO.Directory]::Delete($state, $true)
    if (!(Repair) -or [IO.File]::ReadAllText($menuLink) -ne 'custom') { throw 'Usable same-target custom arguments not preserved successfully' }
    [IO.File]::WriteAllText($deskLink, 'broken')
    $ownership = @(Get-ChildItem -LiteralPath $state -Recurse -File | Where-Object Name -eq 'identity')
    [IO.File]::WriteAllText($ownership[0].FullName, 'truncated')
    if ((Repair) -or [IO.File]::ReadAllText($deskLink) -ne 'broken') { throw 'Malformed ownership granted overwrite permission' }
    [IO.File]::Delete($deskLink)
    [IO.Directory]::Delete($state, $true)
    [IO.File]::WriteAllText($deskLink, 'broken')
    if ((Repair) -or [IO.File]::ReadAllText($deskLink) -ne 'broken') { throw 'Unknown corrupt file overwritten' }
    [IO.File]::Delete($deskLink)
    if (!(Repair)) { throw 'Conflict removal did not permit retry' }
    [IO.File]::WriteAllText($deskLink, '')
    if (!(Repair) -or [IO.File]::ReadAllText($deskLink) -ne 'canonical') { throw 'Owned empty shortcut not repaired' }
    $backups = @(Get-ChildItem -LiteralPath $state -Recurse -Filter '*.lnk')
    if (!$backups.Count -or @($backups | Where-Object Length -eq 0).Count -ne 1) { throw 'Recoverable original missing' }
    [IO.File]::Delete($deskLink)
    $null = New-Item -ItemType Directory -Path $deskLink
    if ((Repair) -or ![IO.Directory]::Exists($deskLink) -or [IO.File]::ReadAllText($menuLink) -ne 'custom') { throw 'Directory conflict damaged other shortcut' }
    [IO.Directory]::Delete($deskLink)
    if (!(Repair)) { throw 'Directory conflict retry failed' }
    [IO.File]::WriteAllText($source, 'old')
    [IO.File]::Delete($deskLink)
    [IO.File]::Delete($menuLink)
    if (!(Repair)) { throw 'Old-path installation failed' }
    [IO.File]::WriteAllText($deskLink, 'old-custom-binary-flag')
    [IO.File]::WriteAllText($source, 'canonical')
    if ((Repair) -or [IO.File]::ReadAllText($deskLink) -ne 'old-custom-binary-flag') { throw 'Unknown valid binary customization overwritten during migration' }
    [IO.File]::WriteAllText($deskLink, 'old')
    if (!(Repair) -or [IO.File]::ReadAllText($deskLink) -ne 'canonical' -or [IO.File]::ReadAllText($menuLink) -ne 'canonical') { throw 'Registered old target did not migrate' }
    [IO.Directory]::Delete($state, $true)
    [IO.File]::WriteAllText($deskLink, 'old')
    if ((Repair) -or [IO.File]::ReadAllText($deskLink) -ne 'old') { throw 'Unproven old target overwritten' }
    [IO.File]::WriteAllText($deskLink, 'canonical')
    if (!(Repair)) { throw 'Equivalent legal target rejected' }
    $release = [Action[string]]{
        param($eventText)
        $events.Add($eventText)
        if ($eventText -eq 'shortcut menu retry occupied') { [IO.Directory]::Delete($menuLink) }
    }
    [IO.File]::Delete($menuLink)
    $null = New-Item -ItemType Directory -Path $menuLink
    if (![GeaUpdate.InstallShortcuts]::Ensure($source, $desktop, $menu, $release, $state, $reader)) { throw 'Transient conflict did not recover' }
    if ($events -notcontains 'shortcut menu recovered') { throw 'Retry completion not observable' }
    $events.Clear()
    [IO.File]::WriteAllText($menuLink, 'same-target-user-binary-flag')
    if (!(Repair) -or [IO.File]::ReadAllText($menuLink) -ne 'same-target-user-binary-flag' -or
        $events -notcontains 'shortcut menu custom-preserved') { throw 'Same-target binary customization not diagnosed as preserved' }

    if (($events -join ' ') -match '[:\\/]|gea-shortcut-|canonical|Synear GEA') { throw 'Private diagnostic content' }
    Write-Output 'portable-shortcut-behavior passed (Shell OS adapter; real file IO)'
} finally { [IO.Directory]::Delete($root, $true) }
function Get-GeaShortcutFailure {
    $codes=foreach($line in $events) {
        if($line-cmatch '^shortcut (desktop|menu|source) (legacy-conflict|failed|retry) (target|arguments|directory|icon|description|hotkey|style|legacy-registration|invalid-link|folder-unavailable|occupied|ownership-conflict|changed-during-repair|access-denied|write-error|custom-conflict|unowned-invalid-link|backup-conflict|invalid-source)$') {
            $Matches[1]+'-'+$Matches[2]+'-'+$Matches[3]
        }
    }
    if(!$codes){return 'unclassified'}
    return $codes -join ','
}
$description='Electron desktop shell for a bundled dsh runtime and external plugins'
$base=if($IsMacOS){'/private/tmp'}else{[IO.Path]::GetTempPath()}
$root=Join-Path $base ('gea-legacy-links-'+[guid]::NewGuid().ToString('N'))
try {
    $old=Join-Path $root 'Old GEA'
    $destination=Join-Path $root 'User GEA'
    $desktop=Join-Path $root 'Desktop'
    $menu=Join-Path $root 'Programs'
    $state=Join-Path $root 'state'
    $source=Join-Path $root 'source.lnk'
    $null=New-Item -ItemType Directory -Path $desktop,$menu
    $desk=Join-Path $desktop 'Synear GEA.lnk'
    $start=Join-Path $menu 'Synear GEA.lnk'
    $reader=[Func[string,GeaUpdate.ShortcutDetails]]{
        param($path)
        $mode=[IO.File]::ReadAllText($path)
        if($mode-eq 'invalid'){return $null}
        $folder=if($mode-eq 'current'){$destination}else{$old}
        $target=Join-Path $folder 'GEA Desktop.exe'
        $note=if($mode-eq 'current'){''}elseif($mode-eq 'description'){'custom'}else{$description}
        $argsText=if($mode-eq 'arguments'){'--custom'}else{''}
        $working=if($mode-eq 'directory'){$root}else{$folder}
        $icon=if($mode-eq 'icon'){'custom,0'}elseif($mode-eq 'menu'){$target+', 0'}else{$target+',0'}
        $key=if($mode-eq 'hotkey'){'ALT+H'}else{''}
        $style=if($mode-eq 'style'){7}else{1}
        if($mode-eq 'target'){$target=Join-Path $root 'other.exe'}
        [GeaUpdate.ShortcutDetails]::new($target,$argsText,$working,$icon,$note,$key,$style)
    }
    $events=[Collections.Generic.List[string]]::new()
    $record=[Action[string]]{param($eventText)$events.Add($eventText)}
    function CaptureLegacy { [GeaUpdate.InstallShortcuts]::CaptureLegacy($old,$description,$desktop,$menu,$record,$state,$reader) }
    function PublishLegacy { [GeaUpdate.InstallShortcuts]::Ensure($source,$desktop,$menu,$record,$state,$reader) }
    [IO.File]::WriteAllText($source,'current')
    [IO.File]::WriteAllText($start,'menu')
    foreach($custom in 'target','arguments','directory','icon','description','hotkey','style'){
        [IO.File]::WriteAllText($desk,$custom)
        if((CaptureLegacy) -or [IO.File]::ReadAllText($desk)-ne $custom -or [IO.File]::ReadAllText($start)-ne 'menu'){throw 'A custom or unrelated shortcut must remain untouched'}
    }
    [IO.File]::WriteAllText($desk,'desktop')
    if(!(CaptureLegacy) -or !(CaptureLegacy)){throw ('Exact registered NSIS desktop and menu were not pinned before cleanup '+($events -join ' '))}
    [IO.File]::WriteAllText($desk,'changed-binary')
    if((CaptureLegacy) -or (PublishLegacy) -or [IO.File]::ReadAllText($desk)-ne 'changed-binary'){throw 'A changed old shortcut must not be reclassified or overwritten'}
    [IO.File]::WriteAllText($desk,'desktop')
    if(!(PublishLegacy) -or !(PublishLegacy) -or [IO.File]::ReadAllText($desk)-ne 'current' -or [IO.File]::ReadAllText($start)-ne 'current'){throw 'Both original shortcuts must migrate and permit a second recovery pass'}
    if(@(Get-ChildItem -LiteralPath $state -Recurse -Filter '*.lnk').Count-ne 2){throw 'Repeated publish must retain exactly the two original shortcuts'}
    if(($events -join ' ')-match '[:\\/]|--custom|Electron desktop'){throw 'Raw link details leaked'}
    $priorState=Join-Path $root 'prior-repair'
    [IO.File]::WriteAllText($desk,'invalid')
    $events.Clear()
    if([GeaUpdate.InstallShortcuts]::Ensure($source,$desktop,$menu,$record,$priorState,$reader)) {throw 'Expected conflict with an unowned desk link'}
    if(@(Get-ChildItem -LiteralPath $priorState -Recurse -File -Filter identity).Count-ne 1){throw 'Independent menu publication did not persist ownership'}
    [IO.File]::WriteAllText($desk,'desktop')
    [IO.File]::WriteAllText($start,'menu')
    $events.Clear()
    if([GeaUpdate.InstallShortcuts]::CaptureLegacy($old,$description,$desktop,$menu,$record,$priorState,$reader) -or
       $events-notcontains 'shortcut menu failed ownership-conflict' -or [IO.File]::ReadAllText($start)-ne 'menu') {throw 'A stale new-target ownership record must reject the old link'}
    $events.Add('shortcut menu failed ownership-conflict raw')
    if((Get-GeaShortcutFailure)-cne 'menu-failed-ownership-conflict'){throw 'Stale ownership failure classification mismatch'}
    $events.Clear()
    $events.Add('shortcut desktop legacy-conflict description raw')
    if((Get-GeaShortcutFailure)-cne 'unclassified'){throw 'Unrecognized shortcut events leaked'}
    Write-Output 'PASS partial repair establishes menu ownership and stale state rejects a different old link'
    Write-Output 'PASS original NSIS shortcut defaults, seven customized fields, changed bytes, two backups and repeated publication'
} finally { [IO.Directory]::Delete($root,$true) }
if ($IsWindows) {
    $root = [IO.Directory]::CreateTempSubdirectory('gea-real-shortcut-').FullName
    $shell = New-Object -ComObject WScript.Shell
    try {
        $desktop = Join-Path $root 'Desktop with spaces'
        $menu = Join-Path $root 'Programs'
        $state = Join-Path $root 'ownership'
        $source = Join-Path $root 'source.lnk'
        $null = New-Item -ItemType Directory -Path $desktop,$menu
        $target = Join-Path $root 'Old installation\GEA Desktop.exe'
        $newTarget = Join-Path $root 'New installation with spaces\GEA Desktop.exe'
        $null = New-Item -ItemType Directory -Path (Split-Path $target),(Split-Path $newTarget)
        Copy-Item -LiteralPath (Join-Path $env:SystemRoot 'System32\cmd.exe') -Destination $target
        Copy-Item -LiteralPath $target -Destination $newTarget
        $link = $shell.CreateShortcut($source)
        $link.TargetPath = $target
        $link.Save()
        $events = [Collections.Generic.List[string]]::new()
        $record = [Action[string]]{ param($eventText) $events.Add($eventText) }
        function RepairReal { [GeaUpdate.InstallShortcuts]::Ensure($source, $desktop, $menu, $record, $state) }
        if (!(RepairReal)) { throw 'Real links not created' }
        $links = @((Join-Path $desktop 'Synear GEA.lnk'),(Join-Path $menu 'Synear GEA.lnk'))
        foreach ($path in $links) {
            $other = if ($path -eq $links[0]) { $links[1] } else { $links[0] }
            $otherHash = (Get-FileHash -LiteralPath $other).Hash
            foreach ($damage in '', 'nonempty invalid link') {
                [IO.File]::WriteAllText($path, $damage)
                if (!(RepairReal) -or $shell.CreateShortcut($path).TargetPath -ne $target) { throw 'Real damaged owned link not repaired' }
                if ((Get-FileHash -LiteralPath $other).Hash -ne $otherHash) { throw 'Other entry damaged' }
            }
            $original = [IO.File]::ReadAllBytes($path)
            $custom = $shell.CreateShortcut($path)
            $custom.Arguments = '/c exit 0'
            $custom.WorkingDirectory = $root
            $custom.Description = 'user description'
            $custom.Hotkey = 'CTRL+ALT+G'
            $custom.WindowStyle = 7
            $custom.Save()
            $hash = (Get-FileHash -LiteralPath $path).Hash
            if (!(RepairReal) -or (Get-FileHash -LiteralPath $path).Hash -ne $hash) { throw 'Real custom properties overwritten' }
            [IO.File]::WriteAllBytes($path, $original)
            $lock = [IO.File]::Open($path, 'Open', 'ReadWrite', 'None')
            try { if (RepairReal) { throw 'Locked shortcut falsely accepted' } } finally { $lock.Dispose() }
            if (!(RepairReal)) { throw 'Retry after lock release failed' }
        }
        $link = $shell.CreateShortcut($source)
        $link.TargetPath = $newTarget
        $link.Save()
        if (!(RepairReal)) { throw 'Real registered path migration failed' }
        foreach ($path in $links) {
            if ($shell.CreateShortcut($path).TargetPath -ne $newTarget) { throw 'Real link retained wrong target' }
        }
        $customName = Join-Path $desktop 'My GEA.lnk'
        Copy-Item -LiteralPath $source -Destination $customName
        $hash = (Get-FileHash -LiteralPath $customName).Hash
        if (!(RepairReal) -or (Get-FileHash -LiteralPath $customName).Hash -ne $hash) { throw 'Custom name changed' }
        [IO.Directory]::Delete($state, $true)
        [IO.File]::WriteAllText($links[0], 'unknown ordinary file')
        if ((RepairReal) -or [IO.File]::ReadAllText($links[0]) -ne 'unknown ordinary file') { throw 'Unowned file changed' }
        function Assert-GeaComFields($Path,$ExpectedTarget,$ExpectedDescription,$Role) {
            $item=$shell.CreateShortcut($Path)
            try {
                $checks=[ordered]@{
                    target=($item.TargetPath-ieq $ExpectedTarget)
                    arguments=[string]::IsNullOrEmpty($item.Arguments)
                    directory=(([string]$item.WorkingDirectory).TrimEnd('\')-ieq (Split-Path $ExpectedTarget))
                    icon=($item.IconLocation-in @(($ExpectedTarget+',0'),($ExpectedTarget+', 0')))
                    description=([string]$item.Description-ceq $ExpectedDescription)
                    hotkey=[string]::IsNullOrEmpty($item.Hotkey)
                    style=($item.WindowStyle-eq 1)
                }
                $failed=@($checks.Keys|Where-Object {!$checks[$_]})
                if($failed.Count){throw ('COM field mismatch '+$Role+' '+($failed -join ','))}
            } finally { $null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($item) }
        }
        $oldDir=Split-Path $target
        $newDir=Split-Path $newTarget
        $migrationRoot=Join-Path $root 'independent-legacy'
        $legacyDesktop=Join-Path $migrationRoot 'Desktop'
        $legacyMenu=Join-Path $migrationRoot 'Programs'
        $legacyState=Join-Path $migrationRoot 'ownership'
        $null=New-Item -ItemType Directory -Path $legacyDesktop,$legacyMenu -Force
        if(Test-Path -LiteralPath $legacyState){throw 'Unexpected legacy test ownership'}
        $oldTemplate=Join-Path $migrationRoot 'original.lnk'
        $legacy=$shell.CreateShortcut($oldTemplate)
        $legacy.TargetPath=$target
        $legacy.WorkingDirectory=$oldDir
        $legacy.IconLocation=$target+',0'
        $legacy.Description=$description
        $legacy.Save()
        $null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($legacy)
        Assert-GeaComFields $oldTemplate $target $description 'original'
        $originalDigest=(Get-FileHash -LiteralPath $oldTemplate).Hash
        $entries=@{desktop=(Join-Path $legacyDesktop 'Synear GEA.lnk');menu=(Join-Path $legacyMenu 'Synear GEA.lnk')}
        foreach($role in $entries.Keys) {
            Copy-Item -LiteralPath $oldTemplate -Destination $entries[$role]
            Assert-GeaComFields $entries[$role] $target $description $role
        }
        $events.Clear()
        if(![GeaUpdate.InstallShortcuts]::CaptureLegacy($oldDir,'',$legacyDesktop,$legacyMenu,$record,$legacyState)){throw ('Legacy capture failed '+(Get-GeaShortcutFailure))}
        if($events-notcontains 'shortcut menu legacy verified' -or $events-notcontains 'shortcut desktop legacy verified') {throw 'Unverified legacy entry'}
        $saved=@{}
        foreach($phase in 'inner','outer') {
            $template=Join-Path $migrationRoot ($phase+'.lnk')
            $temporary=$shell.CreateShortcut($template)
            $temporary.TargetPath=if($phase-eq 'inner'){$newTarget}else{$target}
            $temporary.WorkingDirectory=Split-Path $temporary.TargetPath
            $temporary.Save()
            $null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($temporary)
            $events.Clear()
            if(![GeaUpdate.InstallShortcuts]::Relocate($template,$oldDir,$newDir,$legacyDesktop,$legacyMenu,$record,$legacyState)){throw ('Legacy publish failed '+$phase+' '+(Get-GeaShortcutFailure))}
            foreach($role in $entries.Keys) {
                Assert-GeaComFields $entries[$role] $newTarget '' $role
                $digest=(Get-FileHash -LiteralPath $entries[$role]).Hash
                if($phase-eq 'outer' -and $saved[$role]-ne $digest){throw ('Duplicate publication changed '+$role)}
                $saved[$role]=$digest
            }
        }
        $backups=@(Get-ChildItem -LiteralPath $legacyState -Filter '*.lnk' -File -Recurse)
        if($backups.Count-ne 2 -or @($backups|Where-Object {(Get-FileHash -LiteralPath $_.FullName).Hash-ne $originalDigest}).Count -or
           (Get-FileHash -LiteralPath $oldTemplate).Hash-ne $originalDigest){throw 'Original COM shortcut backups changed'}
        Write-Output 'windows-real-lnk passed (COM targets, properties, repair, lock, migration; no GEA launch)'
    } finally {
        [Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell) | Out-Null
        [IO.Directory]::Delete($root, $true)
    }
} else { Write-Output 'windows-real-lnk not-run (requires Windows COM; not GEA window/Host proof)' }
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
