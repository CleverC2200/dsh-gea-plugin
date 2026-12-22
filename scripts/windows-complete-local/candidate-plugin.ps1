$ErrorActionPreference='Stop'
$unsigned=$env:GITHUB_JOB -eq 'windows-complete-package' -and $env:GEA_WINDOWS_SIGNED -eq '0'
$nsis=$env:GEA_CANDIDATE_FORMAT -ceq 'nsis-b' -and $env:GEA_MSI_UPDATE -ceq 'false' -and !$env:GEA_NEXT_VERSION
$pair=$env:GEA_CANDIDATE_FORMAT -ceq 'msi-pair' -and $env:GEA_MSI_UPDATE -ceq 'true' -and $env:GEA_NEXT_VERSION -ceq '0.2.0-rc.2.20261218.906'
$signing=$env:GITHUB_JOB -eq 'windows-candidate' -and $env:GEA_WINDOWS_SIGNED -eq '1' -and ($nsis -or $pair)
if((!$unsigned -and !$signing) -or $env:GITHUB_REPOSITORY -cne 'CleverC2200/dsh-gea-plugin' -or
    $env:GITHUB_REF_NAME -cne 'codex/gea-360-signed-1215' -or $env:GITHUB_EVENT_NAME -cne 'workflow_dispatch' -or
    $env:GITHUB_ACTOR -cne 'CleverC2200' -or $env:GITHUB_TRIGGERING_ACTOR -cne 'CleverC2200' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_RUN_ATTEMPT -ne '1'){throw 'isolated-candidate-required'}
$work=Join-Path $env:RUNNER_TEMP 'candidate-checkout'
git -c core.autocrlf=false worktree add --detach $work $env:GITHUB_SHA
if ($LASTEXITCODE) { throw 'candidate-checkout-failed' }
Push-Location $work
try {
  corepack pnpm install --frozen-lockfile --ignore-scripts
  if ($LASTEXITCODE) { exit $LASTEXITCODE }
  node scripts/generate-plugin-package-version.mjs --check
  if ($LASTEXITCODE) { exit $LASTEXITCODE }
  node scripts/build.mjs
  if ($LASTEXITCODE) { exit $LASTEXITCODE }
  $inputPath = Join-Path $env:RUNNER_TEMP 'gea-desktop-input.json'
  $fixed = Get-Content scripts/windows-complete-local/360-candidate.json -Raw | ConvertFrom-Json
  $fixed | Add-Member -NotePropertyName geaSourceSha -NotePropertyValue $env:GITHUB_SHA
  if ($unsigned -or $nsis) { $fixed.desktopVersion='0.2.0-rc.2.20261218.906' }
  if ($unsigned) {
    $request=$env:DESKTOP_INPUT_JSON | ConvertFrom-Json
    if (($request | ConvertTo-Json -Depth 12 -Compress) -cne ($fixed | ConvertTo-Json -Depth 12 -Compress)) {throw 'unexpected-candidate-input'}
  } else {
    $feed = Invoke-RestMethod -Uri 'https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/electron/win-x64-certum/nightly.yml' -TimeoutSec 30
    if ([string]$feed -notmatch '(?m)^version: 0\.2\.0-rc\.2\.20261214\.1\s*$' -or !([string]$feed).Contains('ktuVM8DxBOnFQcAJFYilx9ovb/5i3/4zvZ2l7QYp1SPXDWWNFzLEoE6zOojEXNeUMhIJXO5ZrxYQXRyPQ9FjuA==')) { throw 'published-baseline-changed' }
  }
  $fixed | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $inputPath -Encoding utf8
  node scripts/windows-complete-local/input.mjs --input $inputPath --source-sha $env:GITHUB_SHA
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  $versions = @{'@changfenhuang/dsh-genui'='0.11.3';'dsh-better-sidebar'='0.24.1'}
  foreach ($pkg in $fixed.seed.packages) { $versions[$pkg.name]=$pkg.version }
  $versions['@cleverc2200/gea-dsh-prototype']=(Get-Content package.json -Raw | ConvertFrom-Json).version
  $versions | ConvertTo-Json | Set-Content "$env:RUNNER_TEMP/versions.json" -Encoding utf8
  node scripts/prepare-package.mjs --versions "$env:RUNNER_TEMP/versions.json" --destination "$env:RUNNER_TEMP/plugin" --pnpm node_modules/pnpm/bin/pnpm.mjs
  if ($LASTEXITCODE) { exit $LASTEXITCODE }
  $packed = node scripts/package.mjs --input "$env:RUNNER_TEMP/plugin" --destination "$env:RUNNER_TEMP/candidate-plugin" | ConvertFrom-Json
  if ($LASTEXITCODE -or $packed.sha256 -cnotmatch '^[a-f0-9]{64}$') { throw 'candidate-package-failed' }
  git diff --exit-code --no-ext-diff --quiet HEAD
  if ($LASTEXITCODE) { throw 'candidate-tracked-source-changed' }
} finally {
  Pop-Location
}
New-Item -ItemType Junction -Path node_modules -Target "$work/node_modules" | Out-Null
Copy-Item "$work/lib" -Destination lib -Recurse
$changed=git status --porcelain
if ($LASTEXITCODE -or $changed) { throw 'candidate-original-checkout-changed' }
if ($signing -and $packed.sha256 -cne $env:GEA_VERIFIED_PLUGIN_SHA256) {throw 'unsigned-candidate-plugin-mismatch'}
"GEA_CANDIDATE_PLUGIN_SHA256=$($packed.sha256)" >> $env:GITHUB_ENV
"DSH_DESKTOP_BUILD_VERSION=$($fixed.desktopVersion)" | Out-File -Append -FilePath $env:GITHUB_ENV
"GEA_DESKTOP_INPUT=$inputPath" | Out-File -Append -FilePath $env:GITHUB_ENV
