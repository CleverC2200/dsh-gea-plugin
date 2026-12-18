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

InstallDir "$LOCALAPPDATA\Programs\Synear GEA"
!define LEGACY_ID "6a6743eb-e8a2-51c1-bd58-37428caebe5c"
!define LEGACY_UNINSTALL "Software\Microsoft\Windows\CurrentVersion\Uninstall\${LEGACY_ID}"
Var options
Var current

Function Refuse
  SetErrorLevel 1605
  Quit
FunctionEnd

Function CheckTree
  Push $0
  Push $1
  Push $2
  ClearErrors
  FindFirst $0 $1 "\\?\$current\*"
  ${If} ${Errors}
    Call Refuse
  ${EndIf}
  ${DoWhile} $1 != ""
    ${If} $1 != "."
    ${AndIf} $1 != ".."
      ${If} $options == "GEA_FRESH=1"
        Call Refuse
      ${EndIf}
      Push $current
      StrCpy $current "$current\$1"
      System::Call 'kernel32::GetFileAttributesW(w "\\?\$current") i.r2'
      IntOp $2 $2 & 0x410
      ${If} $2 == 16
        Call CheckTree
      ${ElseIf} $2 != 0
        Call Refuse
      ${EndIf}
      Pop $current
    ${EndIf}
    FindNext $0 $1
  ${Loop}
  FindClose $0
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function CheckPath
  StrCpy $0 "$INSTDIR" 1 -1
  ${If} $0 == "\"
    StrCpy $INSTDIR "$INSTDIR" -1
  ${EndIf}
  StrCpy $0 "$INSTDIR" 2 1
  StrLen $1 "$INSTDIR"
  ${If} $0 != ":\"
  ${OrIf} $1 <= 3
  ${OrIf} $1 > 240
    Call Refuse
  ${EndIf}
  StrCpy $0 "$INSTDIR" 3
  System::Call 'kernel32::GetDriveTypeW(w r0) i.r1'
  System::Call 'kernel32::GetFullPathNameW(w "$INSTDIR", i ${NSIS_MAX_STRLEN}, w .r0, p 0) i.r2'
  ${If} $2 == 0
  ${OrIf} $2 >= ${NSIS_MAX_STRLEN}
  ${OrIf} $1 != 3
  ${OrIf} $0 != $INSTDIR
  ${OrIf} $0 == $WINDIR
  ${OrIf} $0 == $PROFILE
  ${OrIf} $0 == $APPDATA
  ${OrIf} $0 == $LOCALAPPDATA
  ${OrIf} $0 == $PROGRAMFILES32
  ${OrIf} $0 == $PROGRAMFILES64
    Call Refuse
  ${EndIf}
  StrCpy $current "$INSTDIR"
  StrCpy $3 ""
  ${Do}
    StrCpy $0 "$current" 1 -1
    ${If} $0 == "."
    ${OrIf} $0 == " "
      Call Refuse
    ${EndIf}
    System::Call 'kernel32::GetFileAttributesW(w "$current") i.r1 ?e'
    Pop $2
    ${If} $1 == -1
      ${If} $options != "GEA_FRESH=1"
        Call Refuse
      ${EndIf}
      ${If} $2 != 2
      ${AndIf} $2 != 3
        Call Refuse
      ${EndIf}
    ${Else}
      ${If} $current == $INSTDIR
        StrCpy $3 "exists"
      ${EndIf}
      IntOp $1 $1 & 0x410
      ${If} $1 != 16
        Call Refuse
      ${EndIf}
    ${EndIf}
    ${GetParent} "$current" $current
    StrLen $1 "$current"
  ${LoopWhile} $1 > 3
  ${If} $3 == "exists"
    StrCpy $current "$INSTDIR"
    Call CheckTree
  ${EndIf}
FunctionEnd

Section
  SetRegView 64
  SetShellVarContext current
  ReadRegStr $0 HKCU "Software\Synear GEA\Installer" "InstallLocation"
  ReadRegStr $1 HKCU "Software\Synear GEA\Installer" "Version"
  ReadRegStr $2 HKCU "Software\${LEGACY_ID}" "InstallLocation"
  ReadRegStr $3 HKCU "${LEGACY_UNINSTALL}" "UninstallString"
  ${GetParameters} $4
  StrCpy $7 ""
  ClearErrors
  ${GetOptions} $4 "--gea-resume" $5
  ${If} ${Errors}
    ClearErrors
    ${GetOptions} $4 "--gea-replay" $5
  ${EndIf}
  ${IfNot} ${Errors}
    ReadRegStr $5 HKCU "Software\Synear GEA\PendingUpdate" "Source"
    ReadRegStr $7 HKCU "Software\Synear GEA\PendingUpdate" "Target"
    ReadRegStr $8 HKCU "Software\Synear GEA\PendingUpdate" "Version"
    ${If} $5 != $EXEPATH
    ${OrIf} $7 == ""
    ${OrIf} $8 != "@DISPLAY@"
      Call Refuse
    ${EndIf}
    ReadRegStr $8 HKCU "Software\Synear GEA\PendingUpdate" "LegacyVersion"
    ${If} $8 == ""
    ${OrIf} $0 != ""
    ${OrIf} $1 != ""
      StrCpy $7 ""
    ${EndIf}
  ${EndIf}
  ${If} $7 != ""
    StrCpy $INSTDIR "$7"
    ${If} $2 != ""
    ${AndIf} $2 != $INSTDIR
      Call Refuse
    ${EndIf}
    ${If} $3 != ""
    ${AndIf} $3 != '"$INSTDIR\Uninstall GEA Desktop.exe" /currentuser'
      Call Refuse
    ${EndIf}
    ReadRegStr $9 HKCU "${LEGACY_UNINSTALL}" "DisplayVersion"
    ${If} $9 != ""
    ${AndIf} $9 != $8
      Call Refuse
    ${EndIf}
    StrCpy $options "GEA_RECOVER=1"
  ${ElseIf} $0 != ""
    ${If} $1 == ""
    ${OrIf} $2 != ""
    ${OrIf} $3 != ""
      Call Refuse
    ${EndIf}
    StrCpy $INSTDIR "$0"
    ${If} $1 == "@DISPLAY@"
      StrCpy $options "REINSTALL=ALL REINSTALLMODE=vamus"
      ClearErrors
      ${GetOptions} $4 "--gea-replay" $5
      ${IfNot} ${Errors}
        ReadRegStr $8 HKCU "Software\Synear GEA\PendingUpdate" "UserInstall"
        ${If} $8 == ""
          ReadRegStr $8 HKCU "Software\Synear GEA\PendingUpdate" "Target"
        ${ElseIf} $8 != "$LOCALAPPDATA\GEA-Desktop"
          Call Refuse
        ${EndIf}
        ${If} $8 != $INSTDIR
        ${AndIf} "$8\" != $INSTDIR
          Call Refuse
        ${EndIf}
        StrCpy $options "GEA_RECOVER=1 REINSTALLMODE=vamus"
      ${EndIf}
    ${EndIf}
  ${ElseIf} $1 != ""
    Call Refuse
  ${ElseIf} $2 != ""
    StrCpy $INSTDIR "$2"
    ${If} $3 != '"$INSTDIR\Uninstall GEA Desktop.exe" /currentuser'
    ${OrIfNot} ${FileExists} "$INSTDIR\Uninstall GEA Desktop.exe"
    ${OrIfNot} ${FileExists} "$INSTDIR\GEA Desktop.exe"
      Call Refuse
    ${EndIf}
  ${Else}
    ${If} $3 != ""
    ${OrIf} ${FileExists} "$DESKTOP\Synear GEA.lnk"
    ${OrIf} ${FileExists} "$SMPROGRAMS\Synear GEA.lnk"
      Call Refuse
    ${EndIf}
    System::Call 'kernel32::GetCommandLineW() w.r0'
    ClearErrors
    ${GetOptions} $0 "/D=" $1
    ${IfNot} ${Errors}
      ${If} $1 != $INSTDIR
      ${AndIf} $1 != "$INSTDIR\"
        Call Refuse
      ${EndIf}
    ${EndIf}
    StrCpy $options "GEA_FRESH=1"
  ${EndIf}
  StrCpy $6 ""
  ${GetParameters} $4
  ClearErrors
  ${GetOptions} $4 "--gea-resume" $5
  ${IfNot} ${Errors}
    StrCpy $6 "resume"
  ${Else}
    ClearErrors
    ${GetOptions} $4 "--updated" $5
    ${IfNot} ${Errors}
      ClearErrors
      ${GetOptions} $4 "--force-run" $5
      ${IfNot} ${Errors}
        StrCpy $6 "begin"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ${If} $6 != ""
    ${If} $options == "GEA_FRESH=1"
      Call Refuse
    ${EndIf}
    InitPluginsDir
    SetOutPath "$PLUGINSDIR"
    File /oname=GEA-Recovery.exe "@RECOVERY@"
    ClearErrors
    ExecWait '"$PLUGINSDIR\GEA-Recovery.exe" "$EXEPATH" "$INSTDIR\." "$6"' $1
    ${If} ${Errors}
      SetErrorLevel 1603
    ${Else}
      SetErrorLevel $1
    ${EndIf}
    Quit
  ${EndIf}
  System::Call 'kernel32::CreateMutexW(p 0, i 1, w "Local\SynearGEAInstallWorker") p.r0 ?e'
  Pop $1
  ${If} $0 == 0
  ${OrIf} $1 == 183
    SetErrorLevel 1618
    Quit
  ${EndIf}
  ${If} $options == "GEA_RECOVER=1"
    ReadRegStr $8 HKCU "Software\Synear GEA\PendingUpdate" "UserInstall"
    ${If} $8 != ""
      ${If} $8 != "$LOCALAPPDATA\GEA-Desktop"
        Call Refuse
      ${EndIf}
      StrCpy $INSTDIR "$8"
    ${EndIf}
  ${EndIf}
  Call CheckPath
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File /oname=Synear-GEA.msi "@MSI@"
  ClearErrors
  ExecWait '"$SYSDIR\msiexec.exe" /i "$PLUGINSDIR\Synear-GEA.msi" /qn /norestart ALLUSERS=2 MSIINSTALLPERUSER=1 APPLICATIONFOLDER="$INSTDIR" $options /L*v "$TEMP\Synear-GEA-@DISPLAY@.log"' $1
  ${If} ${Errors}
    SetErrorLevel 1619
    Quit
  ${EndIf}
  ${If} $1 != 0
    SetErrorLevel $1
    Quit
  ${EndIf}
  System::Call 'advapi32::RegFlushKey(p 0x80000001) i.r2'
  ${If} $2 != 0
    SetErrorLevel $2
    Quit
  ${EndIf}
  SetOutPath "$INSTDIR"
  ${If} $options == "GEA_FRESH=1"
    ClearErrors
    CreateShortcut "$DESKTOP\Synear GEA.lnk" "$INSTDIR\GEA Desktop.exe"
    CreateShortcut "$SMPROGRAMS\Synear GEA.lnk" "$INSTDIR\GEA Desktop.exe"
    ${If} ${Errors}
      SetErrorLevel 1603
      Quit
    ${EndIf}
  ${EndIf}
  ${GetParameters} $2
  ClearErrors
  ${GetOptions} $2 "--force-run" $3
  ${IfNot} ${Errors}
    Exec '"$INSTDIR\GEA Desktop.exe" --updated'
    ${If} ${Errors}
      SetErrorLevel 1603
      Quit
    ${EndIf}
  ${EndIf}
  SetErrorLevel 0
SectionEnd
