!ifndef BUILD_UNINSTALLER
Var geaRetryChoice
Var geaRetryCount
!endif

!macro GeaExtractWithRetry Archive
  StrCpy $geaRetryCount 0
  ${Do}
    StrCpy $geaRetryChoice 0
    Delete "$PLUGINSDIR\extract.log"
    !insertmacro GeaExtractOnce "${Archive}"
    ${If} $R0 != 2
    ${OrIf} ${Silent}
      ${ExitDo}
    ${EndIf}
    System::Store /NOUNLOAD "S"
    System::Call /NOUNLOAD '$PLUGINSDIR\window-frame.dll::GeaRetryExtraction(p $HWNDPARENT, w "$PLUGINSDIR\extract.log", w "$dshNewDirectory", i $geaRetryCount, i $LANGUAGE) i.s ?c'
    System::Store "L"
    Pop $geaRetryChoice
    ${If} $geaRetryChoice != 4
    ${AndIf} $geaRetryChoice != 2
      StrCpy $geaRetryChoice 0
    ${EndIf}
    ${If} $geaRetryChoice != 4
      ${ExitDo}
    ${EndIf}
    !insertmacro customInstallerExtractFailed "${Archive}"
    Call dshRollbackDirectories
    Call GeaCreateStage
    StrCpy $INSTDIR $dshNewDirectory
    SetOutPath $INSTDIR
    IntOp $geaRetryCount $geaRetryCount + 1
  ${Loop}
!macroend
