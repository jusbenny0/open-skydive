// Usage: node tools/build-installers.mjs darwin-arm64|win32-x64|linux-x64 electron.zip [--check] [--with-voice <archive-or-dir>]
// Signed Mac: npm run package:mac:signed [-- --with-voice <archive-or-dir>]
import { execFileSync } from 'node:child_process'
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { modelName } from '../desktop/speech.mjs'
import { root, manifest, sha256, stageApp, verifyElectron } from './stage-app.mjs'

export function macosInfoPlistStrings(version = manifest.version, id = 'org.valenteam.open-skydive') {
  return {
    CFBundleName: 'Open Skydive',
    CFBundleDisplayName: 'Open Skydive',
    CFBundleIdentifier: id,
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    NSMicrophoneUsageDescription: 'Transcribe your spoken instructions when you turn on the microphone.',
    NSScreenCaptureUsageDescription: 'Open Skydive looks at your screen to help you use your Mac.',
    NSCalendarsUsageDescription: 'Create calendar events that you review and approve in Open Skydive.',
    NSCalendarsFullAccessUsageDescription:
      'List your writable calendars, check for duplicates, and create events that you review and approve in Open Skydive.',
    NSRemindersUsageDescription: 'Create reminders that you review and approve in Open Skydive.',
    NSRemindersFullAccessUsageDescription:
      'List your reminder lists, check for duplicates, and create reminders that you review and approve in Open Skydive.',
  }
}

export function parseBuildArgs(argv = []) {
  const positional = []
  let check = false
  let sign = false
  let withVoice = null
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--check') {
      check = true
    } else if (arg === '--sign') {
      sign = true
    } else if (arg === '--with-voice' || arg.startsWith('--with-voice=')) {
      const value = arg.includes('=') ? arg.slice('--with-voice='.length) : argv[++i]
      if (!value || value.startsWith('--')) throw Error('Missing value for --with-voice')
      withVoice = value
    } else if (arg.startsWith('--')) {
      throw Error('Unknown option: ' + arg)
    } else {
      positional.push(arg)
    }
  }
  const [target, input, extra] = positional
  const mac = target === 'darwin-arm64'
  const win = target === 'win32-x64'
  if (sign && !mac) throw Error('--sign requires darwin-arm64')
  if ((!mac && !win && target !== 'linux-x64') || (!input && !sign) || extra) {
    throw Error(
      'Expected darwin-arm64, win32-x64 or linux-x64 and a path to the official Electron ZIP [--check] [--with-voice <archive-or-dir>]',
    )
  }
  return { target, input, check, withVoice, sign }
}

async function macRuntime() {
  const { downloadArtifact } = await import('@electron/get')
  return downloadArtifact({
    version: manifest.devDependencies.electron,
    artifactName: 'electron',
    platform: 'darwin',
    arch: 'arm64',
    checksums: JSON.parse(readFileSync(join(root, 'node_modules/electron/checksums.json'))),
  })
}

function developerIdentities() {
  const list = execFileSync('security', ['find-identity', '-v'], { encoding: 'utf8' })
  const apps = [...list.matchAll(/"(Developer ID Application: [^"]+)"/g)]
  if (apps.length !== 1)
    throw Error('Expected one Developer ID Application identity in the keychain, found ' + apps.length)
  const application = apps[0][1]
  const installer = application.replace('Application:', 'Installer:')
  if (!list.includes('"' + installer + '"'))
    throw Error('Missing matching Developer ID Installer identity in the keychain')
  return { application, installer }
}

async function runCli() {
  const { target, input, check, withVoice, sign: signedMac } = parseBuildArgs(process.argv.slice(2))
  const mac = target === 'darwin-arm64'
  const win = target === 'win32-x64'
  if (mac ? process.platform !== 'darwin' : process.platform !== 'linux')
    throw Error('Run Mac builds on macOS and Windows/Linux builds on Linux')
  const identities = signedMac && developerIdentities()
  const zip = input ? resolve(input) : await macRuntime()
  const { version } = manifest
  const base = 'Open-Skydive-' + version
  const icon = join(root, 'assets', mac ? 'icon.icns' : win ? 'icon.ico' : 'icon.png')
  const out = join(root, 'out', signedMac ? 'signed' : '')
  const id = 'org.valenteam.open-skydive'
  const exec = (binary, args, options = {}) => execFileSync(binary, args, { stdio: 'inherit', ...options })
  const write = (file, contents, mode = 0o644) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, contents, { mode })
  }
  const copy = (src, file) => {
    mkdirSync(dirname(file), { recursive: true })
    copyFileSync(src, file)
  }
  const tools = mac
    ? ['ditto', 'plutil', 'codesign', 'pkgbuild']
    : win
      ? ['unzip', 'makensis']
      : ['unzip', 'dpkg-deb']
  for (const command of tools) {
    if (
      !process.env.PATH.split(':').some((dir) => {
        try {
          accessSync(join(dir, command), constants.X_OK)
          return true
        } catch {
          return false
        }
      })
    )
      throw Error('Missing tool: ' + command)
  }
  await verifyElectron(target, zip)
  accessSync(icon)
  if (win) accessSync(join(root, 'tools/windows.nsi'))
  stageApp(target, undefined, { withVoice })
  console.log(
    'Verified runtime ZIP and checked build inputs for ' + target + (withVoice ? ' (with bundled speech)' : ''),
  )

  async function deliver(src, name) {
    const digest = await sha256(src)
    const path = join(out, name)
    // Build and hash before replacing a previous installer.
    const temp = mkdtempSync(join(out, '.deliver-'))
    try {
      copyFileSync(src, join(temp, name))
      write(join(temp, name + '.sha256'), digest + '  ' + name + '\n')
      for (const suffix of ['', '.sha256']) renameSync(join(temp, name + suffix), path + suffix)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
    console.log(digest + '  ' + name)
  }

  function smoke(executable, app, resources) {
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
      ELECTRON_RUN_AS_NODE: '1',
      ...(withVoice && { SKYDIVE_EXPECTED_RESOURCES: resources }),
    }
    exec(
      executable,
      [
        '--input-type=module',
        '-e',
        [
          "import koffi from 'koffi'",
          "import {createRequire} from 'node:module'",
          "import {join} from 'node:path'",
          "import {modelName, resolveVoice} from './desktop/speech.mjs'",
          "const {OnlineRecognizer}=createRequire(import.meta.url)('sherpa-onnx-node')",
          "if(![OnlineRecognizer,koffi.load].every(x=>typeof x==='function')) throw Error('Incomplete app runtime')",
          'if (process.env.SKYDIVE_EXPECTED_RESOURCES) {',
          '  const found = resolveVoice({ env: {}, resourcesPath: process.env.SKYDIVE_EXPECTED_RESOURCES })',
          "  const expected = join(process.env.SKYDIVE_EXPECTED_RESOURCES, 'voice', modelName)",
          "  if (!found || found.source !== 'bundled' || found.dir !== expected) throw Error('Bundled speech resolution failed')",
          '}',
        ].join('\n'),
      ],
      { cwd: app, env },
    )
  }

  async function buildMac(dir) {
    const extracted = join(dir, 'electron')
    const payload = join(dir, 'payload')
    const bundle = join(payload, 'Open Skydive.app')
    const contents = join(bundle, 'Contents')
    const resources = join(contents, 'Resources')
    const app = join(resources, 'app')
    const plist = join(contents, 'Info.plist')
    mkdirSync(payload)
    exec('ditto', ['-x', '-k', zip, extracted])
    renameSync(join(extracted, 'Electron.app'), bundle)
    for (const file of ['LICENSE', 'LICENSES.chromium.html']) copy(join(extracted, file), join(resources, file))
    unlinkSync(join(resources, 'default_app.asar'))
    const files = stageApp(target, app, { withVoice, resourcesDir: resources })
    copy(icon, join(resources, 'electron.icns'))
    for (const [k, v] of Object.entries(macosInfoPlistStrings(version, id)))
      exec('plutil', ['-replace', k, '-string', v, plist])
    for (const key of [
      'NSCameraUsageDescription',
      'NSBluetoothAlwaysUsageDescription',
      'NSBluetoothPeripheralUsageDescription',
      'NSAudioCaptureUsageDescription',
    ]) {
      exec('plutil', ['-remove', key, plist])
    }
    write(
      join(resources, 'install-voice.command'),
      [
        '#!/bin/sh',
        'set -eu',
        'dir=$(CDPATH="" cd -- "$(dirname -- "$0")" && pwd)',
        'export ELECTRON_RUN_AS_NODE=1',
        'exec "$dir/../MacOS/Electron" "$dir/app/tools/voice-install.mjs" "$@"',
        '',
      ].join('\n'),
      0o755,
    )
    if (signedMac) {
      const { sign } = await import('@electron/osx-sign')
      const jit = 'com.apple.security.cs.allow-jit'
      await sign({
        app: bundle,
        identity: identities.application,
        platform: 'darwin',
        preAutoEntitlements: false,
        preEmbedProvisioningProfile: false,
        ignore: [/\.(pak|dat|nib|icns|png|bin)$/],
        optionsForFile: (file) => ({
          hardenedRuntime: true,
          entitlements:
            file === bundle
              ? [jit, 'com.apple.security.device.audio-input']
              : file.endsWith('.app')
                ? [jit]
                : [],
        }),
      })
    } else {
      const sign = ['--force', '--timestamp=none', '--sign', '-']
      for (const file of files) if (/\.(node|dylib)$/.test(file)) exec('codesign', [...sign, join(app, file)])
      exec('codesign', [...sign, '--deep', bundle])
    }
    exec('codesign', ['--verify', '--strict', '--deep', bundle])
    smoke(join(contents, 'MacOS/Electron'), app, resources)
    const pkg = base + '-mac-arm64.pkg'
    const components = join(dir, 'components.plist')
    exec('pkgbuild', ['--analyze', '--root', payload, components])
    exec('plutil', ['-replace', '0.BundleIsRelocatable', '-bool', 'NO', components])
    exec('pkgbuild', [
      '--root',
      payload,
      '--component-plist',
      components,
      '--identifier',
      id,
      '--version',
      version,
      '--install-location',
      '/Applications',
      ...(signedMac ? ['--sign', identities.installer, '--timestamp'] : []),
      join(dir, pkg),
    ])
    if (signedMac) exec('pkgutil', ['--check-signature', join(dir, pkg)])
    await deliver(join(dir, pkg), pkg)
    if (!signedMac && process.env.SKYDIVE_SKIP_DMG === '1') return
    const dmg = base + '-mac-arm64.dmg'
    symlinkSync('/Applications', join(payload, 'Applications'))
    try {
      exec('hdiutil', [
        'create',
        '-volname',
        'Open Skydive',
        '-srcfolder',
        payload,
        '-fs',
        'HFS+',
        '-format',
        'UDZO',
        join(dir, dmg),
      ])
      exec('hdiutil', ['verify', join(dir, dmg)])
    } catch (e) {
      if (signedMac) throw e
      console.warn('PKG built. Optional DMG unavailable: ' + e.message)
      return
    }
    if (signedMac) {
      exec('codesign', ['--sign', identities.application, '--timestamp', join(dir, dmg)])
      exec('codesign', ['--verify', '--strict', join(dir, dmg)])
    }
    await deliver(join(dir, dmg), dmg)
  }

  function extractElectron(payload) {
    mkdirSync(payload, { recursive: true })
    exec('unzip', ['-q', zip, '-d', payload])
    const resources = join(payload, 'resources')
    unlinkSync(join(resources, 'default_app.asar'))
    const app = join(resources, 'app')
    stageApp(target, app, { withVoice, resourcesDir: resources })
    return { app, resources }
  }

  async function buildWindows(dir) {
    const payload = join(dir, 'payload')
    extractElectron(payload)
    renameSync(join(payload, 'electron.exe'), join(payload, 'Open Skydive.exe'))
    copy(icon, join(dir, 'icon.ico'))
    copy(icon, join(payload, 'icon.ico'))
    write(
      join(payload, 'install-voice.cmd'),
      [
        '@echo off',
        'setlocal',
        'set "ELECTRON_RUN_AS_NODE=1"',
        '"%~dp0Open Skydive.exe" "%~dp0resources\\app\\tools\\voice-install.mjs" %*',
        'if errorlevel 1 (pause & exit /b 1)',
        'echo Voice model ready. Restart Open Skydive.',
        'pause',
        '',
      ].join('\r\n'),
    )
    // Delete exactly the installed files, preserving local settings and any extra files.
    const commands = []
    function collect(folder) {
      for (const entry of readdirSync(join(payload, folder), { withFileTypes: true })) {
        if (!/^[\w .@+-]+$/.test(entry.name)) throw Error('Unexpected payload name: ' + entry.name)
        const path = join(folder, entry.name)
        if (entry.isDirectory()) collect(path)
        else if (!entry.isFile()) throw Error('Unexpected payload entry: ' + path)
        commands.push(
          (entry.isDirectory() ? 'RMDir' : 'Delete') + ' "$INSTDIR\\' + path.replaceAll('/', '\\') + '"',
        )
      }
    }
    collect('')
    write(join(dir, 'uninstall-files.nsh'), commands.join('\n') + '\n')
    copy(join(root, 'tools/windows.nsi'), join(dir, 'windows.nsi'))
    exec('makensis', ['-V2', '-DVERSION=' + version, 'windows.nsi'], { cwd: dir })
    await deliver(join(dir, 'Open-Skydive-x64.exe'), base + '-windows-x64.exe')
  }

  async function buildLinux(dir) {
    const tree = join(dir, 'deb')
    const payload = join(tree, 'opt/open-skydive')
    const { app, resources } = extractElectron(payload)
    const binary = join(payload, 'open-skydive')
    renameSync(join(payload, 'electron'), binary)
    for (const f of [binary, join(payload, 'chrome_crashpad_handler')]) chmodSync(f, 0o755)
    // dpkg installs this pinned Chromium helper as root on hosts that restrict
    // unprivileged namespaces. The user-owned portable archive stays unprivileged.
    chmodSync(join(payload, 'chrome-sandbox'), 0o4755)
    smoke(binary, app, resources)
    write(
      join(payload, 'install-voice'),
      [
        '#!/bin/sh',
        'set -eu',
        'dir=$(CDPATH="" cd -- "$(dirname -- "$0")" && pwd)',
        'export ELECTRON_RUN_AS_NODE=1',
        'exec "$dir/open-skydive" "$dir/resources/app/tools/voice-install.mjs" "$@"',
        '',
      ].join('\n'),
      0o755,
    )
    mkdirSync(join(tree, 'usr/bin'), { recursive: true })
    symlinkSync('/opt/open-skydive/open-skydive', join(tree, 'usr/bin/open-skydive'))
    copy(icon, join(tree, 'usr/share/icons/hicolor/512x512/apps/open-skydive.png'))
    write(
      join(tree, 'usr/share/applications/open-skydive.desktop'),
      [
        '[Desktop Entry]',
        'Version=1.0',
        'Type=Application',
        'Name=Open Skydive',
        'Comment=Control your desktop with text and voice',
        'Exec=/usr/bin/open-skydive',
        'Icon=open-skydive',
        'Terminal=false',
        'Categories=Utility;Accessibility;',
        'StartupWMClass=open-skydive',
        '',
      ].join('\n'),
    )
    write(
      join(tree, 'DEBIAN/control'),
      [
        'Package: open-skydive',
        'Version: ' + version,
        'Architecture: amd64',
        'Section: utils',
        'Priority: optional',
        'Maintainer: Valen Team <Valen-Team@users.noreply.github.com>',
        'Homepage: https://github.com/Valen-Team/open-skydive',
        'Depends: libc6, libgtk-3-0 | libgtk-3-0t64, libnss3, libx11-6, libxtst6, libxss1, libgbm1, libasound2 | libasound2t64, libatk-bridge2.0-0 | libatk-bridge2.0-0t64, libdrm2, libxkbcommon0, libxcomposite1, libxdamage1, libxfixes3, libxrandr2, libdbus-1-3, libnspr4',
        'Recommends: tesseract-ocr, tesseract-ocr-eng, bzip2, tar',
        'Description: Desktop control with local voice and optional model assistance',
        ' Open Skydive supports practice, screen annotation, local speech and',
        ' reviewed desktop actions. Desktop control on Linux requires X11.',
        '',
      ].join('\n'),
    )
    const deb = 'open-skydive_' + version + '_amd64.deb'
    exec('dpkg-deb', ['--root-owner-group', '-Zgzip', '-z6', '--build', tree, join(dir, deb)])
    exec('dpkg-deb', ['--info', join(dir, deb)])
    await deliver(join(dir, deb), deb)
  }

  if (!check) {
    mkdirSync(out, { recursive: true })
    const dir = mkdtempSync(join(tmpdir(), 'open-skydive-build-'))
    try {
      if (mac) await buildMac(dir)
      else if (win) await buildWindows(dir)
      else await buildLinux(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

const isMain =
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))

if (isMain) await runCli()
