$ErrorActionPreference='Stop'
if(!$IsWindows -or $env:GEA_WIN11_ONLY -ne 'true' -or $env:GEA_FRESH_1618 -ne 'true' -or $env:GEA_WINDOWS_SIGNED -ne '0' -or
    $env:GITHUB_REPOSITORY -cne 'CleverC2200/dsh-gea-plugin' -or $env:GITHUB_REF_NAME -cne 'codex/gea-360-signed-1215' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_RUN_ATTEMPT -ne '1' -or $env:GITHUB_EVENT_NAME -ne 'workflow_dispatch' -or
    $env:GITHUB_ACTOR -ne 'CleverC2200' -or $env:GITHUB_TRIGGERING_ACTOR -ne 'CleverC2200'){throw 'fresh-only'}
$source='810d5032fb1ea61e84c1d72193a1a49de5d79139'
$artifact='17403846596'
$digest='bd4c57aac9a4ac24eed3d25793b5c667094226954b5f0854d00109b7f5991954'
$helper='dd1978d6b57f6331131c5a47102abb5913b7bff4'
git -C gea merge-base --is-ancestor $source $helper
if($LASTEXITCODE){throw 'payload-origin'}
git -C gea merge-base --is-ancestor $helper $env:GITHUB_SHA
if($LASTEXITCODE){throw 'source'}
$scope=@('src','desktop','package.json','pnpm-lock.yaml','scripts/windows-complete-local',':!scripts/windows-complete-local/win11-normal')
$changes=@(git -C gea diff --name-only $source $helper -- @scope)
$expected=@('desktop/build/InstallationReadiness.cs','desktop/build/ReadinessChannel.cs','desktop/installation-readiness.cjs','desktop/installation-readiness.test.cjs','scripts/windows-complete-local/360-readiness-channel.test.ps1')
if($LASTEXITCODE -or $changes.Count -ne $expected.Count -or (Compare-Object $changes $expected)){throw 'unexpected-delta'}
git -C gea diff --exit-code $helper $env:GITHUB_SHA -- @scope
if($LASTEXITCODE){throw 'product-drift'}
$meta=gh api "repos/$env:GITHUB_REPOSITORY/actions/artifacts/$artifact" | ConvertFrom-Json
if($LASTEXITCODE -or $meta.workflow_run.id -ne 50718326963 -or $meta.workflow_run.head_sha -cne $source -or
    $meta.expired -or $meta.digest -cne "sha256:$digest" -or $meta.size_in_bytes -ne 330638220){throw 'origin'}
gh api "repos/$env:GITHUB_REPOSITORY/actions/artifacts/$artifact/zip" > original.zip
if($LASTEXITCODE -or (Get-FileHash original.zip).Hash -ine $digest){throw 'archive'}
Remove-Item Env:GH_TOKEN
$version='0.2.0-rc.2.20261218.906'
$exe="Synear-GEA-$version-win-x64-complete-local-unsigned.exe"
7z.exe e original.zip -r $exe -y -bso0
if($LASTEXITCODE -or (Get-FileHash $exe).Hash -ine '2d7c093253845a6f845d833185b2f15a936130ae71c47e32c6988328e4339f51'){throw 'exe'}
7z.exe e $exe -r app-64.7z -y -bso0
if($LASTEXITCODE){throw 'nested-archive'}
7z.exe x app-64.7z -opayload -y -bso0
if($LASTEXITCODE){throw 'payload'}
if((Get-FileHash 'payload/GEA Desktop.exe').Hash -ine 'da7ba8d6a764f03fcbddefc537743d336969758120f6084d5e3a6db24f6dd81f' -or
    (Get-FileHash 'payload/resources/app.asar').Hash -ine '352ab76fbce882af1ea1339fef4df4e4c500692596061ceb187caba32d8d1406'){throw 'application'}
$plugin=@(Get-ChildItem payload -Recurse -File -Filter 'cleverc2200-gea-dsh-prototype-0.0.469.tgz')
if($plugin.Count -ne 1 -or (Get-FileHash $plugin[0].FullName).Hash -ine 'b1dd9ecc79700ad2270724e9f657e46d35c49c2e75ece44ff638a100c7514c44'){throw 'plugin'}
(Get-Content runtime/package.json -Raw).Replace('0.2.0-rc.2.20261215.913',$version) | Set-Content runtime/package.json
node "$PSScriptRoot/prepare-fresh.mjs"
if($LASTEXITCODE){throw 'msi-build'}
tar.exe -cf "$env:RUNNER_TEMP/gea-updates.tar" -C fresh next.exe identity.json
if($LASTEXITCODE){throw 'archive-transfer'}
