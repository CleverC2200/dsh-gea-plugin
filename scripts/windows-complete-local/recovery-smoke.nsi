Unicode true
Name "GEA recovery test"
OutFile "${OUTPUT}"
RequestExecutionLevel user
SilentInstall silent
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!define INSTALL_REGISTRY_KEY "Software\GEA-Recovery-Test-${TEST_ID}"
!define APP_EXECUTABLE_FILENAME "GEA Desktop.exe"
!define GEA_RECOVERY_FIXTURE
!define VERSION "fixture"
!define DSH_INSTALLER_LOG_DIR "$EXEDIR\logs"
LangString INSTALLER_PATH_INVALID 1033 "Invalid path"
!include "${VALIDATE}"
!include "..\..\desktop\build\installer-recovery.nsh"
!include "..\..\desktop\build\installer-certificate.nsh"
Var dshNewDirectory
Var dshFinalDirectory
Var dshOldDirectory
Function GeaPromoteDirectories
FunctionEnd
!insertmacro GEA_INSTALLER_RECOVERY_FUNCTIONS

Section
  SetRegView 64
  InitPluginsDir
  StrCpy $INSTDIR "$EXEDIR\GEA"
  StrCpy $InstallerPath $INSTDIR
  ${If} 0 == 1
    !insertmacro GEA_INSTALL_CERTIFICATE
  ${EndIf}
  ${If} ${FileExists} "$EXEDIR\interrupt"
    StrCpy $dshFinalDirectory $INSTDIR
    System::Call 'ole32::CoCreateGuid(g .r0) i .r1'
    StrCpy $dshOldDirectory "$INSTDIR.old-$0"
    Call GeaStartDirectoryRecovery
    IfErrors failed
    Call GeaWaitDirectoryRecovery
    IfErrors failed
    ClearErrors
    Rename $dshFinalDirectory $dshOldDirectory
    IfErrors failed
    SetErrorLevel 21
    Quit
  ${EndIf}
  !insertmacro GEA_RESTORE_REGISTERED_DIRECTORY
  SetErrorLevel 0
  Quit
  failed:
  SetErrorLevel 91
SectionEnd
