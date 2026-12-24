import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
  statSync,
  mkdirSync,
  symlinkSync,
  readdirSync,
} from 'node:fs'
import { tmpdir, devNull } from 'node:os'
import { join } from 'node:path'
import { defaultVisionSlot, hasExplicitOpenAiKey, loadConfig, modelMenu, selectModel } from '../desktop/config.mjs'
import { isPrivateNetworkUrl } from '../desktop/chat-vision.mjs'
import { createQwenSetup, createSetup } from '../desktop/setup.mjs'
import { liveOptions } from '../desktop/live/index.mjs'

const base = loadConfig(devNull, {
  BASE_URL: 'https://old.invalid',
  AUTH_TOKEN: 'old-proxy',
  OPENAI_API_KEY: 'old-direct',
  SKYDIVE_ASR_DIR: 'existing-voice',
  SKYDIVE_OCR_LANG: 'eng+chi_sim',
})
const proxy = {
  provider: 'proxy',
  baseUrl: 'https://new.invalid/private/v1/',
  token: 'new-secret',
  model: 'deepseek-v4.1-flash',
  alternate: 'vendor/vision-1:latest',
  persist: true,
}
const direct = { provider: 'openai', model: 'gpt-5-mini', token: 'direct-secret', persist: false }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'skydive-settings-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, 'connection.json')
  const safeStorage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    // Reversible test double only. The application uses Electron safeStorage.
    encryptString: (s) => Buffer.from(s).reverse(),
    decryptString: (b) => Buffer.from(b).reverse().toString(),
  }
  const start = (options = {}) => createSetup({ base, safeStorage, directory, platform: 'linux', ...options })
  return { directory, file, safeStorage, start }
}

test('Qwen setup on a fresh profile keeps the encrypted pair separate from the planner across restarts', (t) => {
  const { directory, safeStorage, start } = fixture(t)
  const open = (platform = 'linux') => createQwenSetup({ directory, safeStorage, platform, base: null })
  const live = open()
  assert.equal(live.config, null)
  const first = { token: 'sk-first', workspace: 'private-one', persist: true }
  live.save(first)
  const file = join(directory, 'qwen-live.json')
  const saved = readFileSync(file, 'utf8')
  assert.doesNotMatch(saved, /sk-first|private-one/)
  start().save(proxy)
  const restored = open()
  assert.equal(restored.status().source, 'saved')
  const config = { ...start().config, qwenLive: restored.config }
  assert.equal(config.token, proxy.token)
  const options = liveOptions(config, { provider: 'qwen' })
  assert.equal(options.apiKey, first.token)
  assert.equal(options.protocol.inputMode, 'text')
  assert.match(options.endpoint, /^wss:\/\/private-one\.cn-beijing\./)
  assert.doesNotMatch(JSON.stringify([restored, restored.status(), modelMenu(config)]), /sk-first|private-one/)
  for (const draft of [{ token: 'sk-next' }, { workspace: 'private-two' }, { ...first, workspace: 'bad/path' }]) {
    assert.throws(() => restored.save(draft), (e) => !/sk-|private-|bad\/path/.test(e.stack))
    assert.equal(readFileSync(file, 'utf8'), saved)
    assert.equal(restored.config.apiKey, first.token)
  }
  restored.save({ token: 'sk-next', workspace: 'private-two', persist: true })
  const mac = open('darwin')
  assert.equal(mac.status().source, 'locked')
  assert.equal(mac.unlock().source, 'saved')
  assert.equal(mac.config.apiKey, 'sk-next')
  assert.match(mac.config.endpoint, /private-two/)
  mac.clear()
  assert.equal(open().config, null)
  assert.equal(existsSync(file), false)
  assert.equal(start().config.token, proxy.token)
})

test('a missing or invalid Qwen environment destination leaves Settings usable and reports the right field', () => {
  for (const workspace of ['', 'bad/path']) {
    const config = loadConfig(devNull, { DASHSCOPE_API_KEY: 'sk-env', DASHSCOPE_WORKSPACE_ID: workspace })
    assert.equal(config.qwenLive, null)
    assert.equal(config.qwenError, 'destination')
    assert.doesNotMatch(JSON.stringify(modelMenu(config)), /sk-env|bad\/path/)
  }
  assert.equal(loadConfig(devNull, { DASHSCOPE_WORKSPACE_ID: 'valid' }).qwenError, 'key')
})

test('Qwen takes a complete Settings pair over environment, preserving saved settings under a temporary one', (t) => {
  const { directory, safeStorage } = fixture(t)
  const env = loadConfig(devNull, {
    DASHSCOPE_API_KEY: 'sk-env',
    QWEN_REALTIME_URL: 'wss://cn-beijing.maas.qianwenaiapi.com/api-ws/v1/realtime',
    LIVE_INPUT_MODE: 'microphone',
  })
  const open = () => createQwenSetup({ directory, safeStorage, platform: 'linux', base: env.qwenLive })
  const live = open()
  assert.equal(live.config, env.qwenLive)
  live.save({ token: 'sk-saved', workspace: 'ws-saved', persist: true })
  assert.equal(live.config.inputMode, 'text')
  assert.match(live.config.endpoint, /ws-saved\.cn-beijing\.maas\.aliyuncs\.com/)
  live.save({ token: 'sk-temp', workspace: 'ws-temp' })
  assert.equal(live.config.apiKey, 'sk-temp')
  assert.equal(open().config.apiKey, 'sk-saved')
  assert.equal(live.clear().source, 'saved')
  safeStorage.isEncryptionAvailable = () => false
  assert.throws(() => live.save({ token: 'sk-new', workspace: 'ws-new', persist: true }), /Secure storage/)
  assert.equal(live.config.apiKey, 'sk-saved')
  live.clear()
  assert.equal(open().config, env.qwenLive)
})

test('a custom Chat Completions connection keeps its vision route after restoring', (t) => {
  const { start } = fixture(t)
  const setup = start()
  const draft = { ...proxy, protocol: 'chat', model: 'deepseek-v4.1-flash-1017' }
  assert.throws(() => setup.save({ ...draft, protocol: 'other' }), /API protocol/)
  setup.save(draft)
  const restored = start().config
  assert.equal(defaultVisionSlot(restored), 'chat')
  const model = selectModel(restored, 'chat')
  assert.equal(model.chatUrl.href, 'https://new.invalid/private/v1/chat/completions')
  assert.equal(model.model, draft.model)
  assert.equal(model.chatKey, draft.token)
  assert.equal(model.textOnly, false)
  assert.equal(restored.alternate, null)
  assert(!JSON.stringify(modelMenu(restored)).includes(draft.token))
})

test('only loopback custom Chat Completions can omit the key, including after restore', (t) => {
  const { start } = fixture(t)
  const setup = start()
  const draft = { ...proxy, protocol: 'chat', token: '' }
  for (const host of ['localhost', '127.0.0.1', '127.0.0.2', '[::1]']) {
    setup.save({ ...draft, baseUrl: `http://${host}:8080/v1` })
    const saved = start().config
    assert.equal(defaultVisionSlot(saved), 'chat')
    assert.equal(saved.chatKey, '')
    assert.equal(modelMenu(saved).chat.local, true)
  }
  for (const baseUrl of ['https://localhost.example.org', 'https://127.0.0.1.example.org', 'http://192.168.1.2']) {
    assert.throws(() => setup.save({ ...draft, baseUrl }), /API key/)
  }
  assert.throws(() => setup.save({ ...draft, protocol: 'responses', baseUrl: 'http://localhost' }), /API key/)
})

test('a custom Chat Completions endpoint allows private HTTP without enabling public HTTP', (t) => {
  const setup = fixture(t).start()
  const chat = { ...proxy, protocol: 'chat', persist: false }
  setup.save({ ...chat, baseUrl: 'http://192.168.1.20:8000/v1' })
  assert.equal(setup.config.chatUrl.href, 'http://192.168.1.20:8000/v1/chat/completions')
  assert.equal(modelMenu(setup.config).chat.local, false)
  assert.throws(() => setup.save({ ...chat, baseUrl: 'http://example.invalid' }), /HTTPS/)
})

test('switching credentials rebuilds provider settings and never returns a key over IPC', (t) => {
  const { start, file, directory } = fixture(t)
  writeFileSync(join(directory, '.env'), 'AUTH_TOKEN=sentinel')
  const c = start()
  assert.equal(c.config, base)
  assert.deepEqual(c.status(), { source: 'default', canPersist: true, unreadable: false })
  const saved = c.save({ ...proxy, OPENAI_API_KEY: 'ignored' })
  assert.deepEqual(saved, { source: 'saved', canPersist: true, unreadable: false })
  assert.equal(c.config.responses.href, 'https://new.invalid/private/v1/responses')
  assert.equal(c.config.token, proxy.token)
  assert.doesNotMatch(JSON.stringify(c.config), /old-direct|old-proxy/)
  assert.equal(c.config.alternate.model, proxy.alternate)
  assert.equal(c.config.voicePath, base.voicePath)
  assert.equal(c.config.ocrLang, base.ocrLang)
  assert.doesNotMatch(JSON.stringify([saved, c, modelMenu(c.config)]), /secret|old-direct|old-proxy/)
  assert.doesNotMatch(readFileSync(file, 'utf8'), /secret|new\.invalid|deepseek/)
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  const reopened = start()
  assert.equal(reopened.status().source, 'saved')
  assert.equal(reopened.config.token, proxy.token)
  assert.equal(reopened.config.responses.href, c.config.responses.href)
  assert.doesNotMatch(JSON.stringify(reopened.config), /old-direct|old-proxy/)
  assert.equal(reopened.save({ ...direct, baseUrl: proxy.baseUrl }).source, 'session')
  assert.equal(reopened.config.responses.origin, 'https://api.openai.com')
  assert.equal(reopened.config.token, direct.token)
  assert.equal(reopened.config.explicitOpenAiKey, direct.token)
  assert.doesNotMatch(JSON.stringify(reopened.config), /old-direct|old-proxy|new-secret/)
  assert.equal(reopened.config.alternate, null)
  // Session-only save must preserve the persisted connection on disk so restart restores it.
  assert.equal(existsSync(file), true)
  assert.equal(reopened.hasSaved(), true)
  assert.equal(start().config.token, proxy.token)
  assert.equal(start().config.explicitOpenAiKey, '')
  assert.equal(reopened.clear().source, 'saved')
  assert.equal(reopened.config.token, proxy.token)
  assert.equal(start().config.token, proxy.token)
  reopened.save(proxy)
  assert.equal(reopened.clear().source, 'default')
  assert.equal(reopened.config, base)
  assert.equal(existsSync(file), false)
  assert.equal(readFileSync(join(directory, '.env'), 'utf8'), 'AUTH_TOKEN=sentinel')
})

test('invalid replacement cannot borrow prior credentials or alter a saved connection', (t) => {
  const { start, file } = fixture(t)
  const c = start()
  c.save(proxy)
  const active = c.config
  const record = readFileSync(file, 'utf8')
  for (const input of [
    null,
    {},
    { ...proxy, provider: 'other' },
    { ...direct, token: undefined },
    { ...proxy, token: '  ' },
    { ...proxy, token: 'foo\r\nbar' },
    { ...proxy, model: '' },
    { ...proxy, model: 'bad id' },
    { ...proxy, alternate: 123 },
    { ...proxy, alternate: 'a\nb' },
    { ...proxy, model: 'a'.repeat(161) },
  ]) {
    assert.throws(() => c.save(input))
  }
  for (const baseUrl of [
    '',
    'http://example.org',
    'http://ai/v1',
    'http://com/v1',
    'http://vllm:8000/v1',
    'http://gpu-node-01:11434/v1',
    'http://model.local:8000/v1',
    'http://model.lan:8000/v1',
    'http://model.internal:8000/v1',
    'http://model.home.arpa:8000/v1',
    'http://model.corp:8000/v1',
    'http://8.8.8.8/v1',
    'http://[::ffff:8.8.8.8]/v1',
    'http://172.32.0.1/v1',
    'http://100.128.0.1/v1',
    'http://[2001:db8::1]/v1',
    'http://model.local.example.com/v1',
    'http://localhost.example.org',
    'ftp://localhost',
    'https://bad.invalid?a=secret',
    'https://user:secret@bad.invalid',
    'https://bad.invalid/#secret',
    'https://local host',
    'http://127.0.0.1@outside.invalid',
    'http://[::2]',
    'https://a:99999',
    'bad',
  ]) {
    assert.throws(() => c.save({ ...proxy, baseUrl, persist: false }), /HTTPS base URL/)
  }
  assert.equal(c.config, active)
  assert.equal(readFileSync(file, 'utf8'), record)
  assert.equal(isPrivateNetworkUrl('http://[::ffff:192.168.1.1]:8000/v1'), true)
  for (const baseUrl of [
    'http://localhost:3000/v1',
    'http://com./v1',
    'http://172.15.0.1/v1',
    'http://100.63.0.1/v1',
    'http://169.253.0.1/v1',
    'http://[fe00::1]/v1',
    'http://[ff02::1]/v1',
    'http://.local/v1',
    'http://..local/v1',
    'ftp://192.168.1.1/v1',
    'not a url',
  ])
    assert.equal(isPrivateNetworkUrl(baseUrl), false, baseUrl)
  c.save({ provider: 'ollama', model: 'm', baseUrl: 'http://192.168.1.20:11434/v1', persist: false })
  assert.equal(c.config.chatUrl.origin, 'http://192.168.1.20:11434')
  assert.equal(selectModel(c.config, 'chat').chatUrl.origin, 'http://192.168.1.20:11434')
  assert.equal(defaultVisionSlot(c.config), 'chat')
  assert.equal(modelMenu(c.config).chat.endpoint, 'http://192.168.1.20:11434')
  assert.equal(modelMenu(c.config).chat.local, false)
  for (const baseUrl of [
    'http://localhost:3000',
    // Intranet HTTP endpoints on private/reserved networks (issue #54).
    'http://10.0.0.5:8000/v1',
    'http://172.16.0.5:8000/v1',
    'http://172.31.255.254:8000/v1',
    'http://192.168.1.20:8000/v1',
    'http://100.64.0.5:8000/v1',
    'http://100.127.255.254:8000/v1',
    'http://169.254.1.5:8000/v1',
    'http://[fd00::1]:8000/v1',
    'http://[fc12:3456::1]:8000/v1',
    'http://[fe80::1]:8000/v1',
    'http://[::ffff:192.168.1.1]:8000/v1',
    'https://model.lan:8000/v1',
    'http://[::1]/v1',
    'http://127.0.0.1/path',
    'https://api.example.org',
  ]) {
    c.save({ ...proxy, baseUrl, persist: false })
    assert.equal(c.config.responses.origin, new URL(baseUrl).origin)
  }
})

test('unavailable or plaintext Linux stores never persist keys or try to recover them', (t) => {
  const { start, file, safeStorage } = fixture(t)
  for (const backend of ['basic_text', 'unknown', null]) {
    safeStorage.getSelectedStorageBackend = () => backend
    const c = start()
    assert.equal(c.status().canPersist, false)
    assert.throws(() => c.save(proxy), /unavailable/)
    assert.equal(c.config, base)
    assert.equal(c.save(direct).source, 'session')
    assert.equal(existsSync(file), false)
  }
  const mac = start({ platform: 'darwin' })
  assert.equal(mac.save(proxy).source, 'saved')
  let decrypts = 0
  safeStorage.decryptString = () => decrypts++
  assert.deepEqual(start().status(), { source: 'default', canPersist: false, unreadable: true })
  assert.equal(decrypts, 0)
  safeStorage.isEncryptionAvailable = () => {
    throw Error('system failure')
  }
  const unavailable = start({ platform: 'win32' })
  assert.equal(unavailable.config, base)
  assert.equal(unavailable.status().canPersist, false)
  assert.equal(unavailable.clear().unreadable, false)
  assert.equal(existsSync(file), false)
})

test('malformed records and backend failures leave defaults available without exposing diagnostic text', (t) => {
  const { start, file, directory, safeStorage } = fixture(t)
  for (const raw of ['{', '{}', 'x'.repeat(65537), '{"version":1,"encrypted":"not base64"}']) {
    writeFileSync(file, raw)
    const c = start()
    assert.equal(c.config, base)
    assert.equal(c.status().unreadable, true)
    assert.equal(readFileSync(file, 'utf8'), raw)
  }
  const c = start()
  c.save(proxy)
  const original = readFileSync(file, 'utf8')
  const decrypt = safeStorage.decryptString
  safeStorage.decryptString = (bytes) => decrypt(bytes).replace('new.invalid', 'alt.invalid')
  assert.equal(start().config, base)
  assert.equal(start().status().unreadable, true)
  safeStorage.decryptString = () => {
    throw Error(proxy.token)
  }
  assert.equal(start().config, base)
  safeStorage.encryptString = () => {
    throw Error(proxy.token)
  }
  assert.throws(() => c.save({ ...direct, persist: true }), {
    message: 'Could not update the saved connection.',
  })
  assert.equal(c.config.token, proxy.token)
  assert.equal(readFileSync(file, 'utf8'), original)
  assert.deepEqual(readdirSync(directory), ['connection.json'])
})

test('a failed write or removal cannot replace the active config or erase a directory', (t) => {
  const { start, file, directory } = fixture(t)
  const c = start()
  c.save({ ...direct, persist: true })
  rmSync(file)
  mkdirSync(file)
  assert.throws(() => c.save(proxy), /Could not update/)
  assert.throws(() => c.clear(), /Could not update/)
  assert.equal(c.config.token, direct.token)
  assert.equal(statSync(file).isDirectory(), true)
  assert.deepEqual(readdirSync(directory), ['connection.json'])
})

test('settings do not follow a symlink to another file', { skip: process.platform === 'win32' }, (t) => {
  const { start, file, directory } = fixture(t)
  const target = join(directory, '.env')
  writeFileSync(target, 'personal config')
  symlinkSync(target, file)
  const c = start()
  assert.equal(c.status().unreadable, true)
  c.save(proxy)
  assert.equal(readFileSync(target, 'utf8'), 'personal config')
  assert.equal(start().config.token, proxy.token)
})

test('Mac launch, boot and session-only use never probe Keychain, even with a saved record', (t) => {
  const { start, safeStorage } = fixture(t)
  let probes = 0
  safeStorage.isEncryptionAvailable = () => {
    probes++
    return true
  }
  const begin = () => start({ platform: 'darwin' })
  const first = begin()
  assert.equal(first.status().source, 'default')
  first.save(direct)
  assert.equal(probes, 0)
  first.save(proxy)
  assert.equal(probes, 1)
  const next = begin()
  assert.equal(next.status().source, 'locked')
  assert.equal(next.config, base)
  next.save(direct)
  assert.equal(next.clear().source, 'locked')
  assert.equal(next.hasSaved(), true)
  assert.equal(next.config, base)
  assert.equal(probes, 1)
  safeStorage.isEncryptionAvailable = () => {
    probes++
    return false
  }
  assert.throws(() => next.unlock(), /unavailable/)
  assert.equal(next.status().source, 'locked')
  assert.equal(next.config, base)
  safeStorage.isEncryptionAvailable = () => {
    probes++
    return true
  }
  assert.equal(next.unlock().source, 'saved')
  assert.equal(next.config.token, proxy.token)
  assert.equal(probes, 3)
  begin().clear()
  assert.equal(probes, 3)
})

test('launch prefers native vision and never auto-selects text or an unconfigured public endpoint', () => {
  const text = { BASE_URL: 'https://example.invalid', AUTH_TOKEN: 'proxy-secret' }
  const alternate = { ...text, SKYDIVE_ALTERNATE_MODEL: 'vision-model' }
  const primary = { ...alternate, SKYDIVE_MODEL: 'native-model' }
  for (const [env, expected] of [
    [{}, null],
    [{ GEMINI_API_KEY: 'gemini-secret' }, 'gemini'],
    [text, null],
    [{ ...alternate, AUTH_TOKEN: '' }, null],
    [{ ...primary, AUTH_TOKEN: '   ', DEEPSEEK_API_KEY: '    ', GEMINI_API_KEY: '   ' }, null],
    [{ CHAT_BASE_URL: 'https://vendor.invalid' }, null],
    [{ CHAT_BASE_URL: 'http://localhost:11434' }, 'chat'],
    [{ ...text, ANTHROPIC_API_KEY: 'anthropic-secret' }, 'anthropic'],
    [{ ...text, GEMINI_API_KEY: 'gemini-secret', ANTHROPIC_API_KEY: 'anthropic-secret' }, 'gemini'],
    [alternate, 'alternate'],
    [primary, 'primary'],
    [{ ...primary, DEEPSEEK_API_KEY: 'deep-secret' }, 'deepseek'],
  ]) {
    const config = loadConfig(devNull, env)
    const slot = defaultVisionSlot(config)
    assert.equal(slot, expected)
    if (slot) assert.equal(selectModel(config, slot).textOnly, false)
    assert.doesNotMatch(JSON.stringify(modelMenu(config)), /secret/)
  }
})

test('native DeepSeek needs only its own key, including after restore', (t) => {
  const { start } = fixture(t)
  const setup = start()
  setup.save({ provider: 'deepseek', token: 'new-key', persist: true })
  const again = start()
  assert.equal(defaultVisionSlot(again.config), 'deepseek')
  assert.equal(again.config.token, undefined)
  assert.equal(again.config.voicePath, base.voicePath)
  assert.deepEqual(selectModel(again.config, 'deepseek'), {
    model: 'deepseek-flash',
    textOnly: false,
    deepseekKey: 'new-key',
  })
  const menu = modelMenu(again.config)
  assert.equal(menu.deepseek.endpoint, 'https://api.deepseek.com')
  assert.doesNotMatch(JSON.stringify(menu), /new-key|old-direct|old-proxy/)
  again.clear()
  assert.equal(again.config, base)
})

test('NVIDIA NIM restores the fixed chat endpoint even with stale proxy fields', (t) => {
  const { start } = fixture(t)
  const model = 'nvidia/nemotron-3.5-super-vl-120b-a12b'
  start().save({ ...proxy, provider: 'nvidia', token: 'nvapi-test-key', model })
  const { config } = start()
  assert.equal(defaultVisionSlot(config), 'chat')
  const chat = selectModel(config, 'chat')
  assert.equal(chat.chatUrl.href, 'https://integrate.api.nvidia.com/v1/chat/completions')
  assert.equal(chat.model, model)
  assert.equal(chat.chatKey, 'nvapi-test-key')
  assert.doesNotMatch(JSON.stringify(modelMenu(config)), /nvapi-test-key/)
})

test('each selected adapter receives only its own credential', () => {
  const config = loadConfig(devNull, {
    AUTH_TOKEN: 'proxy-secret',
    BASE_URL: 'https://proxy.invalid',
    SKYDIVE_ALTERNATE_MODEL: 'vision-model',
    OPENAI_API_KEY: 'unselected-secret',
    DEEPSEEK_API_KEY: 'deep-secret',
    ANTHROPIC_API_KEY: 'anthropic-secret',
    OPENROUTER_API_KEY: 'chat-secret',
    VALEN_API_KEY: 'valen-secret',
    TYPESAFE_API_KEY: 'verifier-secret',
    GEMINI_API_KEY: 'gemini-secret',
  })
  assert.doesNotMatch(JSON.stringify(config), /unselected-secret/)
  assert.equal(config.geminiKey, 'gemini-secret')
  for (const [slot, credential] of [
    ['primary', 'proxy'],
    ['alternate', 'proxy'],
    ['deepseek', 'deep'],
    ['gemini', 'gemini'],
    ['anthropic', 'anthropic'],
    ['chat', 'chat'],
    ['valen', 'valen'],
  ]) {
    const adapter = selectModel(config, slot)
    assert.deepEqual(JSON.stringify(adapter).match(/[a-z]+-secret/g), [credential + '-secret'])
  }
})

test('native Gemini stores, restores, isolates credentials, and clears without leaking keys', (t) => {
  const { start, file } = fixture(t)
  const setup = start()
  assert.throws(() => setup.save({ provider: 'gemini', token: 'AIzaTestSecret12345', model: '../bad' }), /model ID/)
  setup.save({ provider: 'gemini', token: 'AIzaTestSecret12345', model: 'gemini-2.5-pro', persist: true })
  assert.doesNotMatch(readFileSync(file, 'utf8'), /AIzaTestSecret12345|gemini-2\.5-pro/)
  const again = start()
  assert.equal(defaultVisionSlot(again.config), 'gemini')
  assert.equal(again.config.token, undefined)
  assert.equal(again.config.deepseekKey, undefined)
  assert.equal(again.config.valenUrl, null)
  assert.deepEqual(selectModel(again.config, 'gemini'), {
    model: 'gemini-2.5-pro',
    textOnly: false,
    geminiKey: 'AIzaTestSecret12345',
  })
  const menu = modelMenu(again.config)
  assert.equal(menu.gemini.endpoint, 'https://generativelanguage.googleapis.com')
  assert.equal(menu.gemini.model, 'gemini-2.5-pro')
  assert.doesNotMatch(JSON.stringify(menu), /AIzaTestSecret12345|old-direct|old-proxy/)
  // Switching to a custom host never carries the previously saved Gemini key.
  again.save({ provider: 'proxy', baseUrl: 'https://other.invalid/v1', model: 'm1', token: 'other-key', persist: false })
  assert.equal(again.config.geminiKey, '')
  assert.doesNotMatch(JSON.stringify(again.config), /AIzaTestSecret12345/)
  assert.equal(again.clear().source, 'saved')
  assert.equal(again.config.geminiKey, 'AIzaTestSecret12345')
  assert.equal(again.clear().source, 'default')
  assert.equal(again.config, base)
})

test('a retired encrypted provider can be replaced or cleared without migrating its key', (t) => {
  const { start, safeStorage, file } = fixture(t)
  const payload = JSON.stringify({ provider: 'retired-vendor', token: 'retired-secret' })
  const checksum = createHash('sha256').update(payload).digest('hex')
  const encrypted = safeStorage.encryptString(JSON.stringify({ payload, checksum })).toString('base64')
  const record = JSON.stringify({ version: 1, encrypted })
  writeFileSync(file, record)
  const setup = start()
  assert.equal(setup.status().unreadable, true)
  assert.equal(setup.config, base)
  assert.equal(readFileSync(file, 'utf8'), record)
  assert.throws(() => setup.save({ provider: 'retired-vendor', token: 'retired-secret' }), /provider/)
  setup.save({ provider: 'deepseek', token: 'new-secret', persist: true })
  assert.equal(start().config.deepseekKey, 'new-secret')
  assert.doesNotMatch(JSON.stringify(start().config), /retired-secret/)
  writeFileSync(file, record)
  const mac = start({ platform: 'darwin' })
  assert.equal(mac.status().source, 'locked')
  assert.throws(() => mac.unlock(), /unavailable/)
  assert.equal(mac.config, base)
  mac.clear()
  assert.equal(existsSync(file), false)
})

test('OpenAI Realtime explicitOpenAiKey is strictly isolated to official OpenAI connections', (t) => {
  const { start } = fixture(t)
  const setup = start()

  // Base config has BASE_URL + AUTH_TOKEN + OPENAI_API_KEY -> proxy takes precedence, so NO explicit OpenAI key!
  assert.equal(hasExplicitOpenAiKey(setup.config), false)
  assert.equal(setup.config.explicitOpenAiKey, '')
  assert.equal(modelMenu(setup.config).openaiRealtime, undefined)

  // Explicit official OpenAI provider enables explicitOpenAiKey and advertises openaiRealtime without leaking key.
  setup.save({ provider: 'openai', model: 'gpt-5-mini', token: 'sk-official-openai-secret', persist: true })
  const restored = start().config
  assert.equal(hasExplicitOpenAiKey(restored), true)
  assert.equal(restored.explicitOpenAiKey, 'sk-official-openai-secret')
  assert.equal(modelMenu(restored).openaiRealtime?.configured, true)
  assert.equal(modelMenu(restored).openaiRealtime?.endpoint, 'https://api.openai.com')
  assert.doesNotMatch(JSON.stringify(modelMenu(restored)), /sk-official-openai-secret/)

  // Switching to Codex, Proxy, Gemini, DeepSeek, Anthropic, OpenRouter, or NVIDIA immediately clears explicitOpenAiKey!
  for (const input of [
    { provider: 'codex', model: '', persist: false },
    { ...proxy, persist: false },
    { provider: 'gemini', token: 'AIza-secret', model: 'gemini-2.5-flash', persist: false },
    { provider: 'deepseek', token: 'ds-secret', persist: false },
    { provider: 'anthropic', token: 'sk-ant-secret', model: 'claude-sonnet-4-6', persist: false },
    { provider: 'openrouter', token: 'sk-or-secret', model: 'openai/gpt-5', persist: false },
    { provider: 'nvidia', token: 'nvapi-secret', model: 'nvidia/nemotron-3.5-super-vl-120b-a12b', persist: false },
  ]) {
    setup.save(input)
    assert.equal(hasExplicitOpenAiKey(setup.config), false, `provider=${input.provider}`)
    assert.equal(setup.config.explicitOpenAiKey, '', `provider=${input.provider}`)
    assert.equal(modelMenu(setup.config).openaiRealtime, undefined, `provider=${input.provider}`)
  }

  // Custom OPENAI_BASE_URL or recognized third-party prefixes in OPENAI_API_KEY must NEVER grant explicitOpenAiKey.
  for (const env of [
    { OPENAI_BASE_URL: 'https://custom-openai-proxy.invalid/v1', OPENAI_API_KEY: 'sk-proxy-key' },
    { OPENAI_BASE_URL: 'https://api.openai.com/custom/v1', OPENAI_API_KEY: 'sk-custom-path' },
    { OPENAI_API_KEY: 'nvapi-test-key-1234' },
    { OPENAI_API_KEY: 'AIzaSyTestKey123456' },
    { OPENAI_API_KEY: 'sk-ant-api03-testkey' },
    { OPENAI_API_KEY: 'sk-or-v1-testkey123' },
  ]) {
    const cfg = loadConfig(devNull, env)
    assert.equal(hasExplicitOpenAiKey(cfg), false)
    assert.equal(cfg.explicitOpenAiKey, '')
    assert.equal(modelMenu(cfg).openaiRealtime, undefined)
  }
})
