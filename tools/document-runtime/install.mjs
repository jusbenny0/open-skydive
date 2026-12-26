#!/usr/bin/env node
// Optional CLI for managing the local Open Skydive document runtime:
// --check, --install, --archive <path>, --wheelhouse <dir>, --sha256 <hex>,
// --offline-only, --disable, --enable, --uninstall, --home <dir>
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  importDocumentRuntime,
  inspectDocumentRuntime,
  installDocumentRuntime,
  setDocumentRuntimeEnabled,
  uninstallDocumentRuntime,
} from '../../desktop/document-tools.mjs'

export function parseDocumentRuntimeArgs(argv = []) {
  const opts = {
    action: 'check',
    archive: null,
    wheelhouse: null,
    expectedSha256: null,
    offlineOnly: false,
    home: undefined,
    python: undefined,
  }
  const nextVal = (arg, i) => {
    const eq = arg.indexOf('=')
    if (eq !== -1) return { value: arg.slice(eq + 1), nextIndex: i }
    const val = argv[i + 1]
    if (!val || val.startsWith('--')) throw Error(`Missing value for ${arg}`)
    return { value: val, nextIndex: i + 1 }
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--check') opts.action = 'check'
    else if (arg === '--install') opts.action = 'install'
    else if (arg === '--disable') opts.action = 'disable'
    else if (arg === '--enable') opts.action = 'enable'
    else if (arg === '--uninstall') opts.action = 'uninstall'
    else if (arg === '--offline-only') opts.offlineOnly = true
    else if (arg === '--archive' || arg.startsWith('--archive=')) {
      const { value, nextIndex } = nextVal(arg, i)
      opts.archive = value
      opts.action = 'install'
      i = nextIndex
    } else if (arg === '--wheelhouse' || arg.startsWith('--wheelhouse=')) {
      const { value, nextIndex } = nextVal(arg, i)
      opts.wheelhouse = value
      opts.action = 'install'
      i = nextIndex
    } else if (arg === '--sha256' || arg.startsWith('--sha256=')) {
      const { value, nextIndex } = nextVal(arg, i)
      opts.expectedSha256 = value
      i = nextIndex
    } else if (arg === '--home' || arg.startsWith('--home=')) {
      const { value, nextIndex } = nextVal(arg, i)
      opts.home = value
      i = nextIndex
    } else if (arg === '--python' || arg.startsWith('--python=')) {
      const { value, nextIndex } = nextVal(arg, i)
      opts.python = value
      i = nextIndex
    } else {
      throw Error(`Unknown option: ${arg}`)
    }
  }
  return opts
}

export async function runDocumentRuntimeCli(argv = process.argv.slice(2)) {
  const opts = parseDocumentRuntimeArgs(argv)
  if (opts.action === 'check') {
    return inspectDocumentRuntime({ home: opts.home })
  }
  if (opts.action === 'disable') {
    return setDocumentRuntimeEnabled(false, { home: opts.home })
  }
  if (opts.action === 'enable') {
    return setDocumentRuntimeEnabled(true, { home: opts.home })
  }
  if (opts.action === 'uninstall') {
    return uninstallDocumentRuntime({ home: opts.home })
  }
  if (opts.offlineOnly || opts.archive || opts.wheelhouse) {
    return importDocumentRuntime({
      home: opts.home,
      archive: opts.archive,
      wheelhouse: opts.wheelhouse,
      expectedSha256: opts.expectedSha256,
      python: opts.python,
    })
  }
  return installDocumentRuntime({
    home: opts.home,
    python: opts.python,
  })
}

function isMain() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
  } catch {
    return false
  }
}

if (isMain()) {
  const result = await runDocumentRuntimeCli(process.argv.slice(2))
  console.log(JSON.stringify(result, null, 2))
}
