# Ωρολόγιο Πρόγραμμα — 7ο ΓΕΛ Ηρακλείου Κρήτης

A mobile-first PWA that merges a student's **general section**, **orientation track**
and **elective groups** into one timetable, and highlights the period that is
running right now. Works offline once loaded, installs to the home screen on both
iOS and Android, and picks up new schedule revisions without an app rewrite.

The school publishes its timetable as an aSc Timetables PDF — 50 pages this
revision — where a single student's week is spread across three separate pages. This app does that merge for
them.

A second app in `teachers/` reads the same file the other way round, for the
teachers: see *The teachers' app*.

---

## Running it

There is no build step. Any static file server works:

```bash
python3 -m http.server 8080
```

Then open <http://localhost:8080>, or <http://localhost:8080/teachers/> for the
teachers' app. For a real install prompt and offline support
the page must be served over `https://` or from `localhost` — service workers are
disabled on plain `http://` to any other host.

### Docker

```bash
docker run -d -p 127.0.0.1:8080:80 --name programma giorgospap777/school-program
```

Or `docker compose up -d` with the bundled `docker-compose.yml`. The image is
nginx plus the static app, and already sends the cache headers described below —
your outer proxy only has to avoid overriding them.

It also sends a Content-Security-Policy that allows nothing but this site, plus
the one inline script in each app's `<head>` by its hash. Change that
script and the hash in `docker/default.conf` has to change with it;
`app.test.mjs` or `teachers.test.mjs` fails and prints the new one until it does. A path that is not a
file is a 404 rather than `index.html`, so a misnamed `schedule.json` fails as
missing instead of as «not valid JSON».

The image carries the schedule it was built with. To publish new ones without
rebuilding, mount a folder over `data/` — the folder, not the file:

```bash
docker run -d -p 127.0.0.1:8080:80 \
  -v "$PWD/data:/usr/share/nginx/html/data:ro" \
  giorgospap777/school-program
```

A new timetable is then a file copy: put it next to the old one and rename it
over it (`scp schedule.json host:…/data/schedule.json.tmp && ssh host mv …tmp
…/data/schedule.json`), so a phone asking mid-copy never gets half a file.
nginx reads it from disk on every request, so there is nothing to restart. A
single-file mount would pin the old file, and the rename would never show up.

The published image is multi-arch (`linux/amd64` + `linux/arm64`), so it runs on
a normal server or on a Raspberry Pi / ARM VPS without changes. The repository is
private, so the host needs `docker login` before it can pull.

Rebuild after a change to the app itself with:

```bash
docker build -t giorgospap777/school-program .
```

To publish both architectures (the Dockerfile has no `RUN` steps, so this
cross-builds with no emulation):

```bash
docker buildx create --name multiarch --driver docker-container --use
docker buildx build --platform linux/amd64,linux/arm64 -t giorgospap777/school-program:latest --push .
```

### Deploying behind a reverse proxy

Copy the whole folder to the host and point the proxy at it as static files.
Every path in the app is relative, so it works at the domain root **or** under a
subpath (`https://school.gr/programma/`) with no changes.

Four things the proxy has to get right:

1. **HTTPS.** Service workers only register on `https://` or `localhost`. Without
   it there is no offline mode and no install prompt — the rest still works.
2. **Don't let `sw.js` or `index.html` be cached for long.** A stale service
   worker means students never receive updates. Send `Cache-Control: no-cache`
   for both; the fingerprinted-by-version shell cache handles the rest.
3. **Don't proxy-cache `data/schedule.json`,** or schedule updates will stall
   behind the proxy's TTL rather than reaching students.
4. **Redirect a subpath without its trailing slash.** `/programma` must redirect
   to `/programma/`, otherwise relative paths resolve one level too high.

nginx:

```nginx
location = /programma { return 301 /programma/; }

location /programma/ {
    alias /srv/programma/;
    try_files $uri $uri/ =404;

    location ~ ^/programma/(sw\.js|index\.html)$ {
        add_header Cache-Control "no-cache";
    }
    location = /programma/data/schedule.json {
        add_header Cache-Control "no-cache";
    }
}
```

Caddy:

```caddyfile
school.gr {
    redir /programma /programma/ 301
    handle_path /programma/* {
        root * /srv/programma
        header /sw.js Cache-Control "no-cache"
        header /index.html Cache-Control "no-cache"
        header /data/schedule.json Cache-Control "no-cache"
        file_server
    }
}
```

**When you change `index.html`, `app.css`, `app.js` or `sw.js`, bump
`APP_VERSION` in _both_ `app.js` and `sw.js`.** The shell cache is keyed on it,
so without a bump the old files stay cached on every installed phone.
`node tools/test/sw.test.mjs` fails if the two drift apart. A new timetable on
its own needs no bump: `data/schedule.json` is fetched network-first.

The teachers' app has a version of its own, in `teachers/app.js` and
`teachers/sw.js`. It uses the student app's `app.css`, so **a change to `app.css`
bumps both apps.**

---

## Updating the schedule (most weeks)

1. Drop the new PDF into the project folder.
2. Regenerate the data:

   ```bash
   python3 tools/pdf2schedule.py "NewProgramme.pdf" -o data/schedule.json
   ```

3. **Read `data/report.txt`.** It lists unknown subjects, unclassified groups,
   merged double periods, teacher initials it resolved, hours it corrected
   against the school's ωράριο, groups that replace their class's hour, τμήματα
   ένταξης and whose lesson each one joins, orientations with no «κόντρα» pinned
   to them, subjects held outside any classroom, groups with no classroom, the
   validity banner it read, and any timetable collisions.
   A clean report means the import is trustworthy; if something is listed, add
   it to `tools/aliases.json` and re-run.
4. Check the invariants still hold, in the data and in what the app makes of it:

   ```bash
   python3 tools/test/schedule.test.py
   node tools/test/app.test.mjs
   node tools/test/teachers.test.mjs
   ```

5. Publish: copy `data/schedule.json` into the folder mounted over `data/` on
   the server (see *Docker*). No new image and no `APP_VERSION` bump, and the
   one file covers both apps. Every
   installed app takes it on its next open, or within half an hour of being
   brought back to the screen.

No flags are normally needed: `--version` defaults to the creation date in the
PDF footer, and `--valid-from` / `--valid-to` to the «ΩΡΟΛΟΓΙΟ ΠΡΟΓΡΑΜΜΑ ΑΠΟ
14-12-26» banner aSc prints under every grid. Pass them only to override what the
PDF says. A revision with no end date in the banner simply has no `validTo`, and
the app's footer reads «ισχύει από …» instead of a range.

Once a revision's `validTo` has gone by, the app keeps showing it, because there
is nothing else to show. A one-week timetable is the one most likely to be wrong
the week after, so the app says so in a red popup: «Το πρόγραμμα έχει λήξει».
The popup has no ✕ and a tap beside it does nothing. Only «Κατάλαβα» counts, and
it takes a tap only after two seconds, so it is read rather than tapped away.
The button counts the wait down in its label («Κατάλαβα σε 2…») while a line
fills along its bottom edge, so the pause looks deliberate, not broken.
Esc or the back gesture close it without counting as read, and it comes back.
Once acknowledged, it stays away for that timetable; the footer still says
«ίσχυε». The next timetable that runs out pops it up again.

### Publishing updates without redeploying

Set one constant at the top of `app.js`:

```js
const REMOTE_SCHEDULE_URL = 'https://raw.githubusercontent.com/<user>/<repo>/main/data/schedule.json';
```

(It is `data/schedule.json` on the app's own server by default, which is what
the mounted folder above serves.) The app compares that file's `version` /
`generatedAt` against what it has cached, and when something newer appears it
takes it on its own, with one line saying so: «Ήρθε νέο πρόγραμμα — ισχύει από
16 Νοε.», or «Το πρόγραμμα διορθώθηκε.» for a corrected import of the same
version. It used to wait behind an «Ενημέρωση» tap, and a timetable that waits
on a tap is one a student walks to the wrong room by. It never lands under a
sheet the student has open or while they are editing their week: it waits for
the next minute's tick, a return to the app, or the next open. The red
«ίσχυε έως» popup does not hold it back, since a new timetable is what clears
it, and at startup that popup waits up to 4 s for the check to come back, so it
does not flash up a second before the timetable that answers it.
A payload that fails validation is refused and the last good schedule is kept;
one without a `version` or a `generatedAt` counts as failing, since those two
are how the next one is recognised as newer. Another host also has to be
added to the Content-Security-Policy as `connect-src` (see *Docker*).

An update check is marked `?check=1`. The service worker gives it 10 s on the
network before answering from its cache, where a first load gets 3 s: the
student asked for a real answer. A copy that arrives after either timeout
still goes into the cache for the next open.

If the very first load fails (a first visit with no signal), the app says so
in Greek with a «Δοκίμασε ξανά» button, and tries again by itself when the phone
comes back online or the app is reopened.

A «Έλεγχος» tapped with no signal is answered the same way: the next check
that gets through — the phone coming back online, or the app being reopened —
gives the answer, throttle or not. Each answer replaces the one before, so
«Δεν έγινε έλεγχος — δεν υπάρχει σύνδεση» never stays up beside the «Νέο
πρόγραμμα» or «ενημερωμένο» that came after it.

A schedule found while the student was busy is kept aside (`gel7.pending.v1`),
so it goes in at the next chance, offline too, rather than only when the next
half-hourly check comes round.

A new version of the app updates itself too, with no banner. The browser
downloads it in the background; it takes over when the student switches away
from the app, the one moment a reload cannot cost them anything, or at the next
open if it is still waiting then (`reg.waiting`, since the browser never fires
`updatefound` for it a second time). Not with a sheet left open or in edit
mode, which a reload would throw away. Not from a page that is unloading
either: leaving fires the same «hidden», and a hand-over then lands while the
next page loads, which starts on the old version and never reloads. The same
half-hourly check also asks the browser to look for a new `sw.js`, since an
installed app brought back from the background loads no page of its own.

Banners sit in the sticky top bar, above the app bar. They push it down rather
than cover it, and take over the safe-area padding at the top of the screen.

---

## Layout

```
index.html                app shell (Greek UI)
app.css                   mobile-first styles, light + dark, safe-area aware
app.js                    picker, merge, own changes, friends, live highlighting, update checks, themes
sw.js                     service worker — cache-first shell, network-first data
manifest.webmanifest
data/schedule.json        the only file that changes per revision (mounted on the server)
data/report.txt           import report, regenerated with the data
icons/                    generated PNG icon set
teachers/                 the teachers' app: own page, script, worker, icons and
                          teachers.css; app.css and data are links to the above
tools/pdf2schedule.py     PDF → schedule.json
tools/aliases.json        subject / room / group normalisation tables
tools/make_icons.py       regenerates both apps' icons/
tools/test/               tests and fixtures
```

Everything is standard library / plain browser APIs. No npm, no pip, no bundler.

---

## Data model

`data/schedule.json` is the contract between the converter and the app:

```jsonc
{
  "schemaVersion": 1,
  "version": "2026-12-04",               // compared for update detection
  "generatedAt": "2026-12-12T19:01:35+00:00",
  "sourceDate": "2026-12-04",            // the date printed in the PDF footer
  "validFrom": "2026-12-14",             // from the school's post title (the PDF's banner still says 7-12-26); no end date, so no validTo
  "days": ["Δευτέρα", "…"],
  "periods": [{ "n": 1, "start": "08:10", "end": "08:55" }],
  "rooms": { "ΕΠ": "Εργαστήριο Πληροφορικής" },
  "subjectShort": { "Μαθηματικά Προσανατολισμού": "Μαθ. Προσ." },
  "groups": {
    "Βθ1": {
      "label": "Βθ1", "grade": "Β", "kind": "track",
      "track": "Θετικών Σπουδών", "hidden": false,
      "room": "Αίθ. 8",                    // home classroom for this group
      "lessons": [
        { "d": 0, "p": 3, "subject": "Φυσική Προσανατολισμού",
          "teacher": "ΓΙΑΝΝΟΥΛΑ ΒΑΛΕΡΓΑΚΗ" }
      ]
    }
  }
}
```

`kind` is one of `section` (Α1, Β3, Γ2 …), `track` (Βθ1, Γοικ2, Γθετικό …),
`kontra` (Γ' κόντρα groups) or `extra` (τμήμα ένταξης, second foreign language and
similar). An `extra` may also carry `"parent": "Α2"` — the group it belongs to,
a class or an orientation (Γοικ2εν sits in on Γοικ2's Οικονομία) — and then one
of two flags: `"parallel": true` says it splits that class for one
subject, `"coteach": true` says it does not split anything and a second teacher
joins that class for the hour — and `name` is what the app calls that teacher
beside the class's own («Ενισχυτική Διδ.»).
`d` is a 0-based day index; `p` is a 1-based period number. `teacher` and `room`
are omitted rather than written as `null` when there is nothing to say. A lesson's
own `room` means it happens somewhere other than usual; otherwise the student is
in the `room` of the group the lesson came from — and a τμήμα ένταξης has none of
its own, so the app falls through to its `parent`'s: nobody moves, the second
teacher walks into the class's room. A split group is the other way round. The
French half of Α2 walks out, and Α2's room is where the half doing German stayed,
so nothing is shown until `groupRooms` says where the French group goes.
`roomlessSubjects` overrides all of that: a subject on that list is held nowhere
the timetable can name, so no room is shown for it at all. `hidden` groups are kept in the
file but never offered in the picker — that flag is the converter's decision and
the app does not second-guess it, which is what keeps an empty-but-real κόντρα
group on offer while an empty section stays hidden.

The picker is built entirely by grouping over `groups` — no class list is
hardcoded anywhere — so a new section or orientation next term appears on its own.
`kontraByTrack` pairs each Γ' orientation with the «κόντρα» subject it sits, so
the picker offers a θετική student the Ιστορία groups and nothing else. Leave an
orientation out of that table and it is offered all of them.

Once a class is saved, ⚙ («Ρυθμίσεις») opens on a summary instead: the class in
a few lines (τμήμα, τάξη, orientation, κόντρα, groups) with an «Αλλαγή τμήματος»
button that brings up the full picker, followed by «Δικές σου αλλαγές». That
keeps the changes in view without scrolling past every chip, and leaves room for
more settings later. With nothing saved yet (first run, or a class that a new
timetable dropped) ⚙ goes straight to the picker.

Every sheet (⚙, the colours, «Φίλοι», an hour being changed, the iPhone install
steps) also closes when the dimmed screen around it is tapped, the same as ✕,
so a sheet left open does not look like the app has frozen. Only a tap that
starts as well as ends out there counts. A finger that scrolled the sheet, or a
text selection dragged past its edge, also ends with a click on the dialog, and
that must not close it. The one exception is the picker before any class is
saved: there is nothing behind it yet, and closing it would only open it again,
empty.

### How the merge works

A Β' or Γ' section's page deliberately leaves periods free for the orientation
track to fill (Β' leaves period 3; Γ' leaves 2–5). Merging is therefore a union of
the selected groups' lessons. Where two selected groups do claim the same slot, the
app keeps **both** and marks the slot «Σύγκρουση» rather than silently dropping one.

The κόντρα is compulsory, not an elective, so the picker calls it «Ομάδα
κόντρα» and asks for it the way it asks for the orientation group, not as
«Προαιρετικό». Saving without an orientation group, or without a κόντρα, is
still allowed. Those hours are not shown as «Κενό», though: every group of that
kind in a grade meets at the same hours, so the app fills them with «Ώρα
κατεύθυνσης» or «Ώρα κόντρα» (or the κόντρα subject, «Ιστορία (Κόντρα)», when
the orientation says which) and «δεν έχεις διαλέξει ομάδα». «Κενό · Τώρα» through an orientation hour could send a student
home.

Two kinds of group are exceptions, and both hang off `parent`.

A **split group** (`"parallel": true`) really does take students out of the room:
Α2 is taught German while Α2γαλ, the other half of the same class, is taught
French in the same hour. A student is in one room, not both, so the split group's
lesson replaces the class's — and the app says «αντί για Γερμανικά (Α2)» when the
subject differs. That only happens when the class it splits is *also* selected:
tick Α2γαλ without Α2 and the overlap is treated as an ordinary collision, because
it is one. Every replacement is listed in `data/report.txt`, since a careless rule
here would delete real lessons in silence.

A **τμήμα ένταξης** (`"coteach": true`) is the opposite: nobody leaves, a second
teacher simply walks into the same room for that hour. So Γ1εν is never offered in
the picker at all — it rides along with Γ1 — and all it does is add a name beside
the class's own teacher, set smaller and labelled so it is clear what the second
name is: «ΣΠΥΡΟΣ ΚΑΤΣΑΡΑΠΙΔΗΣ + ΓΙΩΡΓΟΣ ΠΑΠΑΡΓΥΡΙΟΥ (Ενισχυτική Διδ.)». The label
is the group's `name` in `aliases.json` (and `shortName` in the week grid, where
a cell has no room for the long one), not a string in the app.

Where the class has **no** lesson that hour, the hour still runs — with the
ενισχυτική teacher on their own. (The 21-9-26 revision had four of those for Α2;
the current one has none.) They appear as ordinary
lessons in the class's own room, under a line saying why they are there, because
a lesson the student is expected to turn up to is not something to drop for
tidiness. The report lists every one.

An `extra` tied to a `parent` is only offered while that parent is selected —
the French half of Α2 is not a choice anyone outside Α2 has to make — and it is
dropped from a saved selection the moment the student moves to another class. The
κόντρα behaves the same way against the orientation.

---

## Colour themes

The palette button beside ⚙ opens «Εμφάνιση», and a tap repaints the whole app
at once: bar, background, cards, borders, buttons, the «Επόμενο» tag, and the
phone's status bar. There is no Save. The choice is kept per phone in
`gel7.theme.v1`.

| Theme | What it is |
|---|---|
| Προεπιλογή | The original blue. Follows the phone's light/dark mode. |
| AMOLED | True black. The bar goes black too and the blue stays as the main colour. Always dark. |
| Ροζ | Pink, with a light and a dark version. Follows the phone. |
| Δικά σου | The student picks a **main colour** and a **background**, exactly: with the phone's colour picker, or by typing the hex. |

Everything else in «Δικά σου» is worked out from those two in `customPalette()`.
Text goes black or white, whichever reads, and every colour that carries text
is pushed only as far as it needs to reach 4.5:1 against what it sits on.
Selected chips, the day being shown and the «Επόμενο» border are drawn in the
main colour alone, so where it sits too close to the background they get it
moved toward the text colour until it stands out at 3:1; the bar keeps the
colour exactly as picked. `app.test.mjs` checks all of that across 324
pairings, including the awkward ones (mid grey, a pink right on the
black/white boundary, white on white). The amber of the running lesson and the
red of a clash are signals, not decoration, so they stay amber and red in
every theme.

An installed iPhone app draws its clock and battery in white over the top of
the bar. Where the bar is too pale for that (the default and pink dark modes,
and any pale «Δικά σου»), the strip under them is the bar's colour darkened
until white reads on it, `--status-strip`. Elsewhere that strip has no height.

The presets are `[data-theme]` blocks in `app.css`. «Δικά σου» has no block:
app.js writes its colours onto `<html>` directly. A small script in
`index.html`'s `<head>` puts the saved theme back before the first paint;
app.js only runs once the page has been parsed, which is late enough to flash
the default blue on every launch. The phone's status bar is a `<meta>`, which
CSS cannot reach, so each preset's `chrome` colours in `THEMES` (app.js) are
kept in step with app.css by hand. The test fails if they drift.

Adding a preset means: a `[data-theme="…"]` block in app.css (with a dark-mode
one if it should follow the phone), an entry in `THEMES`, and its id in the
`<head>` script's list. The tests catch a missing piece.

The splash screen and Android's task-switcher colour come from
`manifest.webmanifest`, which is static, so those stay blue whatever the theme.

---

## The student's own changes

The PDF gives «Γλώσσα / Λογοτεχνία» as one lesson, and which of those hours
are Γλώσσα and which Λογοτεχνία is up to the teacher; only the student knows.
Other hours can differ from the timetable too. So a student can change any hour
of their own week: the subject, or make it «Κενό», or put a lesson in a free
hour.

**Ordinary students see nothing new.** A tap on a lesson does nothing, as it
always has. The way in is one button in the ⚙ sheet's summary, «✎ Αλλαγές
στο πρόγραμμα», which puts the timetable into an edit mode. In edit mode a bar under the tabs reads «Πάτα ένα
μάθημα για να το αλλάξεις», every hour carries a ✎, and the day lists every
period of the school day, so a lesson can be added after the last. «Τέλος»
leaves it, and so does closing the app (it is never saved). A switch in
settings would have been simpler, but one left on turns every tap into an edit
weeks later.

Tapping an hour opens a sheet with:

- the hour's own names first: what the timetable says, both halves of a
  «Γλώσσα / Λογοτεχνία», «Κενό», and «Άλλο…» for typing a name;
- then every other subject in the student's week.

A half keeps the hour's teacher and room, since it is the same lesson. A
subject from the week brings the teacher and room it usually has there. A typed
name brings nothing, because there is nothing to go on. Teacher and room can be
edited under «Προχωρημένα: καθηγητής και αίθουσα», which stays closed unless
opened. Choosing what the timetable already says removes the change rather than
saving a copy of it.

When the lesson has other hours in the week, the sheet ends with a box: «Και
στις άλλες 3 ώρες «Φυσική»», with those hours listed under it. Ticked, the save
(or «Επαναφορά») goes to every hour of that lesson. Only what the student
actually changed travels: a new teacher for every Φυσική leaves each hour's own
room alone, so the lab hour stays in the lab. Stored, these are still one change
per hour. But when every hour of a lesson carries the same change, however it
got there, it is listed as one («Όλες οι ώρες «Φυσική» (3)», one ✕), and
opening any of those hours starts with the box ticked. Changing one hour on its
own afterwards splits it back into hours. A whole lesson made «Κενό» (an
exemption, say) is the same thing.

A changed hour always says so: a bar down the side, a line under it, and a ✎ in
the week grid. That way it is never taken for the school's timetable, by the
student months later or by whoever they show it to. The line says what the
timetable has instead, and only the part that differs: «✎ στο πρόγραμμα:
Γλώσσα / Λογοτεχνία» for another lesson, but «✎ στο πρόγραμμα: αίθουσα 12» when
only the room was changed. «στο πρόγραμμα: Φυσική» under a Φυσική would read as
if the lesson had changed. A second teacher (ένταξη) stays when the first one
does. An hour made «Κενό» keeps its row for the same reason. The ⚙ sheet lists
every change for the class in the same terms («Τρίτη 4η · Φυσική — αίθουσα 14
αντί για 12»), each with a ✕, plus «Σβήσε όλες».

Changes live on the phone only, in `gel7.changes.v1`, per class (`section` →
`"d-p"` → change), together with the stamp of the timetable they were made on.
Each one also records what the hour held (`was`). It is only drawn over that
lesson, so after picking a different orientation, a change to one of its hours
just stops applying rather than landing on another subject.

**A new timetable keeps a change only if its hour is unchanged.** A change was
made against what the school had in that hour. If the new timetable (or a
correction) has exactly the same thing there (lesson, teachers, room, group),
the change still means what it meant, so it stays and is stored again under the
new timetable's stamp. If anything about that hour is different, the change is
dropped. Carrying it over would put a «Λογοτεχνία» on whatever lands in that
hour now. This is checked only for the class that is picked; other classes'
changes are dropped, because there is no saved choice of groups to check them
against. A change saved against a different timetable stamp is still ignored on
load, so nothing bypasses this check.

The student is told what happened to them, so that ✎ marks surviving an
update, or vanishing from some hours only, don't look like a bug. «Ήρθε νέο
πρόγραμμα» (or «Το πρόγραμμα διορθώθηκε») says that the changes stayed, that
one went because its hour is different now, or that all of them went. When
something was dropped, the banner offers «Δες τες», which opens edit mode with
the dropped changes listed, each with what its hour holds now («στο νέο
πρόγραμμα: Μαθηματικά», «…: αίθουσα 12»), and «Οι υπόλοιπες κρατήθηκαν» when
some stayed. This line takes the place of the plain «Ήρθε νέο πρόγραμμα».

The list is saved (`gel7.recall.v1`), so it survives the app being closed
before it was looked at. It goes when edit mode is left with «Τέλος», or when
its banner is dismissed with ✕.

In the week grid an unchanged combined hour reads «Γλ./Λογ.» (`subjectShort`
in `tools/aliases.json`), not plain «Γλώσσα», so it is not mistaken for an hour
the student has set.

## Friends

A student can see what lesson their friends have, and where.

The way in is a people icon in the top bar, beside the colours button. It opens
a «Φίλοι» sheet, so the tabs stay at two and nothing on the timetable changes.
A third tab was tried first. With «Αύριο · Παρασκευή» beside «Εβδομάδα» and
«Φίλοι» it ran off a 375px screen, and it crowded the bar for every student.
With no friends yet, the sheet says what it is for and offers «+ Πρόσθεσε
φίλο/η».

A friend is added the same way as one's own class: the same picker, with a
name field at the top, starting at the student's own year. Enter in the name
field saves, instead of closing the `method="dialog"` form with nothing kept.
Orientation, κόντρα and groups are optional. An orientation hour that is left
unset reads «Ώρα κατεύθυνσης», with «δεν έχει οριστεί ομάδα» under it. Nothing
is sent anywhere, and nothing needs a connection. Friends live on the phone
only, in `gel7.friends.v1`, as `{ name, selection }`. A link to share one's own
class was left out on purpose. On an iPhone, a link opens in Safari, and Safari
does not share storage with the app installed to the home screen, so the friend
would land in the wrong place.

The sheet shows one hour at a time: the one running now, otherwise the next one
today, otherwise the first hour of the next school day. ‹ › step through the
week, and «Πίσω στην τωρινή ώρα» returns to the clock. Each friend gets a row
with their lesson, room and teacher's surname. When they have no lesson, the
row says why: «Κενό», «Ξεκινά στις 09:00 (2η ώρα)», or «Σχόλασε στις 12:30».
«Μαζί σου» marks a friend in the same lesson with the same teacher in the same
room. Γυμναστική has no room to go by, so there it takes the same group.
Tapping a friend shows their week in the same sheet, a day at a time, with the
same rows as one's own. From there, ‹ goes back, and «Αλλαγή τμήματος» and
«Αφαίρεση» edit or remove them.

What is shown is the school's timetable for their groups. Their own changes
stay on their phone. The saved selection is checked against the timetable each
time it is drawn, so a new PDF that drops a friend's class leaves them on the
list with «Το τμήμα δεν υπάρχει στο νέο πρόγραμμα — πάτα για να το διαλέξεις
ξανά» rather than deleting them.

---

## The teachers' app

`teachers/` is an app of its own, with its own address, icon, colour and
version. A teacher picks their name and gets their week: class, subject, room,
gaps, and what is on now. Nothing in it changes what a student sees, and the two
share no storage.

**One container serves both.** It is live at <https://kathigites.gpap.cloud>.
`docker/default.conf` picks the folder by host
name: anything starting `kathigites.` gets `teachers/`, every other name gets the
student app, where `/teachers/` is a 404. `teachers/app.css` and `teachers/data`
are symlinks to the student app's, so one published `schedule.json` updates both.

**Everything comes from the students' PDF.** `buildStaff()` turns the classes'
lessons round into one week per teacher, and `buildRooms()` into one per room:

- A name loses any post the school appends («Δ/ ΝΤΡΙΑ», «(ΥΠ/ΝΤΗΣ)»), which the
  PDF breaks up differently from week to week. The saved name has to survive that.
- A τμήμα ένταξης teacher is shown the class's lesson, its room and «μαζί με …»
  the class's teacher, who is told of them in turn. If their own page names
  another subject that hour, the row says so. If the class has nothing that
  hour, the hour is theirs alone.
- The same subject in two classes at one hour is one lesson taught to both.
  Different subjects are a «Ταυτόχρονα» warning.
- A teacher with no lesson in a new timetable keeps their name, and is told. A
  one-week timetable with someone away must not log them out.

**🔍 «Σχολείο»** answers three questions about any hour, starting from the one
running now: where a colleague is, or who is free (those in a gap between two
lessons first, as the likeliest to be in the building); what each class has; and
which rooms are free, and until when. The arrows move an hour at a time and a tap
on the hour itself opens the week as a grid, to jump straight to one. A tap on a
teacher or a class opens their whole week. A room is only as free as the
timetable knows, and the list says so. It also names any lesson whose room the
PDF does not give (Α2γαλ).

**📅 «Εφημερίες και σημειώσεις»** holds what the students' PDF has not got: an
entry for any hour, break or whole day, repeated every week until it is deleted,
on that phone only (`gel7t.duties.v1`). In a free hour it takes the place of
«Κενό»; under a lesson it is a note; in a break it gets a row between the hours.
The form shows, under each hour, the class the teacher already has then.
The day is not over while one is still to come. Entries go by day and hour, not
by lesson, so a new timetable leaves them alone.

**The first time**, a card under the status says what those two icons are for, and
opens them. It stays until «Εντάξει», then never returns (`gel7t.welcomed.v1`).

**Sheets that hold a search box keep their height** (`sheet--tall`). Sized to
their contents, one result shrank the sheet to the bottom of the screen and put
the search box behind the keyboard. Android's back button, and Esc, go from a
person's week or an open form back to the list, and only then close the sheet.

**Shared functions are copied, not imported.** There is no build step, and a
module both apps load would be a student-app change every time. So
`teachers/app.js` carries its own copy of the clock, loading, updating and theme
code, and `teachers.test.mjs` compares every function of the same name in the two
files. Fix a bug in one and the test fails until the other has it too. The few
that differ on purpose are listed in `OWN` there. `sw.js` is held to the same.

---

## Bandwidth

Sized for a slow home uplink, because that is what this usually ships from.
Measured against the container with gzip on:

| What | Bytes on the wire |
|---|---|
| First install (whole app + schedule) | **45 KB** |
| Returning student, app already installed | **~900 B** (three 304s) |
| Background update check, nothing new | **~300 B** |
| The day a new schedule is published | **~6 KB** |

At 5 Mbit/s up (~537 KB/s usable), 600 students all opening the app on the same
morning costs about **one second** of uplink. A whole school installing it for the
first time simultaneously is ~50 s — and that never happens at once in practice.

Four things keep it there, all of which are easy to undo by accident:

- **`fetch(..., { cache: 'no-cache' })`, never `'no-store'`.** `no-store` skips the
  validator and re-downloads the full schedule on every check; `no-cache` still
  revalidates every time but lets an unchanged file answer `304` with no body.
  That one word is a 20× difference on the hot path.
- **One schedule request per load.** A stored schedule renders straight from
  `localStorage` with no network at all; the background check is what goes out.
- **Background checks are throttled** to once per `CHECK_INTERVAL_MS` (30 min)
  when the app comes back from the background, which it does dozens of times a
  day. A cold start and the «Έλεγχος για νέο πρόγραμμα» button always check.
- **The service worker precaches with `cache: 'no-cache'`, not `'reload'`.** On a
  first visit the page has just downloaded the same files, and on an app update
  most of them (the icons, usually the schedule) have not changed; `no-cache`
  gets those back as 304s. `reload` fetched everything again — 76 KB for a first
  install instead of 45 KB, and every icon re-sent on every update.

Keep `gzip on` in whatever proxy sits in front — `schedule.json` is 90 KB raw and
5.6 KB gzipped, so serving it uncompressed costs 16× more. nginx's default
`gzip_comp_level` of 1 only gets it to 7.8 KB; the bundled config sets 6.

## Testing

```bash
node tools/test/sw.test.mjs           # service worker caching strategies
node tools/test/app.test.mjs          # merge + clock logic, every pickable selection
node tools/test/teachers.test.mjs     # the teachers' app, and that the two have not drifted apart
python3 tools/test/schedule.test.py   # data invariants
```

`app.test.mjs` loads `app.js` into a sandbox and runs the merge against every
selection the picker can offer (196 today): no «Σύγκρουση», no lesson silently
lost, split groups and τμήματα ένταξης behaving, Γυμναστική never given a room.
Those are written as invariants over whatever `schedule.json` holds, so a new
import does not need the test edited; that includes «no orientation or κόντρα
hour reads as free before its group is picked». The status-card, today-tab,
first-load and update-check cases run against a small hand-made timetable
instead. The theme cases check that custom colours and every preset stay
readable, and that app.js, app.css and index.html agree on which themes exist.
One more checks the `<head>` script's hash against the one `docker/default.conf` allows.
The own-changes cases check that a change only goes over the lesson it was made
against, is dropped with the timetable it was made on, keeps a half's teacher
and room, and is undone by choosing the timetable's own lesson. They also check
that a tap does nothing outside edit mode, and that a new timetable says what it
did to the changes and then asks for them back. The update cases check that a
new timetable comes in on its own with one line, waits out edit mode, and that
the «ίσχυε έως» popup waits on the startup check; and that a new app version is
not handed over in edit mode, from an unloading page, or on a first install.

`teachers.test.mjs` does the same for `teachers/app.js`: every lesson is in its
teacher's week, nobody is in two places, a room is free exactly when no lesson is
in it, and every list and week draws for every hour. It also holds the two apps
to the same copy of what they share.

`tools/test/make_fixtures.py` builds the schedule variants used to exercise the
update path by hand (a newer revision, one that drops a track, one that introduces
a collision, and two malformed payloads). Point `REMOTE_SCHEDULE_URL` at
`tools/test/fixtures/<name>.json` and reload.

For live-highlighting, `?now=` pins the clock:

```
http://localhost:8080/?now=2026-09-16T10:20    # Wednesday, mid 3rd period
http://localhost:8080/?now=2026-09-19T12:00    # Saturday
```

---

## Notes and known limits

- **The PDF says when it starts.** Every page carries a banner —
  «ΩΡΟΛΟΓΙΟ ΠΡΟΓΡΑΜΜΑ ΑΠΟ 14-12-26», sometimes with an «εως …» end — and the
  converter reads `validFrom`/`validTo` from it instead of from a flag that is
  easy to forget or mistype. The report prints the banner it found.
- **…but the banner can be stale.** aSc keeps the banner text from the file it
  was saved from. One upload created on 23-10-26 still read «ΑΠΟ 19-10-26». So
  the converter adds a warning if the start date is earlier than the PDF's own
  creation date, or earlier than the `validFrom` of the timetable it replaces.
  That is the output file if it exists, otherwise `data/schedule.json`;
  `--previous <file>` picks another, and `--previous none` skips the check for
  a deliberate rollback. For a stale banner, find the real start date and pass
  it with `--valid-from`.
- **Class labels are folded to one spelling.** Whoever types the timetable into
  aSc is not consistent about spaces and it changes between exports: the same
  κόντρα group was «Γιστορια 3» in one revision and «Γ ιστορια 3» in the next,
  which read as two different half-empty groups. Spaces never mean anything in a
  label here, so they are all dropped (as are Latin lookalike letters — `B5` and
  `Β5`).
- **Which «κόντρα» a Γ' student sits is not their choice.** Ανθρωπιστικών sit
  Μαθηματικά; Θετικών, Οικονομίας and Υγείας sit Ιστορία. The pairing is
  `kontraByTrack` in `tools/aliases.json`, and the import fails if it points an
  orientation at a subject with no groups, or leaves a group no orientation can
  reach.
- **After the last lesson, «Σήμερα» shows the next school day, and says so.**
  The first tab reads «Αύριο · Πέμπτη» once today's lessons are over. If that
  day is not tomorrow (Friday afternoon, the weekend), it reads just «Δευτέρα».
  It goes back to «Σήμερα» at midnight. A tab that still said «Σήμερα» over
  tomorrow's lessons made them look like today's.
- **The week grid shows family names only.** A full «ΙΩΑΝΝΑ ΧΡΙΣΤΙΝΑΚΗ
  (ΥΠ/ΝΤΡΙΑ)» wraps a grid cell to four lines and pushes half the week off a
  phone screen. Greek names run given-name first, so the last word left after
  dropping a parenthesised title is the name students use anyway. The day list
  keeps the full name.
- **A split group replaces its class's hour instead of colliding with it, and a
  τμήμα ένταξης only adds a teacher to it.** See *How the merge works* above; both
  rules live in `groupRules` in `tools/aliases.json`, as `"parallel": true` and
  `"coteach": true`, and everything either one does is listed in the import
  report.
- **Double periods are drawn as one merged cell.** When a class has the same
  lesson two hours running, aSc leaves out the rule between the two columns and
  centres the text across both. Read naively that fills one hour and leaves the
  other looking free — and drops the teacher, who is centred into the *other*
  half. The converter reads the missing rules back out of the drawing commands
  and writes the lesson to every hour the cell spans. The import report lists
  every merged cell it found (14 in the current revision: thirteen Γλώσσα/Λογοτεχνία
  and Βθ2's Φυσική Προσανατολισμού).
- **Inside a merged cell the teacher is printed as initials** — `ΕΓ`, not
  `ΕΛΕΝΗ ΓΙΑΜΑΛΑΚΗ`. That is the same shape as a room code, so the two can only
  be told apart by lookup: anything that is not a known room is matched against
  the teachers on that same page, narrowed by subject when two of them share
  initials (both ΜΑΡΙΑ ΤΣΙΩΚΟΥ and ΜΑΡΙΑ ΤΣΑΓΚΑΡΑΚΗ are `ΜΤ`; only one teaches
  Γλώσσα to Γ2). A teacher whose every other hour is on a different page cannot
  be found that way, so the second look is at the whole school — and only counts
  when the initials point at exactly one teacher there (`ΕΝ` on Βθ2's Φυσική
  Προσανατολισμού is ΕΛΛΗ ΝΑΤΣΑΚΟΥ, who otherwise only teaches Α5). Those say
  «από άλλη σελίδα» in the report, so a cross-page match is never mistaken for
  one the page itself proved. Every resolution is listed; anything still
  unresolved is a warning, never a silent guess.
- **Period times come from the school's ωράριο, not the PDF.** aSc prints
  whatever times were typed into it and this school's bell does not follow them —
  they were five minutes out on every hour. `periodTimes.times` in
  `tools/aliases.json` holds the official ΗΜΕΡΗΣΙΟ ΩΡΑΡΙΟ ΛΕΙΤΟΥΡΓΙΑΣ and wins;
  the report names every hour it had to correct. Delete the block to go back to
  trusting the PDF.
- **Classrooms come from the noticeboard,** not the PDF, via `groupRooms` in
  `tools/aliases.json` — one home room per group. A lesson only carries a room of
  its own when it is somewhere else (a lab), and that wins. This matters most for
  Γ΄, who move between their general room and their orientation room during the
  day. A group that can be picked but has no room is flagged by the tests and by
  the import report, which says which kind it is — a τμήμα ένταξης reads the
  class's room, while a split group's hours show none at all (Α2's Γαλλικά today:
  the school has not said where they go).
- **Some lessons are not in a room at all.** Γυμναστική is out in the προαύλιο, so
  showing the class's home room there would send the student to the wrong place.
  Subjects on `roomlessSubjects.subjects` in `tools/aliases.json` are shown with no
  room: the import strips any the PDF prints (and says so in the report, since it
  may mean the lesson has moved indoors), and the list travels in `schedule.json`
  so the app also skips the fall-through to the group's own room.
- **Rooms the school does not use are dropped.** `ΕΦΕ` is printed on 14 lessons
  in the PDF but that lab is not actually used, so it is stripped at import via
  `hideRooms.labels` in `tools/aliases.json`; the lessons keep their subject and
  teacher. Remove the code from that list to start showing it again. `ΕΠ`
  (Εργαστήριο Πληροφορικής) is the only room the PDF itself supplies today.
- **Groups with no lessons are hidden — except «κόντρα» groups.** The current
  PDF has pages for 8 groups that carry no lessons, including Γ6 and Γ7, which
  are not real classes and were exported by accident. They stay in
  `schedule.json` (so a later revision that fills them just works) but the picker
  never offers them. A κόντρα group is the exception: it is a real, active
  class that simply may have no hour in a given week, so it is always offered.
  Hide one by name via `excludeGroups.labels` if it genuinely does not exist.
- To suppress a group that *does* have lessons but should not be offered, add its
  label to `excludeGroups.labels` in `tools/aliases.json`. `Γιστορια6` and
  `Γμαθηματικα3` are there now: aSc still exports a page for each, but neither
  runs as a class any more.
- The converter reads the table geometry from the ruled lines aSc draws, not from
  fixed coordinates, so it tolerates layout shifts between exports. It will
  **fail loudly** rather than emit a half-parsed timetable.
