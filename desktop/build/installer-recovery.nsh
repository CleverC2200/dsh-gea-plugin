!include "${__FILEDIR__}\installer-failure.nsh"
!define GEA_INSTALLER_RECOVERY_SCRIPT "${__FILEDIR__}\installer-recovery.ps1"
!define GEA_DIRECTORY_ROLLBACK_VALUE "GeaPendingDirectoryRollback"

!macro GEA_RESTORE_REGISTERED_DIRECTORY
  Push $0
  Push $1
  ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $0 != ""
  ${AndIf} $0 == $INSTDIR
  ${AndIfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    Call InstallerValidatePath
    ${If} $InstallerError == ""
    ${AndIf} $InstallerPath == $INSTDIR
      ReadRegStr $1 HKCU "${INSTALL_REGISTRY_KEY}" "${GEA_DIRECTORY_ROLLBACK_VALUE}"
      ${If} $1 != ""
        InitPluginsDir
        SetOutPath "$PLUGINSDIR"
        File "/oname=$PLUGINSDIR\gea-installer-recovery.ps1" "${GEA_INSTALLER_RECOVERY_SCRIPT}"
        nsExec::ExecToStack /TIMEOUT=10000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\gea-installer-recovery.ps1" -Target "$INSTDIR" -Executable "${APP_EXECUTABLE_FILENAME}" -Backup "$1"'
        Pop $0
        Pop $1
        ${If} $0 != 0
          DetailPrint "恢复上次安装目录失败（$0），备份目录已保留。"
          !insertmacro GEA_FAILURE recover "无法恢复上次安装目录，备份已保留。请解除目录占用后重试。" "-"
          Call GeaAbortInstall
        ${ElseIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
          DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" "${GEA_DIRECTORY_ROLLBACK_VALUE}"
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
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
