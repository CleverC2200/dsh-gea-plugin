$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '360-install-watch.ps1')
$temporary = Join-Path ([IO.Path]::GetTempPath()) ('gea-watch-' + [guid]::NewGuid())
$install = Join-Path $temporary 'GEA'
$staging = $install + '.new-{' + [guid]::NewGuid() + '}'
$null = New-Item -ItemType Directory -Path $staging
try {
    $record = @{}
    $watch = Start-GeaInstallWatch $install $record
    if (!$watch) { throw 'Staging directory not observed' }
    Set-Content -LiteralPath "$staging/private.txt" -Value secret
    Set-Content -LiteralPath "$staging/d3dcompiler_47.dll" -Value x
    Start-Sleep -Milliseconds 300
    Remove-Item -LiteralPath "$staging/d3dcompiler_47.dll"
    Start-Sleep -Milliseconds 300
    Stop-GeaInstallWatch $watch $record
    $events = $record.events | Where-Object file -eq 'd3dcompiler_47.dll'
    if ((($events.action | Select-Object -Unique) -join ',') -ne 'Created,Deleted') { throw 'Missing creation or removal evidence' }
    if (($record | ConvertTo-Json -Depth 8) -match 'private|secret|gea-watch-|\.new-') { throw 'Evidence contains raw paths' }
    $compact = $install + '.new-28CDF80A7E368CB7'
    Move-Item -LiteralPath $staging -Destination $compact
    $record = @{}
    $watch = Start-GeaInstallWatch $install $record
    if (!$watch) { throw 'Compact staging directory not observed' }
    Stop-GeaInstallWatch $watch $record
    $notice = @(Get-GeaNoticeLabels @('D:\private\GEA Desktop.exe','360安全卫士','阻止','正在创建 d3dcompiler_47.dll','允许','凭据'))
    if ('compiler' -notin $notice -or 'block' -notin $notice -or 'allow' -notin $notice -or ($notice -join ' ') -match '凭据|private') { throw 'Notice labels invalid' }
} finally {
    Remove-Item -LiteralPath $temporary -Recurse -Force
}
'PASS installer file events and fixed notice labels'
