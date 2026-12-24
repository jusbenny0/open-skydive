import { parseResult } from '../src/actions.mjs'
import { DEFAULT_ANTHROPIC_MODEL } from '../src/anthropic-models.mjs'
import { plannerInstructions, requestText } from './vision.mjs'
import { planDeadline, requestPlan, StreamError } from './action-stream.mjs'

export const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages'
// These models use adaptive thinking by default, drawing from the same
// max_tokens budget as the visible answer.
export function anthropicOutputOptions(model, maxTokens, thinkingHeadroom) {
  const adaptiveByDefault =
    /^claude-(?:opus|sonnet|haiku|fable|mythos)-5(?:-|$)/.test(model) || model === 'claude-mythos-preview'
  return adaptiveByDefault
    ? { max_tokens: maxTokens + thinkingHeadroom, output_config: { effort: 'low' } }
    : { max_tokens: maxTokens }
}

function splitImage(image) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+=*)$/.exec(String(image || ''))
  if (!m) throw Error('Anthropic 截图无效')
  return { media_type: m[1], data: m[2] }
}

// Native Anthropic Messages API vision planner.
export async function planAnthropic(provider, task, image, signal, send = fetch) {
  signal?.throwIfAborted()
  const key = provider?.anthropicKey?.trim()
  if (!key) throw Error('未配置 Anthropic API 密钥')
  const { media_type, data: imgData } = splitImage(image)
  const model = provider.model || DEFAULT_ANTHROPIC_MODEL
  // Only these active models accept temperature: 0 without thinking on API 2023-06-01.
  const supportsLowTemperature = /^claude-(?:(?:sonnet|opus)-4-6|(?:haiku|opus)-4-5)(?:-\d{8})?$/.test(model)
  const body = {
    model,
    ...anthropicOutputOptions(model, 1400, 16000),
    ...(supportsLowTemperature ? { temperature: 0 } : {}),
    system: plannerInstructions(task),
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: requestText(task) },
          { type: 'image', source: { type: 'base64', media_type, data: imgData } },
        ],
      },
    ],
  }
  const { signal: combined, expiresAt } = planDeadline(signal)
  let res, data, axContext
  try {
    const request = (options) =>
      send(ANTHROPIC_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({ ...body, ...options }),
        redirect: 'error',
        signal: combined,
      })
    ;({ res, data, axContext } = await requestPlan(task, combined, request, { protocol: 'anthropic', expiresAt }))
  } catch (e) {
    signal?.throwIfAborted()
    if (e?.message === '无障碍观测已失效') throw e
    if (e instanceof StreamError) throw Error(e.message)
    throw Error(e.name === 'TimeoutError' ? 'Anthropic 45 秒内没有响应' : 'Anthropic 连接失败或响应无效')
  }
  signal?.throwIfAborted()
  if (!res.ok) throw Error('Anthropic 请求失败 (HTTP ' + res.status + ')，请检查密钥、权限和额度')
  if (data?.stop_reason && !['end_turn', 'stop_sequence'].includes(data.stop_reason)) {
    throw Error('Anthropic 没有完成响应，已停止')
  }
  const text = Array.isArray(data?.content)
    ? data.content
        .filter((b) => b?.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('')
    : ''
  if (!text.trim()) throw Error('Anthropic 没有完成响应，已停止')
  return parseResult(text, task.controls, axContext)
}
