Unicode true
RequestExecutionLevel user
Name "Synear GEA"
OutFile "@EXE@"
SilentInstall silent
AutoCloseWindow true
SetCompress off
CRCCheck force
VIProductVersion "@VERSION@.0"
VIAddVersionKey "ProductName" "Synear GEA"
VIAddVersionKey "CompanyName" "思念食品有限公司"
VIAddVersionKey "FileDescription" "Synear GEA Windows Installer"
VIAddVersionKey "FileVersion" "@DISPLAY@"
VIAddVersionKey "LegalCopyright" "思念食品有限公司"
!include "FileFunc.nsh"
!include "LogicLib.nsh"

Section
  SetRegView 64
  ReadRegStr $0 HKCU "Software\Synear GEA\Installer" "InstallLocation"
  ${If} $0 == ""
    ReadRegStr $0 HKCU "Software\6a6743eb-e8a2-51c1-bd58-37428caebe5c" "InstallLocation"
  ${EndIf}
  ${If} $0 != "D:\GEA"
  ${AndIf} $0 != "D:\GEA\"
    SetErrorLevel 1605
    Quit
  ${EndIf}
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File /oname=Synear-GEA.msi "@MSI@"
  ClearErrors
  ExecWait '"$SYSDIR\msiexec.exe" /i "$PLUGINSDIR\Synear-GEA.msi" /qn /norestart ALLUSERS=2 MSIINSTALLPERUSER=1 APPLICATIONFOLDER="D:\GEA" /L*v "$TEMP\Synear-GEA-@DISPLAY@.log"' $1
  ${If} ${Errors}
    SetErrorLevel 1603
    Quit
  ${EndIf}
  ${If} $1 != 0
    SetErrorLevel $1
    Quit
  ${EndIf}
  ${GetParameters} $2
  ClearErrors
  ${GetOptions} $2 "--force-run" $3
  ${If} ${Not} ${Errors}
    SetOutPath "D:\GEA"
    Exec '"D:\GEA\GEA Desktop.exe" --updated'
    ${If} ${Errors}
      SetErrorLevel 1603
      Quit
    ${EndIf}
  ${EndIf}
  SetErrorLevel 0
SectionEnd
