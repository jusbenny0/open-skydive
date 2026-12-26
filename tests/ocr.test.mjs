import test from 'node:test'
import assert from 'node:assert/strict'
import { bindTextClick, createOcrReader, matchingLabels, readBoxes, mergeBoxes, recognize, resolveLabel, tesseractEnv } from '../desktop/ocr.mjs'
import { ocrTarget } from '../src/actions.mjs'
import { StalePlan } from '../src/planning-turn.mjs'
import { screenRows, resolveTextActions, textPlan } from '../desktop/text-model.mjs'

const sample =
  '1\t1\t0\t0\t0\t0\t0\t0\t800\t560\t-1\t\n5\t1\t4\t1\t1\t1\t168\t362\t39\t13\t97\tSave\n5\t1\t4\t1\t1\t2\t214\t363\t33\t12\t97\tnote'
test('OCR groups adjacent words and scales to the model viewport', () => {
  assert.deepEqual(readBoxes(sample), [{ text: 'Save note', x: 259, y: 658, width: 99, height: 23 }])
  assert.throws(() => readBoxes(''))
})
// Word boxes from Tesseract 5.5.0 with eng+chi_sim, --psm 11, on a 900x200 image of 新建文件夹 at 22 px.
const splitFolder = [
  '1\t1\t0\t0\t0\t0\t0\t0\t900\t200\t-1\t',
  '5\t1\t1\t1\t1\t1\t61\t82\t20\t21\t96.728279\t新',
  '5\t1\t1\t1\t1\t2\t90\t82\t43\t21\t93.084412\t建文',
  '5\t1\t1\t1\t1\t3\t138\t83\t9\t20\t93.146339\t件',
  '5\t1\t1\t1\t1\t4\t158\t82\t11\t21\t59.134148\t夹',
].join('\n')
const tsvLine = (words) =>
  ['1\t1\t0\t0\t0\t0\t0\t0\t900\t200\t-1\t']
    .concat(words.map((word, i) => `5\t1\t1\t1\t1\t${i + 1}\t${60 + i * 50}\t80\t40\t20\t95\t${word}`))
    .join('\n')
test('OCR joins Chinese and Japanese runs that Tesseract splits into words', () => {
  const [box] = readBoxes(splitFolder)
  assert.deepEqual(box, { text: '新建文件夹', x: 128, y: 463, width: 120, height: 105 })
  assert.equal(resolveLabel({ label: '新建文件夹', gesture: 'click' }, [box]).x, box.x)
  const text = (...words) => readBoxes(tsvLine(words))[0].text
  assert.equal(text('ファイル', 'を', '開く'), 'ファイルを開く')
  assert.equal(text('你好', '，', '世界', '。'), '你好，世界。')
})
test('OCR keeps the spaces of English, Korean and mixed labels', () => {
  const text = (...words) => readBoxes(tsvLine(words))[0].text
  assert.equal(text('打开', 'Chrome'), '打开 Chrome')
  assert.equal(text('새', '폴더', '만들기'), '새 폴더 만들기')
  assert.equal(matchingLabels('Save note', [{ text: 'Savenote' }]).length, 0)
  assert.equal(matchingLabels('새 폴더', [{ text: '새폴더' }]).length, 0)
})
test('label matching ignores spaces next to Chinese text and still reports duplicates', () => {
  for (const [label, text] of [['第3页', '第 3 页'], ['打开Chrome', '打开 Chrome'], ['新建 文件夹', '新建文件夹']])
    assert.equal(matchingLabels(label, [{ text }]).length, 1)
  assert.equal(matchingLabels('打开 Google Chrome', [{ text: '打开 GoogleChrome' }]).length, 0)
  const boxes = [{ text: '新 建文件夹' }, { text: '新建文件夹' }]
  assert.throws(() => resolveLabel({ label: '新建文件夹', gesture: 'click' }, boxes), /多个相同/)
})
test('two page controls with the same normalized name are rejected even when a click points at one center', () => {
  const spaced = { text: '第 ３ 页', x: 120, y: 300, width: 60, height: 20 }
  const plain = { text: '第3页', x: 420, y: 300, width: 40, height: 20 }
  const boxes = [spaced, plain]
  assert.equal(matchingLabels('第3页', boxes).length, 2)
  assert.throws(() => resolveLabel({ label: '第3页', gesture: 'click' }, boxes), /多个相同/)

  // The coordinates identify one center, but its label still names both controls.
  for (const box of boxes)
    assert.throws(() => bindTextClick({ name: 'click', x: box.x, y: box.y }, boxes), /多个相同/)

  // Without the second box the click keeps the observed center, label and review prompt.
  const click = bindTextClick({ name: 'click', x: spaced.x, y: spaced.y }, [spaced])
  assert.equal(click.name, 'click')
  assert.equal(click.x, spaced.x)
  assert.equal(click.y, spaced.y)
  assert.equal(click[ocrTarget], '第 ３ 页')
  assert.equal(click.review, 'OCR · 第 ３ 页')
  assert.deepEqual(resolveLabel({ label: '第3页', gesture: 'click' }, [spaced]), click)
})
test('resolved references stay bound to the observed controls', () => {
  const targets = { t0: readBoxes(sample)[0] }
  const raw = JSON.stringify({ actions: [{ name: 'click', target: 't0', x: 900, y: 900 }] })
  assert.deepEqual(resolveTextActions(raw, targets), [{ name: 'click', x: 259, y: 658 }])
  assert.throws(() => resolveTextActions(raw, {}))
})
test('text planner binds a reviewed send to the observed control using labels only', async () => {
  const [box] = readBoxes(sample)
  const messageReview = { recipient: 'Design team', text: 'Ready.' }
  const actions = await textPlan(
    { responses: 'https://example.invalid/v1/responses', token: 'test', model: 'deepseek-v4.1-flash' },
    { goal: 'Send the draft to Design team', config: {}, memory: [], history: [] },
    [{ ...box, text: 'Send' }],
    new AbortController().signal,
    async (url, options) => {
      assert.equal(url.pathname, '/v1/chat/completions')
      assert.equal(options.body.includes('image_url'), false)
      const request = JSON.parse(options.body)
      assert.equal(request.thinking.type, 'disabled')
      assert.match(request.messages[0].content, /chat navigation are ordinary controls/)
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ actions: [{ name: 'click', target: 't0', messageReview }] }) } }],
      })
    },
  )
  assert.equal(actions[0].x, box.x)
  assert.deepEqual(actions[0].messageReview, messageReview)
})

test('DeepSeek reasons over an OCR revision and stays in fast mode on the practice canvas', async () => {
  const config = { responses: 'https://example.invalid/v1/responses', token: 'test', model: 'deepseek-v4.1-flash' }
  const task = {
    goal: { originalRequest: 'Save note', revisions: ['Keep the note open without saving.'] },
    config: {}, memory: [], history: [],
  }
  for (const labels of [readBoxes(sample), null]) {
    await textPlan(config, task, labels, new AbortController().signal, async (_url, { body }) => {
      const request = JSON.parse(body)
      assert.equal(request.thinking.type, labels ? 'enabled' : 'disabled')
      assert.deepEqual(JSON.parse(request.messages.at(-1).content).currentRequest, task.goal)
      return Response.json({ choices: [{ message: { content: '{"actions":[{"name":"done","text":"Left open."}]}' } }] })
    })
  }
})

test('a second layout pass fills gaps without duplicating or merging existing targets', async () => {
  const [first] = readBoxes(sample)
  const next = { ...first, y: 860 }
  const combined = mergeBoxes([first], [{ ...first, x: first.x + 3 }, next])
  assert.deepEqual(combined, [first, next])
})

test('a truncated response is never acted on and one bounded retry counts both requests', async () => {
  const { Activity } = await import('../src/activity.mjs')
  const activity = new Activity()
  const config = {
    responses: 'https://example.invalid/v1/responses',
    token: 'test',
    model: 'deepseek-v4.1-flash',
  }
  const task = { activity, goal: 'hello', config: {}, memory: [], history: [] }
  const attempts = []
  const answer = (reason) =>
    Response.json({
      usage: { prompt_tokens: 30, completion_tokens: 5 },
      choices: [
        {
          finish_reason: reason,
          message: {
            content: JSON.stringify({
              actions: [reason === 'length' ? { name: 'click', x: 45, y: 70 } : { name: 'done', text: 'OK' }],
            }),
          },
        },
      ],
    })
  const actions = await textPlan(config, task, [], new AbortController().signal, async (_url, options) => {
    attempts.push(JSON.parse(options.body).max_tokens)
    return answer(attempts.length === 1 ? 'length' : 'stop')
  })
  assert.deepEqual(attempts, [1400, 2800])
  assert.deepEqual(actions, [{ name: 'done', text: 'OK' }])
  assert.deepEqual(activity.report().tokens, { input: 60, output: 10, total: 70 })
  const failed = new Activity()
  await assert.rejects(
    textPlan(config, { ...task, activity: failed }, [], new AbortController().signal, async () =>
      answer('length'),
    ),
    /output limit/,
  )
  assert.equal(failed.report().requests.length, 2)
  const cancelled = new AbortController()
  let count = 0
  await assert.rejects(
    textPlan(config, task, [], cancelled.signal, async () => {
      count++
      cancelled.abort()
      return answer('length')
    }),
    { name: 'AbortError' },
  )
  assert.equal(count, 1)
})

test('row layout keeps stable IDs and places columns in visual order', async () => {
  const box = { width: 30, height: 18 }
  assert.deepEqual(
    screenRows({
      t0: { ...box, text: '$40', x: 200, y: 101 },
      t1: { ...box, text: 'North', x: 100, y: 103 },
      t2: { ...box, text: 'West', x: 100, y: 125 },
    }),
    [
      [
        ['t1', 'North', 100, 103],
        ['t0', '$40', 200, 101],
      ],
      [['t2', 'West', 100, 125]],
    ],
  )
})

test('text planner separates windows without breaking aligned table columns or changing target IDs', async () => {
  const label = (text, x, y, width = 25) => ({ text, x, y, width, height: 18 })
  const labels = [
    label('Source', 100, 50), label('Destination', 600, 50),
    label('Vendor', 60, 150), label('Lead time', 400, 150),
    label('Oak', 60, 250), label('3 days', 400, 250),
    label('Cedar', 60, 350), label('2 days', 400, 350),
    label('Vendor field', 600, 200), label('Total field', 600, 300), label('Save', 600, 400),
  ]
  const [click] = await textPlan(
    { responses: 'https://example.invalid/v1/responses', token: 'test', model: 'test' },
    { goal: 'Use the table to fill the vendor field', config: {}, memory: [], history: [] },
    labels,
    new AbortController().signal,
    async (_url, { body }) => {
      const { screenColumns } = JSON.parse(JSON.parse(body).messages.at(-1).content)
      assert.deepEqual(screenColumns.map((column) => column.flat().map(([id]) => id)), [
        ['t0', 't2', 't3', 't4', 't5', 't6', 't7'],
        ['t1', 't8', 't9', 't10'],
      ])
      return Response.json({ choices: [{ message: { content: '{"actions":[{"name":"click","target":"t8"}]}' } }] })
    },
  )
  assert.equal(click.x, 600)
  assert.equal(click.y, 200)
})

test('text planner accepts end_turn, cancels failed streams, and rejects empty payloads', async () => {
  const config = {
    responses: 'https://example.invalid/v1/responses',
    token: 'test',
    model: 'deepseek-v4.1-flash',
  }
  const task = { goal: 'Finish', config: {}, memory: [], history: [] }

  const actions = await textPlan(config, task, [], new AbortController().signal, async () =>
    Response.json({
      choices: [
        { finish_reason: 'end_turn', message: { content: '{"actions":[{"name":"done","text":"OK"}]}' } },
      ],
    }),
  )
  assert.deepEqual(actions, [{ name: 'done', text: 'OK' }])

  let cancelled = false
  await assert.rejects(
    textPlan(config, task, [], new AbortController().signal, async () => ({
      ok: false,
      status: 502,
      body: {
        cancel() {
          cancelled = true
        },
      },
    })),
    /Text model HTTP 502/,
  )
  assert.equal(cancelled, true)

  for (const reply of [
    () => new Response('not json', { status: 200 }),
    () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: '   ' } }] }),
  ]) {
    await assert.rejects(textPlan(config, task, [], new AbortController().signal, reply), /Incomplete model/)
  }
})

test('OCR TSV parser ignores malformed rows with non-finite or negative coordinates', () => {
  const malformed =
    sample +
    '\n5\t1\t4\t1\t2\t1\tbad\t10\t20\t12\t95\tIgnored\n5\t1\t4\t1\t3\t1\t-5\t10\t20\t12\t95\tNegative' +
    '\n5\t1\t4\t1\t3\t1\t10\t10\tNaN\t12\t95\tBadWidth' +
    '\n5\t1\t4\t1\t3\t1\t10\t10\t20\t12\tNaN\tUnknownConfidence'
  assert.throws(() => readBoxes(sample.replace('800', 'Infinity')), /image dimensions/)
  assert.deepEqual(readBoxes(malformed), [{ text: 'Save note', x: 259, y: 658, width: 99, height: 23 }])
  assert.deepEqual(readBoxes(sample.replaceAll('\n', '\r\n')), [
    { text: 'Save note', x: 259, y: 658, width: 99, height: 23 },
  ])
})

test('tesseractEnv preserves Windows system variables case-insensitively and keeps POSIX behavior clean', () => {
  const win = tesseractEnv(
    {
      PATH: undefined,
      Path: 'C:\\Program Files\\Tesseract-OCR',
      SystemRoot: 'C:\\Windows',
      windir: 'C:\\Windows',
      PathExt: '.COM;.EXE',
      TEMP: 'C:\\Temp',
      tmp: 'C:\\Tmp',
      tessdata_prefix: 'C:\\tessdata',
      ANTHROPIC_API_KEY: 'secret-key',
    },
    'win32',
    { LANG: 'C.UTF-8', OMP_THREAD_LIMIT: '1' },
  )
  assert.deepEqual(win, {
    LANG: 'C.UTF-8',
    OMP_THREAD_LIMIT: '1',
    PATH: 'C:\\Program Files\\Tesseract-OCR',
    TESSDATA_PREFIX: 'C:\\tessdata',
    SystemRoot: 'C:\\Windows',
    WINDIR: 'C:\\Windows',
    PATHEXT: '.COM;.EXE',
    TEMP: 'C:\\Temp',
    TMP: 'C:\\Tmp',
  })

  const posix = tesseractEnv(
    {
      Path: '/ignored-on-posix',
      PATH: '/usr/bin',
      SystemRoot: 'C:\\Windows',
      WINDIR: 'C:\\Windows',
      PATHEXT: '.EXE',
      TEMP: '/tmp',
      TMP: '/tmp',
      TESSDATA_PREFIX: '/usr/share/tessdata',
      DEEPSEEK_API_KEY: 'secret-key',
    },
    'linux',
    { LANG: 'C.UTF-8', OMP_THREAD_LIMIT: '1' },
  )
  assert.deepEqual(posix, {
    LANG: 'C.UTF-8',
    OMP_THREAD_LIMIT: '1',
    PATH: '/usr/bin',
    TESSDATA_PREFIX: '/usr/share/tessdata',
  })

  assert.deepEqual(tesseractEnv({ Path: '/ignored-without-PATH' }, 'darwin'), {})
})

test('recognize spawns tesseract with windowsHide and sanitized env and guards non-string language', async () => {
  const calls = []
  const fakeExec = (file, args, options, cb) => {
    calls.push({ file, args, options })
    queueMicrotask(() => cb(null, sample.replaceAll('\n', '\r\n')))
    return { stdin: { on() {}, end() {} } }
  }

  const boxes = await recognize('data:image/png;base64,AAAA', new AbortController().signal, 'eng', {
    exec: fakeExec,
    platform: 'win32',
    env: {
      Path: 'C:\\Tesseract',
      SystemRoot: 'C:\\Windows',
      windir: 'C:\\Windows',
      PATHEXT: '.EXE',
      TEMP: 'C:\\Temp',
      TMP: 'C:\\Tmp',
      OPENAI_API_KEY: 'secret',
    },
  })
  assert.deepEqual(boxes, [{ text: 'Save note', x: 259, y: 658, width: 99, height: 23 }])
  assert.equal(calls.length, 2)
  assert.deepEqual(
    calls.map((c) => c.args),
    [
      ['stdin', 'stdout', '-l', 'eng', '--psm', '11', 'tsv'],
      ['stdin', 'stdout', '-l', 'eng', '--psm', '3', 'tsv'],
    ],
  )
  for (const call of calls) {
    assert.equal(call.file, 'tesseract')
    assert.equal(call.options.windowsHide, true)
    assert.equal(call.options.env.PATH, 'C:\\Tesseract')
    assert.equal(call.options.env.SystemRoot, 'C:\\Windows')
    assert.equal(call.options.env.WINDIR, 'C:\\Windows')
    assert.equal(call.options.env.PATHEXT, '.EXE')
    assert.equal(call.options.env.TEMP, 'C:\\Temp')
    assert.equal(call.options.env.TMP, 'C:\\Tmp')
    assert.equal(call.options.env.LANG, 'C.UTF-8')
    assert.equal(call.options.env.OMP_THREAD_LIMIT, '1')
    assert.equal('OPENAI_API_KEY' in call.options.env, false)
  }

  let invoked = 0
  const spyExec = () => {
    invoked++
    throw Error('should not spawn')
  }
  for (const badLanguage of [123, null, true, ['eng'], {}, Symbol('eng'), '../eng', 'e']) {
    await assert.rejects(
      recognize('data:image/png;base64,AAAA', new AbortController().signal, badLanguage, { exec: spyExec }),
      (err) => {
        assert.equal(err.name, 'Error')
        assert.match(err.message, /Invalid OCR language/)
        return true
      },
    )
  }
  assert.equal(invoked, 0)
})

test('recognize decodes base64 once per call and reuses the Buffer across both OCR passes', async () => {
  const rawBytes = Buffer.from('fake-jpeg-bytes-for-ocr-pass-reuse')
  const dataUrl = `data:image/jpeg;base64,${rawBytes.toString('base64')}`
  const pageOnly =
    '1\t1\t0\t0\t0\t0\t0\t0\t800\t560\t-1\t\n5\t1\t5\t1\t1\t1\t400\t120\t80\t20\t96\tPublish'

  const chunks = []
  const fakeExec = (_file, args, _options, cb) => {
    const mode = args[args.indexOf('--psm') + 1]
    return {
      stdin: {
        on() {},
        end(buf) {
          chunks.push(buf)
          queueMicrotask(() => cb(null, mode === '11' ? sample : pageOnly))
        },
      },
    }
  }

  let base64Decodes = 0
  const origFrom = Buffer.from
  Buffer.from = function (...args) {
    if (args[1] === 'base64') base64Decodes++
    return origFrom.apply(this, args)
  }
  try {
    const boxes = await recognize(dataUrl, new AbortController().signal, 'eng', { exec: fakeExec })
    assert.equal(base64Decodes, 1)
    assert.equal(chunks.length, 2)
    assert.ok(Buffer.isBuffer(chunks[0]))
    assert.equal(chunks[0], chunks[1])
    assert.deepEqual(chunks[0], rawBytes)
    assert.deepEqual(boxes, [
      { text: 'Save note', x: 259, y: 658, width: 99, height: 23 },
      { text: 'Publish', x: 550, y: 232, width: 100, height: 36 },
    ])

    // Passing a Buffer directly skips base64 decoding completely and passes it through.
    chunks.length = 0
    base64Decodes = 0
    const directBoxes = await recognize(rawBytes, new AbortController().signal, 'eng', { exec: fakeExec })
    assert.equal(base64Decodes, 0)
    assert.equal(chunks.length, 2)
    assert.equal(chunks[0], rawBytes)
    assert.equal(chunks[1], rawBytes)
    assert.deepEqual(directBoxes, boxes)
  } finally {
    Buffer.from = origFrom
  }
})

test('recognize preserves abort and StalePlan reasons while keeping non-abort OCR failures intact', async () => {
  const abortingExec = (_file, _args, options, cb) => {
    options.signal.addEventListener(
      'abort',
      () => {
        const err = new Error('The operation was aborted', { cause: options.signal.reason })
        err.name = 'AbortError'
        err.code = 'ABORT_ERR'
        cb(err)
      },
      { once: true },
    )
    return { stdin: { on() {}, end() {} } }
  }

  // 1. Default abort rejects with AbortError, not "Local OCR unavailable".
  const ac = new AbortController()
  const abortedRead = recognize('data:image/png;base64,AAAA', ac.signal, 'eng', { exec: abortingExec })
  ac.abort()
  await assert.rejects(abortedRead, { name: 'AbortError' })

  // 2. StalePlan abort reason survives recognize() and createOcrReader().scan() verbatim.
  const stale = new StalePlan('focus')
  const turn = new AbortController()
  const reader = createOcrReader((image, signal, lang) => recognize(image, signal, lang, { exec: abortingExec }))
  const staleRead = reader.scan('data:image/png;base64,AAAA', turn.signal, 'eng')
  turn.abort(stale)
  await assert.rejects(staleRead, (err) => {
    assert.equal(err, stale)
    assert.ok(err instanceof StalePlan)
    assert.equal(err.reason, 'focus')
    return true
  })

  // 3. A callback completing with output after abort still rejects with signal.reason.
  const late = new AbortController()
  const lateCallbacks = []
  const lateExec = (_file, _args, _options, cb) => {
    lateCallbacks.push(cb)
    return { stdin: { on() {}, end() {} } }
  }
  const lateRead = recognize('data:image/png;base64,AAAA', late.signal, 'eng', { exec: lateExec })
  late.abort(new StalePlan('body'))
  for (const cb of lateCallbacks) cb(null, sample)
  await assert.rejects(lateRead, (err) => err instanceof StalePlan && err.reason === 'body')

  // 4. Genuine tesseract failures on a live signal still report Local OCR unavailable.
  const failingExec = (_file, _args, _options, cb) => {
    queueMicrotask(() => cb(Object.assign(new Error('spawn tesseract ENOENT'), { code: 'ENOENT' })))
    return { stdin: { on() {}, end() {} } }
  }
  await assert.rejects(
    recognize('data:image/png;base64,AAAA', new AbortController().signal, 'eng', { exec: failingExec }),
    /Local OCR unavailable/,
  )
})

test('text planner handles fenced JSON edits, array content blocks, unique label punctuation, and optional-param fallback', async () => {
  const labels = [
    { text: 'Note Title:', x: 200, y: 120, width: 80, height: 20 },
    { text: 'Event Name *', x: 200, y: 200, width: 90, height: 20 },
    { text: '|Summary', x: 200, y: 280, width: 70, height: 20 },
  ]
  const targets = Object.fromEntries(labels.map((b, i) => ['t' + i, b]))

  // Markdown-fenced edit JSON resolves cleanly instead of falling back to parseResult and failing on unknown action "edit".
  const fencedEdit = '```json\n{"actions":[{"name":"edit","label":"Note Title","text":"Architecture v2"}]}\n```'
  const resolved = resolveTextActions(fencedEdit, targets, undefined, labels)
  assert.deepEqual(resolved, [
    { name: 'click', x: 200, y: 120 },
    { name: 'key', key: 'primary+a' },
    { name: 'type', text: 'Architecture v2' },
  ])

  // Leading cursor pipe without space and trailing "*" also resolve uniquely.
  const pipeResolved = resolveTextActions(
    JSON.stringify({ actions: [{ name: 'edit', label: 'Summary', text: 'All green' }] }),
    targets,
    undefined,
    labels,
  )
  assert.equal(pipeResolved[0].y, 280)

  const starResolved = resolveTextActions(
    JSON.stringify({ actions: [{ name: 'edit', label: 'Event Name', text: 'Q4' }] }),
    targets,
    undefined,
    labels,
  )
  assert.equal(starResolved[0].y, 200)

  // Duplicate punctuation-equivalent labels must still fail closed as ambiguous.
  const dupLabels = [
    { text: 'Name:', x: 200, y: 100, width: 60, height: 20 },
    { text: 'Name *', x: 200, y: 200, width: 60, height: 20 },
  ]
  const dupTargets = Object.fromEntries(dupLabels.map((b, i) => ['t' + i, b]))
  assert.throws(
    () =>
      resolveTextActions(
        JSON.stringify({ actions: [{ name: 'edit', label: 'Name', text: 'Chris' }] }),
        dupTargets,
        undefined,
        dupLabels,
      ),
    /找到多个相同的控件/,
  )

  // Array message content and single optional-parameter fallback on 400/422.
  const bodies = []
  const actions = await textPlan(
    { responses: 'https://example.invalid/v1/responses', token: 'test', model: 'deepseek-v4.1-flash-1017' },
    { goal: 'Set Note Title to Architecture v2', config: {}, memory: [], history: [] },
    labels,
    new AbortController().signal,
    async (_url, init) => {
      const parsed = JSON.parse(init.body)
      bodies.push(parsed)
      if (bodies.length === 1) {
        return Response.json(
          { error: { param: 'reasoning_effort', code: 'unsupported_parameter', message: 'Unknown parameter: reasoning_effort' } },
          { status: 400 },
        )
      }
      return Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: { content: [{ type: 'text', text: fencedEdit }] },
          },
        ],
      })
    },
  )
  assert.equal(bodies.length, 2)
  assert.equal(bodies[0].reasoning_effort, 'none')
  assert.equal(bodies[1].reasoning_effort, undefined)
  assert.equal(actions[0].name, 'click')
  assert.equal(actions[0].y, 120)
  assert.equal(actions[2].text, 'Architecture v2')
})
