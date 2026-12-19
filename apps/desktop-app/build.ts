/**
 * Package build for the desktop composition layer's two halves and its
 * server-log exporter.
 *
 * esbuild bundles `src/index.ts` into the node half `lib/index.js`,
 * `src/server-log.ts` into `lib/server-log.js` (both with `@deepseek-ai/cordis`
 * and `@deepseek-ai/schemastery` left as imports; `build-options.ts` says why),
 * `src/boot.ts` into `lib/boot.js`, `src/cli.ts` into `lib/cli.js` (with all
 * `@deepseek-ai/*` packages and `koffi` left external),
 * and `src/client/index.ts` into `lib/client.js` in the closure-factory form the
 * web shell's module loader consumes:
 *
 *   window.__ModuleLoader__.load({ id, factory: (require) => { … } })
 *
 * The browser half requests exactly the web shell's platform module table and
 * inlines everything else; React in particular must come from the table, since
 * a second React has its own hook dispatcher. The half reads no `process.env`
 * value, so the bundle substitutes none. The bundle carries no source map: the
 * package publishes no `.map` file for it to name.
 * @module
 */
import { rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { build } from 'esbuild'
import { PLATFORM_MODULES } from '../../packages/client/web/src/platform.ts'
import { bootBuild, hostBuild } from './build-options.ts'

const PACKAGE_NAME = '@deepseek-ai/dsh-desktop-app'
const root = import.meta.dirname

rmSync(resolve(root, 'lib'), { recursive: true, force: true })

await build(hostBuild(root, 'index'))

await build(hostBuild(root, 'server-log'))

await build(bootBuild(root, 'boot'))

await build(bootBuild(root, 'cli'))

await build({
  entryPoints: [resolve(root, 'src/client/index.ts')],
  outfile: resolve(root, 'lib/client.js'),
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  external: [...PLATFORM_MODULES],
  banner: {
    js: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PACKAGE_NAME)}, factory: (require) => { var module = { exports: {} }; var exports = module.exports;`,
  },
  footer: { js: 'return module.exports; } });' },
  logLevel: 'warning',
})

console.log(`built ${PACKAGE_NAME}: lib/index.js, lib/server-log.js, lib/boot.js, lib/cli.js, lib/client.js`)
