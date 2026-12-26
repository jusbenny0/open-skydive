import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { setImmediate as flush } from 'node:timers/promises'
import { SpeechTurns } from '../desktop/duplex.mjs'

async function loadLanguage(lang) {
  const prev = {
    location: Object.getOwnPropertyDescriptor(globalThis, 'location'),
    localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  }
  const restore = (name, desc) => {
    if (desc) Object.defineProperty(globalThis, name, desc)
    else delete globalThis[name]
  }
  try {
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { search: '?lang=' + lang },
    })
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { getItem: () => null },
    })
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { language: lang },
    })
    return await import(`../ui/language.mjs?voice-retry=${lang}-${Math.random()}`)
  } finally {
    restore('location', prev.location)
    restore('localStorage', prev.localStorage)
    restore('navigator', prev.navigator)
  }
}

test('voice retry prompt is translated in English and preserved in Chinese', async () => {
  const zh = await loadLanguage('zh-CN')
  const en = await loadLanguage('en')
  assert.equal(zh.en, false)
  assert.equal(en.en, true)
  assert.equal(zh.t('请再说一遍，或输入完整指令'), '请再说一遍，或输入完整指令')
  assert.equal(en.t('请再说一遍，或输入完整指令'), 'Say that again, or type the full command.')
  assert.match(en.t('请再说一遍，或输入完整指令'), /^[A-Za-z][^\p{Script=Han}]+$/u)
  assert.equal(zh.t('正在聆听…'), '正在聆听…')
  assert.equal(en.t('正在聆听…'), 'Listening…')
})

test('unknown and incomplete dual-brain speech turns emit retry hint after final reset', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events = []
  const send = (op, data) => events.push({ op, data })
  let verdict = 'unknown'
  const turns = new SpeechTurns({
    preview: { partial() {}, cancel() {} },
    timing() {},
    prepare: () => ({ partial() {}, cancel() {}, seal() {} }),
    classify: () => async () => {
      if (verdict === 'error') throw Error('offline')
      return verdict
    },
    takeover: () => send('state', { phase: 'paused' }),
    transcript: (text, final) => send('transcript', { text, final }),
    incomplete: (turn) => {
      if (turn.assess) send('transcript', { text: '请再说一遍，或输入完整指令', final: true, hint: true })
    },
    submit: (text, route) => {
      if (route === 'unknown') {
        send('voiceStage', '')
        send('transcript', { text: '请再说一遍，或输入完整指令', final: true, hint: true })
        return
      }
      send('submit', text)
    },
    stop() {},
  })

  // 1. Unknown route: normal final reset happens first, then retry hint with hint: true.
  turns.local('嗯', false)
  turns.local('嗯那个', true)
  await flush()
  assert.deepEqual(events.slice(-3), [
    { op: 'transcript', data: { text: '', final: true } },
    { op: 'voiceStage', data: '' },
    { op: 'transcript', data: { text: '请再说一遍，或输入完整指令', final: true, hint: true } },
  ])

  // 2. Incomplete unfinished turn timeout emits retry hint with hint: true after final reset.
  events.length = 0
  turns.local('click', false)
  turns.local('click', true)
  t.mock.timers.tick(1200)
  assert.deepEqual(events.slice(-2), [
    { op: 'transcript', data: { text: '', final: true } },
    { op: 'transcript', data: { text: '请再说一遍，或输入完整指令', final: true, hint: true } },
  ])

  // 3. Classifier failure emits retry hint with hint: true after final reset.
  events.length = 0
  verdict = 'error'
  turns.local('click Save', true)
  await flush()
  assert.deepEqual(events.slice(-2), [
    { op: 'transcript', data: { text: '', final: true } },
    { op: 'transcript', data: { text: '请再说一遍，或输入完整指令', final: true, hint: true } },
  ])

  // 4. Normal committed final transcript sends plain final without hint.
  events.length = 0
  verdict = 'start'
  turns.local('click Save', false)
  turns.local('click Save', true)
  await flush()
  assert.deepEqual(events.slice(-3), [
    { op: 'transcript', data: { text: 'click Save', final: false } },
    { op: 'transcript', data: { text: '', final: true } },
    { op: 'submit', data: 'click Save' },
  ])
})

test('desktop/main.mjs marks every retry transcript hint with final and hint flags', () => {
  const main = readFileSync(new URL('../desktop/main.mjs', import.meta.url), 'utf8')
  const retryCalls = [...main.matchAll(/send\('transcript',\s*\{[^}]*请再说一遍，或输入完整指令[^}]*\}\)/g)]
  assert.ok(retryCalls.length >= 2)
  for (const [call] of retryCalls) {
    assert.match(call, /\bfinal:\s*true\b/)
    assert.match(call, /\bhint:\s*true\b/)
  }
  assert.match(main, /transcript:\s*\(text,\s*final\)\s*=>\s*send\('transcript',\s*\{\s*text,\s*final\s*\}\)/)
})
