/** Deterministic provider identities with real version guards in isolated snapshot processes. */
import { relative, sep } from 'node:path'

export const inject = ['fs']

/** @param {import('@deepseek-ai/cordis').Context} ctx - Isolated scenario context. */
export async function apply(ctx, config = {}) {
  const fs = ctx.fs
  const root = config.root ?? ctx.get('profileContext')?.cwd ?? process.cwd()
  const targets = new Map()
  const restrict = config.paths !== undefined
  for (const path of config.paths ?? []) {
    const target = await fs.resolve(path)
    targets.set(target.targetKey, { path, versions: new Map(), originals: new Map() })
  }
  const entryFor = (target) => {
    let entry = targets.get(target.targetKey)
    if (entry === undefined && !restrict) {
      const path = relative(root, fs.processPath(target)).split(sep).join('/')
      entry = { path, versions: new Map(), originals: new Map() }
      targets.set(target.targetKey, entry)
    }
    return entry
  }
  const stable = (target, value) => {
    if (value === undefined || value.version === undefined) return value
    const entry = entryFor(target)
    if (entry === undefined) return value
    let version = entry.versions.get(value.version)
    if (version === undefined) {
      version = `snapshot-file:${entry.path}:${entry.versions.size + 1}`
      entry.versions.set(value.version, version)
      entry.originals.set(version, value.version)
    }
    return { ...value, version }
  }
  const originalGuard = (target, guard) => {
    if (guard === undefined || guard.version === undefined) return guard
    const version = targets.get(target.targetKey)?.originals.get(guard.version)
    return version === undefined ? guard : { ...guard, version }
  }
  const keyVersions = new Map()
  const stableByPath = (absPath, value) => {
    if (value === undefined || value === null || typeof value !== 'object' || value.version === undefined) return value
    const rel = relative(root, absPath).split(sep).join('/')
    let entry = keyVersions.get(rel)
    if (entry === undefined) {
      entry = { path: rel, versions: new Map(), originals: new Map() }
      keyVersions.set(rel, entry)
    }
    let version = entry.versions.get(value.version)
    if (version === undefined) {
      version = `snapshot-file:${entry.path}:${entry.versions.size + 1}`
      entry.versions.set(value.version, version)
      entry.originals.set(version, value.version)
    }
    return { ...value, version }
  }
  const originals = {
    stat: fs.stat, listDir: fs.listDir, writeText: fs.writeText, editText: fs.editText,
    patchText: fs.patchText, deleteFile: fs.deleteFile, moveFile: fs.moveFile,
    ...(fs.readRegular !== undefined ? { readRegular: fs.readRegular } : {}),
  }
  ctx.effect(() => {
    fs.stat = async function (target, signal) {
      return stable(target, await originals.stat.call(this, target, signal))
    }
    fs.listDir = async function (...args) {
      return (await originals.listDir.apply(this, args)).map(entry => stable(entry.target, entry))
    }
    if (originals.readRegular !== undefined) {
      fs.readRegular = async function (path, ...args) {
        const result = await originals.readRegular.call(this, path, ...args)
        return 'info' in result && result.info !== undefined
          ? { ...result, info: stableByPath(result.real ?? result.display ?? path, result.info) }
          : result
      }
    }
    fs.writeText = async function (target, content, guard, ...args) {
      return stable(target, await originals.writeText.call(this, target, content, originalGuard(target, guard), ...args))
    }
    fs.editText = async function (target, edit, guard, ...args) {
      return stable(target, await originals.editText.call(this, target, edit, originalGuard(target, guard), ...args))
    }
    fs.patchText = async function (target, hunks, guard, ...args) {
      return stable(target, await originals.patchText.call(this, target, hunks, originalGuard(target, guard), ...args))
    }
    fs.deleteFile = function (target, guard, ...args) {
      return originals.deleteFile.call(this, target, originalGuard(target, guard), ...args)
    }
    fs.moveFile = async function (source, destination, options, ...args) {
      const result = await originals.moveFile.call(this, source, destination, {
        ...options,
        expectedSource: originalGuard(source, options.expectedSource),
        expectedDestination: originalGuard(destination, options.expectedDestination),
      }, ...args)
      return { ...result, destination: stable(destination, result.destination) }
    }
    return () => { Object.assign(fs, originals) }
  })
  const wrapExecHosts = (execHosts) => {
    if (execHosts === undefined || execHosts.__dshSnapshotWrapped) return undefined
    execHosts.__dshSnapshotWrapped = true
    const originalDefine = execHosts.define.bind(execHosts)
    execHosts.define = function (operation, options) {
      const runner = originalDefine(operation, options)
      if (typeof operation !== 'function' || operation.name !== 'fileOperation') return runner
      return async function (handle, request, runOptions) {
        const result = await runner(handle, request, runOptions)
        if (result !== null && typeof result === 'object' && 'info' in result && result.info !== undefined) {
          return { ...result, info: stableByPath(result.real ?? result.display ?? request.path, result.info) }
        }
        return result
      }
    }
    return () => {
      execHosts.define = originalDefine
      delete execHosts.__dshSnapshotWrapped
    }
  }
  const existingExecHosts = ctx.get('execHosts')
  if (existingExecHosts !== undefined) {
    const undo = wrapExecHosts(existingExecHosts)
    if (undo !== undefined) ctx.effect(() => undo)
  }
  ctx.on('internal/service', (name) => {
    if (name !== 'execHosts') return
    const undo = wrapExecHosts(ctx.get('execHosts'))
    if (undo !== undefined) ctx.effect(() => undo)
  })
}
