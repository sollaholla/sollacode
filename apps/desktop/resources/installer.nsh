; Solla Code customizations for the electron-builder NSIS installer, included
; through `nsis.include` in scripts/build-desktop-artifact.ts.
;
; When an update cannot uninstall the previous version (a file in the install
; folder is still in use), electron-builder's handleUninstallResult reports it
; with a MessageBox that has no /SD default. NSIS shows such a box even under
; /S, so a silent update started from SSH or a service, where nobody can see
; the dialog, waited forever. This is the same handler with a silent default:
; interactive installs still show the message, and silent ones exit with code 2.
!macro sollaHandleUninstallResult
  IfErrors 0 +3
  DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
  Return

  ${if} $R0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0" /SD IDOK
    DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
    SetErrorLevel 2
    Quit
  ${endif}
!macroend

!macro customUnInstallCheck
  !insertmacro sollaHandleUninstallResult
!macroend

!macro customUnInstallCheckCurrentUser
  !insertmacro sollaHandleUninstallResult
!macroend
