Unicode true
XPStyle on
Name "GEA retry test"
OutFile "${OUTPUT}"
RequestExecutionLevel user
AutoCloseWindow true
Page instfiles
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "..\..\desktop\build\installer-retry.nsh"
Var dshNewDirectory
Var scenario
Var saved

Function dshRollbackDirectories
  SetOutPath $PLUGINSDIR
  RMDir $dshNewDirectory
FunctionEnd

Function GeaCreateStage
  CreateDirectory $dshNewDirectory
FunctionEnd

!macro customInstallerExtractFailed Archive
  IntOp $saved $saved + 1
!macroend

!macro GeaExtractOnce Archive
  StrCpy $R0 2
  ${If} $geaRetryCount == 0
    FileOpen $1 "$PLUGINSDIR\extract.log" w
    ${If} $scenario == "other"
      FileWrite $1 "ERROR: Cannot open output file : Access is denied. : $dshNewDirectory\other.dll$\r$\n"
    ${ElseIf} $scenario == "retry"
      FileWrite $1 "GEA_APPLICATION_ENTRY_MISSING_OR_UNREADABLE: d3dcompiler_47.dll; win32=5$\r$\n"
    ${Else}
      FileWrite $1 "ERROR: Cannot open output file : Access is denied. : $dshNewDirectory\d3dcompiler_47.dll$\r$\n"
    ${EndIf}
    FileClose $1
  ${ElseIf} $geaRetryCount == 1
  ${AndIf} $saved == 1
  ${AndIf} $INSTDIR == $dshNewDirectory
  ${AndIf} ${FileExists} "$INSTDIR\*.*"
    StrCpy $R0 0
  ${Else}
    StrCpy $R0 99
  ${EndIf}
!macroend

Section
  InitPluginsDir
  SetOutPath $PLUGINSDIR
  File "/oname=window-frame.dll" "${HELPER}"
  ${GetParameters} $scenario
  StrCpy $LANGUAGE 2052
  StrCpy $saved 0
  StrCpy $dshNewDirectory "$PLUGINSDIR\stage"
  Call GeaCreateStage
  !insertmacro GeaExtractWithRetry "fixture.7z"
  ${If} $geaRetryChoice == 2
    SetErrorLevel 12
  ${Else}
    SetErrorLevel $R0
  ${EndIf}
SectionEnd
