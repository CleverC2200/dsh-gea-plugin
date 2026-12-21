param([Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{32}$')][string]$Nonce,[Parameter(Mandatory)][guid]$Vm,[ValidateSet('Trust')][string]$Case,[switch]$Protected,[switch]$Standalone)
$ErrorActionPreference='Stop'
try {
    $machine=Get-CimInstance Win32_ComputerSystemProduct
    $os=Get-CimInstance Win32_OperatingSystem
    $user=[Security.Principal.WindowsIdentity]::GetCurrent()
    if([bool]$Protected -eq [bool]$Standalone -or $Case -cne 'Trust' -or $env:COMPUTERNAME -ne 'GEA-VM' -or $user.Name -ine 'GEA-VM\TestFresh' -or
        $machine.UUID -ine $Vm.ToString() -or $machine.IdentifyingNumber -cne "GEA-WIN11-$Nonce" -or
        $os.ProductType -ne 1 -or $os.BuildNumber -ne '26100' -or $env:GITHUB_ACTIONS -or $env:GH_TOKEN -or
        (Get-ExecutionPolicy) -notin 'RemoteSigned','AllSigned'){throw 'environment'}
    $env:LOCALAPPDATA=[Environment]::GetFolderPath('LocalApplicationData')
    $env:APPDATA=[Environment]::GetFolderPath('ApplicationData')
    $env:USERPROFILE=[Environment]::GetFolderPath('UserProfile')
    $env:TEMP=$env:TMP=Join-Path $env:LOCALAPPDATA 'Temp'
    $null=[IO.Directory]::CreateDirectory($env:TEMP)
    if((Split-Path $env:USERPROFILE -Leaf) -ine 'TestFresh'){throw 'profile'}
    . "$PSScriptRoot\360-standard-user.ps1"
    $token=Get-GeaStandardToken
    if($token.isElevated -or $token.integrity -ne 8192 -or $token.elevationType -ne 1 -or
        'S-1-5-32-544' -in $user.Groups.Value -or 'S-1-5-4' -notin $user.Groups.Value){throw 'token'}
    [Console]::WriteLine('Trust standard 8192')
    & "$PSScriptRoot\node.exe" "$PSScriptRoot\trust.mjs" 2> "$env:TEMP\check.log" | ForEach-Object {
        if($_ -cnotmatch '^Trust [a-zA-Z0-9 ._-]{1,180}$'){throw 'output'}
        [Console]::WriteLine([string]$_)
    }
    if($LASTEXITCODE -ne 0){throw 'result'}
    [Console]::WriteLine('Trust verified')
}catch{
    [Console]::WriteLine("Trust failed $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.GetType().Name)")
    exit 1
}
