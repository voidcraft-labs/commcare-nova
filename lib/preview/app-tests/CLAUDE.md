# App test journeys

This is a separate, explicitly labeled disposable-record surface. Ordinary
Preview still uses the user's real records. Shared tools start at app entry as
the authorized actor or an explicitly selected saved Preview identity, then choose only saved Preview identities and available
menus, records and forms. Do not accept a privileged replacement worker context.

`service.ts` pins the saved blueprint and authorized lookup/place snapshots.
External reads finish before the test transaction opens. Admission then locks
the source app and rechecks real-actor membership and the exact app revision.
`lib/db/appTests.ts` serializes actions, fences expected steps and runtime
versions, and commits state, observations and idempotency receipts together.
Only the creating actor can continue a test. Current app members can read a journey over shared data. A private journey binds each observed worker to its creator, Project, source and the rows or worker groups that identity received. Start receipts, continuation receipts and observation windows check current authority and all captured worker footprints again. A successful identity change adds its own scoped snapshot to the journey. The shared SQL namespace contains only global rows. Case lists, operations, Search and form choices receive the active worker’s projection. Simulated worker identity never grants Project authority.

A journey may retain one to four worker sessions in the same isolated namespace.
Leaving a linked form that allocated a case ID with Back drops the
remaining Android frames. A fresh entry allocates its own IDs even when
the worker selects the same cases again.

Android session inputs hold the apps installed on the Preview phone. Before any
worker screen or action, Android compares that selection with the app's ordered
requirements. A missing app is an observable startup refusal. A test can start
another phone session with the needed apps installed. Web Apps skips that check.

`startAppTest.sessions` supplies unique bounded test-local IDs and optional saved
identity/language choices; omission creates `default`. The first session is
primary. Each ordered action may address `sessionId`; omission uses primary.
An unknown ID refuses before identity materialization, navigation or submission,
and a duplicate ID refuses before namespace admission. Version 20 uses the completed round-trip document and worker settings. Version 21 also uses the expanded Search, case selection and case submission behavior. Version 22 checks the retained icon when a journey chooses an Android menu row and keeps the executing menu when a listed form opens or submits. Members can read stored observations from earlier versions. The owner can finish an
older test without a session ID, which disposes its namespace without executing
its old checkpoint. New actions start from a new test of the saved app.
Session IDs are opaque
labels, not entity names or invented Preview workers. Identity, language,
navigation, ancestor selections, record catalog and open-form entry/checkpoint
belong to that session. Advancing another session never retires them. The step,
record and combined-state budgets belong to the whole journey. Persist the
supplied session order separately from the JSONB object so every directory keeps
its primary-first order across checkpoints. Finish disposes
all sessions and their shared namespace; omitting a session ID also permits
cleanup of an older runtime's journey.

After app authorization succeeds, an unavailable test identity is an
`AppTestUnavailableError`, including a test belonging to another app or a
continuation belonging to another actor. It reveals no foreign evidence. The
architect and peer receive expected test refusals as tool results and can correct
their call. Lost app membership or run authority remains terminal.
`readAppTest` without an identity returns the same bounded recent-test list as
Builder, so a reviewer can discover evidence created by another authoring role.
List and detail timestamps are ISO strings usable in model JSON results.
Before the app's first save, shared journey tools return an ordinary prerequisite
refusal. Planning peers may discover history reads, and a retained unanswered
read must settle with that refusal on recovery. Reading saved evidence remains
available while private app edits are pending; starting or continuing a journey
still requires those edits to be saved.

`lib/case-store/appTestNamespace.ts` binds the production Postgres store to a
generated namespace inside that transaction. Every table the store can reach
must resolve there, with the current production column contract. No live case
rows are copied. No live lookup-table locks are taken by the isolated store.
Lookup definitions and rows are seeded from the same authorized snapshot.
Case-type schemas and lookup definitions insert in bounded batches, so adding
a type or table does not add a separate catalog-insert round trip. Runtime version 13 refuses
execution of older namespaces that lack the definition table.
Start observations retain supplied record counts by type,
including an empty list when no business records were supplied. This is input
provenance, not a readiness verdict or a count of current worker-visible rows. Supplied records and fictional places exist only in this
namespace; saved lookup rows and actual place context are authorized read inputs.
Test-only persona assignments do not provision workers or establish deployment
readiness. The narrow store cannot alter schemas or dispatch media effects.

Navigation shares production menu, selection and routing projections. An Android
journey refuses an explicit choice whose effective icon cannot load on Android.
The test has no menu viewport and can only observe drawing a row it chooses.
On a list that lets the worker check several records, `checkRecords` records
checked choices from the current page. Paging keeps those choices. A fresh
search starts its own selection. `continueSelection` checks each saved choice
against the current eligible list and opens the task in check order. The
isolated journey's record budget and the author's selection maximum both
apply. The open form holds its chosen records through submission.

Version 27 keeps the offered IDs on a records screen when an independent
sort the worker runs uses `random()` or `uuid()`. A rule dropped by a named
tile contributes no draw. For a grouped page only the first record
in each group is a choice. Choosing or checking revalidates those IDs
against the current eligible set after the Search cutoff, without drawing
the order again. Each member of a Web Apps tile group shows the raw
address and Search Only values placed in its body. Web Apps hides these
cells in the group heading and in tiles above forms. Android shows the
raw values on its flat list. Details that read a retained Search snapshot still open
the primary row the worker saw. Its later claim checks current eligibility.
If a condition switches Browse and Search before selection, the journey
refuses a direct or checked choice until the worker sees the new list.
The same record can appear in both lists with different claim and answer
requirements. `servedSearch` identifies the population behind the page.
Changing that population returns to the first page and clears all checks.

Paging updates the offered IDs. Android's immediate Back and view-only Done
both resume the page that opened Details, with the draws held in the history
entry. Confirming a record finishes that list. Back through Details then
opens the first page with fresh draws. Another Search also starts fresh even
with the same blank answers.
Web Apps draws again per request. Clear retires the previous page. The
submitted answers and their device readings remain separate from the
draws that ordered those results.

Version 28 evaluates case list date and time comparisons on the worker’s
calendar. It draws fresh values for each clock field when the expression
can change between reads. A journey started under an earlier version can
hold a page chosen with different values or a different order. Start a
new journey before choosing or checking a record.

Version 29 reads each calculated field with the type of the expression
that supplied its value. Only a completed Search supplies its response.
Opening Details and expanding them above a form share the same projection
(`details.ts::appTestDetailView`). For a case chosen from Search, Web Apps
keeps the selected row's calculated values and Android evaluates against the
saved response. Android Results and Details use the session's simulated
`locationFix` for `here()` and the active detail language for translated
wording. Without a fix the location is blank.
A borrowed menu's layout and a record opened directly use the positive
arm of a roster check for fixed text and case-only calculations. They
cannot supply the borrowed menu's Search. Looking for the Search that supplied the
case stops at Home or the previous form. Following a link to another
form cannot reuse an earlier task's Search for its expanded tile.

Version 30 keeps the worker’s types and evaluation order in calculated
columns and Search rules. It also preserves cross-type reads of restored
properties, precise timestamp comparisons and the saved targets of case
changes. Earlier journeys can have different results, sort keys or case
effects. Start a new journey before continuing those steps.

Form evaluation receives a captured record snapshot before initialization,
with the worker's `locations` fixture beside it when some form of the app
reads places (`engine/expressionCaseReads.ts::appReadsPlaces`, as Preview's
snapshot carries them). A form of a menu whose forms read the search that
reads what it found also receives the search's results
snapshot, read from the isolated store as the browser reads it: the session's
latest search of that module, read again without a page window and capped at
500, each row with its direct indices as `index` children (the namespace
store's `readCaseDatabasePatch`, inside the step's transaction). It is read
once, at the entry's first evaluation, and the form screen holds it
(`searchResults`), so every step and the submission of that entry read the
same set, as the browser's form keeps the snapshot it opened with; Back to a
form, a linked form and another search start a new entry that reads again
(`__tests__/searchResultsEntry.test.ts`). The paged
Results read and this one are one composition (`records.ts::prepareAppTestRecords`
over `engine/serverSearchRead.ts`). A form reached without that search is
refused with the browser's refusal sentence. Submitting hands the after-submit
links the same world the form read, its places and search results included
(`submission.ts::submitAppTest` takes the form's evaluation context).
An index lookup counts as a read of the opening cases even when its ID
comes only from a Text answer. An entry that saw no cases keeps its empty
restore through submission.
Each form session mints its own entry key and builds its session map from the
session's menu selections, so its proposed submission names the case ids its
logic read. It
does not execute the browser's asynchronous record-loading hooks or React
lifecycle; those boundaries need browser evidence even when a journey passes.
Observations identify the evaluator clock and its calendar day. Form workers,
SQL record reads and submission calculations use the same process timezone;
ordinary browser Preview uses the browser timezone. Neither asserts a supplied
place has that timezone. `RUNTIME_VERSION` in `lib/db/appTests.ts` fences
execution semantics (section-entry checkpoints and page turns, scoped
initialization order, transient leaf versus persistent parent-menu selection,
Details with Continue/Back, the shared clock, resolved-language presentation,
custom-constraint wording fallback, and the stored expression model with
Preview's Core-matching dates and setvalue casts, two-valued record predicates,
and a search's population and claims); bump it when those semantics change.
Version 16 fences the expression model: a journey started before it pinned a
document whose expressions the current model does not read. Version 17 fences platforms: each session runs on one platform the app declares;
a journey started before it ran Preview's former mix of runtimes.
Version 18 fences repeats and case writes: a journey started before it pinned
a document whose query repeats, counts and case operations the current
runtime reads differently. Runtime version 19 fences four things: it names a
query repeat's wrapper `<id>.query`; it saves a date and time to a case as
the text CommCare HQ stores for its moment, UTC with six fraction digits and
`Z` (`lib/domain/temporalValues.ts::caseDatetimeValue`), where a journey
started before it saved the viewer's offset; it opens the Search screen as
Core's query manager is built (`searchRunState.ts::openSearchRunState`),
reading every choice list and letting go a starting choice the rows do not
offer, refusing a menu that opens on its search or its results as it opens,
and refusing the assigned-case exclusion only where Results are read; and it
walks a menu's parent case as Preview does (`parentCaseSelection.ts`), asking
for it before the menu's screen only where Core does, going on at the
parent's row unless the datum it chooses for names a details screen, and
letting every case chosen after a screen go when Back returns to it. Runtime
version 20 covers the Step 7 model and worker behavior, including Search
result and Details context, Android picker answers on screen exit, and
numeric comparison before an only-if-changed case write. A session's
platform is its own `platform`, else the start's, else the one the saved app
previews on by default (`context.ts::appTestPlatform`, which refuses a platform
the app does not declare with `platformUnavailableSentence`); the session keeps
its platform and its own Android install id, and its device has no window, so
Web Apps reads a 1280-wide one (`serverPreviewDevice`). An Android session
starts on the phone's home screen (`{ kind: "device-home" }`), where `continue`
is Start and opens the module list; `home` and an `app_home` submission return
there, and an expectation of `home` is met by either. On Web Apps the form is
one screen, so no page turn is offered and `section` admits a section of the
form without changing anything; on Android a form without sections turns one
screen of `FormEngine.formScreens()` at a time. Every observation names its
`platform`. Older journeys remain readable but require a fresh test to execute. Search,
FormEngine and after-submit expression evaluation use bounded workers. Form
checkpoints retain answers, defaults, repeat identities and captured entry data
between calls. Version 23 also retains the missing case properties Android has
read as blank nodes during this entry. These are positions in the pinned case
snapshot and property names. Only actual worker steps contribute. The
observation pass that reports validation on later screens runs after the
checkpoint. A new entry or a new Web Apps request starts
with a fresh case tree. Version 24 preserves the type of a Hidden Value
used in a case calculation and the sign of a Decimal zero when a worker
changes an answer. The JSON checkpoint keeps positive and negative infinity
as numbers distinct from the same text, both for Hidden Values and generated
case updates. Core's `Recalculate.wrapData` leaves a calculated NaN blank
and holds a calculated negative zero as integer zero.
Case targets and links that look up an ID use the records held when the
form opened. `operationNeedsOpeningRecords` covers the same calculations
in Preview and App Tests. A numeric result of 317 can match the restored
ID `0317`. A direct ID calculation keeps its submitted spelling. The
isolated store still checks access to the resolved record before writing.
Form and journey observations share the question participation
projection. A non-relevant question reports its retained
answer separately and has no participating value; an included hidden calculation
has a value despite not being visible. This prevents display visibility from
standing in for expression or submission behavior. Answers share the coordinate
input and location-picker formatter with the real UI. Malformed supplied location values
are test-input refusals, not observations of worker validation; map services and
GPS capture remain outside this surface. Submission uses the production operation planner and atomic
envelope. A form Core would refuse at a setvalue (a preload or starting value
that does not cast to its question's type, or a requested repeat row whose
starting value does not) is `FormRefusedError` (`form-refused`), a test-input
refusal with the sentence Preview shows. Its receipt overlays the entry case database, including just-closed
records, before evaluating the next task. It separately overlays the session's
latest record catalog, preserving unrelated rows learned by Sync while the
submitting form was open. A direct linked form keeps the entry-plus-effects
snapshot; an ordinary new entry uses the updated session catalog.
Each snapshot keeps the IDs changed by that session's submissions. This
lets an Android worker save a linked form for a case the worker just closed.
Rows a receipt repeats unchanged gain no such access. Every form with a
selected case sends its opening records and submitted IDs to the write
even if the list has no named choice and this device has no changes.
Selection checks alone do not change a write condition that reads the
current store. Sync replaces the catalog and retained selectors while a
form already open keeps its entry.
Web Apps still checks every carried choice against the destination list.
Sync applies the production restore closure, whose owned seed reaches the
worker's claim rows. A records screen whose module has an effective Search,
once its search has run (`records.ts::recordsReadSearch`), reads HQ's
population: the Project's open cases of the type, with each row marked held or
not by the session's restore, and the Details and selections of cases chosen
there read it too. Choosing a searched record the session's restore does not
hold claims it, where CommCare posts the claim (`run.ts::postAppTestClaims`,
the browser's `lib/preview/searchClaims.ts` rules): a search action's at the
result, and in a menu whose forms read the search when its case-loading form
opens, with the entry's other case datums under a selected parent. A claim
writes a claim row in the journey's namespace (the namespace store's
`claimCases`, inside the step's transaction), owned by the session's worker,
and reads the session's device snapshot again, so the form opens over it; on
Android it reads the device again also after a claim that created nothing,
since Android follows every claim with a sync. Two sessions of one worker in a
journey share that worker's claim rows, as two devices of one worker share
HQ's, and each sees them at its next device read; the rows go with the
namespace when the journey finishes, and a journey never reads the running
Preview's claims.

When Previous returns to a case list, a Search claim there also adds the
newly restored records to the list's retained task. A form the worker
chooses next sees the claimed record and the earlier choices keep the
values they had on submission. Selecting a case that the task already
holds without a new claim or restore leaves its snapshot unchanged.

Claims keep the Search that offered each record, including every parent
selection on the way to a form. A menu that opens directly on Results
omits bare prompt parameters until the worker presses Search. A separate
filter can still read a prompt's starting value, including when the prompt
name differs from the matched property. Rechecking the selection uses the
same rules even after Details or a form menu.

Each choice on an Advanced form can offer standalone Search. Search
uses its own Details layout and waits for a choice even when the local
list automatically opens a single match. When the worker selects a
result or confirms Details, any claim runs before the form calculates
later values. Earlier values stay fixed. When the local list is restricted
to a parent, Search and Details can still show another parent's child.
Web Apps checks the ID against the local list, even for a record already
on the device. A failed check keeps the claim and restarts that step,
including Search first, default results or automatic local selection
when configured. Android keeps the offered result.

The same platform rule applies when a form link or Previous supplies a
choice, including a menu choice that opens its only match automatically.
An automatic link can carry the submitted registration or a child ID
allocated by the submitting entry. Even on an ordinary case list,
Android keeps that choice and its saved type when Save to Case used
the ID and changed the type. A Basic list includes its additional
case types when Web Apps checks the ID and offers a replacement.
The same check applies to a case selected on another list, including
a survey's named case and a patient form's earlier household selection.
Match the choice against the session datum that actually supplied it.
A survey can choose a case of its own menu's type. Keep the choice under
its selection identity for links and Previous. Pass a primary case ID to
the evaluator only when `formEntryRecord` requires one.

Web Apps walks the target choices in order and stops at the first
missing record. On that submission response the local list opens empty.
Formplayer checks the full list but leaves the screen partly initialized
when it rejects the supplied ID (`MenuSessionFactory.rebuildSessionFromFrame`).
Core's `EntityScreen.initListSubScreen` then gets no rows. Automatic
selection can still open the only match, and an automatic Search opens
its own prompts or Results. A test that stays on the empty list can
request a fresh first page with `page` at offset 0. Returning with Back
or changing the worker's language also loads the eligible records
(`web_form_session.js::changeLang` requests the same menu in that language).
Choosing the current language sends no request
(`menus/views.js::LanguageOptionView.onChangeLang`). Like `observe`, it
keeps the list empty, and `select` cannot choose a record by ID until the
worker loads a fresh list. This applies to the submission
response only. A choice from Search or Details keeps its own claim and
return behavior.

Choosing a replacement resumes the task. The next link reads the
choices and opening values that reached the form,
including that replacement. A retained menu supplies a scalar choice by
the physical datum each form asks for before its command. Map that
choice to the receiving form's selection identity, including when the
forms have different source forms. When several forms share a choice, Web
Apps checks that choice before showing the commands. A missing ID on
a form link or on Previous leads to the list. Choosing a replacement
shows the menu, even when the original link named a particular form.
This includes forms that load the menu's case implicitly. The menu
holds the replacement even when it offers only one form. If the
list comes after the form command, selection resumes that form.
An existing case that the linked form just closed needs the same list
check even when the menu does not automatically select a single match.
For a Basic list keep its additional types and its own Search settings
when asking for a replacement.
This includes a menu where Browse asks for a different case than the
forms, even when all the forms share one choice in the link frame.
The choice before a command is still shared if one command asks for a
second record. Previous on an ordinary case-first menu checks its list
again on Web Apps too. If the save closed the case, Android can still
offer the other forms for it while Web Apps asks for another case.
On Android the ID belongs to that menu even when a link supplied the
case to a form that automatically opens a single match.
An ordinary linked form also keeps the specific choice its source
passed, including a record of another type found through Search.
The selection must supply the destination ID on this link. Matching
the text of an unrelated answer does not establish that choice.
The requesting menu determines the browse list even when no command
has been chosen. An Advanced menu's local choice stays on the load's
case type, including Details and the replacement list. A menu parent
still constrains that list. A remote Search uses its own result types.
Version 25 prevents resuming journeys that resolved these
choices before their claim or skipped the destination list.

A session retained while claims were session state may still
store `claimedCaseIds`; `retainedState.ts` reads it and drops it. A case list
menu entry's list (`navigation.ts::isCaseListMenuItemList`: the list the
menu's entry opened, or a bare case list's landing) routes a chosen case by
`caseListMenuItemSelection(context.rules)` instead of opening a form, and on
Android its Details answer `continue` with Done, which returns to the list; the
menu observation lists the entry after the forms (`caseListEntry`) only while
it still needs a case the screen has not chosen
(`menuProjection.ts::previewCaseListMenuEntry`), so a case-first menu with its
case chosen does not list its own, and the `records` action chooses it and
opens its list. A home or menu screen also lists, in place, the forms and
case list entries of each menu that shows its forms there
(`navigation.ts::appTestScreenForms`, `appTestScreenCaseLists`, over
`menuProjection.ts::previewScreenEntries`): its observation carries them as `forms` and
`caseLists`, each naming the menu it belongs to (`menuUuid`), the menu's own
entry staying `caseListEntry`. The `form` action opens a listed form from its
own menu, and the `records` action takes an optional `moduleUuid` naming the
menu whose case list to open, needed where the screen lists several and
omitted on a menu for its own. Choosing a menu lands where Preview lands it
(`moduleDestination`): a case-first or bare case list screen on its records,
submenus or not. A menu that needs a parent case the session lacks asks for
it before its screen only where Core does
(`engine/parentCaseSelection.ts::previewParentCaseBeforeMenu`); a menu that
lists a survey or a registration beside a follow-up lists its forms first,
and the `form` or `records` action that needs the parent opens the parent's
records first (`navigation.ts::enterAppTestForm`, `appTestCaseListScreen`),
then the form's own records or the list with its mark (`resumesList`); a
survey there opens with no parent. A case chosen on a parent's records goes
on at once unless the datum it chooses for names a details screen
(`navigation.ts::appTestRecordsHaveDetails` over
`previewParentCaseListHasDetails`), which a basic menu never gives a
parent. Once a case is chosen, `continue` opens a form only where the
worker chose it before the case (or a retained command names it), and then
the menu is not listed and no condition is read; otherwise the observation is
the menu, listing its forms however many there are, and the
`form` action opens one (`menuProjection.ts::previewRequestedForm`), as a
device lists a menu after its case. A next-task failure preserves an
already successful test submission.
An action rejected before submission leaves no partial effects.
A screen Core would fail because a
condition it reads asks for data the device lacks (a worker key the worker has
none of, a table with no rows) is the action's refusal too, in the data
refusal's words (`dataRefusal.ts::appTestDataRefusal` over
`engine/dataRefusal.ts`), never an aborted call. It is worded for the surface
Preview shows it on, the inner read's name winning
(`dataRefusal.ts::readingSurface`, `engine/surfacedDataRefusal.ts`): a case
list's filter, columns, order and Results read and the Search action's
condition the list's, the Search screen's starting and hidden values,
choice lists and checks the search's, a form's the form's, the links after it the links', and
an unnamed read a menu's display condition; and for the worker the session
runs as, by the persona's name. The Search screen opens as Preview opens it
(`engine/searchRunState.ts::openSearchRunState`, through
`engine/searchEvaluation.ts::evaluateSearchSnapshot`): a menu that opens on
its search or its results refuses as it opens, and a list that opens first
keeps its records, holds no search, observes `search.refusal` and refuses
the `search` action, as Preview's Search pane shows the refusal. A generated
prompt check sees the same earlier case choices as the Search request,
including the form's own selections when choosing a record for a form.
An invalid answer stays on the prompt and runs no Results query, even if
the screen still holds a previous submission or the menu opens on Results.
The worker can correct the answer. The screen remembers whether it showed
a list. Row selection, checking and unchecking, paging and both Register
actions require that list, even for a direct action. Android stays on
Search after zero matches and offers no Register action. The list's
assigned-case exclusion refuses only where a Results read is made, as the
list's (`engine/serverSearchRead.ts::serverRecordsRead` over the snapshot's
`exclusionRefusal`), so a menu on its Search screen opens. A refusal
met after a submission saved (the links' conditions, the next screen's menu
or list) keeps the save and is the observation's `nextTaskError`, as Preview
shows it on the next step (`__tests__/dataRefusal.postgres.test.ts`).

Retained sessions expose held-open interleavings: open a form in A, submit in B,
then observe or submit A. Explicit sync refreshes only the addressed session's
record catalog and preserves its open form's entry snapshot, defaults, answers
and repeat identities. Every active observation labels its session and compact
session directory. `recordSources` distinguishes current isolated-store
Results/Details and submission evaluation from retained open-form data. A
current-store condition can protect Preview's serialized Postgres submission;
these receipts do not prove offline native conflict resolution or fresh native
case reads.

Limits are eight active tests per app, 200 steps, 2,000 accumulated records and
16 MiB of state per test. Continuation expires after 24 hours. Explicit finish
drops the namespace; another start reclaims expired namespaces for that app;
app deletion also drops its namespaces. Observations remain readable after
finish or expiry. There is no background claim of physical deletion at 24 hours.

Builder renders retained observations, not a second simulator. The result proves
only the observed Preview/Postgres behavior of its recorded revision. It does
not execute native devices, HQ synchronization, attachment upload, deployment,
or automations. Keep unavailable observations explicit. Normal-agent discovery
and independent browser/native acceptance are separate quality evidence.

Recorded evidence returns ISO timestamp strings at the shared read boundary. Server Actions can carry `Date` instances, but model JSON tool results cannot; the real Postgres journey test passes history through the SDK message schema before counting it as readable evidence.

The builder receives each bounded page and inspected fragment as JSON
text. React Flight discards the own key `__proto__` from a returned
object, and any level of recorded evidence can hold that case property.
The builder decodes the text when it receives the result.

Single-record selection follows the browser's shared row-action decision. A
configured Details screen exposes ordered, formatted values through the same
cell projector as the browser. Continue reloads the selected identity using the
production device-scoped detail reader and then applies ordinary form/menu
eligibility. Informational details have no Continue action. Details opened
through ordinary Back read current stored values, even if the record no longer
matches its old Results page. Back retains the visited destinations; returning to a form
starts a fresh entry (`navigation.ts::appTestBackScreen`), which carries no case list
Register launch, since a launch belongs to the one entry it opened. Each visited
destination keeps the case selections the session held while it was shown
(`types.ts::AppTestHistoryEntry`, written by `navigation.ts::appTestHistoryEntry`
at every push), and Back returns to them (`appTestStepBack`), so a case chosen
after that screen, a parent case asked for after a form's command included, is
let go and the next walk past it asks for it again. One rule on both platforms:
Android's Back is `CommCareSession.stepBack`, which pops each datum collected
since, and Web Apps' is the previous address, whose `selections` Formplayer
replays. Sync refreshes those kept selections with the session's own. These
observations describe Preview navigation, not a native session-stack proof.

A leaf record's inline form chooser carries its selection on that screen and
offers only case-loading forms, matching the browser chooser. It
does not add a persistent menu datum. Parent selectors and explicit link-carried
selections keep the production menu-context lifetime. An explicit module
destination reopens ordinary Results in a leaf case-first module. The `previous`
destination instead uses the same native task projection as Preview: forms-first
reopens that exact form's picker. Case-first returns to the menu with the
ordered selection unless Web Apps stops at a rejected choice as described
above. It does not return to visited Details. The receipt
world continues into the next form, including a just-closed retained record.
Resolve form names and IDs in actions and expectations on the menu
that lists the form. A shortcut cannot address a form it excludes.
If several menus list one form on the current screen, only a single
visible route identifies the choice. Two visible routes are ambiguous
even by form UUID, since the same form can use different case lists.
On a shortcut, Previous returns to the menu that listed the command.
An implicit Basic selection uses the shortcut's list. An Advanced
selection uses the owner's list. Web Apps checks the original list
again and drops a refused choice from the shortcut. A replacement
reopens that shortcut and can supply a sibling's matching picker.
An already chosen form command completes selection without rechecking its menu
offering condition; a returned module menu evaluates its offerings normally.
Back from the form
returns to the original Results/Details destination, not the transient chooser.

The bounded 101-case close is tested in the same isolated namespace as other
case submissions. Its manual `select` action accepts the ordered set across
pages even when the list shuffles. It checks every selected record against
the worker's current list. `checkRecords` still checks boxes only on the
page the worker saw. The automatic action uses datum order and refuses
overflow. The entry retains a scoped selected-case snapshot and leaves the
full device restore idle. The store commits its one close receipt atomically.

An expensive list calculation can reach the same `list-replay-limit` as
Preview. A Search check, list action or owner rule that repeats a calculation
too often reports `search-replay-limit` on the screen that evaluated it.
Both limits belong to Nova.
A saved form stays saved when the next screen reaches a limit.

Form observations return only the current page’s questions, available sections,
the canonical presentation hierarchy and whether Submit is offered. Presentation
nodes preserve containers and repeat-instance boundaries in worker order.
`pageNext`/`pagePrevious` follow the production available-page projection.
On Android a forward turn declines each visible repeat invitation it passes.
The same applies on the way to the first question and from the last question
to Submit. Each dialog reads its caption before the following page opens.
Adding a row stops at its invitation, and Back passes dialogs without opening them.
`routeBack`/`routeContinue` navigate screens and Details. Existing `back` and
`continue` remain route aliases. A `section` action validates forward pages before
entering the target; Back retains existing rows and answers. Future-page answers
and early submissions cannot bypass this progression. These use the browser’s
FormEngine insertion and paging projections, not a separate simulation.

Ordered calls accept up to eight actions. `addresses.ts` resolves each authored
name/section path against the authorized pinned snapshot and current screen,
after receipt replay and immediately before execution. `service.ts` owns each
action savepoint; explicit worker/input refusals stop with the persisted prefix,
while unexpected failures roll back the call. After a successful form save,
`context.ts` opens a nested savepoint before resolving the links and reading
the next screen. A worker refusal there rolls back that next task, including
any automatic claims, before another query runs. The registration and its
receipt stay saved even when Postgres stopped the statement. The action
savepoint still covers the whole submission and the record limit.
`app_test_requests` owns the
complete response receipt; individual action rows share its request identity.
`finish` may follow submission in that same call: namespace disposal checks its
deferred foreign keys before dropping the records, and the final evidence and
whole-call receipt commit atomically with that disposal.
Pre-batch singular receipts retain their original UUID-normalized digest. On
a digest mismatch only, the shared boundary retries that original preparation
against the authorized pinned document, so a later rename cannot break replay.
A 60-second transaction deadline covers the whole call, including lock waits.
Every form, search and after-submit worker shares one monotonic execution
deadline, reserving five seconds for termination and persistence or rollback
(ten percent when a caller shortens the overall deadline). Workers join their
termination before an execution deadline failure aborts the whole call; this is
not an input refusal and cannot commit the earlier action prefix. A rollback
failure cannot replace the original transaction exception.
Caller disconnection is not propagated as a separate cancellation signal here.
The 200-step bound still counts individual worker actions.

Selected language belongs to test state, defaults to the app default and can
change only to a configured structured language identity. Form checkpoints
reinitialize with retained answers/defaults/repeats exactly as browser language
changes do. `runtimeMessages.ts` owns English/Spanish platform copy; every
observation identifies catalog fallback. Authored translations remain separate.
Results and Details share formatted cell projection, including the browser's
localized record-choice labels. Route context exposes
retained ancestor/record selections. Submission evidence proves isolated case
commit only; serialized submissions and retained reports stay `not-observed`.
`savedInTest` means the isolated submission transaction and idempotency receipt
committed. `evidence.collectionScope` is `disposable-case-store`; `casePatch`
distinguishes a persisted case patch from `none`. A plain survey can therefore
be accepted with no case effects. This path creates no submitted-answer document
archive. Earlier journey observations retain inspected answers as test evidence,
not as an independently retrievable collection report.

Evidence reads have a fixed upper step, ten-step default/twenty-step maximum
and 64 KiB response budget. `evidence.ts` exposes oversized persisted values by
explicit bounded paths and offsets. The start/source/runtime provenance travels
with every page. Builder pages these same rows rather than loading all history.

Runtime version 12 also applies Preview's custom-constraint wording policy
through the actual observation worker: empty wording or a typed reference to
several live answers leaves the form invalid with its localized warning and
retained answers, without a proposed submission. Rules, ordinary prose and other
XPath failures remain bounded test-input refusals. User-controlled row removal
can restore exact custom wording on the next observation.

The runtime preserves the synced session catalog across submission while
direct form links retain the submitting entry plus its committed effects.
It also pins retained worker sessions, the shared presentation
hierarchy and distinct page/route controls, alongside case-list metadata reads:
Results/Details expose built-in dates at native calendar precision, and
calculated columns and calculated ordering read them under the list's reading
and the response's storage. A browse list uses the casedb day.
Search results hold the UTC day for `date_opened`. Indexed Web Apps
results also hold the day for `last_modified`, while XML keeps its
instant. Custom datetime values keep their clocks. Retained
older observations remain readable, but a fresh journey is needed to execute
these semantics.

A Previous-retained menu or selector carries its saved device world into every next form, including surveys and registration. The next form's actual owner entry datums supply its missing selectors. Normal Back preserves a retained menu's world; explicit Sync refreshes every pre-entry retained world and its selected-row values, including retained menus and Details' pending source selectors in history, while an already-open form keeps its captured entry. Persisted retained task snapshots rehydrate timestamps just like form entries and the device catalog.
An explicit module destination retires the destination's own leaf selection
when the owner's target frame has no such slot. Parent selections and explicit
form-link target selections retain their existing identities.

Shared tools translate expected setup and evidence refusals into authoring input
errors with their causes retained. Submission expression refusals identify the
operation, slot and source field identities. The action savepoint retains earlier
actions while rolling back the whole failed submission. Database connection,
permission and compiler failures still abort the call as infrastructure faults.

Answer, section and page-turn observations reuse the evaluation that produced
their exact next form screen. The normal language, route and action decoration
still applies. A standalone observe, navigation, identity change or submission
performs a fresh evaluation; no result is cached across actions or sessions.


Menu and form choices, record cells, selection and submission buttons project
the same generated wording as the running app. A journey changing language
observes the named locale over the default locale, including inherited image
descriptions. Platform-specific actions retain their own labels.


Version 26 keeps the Search screen's response across actions. A press that
Web Apps blocks before sending anything leaves the opening checks in place.
An edit or a posted validation replaces them, even if the worker returns
every answer to its starting value. The records screen keeps that fact in
`searchEntry.responseReplaced` independently of the draft. The private draft
also retains device readings for visible and hidden defaults. A second
press after midnight still checks the answers that opened this Search.
Opening the menu again reads the clock afresh.

The form worker runs the selected Search branch for Results and for
claims. A pattern can choose which cases to request. A skipped branch
doesn't require its worker assignment. A pattern that can't run stops
the read. When a calculated value fails a check for the whole Search,
Web Apps gives the reason and Android matches no cases.

The saved Search keeps the draft keys, including the worker's choice to
search for blank. The form and earlier Search frames keep the fields Web
Apps received. A skipped field has no entry. An explicit blank has an entry
with empty text, so a count still sees it after the next action.
Android also retains a starting answer of empty text when another field
changes. The manager removes the entry when the worker clears that prompt.

When a form opens after registration, `appTestStartingSearch` asks for a
fresh query without a widget post. A form link in Preview rebuilds the
same query with its extra case IDs. The Search-first workflow checks and
sends the manager's initialized answers, including empty answers and saved
addresses when the prompt allows them through. Skip to results keeps those
answers for calculations and sends no prompt filters. A worker pressing
Search posts the widget values, which omit a cleared field and the picker.

An open Web Apps Search pane offers `clearSearch` for an opening answer or
a nonempty draft or submission. A hidden starting answer counts even with
empty text, since a check can count that node before Web Apps posts
anything. Where Results hides the pane, the journey offers **Search again
→ Clear search** only for a starting answer. The manual screen uses fresh
device readings. If that screen would refuse to open, the existing Results
remain available without Clear. The last submission alone cannot supply
an answer to clear. Clear empties visible and hidden fields and retires
the previous result. A desktop Web Apps journey with
`caseSearchConfig.searchOnClear` keeps the pane beside Results and submits
the cleared values through prompt validation. Android has no Clear action.

The records screen keeps which list the worker saw in `visibleList`.
If Sync hides Search, the worker sees the local list again even after a
rejected Search. A submission from this screen stays in `dormantSearch`.
It supplies no answers to the list, selections or claims until Sync makes
Search available again. Then the screen resumes that Search. With no
previous submission, a menu set to skip to Results runs its default Search.
On Web Apps Results without an open Search pane, `search` first opens
**Search again**. A fresh Search reads its starting answers again, and
if a check stops it, the manual screen stays open even on a menu that
normally skips to Results. A Search beside Results or the worker’s
browse list keeps the current fields, including any the worker cleared.
Paging and choosing a result still read the submitted answers and their
original device readings.

Keep the device clock and random readings for calculated Search prompts in the private continuation for a later claim. A blank answer can still depend on a reading. Omit these readings from displayed answers and from the Search instance a form reads.

A date range on a visible Web Apps Search screen displays the dates its client can read. Pressing Search submits the encoded field text, while an automatic search uses Core’s opening answers. On Android the worker sees the native raw fallback. A journey supplies the two editable date ends by name. A continued journey holds its system-generated open answer privately.
