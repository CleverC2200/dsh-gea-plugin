param([ValidateSet('A','B')][string]$Package,[ValidateSet('inputs','guard','install','launch')][string]$Phase)
$Location='fixed'
$Mode='guard'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$entry = (Get-Content "$PSScriptRoot/installer-ab.json" -Raw | ConvertFrom-Json).$Package
$dest = 'D:\GEA'
$parent=Split-Path $dest
$leaf=Split-Path -Leaf $dest
$data = [ordered]@{
    package=$Package; mode=$Mode; image=$env:ImageVersion; sha=$env:GITHUB_SHA
    run=$env:GITHUB_RUN_ID; attempt=$env:GITHUB_RUN_ATTEMPT; destination=$Location
    build=[Environment]::OSVersion.Version.ToString(); time=[DateTime]::UtcNow.ToString('o')
    admin=([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    session=(Get-Process -Id $PID).SessionId; result='incomplete'; events=@()
}
function Save-Stage($stage) {
    $data.stage=$stage
    $data | ConvertTo-Json -Depth 8 | Set-Content "observation.json" -Encoding utf8
    if ($Phase -eq 'install') {
        $data | ConvertTo-Json -Depth 8 | Set-Content "$env:RUNNER_TEMP/record-$stage.tmp" -Encoding utf8
        Move-Item "$env:RUNNER_TEMP/record-$stage.tmp" "$env:RUNNER_TEMP/record-$stage.json" -Force
    }
    Write-Host "$stage $([DateTime]::UtcNow.ToString('o'))"
}
function Read-Identity($file) {
    $sig = Get-AuthenticodeSignature -LiteralPath $file

    $signer=if ($sig.SignerCertificate) { $sig.SignerCertificate.GetNameInfo('SimpleName',$false) } else { '' }
    [ordered]@{sha256=(Get-FileHash -LiteralPath $file).Hash.ToLowerInvariant(); status=[string]$sig.Status; signer=$signer; version=(Get-Item $file).VersionInfo.FileVersion}
}
function Get-Package($id,$url,$hash,$publisher) {
    Save-Stage "fetch-$id"
    $filename=if ($id -eq "guard") { "guard.exe" } else { [IO.Path]::GetFileName($url) }
    $file=Join-Path $env:RUNNER_TEMP $filename
    if (!(Test-Path $file)) { Invoke-WebRequest -Uri $url -OutFile $file -TimeoutSec 220 -MaximumRetryCount 1 -RetryIntervalSec 2 }
    $info=Read-Identity $file
    $data[$id]=$info
    Save-Stage "verify-$id"
    if ($info.sha256 -ne $hash -or $info.status -ne 'Valid' -or $info.signer -notmatch $publisher) { throw 'package identity mismatch' }
    return $file
}
function Test-Guard {
    return [bool]((Get-Process -Name ZhuDongFangYu -ErrorAction SilentlyContinue) -or (Get-Service -Name ZhuDongFangYu -ErrorAction SilentlyContinue | Where-Object Status -eq Running))
}
try {
    if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$entry) { throw 'isolated runner required' }
    $file=Join-Path $env:RUNNER_TEMP $entry.name
    if ($Phase -eq 'inputs') {
        Save-Stage 'preflight'
        if (!$entry -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or (Test-Path $dest) -or (Test-Guard)) { throw 'unexpected initial state' }
        $inputFiles=@(Get-ChildItem "$env:RUNNER_TEMP\candidate" -Recurse -File -Filter $entry.name)
        if ($inputFiles.Count -ne 1) { throw 'expected one fixed candidate' }
        $file=Join-Path $env:RUNNER_TEMP $entry.name
        Copy-Item $inputFiles[0].FullName -Destination $file
        $data.installer=Read-Identity $file
        $data.filename=$entry.name
        $data.source=$entry.source
        if ($data.installer.sha256 -ne $entry.sha -or $data.installer.status -ne 'NotSigned') { throw 'candidate identity mismatch' }
        $list = & 7z l -ba $file
        if ($LASTEXITCODE -or !($list -match 'window-frame\.dll')) { throw 'installer manifest unavailable' }
        $data.nsExec=[bool]($list -match 'nsExec\.dll\s*$')
        if ($data.nsExec -ne ($Package -eq 'A')) { throw 'unexpected installer manifest' }
        Write-Host ('INPUT ' + ($data | ConvertTo-Json -Compress))
        $guard=Get-Package guard 'https://dl.360safe.com/pclianmeng/s/1__3112986__3f7372633d6c6d266c733d6e30663439316433316134__68616f2e3336302e636f6d__0cd1.exe' 'db9420ab547a8e8eaad1c11524325ab2e5d12b442c74b3e99f69a46a59c61373' '^Beijing Qihu Technology'
        Save-Stage 'inputs-verified'
        exit 0
    }
    $data=Get-Content observation.json -Raw | ConvertFrom-Json -AsHashtable
    if ($data.sha -ne $env:GITHUB_SHA -or $data.package -ne $Package -or $data.run -ne $env:GITHUB_RUN_ID -or $data.installer.sha256 -ne $entry.sha) { throw 'wrong checkpoint' }
    if ($Phase -eq 'guard') {
        if ($data.stage -ne 'inputs-verified' -or (Test-Guard)) { throw 'wrong preflight' }
        $guard=Join-Path $env:RUNNER_TEMP 'guard.exe'
        if ((Get-FileHash -LiteralPath $guard).Hash -ne $data.guard.sha256) { throw 'guard input changed' }
        Save-Stage 'install-guard'
        $q=Start-Process $guard -ArgumentList '/S' -PassThru
        if (!$q.WaitForExit(300000) -or $q.ExitCode -notin 0,1) { throw 'guard installation incomplete' }
        $data.guardExit=$q.ExitCode
        for ($i=0;$i -lt 40 -and !(Test-Guard);$i++) { Start-Sleep -Seconds 2 }
        $main=@($env:ProgramFiles,[Environment]::GetEnvironmentVariable('ProgramFiles(x86)')) | ForEach-Object { Join-Path $_ '360\360safe\360safe.exe' } | Where-Object { Test-Path $_ } | Select-Object -First 1
        $data.installedGuard=Read-Identity $main
        if (!(Test-Guard) -or $data.installedGuard.status -ne 'Valid') { throw 'guard verification failed' }
        Save-Stage 'guard-ready'

        if ($data.installedGuard.signer -notmatch '^Beijing Qihu Technology') { throw 'unexpected guard publisher' }
        $data.guardBefore=Test-Guard
        if ($data.guardBefore -ne ($Mode -eq 'guard')) { throw 'guard state change' }
        $data.drivers=@(Get-CimInstance Win32_SystemDriver | Where-Object { $_.Name -match '^(360|QH)' -and $_.State -eq 'Running' } | ForEach-Object Name | Sort-Object)
        if (!$data.drivers.Count) { throw 'guard drivers not ready' }
        Save-Stage 'defense-verified'
        Write-Host ('GUARD ' + ($data | ConvertTo-Json -Compress -Depth 6))
        exit 0
    }
    if ($Phase -eq 'install') {
        if ($data.stage -ne 'defense-verified' -or (Test-Path $dest)) { throw 'wrong installation preflight' }
        if (!(Test-Path $file) -or (Get-FileHash -LiteralPath $file).Hash -ne $entry.sha) { throw 'input missing or changed after guard startup' }
        $data.guardBefore=Test-Guard
        if ($data.guardBefore -ne ($Mode -eq 'guard')) { throw 'guard state change' }
        $data.drivers=@(Get-CimInstance Win32_SystemDriver | Where-Object { $_.Name -match '^(360|QH)' -and $_.State -eq 'Running' } | ForEach-Object Name | Sort-Object)
        if (!$data.drivers.Count) { throw 'guard drivers not ready' }
        . "$PSScriptRoot/installer-comparison.notice.ps1"
        $env:GEA_NOTICE_CHECK='true'
        $job=Start-GeaNoticeObservation
        Start-Sleep -Seconds 3
        $arguments="/S /D=$dest"
        Save-Stage 'install'
        Write-Host ('BASE ' + ($data | ConvertTo-Json -Depth 8 -Compress))
        $start=[DateTime]::UtcNow
        $timer=[Diagnostics.Stopwatch]::StartNew()
        try {
            $proc=Start-Process $file -ArgumentList $arguments -PassThru
        } catch {
            $data.launchMs=$timer.ElapsedMilliseconds
            $data.launchType=$_.Exception.GetType().Name
            $cause=$_.Exception.GetBaseException()
            if ($cause -is [ComponentModel.Win32Exception]) { $data.nativeCode=$cause.NativeErrorCode }
            $data.launchHints=@([regex]::Matches($_.Exception.Message,'(?i)Access (?:is )?denied|canceled|cancelled|timed out|virus|not found|cannot find|blocked|disabled|policy|拒绝访问|已取消') | ForEach-Object Value)
            $data.present=Test-Path $file
            $data.guardAfter=Test-Guard
            if ($job) {
                $data.notices=@(Receive-Job $job -ErrorAction SilentlyContinue | Select-Object timeUtc,pid,labels)
                Remove-Job $job -Force -ErrorAction SilentlyContinue
            }
            $data.result='launch-failed'
            Save-Stage 'launch-failed'
            Write-Host ($data | ConvertTo-Json -Depth 8 -Compress)
            exit 1
        }
        $null=$proc.Handle
        $data.installerPid=$proc.Id
        $data.installStart=$start.ToString("o")
        Save-Stage 'running'
        Write-Host "Installer PID $($proc.Id) after $($timer.ElapsedMilliseconds) ms"
        $next=0
        $last=0
        $observed=@{}
        $staging=$null
        while (!$proc.WaitForExit(250) -and $timer.Elapsed.TotalSeconds -lt 300) {
            if (!$staging) { $staging=Get-ChildItem $parent -Directory -Filter "$leaf.new-*" -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName }
            if ($staging) {
                foreach ($name in 'chrome_200_percent.pak','d3dcompiler_47.dll','dxcompiler.dll','ffmpeg.dll',$entry.app) {
                    if (!$observed[$name] -and [IO.File]::Exists("$staging\$name")) {
                        $observed[$name]=$true
                        $data.events+=@{ms=$timer.ElapsedMilliseconds;present=$name}
                    }
                }
            }
            foreach ($child in (Get-Process -Name 'dsh-7za' -ErrorAction SilentlyContinue)) {
                $key="proc-$($child.Id)"
                if (!$observed[$key]) {
                    $observed[$key]=$true
                    $data.events+=@{ms=$timer.ElapsedMilliseconds;process=$child.ProcessName;id=$child.Id}
                }
            }
            if ($timer.Elapsed.TotalSeconds -ge $next -or $last -ne $data.events.Count) {
                $last=$data.events.Count
                $next=$timer.Elapsed.TotalSeconds+15
                $alerts=if ($job) { @(Receive-Job $job -Keep -ErrorAction SilentlyContinue | Select-Object timeUtc,pid,labels) }
                $point=@{ms=$timer.ElapsedMilliseconds;events=$data.events;alerts=$alerts;active=(Test-Guard)}
                $data.samples=@($alerts)
                $data.elapsed=$point.ms
                $data.active=$point.active
                Save-Stage 'sample'
                Write-Host ('POINT ' + ($point | ConvertTo-Json -Depth 6 -Compress))
            }
        }
        $data.ms=$timer.ElapsedMilliseconds
        $data.exited=$proc.HasExited
        if ($proc.HasExited) { $data.exit=$proc.ExitCode }
        $data.guardAfter=Test-Guard
        Save-Stage 'installed-observation'
        Write-Host ("EXIT " + ($data | ConvertTo-Json -Depth 8 -Compress))
        $data.errors=@()
        foreach ($log in (Get-ChildItem "$env:LOCALAPPDATA\*-updater\installer-logs\extract-failure-*.log" -File -ErrorAction SilentlyContinue | Where-Object LastWriteTimeUtc -ge $start)) {
            foreach ($line in (Get-Content $log.FullName -TotalCount 500)) {
                $hits=@([regex]::Matches($line,'(?i)access (?:is )?denied|拒绝访问|can ?not open output file|无法打开输出文件|[a-z0-9_.-]{1,70}\.dll\s*$|7-Zip exit code [0-9]+|Windows error [0-9]+') | ForEach-Object Value)
                if ($hits.Count) { $data.errors+=@{matches=$hits} }
            }
        }
        foreach ($field in 'app','compiler') {
            $name=if ($field -eq 'app') { $entry.app } else { 'd3dcompiler_47.dll' }
            if (Test-Path "$dest\$name") { $data[$field]=Read-Identity "$dest\$name" }
        }

        $data.result=if (!$data.exited) { 'timeout' } elseif ($null -eq $data.exit -or $data.exit -ne 0) { 'installer-failed' } elseif ($data.app.sha256 -eq $entry.exe -and $data.compiler.sha256 -eq $entry.compiler -and $data.compiler.status -eq 'Valid' -and $data.guardAfter) { 'verified' } else { 'verification-failed' }
        Save-Stage 'install-result'
        Write-Host ('INSTALL-RESULT ' + ($data | ConvertTo-Json -Depth 8 -Compress))
        if ($job) {
            $data.notices=@(Receive-Job $job -ErrorAction SilentlyContinue | Select-Object timeUtc,pid,labels)
            $data.observer=[string]$job.State
            Remove-Job $job -Force -ErrorAction SilentlyContinue
        }
        Save-Stage 'measured'
        Write-Host ('AB-INSTALL ' + ($data | ConvertTo-Json -Depth 8 -Compress))
        if ($data.result -ne 'verified') { exit 1 }
        exit 0
    }
    if ($data.stage -ne 'measured' -or $data.result -ne 'verified' -or !(Test-Guard)) { throw 'first launch precondition failed' }
    if ((Get-FileHash -LiteralPath (Join-Path $dest $entry.app)).Hash -ne $entry.exe) { throw 'unexpected installed application' }
    if ($data.result -eq 'verified') {
        try {
            $application=Join-Path $dest $entry.app
            $data.windowSeen=$false
            $app=Start-Process $application -WorkingDirectory $dest -PassThru
            $data.launchPid=$app.Id
            for ($i=0;$i -lt 60;$i++) {
                Start-Sleep -Seconds 1
                $windows=@(Get-Process -Name 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $application -and $_.MainWindowHandle -ne 0 })
                if ($windows.Count) {
                    $data.windowSeen=$true
                    $data.windowSeconds=$i+1
                    Start-Sleep -Seconds 10
                    $data.windowStillOpen=[bool](Get-Process -Name 'GEA Desktop' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $application -and $_.MainWindowHandle -ne 0 -and $_.Responding })
                    break
                }
            }
        } catch { $data.appError=$_.Exception.GetBaseException().GetType().Name }
    }
    $data.guardFinal=Test-Guard
    Save-Stage 'complete'
    Write-Host ('AB-RESULT ' + ($data | ConvertTo-Json -Depth 8 -Compress))
    if ($data.result -ne 'verified' -or !$data.windowStillOpen -or !$data.guardFinal) { exit 1 }
    exit 0
} catch {
    $data.errorType=$_.Exception.GetType().Name
    $data.line=$_.InvocationInfo.ScriptLineNumber
    $data.hresult=$_.Exception.HResult
    Save-Stage $data.stage
    Write-Host ($data | ConvertTo-Json -Depth 8 -Compress)
    exit 1
}
