@echo off
setlocal DisableDelayedExpansion
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$s=[IO.Ports.SerialPort]::new('COM1',115200);$s.Open();$s.WriteLine('@NONCE@ step '+[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()+' bootstrap');$s.Dispose()"
set "DEST=%ProgramFiles%\OfflineObservation"
set "RUNTIME=%ProgramFiles%\PowerShell\7"
if exist "%RUNTIME%" exit /b 1
if exist "%DEST%" exit /b 1
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop';$root='%~dp0';$file=$root+'manifest.json';if((Get-FileHash $file).Hash -ine '@HASH@'){exit 2};$m=Get-Content $file -Raw|ConvertFrom-Json;$vm=Get-CimInstance Win32_ComputerSystemProduct;if($env:COMPUTERNAME -ne 'GEA-VM' -or $env:USERNAME -ne 'GeaSetup' -or $vm.UUID -ine $m.vmId -or $vm.IdentifyingNumber -cne ('GEA-WIN11-'+$m.nonce)){exit 3};foreach($row in $m.files){$src=Join-Path $root $row.path;$dst=Join-Path $env:DEST $row.path;[void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dst));[IO.File]::Copy($src,$dst);if((Get-FileHash -LiteralPath $dst).Hash -ine $row.sha256){exit 4}};[void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($env:RUNTIME));[IO.Directory]::Move(($env:DEST+'\pwsh'),$env:RUNTIME);if((Get-AuthenticodeSignature ($env:RUNTIME+'\pwsh.exe')).Status -ne 'Valid'){exit 5};exit 0"
if errorlevel 1 exit /b 1
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$s=[IO.Ports.SerialPort]::new('COM1',115200);$s.Open();$s.WriteLine('@NONCE@ step '+[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()+' runtime');$s.Dispose()"
"%RUNTIME%\pwsh.exe" -NoProfile -NonInteractive -File "%DEST%\observe.ps1" -Nonce @NONCE@ -Vm @VM@
exit /b %ERRORLEVEL%
