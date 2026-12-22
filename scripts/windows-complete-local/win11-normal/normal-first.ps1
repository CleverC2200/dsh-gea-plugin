param([string]$MediaRoot)
function Test-GeaWin11BootstrapIdentity {
    param([string]$IdentityName,[string]$MachineName)
    if([string]::IsNullOrEmpty($IdentityName) -or [string]::IsNullOrEmpty($MachineName)) { return $false }
    $parts=$IdentityName.Split([char]'\')
    return $parts.Count-eq 2 -and [string]::Equals($MachineName,'GEA-VM',[StringComparison]::OrdinalIgnoreCase) -and
        [string]::Equals($parts[0],$MachineName,[StringComparison]::OrdinalIgnoreCase) -and
        [string]::Equals($parts[1],'GeaSetup',[StringComparison]::OrdinalIgnoreCase)
}

function Get-GeaWin11UtcStamp {
    param($Value)
    $culture=[Globalization.CultureInfo]::InvariantCulture
    if($Value-is [string]) {
        $Value=[datetime]::ParseExact($Value,'o',$culture,[Globalization.DateTimeStyles]::RoundtripKind)
    }
    if($Value-isnot [datetime] -or $Value.Kind-ne [DateTimeKind]::Utc) { throw 'cold-process-utc-required' }
    return $Value.ToString('o',$culture)
}

function Write-GeaWin11Receipt {
    param($Port,$Receipt)
    $frame='GEA_WIN11_RECEIPT '+($Receipt | ConvertTo-Json -Depth 22 -Compress)+[char]10
    for($offset=0;$offset-lt $frame.Length;$offset+=256) {
        $Port.Write($frame.Substring($offset,[Math]::Min(256,$frame.Length-$offset)))
        $Port.BaseStream.Flush()
        Start-Sleep -Milliseconds 10
    }
}

function New-GeaWin11EarlyReceipt {
    param([Collections.IDictionary]$Manifest)
    if($Manifest.schema-ne 'gea-win11-normal/v1' -or $Manifest.head-cnotmatch '^[a-f0-9]{40}$' -or
        [string]$Manifest.run-notmatch '^[0-9]+$' -or [string]$Manifest.attempt-notmatch '^[0-9]+$' -or
        $Manifest.nonce-cnotmatch '^[a-f0-9]{32}$') { throw 'early-media-header-invalid' }
    return @{schema='gea-win11-early/v1';head=$Manifest.head;run=[string]$Manifest.run;attempt=[string]$Manifest.attempt;nonce=$Manifest.nonce;phase='media';status='failed';reason='guest-preflight-failed';retained=$true;hardwareValidated=$false}
}

function Write-GeaWin11FileStage {
    param([string]$Phase,[string]$Status='running',$Record)
    if(!$script:GeaFileContext) { return }
    $script:GeaFilePhase=$Phase
    $row=@{schema='gea-win11-file-stage/v1';head=$script:GeaFileContext.head;run=$script:GeaFileContext.run;attempt=$script:GeaFileContext.attempt;nonce=$script:GeaFileContext.nonce;phase=$Phase;status=$Status;errorType=$null;errorCode=$null;errorLine=0;errorScript='none'}
    if($Record) {
        $errorObject=$Record.Exception
        while($errorObject.InnerException) { $errorObject=$errorObject.InnerException }
        $type=$errorObject.GetType().Name
        if($type-notin @('IOException','UnauthorizedAccessException','Win32Exception','FileNotFoundException','DirectoryNotFoundException','FileLoadException','BadImageFormatException','DllNotFoundException','MissingMethodException','PlatformNotSupportedException','TypeInitializationException','TypeLoadException','RuntimeException','CommandNotFoundException','PSInvalidOperationException','InvalidOperationException','ObjectDisposedException','SecurityException','JsonException','InvalidDataException')) { $type='OtherException' }
        $row.errorType=$type;$row.errorCode=[int]$errorObject.HResult
        $row.errorLine=[int]$Record.InvocationInfo.ScriptLineNumber
        $name=[IO.Path]::GetFileName($Record.InvocationInfo.ScriptName)
        $row.errorScript=if($name-eq 'normal-first.ps1'){'normal-first'}elseif($name-eq '360-standard-user.ps1'){'standard'}else{'other'}
    }
    [Console]::Out.WriteLine('GEA_WIN11_FILE '+($row|ConvertTo-Json -Compress))
}

if($MyInvocation.InvocationName-eq '.') { return }
$ErrorActionPreference='Stop'
$receipt=@{schema='gea-win11-early/v1';phase='media';status='failed';reason='guest-preflight-failed';retained=$true;hardwareValidated=$false}
$script:GeaFileContext=$null;$script:GeaFilePhase='entry'
try {
    $script:GeaFileContext=New-GeaWin11EarlyReceipt @{schema='gea-win11-normal/v1';head=$env:GEA_BOOT_HEAD;run=$env:GEA_BOOT_RUN;attempt=$env:GEA_BOOT_ATTEMPT;nonce=$env:GEA_BOOT_NONCE}
    $receipt=$script:GeaFileContext
    Write-GeaWin11FileStage 'entry'
    if(!$IsWindows) { throw 'win11-only' }
    if(!$MediaRoot) {
        $media=@([IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType-eq [IO.DriveType]::CDRom -and $_.IsReady -and $_.VolumeLabel-eq 'GEA_WIN11' })
        if($media.Count-ne 1){throw 'dedicated-media-count'}
        $MediaRoot=$media[0].RootDirectory.FullName
    }
    $drive=[IO.DriveInfo]::new([IO.Path]::GetPathRoot([IO.Path]::GetFullPath($MediaRoot)))
    if($drive.DriveType-ne [IO.DriveType]::CDRom -or $drive.VolumeLabel-cne 'GEA_WIN11' -or $drive.DriveFormat-cne 'CDFS' -or $drive.RootDirectory.FullName-ine $MediaRoot) { throw 'readonly-guest-media-required' }
    $mediaManifest=Join-Path $MediaRoot 'manifest.json'
    if((Get-FileHash -LiteralPath $mediaManifest).Hash-ine $env:GEA_BOOT_MEDIA) { throw 'guest-media-binding-mismatch' }
    $inputManifest=Get-Content -LiteralPath $mediaManifest -Raw | ConvertFrom-Json -AsHashtable
    $receipt=New-GeaWin11EarlyReceipt $inputManifest
    Write-GeaWin11FileStage 'media'
    $receipt.phase='os'
    Write-GeaWin11FileStage 'os'
    $os=Get-CimInstance Win32_OperatingSystem
    $computer=Get-CimInstance Win32_ComputerSystem
    if($os.ProductType-ne 1 -or $os.Caption-notmatch 'Windows 11' -or $computer.Name-ne 'GEA-VM' -or $computer.Manufacturer-ne 'QEMU' -or $computer.Model-ne 'GEA-WIN11-NORMAL') { throw 'dedicated-win11-guest-required' }
    $receipt.phase='identity'
    Write-GeaWin11FileStage 'identity'
    $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
    if(!(Test-GeaWin11BootstrapIdentity $identity.Name ([Environment]::MachineName)) -or ![Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'dedicated-bootstrap-required' }
    $receipt.phase='script'
    Write-GeaWin11FileStage 'script'
    $homePath=Join-Path ([Environment]::GetFolderPath('ProgramFiles')) ('GEA Win11-'+$inputManifest.nonce)
    if($PSScriptRoot-ine $homePath -or (Get-Item -LiteralPath $homePath -Force).Attributes-band [IO.FileAttributes]::ReparsePoint) { throw 'script-location-invalid' }
    $guest=@($inputManifest.files | Where-Object role -ceq 'guest')
    if($guest.Count-ne 1 -or $guest[0].path-cne 'normal-first.ps1' -or $PSCommandPath-ine (Join-Path $homePath $guest[0].path) -or
        [IO.FileInfo]::new($PSCommandPath).Length-ne $guest[0].bytes -or (Get-FileHash -LiteralPath $PSCommandPath).Hash-ine $guest[0].sha256) { throw 'guest-script-digest-mismatch' }
    $standard=@($inputManifest.files | Where-Object role -ceq 'standard')
    if($standard.Count-ne 1 -or $standard[0].path-cne '360-standard-user.ps1' -or $standard[0].sha256-cnotmatch '^[a-f0-9]{64}$') { throw 'standard-script-role-invalid' }
    $script=Join-Path $PSScriptRoot '360-standard-user.ps1'
    if((Get-Item -LiteralPath $script -Force).Attributes-band [IO.FileAttributes]::ReparsePoint -or
        [IO.FileInfo]::new($script).Length-ne $standard[0].bytes -or (Get-FileHash -LiteralPath $script).Hash-ine $standard[0].sha256) { throw 'standard-script-digest-mismatch' }
    foreach($file in @($PSCommandPath,$script)) {
        $streams=@(Get-Item -LiteralPath $file -Stream * -ErrorAction Stop)
        if($streams.Count-ne 1 -or $streams[0].Stream-cne ':$DATA') { throw 'script-stream-invalid' }
    }
    try { . $script } catch [System.Management.Automation.PSSecurityException] {
        $kind=if($_.Exception.Message-match 'not digitally signed'){'not digitally signed'}elseif($_.Exception.Message-match 'running scripts is disabled'){'running scripts is disabled'}else{'PSSecurityException'}
        [Console]::Error.WriteLine('360-standard-user.ps1 '+$kind)
        throw
    }
    $receipt.phase='admission'
    Write-GeaWin11FileStage 'admission'
    $admission=Get-GeaWin11MediaAdmission $MediaRoot
    $receipt.phase='prepared'
    Write-GeaWin11FileStage 'prepared'
    $prepared=Get-Content -LiteralPath $admission.roles.metadata -Raw | ConvertFrom-Json -AsHashtable
    if($prepared.sourceTreeSha256-cnotmatch '^[a-f0-9]{64}$' -or $prepared.head-ne $admission.head -or [string]$prepared.run-ne $admission.run -or [string]$prepared.attempt-ne $admission.attempt) { throw 'prepared-source-binding-invalid' }
    $receipt=@{schema='gea-win11-normal-receipt/v1';head=$admission.head;run=$admission.run;attempt=$admission.attempt;nonce=$admission.nonce;vmId=$inputManifest.vmId;mediaSha256=(Get-FileHash $mediaManifest).Hash.ToLowerInvariant();sourceTreeSha256=$prepared.sourceTreeSha256;osBuild=$admission.osBuild;osProductType=1;architecture='x64';hardwareValidated=$true;status='failed';reason='guest-admission-unconfirmed';retained=$true;evidence=$null}
    $parent=Split-Path $admission.caseRoot
    $null=New-Item -ItemType Directory -Path $parent -Force
    $null=Test-GeaStandardPhysicalTree $parent
    Write-GeaWin11FileStage 'case-running'
    $result=Invoke-GeaStandardUserCase -GuestMedia $MediaRoot -SyntheticUser -CaseRoot $admission.caseRoot -OldTarget 'C:\GEA' -CandidateSource $admission.roles.candidate -Manifest $admission.roles.manifest -SeedBaselineSource $admission.roles.baseline -ExpectedVersion $admission.version -DesktopShortcut 'C:\unused-desktop.lnk' -ProgramsShortcut 'C:\unused-programs.lnk' -TimeoutSeconds 240
    Write-GeaWin11FileStage 'case-returned' $(if($result.status-in @('passed','failed')){$result.status}else{'unknown'})
    if($result.status-eq 'passed') { $result.coldReopen.createdUtc=Get-GeaWin11UtcStamp $result.coldReopen.createdUtc }
    $receipt.evidence=Get-GeaStandardPublicEvidence $result
    $receipt.status=if($result.status-eq 'passed'){'passed'}elseif($result.status-eq 'failed'){'failed'}else{'unknown'}
    $receipt.reason=$result.reason
    if($result.status-eq 'passed' -and $result.cleanup.account-eq 'removed' -and !$result.pending.exists) {
        $null=Assert-GeaWin11NormalSuccess $receipt.evidence
        $receipt.reason='cold-window-exit-unconfirmed'
        $process=[Diagnostics.Process]::GetProcessById([int]$result.coldReopen.pid)
        try {
            if((Get-GeaWin11UtcStamp ($process.StartTime.ToUniversalTime()))-cne $result.coldReopen.createdUtc -or
                $process.MainModule.FileName-ine (Join-Path $result.newTarget 'GEA Desktop.exe')) { throw 'cold-window-identity-mismatch' }
            if(!$process.CloseMainWindow() -or !$process.WaitForExit(15000)) { throw 'cold-window-exit-unconfirmed' }
        } finally { $process.Dispose() }
        $receipt.coldClosed=@{pid=$result.coldReopen.pid;createdUtc=$result.coldReopen.createdUtc;normalExit=$true;absent=$true;imageMatched=$true}
        $receipt.reason='normal-guest-complete';$receipt.retained=$false
    }
} catch {
    Write-GeaWin11FileStage $script:GeaFilePhase 'failed' $_
    $receipt.status='failed'
    $receipt.errorType=$_.Exception.GetType().Name
    $receipt.errorCode=$_.Exception.HResult
}
Write-GeaWin11FileStage 'receipt-ready'
Write-GeaWin11FileStage 'serial-open'
$serial=$null
try {
    $serial=[IO.Ports.SerialPort]::new('COM1',115200,[IO.Ports.Parity]::None,8,[IO.Ports.StopBits]::One)
    try {
        $serial.WriteTimeout=3000
        $serial.Open()
        Write-GeaWin11Receipt $serial $receipt
    } finally { $serial.Dispose() }
} catch {
    Write-GeaWin11FileStage 'serial-open' 'failed' $_
    throw
}
Write-GeaWin11FileStage 'serial-sent' 'passed'
