/**
 * Patches app-builder-lib's Windows NSIS installer generation at pack time so
 * upgrades stage into a random sibling directory, verify space and extracted
 * sentinels, sweep running processes only after staging succeeds, and promote
 * atomically with rollback before cleaning up the previous install.
 */

'use strict'

const { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { dirname, join } = require('node:path')

/** Pinned app-builder-lib version whose NSIS templates this patcher targets. */
const EXPECTED_APP_BUILDER_LIB_VERSION = '26.15.3'

/** Symbol storing active installer settings on NsisTarget.prototype. */
const PATCH_SYMBOL = Symbol.for('@deepseek-ai/dsh-desktop-shell/atomic-installer')

/** Temporary %TEMP% payload headroom in MiB for 7za.exe, app-64.7z, and archive overhead. */
const TEMP_PAYLOAD_MIB = 260

/** Safety reserve in MiB kept free per distinct volume during standalone NSIS install. */
const VOLUME_RESERVE_MIB = 512

/**
 * Resolve app-builder-lib strictly through electron-builder and verify its
 * pinned version.
 * @returns {{ version: string, packageDir: string, require: NodeRequire }} Resolved package metadata and loader.
 */
function resolveAppBuilderLib() {
  const fromBuilder = createRequire(require.resolve('electron-builder'))
  const pkgPath = fromBuilder.resolve('app-builder-lib/package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  if (pkg.version !== EXPECTED_APP_BUILDER_LIB_VERSION) {
    throw new Error(
      `nsis-atomic-installer: expected app-builder-lib@${EXPECTED_APP_BUILDER_LIB_VERSION}, got ${pkg.version} at ${pkgPath}`,
    )
  }
  return { version: pkg.version, packageDir: dirname(pkgPath), require: fromBuilder }
}

/**
 * Sum cluster-aligned byte sizes across listed third-party packages and select
 * the first concrete `<pkg>/package.json` sentinel relative to `nodeModulesDir`.
 * Symlinks are skipped rather than followed.
 * @param {string} nodeModulesDir - Absolute path to the staged `node_modules` directory.
 * @param {readonly string[]} packageNames - Package paths relative to `nodeModulesDir` (for example `@scope/pkg`).
 * @param {number} [clusterBytes=4096] - NTFS cluster allocation granularity in bytes.
 * @returns {{ unpackedKb: number, sentinel: string }} Cluster-aligned size in KiB and Windows-style sentinel path.
 */
function measureClusterAlignedKb(nodeModulesDir, packageNames, clusterBytes = 4096) {
  if (!Number.isInteger(clusterBytes) || clusterBytes <= 0) {
    throw new Error(`nsis-atomic-installer: clusterBytes must be a positive integer, got ${clusterBytes}`)
  }
  if (packageNames.length === 0) {
    return { unpackedKb: 0, sentinel: '' }
  }

  let totalBytes = 0
  let sentinel = ''
  const sortedNames = [...packageNames].sort()

  for (const name of sortedNames) {
    const pkgDir = join(nodeModulesDir, name)
    const rootStat = lstatSync(pkgDir)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue

    const manifestPath = join(pkgDir, 'package.json')
    if (sentinel === '' && existsSync(manifestPath)) {
      const manifestStat = lstatSync(manifestPath)
      if (!manifestStat.isSymbolicLink() && manifestStat.isFile()) {
        sentinel = `${name.replace(/\//g, '\\')}\\package.json`
      }
    }

    const stack = [pkgDir]
    while (stack.length > 0) {
      const current = stack.pop()
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const entryPath = join(current, entry.name)
        const stat = lstatSync(entryPath)
        if (stat.isSymbolicLink()) continue
        if (stat.isDirectory()) {
          stack.push(entryPath)
        } else if (stat.isFile()) {
          totalBytes += Math.ceil(stat.size / clusterBytes) * clusterBytes
        }
      }
    }
  }

  if (sentinel === '') {
    throw new Error(`nsis-atomic-installer: no concrete package.json sentinel found under ${nodeModulesDir}`)
  }
  return { unpackedKb: Math.ceil(totalBytes / 1024), sentinel }
}

/**
 * Assert that `source` contains every exact anchor string.
 * @param {string} source - Template text to check.
 * @param {readonly string[]} anchors - Required literal substrings.
 * @param {string} label - Context label included in error messages.
 */
function assertAnchors(source, anchors, label) {
  for (const anchor of anchors) {
    if (!source.includes(anchor)) {
      throw new Error(`nsis-atomic-installer: missing expected anchor in ${label}: ${anchor}`)
    }
  }
}

/**
 * Replace one required literal occurrence in `source` using a function replacer
 * so `$` characters in the replacement stay literal.
 * @param {string} source - Input template text.
 * @param {string} target - Exact literal substring expected exactly once.
 * @param {string} replacement - Replacement text.
 * @param {string} label - Context label included in error messages.
 * @returns {string} Updated text.
 */
function replaceExactOnce(source, target, replacement, label) {
  const first = source.indexOf(target)
  if (first === -1) {
    throw new Error(`nsis-atomic-installer: missing expected anchor in ${label}: ${target}`)
  }
  if (source.indexOf(target, first + target.length) !== -1) {
    throw new Error(`nsis-atomic-installer: expected unique anchor in ${label}: ${target}`)
  }
  return source.slice(0, first) + replacement + source.slice(first + target.length)
}

/**
 * Escape a string for safe inclusion inside a double-quoted NSIS `!define`.
 * @param {string} value - Raw string value.
 * @param {string} label - Define name included in error messages.
 * @returns {string} Escaped literal without quotes.
 */
function escapeNsisDefine(value, label) {
  if (typeof value !== 'string' || /[\r\n\0]/.test(value)) {
    throw new Error(`nsis-atomic-installer: invalid NSIS define value for ${label}`)
  }
  return value.replace(/\$/g, '$$').replace(/"/g, '$\\"')
}

/**
 * Build the replacement `installUtil.nsh` script, stripping the unused
 * `handleUninstallResult` function/macro (avoiding `-WX` warning 6010) and
 * keeping `uninstallOldVersion` non-blocking and error-clean for post-promote
 * best-effort cleanup.
 * @param {string} originalInstallUtil - Raw contents of `templates/nsis/include/installUtil.nsh`.
 * @returns {string} Patched `installUtil.nsh` contents.
 */
function buildAtomicInstallUtil(originalInstallUtil) {
  const handleFnRe = /Function handleUninstallResult[\s\S]*?FunctionEnd\r?\n\r?\n!macro handleUninstallResult ROOT_KEY[\s\S]*?!macroend\r?\n/
  if (!handleFnRe.test(originalInstallUtil)) {
    throw new Error('nsis-atomic-installer: missing expected anchor in installUtil.nsh: handleUninstallResult')
  }
  let patched = originalInstallUtil.replace(handleFnRe, '')

  const copyAnchor = '  StrCpy $uninstallerFileNameTemp "$PLUGINSDIR\\old-uninstaller.exe"'
  const retryAnchor = '      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY OneMoreAttempt\n      Return'
  const retryAnchorCrlf = retryAnchor.replace(/\n/g, '\r\n')
  const doesNotExistAnchor = '  DoesNotExist:\n    SetErrors'
  const doesNotExistAnchorCrlf = doesNotExistAnchor.replace(/\n/g, '\r\n')

  assertAnchors(patched, ['Function GetInQuotes', 'Function GetFileParent', 'Function uninstallOldVersion', copyAnchor], 'installUtil.nsh')

  patched = replaceExactOnce(
    patched,
    copyAnchor,
    [
      '  ${ifNot} ${FileExists} "$uninstallerFileName"',
      '    DetailPrint "Previous uninstaller not found at $uninstallerFileName; skipping cleanup."',
      '    StrCpy $R0 "not-found"',
      '    ClearErrors',
      '    Return',
      '  ${endif}',
      copyAnchor,
    ].join('\n'),
    'installUtil.nsh',
  )

  if (patched.includes(retryAnchorCrlf)) {
    patched = replaceExactOnce(
      patched,
      retryAnchorCrlf,
      '      DetailPrint "Previous uninstaller did not finish cleanly; continuing with the promoted version."\r\n      ClearErrors\r\n      Return',
      'installUtil.nsh',
    )
    patched = replaceExactOnce(patched, '  OneMoreAttempt:\r\n', '', 'installUtil.nsh')
  } else {
    patched = replaceExactOnce(
      patched,
      retryAnchor,
      '      DetailPrint "Previous uninstaller did not finish cleanly; continuing with the promoted version."\n      ClearErrors\n      Return',
      'installUtil.nsh',
    )
    patched = replaceExactOnce(patched, '  OneMoreAttempt:\n', '', 'installUtil.nsh')
  }

  if (patched.includes(doesNotExistAnchorCrlf)) {
    patched = replaceExactOnce(
      patched,
      doesNotExistAnchorCrlf,
      '  DoesNotExist:\r\n    StrCpy $R0 "not-found"\r\n    ClearErrors',
      'installUtil.nsh',
    )
  } else {
    patched = replaceExactOnce(
      patched,
      doesNotExistAnchor,
      '  DoesNotExist:\n    StrCpy $R0 "not-found"\n    ClearErrors',
      'installUtil.nsh',
    )
  }

  return patched
}

/**
 * Build top-level NSIS globals, helper functions, and `.onGUIEnd` cleanup
 * placed outside `Section "install"`.
 * @returns {string} NSIS helpers script contents.
 */
function buildAtomicHelpers() {
  return `!ifndef DSH_ATOMIC_VARS_DECLARED
  !define DSH_ATOMIC_VARS_DECLARED
  !ifmacrodef dshDeclareCommittedVar
    !insertmacro dshDeclareCommittedVar
  !else
    !ifndef DSH_COMMITTED_DECLARED
      !define DSH_COMMITTED_DECLARED
      Var /GLOBAL dshInstallCommitted
    !endif
  !endif
  Var /GLOBAL dshParent
  Var /GLOBAL dshNewDir
  Var /GLOBAL dshOldDir
  Var /GLOBAL dshOldMoved
  Var /GLOBAL dshNewMoved
  Var /GLOBAL dshOldHklmDir
  Var /GLOBAL dshOldHkcuDir
  Var /GLOBAL dshLastErr
  Var /GLOBAL dshFreeTempMib
  Var /GLOBAL dshFreeInstMib
  Var /GLOBAL dshNeedTempMib
  Var /GLOBAL dshNeedInstMib
  Var /GLOBAL dshNeedTotalMib
  Var /GLOBAL dshTempVol
  Var /GLOBAL dshInstVol
  Var /GLOBAL dshSameVol
  Var /GLOBAL dshAttempt
  Var /GLOBAL dshProbeDir
  Var /GLOBAL dshMoveOk
  Var /GLOBAL dshRelocParent
  Var /GLOBAL dshRelocTemp
  Var /GLOBAL dshTmp
  Var /GLOBAL keepShortcuts
!endif

Function dshStripTrailingSlash
  Exch $0
  Push $1
  dshStripSlashLoop:
    StrCpy $1 $0 1 -1
    \${if} $1 == "\\"
      StrCpy $0 $0 -1
      Goto dshStripSlashLoop
    \${endif}
  Pop $1
  Exch $0
FunctionEnd

Function dshEnsureDriveRootSlash
  Exch $0
  Push $1
  Push $2
  StrLen $1 $0
  StrCpy $2 $0 1 1
  \${if} $1 == 2
  \${andIf} $2 == ":"
    StrCpy $0 "$0\\"
  \${endif}
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function dshRandomHex4
  Exch $0
  Push $1
  Push $2
  Push $3
  StrCpy $3 $0
  StrCpy $0 ""
  System::Call 'ole32::CoCreateGuid(g .r1) i.r2'
  \${if} $2 == 0
    StrCpy $0 $1 4 1
  \${endif}
  \${if} $0 == ""
    System::Call 'kernel32::GetTickCount() i.r1'
    IntOp $1 $1 ^ $3
    IntFmt $0 "%04x" $1
    StrCpy $0 $0 4 -4
  \${else}
    StrCpy $0 "0x$0"
    IntFmt $0 "%04x" $0
  \${endif}
  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function dshFindExistingAncestor
  Exch $0
  Push $1
  Push $2
  Push $3
  StrCpy $1 $0
  \${Do}
    Push $1
    Call dshEnsureDriveRootSlash
    Pop $1
    System::Call 'kernel32::GetFileAttributesW(w r1) i.r2'
    \${if} $2 != -1
      \${ExitDo}
    \${endif}
    \${StdUtils.GetParentPath} $3 "$1"
    \${if} $3 == ""
    \${orIf} $3 == "$1"
      StrCpy $1 ""
      \${ExitDo}
    \${endif}
    StrCpy $1 $3
  \${Loop}
  StrCpy $0 $1
  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function dshResolveVolumeId
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $0
  Call dshEnsureDriveRootSlash
  Pop $1
  StrCpy $4 ""
  System::Call 'kernel32::GetVolumePathNameW(w r1, w .r2, i \${NSIS_MAX_STRLEN}) i.r3'
  \${if} $3 != 0
  \${andIf} $2 != ""
    System::Call 'kernel32::GetVolumeNameForVolumeMountPointW(w r2, w .r4, i \${NSIS_MAX_STRLEN}) i.r3'
    \${if} $3 == 0
      StrCpy $4 ""
    \${endif}
  \${endif}
  \${if} $4 == ""
    StrCpy $3 $1 1 1
    \${if} $3 == ":"
      StrCpy $4 $1 2
    \${endif}
  \${endif}
  StrCpy $0 $4
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function dshSafeRemoveDir
  Exch $0
  Push $1
  Push $2
  Push $3
  StrCpy $1 $0
  \${if} $1 == ""
    Goto dshSafeRmDone
  \${endif}
  Push $1
  Call dshStripTrailingSlash
  Pop $1
  \${if} $1 == ""
    Goto dshSafeRmDone
  \${endif}
  Push $1
  Call dshEnsureDriveRootSlash
  Pop $2
  System::Call 'kernel32::GetFileAttributesW(w r2) i.r3'
  \${if} $3 == -1
    Goto dshSafeRmDone
  \${endif}
  IntOp $2 $3 & 0x400
  \${if} $2 != 0
    DetailPrint "Skip removing linked directory: $1"
    Goto dshSafeRmDone
  \${endif}
  RMDir /r "\\\\?\\$1"
  dshSafeRmDone:
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function dshMoveDirWithRetry
  Exch $0 ; dest
  Exch
  Exch $1 ; src
  Push $2
  Push $3
  Push $4
  Push $5
  StrCpy $4 "0"
  StrCpy $dshAttempt 0
  \${Do}
    IntOp $dshAttempt $dshAttempt + 1
    System::Call 'kernel32::MoveFileExW(w r1, w r0, i 0) i.r3 ?e'
    Pop $dshLastErr
    \${if} $3 != 0
      StrCpy $4 "1"
      \${ExitDo}
    \${endif}
    \${if} $dshLastErr != 5
    \${andIf} $dshLastErr != 32
    \${andIf} $dshLastErr != 33
      \${ExitDo}
    \${endif}
    \${if} $dshAttempt >= 10
      \${ExitDo}
    \${endif}
    IntOp $5 $dshAttempt * 250
    Sleep $5
  \${Loop}
  StrCpy $0 $4
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function dshCleanupAtomic
  \${if} $dshInstallCommitted == "1"
    Return
  \${endif}
  \${if} $dshNewDir != ""
    Push $dshNewDir
    Call dshSafeRemoveDir
    StrCpy $dshNewDir ""
  \${endif}
  \${if} $dshOldMoved == "1"
  \${andIf} $dshNewMoved == ""
  \${andIf} $dshOldDir != ""
    Push $dshOldDir
    Push $INSTDIR
    Call dshMoveDirWithRetry
    Pop $dshMoveOk
    \${if} $dshMoveOk == "1"
      StrCpy $dshOldMoved ""
      StrCpy $dshOldDir ""
    \${endif}
  \${endif}
FunctionEnd

Function .onGUIEnd
  Call dshCleanupAtomic
FunctionEnd
`
}

/**
 * Build the replacement body for `installSection.nsh` (legal inside
 * `Section "install"` — contains no `Function` definitions).
 * @param {string} originalInstallSection - Raw contents of `templates/nsis/installSection.nsh`.
 * @returns {string} Atomic stage-promote-rollback install section body.
 */
function buildAtomicInstallSection(originalInstallSection) {
  assertAnchors(
    originalInstallSection,
    [
      'StrCpy $appExe "$INSTDIR\\${APP_EXECUTABLE_FILENAME}"',
      '!insertmacro setLinkVars',
      '!insertmacro uninstallOldVersion SHELL_CONTEXT',
      '!insertmacro handleUninstallResult SHELL_CONTEXT',
      '!insertmacro installApplicationFiles',
      '!insertmacro registryAddInstallInfo',
      '!insertmacro addStartMenuLink $keepShortcuts',
      '!insertmacro addDesktopLink $keepShortcuts',
      '!ifmacrodef customInstall',
      '${if} ${isForceRun}',
    ],
    'installSection.nsh',
  )

  return `!include installer.nsh

!ifndef APP_64
  !error "nsis-atomic-installer requires APP_64 to be defined"
!endif

InitPluginsDir

\${IfNot} \${Silent}
  SetDetailsPrint textonly
\${endif}

# 1. Reset transaction state before validating paths or touching the filesystem.
StrCpy $dshInstallCommitted ""
StrCpy $dshOldMoved ""
StrCpy $dshNewMoved ""
StrCpy $dshNewDir ""
StrCpy $dshOldDir ""
StrCpy $dshOldHklmDir ""
StrCpy $dshOldHkcuDir ""
StrCpy $dshRelocTemp ""
StrCpy $dshMoveOk "0"
StrCpy $dshSameVol "1"

# 2. Normalize and validate $INSTDIR before reading metadata or writing files.
Push $INSTDIR
Call dshStripTrailingSlash
Pop $INSTDIR
StrLen $0 $INSTDIR
StrCpy $1 $INSTDIR 2 1
\${if} $0 <= 3
\${orIf} $1 != ":\\"
  MessageBox MB_OK|MB_ICONSTOP "安装路径无效，请重新选择安装目录。" /SD IDOK
  SetErrorLevel 2
  Quit
\${endif}
\${StdUtils.NormalizePath} $INSTDIR "$INSTDIR"
Push $INSTDIR
Call dshStripTrailingSlash
Pop $INSTDIR
StrLen $0 $INSTDIR
StrCpy $1 $INSTDIR 2 1
\${if} $0 <= 3
\${orIf} $1 != ":\\"
  MessageBox MB_OK|MB_ICONSTOP "安装路径无效，请重新选择安装目录。" /SD IDOK
  SetErrorLevel 2
  Quit
\${endif}

\${StdUtils.GetParentPath} $dshParent "$INSTDIR"
Push $dshParent
Call dshStripTrailingSlash
Pop $dshParent
\${if} $dshParent == ""
\${orIf} $dshParent == "$INSTDIR"
  MessageBox MB_OK|MB_ICONSTOP "安装路径无效，请重新选择安装目录。" /SD IDOK
  SetErrorLevel 2
  Quit
\${endif}

StrCpy $appExe "$INSTDIR\\\${APP_EXECUTABLE_FILENAME}"

# 3. Read-only snapshot of prior install locations and shortcut preference.
ReadRegStr $dshOldHklmDir HKEY_LOCAL_MACHINE "\${INSTALL_REGISTRY_KEY}" InstallLocation
\${if} $dshOldHklmDir != ""
  \${StdUtils.NormalizePath} $dshOldHklmDir "$dshOldHklmDir"
  Push $dshOldHklmDir
  Call dshStripTrailingSlash
  Pop $dshOldHklmDir
\${endif}

ReadRegStr $dshOldHkcuDir HKEY_CURRENT_USER "\${INSTALL_REGISTRY_KEY}" InstallLocation
\${if} $dshOldHkcuDir != ""
  \${StdUtils.NormalizePath} $dshOldHkcuDir "$dshOldHkcuDir"
  Push $dshOldHkcuDir
  Call dshStripTrailingSlash
  Pop $dshOldHkcuDir
\${endif}

!insertmacro setLinkVars

StrCpy $keepShortcuts "false"
!insertmacro setIsTryToKeepShortcuts
\${if} $isTryToKeepShortcuts == "true"
  ReadRegStr $R1 SHELL_CONTEXT "\${INSTALL_REGISTRY_KEY}" KeepShortcuts
  \${if} $R1 == "true"
  \${andIf} \${FileExists} "$appExe"
    StrCpy $keepShortcuts "true"
  \${endif}
\${endif}

# 4. Multi-volume disk space pre-flight using 64-bit arithmetic in MiB.
DetailPrint "正在检查磁盘空间..."
Push $INSTDIR
Call dshFindExistingAncestor
Pop $dshProbeDir
\${if} $dshProbeDir == ""
  MessageBox MB_OK|MB_ICONSTOP "无法检查目标磁盘的可用空间，请确认安装目录所在磁盘可用后重试。" /SD IDOK
  SetErrorLevel 2
  Quit
\${endif}

Push $TEMP
Call dshEnsureDriveRootSlash
Pop $1
System::Call 'kernel32::GetDiskFreeSpaceExW(w r1, *l .r2, p 0, p 0) i.r3'
\${if} $3 == 0
  MessageBox MB_OK|MB_ICONSTOP "无法检查临时目录所在磁盘的可用空间，请确认磁盘可用后重试。" /SD IDOK
  SetErrorLevel 2
  Quit
\${endif}
System::Int64Op $2 / 1048576
Pop $dshFreeTempMib

StrCpy $1 "$dshProbeDir"
System::Call 'kernel32::GetDiskFreeSpaceExW(w r1, *l .r2, p 0, p 0) i.r3'
\${if} $3 == 0
  MessageBox MB_OK|MB_ICONSTOP "无法检查目标磁盘的可用空间，请确认安装目录所在磁盘可用后重试。" /SD IDOK
  SetErrorLevel 2
  Quit
\${endif}
System::Int64Op $2 / 1048576
Pop $dshFreeInstMib

Push $TEMP
Call dshResolveVolumeId
Pop $dshTempVol
Push $dshProbeDir
Call dshResolveVolumeId
Pop $dshInstVol
\${if} $dshTempVol != ""
\${andIf} $dshInstVol != ""
\${andIf} $dshTempVol != $dshInstVol
  StrCpy $dshSameVol "0"
\${else}
  StrCpy $dshSameVol "1"
\${endif}

!ifdef APP_64_UNPACKED_SIZE
  StrCpy $0 "\${APP_64_UNPACKED_SIZE}"
!else
  StrCpy $0 "0"
!endif
System::Int64Op $0 + \${DSH_SERVER_DEPS_UNPACKED_KB}
Pop $0
System::Int64Op $0 + 1023
Pop $0
System::Int64Op $0 / 1024
Pop $0

\${if} $dshSameVol == "1"
  System::Int64Op ${TEMP_PAYLOAD_MIB} + $0
  Pop $dshNeedTotalMib
  System::Int64Op $dshNeedTotalMib + ${VOLUME_RESERVE_MIB}
  Pop $dshNeedTotalMib
  System::Int64Op $dshFreeInstMib < $dshNeedTotalMib
  Pop $0
  \${if} $0 != 0
    MessageBox MB_OK|MB_ICONSTOP "磁盘空间不足，无法安装更新。$\\r$\\n$\\r$\\n当前可用约 $dshFreeInstMib MB，至少需要约 $dshNeedTotalMib MB（含安全预留空间）。原版本未受影响，请清理磁盘空间后重试。" /SD IDOK
    SetErrorLevel 2
    Quit
  \${endif}
\${else}
  System::Int64Op ${TEMP_PAYLOAD_MIB} + ${VOLUME_RESERVE_MIB}
  Pop $dshNeedTempMib
  System::Int64Op $0 + ${VOLUME_RESERVE_MIB}
  Pop $dshNeedInstMib
  System::Int64Op $dshFreeTempMib < $dshNeedTempMib
  Pop $0
  System::Int64Op $dshFreeInstMib < $dshNeedInstMib
  Pop $1
  \${if} $0 != 0
  \${orIf} $1 != 0
    MessageBox MB_OK|MB_ICONSTOP "磁盘空间不足，无法安装更新。$\\r$\\n$\\r$\\n临时目录所在磁盘可用约 $dshFreeTempMib MB（至少需要约 $dshNeedTempMib MB）；安装目录所在磁盘可用约 $dshFreeInstMib MB（至少需要约 $dshNeedInstMib MB），均含安全预留空间。原版本未受影响，请清理磁盘空间后重试。" /SD IDOK
    SetErrorLevel 2
    Quit
  \${endif}
\${endif}

# 5. Exclusively create a random sibling staging directory and extract into it.
SetOutPath $TEMP
StrCpy $dshAttempt 0
\${Do}
  IntOp $dshAttempt $dshAttempt + 1
  Push $dshAttempt
  Call dshRandomHex4
  Pop $0
  StrCpy $dshTmp "$dshParent\\~d$0"
  StrCpy $1 "$dshTmp"
  System::Call 'kernel32::CreateDirectoryW(w r1, p 0) i.r2 ?e'
  Pop $dshLastErr
  \${if} $2 != 0
    StrCpy $dshNewDir "$dshTmp"
    \${ExitDo}
  \${endif}
  \${if} $dshLastErr != 183
    MessageBox MB_OK|MB_ICONSTOP "无法在安装位置创建临时目录，请检查磁盘权限和可用空间后重试。" /SD IDOK
    SetErrorLevel 2
    Quit
  \${endif}
  \${if} $dshAttempt >= 32
    MessageBox MB_OK|MB_ICONSTOP "无法在安装位置创建临时目录，请检查磁盘权限和可用空间后重试。" /SD IDOK
    SetErrorLevel 2
    Quit
  \${endif}
\${Loop}

DetailPrint "正在准备安装文件..."
ClearErrors
File /oname=$PLUGINSDIR\\7za.exe "\${DSH_SEVENZIP_PATH}"
IfErrors dshStageFailed

!ifdef COMPRESS
  SetCompress off
!endif
ClearErrors
File /oname=$PLUGINSDIR\\app-64.7z "\${APP_64}"
!ifdef COMPRESS
  SetCompress "\${COMPRESS}"
!endif
IfErrors dshStageFailed

DetailPrint "正在解压应用文件..."
ClearErrors
nsExec::Exec '"$PLUGINSDIR\\7za.exe" x -y -bd -bso0 "-o$dshNewDir" "$PLUGINSDIR\\app-64.7z"'
Pop $R0
\${if} "$R0" != "0"
  DetailPrint "Stage extract failed: $R0"
  Goto dshStageFailed
\${endif}
Delete "$PLUGINSDIR\\app-64.7z"

\${if} \${FileExists} "$dshNewDir\\resources\\server-deps.7z"
  DetailPrint "正在解压运行组件..."
  ClearErrors
  nsExec::Exec '"$PLUGINSDIR\\7za.exe" x -y -bd -bso0 "-o$dshNewDir\\resources\\server\\node_modules" "$dshNewDir\\resources\\server-deps.7z"'
  Pop $R0
  \${if} "$R0" != "0"
    DetailPrint "Stage component extract failed: $R0"
    Goto dshStageFailed
  \${endif}
  Delete "$dshNewDir\\resources\\server-deps.7z"
\${endif}

!ifdef UNINSTALLER_ICON
  ClearErrors
  File "/oname=$dshNewDir\\uninstallerIcon.ico" "\${UNINSTALLER_ICON}"
  IfErrors dshStageFailed
!endif
ClearErrors
File "/oname=$dshNewDir\\\${UNINSTALL_FILENAME}" "\${UNINSTALLER_OUT_FILE}"
IfErrors dshStageFailed

# Verify required files exist inside the staged tree before stopping the running app.
\${ifNot} \${FileExists} "$dshNewDir\\\${APP_EXECUTABLE_FILENAME}"
\${orIfNot} \${FileExists} "$dshNewDir\\\${UNINSTALL_FILENAME}"
\${orIfNot} \${FileExists} "$dshNewDir\\resources\\app.asar"
\${orIfNot} \${FileExists} "$dshNewDir\\resources\\runtime\\bin\\node.exe"
\${orIfNot} \${FileExists} "$dshNewDir\\resources\\server\\node_modules\\@deepseek-ai\\dsh-desktop-app\\lib\\boot.js"
  Goto dshStageFailed
\${endif}
!ifdef DSH_SERVER_DEPS_SENTINEL
  \${if} "\${DSH_SERVER_DEPS_SENTINEL}" != ""
    \${ifNot} \${FileExists} "$dshNewDir\\resources\\server\\node_modules\\\${DSH_SERVER_DEPS_SENTINEL}"
      Goto dshStageFailed
    \${endif}
  \${endif}
!endif
Goto dshStageOk

dshStageFailed:
  \${if} $dshNewDir != ""
    Push $dshNewDir
    Call dshSafeRemoveDir
    StrCpy $dshNewDir ""
  \${endif}
  MessageBox MB_OK|MB_ICONSTOP "安装未能完成，可能是磁盘空间不足或文件被占用。$\\r$\\n$\\r$\\n原版本已完整保留，请清理空间后重试。" /SD IDOK
  SetErrorLevel 2
  Quit

dshStageOk:

# 6. Sweep running processes only after staging succeeded, then swap atomically.
DetailPrint "正在切换新版本..."
!insertmacro dshSweep
SetOutPath $TEMP

StrCpy $1 "$INSTDIR"
System::Call 'kernel32::GetFileAttributesW(w r1) i.r1'
\${if} $1 != -1
  StrCpy $dshAttempt 0
  \${Do}
    IntOp $dshAttempt $dshAttempt + 1
    Push $dshAttempt
    Call dshRandomHex4
    Pop $0
    StrCpy $dshTmp "$dshParent\\~o$0"
    StrCpy $1 "$dshTmp"
    System::Call 'kernel32::GetFileAttributesW(w r1) i.r2 ?e'
    Pop $dshLastErr
    \${if} $2 == -1
      \${if} $dshLastErr == 2
      \${orIf} $dshLastErr == 3
        StrCpy $dshOldDir "$dshTmp"
        \${ExitDo}
      \${endif}
    \${endif}
    \${if} $dshAttempt >= 32
      Push $dshNewDir
      Call dshSafeRemoveDir
      StrCpy $dshNewDir ""
      MessageBox MB_OK|MB_ICONSTOP "无法替换原安装目录，可能仍有文件正在使用。$\\r$\\n$\\r$\\n原版本已完整保留，请关闭占用程序后重试。" /SD IDOK
      SetErrorLevel 2
      Quit
    \${endif}
  \${Loop}

  Push "$INSTDIR"
  Push "$dshOldDir"
  Call dshMoveDirWithRetry
  Pop $dshMoveOk
  \${if} $dshMoveOk != "1"
    Push $dshNewDir
    Call dshSafeRemoveDir
    StrCpy $dshNewDir ""
    StrCpy $dshOldDir ""
    MessageBox MB_OK|MB_ICONSTOP "无法替换原安装目录，可能仍有文件正在使用。$\\r$\\n$\\r$\\n原版本已完整保留，请关闭占用程序后重试。" /SD IDOK
    SetErrorLevel 2
    Quit
  \${endif}
  StrCpy $dshOldMoved "1"
\${endif}

Push "$dshNewDir"
Push "$INSTDIR"
Call dshMoveDirWithRetry
Pop $dshMoveOk
\${if} $dshMoveOk != "1"
  Push $dshNewDir
  Call dshSafeRemoveDir
  StrCpy $dshNewDir ""
  \${if} $dshOldMoved == "1"
    Push "$dshOldDir"
    Push "$INSTDIR"
    Call dshMoveDirWithRetry
    Pop $dshMoveOk
    \${if} $dshMoveOk == "1"
      StrCpy $dshOldMoved ""
      StrCpy $dshOldDir ""
      MessageBox MB_OK|MB_ICONSTOP "切换新版本失败，已自动恢复原版本。请检查磁盘状态或稍后重试。" /SD IDOK
    \${else}
      MessageBox MB_OK|MB_ICONSTOP "切换新版本失败，且未能自动恢复原目录。$\\r$\\n$\\r$\\n原版本备份保留在：$dshOldDir$\\r$\\n请保留该目录并联系支持人员。" /SD IDOK
    \${endif}
  \${else}
    MessageBox MB_OK|MB_ICONSTOP "写入新版本目录失败，请检查磁盘空间和权限后重试。" /SD IDOK
  \${endif}
  SetErrorLevel 2
  Quit
\${endif}
StrCpy $dshNewMoved "1"
StrCpy $dshNewDir ""

# 7. Best-effort cleanup of relocated or legacy per-user installs after promotion.
\${if} $dshOldHklmDir != ""
\${andIf} $dshOldHklmDir != "$INSTDIR"
  StrCpy $1 "$dshOldHklmDir"
  System::Call 'kernel32::GetFileAttributesW(w r1) i.r1'
  \${if} $1 != -1
    IntOp $2 $1 & 0x400
    \${if} $2 == 0
    \${andIf} \${FileExists} "$dshOldHklmDir\\\${APP_EXECUTABLE_FILENAME}"
    \${andIf} \${FileExists} "$dshOldHklmDir\\\${UNINSTALL_FILENAME}"
      \${StdUtils.GetParentPath} $dshRelocParent "$dshOldHklmDir"
      Push $dshRelocParent
      Call dshStripTrailingSlash
      Pop $dshRelocParent
      \${if} $dshRelocParent != ""
      \${andIf} $dshRelocParent != "$dshOldHklmDir"
        StrCpy $dshRelocTemp ""
        StrCpy $dshAttempt 0
        \${Do}
          IntOp $dshAttempt $dshAttempt + 1
          Push $dshAttempt
          Call dshRandomHex4
          Pop $0
          StrCpy $dshTmp "$dshRelocParent\\~r$0"
          StrCpy $1 "$dshTmp"
          System::Call 'kernel32::GetFileAttributesW(w r1) i.r2 ?e'
          Pop $dshLastErr
          \${if} $2 == -1
            \${if} $dshLastErr == 2
            \${orIf} $dshLastErr == 3
              StrCpy $dshRelocTemp "$dshTmp"
              \${ExitDo}
            \${endif}
          \${endif}
          \${if} $dshAttempt >= 32
            \${ExitDo}
          \${endif}
        \${Loop}
        \${if} $dshRelocTemp != ""
          Push "$dshOldHklmDir"
          Push "$dshRelocTemp"
          Call dshMoveDirWithRetry
          Pop $dshMoveOk
          \${if} $dshMoveOk == "1"
            CreateDirectory "$dshOldHklmDir"
            CopyFiles /SILENT "$dshRelocTemp\\\${UNINSTALL_FILENAME}" "$dshOldHklmDir"
            !insertmacro uninstallOldVersion SHELL_CONTEXT
            ClearErrors
            \${if} "$R0" != "0"
              DetailPrint "Relocated previous install cleanup returned: $R0"
            \${endif}
            Delete "$dshOldHklmDir\\\${UNINSTALL_FILENAME}"
            RMDir "$dshOldHklmDir"
            Push $dshRelocTemp
            Call dshSafeRemoveDir
            StrCpy $dshRelocTemp ""
          \${else}
            DetailPrint "Could not move relocated previous install aside; leaving it untouched."
          \${endif}
        \${endif}
      \${endif}
    \${endif}
  \${endif}
\${endif}

\${if} $dshOldHkcuDir != ""
  \${if} $dshOldHkcuDir != "$INSTDIR"
    !insertmacro uninstallOldVersion HKEY_CURRENT_USER
    ClearErrors
    \${if} "$R0" != "0"
      DetailPrint "Legacy per-user install cleanup returned: $R0"
    \${endif}
  \${else}
    # Never run an old per-user uninstaller against the newly promoted $INSTDIR.
    DeleteRegKey HKEY_CURRENT_USER "\${UNINSTALL_REGISTRY_KEY}"
    !ifdef UNINSTALL_REGISTRY_KEY_2
      DeleteRegKey HKEY_CURRENT_USER "\${UNINSTALL_REGISTRY_KEY_2}"
    !endif
    DeleteRegKey HKEY_CURRENT_USER "\${INSTALL_REGISTRY_KEY}"
  \${endif}
\${endif}
ClearErrors

# 8. Commit registry metadata and shortcuts, then remove the old install backup.
SetOutPath $INSTDIR
!insertmacro registryAddInstallInfo
!insertmacro addStartMenuLink $keepShortcuts
!insertmacro addDesktopLink $keepShortcuts

\${if} \${FileExists} "$newStartMenuLink"
  StrCpy $launchLink "$newStartMenuLink"
\${else}
  StrCpy $launchLink "$INSTDIR\\\${APP_EXECUTABLE_FILENAME}"
\${endif}

!ifmacrodef registerFileAssociations
  !insertmacro registerFileAssociations
!endif

StrCpy $dshInstallCommitted "1"

\${if} $dshOldMoved == "1"
  Push $dshOldDir
  Call dshSafeRemoveDir
  StrCpy $dshOldMoved ""
  StrCpy $dshOldDir ""
\${endif}

!macro doStartApp
  # otherwise app window will be in background
  HideWindow
  !insertmacro StartApp
!macroend

# for assisted installer run only if silent, because assisted installer has run after finish option
\${if} \${isForceRun}
\${andIf} \${Silent}
  !insertmacro doStartApp
\${endif}
`
}

/**
 * Patch `templates/nsis/installer.nsi` to include the generated atomic
 * helpers, installUtil, installSection, and accurate section size.
 * @param {string} originalScript - Raw contents of `templates/nsis/installer.nsi`.
 * @param {{ helpersPath: string, sectionPath: string, utilPath: string }} paths - Generated `.nsh` file paths.
 * @returns {string} Patched `installer.nsi` script.
 */
function patchInstallerNsi(originalScript, { helpersPath, sectionPath, utilPath }) {
  let adapted = replaceExactOnce(
    originalScript,
    '!include "installUtil.nsh"',
    `!include "${escapeNsisDefine(utilPath, 'utilPath')}"`,
    'installer.nsi',
  )
  adapted = replaceExactOnce(
    adapted,
    'Section "install" INSTALL_SECTION_ID',
    `!include "${escapeNsisDefine(helpersPath, 'helpersPath')}"\nSection "install" INSTALL_SECTION_ID`,
    'installer.nsi',
  )
  adapted = replaceExactOnce(
    adapted,
    '!include "installSection.nsh"',
    `!include "${escapeNsisDefine(sectionPath, 'sectionPath')}"`,
    'installer.nsi',
  )
  adapted = replaceExactOnce(
    adapted,
    '!insertmacro setSpaceRequired ${INSTALL_SECTION_ID}',
    [
      '!ifdef APP_64_UNPACKED_SIZE',
      '  !define /math DSH_TOTAL_UNPACKED_KB ${APP_64_UNPACKED_SIZE} + ${DSH_SERVER_DEPS_UNPACKED_KB}',
      '  SectionSetSize ${INSTALL_SECTION_ID} ${DSH_TOTAL_UNPACKED_KB}',
      '!else',
      '  !insertmacro setSpaceRequired ${INSTALL_SECTION_ID}',
      '!endif',
    ].join('\n'),
    'installer.nsi',
  )
  return adapted
}

/**
 * Build the `!define` header injected ahead of the patched installer script.
 * @param {{ sevenZipPath: string, serverDepsUnpackedKb: number, serverDepsSentinel: string }} config - Installer settings.
 * @returns {string} NSIS define lines ending with a newline.
 */
function buildDefinesHeader({ sevenZipPath, serverDepsUnpackedKb, serverDepsSentinel }) {
  return [
    `!define DSH_SEVENZIP_PATH "${escapeNsisDefine(sevenZipPath, 'DSH_SEVENZIP_PATH')}"`,
    `!define DSH_SERVER_DEPS_UNPACKED_KB ${serverDepsUnpackedKb}`,
    `!define DSH_SERVER_DEPS_SENTINEL "${escapeNsisDefine(serverDepsSentinel, 'DSH_SERVER_DEPS_SENTINEL')}"`,
    '',
  ].join('\n')
}

/**
 * Idempotently install the atomic NSIS patch on `NsisTarget.prototype.computeFinalScript`.
 * Subsequent calls update the active configuration without re-wrapping.
 * @param {{ sevenZipPath: string, serverDepsUnpackedKb: number, serverDepsSentinel: string }} config - Atomic installer settings.
 */
function installWindowsAtomicInstaller({ sevenZipPath, serverDepsUnpackedKb, serverDepsSentinel }) {
  if (typeof sevenZipPath !== 'string' || !existsSync(sevenZipPath)) {
    throw new Error(`nsis-atomic-installer: 7za.exe is missing at ${sevenZipPath}`)
  }
  if (!Number.isInteger(serverDepsUnpackedKb) || serverDepsUnpackedKb < 0) {
    throw new Error(`nsis-atomic-installer: serverDepsUnpackedKb must be a non-negative integer, got ${serverDepsUnpackedKb}`)
  }
  if (
    typeof serverDepsSentinel !== 'string' ||
    /[\r\n\0"/]/.test(serverDepsSentinel) ||
    serverDepsSentinel.startsWith('\\') ||
    serverDepsSentinel.split('\\').includes('..')
  ) {
    throw new Error(`nsis-atomic-installer: invalid serverDepsSentinel: ${serverDepsSentinel}`)
  }

  const { packageDir, require: fromBuilder } = resolveAppBuilderLib()
  const templatesDir = join(packageDir, 'templates', 'nsis')
  const rawInstallSection = readFileSync(join(templatesDir, 'installSection.nsh'), 'utf8')
  const rawInstallUtil = readFileSync(join(templatesDir, 'include', 'installUtil.nsh'), 'utf8')

  const state = {
    sevenZipPath,
    serverDepsUnpackedKb,
    serverDepsSentinel,
    atomicHelpers: buildAtomicHelpers(),
    atomicInstallSection: buildAtomicInstallSection(rawInstallSection),
    atomicInstallUtil: buildAtomicInstallUtil(rawInstallUtil),
  }

  // Prime app-builder-lib's entry module first so its circular PlatformPackager graph
  // finishes initializing before NsisTarget.js is loaded directly.
  fromBuilder('app-builder-lib')
  const { NsisTarget } = fromBuilder(join(packageDir, 'out', 'targets', 'nsis', 'NsisTarget.js'))
  if (typeof NsisTarget !== 'function' || typeof NsisTarget.prototype.computeFinalScript !== 'function') {
    throw new Error('nsis-atomic-installer: NsisTarget.prototype.computeFinalScript is missing')
  }

  const alreadyPatched = Object.prototype.hasOwnProperty.call(NsisTarget.prototype, PATCH_SYMBOL)
  NsisTarget.prototype[PATCH_SYMBOL] = state
  if (alreadyPatched) return

  const originalComputeFinalScript = NsisTarget.prototype.computeFinalScript
  NsisTarget.prototype.computeFinalScript = async function patchedComputeFinalScript(originalScript, isInstaller, archs) {
    if (!isInstaller) {
      return originalComputeFinalScript.call(this, originalScript, isInstaller, archs)
    }
    const active = NsisTarget.prototype[PATCH_SYMBOL]
    const outSubdir = join(this.outDir, '.nsis-atomic-installer')
    mkdirSync(outSubdir, { recursive: true })
    const helpersPath = join(outSubdir, 'atomic-helpers.nsh')
    const sectionPath = join(outSubdir, 'atomic-installSection.nsh')
    const utilPath = join(outSubdir, 'atomic-installUtil.nsh')
    writeFileSync(helpersPath, active.atomicHelpers, 'utf8')
    writeFileSync(sectionPath, active.atomicInstallSection, 'utf8')
    writeFileSync(utilPath, active.atomicInstallUtil, 'utf8')
    const adapted = patchInstallerNsi(originalScript, { helpersPath, sectionPath, utilPath })
    const finalScript = await originalComputeFinalScript.call(this, adapted, isInstaller, archs)
    return buildDefinesHeader(active) + finalScript
  }
}

module.exports = {
  EXPECTED_APP_BUILDER_LIB_VERSION,
  TEMP_PAYLOAD_MIB,
  VOLUME_RESERVE_MIB,
  buildAtomicHelpers,
  buildAtomicInstallSection,
  buildAtomicInstallUtil,
  buildDefinesHeader,
  installWindowsAtomicInstaller,
  measureClusterAlignedKb,
  patchInstallerNsi,
  resolveAppBuilderLib,
}
