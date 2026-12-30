; Offers Vauta under "Open with" for the audio files it edits. Tauri's own file
; associations would also open those files in Vauta on a double click, in place
; of the person's music player.

!define VAUTA_CLASS "Software\Classes\Vauta.Audio"

!macro VAUTA_OFFER_FOR TYPE
  WriteRegStr SHCTX "Software\Classes\.${TYPE}\OpenWithProgids" "Vauta.Audio" ""
!macroend

!macro VAUTA_WITHDRAW_FOR TYPE
  DeleteRegValue SHCTX "Software\Classes\.${TYPE}\OpenWithProgids" "Vauta.Audio"
!macroend

; 0x08000000 is SHCNE_ASSOCCHANGED, which makes File Explorer notice the change.
!macro VAUTA_REFRESH_EXPLORER
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr SHCTX "${VAUTA_CLASS}" "" "Audio file"
  WriteRegStr SHCTX "${VAUTA_CLASS}\DefaultIcon" "" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr SHCTX "${VAUTA_CLASS}\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  !insertmacro VAUTA_OFFER_FOR "mp3"
  !insertmacro VAUTA_OFFER_FOR "m4a"
  !insertmacro VAUTA_OFFER_FOR "flac"
  !insertmacro VAUTA_REFRESH_EXPLORER
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro VAUTA_WITHDRAW_FOR "mp3"
  !insertmacro VAUTA_WITHDRAW_FOR "m4a"
  !insertmacro VAUTA_WITHDRAW_FOR "flac"
  DeleteRegKey SHCTX "${VAUTA_CLASS}"
  !insertmacro VAUTA_REFRESH_EXPLORER
!macroend
