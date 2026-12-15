$ErrorActionPreference='Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$IsWindows -or $env:GITHUB_REF_NAME -ne 'codex/gea-interrupt-20261215') { throw 'Dedicated Windows runner required' }
$dest='D:\GEA'
if (Test-Path $dest) { throw 'Target occupied' }
$main="$dest\GEA Desktop.exe"
$asar="$dest\resources\app.asar"
$log=Join-Path $env:GITHUB_WORKSPACE 'replay.jsonl'
function Record($action,$data) {
    $entry=[ordered]@{time=[datetime]::UtcNow.ToString('o');action=$action;data=$data}
    $line=$entry | ConvertTo-Json -Depth 8 -Compress
    Write-Host $line
    Add-Content -LiteralPath $log -Value $line
}
function Package($version) {
    $row=Get-Content "$PSScriptRoot/windows-predecessors.json" -Raw | ConvertFrom-Json | Where-Object version -eq $version
    if (!$row) {throw 'Missing version'}
    $name="Synear-GEA-$version-win-x64-signed.exe"
    $path=Join-Path $env:RUNNER_TEMP $name
    if (!(Test-Path -LiteralPath $path)) {
        curl.exe --fail --silent --show-error --max-time 240 --retry 2 -o $path "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/raw/$($row.source)/desktop/$name"
        if ($LASTEXITCODE) {throw 'Download failed'}
    }
    if ((Get-FileHash $path).Hash -ne $row.sha256) {throw 'Package identity mismatch'}
    Record package $row
    return $path
}
function State {
    $items=foreach ($d in Get-ChildItem D:\ -Directory -Filter 'GEA*' | Where-Object Name -Match '^GEA($|\.(old|new)-\{)') {
        [ordered]@{name=$d.Name;main=[IO.File]::Exists("$d\GEA Desktop.exe");asar=[IO.File]::Exists("$d\resources\app.asar");tail=[IO.File]::Exists("$d\vulkan-1.dll");uninstaller=[IO.File]::Exists("$d\Uninstall GEA Desktop.exe");license=[IO.File]::Exists("$d\7zip-installer-LICENSE.txt")}
    }
    return @{dirs=@($items);hash=if(Test-Path $asar){(Get-FileHash $asar).Hash};launch=@(Get-Process 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object Path -eq $main).Count}
}
function InstallBase($path) {
    $p=Start-Process -FilePath $path -ArgumentList "/S /D=$dest" -PassThru
    if (!$p.WaitForExit(300000) -or $p.ExitCode -ne 0 -or !(Test-Path $asar)) { throw 'Baseline failed' }
    Record baseline (State)
}
