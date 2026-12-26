import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { root } from '../tools/stage-app.mjs'
import { computeComposerState } from '../ui/composer-status.mjs'

const FORBIDDEN_PLACEHOLDER_STRINGS = [
  '正在聆听',
  '正在准备语音',
  '录音中',
  '按住说话中',
  '全局按住说话中',
  '处理语音',
  '请再说一遍',
  '或输入完整指令',
  '正在核对点击位置',
]

test('computeComposerState never leaks transient voice status, retry hints, or partial transcripts into placeholder', () => {
  const cases = [
    { label: 'mic preparing', input: { native: true, micOn: true, voiceReady: false }, status: 'preparing', kind: 'status', key: '正在准备语音…' },
    { label: 'mic listening', input: { native: true, micOn: true, voiceReady: true }, status: 'listening', kind: 'status', key: '正在聆听…' },
    { label: 'ptt holding', input: { native: true, pttState: 'holding' }, status: 'ptt', kind: 'status', key: '按住说话中…' },
    { label: 'ptt committing', input: { native: true, pttState: 'committing' }, status: 'committing', kind: 'status', key: '处理语音…' },
    { label: 'global ptt holding', input: { native: true, globalPttState: 'holding' }, status: 'global-ptt', kind: 'status', key: '全局按住说话中…' },
    { label: 'global ptt committing', input: { native: true, globalPttState: 'committing' }, status: 'committing', kind: 'status', key: '处理语音…' },
    { label: 'tts speaking', input: { native: true, ttsSpeaking: true }, status: 'speaking', kind: '', key: '' },
  ]

  for (const tc of cases) {
    const state = computeComposerState(tc.input)
    assert.equal(state.status, tc.status, tc.label)
    assert.equal(state.hasDraft, false, tc.label)
    assert.equal(state.liveKind, tc.kind, tc.label)
    assert.equal(state.liveTextKey, tc.key, tc.label)
    assert.equal(state.placeholderKey, '说出或输入你想做的事…', tc.label)
    for (const forbidden of FORBIDDEN_PLACEHOLDER_STRINGS) {
      assert.equal(state.placeholderKey.includes(forbidden), false, `${tc.label} leaked "${forbidden}" into placeholder`)
    }
  }
})

test('partial ASR transcripts and retry hints route to live region without touching placeholder or user draft', () => {
  const partial = computeComposerState({
    native: true,
    micOn: true,
    voiceReady: true,
    partialTranscript: 'click Save',
    draftValue: 'half-typed user draft',
  })
  assert.equal(partial.status, 'listening')
  assert.equal(partial.hasDraft, true)
  assert.equal(partial.liveKind, 'partial')
  assert.equal(partial.liveTextRaw, 'click Save')
  assert.equal(partial.placeholderKey, '说出或输入你想做的事…')
  assert.equal(partial.placeholderKey.includes('click Save'), false)

  const hint = computeComposerState({
    native: true,
    micOn: true,
    voiceReady: true,
    retryHint: '请再说一遍，或输入完整指令',
    draftValue: 'my draft',
  })
  assert.equal(hint.status, 'listening')
  assert.equal(hint.hasDraft, true)
  assert.equal(hint.liveKind, 'hint')
  assert.equal(hint.liveTextRaw, '请再说一遍，或输入完整指令')
  assert.equal(hint.placeholderKey, '说出或输入你想做的事…')
  assert.equal(hint.placeholderKey.includes('或输入完整指令'), false)

  // Active and paused states keep static composer hints and accurate machine-readable status.
  const active = computeComposerState({ native: true, active: true, paused: false })
  assert.equal(active.status, 'active')
  assert.equal(active.placeholderKey, '输入新的指令以调整…')

  const paused = computeComposerState({ native: true, active: true, paused: true })
  assert.equal(paused.status, 'paused')
  assert.equal(paused.placeholderKey, '询问进度或原因…')
})

test('ui/index.html and ui/app.mjs expose dedicated voiceTranscript live region and never assign partial transcript to #prompt.placeholder', () => {
  const html = readFileSync(join(root, 'ui', 'index.html'), 'utf8')
  const app = readFileSync(join(root, 'ui', 'app.mjs'), 'utf8')

  assert.match(html, /id="prompt"[^>]*data-status="idle"[^>]*data-has-draft="false"/)
  assert.match(html, /id="voiceTranscript"[^>]*role="status"[^>]*aria-live="polite"/)
  assert.match(html, /id="voiceStage"[^>]*role="status"[^>]*aria-live="polite"/)

  assert.doesNotMatch(app, /field\.placeholder\s*=\s*data\.text/)
  assert.doesNotMatch(app, /field\.placeholder\s*=\s*retryHint/)
  assert.match(app, /field\.dataset\.status\s*=\s*composer\.status/)
  assert.match(app, /field\.dataset\.hasDraft\s*=\s*String\(composer\.hasDraft\)/)
})
