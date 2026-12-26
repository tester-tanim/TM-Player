; yt-dlp used to be installed with the app. It is now downloaded when first needed,
; so updating from an older version removes the old copy.
!macro NSIS_HOOK_POSTINSTALL
  RMDir /r "$INSTDIR\resources\yt-dlp"
  RMDir "$INSTDIR\resources"
!macroend

; The downloaded copy goes when the app is uninstalled, but not when it is updated.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    RMDir /r "$LOCALAPPDATA\${BUNDLEID}\yt-dlp"
  ${EndIf}
!macroend
