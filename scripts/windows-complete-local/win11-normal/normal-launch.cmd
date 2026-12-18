@echo off
setlocal
"%~dp0pwsh\pwsh.exe" -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop';$m=Get-Content -LiteralPath '%~dp0manifest.json' -Raw|ConvertFrom-Json;$p=@{};Get-ExecutionPolicy -List|ForEach-Object{$p[[string]$_.Scope]=[string]$_.ExecutionPolicy};$s=[IO.Ports.SerialPort]::new('COM1',115200,[IO.Ports.Parity]::None,8,[IO.Ports.StopBits]::One);try{$s.Open();$s.WriteLine('GEA_WIN11_POLICY '+(@{head=$m.head;run=[string]$m.run;attempt=[string]$m.attempt;nonce=$m.nonce;effective=[string](Get-ExecutionPolicy);policies=$p;firstLogon=$true}|ConvertTo-Json -Compress));$s.WriteLine('GEA_WIN11_LAUNCH '+(@{schema='gea-win11-launch/v1';head=$m.head;run=[string]$m.run;attempt=[string]$m.attempt;nonce=$m.nonce;phase='file-starting';exitCode=$null}|ConvertTo-Json -Compress));$s.BaseStream.Flush()}finally{$s.Dispose()}"
if errorlevel 1 exit /b 1
"%~dp0pwsh\pwsh.exe" -NoProfile -NonInteractive -File "%~dp0normal-first.ps1" -MediaRoot %~d0\ >nul 2>&1
set "GEA_NORMAL_FILE_EXIT=%ERRORLEVEL%"
"%~dp0pwsh\pwsh.exe" -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop';$m=Get-Content -LiteralPath '%~dp0manifest.json' -Raw|ConvertFrom-Json;$s=[IO.Ports.SerialPort]::new('COM1',115200,[IO.Ports.Parity]::None,8,[IO.Ports.StopBits]::One);try{$s.Open();$s.WriteLine('GEA_WIN11_LAUNCH '+(@{schema='gea-win11-launch/v1';head=$m.head;run=[string]$m.run;attempt=[string]$m.attempt;nonce=$m.nonce;phase='file-returned';exitCode=[int]$env:GEA_NORMAL_FILE_EXIT}|ConvertTo-Json -Compress));$s.BaseStream.Flush()}finally{$s.Dispose()}"
exit /b %GEA_NORMAL_FILE_EXIT%
