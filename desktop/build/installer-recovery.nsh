!include "${__FILEDIR__}\installer-failure.nsh"
!define GEA_INSTALLER_RECOVERY_SCRIPT "${__FILEDIR__}\installer-recovery.ps1"
!define GEA_DIRECTORY_ROLLBACK_VALUE "GeaPendingDirectoryRollback"

!macro GEA_RESTORE_REGISTERED_DIRECTORY
  Push $0
  Push $1
  Push $2
  Push $3
  ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $0 != ""
  ${AndIf} $0 == $INSTDIR
  ${AndIfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    Call InstallerValidatePath
    ${If} $InstallerError == ""
    ${AndIf} $InstallerPath == $INSTDIR
      ReadRegStr $1 HKCU "${INSTALL_REGISTRY_KEY}" "${GEA_DIRECTORY_ROLLBACK_VALUE}"
      ${If} $1 != ""
        StrCpy $2 $1 "" -38
        System::Call 'ole32::IIDFromString(w r2, g .r3) i.r0'
        !ifdef GEA_RECOVERY_FIXTURE
          FileOpen $4 "$EXEDIR\guid.log" w
          FileWrite $4 "result=$0|suffix=$2|guid=$3|path=$1|target=$INSTDIR$\r$\n"
          FileClose $4
        !endif
        ${If} $0 != 0
        ${OrIf} $1 != "$INSTDIR.old-$3"
          !insertmacro GEA_FAILURE recover "旧安装目录标记无效，未改动备份。" "-"
          Call GeaAbortInstall
        ${EndIf}
        System::Call 'kernel32::GetFileAttributesW(w r1) i.r0'
        IntOp $0 $0 & 0x410
        System::Call 'kernel32::GetFileAttributesW(w "$1\${APP_EXECUTABLE_FILENAME}") i.r2'
        IntOp $2 $2 & 0x410
        !ifdef GEA_RECOVERY_FIXTURE
          FileOpen $4 "$EXEDIR\attributes.log" w
          FileWrite $4 "dir=$0|app=$2$\r$\n"
          FileClose $4
        !endif
        ${If} $0 != 0x10
        ${OrIf} $2 != 0
          !insertmacro GEA_FAILURE recover "旧安装目录或主程序无效，未改动备份。" "-"
          Call GeaAbortInstall
        ${EndIf}
        System::Call 'kernel32::RemoveDirectoryW(w "$INSTDIR") i.r0 ?e'
        Pop $2
        ${If} $0 == 0
        ${AndIf} $2 != 2
        ${AndIf} $2 != 3
          !insertmacro GEA_FAILURE recover "安装目录无法腾空，已保留原有文件和备份。" $2
          Call GeaAbortInstall
        ${EndIf}
        !insertmacro GEA_MOVE_DIRECTORY recover "无法恢复上次安装目录，备份已保留。" $1 $INSTDIR
        ${If} ${Errors}
          Call GeaAbortInstall
        ${EndIf}
        ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
          DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" "${GEA_DIRECTORY_ROLLBACK_VALUE}"
        ${Else}
          !insertmacro GEA_FAILURE recover "恢复后未找到主程序，请联系公司 IT。" "-"
          Call GeaAbortInstall
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  ClearErrors
!macroend

!macro GEA_INSTALLER_RECOVERY_FUNCTIONS
!insertmacro GEA_INSTALL_FAILURE_FUNCTIONS

Function GeaStartDirectoryRecovery
  Push $0
  Push $1
  StrCpy $1 1
  ${If} ${FileExists} "$dshFinalDirectory\${APP_EXECUTABLE_FILENAME}"
    StrCpy $1 0
    SetOutPath "$PLUGINSDIR"
    ClearErrors
    File "/oname=$PLUGINSDIR\gea-installer-recovery.ps1" "${GEA_INSTALLER_RECOVERY_SCRIPT}"
    ${IfNot} ${Errors}
      System::Call 'kernel32::GetCurrentProcessId() i.r0'
      SetOutPath "$TEMP"
      ClearErrors
      Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -WindowStyle Hidden -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\gea-installer-recovery.ps1" -Target "$dshFinalDirectory" -Executable "${APP_EXECUTABLE_FILENAME}" -Backup "$dshOldDirectory" -Owner $0 -Ready "$PLUGINSDIR\gea-directory-recovery-ready"'
      ${IfNot} ${Errors}
        StrCpy $1 1
      ${EndIf}
      SetOutPath "$PLUGINSDIR"
    ${EndIf}
  ${EndIf}
  ClearErrors
  ${If} $1 == 0
    DetailPrint "GEA_DIRECTORY_RECOVERY_START_FAILED"
    !insertmacro GEA_FAILURE recovery-start "无法启动安装恢复程序。请检查 PowerShell 是否允许运行。" "-"
    SetErrors
  ${EndIf}
  Pop $1
  Pop $0
FunctionEnd

Function GeaWaitDirectoryRecovery
  Push $0
  ClearErrors
  ${If} ${FileExists} "$dshFinalDirectory\${APP_EXECUTABLE_FILENAME}"
    StrCpy $0 120
    ${DoWhile} $0 > 0
      ${If} ${FileExists} "$PLUGINSDIR\gea-directory-recovery-ready"
        ${ExitDo}
      ${EndIf}
      Sleep 250
      IntOp $0 $0 - 1
    ${Loop}
    ${If} ${FileExists} "$PLUGINSDIR\gea-directory-recovery-ready"
      ClearErrors
      WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" "${GEA_DIRECTORY_ROLLBACK_VALUE}" "$dshOldDirectory"
      ${If} ${Errors}
        !insertmacro GEA_FAILURE recovery-register "无法写入回滚标记。请检查当前用户的注册表写入权限。" "-"
        SetErrors
      ${EndIf}
    ${Else}
      DetailPrint "GEA_DIRECTORY_RECOVERY_NOT_READY"
      !insertmacro GEA_FAILURE recovery-timeout "等待安装恢复程序超过 30 秒，未切换目录。请检查 PowerShell 运行记录。" "-"
      SetErrors
    ${EndIf}
  ${EndIf}
  Pop $0
FunctionEnd

Function GeaClearDirectoryRecovery
  DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" "${GEA_DIRECTORY_ROLLBACK_VALUE}"
FunctionEnd
!macroend
