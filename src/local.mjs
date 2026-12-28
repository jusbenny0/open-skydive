// Deterministic commands for offline use. No eval, OS shell or arbitrary key codes.
import { action } from './actions.mjs'

const point = /(-?\d+)\s*[,， ]\s*(-?\d+)/g
const themes = [
  ['dusk', /日落|夕阳|橙|晚霞|黄昏|sunset|dusk|orange|atardecer|ocaso|naranja/i],
  ['sea', /海蓝|天空|蓝色|蓝天|清晨|blue|ocean|sea|cielo|oc[eé]ano|azul|(?<![\p{L}\p{N}_])mar(?![\p{L}\p{N}_])/iu],
  ['forest', /森林|松林|绿色|松绿|绿意|forest|green|bosque|verde/i],
]

const shortcuts = [
  [/^(?:new tab|open a new tab|nueva pesta[nñ]a|abrir (?:una )?nueva pesta[nñ]a|abr[ií] (?:una )?nueva pesta[nñ]a|(?:新建(?:一个)?|打开(?:一个)?新)标签页|নতুন ট্যাব(?: খুলুন)?|नया टैब(?: खोलें| खोलो)?)$/i, 'primary+t'],
  [/^(?:(?:go to (?:the )?)?next tab|pesta[nñ]a siguiente|siguiente pesta[nñ]a|(?:切换到)?下一个标签页|পরের ট্যাব|अगला टैब)$/i, 'primary+tab'],
  [/^(?:(?:go to (?:the )?)?previous tab|pesta[nñ]a anterior|anterior pesta[nñ]a|(?:切换到)?上一个标签页|আগের ট্যাব|पिछला टैब)$/i, 'primary+shift+tab'],
  [/^(?:reopen (?:closed )?tab|reabrir pesta[nñ]a|reabr[ií] (?:la )?pesta[nñ]a|恢复标签页)$/i, 'primary+shift+t'],
  [/^(?:bold(?: the selection)?|negrita|加粗)$/i, 'primary+b'],
  [/^(?:italic|cursiva|斜体)$/i, 'primary+i'],
  [/^(?:underline|subrayado|下划线)$/i, 'primary+u'],
  [/^(?:select all|seleccionar todo|seleccion[aá] todo|全选|সব (?:নির্বাচন|সিলেক্ট) করুন|(?:सब|सभी) (?:चुनें|सेलेक्ट करें))$/i, 'primary+a'],
  [/^(?:undo|deshacer|deshac[eé]|撤销|আন্ডু|পূর্বাবস্থায় ফেরান|अनडू|अंडू|पूर्ववत करें)$/i, 'primary+z'],
  [/^(?:redo|rehacer|rehac[eé]|重做|রিডু|रीडू)$/i, 'primary+shift+z'],
  [
    /^(?:find(?: on (?:this |the )?page)?|search (?:this |the )?page|buscar(?: en (?:esta |la )?p[aá]gina)?|busc[aá](?: en (?:esta |la )?p[aá]gina)?|查找|(?:在)?(?:本页|网页|页面)内?查找|(?:পৃষ্ঠায়|পেজে) খুঁজুন|(?:पेज|पृष्ठ) में खोजें)$/i,
    'primary+f',
  ],
  [/^(?:scroll to (?:the )?top|ir (?:al inicio|arriba)|(?:回到|滚到|滚动到)(?:页面)?顶部|সবার উপরে যান|শীর্ষে যান|सबसे ऊपर जाए[ंँ]|शीर्ष पर जाए[ंँ])$/i, 'home'],
  [/^(?:scroll to (?:the )?bottom|ir (?:al final|abajo)|(?:滚到|滚动到)(?:页面)?底部|সবার ন[িী]চে যান|सबसे नीचे जाए[ंँ])$/i, 'end'],
  [/^(?:page up|re p[aá]g|p[aá]gina arriba|上一页|向上翻页|আগের পাতা|পূর্ববর্তী পাতা|পেজ আপ|पिछला (?:पेज|पृष्ठ)|पेज अप)$/i, 'pageup'],
  [/^(?:page down|av p[aá]g|p[aá]gina abajo|下一页|向下翻页|পরের পাতা|পরবর্তী পাতা|পেজ ডাউন|अगला (?:पेज|पृष्ठ)|पेज डाउन)$/i, 'pagedown'],
]
// Only strip known request forms. Match the entire remaining command so
// trailing conditions, changes of mind and multi-step requests cannot match.
export function shortcut(text) {
  const raw = text.normalize('NFC').trim()
  if (
    /[?？]$/.test(raw) &&
    !/^(?:(?:could|can|would) you |please |能不能|可以|能否|请|麻烦|帮我|দয়া করে |অনুগ্রহ করে |कृपया )|(?:please|好吗|可以吗)[?？]$/i.test(
      raw,
    )
  )
    return null
  const s = raw
    .replace(/^(?:could|can|would) you (?:please )?|^please[ ,]+|^(?:¿?puedes |¿?pod[eé]s |¿?podr[ií]as |por favor,? )/i, '')
    .replace(/^(?:能不能|可以|能否)?(?:请|麻烦你?)?(?:帮我)?\s*/, '')
    .replace(/^(?:দয়া করে|অনুগ্রহ করে|कृपया)\s+/u, '')
    .replace(/(?:,? please|,? por favor|好吗|可以吗|一下)?[。.!！?？।॥]?$/i, '')
    .trim()
  const key = shortcuts.find(([pattern]) => pattern.test(s))
  if (key) return { name: 'key', key: key[1] }
  if (
    /^(?:清除标注|清空标注|clear marks|limp(?:e|ar) +(?:as +)?(?:marcações|anotações)|limpiar marcas|borrar marcas|limpi[aá] las marcas|borr[aá] las marcas|(?:সব )?(?:চিহ্ন|দাগ|মার্ক) মুছ(?:ুন|ে ফেলুন)|(?:निशान|मार्क) (?:हटाए[ंँ]|मिटाए[ंँ]|सा\u092B\u093C? करें))$/iu.test(
      s,
    )
  )
    return { name: 'clear' }
  const pageFlip = /^(?:请)?(?:把)?(?:页面|网页)?[向往]([上下])(?:翻|拉)(一点点?|一下)?$/.exec(s)
  if (pageFlip) return { name: 'scroll', dy: (pageFlip[1] === '上' ? -1 : 1) * (pageFlip[2] ? 200 : 380) }
  const dir =
    /^(?:scroll (?:the page )?(up|down|left|right)|(?:desplaza|desplaz[aá]|scrollea|scrolle[aá])(?:r)?(?: (?:hacia |a la )?)?(arriba|abajo|izquierda|derecha)|(?:baja|baj[aá]|sube|sub[ií])(?: la p[aá]gina)?|(?:把页面)?[向往]([上下左右])滚动?)(?:\s*(?:(-?\d+)(?:\s*(?:px|pixels?|p[ií]xeles|像素))?|(一点点?|一小段|a (?:little|bit)|un poco)))?$/i.exec(
      s,
    )
  if (dir) {
    const distance = Number(dir[4] ?? (dir[5] ? 200 : 380))
    if (distance < 0) throw Error('滚动距离不能为负数')
    const verbAxis = /^(?:baja|baj[aá])/i.test(s) ? 'down' : /^(?:sube|sub[ií])/i.test(s) ? 'up' : null
    const axis = dir[1] ?? dir[2] ?? dir[3] ?? verbAxis
    if (/^(left|right|izquierda|derecha|左|右)$/i.test(axis)) {
      return { name: 'scroll', dx: /^(left|izquierda|左)$/i.test(axis) ? -distance : distance }
    }
    return { name: 'scroll', dy: /^(up|arriba|上)$/i.test(axis) ? -distance : distance }
  }
  const bnHiDir =
    /^(?:(?:পেজ|পৃষ্ঠা|पेज|पृष्ठ)\s+)?(নিচে|নীচে|উপরে|ওপরে|বামে|বাঁয়ে|ডানে|ডানদিকে|नीचे|ऊपर|बाएं|बाएँ|दाएं|दाएँ)\s+(?:(?:স্ক্র[োও]?ল|स्क्र[ॉो]ल)\s*(?:করুন|করো|करें|करो|कीजिए)?|যান|जाए[ंँ]|जाओ)(?:\s+(-?\d+)(?:\s*(?:px|pixels?))?)?$/iu.exec(
      s,
    )
  if (!bnHiDir) return null
  const distance = Number(bnHiDir[2] ?? 380)
  if (distance < 0) throw Error('滚动距离不能为负数')
  const axis = bnHiDir[1]
  if (/^(?:বামে|বাঁয়ে|ডানে|ডানদিকে|बाएं|बाएँ|दाएं|दाएँ)$/u.test(axis)) {
    return { name: 'scroll', dx: /^(?:বামে|বাঁয়ে|बाएं|बाएँ)$/u.test(axis) ? -distance : distance }
  }
  return { name: 'scroll', dy: /^(?:উপরে|ওপরে|ऊपर)$/u.test(axis) ? -distance : distance }
}

function unquoted(text) {
  return text.replace(/"[^"]*"|“[^”]*”|「[^」]*」/g, '""')
}

// A restriction can have an object ("do not click Send"). Keep it
// together as one clause. Only a separate request can supply an edit.
function clauses(text) {
  const words = unquoted(text).replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, '')
    .replace(/\s+/g, ' ').trim()
  const parts = words.split(/[,，。;；!！…—]+|\.(?=\s|$)/).map(part => part.trim()).filter(Boolean)
  return { words, parts }
}

function veto(part) {
  const clause = stripPolite(part, true)
  return /^(?:请你?|請)?(?:先|暂时|现在)?(?:别|勿|不要|不用|不许|不可以|禁止|不准|不必|不能|不点|不发|不按|不做|不执行|等下|等一等|等等|稍等|暂停|先停)|^(?:先|暂时)不|别动$/.test(clause) ||
    /^(?:pause|wait|hold (?:on|off|up)|no|nope|not|never|do not|don['’]?t)\b/i.test(clause)
}

export function declined(text) {
  const { words, parts } = clauses(text)
  // A declined repair vetoes its original action, including when the
  // target wasn't eligible for automatic speech correction.
  const repair = words.split(/\b(?:actually|correction)\b|不对/i)
  if (repair.length > 1) {
    const tail = clauses(repair.at(-1).replace(/^[\s,，。.!！:：…—]+/, ''))
    if (tail.parts.length && veto(tail.parts[0])) return true
  }
  // ASR can drop a comma or mishear the lead-in to "not yet".
  if (/\b(?:no(?:pe)?(?:[, ]+thanks)?|not (?:yet|now))(?:,? please)?[.!！。]*$/i.test(words)) return true
  const last = parts.at(-1)
  if (parts.length > 1 && /^(?:no(?:pe)?\b|not (?:now|yet)\b|(?:please )?(?:wait|hold off|hold on)\b|稍等|等一下|算了|不用了|请?(?:暂时|先)?别动)/i.test(last))
    return true
  return parts.every(part => veto(part) || /^(?:等|谢谢|多谢|please|thanks|thank you|let me think)$/i.test(stripPolite(part, true)))
}

// Only an unfinished label or reported text can bind the next control
// word. A complete question like "What did you click" can stand alone.
export function expectsLabel(text) {
  const phrase = text.trim().replace(/[。.!！]+$/, '')
  if (/^(?:(?:what|why|how|did|where|when)\b|为什么|怎么)/i.test(phrase)) return false
  // Even an action outside the automatic repair grammar can be interrupted.
  if (phrase.search(/(?:\bactually|\bcorrection|不对)[,，…]?$/i) > 0) return true
  return /\b(?:click|select|press|tap)(?: on)?(?: the)?(?: button)?$|(?:点击|单击|点一下|选择|选中|按下)(?:按钮)?$/i.test(phrase) ||
    /\b(?:button|screen) (?:called|named|says|reads)$|(?:写着|显示|名叫)$/i.test(phrase)
}

// Keep speculation strict. A completed selection may qualify a field
// to leave unchanged. The planner must still receive the entire request.
export function withdrawnCommand(text) {
  const scope = /((?:^|[:：,，]\s*)请?(?:选择|选中)[\p{L}\d ]+[,，;；]\s*\p{L}{0,12}(?:字段|范围|日期|标题|颜色|时间))别动[。！!]?$/u
  return withdrawn(text.replace(scope, '$1'))
}

// A withdrawal may precede a separate “谢谢”. Without a pause, require
// an edit with a value so “把标题改成别改了” still sets the literal title.
function withdrawnEdit(text) {
  if (!text.includes('了')) return false
  const { words, parts } = clauses(text)
  if (/^(?:输入|type )/i.test(stripPolite(words, true)) && !/[;；]|然后|\bthen\b/i.test(words)) return false
  return parts.some((part) => {
    const tail = /(?:还是|请你?)?(?:别|不用|不)(?:改|换)了[吧啊哈]?(?:谢谢你?|多谢)?[?？]*$/.exec(part)
    if (!tail) return false
    if (tail.index === 0) return true
    const prefix = part.slice(0, tail.index).trim()
    return /(?:改成|改为|换成|换为|切换到|设置?为)./.test(prefix)
  })
}

// Portuguese verbs such as "pare" or "esquece" also appear in ordinary requests,
// so they only count at the end of what was said, and not as a button label.
const withdrawnPt = new RegExp(
  '(?:' +
    // "não pare" and "não esquece isso" ask to go on; "não, pare" does not.
    '(?<!(?:botão|em|no|na|clique|clica|não|nao)\\s)(?<![\\p{L}])' +
    '(?:pare|parem|pode parar|cancele|esquece|esqueça|deix[ae] (?:pra|para) l[áa]|deix[ae] quieto|melhor n[ãa]o)' +
    '|(?:^|[,;.!?]\\s*)(?:por favor[, ]*)?para tudo' +
    ')' +
    '(?:[, ]*(?:isso aí|com isso|isso|tudo|agora|aí|então|a operação|a tarefa|por favor|obrigad[oa]))*' +
    '\\s*[.!?…]*$' +
    '|(?<!(?:botão|em|no|na|clique|clica)\\s)(?<![\\p{L}])n[ãa]o\\s+(?:precisa\\s+)?' +
    '(?:clique|clica|clicar|envie|envia|digite|digita|aperte|aperta|selecione|toque|mande|faça isso|faz isso)(?![\\p{L}])',
  'iu',
)

export function withdrawn(text) {
  if (withdrawnEdit(text)) return true
  const spoken = unquoted(text.normalize('NFC'))
  if (withdrawnPt.test(spoken)) return true
  return /(?:算了|等等|先别|不要|别点|别动|别滚|取消|停一下|先停|থামুন|থামো|বাতিল(?: করুন)?|অপেক্ষা করুন|रुकें|रुको|रुकिए|रद्द करें|कैंसल करें|मत कर(?:ें|ो)|\b(?:never ?mind|do not|don['’]t|cancel|hold on|stop|actually no)\b|(?:^|[^\p{L}])(?:mejor no|cancela|cancel[aá]|espera|esper[aá]|pará|detente|no lo hagas|en realidad no|dej[aá]lo)(?=$|[^\p{L}])|(?:^|[，,;.。!！?？]\s*)para\s*[。.!！?？…]*$)/iu.test(spoken)
}

function stripPolite(text, voice = false) {
  const raw = String(text ?? '')
    .trim()
    .replace(/[。！!]+$/, '')
  const trimmed = voice ? raw.replace(/(?<!\.)\.$/, '') : raw
  return trimmed
    .replace(/^(?:could|can|would) you (?:please )?|^please[ ,]+/i, '')
    .replace(/^(?:能不能|可以|能否)?(?:请|麻烦你?)?(?:帮我)?\s*/, '')
    .replace(/(?:,? please|好吗|可以吗|一下)?[。.!！?？]?$/i, '')
    .trim()
}

const SHOW_NUMBERS_RE =
  /^(?:显示(?:控件)?编号|打开(?:控件)?编号|开启(?:控件)?编号|控件编号|show (?:control )?numbers?|show control labels?|control numbers?)$/i
const HIDE_NUMBERS_RE =
  /^(?:隐藏(?:控件)?编号|清除(?:控件)?编号|清空(?:控件)?编号|关闭(?:控件)?编号|hide (?:control )?numbers?|clear (?:control )?numbers?)$/i
const NUMBER_ACTION_RE =
  /^(click|double[ -]?click|right[ -]?click|circle|mark|highlight|点击|单击|点一下|双击|右击|右键|圈出|标注|标出)\s*(?:(编号|number|no\.?|num|#)\s*)?(\d+)$/i

export function parseControlNumberCommand(text, { voice = false } = {}) {
  if (typeof text !== 'string') return null
  const raw = text.trim()
  if (!raw) return null
  if (withdrawn(raw) || /如果|除非|假如|要是|仅当|只在|\b(?:if|unless|when|provided that)\b/i.test(unquoted(raw))) {
    return null
  }
  const s = stripPolite(raw, voice)
  if (!s) return null
  if (SHOW_NUMBERS_RE.test(s)) return { name: 'controlNumbers', action: 'show', explicit: true }
  if (HIDE_NUMBERS_RE.test(s)) return { name: 'controlNumbers', action: 'hide', explicit: true }
  const match = NUMBER_ACTION_RE.exec(s)
  if (!match) return null
  const verb = match[1]
  const explicit = Boolean(match[2])
  const number = Number(match[3])
  if (!Number.isSafeInteger(number)) return null
  const gesture = /^double|双击/i.test(verb)
    ? 'doubleClick'
    : /^right|右击|右键/i.test(verb)
      ? 'rightClick'
      : /^(?:click|点击|单击|点一下)/i.test(verb)
        ? 'click'
        : 'mark'
  return { name: 'controlNumber', gesture, number, explicit }
}

function unquote(value) {
  return value
    .replace(/^"([^"]*)"$/, '$1')
    .replace(/^“([^”]*)”$/, '$1')
    .replace(/^「([^」]*)」$/, '$1')
}
function annotationColor(text) {
  if (/红|\bred\b/i.test(text)) return 'red'
  if (/绿|\bgreen\b/i.test(text)) return 'green'
  if (/黄|橙|\bamber\b/i.test(text)) return 'amber'
  if (/白色|白箭头|(?:^|\s)白(?:\s|$)|\bwhite\b/i.test(text)) return 'white'
  if (/黑色|黑箭头|(?:^|\s)黑(?:\s|$)|\bblack\b/i.test(text)) return 'black'
  return 'blue'
}

function single(text, anchors, voice) {
  // ASR can add a final period to a key or label. Keep ellipses, quoted
  // labels and the original text used by dictation intact.
  const raw = text.normalize('NFC').trim().replace(/[。！!।॥]+$/u, '')
  const s = voice ? raw.replace(/(?<!\.)\.$/, '') : raw
  const fast = shortcut(s)
  if (fast) return [fast]
  if (withdrawn(s) || /如果|除非|假如|要是|仅当|只在|\b(?:if|unless|when|provided that|si|a menos que|salvo que|cuando)\b/i.test(unquoted(s)))
    throw Error('指令包含撤回或条件，请明确要执行的操作')
  // The bilingual recognizer can hear 不对 as 部队. Only interpret that
  // homophone between two explicit theme edits on the practice canvas.
  // An incomplete correction must not fall through to the first swatch.
  if (voice && anchors) {
    const edit = /^(?:把|将)?(?:配色|主题|颜色)(?:改成|改为|换成|换为)\s*([^,，。\s]+?)[,，。\s]*(?:不对|部队)[,，。\s]*(.*)$/u.exec(s)
    if (edit) {
      const exactTheme = (label) => themes.find(([, re]) => re.exec(label)?.[0] === label)?.[0]
      const replacement = /^(?:改成|改为|换成|换为)\s*(.+)$/u.exec(edit[2])
      const target = replacement && exactTheme(replacement[1])
      if (!exactTheme(edit[1]) || !target || !anchors[target]) throw Error('指令不完整，请补充')
      return [{ name: 'click', ...anchors[target] }]
    }
  }
  const points = [...s.matchAll(point)].map(([, x, y]) => ({ x: Number(x), y: Number(y) }))
  const [p, end] = points
  if (!p) {
    const numbered = parseControlNumberCommand(s, { voice })
    if (numbered && (!anchors || numbered.name === 'controlNumbers' || numbered.explicit)) {
      const { explicit: _e, ...cmd } = numbered
      return [cmd]
    }
  }
  const color = annotationColor(s)
  if (/^clear$/i.test(s)) return [{ name: 'clear' }]
  if (/^(输入|type )/i.test(s))
    return [{ name: 'type', text: unquote(text.trim().replace(/^(输入|type )\s*/i, '')) }]
  if (/^(按下|按|key |press )/i.test(s)) {
    const key = s
      .replace(/^(按下|按|key |press )\s*/i, '')
      .toLowerCase()
      .replace(/^(control|ctrl|command|cmd) ([a-z])$/, 'primary+$2')
      .replace(/^page (up|down)$/, 'page$1')
      .replace(/^(cmd|ctrl|command)\+/, 'primary+')
    return [{ name: 'key', key: { 回车: 'enter', 空格: 'space', 退格: 'backspace' }[key] || key }]
  }
  const wait = /^(?:等待|wait)(?:\s*(\d+)(?:\s*(?:ms|毫秒))?)?$/i.exec(s)
  if (wait) return [{ name: 'wait', ms: Number(wait[1] ?? 600) }]
  if (/^(滚动|[往向][上下]滚|scroll)/i.test(s)) throw Error('请指定向上或向下滚动')
  if (!anchors && (!p || /["“「]/.test(s))) {
    const found = s.match(
      /^(?:(?:please |请(?:帮我)?\s*|帮我\s*))?(click |double[ -]?click |right[ -]?click |circle |mark |highlight |point to |圈出|标注|标出|点击|单击|双击|右击|右键)\s*(.+)$/i,
    )
    if (found) {
      const raw = found[2].trim()
      const label = unquote(raw)
      if (label === raw && /["“”「」]/.test(raw)) throw Error('请提供简短的控件文字')
      if (!label || label.length > 90) throw Error('请提供简短的控件文字')
      const gesture = /^double|双击/i.test(found[1])
        ? 'doubleClick'
        : /^right|右击|右键/i.test(found[1])
          ? 'rightClick'
          : /click|点击|单击/i.test(found[1])
            ? 'click'
            : 'mark'
      return [{ name: 'locate', gesture, label }]
    }
    if (/^(label |标签)/i.test(s))
      return [
        { name: 'mark', x: 500, y: 500, shape: 'label', label: s.replace(/^(label |标签)\s*/i, ''), color },
      ]
  }
  // Replacing each whole pair with a placeholder lets us check every
  // character around the coordinates, even when shortcuts are disabled.
  const shape = s.replace(point, '#')
  if (
    points.length === 2 &&
    /^(?:拖动?|drag|(?:画\s*)?(?:[红绿蓝橙黄白黑]色?\s*)?箭头|用[红绿蓝橙黄白黑]色画箭头|(?:draw\s+(?:an?\s+)?)?(?:(?:red|green|blue|amber|white|black)\s+)?arrow)\s*(?:从|from )?\s*#\s*(?:到|至|to|->|\s)\s*#$/i.test(
      shape,
    )
  ) {
    return [{ name: /^(拖|drag)/i.test(s) ? 'drag' : 'arrow', ...p, x2: end.x, y2: end.y, color }]
  }
  if (
    points.length === 1 &&
    /^(?:点击?|单击|双击|右击|移动?到?|click|double[ -]?click|right[ -]?click|move(?: to)?)\s*#$/i.test(shape)
  ) {
    const name = /^移|^move/i.test(s)
      ? 'move'
      : /^双|^double/i.test(s)
        ? 'doubleClick'
        : /^右|^right/i.test(s)
          ? 'rightClick'
          : 'click'
    return [{ name, ...p }]
  }
  if (p && /^(?:拖|drag|点|单击|双击|右击|移|click|double|right|move)/i.test(s))
    throw Error('请明确给出坐标，不要添加其他条件')
  // After an explicit rename, words in the new title are literal text, not a request to annotate it.
  const rename = anchors && /^(?:(?:please|请|帮我)\s*)*(?:(?:把|将)标题(?:改成|改为|设置为|换成|写上|叫做)|(?:change|set|rename)\s+(?:the\s+)?title\s+to(?!\s+be\b)\s+|(?:cambi(?:a|á|ar)|pon)\s+el\s+t[ií]tulo\s+(?:a|por|como)\s+)/i.test(s)
  const mark = !rename && /圈|标注|标出|指出|哪里|怎么|circle|highlight|mark|where|show me|encerrar|encierra|encerr[aá]|rodear|rodea|rode[aá]|marcar|marca|marc[aá]|resaltar|resalta|resalt[aá]|se[nñ]alar|se[nñ]ala|se[nñ]al[aá]|circular|circula|circul[aá]|d[oó]nde|mu[eé]strame|mostrame/i.test(s)
  if (mark && p) {
    return [
      {
        name: 'mark',
        ...p,
        color,
        label: s.replace(/^.*?\d{1,4}\s*[,， ]\s*\d{1,4}/, '').trim() || undefined,
      },
    ]
  }
  if (anchors) {
    // A spoken correction can arrive here as "click for rest" after "actually".
    if (voice && anchors.forest && /^click\s+for\s+rest$/i.test(s))
      return [{ name: 'click', ...anchors.forest }]
    const theme = !p && themes.find(([, re]) => re.test(s))?.[0]
    const target = /标题|title|t[ií]tulo/i.test(s)
      ? 'title'
      : /还原|重置|reset|restablecer|restaurar|reiniciar/i.test(s)
        ? 'reset'
        : /星|收藏|favorite|star|favorit[oa]s?|estrella/i.test(s)
          ? 'star'
          : theme || (/颜色|主题|色板|colour|color|tema|paleta/i.test(s) ? 'swatches' : null)
    const pos = anchors[target]
    if (pos && mark)
      return [
        {
          name: 'mark',
          ...pos,
          color,
          label:
            {
              title: '在这里修改标题',
              swatches: '在这里切换配色',
              star: '点这里收藏',
              reset: '恢复初始画面',
            }[target] ?? '试试这个配色',
        },
      ]
    if (pos && target === 'title') {
      const value = s
        .match(/(?:改成|改为|设置为|换成|写上|叫做|title\s+(?:to\s+)?|t[ií]tulo\s+(?:a|por|en|como)\s+)(.+)$/i)?.[1]
        ?.trim()
        .replace(/^[“「"]|[”」"]$/g, '')
      if (value)
        return [
          { name: 'click', ...pos },
          { name: 'key', key: 'primary+a' },
          { name: 'type', text: value },
        ]
    }
    if (pos && target !== 'swatches') return [{ name: 'click', ...pos }]
  }
  throw Error(
    anchors
      ? '本地模式支持换配色、改标题、收藏和标注。试试下方示例。'
      : '试试「圈出 500,500 中心」「点击 250,400」或「向下滚动」。自然语言需要视觉模型。',
  )
}

export function planLocal(text, anchors, { voice = false } = {}) {
  // Leave separators in quoted field values intact.
  const parts = []
  let start = 0
  const separator = /"[^"]*"|“[^”]*”|「[^」]*」|\s*[;；]\s*|，?然后|,?\s+(?:then|y\s+luego),?\s+/gi
  for (const match of text.matchAll(separator)) {
    if (/^["“「]/.test(match[0])) continue
    // A comma after “then” can be ASR punctuation in a key sequence,
    // but is also ordinary prose in a dictated value.
    if (/\b(?:then|y\s+luego),/i.test(match[0]) && (!voice || /^\s*(type |输入)/i.test(text.slice(start)))) continue
    parts.push(text.slice(start, match.index))
    start = match.index + match[0].length
  }
  parts.push(text.slice(start))
  const plan = parts
    .filter((s) => s.trim())
    .flatMap((s) => single(s, anchors, voice))
    .map((a) => (['locate', 'controlNumbers', 'controlNumber'].includes(a.name) ? a : action(a)))
  if (!plan.length || plan.length > 16) throw Error('本地指令需包含 1 到 16 个动作')
  return [...plan, { name: 'done', text: '已完成' }]
}
