// Other scripts and digits can run together with dictionary terms.
const latinLetter = /[\p{L}&&\p{Script=Latin}]/v.source
const latinMark = /[\p{M}&&\p{Script_Extensions=Latin}]/v.source
const startsLatin = new RegExp(`^${latinLetter}`, 'v')
const endsLatin = new RegExp(`${latinLetter}${latinMark}*$`, 'v')

// Compile literal, non-cascading replacements. A replacement is never a command.
export function dictionary(entries) {
  if (!Array.isArray(entries) || entries.length > 100) throw Error('最多 100 个听写词条')
  const rules = new Map()
  for (const pair of entries) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      pair.some((s) => typeof s !== 'string' || !s.trim() || s.length > 100 || /[\x00-\x1f]/.test(s))
    )
      throw Error('无效听写词条')
    rules.set(pair[0].trim().toLowerCase(), pair[1].trim())
  }
  if (!rules.size) return (text) => text
  const keys = [...rules.keys()].sort((a, b) => b.length - a.length)
  const alternatives = keys.map((key) => {
    const literal = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const left = startsLatin.test(key) ? `(?<!${latinLetter}${latinMark}*)` : ''
    const right = endsLatin.test(key) ? `(?!${latinLetter}|${latinMark})` : ''
    return left + literal + right
  })
  const pattern = new RegExp(alternatives.join('|'), 'giv')
  return (text) => text.replace(pattern, (word) => rules.get(word.toLowerCase()) ?? word)
}
