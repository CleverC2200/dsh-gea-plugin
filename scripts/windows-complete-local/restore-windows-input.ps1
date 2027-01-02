param([string]$InputRoot, [string]$CoreHead, [string]$Destination = 'core')
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath $InputRoot).Path
git clone -c core.longpaths=true -c core.autocrlf=false -q --no-checkout "$root/core.bundle" $Destination
if ($LASTEXITCODE) { throw 'CORE_BUNDLE_REQUIRED' }
git -C $Destination -c core.longpaths=true -c core.autocrlf=false checkout -q --detach $CoreHead
if ($LASTEXITCODE) { throw 'CORE_CHECKOUT_FAILED' }
$rows = Get-Content -Raw "$PSScriptRoot/windows-04-native.json" | ConvertFrom-Json
$dest = Join-Path $Destination 'packages/computer-use/cua-windows/native/bin/win-x64'
foreach ($row in $rows) {
  $rel = ($row.path -split 'win-x64/')[1]
  $file = Join-Path $dest $rel
  New-Item -ItemType Directory -Force -Path (Split-Path $file) | Out-Null
  Copy-Item -LiteralPath "$root/native/$rel" -Destination $file
  if ((Get-FileHash -LiteralPath $file).Hash -ne $row.sha256) { throw 'Native archive mismatch' }
}
"DSH_DESKTOP_UPDATE_CHANNEL=stable" | Out-File -FilePath $env:GITHUB_ENV -Encoding utf8 -Append
