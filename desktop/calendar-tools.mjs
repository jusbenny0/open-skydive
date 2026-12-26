// Main-process controller for calendar & reminder extraction, editable preview,
// macOS EventKit native writes, cross-platform .ics Save As, and safety guards.

import { writeFile } from 'node:fs/promises'
import {
  buildIcs,
  defaultTimeZone,
  draftFingerprint,
  extractCalendarDrafts,
  normalizeAttendees,
  normalizeCalendarDraft,
  suggestIcsFilename,
} from '../src/calendar-draft.mjs'
import {
  calendarError,
  createMacCalendarProvider,
  isAuthorizedForWrite,
  resolveCalendarTarget,
} from './calendar-mac.mjs'

export function createIcsSaveHandler({ dialog, win, write = writeFile }) {
  return async ({ defaultPath, content }, { signal } = {}) => {
    signal?.throwIfAborted()
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Save calendar file (.ics)',
      defaultPath: defaultPath || 'event.ics',
      filters: [{ name: 'iCalendar', extensions: ['ics'] }],
    })
    signal?.throwIfAborted()
    if (canceled || !filePath) return { canceled: true }
    await write(filePath, content, { encoding: 'utf8', signal })
    return { canceled: false, filePath }
  }
}

function sameAttendeeList(expected, provided) {
  const a = normalizeAttendees(expected).map((x) => x.email).sort()
  const b = normalizeAttendees(provided).map((x) => x.email).sort()
  return a.length === b.length && a.every((v, i) => v === b[i])
}

export function createCalendarSession({
  platform = process.platform,
  allowed = () => true,
  provider = createMacCalendarProvider({ platform }),
  saveFile = null,
  inviteSender = null,
  now = () => new Date(),
  timeZone = defaultTimeZone(),
} = {}) {
  const controller = new AbortController()
  const { signal } = controller
  let drafts = []
  let activeIndex = 0
  let revision = 0
  let busy = false
  let closed = false
  const consumedRevisions = new Set()
  const committedFingerprints = new Map()
  const committedRequestKeys = new Map()

  function check() {
    if (closed || signal.aborted) {
      throw calendarError('CANCELLED', 'Calendar session stopped or cancelled')
    }
    if (!allowed()) {
      cancel('disallowed')
      throw calendarError('CANCELLED', 'Calendar session paused or revoked')
    }
  }

  function cancel(reason = 'cancelled') {
    if (closed) return
    closed = true
    drafts = []
    activeIndex = 0
    revision = 0
    if (!signal.aborted) controller.abort(calendarError('CANCELLED', `Calendar session ${reason}`))
  }

  function capabilities() {
    return {
      platform,
      nativeSupported: Boolean(platform === 'darwin' && provider?.available),
      icsSupported: true,
      canSaveIcs: typeof saveFile === 'function',
      canSendNativeInvites: typeof inviteSender === 'function',
    }
  }

  function previewSnapshot() {
    const draft = drafts[activeIndex] || null
    let ics = ''
    let suggestedFilename = 'event.ics'
    if (draft && !draft.errors.length) {
      ics = buildIcs(draft, { includeAttendees: false, dtstamp: now() })
      suggestedFilename = suggestIcsFilename(draft)
    }
    return {
      revision,
      activeIndex,
      drafts,
      draft,
      ics,
      suggestedFilename,
      capabilities: capabilities(),
    }
  }

  async function handleStatus(kind = 'event') {
    check()
    const normalizedKind = kind === 'reminder' ? 'reminder' : 'event'
    if (!provider?.available) {
      return {
        nativeAvailable: false,
        permission: 'unsupported',
        auth: { available: false, event: 'unsupported', reminder: 'unsupported' },
        calendars: [],
        fallback: 'ics',
      }
    }
    const auth = await provider.authorizationStatus({ signal })
    check()
    const permission = auth[normalizedKind]
    if (!isAuthorizedForWrite(normalizedKind, permission)) {
      return {
        nativeAvailable: true,
        authorized: false,
        permission,
        auth,
        calendars: [],
        fallback: 'ics',
      }
    }
    const calendars = await provider.listCalendars(normalizedKind, { signal })
    check()
    return {
      nativeAvailable: true,
      authorized: true,
      permission,
      auth,
      calendars,
      fallback: 'ics',
    }
  }

  async function handleAuthorize({ kind = 'event', explicitUserConsent = false } = {}) {
    check()
    if (explicitUserConsent !== true) {
      throw calendarError('EXPLICIT_CONSENT_REQUIRED', 'Calendar authorization requires explicit user action')
    }
    const normalizedKind = kind === 'reminder' ? 'reminder' : 'event'
    if (!provider?.available) {
      return {
        authorized: false,
        permission: 'unsupported',
        calendars: [],
        fallback: 'ics',
        message: 'Native calendar access is only available on macOS; use .ics export instead',
      }
    }
    const res = await provider.requestAccess(normalizedKind, { signal })
    check()
    if (!res.granted) {
      return {
        authorized: false,
        permission: res.status,
        calendars: [],
        fallback: 'ics',
        message: res.error || `macOS ${normalizedKind} authorization was ${res.status}; you can still save as .ics`,
      }
    }
    const calendars = await provider.listCalendars(normalizedKind, { signal })
    check()
    return {
      authorized: true,
      permission: res.status,
      calendars,
      fallback: 'ics',
    }
  }

  function handleExtract(data = {}) {
    check()
    const extracted = extractCalendarDrafts({
      text: data.text,
      html: data.html,
      selection: data.selection,
      pageTitle: data.pageTitle,
      pageUrl: data.pageUrl,
      now: now(),
      timeZone: data.timeZone || timeZone,
      defaultKind: data.defaultKind,
    })
    drafts = extracted
    activeIndex = Math.min(Math.max(0, Number(data.activeIndex) || 0), Math.max(0, drafts.length - 1))
    revision += 1
    return previewSnapshot()
  }

  function handleUpdate(data = {}) {
    check()
    if (!drafts.length) {
      drafts = [normalizeCalendarDraft({}, { now: now(), defaultTz: timeZone })]
      activeIndex = 0
    }
    if (data.activeIndex !== undefined) {
      const idx = Number(data.activeIndex)
      if (!Number.isInteger(idx) || idx < 0 || idx >= drafts.length) {
        throw calendarError('INVALID_INDEX', 'Selected candidate index is out of range')
      }
      activeIndex = idx
    }
    if (data.patch && typeof data.patch === 'object') {
      const current = drafts[activeIndex]
      const merged = {
        ...current,
        ...data.patch,
        // Drop stale extraction warnings that were explicitly edited unless preserved
        warnings: Array.isArray(data.patch.warnings) ? data.patch.warnings : [],
      }
      if ('startTime' in data.patch && !('endTime' in data.patch) && !merged.allDay && merged.kind === 'event') {
        merged.endTime = current.endTime
      }
      drafts[activeIndex] = normalizeCalendarDraft(merged, { now: now(), defaultTz: timeZone })
    }
    revision += 1
    return previewSnapshot()
  }

  async function handleCommit(data = {}) {
    check()
    const draft = drafts[activeIndex]
    if (!draft) throw calendarError('NO_DRAFT', 'No active calendar preview to commit')
    if (data.approved !== true) {
      throw calendarError('APPROVAL_REQUIRED', 'Explicit user approval is required before creating or saving')
    }
    if (!Number.isInteger(data.revision) || data.revision !== revision) {
      throw calendarError('STALE_REVISION', 'Preview changed; review the latest preview before confirming')
    }
    if (consumedRevisions.has(revision)) {
      throw calendarError('ALREADY_COMMITTED', 'This approved preview has already been committed')
    }
    if (draft.errors.length) {
      throw calendarError('VALIDATION_ERROR', draft.errors.map((e) => e.message).join('; '), { errors: draft.errors })
    }

    const mode = data.mode === 'native' ? 'native' : 'ics'
    const requestKey = typeof data.requestKey === 'string' && data.requestKey.trim() ? data.requestKey.trim() : ''
    const allowDuplicate = data.duplicateDecision === 'create-duplicate'

    if (requestKey && committedRequestKeys.has(requestKey) && !allowDuplicate) {
      return {
        status: 'duplicate',
        source: 'request-key',
        requestKey,
        existing: committedRequestKeys.get(requestKey),
      }
    }

    // Separate invite decision whenever attendees are present.
    let includeAttendees = false
    let invitesOmitted = false
    if (draft.attendees.length > 0) {
      if (data.inviteDecision === 'omit-invites') {
        includeAttendees = false
        invitesOmitted = true
      } else if (data.inviteDecision === 'send-invites') {
        if (data.inviteApproved !== true || !sameAttendeeList(draft.attendees, data.approvedAttendees)) {
          return {
            status: 'needs-invite-decision',
            code: 'INVITE_APPROVAL_REQUIRED',
            attendees: draft.attendees,
            message: 'Confirm the exact attendee list before sending or exporting invites',
          }
        }
        includeAttendees = true
      } else {
        return {
          status: 'needs-invite-decision',
          code: 'INVITE_APPROVAL_REQUIRED',
          attendees: draft.attendees,
          message: 'Attendees detected; choose whether to omit invites or explicitly approve them',
        }
      }
    }

    const effectiveDraft = includeAttendees ? draft : { ...draft, attendees: [] }

    if (mode === 'ics') {
      const fingerprint = draftFingerprint(effectiveDraft)
      if (committedFingerprints.has(fingerprint) && !allowDuplicate) {
        return {
          status: 'duplicate',
          source: 'session',
          fingerprint,
          existing: committedFingerprints.get(fingerprint),
        }
      }
      const ics = buildIcs(effectiveDraft, { includeAttendees, dtstamp: now(), organizer: data.organizer })
      const suggestedFilename = suggestIcsFilename(effectiveDraft)
      if (typeof saveFile !== 'function') {
        throw calendarError('SAVE_HANDLER_MISSING', 'No main-process .ics save handler is configured')
      }
      const saved = await saveFile(
        { defaultPath: suggestedFilename, content: ics, draft: effectiveDraft, includeAttendees },
        { signal },
      )
      check()
      if (!saved || saved.canceled) {
        return { status: 'cancelled', mode: 'ics' }
      }
      const receipt = {
        status: 'saved',
        mode: 'ics',
        filePath: saved.filePath,
        fingerprint,
        includeAttendees,
        invitesOmitted,
        ics,
      }
      consumedRevisions.add(revision)
      committedFingerprints.set(fingerprint, receipt)
      if (requestKey) committedRequestKeys.set(requestKey, receipt)
      return receipt
    }

    // Native macOS EventKit flow
    if (!provider?.available) {
      return {
        status: 'fallback-ics',
        code: 'NATIVE_UNAVAILABLE',
        fallback: 'ics',
        message: 'Native calendar integration is unavailable on this platform; save as .ics instead',
      }
    }
    const auth = await provider.authorizationStatus({ signal })
    check()
    const permission = auth[draft.kind]
    if (!isAuthorizedForWrite(draft.kind, permission)) {
      return {
        status: 'permission-denied',
        code: 'PERMISSION_DENIED',
        permission,
        fallback: 'ics',
        message: `macOS ${draft.kind} permission is ${permission}; authorize first or save as .ics`,
      }
    }

    if (includeAttendees && typeof inviteSender !== 'function') {
      return {
        status: 'invite-requires-ics',
        code: 'INVITE_SEPARATE_REQUIRED',
        fallback: 'ics',
        attendees: draft.attendees,
        message: 'macOS EventKit cannot send invites directly; export an .ics invite or omit attendees',
      }
    }

    const calendars = await provider.listCalendars(draft.kind, { signal })
    check()
    let target
    try {
      target = resolveCalendarTarget(calendars, {
        calendarId: data.calendarId || draft.calendarId,
        calendarName: data.calendarName || draft.calendarName,
      })
    } catch (err) {
      if (err.code === 'AMBIGUOUS_CALENDAR') {
        return {
          status: 'needs-calendar-choice',
          code: 'AMBIGUOUS_CALENDAR',
          matches: err.matches,
          message: err.message,
        }
      }
      throw err
    }

    const targetDraft = {
      ...effectiveDraft,
      calendarId: target.id,
      calendarName: target.title,
    }
    const fingerprint = draftFingerprint(targetDraft)

    if (committedFingerprints.has(fingerprint) && !allowDuplicate) {
      return {
        status: 'duplicate',
        source: 'session',
        fingerprint,
        existing: committedFingerprints.get(fingerprint),
      }
    }

    let dupCheck = { checked: false, duplicates: [] }
    if (!allowDuplicate && typeof provider.findDuplicates === 'function') {
      dupCheck = await provider.findDuplicates(targetDraft, { signal })
      check()
      if (dupCheck.duplicates?.length) {
        return {
          status: 'duplicate',
          source: 'calendar',
          fingerprint,
          existing: dupCheck.duplicates,
        }
      }
    }

    check()
    const entry = includeAttendees
      ? await inviteSender(targetDraft, { target, signal })
      : await provider.createEntry(targetDraft, { signal })
    check()

    const receipt = {
      status: 'created',
      mode: includeAttendees ? 'invite' : 'native',
      entry,
      fingerprint,
      includeAttendees,
      invitesOmitted,
      duplicateCheckSkipped: !allowDuplicate && dupCheck.checked === false,
    }
    consumedRevisions.add(revision)
    committedFingerprints.set(fingerprint, receipt)
    if (requestKey) committedRequestKeys.set(requestKey, receipt)
    return receipt
  }

  async function request(payload = {}) {
    if (payload.action === 'cancel' || payload.action === 'close') {
      cancel(payload.reason || 'closed')
      return { status: 'cancelled' }
    }
    check()
    if (busy) throw calendarError('BUSY', 'Another calendar operation is in progress')
    busy = true
    try {
      switch (payload.action) {
        case 'extract':
        case 'preview':
          return handleExtract(payload)
        case 'update':
          return handleUpdate(payload)
        case 'status':
        case 'calendars':
          return await handleStatus(payload.kind)
        case 'authorize':
          return await handleAuthorize(payload)
        case 'commit':
          return await handleCommit(payload)
        default:
          throw calendarError('UNKNOWN_ACTION', `Unknown calendar action: ${payload.action}`)
      }
    } finally {
      busy = false
    }
  }

  return {
    request,
    cancel,
    close: () => cancel('closed'),
    get signal() {
      return signal
    },
    get revision() {
      return revision
    },
  }
}
