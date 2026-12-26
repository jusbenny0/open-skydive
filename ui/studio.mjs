import { makeScore } from './ripple.mjs'
import { art, seal } from './moon-art.mjs'

// Requests are limited to local state changes in the practice dialog. No arbitrary selectors,
// desktop input, model calls, microphone access, storage, or HTML derived from free text.
const available = new Set('A4 A5 A8 B2 B6 B9 C1 C4 C5 C6 D2 D7 E3 E8'.split(' '))
const colors = { blue: '#a5d8ff', butter: '#ffec99', pink: '#ffb4cf', mint: '#a1eed0' }
const tracks = ['drums', 'bass', 'rave']
const initial = () => ({
  music: { drums: false, bass: false, rave: false, playing: false },
  poster: { color: 'blue', date: '06.14', sticker: false },
  seats: { chosen: [] },
})

function seating(text) {
  if (/清空|清除|取消(?:已选|这两|全部)|clear|deselect all/i.test(text) && !/换成|换到|instead/i.test(text))
    return { chosen: [] }
  const ids = text.toUpperCase().match(/[A-E][1-9](?!\d)/g)
  if (ids) return ids.every((id) => available.has(id)) ? { chosen: [...new Set(ids)].sort() } : null
  const quantity = text.replace(/row\s*[a-e1-5]\b/g, '')
  const count = /三(?:个|位|张|人|连|座|坐)|3\s*(?:个|位|张|人|连|座|坐)|\b(three|3)\b/.test(quantity)
    ? 3
    : /[两二](?:个|位|张|人|连|座|坐)|2\s*(?:个|位|张|人|连|座|坐)|\b(two|2|pair)\b/.test(quantity)
      ? 2
      : 0
  if (!count) return null
  const row = text.match(
    /第?([一二三四五1-5a-e])排|row\s*([a-e1-5])\b|\b(first|second|third|fourth|fifth) row/,
  )
  let rows = 'ABCDE'
  if (row) {
    const v = row[1] || row[2] || row[3]
    const i = ['first', 'second', 'third', 'fourth', 'fifth'].indexOf(v)
    rows = i >= 0 ? rows[i] : rows['一二三四五'.indexOf(v)] || rows[Number(v) - 1] || v.toUpperCase()
  }
  for (const r of rows)
    for (let n = 1; n <= 10 - count; n++) {
      const chosen = Array.from({ length: count }, (_, i) => r + (n + i))
      if (chosen.every((id) => available.has(id))) return { chosen }
    }
  return null
}

const months = 'january february march april may june july august september october november december'.split(
  ' ',
)
const ordinals =
  'zero first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth twentieth'.split(
    ' ',
  )
function dayNumber(word) {
  if (/^\d+$/.test(word)) return +word
  if (/^[零〇一二两三四五六七八九十]+$/.test(word)) {
    const digits = word
      .replaceAll('两', '二')
      .replaceAll('〇', '零')
      .replace(/[零一二三四五六七八九]/g, (d) => '零一二三四五六七八九'.indexOf(d))
    if (!digits.includes('十')) return +digits
    const [tens, ones, ...extra] = digits.split('十')
    return extra.length ? NaN : Number(tens || 1) * 10 + Number(ones || 0)
  }
  if (word === 'thirtieth') return 30
  const [base, suffix] = word.split(/[- ]/)
  if (!suffix) return ordinals.indexOf(base)
  const digit = ordinals.indexOf(suffix)
  return digit > 0 && digit < 10 ? ({ twenty: 20, thirty: 30 }[base] ?? NaN) + digit : NaN
}

// Use the last date in "from 06.14 to 08.24". Validate before applying any of the edit.
function posterDate(text) {
  const monthPattern = new RegExp(
    '\\b(' +
      months.map((m) => m.slice(0, 3) + '(?:' + m.slice(3) + ')?').join('|') +
      ')\\.?\\s+(?:the\\s+)?(\\d{1,2}(?:st|nd|rd|th)?|(?:twenty[- ]|thirty[- ])?[a-z]+)\\b',
    'g',
  )
  const normalized = text
    .replace(monthPattern, (match, m, d) => {
      const day = dayNumber(d.replace(/^(\d+)(?:st|nd|rd|th)$/, '$1'))
      return day > 0 ? months.findIndex((month) => month.startsWith(m)) + 1 + '/' + day : match
    })
    .replace(
      /([零〇一二两三四五六七八九十\d]{1,3})\s*月\s*([零〇一二两三四五六七八九十\d]{1,3})\s*[日号]?/g,
      (_, m, d) => dayNumber(m) + '/' + dayNumber(d),
    )
  const date = [...normalized.matchAll(/(?<!\d)(\d{1,2})\s*[/.–-]\s*(\d{1,2})(?!\d)/g)].at(-1)
  if (!date) return undefined
  const m = Number(date[1]),
    d = Number(date[2])
  if (!m || m > 12 || !d || d > new Date(Date.UTC(2027, m, 0)).getUTCDate()) return null
  return date
    .slice(1)
    .map((s) => s.padStart(2, '0'))
    .join('.')
}

function poster(text) {
  const next = {}
  // “From yellow to blue” should choose the requested final color.
  for (const [color] of text.matchAll(
    /奶油黄?|黄|粉|蓝|绿|薄荷|\b(?:butter|yellow|cream|pink|rose|blue|mint|green)\b/g,
  )) {
    next.color = /奶油|黄|butter|yellow|cream/.test(color)
      ? 'butter'
      : /粉|pink|rose/.test(color)
        ? 'pink'
        : /蓝|blue/.test(color)
          ? 'blue'
          : 'mint'
  }
  if (/贴纸|贴到|贴上|徽章|all\s*night|sticker|seal|badge/.test(text))
    next.sticker = !/取下|拿掉|撤下|去掉|移开|移除|remove|take off/.test(text)
  const date = posterDate(text)
  if (date === null) return null
  if (date !== undefined) next.date = date
  return Object.keys(next).length ? next : null
}
function music(text) {
  if (/^(暂停|停止|停下|pause|stop|mute)(播放|音乐| music)?$/.test(text)) return { playing: false }
  if (/^(开始|播放|继续|play|resume|start)(播放|音乐| music)?$/.test(text)) return { playing: true }
  const next = {}
  for (const clause of text.split(/[,，。；;]|然后|再把|\bthen\b/)) {
    const on = !/关|去掉|停|移除|拿掉|off|mute|remove|drop the/.test(clause)
    if (/鼓|加点股|drum|percussion|kick/.test(clause)) next.drums = on
    if (/贝[斯司丝]|低音|bass/.test(clause)) next.bass = on
    if (/电音|电子乐|派对|rave|party|edm/.test(clause)) next.rave = on
  }
  return Object.keys(next).length ? { ...next, playing: true } : null
}

export function studioPlan(scene, request) {
  if (!Object.hasOwn(initial(), scene) || typeof request !== 'string' || request.length > 500) return null
  const text = request
    .normalize('NFKC')
    .toLowerCase()
    .trim()
    .replace(/[。.!！]+$/, '')
    .trim()
  if (!text || /别|不要|先不|不用|取消操作|never mind|don't|do not|[?？]/.test(text)) return null
  if (/^(清零|还原|重置|重新开始|reset|start over)$/.test(text)) return { scene, patch: initial()[scene] }
  const target = /选座|连[坐座]|排中间|排正中|座位|清空已选|seats?|\btickets?\b|row\s*[a-e1-5]\b/.test(text)
    ? 'seats'
    : /海报|贴纸|日期|底色|奶油|poster|sticker|all\s*night|butter/.test(text)
      ? 'poster'
      : /鼓|贝[斯司丝]|电音|drum|bass|rave/.test(text)
        ? 'music'
        : scene
  const patch = { seats: seating, poster, music }[target]?.(text)
  return patch ? { scene: target, patch } : null
}

function instrument(score) {
  const ac = new AudioContext()
  const bus = ac.createGain()
  bus.gain.value = 0.57
  bus.connect(ac.destination)
  const now = ac.currentTime + 0.025
  const gains = score.stems.map((pair, i) => {
    const buf = ac.createBuffer(2, pair[0].length, score.rate)
    pair.forEach((v, ch) => buf.copyToChannel(v, ch))
    const source = ac.createBufferSource(),
      gain = ac.createGain()
    source.buffer = buf
    source.loop = true
    source.connect(gain)
    gain.connect(bus)
    gain.gain.value = i === 0 ? 1 : 0
    source.start(now)
    return gain
  })
  return {
    update(state) {
      tracks.forEach((key, i) => gains[i + 1].gain.setTargetAtTime(+state[key], ac.currentTime, 0.009))
      return state.playing ? ac.resume() : ac.suspend()
    },
    step() {
      return Math.floor(Math.max(0, ac.currentTime - now) / score.tick) % 64
    },
    close() {
      ac.close().catch(() => {})
    },
  }
}

export function installStudio({ onChange = () => {} } = {}) {
  const en = !document.documentElement.lang.startsWith('zh')
  const tr = (zh, us) => (en ? us : zh)
  const launch = document.createElement('button')
  launch.id = 'openStudio'
  launch.type = 'button'
  launch.className = 'outline'
  launch.textContent = tr('♫ 夜航现场', '♫ Moon Beat')
  document.querySelector('.intro-actions').prepend(launch)
  const dialog = document.createElement('dialog')
  dialog.id = 'moonStudio'
  dialog.setAttribute('aria-label', 'MOON BEAT')
  const labels = { music: tr('编曲', 'Music'), poster: tr('海报', 'Poster'), seats: tr('选座', 'Seats') }
  const examples = {
    music: en
      ? ['Add drums', 'Bring in the bass', 'Turn on rave mode']
      : ['加一点架子鼓', '让贝斯进来', '打开电音模式'],
    poster: en
      ? ['Butter yellow', 'Move to August 24', 'Add the sticker']
      : ['底色换成奶油黄', '日期改到8月24日', '贴上 ALL NIGHT 贴纸'],
    seats: en
      ? ['Two seats near the front', 'Clear seats', 'Three seats in row C']
      : ['选两个连座，越靠前越好', '清空已选', '三个人坐第三排中间'],
  }
  const palette = {
    blue: tr('天蓝', 'Sky'),
    butter: tr('奶油黄', 'Butter'),
    mint: tr('薄荷绿', 'Mint'),
    pink: tr('桃粉', 'Pink'),
  }
  const subtitle = tr('离线练习', 'Offline practice')
  const title = tr('输入指令或点选示例', 'Type a command or choose an example')
  const micLabel = tr('开始说话', 'Start listening')
  const dateLabel = tr('日期', 'Date')
  const stampLabel = tr('贴纸', 'Sticker')
  // Static markup, original SVG and fixed labels only. Values from the user are assigned via textContent.
  dialog.innerHTML = `
 <div class="mb-top"><div><b>MOON BEAT</b><small>${subtitle}</small></div>
 <div class="mb-tabs">${Object.entries(labels)
   .map(
     ([key, label], i) =>
       `<button data-scene="${key}" id="studio-${key}"><span>0${i + 1}</span>${label}</button>`,
   )
   .join('')}</div>
 <button id="studioClose" aria-label="${tr('关闭', 'Close')}">×</button></div>
 <div class="mb-stage">
 <section id="mbMusic" hidden>
 <div class="mb-machine"><div class="mb-screen">
 <strong>RIPPLE<span>16</span></strong><small>125 BPM</small>
 <button id="studioPlay"></button></div>
 <div class="mb-steps" aria-hidden="true"></div>
 <div class="mb-switches">${['Drums', 'Bass', 'Rave'].map((name, i) => `<button data-track="${tracks[i]}">${name}</button>`).join('')}</div></div>
 </section>
 <section id="mbPoster" hidden>
 <div class="mb-sheet"><div class="mb-art">${art}</div><b id="studioDate"></b><button id="studioSticker" aria-label="${stampLabel}">${seal}</button></div>
 <div class="mb-palette">${Object.keys(colors)
   .map(
     (c) =>
       `<button data-color="${c}" title="${palette[c]}" aria-label="${palette[c]}" style="--paint:${colors[c]}"></button>`,
   )
   .join('')}
 <label class="mb-date">${dateLabel}<input type="text" maxlength="5" id="studioDateInput" aria-label="${dateLabel} (MM.DD)" title="MM.DD" placeholder="MM.DD" autocomplete="off"></label><button id="studioExport">${tr('导出', 'Export')} ↓</button></div>
 </section>
 <section id="mbSeats" hidden>
 <div class="mb-map"><div class="mb-show"><strong>MOON BEAT</strong><span>${tr('舞台', 'STAGE')}</span></div>
 <div class="mb-grid"></div>
 <div class="mb-key"><span>${tr('可选', 'Open')}</span><span>${tr('已选', 'Selected')}</span><span>${tr('已售', 'Sold')}</span></div></div>
 <div class="mb-ticket"><b>${tr('模拟票 · 不会下单', 'Sample ticket · No purchase')}</b><strong id="studioChosen"></strong><span id="studioTotal"></span>
 <button id="studioClear">${tr('清空已选', 'Clear seats')}</button></div>
 </section>
 </div>
 <div class="mb-bottom">
 <div class="mb-line"><output id="studioStatus" aria-live="polite"></output><button id="studioReset">↺ ${tr('重置', 'Reset')}</button></div>
 <form id="studioForm">
 <input id="studioPrompt" aria-label="${title}" maxlength="500" autocomplete="off" spellcheck="false">
 <button hidden type="button" id="studioMic" title="${micLabel}" aria-label="${micLabel}">
 <svg viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" fill="none"><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4"/></svg></button>
 <button type="submit" aria-label="${tr('执行', 'Run')}">↑</button></form>
 <div id="studioIdeas"></div>
 </div>`
  document.body.append(dialog)
  const el = (id) => dialog.querySelector('#' + id)
  const prompt = el('studioPrompt')
  const scenes = { music: el('mbMusic'), poster: el('mbPoster'), seats: el('mbSeats') }
  let enabled = false,
    scene = 'music',
    player,
    score,
    timer
  const data = initial()
  const status = (message) => {
    el('studioStatus').textContent = String(message || '')
  }
  const tabs = [...dialog.querySelectorAll('[data-scene]')]
  const switches = [...dialog.querySelectorAll('[data-track]')]
  const swatches = [...dialog.querySelectorAll('[data-color]')]
  const seats = []
  const board = dialog.querySelector('.mb-grid')
  for (const row of 'ABCDE')
    for (let n = 1; n <= 9; n++) {
      const key = row + n,
        b = document.createElement('button')
      b.dataset.seat = b.textContent = key
      b.disabled = !available.has(key)
      b.onclick = () => {
        const chosen = new Set(data.seats.chosen)
        if (chosen.has(key)) chosen.delete(key)
        else chosen.add(key)
        update({ chosen: [...chosen].sort() })
      }
      seats.push(b)
      board.append(b)
    }
  const cells = []
  const grid = dialog.querySelector('.mb-steps')
  for (const name of ['LEAD', 'KICK', 'HATS', 'SUB', 'SAW']) {
    const label = document.createElement('small')
    label.textContent = name
    grid.append(label)
    for (let n = 0; n < 16; n++) {
      const cell = document.createElement('i')
      cells.push(cell)
      grid.append(cell)
    }
  }
  function paint() {
    const step = player?.step() || 0
    const levels = [true, data.music.drums, data.music.drums, data.music.bass, data.music.rave]
    cells.forEach((cell, i) => {
      const row = Math.floor(i / 16),
        col = i % 16
      const on = levels[row] && score.pads[row][step - (step % 16) + col]
      cell.className = (on ? 'lit' : '') + (data.music.playing && col === step % 16 ? ' now' : '')
    })
  }
  function silence() {
    clearInterval(timer)
    player?.close()
    player = null
    data.music.playing = false
  }
  function audio() {
    clearInterval(timer)
    if (!data.music.playing && !player) return
    const failed = () => {
      silence()
      draw()
      status(tr('请点播放启用声音', 'Press Play to enable audio'))
    }
    try {
      if (!player) player = instrument(score)
      const current = player
      current.update(data.music).catch(() => {
        if (current === player) failed()
      })
      if (data.music.playing) timer = setInterval(paint, 60)
    } catch {
      failed()
    }
  }
  function draw() {
    if (scene === 'music') {
      const m = data.music
      score ??= makeScore()
      scenes.music.classList.toggle('mb-rave', m.rave)
      el('studioPlay').textContent = m.playing ? tr('Ⅱ 暂停', 'Ⅱ Pause') : tr('▶ 播放', '▶ Play')
      el('studioPlay').setAttribute('aria-pressed', String(m.playing))
      for (const b of switches) b.setAttribute('aria-pressed', String(m[b.dataset.track]))
      paint()
      status(
        [
          m.playing ? tr('播放中', 'Playing') : tr('已暂停', 'Paused'),
          'Lead',
          ...switches.filter((b) => m[b.dataset.track]).map((b) => b.textContent),
        ].join(' · '),
      )
    } else if (scene === 'poster') {
      const p = data.poster
      dialog.querySelector('.mb-sheet').style.backgroundColor = colors[p.color]
      el('studioDate').textContent = p.date
      el('studioDateInput').value = p.date
      el('studioSticker').setAttribute('aria-pressed', String(p.sticker))
      for (const b of swatches) b.setAttribute('aria-pressed', String(b.dataset.color === p.color))
      status(
        [
          palette[p.color],
          p.date,
          p.sticker
            ? tr('贴纸已贴上', 'Sticker on')
            : tr('点贴纸贴到唱片上', 'Tap sticker to place on record'),
        ].join(' · '),
      )
    } else {
      const { chosen } = data.seats
      for (const b of seats) b.setAttribute('aria-pressed', String(chosen.includes(b.dataset.seat)))
      el('studioChosen').textContent = chosen.join('  ') || tr('待选座', 'No seats')
      el('studioTotal').textContent = '¥ ' + (380 * chosen.length).toLocaleString('en-US')
      el('studioClear').disabled = !chosen.length
      status(
        tr('已选 ' + chosen.length + ' 席 · 模拟票价 ¥380 / 席', chosen.length + ' selected · ¥380 per seat'),
      )
    }
  }
  function update(patch) {
    Object.assign(data[scene], patch)
    draw()
    if (scene === 'music') audio()
  }
  function select(key) {
    if (scene === 'music' && key !== scene) silence()
    scene = key
    dialog.dataset.scene = key
    for (const [name, node] of Object.entries(scenes)) node.hidden = scene !== name
    for (const tab of tabs) tab.setAttribute('aria-pressed', String(tab.dataset.scene === key))
    el('studioIdeas').replaceChildren(
      ...examples[key].map((text) => {
        const btn = document.createElement('button')
        btn.textContent = text
        btn.onclick = () => submit(text)
        return btn
      }),
    )
    prompt.placeholder = tr('试试“' + examples[key][0] + '”', 'Try “' + examples[key][0] + '”')
    draw()
  }
  function submit(text) {
    if (!dialog.open) return false
    const plan = studioPlan(scene, text)
    if (!plan) {
      status(tr('无法执行，请检查指令或试试下方示例', 'Check your request or try an example below'))
      return true
    }
    if (scene !== plan.scene) select(plan.scene)
    if (scene === 'music' && Object.hasOwn(plan.patch, 'drums') && !plan.patch.playing) silence()
    update(plan.patch)
    return true
  }
  function open(key = 'music') {
    if (!enabled || !Object.hasOwn(scenes, key)) return
    select(key)
    if (!dialog.open) {
      dialog.showModal()
      onChange(true)
    }
  }
  function close() {
    if (!dialog.open) return
    silence()
    dialog.close()
    prompt.value = ''
    onChange(false)
  }
  launch.onclick = () => open()
  dialog.oncancel = (event) => {
    event.preventDefault()
    close()
  }
  el('studioClose').onclick = close
  el('studioReset').onclick = () => {
    if (scene === 'music') silence()
    prompt.value = ''
    update(initial()[scene])
  }
  el('studioClear').onclick = () => update({ chosen: [] })
  el('studioSticker').onclick = () => update({ sticker: !data.poster.sticker })
  const dateField = el('studioDateInput')
  dateField.onchange = () => {
    const raw = dateField.value.normalize('NFKC').trim()
    const date = /^\d{1,2}[./-]\d{1,2}$/.test(raw) && posterDate(raw)
    if (date) update({ date })
    else {
      dateField.value = data.poster.date
      status(tr('请使用有效日期，例如 08.24', 'Use a valid date, e.g. 08.24'))
    }
  }
  dateField.onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      dateField.blur()
    }
  }
  el('studioPlay').onclick = () => update({ playing: !data.music.playing })
  for (const b of switches)
    b.onclick = () => update({ [b.dataset.track]: !data.music[b.dataset.track], playing: true })
  for (const b of swatches) b.onclick = () => update({ color: b.dataset.color })
  for (const b of tabs) b.onclick = () => select(b.dataset.scene)
  el('studioForm').onsubmit = (e) => {
    e.preventDefault()
    if (!prompt.value.trim()) return
    submit(prompt.value)
    prompt.value = ''
  }
  return {
    open,
    close,
    submit,
    status,
    get active() {
      return dialog.open
    },
    get poster() {
      const { color, date, sticker } = data.poster
      return { color: colors[color], date, sticker }
    },
    enable(value) {
      enabled = !!value
      launch.hidden = !enabled
      if (!enabled) close()
    },
    setMic(visible, on) {
      const button = el('studioMic')
      button.hidden = !visible
      button.setAttribute('aria-pressed', String(!!on))
      button.title = on ? tr('停止聆听', 'Stop listening') : micLabel
      button.setAttribute('aria-label', button.title)
    },
  }
}
