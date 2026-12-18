/* Exercises teachers/app.js without a browser, the way app.test.mjs does the
   student app: against the real data/schedule.json, written as invariants over
   it, and against a small hand-made timetable for the cases it has not got.

     node tools/test/teachers.test.mjs

   Also holds the two apps together. teachers/app.js carries its own copy of
   the functions both need, and the tests at the end fail when a copy and
   ../app.js's original have come to differ.
*/
import { readFileSync, readlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => readFileSync(resolve(root, file), 'utf8');
const SCHEDULE_TEXT = read('data/schedule.json');
const SCHEDULE = JSON.parse(SCHEDULE_TEXT);

/* ------------------------------------------------------------ minimal DOM */

function element() {
  return {
    innerHTML: '', className: '', textContent: '', value: '', hidden: false, disabled: false, open: false,
    style: {}, dataset: {}, children: [], extra: '',
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    setAttribute() {}, focus() {}, showModal() { this.open = true; }, close() { this.open = false; },
    addEventListener(type, fn) { (this.on = this.on || {})[type] = fn; },
    insertAdjacentHTML(_, html) { this.extra += html; },
    appendChild(child) { this.children.push(child); return child; },
    remove() {},
    // The one lookup inside a row: the body an own note is added to.
    querySelector() { return this; }, querySelectorAll: () => [],
  };
}

const elements = new Map();
const document = {
  getElementById(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  },
  createElement: element, querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
};
const storage = new Map();
const localStorage = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
};

const source = read('teachers/app.js');
const withoutBoot = source.replace(/\nboot\(\);\s*$/, '\n');
assert.notEqual(withoutBoot, source, 'teachers/app.js no longer ends with boot(); — update this test');
const sandbox = {
  document, localStorage, location: { search: '' }, navigator: {}, URLSearchParams, Response, Headers,
  Date, Math, JSON, Promise, Error, console, setTimeout, clearTimeout, addEventListener() {},
  fetch: async () => { throw new TypeError('no fetch stubbed'); },
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(withoutBoot, sandbox, { filename: 'teachers/app.js' });
const app = (name) => vm.runInContext(name, sandbox);
const state = app('state');
// Arrays made in the sandbox have its Array, which deepEqual tells apart.
const plain = (v) => JSON.parse(JSON.stringify(v));

/* ----------------------------------------------------------------- helpers */

const coteaching = Object.values(SCHEDULE.groups).filter((g) => g.coteach && !g.hidden);
const at = (d, p) => `${SCHEDULE.days[d]} ${p}η`;

/** A two-day school: Μ teaches Α1 and Α2, Κ supports Α1. */
function small(change = () => {}) {
  const group = (label, room, lessons, more = {}) =>
    ({ label, grade: 'Α', kind: 'section', room, lessons, ...more });
  const s = {
    schema: 1, version: 't1', generatedAt: '2026-09-01T00:00:00', school: 'Σχολείο',
    days: ['Δευτέρα', 'Τρίτη'],
    periods: [{ n: 1, start: '08:00', end: '08:45' }, { n: 2, start: '08:50', end: '09:35' },
      { n: 3, start: '09:45', end: '10:30' }, { n: 4, start: '10:40', end: '11:25' }],
    rooms: {}, roomlessSubjects: ['Γυμναστική'],
    groups: {
      Α1: group('Α1', 'Αίθ. 1', [{ d: 0, p: 1, subject: 'Άλγεβρα', teacher: 'ΜΑΡΙΑ ΜΑΘΗΜΑΤΙΚΟΥ' },
        { d: 0, p: 2, subject: 'Γυμναστική', teacher: 'ΓΙΑΝΝΗΣ ΓΥΜΝΑΣΤΗΣ' }]),
      Α2: group('Α2', 'Αίθ. 2', [{ d: 0, p: 3, subject: 'Άλγεβρα', teacher: 'ΜΑΡΙΑ ΜΑΘΗΜΑΤΙΚΟΥ' }]),
      Α1εν: group('Α1εν', undefined, [{ d: 0, p: 1, subject: 'Γεωμετρία', teacher: 'ΚΑΤΙΑ ΚΑΛΗ' },
        { d: 1, p: 2, subject: 'Άλγεβρα', teacher: 'ΚΑΤΙΑ ΚΑΛΗ' }],
      { kind: 'extra', coteach: true, parent: 'Α1', name: 'Ενισχυτική Διδ.', shortName: 'Ενισχ.' }),
    },
  };
  change(s);
  return s;
}

function use(schedule, teacher, duties = []) {
  storage.clear();
  app('useSchedule')(schedule);
  state.teacher = teacher ? { key: teacher } : null;
  state.duties = duties;
  state.weekDayPinned = false;
  if (teacher) state.grid = app('myGrid')();
}

/** The status card at a given time: [headline, detail, the tab's label]. */
function card(iso) {
  const status = app('clockStatus')(state.schedule, new Date(iso));
  const rolled = app('dayIsOver')(status);
  const listed = rolled ? app('nextBusyDay')(status) : status.dayIdx;
  app('renderStatusCard')(new Date(iso), status, rolled, listed);
  const html = document.getElementById('statusCard').innerHTML;
  const part = (cls) => (new RegExp(`${cls}">([^<]*)<`).exec(html) || [])[1];
  return [part('status__headline'), part('status__detail'), app('todayTabLabel')(status, rolled, listed)];
}

const results = [];
async function test(name, fn) {
  try { await fn(); results.push(['PASS', name]); }
  catch (err) { results.push(['FAIL', `${name} — ${err.message}`]); }
}

/* ---------------------------------------------------------- the real school */

await test('every lesson is in its teacher\'s week, at its hour, with its class', () => {
  use(SCHEDULE);
  for (const [id, g] of Object.entries(SCHEDULE.groups)) {
    if (g.hidden) continue;
    const group = g.coteach ? g.parent : id;
    for (const l of g.lessons) {
      if (!l.teacher) continue;
      const person = state.staff.get(app('personKey')(l.teacher));
      assert.ok(person, `${l.teacher} is not in the list`);
      const here = person.grid[l.d][l.p - 1];
      const all = here ? [here, ...(here.joint || []), ...(here.clash || [])] : [];
      assert.ok(all.some((x) => x.group === group), `${id} ${at(l.d, l.p)} is missing from ${l.teacher}`);
    }
  }
});

await test('no teacher has a lesson the school did not give them', () => {
  use(SCHEDULE);
  let given = 0;
  for (const g of Object.values(SCHEDULE.groups)) if (!g.hidden) given += g.lessons.filter((l) => l.teacher).length;
  let held = 0;
  for (const person of state.staff.values()) {
    for (const l of person.grid.flat()) if (l) held += 1 + (l.joint || []).length + (l.clash || []).length;
  }
  assert.ok(held <= given, `${held} held, ${given} given`);
});

await test('nobody is down for two different lessons at once', () => {
  use(SCHEDULE);
  for (const person of state.staff.values()) {
    person.grid.forEach((row, d) => row.forEach((l, p) =>
      assert.ok(!l || !l.clash, `${person.key} ${at(d, p + 1)}: two lessons`)));
  }
});

await test('a support teacher\'s hour is the class\'s lesson, in the class\'s room', () => {
  use(SCHEDULE);
  for (const c of coteaching) {
    for (const l of c.lessons) {
      const host = SCHEDULE.groups[c.parent].lessons.find((x) => x.d === l.d && x.p === l.p);
      if (!host) continue;
      const mine = state.staff.get(app('personKey')(l.teacher)).grid[l.d][l.p - 1];
      assert.equal(mine.subject, host.subject, `${c.label} ${at(l.d, l.p)}`);
      assert.equal(mine.lead, host.teacher);
      // And the class's own teacher is told who joins them.
      const theirs = state.staff.get(app('personKey')(host.teacher)).grid[l.d][l.p - 1];
      const all = [theirs, ...(theirs.joint || [])];
      assert.ok(all.some((x) => (x.with || []).some((w) => w.teacher === l.teacher)), `${c.label} ${at(l.d, l.p)}`);
      assert.equal(app('lessonPlace')(mine), app('lessonPlace')(all.find((x) => x.group === c.parent)));
    }
  }
});

await test('a room is free exactly when no lesson is in it', () => {
  use(SCHEDULE);
  const used = new Set();
  for (const person of state.staff.values()) {
    person.grid.forEach((row, d) => row.forEach((l, p) => {
      for (const x of l ? [l, ...(l.joint || [])] : []) {
        const room = app('lessonRoom')(x);
        if (room) used.add(`${room}|${d}|${p}`);
      }
    }));
  }
  let seen = 0;
  for (const [room, grid] of state.rooms) {
    grid.forEach((row, d) => row.forEach((here, p) => {
      assert.equal(!!here, used.has(`${room}|${d}|${p}`), `${room} ${at(d, p + 1)}`);
      if (here) seen += 1;
      assert.ok(!here || here.length === 1 || new Set(here.map((x) => x.teacher)).size === 1,
        `${room} ${at(d, p + 1)}: ${(here || []).map((x) => x.group).join(' and ')}`);
    }));
  }
  assert.equal(seen, used.size, 'a room in use is missing from the list');
});

await test('names and posts survive what the PDF does to them', () => {
  const key = app('personKey'), post = app('personPost');
  for (const raw of ['ΑΙΚΑΤΕΡΙΝΗ ΜΙΚΡΑΚΗ Δ/ ΝΤΡΙΑ', 'ΑΙΚΑΤΕΡΙΝΗ ΜΙΚΡΑΚΗ Δ ΝΤΡΙΑ', 'ΑΙΚΑΤΕΡΙΝΗ ΜΙΚΡΑΚΗ (Δ/ΝΤΡΙΑ)']) {
    assert.equal(key(raw), 'ΑΙΚΑΤΕΡΙΝΗ ΜΙΚΡΑΚΗ', raw);
    assert.equal(post(raw), 'Διευθύντρια', raw);
  }
  assert.equal(post('ΝΙΚΟΣ ΝΙΚΟΥ (ΥΠ/ΝΤΗΣ)'), 'Υποδιευθυντής');
  assert.equal(key('ΝΙΚΟΣ ΝΙΚΟΥ (ΥΠ/ΝΤΗΣ)'), 'ΝΙΚΟΣ ΝΙΚΟΥ');
  // An ordinary surname that merely ends alike is nobody's post.
  assert.equal(key('ΑΝΝΑ ΒΕΝΤΡΙΑ'), 'ΑΝΝΑ ΒΕΝΤΡΙΑ');
  use(SCHEDULE);
  for (const k of state.staff.keys()) assert.ok(!/[()/]/.test(k), `«${k}» is not just a name`);
});

await test('the list is by surname, and search ignores accents and case', () => {
  use(SCHEDULE);
  const all = app('people')();
  assert.equal(all.length, state.staff.size);
  const last = all.map((x) => app('listName')(x.key).last);
  assert.deepEqual(plain(last), [...last].sort((a, b) => a.localeCompare(b, 'el')));
  for (const person of all) {
    const { last: surname } = app('listName')(person.key);
    assert.ok(app('matches')(person, surname.toLowerCase()), surname);
    assert.ok(app('matches')(person, `  ${surname.slice(0, 4).toLowerCase()} `), surname);
  }
  use(small());
  const maria = state.staff.get('ΜΑΡΙΑ ΜΑΘΗΜΑΤΙΚΟΥ');
  for (const q of ['μαθηματικού', 'αλγεβρα', 'Μαρία άλγ', '']) assert.ok(app('matches')(maria, q), q);
  assert.ok(!app('matches')(maria, 'μαρία φυσική'), 'every word has to match');
});

/* --------------------------------------------------------- the awkward hours */

await test('support: other subject, lead teacher, and an hour of its own', () => {
  use(small());
  const katia = state.staff.get('ΚΑΤΙΑ ΚΑΛΗ').grid;
  assert.equal(katia[0][0].subject, 'Άλγεβρα');
  assert.equal(katia[0][0].ownSubject, 'Γεωμετρία');
  assert.equal(app('lessonPlace')(katia[0][0]), 'Αίθ. 1');
  assert.ok(katia[1][1].alone, 'the class has nothing that hour');
  assert.equal(app('lessonPlace')(katia[1][1]), 'Αίθ. 1');
  assert.ok(state.rooms.get('Αίθ. 1')[1][1], 'and the room is taken for it');
  assert.match(app('lessonNotes')(katia[0][0], true).join(), /μαζί με ΜΑΡΙΑ ΜΑΘΗΜΑΤΙΚΟΥ/);
});

await test('two classes at once: one lesson if the subject is the same, a clash if not', () => {
  const also = (subject) => small((s) =>
    s.groups.Α2.lessons.push({ d: 0, p: 1, subject, teacher: 'ΜΑΡΙΑ ΜΑΘΗΜΑΤΙΚΟΥ' }));
  use(also('Άλγεβρα'));
  let l = state.staff.get('ΜΑΡΙΑ ΜΑΘΗΜΑΤΙΚΟΥ').grid[0][0];
  assert.equal(app('lessonClass')(l), 'Α1 + Α2');
  assert.equal(app('lessonPlace')(l), 'Αίθ. 1 ή Αίθ. 2');
  assert.ok(!l.clash);
  use(also('Φυσική'));
  l = state.staff.get('ΜΑΡΙΑ ΜΑΘΗΜΑΤΙΚΟΥ').grid[0][0];
  assert.equal(l.clash.length, 1);
});

await test('outdoors empties the class\'s room; an unknown room is owned up to', () => {
  use(small((s) => {
    s.groups.Α1γαλ = { label: 'Α1γαλ', grade: 'Α', kind: 'extra', parallel: true, parent: 'Α1', name: 'Γαλλικά',
      lessons: [{ d: 1, p: 1, subject: 'Γαλλικά', teacher: 'ΦΡΑΝΣΟΥΑΖ ΓΑΛΛΙΚΟΥ' }] };
  }));
  assert.equal(state.rooms.get('Αίθ. 1')[0][1], null, 'the class is out for Γυμναστική');
  assert.deepEqual(plain(state.unplaced.map((l) => l.group)), ['Α1γαλ']);
  // Whoever looks the class up sees the half that leaves as well.
  assert.equal(app('classWeek')('Α1')[1][0].subject, 'Γαλλικά');
});

/* ------------------------------------------------------------ now and next */

await test('the card: before, during, between, after, weekend', () => {
  use(small(), 'ΜΑΡΙΑ ΜΑΘΗΜΑΤΙΚΟΥ');   // Monday 1st and 3rd; nothing on Tuesday
  assert.equal(card('2026-09-14T07:30')[0], 'Πριν την πρώτη σας ώρα');
  assert.deepEqual(card('2026-09-14T08:15').slice(0, 2), ['Α1 · Άλγεβρα', '1η ώρα · λήγει σε 30 λεπτά · Αίθ. 1']);
  assert.equal(card('2026-09-14T08:47')[0], 'Διάλειμμα');
  assert.equal(card('2026-09-14T09:00')[0], 'Κενό');
  assert.match(card('2026-09-14T09:00')[1], /^Α2 · Άλγεβρα σε 45 λεπτά/);
  assert.equal(card('2026-09-14T10:31')[0], 'Τελειώσατε για σήμερα');
  assert.equal(card('2026-09-15T09:00')[0], 'Δεν έχετε ώρες σήμερα');
  assert.equal(card('2026-09-19T11:00')[0], 'Δεν έχει μάθημα σήμερα');
});

await test('one\'s own entries: in a free hour, under a lesson, in a break, all day', () => {
  use(small(), 'ΜΑΡΙΑ ΜΑΘΗΜΑΤΙΚΟΥ', [
    { d: 0, at: ['p2'], title: 'Ενημέρωση γονέων', place: 'Γραφείο' },
    { d: 0, at: ['p1'], title: 'Διαγώνισμα', place: '' },
    { d: 0, at: ['b3'], title: 'Εφημερία', place: 'Αυλή' },
    { d: 1, at: ['day'], title: 'Εκδρομή', place: '' },
  ]);
  assert.equal(state.grid[0][0].subject, 'Άλγεβρα', 'an entry never hides a lesson');
  assert.deepEqual(card('2026-09-14T09:00').slice(0, 2), ['Ενημέρωση γονέων', '2η ώρα · λήγει σε 35 λεπτά · Γραφείο']);
  // Still on duty after the last lesson, so the day is not over yet.
  assert.equal(card('2026-09-14T10:35')[0], 'Εφημερία · Αυλή');
  assert.equal(card('2026-09-14T10:41')[0], 'Τελειώσατε για σήμερα');
  assert.equal(card('2026-09-15T09:00')[0], 'Δεν έχετε άλλες ώρες σήμερα');
  const list = element();
  app('renderMyDay')(list, 0, app('clockStatus')(state.schedule, new Date('2026-09-14T07:00')));
  const rows = list.children.map((li) => li.innerHTML + li.extra);
  assert.match(rows[0], /✎ Διαγώνισμα/);
  assert.match(rows.at(-1), /Διάλειμμα.*10:30–10:40.*Εφημερία · Αυλή/);
});

await test('saved entries are read back, and nonsense among them dropped', () => {
  storage.clear();
  storage.set(app('KEY_DUTIES'), JSON.stringify([
    { d: 0, at: ['b1', 'b1', 'x9', 4], title: ' Εφημερία ', place: 'Αυλή' },
    { d: 1, at: ['day', 'p1'], title: 'Εκδρομή' },
    { d: 9, at: ['p1'], title: 'x' }, { d: 1, at: [], title: 'x' }, { d: 1, at: ['p1'], title: '  ' }, null, 'x',
  ]));
  assert.deepEqual(plain(app('loadDuties')()), [
    { d: 0, at: ['b1'], title: 'Εφημερία', place: 'Αυλή' }, { d: 1, at: ['day'], title: 'Εκδρομή', place: '' }]);
  storage.set(app('KEY_DUTIES'), '{not json');
  assert.deepEqual(plain(app('loadDuties')()), []);
  storage.clear();
});

await test('an entry for an hour this timetable has not got breaks nothing', () => {
  use(small(), 'ΜΑΡΙΑ ΜΑΘΗΜΑΤΙΚΟΥ', [{ d: 0, at: ['p9', 'b8'], title: 'Εφημερία', place: '' },
    { d: 6, at: ['p1'], title: 'x', place: '' }]);
  assert.equal(card('2026-09-14T08:15')[0], 'Α1 · Άλγεβρα');
  app('render')();
});

await test('a teacher missing from a new timetable keeps their name', () => {
  use(small(), 'ΜΑΡΙΑ ΜΑΘΗΜΑΤΙΚΟΥ');
  const without = small((s) => {
    s.version = 't2'; s.generatedAt = '2026-09-08T00:00:00';
    for (const g of Object.values(s.groups)) g.lessons = g.lessons.filter((l) => !l.teacher.startsWith('ΜΑΡΙΑ'));
  });
  app('applySchedule')(without);
  assert.equal(state.teacher.key, 'ΜΑΡΙΑ ΜΑΘΗΜΑΤΙΚΟΥ');
  assert.equal(card('2026-09-14T08:15')[0], 'Δεν έχετε ώρες σε αυτό το πρόγραμμα');
  app('applySchedule')({ ...small(), version: 't3', generatedAt: '2026-09-15T00:00:00' });
  assert.equal(card('2026-09-14T08:15')[0], 'Α1 · Άλγεβρα', 'and is back with the next one');
});

await test('a name with markup in it is shown, not run', () => {
  use(small((s) => { s.groups.Α1.lessons[0].subject = '<img src=x>'; }), 'ΜΑΡΙΑ ΜΑΘΗΜΑΤΙΚΟΥ',
    [{ d: 0, at: ['p2', 'b1', 'p1'], title: '<b>x</b>', place: '<i>' }]);
  const list = element();
  app('renderMyDay')(list, 0, app('clockStatus')(state.schedule, new Date('2026-09-14T08:15')));
  const html = list.children.map((li) => li.innerHTML + li.extra).join('');
  card('2026-09-14T08:15');
  assert.ok(!/<(img|b|i)[ >]/.test(html + document.getElementById('statusCard').innerHTML));
});

/* ------------------------------------------------------- colleagues at an hour */

await test('a colleague with no lesson: how likely they are to be in', () => {
  use(small(), 'ΚΑΤΙΑ ΚΑΛΗ');
  const maria = state.staff.get('ΜΑΡΙΑ ΜΑΘΗΜΑΤΙΚΟΥ');
  const status = app('clockStatus')(state.schedule, new Date('2026-09-14T11:00'));
  const rank = (d, p) => app('colleagueAt')(maria, { d, p }, status);
  assert.equal(rank(0, 0).rank, 0);
  assert.equal(rank(0, 1).none, 'Κενό ως τις 09:45 (3η ώρα)');
  assert.equal(rank(0, 3).none, 'Τελείωσε στις 10:30');
  assert.equal(rank(1, 0).none, 'Δεν έχει ώρες αυτή τη μέρα');
});

await test('every list and every week draws, for every hour of the real school', () => {
  use(SCHEDULE, [...app('people')()][0].key);
  for (const tab of ['people', 'classes', 'rooms']) {
    for (const grade of app('grades')()) {
      for (let d = 0; d < SCHEDULE.days.length; d++) {
        for (let p = 0; p < SCHEDULE.periods.length; p++) {
          Object.assign(state.school, { tab, grade, at: { d, p }, open: null, query: '' });
          const list = document.getElementById('schoolList');
          list.children.length = 0;
          app('renderSchool')();
          assert.ok(list.children.length, `${tab} ${at(d, p + 1)}: empty`);
          for (const li of list.children) {
            const html = li.textContent + li.innerHTML + li.children.map((x) => x.innerHTML).join('');
            assert.ok(!/undefined|null|NaN|\[object/.test(html), `${tab} ${at(d, p + 1)}: ${html}`);
          }
        }
      }
    }
  }
  const weeks = [...[...state.staff.keys()].map((id) => ({ kind: 'person', id })),
    ...app('grades')().flatMap((g) => app('classList')(g)).map((g) => ({ kind: 'class', id: g.label }))];
  for (const open of weeks) {
    for (let day = 0; day < SCHEDULE.days.length; day++) {
      Object.assign(state.school, { open, day });
      const list = document.getElementById('schoolDay');
      list.children.length = 0;
      app('renderSchool')();
      const html = list.children.map((li) => li.innerHTML + li.textContent).join('');
      assert.ok(html && !/undefined|null|NaN|\[object/.test(html), `${open.id} ${SCHEDULE.days[day]}`);
    }
  }
  state.school.open = null;
});

/* ------------------------------------------------------------ the two apps */

/** Top-level functions of a file by name, comments and indentation aside. */
function functions(text) {
  const out = new Map();
  for (const m of text.matchAll(/^(?:async )?function (\w+)\([\s\S]*?^}$/gm)) {
    out.set(m[1], m[0].replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '')
      .split('\n').map((line) => line.trim()).filter(Boolean).join('\n'));
  }
  return out;
}

/* Named alike in both apps but each its own: they say or do something else. */
const OWN = new Set(['render', 'renderBar', 'renderStatusCard', 'renderStaleAlert', 'renderThemeSheet',
  'renderWeekGrid', 'openPicker', 'renderPicker', 'applySchedule', 'dayIsOver', 'showLoadError', 'start', 'wire']);

await test('functions the two apps share are the same in both', () => {
  const [theirs, ours] = [functions(read('app.js')), functions(source)];
  const shared = [...ours.keys()].filter((name) => theirs.has(name) && !OWN.has(name));
  assert.ok(shared.length > 50, `only ${shared.length} found: has the layout of app.js changed?`);
  const drifted = shared.filter((name) => ours.get(name) !== theirs.get(name));
  assert.deepEqual(drifted, [], 'changed in one app only — make the same change in the other');
});

await test('the two service workers are the same but for names', () => {
  const bare = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    .replace(/APP_VERSION = '[^']+'/, 'APP_VERSION').replace(/\s+/g, ' ');
  assert.equal(bare(read('teachers/sw.js')).replaceAll('gel7t-', 'gel7-').replace(" 'teachers.css',", ''), bare(read('sw.js')));
});

await test('APP_VERSION matches between teachers/app.js and teachers/sw.js', () => {
  const version = (file) => /APP_VERSION\s*=\s*'([^']+)'/.exec(read(file))[1];
  assert.equal(version('teachers/app.js'), version('teachers/sw.js'), 'bump it in BOTH');
});

await test('the stylesheet and the timetable are the student app\'s own', () => {
  assert.equal(readlinkSync(resolve(root, 'teachers/app.css')), '../app.css');
  assert.equal(readlinkSync(resolve(root, 'teachers/data')), '../data');
});

await test('nothing is stored under the student app\'s names', () => {
  const keys = [...source.matchAll(/'(gel7[^']*)'/g)].map((m) => m[1]);
  assert.equal(keys.length, 8, 'KEY_* constants');
  assert.deepEqual(keys.filter((k) => !k.startsWith('gel7t.')), []);
});

await test('every element app.js asks for is in the page', () => {
  const html = read('teachers/index.html');
  const ids = new Set([...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));
  const asked = [...source.matchAll(/\$\('([\w-]+)'\)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(asked)].filter((id) => !ids.has(id)), []);
});

await test('the security policy allows exactly the script the page runs inline', () => {
  const inline = [...read('teachers/index.html').matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(inline.length, 1);
  const hash = createHash('sha256').update(inline[0], 'utf8').digest('base64');
  assert.ok(read('docker/default.conf').includes(`'sha256-${hash}'`),
    `the <head> script changed: docker/default.conf needs 'sha256-${hash}' in script-src`);
});

await test('the default colours can be read, light and dark', () => {
  const contrast = app('contrast');
  const css = read('teachers/teachers.css'), base = read('app.css');
  const block = (text, start) => Object.fromEntries([...text.slice(text.indexOf(start)).split('}')[0]
    .matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6})/g)].map((m) => [m[1], m[2]]));
  const dark = (text) => text.slice(text.indexOf('prefers-color-scheme: dark'));
  for (const [name, v] of [
    ['light', { ...block(base, ':root, [data-theme="default"]'), ...block(css, ':root:not(') }],
    ['dark', { ...block(dark(base), ':root, [data-theme="default"]'), ...block(dark(css), ':root:not(') }],
  ]) {
    assert.ok(contrast(v['--accent-text'], v['--accent']) >= 4.5, `${name}: text on a button`);
    assert.ok(contrast(v['--accent'], v['--accent-soft']) >= 4.5, `${name}: «Επόμενο»`);
    assert.ok(contrast(v['--accent'], v['--bg']) >= 3 && contrast(v['--accent'], v['--surface']) >= 3, name);
    assert.ok(contrast('#ffffff', v['--status-strip'] || v['--accent']) >= 4.5, `${name}: the phone's clock`);
  }
  const chrome = plain(app('THEMES')[0].chrome);
  const html = read('teachers/index.html');
  for (const colour of chrome) assert.ok(html.includes(`name="theme-color" content="${colour}"`), colour);
  assert.equal(chrome[0], JSON.parse(read('teachers/manifest.webmanifest')).theme_color);
});

/* ------------------------------------------------------------------- report */

let failed = 0;
for (const [status, name] of results) {
  if (status === 'FAIL') failed++;
  console.log(`  ${status === 'PASS' ? '✓' : '✗'} ${name}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
