// Deterministic hotword post-correction for offline ASR transcripts.
// Complements Qwen3-ASR soft prompt biasing by fixing exact-pinyin Chinese
// homophones (e.g. 张志雄 -> 张智雄, 韩峰 -> 韩枫), mixed CJK+ASCII names
// (e.g. 京米/京末 -> 京me), and ASCII casing (e.g. pr -> PR) with zero
// external dependencies.

import { recordingIntent } from './voice-intent.mjs'

const CJK_RE = /^[\u4e00-\u9fa5]$/
const PURE_CJK_RE = /^[\u4e00-\u9fa5]{2,}$/
const PURE_ASCII_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/
const MIXED_CJK_ASCII_RE = /^([\u4e00-\u9fa5]+)([A-Za-z][A-Za-z0-9]*)$/
const HOTWORD_SPLIT_RE = /[\r\n,，、;；]+/

// First-sorting BMP CJK character for each of the 413 Mandarin syllables under
// CLDR zh-CN-u-co-pinyin collation (0 mismatches across U+4E00..U+9FA5).
const PINYIN_BOUNDARIES = [
  ['a', '吖'], ['ai', '哎'], ['an', '安'], ['ang', '肮'], ['ao', '凹'],
  ['ba', '丷'], ['bai', '挀'], ['ban', '扳'], ['bang', '邦'], ['bao', '勹'],
  ['bei', '卑'], ['ben', '奔'], ['beng', '伻'], ['bi', '\u5c44'], ['bian', '边'],
  ['biao', '灬'], ['bie', '憋'], ['bin', '汃'], ['bing', '冫'], ['bo', '癶'],
  ['bu', '峬'], ['ca', '嚓'], ['cai', '偲'], ['can', '参'], ['cang', '仓'],
  ['cao', '撡'], ['ce', '冊'], ['cen', '嵾'], ['ceng', '曽'], ['cha', '叉'],
  ['chai', '芆'], ['chan', '辿'], ['chang', '伥'], ['chao', '抄'], ['che', '车'],
  ['chen', '抻'], ['cheng', '阷'], ['chi', '吃'], ['chong', '充'], ['chou', '抽'],
  ['chu', '出'], ['chua', '歘'], ['chuai', '揣'], ['chuan', '巛'], ['chuang', '刅'],
  ['chui', '吹'], ['chun', '旾'], ['chuo', '逴'], ['ci', '呲'], ['cong', '匆'],
  ['cou', '凑'], ['cu', '粗'], ['cuan', '汆'], ['cui', '崔'], ['cun', '邨'],
  ['cuo', '搓'], ['da', '咑'], ['dai', '呆'], ['dan', '丹'], ['dang', '当'],
  ['dao', '刀'], ['de', '嘚'], ['den', '扥'], ['deng', '灯'], ['di', '氐'],
  ['dia', '嗲'], ['dian', '敁'], ['diao', '刁'], ['die', '爹'], ['ding', '丁'],
  ['diu', '丟'], ['dong', '东'], ['dou', '吺'], ['du', '厾'], ['duan', '耑'],
  ['dui', '垖'], ['dun', '吨'], ['duo', '多'], ['e', '妸'], ['ei', '诶'],
  ['en', '奀'], ['eng', '鞥'], ['er', '儿'], ['fa', '发'], ['fan', '帆'],
  ['fang', '匚'], ['fei', '飞'], ['fen', '分'], ['feng', '丰'], ['fiao', '覅'],
  ['fo', '仏'], ['fou', '紑'], ['fu', '夫'], ['ga', '旮'], ['gai', '侅'],
  ['gan', '甘'], ['gang', '冈'], ['gao', '皋'], ['ge', '戈'], ['gei', '给'],
  ['gen', '根'], ['geng', '刯'], ['gong', '工'], ['gou', '勾'], ['gu', '估'],
  ['gua', '瓜'], ['guai', '乖'], ['guan', '关'], ['guang', '光'], ['gui', '归'],
  ['gun', '丨'], ['guo', '呙'], ['ha', '哈'], ['hai', '咍'], ['han', '佄'],
  ['hang', '夯'], ['hao', '茠'], ['he', '诃'], ['hei', '黒'], ['hen', '拫'],
  ['heng', '亨'], ['hm', '噷'], ['hong', '叿'], ['hou', '齁'], ['hu', '乎'],
  ['hua', '花'], ['huai', '怀'], ['huan', '欢'], ['huang', '巟'], ['hui', '灰'],
  ['hun', '昏'], ['huo', '吙'], ['ji', '丌'], ['jia', '加'], ['jian', '戋'],
  ['jiang', '江'], ['jiao', '艽'], ['jie', '阶'], ['jin', '巾'], ['jing', '坕'],
  ['jiong', '冂'], ['jiu', '丩'], ['ju', '凥'], ['juan', '姢'], ['jue', '噘'],
  ['jun', '军'], ['ka', '咔'], ['kai', '开'], ['kan', '刊'], ['kang', '忼'],
  ['kao', '尻'], ['ke', '匼'], ['kei', '剋'], ['ken', '肎'], ['keng', '劥'],
  ['kong', '空'], ['kou', '抠'], ['ku', '扝'], ['kua', '夸'], ['kuai', '蒯'],
  ['kuan', '宽'], ['kuang', '匡'], ['kui', '亏'], ['kun', '坤'], ['kuo', '扩'],
  ['la', '垃'], ['lai', '来'], ['lan', '兰'], ['lang', '啷'], ['lao', '捞'],
  ['le', '仂'], ['lei', '勒'], ['leng', '崚'], ['li', '哩'], ['lia', '俩'],
  ['lian', '奁'], ['liang', '良'], ['liao', '撩'], ['lie', '毟'], ['lin', '拎'],
  ['ling', '伶'], ['liu', '溜'], ['lo', '囖'], ['long', '龙'], ['lou', '瞜'],
  ['lu', '噜'], ['lv', '驴'], ['luan', '娈'], ['lve', '掠'], ['lun', '抡'],
  ['luo', '啰'], ['m', '呣'], ['ma', '妈'], ['mai', '埋'], ['man', '嫚'],
  ['mang', '牤'], ['mao', '猫'], ['me', '嚒'], ['mei', '呅'], ['men', '椚'],
  ['meng', '擝'], ['mi', '咪'], ['mian', '宀'], ['miao', '喵'], ['mie', '乜'],
  ['min', '民'], ['ming', '名'], ['miu', '谬'], ['mo', '摸'], ['mou', '哞'],
  ['mu', '毪'], ['na', '拏'], ['nai', '腉'], ['nan', '囡'], ['nang', '囔'],
  ['nao', '孬'], ['ne', '疒'], ['nei', '娞'], ['nen', '恁'], ['neng', '能'],
  ['ng', '嗯'], ['ni', '妮'], ['nian', '拈'], ['niang', '娘'], ['niao', '鸟'],
  ['nie', '捏'], ['nin', '囜'], ['ning', '宁'], ['niu', '妞'], ['nong', '农'],
  ['nou', '羺'], ['nu', '奴'], ['nv', '女'], ['nuan', '奻'], ['nve', '疟'],
  ['nun', '黁'], ['nuo', '郍'], ['o', '喔'], ['ou', '讴'], ['pa', '妑'],
  ['pai', '拍'], ['pan', '眅'], ['pang', '乓'], ['pao', '抛'], ['pei', '呸'],
  ['pen', '喷'], ['peng', '匉'], ['pi', '丕'], ['pian', '囨'], ['piao', '剽'],
  ['pie', '氕'], ['pin', '姘'], ['ping', '乒'], ['po', '钋'], ['pou', '剖'],
  ['pu', '仆'], ['qi', '七'], ['qia', '掐'], ['qian', '千'], ['qiang', '呛'],
  ['qiao', '悄'], ['qie', '苆'], ['qin', '亲'], ['qing', '靑'], ['qiong', '卭'],
  ['qiu', '丘'], ['qu', '区'], ['quan', '奍'], ['que', '炔'], ['qun', '夋'],
  ['ran', '呥'], ['rang', '穣'], ['rao', '娆'], ['re', '惹'], ['ren', '人'],
  ['reng', '扔'], ['ri', '日'], ['rong', '戎'], ['rou', '厹'], ['ru', '邚'],
  ['rua', '挼'], ['ruan', '堧'], ['rui', '婑'], ['run', '瞤'], ['ruo', '捼'],
  ['sa', '仨'], ['sai', '毢'], ['san', '三'], ['sang', '桒'], ['sao', '掻'],
  ['se', '閪'], ['sen', '森'], ['seng', '僧'], ['sha', '杀'], ['shai', '筛'],
  ['shan', '山'], ['shang', '伤'], ['shao', '弰'], ['she', '奢'], ['shei', '谁'],
  ['shen', '申'], ['sheng', '升'], ['shi', '尸'], ['shou', '収'], ['shu', '书'],
  ['shua', '刷'], ['shuai', '衰'], ['shuan', '闩'], ['shuang', '双'], ['shui', '脽'],
  ['shun', '吮'], ['shuo', '说'], ['si', '厶'], ['song', '忪'], ['sou', '凁'],
  ['su', '苏'], ['suan', '狻'], ['sui', '夊'], ['sun', '孙'], ['suo', '唆'],
  ['ta', '他'], ['tai', '囼'], ['tan', '坍'], ['tang', '汤'], ['tao', '夲'],
  ['te', '忑'], ['teng', '熥'], ['ti', '剔'], ['tian', '天'], ['tiao', '旫'],
  ['tie', '帖'], ['ting', '厅'], ['tong', '囲'], ['tou', '偷'], ['tu', '凸'],
  ['tuan', '湍'], ['tui', '推'], ['tun', '吞'], ['tuo', '乇'], ['wa', '屲'],
  ['wai', '歪'], ['wan', '弯'], ['wang', '尢'], ['wei', '危'], ['wen', '昷'],
  ['weng', '翁'], ['wo', '挝'], ['wu', '乌'], ['xi', '夕'], ['xia', '呷'],
  ['xian', '仙'], ['xiang', '乡'], ['xiao', '灱'], ['xie', '些'], ['xin', '心'],
  ['xing', '星'], ['xiong', '凶'], ['xiu', '休'], ['xu', '吁'], ['xuan', '吅'],
  ['xue', '削'], ['xun', '坃'], ['ya', '丫'], ['yan', '恹'], ['yang', '央'],
  ['yao', '幺'], ['ye', '倻'], ['yi', '一'], ['yin', '囙'], ['ying', '应'],
  ['yo', '哟'], ['yong', '佣'], ['you', '优'], ['yu', '込'], ['yuan', '囦'],
  ['yue', '曰'], ['yun', '晕'], ['za', '帀'], ['zai', '災'], ['zan', '兂'],
  ['zang', '匨'], ['zao', '傮'], ['ze', '则'], ['zei', '贼'], ['zen', '怎'],
  ['zeng', '増'], ['zha', '扎'], ['zhai', '夈'], ['zhan', '枬'], ['zhang', '张'],
  ['zhao', '佋'], ['zhe', '蜇'], ['zhen', '贞'], ['zheng', '凧'], ['zhi', '之'],
  ['zhong', '中'], ['zhou', '州'], ['zhu', '朱'], ['zhua', '抓'], ['zhuai', '跩'],
  ['zhuan', '专'], ['zhuang', '妆'], ['zhui', '隹'], ['zhun', '宒'], ['zhuo', '拙'],
  ['zi', '乲'], ['zong', '宗'], ['zou', '邹'], ['zu', '租'], ['zuan', '钻'],
  ['zui', '厜'], ['zun', '尊'], ['zuo', '嘬'],
]

// Common Mandarin polyphones (surnames, given names, and everyday multi-reading chars).
const POLYPHONES = {
  晟: ['sheng', 'cheng'],
  长: ['chang', 'zhang'],
  行: ['xing', 'hang'],
  重: ['zhong', 'chong'],
  乐: ['le', 'yue'],
  单: ['dan', 'shan', 'chan'],
  仇: ['chou', 'qiu'],
  解: ['jie', 'xie'],
  查: ['cha', 'zha'],
  曾: ['ceng', 'zeng'],
  区: ['qu', 'ou'],
  盖: ['gai', 'ge'],
  朴: ['pu', 'piao'],
  缪: ['miao', 'miu', 'mou'],
  尉: ['wei', 'yu'],
  盛: ['sheng', 'cheng'],
  沈: ['shen', 'chen'],
  陆: ['lu', 'liu'],
  贾: ['jia', 'gu'],
  柏: ['bai', 'bo'],
  宿: ['su', 'xiu'],
  都: ['dou', 'du'],
  朝: ['chao', 'zhao'],
  传: ['chuan', 'zhuan'],
  参: ['can', 'shen', 'cen'],
  调: ['diao', 'tiao'],
  降: ['jiang', 'xiang'],
  露: ['lu', 'lou'],
  秘: ['mi', 'bi'],
  率: ['lv', 'shuai'],
  系: ['xi', 'ji'],
  省: ['sheng', 'xing'],
  校: ['xiao', 'jiao'],
  数: ['shu', 'shuo'],
  说: ['shuo', 'shui'],
  觉: ['jue', 'jiao'],
  藏: ['cang', 'zang'],
  着: ['zhe', 'zhao', 'zhuo'],
  和: ['he', 'huo', 'hu'],
  给: ['gei', 'ji'],
  还: ['hai', 'huan'],
  得: ['de', 'dei'],
  薄: ['bao', 'bo'],
  繁: ['fan', 'po'],
  冯: ['feng', 'ping'],
  谷: ['gu', 'yu'],
  阚: ['kan', 'han'],
  宓: ['mi', 'fu'],
  那: ['na', 'ne', 'nuo'],
  石: ['shi', 'dan'],
  覃: ['qin', 'tan'],
  万: ['wan', 'mo'],
  员: ['yuan', 'yun'],
  翟: ['zhai', 'di'],
  折: ['zhe', 'she'],
  种: ['zhong', 'chong'],
  殷: ['yin', 'yan'],
  奇: ['qi', 'ji'],
  齐: ['qi', 'ji'],
  茜: ['qian', 'xi'],
  娜: ['na', 'nuo'],
  隽: ['jun', 'juan'],
  靓: ['liang', 'jing'],
  劲: ['jin', 'jing'],
  提: ['ti', 'di'],
  差: ['cha', 'chai', 'ci'],
  强: ['qiang', 'jiang'],
  圈: ['quan', 'juan'],
  便: ['bian', 'pian'],
  弹: ['dan', 'tan'],
  阿: ['a', 'e'],
  艾: ['ai', 'yi'],
  叶: ['ye', 'xie'],
  费: ['fei', 'bi'],
}

// Short English words commonly transcribed as Chinese syllables when attached to CJK product names.
const SHORT_ASCII_SYLLABLES = {
  me: ['mi', 'mo', 'me'],
  ai: ['ai'],
  hi: ['hai'],
}

const zhCollator = new Intl.Collator('zh-CN-u-co-pinyin', { sensitivity: 'base' })
const pinyinCache = new Map()

export function cjkPinyin(ch) {
  if (!ch || !CJK_RE.test(ch)) return []
  const cached = pinyinCache.get(ch)
  if (cached) return cached
  let lo = 0
  let hi = PINYIN_BOUNDARIES.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (zhCollator.compare(ch, PINYIN_BOUNDARIES[mid][1]) >= 0) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  const base = ans >= 0 ? PINYIN_BOUNDARIES[ans][0] : ''
  const extra = POLYPHONES[ch]
  let list
  if (extra) {
    list = base && !extra.includes(base) ? [base, ...extra] : [...extra]
  } else {
    list = base ? [base] : []
  }
  pinyinCache.set(ch, list)
  return list
}

function fuzzySyllable(py) {
  let out = py
  if (out.startsWith('zh') || out.startsWith('ch') || out.startsWith('sh')) out = out[0] + out.slice(2)
  if (out.startsWith('l')) out = 'n' + out.slice(1)
  if (out.endsWith('ang') || out.endsWith('eng') || out.endsWith('ing')) out = out.slice(0, -1)
  return out
}

function sharesExactSyllable(aList, bList) {
  for (const a of aList) {
    if (bList.includes(a)) return true
  }
  return false
}

function sharesFuzzySyllable(aList, bList) {
  for (const a of aList) {
    const fa = fuzzySyllable(a)
    for (const b of bList) {
      if (fa === fuzzySyllable(b)) return true
    }
  }
  return false
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function parseSpeechHotwords(raw) {
  if (typeof raw !== 'string') return []
  const seen = new Set()
  const items = []
  for (const part of raw.split(HOTWORD_SPLIT_RE)) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    items.push(trimmed)
  }
  return items.sort((a, b) => b.length - a.length)
}

function replaceCjkHomophones(text, cjkHotwords) {
  if (!cjkHotwords.length || !/[\u4e00-\u9fa5]/.test(text)) return text
  const prepared = cjkHotwords.map((hw) => ({
    word: hw,
    chars: Array.from(hw),
    syllables: Array.from(hw).map((ch) => cjkPinyin(ch)),
  }))

  return text.replace(/[\u4e00-\u9fa5]{2,}/g, (segment) => {
    const chars = Array.from(segment)
    const syllables = chars.map((ch) => cjkPinyin(ch))
    const locked = new Uint8Array(chars.length)
    const replacements = []

    const isUnlocked = (start, len) => {
      for (let i = start; i < start + len; i++) {
        if (locked[i]) return false
      }
      return true
    }
    const lockSpan = (start, len) => {
      for (let i = start; i < start + len; i++) locked[i] = 1
    }

    // Lock already-exact occurrences of any configured CJK hotword first so
    // shorter hotwords cannot corrupt a longer already-correct phrase.
    for (const entry of prepared) {
      const len = entry.chars.length
      if (len > chars.length) continue
      for (let i = 0; i <= chars.length - len; i++) {
        if (!isUnlocked(i, len)) continue
        let exact = true
        for (let k = 0; k < len; k++) {
          if (chars[i + k] !== entry.chars[k]) {
            exact = false
            break
          }
        }
        if (exact) lockSpan(i, len)
      }
    }

    // Pass 1: exact toneless Mandarin pinyin match (all lengths >= 2).
    for (const entry of prepared) {
      const len = entry.chars.length
      if (len > chars.length) continue
      for (let i = 0; i <= chars.length - len; i++) {
        if (!isUnlocked(i, len)) continue
        let matched = true
        for (let k = 0; k < len; k++) {
          if (!sharesExactSyllable(syllables[i + k], entry.syllables[k])) {
            matched = false
            break
          }
        }
        if (matched) {
          lockSpan(i, len)
          replacements.push({ start: i, end: i + len, word: entry.word })
        }
      }
    }

    // Pass 2: for 3+ char CJK hotwords (e.g. person names), allow at most 1
    // Mandarin fuzzy syllable (zh/z, ch/c, sh/s, an/ang, en/eng, in/ing, n/l).
    for (const entry of prepared) {
      const len = entry.chars.length
      if (len < 3 || len > chars.length) continue
      for (let i = 0; i <= chars.length - len; i++) {
        if (!isUnlocked(i, len)) continue
        let fuzzyCount = 0
        let matched = true
        for (let k = 0; k < len; k++) {
          if (sharesExactSyllable(syllables[i + k], entry.syllables[k])) continue
          if (fuzzyCount === 0 && sharesFuzzySyllable(syllables[i + k], entry.syllables[k])) {
            fuzzyCount++
            continue
          }
          matched = false
          break
        }
        if (matched) {
          lockSpan(i, len)
          replacements.push({ start: i, end: i + len, word: entry.word })
        }
      }
    }

    if (!replacements.length) return segment
    replacements.sort((a, b) => a.start - b.start)
    let out = ''
    let cursor = 0
    for (const rep of replacements) {
      out += chars.slice(cursor, rep.start).join('')
      out += rep.word
      cursor = rep.end
    }
    out += chars.slice(cursor).join('')
    return out
  })
}

function replaceMixedHotwords(text, mixedHotwords) {
  let out = text
  for (const hw of mixedHotwords) {
    const match = MIXED_CJK_ASCII_RE.exec(hw)
    if (!match) continue
    const [, cjkPart, asciiPart] = match
    const cjkChars = Array.from(cjkPart)
    const cjkSyllables = cjkChars.map((ch) => cjkPinyin(ch))
    const asciiLower = asciiPart.toLowerCase()

    // 1. Same/homophone CJK prefix + case-insensitive ASCII suffix (e.g. 京ME -> 京me).
    const suffixRe = new RegExp(`([\\u4e00-\\u9fa5]{${cjkChars.length}})(${escapeRegExp(asciiPart)})(?![A-Za-z0-9_])`, 'gi')
    out = out.replace(suffixRe, (full, prefix) => {
      if (full === hw) return full
      const pChars = Array.from(prefix)
      for (let i = 0; i < cjkChars.length; i++) {
        if (!sharesExactSyllable(cjkPinyin(pChars[i]), cjkSyllables[i])) return full
      }
      return hw
    })

    // 2. CJK prefix + single CJK char pronounced like the short ASCII suffix (e.g. 京米/京末 -> 京me).
    // For 1-char CJK prefixes, require the literal CJK char (京) so unrelated words (e.g. 精密) are never altered.
    const suffixSyllables = SHORT_ASCII_SYLLABLES[asciiLower]
    if (suffixSyllables) {
      const cjkPhoneticRe = new RegExp(`([\\u4e00-\\u9fa5]{${cjkChars.length}})([\\u4e00-\\u9fa5])`, 'g')
      const correct = (full, prefix, tailChar) => {
        if (cjkChars.length === 1) {
          if (prefix !== cjkPart) return full
        } else {
          const pChars = Array.from(prefix)
          for (let i = 0; i < cjkChars.length; i++) {
            if (!sharesExactSyllable(cjkPinyin(pChars[i]), cjkSyllables[i])) return full
          }
        }
        return sharesExactSyllable(cjkPinyin(tailChar), suffixSyllables) ? hw : full
      }
      // Try every start: a rejected match must not consume characters of the next one.
      for (let m; (m = cjkPhoneticRe.exec(out)); ) {
        const word = correct(...m)
        cjkPhoneticRe.lastIndex = m.index + (word === hw ? hw.length : 1)
        out = out.slice(0, m.index) + word + out.slice(m.index + m[0].length)
      }
    }
  }
  return out
}

function replaceAsciiHotwords(text, asciiHotwords) {
  let out = text
  for (const hw of asciiHotwords) {
    if (hw.length < 2) continue
    const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(hw)}(?![A-Za-z0-9_])`, 'gi')
    out = out.replace(re, hw)
  }
  return out
}

export function applySpeechHotwords(text, hotwords) {
  if (typeof text !== 'string' || !text) return text
  const list = Array.isArray(hotwords) ? hotwords : parseSpeechHotwords(hotwords)
  if (!list.length) return text
  // A name must neither replace a spoken control nor become one.
  const intent = recordingIntent(text)
  if (intent && intent !== 'uncertain') return text
  const cjk = []
  const mixed = []
  const ascii = []
  for (const hw of list) {
    if (PURE_CJK_RE.test(hw)) cjk.push(hw)
    else if (MIXED_CJK_ASCII_RE.test(hw)) mixed.push(hw)
    else if (PURE_ASCII_RE.test(hw)) ascii.push(hw)
  }
  let out = text
  if (mixed.length) out = replaceMixedHotwords(out, mixed)
  if (cjk.length) out = replaceCjkHomophones(out, cjk)
  if (ascii.length) out = replaceAsciiHotwords(out, ascii)
  return out === text || recordingIntent(out) === intent ? out : text
}
