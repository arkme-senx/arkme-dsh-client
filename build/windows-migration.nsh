; Migration bypasses builder uninstall/process functions; NSIS strips this dead code; its declared variables may also be unused.
; Keep warnings-as-errors for every other diagnostic.
!pragma warning disable 6010
!pragma warning disable 6001
; Included only by scripts/build-windows-artifacts.mjs in signed production builds.
!ifndef BUILD_UNINSTALLER
; MUI owns .onUserAbort; register before its page/language macros expand.
!define MUI_CUSTOMFUNCTION_ABORT JiwoMigrationOnUserAbort
Var JiwoMigrationDestination
Var JiwoMigrationScope
Var JiwoMigrationKeepMachine
Var JiwoMigrationKeepUser
Var JiwoPreserveAndrowsDesktop
Var JiwoPreserveShortcuts
Var JiwoNativeUpdate
Var JiwoFailureText
Var JiwoFailureFile
Var JiwoFailureHandle
Var JiwoFailureLine
Var JiwoMigrationCancelled
Var JiwoFailureContext
Var JiwoDiagnosticPhase
Var JiwoDiagnosticHelperAction
Var JiwoDiagnosticHelperExit
Var JiwoDiagnosticHelperLaunchFailed
Var JiwoDiagnosticErrorFlag
Var JiwoDiagnosticExitCode
Var JiwoMigrationCommitted
!endif

!ifdef JIWO_VISIBLE_UPDATE_INCLUDE
!include "${JIWO_VISIBLE_UPDATE_INCLUDE}"
!endif

!macro customInit
  StrCpy $JiwoDiagnosticPhase "init"
  StrCpy $JiwoDiagnosticHelperAction "unknown"
  StrCpy $JiwoDiagnosticHelperExit "unknown"
  StrCpy $JiwoDiagnosticHelperLaunchFailed "unknown"
  StrCpy $JiwoMigrationCancelled "0"
  StrCpy $JiwoMigrationCommitted "0"
  StrCpy $JiwoNativeUpdate "0"
  ${If} ${isUpdated}
    StrCpy $JiwoNativeUpdate "1"
    !ifmacrodef jiwoShowUpdateProgress
      !insertmacro jiwoShowUpdateProgress
    !endif
  ${Else}
    !insertmacro windowsMigrationResolveInstallMode
  ${EndIf}
  InitPluginsDir
  File /oname=$PLUGINSDIR\windows-migration.ps1 "${JIWO_MIGRATION_SCRIPT}"
  File /oname=$PLUGINSDIR\windows-migration-manifest.json "${JIWO_MIGRATION_MANIFEST}"
!macroend

!macro windowsMigrationChooseScope USER_APP MACHINE_APP USER_FLUTTER MACHINE_FLUTTER RESULT
  ; Existing Arkme owns the destination; Flutter only determines scope for first migration.
  StrCpy ${RESULT} ""
  ${If} "${USER_APP}" != ""
    StrCpy ${RESULT} "current"
  ${ElseIf} "${MACHINE_APP}" != ""
    StrCpy ${RESULT} "all"
  ${ElseIf} "${MACHINE_FLUTTER}" != ""
    StrCpy ${RESULT} "all"
  ${ElseIf} "${USER_FLUTTER}" != ""
    StrCpy ${RESULT} "current"
  ${EndIf}
!macroend

!macro windowsMigrationResolveInstallMode
  ; The outer process owns the original interactive identity. Do not reinterpret
  ; HKCU as another account when credentials were supplied in the UAC dialog.
  ${If} ${UAC_IsInnerInstance}
    !insertmacro UAC_AsUser_GetGlobal $R0 $PROFILE
    ${If} $R0 != $PROFILE
      SetErrorLevel 1602
      Quit
    ${EndIf}
  ${EndIf}
  StrCpy $JiwoMigrationKeepUser "0"
  StrCpy $JiwoMigrationKeepMachine "0"
  ReadRegStr $R0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ReadRegStr $R1 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  ReadRegStr $R2 HKCU "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\fcf12080-f7e3-1067-bed2-21ffecf3ae64_is1" InstallLocation
  ReadRegStr $R3 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\fcf12080-f7e3-1067-bed2-21ffecf3ae64_is1" InstallLocation
  SetRegView 32
  ReadRegStr $R4 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\fcf12080-f7e3-1067-bed2-21ffecf3ae64_is1" InstallLocation
  SetRegView 64
  ${If} $R3 == ""
    StrCpy $R3 $R4
  ${EndIf}
  !insertmacro windowsMigrationChooseScope $R0 $R1 $R2 $R3 $R7
  ${If} $R7 == "all"
    StrCpy $JiwoMigrationKeepMachine "1"
    ${IfNot} ${UAC_IsAdmin}
      !insertmacro UAC_RunElevated
      ${If} $0 != 0
        SetErrorLevel $0
        Quit
      ${EndIf}
      ${If} $1 == 1
        SetErrorLevel $2
        Quit
      ${EndIf}
      ${IfNot} ${UAC_IsAdmin}
        SetErrorLevel 1602
        Quit
      ${EndIf}
    ${EndIf}
    !insertmacro setInstallModePerAllUsers
  ${EndIf}
  ${If} $R7 == "current"
    StrCpy $JiwoMigrationKeepUser "1"
    ; Shared Flutter is preserved; only an existing protected recovery needs elevation.
    StrCpy $R2 ""
    StrCpy $R3 ""
    ; A completed protected recovery record may outlive the Flutter registration.
    SetShellVarContext all
    StrCpy $R4 "$APPDATA\Jiwo Installer Transactions"
    SetShellVarContext current
    ; An empty discovery directory is not an unfinished transaction.
    FindFirst $R5 $R6 "$R4\S-1-*"
    ${If} $R6 != ""
      StrCpy $R2 "protected-recovery"
    ${EndIf}
    FindClose $R5
    ${If} $R2 != ""
    ${OrIf} $R3 != ""
      ${IfNot} ${UAC_IsAdmin}
        !insertmacro UAC_RunElevated
        ${If} $0 != 0
          SetErrorLevel $0
          Quit
        ${EndIf}
        ${If} $1 == 1
          SetErrorLevel $2
          Quit
        ${EndIf}
        ${IfNot} ${UAC_IsAdmin}
          SetErrorLevel 1602
          Quit
        ${EndIf}
      ${EndIf}
    ${EndIf}
    ; Elevation grants access to the legacy HKLM entry, not a different install scope.
    !insertmacro setInstallModePerUser
  ${EndIf}
!macroend

!macro windowsMigrationInstallMode
  !ifdef JIWO_VISIBLE_UPDATE_INCLUDE
    ${If} $JiwoVisibleUpdate == "1"
      Abort
    ${EndIf}
  !endif
  ${If} $JiwoMigrationKeepMachine == "1"
    !insertmacro setInstallModePerAllUsers
    Abort
  ${EndIf}
  ${If} $JiwoMigrationKeepUser == "1"
    !insertmacro setInstallModePerUser
    Abort
  ${EndIf}
!macroend

; Print every line to installer details; the dialog uses the NSIS string limit.
; The full, untruncated error and transcript remain on disk.
!macro windowsMigrationShowFailure ACTION EXITCODE
  StrCpy $JiwoFailureText "安装失败（${ACTION}），退出码：${EXITCODE}$\r$\n原始错误文件：$JiwoFailureFile$\r$\n"
  DetailPrint $JiwoFailureText
  ClearErrors
  FileOpen $JiwoFailureHandle "$JiwoFailureFile" r
  ${IfNot} ${Errors}
    ${Do}
      ClearErrors
      FileReadUTF16LE $JiwoFailureHandle $JiwoFailureLine
      ${If} ${Errors}
        ${ExitDo}
      ${EndIf}
      DetailPrint $JiwoFailureLine
      StrCpy $JiwoFailureText "$JiwoFailureText$JiwoFailureLine"
    ${Loop}
    FileClose $JiwoFailureHandle
  ${Else}
    DetailPrint "安装脚本未返回错误文件（可能未能启动）。请检查系统拦截记录。"
    StrCpy $JiwoFailureText "$JiwoFailureText安装脚本未返回错误文件（可能未能启动）。请检查系统拦截记录。"
  ${EndIf}
  !ifdef JIWO_VISIBLE_UPDATE_INCLUDE
    ${If} $JiwoVisibleUpdate != "1"
  !endif
  MessageBox MB_OK|MB_ICONSTOP "$JiwoFailureText" /SD IDOK
  !ifdef JIWO_VISIBLE_UPDATE_INCLUDE
    ${EndIf}
  !endif
!macroend

!macro windowsMigrationRun ACTION
  StrCpy $JiwoDiagnosticPhase "helper-${ACTION}"
  StrCpy $JiwoDiagnosticHelperAction "${ACTION}"
  StrCpy $JiwoDiagnosticHelperExit "unknown"
  StrCpy $JiwoDiagnosticHelperLaunchFailed "unknown"
  StrCpy $JiwoMigrationScope current
  ${If} $installMode == "all"
    StrCpy $JiwoMigrationScope all
  ${EndIf}
  ; Use the system Windows PowerShell, never PATH lookup or an app-supplied executable.
  GetTempFileName $JiwoFailureFile
  Delete "$JiwoFailureFile"
  ClearErrors
  StrCpy $0 "-1"
  ExecWait '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\windows-migration.ps1" -Action ${ACTION} -Destination "$INSTDIR" -Scope "$JiwoMigrationScope" -Manifest "$PLUGINSDIR\windows-migration-manifest.json" -Stage "$PLUGINSDIR\jiwo-stage" -UninstallerName "${UNINSTALL_FILENAME}" -InstallerPath "$EXEPATH" -ShortcutPolicyFile "$PLUGINSDIR\jiwo-shortcuts.ini" -CompletionFile "$PLUGINSDIR\jiwo-committed.txt" -ErrorFile "$JiwoFailureFile"' $0
  ; Snapshot ExecWait before any diagnostics or dialog can overwrite $0/errors.
  StrCpy $JiwoDiagnosticHelperExit $0
  StrCpy $JiwoDiagnosticHelperLaunchFailed "0"
  ${If} ${Errors}
    StrCpy $JiwoDiagnosticHelperLaunchFailed "1"
  ${EndIf}
  ; MSI's cancellation code is emitted only for an explicit user cancellation.
  ${IfNot} ${Errors}
  ${AndIf} $0 == 1602
    StrCpy $JiwoMigrationCancelled "1"
  ${EndIf}
  ${If} ${Errors}
  ${OrIf} $0 != 0
    SetErrorLevel 1
    !insertmacro windowsMigrationShowFailure "${ACTION}" "$0"
    Abort
  ${EndIf}
  StrCpy $JiwoDiagnosticPhase "helper-${ACTION}-completed"
  ReadINIStr $JiwoPreserveAndrowsDesktop "$PLUGINSDIR\jiwo-shortcuts.ini" "Shortcuts" "PreserveAndrowsDesktop"
  ReadINIStr $JiwoPreserveShortcuts "$PLUGINSDIR\jiwo-shortcuts.ini" "Shortcuts" "Preserve"
!macroend

!macro windowsMigrationGracefulCheck
  !insertmacro windowsMigrationRun Check
!macroend
!macro windowsMigrationPrepare
  StrCpy $JiwoMigrationDestination $INSTDIR
  !insertmacro windowsMigrationRun Prepare
  ; Recovery may have restored the previous ShortcutName/registry after initial UI setup.
  !insertmacro setLinkVars
!macroend
!macro windowsMigrationStage
  ; Extract into the installer-owned staging directory before changing any existing file.
  ${If} $JiwoNativeUpdate != "1"
    StrCpy $INSTDIR "$PLUGINSDIR\jiwo-stage"
  ${EndIf}
  SetOutPath $INSTDIR
  StrCpy $JiwoDiagnosticPhase "payload-extract"
  !insertmacro installApplicationFiles
  StrCpy $JiwoDiagnosticPhase "payload-extracted"
  !ifdef UNINSTALLER_ICON
    File /oname=uninstallerIcon.ico "${UNINSTALLER_ICON}"
  !endif
  ${If} $JiwoNativeUpdate != "1"
    StrCpy $INSTDIR $JiwoMigrationDestination
    SetOutPath $INSTDIR
    !insertmacro windowsMigrationRun Apply
  ${EndIf}
!macroend
!macro customInstall
  ; Finalize validates the complete installed payload before durable commit.
  ; Do not start another PowerShell just to repeat the same validation here.
!macroend
!macro windowsMigrationFinalize
  ${If} $JiwoPreserveShortcuts == "1"
    WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" ShortcutName "$oldShortcutName"
  ${EndIf}
  WriteRegDWORD SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" JiwoVersionCode ${JIWO_VERSION_CODE}
  ${If} $JiwoNativeUpdate == "1"
    ; Stock NSIS has completed extraction and registration before this hook.
    StrCpy $JiwoMigrationCommitted "1"
  ${Else}
  !insertmacro windowsMigrationRun Finalize
  StrCpy $JiwoDiagnosticPhase "completion-marker"
  FileOpen $0 "$PLUGINSDIR\jiwo-committed.txt" r
  IfErrors jiwo_commit_failed
  FileRead $0 $1
  FileClose $0
  ${If} $1 == "${JIWO_VERSION_CODE}"
    StrCpy $JiwoMigrationCommitted "1"
    Goto jiwo_commit_ready
  ${EndIf}
  jiwo_commit_failed:
    DetailPrint "Finalize: missing or invalid installation completion marker: $PLUGINSDIR\jiwo-committed.txt"
    MessageBox MB_OK|MB_ICONSTOP "安装失败（Finalize）：安装完成标记缺失或与目标构建号不符。$\r$\n$PLUGINSDIR\jiwo-committed.txt" /SD IDOK
    SetErrorLevel 1
    Abort
  jiwo_commit_ready:
  ${EndIf}
  StrCpy $JiwoDiagnosticPhase "finalized"
  ; WScript reconciliation can replace the link property store; restore the stable AUMI.
  ${If} $JiwoPreserveShortcuts != "1"
  ${If} ${FileExists} "$newStartMenuLink"
    WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
  ${EndIf}
  ${If} $JiwoPreserveAndrowsDesktop != "1"
  ${AndIf} ${FileExists} "$newDesktopLink"
    WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
  ${EndIf}
  ${EndIf}
!macroend

!macro customHeader
!ifndef BUILD_UNINSTALLER
!ifmacrodef jiwoUpdateFunctions
  !insertmacro jiwoUpdateFunctions
!endif
Function JiwoMigrationOnUserAbort
  StrCpy $JiwoMigrationCancelled "1"
FunctionEnd

Function .onInstFailed
  ; Preserve the failure-time NSIS flag and process errorlevel, not Win32 errno.
  StrCpy $JiwoDiagnosticErrorFlag "0"
  ${If} ${Errors}
    StrCpy $JiwoDiagnosticErrorFlag "1"
  ${EndIf}
  GetErrorLevel $JiwoDiagnosticExitCode
  StrCpy $JiwoFailureContext "NSIS"
  ${If} $JiwoMigrationCancelled == "1"
    StrCpy $JiwoFailureContext "Cancelled"
  ${EndIf}
  ${If} $JiwoMigrationDestination == ""
  ${AndIf} $JiwoMigrationCancelled != "1"
    ; Native update failure reporting must never enable manual rollback.
    StrCpy $JiwoMigrationScope current
    ${If} $installMode == "all"
      StrCpy $JiwoMigrationScope all
    ${EndIf}
    ExecWait '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\windows-migration.ps1" -Action Report -FailureContext NSIS -Destination "$INSTDIR" -Scope "$JiwoMigrationScope" -Manifest "$PLUGINSDIR\windows-migration-manifest.json" -NsisPhase "$JiwoDiagnosticPhase" -NsisHelperAction "$JiwoDiagnosticHelperAction" -NsisHelperExit "$JiwoDiagnosticHelperExit" -NsisHelperLaunchFailed "$JiwoDiagnosticHelperLaunchFailed" -NsisErrorFlag "$JiwoDiagnosticErrorFlag" -NsisExitCode "$JiwoDiagnosticExitCode" -NsisNativeUpdate "$JiwoNativeUpdate"' $0
  ${EndIf}
  ${If} $JiwoMigrationDestination != ""
    GetTempFileName $JiwoFailureFile
    Delete "$JiwoFailureFile"
    ClearErrors
    StrCpy $0 "-1"
    ExecWait '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\windows-migration.ps1" -Action Rollback -FailureContext "$JiwoFailureContext" -Destination "$JiwoMigrationDestination" -Scope "$JiwoMigrationScope" -Manifest "$PLUGINSDIR\windows-migration-manifest.json" -ErrorFile "$JiwoFailureFile" -NsisPhase "$JiwoDiagnosticPhase" -NsisHelperAction "$JiwoDiagnosticHelperAction" -NsisHelperExit "$JiwoDiagnosticHelperExit" -NsisHelperLaunchFailed "$JiwoDiagnosticHelperLaunchFailed" -NsisErrorFlag "$JiwoDiagnosticErrorFlag" -NsisExitCode "$JiwoDiagnosticExitCode" -NsisNativeUpdate "$JiwoNativeUpdate"' $0
    ${If} ${Errors}
    ${OrIf} $0 != 0
      !insertmacro windowsMigrationShowFailure "Rollback" "$0"
    ${Else}
      DetailPrint "Rollback completed."
    ${EndIf}
    SetErrorLevel 1
  ${EndIf}
  !ifdef JIWO_VISIBLE_UPDATE_INCLUDE
    ${If} $JiwoMigrationCancelled != "1"
      Call JiwoUpdateFailureActions
    ${EndIf}
  !endif
FunctionEnd
!endif
!macroend

; The application directory may already be gone. Use the embedded helper,
; and keep the link if its target or arguments cannot be verified.
!macro windowsMigrationRemoveOwnedDesktopLink
  InitPluginsDir
  File /oname=$PLUGINSDIR\jiwo-uninstall-helper.ps1 "${JIWO_MIGRATION_SCRIPT}"
  ClearErrors
  StrCpy $R0 "-1"
  ExecWait '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\jiwo-uninstall-helper.ps1" -Action CheckDesktopOwnership -DesktopShortcut "$oldDesktopLink" -Destination "$INSTDIR"' $R0
  ${IfNot} ${Errors}
  ${AndIf} $R0 == 0
    WinShell::UninstShortcut "$oldDesktopLink"
    Delete "$oldDesktopLink"
  ${EndIf}
  ClearErrors
!macroend
