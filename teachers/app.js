/* ==========================================================================
   Πρόγραμμα Καθηγητών — 7ο ΓΕΛ Ηρακλείου
   The teachers' side of the same timetable: ../data/schedule.json, read by
   teacher instead of by class. Vanilla JS, no build step.

   A good half of this file — the clock, loading and updating the timetable,
   themes, the service worker — is ../app.js's, function for function, so the
   student app stays a file of its own that nothing here can break. Fix one of
   those functions there and here: tools/test/teachers.test.mjs lists them and
   fails when the two differ.
   ========================================================================== */
'use strict';

/* -------------------------------------------------------------- configuration */

// Its own version, apart from the student app's. Keep sw.js's in step.
const APP_VERSION = '1.1.0';

/* The students' file, on this app's own address: `data` is a link to the same
   folder, so one published timetable updates both apps. */
const REMOTE_SCHEDULE_URL = 'data/schedule.json';
const BUNDLED_SCHEDULE_URL = 'data/schedule.json';

const SCHEMA_VERSION = 1;
const KEY_TEACHER = 'gel7t.teacher.v1';
const KEY_DUTIES = 'gel7t.duties.v1';
const KEY_SCHEDULE = 'gel7t.schedule.v1';
// Which ended timetable the «έχει λήξει» popup has been acknowledged for.
const KEY_STALE_ACK = 'gel7t.staleack.v1';
const STALE_ACK_DELAY_MS = 2000;
const STALE_HOLD_MS = 4000;
const KEY_LAST_CHECK = 'gel7t.lastcheck.v1';
const KEY_PENDING = 'gel7t.pending.v1';
// Set once the note about the top buttons has been read.
const KEY_WELCOMED = 'gel7t.welcomed.v1';
// index.html reads this one too, before anything is drawn — see the <head>.
const KEY_THEME = 'gel7t.theme.v1';

const CHECK_INTERVAL_MS = 30 * 60 * 1000;

const DAY_SHORT = ['Δευ', 'Τρί', 'Τετ', 'Πέμ', 'Παρ', 'Σάβ', 'Κυρ'];

/* -------------------------------------------------------------------- state */

const state = {
  schedule: null,
  // Everyone who teaches, out of the schedule: key -> person. See buildStaff().
  staff: new Map(),
  // Room name -> [day][period] of what is in it. See buildRooms().
  rooms: new Map(),
  // Lessons the timetable puts in no room it can name, for the rooms list to
  // own up to: what looks free may be where they are.
  unplaced: [],
  // Who is using the app: { key, name }, or null until they have said.
  teacher: null,
  // Their week: their lessons, with their own entries in the free hours.
  grid: null,
  // Their own entries, every week the same. See loadDuties().
  duties: [],
  // The entry being written, and which one it replaces (-1: a new one).
  draft: null,
  dutyEditing: -1,
  // The «Σχολείο» sheet: which list it shows, at which hour (null follows the
  // clock), and whose week is open over the list, if any.
  school: { tab: 'people', at: null, query: '', freeOnly: false, grade: null, open: null, day: 0, picking: false },
  pickerMode: 'pick',
  pickerQuery: '',
  view: 'today',
  weekDay: 0,
  weekDayPinned: false,
  showGrid: false,
  deferredInstall: null,
  theme: null,
};

const $ = (id) => document.getElementById(id);

/* --------------------------------------------------------------------- time */

/* `?now=2026-09-16T10:20` freezes the clock, for testing. */
const frozen = (() => {
  const raw = new URLSearchParams(location.search).get('now');
  if (!raw) return null;
  const d = new Date(raw);
  return isNaN(d) ? null : d;
})();

const now = () => (frozen ? new Date(frozen) : new Date());

/** Monday = 0 … Sunday = 6, matching the `d` index used in schedule.json. */
const dayIndex = (date) => (date.getDay() + 6) % 7;

/** "08:15" -> minutes since midnight. */
function hm(text) {
  const [h, m] = String(text).split(':').map(Number);
  return h * 60 + m;
}

/** Greek plural-aware "σε 5 λεπτά" / "σε 1 ώρα και 5 λεπτά". */
function durationText(minutes) {
  const total = Math.max(0, Math.round(minutes));
  if (total < 1) return 'σε λίγο';
  if (total < 60) return `σε ${total} ${total === 1 ? 'λεπτό' : 'λεπτά'}`;
  const h = Math.floor(total / 60), m = total % 60;
  const hp = `${h} ${h === 1 ? 'ώρα' : 'ώρες'}`;
  return m ? `σε ${hp} και ${m} ${m === 1 ? 'λεπτό' : 'λεπτά'}` : `σε ${hp}`;
}

function dateText(date) {
  return date.toLocaleDateString('el-GR', { weekday: 'long', day: 'numeric', month: 'long' });
}

/* ------------------------------------------------------------------ storage */

function load(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (err) {
    return fallback;
  }
}

function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    /* Private mode or a full quota — the app still works for this session. */
  }
}

/* --------------------------------------------------- schedule load + validate */

const TIME_PATTERN = /^\d{2}:\d{2}$/;

/** Throws if the payload could not safely drive the UI. Never adopt unvalidated
    data: a truncated or wrong-schema fetch would otherwise blank the timetable. */
function validateSchedule(data) {
  const fail = (why) => { throw new Error(`Μη έγκυρο πρόγραμμα: ${why}`); };

  if (!data || typeof data !== 'object') fail('δεν είναι αντικείμενο');
  if (data.schemaVersion !== SCHEMA_VERSION) {
    fail(`schemaVersion ${data.schemaVersion} αντί για ${SCHEMA_VERSION}`);
  }
  // Both are how isNewer() orders two schedules. One without them was offered
  // as «έκδοση undefined», and once taken, nothing published after it ever
  // compared as newer again.
  if (typeof data.version !== 'string' || !data.version.trim()) fail('λείπει η έκδοση');
  if (isNaN(Date.parse(data.generatedAt))) fail('λείπει η ημερομηνία δημιουργίας');
  if (!Array.isArray(data.days) || !data.days.length) fail('λείπουν οι ημέρες');
  if (!Array.isArray(data.periods) || !data.periods.length) fail('λείπουν οι ώρες');
  for (const p of data.periods) {
    if (!TIME_PATTERN.test(p.start) || !TIME_PATTERN.test(p.end)) {
      fail(`κακή ώρα «${p.start}–${p.end}»`);
    }
  }
  if (!data.groups || typeof data.groups !== 'object') fail('λείπουν τα τμήματα');
  const names = Object.keys(data.groups);
  if (!names.length) fail('κανένα τμήμα');
  for (const name of names) {
    const g = data.groups[name];
    if (!g || !Array.isArray(g.lessons)) fail(`το τμήμα «${name}» δεν έχει μαθήματα`);
    for (const l of g.lessons) {
      if (typeof l.d !== 'number' || typeof l.p !== 'number' || !l.subject) {
        fail(`χαλασμένο μάθημα στο «${name}»`);
      }
    }
  }
  if (!names.some((n) => data.groups[n].lessons.length)) fail('όλα τα τμήματα είναι άδεια');
  return data;
}

function isNewer(candidate, current) {
  if (!current) return true;
  const a = Date.parse(candidate.generatedAt), b = Date.parse(current.generatedAt);
  // A copy stored by an older version may have no date. The dated one is the
  // way out of it, never the other way round.
  if (isNaN(a) !== isNaN(b)) return !isNaN(a);
  if (!isNaN(a) && a !== b) return a > b;
  return String(candidate.version || '') > String(current.version || '');
}

/** Errors carry `kind` so callers can tell "you're offline" from "the file the
    school published is broken" — very different things to tell a teacher. */
function tagged(kind, message) {
  const err = new Error(message);
  err.kind = kind;
  return err;
}

/** `fresh` is for update checks: the service worker answers from its cache
    when the network is down, which is right for a first load and no answer at
    all to «is there anything newer?». */
async function fetchSchedule(url, { fresh = false } = {}) {
  // Marked, so the service worker gives the network longer before answering
  // from its cache: the teacher is waiting on a real answer. See sw.js.
  const target = fresh ? `${url}${url.includes('?') ? '&' : '?'}check=1` : url;
  let res;
  try {
    // 'no-cache' still revalidates on every call, but sends If-None-Match, so an
    // unchanged schedule comes back as a 304 with no body instead of ~7 KB.
    // 'no-store' would skip the validator entirely and re-download every time.
    res = await fetch(target, { cache: 'no-cache' });
  } catch (err) {
    throw tagged('network', err.message);
  }
  if (!res.ok) throw tagged('network', `HTTP ${res.status}`);
  // sw.js labels its fallback copy; see labelledStale() there.
  if (fresh && res.headers.get('X-Served-From') === 'cache') {
    throw tagged('network', 'χωρίς σύνδεση — απάντησε η αποθηκευμένη έκδοση');
  }

  let payload;
  try {
    payload = await res.json();
  } catch (err) {
    throw tagged('data', 'το αρχείο δεν είναι έγκυρο JSON');
  }
  try {
    return validateSchedule(payload);
  } catch (err) {
    throw tagged('data', err.message);
  }
}

/** The schedule to start from, and whether that already cost a network round
    trip to REMOTE_SCHEDULE_URL (so boot can skip an immediate duplicate check).

    A stored copy is used as-is: it renders instantly with no network at all, and
    the background update check picks up anything newer a moment later. */
async function loadInitialSchedule() {
  try {
    const raw = load(KEY_SCHEDULE, null);
    if (raw) return { schedule: validateSchedule(raw), fetchedRemote: false };
  } catch (err) {
    localStorage.removeItem(KEY_SCHEDULE);
  }

  let bundled;
  try {
    bundled = await fetchSchedule(BUNDLED_SCHEDULE_URL);
  } catch (err) {
    // An older version could find a schedule with nothing loaded yet, keep it
    // as pending and fail before ever showing it. It is as good as any.
    try {
      const pending = validateSchedule(load(KEY_PENDING, null));
      localStorage.removeItem(KEY_PENDING);
      save(KEY_SCHEDULE, pending);
      return { schedule: pending, fetchedRemote: false };
    } catch (none) {
      throw err;
    }
  }
  save(KEY_SCHEDULE, bundled);
  return {
    schedule: bundled,
    fetchedRemote: BUNDLED_SCHEDULE_URL === REMOTE_SCHEDULE_URL,
  };
}

/* ------------------------------------------------------------ a class's week */

/** Union the selected groups into a [day][period] grid, recording any slot
    where two of them collide instead of letting one silently win. */
function buildGrid(schedule, selection) {
  const ids = selectedGroupIds(selection).filter((id) => schedule.groups[id]);
  const grid = schedule.days.map(() => schedule.periods.map(() => null));
  const conflicts = [];
  const chosen = new Set(ids);
  // A split group stands in for the class it was split off — and only then. Tick
  // Γ1εν without Γ1 and it is just another group, so an overlap is a real clash
  // rather than a licence to delete the other lesson.
  const standsIn = (g) => !!(g.parallel && g.parent && chosen.has(g.parent));

  for (const id of ids) {
    const group = schedule.groups[id];
    // A τμήμα ένταξης adds a name to an hour, never an hour of its own; it is
    // merged in below, once the rest of the week has settled.
    if (group.coteach) continue;
    for (const lesson of group.lessons) {
      const row = grid[lesson.d];
      if (!row || lesson.p < 1 || lesson.p > schedule.periods.length) continue;
      const entry = { ...lesson, group: id, parallel: standsIn(group) };
      const existing = row[lesson.p - 1];
      if (!existing) {
        row[lesson.p - 1] = entry;
      } else if (existing.subject === entry.subject && existing.teacher === entry.teacher) {
        continue;
      } else if (existing.parallel !== entry.parallel) {
        // One of the two splits the class for that subject — ενισχυτική, or the
        // French half of a class whose other half does German. The teacher sits
        // in one room, not both, so the split group's lesson is the real one.
        const [kept, dropped] = entry.parallel ? [entry, existing] : [existing, entry];
        (kept.replaces = kept.replaces || []).push(dropped);
        row[lesson.p - 1] = kept;
      } else {
        (existing.clash = existing.clash || []).push(entry);
        conflicts.push({ d: lesson.d, p: lesson.p, a: existing, b: entry });
      }
    }
  }

  // Nobody leaves the room for a τμήμα ένταξης: a second teacher walks in for
  // the hour. So these are never picked — they ride along with the class — and
  // mostly all they do is add a name. Three shapes, in the order they are
  // tested: the class has no lesson at all and the hour goes ahead with the
  // ενισχυτική teacher alone; the class has one with no teacher named and they
  // cover it; or the ordinary case, two teachers in the room.
  for (const g of Object.values(schedule.groups)) {
    if (!g.coteach || !g.parent || !chosen.has(g.parent)) continue;
    for (const lesson of g.lessons) {
      const row = grid[lesson.d];
      if (!lesson.teacher || !row || lesson.p < 1 || lesson.p > schedule.periods.length) continue;
      const slot = row[lesson.p - 1];
      if (!slot) {
        // A real hour, just not one the class's own page shows. Dropping it
        // would hide a lesson the teacher is expected to turn up to.
        row[lesson.p - 1] = { ...lesson, group: g.label, alone: true,
          teacherNote: g.name || '', teacherNoteShort: g.shortName || '' };
      } else if (slot.group !== g.parent) {
        continue;  // another group took this hour — a room this teacher is not in
      } else if (!slot.teacher) {
        slot.teacher = lesson.teacher;
        slot.teacherNote = g.name || '';
        slot.teacherNoteShort = g.shortName || '';
      } else if (slot.teacher !== lesson.teacher) {
        // Carry the group's own name — «Ενισχυτική Διδ.» — beside the teacher.
        // A second name with nothing to explain it reads like a co-teacher of
        // the same subject, which is not what the teacher is looking at.
        slot.with = slot.with || [];
        if (!slot.with.some((w) => w.teacher === lesson.teacher)) {
          slot.with.push({ teacher: lesson.teacher, note: g.name || '',
                           noteShort: g.shortName || '' });
        }
      }
    }
  }

  // An orientation or κόντρα the teacher has not picked still takes its hours.
  // Left empty they read «Κενό», free, to someone who is expected in a
  // classroom. Say what the hour is, and that the group is what's missing.
  for (const hour of unpickedHours(schedule, selection)) {
    const row = grid[hour.d];
    if (row && hour.p >= 1 && hour.p <= schedule.periods.length && !row[hour.p - 1]) {
      row[hour.p - 1] = hour;
    }
  }
  return { grid, conflicts };
}

/** The hours of the orientation groups, or of the «κόντρα», when the teacher
    has not picked one. Every group of that kind in a grade meets at the same
    hours, so which hours they are is known even though room and teacher are not.
    The κόντρα subject is known too once the orientation is, from
    `kontraByTrack`. */
function unpickedHours(schedule, selection) {
  if (!selection || !selection.grade) return [];
  const mine = Object.values(schedule.groups)
    .filter((g) => g.grade === selection.grade && !g.hidden);
  const hours = [];
  const add = (groups, subject) => {
    for (const g of groups) {
      for (const l of g.lessons) hours.push({ d: l.d, p: l.p, subject, unpicked: true });
    }
  };
  if (!selection.track) add(mine.filter((g) => g.kind === 'track'), 'Ώρα κατεύθυνσης');
  if (!selection.kontra) {
    const track = selection.track && schedule.groups[selection.track];
    const wanted = track && (schedule.kontraByTrack || {})[track.track];
    const kontra = mine.filter((g) => g.kind === 'kontra');
    const theirs = kontra.filter((g) => g.track === wanted);
    // Same fallback as the picker: a mapping that matches nothing means every group.
    if (theirs.length) add(theirs, wanted);
    else add(kontra, 'Ώρα κόντρα');
  }
  return hours;
}

function selectedGroupIds(selection) {
  if (!selection) return [];
  return [selection.section, selection.track, selection.kontra]
    .concat(selection.extras || [])
    .filter(Boolean);
}

/** Last period of a day that actually has a lesson (so we don't render 7 empty rows). */
function lastUsedPeriod(row) {
  for (let i = row.length - 1; i >= 0; i--) if (row[i]) return i;
  return -1;
}

/** First lesson at or after (fromDay, fromPeriod), wrapping into next week.
    `step === days` revisits the starting day from its first period, which is what
    makes "Friday afternoon → Monday morning" work. */
function findNext(grid, fromDay, fromPeriod) {
  const days = grid.length;
  for (let step = 0; step <= days; step++) {
    const d = (fromDay + step) % days;
    const start = step === 0 ? fromPeriod : 0;
    for (let p = start; p < grid[d].length; p++) {
      if (grid[d][p]) return { d, p, lesson: grid[d][p], daysAhead: step };
    }
  }
  return null;
}

/** One class's week, as its students have it. An orientation or κόντρα group
    is asked for on its own; a section brings along the hours its students
    spend in those groups, named but not resolved — they split up for them. */
function classWeek(id) {
  const g = state.schedule.groups[id];
  if (!g) return null;
  const only = { grade: null, section: null, track: null, kontra: null, extras: [] };
  const selection = g.kind === 'section' ? { ...only, grade: g.grade, section: id }
    : { ...only, extras: [id] };
  const grid = buildGrid(state.schedule, selection).grid;
  // The half of the class that leaves for another language. A student picks
  // one side; whoever looks up the class needs both.
  for (const other of Object.values(state.schedule.groups)) {
    if (!other.parallel || other.parent !== id || other.hidden) continue;
    for (const l of other.lessons) {
      const row = grid[l.d];
      if (!row || l.p < 1 || l.p > row.length) continue;
      const lesson = { ...l, group: other.label };
      const slot = row[l.p - 1];
      if (slot) (slot.split = slot.split || []).push(lesson);
      else row[l.p - 1] = lesson;
    }
  }
  return grid;
}

/** The classes on offer in the «Τμήματα» list: every one that meets. */
function classList(grade) {
  const order = { section: 0, track: 1, kontra: 2 };
  return Object.values(state.schedule.groups)
    .filter((g) => !g.hidden && g.grade === grade && g.kind in order)
    .sort((a, b) => order[a.kind] - order[b.kind] || a.label.localeCompare(b.label, 'el'));
}

const grades = () => [...new Set(Object.values(state.schedule.groups)
  .filter((g) => g.kind === 'section' && !g.hidden).map((g) => g.grade))].filter(Boolean).sort();

/** What to call a group. The school's own label is what teachers use, except
    for the κόντρα: «Γιστορια3» is how the PDF spells it, not how anyone says it. */
function className(id) {
  const g = state.schedule.groups[id];
  if (!g || g.kind !== 'kontra') return id;
  const no = /\d+$/.exec(g.label);
  return `${g.grade} κόντρα${no ? ` ${no[0]}` : ''}`;
}

/* ------------------------------------------------------------ the teachers */

const POST = /\s*\(?\s*(ΥΠ|Δ)[\s/]*ΝΤ(ΡΙΑ|ΗΣ)\s*\)?\s*$/;

/** Who a name belongs to, whatever the PDF did to it that week. The school
    appends a post to three of them, and the export breaks it differently each
    time («Δ/ ΝΤΡΙΑ», «Δ ΝΤΡΙΑ»); a saved name has to outlive that. */
function personKey(name) {
  return String(name || '').replace(POST, '').replace(/\(.*$/, '').replace(/\s+/g, ' ').trim();
}

/** «Υποδιευθυντής», or nothing for everyone else. */
function personPost(name) {
  const m = POST.exec(String(name || ''));
  return m ? (m[1] === 'ΥΠ' ? 'Υποδιευθ' : 'Διευθ') + (m[2] === 'ΡΙΑ' ? 'ύντρια' : 'υντής') : '';
}

/** Just the family name. Greek names here run given-name first and the titles
    the school appends are parenthesised, so the last word left after dropping
    those is the name teachers actually use. */
function surname(name) {
  const parts = String(name || '').replace(/\s*\(.*$/, '').trim().split(/\s+/);
  return parts[parts.length - 1] || String(name || '');
}

/** «ΕΛΕΝΗ ΤΖΑΒΛΑΚΗ» as a list sorted by surname shows it. */
function listName(key) {
  const last = surname(key);
  const first = key.slice(0, key.length - last.length).trim();
  return { last, first };
}

/** Everyone who teaches and what they have every hour, turned round from the
    classes' lessons.

    Each lesson is { subject, group, room, with } as in the student app, plus:
      joint    other groups sitting in on the same lesson
      support  set on a τμήμα ένταξης hour: the teacher joins someone else's
               lesson. `lead` is whose, `ownSubject` what their own page calls
               the hour when it is not what the class is doing
      alone    a support hour the class itself has nothing in
      clash    another lesson at the same hour, which a person cannot give */
function buildStaff(schedule) {
  const staff = new Map();
  const inside = (l) => l.d >= 0 && l.d < schedule.days.length && l.p >= 1 && l.p <= schedule.periods.length;
  const put = (raw, lesson) => {
    const key = personKey(raw);
    if (!key) return;
    if (!staff.has(key)) {
      staff.set(key, { key, post: '', grid: schedule.days.map(() => schedule.periods.map(() => null)) });
    }
    const person = staff.get(key);
    person.post = person.post || personPost(raw);
    const row = person.grid[lesson.d];
    const had = row[lesson.p - 1];
    if (!had) row[lesson.p - 1] = lesson;
    // Two classes in one room for the same subject is one lesson, not two.
    else if (had.subject === lesson.subject && !had.support && !lesson.support) {
      (had.joint = had.joint || []).push(lesson);
    } else (had.clash = had.clash || []).push(lesson);
  };

  const groups = Object.entries(schedule.groups).filter(([, g]) => !g.hidden);
  for (const [id, g] of groups) {
    if (g.coteach) continue;
    for (const l of g.lessons) {
      if (!l.teacher || !inside(l)) continue;
      // Whoever joins the class for this hour is in the room too.
      const joining = groups.filter(([, c]) => c.coteach && c.parent === id)
        .flatMap(([, c]) => c.lessons
          .filter((x) => x.d === l.d && x.p === l.p && x.teacher && personKey(x.teacher) !== personKey(l.teacher))
          .map((x) => ({ teacher: x.teacher, note: c.name || '', noteShort: c.shortName || '' })));
      put(l.teacher, { ...l, group: id, with: joining });
    }
  }
  for (const [, c] of groups) {
    if (!c.coteach) continue;
    const parent = schedule.groups[c.parent];
    for (const l of c.lessons) {
      if (!l.teacher || !inside(l)) continue;
      const host = parent && parent.lessons.find((x) => x.d === l.d && x.p === l.p);
      // Already in there as the class's own teacher.
      if (host && personKey(host.teacher) === personKey(l.teacher)) continue;
      const lesson = { d: l.d, p: l.p, teacher: l.teacher, support: c.name || 'Ενισχυτική Διδ.',
        group: parent ? c.parent : c.label, subject: host ? host.subject : l.subject };
      if (!host) lesson.alone = true;
      else {
        if (host.room) lesson.room = host.room;
        if (host.teacher) lesson.lead = host.teacher;
        if (host.subject !== l.subject) lesson.ownSubject = l.subject;
      }
      put(l.teacher, lesson);
    }
  }
  return staff;
}

/** Everyone, by surname. */
function people() {
  return [...state.staff.values()].sort((a, b) => {
    const [x, y] = [listName(a.key), listName(b.key)];
    return x.last.localeCompare(y.last, 'el') || x.first.localeCompare(y.first, 'el');
  });
}

/** What someone teaches, most hours first, and how many hours a week. */
function personLoad(person) {
  const subjects = new Map(), classes = new Set();
  let hours = 0, support = 0;
  for (const row of person.grid) {
    for (const l of row) {
      if (!l) continue;
      hours += 1;
      if (l.support) support += 1;
      const subject = l.ownSubject || l.subject;
      subjects.set(subject, (subjects.get(subject) || 0) + 1);
      lessonGroups(l).forEach((id) => classes.add(id));
    }
  }
  return { hours, support,
    subjects: [...subjects].sort((a, b) => b[1] - a[1]).map(([name]) => name),
    classes: [...classes].sort((a, b) => a.localeCompare(b, 'el', { numeric: true })) };
}

const lessonGroups = (l) => [l.group, ...(l.joint || []).map((j) => j.group)].filter(Boolean);

/** «Β2», «Γ1 + Γ2», and for one's own entry nothing: it has no class. */
const lessonClass = (l) => lessonGroups(l).map(className).join(' + ');

/** A lesson in one line: the class first, since that is what a teacher looks
    for, then the subject. */
const lessonLine = (l) => (l.duty ? l.subject : `${lessonClass(l)} · ${l.subject}`);

function roomName(code) {
  if (!code) return '';
  return (state.schedule.rooms && state.schedule.rooms[code]) || code;
}

/** Where a lesson actually takes place.

    A lesson only names a room when it is somewhere other than usual (a lab).
    Otherwise the teacher is in the home classroom of whichever group the
    lesson came from — which for Γ' changes between the general hours and the
    orientation hours, so it is worth showing on every row. */
function lessonRoom(lesson) {
  if (!lesson) return '';
  // The teacher's own change carries the room they kept or typed, and that is
  // the answer, blank included.
  if (lesson.changed) return lesson.room || '';
  // Some lessons have nowhere to name: Γυμναστική is out in the προαύλιο. The
  // class's own room is exactly the wrong answer there, so say nothing rather
  // than send the teacher indoors. Which subjects those are is the school's to
  // say — `roomlessSubjects`, out of aliases.json.
  if ((state.schedule.roomlessSubjects || []).includes(lesson.subject)) return '';
  if (lesson.room) return roomName(lesson.room);
  const group = state.schedule.groups[lesson.group];
  if (group && group.room) return group.room;
  // A τμήμα ένταξης has no room of its own because nobody moves: the second
  // teacher walks into the class's room, so that is the answer. A split group
  // is the opposite — the French half of Α2 walks out, and the class's room is
  // where the *other* half stayed. Name it only once the school says where they
  // went (groupRooms), and say nothing until then.
  const parent = group && !group.parallel && group.parent
    && state.schedule.groups[group.parent];
  return (parent && parent.room) || '';
}

/** Where a teacher has to be. Two classes taught together may have two rooms
    to their name, and which of them it is the timetable does not say. */
function lessonPlace(l) {
  return [...new Set([l, ...(l.joint || [])].map(lessonRoom).filter(Boolean))].join(' ή ');
}

/** Letters only, so «Τζαβλακη», «τζαβλάκη» and «ΤΖΑΒΛΑΚΗ» are one search. */
function fold(text) {
  return String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
}

/** Every word typed has to be somewhere in the name or the subjects. */
function matches(person, query) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const text = fold(`${person.key} ${personLoad(person).subjects.join(' ')}`);
  return words.every((w) => text.includes(w));
}

/* --------------------------------------------------------------- the rooms */

/** Every room the timetable names, and what is in it each hour. A room is
    only as free as the timetable knows: one used for anything else looks
    free here, and the list says so. */
function buildRooms(schedule) {
  const rooms = new Map();
  const unplaced = [];
  const blank = () => schedule.days.map(() => schedule.periods.map(() => null));
  const roomless = new Set(schedule.roomlessSubjects || []);
  const groups = Object.entries(schedule.groups).filter(([, g]) => !g.hidden);
  for (const [, g] of groups) if (g.room && !rooms.has(g.room)) rooms.set(g.room, blank());
  for (const [id, g] of groups) {
    const parent = g.coteach && schedule.groups[g.parent];
    for (const l of g.lessons) {
      if (!schedule.days[l.d] || !schedule.periods[l.p - 1]) continue;
      // A support hour is in a room the class already fills, unless the class
      // has nothing that hour and it goes ahead on its own.
      if (parent && parent.lessons.some((x) => x.d === l.d && x.p === l.p)) continue;
      const lesson = { ...l, group: parent ? g.parent : id };
      const room = lessonRoom(lesson);
      if (!room) {
        if (!roomless.has(l.subject)) unplaced.push(lesson);
        continue;
      }
      if (!rooms.has(room)) rooms.set(room, blank());
      const row = rooms.get(room)[l.d];
      (row[l.p - 1] = row[l.p - 1] || []).push(lesson);
    }
  }
  return { unplaced, rooms: new Map([...rooms].sort((a, b) =>
    a[0].localeCompare(b[0], 'el', { numeric: true }))) };
}

/* ------------------------------------------------------- one's own entries */

/* Εφημερίες, meetings, reminders: nothing the students' PDF has. Kept on this
   phone only, and by day and hour rather than by lesson, so a new timetable
   leaves them where they are. Each is { d, at, title, place }, `at` being any of
     'day'         all day long
     'p1' … 'p7'   an hour
     'b0' … 'b6'   the break after that hour; b0 is before the first bell */
const MAX_DUTIES = 40;

function loadDuties() {
  const saved = load(KEY_DUTIES, null);
  if (!Array.isArray(saved)) return [];
  const text = (v) => (typeof v === 'string' ? v.trim().slice(0, 60) : '');
  const out = [];
  for (const x of saved) {
    if (!x || !Number.isInteger(x.d) || x.d < 0 || x.d > 6 || !text(x.title) || !Array.isArray(x.at)) continue;
    const at = [...new Set(x.at.filter((w) => typeof w === 'string' && /^(day|p[1-9]\d?|b\d\d?)$/.test(w)))];
    if (at.length) out.push({ d: x.d, at: at.includes('day') ? ['day'] : at, title: text(x.title), place: text(x.place) });
  }
  return out.slice(0, MAX_DUTIES);
}

function storeDuties() {
  if (state.duties.length) save(KEY_DUTIES, state.duties);
  else localStorage.removeItem(KEY_DUTIES);
}

const dutiesAt = (d, when) => state.duties.filter((x) => x.d === d && x.at.includes(when));
const dutyText = (x) => [x.title, x.place].filter(Boolean).join(' · ');

/** The stretch between two hours, in minutes: `b2` runs from the end of the
    2nd hour to the start of the 3rd. Before the first bell has no start. */
function breakBounds(i) {
  const periods = state.schedule.periods;
  return { start: i > 0 ? hm(periods[i - 1].end) : null, end: hm(periods[i].start) };
}

function breakName(i) {
  return i === 0 ? 'Πριν την 1η ώρα' : `Διάλειμμα μετά την ${i}η ώρα`;
}

/** «Δευτέρα · 3η, 4η ώρα», «Τρίτη · όλα τα διαλείμματα» … */
function dutyWhen(x) {
  const count = state.schedule.periods.length;
  const nums = (kind) => x.at.filter((w) => w[0] === kind && w !== 'day')
    .map((w) => Number(w.slice(1))).sort((a, b) => a - b);
  const parts = [];
  if (x.at.includes('day')) parts.push('όλη τη μέρα');
  const hours = nums('p'), breaks = nums('b'), between = breaks.filter((i) => i > 0);
  if (breaks.includes(0)) parts.push('πριν την 1η ώρα');
  if (hours.length) parts.push(`${hours.map((n) => `${n}η`).join(', ')} ώρα`);
  if (between.length === count - 1) parts.push('όλα τα διαλείμματα');
  else if (between.length) {
    parts.push(`${between.length === 1 ? 'διάλειμμα' : 'διαλείμματα'} μετά την ${between.map((n) => `${n}η`).join(', ')}`);
  }
  return `${state.schedule.days[x.d] || DAY_SHORT[x.d]} · ${parts.join(' · ')}`;
}

/** The teacher's lessons with their own entries standing in the free hours.
    `changed` is lessonRoom()'s word for «the room given is the answer». */
function myGrid() {
  const person = state.teacher && state.staff.get(state.teacher.key);
  return state.schedule.days.map((_, d) => state.schedule.periods.map((__, p) => {
    const lesson = person ? person.grid[d][p] : null;
    if (lesson) return lesson;
    const own = dutiesAt(d, `p${p + 1}`);
    return own.length ? { d, p: p + 1, duty: true, changed: true,
      subject: own.map((x) => x.title).join(' / '),
      room: [...new Set(own.map((x) => x.place).filter(Boolean))].join(' / ') } : null;
  }));
}

/* --------------------------------------------------------------- clock status */

/** Where the wall clock sits relative to today's periods. */
function clockStatus(schedule, date) {
  const di = dayIndex(date);
  const mins = date.getHours() * 60 + date.getMinutes() + date.getSeconds() / 60;
  const bounds = schedule.periods.map((p) => ({ start: hm(p.start), end: hm(p.end) }));

  if (di >= schedule.days.length) {
    return { schoolDay: false, dayIdx: di, mins, bounds, current: -1, next: -1 };
  }
  let current = -1, next = -1;
  for (let i = 0; i < bounds.length; i++) {
    if (mins >= bounds[i].start && mins < bounds[i].end) current = i;
    if (next === -1 && mins < bounds[i].start) next = i;
  }
  return { schoolDay: true, dayIdx: di, mins, bounds, current, next };
}

/** Per-slot label used by both the day list and the week grid. Given the
    day's row, it follows the teacher's lessons rather than the bell: an hour
    before their first lesson is never «Τώρα» (they have not arrived yet —
    the card already says «Πριν το πρώτο μάθημα»), and «Επόμενο» is their next
    lesson even when a free hour comes before it. */
function slotStatus(status, dayIdx, periodIdx, row) {
  if (!status.schoolDay || dayIdx !== status.dayIdx) return 'idle';
  const past = status.bounds[periodIdx].end <= status.mins;
  if (!row) {
    if (periodIdx === status.current) return 'now';
    if (periodIdx === status.next) return 'next';
    return past ? 'past' : 'idle';
  }
  const first = row.findIndex(Boolean);
  if (periodIdx === status.current) return first >= 0 && periodIdx < first ? 'idle' : 'now';
  const from = status.current >= 0 ? status.current + 1 : status.next;
  const nextLesson = from >= 0 ? row.findIndex((lesson, i) => i >= from && lesson) : -1;
  if (periodIdx === nextLesson) return 'next';
  return past ? 'past' : 'idle';
}

/* -------------------------------------------------------------------- render */

function render() {
  if (!state.schedule || !state.teacher) return;
  state.grid = myGrid();

  const date = now();
  const status = clockStatus(state.schedule, date);

  // Once today is over the "today" tab rolls on to the next day with anything
  // in it, and the list gets a heading saying which day that is.
  const rolled = dayIsOver(status);
  const listedDay = rolled ? nextBusyDay(status) : status.dayIdx;
  if (!state.weekDayPinned) state.weekDay = listedDay;

  renderBar();
  renderStaleAlert(date);
  $('tab-today').textContent = todayTabLabel(status, rolled, listedDay);
  renderStatusCard(date, status, rolled, listedDay);
  renderWelcome();
  renderMyDay($('todayList'), listedDay, status, rolled);
  renderDayStrip(status);
  renderMyDay($('weekList'), state.weekDay, status);
  renderWeekGrid(status);
  if ($('schoolSheet').open) renderSchool();
  renderFooter();
}

/** When the teacher's day ends: the last lesson or entry of theirs, whichever
    is later — εφημερία all day lasts as long as the school does. Null on a day
    with nothing in it. */
function dayEnd(d) {
  const bounds = state.schedule.periods.map((p) => hm(p.end));
  const ends = state.grid[d].map((l, i) => (l ? bounds[i] : 0));
  for (const x of state.duties) {
    if (x.d !== d) continue;
    for (const w of x.at) {
      const i = Number(w.slice(1));
      if (w === 'day') ends.push(bounds[bounds.length - 1]);
      else if (w[0] === 'b' && i < bounds.length) ends.push(breakBounds(i).end);
    }
  }
  return Math.max(0, ...ends) || null;
}

function dayIsOver(status) {
  if (!status.schoolDay) return true;
  const end = dayEnd(status.dayIdx);
  return end === null || status.mins >= end;
}

function nextBusyDay(status) {
  const days = state.schedule.days.length;
  const from = status.schoolDay ? (status.dayIdx + 1) % days : 0;
  for (let step = 0; step < days; step++) {
    if (dayEnd((from + step) % days) !== null) return (from + step) % days;
  }
  return from;
}

/** What the today tab is called. Once today is over it lists another day, and
    a tab still reading «Σήμερα» above tomorrow's lessons passes them off as
    today's — to a teacher who has just walked out of school, the wrong ones. */
function todayTabLabel(status, rolled, listedDay) {
  return rolled ? dayHeading(status, listedDay) : 'Σήμερα';
}

/** «Αύριο · Πέμπτη» when the day is tomorrow, otherwise just its name. */
function dayHeading(status, dayIdx) {
  const name = state.schedule.days[dayIdx];
  return dayIdx === (status.dayIdx + 1) % 7 ? `Αύριο · ${name}` : name;
}

function renderBar() {
  // The whole name does not fit beside the buttons on a narrow phone.
  const { last, first } = listName(state.teacher.key);
  $('barSub').textContent = first ? `${first[0]}. ${last}` : last;
}

function renderStatusCard(date, status, rolled, listedDay) {
  const card = $('statusCard');
  const { periods, days } = state.schedule;
  card.className = 'status';

  const dayLine = `<p class="status__day">${dateText(date)}</p>`;
  const headline = (text) => `<p class="status__headline">${esc(text)}</p>`;
  const detail = (text) => (text ? `<p class="status__detail">${esc(text)}</p>` : '');

  // Not in this timetable at all. A one-week revision with someone away leaves
  // them out of it, so this is said, and their name is kept for the next one.
  if (!state.staff.has(state.teacher.key) && !state.duties.length) {
    card.innerHTML = dayLine + headline('Δεν έχετε ώρες σε αυτό το πρόγραμμα')
      + detail('Το πρόγραμμα του σχολείου δεν έχει μάθημα με το όνομά σας. Αν αλλάξει, θα φανεί εδώ.');
    return;
  }

  if (rolled) {
    const next = state.grid[listedDay].findIndex(Boolean);
    card.innerHTML = dayLine
      + headline(!status.schoolDay ? 'Δεν έχει μάθημα σήμερα'
        : dayEnd(status.dayIdx) === null ? 'Δεν έχετε ώρες σήμερα' : 'Τελειώσατε για σήμερα')
      + detail(next >= 0
        ? `${days[listedDay]}: ${lessonLine(state.grid[listedDay][next])} στις ${periods[next].start}` : '');
    return;
  }

  const today = state.grid[status.dayIdx];
  const live = status.current >= 0 ? today[status.current] : null;
  const allDay = dutiesAt(status.dayIdx, 'day').map(dutyText).join(' / ');

  if (live) {
    const bound = status.bounds[status.current];
    const pct = Math.min(100, Math.max(0, ((status.mins - bound.start) / (bound.end - bound.start)) * 100));
    card.className = 'status status--now';
    card.innerHTML = dayLine + headline(lessonLine(live))
      + detail([`${status.current + 1}η ώρα`, `λήγει ${durationText(bound.end - status.mins)}`, lessonPlace(live)]
        .filter(Boolean).join(' · '))
      + `<div class="bar"><div class="bar__fill" style="width:${pct.toFixed(1)}%"></div></div>`
      + (live.clash ? `<p class="conflict">⚠ Και ταυτόχρονα: ${esc(live.clash.map(lessonLine).join(', '))}</p>` : '');
    return;
  }

  // Between lessons: a break, a free hour, or before the first of the day.
  const from = status.next >= 0 ? status.next : today.length;
  const nextAt = today.findIndex((l, i) => i >= from && l);
  const next = nextAt >= 0
    ? `${lessonLine(today[nextAt])} ${durationText(hm(periods[nextAt].start) - status.mins)} (${periods[nextAt].start})`
    : '';
  // An entry of theirs for this very break is what they are doing now.
  const breakNow = status.current < 0 && status.next >= 0
    ? dutiesAt(status.dayIdx, `b${status.next}`).filter(() => breakRunning(status, status.next)) : [];
  if (breakNow.length) {
    card.className = 'status status--now';
    card.innerHTML = dayLine + headline(breakNow.map(dutyText).join(' / '))
      + detail([breakName(status.next), next].filter(Boolean).join(' · '));
    return;
  }
  const first = today.findIndex(Boolean);
  const head = first >= 0 && status.mins < status.bounds[first].start ? 'Πριν την πρώτη σας ώρα'
    : nextAt < 0 ? 'Δεν έχετε άλλες ώρες σήμερα'
    : status.current >= 0 ? 'Κενό' : 'Διάλειμμα';
  card.innerHTML = dayLine + headline(head) + detail(next) + detail(allDay && `Όλη τη μέρα: ${allDay}`);
}

/** What the two buttons at the top are for, said once: they are icons with no
    words on them, and nobody will be there to show a teacher round. */
function renderWelcome() {
  const card = $('welcome');
  card.hidden = !!load(KEY_WELCOMED, false);
  if (card.hidden || card.children.length) return;
  for (const [button, text, open] of [
    ['schoolBtn', 'Πού είναι ένας συνάδελφος, τι μάθημα έχει ένα τμήμα, ποια αίθουσα είναι ελεύθερη.', openSchool],
    ['dutyBtn', 'Εφημερίες και σημειώσεις σας, μέσα στο πρόγραμμα.', openDuties],
  ]) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'welcome__row';
    row.innerHTML = `${$(button).innerHTML}<span>${esc(text)}</span>`;
    row.addEventListener('click', open);
    card.appendChild(row);
  }
  const ok = document.createElement('button');
  ok.type = 'button';
  ok.className = 'ghost-btn';
  ok.textContent = 'Εντάξει';
  ok.addEventListener('click', () => { save(KEY_WELCOMED, true); renderWelcome(); });
  card.appendChild(ok);
}

/** Whether the break before hour `i` (0-based) is the one running now. The
    one before the first bell counts from half an hour ahead of it. */
function breakRunning(status, i) {
  const { start, end } = breakBounds(i);
  return status.schoolDay && status.mins >= (start === null ? end - 30 : start) && status.mins < end;
}

/** One hour as a row. Every list in the app is made of these. */
function slotRow({ p, kind, head, what, meta = [], notes = [], free, clash, own }) {
  const period = state.schedule.periods[p];
  const classes = ['slot'];
  if (free) classes.push('slot--free');
  if (own) classes.push('slot--changed');
  if (kind === 'past') classes.push('slot--past');
  if (kind === 'now') classes.push('slot--now');
  else if (kind === 'next' && !free) classes.push('slot--next');
  const tag = kind === 'now' ? '<span class="tag tag--now">Τώρα</span>'
    : kind === 'next' && !free ? '<span class="tag tag--next">Επόμενο</span>' : '';
  const shown = meta.filter(Boolean);
  const li = document.createElement('li');
  li.className = classes.join(' ');
  li.innerHTML = `
      <div class="slot__when">
        <span class="slot__no">${p + 1}η ώρα</span>
        <span class="slot__time">${period.start}<span>${period.end}</span></span>
      </div>
      <div class="slot__body">
        <p class="slot__subject">${esc(head)}${what ? ` <span class="slot__what">${esc(what)}</span>` : ''}</p>
        ${shown.length ? `<p class="slot__meta">${shown.map((m) => `<span>${esc(m)}</span>`).join('')}</p>` : ''}
        ${notes.filter(Boolean).map((n) => `<p class="slot__instead">${esc(n)}</p>`).join('')}${tag}
        ${clash ? `<p class="conflict">⚠ ${esc(clash)}</p>` : ''}
      </div>`;
  return li;
}

/** What to say under a lesson besides where it is: who else is in the room,
    and why. `you` is whether the reader is the teacher in question. */
function lessonNotes(l, you) {
  const notes = [];
  if (l.support) {
    notes.push(l.alone ? `${l.support} · το τμήμα δεν έχει άλλο μάθημα αυτή την ώρα`
      : `${l.support}${l.lead ? ` · μαζί με ${personKey(l.lead)}` : ''}`);
    if (l.ownSubject) notes.push(`${you ? 'στο πρόγραμμά σας' : 'στο πρόγραμμα'} γράφει ${l.ownSubject}`);
  }
  for (const w of l.with || []) notes.push(`μαζί με ${personKey(w.teacher)}${w.note ? ` (${w.note})` : ''}`);
  return notes;
}

function personRow(l, p, kind, you) {
  return slotRow({ p, kind, head: lessonClass(l), what: l.subject, meta: [lessonPlace(l)],
    notes: lessonNotes(l, you),
    clash: l.clash && `Ταυτόχρονα και ${l.clash.map((c) => `${lessonLine(c)}${lessonPlace(c) ? ` (${lessonPlace(c)})` : ''}`).join(', ')}` });
}

const listNote = (className_, text) => {
  const li = document.createElement('li');
  li.className = className_;
  li.textContent = text;
  return li;
};

/** One day of the teacher's own week: lessons, free hours, and their own
    entries where they fall, breaks included. */
function renderMyDay(target, d, status, withHeading) {
  const row = state.grid[d];
  const { periods, days } = state.schedule;
  const today = status.schoolDay && d === status.dayIdx;
  target.innerHTML = '';
  if (withHeading) target.appendChild(listNote('daylabel', dayHeading(status, d)));

  for (const x of dutiesAt(d, 'day')) target.appendChild(dutyRow('Όλη τη μέρα', '', x, ''));

  const last = lastUsedPeriod(row);
  const first = row.findIndex(Boolean);
  let drawn = 0;
  for (let p = 0; p < periods.length; p++) {
    for (const x of dutiesAt(d, `b${p}`)) {
      const { start, end } = breakBounds(p);
      const kind = !today ? '' : breakRunning(status, p) ? 'now' : status.mins >= end ? 'past' : '';
      target.appendChild(dutyRow(p === 0 ? 'Πριν την 1η' : 'Διάλειμμα',
        `${start === null ? `έως ${periods[0].start}` : `${periods[p - 1].end}–${periods[p].start}`}`, x, kind));
      drawn += 1;
    }
    if (p > last) continue;
    drawn += 1;
    const l = row[p];
    const kind = slotStatus(status, d, p, row);
    if (!l) {
      target.appendChild(slotRow({ p, kind, free: true, head: p < first ? 'Δεν έχετε μάθημα' : 'Κενό',
        notes: [p === 0 && first > 0 && `ξεκινάτε ${first + 1}η ώρα, στις ${periods[first].start}`] }));
    } else if (l.duty) {
      target.appendChild(slotRow({ p, kind, own: true, head: l.subject, meta: [l.room], notes: ['✎ δική σας καταχώριση'] }));
    } else {
      const li = personRow(l, p, kind, true);
      const own = dutiesAt(d, `p${p + 1}`);
      if (own.length) {
        li.className += ' slot--changed';
        li.querySelector('.slot__body').insertAdjacentHTML('beforeend',
          own.map((x) => `<p class="slot__instead">✎ ${esc(dutyText(x))}</p>`).join(''));
      }
      target.appendChild(li);
    }
  }
  if (!drawn) target.appendChild(listNote('empty', `Καμία ώρα για ${days[d]}.`));
}

/** An entry that is not an hour: a break, or the whole day. */
function dutyRow(when, time, x, kind) {
  const li = document.createElement('li');
  li.className = `duty${kind ? ` duty--${kind}` : ''}`;
  li.innerHTML = `<span class="duty__when">${esc(when)}${time ? ` <span>${esc(time)}</span>` : ''}</span>`
    + `<span class="duty__what">✎ ${esc(dutyText(x))}</span>`;
  return li;
}

function renderDayStrip(status) {
  const strip = $('dayStrip');
  strip.innerHTML = '';
  state.schedule.days.forEach((name, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'daystrip__btn'
      + (i === state.weekDay ? ' is-active' : '')
      + (status.schoolDay && i === status.dayIdx ? ' is-today' : '');
    // Short names keep all five days on screen at 375px without scrolling.
    btn.textContent = DAY_SHORT[i] || name;
    btn.setAttribute('aria-label', name);
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(i === state.weekDay));
    btn.addEventListener('click', () => focusWeekDay(i));
    strip.appendChild(btn);
  });
}

/** Move the week view to a day, whichever of its two layouts is showing.

    In the list layout that swaps the lessons underneath. The grid layout shows
    all five days at once, so there is nothing to swap — but it is 560px wide on
    a 375px screen, so the day still has somewhere to go: its column gets
    highlighted and scrolled into view. Without that the buttons look broken. */
function focusWeekDay(i) {
  state.weekDay = i;
  state.weekDayPinned = true;
  render();
  if (state.showGrid) scrollWeekDayIntoView();
}

function scrollWeekDayIntoView() {
  const wrap = $('weekGrid');
  const head = wrap.querySelector(`thead th[data-day="${state.weekDay}"]`);
  if (!head || wrap.scrollWidth <= wrap.clientWidth) return;
  // Measure against the scroller itself. offsetLeft would be relative to
  // whatever the offsetParent happens to be — the body here — and scrollIntoView
  // would drag the whole page sideways on iOS to reach an element inside a
  // horizontal scroller. Centre the column between the sticky time stub and the
  // right edge and jump straight to it: smooth scrolling is silently a no-op in
  // some embedded webviews, and a column that does not move at all is the very
  // bug this is here to fix.
  const stub = wrap.querySelector('thead th').offsetWidth;
  const offset = head.getBoundingClientRect().left - wrap.getBoundingClientRect().left;
  const slack = Math.max(0, (wrap.clientWidth - stub - head.offsetWidth) / 2);
  wrap.scrollLeft = Math.max(0, wrap.scrollLeft + offset - stub - slack);
}

function renderWeekGrid(status) {
  const wrap = $('weekGrid');
  wrap.hidden = !state.showGrid;
  $('weekList').hidden = state.showGrid;
  $('gridToggle').setAttribute('aria-pressed', String(state.showGrid));
  if (!state.showGrid) return;

  const { days, periods } = state.schedule;
  const maxPeriod = Math.max(...state.grid.map(lastUsedPeriod), 0);
  const picked = (d) => (d === state.weekDay ? ' is-picked' : '');

  let html = '<table class="grid"><thead><tr><th scope="col">Ώρα</th>';
  html += days.map((name, d) => `<th scope="col" data-day="${d}" class="${picked(d)}">${esc(DAY_SHORT[d] || name)}</th>`).join('');
  html += '</tr></thead><tbody>';

  // Entries outside the hours have no cell to sit in, so they get rows.
  const extra = (label, when) => {
    if (!days.some((_, d) => dutiesAt(d, when).length)) return '';
    return `<tr class="grid__extra"><th scope="row">${label}</th>` + days.map((_, d) =>
      `<td class="${picked(d)}">${dutiesAt(d, when).map((x) => esc(dutyText(x))).join('<br>')}</td>`).join('') + '</tr>';
  };
  html += extra('Μέρα', 'day');
  for (let p = 0; p < periods.length; p++) {
    html += extra(p === 0 ? 'Πριν' : 'Διάλ.', `b${p}`);
    if (p > maxPeriod) continue;
    html += `<tr><th scope="row">${p + 1}η<br>${periods[p].start}</th>`;
    for (let d = 0; d < days.length; d++) {
      const l = state.grid[d][p];
      const cls = picked(d) + (slotStatus(status, d, p) === 'now' ? ' is-now' : '')
        + (l && l.clash ? ' is-conflict' : '')
        + (dutiesAt(d, `p${p + 1}`).length ? ' is-changed' : '');
      html += `<td class="${cls}">`;
      if (l) {
        html += `<div class="grid__subject">${esc(l.duty ? l.subject : lessonClass(l))}</div>`;
        if (!l.duty) html += `<div class="grid__teacher">${esc(shortSubject(l.subject))}${l.support ? ' <em>(Ενισχ.)</em>' : ''}</div>`;
        const where = lessonPlace(l);
        if (where) html += `<div class="grid__room">${esc(where)}</div>`;
      }
      html += '</td>';
    }
    html += '</tr>';
  }
  wrap.innerHTML = html + '</tbody></table>';
}

/** «2026-11-17» for the local day of `date`, to compare as text with the
    schedule's validFrom / validTo. */
function isoDay(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** True once the day the timetable's own banner says it ends has gone by —
    a one-week revision the school has not followed with a new one yet, or one
    the app has not picked up. A timetable with no end date never expires. */
function scheduleExpired(schedule, date) {
  return Boolean(schedule.validTo) && isoDay(date) > schedule.validTo;
}

/** Which ended timetable an acknowledgement was for: it covers this
    timetable only, so the next one that runs out pops up again. */
function staleKey(schedule) {
  return `${schedule.version || ''}|${schedule.validTo || ''}`;
}

/** After a one-week timetable ends, its hours are the likeliest of all to be
    wrong, and they look exactly like right ones. See the student app's. */
function renderStaleAlert(date) {
  const alert = $('staleAlert');
  const due = scheduleExpired(state.schedule, date)
    && load(KEY_STALE_ACK, null) !== staleKey(state.schedule);
  if (!due) {
    if (alert.open) alert.close();
    return;
  }
  // Never on top of an open sheet, nor while the check made at startup is out.
  if (staleHeld || alert.open || document.querySelector('dialog[open]')) return;
  $('staleText').textContent = `Αυτό το πρόγραμμα ίσχυε μόνο έως ${formatDay(state.schedule.validTo)}.`
    + ' Οι ώρες που βλέπετε μπορεί να έχουν αλλάξει. Μόλις βγει το νέο πρόγραμμα, θα μπει μόνο του.';
  startStaleCountdown($('staleOk'));
  alert.showModal();
}

let staleTimer = null;
let staleHeld = false;

/** The wait on «Κατάλαβα» has to look like a wait. A button that just ignores
    taps reads as a frozen app, so it counts down in its own label — «Κατάλαβα
    σε 2…», «σε 1…» — while a line fills along its bottom edge, and only then
    turns solid red and takes the tap. */
function startStaleCountdown(ok) {
  let left = Math.ceil(STALE_ACK_DELAY_MS / 1000);
  clearTimeout(staleTimer);
  ok.disabled = true;
  ok.style.animationDuration = `${STALE_ACK_DELAY_MS}ms`;
  // Restart the fill from empty, even if it was mid-way through before.
  ok.classList.remove('is-waiting');
  void ok.offsetWidth;
  ok.classList.add('is-waiting');
  const step = () => {
    if (left > 0) {
      ok.textContent = `Κατάλαβα σε ${left}…`;
      left -= 1;
      staleTimer = setTimeout(step, 1000);
      return;
    }
    ok.disabled = false;
    ok.classList.remove('is-waiting');
    ok.textContent = 'Κατάλαβα';
  };
  step();
}

function acknowledgeStale() {
  save(KEY_STALE_ACK, staleKey(state.schedule));
  $('staleAlert').close();
}

function renderFooter() {
  const s = state.schedule;
  // A revision that runs until further notice has a start but no end date.
  const range = !s.validFrom ? ''
    : s.validTo ? ` · ${scheduleExpired(s, now()) ? 'ίσχυε' : 'ισχύει'} ${formatDay(s.validFrom)}–${formatDay(s.validTo)}`
    : ` · ισχύει από ${formatDay(s.validFrom)}`;
  $('footMeta').innerHTML =
    `${esc(s.school || '')}<br>Πρόγραμμα έκδοσης <strong>${esc(s.version)}</strong>${esc(range)}`
    + `<br>Εφαρμογή v${APP_VERSION}${frozen ? ' · <strong>δοκιμαστική ώρα</strong>' : ''}`;
}

function formatDay(iso) {
  const d = new Date(iso);
  return isNaN(d) ? iso : d.toLocaleDateString('el-GR', { day: 'numeric', month: 'short' });
}

function shortSubject(name) {
  return (state.schedule.subjectShort && state.schedule.subjectShort[name]) || name;
}

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/* ----------------------------------------------------- «Σχολείο»: the lists */

/** The hour the sheet is about: the one running now, else the next one today,
    else the first of the next school day — or wherever ‹ › moved it. */
function schoolMoment(status) {
  if (state.school.at) return { ...state.school.at, pinned: true };
  const days = state.schedule.days.length;
  if (status.schoolDay && status.current >= 0) return { d: status.dayIdx, p: status.current, live: true };
  if (status.schoolDay && status.next >= 0) return { d: status.dayIdx, p: status.next };
  return { d: status.schoolDay ? (status.dayIdx + 1) % days : 0, p: 0 };
}

function stepSchool(delta) {
  const at = schoolMoment(clockStatus(state.schedule, now()));
  const n = state.schedule.periods.length;
  const all = state.schedule.days.length * n;
  const i = (((at.d * n + at.p + delta) % all) + all) % all;
  state.school.at = { d: Math.floor(i / n), p: i % n };
  renderSchool();
}

function schoolWhen(status, at) {
  const period = state.schedule.periods[at.p];
  const hour = `${at.p + 1}η ώρα`;
  const today = status.schoolDay && at.d === status.dayIdx;
  const main = at.live ? `Τώρα · ${hour}`
    : today ? `${at.pinned ? 'Σήμερα' : 'Επόμενη'} · ${hour}`
    : `${dayHeading(status, at.d)} · ${hour}`;
  return `<span class="friends-head__main">${esc(main)}</span>`
    + `<span class="friends-head__sub">${esc(period.start)}–${esc(period.end)} ▾</span>`;
}

/** The whole week's hours at once, to go straight to one of them: with ‹ › on
    their own, «who is free on Thursday, 3rd hour» was a dozen taps away. */
function renderHourPick(at, status) {
  const pick = $('schoolPick');
  pick.hidden = !state.school.picking;
  $('schoolWhen').setAttribute('aria-expanded', String(state.school.picking));
  pick.innerHTML = '';
  if (pick.hidden) return;
  const { days, periods } = state.schedule;
  pick.style.gridTemplateColumns = `repeat(${days.length}, 1fr)`;
  days.forEach((name, d) => {
    const head = document.createElement('span');
    head.className = 'hourpick__day';
    head.textContent = DAY_SHORT[d] || name;
    pick.appendChild(head);
  });
  periods.forEach((period, p) => days.forEach((name, d) => {
    const live = status.schoolDay && d === status.dayIdx && p === status.current;
    const btn = chip({ text: `${p + 1}η`, on: d === at.d && p === at.p, onClick: () => {
      state.school.at = live ? null : { d, p };
      state.school.picking = false;
      renderSchool();
    } });
    if (live) btn.className += ' is-live';
    btn.setAttribute('aria-label', `${name}, ${p + 1}η ώρα${live ? ', τώρα' : ''}`);
    pick.appendChild(btn);
  }));
}

function openSchool() {
  if (!state.schedule || !state.teacher) return;
  // Opened afresh, it answers «now»: last time's hour would pass for it.
  Object.assign(state.school, { at: null, open: null, query: '', picking: false });
  $('schoolSearch').value = '';
  renderSchool();
  if (!$('schoolSheet').open) $('schoolSheet').showModal();
}

/** Open someone's or some class's week over the list, on the hour's day. */
function openWeek(kind, id) {
  const at = schoolMoment(clockStatus(state.schedule, now()));
  state.school.open = { kind, id };
  state.school.day = at.d;
  renderSchool();
  $('schoolBody').scrollTop = 0;
}

function renderSchool() {
  const status = clockStatus(state.schedule, now());
  const s = state.school;
  // Gone from a timetable that came in since: back to the list.
  if (s.open && !(s.open.kind === 'person' ? state.staff.has(s.open.id) : state.schedule.groups[s.open.id])) s.open = null;
  $('schoolLists').hidden = !!s.open;
  $('schoolWeek').hidden = !s.open;
  $('schoolBack').hidden = !s.open;
  if (s.open) {
    renderOneWeek(status);
    return;
  }
  $('schoolTitle').textContent = 'Σχολείο';
  document.querySelectorAll('.seg__btn').forEach((btn) => {
    const on = btn.dataset.tab === s.tab;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-selected', String(on));
  });
  const at = schoolMoment(status);
  $('schoolWhen').innerHTML = schoolWhen(status, at);
  $('schoolNow').hidden = !at.pinned;
  renderHourPick(at, status);
  $('peopleTools').hidden = s.tab !== 'people';
  $('gradeTools').hidden = s.tab !== 'classes';
  $('freeOnly').setAttribute('aria-pressed', String(s.freeOnly));
  const list = $('schoolList');
  list.innerHTML = '';
  if (s.tab === 'people') listPeople(list, at, status);
  else if (s.tab === 'classes') listClasses(list, at);
  else listRooms(list, at);
}

/** What a colleague has at one hour. Without a lesson, whether they are likely
    to be in the building: between two lessons they are, before the first or
    after the last the timetable cannot say. */
function colleagueAt(person, at, status) {
  const { periods } = state.schedule;
  const row = person.grid[at.d];
  const l = row[at.p];
  if (l) {
    return { rank: 0, head: lessonClass(l), what: l.subject,
      meta: [lessonPlace(l), l.support && l.support, l.clash && `⚠ και ${l.clash.map(lessonLine).join(', ')}`].filter(Boolean) };
  }
  const first = row.findIndex(Boolean), last = lastUsedPeriod(row);
  if (first < 0) return { rank: 3, none: 'Δεν έχει ώρες αυτή τη μέρα', meta: [] };
  if (at.p < first) return { rank: 2, none: `Ξεκινά στις ${periods[first].start} (${first + 1}η ώρα)`, meta: [] };
  if (at.p > last) {
    const gone = status.schoolDay && at.d === status.dayIdx && status.mins >= hm(periods[last].end);
    return { rank: 2, none: `${gone ? 'Τελείωσε' : 'Τελειώνει'} στις ${periods[last].end}`, meta: [] };
  }
  const next = row.findIndex((x, i) => i > at.p && x);
  return { rank: 1, none: `Κενό ως τις ${periods[next].start} (${next + 1}η ώρα)`, meta: [] };
}

const FREE_HEADINGS = { 1: 'Κενό ανάμεσα σε μαθήματα', 2: 'Πριν ή μετά τις ώρες τους', 3: 'Χωρίς ώρες αυτή τη μέρα' };

function listPeople(list, at, status) {
  const s = state.school;
  let found = people().filter((x) => !state.teacher || x.key !== state.teacher.key)
    .filter((x) => matches(x, s.query))
    .map((x) => ({ person: x, now: colleagueAt(x, at, status) }));
  if (s.freeOnly) {
    // The likeliest to be there first. Sorting keeps the surname order within.
    found = found.filter((x) => x.now.rank > 0).sort((a, b) => a.now.rank - b.now.rank);
  }
  let heading = null;
  for (const { person, now: n } of found) {
    if (s.freeOnly && n.rank !== heading) {
      heading = n.rank;
      list.appendChild(listNote('daylabel', FREE_HEADINGS[heading]));
    }
    const { last, first } = listName(person.key);
    list.appendChild(schoolRow(`<strong>${esc(last)}</strong> ${esc(first)}`,
      '', n, () => openWeek('person', person.key)));
  }
  if (!found.length) {
    list.appendChild(listNote('empty', s.query.trim()
      ? `Κανένα αποτέλεσμα για «${s.query.trim()}»${s.freeOnly ? ' στους ελεύθερους' : ''}.`
      : 'Δεν είναι κανείς ελεύθερος αυτή την ώρα.'));
  }
}

/** One line of any of the lists: who, and what is on at that hour. */
function schoolRow(who, aside, n, onClick) {
  const li = document.createElement('li');
  const el = document.createElement(onClick ? 'button' : 'div');
  if (onClick) {
    el.type = 'button';
    el.addEventListener('click', onClick);
  }
  el.className = `friend${onClick ? '' : ' friend--still'}`;
  el.innerHTML = `<span class="friend__who"><span>${who}</span>${aside ? `<small>${esc(aside)}</small>` : ''}</span>`
    + (n.none ? `<span class="friend__none">${esc(n.none)}</span>`
      : `<span class="friend__subject">${esc(n.head)}${n.what ? ` <span class="slot__what">${esc(n.what)}</span>` : ''}</span>`)
    + (n.meta.length ? `<span class="friend__meta">${n.meta.map(esc).join(' · ')}</span>` : '');
  li.appendChild(el);
  return li;
}

/** Everyone teaching a class's lesson, the support teacher included. */
const lessonTeachers = (l) => [l.teacher, ...(l.with || []).map((w) => w.teacher)].filter(Boolean).map(personKey);

function listClasses(list, at) {
  const all = grades();
  if (!all.includes(state.school.grade)) state.school.grade = all[0];
  const tools = $('gradeTools');
  tools.innerHTML = '';
  for (const g of all) {
    tools.appendChild(chip({ text: `${g}΄ Λυκείου`, on: g === state.school.grade,
      onClick: () => { state.school.grade = g; renderSchool(); } }));
  }
  const names = { section: 'Τμήματα', track: 'Ομάδες κατεύθυνσης', kontra: 'Ομάδες κόντρα' };
  let heading = null;
  for (const g of classList(state.school.grade)) {
    if (g.kind !== heading) {
      heading = g.kind;
      list.appendChild(listNote('daylabel', names[heading]));
    }
    const l = classWeek(g.label)[at.d][at.p];
    const n = !l ? { none: 'Δεν έχει μάθημα αυτή την ώρα', meta: [] }
      : { head: l.subject, meta: [lessonTeachers(l).join(' + '), lessonRoom(l),
        ...(l.split || []).map((x) => `${x.subject}: ${personKey(x.teacher)}`)].filter(Boolean) };
    list.appendChild(schoolRow(`<strong>${esc(className(g.label))}</strong>`,
      g.kind === 'section' ? '' : (g.track || ''), n, () => openWeek('class', g.label)));
  }
}

function listRooms(list, at) {
  const { periods } = state.schedule;
  const free = [], used = [];
  for (const [name, grid] of state.rooms) (grid[at.d][at.p] ? used : free).push({ name, row: grid[at.d] });
  list.appendChild(listNote('field__note', 'Ελεύθερες με βάση το πρόγραμμα. Αν μια αίθουσα'
    + ' χρησιμοποιείται για κάτι άλλο, δεν φαίνεται εδώ.'));
  const lost = state.unplaced.filter((l) => l.d === at.d && l.p === at.p + 1);
  if (lost.length) {
    list.appendChild(listNote('conflict', 'Το πρόγραμμα δεν λέει σε ποια αίθουσα γίνεται: '
      + `${lost.map((l) => `${className(l.group)} · ${l.subject}`).join(', ')}. Μπορεί να είναι σε μία από τις ελεύθερες.`));
  }
  list.appendChild(listNote('daylabel', `Ελεύθερες (${free.length})`));
  for (const { name, row } of free) {
    const next = row.findIndex((x, i) => i > at.p && x);
    list.appendChild(schoolRow(`<strong>${esc(name)}</strong>`, '', { meta: [],
      none: next < 0 ? 'Ελεύθερη ως το τέλος της μέρας' : `Ελεύθερη ως τις ${periods[next].start} (${next + 1}η ώρα)` }));
  }
  if (!free.length) list.appendChild(listNote('empty', 'Καμία ελεύθερη αίθουσα αυτή την ώρα.'));
  list.appendChild(listNote('daylabel', `Σε μάθημα (${used.length})`));
  for (const { name, row } of used) {
    const here = row[at.p];
    list.appendChild(schoolRow(`<strong>${esc(name)}</strong>`, '', {
      head: here.map((l) => className(l.group)).join(' + '),
      what: [...new Set(here.map((l) => l.subject))].join(' / '),
      meta: [...new Set(here.map((l) => personKey(l.teacher)).filter(Boolean))] }));
  }
}

/** One colleague's or one class's week, a day at a time. */
function renderOneWeek(status) {
  const { kind, id } = state.school.open;
  const { periods, days } = state.schedule;
  const person = kind === 'person' && state.staff.get(id);
  const grid = person ? person.grid : classWeek(id);
  if (person) {
    const load_ = personLoad(person);
    $('schoolTitle').textContent = person.key;
    $('weekAbout').textContent = [person.post, load_.subjects.join(', '), hoursText(load_.hours)].filter(Boolean).join(' · ');
  } else {
    const g = state.schedule.groups[id];
    $('schoolTitle').textContent = className(id);
    $('weekAbout').textContent = [`${g.grade}΄ Λυκείου`, g.kind !== 'section' && g.track, g.room].filter(Boolean).join(' · ');
  }

  const strip = $('schoolDays');
  strip.innerHTML = '';
  days.forEach((name, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'daystrip__btn' + (i === state.school.day ? ' is-active' : '')
      + (status.schoolDay && i === status.dayIdx ? ' is-today' : '');
    btn.textContent = DAY_SHORT[i] || name;
    btn.setAttribute('aria-label', name);
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(i === state.school.day));
    btn.addEventListener('click', () => { state.school.day = i; renderSchool(); });
    strip.appendChild(btn);
  });

  const target = $('schoolDay');
  const d = state.school.day, row = grid[d];
  const first = row.findIndex(Boolean), last = lastUsedPeriod(row);
  target.innerHTML = '';
  if (last < 0) target.appendChild(listNote('empty', `Καμία ώρα για ${days[d]}.`));
  for (let p = 0; p <= last; p++) {
    const l = row[p];
    const slot = slotStatus(status, d, p, row);
    if (!l) {
      target.appendChild(slotRow({ p, kind: slot, free: true, head: p < first ? 'Δεν έχει μάθημα' : 'Κενό',
        notes: [p === 0 && `ξεκινά ${first + 1}η ώρα, στις ${periods[first].start}`] }));
    } else if (person) {
      target.appendChild(personRow(l, p, slot, false));
    } else {
      target.appendChild(slotRow({ p, kind: slot, head: l.subject,
        meta: [l.teacher && personKey(l.teacher), lessonRoom(l)],
        notes: [
          ...(l.with || []).map((w) => `μαζί με ${personKey(w.teacher)}${w.note ? ` (${w.note})` : ''}`),
          ...(l.split || []).map((x) => `χωριστά ${x.subject} (${x.group}) με ${personKey(x.teacher)}`),
          l.unpicked && 'το τμήμα χωρίζεται σε ομάδες',
          l.alone && 'μόνο η ενισχυτική διδασκαλία',
        ],
        clash: l.clash && `Ταυτόχρονα και ${l.clash.map((c) => c.subject).join(', ')}` }));
    }
  }
}

const hoursText = (n) => `${n} ${n === 1 ? 'ώρα' : 'ώρες'} την εβδομάδα`;

/* ----------------------------------------------------- the entries' sheet */

function openDuties() {
  if (!state.schedule || !state.teacher) return;
  state.draft = null;
  renderDuties();
  if (!$('dutySheet').open) $('dutySheet').showModal();
}

/** The list of entries, or the one being written. */
function renderDuties() {
  const writing = !!state.draft;
  $('dutyBack').hidden = !writing;
  $('dutyFoot').hidden = !writing;
  $('dutyTitle').textContent = !writing ? 'Εφημερίες και σημειώσεις'
    : state.dutyEditing >= 0 ? 'Αλλαγή καταχώρισης' : 'Νέα καταχώριση';
  const body = $('dutyBody');
  body.innerHTML = '';
  body.scrollTop = 0;
  if (writing) renderDutyForm(body);
  else renderDutyList(body);
}

function renderDutyList(body) {
  const wrap = document.createElement('div');
  wrap.className = 'field';
  wrap.innerHTML = '<p class="field__note">Εφημερίες, συναντήσεις, ό,τι δεν γράφει το πρόγραμμα.'
    + ' Φαίνονται μόνο σε αυτό το κινητό, κάθε εβδομάδα, μέχρι να τις σβήσετε.</p>';
  const list = document.createElement('div');
  list.className = 'changes';
  // By day, then in the order they were written.
  state.duties.map((x, i) => ({ x, i })).sort((a, b) => a.x.d - b.x.d).forEach(({ x, i }) => {
    const row = document.createElement('div');
    row.className = 'change';
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'change__open';
    open.innerHTML = `${esc(dutyText(x))}<small>${esc(dutyWhen(x))}</small>`;
    open.addEventListener('click', () => writeDuty(i));
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'change__del';
    del.textContent = '✕';
    del.setAttribute('aria-label', `Διαγραφή: ${dutyText(x)}`);
    del.addEventListener('click', () => {
      state.duties.splice(i, 1);
      storeDuties();
      render();
      renderDuties();
    });
    row.appendChild(open);
    row.appendChild(del);
    list.appendChild(row);
  });
  const actions = document.createElement('div');
  actions.className = 'changes__actions';
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'ghost-btn';
  add.textContent = '+ Προσθήκη';
  add.disabled = state.duties.length >= MAX_DUTIES;
  add.addEventListener('click', () => writeDuty(-1));
  actions.appendChild(add);
  wrap.appendChild(list);
  wrap.appendChild(actions);
  body.appendChild(wrap);
}

function writeDuty(i) {
  const had = state.duties[i];
  const status = clockStatus(state.schedule, now());
  state.dutyEditing = had ? i : -1;
  state.draft = had ? { ...had, at: [...had.at] }
    : { d: status.schoolDay ? status.dayIdx : 0, at: [], title: '', place: '' };
  renderDuties();
}

function renderDutyForm(body) {
  const draft = state.draft;
  const { days, periods } = state.schedule;
  const again = () => { const y = body.scrollTop; renderDuties(); body.scrollTop = y; };

  const what = field('Τι', '', ['Εφημερία', 'Ενημέρωση γονέων', 'Συνεδρίαση'].map((text) =>
    chip({ text, on: draft.title === text, onClick: () => { draft.title = text; again(); } })));
  what.appendChild(textField('Ή γράψτε το', draft.title, (v) => { draft.title = v; checkDuty(); }));
  what.appendChild(textField('Πού (αν χρειάζεται)', draft.place, (v) => { draft.place = v; }));
  body.appendChild(what);

  body.appendChild(field('Ημέρα', '', days.map((name, d) =>
    chip({ text: name, on: draft.d === d, onClick: () => { draft.d = d; again(); } }))));

  // «All day» and the hours rule each other out; anything else adds up.
  const toggle = (keys) => () => {
    const on = keys.every((k) => draft.at.includes(k));
    draft.at = draft.at.filter((k) => k !== 'day' && !keys.includes(k)).concat(on ? [] : keys);
    again();
  };
  const breaks = periods.slice(1).map((_, i) => `b${i + 1}`);
  const has = (k) => draft.at.includes(k);
  body.appendChild(field('Πότε', 'Διαλέξτε ένα ή περισσότερα.', [
    chip({ text: 'Όλη τη μέρα', on: has('day'), onClick: () => { draft.at = has('day') ? [] : ['day']; again(); } }),
    chip({ text: 'Όλα τα διαλείμματα', on: breaks.every(has), onClick: toggle(breaks) }),
    chip({ text: 'Πριν την 1η ώρα', on: has('b0'), onClick: toggle(['b0']) }),
  ]));
  // What they already have then, so a free hour is not picked from memory.
  const person = state.staff.get(state.teacher.key);
  const taken = (i) => person && person.grid[draft.d] && person.grid[draft.d][i];
  body.appendChild(field('Ώρες', '', periods.map((_, i) =>
    chip({ text: `${i + 1}η`, sub: taken(i) ? lessonClass(taken(i)) : '—', on: has(`p${i + 1}`), onClick: toggle([`p${i + 1}`]) }))));
  body.appendChild(field('Διαλείμματα', '', breaks.map((k, i) =>
    chip({ text: `${periods[i].end}–${periods[i + 1].start}`, on: has(k), onClick: toggle([k]) }))));
  checkDuty();
}

function textField(label, value, onInput) {
  const wrap = document.createElement('label');
  wrap.className = 'text-field';
  wrap.textContent = label;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'text-input';
  input.value = value || '';
  input.maxLength = 60;
  input.autocomplete = 'off';
  input.addEventListener('input', () => onInput(input.value));
  wrap.appendChild(input);
  return wrap;
}

/** Say what is still missing, rather than a grey button with no reason. */
function checkDuty() {
  const { title, at } = state.draft;
  $('dutyHint').textContent = !title.trim() ? 'Γράψτε τι είναι.' : !at.length ? 'Διαλέξτε πότε.' : '';
  $('dutySave').disabled = !title.trim() || !at.length;
}

function saveDuty() {
  const { d, at, title, place } = state.draft;
  if (!title.trim() || !at.length) return;
  const duty = { d, at, title: title.trim(), place: place.trim() };
  if (state.duties[state.dutyEditing]) state.duties[state.dutyEditing] = duty;
  else if (state.duties.length < MAX_DUTIES) state.duties.push(duty);
  storeDuties();
  state.draft = null;
  render();
  renderDuties();
}

/* ------------------------------------------------------- who is this? (⚙) */

/** ⚙: the teacher in a few lines once there is one, the list of names to pick
    from until then. */
function openPicker() {
  if (!state.schedule) return;
  state.pickerMode = state.teacher ? 'summary' : 'pick';
  state.pickerQuery = '';
  renderPicker();
  if (!$('picker').open) $('picker').showModal();
}

function renderPicker() {
  const summary = state.pickerMode === 'summary' && !!state.teacher;
  $('pickerTitle').textContent = summary ? 'Ρυθμίσεις' : 'Το όνομά σας';
  // Nothing to close onto until a name is picked.
  $('pickerClose').hidden = !state.teacher;
  $('pickerTools').hidden = summary;
  $('picker').classList.toggle('sheet--tall', !summary);
  $('pickerSearch').value = state.pickerQuery;
  if (summary) renderSummary();
  else renderNames();
}

function renderNames() {
  const body = $('pickerList');
  body.innerHTML = '';
  const found = people().filter((x) => matches(x, state.pickerQuery));
  for (const person of found) {
    const { last, first } = listName(person.key);
    const mine = state.teacher && state.teacher.key === person.key;
    body.appendChild(schoolRow(`<strong>${esc(last)}</strong> ${esc(first)}`, mine ? '✓' : '',
      { none: personLoad(person).subjects.join(', '), meta: [] }, () => pickTeacher(person.key)));
  }
  if (!found.length) body.appendChild(listNote('empty', `Κανένα όνομα για «${state.pickerQuery.trim()}».`));
  body.appendChild(listNote('field__note', 'Στη λίστα είναι όσοι έχουν μάθημα στο τρέχον πρόγραμμα του σχολείου.'));
}

function renderSummary() {
  const body = $('pickerList');
  const person = state.staff.get(state.teacher.key);
  const about = person && personLoad(person);
  const rows = !about ? [['', 'Δεν έχετε ώρες σε αυτό το πρόγραμμα.']] : [
    person.post && ['', person.post],
    ['Μαθήματα', about.subjects.join(', ')],
    ['Τμήματα', about.classes.map(className).join(', ')],
    ['Σύνολο', hoursText(about.hours) + (about.support ? ` (${about.support} σε ενισχυτική)` : '')],
  ].filter(Boolean);
  const li = document.createElement('li');
  li.className = 'myclass';
  li.innerHTML = `<p class="myclass__name"><strong>${esc(state.teacher.key)}</strong></p>`
    + rows.map(([k, v]) => `<p class="myclass__row">${k ? `${esc(k)}: ` : ''}${esc(v)}</p>`).join('');
  const change = document.createElement('button');
  change.type = 'button';
  change.className = 'ghost-btn';
  change.textContent = 'Αλλαγή ονόματος';
  change.addEventListener('click', () => {
    state.pickerMode = 'pick';
    renderPicker();
  });
  li.appendChild(change);
  body.innerHTML = '';
  body.appendChild(li);
  body.appendChild(listNote('field__note', 'Οι ώρες βγαίνουν από το πρόγραμμα που ανακοινώνει το σχολείο'
    + ' για τους μαθητές, που δεν έχει εφημερίες. Αυτές μπορείτε να τις προσθέσετε από το κουμπί με το ημερολόγιο, πάνω.'));
}

function pickTeacher(key) {
  state.teacher = { key };
  state.weekDayPinned = false;
  save(KEY_TEACHER, state.teacher);
  $('picker').close();
  render();
}

/** The saved name. Kept even when this timetable has no lesson for it: someone
    away for one week is back the next. */
function loadTeacher() {
  const saved = load(KEY_TEACHER, null);
  const key = saved && typeof saved.key === 'string' && personKey(saved.key).slice(0, 80);
  return key ? { key } : null;
}

function field(label, note, children) {
  const wrap = document.createElement('div');
  wrap.className = 'field';
  wrap.innerHTML = `<p class="field__label">${esc(label)}</p>`
    + (note ? `<p class="field__note">${esc(note)}</p>` : '');
  const chips = document.createElement('div');
  chips.className = 'chips'
    + (children.some((c) => c.querySelector('small')) ? ' chips--grid' : '');
  children.forEach((c) => chips.appendChild(c));
  wrap.appendChild(chips);
  return wrap;
}

function chip({ text, sub, on, onClick }) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'chip' + (on ? ' is-on' : '');
  btn.setAttribute('aria-pressed', String(!!on));
  btn.innerHTML = esc(text) + (sub ? `<small>${esc(sub)}</small>` : '');
  btn.addEventListener('click', onClick);
  return btn;
}

/* ------------------------------------------------------------------- themes */

/** As in the student app, in teachers.css's own default colours. `chrome` is
    the phone's status bar, kept in step with the stylesheets by hand. */
const THEMES = [
  { id: 'default', name: 'Προεπιλογή', chrome: ['#0f766e', '#0b1020'] },
  { id: 'amoled', name: 'AMOLED', chrome: ['#000000', '#000000'] },
  { id: 'pink', name: 'Ροζ', chrome: ['#db2777', '#1a0e14'] },
];
const CUSTOM_THEME = { id: 'custom', name: 'Δικά σας' };

const HEX_COLOUR = /^#[0-9a-f]{6}$/i;

function asHex(value) {
  const text = String(value || '').trim().toLowerCase();
  return HEX_COLOUR.test(text) ? text : null;
}

/** "#1d4ed8" -> [29, 78, 216], and back. */
function rgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}

function toHex(channels) {
  return '#' + channels.map((c) => Math.round(c).toString(16).padStart(2, '0')).join('');
}

/** `t` of the way from colour a to colour b. */
function mix(a, b, t) {
  const from = rgb(a), to = rgb(b);
  return toHex(from.map((c, i) => c + (to[i] - c) * t));
}

/** WCAG relative luminance and contrast ratio, 1 to 21. */
function luminance(colour) {
  const [r, g, b] = rgb(colour).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** `colour`, pushed toward `toward` only as far as it takes to read at `min`:1
    on every one of `against`. When even `toward` cannot, it is the best there is. */
function readable(colour, toward, against, min) {
  const backs = [].concat(against);
  for (let step = 0; step <= 20; step++) {
    const c = mix(colour, toward, step / 20);
    if (backs.every((b) => contrast(c, b) >= min)) return c;
  }
  return toward;
}

/** Everything app.css takes from a theme, out of the two colours a teacher
    picked. Only those two are theirs: the cards, borders and soft tints follow
    from them, and every colour that carries text is checked against what it
    sits on. A pale yellow main colour must not leave white letters on the
    buttons, and lessons on a mid-grey background still have to be readable. */
function customPalette(picked, bg) {
  const dark = contrast(bg, '#ffffff') > contrast(bg, '#000000');
  const ink = dark ? '#ffffff' : '#000000';
  const blackOrWhite = (c) => (contrast(c, '#ffffff') >= contrast(c, '#000000') ? '#ffffff' : '#000000');
  // Anything text sits on keeps its distance from the text colour. A pink in
  // the middle of the range barely takes white text as it is, and cards a
  // shade lighter than it — as cards are in a dark theme — would not at all.
  const under = (c) => readable(c, dark ? '#000000' : '#ffffff', ink, 5.5);
  const surface = under(mix(bg, '#ffffff', dark ? 0.05 : 0.7));
  // A selected chip, the day being shown and the «Επόμενο» border are drawn in
  // the main colour and nothing else. Picked close to the background, it left
  // the teacher unable to see what they had chosen, so there it moves toward
  // the text colour until it stands out at 3:1, WCAG's minimum for anything
  // that is not text. The bar keeps the colour exactly as picked.
  const accent = readable(picked, ink, [bg, surface], 3);
  const surface2 = under(mix(mix(bg, ink, dark ? 0.09 : 0.04), accent, 0.05));
  const accentSoft = under(mix(surface, accent, dark ? 0.2 : 0.13));
  const nowBg = under(mix(surface, '#f59e0b', dark ? 0.16 : 0.12));
  const warnBg = under(mix(surface, '#ef4444', dark ? 0.14 : 0.09));
  const text = readable(mix(ink, bg, 0.1), ink, [bg, surface, surface2, accentSoft, nowBg, warnBg], 7);
  return {
    chrome: dark ? bg : picked,
    vars: {
      'color-scheme': dark ? 'dark' : 'light',
      '--bg': bg,
      '--surface': surface,
      '--surface-2': surface2,
      '--text': text,
      '--muted': readable(mix(text, bg, 0.42), text, [bg, surface, surface2], 4.5),
      '--border': mix(mix(bg, ink, dark ? 0.15 : 0.11), accent, 0.06),
      '--accent': accent,
      '--accent-text': blackOrWhite(accent),
      '--accent-soft': accentSoft,
      '--accent-ink': readable(accent, text, accentSoft, 4.5),
      '--now': readable(dark ? '#fcd34d' : '#b45309', text, nowBg, 4.5),
      '--now-bg': nowBg,
      '--warn': readable(dark ? '#ff9d94' : '#b42318', text, warnBg, 4.5),
      '--warn-bg': warnBg,
      '--bar': picked,
      '--bar-text': blackOrWhite(picked),
      // An installed iPhone app gets its clock and battery drawn in white over
      // the top of the bar, which a pale bar swallows. The strip under them is
      // the bar's colour darkened until white reads on it.
      '--status-strip': readable(picked, '#000000', '#ffffff', 4.5),
      '--shadow': dark
        ? '0 1px 2px rgba(0, 0, 0, .5), 0 8px 24px rgba(0, 0, 0, .35)'
        : '0 1px 2px rgba(16, 24, 40, .06), 0 8px 24px rgba(16, 24, 40, .06)',
    },
  };
}

/** The saved theme, or the default one. Custom colours are remembered while
    a preset is on, so going back to «Δικά σου» finds them where they were. */
function loadTheme() {
  const raw = load(KEY_THEME, null) || {};
  const known = THEMES.concat(CUSTOM_THEME).some((t) => t.id === raw.preset);
  return { preset: known ? raw.preset : 'default', accent: asHex(raw.accent), bg: asHex(raw.bg) };
}

/** Repaint the whole app in `theme`. Returns the custom properties it had to
    set by hand, which is what index.html replays on the next launch. */
function applyTheme(theme) {
  const root = document.documentElement;
  const custom = theme.preset === 'custom' && theme.accent && theme.bg
    ? customPalette(theme.accent, theme.bg) : null;
  root.removeAttribute('style');
  if (custom || THEMES.some((t) => t.id === theme.preset && t.id !== 'default')) {
    root.setAttribute('data-theme', theme.preset);
  } else {
    root.removeAttribute('data-theme');
  }
  if (custom) {
    for (const [name, value] of Object.entries(custom.vars)) root.style.setProperty(name, value);
  }
  const chrome = custom ? [custom.chrome, custom.chrome]
    : (THEMES.find((t) => t.id === theme.preset) || THEMES[0]).chrome;
  document.querySelector('meta[name="theme-color"][media*="light"]').setAttribute('content', chrome[0]);
  document.querySelector('meta[name="theme-color"][media*="dark"]').setAttribute('content', chrome[1]);
  return custom ? custom.vars : null;
}

function setTheme(theme) {
  state.theme = theme;
  const vars = applyTheme(theme);
  save(KEY_THEME, vars ? { ...theme, vars } : theme);
}

function openThemeSheet() {
  renderThemeSheet();
  $('themeSheet').showModal();
}

function renderThemeSheet() {
  const theme = state.theme;
  const body = $('themeBody');
  body.innerHTML = '';

  const options = document.createElement('div');
  options.className = 'themes';
  for (const t of THEMES.concat(CUSTOM_THEME)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'theme-opt' + (theme.preset === t.id ? ' is-on' : '');
    btn.setAttribute('aria-pressed', String(theme.preset === t.id));
    btn.innerHTML = `<span class="swatch" data-theme="${t.id}" aria-hidden="true">`
      + '<span class="swatch__bar"></span><span class="swatch__card">'
      + '<span class="swatch__dot"></span><span class="swatch__line"></span></span></span>'
      + esc(t.name);
    btn.addEventListener('click', () => chooseTheme(t.id));
    options.appendChild(btn);
  }
  const presets = document.createElement('div');
  presets.className = 'field';
  presets.innerHTML = '<p class="field__label">Χρώματα</p>'
    + '<p class="field__note">Το AMOLED είναι πάντα μαύρο. Η Προεπιλογή και το Ροζ'
    + ' ακολουθούν το φωτεινό ή σκοτεινό θέμα του κινητού.</p>';
  presets.appendChild(options);
  body.appendChild(presets);
  paintCustomSwatch();

  if (theme.preset !== 'custom') return;
  const own = document.createElement('div');
  own.className = 'field';
  own.innerHTML = '<p class="field__label">Δικά σας χρώματα</p>'
    + '<p class="field__note">Τα γράμματα γίνονται μόνα τους μαύρα ή άσπρα,'
    + ' ώστε να διαβάζονται πάντα.</p>';
  const rows = document.createElement('div');
  rows.className = 'colors';
  rows.appendChild(colourRow('accent', 'Κύριο χρώμα'));
  rows.appendChild(colourRow('bg', 'Φόντο'));
  own.appendChild(rows);
  body.appendChild(own);
}

/** The «Δικά σου» preview shows the teacher's own colours, once there are any. */
function paintCustomSwatch() {
  const swatch = document.querySelector('.swatch[data-theme="custom"]');
  if (!swatch) return;
  const { accent, bg } = state.theme;
  swatch.removeAttribute('style');
  swatch.classList.toggle('swatch--any', !(accent && bg));
  if (!(accent && bg)) return;
  for (const [name, value] of Object.entries(customPalette(accent, bg).vars)) {
    swatch.style.setProperty(name, value);
  }
}

function chooseTheme(id) {
  const theme = { ...state.theme, preset: id };
  if (id === 'custom' && !(theme.accent && theme.bg)) {
    // Start from whatever is on screen, so the first tap changes nothing and
    // the teacher adjusts from there instead of from an arbitrary colour.
    const css = getComputedStyle(document.documentElement);
    theme.accent = asHex(css.getPropertyValue('--accent')) || THEMES[0].chrome[0];
    theme.bg = asHex(css.getPropertyValue('--bg')) || '#f4f5f7';
  }
  setTheme(theme);
  renderThemeSheet();
}

/** A colour picker for the look of it, and the hex beside it for an exact
    value — not every phone's picker lets you type one in. */
function colourRow(key, label) {
  const row = document.createElement('div');
  row.className = 'color-row';
  row.innerHTML = `<label class="color-row__name" for="pick-${key}">${esc(label)}</label>`
    + `<input type="text" class="color-row__hex" value="${state.theme[key]}" maxlength="7"`
    + ` spellcheck="false" autocomplete="off" autocapitalize="off" aria-label="${esc(label)} σε hex">`
    + `<input type="color" id="pick-${key}" value="${state.theme[key]}">`;
  const [text, picker] = row.querySelectorAll('input');
  // Not re-rendered on every change: rebuilding the sheet would pull the input
  // out from under a finger that is still dragging across the colour picker.
  const set = (value) => {
    setTheme({ ...state.theme, [key]: value });
    paintCustomSwatch();
  };
  picker.addEventListener('input', () => {
    text.value = picker.value;
    text.removeAttribute('aria-invalid');
    set(picker.value);
  });
  text.addEventListener('input', () => {
    const value = asHex(text.value.trim().replace(/^#?/, '#'));
    text.setAttribute('aria-invalid', String(!value));
    if (!value) return;
    picker.value = value;
    set(value);
  });
  // On leaving the field, show what is actually in use — tidied, or put back
  // if what was typed never became a colour.
  text.addEventListener('change', () => {
    text.value = state.theme[key];
    text.removeAttribute('aria-invalid');
  });
  return row;
}

/* ------------------------------------------------------------------ banners */

function banner({ id, text, actionText, onAction, onDismiss, tone }) {
  if (document.querySelector(`[data-banner="${id}"]`)) return;
  const el = document.createElement('div');
  el.className = 'banner' + (tone === 'warn' ? ' banner--warn' : '');
  el.dataset.banner = id;
  el.innerHTML = `<p>${esc(text)}</p>`;
  if (actionText) {
    const act = document.createElement('button');
    act.type = 'button';
    act.className = 'banner__act';
    act.textContent = actionText;
    act.addEventListener('click', () => { el.remove(); onAction(); });
    el.appendChild(act);
  }
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'banner__dismiss';
  close.setAttribute('aria-label', 'Απόρριψη');
  close.textContent = '✕';
  close.addEventListener('click', () => { el.remove(); if (onDismiss) onDismiss(); });
  el.appendChild(close);
  $('banners').appendChild(el);
}

/* ------------------------------------------------------------ update checking */

let checking = false;

function dropBanners(...ids) {
  for (const id of ids) {
    const el = document.querySelector(`[data-banner="${id}"]`);
    if (el) el.remove();
  }
}

async function checkForUpdate({ silent, throttled = silent }) {
  // With nothing loaded there is nothing to compare against: whatever arrives
  // is the schedule, and start() is what takes it.
  if (!state.schedule) return start();
  if (checking) return;
  // A check the teacher asked for that found no signal is still waiting on its
  // answer, so whichever check runs next gives one, throttle or not.
  if (document.querySelector('[data-banner="nocheck"]')) silent = throttled = false;
  if (throttled) {
    const last = Number(load(KEY_LAST_CHECK, 0)) || 0;
    if (Date.now() - last < CHECK_INTERVAL_MS) return;
  }
  checking = true;
  // The app itself, too. An installed app brought back from the background
  // loads no page, so the browser has no reason of its own to look.
  if (swReg) swReg.update().catch(() => {});
  try {
    const candidate = await fetchSchedule(REMOTE_SCHEDULE_URL, { fresh: true });
    save(KEY_LAST_CHECK, Date.now());
    // Each answer replaces the last. «Δεν υπάρχει σύνδεση» stayed up beside
    // the «Νέο πρόγραμμα» found once the phone was back online.
    dropBanners('nocheck', 'uptodate', 'baddata');
    if (!isNewer(candidate, state.schedule)) {
      if (!silent) banner({ id: 'uptodate', text: 'Το πρόγραμμα είναι ενημερωμένο.' });
      return;
    }
    // Taken straight away, not offered: a timetable that waits on a tap is
    // one a teacher walks to the wrong room by. Kept as pending first, so one
    // found while a sheet is open still comes in once it is closed.
    save(KEY_PENDING, candidate);
    applyPendingSchedule();
  } catch (err) {
    if (err.kind === 'data') {
      // A broken published file is worth surfacing even on a background check:
      // the teacher would otherwise sit on a stale schedule with no explanation.
      dropBanners('nocheck', 'uptodate');
      banner({
        id: 'baddata',
        tone: 'warn',
        text: `Το νέο πρόγραμμα αγνοήθηκε (${err.message}). Κρατήθηκε το προηγούμενο.`,
      });
    } else if (!silent) {
      // Being offline is the normal case, so only mention it when asked directly.
      dropBanners('uptodate');
      banner({ id: 'nocheck', tone: 'warn', text: 'Δεν έγινε έλεγχος — δεν υπάρχει σύνδεση.' });
    }
  } finally {
    checking = false;
  }
}

/** A newer schedule found and not in use yet. It goes in on its own — but
    not under a sheet the teacher has open, or while they are editing their
    week: then it waits for the next minute's tick, a return to the app, or
    the next open, whichever comes first. Offline too: it is already here. */
function applyPendingSchedule() {
  const raw = load(KEY_PENDING, null);
  if (!raw || !state.schedule) return;
  let pending = null;
  try {
    pending = validateSchedule(raw);
  } catch (err) { /* fall through and drop it */ }
  if (!pending || !isNewer(pending, state.schedule)) {
    localStorage.removeItem(KEY_PENDING);
    return;
  }
  if (busy()) return;
  applySchedule(pending);
}

/** Something the teacher is in the middle of — a sheet open, or edit mode
    on — which neither a new timetable nor a reload of the app should pull
    out from under them. The red «ίσχυε έως» popup does not count: a new
    timetable is the very thing that answers it. */
function busy() {
  return Boolean(state.editing || document.querySelector('dialog[open]:not(#staleAlert)'));
}

/** Take a schedule in: the one place its teachers and rooms are worked out. */
function useSchedule(schedule) {
  state.schedule = schedule;
  state.staff = buildStaff(schedule);
  const { rooms, unplaced } = buildRooms(schedule);
  state.rooms = rooms;
  state.unplaced = unplaced;
}

function applySchedule(schedule) {
  const lead = String(schedule.version) === String(state.schedule.version)
    ? 'Το πρόγραμμα διορθώθηκε' : 'Ήρθε νέο πρόγραμμα';
  const taught = !!state.teacher && state.staff.has(state.teacher.key);
  useSchedule(schedule);
  save(KEY_SCHEDULE, schedule);
  localStorage.removeItem(KEY_PENDING);
  if (taught && !state.staff.has(state.teacher.key)) {
    banner({ id: 'newdata', tone: 'warn', text: `${lead}, χωρίς ώρες με το όνομά σας.` });
  } else {
    banner({ id: 'newdata', text: scheduleNote(schedule, lead) });
  }
  render();
}

function scheduleNote(schedule, lead) {
  const from = lead === 'Ήρθε νέο πρόγραμμα' && schedule.validFrom
    ? ` — ισχύει από ${formatDay(schedule.validFrom)}` : '';
  return `${lead}${from}.`;
}

/* ------------------------------------------------ service worker + install */

let swReg = null;
// Set while the page is being unloaded, which fires the same «hidden» as
// switching away does. See the student app's.
let leaving = false;

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  // pagehide comes before visibilitychange on the way out.
  addEventListener('pagehide', () => { leaving = true; });
  addEventListener('pageshow', () => { leaving = false; });
  navigator.serviceWorker.register('sw.js').then((reg) => {
    swReg = reg;
    // A version that finished installing on an earlier visit and never took
    // over. The app has only just opened, so nothing is lost by doing it now.
    takeAppUpdate();
    reg.addEventListener('updatefound', () => {
      const sw = reg.installing;
      if (!sw) return;
      sw.addEventListener('statechange', () => {
        // Found while the app is on screen, it waits until the teacher
        // switches away; wire() hands it over then.
        if (sw.state === 'installed' && document.visibilityState === 'hidden') takeAppUpdate();
      });
    });
  }).catch(() => { /* http:// without a secure context — the app still runs */ });

  // The very first install also takes control of this page, which fires
  // controllerchange with nothing to replace. Reloading then would throw away
  // whatever the teacher has already tapped in the picker.
  let controlled = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    const replaced = controlled;
    controlled = true;
    if (!replaced || reloading) return;
    reloading = true;
    location.reload();
  });
}

/** A new version of the app, downloaded and waiting, takes over with no
    banner and no tap: at startup, or once the teacher has switched away —
    the moments a reload cannot cost them anything. Not with a sheet left open
    or edit mode on, which a reload would throw away; then the next time. */
function takeAppUpdate() {
  const waiting = swReg && swReg.waiting;
  if (!waiting || leaving || !navigator.serviceWorker.controller || busy()) return;
  waiting.postMessage({ type: 'SKIP_WAITING' });
}

function isIOS() {
  const ua = navigator.userAgent;
  return /iPad|iPhone|iPod/.test(ua)
    || (navigator.maxTouchPoints > 1 && /Macintosh/.test(ua));
}

function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}

function setupInstall() {
  const btn = $('installBtn');

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    state.deferredInstall = event;
    btn.hidden = false;
  });

  // iOS Safari never fires beforeinstallprompt, so offer the manual route.
  if (isIOS() && !isStandalone()) btn.hidden = false;

  btn.addEventListener('click', async () => {
    if (state.deferredInstall) {
      state.deferredInstall.prompt();
      await state.deferredInstall.userChoice;
      state.deferredInstall = null;
      btn.hidden = true;
    } else {
      $('iosSheet').showModal();
    }
  });

  window.addEventListener('appinstalled', () => { btn.hidden = true; });
}

/* --------------------------------------------------------------------- ticking */

let tickTimer = null;

function startTicking() {
  if (frozen) return;               // a pinned clock never advances
  clearTimeout(tickTimer);
  const d = new Date();
  const delay = 60000 - (d.getSeconds() * 1000 + d.getMilliseconds()) + 50;
  tickTimer = setTimeout(() => { applyPendingSchedule(); render(); startTicking(); }, delay);
}

/* ------------------------------------------------------------------- wiring */

function setView(view) {
  if (!state.schedule) return;   // the load error stands in for both views
  state.view = view;
  $('view-today').hidden = view !== 'today';
  $('view-week').hidden = view !== 'week';
  document.querySelectorAll('.tabs__btn').forEach((btn) => {
    const on = btn.dataset.view === view;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-selected', String(on));
  });
}

/** A tap on the dimmed screen around a sheet closes it, as ✕ does: a sheet
    that stays up while the teacher taps the timetable behind it looks stuck.
    Only a tap that starts out there as well as ending there — a finger that
    scrolled the sheet, or a selection dragged past its edge, also ends with a
    click on the dialog itself. Taps on the dimmed area are the dialog's own:
    the backdrop has no element of its own to be the target. */
function closeOnBackdrop(dialog, allowed = () => true) {
  const outside = (event) => {
    if (event.target !== dialog) return false;
    const r = dialog.getBoundingClientRect();
    return event.clientX < r.left || event.clientX > r.right
      || event.clientY < r.top || event.clientY > r.bottom;
  };
  let started = false;
  dialog.addEventListener('pointerdown', (event) => { started = outside(event); });
  dialog.addEventListener('click', (event) => {
    if (started && outside(event) && allowed()) dialog.close();
    started = false;
  });
}

/** The phone's back button, and Esc, close an open sheet. With something open
    inside it — one class's week, an entry being written — they go back to the
    sheet's list first, as its own ‹ does. */
function stepBack(dialog, inside, back) {
  dialog.addEventListener('cancel', (event) => {
    if (event.target !== dialog || !inside()) return;
    event.preventDefault();
    back();
  });
}

function wire() {
  document.querySelectorAll('.tabs__btn').forEach((btn) => {
    btn.addEventListener('click', () => setView(btn.dataset.view));
  });

  $('settingsBtn').addEventListener('click', openPicker);
  $('themeBtn').addEventListener('click', openThemeSheet);
  $('dutyBtn').addEventListener('click', openDuties);
  $('schoolBtn').addEventListener('click', openSchool);
  $('pickerClose').addEventListener('click', () => $('picker').close());
  $('themeClose').addEventListener('click', () => $('themeSheet').close());
  $('iosClose').addEventListener('click', () => $('iosSheet').close());
  $('dutyClose').addEventListener('click', () => $('dutySheet').close());
  $('schoolClose').addEventListener('click', () => $('schoolSheet').close());

  $('pickerSearch').addEventListener('input', (event) => {
    state.pickerQuery = event.target.value;
    renderNames();
  });

  document.querySelectorAll('.seg__btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.school.tab = btn.dataset.tab;
      renderSchool();
      $('schoolBody').scrollTop = 0;
    });
  });
  $('schoolPrev').addEventListener('click', () => stepSchool(-1));
  $('schoolNext').addEventListener('click', () => stepSchool(1));
  $('schoolNow').addEventListener('click', () => { state.school.at = null; renderSchool(); });
  $('schoolWhen').addEventListener('click', () => { state.school.picking = !state.school.picking; renderSchool(); });
  const toSchoolList = () => { state.school.open = null; renderSchool(); };
  $('schoolBack').addEventListener('click', toSchoolList);
  stepBack($('schoolSheet'), () => !!state.school.open, toSchoolList);
  $('schoolSearch').addEventListener('input', (event) => {
    state.school.query = event.target.value;
    renderSchool();
  });
  $('freeOnly').addEventListener('click', () => {
    state.school.freeOnly = !state.school.freeOnly;
    renderSchool();
  });

  const toDutyList = () => { state.draft = null; renderDuties(); };
  $('dutyBack').addEventListener('click', toDutyList);
  stepBack($('dutySheet'), () => !!state.draft, toDutyList);
  $('dutySave').addEventListener('click', saveDuty);

  // Closing the picker with Esc must not leave a blank app.
  $('picker').addEventListener('close', () => {
    if (!state.teacher) openPicker();
  });
  closeOnBackdrop($('picker'), () => !!state.teacher);
  // Not with an entry half written: a stray tap would throw it away.
  closeOnBackdrop($('dutySheet'), () => !state.draft);
  for (const id of ['schoolSheet', 'themeSheet', 'iosSheet']) closeOnBackdrop($(id));

  $('gridToggle').addEventListener('click', () => {
    state.showGrid = !state.showGrid;
    render();
    if (state.showGrid) scrollWeekDayIntoView();
  });

  $('checkBtn').addEventListener('click', () => checkForUpdate({ silent: false }));
  $('retryBtn').addEventListener('click', start);
  $('staleOk').addEventListener('click', acknowledgeStale);
  window.addEventListener('online', () => checkForUpdate({ silent: true }));

  // iOS suspends timers in the background, so recompute on every return.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') {
      takeAppUpdate();
      return;
    }
    applyPendingSchedule();
    render();
    startTicking();
    checkForUpdate({ silent: true });
  });

  // Swipe between days in the week view.
  let touchX = null, touchY = null;
  const week = $('view-week');
  week.addEventListener('touchstart', (e) => {
    touchX = e.changedTouches[0].clientX;
    touchY = e.changedTouches[0].clientY;
  }, { passive: true });
  week.addEventListener('touchend', (e) => {
    if (touchX === null || state.showGrid) return;
    const dx = e.changedTouches[0].clientX - touchX;
    const dy = e.changedTouches[0].clientY - touchY;
    touchX = null;
    if (Math.abs(dx) < 55 || Math.abs(dx) < Math.abs(dy) * 1.8) return;
    const count = state.schedule.days.length;
    focusWeekDay((state.weekDay + (dx < 0 ? 1 : -1) + count) % count);
  }, { passive: true });
}

/* ---------------------------------------------------------------------- boot */

async function boot() {
  // index.html has already put the colours up; this catches the status bar,
  // and anything the <head> could not make sense of falls back to the default.
  state.theme = loadTheme();
  applyTheme(state.theme);
  wire();
  setupInstall();
  registerServiceWorker();
  await start();
}

let starting = false;

/** Everything that needs a schedule. A first visit with no connection has
    none yet, and gets another go — from the button, when the phone comes back
    online, or when the app is opened again. */
async function start() {
  if (starting || state.schedule) return;
  starting = true;
  let fetchedRemote = false;
  try {
    const initial = await loadInitialSchedule();
    useSchedule(initial.schedule);
    fetchedRemote = initial.fetchedRemote;
  } catch (err) {
    showLoadError(err);
    return;
  } finally {
    starting = false;
  }
  $('loadError').hidden = true;

  state.teacher = loadTeacher();
  state.duties = loadDuties();

  // Skip the check when the file just fetched *is* the remote one. Otherwise a
  // cold start always checks, throttle or not: it costs one 304.
  const willCheck = !fetchedRemote;
  staleHeld = willCheck;

  if (!state.teacher) openPicker();
  else render();

  setView('today');
  startTicking();
  applyPendingSchedule();
  if (!willCheck) return;
  const release = () => {
    if (!staleHeld) return;
    staleHeld = false;
    render();
  };
  setTimeout(release, STALE_HOLD_MS);
  checkForUpdate({ silent: true, throttled: false }).finally(release);
}

function showLoadError(err) {
  $('view-today').hidden = true;
  $('view-week').hidden = true;
  $('loadErrorText').textContent = err && err.kind === 'data'
    ? 'Δεν ήταν δυνατή η φόρτωση του προγράμματος: το αρχείο του σχολείου δεν είναι έγκυρο.'
    : 'Δεν ήταν δυνατή η φόρτωση του προγράμματος. Ελέγξτε τη σύνδεσή σας και δοκιμάστε ξανά.';
  $('loadError').hidden = false;
}

boot();
