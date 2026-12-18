param([string]$MediaRoot)
function Test-GeaWin11BootstrapIdentity {
    param([string]$IdentityName,[string]$MachineName)
    if([string]::IsNullOrEmpty($IdentityName) -or [string]::IsNullOrEmpty($MachineName)) { return $false }
    $parts=$IdentityName.Split([char]'\')
    return $parts.Count-eq 2 -and [string]::Equals($MachineName,'GEA-VM',[StringComparison]::OrdinalIgnoreCase) -and
        [string]::Equals($parts[0],$MachineName,[StringComparison]::OrdinalIgnoreCase) -and
        [string]::Equals($parts[1],'GeaSetup',[StringComparison]::OrdinalIgnoreCase)
}

function New-GeaWin11EarlyReceipt {
    param([Collections.IDictionary]$Manifest)
    if($Manifest.schema-ne 'gea-win11-normal/v1' -or $Manifest.head-cnotmatch '^[a-f0-9]{40}$' -or
        [string]$Manifest.run-notmatch '^[0-9]+$' -or [string]$Manifest.attempt-notmatch '^[0-9]+$' -or
        $Manifest.nonce-cnotmatch '^[a-f0-9]{32}$') { throw 'early-media-header-invalid' }
    return @{schema='gea-win11-early/v1';head=$Manifest.head;run=[string]$Manifest.run;attempt=[string]$Manifest.attempt;nonce=$Manifest.nonce;phase='media';status='failed';reason='guest-preflight-failed';retained=$true;hardwareValidated=$false}
}

if($MyInvocation.InvocationName-eq '.') { return }
$ErrorActionPreference='Stop'
$receipt=@{schema='gea-win11-early/v1';phase='media';status='failed';reason='guest-preflight-failed';retained=$true;hardwareValidated=$false}
$shutdown=$false
try {
    if(!$IsWindows) { throw 'win11-only' }
    if(!$MediaRoot) {
        $media=@([IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType-eq [IO.DriveType]::CDRom -and $_.IsReady -and $_.VolumeLabel-eq 'GEA_WIN11' })
        if($media.Count-ne 1){throw 'dedicated-media-count'}
        $MediaRoot=$media[0].RootDirectory.FullName
    }
    $drive=[IO.DriveInfo]::new([IO.Path]::GetPathRoot([IO.Path]::GetFullPath($MediaRoot)))
    if($drive.DriveType-ne [IO.DriveType]::CDRom -or $drive.VolumeLabel-ne 'GEA_WIN11') { throw 'readonly-guest-media-required' }
    $mediaManifest=Join-Path $MediaRoot 'manifest.json'
    $inputManifest=Get-Content -LiteralPath $mediaManifest -Raw | ConvertFrom-Json -AsHashtable
    $receipt=New-GeaWin11EarlyReceipt $inputManifest
    $receipt.phase='os'
    $os=Get-CimInstance Win32_OperatingSystem
    $computer=Get-CimInstance Win32_ComputerSystem
    if($os.ProductType-ne 1 -or $os.Caption-notmatch 'Windows 11' -or $computer.Name-ne 'GEA-VM' -or $computer.Manufacturer-ne 'QEMU' -or $computer.Model-ne 'GEA-WIN11-NORMAL') { throw 'dedicated-win11-guest-required' }
    $receipt.phase='identity'
    $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
    if(!(Test-GeaWin11BootstrapIdentity $identity.Name ([Environment]::MachineName)) -or ![Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'dedicated-bootstrap-required' }
    $receipt.phase='script'
    $standard=@($inputManifest.files | Where-Object role -eq 'standard')
    if($standard.Count-ne 1 -or $standard[0].path-ne '360-standard-user.ps1' -or $standard[0].sha256-cnotmatch '^[a-f0-9]{64}$') { throw 'standard-script-role-invalid' }
    $script=Join-Path $MediaRoot '360-standard-user.ps1'
    if((Get-FileHash $script).Hash-ine $standard[0].sha256) { throw 'standard-script-digest-mismatch' }
    . $script
    $receipt.phase='admission'
    $admission=Get-GeaWin11MediaAdmission $MediaRoot
    $receipt.phase='prepared'
    $prepared=Get-Content -LiteralPath $admission.roles.metadata -Raw | ConvertFrom-Json -AsHashtable
    if($prepared.sourceTreeSha256-cnotmatch '^[a-f0-9]{64}$' -or $prepared.head-ne $admission.head -or [string]$prepared.run-ne $admission.run -or [string]$prepared.attempt-ne $admission.attempt) { throw 'prepared-source-binding-invalid' }
    $receipt=@{schema='gea-win11-normal-receipt/v1';head=$admission.head;run=$admission.run;attempt=$admission.attempt;nonce=$admission.nonce;vmId=$inputManifest.vmId;mediaSha256=(Get-FileHash $mediaManifest).Hash.ToLowerInvariant();sourceTreeSha256=$prepared.sourceTreeSha256;osBuild=$admission.osBuild;osProductType=1;architecture='x64';hardwareValidated=$true;status='failed';reason='guest-admission-unconfirmed';retained=$true;evidence=$null}
    $parent=Split-Path $admission.caseRoot
    $null=New-Item -ItemType Directory -Path $parent -Force
    $null=Test-GeaStandardPhysicalTree $parent
    $result=Invoke-GeaStandardUserCase -GuestMedia $MediaRoot -SyntheticUser -CaseRoot $admission.caseRoot -OldTarget 'C:\GEA' -CandidateSource $admission.roles.candidate -Manifest $admission.roles.manifest -SeedBaselineSource $admission.roles.baseline -ExpectedVersion $admission.version -DesktopShortcut 'C:\unused-desktop.lnk' -ProgramsShortcut 'C:\unused-programs.lnk' -TimeoutSeconds 240
    $receipt.evidence=Get-GeaStandardPublicEvidence $result
    $receipt.status=if($result.status-eq 'passed'){'passed'}elseif($result.status-eq 'failed'){'failed'}else{'unknown'}
    $receipt.reason=$result.reason
    if($result.status-eq 'passed' -and $result.cleanup.account-eq 'removed' -and !$result.pending.exists) {
        $null=Assert-GeaWin11NormalSuccess $receipt.evidence
        $receipt.reason='cold-window-exit-unconfirmed'
        $process=[Diagnostics.Process]::GetProcessById([int]$result.coldReopen.pid)
        try {
            if($process.StartTime.ToUniversalTime().ToString('o')-cne $result.coldReopen.createdUtc -or
                $process.MainModule.FileName-ine (Join-Path $result.newTarget 'GEA Desktop.exe')) { throw 'cold-window-identity-mismatch' }
            if(!$process.CloseMainWindow() -or !$process.WaitForExit(15000)) { throw 'cold-window-exit-unconfirmed' }
        } finally { $process.Dispose() }
        $receipt.coldClosed=@{pid=$result.coldReopen.pid;createdUtc=$result.coldReopen.createdUtc;normalExit=$true;absent=$true;imageMatched=$true}
        $receipt.reason='normal-guest-complete';$receipt.retained=$false;$shutdown=$true
    }
} catch {
    $receipt.status='failed'
    $receipt.errorType=$_.Exception.GetType().Name
    $receipt.errorCode=$_.Exception.HResult
}
$serial=[IO.Ports.SerialPort]::new('COM1',115200,[IO.Ports.Parity]::None,8,[IO.Ports.StopBits]::One)
try {
    $serial.Open()
    $serial.WriteLine('GEA_WIN11_RECEIPT '+($receipt | ConvertTo-Json -Depth 22 -Compress))
    $serial.BaseStream.Flush()
} finally { $serial.Dispose() }
if($shutdown) { & "$env:SystemRoot\System32\shutdown.exe" /s /t 0 }
