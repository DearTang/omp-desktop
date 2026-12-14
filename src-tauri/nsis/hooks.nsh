; NSIS installer hooks for OMP Desktop (pure ASCII).
;
; Background:
; Enterprise EDR/antivirus processes (running as SYSTEM / RmCritical) briefly
; hold a shared read handle on the old `ompdesktop.exe` right after the app
; exits for auto-update. Tauri's `CheckIfAppIsRunning` calls RestartManager
; `RmGetList`, receives `RmRebootReasonPermissionDenied`, and aborts silent
; installs immediately even though the app itself is no longer running and the
; file can be renamed cleanly.
;
; Strategy:
; Before `CheckIfAppIsRunning`, probe the existing main binary with
; `CreateFileW(GENERIC_WRITE, FILE_SHARE_READ|WRITE|DELETE, OPEN_EXISTING)`.
; Windows always rejects `GENERIC_WRITE` on a running executable image
; (`INVALID_HANDLE_VALUE`), so:
; - If write-open fails, the app is still running -> leave it untouched for
;   Tauri's native `CheckIfAppIsRunning` prompt/shutdown.
; - If write-open succeeds, no process is executing it -> close handle and
;   rename the old binary to `.old`, clearing the original path of EDR handles
;   so `CheckIfAppIsRunning` and `File` proceed cleanly.
; - `.onInstFailed` restores `.old` if installation aborts later.

Var OmpMovedTargetExe
Var OmpMovedOldExe

!macro NSIS_HOOK_PREINSTALL
  StrCpy $OmpMovedTargetExe ""
  StrCpy $OmpMovedOldExe ""

  ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    Push $0
    Push $1
    StrCpy $1 0

    omp_preinstall_probe:
      ; GENERIC_WRITE (0x40000000), FILE_SHARE_READ|WRITE|DELETE (7),
      ; OPEN_EXISTING (3), FILE_ATTRIBUTE_NORMAL (0x80)
      System::Call 'kernel32::CreateFileW(w "$INSTDIR\${MAINBINARYNAME}.exe", i 0x40000000, i 7, p 0, i 3, i 0x80, p 0) p .r0'
      ${If} $0 != -1
      ${AndIf} $0 != 0
        System::Call 'kernel32::CloseHandle(p r0)'
        Delete "$INSTDIR\${MAINBINARYNAME}.exe.old"
        ClearErrors
        Rename "$INSTDIR\${MAINBINARYNAME}.exe" "$INSTDIR\${MAINBINARYNAME}.exe.old"
        ${IfNot} ${Errors}
          StrCpy $OmpMovedTargetExe "$INSTDIR\${MAINBINARYNAME}.exe"
          StrCpy $OmpMovedOldExe "$INSTDIR\${MAINBINARYNAME}.exe.old"
        ${EndIf}
        Goto omp_preinstall_done
      ${EndIf}

      ; Only wait briefly in silent updates (e.g. kernel still releasing image
      ; section right after exit, or antivirus taking an exclusive scan lock).
      ; Interactive installs fall through immediately to CheckIfAppIsRunning.
      ${If} ${Silent}
      ${AndIf} $1 < 6
        IntOp $1 $1 + 1
        Sleep 500
        Goto omp_preinstall_probe
      ${EndIf}

    omp_preinstall_done:
    Pop $1
    Pop $0
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} $OmpMovedOldExe != ""
    ${If} ${FileExists} "$OmpMovedOldExe"
      Delete "$OmpMovedOldExe"
      ${If} ${FileExists} "$OmpMovedOldExe"
        Delete /REBOOTOK "$OmpMovedOldExe"
      ${EndIf}
    ${EndIf}
    StrCpy $OmpMovedOldExe ""
    StrCpy $OmpMovedTargetExe ""
  ${EndIf}
!macroend

Function .onInstFailed
  ${If} $OmpMovedOldExe != ""
    ${IfNot} ${FileExists} "$OmpMovedTargetExe"
      ${If} ${FileExists} "$OmpMovedOldExe"
        Rename "$OmpMovedOldExe" "$OmpMovedTargetExe"
      ${EndIf}
    ${EndIf}
  ${EndIf}
FunctionEnd
