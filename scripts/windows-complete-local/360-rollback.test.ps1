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
    $digest = [GeaUpdate.RollbackFiles]::Save($dir, $backup, $scope, [long]::MaxValue)
    if ($digest -ne (Get-FileHash $backup).Hash) { throw 'Backup identity' }
    $installed = '0.2.0-rc.2.20261215.922'
    $marker = @($installed, $dir, 'previous', '', [guid]::NewGuid().ToString('N'), $digest,
        (Get-FileHash $exe).Hash.ToLowerInvariant(), (Get-FileHash $asar).Hash.ToLowerInvariant())
    [GeaUpdate.RollbackFiles]::VerifyPriorCommit($marker, $dir, $dir, $installed, $backup)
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
