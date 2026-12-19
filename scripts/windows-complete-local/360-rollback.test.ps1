$ErrorActionPreference = 'Stop'
if ($IsWindows) {
    node --test "$PSScriptRoot/windows-update.test.mjs"
    if ($LASTEXITCODE) { throw 'Recovery helper compiler or update contract failed' }
}
Add-Type -Path (Join-Path $PSScriptRoot '../../desktop/build/RollbackFiles.cs') -CompilerOptions '/langversion:5'
$homeDir = [IO.Directory]::CreateTempSubdirectory('gea-restore-').FullName
function Refused([scriptblock]$attempt) {
    try { & $attempt } catch { return }
    throw 'Unsafe operation succeeded'
}
$redirect = $null
$failed = $false
try {
    $dir = Join-Path $homeDir 'GEA'
    $exe = Join-Path $dir 'GEA Desktop.exe'
    $asar = Join-Path $dir 'resources/app.asar'
    $backup = Join-Path $homeDir 'prior.zip'
    $draft = Join-Path $dir 'draft.txt'
    $null = New-Item -ItemType Directory -Path (Split-Path $asar)
    [IO.File]::WriteAllText($exe, 'old')
    [IO.File]::WriteAllText($asar, 'original')
    [IO.File]::WriteAllText($draft, 'draft')
    $manifest = [Collections.Generic.Dictionary[string,string]]::new()
    $manifest.Add('GEA Desktop.exe', (Get-FileHash $exe).Hash.ToLowerInvariant())
    $manifest.Add([IO.Path]::Combine('resources','app.asar'), (Get-FileHash $asar).Hash.ToLowerInvariant())
    $oldOnly = Join-Path $dir 'removed-in-next.dll'
    [IO.File]::WriteAllText($oldOnly, 'old-only')
    $previous = [Collections.Generic.Dictionary[string,string]]::new($manifest)
    $previous.Add('removed-in-next.dll', (Get-FileHash $oldOnly).Hash.ToLowerInvariant())
    $plan = [GeaUpdate.RollbackMarker]::Create('next', $dir, 'old', '', [guid]::NewGuid(), ('a' * 64), $manifest, $previous)
    $scopePath = Join-Path $homeDir 'scope.txt'
    $plan.SaveManifest($scopePath)
    $plan = [GeaUpdate.RollbackMarker]::Parse($plan.Encode())
    $plan.LoadManifest($scopePath)
    [IO.File]::AppendAllText($scopePath, 'changed')
    Refused { $plan.LoadManifest($scopePath) }
    [IO.File]::Delete($scopePath)
    Refused { $plan.LoadManifest($scopePath) }
    $plan.SaveManifest($scopePath)
    $union = $plan.RestoreScope()
    $oldSnapshot = Join-Path $homeDir 'old-only.zip'
    $oldDigest = [GeaUpdate.RollbackFiles]::Save($dir, $oldSnapshot, $union, [long]::MaxValue, [Action[string]]{}, $previous)
    [IO.File]::Delete($oldOnly)
    [GeaUpdate.RollbackFiles]::Restore($dir, $oldSnapshot, $oldDigest, $union, $previous, [Action[string]]{})
    if ([IO.File]::ReadAllText($oldOnly) -ne 'old-only' -or [IO.File]::ReadAllText($draft) -ne 'draft') { throw 'Old-only managed file or draft lost' }
    $library = Join-Path $dir 'runtime.dll'
    $manifest.Add('runtime.dll', (Get-FileHash $draft).Hash.ToLowerInvariant())
    if ([GeaUpdate.RollbackFiles]::Matches($dir, $manifest)) { throw 'Missing runtime accepted' }
    [GeaUpdate.RollbackFiles]::CheckReusable($dir, 'runtime.dll', $manifest['runtime.dll'])
    Refused { [GeaUpdate.RollbackFiles]::CheckReusable($dir, 'runtime.dll', $manifest['runtime.dll'], $true) }
    [IO.File]::WriteAllText($library, 'stale')
    Refused { [GeaUpdate.RollbackFiles]::CheckReusable($dir, 'runtime.dll', $manifest['runtime.dll']) }
    if ([GeaUpdate.RollbackFiles]::Matches($dir, $manifest) -or [IO.File]::ReadAllText($library) -ne 'stale') { throw 'Mismatched runtime accepted or modified' }
    Refused { [GeaUpdate.RollbackFiles]::CheckReusable($dir, 'runtime.dll', $manifest['runtime.dll'], $true) }
    [IO.File]::WriteAllText($library, 'draft')
    [GeaUpdate.RollbackFiles]::CheckReusable($dir, 'runtime.dll', $manifest['runtime.dll'], $true)
    [GeaUpdate.RollbackFiles]::CheckReusable($dir, 'runtime.dll', $manifest['runtime.dll'])
    if (![GeaUpdate.RollbackFiles]::Matches($dir, $manifest)) { throw 'Complete payload rejected' }
    [IO.File]::Delete($library)
    $scope = [Collections.Generic.Dictionary[string,string]]::new()
    $scope.Add('GEA Desktop.exe', '')
    $scope.Add([IO.Path]::Combine('resources','app.asar'), (Get-FileHash $draft).Hash.ToLowerInvariant())
    $scope.Add('missing', '')
    foreach ($unsafe in '../draft.txt', 'resources/../draft.txt', 'ending.', 'trailing ', 'alternate:stream', 'resources//draft.txt') {
        $bad = [Collections.Generic.Dictionary[string,string]]::new()
        $bad.Add($unsafe, '')
        Refused { [GeaUpdate.RollbackFiles]::Save($dir, (Join-Path $homeDir "unsafe-$([guid]::NewGuid()).zip"), $bad, [long]::MaxValue) }
    }
    Refused { [GeaUpdate.RollbackFiles]::Save($dir, $homeDir, $scope, [long]::MaxValue) }
    if ([IO.File]::ReadAllText($exe) -ne 'old') { throw 'Backup failure damaged current version' }
    Refused { [GeaUpdate.RollbackFiles]::Save($dir, $backup, $scope, 1) }
    if ([IO.File]::Exists($backup) -or [IO.File]::ReadAllText($exe) -ne 'old') { throw 'Space preflight changed files' }
    $core = [Collections.Generic.Dictionary[string,string]]::new()
    $core.Add('GEA Desktop.exe', (Get-FileHash $exe).Hash.ToLowerInvariant())
    $late = Join-Path $homeDir 'late.zip'
    $lateChange = [Action[string]]{ param($step) if ($step -eq 'scan') { [IO.File]::WriteAllText($exe, 'later') } }
    Refused { [GeaUpdate.RollbackFiles]::Save($dir, $late, $scope, [long]::MaxValue, $lateChange, $core) }
    if ([IO.File]::ReadAllText($exe) -ne 'later') { throw 'Changed main was not preserved' }
    [IO.File]::Delete($exe)
    $absent = Join-Path $homeDir 'absent.zip'
    Refused { [GeaUpdate.RollbackFiles]::Save($dir, $absent, $scope, [long]::MaxValue, [Action[string]]{}, $core) }
    if ([IO.File]::Exists($exe)) { throw 'Absent file was created during preflight' }
    [IO.File]::WriteAllText($exe, 'old')
    $damaged = Join-Path $homeDir 'damaged.zip'
    $steps = [Collections.Generic.List[string]]::new()
    $interfere = [Action[string]]{
        param($stage)
        $steps.Add($stage)
        if ($stage -eq 'verify') {
            $copy = [IO.Compression.ZipFile]::Open($damaged, [IO.Compression.ZipArchiveMode]::Update)
            try {
                $copy.GetEntry('GEA Desktop.exe').Delete()
                $changed = $copy.CreateEntry('GEA Desktop.exe').Open()
                try { $changed.WriteByte(1) } finally { $changed.Dispose() }
            } finally { $copy.Dispose() }
            $steps.Add('tampered')
        }
    }
    Refused { [GeaUpdate.RollbackFiles]::Save($dir, $damaged, $scope, [long]::MaxValue, $interfere) }
    if ($steps[-1] -ne 'tampered' -or [IO.File]::ReadAllText($exe) -ne 'old') { throw 'Missing archive verification before MSI' }
    $conflict = Join-Path $dir 'first.dll'
    [IO.File]::WriteAllText($conflict, 'prior')
    $ordered = [Collections.Generic.Dictionary[string,string]]::new()
    $ordered.Add('first.dll', '')
    foreach ($name in $scope.Keys) { $ordered.Add($name, $scope[$name]) }
    $independent = Join-Path $homeDir 'independent.zip'
    $saved = [GeaUpdate.RollbackFiles]::Save($dir, $independent, $ordered, [long]::MaxValue)
    [IO.File]::WriteAllText($conflict, 'unrelated')
    [IO.File]::Delete($exe)
    [IO.File]::Delete($asar)
    Refused { [GeaUpdate.RollbackFiles]::Restore($dir, $independent, $saved, $ordered) }
    if (![IO.File]::Exists($exe) -or ![IO.File]::Exists($asar) -or [IO.File]::ReadAllText($exe) -ne 'old' -or
        [IO.File]::ReadAllText($asar) -ne 'original' -or [IO.File]::ReadAllText($conflict) -ne 'unrelated' -or
        (Get-FileHash $independent).Hash -ne $saved) { throw 'Conflict must preserve backup and allow independent core recovery' }
    $errors = [Collections.Generic.List[string]]::new()
    $changedDuringRestore = [Action[string]]{
        param($line)
        $errors.Add($line)
        if ($line -match ' inspect other conflict ') { [IO.File]::WriteAllText($exe, 'independent-change') }
    }
    [IO.File]::Delete($exe)
    Refused { [GeaUpdate.RollbackFiles]::Restore($dir, $independent, $saved, $ordered, $core, $changedDuringRestore) }
    if ($errors.Count -ne 2 -or $errors[0] -notmatch '^legacy-restore-error inspect other conflict hresult -?\d+$' -or
        $errors[1] -notmatch '^legacy-restore-error verify main-exe invalid-data hresult -?\d+$' -or
        [IO.File]::ReadAllText($exe) -ne 'independent-change') { throw 'Late conflict was missed or logged unsafe fields' }
    [IO.File]::WriteAllText($exe, 'old')
    $incomplete = Join-Path $homeDir 'incomplete.zip'
    $subset = [Collections.Generic.Dictionary[string,string]]::new()
    $subset.Add([IO.Path]::Combine('resources','app.asar'), '')
    $partial = [GeaUpdate.RollbackFiles]::Save($dir, $incomplete, $subset, [long]::MaxValue)
    [IO.File]::Delete($asar)
    $errors.Clear()
    $observer = [Action[string]]{ param($line) $errors.Add($line) }
    Refused { [GeaUpdate.RollbackFiles]::Restore($dir, $incomplete, $partial, $scope, $core, $observer) }
    if ([IO.File]::Exists($asar) -or $errors.Count -ne 1 -or
        $errors[0] -notmatch '^legacy-restore-error archive main-exe invalid-data hresult -?\d+$') { throw 'Incomplete archive accepted or failure not classified' }
    [GeaUpdate.RollbackFiles]::Restore($dir, $incomplete, $partial, $scope)
    $digest = [GeaUpdate.RollbackFiles]::Save($dir, $backup, $scope, [long]::MaxValue)
    if ($digest -ne (Get-FileHash $backup).Hash) { throw 'Backup identity' }
    $installed = '0.2.0-rc.2.20261215.922'
    $marker = @($installed, $dir, 'previous', '', [guid]::NewGuid().ToString('N'), $digest,
        (Get-FileHash $exe).Hash.ToLowerInvariant(), (Get-FileHash $asar).Hash.ToLowerInvariant())
    $active = $marker -join '|'
    if ([GeaUpdate.RollbackFiles]::RequiresRestore($active, '') -or
        ![GeaUpdate.RollbackFiles]::RequiresRestore($active, $active)) { throw 'Unexpected recovery decision' }
    Refused { [GeaUpdate.RollbackFiles]::RequiresRestore($active, 'different') }
    Refused { [GeaUpdate.RollbackFiles]::VerifyPriorCommit($marker, $dir, $dir, $installed, $backup) }
    $committed = [Collections.Generic.Dictionary[string,string]]::new()
    $committed.Add('GEA Desktop.exe', (Get-FileHash $exe).Hash.ToLowerInvariant())
    $committed.Add([IO.Path]::Combine('resources','app.asar'), (Get-FileHash $asar).Hash.ToLowerInvariant())
    $committed.Add('removed-in-next.dll', (Get-FileHash $oldOnly).Hash.ToLowerInvariant())
    $fullMarker = [GeaUpdate.RollbackMarker]::Create($installed, $dir, 'previous', '', [guid]::NewGuid(), $digest, $committed, $committed)
    [GeaUpdate.RollbackFiles]::VerifyPriorCommit($fullMarker, $dir, $dir, $installed, $backup)
    [IO.File]::Delete($oldOnly)
    Refused { [GeaUpdate.RollbackFiles]::VerifyPriorCommit($fullMarker, $dir, $dir, $installed, $backup) }
    if ((Get-FileHash $backup).Hash -ne $digest) { throw 'Incomplete prior version lost backup' }
    Refused { [GeaUpdate.RollbackFiles]::VerifyPriorCommit($marker, $dir, $dir, 'previous', $backup) }
    Refused { [GeaUpdate.RollbackFiles]::VerifyPriorCommit($marker, $dir, $homeDir, $installed, $backup) }
    Refused { [GeaUpdate.RollbackFiles]::VerifyPriorCommit($marker[0..5], $dir, $dir, $installed, $backup) }
    foreach ($index in 1,5,6,7) {
        $changed = $marker.Clone()
        $changed[$index] = 'invalid'
        Refused { [GeaUpdate.RollbackFiles]::VerifyPriorCommit($changed, $dir, $dir, $installed, $backup) }
    }
    if ((Get-FileHash $backup).Hash -ne $digest) { throw 'Unconfirmed backup lost' }
    $zip = [IO.Compression.ZipFile]::OpenRead($backup)
    try {
        if ($zip.Entries.Count -ne 2) { throw 'Unexpected backup scope' }
    } finally { $zip.Dispose() }
    [IO.File]::Delete($exe)
    [IO.File]::WriteAllText($asar, 'draft')
    [IO.File]::WriteAllText($draft, 'changed')
    Refused { [GeaUpdate.RollbackFiles]::Restore($dir, $backup, 'invalid', $scope) }
    if ([IO.File]::Exists($exe)) { throw 'Unverified file restored' }
    $interruptions = [Collections.Generic.List[string]]::new()
    $interrupt = [Action[string]]{
        param($phase)
        $interruptions.Add($phase)
        if ($phase -eq $stopAt) { throw 'interrupted' }
    }
    $stopAt = 'staged'
    Refused { [GeaUpdate.RollbackFiles]::Restore($dir, $backup, $digest, $scope, $core, $observer, $interrupt) }
    if (($interruptions -join ',') -ne 'staged' -or [IO.File]::Exists($exe) -or (Get-FileHash $backup).Hash -ne $digest) {
        throw 'Interrupted staging must preserve missing target and verified backup'
    }
    [IO.File]::WriteAllText($asar, 'original')
    $race = [Action[string]]{ param($phase) if ($phase -eq 'publish') { [IO.File]::WriteAllText($exe, 'new owner') } }
    Refused { [GeaUpdate.RollbackFiles]::Restore($dir, $backup, $digest, $scope, $core, $observer, $race) }
    if ([IO.File]::ReadAllText($exe) -ne 'new owner' -or (Get-FileHash $backup).Hash -ne $digest) { throw 'New owner lost at publication' }
    [IO.File]::Delete($exe)
    [GeaUpdate.RollbackFiles]::Restore($dir, $backup, $digest, $scope)
    if ([IO.File]::ReadAllText($exe) -ne 'old') { throw 'Retry did not recover original' }
    [IO.File]::WriteAllText($asar, 'draft')
    if ($IsWindows) {
        $other = Join-Path $homeDir 'linked.txt'
        $null = New-Item -ItemType HardLink -Path $other -Target $asar
        Refused { [GeaUpdate.RollbackFiles]::Restore($dir, $backup, $digest, $scope) }
        if ([IO.File]::ReadAllText($other) -ne 'draft' -or [IO.File]::ReadAllText($asar) -ne 'draft') { throw 'Shared target overwritten' }
        [IO.File]::Delete($other)
        $reader = [IO.File]::Open($asar, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
        try { Refused { [GeaUpdate.RollbackFiles]::Restore($dir, $backup, $digest, $scope) } } finally { $reader.Dispose() }
        if ([IO.File]::ReadAllText($asar) -ne 'draft') { throw 'Occupied target overwritten' }
        $interruptions.Clear()
        Refused { [GeaUpdate.RollbackFiles]::Restore($dir, $backup, $digest, $scope, $core, $observer, $interrupt) }
        if (($interruptions -join ',') -ne 'staged' -or [IO.File]::ReadAllText($asar) -ne 'draft') { throw 'Candidate damaged before publication' }
        $stopAt = 'publish'
        $interruptions.Clear()
        Refused { [GeaUpdate.RollbackFiles]::Restore($dir, $backup, $digest, $scope, $core, $observer, $interrupt) }
        if (($interruptions -join ',') -ne 'staged,publish' -or [IO.File]::Exists($asar) -or (Get-FileHash $backup).Hash -ne $digest) {
            throw 'Interrupted publication must leave a missing, recoverable target'
        }
        [IO.File]::WriteAllText($asar, 'draft')
        $compete = [Action[string]]{ param($phase) if ($phase -eq 'publish') { [IO.File]::WriteAllText($asar, 'independent') } }
        Refused { [GeaUpdate.RollbackFiles]::Restore($dir, $backup, $digest, $scope, $core, $observer, $compete) }
        if ([IO.File]::ReadAllText($asar) -ne 'independent' -or (Get-FileHash $backup).Hash -ne $digest) { throw 'Candidate race overwritten' }
        [IO.File]::Delete($asar)
    } else {
        Refused { [GeaUpdate.RollbackFiles]::Restore($dir, $backup, $digest, $scope) }
        if ([IO.File]::ReadAllText($asar) -ne 'draft') { throw 'Existing data overwritten without Windows handle proof' }
        [IO.File]::Delete($asar)
    }
    [GeaUpdate.RollbackFiles]::Restore($dir, $backup, $digest, $scope)
    [GeaUpdate.RollbackFiles]::Restore($dir, $backup, $digest, $scope)
    if ([IO.File]::ReadAllText($exe) -ne 'old' -or [IO.File]::ReadAllText($asar) -ne 'original' -or [IO.File]::ReadAllText($draft) -ne 'changed') { throw 'Incorrect restoration' }
    [IO.File]::WriteAllText($exe, 'unknown')
    Refused { [GeaUpdate.RollbackFiles]::Restore($dir, $backup, $digest, $scope) }
    if ([IO.File]::ReadAllText($exe) -ne 'unknown' -or (Get-FileHash $backup).Hash -ne $digest) { throw 'Unknown bytes or backup lost' }
    [IO.File]::Delete($exe)
    [IO.Directory]::Move((Split-Path $asar), (Join-Path $homeDir 'external'))
    $linkType = if ($IsWindows) { 'Junction' } else { 'SymbolicLink' }
    $redirect = New-Item -ItemType $linkType -Path (Split-Path $asar) -Target (Join-Path $homeDir 'external')
    Refused { [GeaUpdate.RollbackFiles]::Restore($dir, $backup, $digest, $scope) }
    Refused { [GeaUpdate.RollbackFiles]::Save($dir, (Join-Path $homeDir 'unsafe.zip'), $scope, [long]::MaxValue) }
} catch {
    $failed = $true
    throw
} finally {
    try {
        if ($redirect) {
            [IO.Directory]::Delete($redirect.FullName)
            if ([IO.Directory]::Exists($redirect.FullName) -or [IO.File]::ReadAllText((Join-Path $homeDir 'external/app.asar')) -ne 'original') {
                throw 'Redirect cleanup must detach the link and preserve its target'
            }
        }
        [IO.Directory]::Delete($homeDir, $true)
    } catch {
        if (!$failed) { throw }
        Write-Warning 'Rollback fixture cleanup also failed'
    }
}
$baselineRoot=[IO.Directory]::CreateTempSubdirectory('gea-previous-baseline-').FullName
try {
    $dir=Join-Path $baselineRoot 'installed'
    $null=New-Item -Type Directory (Join-Path $dir 'resources')
    $exe=Join-Path $dir 'GEA Desktop.exe'
    $asar=Join-Path $dir 'resources/app.asar'
    [IO.File]::WriteAllText($exe,'verified predecessor executable')
    [IO.File]::WriteAllText($asar,'verified predecessor archive')
    $previous=[Collections.Generic.Dictionary[string,string]]::new()
    $previous.Add('GEA Desktop.exe',(Get-FileHash $exe).Hash.ToLowerInvariant())
    $previous.Add([IO.Path]::Combine('resources','app.asar'),(Get-FileHash $asar).Hash.ToLowerInvariant())
    $incoming=[Collections.Generic.Dictionary[string,string]]::new()
    $incoming.Add('GEA Desktop.exe',('a'*64))
    $incoming.Add([IO.Path]::Combine('resources','app.asar'),('b'*64))
    $archive=Join-Path $baselineRoot 'previous.zip'
    $digest=[GeaUpdate.RollbackFiles]::Save($dir,$archive,$incoming,[long]::MaxValue,[Action[string]]{},$previous)
    $marker=[GeaUpdate.RollbackMarker]::Create('candidate',$dir,'previous','',[guid]::NewGuid(),$digest,$incoming,$previous)
    $marker.SaveManifest($archive+'.manifest')
    $encoded=$marker.Encode()
    Remove-Item -LiteralPath $exe
    $read=[GeaUpdate.RollbackMarker]::Parse($encoded)
    $baseline=$read.VerifiedPreviousFiles($archive)
    if((Test-Path $exe) -or $baseline['GEA Desktop.exe'] -ne $previous['GEA Desktop.exe']){throw 'Missing live executable lost the verified predecessor identity'}
    [GeaUpdate.RollbackFiles]::Restore($dir,$archive,$digest,$incoming,$baseline,[Action[string]]{})
    if(![GeaUpdate.RollbackFiles]::Matches($dir,$baseline)){throw 'Restored predecessor did not match retained identity'}
    [IO.File]::AppendAllText($archive,'tampered')
    Refused { ([GeaUpdate.RollbackMarker]::Parse($encoded)).VerifiedPreviousFiles($archive) }
    if([IO.File]::ReadAllText($exe) -ne 'verified predecessor executable'){throw 'Baseline validation changed live executable'}
    Write-Host 'PASS predecessor identity comes from verified snapshot despite missing live executable; tampered archive rejected'
} finally { Remove-Item $baselineRoot -Recurse -Force }
