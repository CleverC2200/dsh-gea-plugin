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
VIAddVersionKey "InternalName" "Synear GEA Setup"
VIAddVersionKey "OriginalFilename" "@FILENAME@"
VIAddVersionKey "ProductVersion" "@DISPLAY@"
VIAddVersionKey "FileDescription" "Synear GEA 桌面客户端安装与卸载程序"
VIAddVersionKey "FileVersion" "@DISPLAY@"
VIAddVersionKey "LegalCopyright" "Copyright © 思念食品有限公司"
!include "FileFunc.nsh"
!include "LogicLib.nsh"

InstallDir "$LOCALAPPDATA\Programs\Synear GEA"
!define LEGACY_ID "6a6743eb-e8a2-51c1-bd58-37428caebe5c"
!define LEGACY_UNINSTALL "Software\Microsoft\Windows\CurrentVersion\Uninstall\${LEGACY_ID}"
Var options
Var current
Var msiUi
Var busyRetries
Var origin
Var migration
Var initialDirectory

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
      ${AndIf} $migration != "1"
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

Function FailureRecord
  System::Call 'kernel32::GetCurrentProcessId() i.r2'
  System::Call 'kernel32::GetTickCount() i.r3'
  StrCpy $4 "$LOCALAPPDATA\synear-gea-desktop-updater\installer-logs"
  ClearErrors
  CreateDirectory "$4"
  FileOpen $0 "$4\install-failure-$2-$3-$7.log" w
  ${IfNot} ${Errors}
    FileWrite $0 "@DISPLAY@|$2|$7|$8$\r$\n"
    FileClose $0
  ${EndIf}
FunctionEnd

Function ShortcutFailure
  ClearErrors
  FileOpen $0 "$TEMP\Synear-GEA-@DISPLAY@-recovery.log" a
  ${IfNot} ${Errors}
    FileSeek $0 0 END
    FileWrite $0 "shortcut-install-failed $1 rerun-same-installer$\r$\n"
    FileClose $0
  ${EndIf}
  StrCpy $7 "shortcut"
  StrCpy $8 "-"
  Call FailureRecord
  ${GetParameters} $2
  ClearErrors
  ${GetOptions} $2 "/S" $3
  ${If} ${Errors}
    MessageBox MB_OK|MB_ICONEXCLAMATION "GEA 已安装，但无法创建桌面或开始菜单快捷方式。请检查同名项目和写入权限，退出 GEA 后重新运行同一安装包修复。若仍失败，请保留此提示并联系 IT。"
  ${EndIf}
  SetErrorLevel 1603
  Quit
FunctionEnd

Function ExtractHelper
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File /oname=GEA-Recovery.exe "@RECOVERY@"
  File /oname=GEA-Recovery.exe.config "@RECOVERY@.config"
FunctionEnd

Function ExtractRecovery
  Call ExtractHelper
  Call PrepareShortcut
FunctionEnd

Function PrepareShortcut
  StrCpy $OUTDIR "$INSTDIR"
  StrCpy $2 0
  ${Do}
    ClearErrors
    CreateShortcut "$PLUGINSDIR\Synear GEA.lnk" "$INSTDIR\GEA Desktop.exe"
    ${IfNot} ${Errors}
      ${ExitDo}
    ${EndIf}
    IntOp $2 $2 + 1
    ${If} $2 >= 3
      StrCpy $1 "create"
      Call ShortcutFailure
    ${EndIf}
    Sleep 500
  ${Loop}
  SetOutPath "$PLUGINSDIR"
FunctionEnd

Section
  StrCpy $initialDirectory "$INSTDIR"
retryInstall:
  StrCpy $INSTDIR "$initialDirectory"
  StrCpy $options ""
  SetRegView 64
  SetShellVarContext current
  ReadRegStr $0 HKCU "Software\Synear GEA\Installer" "InstallLocation"
  ReadRegStr $1 HKCU "Software\Synear GEA\Installer" "Version"
  ReadRegStr $2 HKCU "Software\${LEGACY_ID}" "InstallLocation"
  ReadRegStr $3 HKCU "${LEGACY_UNINSTALL}" "UninstallString"
  ${If} $0 != ""
    ${If} $1 == ""
    ${OrIf} $2 != ""
    ${OrIf} $3 != ""
      Call Refuse
    ${EndIf}
    StrCpy $INSTDIR "$0"
    ${If} $1 == "@DISPLAY@"
      StrCpy $options "REINSTALL=ALL REINSTALLMODE=amus"
    ${EndIf}
  ${ElseIf} $1 != ""
    Call Refuse
  ${ElseIf} $2 != ""
    StrCpy $INSTDIR "$2"
    ${If} $3 != '"$INSTDIR\Uninstall GEA Desktop.exe" /currentuser'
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
  StrCpy $migration ""
  ReadRegStr $8 HKCU "Software\Synear GEA\PendingUpdate" "MigrationTarget"
  ${If} $8 != ""
    ${If} $8 != "$LOCALAPPDATA\GEA-Desktop"
      Call Refuse
    ${EndIf}
    Call ExtractHelper
    ExecWait '"$PLUGINSDIR\GEA-Recovery.exe" "$EXEPATH" "$8\." migration-target' $1
    ${If} $1 != 0
      Call Refuse
    ${EndIf}
    StrCpy $INSTDIR "$8"
    StrCpy $migration "1"
    StrCpy $options "GEA_FRESH=1"
  ${EndIf}
  Call CheckPath
  StrCpy $6 ""
  ${GetParameters} $4
  ClearErrors
  ${GetOptions} $4 "--gea-resume-startup=" $5
  ${IfNot} ${Errors}
    StrCpy $6 "resume-startup"
    StrCpy $origin $5
  ${Else}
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
  ${EndIf}
  ${If} $6 == ""
    ClearErrors
    ${GetOptions} $4 "--gea-apply" $5
    ${If} ${Errors}
      StrCpy $6 "install"
      ClearErrors
      ${GetOptions} $4 "/S" $5
      ${If} ${Errors}
        StrCpy $6 "install-ui"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ${If} $6 != ""
    Call ExtractRecovery
    ClearErrors
    ${If} $6 == "resume-startup"
      ExecWait '"$PLUGINSDIR\GEA-Recovery.exe" "$EXEPATH" "$INSTDIR\." "$6" "$origin"' $1
    ${Else}
      ExecWait '"$PLUGINSDIR\GEA-Recovery.exe" "$EXEPATH" "$INSTDIR\." "$6"' $1
    ${EndIf}
    ${If} ${Errors}
      SetErrorLevel 1603
    ${Else}
      ${If} $6 == "install-ui"
        ${If} $1 == 1618
        ${OrIf} $1 == 32
        ${OrIf} $1 == 33
          MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "请先关闭 GEA，等待其他安装结束后点击“重试”。无需重新下载安装包。" IDRETRY retryInstall
        ${ElseIf} $1 == 1625
          MessageBox MB_OK|MB_ICONEXCLAMATION "Windows 策略不允许安装 GEA。请联系 IT 处理（错误 1625）。"
        ${EndIf}
      ${EndIf}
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
  Call CheckPath
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File /oname=Synear-GEA.msi "@MSI@"
  ${GetParameters} $4
  ClearErrors
  ${GetOptions} $4 "--gea-restore-previous" $5
  ${IfNot} ${Errors}
    Call ExtractHelper
    ClearErrors
    ExecWait '"$PLUGINSDIR\GEA-Recovery.exe" "$EXEPATH" "$INSTDIR\." restore-previous' $1
    ${If} ${Errors}
      SetErrorLevel 1603
    ${Else}
      SetErrorLevel $1
    ${EndIf}
    Quit
  ${EndIf}
  ${If} $options == "GEA_FRESH=1"
    Call ExtractHelper
    ClearErrors
    ExecWait '"$PLUGINSDIR\GEA-Recovery.exe" "$EXEPATH" "$INSTDIR\." system-compiler' $1
    ${If} ${Errors}
    ${OrIf} $1 != 0
      StrCpy $7 "stage"
      StrCpy $8 "1157"
      Call FailureRecord
      ${GetParameters} $2
      ClearErrors
      ${GetOptions} $2 "/S" $3
      ${If} ${Errors}
        MessageBox MB_OK|MB_ICONEXCLAMATION "GEA 安装前无法验证 Windows 图形组件。请联系 IT 检查系统文件及安装日志（错误 1157）。"
      ${EndIf}
      SetErrorLevel 1157
      Quit
    ${EndIf}
  ${Else}
    Call ExtractRecovery
    ClearErrors
    ExecWait '"$PLUGINSDIR\GEA-Recovery.exe" "$EXEPATH" "$INSTDIR\." protect' $1
    ${If} ${Errors}
      SetErrorLevel 1603
      Quit
    ${ElseIf} $1 != 0
      SetErrorLevel $1
      Quit
    ${EndIf}
  ${EndIf}
  StrCpy $msiUi "/qn"
  ${GetParameters} $2
  ClearErrors
  ${GetOptions} $2 "/S" $3
  ${If} ${Errors}
    StrCpy $msiUi "/passive"
  ${EndIf}
  StrCpy $busyRetries 0
  ${Do}
    ClearErrors
    ReadEnvStr $2 "GEA_INSTALL_BROKER"
    ExecWait '"$SYSDIR\msiexec.exe" /i "$PLUGINSDIR\Synear-GEA.msi" $msiUi /norestart REBOOT=ReallySuppress ALLUSERS=2 MSIINSTALLPERUSER=1 APPLICATIONFOLDER="$INSTDIR" GEA_READY_BROKER="$2" $options /L*v "$TEMP\Synear-GEA-@DISPLAY@.log"' $1
    ${If} ${Errors}
      StrCpy $1 1619
    ${EndIf}
    ClearErrors
    FileOpen $0 "$TEMP\Synear-GEA-@DISPLAY@-recovery.log" a
    ${IfNot} ${Errors}
      FileSeek $0 0 END
      System::Call 'kernel32::GetCurrentProcessId() i.r2'
      FileWrite $0 "native-msi-result $1 pid-$2$\r$\n"
      FileClose $0
    ${EndIf}
    ${If} $1 != 1618
    ${OrIf} $busyRetries >= 2
      ${ExitDo}
    ${EndIf}
    IntOp $busyRetries $busyRetries + 1
    Sleep 5000
  ${Loop}
  ${If} $1 == 0
  ${OrIf} $1 == 3010
  ${OrIf} $1 == 1641
    StrCpy $3 "reboot-$1"
    ${If} $1 == 0
      StrCpy $3 "installed"
    ${EndIf}
    ClearErrors
    ExecWait '"$PLUGINSDIR\GEA-Recovery.exe" "$EXEPATH" "$INSTDIR\." "$3"' $2
    ${If} ${Errors}
      SetErrorLevel 1618
      Quit
    ${ElseIf} $2 == 3010
      StrCpy $1 3010
    ${ElseIf} $2 == 1641
      StrCpy $1 1641
    ${ElseIf} $2 != 0
      SetErrorLevel 1618
      Quit
    ${EndIf}
  ${EndIf}
  ${If} $1 != 0
  ${AndIf} $1 != 3010
  ${AndIf} $1 != 1641
    StrCpy $7 "stage"
    StrCpy $8 $1
    Call FailureRecord
  ${EndIf}
  ${If} $options != "GEA_FRESH=1"
  ${AndIf} $1 != 0
  ${AndIf} $1 != 3010
  ${AndIf} $1 != 1641
    StrCpy $3 "settle"
    ${If} $1 != 0
      StrCpy $3 "failed"
    ${EndIf}
    ClearErrors
    ExecWait '"$PLUGINSDIR\GEA-Recovery.exe" "$EXEPATH" "$INSTDIR\." $3' $2
    ${If} ${Errors}
    ${OrIf} $2 != 0
      ${GetParameters} $2
      ClearErrors
      ${GetOptions} $2 "/S" $3
      ${If} ${Errors}
        MessageBox MB_OK|MB_ICONEXCLAMATION "GEA 安装未完成。请保留旧版备份，退出 GEA 后重新运行同一安装包。若仍失败，请联系 IT。"
      ${EndIf}
      SetErrorLevel 1603
      Quit
    ${EndIf}
  ${EndIf}
  ${If} $1 != 0
    ${If} $msiUi != "/qn"
      ${If} $1 == 3010
      ${OrIf} $1 == 1641
        MessageBox MB_OK|MB_ICONINFORMATION "GEA 需要重启 Windows 才能完成安装。请先保存工作。"
      ${ElseIf} $1 != 1618
      ${AndIf} $1 != 32
      ${AndIf} $1 != 33
      ${AndIf} $1 != 1625
        MessageBox MB_OK|MB_ICONEXCLAMATION "GEA 安装未完成（错误 $1）。请保留原安装目录和安装日志 Synear-GEA-@DISPLAY@.log，联系 IT。"
      ${EndIf}
    ${EndIf}
    SetErrorLevel $1
    Quit
  ${EndIf}
  ${If} $options == "GEA_FRESH=1"
    Call PrepareShortcut
  ${EndIf}
  ClearErrors
  ExecWait '"$PLUGINSDIR\GEA-Recovery.exe" "$EXEPATH" "$INSTDIR\." shortcuts' $1
  ${If} ${Errors}
    StrCpy $1 "helper"
    Call ShortcutFailure
  ${ElseIf} $1 != 0
    Call ShortcutFailure
  ${EndIf}
  ClearErrors
  ExecWait '"$PLUGINSDIR\GEA-Recovery.exe" "$EXEPATH" "$INSTDIR\." gate-commit' $1
  ${If} ${Errors}
  ${OrIf} $1 != 0
    SetErrorLevel 1603
    Quit
  ${EndIf}
  ${If} $options != "GEA_FRESH=1"
    ClearErrors
    ExecWait '"$PLUGINSDIR\GEA-Recovery.exe" "$EXEPATH" "$INSTDIR\." settle' $1
    ${If} ${Errors}
    ${OrIf} $1 != 0
      SetErrorLevel 1603
      Quit
    ${EndIf}
  ${EndIf}
  SetErrorLevel 0
SectionEnd
