function Read-GeaCandidate([string]$Target, [string]$Commit, [string]$Run) {
    $build = Get-Content -Raw -LiteralPath (Join-Path $Target 'gea-local/result.json') | ConvertFrom-Json
    $version = $build.packaged.version
    if ($build.status -ne 'packaged-and-runtime-smoke-passed' -or $build.unsigned -ne $true -or $build.publish -ne $false -or
        $Commit -notmatch '^[a-f0-9]{40}$' -or $build.geaSha -ne $Commit -or $build.packaged.geaBrandingCommit -ne $Commit -or
        $Run -notmatch '^\d+$' -or $build.runner.runId -ne $Run -or $build.packaged.dshLocalTestBuild -ne $true -or
        $version -notmatch '^0\.2\.0-rc\.2\.(20261214\.360\d+|20261215\.907)$' -or $build.artifact -ne "Synear-GEA-$version-win-x64-complete-local-unsigned.exe" -or
        $build.executable.sha256 -notmatch '^[a-f0-9]{64}$' -or $build.appAsar.sha256 -notmatch '^[a-f0-9]{64}$') { throw 'invalid-candidate-build' }
    $path = Join-Path $Target "unsigned-artifacts/$($build.artifact)"
    if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $build.sha256) { throw 'invalid-candidate-build' }
    return @{ path = $path; version = $version; sha256 = $build.sha256; exeHash = $build.executable.sha256; asarHash = $build.appAsar.sha256 }
}

function Get-GeaCandidateLayout {
    $root = Join-Path $env:APPDATA 'Synear GEA\DSH'
    $modules = Join-Path $root 'profiles\desktop\node_modules'
    $layout = @{ seed = Get-GeaSeedObservation; pnpm = Get-GeaPnpmObservation $root; modules = 'unknown' }
    try {
        $entry = Get-Item -LiteralPath $modules -Force
        if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { $layout.modules = 'linked' }
        elseif ($entry.PSIsContainer) {
            $layout.modules = 'directory'
            $layout.linkedDirectories = @(Get-ChildItem -LiteralPath $modules -Recurse -Directory -Force -Attributes ReparsePoint -ErrorAction Stop).Count
        }
    } catch { $layout.modules = 'unknown' }
    return $layout
}
