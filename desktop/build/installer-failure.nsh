!ifndef BUILD_UNINSTALLER
Var geaFailureStage
Var geaFailureCode
Var geaFailureTitle
Var geaFailureMessage
!endif

!macro GEA_FAILURE Stage Title Code
  StrCpy $geaFailureStage "${Stage}"
  StrCpy $geaFailureCode "${Code}"
  StrCpy $geaFailureTitle "${Title}"
  Call GeaRecordFailure
!macroend

!macro GEA_MOVE_DIRECTORY Stage Title Source Destination
  Push $0
  Push $1
  System::Call 'kernel32::MoveFileW(w "${Source}", w "${Destination}") i.r0 ?e'
  Pop $1
  ClearErrors
  ${If} $0 == 0
    !insertmacro GEA_FAILURE "${Stage}" "${Title}" $1
    SetErrors
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!macro GEA_INSTALL_FAILURE_FUNCTIONS
Function GeaCreateStage
  Push $0
  System::Call 'shell32::SHCreateDirectoryExW(p 0, w "$dshNewDirectory", p 0) i.r0'
  ${If} $0 != 0
    StrCpy $dshNewDirectory ""
    !insertmacro GEA_FAILURE stage "无法创建临时安装目录" $0
    Call GeaAbortInstall
  ${EndIf}
  Pop $0
  ClearErrors
FunctionEnd

Function dshPromoteDirectories
  Call GeaPromoteDirectories
  ${If} ${Errors}
    Call GeaAbortInstall
  ${EndIf}
  ClearErrors
FunctionEnd

Function GeaRecordFailure
  Push $0
  Push $1
  Push $2
  StrCpy $0 ""
  ${If} $geaFailureCode == 5
    StrCpy $0 "无法写入安装目录。请先退出 GEA 后重试，仍无法安装请联系公司 IT。"
  ${ElseIf} $geaFailureCode == 32
  ${OrIf} $geaFailureCode == 33
    StrCpy $0 "文件或目录被占用。请退出使用该目录的程序后重试。"
  ${ElseIf} $geaFailureCode == 80
  ${OrIf} $geaFailureCode == 183
  ${OrIf} $geaFailureCode == 145
    StrCpy $0 "目标位置已有文件或目录。请检查安装位置，勿删除备份。"
  ${ElseIf} $geaFailureCode == 2
  ${OrIf} $geaFailureCode == 3
    StrCpy $0 "找不到安装文件。请确认安装位置后重试，仍无法安装请联系公司 IT。"
  ${ElseIf} $geaFailureCode == 112
  ${OrIf} $geaFailureCode == 39
    StrCpy $0 "磁盘空间不足。请释放空间后重试。"
  ${ElseIf} $geaFailureCode == 206
    StrCpy $0 "路径过长。请选择较短的安装路径。"
  ${ElseIf} $geaFailureCode != "-"
    System::Call 'kernel32::FormatMessageW(i 0x1200, p 0, i $geaFailureCode, i 0, w .r0, i ${NSIS_MAX_STRLEN}, p 0)'
  ${EndIf}
  ${If} $geaFailureCode != "-"
    StrCpy $geaFailureTitle "$geaFailureTitle（Windows 错误码 $geaFailureCode）"
  ${EndIf}
  StrCpy $geaFailureMessage "$geaFailureMessage$geaFailureTitle$\r$\n$0$\r$\n"
  DetailPrint "$geaFailureTitle"
  System::Call 'kernel32::GetCurrentProcessId() i.r0'
  System::Call 'kernel32::GetTickCount() i.r1'
  ClearErrors
  CreateDirectory "${DSH_INSTALLER_LOG_DIR}"
  FileOpen $2 "${DSH_INSTALLER_LOG_DIR}\install-failure-$0-$1-$geaFailureStage.log" w
  ${IfNot} ${Errors}
    FileWrite $2 "${VERSION}|$0|$geaFailureStage|$geaFailureCode$\r$\n"
    FileClose $2
  ${EndIf}
  ${If} ${Errors}
    StrCpy $geaFailureMessage "$geaFailureMessage无法写入安装日志，请保留此提示的截图。$\r$\n"
  ${EndIf}
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function GeaAbortInstall
  MessageBox MB_OK|MB_ICONEXCLAMATION "$geaFailureMessage请保留提示并使用 GEA 日志采集工具反馈。" /SD IDOK
  SetErrorLevel 2
  Quit
FunctionEnd
!macroend
