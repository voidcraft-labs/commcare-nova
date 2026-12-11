# HQ round trip: what is left

Nova brings in an app CommCare HQ's editors built, holds it as a typed
document, lets its team edit it on every editor and publishes it back to the
same HQ app ([the research](../../research/2026-09-26-hq-round-trip/README.md)).
Steps 1 to 6 are done, and what they built is described where it lives: the
surface manifest and the reader in `lib/commcare/CLAUDE.md` and
`lib/commcare/reader/CLAUDE.md`, publishing in `lib/deployment/CLAUDE.md`, the
binding CommCare facts in `docs/architecture/complex-apps.md`, and the proof
lane in `proof/README.md`.

**Step 7 is not finished.** Its foundation is built, and 52 entries of the
surface manifest are still HELD-NEW: Nova cannot hold them yet, and each one
stops a bring-in as "not yet" where a source holds it. Step 7's plan is
[`7-rest-of-model.md`](7-rest-of-model.md), with its shared rules for proof,
cutover and the fold of a live deployment's comparison point, and its designs
are the four chapters under [`step-7/`](step-7/). A chapter's section can
describe work that is partly built; read it against the code. This file is the
index of what is left. Each item says what is true today, what remains, and
where the code and the design are.

## Parts of an app Nova does not hold yet

Every HELD-NEW entry of the surface manifest reads as "not yet": a bring-in
stops where a source holds one, and names it. The entry's `owner` names the
Step 7 group that will hold it, and its `dispositionCell` says exactly which
value class is left. A class leaves HELD-NEW only with an HQ-authored base, the
reader and the proof lane's parity classifier agreeing, and a native walk on
each platform it claims (`lib/commcare/CLAUDE.md`, "The surface manifest").
This lists them, from the repo root:

```sh
jq -rs '[.[][] | select(.disposition == "HELD-NEW")] | sort_by(.owner, .id) | .[] | [.owner, .id] | @tsv' lib/commcare/surface/entries/*.json
```

- **Case lists and details** (`case-list-and-detail`; design:
  [Group 4](step-7/question-display-and-case-views.md#group-4-case-lists-and-case-details);
  code: `lib/commcare/reader/caseList/`). Left: a read
  of `session/data/fingerprintquery` anywhere but the plain path in a form; a
  read of a Search's answers in the search results detail outside the reads a
  walk has decided; a tile grouping index name outside one XML name; a list
  filter or calculated column outside the record vocabulary; and Android
  lookup settings outside the fixed text form Nova holds (names stored per
  language, extras outside the supported scope, results keyed by another
  expression, blank localized headings, tiles).
- **Case search** (`case-search`; design: sections S1 to S5 of
  [Menus and case search](step-7/menus-and-case-search.md#s2-list-filter-search-request-and-the-devices-results),
  entries mapped under [Case search](step-7/menus-and-case-search.md#case-search);
  code: `lib/commcare/reader/search/`). Left: a check with no
  message on a field Nova guards; a search value that queries cases, a table
  or places, which the union and the checker hold but no editor offers; an
  address field holding a choice list; owner exclusions, defaults, choice
  filters and the Search button's condition outside the typed vocabulary;
  choices from a node sequence other than a table's rows; receivers outside
  the address topic grammar; a Search field whose key HQ compiles as a
  related-record query (a count, or several conditions); a required or
  validation test over more than the field, its siblings, the session and the
  worker; a heading HQ writes as Python's text of a value; heading names and
  keys outside Nova's grammar; and the record rule set's wider vocabulary in a
  search filter.
- **Forms and case management** (`forms-and-case-management`; design:
  sections F1 to F4 of
  [Forms and XForms](step-7/forms-and-xforms.md#f1-selection-identity-and-entry-execution)
  and [the retype decision](step-7/retype-held-across-types.md); code:
  `lib/commcare/reader/caseManagement/`, `lib/doc/caseOperationOrder.ts`). Left: the day of a date and time saved
  where Nova holds no `date` property for it; a write of the worker's record
  to a key no worker property takes; a label as an advanced write, name
  source or preload target; mixed writers a fixed-type property cannot take
  as text; a load or write through an index whose case type the app does not
  state, or whose name a worker runs but Nova does not hold; an update key
  through a `user` index from a platform-owned type; and six Save to Case
  orders and types: a change a device and HQ's server apply in opposite
  orders, a change on a case that may hold several types (held, waiting on
  its walks), a change that names a type the case does not hold, an own-case
  change beside the form's own block, an update of the worker's record beside
  an advanced action on it, and a change after a retype that may still read
  the earlier type. That last one is decided: hold the change across every
  type the case may hold where it runs (as text beside a number already is,
  `writesFitCaseTypes`), keep a link's written `targetType`, evaluate a
  `[@case_type = …]` selector against the snapshot the form opened with, and
  close each part only on a Formplayer and an Android walk that pass on the
  app as HQ made it and after Nova's publish. Today the gate refuses it as
  `CASE_OPERATION_TARGET_TYPE_MISMATCH`, reason `type-change`
  (`lib/commcare/validator/rules/caseOperations.ts`, over
  `lib/doc/caseOperationOrder.ts::analyzeCaseOperationTargetOrder`).
- **Menus** (`menus`; design: sections M1 to M5 of
  [Menus and case search](step-7/menus-and-case-search.md#m1-a-form-through-a-second-menu);
  code: `lib/commcare/reader/menus/`). Left: an automatic form link that
  matches a case a Save to Case create makes, or reads the form's own case of
  another type; a form link reading a several-case form's subcase; a first
  menu selection a destination reads as a different record; and a
  registration's return that carries a case into another command through the
  first menu.
- **Project data at HQ's size** (`project-data-at-hq-size`; design:
  [1C](step-7/project-data-and-settings.md#1c-data-size-wire-carriers-and-deployment)
  and the release cutoff in
  [What proves completion](7-rest-of-model.md#what-proves-completion)). A global table larger than both carriers.
  Today one workbook holds at most 499,997 data rows of one table, and one
  publish sends at most 10,000 paged JSON rows and 16 MiB of request bodies
  (`lib/deployment/lookupJsonPlan.ts`, `lib/lookup/CLAUDE.md`).
- **Generated wording and files** (`settings-nova-comes-to-own`; design:
  [2C](step-7/project-data-and-settings.md#2c-languages-and-generated-wording);
  code: `lib/commcare/reader/generatedTranslationKeys.ts`,
  `lib/commcare/reader/menus/navMedia.ts`). Left: an override of a generated
  key neither the navigation nor the case image reading takes, a value holding
  a NUL, an override on an item whose own file Nova leaves out, a value that
  starts `http://` or `https://` but does not parse, and a file only a carrier
  Nova's installation model does not find packages.
- **XForms** (`xform`; design: sections X1 to X6 of
  [Forms and XForms](step-7/forms-and-xforms.md#x1-question-kinds-structure-and-addresses);
  code: `lib/commcare/reader/xform/`). Left: the form rule set's wider
  vocabulary (Core's comparison and coercion); a case property read by a name
  outside Nova's property names; choices from an arbitrary node set; a Save to
  Case block whose markup Nova does not write; a case type given as an
  expression; a keyed create id beyond `idFrom`'s keys; and Save to Case
  expressions outside the typed vocabularies.

## Other work

- **An Android lookup that sends the worker's details.** Today Nova's own
  export writes a hidden column that loads the worker's session on every list
  without a tile layout (`lib/commcare/suite/case-list/lookupSessionColumn.ts`),
  and the gate refuses a tile list whose lookup sends a session read for an
  app that runs on Android
  (`lib/commcare/validator/rules/case-list/caseListDeviceLookupSession.ts`).
  An HQ app whose lookup sends a worker detail nothing on the list loads is
  refused on first bring-in, and on a re-read where HQ's copy lost Nova's
  hidden column (`menus-and-case-lists/lookup-extra-reads-unloaded-session`,
  REFUSED). Left: hold a list without a tile layout, with a listed publish
  change, since Nova's publish writes the column; and bring a tile list in as
  Web Apps only.
- **Fresh values in the calculated sort of a menu with Search.** Today
  `random()`, `uuid()` and `sleep()` are held in a device list's filter and in
  the calculated sort of a menu without Search
  (`lib/domain/expression/vocabulary/caseRowDraws.ts`, `cells.ts`). Left: the
  calculated sort of a menu that offers Search. `sleep()` stays refused in a
  calculated column and the other record slots, and a negative wait shows
  Preview's generic list failure (`lib/case-store/sql/compileExpression.ts`,
  `compileSleep`).
- **A fresh value inside the text of a date and time.** Where the printed
  wire repeats an operand, the case store draws `random()` and `uuid()` as
  often as a device does, in every arm but one
  (`lib/domain/expression/vocabulary/caseRowDraws.ts` lists them): the text
  of a moment Core parses field by field (`lib/commcare/xpath/wire/instant.ts`),
  which the store reads from one draw. Left: build the parse once for the
  wire printer and the case store, so the store draws per field.
- **Lookup choices behind a cascade.** A filter over answers where one answer
  shows only under another's value, or two answers share a switch, cannot be
  checked exactly for choices that share a code, so it is reported as not
  verified, which stops export and publish only where the table holds rows
  that share a code (`lib/commcare/lookup/choiceReachability.ts::displayDependencies`).
  Left: evaluate those display conditions over the enumerated answers.
- **Register files a menu keeps but does not show.** A menu brought in from HQ
  can keep saved Register files it no longer shows
  (`lib/domain/modules.ts::dormantRegistrationMedia`); the delete refusal
  names them truthfully (`lib/domain/mediaRefs.ts`), and removing the form
  releases them. Left: a control that removes them.
- **The index of a table that keeps CommCare HQ's table.** A table Nova took
  over that keeps HQ's table through the JSON resources cannot change its
  index there, because the JSON resources cannot set one: changing the index
  in Nova stops the publish (`lib/deployment/lookupJsonPlan.ts::retainedLookupIndexDiffers`).
  Left: carry the index through a workbook upload.
- **Names only newer Android reads.** A connection or property name outside
  the XML name alphabet Android reads from API 23 is refused for an app that
  runs on Android (`lib/commcare/xpath/coreNameTokens.ts`,
  `proof/android/lookup_names/probe.py`), where "not yet" would be truer for
  a name newer Android reads. Left: the name tables from Android API 29 and
  35, recorded by the same probe.
- **Comparing dates and times as CommCare does.** Today Nova lowers a
  comparison of two dates and times to instants
  (`lib/commcare/xpath/wire/instant.ts`), and a brought-in app's first
  publish names that change as `instant-comparison`
  (`lib/deployment/reading/firstPublishChanges.ts`,
  `proof/first-publish-changes.json`). Left: compare as CommCare does, so the
  change goes away.
- **Walks not yet run.** The Android lookup companion has no walk on a real
  device (the browser walk is `e2e/tests/app/preview-android-device-lookup.spec.ts`).
  Several builder fixes are proven at the state model only, with no browser
  walk: the address picker's confirmation dialogs on a Search field
  (`components/builder/case-list-config/inspector/SearchInputEditor.tsx`) and
  the note on a tiled list's lookup.
- **The restore closure on a small link table.** On an edge table of a few
  thousand rows Postgres may still scan the table once per round of the walk,
  because it estimates that cheaper (`lib/case-store/sql/compileRestoreScope.ts`;
  the measurements are in `lib/case-store/CLAUDE.md`, "The restore closure
  walks round by round").
- **A held opening day that reads a table's day column.** The reducer judges
  a mark without the Project's table types, so it keeps the mark where only a
  column's type decides it, and the reading of that publish holds the write
  unmarked (`lib/domain/CLAUDE.md` names the exception). Left: drop the mark
  on the commit path, which holds the table snapshot.
- **Nova's quote check on a Search field Nova does not guard.** Web Apps runs
  it and Android ignores it; a reading places it as "not yet"
  (`lib/commcare/reader/search/index.ts::readToldCheck`). Left: hold it with a
  mark that makes the publish print the guard and its sentence on that field,
  with a Web Apps walk.

## Rules the Step 7 plans follow

- A plan states decisions as decisions, names what Nova does today in the
  present tense, and uses one concept per meaning.
- Wherever a person reads it, the feature is "Bring in an app from CommCare
  HQ" and its verb is "bring in", never "import" (`design/readme.md`).
- Each Step 7 group is its own unit for a direct maintenance cutover: a group
  with incompatible persisted changes lands them in one cutover, groups that
  share an incompatible representation land it together, and the cutover
  starts with the production scan and leaves every document valid
  (`docs/architecture/contracts.md`, "Direct maintenance cutover"). A one-off
  data migration ships as a read-only scan script and a separate migrate
  script in `scripts/`, removed after they run. No rollouts, flags, leases or
  transitional cutovers.
- Every CommCare fact a plan relies on is settled at source, at the commits
  `proof/pins.json` names when the plan is written, with the Vellum build HQ
  vendors at that pin; the plan states the commits. A subagent's brief carries
  the same rules: search every checkout for every reader of a value, read each
  reader's enclosing condition, never read a repo through `git show` or raw
  URLs, never switch a shared checkout, and execute where reading leaves doubt.
- The repo is public. A plan never describes an HQ route a caller can use
  without a credential, or any other HQ weakness, and client data and
  execution evidence stay out of the repo.
- A plan leaves `docs/plans/` when its work ships; what endures moves to the
  architecture docs or a subtree `CLAUDE.md`.
