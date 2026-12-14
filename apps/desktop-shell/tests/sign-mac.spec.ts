/** Local macOS candidates seal their resources without a release certificate. */
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { CUA_HELPER_MANIFEST, CUA_MACOS_APP_NAME, CUA_MACOS_PACKAGE, cuaApplicationDigest } from '../scripts/cua-staging.ts'

it.skipIf(process.platform !== 'darwin')('repairs inherited signatures for local candidates without reading signing material', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-local-sign-test-'))
  try {
    const app = join(root, 'Local Candidate.app')
    const contents = join(app, 'Contents')
    mkdirSync(join(contents, 'MacOS'), { recursive: true })
    mkdirSync(join(contents, 'Resources'))
    cpSync('/usr/bin/true', join(contents, 'MacOS', 'local-candidate'))
    writeFileSync(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.dsh.desktop.local-sign-test</string>
<key>CFBundleExecutable</key><string>local-candidate</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`)
    const resource = join(contents, 'Resources', 'payload.txt')
    writeFileSync(resource, 'before packaging')
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', app])
    writeFileSync(resource, 'after packaging')
    expect(spawnSync('codesign', ['--verify', '--deep', '--strict', app]).status).not.toBe(0)

    const hook = fileURLToPath(new URL('../scripts/sign-mac.cjs', import.meta.url))
    execFileSync(process.execPath, ['-e', 'require(process.argv[1]).signMacApp({appPath: process.argv[2], log: console.log})', hook, app], {
      env: { ...process.env, DSH_MAC_SIGN: '0', DSH_MAC_SIGNING_P12: join(root, 'absent-signing-identity.p12') },
    })
    execFileSync('codesign', ['--verify', '--deep', '--strict', app])
    const signature = spawnSync('codesign', ['-dv', app], { encoding: 'utf8' })
    expect(signature.status).toBe(0)
    expect(signature.stderr).toContain('Signature=adhoc')
    expect(signature.stderr).not.toContain('Authority=')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it.skipIf(process.platform !== 'darwin')('preserves a nested signed CUA helper app under Resources and rejects modified bytes or non-Developer-ID team claims', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-cua-sign-test-'))
  try {
    const outerApp = join(root, 'Outer Desktop.app')
    const contents = join(outerApp, 'Contents')
    mkdirSync(join(contents, 'MacOS'), { recursive: true })
    mkdirSync(join(contents, 'Resources'), { recursive: true })
    cpSync('/usr/bin/true', join(contents, 'MacOS', 'outer-desktop'))
    writeFileSync(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.dsh.desktop.cua-sign-test</string>
<key>CFBundleExecutable</key><string>outer-desktop</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`)

    const cuaPkg = join(contents, 'Resources', 'server', 'node_modules', CUA_MACOS_PACKAGE)
    const archDir = join(cuaPkg, 'native', 'bin', `darwin-${process.arch}`)
    const stagingHelper = join(root, CUA_MACOS_APP_NAME)
    mkdirSync(join(stagingHelper, 'Contents', 'MacOS'), { recursive: true })
    mkdirSync(join(stagingHelper, 'Contents', 'Helpers'), { recursive: true })
    mkdirSync(join(stagingHelper, 'Contents', 'Resources'), { recursive: true })
    cpSync('/usr/bin/true', join(stagingHelper, 'Contents', 'MacOS', 'dsh-cua-native'))
    cpSync('/usr/bin/true', join(stagingHelper, 'Contents', 'Helpers', 'dsh-app-cast-helper'))
    writeFileSync(join(stagingHelper, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.deepseek.harness.computer-use.test</string>
<key>CFBundleExecutable</key><string>dsh-cua-native</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`)
    execFileSync('codesign', ['--force', '--sign', '-', join(stagingHelper, 'Contents', 'Helpers', 'dsh-app-cast-helper')])
    execFileSync('codesign', ['--force', '--sign', '-', stagingHelper])
    const bundleDigest = cuaApplicationDigest(stagingHelper)
    const finalHelper = join(archDir, bundleDigest, CUA_MACOS_APP_NAME)
    mkdirSync(join(archDir, bundleDigest), { recursive: true })
    cpSync(stagingHelper, finalHelper, { recursive: true })
    writeFileSync(join(archDir, 'current.json'), `${JSON.stringify({ bundle: bundleDigest })}\n`)

    const hook = fileURLToPath(new URL('../scripts/sign-mac.cjs', import.meta.url))
    execFileSync(process.execPath, ['-e', 'require(process.argv[1]).signMacApp({appPath: process.argv[2], log: console.log})', hook, outerApp], {
      env: { ...process.env, DSH_MAC_SIGN: '0', DSH_MAC_SIGNING_P12: join(root, 'absent-signing-identity.p12') },
    })
    execFileSync('codesign', ['--verify', '--deep', '--strict', outerApp])
    execFileSync('codesign', ['--verify', '--deep', '--strict', finalHelper])
    expect(cuaApplicationDigest(finalHelper)).toBe(bundleDigest)

    // Claiming a Developer ID teamId against an ad-hoc helper must be rejected.
    writeFileSync(join(cuaPkg, CUA_HELPER_MANIFEST), JSON.stringify({ teamId: 'NAN929V4UM' }))
    const wrongTeam = spawnSync(process.execPath, ['-e', 'require(process.argv[1]).signMacApp({appPath: process.argv[2], log: console.log})', hook, outerApp], {
      env: { ...process.env, DSH_MAC_SIGN: '0', DSH_MAC_SIGNING_P12: join(root, 'absent-signing-identity.p12') },
      encoding: 'utf8',
    })
    expect(wrongTeam.status).not.toBe(0)
    expect(wrongTeam.stderr).toContain('lost its Developer ID signature')

    // Tampering a byte inside the nested helper must be rejected by digest check.
    rmSync(join(cuaPkg, CUA_HELPER_MANIFEST))
    writeFileSync(join(finalHelper, 'Contents', 'Resources', 'tamper.txt'), 'x')
    const tampered = spawnSync(process.execPath, ['-e', 'require(process.argv[1]).signMacApp({appPath: process.argv[2], log: console.log})', hook, outerApp], {
      env: { ...process.env, DSH_MAC_SIGN: '0', DSH_MAC_SIGNING_P12: join(root, 'absent-signing-identity.p12') },
      encoding: 'utf8',
    })
    expect(tampered.status).not.toBe(0)
    expect(tampered.stderr).toContain('was modified during signing')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
