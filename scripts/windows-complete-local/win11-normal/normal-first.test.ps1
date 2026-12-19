$ErrorActionPreference='Stop'
. "$PSScriptRoot/normal-first.ps1"
foreach($name in @('GEA-VM\GeaSetup','gea-vm\geasetup')) {
    if(!(Test-GeaWin11BootstrapIdentity -IdentityName $name -MachineName 'GEA-VM')) { throw 'Exact dedicated local bootstrap identity was rejected' }
}
foreach($name in @('GeaSetup','OTHER\GeaSetup','DOMAIN\GeaSetup','GEA-VM\Administrator','GEA-VM\GeaSetupOther','GEA-VM\x\GeaSetup','eaSetup','GEA-VM/GeaSetup')) {
    if(Test-GeaWin11BootstrapIdentity -IdentityName $name -MachineName 'GEA-VM') { throw 'Non-local or incorrect bootstrap identity was accepted' }
}
if(Test-GeaWin11BootstrapIdentity -IdentityName 'GEA-VM\GeaSetup' -MachineName 'OTHER') { throw 'Actual machine binding was ignored' }
if('GEA-VM\GeaSetup'-match '\GeaSetup$') { throw 'The original single-backslash pattern should reproduce the incorrect rejection' }
Write-Output 'PASS exact local bootstrap identity and actual machine binding; domain and alternate accounts rejected; original regex defect reproduced'
$early=New-GeaWin11EarlyReceipt @{schema='gea-win11-normal/v1';head=('a'*40);run='1';attempt='1';nonce=('b'*32);password='secret';privatePath='C:\Users\private'}
if($early.schema-ne 'gea-win11-early/v1' -or $early.status-ne 'failed' -or !$early.retained -or $early.hardwareValidated -or ($early|ConvertTo-Json)-match 'secret|private|password') {throw 'Early failure context must be associated but must not imply completed guest admission or leak raw metadata'}
foreach($bad in @(@{schema='other';head=('a'*40);run='1';attempt='1';nonce=('b'*32)},@{schema='gea-win11-normal/v1';head='wrong';run='1';attempt='1';nonce=('b'*32)})) {
    $rejected=$false;try{$null=New-GeaWin11EarlyReceipt $bad}catch{$rejected=$true}
    if(!$rejected){throw 'Unbound early metadata was accepted'}
}
Write-Output 'PASS early guest failure uses exact static source context with strict failed retained and hardware-unverified semantics'
$stamp='2026-12-19T12:34:56.1234567Z'
$roundtrip=('{"createdUtc":"'+$stamp+'"}' | ConvertFrom-Json -AsHashtable).createdUtc
foreach($created in @($stamp,$roundtrip)){
    if((Get-GeaWin11UtcStamp $created)-cne $stamp){throw 'Cold process identity lost UTC precision'}
}
foreach($bad in @($stamp.Substring(0,25)+'Z',$stamp.Replace('Z','+00:00'),[datetime]::SpecifyKind($roundtrip,[DateTimeKind]::Unspecified),$null)){
    $rejected=$false
    try{$null=Get-GeaWin11UtcStamp $bad}catch{$rejected=$true}
    if(!$rejected){throw 'Noncanonical cold process time accepted'}
}
Write-Output 'PASS process identity preserves exact seven-digit UTC after JSON conversion'
$writer=[pscustomobject]@{pending=$null;frame='';BaseStream=$null}
$writer.BaseStream=$writer
$writer | Add-Member -MemberType ScriptMethod -Name Write -Value {
    param($part)
    if($null-ne $this.pending -or $part.Length-gt 256) { throw 'Unbounded serial write' }
    $this.pending=$part
}
$writer | Add-Member -MemberType ScriptMethod -Name Flush -Value {
    $this.frame+=$this.pending
    $this.pending=$null
}
$payload='a'*5800
Write-GeaWin11Receipt $writer @{field=$payload}
if($writer.frame-cne ('GEA_WIN11_RECEIPT {"field":"'+$payload+'"}'+[char]10)) { throw 'Full guest frame was not flushed' }
Write-Output 'PASS large guest receipt drains as bounded chunks ending with one LF'
