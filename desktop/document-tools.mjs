// Optional local document runtime management, opaque file handle registry,
// structured Python subprocess dispatch, preview/source-change verification,
// and safe Save-As-copy workflow. Never executes arbitrary code from models.
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  constants,
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { copyFile, lstat, open, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { resolveTarCommand } from '../tools/voice-install.mjs'

const execFileAsync = promisify(execFile)
const APP_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const DEFAULT_MANIFEST_PATH = join(APP_ROOT, 'tools', 'document-runtime', 'manifest.json')
const DEFAULT_REQUIREMENTS_PATH = join(APP_ROOT, 'tools', 'document-runtime', 'requirements.txt')
const DEFAULT_MODULES_DIR = join(APP_ROOT, 'desktop', 'documents')
const DEFAULT_RUNNER_PATH = join(DEFAULT_MODULES_DIR, 'runner.py')

export const ALLOWED_DOCUMENT_MODULES = Object.freeze(['sheet', 'word', 'slides', 'pdf'])
export const DEFAULT_DOCUMENT_TIMEOUT_MS = 30_000
export const DEFAULT_MAX_INPUT_BYTES = 100 * 1024 * 1024
export const MAX_RUNTIME_ARCHIVE_BYTES = 512 * 1024 * 1024
const MAX_RUNNER_STDOUT_BYTES = 2 * 1024 * 1024
const OPERATION_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/
const MACOS_SYSTEM_LINKS = new Set(['/tmp', '/var'])

export class DocumentServiceError extends Error {
  constructor(code, message, details = {}) {
    super(message || code)
    this.name = 'DocumentServiceError'
    this.code = String(code || 'DOCUMENT_ERROR')
    this.details = details && typeof details === 'object' ? details : {}
  }
}

export function loadDocumentRuntimeManifest(manifestPath = DEFAULT_MANIFEST_PATH) {
  const raw = readFileSync(manifestPath, 'utf8')
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || !parsed.modules || !parsed.packages) {
    throw new DocumentServiceError('INVALID_MANIFEST', '文档运行环境清单格式无效')
  }
  return parsed
}

export function documentRuntimePaths({ home, env = process.env, platform = process.platform } = {}) {
  const explicit =
    (typeof home === 'string' && home.trim()) ||
    (typeof env?.SKYDIVE_DOCUMENT_RUNTIME_DIR === 'string' && env.SKYDIVE_DOCUMENT_RUNTIME_DIR.trim()) ||
    ''
  const baseHome =
    env === process.env
      ? homedir()
      : (typeof env?.HOME === 'string' && env.HOME.trim()) ||
        (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim()) ||
        homedir()
  const rootDir = resolve(explicit || join(baseHome, '.cache', 'open-skydive', 'document-runtime'))
  const venvDir = join(rootDir, 'venv')
  const pythonPath = platform === 'win32' ? join(venvDir, 'Scripts', 'python.exe') : join(venvDir, 'bin', 'python')
  return {
    rootDir,
    venvDir,
    pythonPath,
    stateFile: join(rootDir, 'state.json'),
    installedFile: join(rootDir, 'installed.json'),
    wheelhouseDir: join(rootDir, 'wheelhouse'),
    tempBaseDir: join(rootDir, 'tmp'),
  }
}

// Pass only minimal OS variables to Python helpers; never leak model API keys or tokens.
export function documentPythonEnv({ env = process.env, tempDir, venvDir, platform = process.platform } = {}) {
  const out = {}
  for (const key of [
    'PATH',
    'HOME',
    'USER',
    'USERNAME',
    'USERPROFILE',
    'SYSTEMROOT',
    'SystemRoot',
    'WINDIR',
    'COMSPEC',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TERM',
  ]) {
    if (env?.[key] !== undefined) out[key] = env[key]
  }
  out.PYTHONNOUSERSITE = '1'
  out.PYTHONDONTWRITEBYTECODE = '1'
  out.PYTHONUNBUFFERED = '1'
  out.PYTHONIOENCODING = 'utf-8'
  if (tempDir) {
    out.TMPDIR = tempDir
    out.TEMP = tempDir
    out.TMP = tempDir
  }
  if (venvDir) {
    out.VIRTUAL_ENV = venvDir
    const binDir = platform === 'win32' ? join(venvDir, 'Scripts') : join(venvDir, 'bin')
    const sepChar = platform === 'win32' ? ';' : ':'
    out.PATH = out.PATH ? `${binDir}${sepChar}${out.PATH}` : binDir
  }
  return out
}

function parseVersionTuple(text) {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(text || ''))
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3] || 0)]
}

function compareVersionTuples(a, b) {
  for (let i = 0; i < 3; i++) {
    const diff = (a[i] || 0) - (b[i] || 0)
    if (diff !== 0) return diff
  }
  return 0
}

function assertValidSha256(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/i.test(value.trim())) {
    throw new DocumentServiceError('INVALID_CHECKSUM', '需要有效的 64 位 SHA-256 校验值')
  }
  return value.trim().toLowerCase()
}

export async function sha256File(filePath, signal) {
  const hash = createHash('sha256')
  const stream = createReadStream(filePath)
  try {
    for await (const chunk of stream) {
      if (signal?.aborted) throw new DocumentServiceError('CANCELLED', '操作已取消')
      hash.update(chunk)
    }
    return hash.digest('hex')
  } catch (error) {
    stream.destroy()
    throw error
  }
}

function hasParentTraversal(rawPath) {
  const normalized = String(rawPath || '').replace(/\\/g, '/')
  return normalized.split('/').includes('..')
}

function checkNoSymlinkAncestors(targetPath, { platform = process.platform, stopAt = null } = {}) {
  const resolved = resolve(targetPath)
  const stopResolved = stopAt ? resolve(stopAt) : null
  const ancestors = []
  for (let dir = dirname(resolved), parent = dirname(dir); parent !== dir; dir = parent, parent = dirname(dir)) {
    if (stopResolved && dir === stopResolved) break
    ancestors.push(dir)
  }
  ancestors.reverse()
  for (const dir of ancestors) {
    if (platform === 'darwin' && MACOS_SYSTEM_LINKS.has(dir)) continue
    const st = lstatSync(dir, { throwIfNoEntry: false })
    if (!st) continue
    if (st.isSymbolicLink()) {
      throw new DocumentServiceError('OUT_OF_BOUNDS', `路径包含符号链接目录，已拒绝: ${dir}`)
    }
  }
}

function isWithinDir(targetPath, rootDir) {
  const rel = relative(resolve(rootDir), resolve(targetPath))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function assertNoSymlinksInTree(dir) {
  const rootInfo = lstatSync(dir, { throwIfNoEntry: false })
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new DocumentServiceError('OUT_OF_BOUNDS', '离线运行包包含非法符号链接或无效目录')
  }
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const info = lstatSync(full, { throwIfNoEntry: false })
    if (!info || info.isSymbolicLink()) {
      throw new DocumentServiceError('OUT_OF_BOUNDS', `离线运行包包含符号链接，已拒绝: ${entry}`)
    }
    if (info.isDirectory()) assertNoSymlinksInTree(full)
    else if (!info.isFile()) {
      throw new DocumentServiceError('OUT_OF_BOUNDS', `离线运行包包含非法文件类型: ${entry}`)
    }
  }
}

function sanitizeFileSegment(name, fallback = 'document') {
  const cleaned = basename(String(name || ''))
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, '_')
    .replace(/^\.+/, '')
    .trim()
  return (cleaned || fallback).slice(0, 120)
}

function readJsonIfExists(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    return null
  }
}

function writeJsonAtomic(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tempFile = join(dirname(filePath), `.${basename(filePath)}.${process.pid}.${Date.now()}.tmp`)
  writeFileSync(tempFile, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  renameSync(tempFile, filePath)
}

export async function resolveSystemPython({
  python,
  minVersion = '3.10',
  exec = execFileAsync,
  platform = process.platform,
  env = process.env,
  signal,
} = {}) {
  const minTuple = parseVersionTuple(minVersion) || [3, 10, 0]
  const candidates = []
  if (typeof python === 'string' && python.trim()) {
    candidates.push({ command: python.trim(), args: [] })
  } else if (platform === 'win32') {
    candidates.push({ command: 'py', args: ['-3'] })
    candidates.push({ command: 'python', args: [] })
    candidates.push({ command: 'python3', args: [] })
  } else {
    candidates.push({ command: 'python3', args: [] })
    candidates.push({ command: 'python', args: [] })
  }

  for (const candidate of candidates) {
    try {
      const { stdout } = await exec(
        candidate.command,
        [...candidate.args, '-c', 'import sys; print(f"{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}|{sys.executable}")'],
        {
          env: documentPythonEnv({ env, platform }),
          timeout: 8000,
          signal,
          windowsHide: true,
        },
      )
      const [verText, executable] = String(stdout || '').trim().split('|')
      const tuple = parseVersionTuple(verText)
      if (tuple && compareVersionTuples(tuple, minTuple) >= 0) {
        return { command: candidate.command, args: candidate.args, version: verText, executable: executable || candidate.command }
      }
    } catch {
      if (signal?.aborted) throw new DocumentServiceError('CANCELLED', '操作已取消')
    }
  }
  return null
}

async function probePythonRunner({
  pythonPath,
  runnerPath = DEFAULT_RUNNER_PATH,
  modulesDir = DEFAULT_MODULES_DIR,
  manifestPath = DEFAULT_MANIFEST_PATH,
  env = process.env,
  venvDir,
  platform = process.platform,
  exec = execFileAsync,
  signal,
}) {
  const { stdout } = await exec(
    pythonPath,
    [runnerPath, '--probe', '--modules-dir', modulesDir, '--manifest', manifestPath],
    {
      env: documentPythonEnv({ env, venvDir, platform }),
      timeout: 10_000,
      maxBuffer: MAX_RUNNER_STDOUT_BYTES,
      signal,
      windowsHide: true,
    },
  )
  const parsed = JSON.parse(String(stdout || '').trim())
  if (!parsed || parsed.ok !== true) {
    throw new DocumentServiceError('PROBE_FAILED', parsed?.error?.message || '文档运行环境探活失败')
  }
  return parsed
}

export async function inspectDocumentRuntime({
  home,
  env = process.env,
  platform = process.platform,
  manifestPath = DEFAULT_MANIFEST_PATH,
  modulesDir = DEFAULT_MODULES_DIR,
  runnerPath = DEFAULT_RUNNER_PATH,
  pythonPath: explicitPythonPath,
  probe = true,
  exec = execFileAsync,
  signal,
} = {}) {
  const manifest = loadDocumentRuntimeManifest(manifestPath)
  const paths = documentRuntimePaths({ home, env, platform })
  const state = readJsonIfExists(paths.stateFile)
  const installedMeta = readJsonIfExists(paths.installedFile)
  const enabled = state?.enabled !== false

  const managedPythonExists = Boolean(lstatSync(paths.pythonPath, { throwIfNoEntry: false }))
  const resolvedPython = explicitPythonPath || (managedPythonExists ? paths.pythonPath : null)
  const installed = Boolean(resolvedPython && (explicitPythonPath || installedMeta))

  const base = {
    installed,
    enabled,
    available: false,
    status: !installed ? 'not-installed' : !enabled ? 'disabled' : 'incomplete',
    runtimeId: manifest.runtimeId,
    runtimeVersion: manifest.runtimeVersion,
    installedVersion: installedMeta?.runtimeVersion || null,
    source: explicitPythonPath ? 'custom-python' : installedMeta?.source || null,
    installedAt: installedMeta?.installedAt || null,
    dir: paths.rootDir,
    pythonPath: resolvedPython,
    pythonVersion: null,
    modules: Object.fromEntries(
      ALLOWED_DOCUMENT_MODULES.map((mod) => [
        mod,
        {
          available: Boolean(lstatSync(join(modulesDir, `${mod}.py`), { throwIfNoEntry: false })?.isFile()),
          operations: manifest.modules[mod]?.operations || [],
          packages: manifest.modules[mod]?.packages || [],
          missingPackages: manifest.modules[mod]?.packages || [],
          ready: false,
        },
      ]),
    ),
    packages: {},
    missingPackages: Object.keys(manifest.packages),
    manifest,
    error: null,
  }

  if (!installed) {
    return base
  }
  if (!probe) {
    base.available = enabled
    base.status = enabled ? 'ready' : 'disabled'
    return base
  }

  try {
    const probed = await probePythonRunner({
      pythonPath: resolvedPython,
      runnerPath,
      modulesDir,
      manifestPath,
      env,
      venvDir: explicitPythonPath ? undefined : paths.venvDir,
      platform,
      exec,
      signal,
    })
    base.pythonVersion = probed.python?.version || null
    base.packages = probed.packages || {}
    base.modules = probed.modules || base.modules
    base.missingPackages = Object.entries(base.packages)
      .filter(([, meta]) => !meta.installed)
      .map(([name]) => name)
    const anyMissing = base.missingPackages.length > 0
    if (!enabled) {
      base.status = 'disabled'
      base.available = false
    } else if (anyMissing && !installedMeta?.allowPartialPackages) {
      base.status = 'incomplete'
      base.available = true // Runner still works for modules whose dependencies are satisfied
    } else {
      base.status = 'ready'
      base.available = true
    }
    return base
  } catch (error) {
    base.status = 'error'
    base.available = false
    base.error = error?.message || String(error)
    return base
  }
}

async function stageLocalArchive(srcPath, destPath, { expectedSha256 = null, maxBytes = MAX_RUNTIME_ARCHIVE_BYTES, signal } = {}) {
  if (signal?.aborted) throw new DocumentServiceError('CANCELLED', '操作已取消')
  if (hasParentTraversal(srcPath)) throw new DocumentServiceError('OUT_OF_BOUNDS', '归档路径包含非法上级目录引用')
  checkNoSymlinkAncestors(srcPath)
  const info = lstatSync(srcPath, { throwIfNoEntry: false })
  if (!info || info.isSymbolicLink() || !info.isFile() || info.size <= 0) {
    throw new DocumentServiceError('INVALID_ARCHIVE', '离线文档运行包不存在、为空或为符号链接')
  }
  if (info.size > maxBytes) {
    throw new DocumentServiceError('ARCHIVE_TOO_LARGE', '离线文档运行包超过大小上限')
  }
  const expected = expectedSha256 ? assertValidSha256(expectedSha256) : null
  const hash = createHash('sha256')
  const readStream = createReadStream(srcPath)
  let handle
  let received = 0
  try {
    handle = await open(destPath, 'w', 0o600)
    for await (const chunk of readStream) {
      if (signal?.aborted) throw new DocumentServiceError('CANCELLED', '操作已取消')
      if (!chunk?.byteLength) continue
      if (received + chunk.byteLength > maxBytes) {
        throw new DocumentServiceError('ARCHIVE_TOO_LARGE', '离线文档运行包超过大小上限')
      }
      await handle.write(chunk)
      hash.update(chunk)
      received += chunk.byteLength
    }
    const digest = hash.digest('hex')
    if (expected && digest !== expected) {
      throw new DocumentServiceError('CHECKSUM_MISMATCH', '离线文档运行包 SHA-256 校验失败', {
        expected,
        actual: digest,
      })
    }
    return { file: destPath, sha256: digest, bytes: received }
  } catch (error) {
    readStream.destroy()
    await handle?.close().catch(() => {})
    handle = null
    await rm(destPath, { force: true }).catch(() => {})
    throw error
  } finally {
    await handle?.close().catch(() => {})
  }
}

async function extractArchiveSafe(archiveFile, destDir, { python, exec = execFileAsync, platform = process.platform, env = process.env, signal } = {}) {
  mkdirSync(destDir, { recursive: true })
  const lower = archiveFile.toLowerCase()
  if (lower.endsWith('.zip')) {
    if (!python) throw new DocumentServiceError('PYTHON_MISSING', '解压离线 ZIP 运行包需要本机 Python 3.10+')
    const script = [
      'import os, sys, zipfile',
      'from pathlib import Path',
      'src, dst = Path(sys.argv[1]), Path(sys.argv[2]).resolve()',
      'with zipfile.ZipFile(src, "r") as zf:',
      '  for info in zf.infolist():',
      '    mode = (info.external_attr >> 16) & 0o170000',
      '    if mode == 0o120000: raise SystemExit("SYMLINK_IN_ARCHIVE")',
      '    rel = Path(info.filename)',
      '    if rel.is_absolute() or ".." in rel.parts: raise SystemExit("TRAVERSAL_IN_ARCHIVE")',
      '    target = (dst / rel).resolve()',
      '    target.relative_to(dst)',
      '    if info.is_dir(): target.mkdir(parents=True, exist_ok=True)',
      '    else:',
      '      target.parent.mkdir(parents=True, exist_ok=True)',
      '      with zf.open(info, "r") as r, open(target, "wb") as w:',
      '        while True:',
      '          chunk = r.read(65536)',
      '          if not chunk: break',
      '          w.write(chunk)',
    ].join('\n')
    await exec(python.command, [...python.args, '-c', script, archiveFile, destDir], {
      env: documentPythonEnv({ env, platform }),
      timeout: 60_000,
      signal,
      windowsHide: true,
    })
  } else {
    const tar = resolveTarCommand({ platform, env })
    const flags = lower.endsWith('.tar.bz2') || lower.endsWith('.tbz2') ? '-xjf' : '-xzf'
    await exec(tar, [flags, archiveFile, '-C', destDir], {
      env: documentPythonEnv({ env, platform }),
      timeout: 60_000,
      signal,
      windowsHide: true,
    })
  }
  assertNoSymlinksInTree(destDir)
}

function atomicSwapDirectory(stagedDir, targetDir, backupDir, swap = renameSync) {
  if (!lstatSync(targetDir, { throwIfNoEntry: false })) {
    swap(stagedDir, targetDir)
    return
  }
  swap(targetDir, backupDir)
  try {
    swap(stagedDir, targetDir)
  } catch (error) {
    try {
      if (lstatSync(targetDir, { throwIfNoEntry: false })) throw error
      swap(backupDir, targetDir)
    } catch (cause) {
      throw new DocumentServiceError('ROLLBACK_FAILED', `无法恢复旧运行环境，备份位于 ${backupDir}`, { cause: String(cause) })
    }
    throw error
  }
  rmSync(backupDir, { recursive: true, force: true })
}

export async function installDocumentRuntime({
  home,
  env = process.env,
  platform = process.platform,
  manifestPath = DEFAULT_MANIFEST_PATH,
  requirementsPath = DEFAULT_REQUIREMENTS_PATH,
  modulesDir = DEFAULT_MODULES_DIR,
  runnerPath = DEFAULT_RUNNER_PATH,
  archive,
  wheelhouse,
  expectedSha256,
  offlineOnly = false,
  skipPipInstall = false,
  python,
  exec = execFileAsync,
  swap = renameSync,
  signal,
  onProgress,
} = {}) {
  if (signal?.aborted) throw new DocumentServiceError('CANCELLED', '安装已取消')
  if (offlineOnly && !archive && !wheelhouse) {
    throw new DocumentServiceError('OFFLINE_SOURCE_REQUIRED', '离线导入需要提供本地归档文件或 wheelhouse 目录')
  }

  const manifest = loadDocumentRuntimeManifest(manifestPath)
  const paths = documentRuntimePaths({ home, env, platform })
  const systemPython = await resolveSystemPython({
    python,
    minVersion: manifest.python?.minVersion || '3.10',
    exec,
    platform,
    env,
    signal,
  })
  if (!systemPython) {
    throw new DocumentServiceError(
      'PYTHON_MISSING',
      `未找到可用的 Python ${manifest.python?.minVersion || '3.10'}+，请先安装 Python 或通过离线运行包导入`,
    )
  }

  const parentDir = dirname(paths.rootDir)
  mkdirSync(parentDir, { recursive: true })
  const tempRoot = mkdtempSync(join(parentDir, 'doc-runtime-stage-'))
  const stagedRoot = join(tempRoot, 'runtime')
  const backupRoot = join(tempRoot, 'backup')
  mkdirSync(stagedRoot, { recursive: true })

  try {
    let sourceKind = 'online'
    let archiveSha256 = null
    let effectiveWheelhouse = null

    if (archive) {
      onProgress?.({ stage: 'verify-archive', message: '校验离线文档运行包…' })
      const resolvedArchive = resolve(String(archive))
      const stagedArchive = join(tempRoot, basename(resolvedArchive) || 'runtime-archive.tar.gz')
      const staged = await stageLocalArchive(resolvedArchive, stagedArchive, {
        expectedSha256,
        signal,
      })
      archiveSha256 = staged.sha256
      sourceKind = 'offline-archive'

      const extractedDir = join(tempRoot, 'extracted')
      onProgress?.({ stage: 'extract', message: '解压离线文档运行包…' })
      await extractArchiveSafe(staged.file, extractedDir, { python: systemPython, exec, platform, env, signal })

      // Locate manifest / wheelhouse inside extracted archive (either root or single top folder).
      let payloadRoot = extractedDir
      const entries = readdirSync(extractedDir, { withFileTypes: true })
      if (entries.length === 1 && entries[0].isDirectory()) {
        payloadRoot = join(extractedDir, entries[0].name)
      }
      const archiveManifest = readJsonIfExists(join(payloadRoot, 'manifest.json'))
      if (archiveManifest && archiveManifest.runtimeId && archiveManifest.runtimeId !== manifest.runtimeId) {
        throw new DocumentServiceError('INVALID_ARCHIVE', '离线包的 runtimeId 与当前应用不匹配')
      }

      const candidateWheelDir = join(payloadRoot, 'wheelhouse')
      if (lstatSync(candidateWheelDir, { throwIfNoEntry: false })?.isDirectory()) {
        effectiveWheelhouse = candidateWheelDir
      } else if (readdirSync(payloadRoot).some((name) => name.endsWith('.whl'))) {
        effectiveWheelhouse = payloadRoot
      } else if (!skipPipInstall) {
        throw new DocumentServiceError('INVALID_ARCHIVE', '离线文档运行包中缺少 wheelhouse 或 .whl 依赖文件')
      }
    } else if (wheelhouse) {
      const resolvedWheelDir = resolve(String(wheelhouse))
      if (hasParentTraversal(wheelhouse)) {
        throw new DocumentServiceError('OUT_OF_BOUNDS', 'wheelhouse 路径包含非法上级目录引用')
      }
      checkNoSymlinkAncestors(resolvedWheelDir, { platform })
      assertNoSymlinksInTree(resolvedWheelDir)
      effectiveWheelhouse = resolvedWheelDir
      sourceKind = 'offline-wheelhouse'

    }

    if (signal?.aborted) throw new DocumentServiceError('CANCELLED', '安装已取消')

    const stagedVenv = join(stagedRoot, 'venv')
    const stagedPython = platform === 'win32' ? join(stagedVenv, 'Scripts', 'python.exe') : join(stagedVenv, 'bin', 'python')

    onProgress?.({ stage: 'venv', message: '创建独立 Python 运行环境…' })
    const venvArgs = [...systemPython.args, '-m', 'venv', ...(skipPipInstall ? ['--without-pip'] : []), stagedVenv]
    await exec(systemPython.command, venvArgs, {
      env: documentPythonEnv({ env, platform }),
      timeout: 120_000,
      signal,
      windowsHide: true,
    })

    if (!skipPipInstall) {
      onProgress?.({ stage: 'install', message: '安装固定版本文档依赖…' })
      const pipArgs = ['-m', 'pip', 'install', '--disable-pip-version-check']
      if (effectiveWheelhouse) {
        pipArgs.push('--no-index', '--only-binary=:all:', '--find-links', effectiveWheelhouse)
      }
      pipArgs.push('-r', requirementsPath)
      await exec(stagedPython, pipArgs, {
        env: documentPythonEnv({ env, venvDir: stagedVenv, platform }),
        timeout: 300_000,
        signal,
        windowsHide: true,
      })
    }

    if (signal?.aborted) throw new DocumentServiceError('CANCELLED', '安装已取消')

    const now = new Date().toISOString()
    writeJsonAtomic(join(stagedRoot, 'installed.json'), {
      schemaVersion: manifest.schemaVersion,
      runtimeId: manifest.runtimeId,
      runtimeVersion: manifest.runtimeVersion,
      source: sourceKind,
      archiveSha256,
      pythonVersion: systemPython.version,
      installedAt: now,
      allowPartialPackages: Boolean(skipPipInstall),
      packages: manifest.packages,
    })
    writeJsonAtomic(join(stagedRoot, 'state.json'), {
      enabled: true,
      updatedAt: now,
    })

    onProgress?.({ stage: 'commit', message: '启用文档运行环境…' })
    atomicSwapDirectory(stagedRoot, paths.rootDir, backupRoot, swap)

    const status = await inspectDocumentRuntime({
      home: paths.rootDir,
      env,
      platform,
      manifestPath,
      modulesDir,
      runnerPath,
      exec,
      signal,
    })
    return { installed: true, dir: paths.rootDir, source: sourceKind, archiveSha256, status }
  } finally {
    if (!lstatSync(backupRoot, { throwIfNoEntry: false })) {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  }
}

export async function importDocumentRuntime(options = {}) {
  return installDocumentRuntime({ ...options, offlineOnly: true })
}

export async function setDocumentRuntimeEnabled(enabled, options = {}) {
  const paths = documentRuntimePaths(options)
  if (!lstatSync(paths.rootDir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new DocumentServiceError('RUNTIME_NOT_INSTALLED', '文档运行环境尚未安装')
  }
  const prev = readJsonIfExists(paths.stateFile) || {}
  writeJsonAtomic(paths.stateFile, {
    ...prev,
    enabled: Boolean(enabled),
    updatedAt: new Date().toISOString(),
  })
  return inspectDocumentRuntime(options)
}

export function uninstallDocumentRuntime({ home, env = process.env, platform = process.platform } = {}) {
  const paths = documentRuntimePaths({ home, env, platform })
  const info = lstatSync(paths.rootDir, { throwIfNoEntry: false })
  if (!info) return { uninstalled: true, existed: false, dir: paths.rootDir }
  if (info.isSymbolicLink()) {
    throw new DocumentServiceError('OUT_OF_BOUNDS', '拒绝卸载符号链接运行目录')
  }
  rmSync(paths.rootDir, { recursive: true, force: true })
  return { uninstalled: true, existed: true, dir: paths.rootDir }
}

export function suggestCopyPath(sourcePath, { suffix = 'copy', ext, exists = existsSync } = {}) {
  const resolved = resolve(String(sourcePath))
  const dir = dirname(resolved)
  const currentExt = extname(resolved)
  const targetExt = typeof ext === 'string' && ext.startsWith('.') ? ext : currentExt
  const stem = basename(resolved, currentExt) || 'document'
  const cleanSuffix = sanitizeFileSegment(suffix, 'copy')
  for (let index = 1; index <= 999; index++) {
    const tag = index === 1 ? cleanSuffix : `${cleanSuffix}-${index}`
    const candidate = join(dir, `${stem}-${tag}${targetExt}`)
    if (!exists(candidate)) return candidate
  }
  return join(dir, `${stem}-${cleanSuffix}-${randomUUID().slice(0, 8)}${targetExt}`)
}

async function fingerprintFile(filePath, signal) {
  const st = await lstat(filePath)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new DocumentServiceError('INVALID_INPUT', `文件不是普通文件或已变为符号链接: ${basename(filePath)}`)
  }
  const sha256 = await sha256File(filePath, signal)
  return {
    size: st.size,
    mtimeMs: st.mtimeMs,
    sha256,
  }
}

function fingerprintsMatch(a, b) {
  return Boolean(a && b && a.size === b.size && a.mtimeMs === b.mtimeMs && a.sha256 === b.sha256)
}

function killProcessTree(child) {
  if (!child || child.killed) return
  try {
    child.kill('SIGTERM')
  } catch {}
  const timer = setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    } catch {}
  }, 500)
  timer.unref?.()
}

export function createDocumentToolsService({
  home,
  env = process.env,
  platform = process.platform,
  manifestPath = DEFAULT_MANIFEST_PATH,
  requirementsPath = DEFAULT_REQUIREMENTS_PATH,
  modulesDir = DEFAULT_MODULES_DIR,
  runnerPath = DEFAULT_RUNNER_PATH,
  pythonPath,
  timeoutMs = DEFAULT_DOCUMENT_TIMEOUT_MS,
  maxInputBytes = DEFAULT_MAX_INPUT_BYTES,
  allowedRoots = null,
  pickFiles = null,
  pickArchive = null,
  pickSavePath = null,
  openPath = null,
  showItemInFolder = null,
  allowed = null,
  spawnImpl = spawn,
  exec = execFileAsync,
} = {}) {
  const manifest = loadDocumentRuntimeManifest(manifestPath)
  const paths = documentRuntimePaths({ home, env, platform })
  const handles = new Map()
  const savedPaths = new Set()
  let nextHandleSeq = 0
  let revision = 0
  let activeRun = null
  let pendingPreview = null
  let disposed = false

  function assertNotDisposed() {
    if (disposed) throw new DocumentServiceError('SESSION_CLOSED', '文档工具会话已关闭')
    if (allowed && !allowed()) {
      throw new DocumentServiceError('ACCESS_PAUSED', '当前会话已暂停或未获授权')
    }
  }

  function canonicalRoot(dir) {
    const resolved = resolve(dir)
    try {
      return realpathSync(resolved)
    } catch {
      return resolved
    }
  }

  function assertAllowedRoot(resolvedPath) {
    if (!Array.isArray(allowedRoots) || !allowedRoots.length) return
    const target = canonicalRoot(resolvedPath)
    const ok = allowedRoots.some((root) => isWithinDir(target, canonicalRoot(root)))
    if (!ok) {
      throw new DocumentServiceError('OUT_OF_BOUNDS', `路径超出允许访问目录: ${basename(resolvedPath)}`)
    }
  }

  function cleanupPendingPreview() {
    if (!pendingPreview) return
    const dir = pendingPreview.tempDir
    pendingPreview = null
    if (dir) rmSync(dir, { recursive: true, force: true })
  }

  function publicHandle(entry) {
    return {
      handle: entry.handle,
      name: entry.name,
      ext: entry.ext,
      size: entry.fingerprint.size,
      kind: entry.kind,
      addedAt: entry.addedAt,
    }
  }

  function inferKind(ext) {
    if (['.xlsx', '.xlsm', '.csv'].includes(ext)) return 'sheet'
    if (['.docx', '.docm'].includes(ext)) return 'word'
    if (['.pptx', '.pptm'].includes(ext)) return 'slides'
    if (ext === '.pdf') return 'pdf'
    if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) return 'image'
    return 'file'
  }

  async function registerFiles(filePaths, signal) {
    assertNotDisposed()
    const list = Array.isArray(filePaths) ? filePaths : [filePaths]
    const registered = []
    for (const raw of list) {
      if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) {
        throw new DocumentServiceError('INVALID_INPUT', '无效的文件路径')
      }
      if (hasParentTraversal(raw)) {
        throw new DocumentServiceError('OUT_OF_BOUNDS', `路径包含越界上级引用: ${raw}`)
      }
      const resolved = resolve(raw)
      assertAllowedRoot(resolved)
      checkNoSymlinkAncestors(resolved, { platform })
      const st = await lstat(resolved).catch(() => null)
      if (!st) throw new DocumentServiceError('INVALID_INPUT', `文件不存在: ${basename(resolved)}`)
      if (st.isSymbolicLink()) {
        throw new DocumentServiceError('OUT_OF_BOUNDS', `拒绝访问符号链接文件: ${basename(resolved)}`)
      }
      if (!st.isFile()) {
        throw new DocumentServiceError('INVALID_INPUT', `所选路径不是普通文件: ${basename(resolved)}`)
      }
      if (st.size <= 0) {
        throw new DocumentServiceError('INVALID_INPUT', `所选文件为空: ${basename(resolved)}`)
      }
      if (st.size > maxInputBytes) {
        throw new DocumentServiceError('FILE_TOO_LARGE', `所选文件超过大小限制 (${Math.round(maxInputBytes / 1048576)} MiB)`)
      }
      const real = realpathSync(resolved)
      assertAllowedRoot(real)

      const existing = [...handles.values()].find((item) => item.realPath === real)
      const fingerprint = await fingerprintFile(real, signal)
      if (existing) {
        existing.fingerprint = fingerprint
        registered.push(publicHandle(existing))
        continue
      }

      const handle = `doc_${++nextHandleSeq}`
      const ext = extname(real).toLowerCase()
      const entry = {
        handle,
        path: resolved,
        realPath: real,
        name: basename(real),
        ext,
        kind: inferKind(ext),
        fingerprint,
        addedAt: new Date().toISOString(),
      }
      handles.set(handle, entry)
      registered.push(publicHandle(entry))
    }
    return { added: registered, files: listFiles() }
  }

  function listFiles() {
    return [...handles.values()].map(publicHandle)
  }

  function removeFile(handle) {
    assertNotDisposed()
    const removed = handles.delete(String(handle || ''))
    if (removed && pendingPreview?.handles?.includes(handle)) {
      cleanupPendingPreview()
    }
    return { removed, files: listFiles() }
  }

  function clearFiles() {
    handles.clear()
    cleanupPendingPreview()
    return { files: [] }
  }

  async function verifyEntriesUnchanged(entries, snapshotMap, signal) {
    for (const entry of entries) {
      checkNoSymlinkAncestors(entry.path, { platform })
      const current = await fingerprintFile(entry.path, signal).catch((error) => {
        if (error instanceof DocumentServiceError && error.code === 'CANCELLED') throw error
        throw new DocumentServiceError('SOURCE_CHANGED', `源文件不可访问或已被移除: ${entry.name}`, {
          handle: entry.handle,
          name: entry.name,
        })
      })
      const expected = snapshotMap.get(entry.handle)
      if (!fingerprintsMatch(expected, current)) {
        throw new DocumentServiceError('SOURCE_CHANGED', `源文件在操作期间发生变化，已拒绝提交: ${entry.name}`, {
          handle: entry.handle,
          name: entry.name,
        })
      }
    }
  }

  async function resolveActivePython(signal) {
    const status = await inspectDocumentRuntime({
      home: paths.rootDir,
      env,
      platform,
      manifestPath,
      modulesDir,
      runnerPath,
      pythonPath,
      probe: false,
      exec,
      signal,
    })
    if (!status.installed) {
      throw new DocumentServiceError(
        'RUNTIME_NOT_INSTALLED',
        '尚未安装可选的本地文档运行环境；普通桌面控制不受影响，请先安装或离线导入文档运行环境',
      )
    }
    if (!status.enabled) {
      throw new DocumentServiceError('RUNTIME_DISABLED', '本地文档运行环境已停用，请先重新启用')
    }
    return status.pythonPath
  }

  async function spawnRunner(pythonExec, requestPayload, { timeoutMs: runTimeoutMs, signal, venvDir }) {
    return new Promise((resolvePromise, rejectPromise) => {
      if (signal?.aborted) {
        rejectPromise(new DocumentServiceError('CANCELLED', '文档任务已取消'))
        return
      }
      const child = spawnImpl(
        pythonExec,
        [runnerPath, '--modules-dir', modulesDir, '--manifest', manifestPath],
        {
          env: documentPythonEnv({ env, tempDir: requestPayload.tempDir, venvDir, platform }),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        },
      )

      let settled = false
      let timedOut = false
      let cancelled = false
      let stdoutBytes = 0
      const stdoutChunks = []
      const stderrChunks = []

      const finish = (err, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (err) rejectPromise(err)
        else resolvePromise(value)
      }

      const onAbort = () => {
        cancelled = true
        killProcessTree(child)
        finish(new DocumentServiceError('CANCELLED', '文档任务已取消'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      const effectiveTimeout = Number.isFinite(runTimeoutMs) && runTimeoutMs > 0 ? runTimeoutMs : timeoutMs
      const timer = setTimeout(() => {
        timedOut = true
        killProcessTree(child)
        finish(
          new DocumentServiceError('TIMEOUT', `文档任务超时（>${effectiveTimeout}ms），已中止且未修改原件`, {
            timeoutMs: effectiveTimeout,
          }),
        )
      }, effectiveTimeout)
      timer.unref?.()

      child.stdout?.on('data', (chunk) => {
        stdoutBytes += chunk.length
        if (stdoutBytes > MAX_RUNNER_STDOUT_BYTES) {
          killProcessTree(child)
          finish(new DocumentServiceError('OUTPUT_TOO_LARGE', '文档工具返回负载超过限制'))
          return
        }
        stdoutChunks.push(chunk)
      })
      child.stderr?.on('data', (chunk) => {
        if (stderrChunks.length < 64) stderrChunks.push(chunk)
      })
      child.on('error', (error) => {
        finish(new DocumentServiceError('RUNNER_SPAWN_FAILED', `无法启动文档工具进程: ${error.message}`))
      })
      child.on('close', (code) => {
        if (settled || cancelled || timedOut) return
        const stdoutText = Buffer.concat(stdoutChunks).toString('utf8').trim()
        const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim()
        let parsed = null
        try {
          parsed = stdoutText ? JSON.parse(stdoutText) : null
        } catch {
          parsed = null
        }
        if (parsed && parsed.ok === true && code === 0) {
          finish(null, parsed)
          return
        }
        if (parsed && parsed.error) {
          finish(new DocumentServiceError(parsed.error.code || 'TOOL_ERROR', parsed.error.message || '文档工具执行失败', parsed.error.details))
          return
        }
        finish(
          new DocumentServiceError(
            'RUNNER_FAILED',
            stderrText ? `文档工具异常退出 (${code}): ${stderrText.slice(0, 300)}` : `文档工具异常退出 (${code})`,
          ),
        )
      })

      try {
        child.stdin?.end(JSON.stringify(requestPayload))
      } catch (error) {
        killProcessTree(child)
        finish(new DocumentServiceError('RUNNER_WRITE_FAILED', `写入命令失败: ${error.message}`))
      }
    })
  }

  function makeTempRunDir() {
    mkdirSync(paths.tempBaseDir, { recursive: true })
    return mkdtempSync(join(paths.tempBaseDir, 'run-'))
  }

  async function runCommand({
    module: moduleName,
    operation,
    handles: inputHandles = [],
    extraHandles = [],
    options = {},
    outputExt,
    splitSpecs,
    timeoutMs: runTimeoutMs,
    signal: callerSignal,
    allowModelShare = false,
  } = {}) {
    assertNotDisposed()
    if (activeRun) {
      throw new DocumentServiceError('BUSY', '已有文档任务正在执行，请等待完成或先取消')
    }
    if (typeof moduleName !== 'string' || !ALLOWED_DOCUMENT_MODULES.includes(moduleName)) {
      throw new DocumentServiceError('INVALID_MODULE', `不支持的文档模块: ${String(moduleName || '')}`)
    }
    if (typeof operation !== 'string' || !OPERATION_PATTERN.test(operation)) {
      throw new DocumentServiceError('INVALID_OPERATION', `无效的操作名称: ${String(operation || '')}`)
    }
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new DocumentServiceError('INVALID_OPTIONS', 'options 必须是普通对象')
    }

    const combinedHandleIds = [...(Array.isArray(inputHandles) ? inputHandles : []), ...(Array.isArray(extraHandles) ? extraHandles : [])]
    const uniqueHandleIds = [...new Set(combinedHandleIds)]
    const selectedEntries = uniqueHandleIds.map((id) => {
      if (typeof id !== 'string' || !handles.has(id)) {
        throw new DocumentServiceError('UNKNOWN_HANDLE', `未授权或未知的文件句柄: ${String(id)}`)
      }
      return handles.get(id)
    })

    const moduleSpec = manifest.modules[moduleName] || {}
    const readOnly = Boolean(moduleSpec.readOnlyOperations?.includes(operation))
    if (!selectedEntries.length && !['create', 'report', 'export'].includes(operation)) {
      throw new DocumentServiceError('NO_FILES_SELECTED', '请先选择至少一个用户文件')
    }

    const controller = new AbortController()
    const combinedSignal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal
    const runId = 'docrun_' + randomUUID().slice(0, 12)
    let tempDir
    activeRun = { runId, controller }
    try {
      const pythonExec = await resolveActivePython(combinedSignal)

      // Snapshot & verify source fingerprints before staging.
      const snapshotMap = new Map()
      for (const entry of selectedEntries) {
        const current = await fingerprintFile(entry.path, combinedSignal)
        if (!fingerprintsMatch(entry.fingerprint, current)) {
          throw new DocumentServiceError('SOURCE_CHANGED', `源文件自选择后已被修改，请重新选择: ${entry.name}`, {
            handle: entry.handle,
            name: entry.name,
          })
        }
        snapshotMap.set(entry.handle, current)
      }

      combinedSignal.throwIfAborted()
      cleanupPendingPreview()
      tempDir = activeRun.tempDir = makeTempRunDir()
      const inDir = join(tempDir, 'in')
      const outDir = join(tempDir, 'out')
      mkdirSync(inDir, { recursive: true, mode: 0o700 })
      mkdirSync(outDir, { recursive: true, mode: 0o700 })

      // Stage read-only copies of user files so Python modules can never touch originals.
      const stagedInputs = []
      for (let i = 0; i < selectedEntries.length; i++) {
        const entry = selectedEntries[i]
        const stagedPath = join(inDir, `${i}_${sanitizeFileSegment(entry.name, `input_${i}`)}`)
        copyFileSync(entry.realPath, stagedPath)
        if (platform !== 'win32') {
          try {
            chmodSync(stagedPath, 0o444)
          } catch {}
        }
        stagedInputs.push(stagedPath)
      }

      const defaultExt =
        (typeof outputExt === 'string' && /^\.[a-zA-Z0-9]{1,10}$/.test(outputExt) ? outputExt.toLowerCase() : null) ||
        (selectedEntries[0]?.ext && ['.xlsx', '.csv', '.docx', '.pptx', '.pdf'].includes(selectedEntries[0].ext)
          ? selectedEntries[0].ext
          : null) ||
        moduleSpec.defaultOutputExt ||
        '.out'

      const isSplit =
        !readOnly &&
        ((Array.isArray(splitSpecs) && splitSpecs.length > 0) ||
          (moduleSpec.multiOutputOperations?.includes(operation) && Array.isArray(options.splits) && options.splits.length > 0))
      const rawSplitList = isSplit ? (Array.isArray(splitSpecs) && splitSpecs.length ? splitSpecs : options.splits) : null

      let requestOutput = null
      let requestOutputs = null
      if (!readOnly) {
        if (rawSplitList) {
          requestOutputs = rawSplitList.map((spec, idx) => {
            const partExt =
              typeof spec?.outputExt === 'string' && /^\.[a-zA-Z0-9]{1,10}$/.test(spec.outputExt)
                ? spec.outputExt.toLowerCase()
                : defaultExt
            const label = sanitizeFileSegment(spec?.name || `part-${String(idx + 1).padStart(2, '0')}`, `part-${idx + 1}`)
            const fileName = label.endsWith(partExt) ? label : `${label}${partExt}`
            return {
              output: join(outDir, `${String(idx + 1).padStart(2, '0')}_${fileName}`),
              options: spec && typeof spec === 'object' ? spec : {},
            }
          })
        } else {
          const baseStem = selectedEntries[0] ? basename(selectedEntries[0].name, selectedEntries[0].ext) : moduleName
          requestOutput = join(outDir, `${sanitizeFileSegment(baseStem, moduleName)}-preview${defaultExt}`)
        }
      }

      const runnerResponse = await spawnRunner(
        pythonExec,
        {
          module: moduleName,
          operation,
          inputs: stagedInputs,
          output: requestOutput,
          outputs: requestOutputs,
          options,
          tempDir,
          readOnly,
          inputsUnderTemp: true,
          reopenInspect: true,
        },
        {
          timeoutMs: runTimeoutMs,
          signal: combinedSignal,
          venvDir: pythonPath ? undefined : paths.venvDir,
        },
      )

      combinedSignal.throwIfAborted()
      const currentRevision = ++revision
      const primarySource = selectedEntries[0]?.path || null
      const outputsMeta = (runnerResponse.outputs || []).map((item, idx) => ({
        index: idx,
        name: item.name,
        size: item.size,
        sha256: item.sha256,
        verified: Boolean(item.verified),
        formatCheck: item.formatCheck || 'verified',
        reopened: item.reopened || null,
        suggestedPath: primarySource
          ? suggestCopyPath(primarySource, {
              suffix: runnerResponse.outputs.length > 1 ? `part-${idx + 1}` : operation,
              ext: extname(item.name) || defaultExt,
            })
          : null,
      }))

      if (readOnly) {
        rmSync(tempDir, { recursive: true, force: true })
        return {
          runId,
          revision: currentRevision,
          module: moduleName,
          operation,
          readOnly: true,
          canSave: false,
          shareWithModel: Boolean(allowModelShare),
          handles: uniqueHandleIds,
          result: runnerResponse.result,
          outputs: [],
        }
      }

      pendingPreview = {
        runId,
        revision: currentRevision,
        module: moduleName,
        operation,
        tempDir,
        handles: uniqueHandleIds,
        entries: selectedEntries,
        sourceFingerprints: snapshotMap,
        outputs: runnerResponse.outputs || [],
        outputsMeta,
        result: runnerResponse.result,
        shareWithModel: Boolean(allowModelShare),
        createdAt: new Date().toISOString(),
      }

      return {
        runId,
        revision: currentRevision,
        module: moduleName,
        operation,
        readOnly: false,
        canSave: outputsMeta.length > 0,
        shareWithModel: Boolean(allowModelShare),
        handles: uniqueHandleIds,
        result: runnerResponse.result,
        outputs: outputsMeta,
      }
    } catch (error) {
      if (tempDir) rmSync(tempDir, { recursive: true, force: true })
      if (combinedSignal.aborted) throw new DocumentServiceError('CANCELLED', '操作已取消')
      throw error
    } finally {
      if (activeRun?.runId === runId) activeRun = null
    }
  }

  function cancelActive() {
    const hadActive = Boolean(activeRun)
    if (activeRun) {
      activeRun.controller.abort()
      const dir = activeRun.tempDir
      activeRun = null
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
    cleanupPendingPreview()
    return { cancelled: hadActive }
  }

  function getPreview() {
    if (!pendingPreview) return null
    return {
      runId: pendingPreview.runId,
      revision: pendingPreview.revision,
      module: pendingPreview.module,
      operation: pendingPreview.operation,
      readOnly: false,
      canSave: pendingPreview.outputsMeta.length > 0,
      shareWithModel: pendingPreview.shareWithModel,
      handles: [...pendingPreview.handles],
      result: pendingPreview.result,
      outputs: pendingPreview.outputsMeta,
      createdAt: pendingPreview.createdAt,
    }
  }

  function discardPreview(runId) {
    if (!pendingPreview) return { discarded: false }
    if (runId && pendingPreview.runId !== runId) {
      throw new DocumentServiceError('STALE_PREVIEW', '预览已过期，无法操作')
    }
    cleanupPendingPreview()
    return { discarded: true }
  }

  function validateDestinationPath(rawDest, sourceRealPaths) {
    if (typeof rawDest !== 'string' || !rawDest.trim() || rawDest.includes('\0')) {
      throw new DocumentServiceError('INVALID_DESTINATION', '请提供有效的另存路径')
    }
    if (hasParentTraversal(rawDest)) {
      throw new DocumentServiceError('OUT_OF_BOUNDS', '保存路径包含非法上级目录引用')
    }
    const resolved = resolve(rawDest)
    checkNoSymlinkAncestors(resolved, { platform })
    const parent = dirname(resolved)
    const parentStat = lstatSync(parent, { throwIfNoEntry: false })
    if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      throw new DocumentServiceError('OUT_OF_BOUNDS', '目标保存目录不存在或为符号链接')
    }
    const realParent = realpathSync(parent)
    const canonicalDest = join(realParent, basename(resolved))
    assertAllowedRoot(canonicalDest)

    if (sourceRealPaths.has(canonicalDest)) {
      throw new DocumentServiceError('CANNOT_OVERWRITE_SOURCE', '禁止覆盖原文件，请另存为新副本')
    }
    const existing = lstatSync(canonicalDest, { throwIfNoEntry: false })
    if (existing) {
      if (existing.isSymbolicLink()) {
        throw new DocumentServiceError('OUT_OF_BOUNDS', '目标保存路径为符号链接，已拒绝')
      }
      throw new DocumentServiceError('OUTPUT_EXISTS', `目标文件已存在，已拒绝覆盖: ${basename(canonicalDest)}`, {
        path: canonicalDest,
      })
    }
    return canonicalDest
  }

  async function commitPreview({ runId, revision: expectedRev, destination, destinations, signal } = {}) {
    assertNotDisposed()
    if (!pendingPreview) {
      throw new DocumentServiceError('NO_PENDING_PREVIEW', '没有待保存的暂存结果')
    }
    if (pendingPreview.runId !== runId || pendingPreview.revision !== expectedRev) {
      throw new DocumentServiceError('STALE_PREVIEW', '预览版本已过期，请重新执行后再确认保存')
    }

    const preview = pendingPreview
    await verifyEntriesUnchanged(preview.entries, preview.sourceFingerprints, signal)

    const sourceRealPaths = new Set(preview.entries.map((entry) => entry.realPath))
    const stagedOutputs = preview.outputs
    let rawTargets = []
    if (Array.isArray(destinations) && destinations.length) {
      rawTargets = destinations
    } else if (stagedOutputs.length === 1 && destination) {
      rawTargets = [destination]
    } else if (stagedOutputs.length > 1 && destination) {
      // Save multi-output split parts into a chosen directory without clobbering.
      const dirInfo = lstatSync(resolve(destination), { throwIfNoEntry: false })
      if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
        throw new DocumentServiceError('INVALID_DESTINATION', '多文件拆分保存请选择已存在的目标目录或分别提供保存路径')
      }
      rawTargets = stagedOutputs.map((item) => join(resolve(destination), sanitizeFileSegment(item.name)))
    } else {
      throw new DocumentServiceError('INVALID_DESTINATION', '请指定副本保存路径')
    }

    if (rawTargets.length !== stagedOutputs.length) {
      throw new DocumentServiceError('INVALID_DESTINATION', `需要 ${stagedOutputs.length} 个保存路径，实际收到 ${rawTargets.length} 个`)
    }

    const verifiedTargets = rawTargets.map((dest) => validateDestinationPath(dest, sourceRealPaths))
    if (new Set(verifiedTargets).size !== verifiedTargets.length) {
      throw new DocumentServiceError('OUTPUT_EXISTS', '多个拆分输出的目标路径重名，已拒绝保存')
    }

    // Verify staged files are still intact inside tempDir before copying out.
    const realTempDir = canonicalRoot(preview.tempDir)
    for (const staged of stagedOutputs) {
      const stagedPath = resolve(staged.path)
      if (!isWithinDir(canonicalRoot(stagedPath), realTempDir)) {
        throw new DocumentServiceError('OUT_OF_BOUNDS', '暂存输出路径异常')
      }
      const st = lstatSync(stagedPath, { throwIfNoEntry: false })
      if (!st || st.isSymbolicLink() || !st.isFile() || (await sha256File(stagedPath, signal)) !== staged.sha256) {
        throw new DocumentServiceError('STAGED_FILE_CHANGED', '暂存副本完整性校验失败，请重新执行')
      }
    }

    if (pendingPreview !== preview) throw new DocumentServiceError('STALE_PREVIEW', '预览已失效')
    const written = []
    try {
      for (let i = 0; i < stagedOutputs.length; i++) {
        const dest = verifiedTargets[i]
        try {
          await copyFile(stagedOutputs[i].path, dest, constants.COPYFILE_EXCL)
        } catch (error) {
          if (error?.code === 'EEXIST') {
            throw new DocumentServiceError('OUTPUT_EXISTS', `目标文件已存在，已拒绝覆盖: ${basename(dest)}`, {
              path: dest,
            })
          }
          throw error
        }
        written.push(dest)
        if (pendingPreview !== preview) throw new DocumentServiceError('STALE_PREVIEW', '预览已失效')
      }
    } catch (error) {
      for (const created of written) {
        rmSync(created, { force: true })
      }
      throw error
    }

    cleanupPendingPreview()
    for (const file of written) savedPaths.add(file)
    return {
      saved: true,
      runId: preview.runId,
      revision: preview.revision,
      paths: written,
      primaryPath: written[0],
    }
  }

  async function openResult({ path: targetPath, reveal = false } = {}) {
    assertNotDisposed()
    const raw = targetPath ? resolve(String(targetPath)) : [...savedPaths].at(-1)
    if (!raw) {
      throw new DocumentServiceError('OUT_OF_BOUNDS', '仅允许打开本次会话已另存的结果副本')
    }
    const st = lstatSync(raw, { throwIfNoEntry: false })
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      throw new DocumentServiceError('INVALID_INPUT', '已保存的结果文件不存在或不可打开')
    }
    const resolved = realpathSync(raw)
    if (!savedPaths.has(resolved)) {
      throw new DocumentServiceError('OUT_OF_BOUNDS', '仅允许打开本次会话已另存的结果副本')
    }
    if (reveal && showItemInFolder) {
      await showItemInFolder(resolved)
      return { opened: true, reveal: true, path: resolved }
    }
    if (!openPath) {
      throw new DocumentServiceError('OPEN_UNAVAILABLE', '当前环境未挂载打开文件回调')
    }
    const err = await openPath(resolved)
    if (typeof err === 'string' && err.trim()) {
      throw new DocumentServiceError('OPEN_FAILED', err.trim())
    }
    return { opened: true, reveal: false, path: resolved }
  }

  async function handleRequest(data = {}) {
    const action = data?.action
    if (action === 'close') {
      cancelActive()
      return { closed: true }
    }
    assertNotDisposed()
    if (action === 'status') {
      const runtime = await inspectDocumentRuntime({
        home: paths.rootDir,
        env,
        platform,
        manifestPath,
        modulesDir,
        runnerPath,
        pythonPath,
        probe: data.probe !== false,
        exec,
      })
      return {
        runtime,
        files: listFiles(),
        preview: getPreview(),
        savedPaths: [...savedPaths],
        busy: Boolean(activeRun),
      }
    }
    if (action === 'install') {
      return installDocumentRuntime({
        home: paths.rootDir,
        env,
        platform,
        manifestPath,
        requirementsPath,
        modulesDir,
        runnerPath,
        expectedSha256: data.expectedSha256,
        offlineOnly: Boolean(data.offlineOnly),
        exec,
      })
    }
    if (action === 'importOffline') {
      if (!pickArchive) throw new DocumentServiceError('PICKER_UNAVAILABLE', '未配置离线运行包选择器')
      const archivePath = await pickArchive()
      if (!archivePath) return { cancelled: true }
      return importDocumentRuntime({
        home: paths.rootDir,
        env,
        platform,
        manifestPath,
        requirementsPath,
        modulesDir,
        runnerPath,
        archive: archivePath,
        expectedSha256: data.expectedSha256,
        exec,
      })
    }
    if (action === 'enable' || action === 'disable') {
      const runtime = await setDocumentRuntimeEnabled(action === 'enable', {
        home: paths.rootDir,
        env,
        platform,
        manifestPath,
        modulesDir,
        runnerPath,
        pythonPath,
        exec,
      })
      return { runtime }
    }
    if (action === 'uninstall') {
      cancelActive()
      const removed = uninstallDocumentRuntime({ home: paths.rootDir, env, platform })
      const runtime = await inspectDocumentRuntime({
        home: paths.rootDir,
        env,
        platform,
        manifestPath,
        modulesDir,
        runnerPath,
        pythonPath,
        probe: false,
        exec,
      })
      return { ...removed, runtime }
    }
    if (action === 'pickFiles') {
      if (!pickFiles) throw new DocumentServiceError('PICKER_UNAVAILABLE', '未配置文件选择器')
      const chosen = await pickFiles({ kind: data.kind || 'all' })
      if (!chosen || !chosen.length) return { cancelled: true, files: listFiles() }
      return registerFiles(chosen)
    }
    if (action === 'removeFile') {
      return removeFile(data.handle)
    }
    if (action === 'clearFiles') {
      return clearFiles()
    }
    if (action === 'run') {
      return runCommand({
        module: data.module,
        operation: data.operation,
        handles: data.handles,
        extraHandles: data.extraHandles,
        options: data.options || {},
        outputExt: data.outputExt,
        splitSpecs: data.splitSpecs,
        timeoutMs: data.timeoutMs,
        allowModelShare: Boolean(data.allowModelShare),
      })
    }
    if (action === 'cancel') {
      return cancelActive()
    }
    if (action === 'discard') {
      return discardPreview(data.runId)
    }
    if (action === 'saveCopy') {
      if (!pickSavePath) throw new DocumentServiceError('PICKER_UNAVAILABLE', '未配置另存为选择器')
      const preview = getPreview()
      if (!preview || preview.runId !== data.runId || preview.revision !== data.revision)
        throw new DocumentServiceError('STALE_PREVIEW', '预览已失效')
      const chosen = await pickSavePath({
        defaultPath: preview.outputs[0]?.suggestedPath || undefined,
        multi: preview.outputs.length > 1,
        outputs: preview.outputs,
      })
      if (!chosen) return { cancelled: true }
      return commitPreview({
        runId: preview.runId,
        revision: preview.revision,
        ...(Array.isArray(chosen) ? { destinations: chosen } : { destination: chosen }),
      })
    }
    if (action === 'openResult') {
      return openResult({ path: data.path, reveal: Boolean(data.reveal) })
    }
    throw new DocumentServiceError('INVALID_ACTION', `未知的文档工具动作: ${String(action || '')}`)
  }

  function dispose() {
    disposed = true
    cancelActive()
    handles.clear()
    savedPaths.clear()
  }

  return {
    registerFiles,
    listFiles,
    removeFile,
    clearFiles,
    runCommand,
    cancelActive,
    getPreview,
    discardPreview,
    commitPreview,
    openResult,
    handleRequest,
    dispose,
  }
}

// Optional MCP tool schemas and handler (strictly handle-based, never accepts raw paths or arbitrary code,
// and never commits writes without desktop user confirmation).
export const DOCUMENT_MCP_TOOLS = Object.freeze([
  {
    name: 'skydive_document_status',
    description:
      'Inspect the optional local document runtime status and list user-selected opaque file handles. File contents remain local by default.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'skydive_document_run',
    description:
      'Dispatch a structured, allowlisted document operation (sheet, word, slides, pdf) on user-selected file handles only. Never accepts raw file paths or arbitrary code. Write operations produce a verified temporary preview requiring explicit user Save-As confirmation in the desktop UI.',
    inputSchema: {
      type: 'object',
      required: ['module', 'operation', 'handles'],
      properties: {
        module: { type: 'string', enum: ['sheet', 'word', 'slides', 'pdf'] },
        operation: { type: 'string' },
        handles: { type: 'array', items: { type: 'string' }, maxItems: 32 },
        extra_handles: { type: 'array', items: { type: 'string' }, maxItems: 32 },
        options: { type: 'object' },
      },
    },
  },
])

export function createDocumentMcpHandler(service) {
  return async function handleDocumentMcpTool(name, args = {}, signal) {
    if (name === 'skydive_document_status') {
      const status = await service.handleRequest({ action: 'status', probe: true })
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                installed: status.runtime.installed,
                enabled: status.runtime.enabled,
                status: status.runtime.status,
                modules: Object.fromEntries(
                  Object.entries(status.runtime.modules).map(([k, v]) => [k, { available: v.available, ready: v.ready }]),
                ),
                files: status.files,
                hasPendingPreview: Boolean(status.preview),
              },
              null,
              2,
            ),
          },
        ],
      }
    }
    if (name === 'skydive_document_run') {
      const result = await service.runCommand({
        module: args.module,
        operation: args.operation,
        handles: args.handles,
        extraHandles: args.extra_handles || [],
        options: args.options || {},
        signal,
      })
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                runId: result.runId,
                revision: result.revision,
                module: result.module,
                operation: result.operation,
                readOnly: result.readOnly,
                requiresUserSaveConfirmation: !result.readOnly && result.canSave,
                summary: result.result.summary,
                changes: result.result.changes,
                warnings: result.result.warnings,
                preview: result.result.preview,
              },
              null,
              2,
            ),
          },
        ],
      }
    }
    return null
  }
}
