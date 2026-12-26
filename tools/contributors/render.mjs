import { readFile, writeFile } from 'node:fs/promises'

const logo = (await readFile(new URL('../../assets/icon.svg', import.meta.url), 'utf8'))
  .replace(/^.*?<svg[^>]+>/s, '').replace(/<\/svg>\s*$/, '')

const width = 1080
const columns = 12
const step = 84
const rowStart = 235
const themes = {
  light: {
    paper: '#fbfdff', blueWash: '#e5f0ff', edge: '#d5e2f4', line: '#d9e5f4',
    text: '#142441', muted: '#526887', blue: '#205de8', mono: '#365990',
    ring: '#cad9ed', rim: '#ffffff', winds: '#9ebff2', cloud: '#ffffff',
    parachute: ['#1757db', '#4588ff', '#7db6ff', '#2465ef'], rope: '#3769bd',
  },
  dark: {
    paper: '#0d1729', blueWash: '#183466', edge: '#2b4163', line: '#273f65',
    text: '#f1f6ff', muted: '#b3c6e2', blue: '#8bbaff', mono: '#95baf5',
    ring: '#415c85', rim: '#142039', winds: '#4873b4', cloud: '#29497a',
    parachute: ['#3976fa', '#659cff', '#acd7ff', '#5192ff'], rope: '#8bbaff',
  },
}
const languages = {
  en: { title: 'Contributors', sub: 'Thank you for the code, documentation, and desktop testing.', count: 'ON GITHUB' },
  zh: { title: '贡献者', sub: '感谢每一位为 Open Skydive 编写代码、完善文档和测试桌面操作的朋友。', count: '位贡献者' },
}
const sans = "system-ui,-apple-system,'Segoe UI',Arial,'PingFang SC','Microsoft YaHei',sans-serif"
const mono = "ui-monospace,'SFMono-Regular',Consolas,'Liberation Mono',monospace"

function sky(t) {
  const [navy, mid, pale, edge] = t.parachute
  return `<g fill="none" stroke-linecap="round" stroke-linejoin="round">
    <path d="M615 117 C651 102 698 138 751 119 S783 147 748 143 S750 106 813 116" stroke="${t.winds}" stroke-width="1.8" stroke-dasharray="4 7"/>
    <g fill="${t.cloud}" opacity=".91">
      <path d="M663 79a11 11 0 0 1 12-10a17 17 0 0 1 33 1a10 10 0 0 1 12 9Z"/>
      <path d="M861 120a10 10 0 0 1 12-9a17 17 0 0 1 32 1a10 10 0 0 1 12 8Z"/>
      <path d="M883 59a6 6 0 0 1 7-6a11 11 0 0 1 21 1a7 7 0 0 1 8 5Z"/>
    </g>
    <g stroke="${t.winds}" stroke-width="1.6">
      <path d="M650 84h32m7 0h13m179 42h24m-35 0h4m-135-76h12m-6-6v12m121 22h9m-4.5-4.5v9"/>
    </g>
    <g transform="translate(806 72) rotate(12)">
      <path d="M-44 0L0 42L44 0M-15 0L0 42L15 0" stroke="${t.rope}" stroke-width="1.9"/>
      <path d="M-46 0A46 43 0 0 1 46 0Q31-10 15 0 Q0-10-15 0Q-30-10-46 0Z" fill="${navy}"/>
      <path d="M-46 0Q-30-10-15 0Q-15-37 0-43Q-30-42-46 0Z" fill="${mid}"/>
      <path d="M-15 0Q0-10 15 0Q15-38 0-43Q-15-38-15 0Z" fill="${pale}"/>
      <path d="M15 0Q30-10 46 0Q33-40 0-43Q15-38 15 0Z" fill="${edge}"/>
      <rect x="-8" y="37" width="16" height="14" rx="3" fill="${navy}"/>
      <path d="M-7 40h14v3h-14z" fill="${mid}"/>
      <path d="M-1.5 37v14h3V37Z" fill="${pale}"/>
    </g>
  </g>`
}

export async function renderCards(people, avatars, output) {
  const rows = Math.ceil(people.length / columns)
  const height = rowStart + (rows - 1) * step + 71
  const position = i => {
    const row = Math.floor(i / columns)
    const count = Math.min(columns, people.length - row * columns)
    return [width / 2 + (i % columns - (count - 1) / 2) * step, rowStart + row * step]
  }

  function card(theme, lang) {
    const t = themes[theme], copy = languages[lang]
    const profile = (name, i) => {
      const [x, y] = position(i)
      return `  <g transform="translate(${x} ${y})"><title>${name}</title>
  <circle r="33" fill="${t.rim}" stroke="${t.ring}" stroke-width="1.5"/>
  <image x="-30" y="-30" width="60" height="60" preserveAspectRatio="xMidYMid slice" clip-path="url(#circle)" xlink:href="${avatars[name]}"/>
</g>`
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title desc">
<title id="title">Open Skydive · ${copy.title} (${people.length})</title>
<desc id="desc">${copy.sub} ${people.join(', ')}.</desc>
<defs>
  <radialGradient id="wash" cx=".82" cy="0" r=".82" gradientTransform="matrix(1 0 0 .83 0 0)">
    <stop stop-color="${t.blueWash}"/><stop offset="1" stop-color="${t.paper}"/>
  </radialGradient>
  <clipPath id="circle"><circle r="30"/></clipPath>
</defs>
<rect x="1" y="1" width="${width - 2}" height="${height - 2}" rx="26" fill="url(#wash)" stroke="${t.edge}" stroke-width="2"/>
<g transform="translate(43 27) scale(.028)">${logo}</g>
<text x="83" y="47" font-family="${mono}" font-size="15" letter-spacing="1.65" font-weight="700" fill="${t.mono}">OPEN SKYDIVE <tspan fill="${t.winds}">/</tspan> COMMUNITY</text>
<g font-family="${sans}">
  <text x="44" y="106" font-size="44" letter-spacing="${lang === 'zh' ? '1' : '-1.5'}" font-weight="750" fill="${t.text}">${copy.title}</text>
  <text x="45" y="140" font-size="${lang === 'zh' ? 16 : 18}" font-weight="450" fill="${t.muted}">${copy.sub}</text>
</g>
${sky(t)}
<text x="1036" y="103" text-anchor="end" font-family="${sans}" font-weight="750" font-size="72" letter-spacing="-3" fill="${t.blue}">${people.length}</text>
<text x="1035" y="136" text-anchor="end" font-family="${lang === 'zh' ? sans : mono}" font-size="${lang === 'zh' ? 15 : 14}" letter-spacing="${lang === 'zh' ? 2 : 1.6}" font-weight="650" fill="${t.mono}">${copy.count}</text>
<path d="M45 171H1035" stroke="${t.line}" stroke-width="1.5"/>
${people.map(profile).join('\n')}
</svg>\n`
  }

  for (const lang of Object.keys(languages)) {
    for (const theme of Object.keys(themes)) {
      await writeFile(new URL(`contributors-${lang}-${theme}.svg`, output), card(theme, lang))
    }
  }
}
