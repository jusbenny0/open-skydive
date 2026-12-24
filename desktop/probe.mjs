import { createHash, randomBytes } from 'node:crypto'
import https from 'node:https'
import { draftConfig, qwenDraft } from './setup.mjs'
import { liveOptions } from './live/index.mjs'
import { selectModel } from './config.mjs'
import { ANTHROPIC_URL, anthropicOutputOptions } from './anthropic.mjs'
import { isDeepSeekVisionModel } from './chat-vision.mjs'
import { probeCodex } from './codex-planner.mjs'
import { extractGeminiText, geminiEndpoint, geminiThinkingConfig } from './gemini-vision.mjs'

// A blue square on a light background, generated for the probe.
const testImageData =
  'iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAIAAABt+uBvAAAAn0lEQVR42u3cQQ0AIAwEwfOGfyn8CeGBg/6bTrIKRsDm3KeiIAAECBAgQIAAARIgQIAAAQI0HChrtw4QIECAAAECBAgQIECAAAECBAgQIECAAAECBAgQIECAAAECBAgQIECAAAECBAgQIECAAAECBAgQIECAAAECBAgQIECAAAECBAgQIECAAAGaCGSwJECAAAECBAgQIAECBAgQIECt+zccnITkRDBVAAAAAElFTkSuQmCC'
export const testImage = 'data:image/png;base64,' + testImageData

const imagePrompt = 'What color is the square? Reply in JSON as {"color":"one lowercase English word"}.'

function imageResult(text) {
  if (typeof text !== 'string' || !text.trim()) return 'invalid'
  try {
    return JSON.parse(text)?.color === 'blue' ? 'vision' : 'invalid'
  } catch {
    return 'invalid'
  }
}

// Only constant result codes may cross IPC. Never echo a server body, URL or network error.
function failure(status, imageProbe) {
  if (imageProbe) {
    if (status === 401) return 'key'
    if (status === 403) return 'permission'
    if (status === 404) return 'unavailableModel'
    if (status === 400 || status === 422) return 'visionRequest'
  }
  if (status === 401 || status === 403) return 'access'
  if (status === 402 || status === 429) return 'quota'
  if (status >= 500) return 'service'
  return 'model'
}

async function readBoundedJson(body, limit = 65536) {
  if (!body) return null
  let size = 0
  let tooLarge = false
  const chunks = []
  for await (const chunk of body) {
    size += chunk.byteLength
    if (size > limit) {
      tooLarge = true
      break
    }
    chunks.push(chunk)
  }
  if (tooLarge) {
    await body.cancel?.()
    return null
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    return null
  }
}

async function geminiFailure(res) {
  if (res.status === 400 && res.body) {
    const err = await readBoundedJson(res.body, 8192)
    const msg = String(err?.error?.message ?? '')
    const details = Array.isArray(err?.error?.details) ? err.error.details : []
    if (
      /api key not valid|invalid api key/i.test(msg) ||
      details.some((d) => d?.reason === 'API_KEY_INVALID')
    ) {
      return 'key'
    }
    return 'visionRequest'
  }
  await res.body?.cancel?.()
  return failure(res.status, true)
}

async function checkConnection(config, signal, send, { openai, gemini, customChat, customResponses, localChat }) {
  const deepseek = !!config.deepseekKey
  const isGemini = Boolean(gemini || config.geminiKey)
  const anthropic = !!config.anthropicKey
  const chatApi = !!config.chatUrl
  const visionChat = customChat || localChat
  const { model, textOnly } = deepseek
    ? selectModel(config, 'deepseek')
    : isGemini
      ? selectModel(config, 'gemini')
      : anthropic
        ? selectModel(config, 'anthropic')
        : chatApi
          ? selectModel(config, 'chat')
          : config
  const responsesVision = openai || customResponses
  const chat = !responsesVision && !isGemini && (deepseek || chatApi || textOnly)
  const endpoint = deepseek
    ? new URL('https://api.deepseek.com/chat/completions')
    : isGemini
      ? geminiEndpoint(model, false)
      : anthropic
        ? new URL(ANTHROPIC_URL)
        : chatApi
          ? new URL(config.chatUrl)
          : new URL(config.responses)
  if (chat && !deepseek && !isGemini && !anthropic && !chatApi) {
    endpoint.pathname = endpoint.pathname.replace(/responses$/, 'chat/completions')
  }
  const prompt = 'Reply with OK.'
  let body
  if (responsesVision) {
    body = {
      model,
      ...(config.effort ? { reasoning: { effort: config.effort } } : {}),
      store: false,
      text: { format: { type: 'json_object' } },
      max_output_tokens: 512,
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: imagePrompt },
            { type: 'input_image', image_url: testImage },
          ],
        },
      ],
    }
  } else if (deepseek) {
    body = {
      model,
      thinking: { type: 'disabled' },
      temperature: 0,
      max_tokens: 128,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: imagePrompt },
            { type: 'image_url', image_url: { url: testImage, detail: 'original' } },
          ],
        },
      ],
    }
  } else if (isGemini) {
    const thinkingConfig = geminiThinkingConfig(model, { minimal: true })
    body = {
      contents: [
        {
          role: 'user',
          parts: [
            { text: imagePrompt },
            { inlineData: { mimeType: 'image/png', data: testImageData } },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 2048,
        responseMimeType: 'application/json',
        ...(thinkingConfig ? { thinkingConfig } : {}),
      },
    }
  } else if (visionChat) {
    const deepseekChat = isDeepSeekVisionModel(model)
    body = {
      model,
      temperature: 0,
      max_tokens: 512,
      ...(deepseekChat ? { thinking: { type: 'disabled' }, reasoning_effort: 'none' } : {}),
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: imagePrompt },
            { type: 'image_url', image_url: { url: testImage } },
          ],
        },
      ],
    }
  } else if (anthropic) {
    body = { model, ...anthropicOutputOptions(model, 16, 1024), messages: [{ role: 'user', content: prompt }] }
  } else if (chat) {
    body = {
      model,
      messages: [{ role: 'user', content: prompt }],
      ...(textOnly ? { thinking: { type: 'disabled' }, reasoning_effort: 'none' } : {}),
      max_tokens: 16,
    }
  } else {
    body = { model, input: prompt, max_output_tokens: 128, store: false }
  }
  const headers = { 'Content-Type': 'application/json' }
  if (isGemini) {
    headers['x-goog-api-key'] = config.geminiKey
  } else if (anthropic) {
    headers['x-api-key'] = config.anthropicKey
    headers['anthropic-version'] = '2023-06-01'
  } else {
    const bearer = config.deepseekKey || config.chatKey || config.token
    if (bearer) headers.Authorization = 'Bearer ' + bearer
  }
  let res = await send(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    redirect: 'error',
    signal,
  })
  if (
    !res.ok &&
    (res.status === 400 || res.status === 422) &&
    (visionChat || textOnly) &&
    (body.thinking || body.reasoning_effort)
  ) {
    await res.body?.cancel?.()
    const fallback = { ...body }
    delete fallback.thinking
    delete fallback.reasoning_effort
    res = await send(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(fallback),
      redirect: 'error',
      signal,
    })
  }
  if (!res.ok) {
    if (isGemini) return await geminiFailure(res)
    await res.body?.cancel()
    return failure(res.status, responsesVision || deepseek || visionChat)
  }
  // A custom endpoint may serve a login page or an unbounded stream.
  const result = await readBoundedJson(res.body)
  if (!result) return 'invalid'
  const nonempty = (value) => typeof value === 'string' && value.trim().length > 0
  if (responsesVision) {
    if (result?.status !== 'completed' || !Array.isArray(result.output)) return 'invalid'
    const text = result.output
      .filter((item) => item?.type === 'message' && Array.isArray(item.content))
      .flatMap((item) => item.content)
      .findLast((part) => part?.type === 'output_text' && nonempty(part.text))?.text
    const cleaned =
      !openai && typeof text === 'string'
        ? text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
        : text
    return imageResult(cleaned)
  }
  if (isGemini) {
    let text
    try {
      text = extractGeminiText(result)
    } catch {
      return 'invalid'
    }
    return imageResult(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''))
  }
  const choice = result?.choices?.[0]
  if (deepseek) {
    return choice?.finish_reason === 'stop' && !choice.message?.refusal
      ? imageResult(choice.message?.content)
      : 'invalid'
  }
  const chatContent = choice?.message?.content
  const chatText = Array.isArray(chatContent)
    ? chatContent
        .filter((b) => b?.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('')
    : chatContent
  const completedChat =
    (choice?.finish_reason === 'stop' || choice?.finish_reason === 'end_turn' || (chatApi && !choice?.finish_reason)) &&
    nonempty(chatText)
  if (visionChat) {
    if (!completedChat || choice?.message?.refusal) return 'invalid'
    const verdict = imageResult(chatText.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''))
    return localChat && verdict === 'invalid' ? 'notVision' : verdict
  }
  const completed = anthropic
    ? Array.isArray(result?.content) && result.content.some((b) => b?.type === 'text' && nonempty(b.text))
    : chat
      ? completedChat
      : result?.status === 'completed' &&
        Array.isArray(result.output) &&
        result.output.some(
          (item) =>
            item?.type === 'message' &&
            Array.isArray(item.content) &&
            item.content.some((part) => part?.type === 'output_text' && nonempty(part.text)),
        )
  return completed ? 'text' : 'invalid'
}

// Node's WebSocket hides HTTP rejection codes. Check just the authenticated upgrade,
// without following redirects, starting Live or sending frames or tools.
export async function probeQwenConnection(input, current, { send = https.get, timeout = 12000 } = {}) {
  let qwenLive
  try {
    qwenLive = input === undefined ? current : qwenDraft(input).config
  } catch (error) {
    return error.message === 'key' ? 'key' : 'destination'
  }
  if (!qwenLive) return 'key'
  const { endpoint, apiKey, protocol } = liveOptions({ qwenLive }, { provider: 'qwen', inputMode: 'text' })
  const nonce = randomBytes(16).toString('base64')
  const accept = createHash('sha1').update(nonce + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  const headers = {
    ...protocol.headers(apiKey),
    Connection: 'Upgrade',
    Upgrade: 'websocket',
    'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': nonce,
  }
  return new Promise((resolve) => {
    const request = send(endpoint.replace(/^wss:/, 'https:'), { headers, signal: AbortSignal.timeout(timeout) })
    request.on('error', () => resolve('network'))
    request.once('response', (res) => {
      res.destroy()
      if (res.statusCode === 401 || res.statusCode === 403) return resolve('key')
      if (res.statusCode === 400 || res.statusCode === 404) return resolve('destination')
      resolve('network')
    })
    request.once('upgrade', (res, socket) => {
      socket.destroy()
      const valid = res.statusCode === 101 && res.headers.upgrade?.toLowerCase() === 'websocket' &&
        res.headers['sec-websocket-accept'] === accept
      resolve(valid ? 'ok' : 'network')
    })
  }).catch(() => 'network')
}

// Validate the draft without accessing a saved connection, desktop, history, or microphone.
export async function probeConnection(input, { send = fetch, timeout, codex } = {}) {
  const config = draftConfig(input)
  if (input.provider === 'codex') {
    return await probeCodex({
      model: config.codexModel,
      effort: config.codexEffort,
      image: testImage,
      timeout: timeout ?? 30000,
      ...codex,
    })
  }
  const openai = input.provider === 'openai'
  const gemini = input.provider === 'gemini'
  const localChat = input.provider === 'ollama' || input.provider === 'lmstudio'
  const customChat = input.provider === 'nvidia' || (input.provider === 'proxy' && input.protocol === 'chat')
  const customResponses = input.provider === 'proxy' && !customChat && !config.textOnly
  const controller = new AbortController()
  const { signal } = controller
  const timer = setTimeout(
    () => controller.abort(),
    timeout ?? (openai || gemini || customChat || customResponses || localChat ? 30000 : 12000),
  )
  try {
    return await checkConnection(config, signal, send, { openai, gemini, customChat, customResponses, localChat })
  } catch {
    if (signal.aborted) return 'timeout'
    return 'network'
  } finally {
    clearTimeout(timer)
  }
}
