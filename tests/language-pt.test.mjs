import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ptBR } from '../ui/pt-br.mjs'
import { buildTrayMenuTemplate } from '../desktop/tray.mjs'
import { detectTextLanguage, pickOfflineVoice, summarizeStateForSpeech, LocalTts } from '../desktop/tts.mjs'
import { planLocal } from '../src/local.mjs'

const GLOBALS = ['location', 'localStorage', 'navigator', 'document', 'NodeFilter', 'window']

async function withLanguage({ search = '', saved = null, navigator = 'en-US' }, run) {
  const previous = GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
  const store = new Map(saved ? [['language', saved]] : [])
  const picker = {}
  const page = { reloads: 0, saved: () => store.get('language'), picker }
  const define = (name, value) => Object.defineProperty(globalThis, name, { configurable: true, value })
  define('location', { search, href: 'http://localhost/' + search, reload: () => page.reloads++ })
  define('localStorage', { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) })
  define('navigator', { language: navigator })
  define('window', {})
  define('NodeFilter', { SHOW_TEXT: 4 })
  define('document', {
    documentElement: {},
    createTreeWalker: () => ({ nextNode: () => false }),
    querySelectorAll: () => [],
    getElementById: () => picker,
  })
  try {
    page.html = globalThis.document.documentElement
    return await run(await import(`../ui/language.mjs?pt-test=${Math.random()}`), page)
  } finally {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete globalThis[name]
    }
  }
}

test('pt-BR is selected from the URL, the saved choice and the system language', async () => {
  for (const options of [{ search: '?lang=pt-BR' }, { search: '?lang=pt' }, { saved: 'pt' }, { navigator: 'pt-BR' }]) {
    await withLanguage(options, ({ lang, en, es }) => {
      assert.deepEqual([lang, en, es], ['pt', true, false], JSON.stringify(options))
    })
  }
  await withLanguage({ saved: 'en', navigator: 'pt-BR' }, ({ lang }) => assert.equal(lang, 'en'))
})

test('pt-BR translates copy from t(), pick() and connection messages', async () => {
  await withLanguage({ search: '?lang=pt-BR' }, ({ t, pick, connectionMessage, probeMessage }) => {
    assert.equal(t('正在聆听…'), 'Ouvindo…')
    assert.equal(t('Type a command…'), 'Digite um comando…')
    assert.equal(t('点击 100,200'), 'Clicar 100,200')
    assert.equal(t('预演：点击 100,200'), 'Simulação: Clicar 100,200')
    assert.equal(
      t('DeepSeek 请求失败 (HTTP 401)'),
      'A solicitação ao DeepSeek falhou (HTTP 401). Verifique a chave de API, o acesso e a cota.',
    )
    assert.equal(pick('Step history', '步骤回看', 'Historial de pasos'), 'Histórico de etapas')
    assert.equal(connectionMessage('Enter a valid API key.'), 'Informe uma chave de API válida.')
    assert.equal(probeMessage('key'), 'O provedor recusou esta chave. Cole uma chave de API válida.')
  })
})

test('pt-BR translates strings that reach pick() already formatted', async () => {
  await withLanguage({ search: '?lang=pt-BR' }, async ({ pick }) => {
    assert.equal(pick('Step 3  ·  ', '第 3 步  ·  ', 'Paso 3  ·  '), 'Etapa 3  ·  ')
    assert.equal(pick('Display 2', '显示器 2', 'Pantalla 2'), 'Tela 2')
    assert.equal(pick('1 step', '1 步', '1 paso'), '1 etapa')
    assert.equal(pick('12 steps', '12 步', '12 pasos'), '12 etapas')
    assert.equal(pick('Send this key to https://a.example/$&', '', ''), 'Enviar esta chave para https://a.example/$&')
    assert.equal(pick('Display two', '显示器', 'Pantalla'), 'Display two')
  })
})

test('pt-BR shows English for a missing translation and never Chinese', async () => {
  await withLanguage({ search: '?lang=pt-BR' }, ({ t, pick }) => {
    assert.equal(pick('Not translated yet', '尚未翻译', 'Sin traducir'), 'Not translated yet')
    assert.equal(pick('constructor', '构造', 'constructor'), 'constructor')
    assert.equal(t('把配色换成日落'), 'Use sunset')
    // Text from a model is not rewritten by the patterns.
    assert.equal(t('Full speed ahead'), 'Full speed ahead')
  })
})

test('the language picker selects any locale directly and only reloads for a change', async () => {
  const locales = { en: 'en', es: 'es-419', pt: 'pt-BR', zh: 'zh-CN' }
  for (const [current, locale] of Object.entries(locales)) {
    for (const next of [...Object.keys(locales), 'unknown']) {
      await withLanguage({ saved: current }, ({ localize }, page) => {
        localize()
        assert.equal(page.html.lang, locale)
        assert.equal(page.picker.value, current)
        assert.ok(page.picker.ariaLabel)
        page.picker.value = next
        page.picker.onchange()
        const changed = next !== current && next in locales
        assert.equal(page.saved(), changed ? next : current)
        assert.equal(page.reloads, changed ? 1 : 0)
      })
    }
  }
})

test('desktop language change uses only the host reload', async () => {
  await withLanguage({ saved: 'en' }, ({ localize }, page) => {
    const calls = []
    window.sky = { call: name => calls.push(name) }
    localize()
    page.picker.value = 'zh'
    page.picker.onchange()
    assert.deepEqual(calls, ['reloadLanguage'])
    assert.equal(page.saved(), 'zh')
    assert.equal(page.reloads, 0)
  })
})

test('pt-BR covers the interface copy except practice canvas commands', () => {
  const source = readFileSync(new URL('../ui/language.mjs', import.meta.url), 'utf8')
  const block = source.match(/const translations = \{([\s\S]*?)\r?\n\}/)
  const english = Object.values(new Function('return {' + block[1] + '\n}')())
  const missing = [...new Set(english)].filter((text) => !Object.hasOwn(ptBR, text)).sort()
  assert.deepEqual(missing, [
    'Change title',
    'Change title to Cloud Nine',
    'Change title to Golden Hour',
    'Change title to Pine Trails',
    'Circle Favorite',
    'Use forest',
    'Use sunset',
  ])
  const names = (text) => (text.match(/\{\w+\}/g) ?? []).sort()
  for (const [text, translation] of Object.entries(ptBR)) assert.deepEqual(names(translation), names(text), text)
})

test('the practice demo still runs all three steps in pt-BR', async () => {
  await withLanguage({ search: '?lang=pt-BR' }, ({ t, pick }) => {
    const prompt = [t('把配色换成日落'), t('把标题改成 Golden Hour'), t('圈出收藏按钮')].join(pick(' then ', '，然后', ' y luego '))
    const anchors = { dusk: { x: 120, y: 120 }, title: { x: 300, y: 200 }, star: { x: 420, y: 120 } }
    assert.deepEqual(
      planLocal(prompt, anchors).map((action) => action.name),
      ['click', 'click', 'key', 'type', 'mark', 'done'],
    )
  })
})

test('tray and spoken status use Portuguese instead of falling back to Chinese', () => {
  const labels = buildTrayMenuTemplate({ en: 'pt', visible: true, listening: false }).map((item) => item.label)
  assert.ok(labels.includes('Ocultar na bandeja'))
  assert.ok(labels.includes('Parada de emergência'))

  const tts = new LocalTts({ platform: 'linux' })
  tts.setLanguage('pt')
  assert.equal(tts.language, 'pt')
  const spoken = summarizeStateForSpeech({ phase: 'review' }, { lang: tts.language })
  assert.equal(spoken, 'Confirme a ação.')
  assert.equal(detectTextLanguage(spoken, tts.language), 'pt')
  const voices = [
    { name: 'en-US', locale: 'en-US', lang: 'en', novelty: false },
    { name: 'pt-PT', locale: 'pt-PT', lang: 'pt', novelty: false },
    { name: 'pt-BR', locale: 'pt-BR', lang: 'pt', novelty: false },
  ]
  assert.equal(pickOfflineVoice(voices, 'pt').locale, 'pt-BR')
})
