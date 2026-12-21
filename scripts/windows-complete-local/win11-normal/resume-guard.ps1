param([Parameter(Mandatory)][long]$AfterBoot)
$ErrorActionPreference='Stop'
$os=Get-CimInstance Win32_OperatingSystem
if($AfterBoot -le 0 -or $os.LastBootUpTime.ToUniversalTime().Ticks -le $AfterBoot){return}
$machine=Get-CimInstance Win32_ComputerSystemProduct
if($machine.IdentifyingNumber -cnotmatch '^GEA-WIN11-([a-f0-9]{32})$'){throw 'identity'}
$nonce=$Matches[1]
& "$PSScriptRoot\observe.ps1" -Nonce $nonce -Vm $machine.UUID -Resume
