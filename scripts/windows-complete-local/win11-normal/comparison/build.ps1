param($Packages)
$ErrorActionPreference='Stop'
if ($env:GEA_DIRECTORY_STUDY -cne 'true' -or $env:GEA_WINDOWS_SIGNED -cne '0' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_REPOSITORY -ne 'CleverC2200/dsh-gea-plugin' -or $env:GITHUB_REF_NAME -ne 'codex/gea-360-signed-1215') {throw 'isolated-comparison-required'}
$base='0.2.0-rc.2.20261215.'
$media=Join-Path $env:RUNNER_TEMP 'study'
$null=New-Item -ItemType Directory $media
$compiler="$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$fixture=Get-Content fixture.cs -Raw
$fixture=$fixture.Replace((Get-Command node).Source,'C:\Program Files\GEA Study\node.exe').Replace((Join-Path $PWD 'startup-recovery-fixture.cjs'),'C:\Program Files\GEA Study\resume.cjs')
$fixture=$fixture.Replace('        var current=System.Diagnostics.Process.GetCurrentProcess();',@'
        if (!System.IO.File.Exists(System.IO.Path.Combine(Application.StartupPath, "resources", "app.asar"))) Environment.Exit(72);
        if ("@DESKTOP_VERSION@".EndsWith(".914") && System.IO.File.Exists(System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StudyBlock914"))) Environment.Exit(73);
        var current=System.Diagnostics.Process.GetCurrentProcess();
'@)
if(!$fixture.Contains('StudyBlock914') -or !$fixture.Contains('GEA Study\resume.cjs') -or !$fixture.Contains('GEA Study\node.exe')){throw 'fixture-drift'}
$fixture | Set-Content fixture.cs
$all=@{}
foreach($n in 913,914){
    "public sealed class Study$n {}" | Set-Content study.cs
    & $compiler /nologo /target:library /out:payload\study.dll study.cs
    if($LASTEXITCODE){throw 'study-dll'}
    [IO.File]::WriteAllText((Join-Path $PWD 'payload/resources/app.asar'),"study-$n")
    $argList=@($Packages['0.2.0-rc.2.20261211.2'],$Packages['0.2.0-rc.2.20261214.1'])
    if($n -eq 914){$argList+='next'}
    node "$PSScriptRoot/../../resume-check.mjs" @argList
    if($LASTEXITCODE){throw 'package'}
    $folder=if($n -eq 913){'candidate'}else{'successor'}
    $name=if($n -eq 913){'old'}else{'next'}
    $target=Join-Path $media "$n"
    $null=New-Item -ItemType Directory "$target/resources","$media/$name"
    $digests=foreach($file in 'GEA Desktop.exe','resources/app.asar','version','study.dll'){
        Copy-Item -LiteralPath "payload/$file" -Destination "$target/$file"
        '"'+(Get-FileHash "$target/$file").Hash+'"'
    }
    $all[$n]=$digests -join ','
    Copy-Item "$folder/replay.exe" "$media/$name/replay.exe"
    Copy-Item "$folder/Synear-GEA-$base$n.msi" "$media/$name/setup.msi"
}
node "$PSScriptRoot/pause.mjs"
if($LASTEXITCODE){throw 'pause'}
$null=New-Item -ItemType Directory "$media/paused"
Copy-Item successor/replay.exe "$media/paused/replay.exe"
"namespace GeaUpdate { static class Catalog { public static readonly string[] Old = { $($all[913]) }; public static readonly string[] Next = { $($all[914]) }; } }" | Set-Content Catalog.cs
$build=Join-Path $PWD 'gea/desktop/build'
Copy-Item "$PSScriptRoot/channel.cjs","$PSScriptRoot/study.wxs" $media
& $compiler /nologo /target:winexe "/out:$media\Update.exe" (Resolve-Path "$PSScriptRoot/Update.cs").ProviderPath
if($LASTEXITCODE){throw 'engine'}
Push-Location $media
try {
    & "$env:WIX\bin\candle.exe" -nologo study.wxs
    if($LASTEXITCODE){throw 'wix-source'}
    & "$env:WIX\bin\light.exe" -nologo -sval -out study.msi study.wixobj
    if($LASTEXITCODE){throw 'wix-link'}
    Remove-Item study.wxs,study.wixobj,study.wixpdb -ErrorAction SilentlyContinue
}finally{Pop-Location}
node "$media/channel.cjs" catalog
if($LASTEXITCODE){throw 'catalog'}
$key=[Security.Cryptography.RSA]::Create()
try {
    $key.FromXmlString([regex]::Match((Get-Content ChannelKey.cs -Raw),'<RSAKeyValue>.*?</RSAKeyValue>').Value)
    foreach($policy in 'ordinary','required'){
        $parts=[IO.File]::ReadAllText("$media/$policy.txt").Split('|')
        if($parts.Count -ne 6 -or $parts[0] -cne 'study-win11-914' -or $parts[1] -ne '914' -or $parts[2] -cne $policy -or
            $parts[3] -ine (Get-FileHash "$media/Update.exe").Hash -or $parts[4] -ine (Get-FileHash "$media/study.msi").Hash){throw 'catalog-source'}
        $data=[Text.Encoding]::ASCII.GetBytes(($parts[0..4] -join '|'))
        $signature=[Convert]::FromBase64String($parts[5])
        if(!$key.VerifyData($data,$signature,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)){throw 'catalog-invalid'}
        $data[0]=$data[0] -bxor 1
        if($key.VerifyData($data,$signature,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)){throw 'tampering'}
    }
}finally{$key.Dispose()}
$sources=foreach($source in 'Catalog.cs','ChannelKey.cs',"$PSScriptRoot/Channel.cs","$PSScriptRoot/Notice.cs","$PSScriptRoot/Launcher.cs","$build/InstallationReadiness.cs","$build/ReadinessChannel.cs"){
    (Resolve-Path -LiteralPath $source).ProviderPath
}
& $compiler /nologo /target:winexe /r:System.Management.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll "/out:$media\Launcher.exe" @sources
if($LASTEXITCODE){throw 'launcher'}
$runtime=(Get-Command node).Source
if((Get-AuthenticodeSignature $runtime).Status -ne 'Valid'){throw 'node-signature'}
Copy-Item $runtime "$media/node.exe"
Copy-Item "$PSScriptRoot/resume.cjs","gea/desktop/installation-readiness.cjs" $media
$source=Get-Content "$PSScriptRoot/../../resume-check.ps1" -Raw
$lookup=[regex]::Match($source,'(?ms)^function GetMsiProducts .*?^\}').Value
if(!$lookup){throw 'lookup'}
$lookup | Set-Content "$media/products.ps1"
@{head=$env:GITHUB_SHA;run=$env:GITHUB_RUN_ID;attempt=$env:GITHUB_RUN_ATTEMPT} | ConvertTo-Json -Compress | Set-Content "$media/identity.json"
& "$env:WINDIR/System32/tar.exe" -cf "$env:RUNNER_TEMP/gea-updates.tar" -C $media .
if($LASTEXITCODE){throw 'archive'}
