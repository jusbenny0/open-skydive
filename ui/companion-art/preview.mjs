import { mountCompanionPreview } from '../companion.mjs'

const params = new URLSearchParams(globalThis.location?.search || '')
const lang = params.get('lang') || 'zh'
const theme = params.get('theme') || 'system'
const state = params.get('state') || 'idle'

const root = document.getElementById('root')
const preview = mountCompanionPreview(root, {
  lang,
  state,
  config: { theme },
})

globalThis.__companionPreview = preview
document.body.dataset.ready = 'yes'
