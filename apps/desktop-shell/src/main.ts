/**
 * Electron main process of the DSH desktop client: start the embedded
 * `dsh web` server from the app resources (bundled Node runtime + deployed
 * server closure), open the served UI in a native window, and tear the
 * server down with the app. The window loads the same `/api` transport the
 * browser uses and adds one narrow preload: it marks the document as a
 * desktop surface, carries native key presses and the device's keybinding
 * preferences — the contract the shared client reads from `window.dshDesktop`
 * — and reports the palette the page paints back to this process, which keeps
 * the window's own background and native chrome on it. No Node integration
 * reaches the page.
 *
 * The window opens immediately on a boot page that names the three startup
 * phases and how long the current one has taken, and — on the first launch
 * after an update installed itself — which version this now is. Server output
 * goes to `dsh-server.log` only: on screen a failure shows one summary line and the
 * path of that file, because a scrolling command-line panel is diagnosis
 * material for the developer who receives the log, not for the person waiting.
 *
 * This module is also where the pieces that outlive the window are composed:
 * the update channel, the Windows tray that the close button can hide into,
 * and the notifier that watches the running server. All three reach the window
 * through [[reveal]], and all three quit through the same `before-quit`
 * teardown, so there is one way back in and one way out.
 * @module @deepseek-ai/dsh-desktop-shell/main
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, crashReporter, dialog, ipcMain, Notification, powerMonitor, session, shell, systemPreferences, type DownloadItem } from 'electron'
import { appBootCss, restateAppBootPage } from './app-boot-text.ts'
import { desktopKeybindings } from './keybindings.ts'
import { createShortcutBridge } from './keyboard.ts'
import { SHORTCUT_CHANNELS } from './shortcut-channels.ts'
import { THEME_CHANNEL } from './theme-channels.ts'
import type { ShortcutDefinition, ShortcutEdit, ShortcutPlatform, ShortcutRevision } from '@deepseek-ai/dsh-client-shortcuts/protocol'
import { isIdentityIsolated, pinAppIdentity, shellIdentityEnv } from './app-identity.ts'
import { autoRepairStaleCliCommand, describeCliCommandResult, installOrRepairCliCommand, type CliCommandOptions } from './cli-command.ts'
import { DEEP_LINK_SCHEME, DeepLinkQueue, findDeepLinkInArgv } from './deep-link.ts'
import { KEPT_CRASH_DUMPS, KEPT_REPORTS, LOG_ROTATE_BYTES, pruneCrashDumps, pruneReports, rotateLog } from './log-retention.ts'
import { BOOT_RELOAD_URL, bootPage } from './boot-page.ts'
import { PRODUCT_NAME } from './brand.ts'
import { clearStaleAuthCookies } from './auth-cookies.ts'
import { reportUncaughtException, setupCrashLog, type CrashLogHost } from './crash-log.ts'
import { defaultHarnessHome, exportPointerHome, markSettledHome, settleDataLocation, type TerminalSync } from './data-location-boot.ts'
import {
  ENDPOINT_ENV as DATA_ENDPOINT_ENV, startDataLocationService, TOKEN_ENV as DATA_TOKEN_ENV, type DataLocationServiceHandle,
  type DataLocationServiceSpec, type MoveBody,
} from './data-location-service.ts'
import { appDataLocationHost } from './data-location-window.ts'
import { confirmedInstallOnLaunch, forgetServerPort, readState, recordBuildRun, recordRun, reportStateWritesTo, setServerPort } from './desktop-state.ts'
import { restoreOfficeEnvironment } from './install-recovery.ts'
import { decideDownload, downloadOutcome, type DownloadAlert } from './download-policy.ts'
import { mainWindow, revealMainWindow } from './main-window.ts'
import { shellLanguage } from './menu-text.ts'
import { appDirsEnv } from './app-dirs.ts'
import { INSTALL_DIR_ENV, installDirEnv } from './install-dir.ts'
import { installMicrophonePermissions } from './microphone-permissions.ts'
import {
  bootMove, countSessions, launchOnSwitchedMove, moveFacts, passHealthCheck, quarantinedPlugins, type BootMove,
} from './move-boot.ts'
import { singleFlight } from './single-flight.ts'
import { carryMove, settleForeignLock, type MoveFlowEnd, type MoveUi } from './move-flow.ts'
import { stopPage, type ForeignLock } from './move-page.ts'
import {
  beginDataMove, checkDataMove, handOverToMove, installPlaces, lockSelf, withdrawRequestAtBoot, type MoveRefusal, type MoveRequest,
  type MoveStartOutcome,
} from './move-start.ts'
import { moveText } from './move-text.ts'
import { appMoveFlowDeps, openMoveWindow } from './move-window.ts'
import type { ExecutorBefore } from './move/executor.ts'
import { moveDir, readMoveResult, type MoveJournal } from './move/journal.ts'
import { inspectMoveLock, releaseMoveLock, type LockSelf, type LockState } from './move/lock.ts'
import { nameLocale } from './move/names.ts'
import { cloudRoots, iCloudSyncsDesktopAndDocuments, nodePreflightProbes, tempRoots } from './move/preflight.ts'
import { nodeMoveEffects, retireAbandonedCopies } from './move/run.ts'
import { samePathText } from './path-text.ts'
import { ensureTreeGone, nodeLockProbes, nodeProcessProbes, stopServerTree, type TreeCheck } from './process-tree.ts'
import { isServerNavigation, parseExternalHttpUrl, parseExternalNavigationUrl } from './navigation.ts'
import type { ListenHandoff } from './listen-socket.ts'
import { setupNotifications, stopNotifications } from './notifications.ts'
import { watchAccountLogin } from './account-login.ts'
import { migrateDesktopShellProfile } from './desktop-shell-migration.ts'
import { PNPM_LAUNCHER_ENV, pnpmInvocation, runtimeNodeBin, runtimePackageManagerEnv } from './pnpm-launcher.ts'
import { withDesktopProfileLocks } from './profile-lock.ts'
import { engineServerEnv, officeEngineRoot, pruneEngineRoot, readEngineRequirement, versionsToKeep } from './office-engine.ts'
import {
  confirmDialogOptions, DECLINE_COOLDOWN_MS, ENDPOINT_ENV as OFFICE_ENGINE_ENDPOINT_ENV, INSTALL_TIMEOUT_MS, OfficeEngineManager,
  startOfficeEngineService,
  TOKEN_ENV as OFFICE_ENGINE_TOKEN_ENV, type EngineConfirmRequest, type OfficeEngineServiceHandle,
} from './office-engine-service.ts'
import {
  DESKTOP_PROFILE, describeSeed, profileDirectory, quarantineLoadFailureFromOutput, resolveHarnessHome, seedBuiltinBundles,
} from './profile-seed.ts'
import { pinProfileStores } from './profile-store.ts'
import { acknowledgeSettingsMigrationNotices, migrateLegacySettings, type SettingsMigrationReport } from './settings-migration.ts'
import { migrateModelCatalog } from './model-catalog-migration.ts'
import { migrateAccountCatalog } from './account-catalog-migration.ts'
import { RENDER_LIMITS, startRenderService, type RenderServiceHandle } from './render-service.ts'
import { renderInHiddenWindow } from './render-window.ts'
import { clearLoginSession, openLoginWindow } from './login-window.ts'
import {
  classifyStoppedDialogAnswer, initialSupervisorState, isRecoveryRelaunchInstance, RECOVERY_RELAUNCH_FLAG,
  runRecoveryLadder, STOPPED_DIALOG_BUTTONS, STOPPED_DIALOG_CANCEL_INDEX, type StoppedDialogOutcome, type SupervisorState,
} from './server-supervision.ts'
import { SERVER_LOG_ENV, startServerWithQuarantine, sweepOrphanedServers, type ServerHandle, type ServerSpec } from './server.ts'
import { choosePort, holdLaunchSocket, isPortFree, startHeldOrFallback, startOnPort, type HeldStart } from './server-port.ts'
import {
  createStoppedDialog, markIntentionalStop, rebindOnHeldSocket, rebindOnNewPort, respondToCrash, resumeAfterFailedInstall, revealApp,
  stopForMandatoryUpdate, stopServerForQuit,
} from './server-lifecycle.ts'
import { watchSessionEnd } from './session-end.ts'
import {
  LOGIN_SHELL_TIMEOUT_MS, POINTER_HOME_ENV, readPersistentDshHome, snapshotTerminal, system32Program, systemPowerShell, windowsSystemRoot,
  type TerminalEnvHost,
} from './terminal-env.ts'
import { terminalForLaunch } from './terminal-sync-record.ts'
import { PALETTES, applyNativeAppearance, applyThemeReport, isThemeReport, resolveAppearance, resolveAppearanceSource } from './theme.ts'
import { storedLanguagePreference } from './theme-preference.ts'
import { guardWindowClose, setupTray } from './tray.ts'
import {
  ENDPOINT_ENV as UPDATE_ENDPOINT_ENV, startUpdateService,
  TOKEN_ENV as UPDATE_TOKEN_ENV, type UpdateServiceHandle,
} from './update-service.ts'
import { deferQuitForInstall, launchGate, readInstalledIdentity, setupUpdates, updateActions, updaterCacheDir, type UpdateHost } from './updater.ts'
import { formatMigrationFailureReason, migrateLegacyUserData, type UserDataMigrationOutcome } from './userdata-migration.ts'
import { superviseAppLoad, type AppLoader } from './window-load.ts'
import { WINDOWS_TITLEBAR_HEIGHT } from './windows-layout.ts'

// First statement of the process: every directory below is derived from the
// application name, and the state of an existing installation lives under the
// name this package no longer carries.
pinAppIdentity(app)

/**
 * A server launch plus the shipped closure the built-in plugins are seeded
 * from. The environment additions are not part of it: they carry the render,
 * update, data-location, and Office engine services' addresses, which do not
 * exist yet when the paths are resolved.
 */
interface LaunchSpec extends Omit<ServerSpec, 'env'> {
  /** `node_modules` of the shipped server closure, holding the built-in plugin packages. */
  builtinModules: string
  /** The built server-side preload of the listen-socket handoff ([[@deepseek-ai/dsh-desktop-shell/listen-socket]]). */
  listenPreload: string
}

/**
 * Resolve where the server lives for this launch. Packaged builds use the
 * app resources; a source-tree launch (`pnpm --filter @deepseek-ai/dsh-desktop-shell
 * exec electron lib/main.js`) uses the checkout's built CLI on the
 * development Node found in PATH, with the built-in plugins coming from the
 * same `apps/desktop-server` closure the packaged payload is deployed from.
 * The listen-handoff preload is the shell's own `lib/listen-handoff.mjs`; a
 * packaged build reads it from `app.asar.unpacked`, since the bundled Node it
 * runs under cannot read the asar.
 * @param logDir - the desktop log directory, which also receives the server's
 * diagnostic reports.
 * @returns the launch spec.
 */
function resolveSpec(logDir: string): LaunchSpec {
  const home = app.getPath('home')
  if (app.isPackaged) {
    const modules = join(process.resourcesPath, 'server', 'node_modules')
    return {
      nodeBin: runtimeNodeBin(process.resourcesPath, process.platform),
      entry: join(modules, '@deepseek-ai', 'dsh-desktop-app', 'lib', 'boot.js'),
      builtinModules: modules,
      listenPreload: join(process.resourcesPath, 'app.asar.unpacked', 'lib', 'listen-handoff.mjs'),
      cwd: home,
      reportDirectory: logDir,
    }
  }
  const apps = join(app.getAppPath(), '..')
  return {
    nodeBin: process.env.DSH_DESKTOP_NODE ?? 'node',
    entry: join(apps, 'desktop-app', 'lib', 'boot.js'),
    builtinModules: join(apps, 'desktop-server', 'node_modules'),
    listenPreload: join(app.getAppPath(), 'lib', 'listen-handoff.mjs'),
    cwd: home,
    reportDirectory: logDir,
  }
}

let server: ServerHandle | undefined
/** Running pnpm child spawned by desktop-shell profile migration, terminated on quit. */
let activeMigrationChild: ChildProcess | undefined
/** A failed teardown must be resolved before another server can write to the same home. */
let serverStopCheck: TreeCheck = { kind: 'gone' }
let stopAccountLogin: (() => void) | undefined
let renderService: RenderServiceHandle | undefined
let updateService: UpdateServiceHandle | undefined
let dataLocationService: DataLocationServiceHandle | undefined
/** Why the last move asked for from Settings was taken back after the service answered; reported by `/state`. */
let lastMoveRefusal: MoveRefusal | undefined
/** What the terminal's data location came to, as `/state` reports it ({@link terminalForLaunch}). */
let settledTerminal: TerminalSync | undefined
let officeEngineService: (OfficeEngineServiceHandle & { readonly env: Record<string, string> }) | undefined
/** This launch's Office engine state machine, which the launch tells when to start an upgrade's download. */
let officeEngine: OfficeEngineManager | undefined
let quitting = false
/** Raised when the OS announces shutdown, restart, or log-off, where Windows skips `before-quit`. */
let sessionEnding = false
/**
 * The data move this process is carrying, while its window is up: asking it
 * to cancel, and its end. `before-quit` uses it so a quit during a move
 * cancels it where it still can, instead of stopping a server that is not
 * running.
 */
let moving: { cancel: () => void; ended: Promise<unknown> } | undefined
/**
 * The desktop log sink. Until the log file is known there is nowhere durable
 * to write, so a line goes to stderr rather than nowhere — which is what
 * carries a launch-chain crash report that arrives before the file exists.
 */
let logLine: (chunk: string) => void = (chunk) => {
  try {
    process.stderr.write(chunk)
  } catch {
    // A packaged GUI process may have no usable stderr handle. Reporting must
    // never throw: this sink is what a crash report falls back to, and a throw
    // here would make that report the silence it exists to prevent.
  }
}
/** Set once the log file's own path is known, for the L2 "打开日志" button. */
let logFile = ''

// `logLine` is read at report time, so a write that fails before the file
// sink exists goes to stderr like every other early line.
reportStateWritesTo((line) => { logLine(line) })

/**
 * Where a crash report goes. `log` reads {@link logLine} at report time, not
 * at construction, so the same host serves both the handlers registered once
 * the file sink exists and the launch chain that can fail before it does.
 */
const CRASH_LOG_HOST: CrashLogHost = {
  log: (entry) => { logLine(entry) },
  showErrorBox: (title, content) => { dialog.showErrorBox(title, content) },
}

/**
 * The launch spec the running server was started (or last rebound) with —
 * paths, the loopback-service environment additions, and the port it listens
 * on. Recorded once the first startup succeeds; every automatic or manual
 * rebind reuses its paths and environment, since the loopback services it
 * points at keep running across a server-only crash. It never carries the
 * held socket, which is {@link held}.
 */
let activeServerSpec: ServerSpec | undefined

/**
 * The socket this run's servers listen on, from the first startup until the
 * process exits, or undefined when no bind held at launch or a handoff failed
 * ([[@deepseek-ai/dsh-desktop-shell/listen-socket]]). Whether it is set decides
 * what a crash does with the port: see [[@deepseek-ai/dsh-desktop-shell/server-lifecycle]].
 */
let held: ListenHandoff | undefined

/** Stop naming a socket as {@link held}; a failed handoff calls it before it closes that socket. */
function releaseHeld(): void {
  held = undefined
}

/** The recovery ladder's own memory between unexpected server exits; see [[@deepseek-ai/dsh-desktop-shell/server-supervision]]. */
let supervisorState: SupervisorState = initialSupervisorState

/** Wall-clock ms this process started, for the L2 guard window. */
const processStartedAt = Date.now()

/** Whether this launch is L1's own relaunch after repeated server crashes. */
const isRecoveryRelaunch = isRecoveryRelaunchInstance(process.argv)

/**
 * How long a quit waits for the server to stop before exiting regardless.
 *
 * Without a deadline a stop that never settles holds the process open forever,
 * and a windowless zombie is exactly what blocks the next Windows update. The
 * two platforms bound it differently because the constraint differs:
 *
 * - Windows must beat the updater's installer, which allows the old app about
 *   7.6 s to disappear — 300 ms + 1 s before its first kill, then two rounds of
 *   1 s + 2 s — before it gives up and shows "cannot be closed"
 *   (app-builder-lib `templates/nsis/include/allowOnlyOneInstallerInstance.nsh`,
 *   `_CHECK_APP_RUNNING`). Teardown there is one `taskkill /T /F`, so 4 s is
 *   already generous, and being late costs the user a dialog.
 * - POSIX must outlast `STOP_GRACE_MS`, the server's SIGTERM-to-SIGKILL window,
 *   or the deadline would cut in before the escalation and orphan the very
 *   process it is trying to reap.
 */
const STOP_TIMEOUT_MS = process.platform === 'win32' ? 4_000 : 10_000

/**
 * Stop the server for a quit, giving up after `STOP_TIMEOUT_MS`. The caller
 * exits either way; a stop that timed out leaves an orphan for the next launch
 * to sweep, which is recoverable, while waiting forever is not. The
 * intentional-stop sentinel is written first unless the server already
 * crashed — {@link server} keeps a crashed server's handle — and the sign-in
 * cookies are removed within a short bound before the stop
 * ([[@deepseek-ai/dsh-desktop-shell/server-lifecycle]]).
 * @returns resolves when the server stopped or the deadline passed.
 */
/** Signal a POSIX process group, falling back to the direct child when ungrouped. */
function signalPosixMigrationGroup(child: ChildProcess, pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch (groupError) {
    // No process group or already exited; fall through to the direct child.
    void groupError
    try {
      child.kill(signal)
    } catch (childError) {
      // Child already exited.
      void childError
    }
  }
}

/** Terminate the active migration child tree immediately without awaiting exit. */
function terminateMigrationChild(child: ChildProcess, pid: number): void {
  if (process.platform === 'win32') {
    try {
      spawn(system32Program(process.env, 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
        .once('error', () => { child.kill('SIGKILL') })
    } catch (error) {
      // Node throws instead of emitting 'error' for some failed starts.
      void error
      child.kill('SIGKILL')
    }
    return
  }
  signalPosixMigrationGroup(child, pid, 'SIGTERM')
}

/** Stop any running desktop-shell migration subprocess tree within a bounded deadline. */
async function stopMigrationChildBounded(): Promise<void> {
  const child = activeMigrationChild
  activeMigrationChild = undefined
  if (child === undefined || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  const pid = child.pid
  await new Promise<void>((resolve) => {
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      clearTimeout(escalate)
      clearTimeout(deadline)
      resolve()
    }
    child.once('exit', finish)
    const escalate = process.platform === 'win32'
      ? undefined
      : setTimeout(() => { signalPosixMigrationGroup(child, pid, 'SIGKILL') }, 2_000)
    const deadline = setTimeout(finish, STOP_TIMEOUT_MS)
    terminateMigrationChild(child, pid)
  })
}

async function stopServerBounded(): Promise<void> {
  const handle = server
  if (handle === undefined) return
  await stopServerForQuit(handle, { home: resolveHarnessHome(), log: logLine, clearCookies: clearAuthCookies, timeoutMs: STOP_TIMEOUT_MS })
}

/**
 * Remove the served UI's sign-in cookies from the default session.
 * @returns the number removed.
 */
function clearAuthCookies(): Promise<number> {
  return clearStaleAuthCookies(session.defaultSession.cookies, logLine)
}

/**
 * Stop the server and make sure its whole process tree is gone, the
 * processes it started included ([[@deepseek-ai/dsh-desktop-shell/process-tree]]),
 * with this installation's leftovers from earlier runs swept too. The Office
 * engine service is closed first: its download runs in this process, outside
 * that tree, and writes under the data directory, so closing it stops a
 * running download and keeps a confirmation answered later from starting one.
 * A quit leaves it closed; a caller that starts the server again through
 * [[startEmbeddedServer]] (the failed-install resume does) creates it anew
 * together with that server's environment. Without a handle (a start
 * that failed before its URL line), a server still running is found among
 * this process's children by the bundled Node binary's path.
 * @returns whether the tree is gone.
 */
async function stopServerCompletely(): Promise<TreeCheck> {
  if (serverStopCheck.kind === 'running') serverStopCheck = await ensureTreeGone(serverStopCheck.survivors, nodeProcessProbes(process.platform))
  if (serverStopCheck.kind !== 'gone') return serverStopCheck
  const handle = server
  const { nodeBin } = resolveSpec(app.getPath('logs'))
  serverStopCheck = { kind: 'unconfirmed', detail: 'server teardown did not finish; restart the application before retrying' }
  const check = await stopServerTree({
    closeShellWriters: async () => {
      const engine = officeEngineService
      officeEngineService = undefined
      if (engine !== undefined) await engine.close()
    },
    pid: handle?.pid,
    unhandled: { shell: process.pid, executable: nodeBin },
    stop: stopServerBounded,
    sweep: () => sweepOrphanedServers(nodeBin, logLine),
    probes: nodeProcessProbes(process.platform),
  })
  serverStopCheck = check
  server = undefined
  if (check.kind === 'running') {
    logLine(`[desktop] server tree not confirmed stopped; still running: ${check.survivors.map(entry => `${String(entry.pid)} ${entry.command}`).join(', ')}\n`)
  }
  if (check.kind === 'unconfirmed') logLine(`[desktop] server tree not confirmed stopped: ${check.detail}\n`)
  return check
}

/**
 * A teardown that must precede an installer did not confirm what it stopped.
 *
 * The installer replaces the app directory, so an install started while this
 * process's server tree may still be running would replace files a live
 * process is writing. The updater receives this refusal instead of the
 * install handoff and takes its install-failure path, which restarts what the
 * teardown closed and keeps the downloaded candidate.
 */
class UpdateStopIncomplete extends /* plain-error: main-process teardown refusal carrying UPDATE_STOP_INCOMPLETE code for updater */ Error {
  /** Stable machine identity of the refusal, for the log. */
  readonly code = 'UPDATE_STOP_INCOMPLETE'

  /**
   * @param detail - what the process-tree check reported.
   */
  constructor(detail: string) {
    super(`the server process tree was not confirmed stopped before the install: ${detail}`)
    this.name = 'UpdateStopIncomplete'
  }
}

/**
 * Point every window showing the served UI at a rebound server's URL — the
 * same origin with a new launch token while the shell holds the port, a new
 * origin otherwise. The windows are the one holder the ordinary reload path
 * (`will-navigate`, `reveal`) does not cover on its own, because both of
 * those read `server.url` live and are already correct once {@link server}
 * itself is reassigned. The load is needed on the same origin too: the crash
 * removed the sign-in cookie, and only the new launch token issues another.
 * `mainWindow`'s own discriminator
 * (`isResizable`) is what tells the served UI apart from the fixed-size
 * progress and login windows, which this must leave alone.
 * @param url - the rebound server's authenticated URL.
 */
function retargetWindows(url: string): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isResizable() && !window.isDestroyed()) appLoaders.get(window)?.load(url)
  }
}

/**
 * The served-UI loader of every app window, so a retarget after a rebind goes
 * through the same logged, retried load as the window's first one. Every
 * resizable window is created by [[createBootWindow]], which registers it.
 */
const appLoaders = new WeakMap<BrowserWindow, AppLoader>()

/**
 * Tell the user an L0 rebind is under way, on both platforms — the window
 * itself is showing whatever a dead backend renders as, which explains nothing.
 * Titled with the Chinese product name, since notifications stay Chinese
 * ([[@deepseek-ai/dsh-desktop-shell/menu-text]]).
 */
function notifyRecovering(): void {
  const body = '后台服务已停止,正在恢复…'
  logLine(`[desktop] notify: ${body}\n`)
  if (!Notification.isSupported()) return
  new Notification({ title: PRODUCT_NAME.zh, body }).show()
}

/**
 * Attempt one rebind of the embedded server: start it again from
 * {@link activeServerSpec}, on the {@link held} socket when the shell holds
 * one and on a port the system picks otherwise, and on success retarget every
 * window and the notification streams, and resume supervising the new child.
 * Used both by the L0 ladder and by the L2 dialog's manual retry. Why the port
 * is kept or changed is in [[@deepseek-ai/dsh-desktop-shell/server-lifecycle]].
 * @returns true once the server is back up.
 */
async function performRebind(): Promise<boolean> {
  const spec = activeServerSpec
  if (spec === undefined) return false
  try {
    const started: HeldStart = held === undefined
      ? { ...await rebindOnNewPort(spec, startEmbeddedServer, logLine), held: undefined }
      : await rebindOnHeldSocket(spec, held, startEmbeddedServer, { log: logLine, forgetPort: forgetServerPort, release: releaseHeld })
    held = started.held
    const handle = started.server
    server = handle
    rememberServerPort(started.spec)
    logLine(`[desktop] server rebind succeeded at ${handle.url}\n`)
    retargetWindows(handle.authenticatedUrl)
    setupNotifications({ log: logLine, reveal }, handle.authenticatedUrl)
    setupAccountLogin(handle.authenticatedUrl)
    attachSupervision()
    return true
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logLine(`[desktop] rebind attempt failed: ${message}\n`)
    return false
  }
}

/**
 * Start the embedded server with the migrated-plugin quarantine and current
 * Office service credentials. An unresolved teardown refuses a second writer.
 * @param spec - the launch; its environment receives a recreated Office service.
 * @returns the running server.
 */
async function startEmbeddedServer(spec: ServerSpec): Promise<ServerHandle> {
  if (serverStopCheck.kind === 'running') serverStopCheck = await ensureTreeGone(serverStopCheck.survivors, nodeProcessProbes(process.platform))
  if (serverStopCheck.kind !== 'gone') {
    const detail = serverStopCheck.kind === 'unconfirmed' ? serverStopCheck.detail : 'recorded server processes are still running'
    throw new UpdateStopIncomplete(`${detail}; server restart is blocked to avoid concurrent writers`)
  }
  spec.env = await restoreOfficeEnvironment(spec.env, () => officeEngineService === undefined
    ? startOfficeEngineForServer(resolveSpec(app.getPath('logs')), logLine)
    : Promise.resolve(officeEngineService.env))
  const engine = officeEngine
  const started = await startServerWithQuarantine(spec, logLine, quarantineLoadFailureFromOutput, resolveHarnessHome())
  void moveCleanup.idle().then(() => { engine?.runUpgrade() })
  return started
}

/** Replace the native account watcher whenever the embedded Host changes origin. */
function setupAccountLogin(authenticatedUrl: string): void {
  stopAccountLogin?.()
  const origin = new URL(authenticatedUrl).origin
  stopAccountLogin = watchAccountLogin(origin, {
    cookies: async () => (await session.defaultSession.cookies.get({ url: origin }))
      .map(cookie => `${cookie.name}=${cookie.value}`).join('; '),
    open: async (authorizeUrl) => {
      const url = new URL(authorizeUrl)
      url.searchParams.set('theme', resolveAppearance())
      const safeUrl = parseExternalHttpUrl(url.href)
      if (safeUrl === undefined) {
        logLine('[desktop] blocked unsafe account authorization URL\n')
        return
      }
      await shell.openExternal(safeUrl)
    },
    log: logLine,
  })
}

/**
 * Record the spec a server was started with, and its port for the next launch.
 * @param spec - the spec [[startOnPort]] returned, carrying the port the server listens on.
 */
function rememberServerPort(spec: ServerSpec): void {
  activeServerSpec = spec
  if (spec.port !== undefined && spec.port !== 0) setServerPort(spec.port)
}

/**
 * Start the server again after a stop the shell made on purpose did not lead
 * where it was meant to — an install that failed, or a data move taken back
 * before it copied anything: on the {@link held} socket when the shell holds
 * one, as a crash rebind does, and otherwise through the ordinary start, on
 * the remembered port when it is free, else one the system picks. Both stops
 * removed the sign-in cookies first, as a quit does, so without a held socket
 * the port need not change as it does after a crash. A handoff that fails
 * falls back as in a crash rebind, to a port the system picks and not the
 * held one, because a window may still be open on that origin. On success
 * every window and the notification streams move to it and supervision
 * resumes; on failure the stopped-server dialog offers a retry, as after
 * repeated crashes.
 * @param cause - what the stop was for, as the log names it.
 * @returns once the server is up or the dialog is shown.
 */
async function restartAfterStop(cause: string): Promise<void> {
  const spec = activeServerSpec
  if (spec === undefined) return
  try {
    let started: HeldStart
    if (held === undefined) {
      const port = await choosePort(readState().serverPort, isPortFree)
      logLine(port.line)
      started = { ...await startOnPort({ ...spec, port: port.port }, startEmbeddedServer, logLine), held: undefined }
    } else {
      // Not through `choosePort`: its probe finds the socket this shell holds
      // and reports the port taken.
      started = await rebindOnHeldSocket(
        spec, held, startEmbeddedServer, { log: logLine, forgetPort: forgetServerPort, release: releaseHeld },
      )
    }
    held = started.held
    server = started.server
    rememberServerPort(started.spec)
    stoppedDialog.serverStarted()
    logLine(`[desktop] server restarted after ${cause} at ${started.server.url}\n`)
    retargetWindows(started.server.authenticatedUrl)
    setupNotifications({ log: logLine, reveal }, started.server.authenticatedUrl)
    setupAccountLogin(started.server.authenticatedUrl)
    attachSupervision()
  } catch (error) {
    logLine(`[desktop] server restart after ${cause} failed: ${error instanceof Error ? error.message : String(error)}\n`)
    void stoppedDialog.run('ladder')
  }
}

/**
 * Watch the current {@link server} for its own exit and log the autopsy line
 * for an unexpected one, then hand it to the recovery ladder. Called once
 * after the very first successful startup and again after every successful
 * rebind, because `onExit` fires once per child.
 */
function attachSupervision(): void {
  server?.onExit((info) => {
    if (info.expected) return
    const code = info.code === null ? 'null' : String(info.code)
    const signal = info.signal ?? 'null'
    logLine(`[desktop] server exited unexpectedly: code=${code} signal=${signal}\n${info.tail}\n`)
    void handleUnexpectedServerExit()
  })
}

/**
 * Run the recovery ladder for one unexpected server exit and carry out its
 * verdict: nothing further on a recovered rebind, a marked whole-app relaunch
 * on `relaunch`, or the L2 dialog on `stop`.
 */
async function handleUnexpectedServerExit(): Promise<void> {
  // The app is already on its way out through a deliberate stop; that exit is
  // `expected` and never reaches here, but a second, unrelated crash racing
  // the same teardown must not start a rebind the quit is about to undo.
  if (quitting) return
  // Before the ladder, whatever it decides: no request of the shell's own may
  // carry the dead server's cookie, and a port the shell does not hold must
  // not be asked for again. The account stream belongs to that server too, so
  // it stops before the crash handling reads any of this.
  stopAccountLogin?.()
  stopAccountLogin = undefined
  const { state, outcome } = await respondToCrash({
    keepsPort: held !== undefined,
    stopNotifications,
    forgetPort: forgetServerPort,
    clearCookies: clearAuthCookies,
    log: logLine,
    ladder: () => runRecoveryLadder(supervisorState, Date.now(), isRecoveryRelaunch, processStartedAt, {
      sleep: ms => new Promise((resolve) => { setTimeout(resolve, ms) }),
      notifyRecovering,
      rebind: performRebind,
    }),
  })
  supervisorState = state
  if (outcome === 'relaunch') relaunchForRecovery()
  else if (outcome === 'stop') void stoppedDialog.run('ladder')
}

/**
 * Escalate to L1: relaunch the whole app once, marked so the next instance
 * knows it is this relaunch (the L2 guard reads it). `quitting` is raised
 * first so the tray's close guard stands aside. The `before-quit` handler then
 * closes the loopback services, which stops a running Office engine download,
 * and returns without a server stop: the server already exited and
 * [[handleUnexpectedServerExit]] removed the cookies — and forgot the port,
 * unless this process held it — before the ladder chose this. The held socket
 * closes with the process.
 */
function relaunchForRecovery(): void {
  logLine('[desktop] escalating to a full relaunch after repeated server crashes\n')
  quitting = true
  const args = process.argv.includes(RECOVERY_RELAUNCH_FLAG)
    ? process.argv.slice(1)
    : [...process.argv.slice(1), RECOVERY_RELAUNCH_FLAG]
  app.relaunch({ args })
  app.quit()
}

/**
 * Escalate to L2: put the decision in front of the user instead of trying
 * again automatically. 「重试」makes exactly one more manual rebind attempt
 * and, on failure, shows the dialog again — repeatable, but never on a timer.
 * 「打开日志」reveals the log file and reshows the dialog, since the user asked
 * for information, not to end anything. 「关闭」ends the dialog loop and
 * returns with the backend left down and nothing further attempted
 * automatically; {@link STOPPED_DIALOG_CANCEL_INDEX} routes Esc and every
 * other way of dismissing the dialog to the same button, so a user who
 * cannot fix the crash always has a way out that is not quitting the whole
 * app. While the dialog is on screen or after it was dismissed, [[reveal]]
 * with no window open goes to the dialog, and a retry that then succeeds
 * opens the window ([[@deepseek-ai/dsh-desktop-shell/server-lifecycle]]).
 */
const stoppedDialog = createStoppedDialog({
  ask: askStoppedDialog,
  rebind: performRebind,
  openLog: () => {
    void shell.openPath(logFile).then((failure) => {
      if (failure !== '') shell.showItemInFolder(logFile)
    })
  },
  log: (line) => { logLine(line) },
  reveal: () => { reveal() },
})

/**
 * Show the L2 dialog once, over the app window when there is one.
 * @returns the button the user chose.
 */
async function askStoppedDialog(): Promise<StoppedDialogOutcome> {
  const window = mainWindow()
  const options = {
    type: 'error' as const,
    title: PRODUCT_NAME.zh,
    message: '后台服务多次崩溃,已停止自动恢复',
    buttons: [...STOPPED_DIALOG_BUTTONS],
    defaultId: 0,
    cancelId: STOPPED_DIALOG_CANCEL_INDEX,
  }
  const answer = window === undefined ? await dialog.showMessageBox(options) : await dialog.showMessageBox(window, options)
  return classifyStoppedDialogAnswer(answer.response)
}

/**
 * Start the loopback render service and return what the server child needs to
 * reach it.
 *
 * The shell is a Chromium, and lending it to the embedded server is what lets
 * a screenshot happen on a machine with no browser installed. Failing to open
 * a loopback listener is not a reason to refuse the launch: a server told
 * nothing falls back to whatever browser the machine has, which is what every
 * non-desktop install already does.
 * @param log - the server log sink; receives one line either way, never the token.
 * @returns the environment additions for the server process, empty when the service did not start.
 */
async function startRenderServiceForServer(log: (chunk: string) => void): Promise<Record<string, string>> {
  let started: RenderServiceHandle
  try {
    started = await startRenderService({
      renderer: renderInHiddenWindow,
      openLogin: openLoginWindow,
      clearLoginSession,
      limits: RENDER_LIMITS,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(`[desktop] render service unavailable (${message}); screenshots fall back to a browser on this machine\n`)
    return {}
  }
  renderService = started
  log(`[desktop] render service on ${started.endpoint}\n`)
  return { DSH_DESKTOP_RENDER_ENDPOINT: started.endpoint, DSH_DESKTOP_RENDER_TOKEN: started.token }
}

/**
 * Start the loopback update service and return what the server child needs to
 * reach it.
 *
 * The shell owns the update channel and the embedded server draws the Settings
 * window, so the one place a user can act on an update is on the far side of
 * this listener. Failing to open it is not a reason to refuse the launch: a
 * server told nothing reports the capability unavailable and shows no update
 * entry, and the channel keeps checking and downloading either way — only the
 * click that installs is out of reach until the next launch.
 * @param host - logging and quit coordination the update channel already uses.
 * @param log - the server log sink; receives one line either way, never the token.
 * @returns the environment additions for the server process, empty when the service did not start.
 */
async function startUpdateForServer(host: UpdateHost, log: (chunk: string) => void): Promise<Record<string, string>> {
  let started: UpdateServiceHandle
  try {
    started = await startUpdateService(updateActions(host))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(`[desktop] update service unavailable (${message}); the Settings window shows no update entry\n`)
    return {}
  }
  updateService = started
  log(`[desktop] update service on ${started.endpoint}\n`)
  return { [UPDATE_ENDPOINT_ENV]: started.endpoint, [UPDATE_TOKEN_ENV]: started.token }
}

/**
 * Relaunch the application onto a data directory. `app.relaunch()` takes no
 * environment: the new process inherits this one's, so `DSH_HOME` and the
 * shell's own export marker are both set to `home` first, and the next launch
 * reads neither as a change made outside the app (plan trap 1, confirmed with
 * a real Electron 43 probe). `app.exit` skips `before-quit`: the server is
 * not running while a move relaunches.
 * @param home - the data directory the next launch uses.
 */
function relaunchOnto(home: string): void {
  logLine(`[desktop] data move: relaunching onto ${home}\n`)
  quitting = true
  process.env['DSH_HOME'] = home
  process.env[POINTER_HOME_ENV] = home
  app.relaunch({ args: process.argv.slice(1).filter(arg => arg !== RECOVERY_RELAUNCH_FLAG) })
  app.exit(0)
}

/**
 * Carry the data move on disk to its end in the move's own window, then
 * relaunch where it leads or quit. The server is not running: this runs
 * before it starts (a resumed move, a failed health check) or after it was
 * stopped (a move started from Settings).
 * @param log - the desktop log sink.
 * @param replacing - the window the move's window takes the place of; closed once the new one is open, so
 * the application never has no window (which would quit it on Windows).
 * @param before - a step the move's worker takes first (a failed health check), if any.
 * @returns once the application is on its way out.
 */
async function runMoveToEnd(log: (line: string) => void, replacing: BrowserWindow | undefined, before?: ExecutorBefore): Promise<void> {
  const moveWindow = openMoveWindow(moveText(app.getLocale()), log)
  replacing?.destroy()
  const flow = carryMove(appMoveFlowDeps(moveWindow.window, moveWindow, log, await thisLockSelf(), before))
  moving = { cancel: moveWindow.requestCancel, ended: flow }
  let end: MoveFlowEnd
  try {
    end = await flow
  } catch (error) {
    log(`[desktop] data move: ${String(error)}\n`)
    end = { kind: 'quit' }
  }
  moving = undefined
  moveWindow.close()
  if (end.kind === 'relaunch' && !quitting) {
    relaunchOnto(end.home)
    return
  }
  quitting = true
  app.exit(0)
}

/**
 * Show one of the pages that keep the application from starting, in the
 * move's window, and quit once the person closes it.
 * @param title - the page title.
 * @param sentence - what it says.
 * @param replacing - the window this one takes the place of; closed once the new one is open.
 * @param reveal - a file the page can show, if any.
 * @returns once the application is on its way out.
 */
async function stopForMove(title: string, sentence: string, replacing: BrowserWindow, reveal?: string): Promise<void> {
  const text = moveText(app.getLocale())
  const moveWindow = openMoveWindow(text, logLine)
  replacing.destroy()
  await moveWindow.showPage(stopPage(title, sentence, text, { platform: process.platform, ...reveal === undefined ? {} : { reveal } }))
  moveWindow.close()
  quitting = true
  app.exit(0)
}

/**
 * Show the page for another installation's lock on the data in the move's
 * window. When the person discards that installation's unfinished move, the
 * application relaunches and looks at the lock again; otherwise it quits.
 * @param lock - the lock.
 * @param home - the data directory.
 * @param replacing - the window this one takes the place of; closed once the new one is open.
 * @returns once the application is on its way out.
 */
async function settleForeignLockInWindow(lock: ForeignLock, home: string, replacing: BrowserWindow): Promise<void> {
  const text = moveText(app.getLocale())
  const moveWindow = openMoveWindow(text, logLine)
  replacing.destroy()
  let end: 'quit' | 'discarded' = 'quit'
  try {
    const inspect = (): Promise<LockState> => inspectMoveLock(home, { userData: app.getPath('userData') }, nodeLockProbes(process.platform))
    end = await settleForeignLock({ ui: moveWindow, text, lock, inspect, home, platform: process.platform, log: logLine })
  } catch (error) {
    logLine(`[desktop] data move: could not discard the other installation's lock: ${String(error)}\n`)
  }
  moveWindow.close()
  quitting = true
  if (end === 'discarded') app.relaunch({ args: process.argv.slice(1).filter(arg => arg !== RECOVERY_RELAUNCH_FLAG) })
  app.exit(0)
}

/**
 * This installation and process as the move lock records them.
 * @returns the lock's owner fields.
 */
async function thisLockSelf(): Promise<LockSelf> {
  return await lockSelf({ userData: app.getPath('userData'), pid: process.pid }, nodeLockProbes(process.platform))
}

/**
 * The one cleanup of a finished move that may run at a time: the launch's own
 * and a retry asked for from Settings share it, so two never delete the old
 * copy side by side.
 */
const moveCleanup = singleFlight((error) => {
  logLine(`[desktop] data move: cleanup failed, retried next launch: ${String(error)}\n`)
})

/**
 * Delete the old copy of a move that switched and passed its health check,
 * in the background once the interface is shown; a failure is logged and
 * retried on the next launch.
 * @param window - the app window, for the launch prompts' parent.
 * @returns false when a cleanup is already running, and this one was not started.
 */
function cleanUpMoveInBackground(window: BrowserWindow): boolean {
  const silent: MoveUi = {
    cancel: new AbortController().signal,
    showProgress: () => undefined,
    showPage: (page) => {
      logLine(`[desktop] data move: cleanup stopped at a page (${page.title}); the next launch tries again\n`)
      return Promise.resolve({ kind: 'quit' })
    },
  }
  return moveCleanup.run(async () => {
    const end = await carryMove(appMoveFlowDeps(window, silent, logLine, await thisLockSelf()))
    logLine(`[desktop] data move: cleanup ${JSON.stringify(end)}\n`)
  })
}

/**
 * Rename copies a data move left on drives that are attached again, now that
 * no move is in progress; a failure is logged and retried on the next launch.
 * @param home - the data directory in use.
 */
async function retireReturnedCopies(home: string): Promise<void> {
  const effects = nodeMoveEffects({
    userData: app.getPath('userData'), defaultHome: defaultHarnessHome(app.getPath('home')), platform: process.platform,
    locale: nameLocale(app.getLocale()),
    syncTerminal: () => Promise.reject(/* plain-error: unreachable MoveEffects stub because retiring abandoned copies never writes terminal config */ new Error('retiring copies never writes the terminal')),
    restoreTerminal: () => Promise.reject(/* plain-error: unreachable MoveEffects stub because retiring abandoned copies never writes terminal config */ new Error('retiring copies never writes the terminal')),
    terminalSeen: () => Promise.reject(/* plain-error: unreachable MoveEffects stub because retiring abandoned copies never reads terminal config */ new Error('retiring copies never reads the terminal')),
  })
  try {
    const retired = await retireAbandonedCopies(moveDir(app.getPath('userData')), home, effects, (a, b) => samePathText(a, b, process.platform))
    for (const path of retired) logLine(`[desktop] data move: a copy left behind is back; renamed to ${path}\n`)
  } catch (error) {
    logLine(`[desktop] data move: could not retire copies left behind, retried next launch: ${String(error)}\n`)
  }
}

/**
 * The move the Settings window asks about, with the places the data may not go.
 * @param body - the folder picked and the workspace folders the server knows.
 * @returns the request, dated now.
 */
function settingsMoveRequest(body: MoveBody): MoveRequest {
  const home = app.getPath('home')
  return {
    chosen: body.target, home: resolveHarnessHome(), userData: app.getPath('userData'), defaultHome: defaultHarnessHome(home),
    platform: process.platform, pid: process.pid, now: new Date(), workspaces: body.workspaces.length,
    forbidden: {
      install: installPlaces({ platform: process.platform, execPath: process.execPath, appPath: app.getAppPath() }),
      userData: app.getPath('userData'),
      updateCache: updaterCacheDir(),
      workspaces: body.workspaces,
      cloud: cloudRoots({
        platform: process.platform, home, env: process.env, iCloudDesktopAndDocuments: iCloudSyncsDesktopAndDocuments(home),
      }),
      temp: tempRoots({ platform: process.platform, env: process.env, tmpdir: tmpdir() }),
    },
  }
}

/**
 * How the shell reads and writes the terminal's data location, for a move.
 * @returns the host.
 */
function moveTerminalHost(): TerminalEnvHost {
  return {
    platform: process.platform, env: process.env, home: app.getPath('home'),
    powershell: systemPowerShell(windowsSystemRoot(process.env), 15_000), shellTimeoutMs: LOGIN_SHELL_TIMEOUT_MS,
  }
}

/**
 * Check a move the person confirmed in Settings again and, when it may start,
 * write its journal (the data-location service's `/start`, before it answers).
 * @param body - the folder picked and the workspace folders.
 * @returns the journal, or why the move did not start.
 */
async function beginMoveFromSettings(body: MoveBody): Promise<MoveStartOutcome> {
  const terminal = moveTerminalHost()
  lastMoveRefusal = undefined
  return await beginDataMove(settingsMoveRequest(body), {
    preflight: nodePreflightProbes(process.platform, terminal.powershell),
    snapshotTerminal: () => snapshotTerminal(terminal),
    readTerminal: () => readPersistentDshHome(terminal),
    lock: nodeLockProbes(process.platform),
  })
}

/**
 * Carry a move whose journal the data-location service just wrote, after its
 * answer: stop the server and every process it started, close the app window,
 * and carry the move in its own window to the relaunch. When some process
 * cannot be confirmed stopped, the move is taken back and the server started
 * again, and the next `/state` says why.
 * @param journal - the journal just written.
 */
function carryMoveFromSettings(journal: MoveJournal): void {
  logLine(`[desktop] data move: requested to ${journal.target}; stopping the server and every process it started\n`)
  const run = async (): Promise<void> => {
    // stop() marks the exit expected, so supervision does not answer it with a rebind. Nothing is copied while
    // something the server started may still write to the data: then the move is taken back.
    const handed = await handOverToMove(journal, { userData: app.getPath('userData'), pid: process.pid }, {
      stopServerTree: stopServerCompletely,
      restartServer: async () => {
        logLine('[desktop] data move: withdrawn before copying anything; starting the server again\n')
        logLine('[desktop] data move: the Office engine download stays unavailable until the next launch\n')
        await restartAfterStop('the withdrawn data move')
      },
    })
    if (handed.kind === 'refused') {
      lastMoveRefusal = handed.refusal
      return
    }
    await runMoveToEnd(logLine, mainWindow())
  }
  run().catch((error: unknown) => { logLine(`[desktop] data move: could not carry the move from Settings: ${String(error)}\n`) })
}

/**
 * What the data-location service drives in this application.
 * @returns the service's spec.
 */
function dataLocationActions(): DataLocationServiceSpec {
  const dir = moveDir(app.getPath('userData'))
  return {
    state: () => {
      const result = readMoveResult(dir)
      return {
        home: resolveHarnessHome(),
        ...moveFacts(dir, moveCleanup.running()),
        ...result === undefined ? {} : { lastResult: result },
        ...lastMoveRefusal === undefined ? {} : { lastRefusal: lastMoveRefusal },
        ...settledTerminal === undefined ? {} : { terminal: settledTerminal },
      }
    },
    choose: async () => {
      const window = mainWindow()
      const options = { properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'> }
      const picked = window === undefined ? await dialog.showOpenDialog(options) : await dialog.showOpenDialog(window, options)
      return picked.canceled ? undefined : picked.filePaths[0]
    },
    preflight: async (body) => {
      const request = settingsMoveRequest(body)
      return await checkDataMove(request, nodePreflightProbes(process.platform, moveTerminalHost().powershell))
    },
    begin: beginMoveFromSettings,
    carry: carryMoveFromSettings,
    retryCleanup: () => {
      if (bootMove(dir).kind !== 'cleanup') return 'none-waiting'
      if (moveCleanup.running()) return 'running'
      const window = mainWindow()
      if (window === undefined) return 'no-window'
      return cleanUpMoveInBackground(window) ? 'started' : 'running'
    },
  }
}

/**
 * Start the data-location service for the server about to be spawned.
 * @param log - the desktop log sink.
 * @returns the environment variables that tell the server where it is, or none when it could not start.
 */
async function startDataLocationForServer(log: (chunk: string) => void): Promise<Record<string, string>> {
  let started: DataLocationServiceHandle
  try {
    started = await startDataLocationService(dataLocationActions())
  } catch (error) {
    log(`[desktop] data location service unavailable (${error instanceof Error ? error.message : String(error)}); Settings shows no move\n`)
    return {}
  }
  dataLocationService = started
  log(`[desktop] data location service on ${started.endpoint}\n`)
  return { [DATA_ENDPOINT_ENV]: started.endpoint, [DATA_TOKEN_ENV]: started.token }
}

/**
 * Put the Office engine download question on screen.
 *
 * A native modal rather than anything the web UI draws: the page asking for a
 * download is one a plugin paints, and this window is the one it cannot paint
 * over or answer for. It is parented to the main window when there is one, so
 * it is modal to the app rather than a dialog the person can lose behind it.
 * @param request - what the engine service wants asked.
 * @returns true when the person chose the download button.
 */
async function confirmOfficeEngine(request: EngineConfirmRequest): Promise<boolean> {
  const options = confirmDialogOptions(request)
  const window = mainWindow()
  const answer = window === undefined
    ? await dialog.showMessageBox(options)
    : await dialog.showMessageBox(window, options)
  return answer.response === 0
}

/**
 * Prepare the Office engine for this launch and return what the server child
 * needs to use and install it.
 *
 * The engine lives under the data directory, one directory per version. Every
 * version but the ones [[versionsToKeep]] names — the one the kit declares
 * and, while that one is not installed, a complete engine of another version
 * that a confirmed download, or an upgrade from one, left — and every staging
 * directory an interrupted download left is removed here, also on a launch
 * that offers no engine, before any converter can hold one open. When that
 * earlier engine is kept and the declared version is registered, the manager
 * begins its upgrade here, so the state reads `installing` before the server
 * starts; the download itself waits for [[officeEngine]]'s `runUpgrade` once
 * the server is ready and cleanup of a finished data move's old copy has ended.
 * `NODE_PATH` names the current version's directory whether or not it is
 * installed yet, so an engine downloaded while the server runs is found by the
 * next conversion. Failing to open the loopback listener is not a reason to
 * refuse the launch: the server still finds an engine installed earlier, and
 * only the download is out of reach until the next launch.
 * @param spec - this launch's paths, for the shipped kit and the bundled Node.
 * @param log - the server log sink; never receives the token.
 * @returns the environment additions for the server process; empty when this host has no engine to offer.
 */
async function startOfficeEngineForServer(spec: LaunchSpec, log: (chunk: string) => void): Promise<Record<string, string>> {
  const requirement = readEngineRequirement(spec.builtinModules, process.platform, process.arch)
  const root = officeEngineRoot(resolveHarnessHome())
  const kept = versionsToKeep(root, requirement)
  const pruned = pruneEngineRoot(root, kept.declared, kept.superseded)
  for (const name of pruned.removed) log(`[desktop] office engine: removed ${name} from ${root}\n`)
  for (const line of pruned.failed) log(`[desktop] office engine: could not remove ${line}\n`)
  if (kept.superseded !== undefined) log(`[desktop] office engine: kept ${kept.superseded} under ${root} until the version the kit declares is installed\n`)
  if (!requirement.ok) log(`[desktop] office engine: none offered (${requirement.reason})\n`)
  const manager = new OfficeEngineManager({
    requirement,
    root,
    ...kept.superseded === undefined ? {} : { superseded: kept.superseded },
    pnpm: pnpmInvocation({
      packaged: app.isPackaged, resourcesPath: process.resourcesPath, platform: process.platform, nodeBin: spec.nodeBin,
    }),
    confirm: confirmOfficeEngine,
    log,
    installTimeoutMs: INSTALL_TIMEOUT_MS,
    declineCooldownMs: DECLINE_COOLDOWN_MS,
  })
  officeEngine = manager
  const engineEnv = requirement.ok ? engineServerEnv(root, requirement.requirement, process.env.NODE_PATH) : {}
  if (requirement.ok) log(`[desktop] office engine: ${requirement.requirement.name}@${requirement.requirement.version} under ${root} (${manager.snapshot().phase})\n`)
  manager.beginUpgrade()
  let started: OfficeEngineServiceHandle
  try {
    started = await startOfficeEngineService(manager)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // Without the listener the person can neither follow nor cancel an
    // upgrade, so one begun above does not run; the earlier engine stays for
    // the next launch.
    await manager.close()
    log(`[desktop] office engine service unavailable (${message}); the preview engine cannot be downloaded this launch\n`)
    return engineEnv
  }
  officeEngineService = {
    ...started,
    env: { ...engineEnv, [OFFICE_ENGINE_ENDPOINT_ENV]: started.endpoint, [OFFICE_ENGINE_TOKEN_ENV]: started.token },
  }
  log(`[desktop] office engine service on ${started.endpoint}\n`)
  return officeEngineService.env
}

/**
 * Windows groups taskbar buttons, jump lists, and — the reason it is set here —
 * **toast notifications** by an Application User Model ID. A process without
 * one gets whatever the shortcut that launched it carried, and a launch that
 * bypassed the shortcut gets nothing, at which point notifications are silently
 * dropped. The value must be the `appId` from electron-builder.yml, which is
 * what the installer writes onto the shortcut it creates; the two are the same
 * fact in the two places that need it, exactly like the update feed URL.
 * A no-op on every other platform.
 */
const APP_USER_MODEL_ID = 'dev.dsh.desktop'

/** What a launch's start on the settled data location leaves for the rest of the launch. */
interface StartedOnHome {
  server: ServerHandle
  /** The settings migration run before the start, whose notices are shown over the loaded app. */
  settingsMigration: SettingsMigrationReport
  /** The desktop profile directory, holding the migration's marker. */
  desktopProfileDir: string
}

/** One window whose boot page the main process can drive. */
interface BootView {
  window: BrowserWindow
  /** Show `index` as the running phase and hide every other one. */
  phase: (index: number) => void
  /** Update the seconds suffix on the running phase. */
  elapsed: (seconds: number) => void
  /**
   * Fail the running phase and show the error summary. Once the served UI has
   * replaced the boot page, the boot page is loaded again with the failure
   * shown on its last phase.
   */
  fail: (message: string) => void
  /** Replace the hint line with why the app is holding at this phase. */
  block: (message: string) => void
  /** Stop driving the boot page and load the served UI, through the window's [[AppLoader]]. */
  showApp: (url: string) => void
}

/**
 * Show the settings migration's notices on the app window, one after another,
 * then record them as shown. A window closed before the last one is dismissed
 * leaves them all in the marker for the next launch.
 * @param window - the app window, with the served UI loaded.
 * @param notices - the messages, in order.
 * @param profileDir - the desktop profile directory, holding the marker.
 * @returns once the last notice is dismissed and recorded, or the window is gone.
 */
async function showSettingsNotices(window: BrowserWindow, notices: readonly string[], profileDir: string): Promise<void> {
  for (const notice of notices) {
    if (window.isDestroyed()) return
    await dialog.showMessageBox(window, { type: 'info', message: notice, buttons: ['知道了'] })
  }
  acknowledgeSettingsMigrationNotices(profileDir)
}

/**
 * Tell the user a download they agreed to did not arrive.
 *
 * Attached to the app's own window, like every other dialog this module puts
 * up: the message answers something the user just did in that window, and an
 * unparented box is free to open behind whatever they moved on to. It carries
 * one button, so nothing is decided by dismissing it.
 * @param alert - what to say, from {@link downloadOutcome}.
 */
function reportDownloadFailure(alert: DownloadAlert): void {
  const options = { type: 'error' as const, title: PRODUCT_NAME.zh, message: alert.message, detail: alert.detail }
  const window = mainWindow()
  // Nothing waits on the answer: the transfer is over either way, and the
  // `done` handler this runs in must not hold the download session open.
  void (window === undefined ? dialog.showMessageBox(options) : dialog.showMessageBox(window, options))
}

/**
 * Ask where to put what the served UI downloads, then show where it went.
 *
 * The window is a browser surface without a browser's download manager, so
 * Electron answers a download with a Save As sheet that explains nothing —
 * while the page that started it has already said it started, the session-log
 * export announcing 「Session 导出已开始下载」 the moment the transfer begins.
 * A transfer from the embedded server therefore gets a dialog that names the
 * file and opens on a free name in the downloads folder, and when it completes
 * the file is selected in the system file manager: the shell shows the result
 * rather than announcing it, because a notification the platform never posts
 * is the same as saying nothing.
 *
 * Every other origin keeps Electron's default, sheet and all — a file the
 * shell did not serve is not the shell's to place.
 * @param window - the app window whose session the downloads arrive on.
 */
function attachDownloadHandling(window: BrowserWindow): void {
  // The default session: this window names no partition, and neither does any
  // window opened after it, so all of them share this one.
  const windowSession = window.webContents.session
  const onWillDownload = (_event: Electron.Event, item: DownloadItem): void => {
    if (server === undefined) return
    const decision = decideDownload({
      urls: item.getURLChain(),
      serverOrigin: server.url,
      filename: item.getFilename(),
      downloadsDir: app.getPath('downloads'),
      exists: existsSync,
    })
    if (decision.kind === 'default') return
    item.setSaveDialogOptions(decision.dialog)
    item.once('done', (_doneEvent, state) => {
      const outcome = downloadOutcome(state, item.getSavePath(), item.getFilename())
      logLine(outcome.line)
      if (outcome.reveal !== undefined) shell.showItemInFolder(outcome.reveal)
      if (outcome.alert !== undefined) reportDownloadFailure(outcome.alert)
    })
  }
  windowSession.on('will-download', onWillDownload)
  // The session outlives the window, so the listener is removed with the
  // window rather than left to accumulate one copy per window the user closes
  // and reopens — which on macOS is every trip through the Dock.
  window.once('closed', () => { windowSession.off('will-download', onWillDownload) })
}

/** Platform token the shared client stores its per-OS defaults under. */
function shortcutPlatform(): ShortcutPlatform {
  if (process.platform === 'darwin') return 'macos'
  if (process.platform === 'win32') return 'windows'
  return 'linux'
}

/**
 * Window-scoped shortcut coordinator: the store lives in the main process so
 * preferences survive reloads, while process-wide IPC handlers always dispatch
 * to whichever product window is currently attached (e.g. after macOS Dock reopen).
 */
const shortcutBridge = createShortcutBridge({
  createStore: publish => desktopKeybindings(app.getPath('userData'), shortcutPlatform(), publish),
  ipc: {
    handleGet: (listener) => {
      ipcMain.handle(SHORTCUT_CHANNELS.get, async (event, definitions: readonly ShortcutDefinition[]) =>
        await listener(event.sender, definitions))
    },
    handleEdit: (listener) => {
      ipcMain.handle(SHORTCUT_CHANNELS.edit, async (event, edit: ShortcutEdit, revision: ShortcutRevision) =>
        await listener(event.sender, edit, revision))
    },
    handleCloseWindow: (listener) => {
      ipcMain.handle(SHORTCUT_CHANNELS.closeWindow, (event, revision: ShortcutRevision) => {
        listener(event.sender, revision)
      })
    },
  },
})

/**
 * Serve the window's keybinding preferences and forward its key presses.
 * @param window - product window to serve.
 * @returns disposer releasing this window's input forwarding.
 */
function attachShortcuts(window: BrowserWindow): () => void {
  return shortcutBridge.attach(window)
}

/** The window whose page reports the palette it paints, while it exists. */
let themeWindow: BrowserWindow | undefined
/** Whether the process-wide theme IPC handler is already installed. */
let themeIpcInstalled = false

/**
 * Keep the window's own background and native chrome on the palette its page
 * paints.
 *
 * On macOS the served UI draws the document transparent and tints its sidebar
 * over it, so the window background resolved when the window opened is what
 * the sidebar shows through. That background used to follow only the next
 * launch: switching the OS from dark back to light left the light page's
 * sidebar over the dark fill, and every dimmed label on it illegible. The page
 * reports each palette it paints; the handler is installed once and routes to
 * the window that owns the reporting page, because macOS recreates the window
 * through the Dock.
 * @param window - product window whose page reports its palette.
 */
function attachThemeSync(window: BrowserWindow): void {
  themeWindow = window
  window.once('closed', () => { if (themeWindow === window) themeWindow = undefined })
  if (themeIpcInstalled) return
  themeIpcInstalled = true
  // Only the app window may move the window palette: the render service's
  // windows run whatever page the agent asked for, not the served UI.
  ipcMain.on(THEME_CHANNEL, (event, report: unknown) => {
    const target = themeWindow
    if (target === undefined || target.isDestroyed() || event.sender !== target.webContents) return
    if (isThemeReport(report)) applyThemeReport(target, report)
  })
}

/**
 * Open the window on the boot page and return its update handle.
 * @param receipt - the update confirmation line, when there is one to show.
 */
function createBootWindow(receipt?: string): BootView {
  // Chosen before the window exists: `backgroundColor` is what paints while the
  // page loads, so resolving the theme here is what prevents a flash of the
  // opposite one.
  const appearance = resolveAppearance()
  // The page paints this palette; the title bar has to match it, or a dark OS
  // leaves a dark strip above a light page. The source, not the palette, keeps
  // a `system` preference following the OS for the renderer too.
  applyNativeAppearance(resolveAppearanceSource())
  const window = new BrowserWindow({
    width: 1360,
    height: 900,
    backgroundColor: PALETTES[appearance].background,
    title: PRODUCT_NAME.zh,
    // Match the shared Desktop chrome: the page owns the whole window while
    // native controls stay inside its caption and sidebar regions.
    ...process.platform === 'darwin' ? {
      titleBarStyle: 'hiddenInset' as const,
      trafficLightPosition: { x: 16, y: 18 },
      vibrancy: 'sidebar' as const,
      visualEffectState: 'active' as const,
      backgroundColor: '#00000000',
    } : {},
    ...process.platform === 'win32' ? {
      titleBarStyle: 'hidden' as const,
      titleBarOverlay: { height: WINDOWS_TITLEBAR_HEIGHT, color: PALETTES[appearance].background, symbolColor: PALETTES[appearance].text },
    } : {},
    // macOS: the click that activates the window also reaches the control under the pointer.
    acceptFirstMouse: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      preload: fileURLToPath(new URL('preload.cjs', import.meta.url)),
    },
  })
  const stopShortcuts = attachShortcuts(window)
  attachThemeSync(window)
  // Tear down on `closed` rather than `close`: Windows tray minimization calls
  // `event.preventDefault()` on `close` to hide the live window, and
  // `installKeyboard`'s disposer is safe once `webContents` has been destroyed.
  window.once('closed', stopShortcuts)
  window.webContents.setWindowOpenHandler((details) => {
    const safeUrl = parseExternalHttpUrl(details.url)
    if (safeUrl !== undefined) {
      void shell.openExternal(safeUrl).catch((error: unknown) => {
        logLine(`[desktop] failed to open external URL: ${String(error)}\n`)
      })
    } else {
      logLine(`[desktop] blocked unsafe window open URL: ${JSON.stringify(details.url.slice(0, 200))}\n`)
    }
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, target) => {
    if (target === BOOT_RELOAD_URL && window.webContents.getURL().startsWith('data:')) {
      event.preventDefault()
      if (server !== undefined) loadApp(server.authenticatedUrl)
      return
    }
    if (server === undefined || !isServerNavigation(target, server.url)) {
      event.preventDefault()
      const safeUrl = parseExternalNavigationUrl(target)
      if (safeUrl !== undefined) {
        void shell.openExternal(safeUrl).catch((error: unknown) => {
          logLine(`[desktop] failed to open navigation URL: ${String(error)}\n`)
        })
      }
    }
  })
  guardWindowClose(window)
  attachDownloadHandling(window)
  // The language chosen in the settings, else the system's, as the menus use.
  restateAppBootPage(window.webContents, () => appBootCss(storedLanguagePreference(resolveHarnessHome()) ?? shellLanguage()))
  void window.loadURL(bootPage(app.getVersion(), appearance, receipt))
  let booting = true
  const showFailure = (message: string): void => {
    if (window.isDestroyed()) return
    const failure = { phase: 2, message, reloadable: server !== undefined }
    window.loadURL(bootPage(app.getVersion(), resolveAppearance(), undefined, failure)).catch(() => {
      // The failure page is a `data:` document with nothing to fetch; a
      // rejection means the window was closed while it loaded.
    })
  }
  // `logLine` is read at call time: the file sink replaces it after this
  // window already exists.
  const loader = superviseAppLoad(window.webContents, {
    log: (line) => { logLine(line) },
    giveUp: (summary) => { view.fail(summary) },
    isQuitting: () => quitting || sessionEnding,
  })
  const loadApp = (url: string): void => {
    booting = false
    loader.load(url)
  }
  appLoaders.set(window, { load: loadApp })
  const push = (script: string): void => {
    if (!booting || window.isDestroyed()) return
    window.webContents.executeJavaScript(script).catch(() => {
      // The page may still be loading or already gone; every phase this push
      // carried is also in the log file.
    })
  }
  const view: BootView = {
    window,
    phase: (index) => { push(`window.__dsh.phase(${String(index)})`) },
    elapsed: (seconds) => { push(`window.__dsh.elapsed(${String(seconds)})`) },
    fail: (message) => {
      if (booting && !window.isDestroyed()) {
        window.webContents.executeJavaScript(`window.__dsh.fail(${JSON.stringify(message)})`).catch(() => {
          // The boot page's own renderer died or was not ready; replace it with a baked failure page.
          showFailure(message)
        })
      } else {
        showFailure(message)
      }
    },
    block: (message) => { push(`window.__dsh.block(${JSON.stringify(message)})`) },
    showApp: loadApp,
  }
  return view
}

/** Open a plain window directly on the served UI (reopen path). */
function createAppWindow(url: string): void {
  const view = createBootWindow()
  view.showApp(url)
}

/**
 * Put the app in front of the user: uncover the window it already has, or open
 * one on the served UI when it has none. Every route back into the app — the
 * tray icon, a clicked notification, a second launch, the macOS Dock — ends
 * here, so all of them behave the same whether the window is hidden in the
 * tray, minimized, merely behind something, or gone. Once a quit has begun it
 * does nothing, and with no window while the stopped-server dialog is on
 * screen or was dismissed it goes to that dialog.
 */
function reveal(): void {
  revealApp({
    quitting: () => quitting,
    revealExisting: () => {
      if (mainWindow() === undefined) return false
      revealMainWindow()
      return true
    },
    backendStopped: () => stoppedDialog.stopped(),
    showStopped: () => { void stoppedDialog.run('reveal') },
    openWindow: () => { if (server !== undefined) createAppWindow(server.authenticatedUrl) },
  })
}

/** Build launch metadata passed to the CLI command inspection and repair helpers. */
function cliCommandOptions(): CliCommandOptions {
  const location = { packaged: app.isPackaged, resourcesPath: process.resourcesPath, platform: process.platform }
  const installDir = installDirEnv(location)[INSTALL_DIR_ENV]
  return {
    platform: process.platform,
    packaged: app.isPackaged,
    isolated: isIdentityIsolated(),
    resourcesPath: process.resourcesPath,
    homeDir: app.getPath('home'),
    env: process.env,
    ...(installDir === undefined ? {} : { installDir }),
  }
}

/** Prevents overlapping CLI command installation dialogs when the menu item is clicked repeatedly. */
let cliInstallInFlight = false

/** Install or repair the packaged `dsh` command from the Help menu and report the outcome. */
function installCliFromMenu(): void {
  if (cliInstallInFlight) return
  cliInstallInFlight = true
  void installOrRepairCliCommand(cliCommandOptions()).then(async (result) => {
    for (const line of result.lines) logLine(`[desktop] cli command (${result.kind}): ${line}\n`)
    const lang = shellLanguage()
    const described = describeCliCommandResult(result, process.platform, lang)
    const options = {
      type: described.type,
      title: PRODUCT_NAME[lang],
      message: described.message,
      detail: described.detail,
      buttons: [lang === 'zh' ? '好' : 'OK'],
    }
    const parent = mainWindow()
    if (parent !== undefined && !parent.isDestroyed()) await dialog.showMessageBox(parent, options)
    else await dialog.showMessageBox(options)
  }).catch((error: unknown) => {
    logLine(`[desktop] cli command setup failed: ${String(error)}\n`)
  }).finally(() => {
    cliInstallInFlight = false
  })
}

/**
 * Show a fatal pre-ready dialog when legacy data settings could not be copied
 * safely so startup stops instead of silently creating an empty workspace.
 * @param failure - failed file identifier, structured failure category, and diagnostic detail.
 */
function showMigrationFailureBox(
  failure: Pick<Extract<UserDataMigrationOutcome, { readonly kind: 'critical-failure' }>, 'failedFile' | 'reason' | 'detail'>,
): void {
  let locale = ''
  try {
    locale = app.getLocale()
  } catch (error) {
    // Electron may reject app.getLocale() before the ready event on some platforms.
    void error
  }
  if (locale === '') locale = Intl.DateTimeFormat().resolvedOptions().locale
  const lang: 'zh' | 'en' = locale.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  const reasonText = formatMigrationFailureReason(failure, lang)
  const title = lang === 'zh' ? '无法读取原有数据配置' : 'Unable to copy existing data settings'
  const content = lang === 'zh'
    ? `启动时未能安全复制原有数据配置（${failure.failedFile}），为避免丢失历史记录或偏离原有数据位置，应用已停止启动。\n\n原因：${reasonText}\n\n请检查磁盘空间和目录读写权限后重试。`
    : `Existing data settings (${failure.failedFile}) could not be copied safely. Startup stopped so your existing data location and records are not bypassed.\n\nReason: ${reasonText}\n\nCheck disk space and folder permissions, then try again.`
  dialog.showErrorBox(title, content)
}

const locked = app.requestSingleInstanceLock()
const deepLinkQueue = new DeepLinkQueue()
let migrationLines: string[] = []
let migrationFailed = false
if (!locked) {
  app.quit()
} else {
  app.on('open-url', (event, url) => {
    event.preventDefault()
    deepLinkQueue.enqueue(url)
  })
  const initialDeepLink = findDeepLinkInArgv(process.argv)
  if (initialDeepLink !== undefined) deepLinkQueue.enqueue(initialDeepLink)

  app.on('second-instance', (_event, argv) => {
    const link = findDeepLinkInArgv(argv)
    if (link !== undefined) {
      const action = deepLinkQueue.enqueue(link)
      if (action === undefined) reveal()
    } else {
      reveal()
    }
  })

  const migration = migrateLegacyUserData({
    appData: app.getPath('appData'),
    targetUserData: app.getPath('userData'),
    isolated: isIdentityIsolated(),
    platform: process.platform,
  })
  migrationLines = migration.lines.map(line => (line.endsWith('\n') ? line : `${line}\n`))
  if (migration.kind === 'critical-failure') {
    migrationFailed = true
    for (const line of migrationLines) logLine(line)
    showMigrationFailureBox(migration)
    app.exit(1)
  }
}

if (locked && !migrationFailed) {
  // Before anything reads the Harness home, the boot window's theme included.
  const launchDshHome = exportPointerHome(app.getPath('userData'), process.env)

  app.on('window-all-closed', () => {
    // macOS keeps the app (and its server) alive in the Dock; elsewhere the
    // last window ends the app. A window hidden into the Windows tray was
    // never closed, so this does not fire for it.
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('activate', () => { reveal() })

  // Async teardown: hold the first quit, stop the server, then exit for real.
  // The stop is bounded, so this path always reaches `app.exit`.
  //
  // `quitting` is raised before the server check, not after it, because the
  // flag is what tells the tray's close handler to let windows go. A quit with
  // no server to stop — a launch whose server never came up — must still set
  // it, or the handler intercepts the close, calls `app.quit()` again, and the
  // two hold each other in a loop the user cannot get out of.
  app.on('before-quit', (event) => {
    // Neither a tray quit nor closing the last window may abandon a UAC decision.
    if (deferQuitForInstall(event)) return
    // Before the `quitting` check, because the relaunch after repeated crashes
    // and the update install raise `quitting` before they call `app.quit()`:
    // closing the engine service is what stops a running Office engine
    // download, whose package manager otherwise outlives the app. Best-effort
    // and unawaited: the listeners die with the process anyway, this quit must
    // not wait on a render that is still running, and the download's child is
    // sent its kill before the close returns. Closing a closed service again
    // does nothing. A data move under way uses none of these services.
    stopAccountLogin?.()
    stopAccountLogin = undefined
    void renderService?.close()
    void updateService?.close()
    void dataLocationService?.close()
    void officeEngineService?.close()
    const quittingMigrationChild = activeMigrationChild
    if (quitting && quittingMigrationChild !== undefined && quittingMigrationChild.pid !== undefined) {
      activeMigrationChild = undefined
      terminateMigrationChild(quittingMigrationChild, quittingMigrationChild.pid)
    }
    if (quitting) return
    quitting = true
    const move = moving
    if (move !== undefined) {
      // A quit during a move cancels it where the copy is still partial; past that it ends like a crash,
      // and the next launch resumes from the journal.
      event.preventDefault()
      move.cancel()
      const deadline = new Promise((resolve) => { setTimeout(resolve, STOP_TIMEOUT_MS) })
      void Promise.race([move.ended, deadline]).finally(() => { app.exit(0) })
      return
    }
    if (server === undefined && activeMigrationChild === undefined) return
    event.preventDefault()
    void Promise.all([stopMigrationChildBounded(), stopServerBounded()]).finally(() => { app.exit(0) })
  })

  let crashDumpsDir: string | undefined
  const crashReporterNotes: string[] = []
  try {
    crashDumpsDir = app.getPath('crashDumps')
  } catch (error) {
    crashReporterNotes.push(`[desktop] could not resolve electron crash dumps directory: ${String(error)}\n`)
  }
  const crashDumpRetention = crashDumpsDir === undefined
    ? undefined
    : pruneCrashDumps(crashDumpsDir, KEPT_CRASH_DUMPS)
  if (crashDumpRetention !== undefined) crashReporterNotes.push(crashDumpRetention)
  try {
    crashReporter.start({ uploadToServer: false, compress: false })
  } catch (error) {
    crashReporterNotes.push(`[desktop] could not start electron crash reporter: ${String(error)}\n`)
  }

  void app.whenReady().then(async () => {
    app.setAppUserModelId(APP_USER_MODEL_ID)
    // Before the first window, which on Windows is what reports the end. A
    // Windows session end emits no `before-quit`, so this is the only point at
    // which the shell can record that the coming end of the server is not a crash.
    watchSessionEnd({
      platform: process.platform,
      powerMonitor,
      eachWindow: (listener) => {
        for (const window of BrowserWindow.getAllWindows()) listener(window)
        app.on('browser-window-created', (_event, window) => { listener(window) })
      },
    }, () => {
      sessionEnding = true
      markIntentionalStop(server, 'shutdown', { home: resolveHarnessHome(), log: logLine })
    })
    // Before the first window, so no page ever runs under the default policy.
    installMicrophonePermissions(session.defaultSession, {
      primary: () => mainWindow()?.webContents,
      serverOrigin: () => server?.url,
      platform: process.platform,
      microphoneStatus: () => systemPreferences.getMediaAccessStatus('microphone'),
      askForMicrophone: () => systemPreferences.askForMediaAccess('microphone'),
    })
    const installed = readInstalledIdentity()
    const confirmedInstall = confirmedInstallOnLaunch(installed)
    recordRun()
    recordBuildRun(installed)
    const buildLabel = installed === undefined ? '' : `(构建 ${String(installed.dshRelease.buildSequence)})`
    const view = createBootWindow(confirmedInstall !== undefined ? `已更新到 v${app.getVersion()}${buildLabel}` : undefined)
    const logDir = app.getPath('logs')
    logFile = join(logDir, 'dsh-server.log')
    try {
      mkdirSync(logDir, { recursive: true })
    } catch {
      // Logging must never block the app; a failed sink drops chunks only.
    }
    // Before the first write, so nothing holds the file while it is renamed.
    const retention = [rotateLog(logFile, LOG_ROTATE_BYTES), pruneReports(logDir, KEPT_REPORTS), ...crashReporterNotes, ...migrationLines]
    // Every server byte lands in the file; the boot page shows phases only.
    const sink = (chunk: string): void => {
      try {
        appendFileSync(logFile, chunk)
      } catch {
        // Same best-effort contract: the UI keeps running without the file.
      }
    }
    logLine = sink
    for (const line of retention) if (line !== undefined) sink(line)
    // Before the updater and the server: from here on a main-process
    // exception is in the file the user is asked to send, rather than only in
    // the box Electron opens over it.
    setupCrashLog(CRASH_LOG_HOST)
    if (app.isPackaged && !isIdentityIsolated()) {
      try {
        const registered = app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME)
        if (!registered) sink(`[desktop] deep link: failed to register ${DEEP_LINK_SCHEME}:// protocol client\n`)
      } catch (error) {
        sink(`[desktop] deep link: protocol registration failed: ${String(error)}\n`)
      }
    }
    void autoRepairStaleCliCommand(cliCommandOptions()).then((result) => {
      if (result.kind === 'repaired' || result.kind === 'failed') {
        for (const line of result.lines) sink(`[desktop] cli command auto-repair (${result.kind}): ${line}\n`)
      }
    }).catch((error: unknown) => {
      sink(`[desktop] cli command auto-repair failed: ${String(error)}\n`)
    })
    const startedAt = Date.now()
    const ticker = setInterval(() => {
      view.elapsed(Math.round((Date.now() - startedAt) / 1000))
    }, 1000)
    const spec = resolveSpec(logDir)
    sink(`[desktop] ${new Date().toISOString()} version=${app.getVersion()} packaged=${String(app.isPackaged)} platform=${process.platform} arch=${process.arch}\n`)
    sink(`[desktop] node runtime: ${spec.nodeBin} (exists: ${String(existsSync(spec.nodeBin) || spec.nodeBin === 'node')})\n`)
    sink(`[desktop] server entry: ${spec.entry} (exists: ${String(existsSync(spec.entry))})\n`)
    sink(`[desktop] server cwd: ${spec.cwd}\n`)
    sink(`[desktop] server diagnostic reports: ${spec.reportDirectory}\n`)
    if (crashDumpsDir !== undefined) sink(`[desktop] electron crash dumps: ${crashDumpsDir}\n`)
    if (confirmedInstall !== undefined) sink(`[desktop] installed build ${String(confirmedInstall.target.dshRelease.buildSequence)} confirmed; previous build ${String(confirmedInstall.from.dshRelease.buildSequence)}\n`)
    if (isRecoveryRelaunch) sink('[desktop] this launch is an automatic recovery relaunch after repeated server crashes\n')
    view.phase(1)
    const host: UpdateHost = {
      log: sink,
      openLog: () => {
        // The boot page no longer prints the path, so this menu item is the
        // only way to reach the log; a directory reveal still gets the user
        // there when no application is registered for `.log`.
        void shell.openPath(logFile).then((failure) => {
          if (failure !== '') shell.showItemInFolder(logFile)
        })
      },
      installCli: installCliFromMenu,
      reloadWindow: (ignoreCache: boolean) => {
        const focused = BrowserWindow.getFocusedWindow()
        if (focused === null || focused.isDestroyed()) return
        const appLoader = appLoaders.get(focused)
        if (appLoader !== undefined && focused.webContents.getURL().startsWith('data:')) {
          if (server !== undefined) appLoader.load(server.authenticatedUrl)
          return
        }
        if (ignoreCache) focused.webContents.reloadIgnoringCache()
        else focused.webContents.reload()
      },
      prepareQuit: async () => {
        quitting = true
        // The installer replaces this process's app directory, so it may only
        // start once the server's whole tree is confirmed gone. A bounded stop
        // resolves when its deadline passes and would hand an unconfirmed tree
        // to the installer as success; the tree check is what the updater's
        // install-failure path needs instead.
        const check = await stopServerCompletely()
        if (check.kind === 'running') {
          throw new UpdateStopIncomplete(
            `still running: ${check.survivors.map(entry => `${String(entry.pid)} ${entry.command}`).join(', ')}`,
          )
        }
        if (check.kind === 'unconfirmed') throw new UpdateStopIncomplete(check.detail)
      },
      resumeAfterFailedInstall: (blocking: boolean) => resumeAfterFailedInstall({
        blocking,
        clearQuitting: () => { quitting = false },
        restartServer: () => restartAfterStop('the failed install'),
        reveal,
      }),
    }
    const checkForUpdates = setupUpdates(host)
    setupTray({ log: sink, reveal, checkForUpdates, isQuitting: () => quitting })
    deepLinkQueue.attach((action) => {
      const kind: 'open' = action.kind
      void kind
      reveal()
    })
    // Runs alongside the server boot, so on the ordinary path its verdict is
    // already in by the time the UI would be shown and it costs nothing.
    const gate = launchGate(host, (message) => { view.block(message) })
    try {
      // The data move comes first: while one is recorded in a phase that does not allow the server, nothing
      // below may read or write either location.
      const found: BootMove = bootMove(moveDir(app.getPath('userData')))
      if (found.kind !== 'none') sink(`[desktop] data move on disk: ${found.kind}\n`)
      // A move that never started copying is withdrawn: after a crash, processes the server started may still write to the data.
      const pendingMove = withdrawRequestAtBoot(found, { userData: app.getPath('userData'), pid: process.pid })
      if (pendingMove.kind === 'withdraw-failed') {
        sink(`[desktop] data move: could not withdraw at launch: ${pendingMove.detail}\n`)
        clearInterval(ticker)
        const text = moveText(app.getLocale())
        await stopForMove(text.withdrawFailedTitle, text.withdrawFailed(pendingMove.path), view.window, pendingMove.path)
        return
      }
      if (found.kind === 'requested') sink('[desktop] data move: withdrawn at launch before copying anything\n')
      if (pendingMove.kind === 'unreadable') {
        clearInterval(ticker)
        const text = moveText(app.getLocale())
        await stopForMove(text.journalUnreadableTitle, text.journalUnreadable(pendingMove.path), view.window, pendingMove.path)
        return
      }
      if (pendingMove.kind === 'resume') {
        clearInterval(ticker)
        await runMoveToEnd(sink, view.window)
        return
      }
      // Every step below reads the Harness home this exports.
      const settled = await settleDataLocation(appDataLocationHost(view.window, view.block, sink), launchDshHome)
      if (settled === undefined) {
        clearInterval(ticker)
        app.quit()
        return
      }
      settledTerminal = terminalForLaunch(app.getPath('userData'), {
        home: settled.home, settled: settled.terminal, pending: pendingMove, lastResult: readMoveResult(moveDir(app.getPath('userData'))),
      }, process.platform, sink)
      const lock = await inspectMoveLock(settled.home, { userData: app.getPath('userData') }, nodeLockProbes(process.platform))
      if (lock.kind !== 'none' && lock.kind !== 'ours') {
        // Another installation is moving this data, or stopped partway through moving it: its journal is not ours to read,
        // so nothing here may touch the data until that installation has finished.
        sink(`[desktop] data move: ${settled.home} has another installation's move lock (${lock.kind})\n`)
        clearInterval(ticker)
        await settleForeignLockInWindow(lock, settled.home, view.window)
        return
      }
      // Our own lock without a journal is left from a move that ended before it could remove it.
      if (lock.kind === 'ours' && pendingMove.kind === 'none') releaseMoveLock([settled.home], { userData: app.getPath('userData') })
      if (pendingMove.kind === 'none' || pendingMove.kind === 'cleanup') await retireReturnedCopies(settled.home)
      // Before starting a new server, take down any left by a run that could
      // not finish its teardown: they hold the files this install occupies.
      await sweepOrphanedServers(spec.nodeBin, sink)
      // Once per process and before the spawn: every `dsh-auth-*` cookie on
      // the host is an earlier launch's, so none of them can be this one's.
      await clearStaleAuthCookies(session.defaultSession.cookies, sink)
      // Everything from the seeding to the server's URL line reads or writes the data location settled above, so for a move
      // that switched to it, a rejection here is the new location failing. The seeding, the store pins, and the settings,
      // model catalog, and account catalog migrations never reject: they log their own failures and go on.
      const startOnHome = async (): Promise<StartedOnHome> => {
        const home = resolveHarnessHome()
        const desktopProfileDir = profileDirectory(home, DESKTOP_PROFILE)
        const location = { packaged: app.isPackaged, resourcesPath: process.resourcesPath, platform: process.platform }
        // Hold both desktop profile locks across legacy desktop-shell migration,
        // built-in bundle seeding, store pinning, and settings/catalog migrations
        // so concurrent CLI or Electron instances cannot interleave writes.
        const settingsMigration = await withDesktopProfileLocks(desktopProfileDir, async () => {
          try {
            const migration = await migrateDesktopShellProfile({
              home,
              serverModules: spec.builtinModules,
              pnpm: pnpmInvocation({ ...location, nodeBin: spec.nodeBin }),
              logSink: sink,
              onChild: (child) => { activeMigrationChild = child },
            })
            for (const line of migration.lines) sink(`[desktop] desktop-shell migration: ${line}\n`)
          } finally {
            activeMigrationChild = undefined
          }
          // Before the server reads the profile, not after: `initProfile` writes a
          // profile once and never revisits it, so a name added later would not
          // reach this launch's composition.
          const seeded = describeSeed(seedBuiltinBundles({
            home,
            serverModules: spec.builtinModules,
          }))
          if (seeded !== undefined) sink(seeded)
          // After the seeding, which creates a fresh installation's data directory.
          markSettledHome(settled, sink)
          // Before the server, whose plugin manager runs pnpm in these profiles.
          const storePins = pinProfileStores({ home, platform: process.platform })
          for (const line of [...storePins.changed, ...storePins.skipped]) sink(`[desktop] pnpm store: ${line}\n`)
          // After the seeding, whose permission-row retirement the gateway step
          // waits for (the migration reads its record in web-migration.json, so a
          // seeding that stopped before recording it defers that step), and before
          // the server whose settings import this prepares.
          const migratedSettings = migrateLegacySettings(home, desktopProfileDir)
          for (const line of migratedSettings.lines) sink(`[desktop] settings migration: ${line}\n`)
          // After the settings migration, whose finished record is what lets these
          // two steps clear settings.yaml, and before the server that imports it.
          const modelCatalog = migrateModelCatalog(home, desktopProfileDir)
          for (const line of modelCatalog.lines) sink(`[desktop] model catalog migration: ${line}\n`)
          const accountCatalog = migrateAccountCatalog(home, desktopProfileDir)
          for (const line of accountCatalog.lines) sink(`[desktop] account catalog migration: ${line}\n`)
          return migratedSettings
        }, { logSink: sink })
        // Before the spawn, because the address and token reach the server as
        // environment variables of that child and of nothing else.
        const renderEnv = await startRenderServiceForServer(sink)
        const updateEnv = await startUpdateForServer(host, sink)
        const dataEnv = await startDataLocationForServer(sink)
        const officeEngineEnv = await startOfficeEngineForServer(spec, sink)
        const pnpmEnv = runtimePackageManagerEnv(location)
        const installEnv = installDirEnv(location)
        const launcher = pnpmEnv[PNPM_LAUNCHER_ENV]
        sink(launcher === undefined
          ? '[desktop] pnpm launcher: none in a development launch; plugin installs use pnpm on PATH\n'
          : `[desktop] pnpm launcher: ${launcher} (exists: ${String(existsSync(launcher))})\n`)
        const installDir = installEnv[INSTALL_DIR_ENV]
        sink(installDir === undefined
          ? '[desktop] install dir: none in a development launch\n'
          : `[desktop] install dir: ${installDir}\n`)
        const appDirs = appDirsEnv({ userData: app.getPath('userData'), logs: logDir, updateCache: updaterCacheDir() })
        for (const [name, path] of Object.entries(appDirs)) sink(`[desktop] ${name}: ${path}\n`)
        const shellEnv = shellIdentityEnv(app.getVersion())
        // The server appends its own logger records to the same file, as one
        // write per record, rather than printing them into the streams above.
        // After the orphan sweep and the loopback services: an orphan can still
        // hold the remembered port, and a service bound to port 0 can land on it.
        const port = await choosePort(readState().serverPort, isPortFree)
        sink(port.line)
        const launch: ServerSpec = {
          ...spec,
          env: {
            ...renderEnv, ...updateEnv, ...dataEnv, ...pnpmEnv, ...installEnv, ...appDirs,
            ...officeEngineEnv, ...shellEnv, [SERVER_LOG_ENV]: logFile,
          },
          port: port.port,
        }
        // Held from here until the process exits, so a crash rebind finds the
        // port still bound by this process; without it, the start is the one
        // every launch made before.
        const socket = holdLaunchSocket(port.port, sink)
        const started: HeldStart = socket === undefined
          ? { ...await startOnPort(launch, startEmbeddedServer, sink), held: undefined }
          : await startHeldOrFallback(
            launch, { socket, preload: spec.listenPreload }, startEmbeddedServer, { log: sink, beforeClose: () => {} },
          )
        held = started.held
        server = started.server
        rememberServerPort(started.spec)
        if (held !== undefined) sink(`[desktop] server listens on the socket this process holds; a crash rebind keeps port ${String(held.socket.port)}\n`)
        clearInterval(ticker)
        sink(`[desktop] server ready at ${started.server.url}\n`)
        return { server: started.server, settingsMigration, desktopProfileDir }
      }
      let cleanUp = pendingMove.kind === 'cleanup'
      let launched: StartedOnHome
      if (pendingMove.kind === 'health-check') {
        const home = resolveHarnessHome()
        const outcome = await launchOnSwitchedMove(pendingMove.journal.baseline, {
          start: startOnHome,
          read: () => ({ sessions: countSessions(home), quarantined: quarantinedPlugins(home) }),
          stopServerTree: stopServerCompletely,
          rollBack: async (detail, failures) => {
            clearInterval(ticker)
            // The move's worker records the result, because the print reads the whole new location.
            await runMoveToEnd(sink, view.window, { kind: 'health-failed', detail, failures })
          },
          pass: () => { passHealthCheck(moveDir(app.getPath('userData')), { userData: app.getPath('userData') }, sink) },
          log: sink,
        })
        if (outcome.kind === 'rolled-back') return
        launched = outcome.started
        cleanUp = true
      } else {
        launched = await startOnHome()
      }
      const { server: running, settingsMigration, desktopProfileDir } = launched
      view.phase(2)
      if (await gate) {
        // A build below the feed's minimumVersion may not reach the UI. The
        // server goes down with it, so nothing here is usable until the
        // update the updater is now driving has been installed.
        sink('[desktop] launch blocked: a mandatory update must be installed first\n')
        await stopForMandatoryUpdate(running, { home: resolveHarnessHome(), log: sink })
        server = undefined
        return
      }
      // After the gate, so a launch that must update first never subscribes to
      // a server it is about to take down.
      setupNotifications({ log: sink, reveal }, running.authenticatedUrl)
      setupAccountLogin(running.authenticatedUrl)
      attachSupervision()
      view.showApp(running.authenticatedUrl)
      if (cleanUp) cleanUpMoveInBackground(view.window)
      if (found.kind === 'requested') {
        const locale = app.getLocale()
        const text = moveText(locale)
        dialog.showMessageBox(view.window, {
          type: 'info', title: PRODUCT_NAME[locale.startsWith('zh') ? 'zh' : 'en'], message: text.requestWithdrawn, buttons: [text.understood],
        }).catch((error: unknown) => {
          sink(`[desktop] data move: could not show the withdrawal notice: ${String(error)}\n`)
        })
      }
      // After the server boot and the gate, so an upgrade's download competes
      // with neither, and a launch that must update first downloads nothing.
      // After a running cleanup of a finished move's old copy has ended, too:
      // the download writes under the data directory, so it does not start
      // beside that cleanup. A cleanup retried from Settings is not held back
      // by a download already under way.
      void moveCleanup.idle().then(() => { officeEngine?.runUpgrade() })
      // Over the loaded app rather than the boot page, so the message sits on
      // the window it is about. The marker keeps a notice until it has been
      // dismissed there, so a launch that never gets this far shows it next time.
      if (settingsMigration.notices.length > 0) {
        void showSettingsNotices(view.window, settingsMigration.notices, desktopProfileDir).catch((error: unknown) => {
          sink(`[desktop] settings migration: could not show or record its notices: ${String(error)}\n`)
        })
      }
    } catch (error) {
      clearInterval(ticker)
      const message = error instanceof Error ? error.message : String(error)
      sink(`[desktop] startup failed: ${message}\n`)
      // The page keeps the log path on screen; the file carries the output.
      view.fail(message.split('\n')[0] ?? message)
    }
  }).catch((error: unknown) => {
    // Everything above the try — the boot window, the log directory, the tray
    // — throws into this rejection rather than into `uncaughtException`, and
    // Electron 43 runs a main-process rejection in `warn-with-error-code`
    // mode: unreported, such a launch stops with an empty boot page, no box
    // and no line anywhere. The report goes to the file sink when there is one
    // and to stderr before that.
    reportUncaughtException(CRASH_LOG_HOST, error)
  })
}
