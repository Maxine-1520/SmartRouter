; Register an internal navigation URI only when the user installs the desktop app.
; Neither running a development build nor testing the unpacked binary edits the registry.
!macro customInstall
  WriteRegStr SHCTX "Software\Classes\smartrouter" "" "URL:SmartRouter"
  WriteRegStr SHCTX "Software\Classes\smartrouter" "URL Protocol" ""
  WriteRegStr SHCTX "Software\Classes\smartrouter\DefaultIcon" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}",0'
  WriteRegStr SHCTX "Software\Classes\smartrouter\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" -- "%1"'
!macroend
!macro customUnInstall
  ReadRegStr $0 SHCTX "Software\Classes\smartrouter\shell\open\command" ""
  ${If} $0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" -- "%1"'
    DeleteRegKey SHCTX "Software\Classes\smartrouter"
  ${EndIf}
!macroend
