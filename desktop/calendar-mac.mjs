// macOS native EventKit adapter for Calendar events and Reminders.
// Runs via built-in /usr/bin/osascript (JXA + ObjC EventKit bridge) with JSON argv
// so no extra native dependencies or AppleScript UI scripting are required.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { parseDateString, parseTimeString } from '../src/calendar-draft.mjs'

const execFileAsync = promisify(execFile)

const STATUS_MAP = {
  0: 'not-determined',
  1: 'restricted',
  2: 'denied',
  3: 'full-access',
  4: 'write-only',
}

export function mapAuthStatus(code) {
  const n = Number(code)
  return Object.hasOwn(STATUS_MAP, n) ? STATUS_MAP[n] : 'denied'
}

export function isAuthorizedForWrite(kind, status) {
  if (status === 'full-access') return true
  if (kind === 'event' && status === 'write-only') return true
  return false
}

export function calendarError(code, message, extra = {}) {
  const err = Error(message)
  err.code = code
  return Object.assign(err, extra)
}

export function tagDuplicateCalendars(calendars) {
  const counts = new Map()
  for (const cal of calendars) {
    if (!cal.writable) continue
    const key = String(cal.title || '').trim().toLowerCase()
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  return calendars.map((cal) => {
    const key = String(cal.title || '').trim().toLowerCase()
    const duplicateName = Boolean(cal.writable && (counts.get(key) || 0) > 1)
    const displayName = duplicateName && cal.source ? `${cal.title} (${cal.source})` : cal.title
    return { ...cal, duplicateName, displayName }
  })
}

export function resolveCalendarTarget(calendars, { calendarId = '', calendarName = '' } = {}) {
  const list = tagDuplicateCalendars(calendars)
  const writable = list.filter((c) => c.writable)
  if (!writable.length) {
    throw calendarError('NO_WRITABLE_CALENDAR', 'No writable calendar or reminder list is available')
  }
  if (calendarId) {
    const match = list.find((c) => c.id === calendarId)
    if (!match) throw calendarError('CALENDAR_NOT_FOUND', `Calendar ID not found: ${calendarId}`)
    if (!match.writable) throw calendarError('CALENDAR_READ_ONLY', `Calendar "${match.displayName}" is read-only`)
    return match
  }
  if (calendarName) {
    const target = calendarName.trim().toLowerCase()
    const matches = writable.filter((c) => c.title.trim().toLowerCase() === target)
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) {
      throw calendarError(
        'AMBIGUOUS_CALENDAR',
        `Multiple writable calendars are named "${calendarName}"; select one by ID`,
        { matches },
      )
    }
    throw calendarError('CALENDAR_NOT_FOUND', `Calendar not found: ${calendarName}`)
  }
  const def = writable.find((c) => c.isDefault)
  return def || writable[0]
}

// Self-contained JXA script communicating exclusively via JSON argv / stdout.
export const EVENTKIT_JXA = String.raw`
ObjC.import('Foundation');
ObjC.import('EventKit');

function unwrap(v) {
  if (!v || v.isNil && v.isNil()) return null;
  try { return ObjC.unwrap(v); } catch (e) { return null; }
}

function entityTypeFor(kind) {
  return kind === 'reminder' ? 1 : 0;
}

function authStatusCode(kind) {
  return Number($.EKEventStore.authorizationStatusForEntityType(entityTypeFor(kind)));
}

function requestAccessSync(store, kind) {
  var done = false;
  var granted = false;
  var errMsg = null;
  var cb = function (ok, err) {
    granted = Boolean(ok);
    if (err && (!err.isNil || !err.isNil())) {
      errMsg = unwrap(err.localizedDescription) || 'Authorization error';
    }
    done = true;
  };
  if (kind === 'reminder' && store.respondsToSelector('requestFullAccessToRemindersWithCompletion:')) {
    store.requestFullAccessToRemindersWithCompletion(cb);
  } else if (kind !== 'reminder' && store.respondsToSelector('requestFullAccessToEventsWithCompletion:')) {
    store.requestFullAccessToEventsWithCompletion(cb);
  } else {
    store.requestAccessToEntityTypeCompletion(entityTypeFor(kind), cb);
  }
  var deadline = Date.now() + 30000;
  var loop = $.NSRunLoop.currentRunLoop;
  while (!done && Date.now() < deadline) {
    loop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
  }
  return { granted: granted, status: authStatusCode(kind), error: errMsg, timedOut: !done };
}

function listCalendars(store, kind) {
  var et = entityTypeFor(kind);
  var arr = store.calendarsForEntityType(et);
  var defCal = kind === 'reminder' ? store.defaultCalendarForNewReminders : store.defaultCalendarForNewEvents;
  var defId = defCal && (!defCal.isNil || !defCal.isNil()) ? unwrap(defCal.calendarIdentifier) : '';
  var out = [];
  var count = arr ? Number(arr.count) : 0;
  for (var i = 0; i < count; i++) {
    var c = arr.objectAtIndex(i);
    var id = unwrap(c.calendarIdentifier) || '';
    var src = c.source;
    out.push({
      id: id,
      title: unwrap(c.title) || '',
      source: src ? (unwrap(src.title) || '') : '',
      sourceType: src ? Number(src.sourceType) : 0,
      writable: Boolean(c.allowsContentModifications),
      isDefault: Boolean(id && id === defId),
    });
  }
  return out;
}

function isoToNSDate(iso) {
  var ms = Date.parse(iso);
  if (!isFinite(ms)) return null;
  return $.NSDate.dateWithTimeIntervalSince1970(ms / 1000);
}

function nsDateToIso(d) {
  if (!d || (d.isNil && d.isNil())) return null;
  var sec = Number(d.timeIntervalSince1970);
  if (!isFinite(sec)) return null;
  return new Date(Math.round(sec * 1000)).toISOString();
}

function findDuplicates(store, payload) {
  var kind = payload.kind;
  var cal = store.calendarWithIdentifier(payload.calendarId);
  if (!cal || (cal.isNil && cal.isNil())) return [];
  var normTitle = String(payload.title || '').trim().toLowerCase();
  var out = [];
  if (kind === 'reminder') {
    var pred = store.predicateForIncompleteRemindersWithDueDateStartingEndingCalendars(
      payload.windowStartIso ? isoToNSDate(payload.windowStartIso) : null,
      payload.windowEndIso ? isoToNSDate(payload.windowEndIso) : null,
      $.NSArray.arrayWithObject(cal)
    );
    var done = false;
    var items = [];
    store.fetchRemindersMatchingPredicateCompletion(pred, function (reminders) {
      var n = reminders ? Number(reminders.count) : 0;
      for (var i = 0; i < n; i++) {
        var r = reminders.objectAtIndex(i);
        var title = unwrap(r.title) || '';
        if (title.trim().toLowerCase() !== normTitle) continue;
        items.push({
          id: unwrap(r.calendarItemIdentifier) || '',
          title: title,
          calendarId: payload.calendarId,
          calendarName: unwrap(cal.title) || '',
        });
      }
      done = true;
    });
    var deadline = Date.now() + 8000;
    var loop = $.NSRunLoop.currentRunLoop;
    while (!done && Date.now() < deadline) {
      loop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
    }
    return items;
  }
  var startD = isoToNSDate(payload.windowStartIso);
  var endD = isoToNSDate(payload.windowEndIso);
  if (!startD || !endD) return [];
  var evPred = store.predicateForEventsWithStartDateEndDateCalendars(startD, endD, $.NSArray.arrayWithObject(cal));
  var events = store.eventsMatchingPredicate(evPred);
  var count = events ? Number(events.count) : 0;
  for (var j = 0; j < count; j++) {
    var ev = events.objectAtIndex(j);
    var t = unwrap(ev.title) || '';
    if (t.trim().toLowerCase() !== normTitle) continue;
    out.push({
      id: unwrap(ev.eventIdentifier) || '',
      title: t,
      allDay: Boolean(ev.allDay),
      startIso: nsDateToIso(ev.startDate),
      endIso: nsDateToIso(ev.endDate),
      calendarId: payload.calendarId,
      calendarName: unwrap(cal.title) || '',
    });
  }
  return out;
}

function createEntry(store, payload) {
  var cal = store.calendarWithIdentifier(payload.calendarId);
  if (!cal || (cal.isNil && cal.isNil())) {
    return { ok: false, code: 'CALENDAR_NOT_FOUND', error: 'Target calendar not found' };
  }
  var tz = payload.timeZone ? $.NSTimeZone.timeZoneWithName(payload.timeZone) : null;
  var errRef = Ref();
  if (payload.kind === 'reminder') {
    var rem = $.EKReminder.reminderWithEventStore(store);
    rem.calendar = cal;
    rem.title = payload.title;
    if (payload.notes) rem.notes = payload.notes;
    if (payload.url) {
      var u = $.NSURL.URLWithString(payload.url);
      if (u && (!u.isNil || !u.isNil())) rem.URL = u;
    }
    if (payload.priority) rem.priority = Number(payload.priority);
    if (payload.dueParts) {
      var comps = $.NSDateComponents.alloc.init;
      comps.year = payload.dueParts.year;
      comps.month = payload.dueParts.month;
      comps.day = payload.dueParts.day;
      if (payload.hasDueTime && payload.dueParts.hour != null) {
        comps.hour = payload.dueParts.hour;
        comps.minute = payload.dueParts.minute;
      }
      if (tz && (!tz.isNil || !tz.isNil())) comps.timeZone = tz;
      rem.dueDateComponents = comps;
    }
    var okRem = store.saveReminderCommitError(rem, true, errRef);
    if (!okRem) {
      return { ok: false, code: 'SAVE_FAILED', error: unwrap(errRef[0].localizedDescription) || 'Failed to save reminder' };
    }
    return {
      ok: true,
      id: unwrap(rem.calendarItemIdentifier) || '',
      calendarId: payload.calendarId,
      calendarName: unwrap(cal.title) || '',
      source: cal.source ? (unwrap(cal.source.title) || '') : '',
      kind: 'reminder',
    };
  }
  var ev = $.EKEvent.eventWithEventStore(store);
  ev.calendar = cal;
  ev.title = payload.title;
  ev.allDay = Boolean(payload.allDay);
  if (tz && (!tz.isNil || !tz.isNil())) ev.timeZone = tz;
  ev.startDate = isoToNSDate(payload.startIso);
  ev.endDate = isoToNSDate(payload.endIso);
  if (payload.location) ev.location = payload.location;
  if (payload.notes) ev.notes = payload.notes;
  if (payload.url) {
    var evUrl = $.NSURL.URLWithString(payload.url);
    if (evUrl && (!evUrl.isNil || !evUrl.isNil())) ev.URL = evUrl;
  }
  var okEv = store.saveEventSpanCommitError(ev, 0, true, errRef);
  if (!okEv) {
    return { ok: false, code: 'SAVE_FAILED', error: unwrap(errRef[0].localizedDescription) || 'Failed to save event' };
  }
  return {
    ok: true,
    id: unwrap(ev.eventIdentifier) || '',
    calendarId: payload.calendarId,
    calendarName: unwrap(cal.title) || '',
    source: cal.source ? (unwrap(cal.source.title) || '') : '',
    kind: 'event',
  };
}

function run(argv) {
  var payload = JSON.parse(argv[0]);
  var op = payload.op;
  if (op === 'status') {
    return JSON.stringify({
      event: authStatusCode('event'),
      reminder: authStatusCode('reminder'),
    });
  }
  var store = $.EKEventStore.alloc.init;
  if (op === 'requestAccess') {
    return JSON.stringify(requestAccessSync(store, payload.kind));
  }
  if (op === 'listCalendars') {
    return JSON.stringify({ calendars: listCalendars(store, payload.kind) });
  }
  if (op === 'findDuplicates') {
    return JSON.stringify({ duplicates: findDuplicates(store, payload) });
  }
  if (op === 'createEntry') {
    return JSON.stringify(createEntry(store, payload));
  }
  return JSON.stringify({ ok: false, code: 'UNKNOWN_OP', error: 'Unknown EventKit op' });
}
`

function allDayUtcBounds(startDateStr, endDateStr) {
  const s = parseDateString(startDateStr)
  const e = parseDateString(endDateStr || startDateStr)
  const startIso = new Date(Date.UTC(s.year, s.month - 1, s.day, 0, 0, 0)).toISOString()
  const endIso = new Date(Date.UTC(e.year, e.month - 1, e.day, 23, 59, 59)).toISOString()
  return { startIso, endIso }
}

export function createMacCalendarProvider({
  platform = process.platform,
  run = execFileAsync,
  timeoutMs = 15000,
} = {}) {
  const isMac = platform === 'darwin'

  async function invoke(payload, { signal } = {}) {
    if (!isMac) {
      throw calendarError('UNSUPPORTED_PLATFORM', 'Native EventKit calendar integration is only available on macOS')
    }
    signal?.throwIfAborted()
    const { stdout } = await run(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', EVENTKIT_JXA, JSON.stringify(payload)],
      { timeout: timeoutMs, signal, maxBuffer: 4 * 1024 * 1024 },
    )
    signal?.throwIfAborted()
    const text = String(stdout || '').trim()
    if (!text) throw calendarError('EVENTKIT_EMPTY_RESPONSE', 'EventKit helper returned an empty response')
    return JSON.parse(text)
  }

  async function authorizationStatus({ signal } = {}) {
    if (!isMac) {
      return { available: false, event: 'unsupported', reminder: 'unsupported' }
    }
    const raw = await invoke({ op: 'status' }, { signal })
    return {
      available: true,
      event: mapAuthStatus(raw.event),
      reminder: mapAuthStatus(raw.reminder),
    }
  }

  async function requestAccess(kind = 'event', { signal } = {}) {
    const normalizedKind = kind === 'reminder' ? 'reminder' : 'event'
    if (!isMac) {
      return { granted: false, status: 'unsupported', kind: normalizedKind }
    }
    const res = await invoke({ op: 'requestAccess', kind: normalizedKind }, { signal })
    const status = mapAuthStatus(res.status)
    return {
      granted: Boolean(res.granted) && isAuthorizedForWrite(normalizedKind, status),
      status,
      kind: normalizedKind,
      ...(res.error ? { error: res.error } : {}),
      ...(res.timedOut ? { timedOut: true } : {}),
    }
  }

  async function listCalendars(kind = 'event', { signal } = {}) {
    const normalizedKind = kind === 'reminder' ? 'reminder' : 'event'
    const auth = await authorizationStatus({ signal })
    const status = auth[normalizedKind]
    if (!isAuthorizedForWrite(normalizedKind, status)) {
      throw calendarError('PERMISSION_DENIED', `macOS ${normalizedKind} access is ${status}`, { status })
    }
    const res = await invoke({ op: 'listCalendars', kind: normalizedKind }, { signal })
    return tagDuplicateCalendars(res.calendars || [])
  }

  async function findDuplicates(draft, { signal } = {}) {
    const kind = draft.kind === 'reminder' ? 'reminder' : 'event'
    const auth = await authorizationStatus({ signal })
    const status = auth[kind]
    if (status === 'write-only') {
      return { checked: false, reason: 'write-only', duplicates: [] }
    }
    if (status !== 'full-access') {
      throw calendarError('PERMISSION_DENIED', `macOS ${kind} access is ${status}`, { status })
    }
    const calendars = await listCalendars(kind, { signal })
    const target = resolveCalendarTarget(calendars, draft)
    let windowStartIso = null, windowEndIso = null
    if (kind === 'reminder') {
      if (draft.dueDate) {
        const bounds = allDayUtcBounds(draft.dueDate, draft.dueDate)
        windowStartIso = bounds.startIso
        windowEndIso = bounds.endIso
      }
    } else if (draft.allDay) {
      const bounds = allDayUtcBounds(draft.startDate, draft.endDate)
      windowStartIso = bounds.startIso
      windowEndIso = bounds.endIso
    } else {
      const sMs = Date.parse(draft.startIso)
      const eMs = Date.parse(draft.endIso)
      windowStartIso = new Date(sMs - 5 * 60000).toISOString()
      windowEndIso = new Date(eMs + 5 * 60000).toISOString()
    }
    const res = await invoke(
      {
        op: 'findDuplicates',
        kind,
        calendarId: target.id,
        title: draft.title,
        windowStartIso,
        windowEndIso,
      },
      { signal },
    )
    return { checked: true, target, duplicates: res.duplicates || [] }
  }

  async function createEntry(draft, { signal } = {}) {
    const kind = draft.kind === 'reminder' ? 'reminder' : 'event'
    if (Array.isArray(draft.attendees) && draft.attendees.length > 0) {
      throw calendarError(
        'INVITE_SEPARATE_REQUIRED',
        'macOS EventKit cannot silently send invites; export an .ics invite or omit attendees explicitly',
      )
    }
    const auth = await authorizationStatus({ signal })
    const status = auth[kind]
    if (!isAuthorizedForWrite(kind, status)) {
      throw calendarError('PERMISSION_DENIED', `macOS ${kind} access is ${status}`, { status })
    }
    const calendars = await listCalendars(kind, { signal })
    const target = resolveCalendarTarget(calendars, draft)

    const payload = {
      op: 'createEntry',
      kind,
      calendarId: target.id,
      title: draft.title,
      timeZone: draft.timeZone,
      location: draft.location || '',
      notes: draft.notes || '',
      url: draft.url || '',
    }

    if (kind === 'reminder') {
      const dp = draft.dueDate ? parseDateString(draft.dueDate) : null
      const tp = draft.hasDueTime && draft.dueTime ? parseTimeString(draft.dueTime) : null
      payload.priority = draft.priority || 0
      payload.hasDueTime = Boolean(draft.hasDueTime && tp)
      payload.dueParts = dp ? { ...dp, ...(tp ? { hour: tp.hour, minute: tp.minute } : {}) } : null
    } else {
      payload.allDay = Boolean(draft.allDay)
      if (draft.allDay) {
        const bounds = allDayUtcBounds(draft.startDate, draft.endDate)
        payload.startIso = bounds.startIso
        payload.endIso = bounds.endIso
      } else {
        payload.startIso = draft.startIso
        payload.endIso = draft.endIso
      }
    }

    const res = await invoke(payload, { signal })
    if (!res.ok) {
      throw calendarError(res.code || 'SAVE_FAILED', res.error || 'Failed to save calendar entry')
    }
    return {
      created: true,
      id: res.id,
      kind: res.kind,
      calendarId: res.calendarId,
      calendarName: res.calendarName,
      source: res.source || target.source || '',
    }
  }

  return {
    available: isMac,
    authorizationStatus,
    requestAccess,
    listCalendars,
    findDuplicates,
    createEntry,
  }
}
