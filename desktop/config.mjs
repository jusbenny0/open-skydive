import { resolveQwenConfig, publicQwenConfig } from './live/config.mjs'
import { parseEnv } from 'node:util'
import { readFileSync } from 'node:fs'
import { DEFAULT_VALEN_MODEL, DEFAULT_VALEN_URL } from './valen-decision.mjs'
import { DEFAULT_ANTHROPIC_MODEL } from '../src/anthropic-models.mjs'
import { DEFAULT_GEMINI_LIVE_MODEL, GEMINI_LIVE_ORIGIN } from './live/providers/gemini.mjs'
import {
  DEFAULT_OPENAI_REALTIME_MODEL,
  DEFAULT_OPENAI_REALTIME_VOICE,
  OPENAI_REALTIME_ORIGIN,
  normalizeOpenAiRealtimeModel,
  normalizeOpenAiRealtimeVoice,
} from './openai-realtime.mjs'
import { DEFAULT_GEMINI_MODEL, GEMINI_ORIGIN, normalizeGeminiModel } from './gemini-vision.mjs'
import { isOllamaCloudModel } from './local-discovery.mjs'
import { isLoopbackUrl, isPrivateNetworkUrl } from './chat-vision.mjs'
import { isDeepSeekTextModel } from './text-model.mjs'
import { inspectApiKey } from '../src/key-detect.mjs'
import { DEFAULT_OPENAI_MODEL, OPENAI_MODELS } from '../src/openai-models.mjs'

function endpoint(base, suffix) {
  const url = new URL(String(base).trim())
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw Error('模型地址必须为 HTTP(S) 基础地址')
  }
  url.pathname =
    url.pathname.replace(/\/+$/, '').replace(new RegExp(`/v1(?:/${suffix})?$`), '') + '/v1/' + suffix
  return url
}

export function loadConfig(file, env = process.env) {
  let dot = {}
  try {
    dot = parseEnv(readFileSync(file, 'utf8'))
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  const opts = { ...dot, ...env }
  // Keep the two providers' credentials isolated, even if both are configured.
  const proxy = Boolean(opts.BASE_URL)
  const responses = endpoint(opts.BASE_URL || opts.OPENAI_BASE_URL || 'https://api.openai.com', 'responses')
  const token = (proxy ? opts.AUTH_TOKEN : opts.OPENAI_API_KEY)?.trim()
  const explicitProvider = opts.SKYDIVE_PROVIDER?.trim() || ''
  // Explicit official OpenAI API key boundary (for 05 OpenAI Realtime):
  // never treat proxy AUTH_TOKEN, custom OPENAI_BASE_URL/path, ChatGPT subscription, or recognized third-party keys as official OpenAI keys.
  const rawOpenAiKey = opts.OPENAI_API_KEY?.trim() || ''
  const explicitOpenAiKey =
    !proxy &&
    responses.origin === 'https://api.openai.com' &&
    responses.pathname === '/v1/responses' &&
    (!explicitProvider || explicitProvider === 'openai') &&
    rawOpenAiKey &&
    inspectApiKey(rawOpenAiKey).kind !== 'suggested'
      ? rawOpenAiKey
      : ''
  let openaiRealtimeModel = DEFAULT_OPENAI_REALTIME_MODEL
  try {
    openaiRealtimeModel = normalizeOpenAiRealtimeModel(
      opts.OPENAI_REALTIME_MODEL?.trim() || DEFAULT_OPENAI_REALTIME_MODEL,
      explicitOpenAiKey,
    )
  } catch {
    openaiRealtimeModel = null
  }
  let openaiRealtimeVoice = DEFAULT_OPENAI_REALTIME_VOICE
  try {
    openaiRealtimeVoice = normalizeOpenAiRealtimeVoice(
      opts.OPENAI_REALTIME_VOICE?.trim() || DEFAULT_OPENAI_REALTIME_VOICE,
    )
  } catch {
    openaiRealtimeVoice = DEFAULT_OPENAI_REALTIME_VOICE
  }
  const model = opts.SKYDIVE_MODEL?.trim() || (proxy ? 'deepseek-v4.1-flash' : DEFAULT_OPENAI_MODEL)
  const alternate = opts.SKYDIVE_ALTERNATE_MODEL?.trim()
  const profile = (name) => ({
    model: name,
    textOnly: isDeepSeekTextModel(name),
    effort: opts.SKYDIVE_EFFORT ?? (OPENAI_MODELS.includes(name) ? 'low' : undefined),
  })
  const valenEnabled = opts.VALEN_DISABLED !== '1'
  const valenUrl = valenEnabled
    ? endpoint(opts.VALEN_API_URL?.trim() || DEFAULT_VALEN_URL, 'decisions')
    : null
  const valenModel = opts.VALEN_MODEL?.trim() || DEFAULT_VALEN_MODEL
  const anthropicKey = opts.ANTHROPIC_API_KEY?.trim() || ''
  const anthropicModel = opts.ANTHROPIC_MODEL?.trim() || DEFAULT_ANTHROPIC_MODEL
  let geminiKey = opts.GEMINI_API_KEY?.trim() || ''
  let geminiModel = DEFAULT_GEMINI_MODEL
  try {
    geminiModel = normalizeGeminiModel(opts.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL, geminiKey)
  } catch {
    // Omit a misconfigured profile before sending model names to the renderer or doctor.
    geminiKey = ''
  }
  let geminiLiveModel = DEFAULT_GEMINI_LIVE_MODEL
  try {
    geminiLiveModel = normalizeGeminiModel(opts.GEMINI_LIVE_MODEL?.trim() || DEFAULT_GEMINI_LIVE_MODEL, geminiKey)
  } catch {
    geminiLiveModel = null
  }
  const customChat = Boolean(opts.CHAT_BASE_URL?.trim())
  const openrouterKey = opts.OPENROUTER_API_KEY?.trim() || ''
  const chatBase = customChat
    ? opts.CHAT_BASE_URL.trim()
    : openrouterKey
      ? 'https://openrouter.ai/api/v1'
      : ''
  const chatUrl = chatBase ? endpoint(chatBase, 'chat/completions') : null
  const chatKey = customChat ? opts.CHAT_API_KEY?.trim() || '' : openrouterKey
  const chatModel = customChat
    ? opts.CHAT_MODEL?.trim() || 'qwen2.5vl'
    : opts.OPENROUTER_MODEL?.trim() || 'anthropic/claude-sonnet-4.5'
  const codexEnabled = opts.SKYDIVE_CODEX_ENABLED === '1'
  const codexModel = opts.SKYDIVE_CODEX_MODEL?.trim() || ''
  const codexEffort = opts.SKYDIVE_CODEX_EFFORT?.trim() || 'low'
  const inferredProvider =
    explicitProvider ||
    (proxy
      ? 'proxy'
      : explicitOpenAiKey
        ? 'openai'
        : opts.DEEPSEEK_API_KEY?.trim()
          ? 'deepseek'
          : geminiKey
            ? 'gemini'
            : anthropicKey
              ? 'anthropic'
              : chatBase
                ? 'chat'
                : codexEnabled
                  ? 'codex'
                  : '')
  return {
    provider: inferredProvider,
    explicitOpenAiKey,
    openaiRealtimeModel,
    openaiRealtimeVoice,
    responses,
    ...profile(model),
    alternate: alternate && alternate !== model ? profile(alternate) : null,
    ocrLang: opts.SKYDIVE_OCR_LANG || 'eng',
    token,
    deepseekKey: opts.DEEPSEEK_API_KEY?.trim(),
    geminiKey,
    geminiLiveModel,
    ...resolveQwenConfig(opts),
    geminiModel,
    anthropicKey,
    anthropicModel,
    chatUrl,
    chatKey,
    chatModel,
    codexEnabled,
    codexModel,
    codexEffort,
    valenUrl,
    valenModel,
    valenKey: opts.VALEN_API_KEY?.trim() || '',
    goalDecider: opts.SKYDIVE_GOAL_DECIDER?.trim() || 'valen',
    dualDecider: opts.SKYDIVE_DUAL_DECIDER?.trim() || 'valen',
    valenDualModel: opts.VALEN_MODEL?.trim() || 'valen-4b',
    // Distinguish an explicit BASE_URL from a direct OpenAI planner.
    usesProxy: proxy,
    decisionUrl: opts.SKYDIVE_DUAL_DECIDER?.trim() === 'decisions' && opts.DECISION_BASE_URL?.trim()
      ? endpoint(opts.DECISION_BASE_URL, 'decisions') : null,
    decisionKey: opts.DECISION_API_KEY?.trim() || '',
    decisionModel: opts.DECISION_MODEL?.trim() || '',
    jevModel: opts.JEV_MODEL?.trim() || 'jev-latest',
    typesafeKey: opts.TYPESAFE_API_KEY?.trim() || opts.JEV_API_KEY?.trim() || '',
    voicePath: opts.SKYDIVE_ASR_DIR?.trim() || undefined,
    customVoiceSource: Boolean(opts.SKYDIVE_VOICE_URL || opts.SKYDIVE_GITHUB_MIRRORS),
  }
}

export function hasExplicitOpenAiKey(config) {
  return Boolean(
    config &&
      !config.usesProxy &&
      config.responses?.origin === 'https://api.openai.com' &&
      config.responses?.pathname === '/v1/responses' &&
      typeof config.explicitOpenAiKey === 'string' &&
      config.explicitOpenAiKey.length > 0 &&
      inspectApiKey(config.explicitOpenAiKey).kind !== 'suggested' &&
      (!config.provider || config.provider === 'openai'),
  )
}

const chatReady = (config) =>
  Boolean(config.chatUrl && (config.chatKey || isLoopbackUrl(config.chatUrl) || isPrivateNetworkUrl(config.chatUrl)))

// Choose a configured image model for the launch form. An available public
// endpoint alone is not consent to share a screenshot.
export function defaultVisionSlot(config) {
  if (config.deepseekKey) return 'deepseek'
  if (config.token && !config.textOnly) return 'primary'
  if (config.token && config.alternate && !config.alternate.textOnly) return 'alternate'
  if (config.geminiKey) return 'gemini'
  if (config.anthropicKey) return 'anthropic'
  if (chatReady(config)) return 'chat'
  if (config.codexEnabled) return 'codex'
  return null
}

// Primary and alternate share one endpoint. Native profiles have their own
// isolated credential and never inherit a proxy token. Only a settings change
// can select another model. A failed text request must never trigger a screenshot.
export function selectModel(config, slot = 'primary') {
  if (slot === 'primary' || (slot === 'alternate' && config.alternate)) {
    const { model, textOnly, effort } = slot === 'primary' ? config : config.alternate
    return { model, textOnly, effort, responses: config.responses, token: config.token }
  }
  if (slot === 'valen' && config.valenUrl)
    return {
      model: config.valenModel || DEFAULT_VALEN_MODEL,
      textOnly: false,
      valenUrl: config.valenUrl,
      valenKey: config.valenKey || '',
    }
  if (slot === 'gemini' && config.geminiKey)
    return {
      model: config.geminiModel || DEFAULT_GEMINI_MODEL,
      textOnly: false,
      geminiKey: config.geminiKey,
    }
  if (slot === 'anthropic' && config.anthropicKey)
    return {
      model: config.anthropicModel || DEFAULT_ANTHROPIC_MODEL,
      textOnly: false,
      anthropicKey: config.anthropicKey,
    }
  if (slot === 'chat' && chatReady(config))
    return {
      model: config.chatModel,
      textOnly: false,
      chatUrl: config.chatUrl,
      chatKey: config.chatKey || '',
    }
  if (slot === 'deepseek' && config.deepseekKey)
    return {
      model: 'deepseek-flash',
      textOnly: false,
      deepseekKey: config.deepseekKey,
    }
  if (slot === 'codex' && config.codexEnabled)
    return {
      model: config.codexModel || 'codex',
      textOnly: false,
      codex: true,
      effort: config.codexEffort || 'low',
    }
  throw Error('所选模型未配置，请检查设置')
}

// Explicit allowlist for renderer IPC. Do not forward a config or URL object.
export function modelMenu(config) {
  const describe = ({ model, textOnly }) => ({ model, textOnly })
  const loopback = config.chatUrl && isLoopbackUrl(config.chatUrl)
  const ollamaCloud = loopback && isOllamaCloudModel(config.chatModel)
  return {
    ...describe(config),
    alternate: config.alternate ? describe(config.alternate) : null,
    vision: !!config.token,
    ...(config.valenUrl && {
      valen: { ...describe(selectModel(config, 'valen')), endpoint: config.valenUrl.origin },
    }),
    ...(config.geminiKey && {
      gemini: { ...describe(selectModel(config, 'gemini')), endpoint: GEMINI_ORIGIN },
    }),
    ...publicQwenConfig(config.qwenLive),
    ...(config.geminiKey && config.geminiLiveModel && {
      geminiLive: {
        configured: true,
        model: config.geminiLiveModel,
        endpoint: GEMINI_LIVE_ORIGIN,
      },
    }),
    ...(hasExplicitOpenAiKey(config) && config.openaiRealtimeModel && {
      openaiRealtime: {
        configured: true,
        model: config.openaiRealtimeModel,
        voice: config.openaiRealtimeVoice,
        endpoint: OPENAI_REALTIME_ORIGIN,
      },
    }),
    ...(config.anthropicKey && {
      anthropic: { ...describe(selectModel(config, 'anthropic')), endpoint: 'https://api.anthropic.com' },
    }),
    ...(chatReady(config) && {
      chat: {
        ...describe(selectModel(config, 'chat')),
        endpoint: config.chatUrl.origin,
        local: loopback && !ollamaCloud,
        ...(ollamaCloud && { ollamaCloud: true }),
      },
    }),
    ...(config.deepseekKey && {
      deepseek: { ...describe(selectModel(config, 'deepseek')), endpoint: 'https://api.deepseek.com' },
    }),
    ...(config.codexEnabled && {
      codex: { ...describe(selectModel(config, 'codex')), endpoint: 'Codex CLI (local)' },
    }),
    endpoint: config.responses.origin,
  }
}
