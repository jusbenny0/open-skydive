import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import {
  buildIcs,
  draftFingerprint,
  extractCalendarDrafts,
  foldIcsLine,
  normalizeCalendarDraft,
  zonedWallTimeToUtc,
} from '../src/calendar-draft.mjs'
import {
  createMacCalendarProvider,
  mapAuthStatus,
  resolveCalendarTarget,
  tagDuplicateCalendars,
} from '../desktop/calendar-mac.mjs'
import { createCalendarSession, createIcsSaveHandler } from '../desktop/calendar-tools.mjs'
import { mountCalendarPreview } from '../ui/calendar-preview.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const readJson = (rel) => JSON.parse(readFileSync(join(here, 'fixtures/calendar', rel), 'utf8'))
const scheduleHtml = readFileSync(join(here, '../tools/fixtures/schedule.html'), 'utf8')

const dstFixtures = readJson('dst-events.json')
const cnFixtures = readJson('chinese-and-overnight.json')
const relFixtures = readJson('relative-ambiguity.json')
const sameNameCals = readJson('same-name-calendars.json')

function createMockProvider({
  available = true,
  eventAuth = 'full-access',
  reminderAuth = 'full-access',
  calendars = sameNameCals,
  duplicates = [],
  grantOnRequest = true,
  delayMs = 0,
} = {}) {
  const calls = []
  const created = []
  let auth = { event: eventAuth, reminder: reminderAuth }
  const wait = async (signal) => {
    if (!delayMs) return
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, delayMs)
      signal?.addEventListener('abort', () => {
        clearTimeout(t)
        reject(signal.reason || Error('aborted'))
      }, { once: true })
    })
  }
  return {
    available,
    calls,
    created,
    setAuth(next) {
      auth = { ...auth, ...next }
    },
    async authorizationStatus({ signal } = {}) {
      calls.push(['authorizationStatus'])
      await wait(signal)
      return { available, ...auth }
    },
    async requestAccess(kind, { signal } = {}) {
      calls.push(['requestAccess', kind])
      await wait(signal)
      if (grantOnRequest) {
        auth[kind] = 'full-access'
        return { granted: true, status: 'full-access', kind }
      }
      auth[kind] = 'denied'
      return { granted: false, status: 'denied', kind, error: 'User denied calendar access' }
    },
    async listCalendars(kind, { signal } = {}) {
      calls.push(['listCalendars', kind])
      await wait(signal)
      return tagDuplicateCalendars(calendars)
    },
    async findDuplicates(draft, { signal } = {}) {
      calls.push(['findDuplicates', draft.title, draft.calendarId])
      await wait(signal)
      return { checked: true, duplicates }
    },
    async createEntry(draft, { signal } = {}) {
      calls.push(['createEntry', draft.kind, draft.title, draft.calendarId])
      await wait(signal)
      const entry = {
        created: true,
        id: 'mock-' + (created.length + 1),
        kind: draft.kind,
        calendarId: draft.calendarId,
        calendarName: draft.calendarName,
        draft,
      }
      created.push(entry)
      return entry
    },
  }
}

test('extracts structured schedule.html sessions with duration, location, and relative weekday ambiguity', () => {
  const drafts = extractCalendarDrafts({
    html: scheduleHtml,
    pageUrl: 'https://studio.example.test/schedule',
    now: new Date('2026-05-11T08:00:00Z'), // Monday
    timeZone: 'America/New_York',
  })
  assert.equal(drafts.length, 2)
  assert.equal(drafts[0].title, 'Practical Color Theory · Morning session')
  assert.equal(drafts[0].startDate, '2026-05-14') // upcoming Thursday
  assert.equal(drafts[0].startTime, '09:30')
  assert.equal(drafts[0].endTime, '11:00') // 90-minute workshop
  assert.equal(drafts[0].location, 'Studio 2 · North wing')
  assert.ok(drafts[0].warnings.some((w) => w.code === 'relative-weekday-ambiguous'))

  assert.equal(drafts[1].title, 'Practical Color Theory · Evening session')
  assert.equal(drafts[1].startTime, '17:00')
  assert.equal(drafts[1].endTime, '18:30')
  assert.equal(drafts[1].location, 'Studio 1 · South wing')
})

test('extracts selected text using page context without overwriting explicit selection', () => {
  const [draft] = extractCalendarDrafts({
    html: scheduleHtml,
    selection: '17:00 Evening session Studio 1 · South wing',
    pageTitle: 'Studio Schedule',
    now: new Date('2026-05-11T08:00:00Z'),
    timeZone: 'America/New_York',
  })
  assert.equal(draft.startDate, '2026-05-14')
  assert.equal(draft.startTime, '17:00')
  assert.equal(draft.endTime, '18:30')
})

test('DST spring-forward gap, spring-forward crossing, and fall-back overlap are handled accurately', () => {
  // Spring-forward nonexistent wall time 02:30 -> adjusted to 03:30 EDT (-04:00 = 07:30Z)
  const [gap] = extractCalendarDrafts({
    text: dstFixtures.springForwardGap.text,
    timeZone: dstFixtures.springForwardGap.timeZone,
    now: new Date(dstFixtures.springForwardGap.now),
  })
  assert.equal(gap.dstStatus, 'gap')
  assert.equal(gap.startTime, '03:30')
  assert.equal(gap.startIso, '2026-03-08T07:30:00.000Z')
  assert.ok(gap.warnings.some((w) => w.code === 'dst-gap'))

  // Crossing spring-forward: 01:30 EST (06:30Z) + 90 min = 08:00Z = 04:00 EDT
  const [crossSpring] = extractCalendarDrafts({
    text: dstFixtures.springForwardCross.text,
    timeZone: dstFixtures.springForwardCross.timeZone,
    now: new Date(dstFixtures.springForwardCross.now),
  })
  assert.equal(crossSpring.startIso, '2026-03-08T06:30:00.000Z')
  assert.equal(crossSpring.endIso, '2026-03-08T08:00:00.000Z')
  assert.equal(crossSpring.endTime, '04:00')
  assert.ok(crossSpring.warnings.some((w) => w.code === 'dst-transition-crossed'))

  // Fall-back ambiguous wall time 01:30 occurs twice (EDT 05:30Z and EST 06:30Z)
  const [fallBack] = extractCalendarDrafts({
    text: dstFixtures.fallBackAmbiguous.text,
    timeZone: dstFixtures.fallBackAmbiguous.timeZone,
    now: new Date(dstFixtures.fallBackAmbiguous.now),
  })
  assert.equal(fallBack.dstStatus, 'ambiguous')
  assert.equal(fallBack.dstAlternatives.length, 2)
  assert.equal(fallBack.startIso, '2026-11-01T05:30:00.000Z') // earlier (EDT) default
  assert.ok(fallBack.warnings.some((w) => w.code === 'dst-ambiguous'))

  // Switching disambiguation to 'later' selects EST (06:30Z)
  const later = normalizeCalendarDraft({ ...fallBack, dstDisambiguation: 'later', endTime: null, durationMinutes: 60 })
  assert.equal(later.startIso, '2026-11-01T06:30:00.000Z')
  assert.equal(later.endIso, '2026-11-01T07:30:00.000Z')

  // Crossing fall-back: 00:30 EDT (04:30Z) + 120 min = 06:30Z = 01:30 EST
  const [crossFall] = extractCalendarDrafts({
    text: dstFixtures.fallBackCross.text,
    timeZone: dstFixtures.fallBackCross.timeZone,
    now: new Date(dstFixtures.fallBackCross.now),
  })
  assert.equal(crossFall.startIso, '2026-11-01T04:30:00.000Z')
  assert.equal(crossFall.endIso, '2026-11-01T06:30:00.000Z')
  assert.equal(crossFall.endTime, '01:30')

  // Direct DST helper sanity check
  const direct = zonedWallTimeToUtc({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, 'America/New_York', {
    disambiguation: 'later',
  })
  assert.equal(direct.iso, '2026-11-01T06:30:00.000Z')
})

test('relative time, meridiem, and timezone ambiguity emit structured warnings', () => {
  const now = new Date(relFixtures.now)
  const [d1] = extractCalendarDrafts({ text: relFixtures.cases.nextFridayMeridiem, now, timeZone: relFixtures.timeZone })
  assert.ok(d1.warnings.some((w) => w.code === 'relative-next-week-ambiguous'))
  assert.ok(d1.warnings.some((w) => w.code === 'meridiem-ambiguous'))

  const [d2] = extractCalendarDrafts({ text: relFixtures.cases.zhNextWednesday, now, timeZone: relFixtures.timeZone })
  assert.equal(d2.startTime, '14:00')
  assert.ok(d2.warnings.some((w) => w.code === 'relative-next-week-ambiguous'))

  const [d3] = extractCalendarDrafts({ text: relFixtures.cases.ambiguousTimezone, now, timeZone: 'UTC' })
  assert.ok(d3.warnings.some((w) => w.code === 'timezone-ambiguous'))
})

test('Chinese events, overnight cross-day, all-day multi-day, reminders, and UTF-8 .ics folding', () => {
  // 1. Chinese timed event with location and attendees
  const [cn] = extractCalendarDrafts({
    text: cnFixtures.chineseMeeting.text,
    timeZone: cnFixtures.chineseMeeting.timeZone,
    now: new Date(cnFixtures.chineseMeeting.now),
  })
  assert.equal(cn.kind, 'event')
  assert.equal(cn.startDate, '2026-05-12')
  assert.equal(cn.startTime, '14:30')
  assert.equal(cn.endTime, '16:00')
  assert.equal(cn.location, '上海张江科研楼302室')
  assert.equal(cn.attendees.length, 2)
  assert.equal(cn.hasInvites, true)
  // Default .ics preview must NOT emit ATTENDEE or METHOD:REQUEST
  const icsPublish = buildIcs(cn, { includeAttendees: false })
  assert.match(icsPublish, /METHOD:PUBLISH/)
  assert.doesNotMatch(icsPublish, /ATTENDEE/)
  // Explicit includeAttendees emits METHOD:REQUEST + ATTENDEE lines
  const icsInvite = buildIcs(cn, { includeAttendees: true })
  assert.match(icsInvite, /METHOD:REQUEST/)
  assert.match(icsInvite, /ATTENDEE;.*mailto:wang@example\.test/)

  // Verify every folded line is <= 75 UTF-8 octets and decodes cleanly without U+FFFD replacement chars
  const longCjkLine = 'SUMMARY:' + '模型评测进度同步会与跨时区会议纪要'.repeat(4)
  const folded = foldIcsLine(longCjkLine)
  const encoder = new TextEncoder()
  for (const part of folded.split('\r\n')) {
    assert.ok(encoder.encode(part).length <= 75, `Line exceeded 75 bytes: ${encoder.encode(part).length}`)
    assert.ok(!part.includes('\uFFFD'))
  }
  assert.equal(folded.replace(/\r\n /g, ''), longCjkLine)

  // 2. Chinese overnight cross-day (晚上10点到次日凌晨1点)
  const [overnight] = extractCalendarDrafts({
    text: cnFixtures.chineseOvernight.text,
    timeZone: cnFixtures.chineseOvernight.timeZone,
    now: new Date(cnFixtures.chineseOvernight.now),
  })
  assert.equal(overnight.startDate, '2026-05-11')
  assert.equal(overnight.startTime, '22:00')
  assert.equal(overnight.endDate, '2026-05-12')
  assert.equal(overnight.endTime, '01:00')
  assert.equal(overnight.crossesDay, true)
  assert.equal(overnight.location, '北京数据中心B座')

  // 3. Multi-day all-day event (RFC 5545 exclusive DTEND = 20260504)
  const [allDay] = extractCalendarDrafts({
    text: cnFixtures.chineseAllDayMulti.text,
    timeZone: cnFixtures.chineseAllDayMulti.timeZone,
    now: new Date(cnFixtures.chineseAllDayMulti.now),
  })
  assert.equal(allDay.allDay, true)
  assert.equal(allDay.startDate, '2026-05-01')
  assert.equal(allDay.endDate, '2026-05-03')
  assert.equal(allDay.exclusiveEndDate, '2026-05-04')
  const allDayIcs = buildIcs(allDay)
  assert.match(allDayIcs, /DTSTART;VALUE=DATE:20260501/)
  assert.match(allDayIcs, /DTEND;VALUE=DATE:20260504/)

  // 4. Chinese reminder -> VTODO
  const [rem] = extractCalendarDrafts({
    text: cnFixtures.chineseReminder.text,
    timeZone: cnFixtures.chineseReminder.timeZone,
    now: new Date(cnFixtures.chineseReminder.now),
  })
  assert.equal(rem.kind, 'reminder')
  assert.equal(rem.dueDate, '2026-05-12')
  assert.equal(rem.dueTime, '09:00')
  const remIcs = buildIcs(rem)
  assert.match(remIcs, /BEGIN:VTODO/)
  assert.match(remIcs, /DUE:20260512T010000Z/)

  // 5. English overnight (22:00 - 01:30)
  const [enOvernight] = extractCalendarDrafts({
    text: cnFixtures.englishOvernight.text,
    timeZone: cnFixtures.englishOvernight.timeZone,
    now: new Date(cnFixtures.englishOvernight.now),
  })
  assert.equal(enOvernight.startDate, '2026-06-10')
  assert.equal(enOvernight.endDate, '2026-06-11')
  assert.equal(enOvernight.crossesDay, true)
})

test('same-name calendars refuse ambiguous title-only selection and resolve unambiguously by calendarId', () => {
  const tagged = tagDuplicateCalendars(sameNameCals)
  assert.equal(tagged[0].duplicateName, true)
  assert.equal(tagged[0].displayName, 'Work (iCloud)')
  assert.equal(tagged[1].duplicateName, true)
  assert.equal(tagged[1].displayName, 'Work (Exchange)')
  assert.equal(tagged[2].duplicateName, false)

  assert.throws(
    () => resolveCalendarTarget(sameNameCals, { calendarName: 'Work' }),
    (err) => err.code === 'AMBIGUOUS_CALENDAR' && err.matches.length === 2,
  )
  assert.throws(
    () => resolveCalendarTarget(sameNameCals, { calendarId: 'cal-holidays' }),
    (err) => err.code === 'CALENDAR_READ_ONLY',
  )
  const resolved = resolveCalendarTarget(sameNameCals, { calendarId: 'cal-icloud-work' })
  assert.equal(resolved.id, 'cal-icloud-work')
  assert.equal(resolved.source, 'iCloud')
})

test('create, invite, and duplicate writes are enforced separately with one-shot revisions', async () => {
  const provider = createMockProvider()
  const savedFiles = []
  const session = createCalendarSession({
    platform: 'darwin',
    provider,
    saveFile: async (payload) => {
      savedFiles.push(payload)
      return { canceled: false, filePath: '/tmp/' + payload.defaultPath }
    },
    now: () => new Date('2026-05-10T02:00:00Z'),
    timeZone: 'Asia/Shanghai',
  })

  // Extract Chinese meeting WITH attendees
  const p1 = await session.request({ action: 'extract', text: cnFixtures.chineseMeeting.text })
  assert.equal(p1.revision, 1)
  assert.equal(p1.draft.attendees.length, 2)

  // Missing explicit approval is rejected
  await assert.rejects(
    session.request({ action: 'commit', mode: 'native', revision: 1 }),
    (err) => err.code === 'APPROVAL_REQUIRED',
  )

  // Attendees present without inviteDecision -> blocked
  const needInvite = await session.request({ action: 'commit', mode: 'native', revision: 1, approved: true })
  assert.equal(needInvite.status, 'needs-invite-decision')
  assert.equal(provider.created.length, 0)

  // send-invites without matching approvedAttendees -> blocked
  const mismatchInvite = await session.request({
    action: 'commit',
    mode: 'ics',
    revision: 1,
    approved: true,
    inviteDecision: 'send-invites',
    inviteApproved: true,
    approvedAttendees: ['wang@example.test'], // missing li@example.test
  })
  assert.equal(mismatchInvite.status, 'needs-invite-decision')
  assert.equal(savedFiles.length, 0)

  // Native mode with send-invites (no native inviteSender) refuses silent EventKit drop -> suggests .ics
  const nativeInvite = await session.request({
    action: 'commit',
    mode: 'native',
    revision: 1,
    approved: true,
    inviteDecision: 'send-invites',
    inviteApproved: true,
    approvedAttendees: ['wang@example.test', 'li@example.test'],
  })
  assert.equal(nativeInvite.status, 'invite-requires-ics')
  assert.equal(provider.created.length, 0)

  // Same-name calendar ambiguity via calendarName='Work' without calendarId -> blocked
  const p2 = await session.request({ action: 'update', patch: { calendarName: 'Work' } })
  assert.equal(p2.revision, 2)
  // Stale revision 1 is now rejected!
  await assert.rejects(
    session.request({ action: 'commit', mode: 'native', revision: 1, approved: true, inviteDecision: 'omit-invites' }),
    (err) => err.code === 'STALE_REVISION',
  )
  const ambig = await session.request({
    action: 'commit',
    mode: 'native',
    revision: 2,
    approved: true,
    inviteDecision: 'omit-invites',
  })
  assert.equal(ambig.status, 'needs-calendar-choice')
  assert.equal(ambig.matches.length, 2)
  assert.equal(provider.created.length, 0)

  // Disambiguate calendar by ID, commit locally with omit-invites -> creates ONCE without attendees
  const p3 = await session.request({ action: 'update', patch: { calendarId: 'cal-icloud-work' } })
  const created = await session.request({
    action: 'commit',
    mode: 'native',
    revision: p3.revision,
    approved: true,
    inviteDecision: 'omit-invites',
    requestKey: 'req-001',
  })
  assert.equal(created.status, 'created')
  assert.equal(created.invitesOmitted, true)
  assert.equal(provider.created.length, 1)
  assert.deepEqual(provider.created[0].draft.attendees, [])
  assert.equal(provider.created[0].calendarId, 'cal-icloud-work')

  // Replaying same revision is rejected (one-shot)
  await assert.rejects(
    session.request({
      action: 'commit',
      mode: 'native',
      revision: p3.revision,
      approved: true,
      inviteDecision: 'omit-invites',
    }),
    (err) => err.code === 'ALREADY_COMMITTED',
  )

  // Fresh revision with identical fingerprint or same requestKey -> detected as duplicate, no write!
  const p4 = await session.request({ action: 'update', patch: { notes: 're-checked' } })
  const dupKey = await session.request({
    action: 'commit',
    mode: 'native',
    revision: p4.revision,
    approved: true,
    inviteDecision: 'omit-invites',
    requestKey: 'req-001',
  })
  assert.equal(dupKey.status, 'duplicate')
  assert.equal(dupKey.source, 'request-key')
  assert.equal(provider.created.length, 1)

  const dupFp = await session.request({
    action: 'commit',
    mode: 'native',
    revision: p4.revision,
    approved: true,
    inviteDecision: 'omit-invites',
  })
  assert.equal(dupFp.status, 'duplicate')
  assert.equal(dupFp.source, 'session')
  assert.equal(provider.created.length, 1)

  // Explicit duplicate override creates intentionally
  const forced = await session.request({
    action: 'commit',
    mode: 'native',
    revision: p4.revision,
    approved: true,
    inviteDecision: 'omit-invites',
    duplicateDecision: 'create-duplicate',
  })
  assert.equal(forced.status, 'created')
  assert.equal(provider.created.length, 2)

  // Separate .ics invite export with exact attendee approval succeeds cleanly
  const p5 = await session.request({ action: 'update', patch: { title: '模型评测进度同步会（邀请版）' } })
  const savedInvite = await session.request({
    action: 'commit',
    mode: 'ics',
    revision: p5.revision,
    approved: true,
    inviteDecision: 'send-invites',
    inviteApproved: true,
    approvedAttendees: ['wang@example.test', 'li@example.test'],
  })
  assert.equal(savedInvite.status, 'saved')
  assert.equal(savedInvite.includeAttendees, true)
  assert.match(savedInvite.ics, /METHOD:REQUEST/)
  assert.equal(savedFiles.length, 1)
})

test('provider-side existing duplicate pauses before native write', async () => {
  const provider = createMockProvider({
    duplicates: [{ id: 'existing-1', title: 'Standup', calendarId: 'cal-exchange-work' }],
  })
  const session = createCalendarSession({
    platform: 'darwin',
    provider,
    now: () => new Date('2026-05-10T02:00:00Z'),
    timeZone: 'UTC',
  })
  const p = await session.request({ action: 'extract', text: '2026-05-12 09:00-09:30 Standup' })
  const res = await session.request({ action: 'commit', mode: 'native', revision: p.revision, approved: true })
  assert.equal(res.status, 'duplicate')
  assert.equal(res.source, 'calendar')
  assert.equal(provider.created.length, 0)
})

test('stop / cancel / revoked allowed() blocks in-flight and subsequent writes', async () => {
  let allow = true
  const provider = createMockProvider({ delayMs: 40 })
  const session = createCalendarSession({
    platform: 'darwin',
    allowed: () => allow,
    provider,
    now: () => new Date('2026-05-10T02:00:00Z'),
    timeZone: 'UTC',
  })
  const p = await session.request({ action: 'extract', text: '2026-05-12 09:00-10:00 Planning' })
  const pending = session.request({ action: 'commit', mode: 'native', revision: p.revision, approved: true })
  session.cancel('esc')
  await assert.rejects(pending, (err) => err.code === 'CANCELLED')
  assert.equal(provider.created.length, 0)

  // Session with allowed() flipped to false cannot proceed
  const session2 = createCalendarSession({
    platform: 'darwin',
    allowed: () => allow,
    provider,
  })
  const p2 = await session2.request({ action: 'extract', text: '2026-05-12 10:00-11:00 Review' })
  allow = false
  await assert.rejects(
    session2.request({ action: 'commit', mode: 'native', revision: p2.revision, approved: true }),
    (err) => err.code === 'CANCELLED',
  )
  assert.equal(provider.created.length, 0)
})

test('authorization denial never writes natively and falls back cleanly to .ics Save As', async () => {
  const provider = createMockProvider({ eventAuth: 'not-determined', grantOnRequest: false })
  const saved = []
  const session = createCalendarSession({
    platform: 'darwin',
    provider,
    saveFile: async (payload) => {
      saved.push(payload)
      return { canceled: false, filePath: '/tmp/fallback.ics' }
    },
    now: () => new Date('2026-05-10T02:00:00Z'),
    timeZone: 'UTC',
  })

  const p = await session.request({ action: 'extract', text: '2026-05-12 14:00-15:00 Design critique' })
  // Extraction must NOT trigger macOS authorization prompts
  assert.equal(provider.calls.length, 0)

  // Authorize without explicitUserConsent is rejected
  await assert.rejects(
    session.request({ action: 'authorize', kind: 'event' }),
    (err) => err.code === 'EXPLICIT_CONSENT_REQUIRED',
  )

  // Explicit user authorize denied -> returns fallback: 'ics'
  const authRes = await session.request({ action: 'authorize', kind: 'event', explicitUserConsent: true })
  assert.equal(authRes.authorized, false)
  assert.equal(authRes.permission, 'denied')
  assert.equal(authRes.fallback, 'ics')

  // Attempting native commit while denied returns permission-denied and writes nothing
  const nativeRes = await session.request({ action: 'commit', mode: 'native', revision: p.revision, approved: true })
  assert.equal(nativeRes.status, 'permission-denied')
  assert.equal(nativeRes.fallback, 'ics')
  assert.equal(provider.created.length, 0)

  // Cross-platform .ics Save As works immediately on the same draft
  const icsRes = await session.request({ action: 'commit', mode: 'ics', revision: p.revision, approved: true })
  assert.equal(icsRes.status, 'saved')
  assert.equal(icsRes.filePath, '/tmp/fallback.ics')
  assert.equal(saved.length, 1)
  assert.match(saved[0].content, /BEGIN:VEVENT/)
})

test('createIcsSaveHandler writes only after explicit Save dialog confirmation', async () => {
  const writes = []
  const handler = createIcsSaveHandler({
    win: {},
    dialog: {
      showSaveDialog: async () => ({ canceled: false, filePath: '/tmp/test-event.ics' }),
    },
    write: async (path, content) => {
      writes.push({ path, content })
    },
  })
  const res = await handler({ defaultPath: 'test-event.ics', content: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n' })
  assert.deepEqual(res, { canceled: false, filePath: '/tmp/test-event.ics' })
  assert.equal(writes.length, 1)

  const cancelHandler = createIcsSaveHandler({
    win: {},
    dialog: { showSaveDialog: async () => ({ canceled: true }) },
    write: () => assert.fail('Must not write when cancelled'),
  })
  assert.deepEqual(await cancelHandler({ defaultPath: 'a.ics', content: 'x' }), { canceled: true })
})

test('macOS EventKit adapter maps auth codes, passes JSON argv safely, and refuses attendees', async () => {
  assert.equal(mapAuthStatus(0), 'not-determined')
  assert.equal(mapAuthStatus(1), 'restricted')
  assert.equal(mapAuthStatus(2), 'denied')
  assert.equal(mapAuthStatus(3), 'full-access')
  assert.equal(mapAuthStatus(4), 'write-only')

  const invocations = []
  const adapter = createMacCalendarProvider({
    platform: 'darwin',
    run: async (bin, args) => {
      assert.equal(bin, '/usr/bin/osascript')
      assert.equal(args[0], '-l')
      assert.equal(args[1], 'JavaScript')
      const payload = JSON.parse(args[4])
      invocations.push(payload)
      if (payload.op === 'status') return { stdout: JSON.stringify({ event: 3, reminder: 3 }) }
      if (payload.op === 'listCalendars') return { stdout: JSON.stringify({ calendars: sameNameCals }) }
      if (payload.op === 'createEntry') {
        return {
          stdout: JSON.stringify({
            ok: true,
            id: 'ek-123',
            calendarId: payload.calendarId,
            calendarName: 'Work',
            source: 'iCloud',
            kind: payload.kind,
          }),
        }
      }
      return { stdout: JSON.stringify({ duplicates: [] }) }
    },
  })

  const status = await adapter.authorizationStatus()
  assert.deepEqual(status, { available: true, event: 'full-access', reminder: 'full-access' })

  const draftWithAttendee = normalizeCalendarDraft({
    title: 'Sync',
    startDate: '2026-05-12',
    startTime: '10:00',
    endDate: '2026-05-12',
    endTime: '11:00',
    timeZone: 'UTC',
    attendees: ['bob@example.test'],
  })
  await assert.rejects(adapter.createEntry(draftWithAttendee), (err) => err.code === 'INVITE_SEPARATE_REQUIRED')

  const cleanDraft = normalizeCalendarDraft({
    title: 'Local Focus',
    startDate: '2026-05-12',
    startTime: '10:00',
    endDate: '2026-05-12',
    endTime: '11:00',
    timeZone: 'America/New_York',
    calendarId: 'cal-icloud-work',
  })
  const created = await adapter.createEntry(cleanDraft)
  assert.equal(created.id, 'ek-123')
  assert.equal(invocations.at(-1).op, 'createEntry')
  assert.equal(invocations.at(-1).calendarId, 'cal-icloud-work')
  assert.equal(invocations.at(-1).timeZone, 'America/New_York')
  assert.ok(draftFingerprint(cleanDraft).includes('cal-icloud-work'))
})

test('mountCalendarPreview renders editable controls, disambiguates calendars, handles Escape, and disposes cleanly', async () => {
  // Minimal headless DOM stub for browser-free node:test verification
  function makeNode(tag, doc) {
    const node = {
      tagName: tag.toUpperCase(),
      ownerDocument: doc,
      children: [],
      attributes: {},
      listeners: new Map(),
      className: '',
      value: '',
      checked: false,
      disabled: false,
      selected: false,
      _text: '',
      parentNode: null,
      setAttribute(k, v) {
        this.attributes[k] = String(v)
      },
      getAttribute(k) {
        return this.attributes[k] ?? null
      },
      appendChild(child) {
        child.parentNode = this
        this.children.push(child)
        return child
      },
      remove() {
        if (!this.parentNode) return
        const idx = this.parentNode.children.indexOf(this)
        if (idx >= 0) this.parentNode.children.splice(idx, 1)
        this.parentNode = null
      },
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set())
        this.listeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        this.listeners.get(type)?.delete(fn)
      },
      dispatch(type, event = {}) {
        for (const fn of [...(this.listeners.get(type) || [])]) fn(event)
      },
      find(pred) {
        if (pred(this)) return this
        for (const c of this.children) {
          const hit = c.find(pred)
          if (hit) return hit
        }
        return null
      },
      get textContent() {
        return this._text || this.children.map((c) => c.textContent).join('')
      },
      set textContent(v) {
        this._text = String(v)
        this.children = []
      },
      set innerHTML(v) {
        if (v === '') {
          this.children = []
          this._text = ''
        }
      },
    }
    return node
  }

  const doc = {
    documentElement: { lang: 'zh-CN' },
    head: null,
    createElement(tag) {
      return makeNode(tag, doc)
    },
    getElementById() {
      return null
    },
  }
  doc.head = makeNode('head', doc)
  const root = makeNode('div', doc)

  const provider = createMockProvider()
  const session = createCalendarSession({
    platform: 'darwin',
    provider,
    saveFile: async (p) => ({ canceled: false, filePath: '/tmp/' + p.defaultPath }),
    now: () => new Date('2026-05-10T02:00:00Z'),
    timeZone: 'Asia/Shanghai',
  })

  const completed = []
  const cancelled = []
  const ui = mountCalendarPreview(root, {
    lang: 'zh-CN',
    call: (op, data) => {
      assert.equal(op, 'calendar')
      return session.request(data)
    },
    onComplete: (res) => completed.push(res),
    onCancel: (reason) => cancelled.push(reason),
  })

  await ui.load({ text: cnFixtures.chineseMeeting.text })
  const state = ui.getState()
  assert.equal(state.draft.title.includes('模型评测进度同步会'), true)
  assert.equal(state.calendars.length, 3)

  // Verify calendar selector displays disambiguated same-name labels
  const calSelect = root.find((n) => n.getAttribute('data-field') === 'calendarId')
  assert.ok(calSelect)
  assert.ok(calSelect.children.some((opt) => opt.textContent === 'Work (iCloud)'))
  assert.ok(calSelect.children.some((opt) => opt.textContent === 'Work (Exchange)'))

  // Select iCloud Work calendar and commit locally (omit-invites default)
  calSelect.value = 'cal-icloud-work'
  calSelect.dispatch('change')
  await new Promise((r) => setTimeout(r, 10))
  const commitRes = await ui.commit('native')
  assert.equal(commitRes.status, 'created')
  assert.equal(completed.length, 1)

  // Escape key cancels cleanly
  const section = root.children[0]
  section.dispatch('keydown', { key: 'Escape' })
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(cancelled, ['escape'])

  // Dispose removes container cleanly
  ui.dispose()
  assert.equal(root.children.length, 0)
})

test('non-macOS platforms fall back cleanly to .ics preview and Save As without native calls', async () => {
  const saved = []
  const session = createCalendarSession({
    platform: 'win32',
    saveFile: async (payload) => {
      saved.push(payload)
      return { canceled: false, filePath: 'C:\\Users\\test\\schedule.ics' }
    },
    now: () => new Date('2026-05-10T02:00:00Z'),
    timeZone: 'Asia/Shanghai',
  })
  const st = await session.request({ action: 'status', kind: 'event' })
  assert.equal(st.nativeAvailable, false)
  assert.equal(st.fallback, 'ics')

  const p = await session.request({ action: 'extract', text: cnFixtures.chineseReminder.text })
  assert.equal(p.draft.kind, 'reminder')
  assert.match(p.ics, /BEGIN:VTODO/)

  const nativeAttempt = await session.request({ action: 'commit', mode: 'native', revision: p.revision, approved: true })
  assert.equal(nativeAttempt.status, 'fallback-ics')

  const icsRes = await session.request({ action: 'commit', mode: 'ics', revision: p.revision, approved: true })
  assert.equal(icsRes.status, 'saved')
  assert.equal(saved.length, 1)
  assert.match(saved[0].content, /BEGIN:VTODO/)
})
