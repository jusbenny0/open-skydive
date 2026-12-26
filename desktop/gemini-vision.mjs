import { parseResult } from '../src/actions.mjs'
import { plannerInstructions, requestText, withScreenshotCoordinates } from './vision.mjs'
import { planDeadline, requestPlan, StreamError } from './action-stream.mjs'

export const GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com'
export const DEFAULT_GEMINI_MODEL = 'gemini-helium'
export const GEMINI_SAFETY_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
])

export function normalizeGeminiModel(value, key) {
  const raw = typeof value === 'string' ? value.trim().replace(/^models\//i, '') : ''
  if (!raw || raw === key || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(raw)) throw Error('Gemini 模型名称无效')
  return raw
}

export function isGemini25Flash(model) {
  return /^gemini-2\.5-flash(?:-|$)/i.test(String(model || '').trim().replace(/^models\//i, ''))
}

export function geminiThinkingConfig(model, { minimal = false } = {}) {
  const name = String(model || '').trim().replace(/^models\//i, '')
  if (isGemini25Flash(name)) return minimal ? { thinkingBudget: 0 } : null
  if (/^gemini-helium(?:-|$)/i.test(name)) return { thinkingLevel: minimal ? 'MINIMAL' : 'LOW' }
  if (/^gemini-4-(?:hydrogen|neon|carbon)(?:-|$)/i.test(name)) return { thinkingLevel: 'LOW' }
  return null
}

export function geminiEndpoint(model, stream = false) {
  const safe = normalizeGeminiModel(model)
  return new URL(
    `/v1beta/models/${encodeURIComponent(safe)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`,
    GEMINI_ORIGIN,
  )
}

function splitImage(image) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+=*)$/.exec(String(image || ''))
  if (!m) throw Error('Gemini 截图无效')
  return { mimeType: m[1], data: m[2] }
}

export function extractGeminiText(data) {
  if (data?.promptFeedback?.blockReason) {
    throw Error('Gemini 响应被安全策略拦截，已停止')
  }
  const candidate = Array.isArray(data?.candidates) && data.candidates.length === 1 ? data.candidates[0] : null
  if (!candidate) throw Error('Gemini 没有完成响应，已停止')
  const reason = candidate.finishReason
  if (GEMINI_SAFETY_REASONS.has(reason)) {
    throw Error('Gemini 响应被安全策略拦截，已停止')
  }
  if (reason !== 'STOP') {
    throw Error('Gemini 没有完成响应，已停止')
  }
  const parts = candidate.content?.parts
  if (!Array.isArray(parts)) throw Error('Gemini 没有完成响应，已停止')
  let text = ''
  for (const part of parts) {
    if (!part || typeof part !== 'object') throw Error('Gemini 没有完成响应，已停止')
    if (part.functionCall || part.executableCode || part.codeExecutionResult) {
      throw Error('Gemini 没有完成响应，已停止')
    }
    if (part.thought === true) continue
    if (typeof part.text === 'string') text += part.text
  }
  if (!text.trim()) throw Error('Gemini 没有完成响应，已停止')
  return text
}

// Native Google Gemini API vision planner. Uses x-goog-api-key header so
// credentials never appear in URLs, query parameters or request logs.
export async function planGemini(provider, task, image, signal, send = fetch) {
  signal?.throwIfAborted()
  const key = provider?.geminiKey?.trim()
  if (!key) throw Error('未配置 Gemini API 密钥')
  const model = normalizeGeminiModel(provider.model === undefined ? DEFAULT_GEMINI_MODEL : provider.model, key)
  const { mimeType, data: imgData } = splitImage(image)
  const shortReview = Boolean(task.reviewing || task.verifyingGoal)
  const effortResolution = task.effortResolution ?? null
  const effortThinking = effortResolution
    ? effortResolution.supported && effortResolution.applied && effortResolution.params?.thinkingConfig
      ? effortResolution.params.thinkingConfig
      : null
    : geminiThinkingConfig(model, { minimal: shortReview })
  const body = {
    systemInstruction: {
      parts: [{ text: withScreenshotCoordinates(plannerInstructions(task), task.screenshotSize) }],
    },
    contents: [
      {
        role: 'user',
        parts: [
          { text: requestText(task) },
          { inlineData: { mimeType, data: imgData } },
        ],
      },
    ],
    generationConfig: {
      temperature: 0,
      maxOutputTokens: shortReview ? 2048 : 4096,
      responseMimeType: 'application/json',
      ...(effortThinking ? { thinkingConfig: effortThinking } : {}),
    },
  }
  const { signal: combined, expiresAt } = planDeadline(
    signal,
    Number.isFinite(effortResolution?.timeoutMs) ? effortResolution.timeoutMs : 45000,
  )
  let res, data, axContext
  const sendRequest = async () => {
    const request = (options) =>
      send(geminiEndpoint(model, options?.stream === true).href, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': key,
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: combined,
      })
    return requestPlan(task, combined, request, { protocol: 'gemini', expiresAt })
  }
  try {
    ;({ res, data, axContext } = await sendRequest())
    if (
      !res.ok &&
      (res.status === 400 || res.status === 422) &&
      effortResolution?.applied &&
      body.generationConfig.thinkingConfig
    ) {
      delete body.generationConfig.thinkingConfig
      ;({ res, data, axContext } = await sendRequest())
    }
  } catch (e) {
    signal?.throwIfAborted()
    if (e?.message === '无障碍观测已失效') throw e
    if (e instanceof StreamError) throw Error(e.message)
    throw Error(e.name === 'TimeoutError' ? 'Gemini 45 秒内没有响应' : 'Gemini 连接失败或响应无效')
  }
  signal?.throwIfAborted()
  if (!res.ok) throw Error('Gemini 请求失败 (HTTP ' + res.status + ')，请检查密钥、权限和额度')
  const text = extractGeminiText(data)
  return parseResult(text, task.controls, axContext)
}
