// Pure composer state separation: keeps transient voice status and partial ASR
// transcripts out of #prompt.placeholder / #prompt.value so user drafts and UI
// status are always machine-separable.

export function computeComposerState({
  globalPttState = 'idle',
  pttState = 'idle',
  micOn = false,
  voiceReady = false,
  ttsSpeaking = false,
  active = false,
  paused = false,
  desktop = false,
  mode = 'local',
  guide = false,
  native = false,
  en = false,
  retryHint = '',
  partialTranscript = '',
  draftValue = '',
} = {}) {
  const hasDraft = typeof draftValue === 'string' && draftValue.length > 0

  let status = 'idle'
  if (globalPttState === 'holding') status = 'global-ptt'
  else if (globalPttState === 'starting') status = 'preparing'
  else if (globalPttState === 'committing' || pttState === 'committing') status = 'committing'
  else if (pttState === 'holding') status = 'ptt'
  else if (pttState === 'arming' || (micOn && !voiceReady)) status = 'preparing'
  else if (micOn) status = 'listening'
  else if (ttsSpeaking) status = 'speaking'
  else if (active && paused) status = 'paused'
  else if (active) status = 'active'

  // #prompt.placeholder carries only static composer input hints, never
  // ephemeral voice status strings, retry hints, or partial ASR transcripts.
  const placeholderKey = active
    ? paused
      ? '询问进度或原因…'
      : '输入新的指令以调整…'
    : desktop && mode === 'local' && guide
      ? '试试“圈出 500,500 中心”'
      : native
        ? '说出或输入你想做的事…'
        : en
          ? 'Type a command…'
          : '输入你想做的事…'

  let liveKind = ''
  let liveTextKey = ''
  let liveTextRaw = ''
  if (typeof partialTranscript === 'string' && partialTranscript.length > 0) {
    liveKind = 'partial'
    liveTextRaw = partialTranscript
  } else if (typeof retryHint === 'string' && retryHint.length > 0) {
    liveKind = 'hint'
    liveTextRaw = retryHint
  } else if (globalPttState === 'holding') {
    liveKind = 'status'
    liveTextKey = '全局按住说话中…'
  } else if (globalPttState === 'committing' || pttState === 'committing') {
    liveKind = 'status'
    liveTextKey = '处理语音…'
  } else if (pttState === 'holding') {
    liveKind = 'status'
    liveTextKey = '按住说话中…'
  } else if (pttState === 'arming' || globalPttState === 'starting' || (micOn && !voiceReady)) {
    liveKind = 'status'
    liveTextKey = '正在准备语音…'
  } else if (micOn) {
    liveKind = 'status'
    liveTextKey = '正在聆听…'
  }

  return {
    status,
    hasDraft,
    placeholderKey,
    liveKind,
    liveTextKey,
    liveTextRaw,
  }
}
