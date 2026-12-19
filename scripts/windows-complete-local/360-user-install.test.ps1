$ErrorActionPreference = 'Stop'
Add-Type -Path (Join-Path $PSScriptRoot '../../desktop/build/UserInstall.cs')
$folder = [IO.Directory]::CreateTempSubdirectory('gea-user-install-').FullName
try {
    $path = Join-Path $folder 'original'
    if (-not [GeaUpdate.UserInstall]::Available($path)) { throw 'Empty independent destination rejected' }
    if ([GeaUpdate.UserInstall]::Available([GeaUpdate.UserInstall]::Destination)) { throw 'Self migration accepted' }
    Write-Output 'independent destination accepted; self migration rejected'
} finally { Remove-Item -LiteralPath $folder -Recurse -Force }
