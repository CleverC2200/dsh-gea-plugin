!macro GEA_EXTRACT_APPLICATION Archive
  File "/oname=$PLUGINSDIR\gea-application-manifest.txt" "${GEA_APPLICATION_MANIFEST}"
  SetOutPath $INSTDIR
  ClearErrors
  Nsis7z::Extract "${Archive}"
  ${If} ${Errors}
    StrCpy $R0 2
    StrCpy $R1 "GEA_NATIVE_EXTRACTION_ERROR"
  ${Else}
    Call GeaValidateExtractedApplication
  ${EndIf}
  Call GeaWriteExtractionLog
!macroend

!macro GEA_INSTALLER_EXTRACTION_FUNCTIONS
Function GeaWriteExtractionLog
  Push $0
  Push $1
  Push $2
  ClearErrors
  FileOpen $0 "$PLUGINSDIR\extract.log" a
  ${IfNot} ${Errors}
    FileSeek $0 0 END
    System::Call 'kernel32::WideCharToMultiByte(i 65001, i 0, w "$R1$\r$\n", i -1, p 0, i 0, p 0, p 0) i.r1'
    System::Alloc $1
    Pop $2
    ${If} $2 != 0
      System::Call 'kernel32::WideCharToMultiByte(i 65001, i 0, w "$R1$\r$\n", i -1, p r2, i r1, p 0, p 0)'
      IntOp $1 $1 - 1
      System::Call 'kernel32::WriteFile(p r0, p r2, i r1, *i .r1, p 0)'
      System::Free $2
    ${EndIf}
    FileClose $0
  ${EndIf}
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function GeaValidateExtractedApplication
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  StrCpy $R0 2
  StrCpy $R1 "GEA_APPLICATION_MANIFEST_INVALID"
  ClearErrors
  FileOpen $0 "$PLUGINSDIR\gea-application-manifest.txt" r
  ${If} ${Errors}
    Goto validationDone
  ${EndIf}
  FileReadUTF16LE $0 $1
  ${If} $1 != "GEA_APPLICATION_MANIFEST_V1$\r$\n"
    Goto validationClose
  ${EndIf}
  validationNext:
    ClearErrors
    FileReadUTF16LE $0 $1
    ${If} ${Errors}
      StrCpy $R1 "GEA_APPLICATION_MANIFEST_TRUNCATED"
      Goto validationClose
    ${EndIf}
    ${If} $1 == "END$\r$\n"
      StrCpy $R0 0
      StrCpy $R1 "GEA_NATIVE_EXTRACTION_VERIFIED"
      Goto validationClose
    ${EndIf}
    FileReadUTF16LE $0 $2
    ${If} ${Errors}
      StrCpy $R1 "GEA_APPLICATION_MANIFEST_TRUNCATED"
      Goto validationClose
    ${EndIf}
    StrCpy $2 $2 -2
    StrLen $3 $INSTDIR
    StrLen $4 $2
    IntOp $3 $3 + $4
    IntOp $3 $3 + 5
    StrCpy $5 "\\?\$INSTDIR\$2"
    StrLen $4 $5
    ${If} $3 != $4
      StrCpy $R1 "GEA_APPLICATION_ENTRY_PATH_TRUNCATED: $2"
      Goto validationClose
    ${EndIf}
    System::Call 'kernel32::GetFileAttributesW(w r5) i.r3 ?e'
    Pop $4
    ${If} $3 == -1
      StrCpy $R1 "GEA_APPLICATION_ENTRY_MISSING_OR_UNREADABLE: $2; win32=$4"
      Goto validationClose
    ${EndIf}
    IntOp $4 $3 & 0x400
    ${If} $4 != 0
      StrCpy $R1 "GEA_APPLICATION_ENTRY_REPARSE_POINT: $2"
      Goto validationClose
    ${EndIf}
    IntOp $4 $3 & 0x10
    ${If} $1 == "D$\r$\n"
      ${If} $4 == 0
        StrCpy $R1 "GEA_APPLICATION_DIRECTORY_EXPECTED: $2"
        Goto validationClose
      ${EndIf}
    ${Else}
      ${If} $4 != 0
        StrCpy $R1 "GEA_APPLICATION_FILE_EXPECTED: $2"
        Goto validationClose
      ${EndIf}
      StrCpy $3 $1 1
      ${If} $3 != "F"
        StrCpy $R1 "GEA_APPLICATION_MANIFEST_INVALID"
        Goto validationClose
      ${EndIf}
      StrCpy $1 $1 -2
      StrCpy $1 $1 "" 1
      ${StdUtils.HashFile} $3 "SHA2-256" "$5"
      ${If} $3 != $1
        StrCpy $R1 "GEA_APPLICATION_FILE_HASH_MISMATCH: $2; actual=$3"
        Goto validationClose
      ${EndIf}
    ${EndIf}
    Goto validationNext
  validationClose:
    FileClose $0
  validationDone:
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
FunctionEnd

!macroend
