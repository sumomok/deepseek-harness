# Custom NSIS include for the DSH Desktop installer.
#
# app-builder-lib picks this file up by name, not by configuration:
# `NsisTarget.computeCommonInstallerScriptHeader` resolves
# `getResource(options.include, "installer.nsh")` against the buildResources
# directory (`electron-builder.yml` → `directories.buildResources: build`) and
# prepends it to the generated script. Both compilations receive it — the
# uninstaller is the same `installer.nsi` compiled with `-DBUILD_UNINSTALLER` —
# so a macro defined here is picked up by the `!ifmacrodef` hooks on both sides,
# and everything here must be legal inside an `un.` function: no `Call`, no
# function definitions, plugin calls and inline LogicLib only. The file is
# source, not a build product — `.gitignore` lists the generated icons
# individually so this one stays tracked.
#
# Four hooks are defined:
#
#   customCheckAppRunning — the entire "is the app still running" step, for the
#                           installer (installSection.nsh) and the uninstaller
#                           (uninstaller.nsh, `un.checkAppRunning`).
#   customInit            — waits for an observed-elevation update owner and
#                           moves the process out of $INSTDIR before pages run
#                           (installer.nsi). Process sweeping waits until the
#                           atomic install section has staged the new version.
#   customRemoveFiles     — replaces the uninstaller's per-file staging of
#                           $INSTDIR, whose destination paths run past MAX_PATH
#                           (uninstaller.nsh, un.atomicRMDir).
#   customFinishPage      — the wizard's finish page, so an update needs no
#                           click and restarts the app itself once the atomic
#                           install commits.

# ── Why the template's own check cannot be used ─────────────────────────────
#
# `CHECK_APP_RUNNING` (include/allowOnlyOneInstallerInstance.nsh:32-43) hands the
# whole step to `customCheckAppRunning` when one is defined, and that is the only
# usable granularity: the pieces underneath are wrong in ways a wrapper cannot
# repair.
#
# `FIND_PROCESS` (:64-79) takes a file name and, on its PowerShell branch (:66),
# ignores it: it counts every process whose executable path starts with
# `$INSTDIR` and answers "the app is running" whenever that count is non-zero.
# The prefix is used raw, with no trailing separator, and .NET's
# `String.StartsWith("")` is true for every string — so an `$INSTDIR` that did
# not resolve makes **every process on the machine** the app, the installer
# included. `KILL_PROCESS` (:81-103) then walks that same match set with
# `Stop-Process -Force`, most of which fails, `_CHECK_APP_RUNNING` (:105-166)
# finds survivors on its second pass (`$R1 > 1`), and the run ends at the
# `appCannotBeClosed` box whose Retry re-enters the identical loop. A real
# machine reached exactly that state with an install directory holding no
# running process at all.
#
# `KILL_PROCESS` is also pid-only, never a process tree, and its no-PowerShell
# branch matches one image name — so the app's server, whose children hold the
# same files it does, survives either branch.

# ── What this check does instead ────────────────────────────────────────────
#
# Three kinds of process can hold a file inside the install directory:
#
#   ${APP_EXECUTABLE_FILENAME}  the app, asked to quit a moment ago,
#   node.exe                    its embedded server, under resources\runtime\bin,
#   elevate.exe                 the updater's own launcher, under resources.
#
# The first two are on their way out, so they are waited for and only then
# killed, each with its process tree — the server's children (shells, language
# servers) hold the same files it does.
#
# elevate.exe is the opposite in both directions. It cannot be waited for:
# electron-updater starts it from `process.resourcesPath`, inside the install
# directory, and it holds `ShellExecuteExW` + `WaitForSingleObject` on this
# installer for the whole run, so waiting for it is waiting for ourselves. And
# it must never be tree-killed: this installer is its child. It is stopped
# first, alone, and without `/T`, which also detaches this process from the
# app's descendants before anything else is killed with `/T`.
#
# Three invariants hold whatever the machine looks like:
#
#   1. `$INSTDIR` is not trusted. A path prefix is used only when it is an
#      absolute drive path longer than a volume root, the directory exists, and
#      it holds this product's executable. Anything else falls back to matching
#      exact image names, which is why `node.exe` is only ever matched under a
#      verified prefix — every other `node` on the machine belongs to someone
#      else. `elevate.exe` is safe by name because the fallback reaches it only
#      through this process's own ancestor chain.
#   2. This process is never a match. Its pid is excluded from every kill set,
#      and the two image names it matches by are neither the installer's
#      (`… Setup <version>.exe`) nor the uninstaller's (`Uninstall ….exe`).
#   3. Nothing here opens a dialog. A blocking box the user cannot satisfy is
#      how the template's version dead-ends; a launcher of ours holding a file
#      is this installer's problem to solve, not the user's.

# How long the app and its server may take to leave on their own before they
# are killed. The whole wait happens inside one PowerShell process, so the
# budget is wall-clock time rather than a poll count paying for a process start.
!define dshQuitGraceSeconds 10

# Upper bound on the sweep, generous against a machine that is paging: the
# grace period plus the kills. Expiry is reported as a non-zero result and
# takes the fallback branch.
!define dshSweepTimeout 45000

# The two match sets, written as PowerShell fragments and shared by the wait and
# the kills so they cannot drift apart. `$$` emits one literal `$`.
#
# `dshOurs`: this product's app and server. The image name must match exactly;
# the path must match too whenever a prefix was verified.
# `dshHelper`: the updater's launcher under the verified prefix.
!define dshOurs "$$_.ProcessId -ne $$self -and $$names -contains $$_.Name -and (-not $$root -or ($$_.Path -and $$_.Path.StartsWith($$root, 'CurrentCultureIgnoreCase')))"
!define dshHelper "$$_.Name -eq 'elevate.exe' -and $$_.Path -and $$_.Path.StartsWith($$root, 'CurrentCultureIgnoreCase')"

# Declared once per compilation so installer and uninstaller hooks share the
# globals without redeclaration warnings. `$dshInstallCommitted` exists only on
# the installer side because the uninstaller never reads it.
!macro dshDeclareCommittedVar
  !ifndef DSH_COMMITTED_DECLARED
    !define DSH_COMMITTED_DECLARED
    !ifndef BUILD_UNINSTALLER
      Var /GLOBAL dshInstallCommitted
    !endif
  !endif
!macroend

!macro dshDeclareVars
  !insertmacro dshDeclareCommittedVar
  !ifndef DSH_VARS_DECLARED
    !define DSH_VARS_DECLARED
    Var /GLOBAL dshRoot
    Var /GLOBAL dshSelf
    Var /GLOBAL dshProbe
    Var /GLOBAL dshLen
    Var /GLOBAL dshResult
  !endif
!macroend

# Resolve $dshRoot to an install directory safe to use as a path prefix, or to
# the empty string when there is none. `$INSTDIR` reaches this macro from four
# different places — the registry, the wizard's directory page, the uninstaller's
# `_?=` argument, and a compiled-in default — and an unresolved one is the input
# that turns a prefix match into "every process on this machine".
#
# The prefix always ends in a separator, so a sibling directory whose name
# begins with the same characters cannot match.
!macro dshResolveRoot
  StrCpy $dshRoot ""
  StrCpy $dshProbe $INSTDIR 2 1
  StrLen $dshLen $INSTDIR
  ${if} $dshProbe == ":\"
  ${andIf} $dshLen > 3
  ${andIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    StrCpy $dshProbe $INSTDIR "" -1
    ${if} $dshProbe == "\"
      StrCpy $dshRoot "$INSTDIR"
    ${else}
      StrCpy $dshRoot "$INSTDIR\"
    ${endif}
    DetailPrint "Stopping this product's processes under $dshRoot"
  ${else}
    DetailPrint "No verified install directory; stopping by exact image name only"
  ${endif}
!macroend

# Clear this product's processes out of the install directory.
#
# The sweep runs in one PowerShell process rather than one per poll, because the
# query costs more than the 500 ms between polls. It reports 0 once it has done
# its work, 3 when the machine has no `Get-CimInstance`, and whatever PowerShell
# exits with otherwise — an install path containing a single quote parses as a
# syntax error here, which is a fallback rather than a wrong match set.
#
# The fallback can only work by image name: it force-stops `elevate.exe`, alone
# and without `/T`, and tree-kills the app, which takes the server it started
# with it. A bare `node.exe` is never killed there.
!macro dshSweep
  !insertmacro dshDeclareVars
  System::Call 'kernel32::GetCurrentProcessId()i.s'
  Pop $dshSelf
  !insertmacro dshResolveRoot

  nsExec::Exec /TIMEOUT=${dshSweepTimeout} `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$$ErrorActionPreference='SilentlyContinue'; if (-not (Get-Command Get-CimInstance)) { exit 3 }; $$self=$dshSelf; $$root='$dshRoot'; $$names=@('${APP_EXECUTABLE_FILENAME}'); if ($$root) { $$names+='node.exe' }; function M { Get-CimInstance Win32_Process | Where-Object { ${dshOurs} } }; $$p=$$self; for ($$i=0; $$i -lt 8 -and $$p; $$i++) { $$q=Get-CimInstance Win32_Process -Filter ('ProcessId='+$$p); if (-not $$q) { break }; if ($$q.Name -eq 'elevate.exe' -and $$p -ne $$self) { Stop-Process -Id $$p -Force; break }; $$p=$$q.ParentProcessId }; if ($$root) { Get-CimInstance Win32_Process | Where-Object { ${dshHelper} } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force } }; $$d=(Get-Date).AddSeconds(${dshQuitGraceSeconds}); while ((Get-Date) -lt $$d -and @(M).Count -gt 0) { Start-Sleep -Milliseconds 500 }; M | ForEach-Object { & '$SYSDIR\taskkill.exe' /PID $$_.ProcessId /T /F | Out-Null }; Start-Sleep -Milliseconds 300; exit 0"`
  Pop $dshResult

  ${if} $dshResult != 0
    DetailPrint "PowerShell sweep unavailable ($dshResult); stopping by image name"
    nsExec::Exec `"$SYSDIR\taskkill.exe" /F /IM "elevate.exe"`
    Pop $dshProbe
    nsExec::Exec `"$SYSDIR\taskkill.exe" /F /T /IM "${APP_EXECUTABLE_FILENAME}"`
    Pop $dshProbe
    Sleep 1000
  ${endif}
!macroend

# The install section reaches this before `uninstallOldVersion`, silent or not
# (installSection.nsh), and the uninstaller reaches it before `un.atomicRMDir`
# from either its silent `un.onInit` path or its section (uninstaller.nsh). That
# covers every point at which a live process can hold a file the next step has
# to move, which is why there is no second copy of this in `customInit`: `.onInit`
# runs before the directory page has settled `$INSTDIR`, so a sweep there would
# be matching against a value that is still provisional.
!macro customCheckAppRunning
  !insertmacro dshSweep
!macroend

# ── Installer initialization ────────────────────────────────────────────────
#
# Wait for an observed-elevation update owner before leaving `$INSTDIR`. The
# process sweep itself runs inside the atomic install section right before the
# directory swap so a cancelled wizard or failed pre-flight never stops the
# running app. An observed-elevation update keeps its shell alive until
# ShellExecuteEx has returned; wait for that exact owner before proceeding. A
# timeout is a refusal, never permission to force the owner shut. Old clients
# omit this option and keep their existing installer path.
!macro dshWaitUpdateOwner
  !insertmacro dshDeclareVars
  ${GetParameters} $dshProbe
  ClearErrors
  ${GetOptions} $dshProbe "--dsh-update-owner-pid=" $dshLen
  ${ifNot} ${Errors}
    ${if} $dshLen <= 0
      Abort "Invalid update owner process"
    ${endif}
    Push $0
    System::Call 'kernel32::OpenProcess(i 0x00100000, i 0, i $dshLen)p.r0 ?e'
    Pop $dshResult
    StrCpy $dshProbe $0
    Pop $0
    ${if} $dshProbe != 0
      System::Call 'kernel32::WaitForSingleObject(p $dshProbe, i 30000)i.s'
      Pop $dshResult
      System::Call 'kernel32::CloseHandle(p $dshProbe)'
      ${if} $dshResult != 0
        Abort "The application did not finish the update hand-off; no files were replaced"
      ${endif}
    ${else}
      # ?e captured GetLastError in the OpenProcess call, before any NSIS effect.
      # ERROR_INVALID_PARAMETER means this nonzero PID has already exited.
      ${if} $dshResult != 87
        Abort "The update owner could not be verified; no files were replaced"
      ${endif}
    ${endif}
  ${endif}
!macroend

!macro customInit
  !insertmacro dshWaitUpdateOwner
  # A directory that is any process's current directory can be neither renamed
  # nor deleted, and `.onInit` opens with `SetOutPath $INSTDIR`
  # (`installer.nsi`), which makes this process one of them. It can be one
  # already: an update is started by electron-updater from the running app, and
  # an app launched from its shortcut has the install directory as its working
  # directory, which elevate.exe and the installer both inherit. The install
  # section sets $OUTDIR back to $INSTDIR before it writes anything there.
  SetOutPath $TEMP
!macroend


# ── Old version removal ─────────────────────────────────────────────────────
#
# What goes wrong without it: the update runs the old uninstaller with
# `--updated`, whose uninstall section stages every file out of $INSTDIR into
# `$PLUGINSDIR\old-install` and only then deletes it (`uninstaller.nsh`,
# `un.atomicRMDir`). $PLUGINSDIR is under %TEMP%, so each staged path is the
# temp directory's prefix plus the file's path relative to $INSTDIR — for an
# install to `D:\soft\DSH Desktop` that prefix is 34 characters longer than the
# one it replaces.
#
# The deepest file the server closure ships sits 208 characters below $INSTDIR:
#
#   resources\server\node_modules\@earendil-works\pi-ai\node_modules
#     \@mistralai\mistralai\esm\models\operations\getchatcompletionfieldoptions
#     countsv1observabilitychatcompletionfieldsfieldnameoptionscountspost.js
#
# 53 + 208 = 261, one character past MAX_PATH. NSIS is not long-path aware, so
# the `Rename` behind that move is a plain `MoveFileW` and fails with
# ERROR_PATH_NOT_FOUND (3). `un.atomicRMDir` hands back the name it could not
# move, the section prints `File is busy, aborting:` — which is misleading,
# nothing holds the file — restores what it had already moved, and `Abort`s,
# so the uninstaller exits with 2.
#
# `uninstallOldVersion` (`include/installUtil.nsh`) reads any non-zero exit as
# transient: it sleeps a second and runs the uninstaller again, five times over,
# and then shows `$(appCannotBeClosed)` — 「DSH Desktop 无法关闭」— whose Retry
# jumps straight back to another attempt. The overlong path is the same path
# every time, so the loop cannot converge and Retry never gets anywhere. The
# same abort is what surfaces as 「Failed to uninstall old application files…:
# 2」 when that box is answered with Cancel instead.
#
# `customRemoveFiles` is the template's own hook for replacing that block
# (`uninstaller.nsh`, `!ifmacrodef customRemoveFiles`), and replacing it is what
# removes the failure at its source. $INSTDIR is renamed **as one directory**
# into a sibling of itself, which
#
#   * leaves every path below it exactly as long as it already was, so no file
#     can be pushed past MAX_PATH however deep the payload grows,
#   * stays on the install volume, making it a metadata rename instead of the
#     322 MB cross-volume copy the per-file move performed — five times, ten
#     seconds each, before the dialog even appeared, and
#   * is still atomic, and more so: one rename either takes the whole tree or
#     leaves every file where it was, with no half-finished move to unwind.
#
# NTFS renames a directory even when it contains running images, so this also
# survives what the per-file move could not.
#
# The staging name is a sibling rather than a suffix on $INSTDIR itself
# (`…\DSH Desktop.old`): a suffix lengthens every path below it, which is the
# bug this macro exists to remove.
#
# When the rename cannot be done — no parent to write into, every staging name
# taken by a directory that will not clear, or the rename refused — the
# fallback is `RMDir /r $INSTDIR`, exactly what the template does for a plain
# uninstall. That gives up the rollback window, but a best-effort delete lets
# the install carry on; aborting here is what produced a dialog the user could
# not get past.

# Staging directory beside the install directory, numbered so one left behind
# by an install that was killed mid-rename cannot block the next one.
!define dshStageDirName "~dsh-old"
!define dshStageNameAttempts 20

# Retained retry count constant for shared installer/uninstaller conventions.
!define dshStageRenameAttempts 6

!macro customRemoveFiles
  Var /GLOBAL dshStageParent
  Var /GLOBAL dshStagePath
  Var /GLOBAL dshStageIndex

  # `un.onInit` runs `SetOutPath $INSTDIR`, and a directory that is a process's
  # current directory cannot be renamed. Leave it before touching anything.
  SetOutPath $TEMP

  ${ifNot} ${isUpdated}
    # A plain uninstall never staged anything, and deleting in place walks the
    # original paths, which were short enough to install in the first place.
    Goto dshRemoveInPlace
  ${endif}

  ${StdUtils.GetParentPath} $dshStageParent "$INSTDIR"
  ${if} $dshStageParent == ""
  ${orIf} $dshStageParent == "$INSTDIR"
    DetailPrint "No parent directory to stage $INSTDIR into; removing it in place."
    Goto dshRemoveInPlace
  ${endif}

  StrCpy $dshStageIndex 0

  dshPickStage:
    StrCpy $dshStagePath "$dshStageParent\${dshStageDirName}$dshStageIndex"
    ${ifNot} ${FileExists} "$dshStagePath"
      Goto dshStagePicked
    ${endif}

    # Left over from an install that did not get to delete it. Clear it and
    # take the name back; only step to the next one if it will not go.
    RMDir /r "$dshStagePath"
    ${ifNot} ${FileExists} "$dshStagePath"
      Goto dshStagePicked
    ${endif}

    IntOp $dshStageIndex $dshStageIndex + 1
    ${if} $dshStageIndex < ${dshStageNameAttempts}
      Goto dshPickStage
    ${endif}

    DetailPrint "No free staging name beside $INSTDIR; removing it in place."
    Goto dshRemoveInPlace

  dshStagePicked:
    ClearErrors
    Rename "$INSTDIR" "$dshStagePath"
    ${ifNot} ${Errors}
      RMDir /r "$dshStagePath"
      Goto dshFilesRemoved
    ${endif}
    DetailPrint "Could not rename $INSTDIR aside; removing it in place."

  dshRemoveInPlace:
    RMDir /r "$INSTDIR"

  dshFilesRemoved:
!macroend

# ── Finish page ─────────────────────────────────────────────────────────────
#
# An update installs with the progress page visible and no wizard: the
# directory page is already skipped for `--updated` runs by the template
# (`assistedInstaller.nsh` → `skipPageIfUpdated`), which leaves the finish page
# as the only thing standing between a finished install and the app being back.
# Aborting in its PRE skips it, and MUI has already set `SetAutoClose true` from
# `.onGUIInit` (Contrib/Modern UI 2/Pages/Finish.nsh) — that define exists
# because the finish page needs the progress page not to wait, and it applies
# just as well when the finish page then removes itself.
#
# Restarting the app is ours to do for the same reason: the template's own
# relaunch is `${if} ${isForceRun} ${andIf} ${Silent}` (installSection.nsh), so
# a visible install never reaches it however `--force-run` is passed. Both
# launch paths require `$dshInstallCommitted == "1"` so a failed install never
# starts a broken binary.
!macro customFinishPage
  !insertmacro dshDeclareCommittedVar
  Function dshFinishPre
    ${if} ${isUpdated}
      ${if} $dshInstallCommitted == "1"
        # ExecShellAsUser hands the launch to the shell, so the app starts with
        # the user's own token rather than inheriting the installer's elevated
        # one — an elevated app would write files the ordinary session cannot
        # read back.
        ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "--updated"
      ${endif}
      Abort
    ${endif}
  FunctionEnd
  !define MUI_PAGE_CUSTOMFUNCTION_PRE dshFinishPre

  # A first install still ends on the ordinary finish page with its run
  # checkbox; only the update path skips it.
  Function dshStartApp
    ${if} $dshInstallCommitted == "1"
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" ""
    ${endif}
  FunctionEnd
  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_FUNCTION "dshStartApp"
  !insertmacro MUI_PAGE_FINISH
!macroend
