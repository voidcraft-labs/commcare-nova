# Web Preview Engine

Preview reads a linked property when a screen, list search or a sort uses
it. A hidden tile field can still supply a sort key. A saved definition
left off both screens and out of search and ordering needs no related row.

Web Apps supplies `OK` for each relevant message when the worker submits. Android supplies it for a passive message when leaving the screen. A floating banner on Android is drawn above the questions while its trigger is hidden, so it keeps its answer. A visible confirmation box on Android starts with its stored string and gives `OK` when checked or a blank when cleared. Each answer participates in the ordinary relevance and validation cascade.

Client-side form preview running entirely from the in-memory blueprint, with no
XForm parsing. The non-writing authoring evaluator uses this same engine in a
bounded Node thread; it has no database or submission writer. Its observations
use the engine’s effective relevance through groups and repeats: an irrelevant
question is neither visible nor required and its old validation error does not
block the form. Computed hidden values remain inspectable with their field kind. Case-operation
answer bindings also apply effective relevance: excluded scalar reads are blank,
and excluded repeats have zero operation iterations. Retained input values are
not erased; they become available again when the question participates. Empty
nested scopes remain explicit so submission can distinguish them from stale input. Three subsystems own it: the XPath
evaluator, form engine, and preview UI. **Preview is part of valid by
construction.** Every XPath function, signature, path initializer, and instance
namespace Nova admits for a surface must execute faithfully in that surface's
Preview context and must emit faithfully to the owning CommCare runtime. The
capability tables keep independent runtime evidence, but they do not authorize
an authorable Preview subset. Adding an authorable capability therefore adds
its Preview implementation and its CommCare proof in the same change.

## Calculated case answers at submission

A case change can save the spelling a Hidden Value read from a case, even
when the destination property also accepts numeric answers. For a signed
form entry that uses such answers, Preview keeps the worker's applied edits,
repeat and screen actions, and readings of the clock or generated values.
A bounded form worker replays those actions over the signed opening's cases,
lookup rows, and completed Search responses. It checks the submitted
instance, including the type of each calculated value, before the case
transaction. Android's narrowed recalculation can keep the total each
repeat row saw when added. Web Apps can recalculate all rows on its next
request. The submission uses the state the chosen platform reaches.

`formWorkerHistory.ts::caseCalculationRoots` selects the numeric Hidden
Values a case change reads, the Hidden Values a property calculation uses
as numeric operands and any calculated Hidden Value that can return a
number or Boolean, even through a copy. It also includes a Hidden Value
saved as an untyped answer or used to supply saved metadata, even if
it can return only a date or text. A calculated calendar day read by
a case change, including a condition, needs replay when its year can
come from the calculation. Reading only today's date or the current
time, even through a copy, needs no extra history for the year.
Follow a copied day through intermediate date and time bindings. The
receiving bind decides whether the copy retains the clock, even when
the copy inherits its source's inferred type.
Each source is checked at most once for each of those uses.
Only a verified DateData may submit a year outside the usual four
digits. A Boolean and the text `0` can
both submit `0` while only the Boolean tests false. A Hidden Value copying
a generated case property can keep a number even when it stores text.
So can a copy through an unformatted case name, owner, target ID or link ID.
When a wildcard selects a child inside a group, the chosen answer also
supplies its class. Replay the copy even when it goes through another
Hidden Value. A wildcard used solely in a condition needs no such copy.
`rawCaseFacetSlot` distinguishes these values from calculated text such as
a trimmed name or the result of looking up a case by ID. A comparison
alone can need the replayed class. The number `0.0001` and the string `1.0E-4`
have the same submitted spelling. Only the number equals the numeric
literal `0.0001` in Core.
An exact case ID set when a form opens follows Core's `SetValueAction`.
Its text comes from the wrapped answer. An ID calculated in a repeat
keeps its answer type when another expression in the row reads it.
When a target or link selects a case by ID and type, Preview and App
Tests both need the worker's opening records. Core compares each ID
using the search value's type, then returns the matched ID as text.
A direct ID keeps the calculated spelling, even when a condition
selects a numeric Hidden Value for a link.
A number used solely in the condition of a calculation that always returns
text does not make its result numeric. Where **Save only if changed** also
reads the untyped answer's class, that class must match the replay too.

When a case change filters repeat rows, replay includes Hidden Values read
only inside the filter. Each candidate row supplies its own verified answer
class. Only `current()` reads the answers of the operation that requested the
filter. The operation can run from the root without supplying repeat answers
there, including when the repeat has no rows.

Advanced changes on one load share an update map. The last source for each
property and linked case path wins before relevance or **Save only if changed**
can omit it. Both the write and a later calculation use that source.
For a rename, follow the question the action names. A fixed text column can
give it a trimmed copy of the answer. When the action uses the answer itself,
the submission and a later calculation keep its spaces. Core trims the
name and owner in its local case.

For a Basic follow-up or close action that saves a Whole Number or Decimal as the
case name or an identifier, follow the exact question path for each
update. A direct answer compares numerically for **Save only if changed**.
Another action may use a trimmed text copy of that same question.

A raw case preload into a Hidden Value bound as Date and time uses
Core's `SetValueAction` cast. Resolve the supplied text in the worker's
zone, including when replaying it on a server in a different zone.
`DateUtils.parseTimeAndStore` moves the time and retains the supplied
calendar day across midnight. A Text answer keeps the entire spelling.
An authored starting value can already have an adjusted day on the wire.

## Unavailable inline choice answers

Formplayer resolves each selection when it builds the visible question tree.
On Web Apps, Preview and retained App Tests report the unavailable saved code
when its question becomes visible. The builder can inspect the source record,
edit the question or try another record. Android's ordinary widget checks each
offered choice that matches the saved value. On screen exit Preview saves those
choices in widget order, or saves an empty answer if none match. It leaves the
source record alone until the form submits a case change. Dynamic itemsets keep
their own rules. Core can reject a leading empty multiple-choice token earlier,
while applying a starting value. That refusal applies when the starting value
runs, including when a worker adds a repeat row.

The Web Apps radio, checkbox, and multiple-choice dropdown widgets send a
choice's first exact label match among the currently offered rows. Lookup
assignment, filtering, sorting and localized labels establish that order
before the widget encodes a worker interaction. Single-choice dropdowns,
search boxes and cycling buttons send positions. Android uses distinct
values even when labels match. Keep the saved codes and any preloaded answer
as authored when choosing how a new interaction is encoded.

Search checkboxes read the offered lookup rows and submit their checked values in displayed order. On Android, restoring an answer checks every row with that value, including repeated rows. On an open screen, Android redraws dropdowns when a picker changes. The checkboxes retain their original rows and check marks. Core can drop an unavailable checkbox answer in the meantime. The next checkbox change collects the marked rows in the original order. Web Apps indexes options by value, so duplicates share a control with the last label. It enumerates integer keys first. The Web Apps multiple-choice list and the checkbox field preserve their distinct controls.

When a destination includes worker profile records, a Project viewer’s device
restore can read the profile it would receive on first sync. Preview projects
that profile with the saved worker’s stable identity. Postgres checks the same
snapshot for a saved profile or profile history before including the projected
row. This lets Search and case reads see the profile without creating a case
through read-only access. The HQ-style Search server still reads persisted cases.

## Platforms

Preview plays one platform the app runs on at a time, Web Apps or Android.
`platform.ts::effectivePreviewPlatform(declared, chosen)` returns the platform
the author chose under **Runs on** while the app declares it, else Web Apps when
the app declares Web Apps, else Android; Preview, App Tests and
`evaluate_form` all call it, so the three never disagree. Web Apps is the
default for an app that runs on both: it changes the fewest behaviors an author
relies on and simulates no hardware. The choice is session state, never stored
and never in the URL (`lib/session/CLAUDE.md`); a choice the app no longer
declares derives away with no write.

`platform.ts::PREVIEW_PLATFORM_RULES` is the one rule table: every behavior that
differs by platform is one field of `PreviewPlatformRules` (where the app
opens, after-submit landings, entry points, a case list menu entry and its
detail, tile grouping, borders and alignment, search screen text and checks,
zero results, whether the Search screen offers Clear, whether the Search action launches on its own, `here()`'s spelling, form screens, recalculation, day-number
epoch, help, hints, labels, capture and more), each citing the CommCare reader
it plays. No other module under `lib/preview`, `components/preview`,
`lib/preview/app-tests` or the authoring evaluator compares a platform value:
each reads a field, or calls `platformUnavailableSentence` (the refusal for a
platform the app does not declare) or `engine/previewDevice.ts`'s
`serverPreviewDevice`, `withNavigationWidth` and `atNavigationWidth`. Three Android values no source
reading settles (Markwon's label rendering, a tile cell's vertical alignment,
and what a phone does with a form for a case it lacks) are each held by an
Android reader test over `targeted-preview-android-renders` that asserts what
the device does, so a change in Android's behavior fails the lane before
Preview's reading goes stale.

Labels render through `lib/references/LabelContent.tsx` (a question's, a
display label's and a section title with the platform's `labelMarkdown` rule),
hints by `rules.hint`, validation messages as plain text. In the running
preview a label's values are substituted into its text before the whole is
formatted (`engine/labelRefs.ts`), as Core does before Web Apps or Android
formats it (`FormEntryCaption.getSpecialFormQuestionText` →
`FormDef.fillTemplateString`), so formatting a case property, a lookup cell
or an answer holds shows as it does on a device (the proof lane's
`targeted-styled-value` holds that order on a device and in Web Apps'
`caption_markdown`); edit mode shows the template
with each value as its chip. Every label, hint, help text, choice and Search
subtitle renders through `PreviewMarkdown` with a required `rendering`, under
one policy whoever wrote the text (`lib/markdown.tsx::labelMarkdownOptions`):
a bare address is text, as on both runtimes; a link opens only a web address
(`lib/links/openableAddress.ts`, the link column's guard), any other scheme
drawing its words; and a picture is drawn only where its address is inside
the label (an image `data:` address Web Apps' renderer draws), a picture at
any other address drawing its description, so label text never makes the
builder's page request anything. That last is a difference from Web Apps,
which loads the picture, and the public docs state it. Core substitutes a
value holding `${n}` again, to a fixpoint over the form's outputs; Preview
makes one pass and shows such a value as written. A help text holding
`plainHelp`, or in a form holding `plainText`, follows `rules.plainHelp`.
A question's label and its other texts (`lib/domain/labelForms.ts`) reach the
running form through `labelPresentation.ts`: the extended text takes the
label's place on both platforms exactly where the label shows as typed (no
platform rule, since both read `getLongText()` where no markdown form is
present), the QR code takes the label image's place under `rules.labelQrCode`,
and the spoken text's speaker button shows where the label has no audio under
`rules.labelSpeech`. A label's inline video (`label_media.videoInline`) plays
in the media pane under `rules.labelInlineVideo`, in the place of the QR code
and the image alike, as Android's `MediaLayout.setAVT` orders them; Web Apps
shows none. Preview names the QR code and its text rather than drawing
a code, and the speaker button reads the text through the browser's speech.
The engine resolves each text's values into `FieldState.resolvedLabelTexts`.
A Text question with a number keypad follows `rules.numberKeypad`. Its
message answers only a typed answer the platform refused
(`FieldState.keypadRefused`); a starting value or a preloaded case value is
never checked against the keypad, as neither runtime checks one.
A question, group, repeat or section label whose owner holds `plainLabel`, or
whose form holds `plainText` (`lib/domain/plainText.ts::labelShowsAsTyped`),
writes no markdown form, and both runtimes show such a label as written, so
`LabelContent` renders its text with its line breaks kept and its references
as chips on both platforms, in edit mode too. A choice shown as typed the
same way follows `rules.plainChoice`: Web Apps formats every choice through its
markdown renderer anyway (`"markdown"`), Android shows it as written
(`"literal"`); edit mode shows it as written. A tag in a plain label is not
played: the Web Apps client draws it as sanitized HTML, and Preview renders no
author HTML anywhere, so the difference is stated by the `plain-text`
feature's note.

The device is an engine input beside the resolved identity, never part of it
(`engine/previewDevice.ts::PreviewDevice`: the platform, Android's install id,
the window width a navigation read measured on Web Apps, the worker language's
wire code). `previewSessionValues(identity, device)` merges the device's session
context values into the identity's: `deviceid` `Formplayer` on Web Apps and
`commcare_` with the install id on Android, `appversion` Formplayer's
`Formplayer Version: 2.64` or Android's version template, `drift` `0`,
`window_width` on Web Apps only and only when the navigation measured one, and
`applanguage` the worker language's wire code. The running shell installs the
device on the `EngineController` (`setPreviewDevice`; a platform change
restarts the entry, a language change rebuilds it with its answers), and every
Server Action that reads session values takes it as plain JSON; the server
parses it (`previewDeviceInput`) and checks it against the committed blueprint
(`previewAuthorization.ts::admitPreviewDevice`: an undeclared platform is
`platform-unavailable`, a language the app no longer holds
`language-unavailable`), so the SQL session bindings, the Search session and the
form's `commcaresession` cannot answer two ways. A journey or a check with no
browser window uses `serverPreviewDevice`, whose Web Apps window is 1280 wide.
An engine built without a device plays a Web Apps device with a fresh id.

Until the signed-in member's session resolves, the session is not yet the
worker's: `previewSessionValues(null, …)` carries `identityPending`
(`identity.ts::awaitsPreviewIdentity`), and nothing reads a worker key against
it, because it holds none and a device refuses a read of a key its worker
lacks. Every screen waits instead: a display condition is `pending`; the
engine provider holds every entry (`EngineController.setPreviewIdentityPending`)
and opens it when the worker arrives, and an entry refused as it opened opens
again when a different worker arrives; the Search screen's run state reads
nothing, draws no field and launches no automatic search (as it does while
the lookup data its opening reads loads), its Search action's
condition is undecided, so a list whose step that condition decides waits
(`caseListPhase.ts::caseListScreenStep`, as it does while the condition's
lookup tables load), and a form's search answers wait with the rest of their
world (`useSearchCsqlRuntime.ts::searchWorld`). After-submit links, and where
their targets land, read the session the entry ran in when it was submitted
(`FormScreen`'s `SubmittedContextSnapshot.identity`), and a route still
waiting on a target's lookup data is dropped once another worker runs
Preview (`afterSubmitRouting.ts::settleAfterSubmitRoute`), so no worker's
next screen lands on another's session. Only hydration renders without the worker: a screen
mounted afterwards reads the session in its first render
(`useSelectedPreviewIdentity.ts`). A screen reads data that can be refused
through `readPreviewScreen` and shows the refusal as its state, never as an
error leaving its render; a held refusal stands only while what it was judged
against is unchanged.

`FormEngine` reads its device's rules for three things. **Screens**:
`formScreens()` is the one page model the pager's successors, App Tests and
`evaluate_form` read; on Web Apps the whole form is one screen (`/data`), and
entering it enters every section, as Formplayer walks the whole form; on
Android a sectioned form is one screen per section and a form without sections
pages as Core's `FormEntryController.getQuestionPrompts` collects prompts, one
screen per group shown on one screen (`fieldList`) and one per question
outside one, inside every live repeat entry. Hidden values and Connect activities have no worker control. A page containing only those values is skipped, and their relevant data is still submitted. A screen's identity is its path.
**Recalculation**: a change cascades as Core cascades it on both platforms:
everything it reaches runs at the instances its own context names once
narrowed to the change (`TriggerDag.getCascadeWork`, Core
`FormDef.java::evaluateTriggerable` → `Triggerable.java::narrowContextBy`),
so an answer in one row runs that row's calculations alone, and a new row runs
what it triggers and roots in that row alone (`createNewRepeat`): each older
row keeps what a calculation reading a total outside the repeat gave when that
row was made. Web Apps opens every request (an answer, an add, a removal) with
a pass over every triggerable in dependency order (`FormEngine.beginRequest`,
`TriggerDag.getAllWork`), as Formplayer loads the session per request and Core
runs `initAllTriggerables` before the request's change, and `prepareSubmit`
runs one more pass before a submission validates; defaults and start-of-form
setvalues never re-run, so a calculate reading `now()`, `random()` or `uuid()`
changes after an unrelated answer, and the response that made rows shows them
narrowed while the next shows every row current. A worker-backed answer is
applied to the instance after that opening pass (`stagedValues`). Wording,
choices and validation run after the triggerables in every row the cascade
reaches, as Core evaluates them when it shows a question. Independent required
and relevance conditions run in bind order. Equivalent absolute conditions share
the first evaluation across their targets. At each dependency layer, installed
Web Apps runs conditions before calculations (`FormDef.readExternal` via
`CommCareConfigEngine.loadFormByXmlns`). Android Preview models a fresh
`FormLoaderTask` opening the XML in document order. A phone reopening the
cached definition can instead use the serialized order. Web Apps resolves
an answered choice against its list before checking the constraint, including
on Submit. The check precedes the answer's cascade. Blur and App Test
inspection keep the verdict for that answer even if rendering a warning
or another question created blank properties. Formplayer's Walker draws
relevant prompts in control order, including after a repeat insertion or
removal. For a case choice, Formplayer resolves the displayed position
before that walk. If the position now means a different case, Preview
keeps the worker's selection unconfirmed until the worker clears or
confirms it. A rebuild of the choices cannot confirm it for the worker.
This includes starting values at Submit. An explicit case selection
records the positions the worker saw, even when a preceding answer
is still updating the list. A held answer resolves to the first matching
row for each code.
Android waits to
read cases for a prompt until that control is relevant on the current screen
(`FormEntryController`, `FormEntryPrompt`). This includes questions revealed
by another answer on that screen and the enclosing group and repeat titles
that `QuestionsView` displays. Android prepares app inputs before the widget
draws its own wording. Re-entering an already displayed section for paging
does not draw it again. A retained App Test saves the entry before inspecting
validation on later pages, so those checks cannot seed the next answer.
Only Next and Submit keep the case reads from Android constraints and
warnings. Checks for the displayed state or for a changed answer are advisory.
On a required blank Android skips the constraint but still reads its warning
before showing the required message. On a field list Android probes shared
hints before constructing widgets.
On an edit it compares the surviving prompts before it rebuilds the app inputs.
The Android Add dialog resolves the title and
the invitation for the current number of entries (`FormEntryCaption.getRepeatText`).
Opening a case-backed dialog records its repeat path for replay even when the
worker declines. Other dialogs in the queue and the following question wait
until they open, including on the first page (`FormEntryActivityUIController`,
`EVENT_PROMPT_NEW_REPEAT`).
When a choice list removes an answer,
its dependent calculations settle before the next list decides whether to
keep its own answer. Signed replay evaluates each selected row's label,
value and sort expression in the same case tree.
Android keeps what earlier changes left.
**Day numbers**: below.

Hidden calculations retain their evaluated numeric and boolean types in the live
instance, entry checkpoints, and worker updates. UI/submission values remain text;
counts reading those nodes use Core's typed conversion without replaying calculations.
A calculated number is held as `Recalculate.wrapData` holds it
(`engine/answerCast.ts::setvalueText`): its `(int)` under a
whole-number bind, else its long where it is within a billionth of one, else
the double, and its text is that holding's (`3e9` is `3000000000`, `1e-10` is
`0`, `2e-9` is `2.0E-9`), never XPath's string of the double, so a Hidden Value
saved to a text property stores what a device submits.

The form and a Save to Case calculation share `numericAnswer.ts` for Whole
number and Decimal answers. A Decimal can carry exponent notation. A Text
answer used in arithmetic instead goes through `xpath/coerce.ts::toNumber`,
so the same exponent text yields NaN and an untyped case leaf is blank.
When the form trims a fixed column such as the external ID, its `replace`
converts that number to the string `NaN` before submitting it.

Calculated/default datetime answers retain the XPath Date's instant, including
hidden writers whose effective destination is datetime. Both synchronous and
worker evaluation use `engine/calculatedAnswer.ts::calculatedAnswer`; generic XPath string(Date)
remains date-only. This does not change event-history policy.

Finite numeric calculated/default answers for `single_select` and `multi_select`
use the shared `numericAnswerText` after unpacking in
`engine/calculatedAnswer.ts::calculatedAnswer`. Generic XPath string conversion remains unchanged.
When a form submits a multiple-choice answer, `selectAnswerTokens` splits it
on ordinary spaces, just as Core reads the selection. A nonbreaking space
inside a lookup value stays part of one choice, including in case updates.

The lookup choice check evaluates form expressions across workers without
assuming the server's time zone or locale. It supplies the `unknown` day-number
epoch and a `checkCaseConversion` callback. A numeric date conversion raises
`UnknownDayNumberEpochError` and the callback declines a device-dependent
case conversion on its actual input. Only the assignment that reaches the
conversion needs qualification. Live Preview uses a concrete epoch and
leaves the callback unset.
A reference with no relevant nodes cannot supply a position
(`XPathPositionFunc`). Both running a form and checking its rows see
`XPathEmptyPositionError` from the synchronous evaluator. A function
that rejects an argument reports `XPathFunctionArgumentError` or
`XPathFunctionRangeError`. The lookup checker can recognize that refusal
without treating failures reading the source as bad arguments.

`regex()` and `replace()` target Formplayer's OpenJDK 17 `Pattern` contract,
which is the one stable CommCare host runtime. TeaVM compiles the pinned
OpenJDK sources to static JavaScript under `xpath/vendor/`; this is not native
JavaScript `RegExp` and not WebAssembly. User-authored patterns run only in the
bounded XPath worker because Java backtracking can be expensive. The JDK 17
character-name table for `\N{name}` is a separate lazy chunk. The finite,
reviewed patterns Nova generates itself may use the synchronous allowlist in
`generatedJavaRosaFunctions.ts`. The host timeout is a CPU watchdog, not a wall
clock limit on JavaRosa semantics: a worker `sleep()` pauses it while its
worker-owned timer is pending and resumes a fresh watchdog window afterward.
That wait is Core's (`XPathSleepFunc.evalBody`: `FunctionUtils.toInt(ms).intValue()`
milliseconds, so at most 2,147,483,647, and a negative wait fails the
evaluation as `Thread.sleep` does), runs on a timer in the worker, never on
the page's thread, and ends when the author leaves the form, which cancels the
worker's request. A case list's filter and calculated sort are read in the
case store, not the worker: there `sleep()` gives its value without waiting
(`lib/case-store/sql/compileExpression.ts::compileSleep`), and the filter and
sort editors say that Preview does not pause where a phone does.
Cancellation terminates the worker generation out of band: a synchronously
backtracking Java Pattern call cannot consume an ordinary cancel message, so
settling its host Promise must never clear the only CPU bound while leaving the
worker alive.

`pow()` uses OpenJDK 17's portable fdlibm computation from that same generated
runtime. Java permits `Math.pow` implementations within one ulp, while TeaVM
normally lowers it to JavaScript `Math.pow`; V8 has produced adjacent doubles
across architectures. The explicit fdlibm path gives Preview one reproducible
result within JavaRosa's contract before OpenJDK 17 number-to-text formatting
sees it.

The provider owns that worker runtime through a re-armable `resume` / `suspend`
lifecycle. Effect cleanup terminates every worker and timer, but it never uses
the one-way terminal `dispose`: React Strict Mode replays cleanup and setup on
the same state-created controller in development, so the second setup must be
able to open a fresh generation.

A pending form activation retains its explicit search-answer snapshot while required case data loads or refreshes. Resuming that activation carries the same answers into `#search/` defaults.

Case-loading screens also wait for the selected record and its ancestor preloads
before starting an entry. Disabling input while those reads finish is insufficient:
one-time defaults and query-repeat membership must not run against absent context.
`useFormEngine` defers initial activation but owns its cleanup even when readiness
arrives later. An already active entry follows the rebuild/answer-retention
rules below during later context refreshes.

A date-range starting calculation is held as Core's query manager opens. Preview reads all the committed range defaults' lookup tables in one authorized Project snapshot. The server also evaluates the complete synchronous XPath expression in the worker's calendar, so a calculation using today can open on different dates for workers on opposite sides of midnight. An exceptional answer carries an HMAC of the committed field, app, Project, actor, worker, module, device and answer. Web Apps can submit either the original automatic answer or the projection its visible field encodes. Paging and a completed Search verify that held answer without consulting a later clock or lookup revision. Replacing either endpoint discards the receipt. The form and ordinary authoring surfaces expose dates and the worker's visible text. The internal continuation alone retains the receipt.

Search draft and submission commands live in `engine/searchRunState.ts`;
`hooks/useSearchInputRunState.ts` binds them to React. A standing search keeps
its submitted hidden values until the next submission or an authored hidden
input change. Prospective validation and the next submission resolve hidden
values against the latest identity and lookup data, even when authored input
shapes and visible defaults have not changed. Editing a draft preserves the
submitted map identity so it does not reload Results. The same applies
when refreshed starting values reach the same fields. Untouched prompts
take their new defaults and the worker keeps the current Results page.
An admitted draft command preserves its input Map identity when no foreign keys
need filtering. SearchInputForm uses that identity to recognize its own debounced
acknowledgement; cloning it could overwrite a newer local answer with an older echo.
When a data refresh interrupts the form's typing delay, the run keeps
the unsent edit in that same scope. The same applies when a menu of
forms covers Search before the typing delay ends. Holding the draft
leaves the submission in place. Web Apps history can replay a manual
search with the latest answers. A waiting screen holds the prior
submission and its identity until recovery reconciles the actual fields.
Checks from before the refresh can no longer post answers. A new worker,
platform or Preview session starts a new run even during the wait.

Each field change replaces Web Apps' opening response
(`query.js::notifyFieldChange`). `SearchRunState.responseReplaced` tracks
this separately from which answers changed. Ticking and unticking **Search
for blank** before the debounce fires sends Preview one unchanged draft,
but its next check uses the widget values. A fresh scope opens a new response.
A pending Search belongs to the answers, opening and worker data that it
checked. An edit or a new opening retires that check and makes Search
available again. A debounced acknowledgement of the same answers keeps
the check. When Clear runs a search, it checks the cleared widgets after
the parent resets its response. Results keeps a cleared hidden field
absent. Only a fresh opening supplies its starting value again. After a
failed Web Apps post, a table refresh restores the fields, errors and
required marks for that Search. Results keeps the last successful post.

The Search screen has its OWN worker runtime beside the form's. A runtime
admits one active worker scope `(entryKey, profile)` and retires the active
scope when a different one arrives, so routing a Search prompt's `required` /
`validation` evaluation through the form runtime would retire a form's world
every time a worker typed on the Search screen. The provider therefore creates
a second `createBrowserXPathRuntime` and hands it to the controller as
`searchXPathRuntime`; `engineController.ts::evaluateSearchScreenXPath` requests
under `search:<moduleUuid>` with the `search` profile and the instances the
device's query screen holds (`xpathInstances.ts::searchScreenXPathInstances`):
the session, the draft answers as `search-input:results`, and the lookup
fixtures under their suite ids. The running Search screen's `session/data` is
the map of its module's case list step (`entrySessionData.ts::caseListStepSession`:
the datums supplied before the module's own selection, a parent selection or a
copied root datum from the menu case map, the worker's record and a grouped
tile's companion evaluated over the device's cases). A query's runtime
values and the checks generated from them can read these datums. App Tests
use the same step for the check and the request, including a selection
made while entering a form. Starting values, hidden values, required
conditions, authored checks and Search action conditions have no datum
supplies (`lib/domain/expression/context.ts::slotContext`). The second
runtime is needed because a user-authored
`matches-pattern` runs ONLY in the worker (the JDK `Pattern` runtime is
worker-only; the synchronous JavaRosa function table returns `unsupported` for
a user pattern). `engine/searchInputConstraints.ts` is the split:
`searchInputConstraintErrors` is synchronous and leaves a pattern-bearing
constraint unjudged (the server action does the same, so the sync path never
guesses), and `searchInputConstraintErrorsOnDevice` awaits the worker for those
constraints through the `evaluateOnDevice` callback `CaseListScreen` supplies.
Both judge `required.when` and `validation.rule` with the sibling answers
bound, blank for the unanswered, exactly as Core does.

Both platforms construct the query manager before a worker can edit the
starting answers or an automatic Search can run. During construction,
`readSearchScreenConditionsAtOpen` runs each required condition and each
nonempty answer’s combined check in prompt order, including hidden values.
The check follows `promptValidationTests`, so an earlier false operand can
skip a pattern. A false result leaves the screen available. If evaluating a
pattern fails, the screen cannot open. `useSearchOpeningCheck` waits for the
Search worker and drops superseded results. Only an earlier answer a choice
uses can change the opening when another Search finishes. Recording a press
or Clear in the history keeps the current form mounted. The printed check
determines which restored cases and tables the worker receives.
On a Search-first return from registration there are no widgets. The
browser initializes the same manager once and runs the submission checks
through `beginSearchInputSubmission`. It waits for the worker only when
a check reaches a pattern, including a guard that reads an earlier menu
selection. An evaluation failure names the field. A failed requirement or
assertion stops the return before Preview sends the query.
The form evaluation worker runs the same checks for App Tests, fresh linked
form openings and `evaluate_form` calls that need only the starting answers.
A form that already holds completed Search answers keeps those answers.

Web Apps checks a nonblank answer in the order of the saved prompt.
An earlier failed check skips later checks, including any pattern they
would evaluate. A missing worker assignment reached in the XPath worker
keeps the same explanation as one reached in synchronous evaluation.

When a pattern chooses a Search clause, the prompt guard that protects its
inputs also needs the XPath worker. In Web Apps, `engine/searchInputValidation.ts`
defers that guard to the device evaluator. `searchCsqlRuntime.ts` requires the
device result before asking the store to filter cases. App Tests and the
server check of a selected record run the chosen branch in the same bounded
worker as the prompt checks. Keep the value's type until the expression
uses it. An unresolved branch still stops the read before SQL.
Both paths use `xpath/wirePatterns.ts`
to identify each pattern call by its position. Generated calls such as the
two replacements in `normalize-space` still run synchronously, including
Java's end anchor before a final line break. A branch that
skips the authored call can finish without the worker.

On Android, `QueryRequestActivity` calls `getRawQueryParams(false)` even
when a field check fails. The request still evaluates each generated
`_xpath_query` wrapper, including those for simple fields whose answers
cannot travel under the property key. A rejected row sends `match-none()`,
whether its check names a field or reads only worker data. Android stays
on Search with the answers intact. Direct property parameters can still
match the same text. `composeRuntimeFilter` continues to match successful
simple fields once. A missing device instance or a query Preview cannot
evaluate still stops the read.

A Search action beside a list can keep its submitted answers when an edit
changes how a field matches. `useSubmittedSearchDeviceValues` compares
`searchDeviceValuesSource` for these actions before showing Results and
repeats the device evaluation if the query changed. Refreshing case data
or changing a label preserves the same request. A form reading an earlier
Search keeps the request recorded for that submission. The server also
checks the current answer-only guards even when a browser sent an older
request without those guards. An authored check that needs the worker
can still leave an independent generated condition for the server to
check. On the device the first failed check ends that field's checks.
The Results read receives only this menu’s answers. When rechecking a
submission, it defers a check only if evaluation reaches a missing answer
instance that an earlier Search supplies on this route. A condition that
fails before reading the earlier answer still fails, as does an independent
generated guard. On the device a reached missing instance remains an error.
Each Search press takes a fresh snapshot of the submitted answers, even
when the draft is unchanged. Android stays on Search only for the specific
submission that found nothing. Ordinary rerenders retain that snapshot.

The Search screen waits for the device data its generated prompt checks
read before accepting a manual Search. `pendingSearchPromptData` inspects
the query's guards for fields the platform draws while the requested
snapshot is missing. Android draws hidden values as fields too. The
worker's groups, places and restored cases arrive together. Table rows
arrive through the lookup provider. A query that reads those fixtures
only to choose its results can open immediately. Its request waits in
`searchWorld`. A table used by another clause can still be loading when
an independent answer needs checking, so Preview can name its fixture by
table identity before the definitions arrive. If a date shift needs the
column type, Preview checks both possible server function names. They
share the same device arguments, even within a choice or a nested shift.
Only matching prompt checks survive this inspection. The actual request
still requires the column type.
`useSearchInputRunState` keeps a required guard table pending after a load
failure. The Search pane and Results then offer the lookup provider's
retry. An unrelated table failure leaves the prompt available.
An edited action waits for every table its new request reads before
caching the result. A retry with the same answers can then complete that
request. An already evaluated request keeps its original values.
Forms that read Search answers, form history and a return from registration
also wait for tables used only by the request when no recorded values
are available. They offer the same retry if those tables fail to load.

When a worker pattern selects a branch, it sees the original answer.
Only a direct numeric check on the selected branch applies the CSQL
spelling rules. A calculated number can use a text answer as an input.

The device-casedb readiness gate is committed in a layout effect. Descendant
form activation runs in passive effects, so the gate still arrives first, but
an interrupted or discarded render can never mutate the long-lived controller
with a snapshot or loading/error posture React did not commit.

An unsupported evaluation reached from a persisted document is an internal
invariant violation, never an ordinary historical-app state or a user repair
flow. Defensive containment must keep the Builder navigable, report the defect
through internal diagnostics, and avoid inventing a plausible result. That
backstop does not relax mutation admission, migration, or runtime parity: Nova
must continue supporting the stored expression or migrate it faithfully before
the old capability can be removed.

Value changes record `edited` synchronously, separately from blur's `touched`
validation state. Rebuilds preserve edited answers, including empty in-focus
values, without exposing validation before blur. Fields the person has left
alone still pick up new defaults. Same-entry rebuilds restore the full answer
world before reevaluation: existing repeat membership, query row attributes,
render identities, and the active section survive. Context recovery reruns
untouched defaults against those retained rows. Only pending section snapshots
recapture newly available context; consumed zero-row membership stays empty.
A language change retains all defaults as well as edited answers. This is
Nova context recovery, not a native repeat-insertion event. Rebuilds serialize
within the same entry, so a presentation refresh cannot discard a later
case-data recovery. A different worker is never a same-entry rebuild: it starts
the entry anew (`EngineController.setPreviewIdentity`). Edits arriving during initialization catch up through the
ordinary topology, field and worker reconciliation handlers before entry is
ready; they do not replay an old checkpoint over the newer schema. Blur records touched state synchronously
before queuing worker validation. A
same-entry rebuild may retire that validation revision, but its snapshot must
retain the answer the person just committed, including an intentionally cleared
value. Never defer the ownership mark until the validation Promise settles.

While a same-entry replacement initializes, the controller retains the last
settled runtime publication, its naming document, path/page queries and repeat
render identities. Runtime field, membership and tree hooks select narrowly
from that document with field/tree equality; an unrelated edit must not
invalidate every field. Releasing the hold selects the current document on
the runtime publication even when no further document mutation occurs.
The paging decision and page/step field projections read this same retained
document, so an admitted section wrap or unwrap cannot retire controls before
the replacement publishes its new topology.
In Preview mode, FormScreen keeps those controls mounted and inert until the
replacement has reconciled document edits and can publish its complete state.
Overlapping replacements retain the original settled presentation; they cannot
restore an unfinished candidate checkpoint. Runtime answer mutations refuse
during that window. Runtime readiness never makes the authoring canvas inert:
editing, including initial text focus, remains available while the background
engine rebuilds.
Deactivation, a different entry, explicit reset and runtime faults clear the
retained presentation, and retired initialization cannot revive it.

The `runtimeMessages.ts` platform catalog owns English/Spanish generic
required/type/constraint fallback messages, core worker navigation, live spoken
question/section/repeat positions and required markers, group/repeat controls,
datetime Date/Time names, and Nova-owned GPS address-search, wait/empty-state,
location guidance, browser-location failure and manual-coordinate copy.
Running-app menus, breadcrumb navigation, record lists and details also follow
the selected English/Spanish language. This includes filters, counts, selection,
paging, blank-value labels, loading and empty/error states. Authoring setup and
diagnostic guidance stay in English.

`WorkerDatePicker` shares selected-language calendar text and accessible
labels, placeholder and Clear across live forms and Search. The generic
`DatePicker` keeps English authoring defaults. Its display formatter receives the
canonical worker tag, retaining regional suffixes; DayPicker uses generic
English/Spanish labels and week layout. In Android Preview, the visible
DateTime picker shows an existing answer in the device’s time zone, to the
minute, or the current day and minute when the instance has no answer. The
form saves what the picker shows when the worker leaves the screen or saves
its form. A skipped question adds no clock value. The browser's empty clock
text is a local replacement draft for that screen visit. Blur keeps the
picker's current answer available, and leaving the screen discards the draft.
A language rerender adds no answer or draft reset. Restored entries refresh existing invalid-state messages in the
new presentation language without touching previously clean questions. Capture
invalid paths before constraint settlement so an already-shown required warning
on a blank answer cannot disappear during restoration; revalidate current values
and rules rather than restoring stale error strings. Ordinary input blur still
commits and normalizes values. Other worker
languages
use English platform copy. Invalid Submit and section Next/jump feedback both
retain the `reviewHighlightedQuestion` intent and render it in the selected worker
language, including after a same-entry language change. Authored and server error
text remains literal. Running as Web Apps, the location question is the map and
address search with no browser location, as Web Apps draws it; running as
Android, Record location's dialog watches the browser's position and shows its
accuracy in the worker language, and a browser that refuses its location keeps
the dialog open with Nova's line. A language change does not restart the watch
or change coordinate values. Google's map tiles, controls,
gestures, place names and resolved addresses retain Google's own language.
Clock formatting, record metadata,
media controls, other accessibility labels and diagnostics remain outside this
catalog; authored labels and custom validation continue through the app's
translation projection.

Read-only form and retained journey presentations use the same catalog for
repeat-instance headings and unnamed-question fallbacks. Pass the resolved
engine language to the presentation projection; an omitted or unconfigured
selection follows the engine's existing language resolution.

Custom validation wording uses the existing localized invalid-answer message
when its resolved wording is empty or a typed reference names several live
answers. Only the dedicated scalar-cardinality error or the worker's exact
evaluation/nodeset-cardinality reason enters this constraint-message policy.
Validation rules, ordinary labels/hints/help/choices, invalid paths, unsupported
functions, cancellation and all other runtime failures retain their normal
containment. This chooses no repeated row and joins no values; native
plain/Markdown constraint emission applies the same precise count guard, while
original media remains unchanged.

`useFormEngine` compares case-preload maps by their type/property/value content
before rebuilding. A list row and the later full case read may be separate Map
instances with identical values; that cold arrival must retain open controls,
focus and browser-local drafts. Changed values or ancestor additions still
rebuild the same entry, and confirmed scope changes still activate a new entry.
A selected record's complete required preload must be available before a fresh
entry accepts answers; an identical follow-up raw-row read may remain pending. The
form remains visible, but its controls are inert until the binding and engine are
ready; returning from a linked form must not expose a temporary blank preload.
A missing selected record is a terminal unavailable state with a route back to
record selection, never an indefinite loading or submission status.

Every displayed prose slot contributes answer dependencies, including help,
inline choice labels and validation messages. A question displaying its own
answer refreshes on input without adding a self dependency to the calculation
graph. Validation messages resolve their typed references when the rule fails.

A document topology edit refreshes the main instance template alongside the DAG.
Renames move answer keys first, then replace template metadata without reseeding
answers or repeat counts; worker snapshots must describe the same current paths
as printed references.

Each controller revision owns one worker evaluation world. Its first request
copies the main structure plus the engine-lifetime secondary snapshots; later
expressions reuse that world and carry changed main-instance scalar
values and their expression-local context. No request carries hashtag values,
because no printed source holds a hashtag. A topology change reinitializes the
world. Repeat cardinality participates explicitly in that topology signature;
a zero-row bound repeat retains one dormant template subtree whose value keys
alone cannot distinguish it from a live row. Never restore recursive
per-expression instance snapshots: a form with many expressions over a large
casedb/fixture set must not clone that entire world once per expression.

Case and worker reads cross that worker boundary as the wire's own casedb walk
over the frozen snapshot: printed text the evaluator parses like any other,
never a value resolved before evaluation. They remain nodesets until the
evaluator applies JavaRosa coercion, so `count()`, `boolean()`, and other
node-aware functions observe the same identity and cardinality the device does.
A worker read prints a string literal of the identity's usercase value only
when the snapshot holds no `commcare-user` row for the worker
(`engine/workerExpressionBindings.ts::previewWorkerPropertyBinding`).

The casedb projection separates schema from cardinality. An absent property
or index identifier has a valid path and starts with zero nodes. A direct
scalar read such as `flag = 'yes'` inside a case predicate asks Core for
the child at position zero. Core caches one blank child on that case
(`XPathLazyNodeset.unpack`, `StorageBackedChildElement.getChild` and
`CaseChildElement`). A later `count(.../flag)` sees one node. A count alone
or a scalar path that includes a predicate expands the existing nodes and
leaves a missing child absent. Preview applies this rule to direct case
properties. Index lookups can be satisfied by Core's storage index without
reading a child. A blank property never changes a stored row or creates a case.
Web Apps starts with a fresh case tree on each Formplayer request, including
submission. Android retains the tree while the form stays open. Worker
protocol 16 reports a Search calculation that passed the replay limit.
It keeps the blanks introduced in version 14, identified by restore
position and property name, and version 15's distinction between missing
session choices and missing worker information.
The engine supplies them again when a worker revision or a repeat rebuilds
the world. Even when a warning falls back after an evaluation error, replay
needs the case reads and random draws consumed before the error.
An Android App Test also carries them across turns of that same
entry in its server-owned checkpoint. Signed replay and the non-writing evaluator use the same request
boundaries. Each case reaches all its predicates before the next case starts.
Equality and arithmetic read the left scalar before evaluating the right
side. Ordered comparisons evaluate both sides before reading their scalars.
This includes the guards in `if` and `cond`. When either function returns a
case path, the predicates wait until the comparison reads that path. With
two paths the comparison unpacks the left before expanding the right.
Function arguments can carry unevaluated paths. A later argument can count
nodes before the function unpacks its first argument. Each matched case
supplies its projected value before evaluation advances to the next row.
Device reads trim element text using Core’s Java boundary-space rule. A numeric Decimal value reads as the text the untyped case update
saved. Core saves a whole seven as `7` and a fraction as its Java decimal text.
A retained string such as `007.0` reads verbatim. Index `@case_type` comes from the
type captured on the stored edge, not the target case's current type.
The device snapshot carries the stored schema's property types for every row
case type, including a type retired from the current blueprint. Stored types
win property by property while a blueprint retype awaits schema healing;
active materializable declarations fill properties absent from the stored
catalog. This prevents existing decimal/date JSON from silently changing XPath
text during either window. For an unassigned dependency HQ restores its last modifying worker as the owner. The restored owner supplies both the owner attribute and the `userid` child. A later value restored under `userid` replaces the same device entry. A saved dynamic property named `case-id` exposes the record ID in the device tree. Without that property the child starts absent.

The casedb load signal is structural:
`engine/expressionCaseReads.ts::expressionReadsCaseDatabase` loads the device
snapshot when a slot's tree holds a casedb `cases` query, a `project`, a
relation, a `form-case`, `prop`, `case-index`, `case-row-type` or
`owner-location-at-level` read, a worker-record `#user/` read, the
`usercase_id` or grouped-tile companion session datum (both evaluated over the
casedb when the entry begins), or a `repeat-row` of a query-bound repeat;
`useCaseDatabaseSnapshot.tsx` also loads it when a menu display condition reads
case data. A claim is a case row the worker's restore holds, so the snapshot
holds the claimed cases with no list of claims beside it. Typed case and worker references in prose labels,
hints, help and inline choices also require that snapshot, even when no XPath
slot reads a case. The scan uses the prose slot registry and typed parts;
literal hashtag text and answer-only references do not trigger a case load.
Query-bound repeats preserve each selected
node's lexical value across the worker boundary and seed it as the flattened
Preview row's `@id` (plus the zero-based model-iteration `@index`) before child
calculations run. Keeping only nodeset cardinality breaks the canonical
`current()/../@id` expression even though the repeat appears to have the right
number of rows. A scalar ids result follows Core's `DataUtil.splitOnSpaces`
exactly: only U+0020 runs separate ids, a leading empty id survives, and
trailing empty ids do not.

The structural world includes nodes the emitted form supplies even when Nova
has no value for them. The main `/data` root exposes the same `uiVersion`,
`version`, and `name` attributes as the XForm; `name` is the form's name in the
default language (`lib/domain/formWireName.ts::formWireName`). Preview's `version`
stays `1`: a submission's version is each export path's own counter (HQ's
form version on an HQ build, the app's sequence in a local archive), the
client engine also runs documents with unsaved edits, which have no
sequence, and a stored app test would change with every unrelated edit. The
`commcaresession/session/context` template uses the complete Core namespace,
including `drift`, `window_width`, and `applanguage`; an unavailable value is
an absent node, not an unknown path. `session/data` holds the entry's datums
(`engine/entrySessionData.ts::entrySessionData`), each valued as Core values it
when the session reaches it: a selection from the menu's case map; a `uuid()`
datum minted from the entry key by
`lib/domain/entryCaseIdentity.ts::entryDatumCaseId`, keyed by the case it names
(`new-case`, `new-child-case:<type>`) or, for a datum that names no case Nova
creates, `placeholder:<datum id>`; and `usercase_id` and `<datum>_parent_ids`,
evaluated over the entry's casedb snapshot. A datum Preview has no value for (a
several-case selection, which the batch form reads through its selected-cases
instance, or an inline search's query datum) is absent and reads blank, and an
unsaved app mints no ids. A registration form's read of its own case id reads
the `new-case` value, and the submission creates the case with that id.

Raw answer writes commit synchronously and remain in `pendingValuePaths` until
some current revision settles their cascade. Every successor revision first
reconciles those paths, so blur, validation, repeat changes, and submit cannot
retire an answer calculation and then observe stale state. User-controlled
repeats start empty. Their authored template is held separately from live rows. Removing the last entry returns the first invitation, clears its answers and releases its capture slots. Add/remove revisions are atomic within an entry: later browser events
queue behind topology mutation, defaults/cascade, and compaction publication.
Navigation may still retire the whole entry and discard its engine.

Home ends the current running task. It clears selected parent records, the current
Form/Details target, and transient search context while retaining the chosen worker,
actor authorization, and a claim stays, because it is a case row that outlives the task as HQ's does. Reopening a related-record history therefore offers its
parent selection again, matching isolated app-test Home. Moving within a parent
menu still retains the parent needed by its children. Home also starts a new
task of the session, and the session keeps, for every history entry it
showed, the selections it was shown with (`lib/routing/previewEntryRecords.ts`,
in memory, never in the entry's state), so on Web Apps the browser's Back (or Forward) shows the popped
entry with them wherever the session holds others, past Home (taking up the
entry's task again) and within one task (an entry shown before a crumb let a
case go, or before a later list chose another case), as Web Apps' address
carries `selections` that Formplayer replays on every request
(`CloudcareUrl`, `router.js::listMenus`,
`MenuSessionRunnerService.advanceSessionWithSelections`); Android has no
address, and shows the session as it stands
(`lib/routing/previewSelectionsHistory.ts`, `rules.poppedEntrySelections`).
A pending picker on a form link has its own history entry. Back restores
its signed opening even when the form normally needs no signature. The
worker can choose again without replaying the link.

A form's entry is where the builder's address and Web Apps' part. Web Apps
writes the form session onto the form's address as the form opens
(`menus/controller.js::selectMenu` sets `urlObject.sessionId` from the
response's `session_id`, replacing the entry), and a request that names one
is not app navigation: Formplayer drops its last selection and shows the
screen before the form, on the form's address, without the form
(`MenuSessionRunnerService.advanceSessionWithSelections`, `nonAppNav`). So in
Web Apps, Back or Forward onto a form's address, a refresh of it included,
shows the menu that listed the form, or the list holding a form chosen before
its case. Preview's address is the builder's (`lib/routing/CLAUDE.md`): the
entry names the form for edit and Preview alike, so showing another screen
there would leave the address naming what is not on show, and rewriting the
entry would take the form out of the author's own history and out of a flip
to edit mode. Preview keeps the builder's contract: Back or Forward onto a
form's entry opens that form as a new entry, with the entry's selections, so
no answer of the earlier entry survives, as none survives in Web Apps; its Go
back reaches the screen Web Apps would have shown.

While Preview plays Android, the browser's Back and Forward walk the
builder's entries and replay nothing: a phone keeps no address, so an entry
shows its screen with the session as it stands (`poppedEntrySelections:
"session"`), a search on its path runs with the answers its own step ran with
(`searchReplay: "own-answers"`), and a form's entry opens the form. The
trail's Go back is a step of the browser's history too, except on the module
list, where it shows the phone's home screen (`BreadcrumbStrip`'s
`backToDeviceHome`). What Android's own Back does, `CommCareSession.stepBack`,
is each screen's in-app Back (`navigate.stepBackTo`,
`moduleScreenNavigation.ts::previewParentCaseStepBack`), which the source
shows no defect in, so it stays as it is.

What Submit offers is one pure decision, `submitOffer.ts::previewSubmitOffer`
over the form's state: `offered`; `busy` (its own submission, or Clear form
from the press until the fresh entry's key arrives); `waiting` (the entry
opening or rebuilding, device case data refreshing, the selected record
binding, a repeat settling, an access check); `unavailable` (case data that
failed to refresh, no edit access); or `fault` (a form the document holds
that names nowhere to go after submit, which `effectivePostSubmit` never
gives: the screen shows its fault state and reports it once). `FormScreen`
disables Submit exactly where the offer is not `offered` and says why under
it, and `handleSubmit` reads the same offer from the entry store and the
session at the press, so a press that does nothing only ever meets a Submit
that already shows it cannot. A taken press is busy from the press, through
the save barrier, until it settles; a press that goes stale on the way (the
worker moved, the entry or access changed) settles back to idle and writes
nothing. So a change to the form under a running press (its entry rebuilding,
its case data refreshing or failing, its record binding, a repeat settling)
outranks the press in the offer, and the line under Submit names that change
rather than a submission that will not finish.

A required device-case database refresh pauses an existing entry without retiring
its answers, query membership or attachment entry key. New input, validation and
submission are refused until data is ready; the latest snapshot rebuilds the same
entry from its checkpoint. Cold activation still waits for real data. Deactivation
on navigation, worker replacement, confirmed app/Project change or access
revocation remains terminal and discards the old entry. A rebuilt runtime may
remount question controls; this does not claim preservation of focus or an open
native picker through a whole-database refresh.

The controller's asynchronous form and section validation return a completed
answer judgment or an unavailable/retired result. A completed judgment owns the
initiating engine, entry, lifecycle generation, device-resource state, document,
rebuild queue and worker revision. Consumers recheck that exact completion at
their continuation boundary; they never infer an invalid answer from readiness
or a later field snapshot. Only a current completed invalid judgment announces
and focuses its captured question. A refresh or replacement retires the original
Submit/Next/jump press without a write or automatic replay. Answers survive a
same-entry refresh, and a fresh press starts a fresh validation. The pure
FormEngine and non-writing form evaluator retain their boolean validation APIs.

Running navigation preserves the requested leaf across parent-case selection.
A direct Form or Results record that needs one or more case parents first visits
those selectors in the order the app requests, then replaces the selector with that exact
original location. A selector is entered at its case list
(`screenProjection.ts::parentCaseSelectorLocation`), never at its menu, so a
selector whose forms show in the menu above, which has no screen of its own,
still chooses its case; a selector that needs a parent case of its own enters
through its module screen (`previewRunningScreenForLocation` keeps it). Selector
URLs are replace-driven and their ephemeral request clears on cancel, browser
Back, or any location other than the selector's case list. Menu nesting never
implies case ancestry: the required selector comes from `Module.parentCaseModuleUuid`
and may be a structurally unrelated module. Once selected, a direct same-type
child Form binds the exact inherited menu case; a different-type submenu opens its own case list. An explicit case selector
constrains that list to the cases linked to the chosen parent. Direct Results records are checked against that same
parent before their detail is shown.

A menu asks for its parent case before it lists its screen only where Core
does: `engine/parentCaseSelection.ts::previewParentCaseBeforeMenu` replays
`CommCareSession.getNeededData` over the datums the suite prints
(`engine/menuDatumReplay.ts`, which `caseListEntryListing.ts` shares), and a
menu that also lists an entry asking for no case (a registration or a survey
beside a follow-up) lists its forms first and asks for the parent after a
form's command, as `MenuActivity` and Formplayer's menu screen both do. Home's
module tile and a menu's submenu tile choose through one rule,
`components/preview/screens/moduleScreenNavigation.ts::choosePreviewMenuTile`,
which lets the case target go before it routes. The module screen starts the
selection at its own URL only where the menu asks first, and at every leaf of
it whose entry chooses the parent (`previewModuleAsksParentCase`, and
`previewLeafAsksParentCase`, which `usePreviewScreenForLocation`'s admission
reads, so a survey of such a menu opens with no case); cancelling a parent
asked for after a form's command returns to that menu, as
`CommCareSession.stepBack` pops the form's command and stops where the session
asks for one. A parent's list goes on at the row unless the datum it chooses
for names a details screen (`previewParentCaseListHasDetails`, read by
`CaseListScreen` for a parent request): Formplayer's `hasDetails` reads the
needed datum's long detail (`EntityListResponse`, `EntityScreen.getLongDetail`),
the Web Apps client's row selects at once without one
(`menus/views.js::CaseView.rowClick`), and Android's `EntitySelectActivity`
returns the row in `mNoDetailMode`, one rule on both platforms. A basic
entry's parent datum names none, whatever the parent's own list shows; an
advanced entry's parent load keeps its list's where an open action indexes
it (`formLinkProjection.ts::advancedEntrySessionDatums`). A case the parent's
list's address names (`/cases/{caseId}`) follows the same rule
(`caseSelectionNavigation.ts::caseSelectionRouteCaseAction`): where the row
goes on, the case goes on once it loads and its details never show. Back
from a later selector's list of a chain of parents (a village, then its
household, for a member's menu) returns to the earlier selector's list with
its case let go, as `CommCareSession.stepBack` pops the datum just collected
(`moduleScreenNavigation.ts::previewParentCaseStepBack`); from the first it
cancels the request. A submenu of its parent case's own case-first menu
asks for no parent: the wire aligns its parent datum with the menu above
(`add_parent_datums`), which collected it, and Preview reads that menu's
selection; a submenu under another menu of the parent's case type is
refused (`CASE_PARENT_SELECTION_CONFLICT`), so the alignment never hands a
menu a parent case Preview would ask for again
(`engine/__tests__/parentCaseSelection.test.ts`). App Tests walk the same
rules (`app-tests/navigation.ts`). `MenuScreensRuntimeTest`'s pinned-tile
walks hold both to Core (a step's `confirms`, and a menu's command reaching
its menu).

## First-class date type in the XPath evaluator

XPath values include a `XPathDate` alongside string/number/boolean. It holds its local calendar date (`calendarDays`) and, for a date and time, its instant (`timeMilliseconds`). `today()` returns a date, so `today() + 1` yields tomorrow, not `NaN`. CommCare's arithmetic converts dates to day numbers, and Preview's day number is Core's: `xpath/coreDays.ts::coreDaysSinceEpoch` and `coreDateAdd` compute it from the browser's zone as `DateUtils.daysSinceEpoch` and `dateAdd` do (the device-zone midnight of 1 January 1970, fixed 24-hour days, half-day rounding). The zone's offset is Java's, never the browser's own: `java.util.TimeZone` keeps a zone's history only from 1900-01-01T00:00Z and reads every earlier instant at the zone's current standard offset, so `lib/domain/javaZoneOffset.ts::javaZoneOffsetMs` gives the IANA offset from that instant on and the standard offset before it, and every Preview zone field (`coreDays.ts`, `instantDatetimeValue`, `format-date`'s `%Z`, a setvalue cast's clock, the offset a setvalue's uncast stamps, `string()` of a Date's zone name) reads through it rather than `Date`'s local getters, which follow the IANA history back into local mean time. Kiritimati's +14:00 before 1900 counts one day less there as well, and its clock steps back a day at the cutoff. That is a day off the calendar in `Pacific/Apia`, `Pacific/Enderbury`, `Pacific/Fakaofo`, `Pacific/Kiritimati` and `Pacific/Kwajalein`, as it is on a device. Numeric coercion of a date (`toNumeric`) and `date(<number>)` use it, `date(<number>)` truncating the number toward zero as Core's `toInt` does; a direct date in `toDouble` keeps its fractional days (`DateUtils.fractionalDaysSinceEpoch`, the wall clock), and `toISOString` keeps the calendar date, printed as `DateUtils.formatDate` prints it (the year unpadded). Calendar fields are Java's, `GregorianCalendar`'s: Julian before 1582-10-15 and Gregorian from it, both when fields become a day (`coreDays.ts::javaCalendarDays`, a date in the cutover's gap read as Julian) and when a day is read as fields (`javaCalendarDate`, the year counted in its era), so `format-date`, `format-date-for-calendar` and string coercion all print what Core prints. Core's `DateUtils.roundDate` is not the identity, and Preview runs it wherever Core does (`coreDays.ts::coreRoundDay`: every `daysSinceEpoch`, `dateAdd`, `date()` of a Date, a node's date in `format-date`, a calculated date): it reads `YEAR` without its era and sets it on an AD calendar, so a day before AD 1 folds to the AD date with the same fields (`number(date('0000-06-15'))` counts AD 1 June 15), and its proleptic Gregorian date check refuses a Julian February 29 in a year such as 100 or 1500. That refusal is Java's null: `date()` returns it as `runtimeValues.ts::XPathCoreNull`, which `coalesce` skips, `format-date` of a number or a node reads as no date, and every other read refuses (`types.ts::CoreUnroundableDateError`), as each read on a device throws. Day numbers are integer arithmetic on days, so every `int` Core accepts in `date(<number>)` has its date, past the range of a JavaScript `Date`; before 1900 a zone's offset is constant, so the far past is exact, and beyond the range's future edge the offset is the one at that edge (its final rule), which no zone's rounded day can tell apart. A date-and-time text beyond that range still has no instant in Preview and reads as no date. `date()` rounds a date and time to its local date whether it arrives directly or through a node (`coerce.ts::toDateRounding`, Core's `FunctionUtils.toDate`: a parsed string keeps its clock, `''` and NaN pass through). `format-date` and `format-date-for-calendar` keep a direct date's clock and round a node's (`expandDateSafe`), so `format-date(/data/dt, '%H')` is `00`, as on a device, and a blank node formats as `''`. `coerce.ts::toDate` keeps its name for the callers that read stored text and must not round. A datetime answer is read by the offset its canonical storage text carries, never re-resolved from wall time. A time answer reads as its wall clock with no zone, as Core's `TimeData.uncast` gives it (`engine/dataInstance.ts::answerXPathValue`); a newly submitted time keeps that bare clock in case storage. A wall clock resolves as Java's `Calendar` resolves it (`coreDays.ts::javaWallInstant`): a repeated hour takes its later occurrence and a skipped one moves forward by the gap. `DateTimeData.uncast` stamps a date and time with `TimeZone.getOffset` of its local day (`coreDays.ts::javaOffsetMsOnDay`), which reads the day's midnight less the zone's raw offset as an instant and never resolves the wall clock, so Kiritimati's 1900-01-01 stamps +14 though its midnight there reads -10:29:20. A calculated date is held as the node's runtime value: a datetime bind keeps the instant, any other bind its date. The engine reads an answer by Core's type for its bind (a Hidden Value by its writer destination), never by its field kind alone. The day number's epoch is the platform's (`coreDays.ts::DayNumberEpoch`), and it travels with each evaluation (`EvalContext.dayNumberEpoch`, read once per call site through `types.ts::dayNumberEpochOf`; the worker request carries it; an evaluation that awaits never reads one another left behind): on Android the device-zone midnight above; on Web Apps UTC's 1970 midnight, since Formplayer's `DateUtils.EPOCH_TIME` is computed in its JVM's `Etc/UTC` before the browser's zone is set per request, so a day number is the browser-zone midnight counted from UTC's in fixed days with half-day rounding, one less in zones more than twelve hours ahead of UTC and one more at exactly twelve behind, and `toDouble` of a direct date is its instant in days. `date(<number>)` stays on the browser's local midnight on both, as Formplayer's `date(n)` builds its epoch per call. Every evaluation, synchronous or asynchronous, shares one parse cache per JavaScript realm (`evaluator.ts::parseAdmittedXPath`, 2,048 entries, keyed by the exact source). `lib/preview/xpath/__tests__/coreDateParity.test.ts` holds these rules to the fixture `proof/native/core/CoreDateParityRuntimeTest.java` holds Core to, in four device zones. Compatible typed emitters add the required wire coercion themselves. The experimental raw-XPath transpiler is not a production boundary and Preview must never assume that it ran.

Always use the shared XPath-to-string helper when stringifying results. Native `String()` on a date value gives `[object Object]`.
Core's ordinary date text has an unpadded year. For `format-date`,
`%Y` pads to at least four digits and `%y` drops the first two of those
digits, even when day arithmetic produces a five-digit year.

## Two `Child` / `Descendant` node types in the grammar

The Lezer grammar emits TWO distinct `Child` node types (one from the root-step rule, one from the expression rule) and likewise two `Descendant` types. `one('Child')` only finds the first. The evaluator uses `many('Child')` plus a `Set` / `.has()` check to catch both.

## Form engine lifecycle rules

A form with explicit opening choices visits each entry datum in wire order,
and so does a form that keeps its menu's choices where one of its datums
opens its single match automatically (`entrySessionData.ts::entryWalksChoices`,
`Module.autoSelectSingle` on an advanced menu's list, which the ordinary case
list never does on its own), unless the running session already bound its
case (a case-first menu, a link). Such a form's own choices are its derived
ones (`formCaseSelections`), walked only where the caller passes
`entryChoices`, and a derived choice the session already holds a case for is
that case.

The original form supplies each Save to Case type assignment. Read
the placement and update leaves before a shared entry supplies another
case or an answer becomes irrelevant. A saved close without an update
keeps the opened type. A close with an update can replace it.
A link can reach an earlier create whose type change was skipped.
Include that case type when resolving the target, after determining
the original block's type assignments. A hidden answer cannot turn a
property update into an implicit type change.

Preview and App Tests share `operationNeedsOpeningRecords`. Its
`linkReadsOpeningCases` check keeps the signed opening for typed
connections even when a Text answer supplies the entire ID. A case
added later cannot turn a miss into a match. The shared update of a
several-case form uses an unguarded lookup even when the saved change
predates the explicit lookup marker. A shared update with only links
also writes the original form's case type.

An Advanced form's local list follows the parent named on its choice.
That list can open its only match automatically. Standalone Search has
its own Details setting and waits for the worker to choose. A return
to the local list restores the parent restriction. Use `hasSubmitted`
to distinguish that list from a blank Search. If Web Apps rejects a
Search choice, clear this step’s search on the current history entry
and in the session. Reopen on prompts or on a fresh default search
according to the menu. Other menus keep their own searches.

For a shared entry's manual choice, Android keeps an ID returned by a
standalone Search or supplied by an automatic form link. Web Apps checks
the original list again. A Search choice has to match the signed step,
the submitted Search, the returned rows and the worker's restore. Keep
earlier rows and answers intact when a claim adds a newly restored case.
For a calculated Search answer, keep the device clock and random
readings with the private submission. At selection, replay only these
inputs in the worker's time zone. Re-evaluate the expression and its
references, check the complete submission, and run the Results query
against the worker's current access. The extra readings never become
Search fields, query parameters or answers a form can read. Clear drops
them. A calculation returning an empty string can still have read the clock.
When a Web Apps link opens a record, use the worker's day for the
initial case ID, case type and owner checks, the Search that follows
and any visibility checks before or after the claim. The initial check
can send the worker back to the list before the full Search runs.
On a later edit, a retained device reading belongs to its original
Search prompt. Renaming that prompt can require a fresh Search.
Renaming the menu or the form keeps the original answers.
Check each answer against the keys the prompt still accepts. A removed
blank checkbox or a range replaced with a single field requires a fresh
Search. Only an automatic Search can retain the address picker's value.
An automatic link can bypass the Android list only when this device's
journal proves which ID supplied the choice. Use the menu from the
signed opening, or a unique route if the receipt has none. A survey or
registration can receive a named selection without an own case.
An explicit link can copy an entire ID, including a copy wrapped in
`string()`. Matching the result of a literal or a partial ID is insufficient.
For a Basic list with parents, bind each supplied choice to its position
in the signed path and verify the parent indices.

For a child, use the ID from the verified entry point or derive it
from the entry key and the exact session datum. The receipt must show
that its create ran or that a Save to Case block created the child
using that datum. A skipped child action can still supply the ID.
A condition can read an allocated ID even if no create used it.
When every link condition depends only on submitted IDs and stable operations,
replay the projected conditions, including Otherwise. An empty dispatch
can uncover a pending Android form. Walk the journal back from its tip,
matching each intervening submission to the form and cases the popped
frame supplied. For a registration or child case, check the receiving
form’s own allocation in its receipt. Bind the receiving entry to the
source entry and link, so that reopening the same form with a fresh
allocation drops the pending frames. A generated ID proves that step
of the path even when the child create was skipped. It cannot stand in
for a selected case or prove an arbitrary calculation. An unknown
dispatch, changed path or stale tip cannot
revive an earlier choice. Previous and a parent menu without any frame
steps push nothing, so an earlier link can run immediately. An explicit
return to the first menu still pushes its frame. When Otherwise returns to Previous,
verify that the fallback ran before reusing the menu choice or earlier
choices from the signed opening. A current worker value or a fresh
restore cannot stand in for the value when the form was submitted.
An ambiguous source or route retains the list checks. The opening pins
the actual type of each primary ID. No other restored row can replace it.
An Android link can carry a case the first menu offers as an additional
type. When that form makes no change to the case, use its opening row
to identify the type. A receiving menu that normally lists only another
type needs a signed opening even for a form with no preloads.
When a worker picks a sibling form after Previous on Android, check
its display condition against the selected case in the saved snapshot.
Rebuild Previous on the menu that listed the command. A shortcut can
list another menu's forms and use their configured picker. Check the
route in the receipt separately from the menu that provided the list.
For a shared named choice use the exact selection in the signed opening.
A survey can have one without a primary case. A registration's new
case cannot stand in for the choice the worker made before the command.
The menu must already supply the case the condition reads. A later
question or case picker cannot supply it early.
Read the frame's steps to distinguish a Home screen that keeps its
selection from a fresh Home. The menu that supplied the choice, a
menu that lists its forms and a child that inherits it can be distinct.
Verify the actual route, including the first-menu supplier when one is
present. A list's Register button can also install a return to the case
the form created. Sign the list at launch and check its return against
the submission. The same form opened outside the list has no such return.

Web Apps checks a supplied case against the destination list in the
worker's time zone. A survey or a parent list can supply that choice
even when the submitting form's own case is different or absent.
The scalar source datum in the submitted session must supply the ID
that reached the destination. A literal with the same text cannot
identify the picker.

An entry that reads case or lookup values keeps its authorized opening projection through the running form. The signed manifest binds the app, Project, signed-in member and session, effective worker and persona, device, preview run, physical route, form, entry and committed revision. Manual choices and automatic values are ordered by their supplying identities. An initial case-form opening checks the ordered bound and parent selection counts before loading lookup rows or the worker's case snapshot. SQL evaluates case expressions and finds indexed destinations in that view, then verifies the current target's type and worker access under its write lock. Returning to an in-memory checkpoint uses its original entry. A full page reload starts a new preview session and device. Nova has no persisted worker-form draft. Durable submission receipts survive the entry and answer identical retries before the old data is consulted.

The signed opening of a form that reads Search keeps the completed Search receipt or the query manager's starting and hidden answers. Submission reads only the Search receipts that signed opening names; a submission cannot name one, and an opening whose form reads no Search names none. Direct openings evaluate their starting answers once in the worker's calendar, before the form uses them. Web Apps supplies the current navigation width for that evaluation. A resumed form reads the saved answers even after the window is resized. The signed device data carries the worker's case-sharing groups, including when no case row is needed to open. The mounted form, ready actions and submission replay read that instance again when the worker resumes.

An entry whose case changes read a Hidden Value that can return a number or Boolean records the order of the worker's edits, repeat gestures, Android returns and saves. The isolated submission worker replays those actions against the signed opening and checks the resulting answers and repeat positions. It uses the device's calendar through asynchronous evaluation, including when a node value is read after an expression finishes. This preserves a repeat's total captured when its row was added and the local date of an evening answer that falls on the next day in UTC. Every submission of such an entry carries that history and a signed opening, and the replay is the only check of its numeric Hidden Values: it recomputes each one the case changes read, blank, default or calculated, with the class the replayed calculation held. A submission without the history, such as one from a tab opened before Preview recorded it, is refused with an invitation to refresh the page and open the form again. Entries without case, Search or journal inputs can sign their worker context without copying the restore. Case Choices and question text that reads a case or worker record keep the signed restore even when no expression references it. Clients compress the history in the JSON submission carrier. The submit action reconstructs the same receipt input for either carrier, and only after it has authorized the caller for the app: a caller with no access is told the app was not found before any of the archive is decoded, and an archive longer than a Server Action body can carry is refused unread (`workerHistoryArchive.ts`). An answer is replayed if its question was shown at any point from the start of the previous answers action to its own: Web Apps queues an answer behind the request in flight and Formplayer writes it even to a question that request hid, so Preview applies and records it the same way. A repeat click whose row a queued removal took away does nothing and records nothing. A Submit pressed again with no worker action, and no typed answer the number keypad refused, since the last pass that found the entry valid reuses that pass (`EngineController.validateAsync`; a refused answer leaves the instance as it was but makes the entry invalid, as Web Apps holds Submit disabled while it shows), so a request whose response was lost is sent again unchanged and the server answers it from its receipt or saves it exactly once. The replay runs in the zone the browser reports, read through the server's `Intl` (`lib/domain/deviceTimeZone.ts::resolveDeviceTimeZone`, the one definition the case store's SQL reads too), whether that is an `Area/Location` name, a name without a slash such as `EST5EDT`, or a fixed offset such as `+05:30`; a zone the server cannot read is named at opening and at submission (`unknownDeviceTimeZoneMessage`), and in place of a case list, a Search's results or a case's details whose reading needs it (`unreadableViewerTimeZoneMessage`, carried as the read's `error` with `timeZone` set, `caseDataBindingTypes.ts::ReadErrorResult`, and shown with no Try again, since reading again finds the same), instead of being read as UTC; a Search whose starting dates need it shows the message and stops (`useSearchRangeOpening`'s `stopped`). The replay earns its time as it moves (`submissionReplayLimit.ts`): 30 seconds, plus 500 ms for each action it has replayed and one for the action it is on, five to ten times what a 300-calculation Web Apps form costs per action on a hosted runner. The worker reports each replayed action to the request (`evaluateForm.ts::runEvaluationWorker`), so an action that stalls ends the replay one step after the last one that finished, and actions the history holds after it buy nothing. Whatever the history, a replay ends at five minutes, a ceiling fixed in code and not derived from Cloud Run's request limit (an hour, `config/runtime-capabilities.json`), and sooner if the request's own time, that limit less a 30-second reserve which every evaluation in the submission shares, runs out first. Running out of either tells the worker that nothing was saved, and is not reported as a fault. The replay takes a recorded screen or section move only to a screen or section the form has at that point, and a repeat gesture only on a repeat the worker adds and removes rows of (`FormEngine.replayWorkerAction`). The registration a menu offers after an empty Search opens and submits only on its own menu's kept response with zero matches, whether or not the form reads it (`xpathInstances.ts::formOpeningSearches`): no link, entry point or form link opens it. It always needs a signed opening (`formOpeningSnapshot.ts::formNeedsOpeningEvidence`), so Preview opens it through one and a submission that carries none is refused before anything is saved.

A list with an authored limit above 100 uses the worker's saved collection. It is scoped to the signed-in actor, Project, app, worker, run, and source list. Preview reads and checks choices in pages. Automatic selection keeps datum order and stops before opening a form if the full eligible set exceeds the maximum. The signed opening binds the collection's revision and the selected order. The submission sends that opening evidence and the store rechecks the selection in the write transaction. The older flat selection evidence keeps its bounded verifier so an existing opening can finish. App Tests use a disposable namespace and use the bounded flat path only when the entire configured maximum fits. Direct Web Apps links carry their own ordered case arguments under the same scoped selection header. Each occurrence has its own ordinal and the authorized form opening and submission keep repeats. Choice-page edits and the final launch use revisioned handles, and list selection limits still apply to the list itself.


Preview binds an automatic Hidden Value against the same effective case
properties as the exported form. A copy saved to Date opened can keep its
clock even when the app never supplied a label for that property.
When one calculated answer can hold either a day or text under that
bind, signed replay decides which one ran. An untyped update takes
the worker's calendar day from a Date and keeps text as submitted.

A property marked `untypedAnswer` records the worker's history for the
calculated Hidden Value it copies. A saved metadata leaf also records
that history for a possible branch of a selection.
`formWorkerHistory.ts::caseCalculationRoots`
identifies these answers for recording and signed replay. The replay checks
the actual answer class as well as its value. A date and time contributes
the worker's calendar day to an untyped leaf. Text spelling the same date
and time keeps its clock and offset.
If a repeat allows at most one row and has none, a direct read from outside
that repeat supplies a blank string. A write that checks for the question's
presence still omits the leaf. With a row, replay checks the answer as usual.

`entrySessionData` returns its next manual choice and the reached case IDs by
supply UUID. `FormEntryScreen` stores each answer with the earlier calculated
values. Back restores that prefix. Selecting another record discards the
later answers and reruns the suffix. In Web Apps the gate names a single-match
choice whose confirmation the native runner cannot complete. Android can
show that confirmation. Project membership, the effective worker and the
device restore still govern the cases each list and automatic source can use.

- **Initialization actions run in authored scope and order.** Defaults and opening query snapshots run in document order. A fixed query writes its IDs and then the count visible at that moment, with a dependency cascade after each assignment. Later defaults can read either attribute. Entry restore and later section entry keep both, including zero. A preload is a default and runs in its place. Count-bound repeats read live counts after calculations and defaults settle, and again during entry and answer changes. Increasing a count inserts only new rows; decreasing it retains rows, answers, and case operations. Each write triggers dependent calculations and relevance changes before the next action, including reads affected by a hidden group. A later default that reads a preloaded question therefore reads the case's value. Standalone calculations run after the actions. Inserting a repeat initializes only that new subtree, including its bound descendants, without recapturing earlier rows. Query identity attributes precede child initialization. Generated snapshot targets carry their enclosing row through the XPath worker even before a repeat has rows; they are expression-local contexts, never answer rows or saved data. Several-case forms preload no single selected record. Root-section query repeats retain their form-start membership; count-bound repeats refresh their target. A count-placement query repeat's rows follow its query; one past the end is not relevant and keeps its answers, and its result is written, and what reads it run, before a row grows, so a new row is within the result while its starting values read its id. Each new row runs as Core's `createNewRepeat` runs it: its starting values, then what it triggers and what it roots, narrowed to the row (`getAffectedInitialization`, `getRootedInitialization`), and the program's values and conditions are published without running again (`commitInitialization`), so a growth never gives older rows what the newest read. A query repeat's row is made only where its condition holds at its place, and none after one where it does not, until it does (`rowPromptRelevant`, Core's prompt for an unmade row, `FormEntryModel.isIndexRelevant` → `FormDef.isRepeatRelevant`); a model-iteration repeat makes such rows later too, from the membership the form opened with. A model-iteration row's `@index` is the relevant rows before it, its `int(@current_index)`. The wrapper's `@ids`, `@count` and `@current_index` sit on an element of their own beside the rows (`queryWrapperName.ts`), keyed by the repeat's path; `@current_index` counts the relevant rows as it is read. A query repeat's condition is evaluated at each of its rows (`FieldState.rowConditions`), in both placements. A row that is not relevant drops out of every nodeset that selects it, so `count()` reads only the relevant rows (Core `XPathLazyNodeset.java::performEvaluation`). Both defer insertion until that page is entered. Nested initialization then reads earlier-page answers. Entry checkpoints retain pending snapshots and the active page. Already inserted rows never recapture membership on Back/Next. Unsectioned Preview still presents the form together; no universal native question-by-question parity is claimed.

- **Required validation is deferred to submit.** Showing "required" on blur is bad UX because the user may have clicked in and navigated away. The red asterisk, where the platform Preview plays draws one (`requiredMark`), communicates requiredness until submission. Both synchronous and worker-backed blur obey this rule; a required warning already shown by submission remains until the answer changes.
- **Typed answers are checked before authored validation.** `answerShapeError` checks numeric and temporal answers on blur and at submission. Empty values belong to requiredness. Integer answers use signed decimal digits in the signed 32-bit range; decimal answers accept finite decimal and exponent notation. The numeric widget preserves incomplete text so an optional malformed answer cannot become an empty value through native input sanitization. Numeric case-write projection uses the same full-answer parser and never truncates a prefix. Temporal checks accept every spelling `isReadableTemporalValue` can canonicalize, including older stored values. Errors stay beside the owning question instead of surfacing later as a case-property refusal. Submit retains answer focus during a mouse press so blur validation cannot move the button out from under its release; activation then blurs the current control so local coordinate drafts and clock normalization commit before submission captures answers. A refusal reveals and focuses the first invalid question. Keyboard activation remains native.
- **A setvalue casts as Core casts, and refuses as Core refuses.** Every value Preview writes into a typed node outside a calculate (a starting value, a preload among them, a repeat insert's defaults) goes through `engine/answerCast.ts`: `coreAnswerType` from the XForm emitter's own bind-type function (`lib/commcare/xform/bindType.ts::fieldBindType`, so a Hidden Value binds by its writer destination), `setvalueText` (`Recalculate.wrapData(...).uncast()`) and `castAnswerText`, the port of `SetValueAction`'s cast; a starting value into a date-and-time bind is the tree the XForm's `<setvalue>` prints, its stored text read in the device's own date and clock first (`formEngine.ts::startingValueSource`, `lib/commcare/xpath/wire/instant.ts::deviceInstantText`), because the cast keeps the written date and moves only the clock (decimals through `xpath/javaDouble.ts`, Java's `Double.parseDouble` grammar). Blank text never casts. A cast that succeeds stores Core's held text for a date and a date and time (the held instant's canonical text); a time reads an explicit offset on January 1, 1970 and saves the resulting local clock without an offset; a whole number and a number hold Core's held text, never the written one, because a later setvalue's uncast and the submission both carry it (`IntegerData`/`DecimalData` uncast, Java's print of the parsed value: `007` and `+7` hold `7`, `٧` holds `7`, `-0` into a whole number holds `0`; into a number `5` holds `5.0`, ` 1e3` holds `1000.0`, `0x1p3` holds `8.0`, `-0` holds `-0.0`); a location keeps the written text. One that fails at activation makes the entry `refused` (`EngineController.recordRefusal`): a terminal state beside the missing-selected-record state, with no controls and a route back (**Choose another record** and **Back to the list** for a preload, **Back** for a starting value), cleared when the document or the case data next changes. At a repeat insert the row is not added, and the repeat shows why in place; after the document changes (an edited starting value, or a rebuild restoring the entry) each user-controlled repeat's refused insert is tried again and rolled back, so the note stays only while the insert would still be refused. A refusal never reaches `faultReporter`. App Tests and `engine/evaluateForm.ts` report the same refusal as `FormRefusedError` (`form-refused`, a `FormEvaluationInputError`, with the sentence Preview shows). A calculate never casts, so it never refuses.
- **Default text remains text.** A default evaluating to `"false"` is a nonempty answer in both synchronous and worker execution; only the empty string means no default value. XPath numeric coercion and `selected()` use Java ASCII-control trimming, so nonbreaking spaces remain significant.
- **`reset()` is a full reinitialization** — rebuild instance, replay scoped initialization actions, re-cascade. Returns to the exact initial state.
- **`resetValidation()` clears touched state + errors only** — called when leaving test mode so fields start clean on re-entry.

### Two-state JSONB collapse for form completion

The engine sends answers and their participation in the submission.
`computeOperationAnswers` marks an irrelevant question absent and supplies a
blank value. The server evaluates each write from the committed form. A
native Advanced load or Open Case, an ordinary update of the form's own
case, and a guarded Save to Case write omit a direct answer while it is
absent. The `count(path) > 0` relevance on the wire makes this distinction.
A visible blank can still clear the saved property. A direct Date and Time
answer saved as its calendar day uses the same presence check. A write that evaluates blank projects to
key-absent in the envelope (`lib/case-store`, `storageValueFromEvaluation`),
so a property whose value is empty does not appear as a key in the JSONB
document.

AJV's strict-mode constraints rule out the alternatives: `null`
fails `integer` / `number` types; `""` fails `format: date` /
`format: time` / `format: date-time` / the geopoint pattern.
Omission is the only shape that passes validation AND aligns
with Postgres missing-value semantics ("absent" ≡ "not present
in the JSONB document").

Case writes are not a second Preview model. Every case change of a form is
one of its case operations, the own case's first, and the server builds the
program from the committed form (`buildSubmissionOperationProgram`). The
engine reads a field's writes only through `lib/domain/caseWriteViews.ts`
(`formCaseWriteViews`), which decide a Hidden Value's bind type; it never
reclassifies a write from case-type text, field ids, or rendered paths.

The standard writable scalars are a separate, explicit projection:
`case_name` and `external_id` never enter the JSONB `properties` object.
The submission envelope maps an operation's name and an `external_id` write to
`cases.case_name` and `cases.external_id`. Both use the shared
Java `String.trim` boundary (only U+0000 through U+0020) and the 255 UTF-16-unit
limit. The form engine refuses a blank or over-long case name, and an over-long
external id, at the question a worker answers, reading
`lib/domain/caseScalarTextGuard.ts::caseScalarTextGuards`, as a device refuses
it from that question's own constraint, on the kinds
`caseScalarTextGuardIsChecked` names, the emitter's own predicate (a Hidden
Value source takes no such check). A case-destination edit that moves a guard
revalidates the answers it reaches. An active blank `case_name` is invalid; an active blank `external_id` is
a real `""` write that clears the value. The own arm of an authored
several-case form has one additional safeguard: a normalized blank
`case_name` or `external_id` is also no intent, because one shared blank must
not erase that scalar across every selected case. The XForm sends that
shared row only where its answer is not blank (`commcare/xform/caseOps.ts`,
the row's relevance), so where another change of a selected case writes the
same `external_id`, or any property the own arm writes, a blank leaves that
change's value on the device and in Preview alike. Otherwise the later block
of the submitted order keeps its value: Preview applies one case's updates in
that order and a close after them, as HQ's server does
(`submissionEnvelope.ts::applyServerCaseBlocks`).

Form completion produces only 2 of the 3 spec-defined JSONB
states (absent / null / present-and-empty) — the
"present-and-empty" state is unreachable via any form completion
path. Other write paths (sample-data generator, direct API
writes) can still produce it. Consumers of `is-blank` should
read `lib/domain/expression/CLAUDE.md` § "Blank semantics: a locked invariant".

Every case-bearing submission lands through the case-store's atomic
envelope: `submitFormAction` projects the engine's `SubmissionMutation`
onto `CaseStore.applySubmission` (`submissionEnvelopeArgs` in the
binding helpers), which applies every case operation, the own case's change
first, in ONE Postgres transaction: partial
success is unobservable, and the running-app view re-queries one
settled state on resolve. Every mutation arm carries the form UUID,
controller-owned entry UUID, and exact attachment-reference projection
(including an explicit empty list), plus plain-JSON per-scope operation
answer bindings when the committed form has operations
(`computeOperationAnswers` — complete per iteration, parent-major,
multi-select as token arrays). The Server Action validates and normalizes
that final protocol before program, capture-intent, or effect derivation; the
retired name-only projection is rejected. Its authorization transaction locks
the app, proves fresh Project membership, and reads any durable receipt before
loading blueprint topology. Before the request, Preview flushes the reconciler's
human-save barrier and hashes the exact persistable submit-time blueprint over
canonical JSON. The action compares that digest with its locked committed app
before deriving a new submission program; a save or collaborator race returns
the typed `blueprint-changed` refusal. Every newly accepted receipt persists
that exact blueprint digest with its transaction result. An exact retry still
replays its saved effects after later edits, but it returns routeable success
only when the receipt digest matches the client's rendering revision;
historical or mismatched receipts report that the answers were saved and ask
for a reload instead of evaluating today's after-submit topology. The SERVER builds
the case-operation program from the COMMITTED doc
(`buildSubmissionOperationProgram`: the shared `lib/doc/caseOperationOrder.ts`
analyses + `buildCaseTypeMap` + the
identity's session values, and the own arm's case type, form type and open
and close conditions as `ownCase`). A child's relationship is its committed
create's link; the client never asserts `child` versus `extension`, and the
envelope persists the same `parent` index relationship the XForm emits. That same authorized boundary retains the `LookupScope`, projects the
canonical production lookup occurrences onto the built program's operation
UUIDs, and loads the selected worker’s typed row projection only when those operations
actually carry lookup references. The resulting `lookupTableSchemas` map is
part of the immutable program handed to `applySubmission`, so a schema-heal
retry reuses the same worker data and types for the submission. A committed operation-bearing form
with missing answer bags rejects wholesale rather than applying part of its
effects. A survey with a program executes it, and the envelope's
typed `SubmissionRejectedError` surfaces as the
`submission-rejected` result arm with whole-rollback copy in
`FormScreen`. The close transition itself stays the
store's: it atomically owns both `closed_on` and the canonical
built-in `status = "closed"`; the preview must never supply or invent
its own status vocabulary. This keeps the live row aligned with
CommCare's `@status` attribute and makes a close form with no property
writes a complete lifecycle write by itself.

## Attachments are staged per form entry, reserved atomically at submit

A capture question can start with a filename supplied by its form. Preview keeps that
answer as text. Selecting a file records the server-minted attachment name for that
question and entry. Only a matching selection reserves bytes at submit. The bytes go
straight to GCS on a signed URL (`components/preview/form/fields/attachment`),
never through a Server Action — a `File` argument would make React encode
multipart, which the edge WAF reads as header injection.

`EngineController.entryKey` is the idempotency/reservation scope, minted per
`activateForm`. It lives on the CONTROLLER, not the engine, and survives the
same-entry rebuilds (lookup data, case data, the worker language, the
session's device arriving) and an access refresh confirmed for the same
Project; a key minted by each rebuilt engine or scope epoch would rotate
under already staged bytes. A confirmed app/form/Project change, materially
different worker projection, terminal revoke/upgrade boundary, or **Clear
form** retires the entry and rotates the key. Clear mounts the fresh answer
world synchronously; deletion of the retired entry's staging rows is
best-effort and never delays or later resets the new entry. **There is no form
resume** — nothing persists
runtime answers and `deactivate` wipes the store — so leaving a form starts a
new entry. The controller exposes that identity through `entryStore`; form
lifecycle code must subscribe to it rather than sampling the imperative getter,
because a materially changed worker projection can rotate the entry from a
provider effect without changing the persona UUID or route. The key also names
the cases the entry creates: a registration's primary case and each child a
one-case form creates outside a repeat take `entryDatumCaseId(appId, entryKey,
…)`, so an exact retry derives the same ids and **Clear form** mints new ones.

Confirmed row ownership lives at `(app, entryKey, stableSlotKey)` above any one
rendered field. A stable slot is the field UUID plus every enclosing repeat's
stable instance identity; its concrete indexed path is a mutable projection.
Relevance, group/repeat remounts, Preview/Edit flips, and positional repeat
compaction therefore cannot delete or misidentify an answer whose entry is still
live. The same slot retains its filename, recoverable issue, and signature draft
above component lifetime. A real entry teardown/reset best-effort deletes those
unreserved rows immediately; the scheduled row sweep and staging TTL remain the
failure backstop. Every cleanup DELETE — teardown, replacement, remove, repeat
deletion, or post-initiate PUT/confirm compensation — is bounded and detached
from the entry queue. It can leave an expiring orphan but cannot delay an answer
commit, confirmed replacement, or Submit. Initiate, signed PUT, confirm, and
retarget each own a foreground deadline covering the request plus its
success/error response body. Cancel aborts the current slot generation without
changing its prior confirmed owner; a late completion is fenced and cleaned up.
That absence of cross-entry resume is
also why nothing simulates
the runtime's blank-pad-over-live-signature behavior: the state cannot arise
here. A future resume story must carry the entry key forward with the answers,
and must leave the pad blank rather than helpfully restoring it.

`FormEngine.collectAttachmentReferences` carries the exact server-minted name,
field UUID, and concrete repeat-indexed path for every surviving answer, and it
DOES consult effective visibility (the field plus every group/repeat ancestor)
— unlike the case-property collector, whose
visibility-blindness is an AJV storage constraint with nothing to say about
attachments. The server re-derives the committed field/path templates and
rejects stale or mismatched provenance. An irrelevant question's node is
omitted from the submitted instance on the wire, so its attachment is genuinely
not part of the submission. Nova then diverges from the platform by not
shipping it at all, where the real runtime enumerates the session media
directory and uploads orphans anyway.
An empty attachment projection from a committed form that still contains a
capture question nevertheless emits `captureIntent` with `attachments: []`.
That keeps a retry under the same entry key inside the durable receipt/digest
protocol after an earlier accepted request, instead of letting cleared, hidden,
or removed answers bypass replay and repeat case effects. The submission
envelope also carries that receipt identity independently of `captureIntent`.
The action's one authorization transaction reads an existing durable receipt
before current blueprint/form/capture validation; when no receipt exists it
returns the committed app snapshot used for program and capture-authority
derivation. The preparation transaction and entry-locked store reauthorize at
their own mutation boundaries and adjudicate the receipt before effects, so an
exact retry after the form or capture question is deleted still replays and a
changed digest rejects before effects.

Confirmed capture completion joins the controller's readiness work, never its
own attachment queue, before staging the answer. It resolves the current path
from the captured field UUID/kind and each enclosing repeat's typed UUID and
stable instance key. A removed row, changed capture kind, hidden slot, retired
entry, canceled task or runtime fault cannot accept the answer. Ownership
adoption runs synchronously after actual answer staging is acknowledged;
confirmation alone is insufficient. Confirmed rows that never reach adoption
are cleaned even when acceptance throws. Answer Clear uses this same boundary
before releasing ownership or scheduling byte cleanup.

Every capture mutation for one entry goes through one form-wide queue. A newer
operation aborts and generation-fences an older operation on the same stable
slot. The control publishes queued intent before it waits behind another slot,
so a second picker/clear/draw gesture cannot silently supersede the first;
signature debounce and `toBlob` encoding enter that queue immediately,
and a dirty/failed encoding keeps the barrier blocked rather than submitting
an older answer. `pointercancel` and `lostpointercapture` settle the ink through
the same path; dirty stable draft state starts an immediate encode after an
ordinary remount. A
signature Clear during queued/active save is itself the newer explicit intent:
it aborts that generation and queues exactly one answer-clear transition. Its
private serialization key carries the real stable slot/path/field target, so
Submit classifies and waits for that active clear rather than mistaking the
synthetic key for a deleted engine path. Dormancy cancels an older signal-aware
upload/retarget but does not cancel this explicit Clear: it runs ahead of Submit
so the old answer cannot revive later.
Submit first classifies every registered, active, not-ready, and retargeting
slot **before** it joins the tail; it continues classification while waiting.
Dormant work is aborted without dropping its draft/issue, removed work is
retired, and only active `notReady` state can reject. Retarget PATCH maintenance
is signal-aware and registered by slot too — otherwise an offline PATCH for a
now-hidden question could starve the barrier it sits ahead of. Submit remains a
barrier behind participating prior work and ahead of later work, and rechecks the
initiating form, entry, persona, case, Project scope, and post-submit
destination before calling the action. Once Submit enters `running`, the
entire answer surface is inert/disabled until the barrier and server action
settle; a post-click text,
picker, signature, repeat, replace, or remove gesture cannot join only one side
of the submission snapshot. Clear form does not use this barrier; it retires the
old entry and synchronously mounts a new idempotency scope.
A confirmed owner whose retarget is cancelled by dormancy keeps a stable
retarget blocker and a suspended marker. If the question becomes active again,
the next barrier mints a newer generation and repairs/converges that owner
before submission; a late cancelled response cannot clear the newer blocker.
A real non-abort retarget failure is marked failed and never auto-retries from
barrier polling — the worker still chooses Retry, replacement, or removal.

`EngineController.removeRepeat` is the ONE compaction owner. It emits the
removed prefix plus every positional move; FormScreen binds that event to the
entry coordinator even when the affected capture is irrelevant/unmounted.
Remove remains visible but disabled without current write authority. Its
imperative boundary requires the exact coordinator authority generation
captured by the handler, then rechecks the controller entry key and target
repeat instance's stable key immediately before compaction. A handler captured
before refresh, viewer downgrade, or authority loss/restoration cannot retire a
successor instance or its capture. The
coordinator updates desired slot paths synchronously, queues server CAS
retargets after any already-running upload/encoding and before Submit, and
cancels/discards only slots belonging to the removed instance. A failed old
retarget NEVER clears the answer or discards the retained row. It preserves the
owned attachment, desired and server paths, filename/signature ink, and a
generation-tagged `notReady` issue. A picked-file save failure also writes that
stable slot issue instead of component-local state, so **Choose file** recovery
survives an ordinary remount. Retarget failure exposes Retry plus
replace/remove for picked files; Signature exposes Retry beside the pad's single
**Clear signature** action, and its message names that exact action. Recovery
controls have question-qualified accessible names. Retry CASes the retained
row; a newer replacement generation supersedes it and clears only the older
issue. A surviving pending signature keeps its draft and `notReady` blocker
until its latest PNG confirms, then the newly owned row—not an older PNG—is
retargeted.

Authored path changes use the same ownership lane. One whole-batch
`EngineController` topology subscription compares the complete pre/post
UUID-to-path projections and moves every retained engine value in one atomic
call before per-field listeners run. It emits one capture-move set by stable
field UUID for simultaneous capture renames, cross-parent leaf/subtree moves,
ancestor renames, and group↔repeat conversion; the coordinator remaps every
concrete instance path synchronously and serializes its row CAS behind any
in-flight upload and ahead of Submit. Each retained/deleted event carries the
pre/post stable identity of every path segment, so retained repeat indices
survive cross-parent and different-depth moves instead of following positional
depth by accident. Projection is tri-state: mapped paths retarget, only a
proven removed repeat instance or an explicit deleted-field variant may clean
up, and malformed/missing identities preserve owner, picked file, signature
ink, and an invariant Submit blocker. The stored old path is only the CAS
coordinate—the destination alone must match the current committed capture
template. When malformed topology leaves no valid rendered path, the form owns
a recovery-only, question-qualified action that can remove the file or clear
the signature without claiming a new path; Submit focuses that action. A stable
UUID's explicit deleted-field event takes precedence over an unusable old-path
projection and retires exactly that slot. A capture-kind change
is incompatible ownership: cancel/fence active work, clean the old row, and
retain a targeted replacement blocker on the stable field UUID. React remounts
recover the existing slot by `(field UUID, desired concrete path)` so a
group↔repeat renderer-key change cannot create a second owner.

Project viewers may inspect capture answers but must never mint or mutate
capture data. Controls disable picker, drawing, clear/remove, and recovery
actions; authority loss aborts and generation-fences work already in flight.
`FormScreen` installs one exact coordinator authority token containing
`appId`, `entryKey`, `formUuid`, `projectId`, `actorUserId`, `ownerId`,
`scopeEpoch`, `accessPhase`, and `canEdit`. Every operation also carries its
exact stable slot key. Missing/stale authority, missing slot identity, missing
response-body methods, and malformed response coordinates reject in production;
tests must supply the real contract rather than activate fallbacks. Form-level
invariant recovery uses the same exact coordinator authority token:
its Remove/Clear control disables during refresh or viewer access, and
imperative discard rejects a missing or stale generation before retiring the
owner, retained File/signature ink, and Submit blocker.
Every event handler re-reads the current session access tuple at its mutation
boundary, just like Submit and Clear form. A transient refresh suspends old
network generations but preserves the controller, entry key, answers, focus,
browser-owned File controls, staged ownership, drafts, ink, diagnostics, and
Submit blockers. If React batches the refresh and same-Project authorization
into one committed render, the authority generation still pauses active file
drafts and rearms dirty signature ink exactly once.

Signature pixels are entry/stable-slot-local across ordinary remounts and reset
on an entry/persona change. Points are normalized to the canvas bounds, so a
successful encoding records CSS width/height, device pixel ratio, and backing
width/height beside the strokes. CSS resize, DPR-only change, and a remount at
different geometry redraw and re-encode the complete signature rather than
clipping old absolute coordinates or submitting stale pixels. `toBlob`
callbacks also carry a generation fence because the browser API cannot itself
be aborted. Encode/upload failure retains the ink plus an actionable
Retry/**Clear signature** slot issue across remounts; Retry re-encodes the
retained strokes.
The DPR watcher is a self-rearming resolution media query, so a density-only
change does not depend on a window resize event. Clear's inverse stroke buffer
is stable-slot state, so Undo survives ordinary remounts until the worker draws
again. A blocked canvas exposes its disabled/read-only state to assistive
technology.

`FormEngine.firstInvalidFieldTarget` returns the first effectively visible
invalid concrete path plus every structural ancestor UUID. On invalid Submit,
`FormScreen` expands those group/repeat ancestors in one layout commit, announces
the failure, then scrolls and focuses the real invalid control (`input`,
signature canvas/custom textbox, button, or the focusable question wrapper
fallback). Collapse toggles carry `aria-expanded` and `aria-controls`; selected
capture questions use the same custom-control-aware focus selector.
`AttachmentNotReadyError` carries stable slot, concrete path, and field UUID;
the same reveal path opens a collapsed blocker and focuses its exact Retry
action. Both paths use immediate scrolling when reduced motion is requested.
A reveal waits for the form to be live: the refusal arrives while Submit's
running state still freezes the body (`inert`, disabled fieldset), where
`focus()` does nothing, so the latest reveal runs two frames after the commit
that unfreezes the form. If the form freezes again, the same entry keeps the
request for its next live commit. A later focus choice, pointer press or
keypress retires the request immediately, including between those frames.

## Form screens per platform

A sectioned form (root sections only, `lib/doc/formSectionVerdicts.ts`) previews one page per section, because that is what the wire's `appearance="field-list"` group is on a phone: one screen per section, Next validating the screen before it turns, Back never validating, an empty or all-irrelevant screen skipped. Running as Web Apps, Preview shows the same form as titled groups on one page, as Web Apps does. Running as Android, a form with no sections pages one screen per group shown on one screen and per question outside one; any other group is transparent, labelled or not, and a field-list group nested in one joins its host's screen.

- A question shown outside its submitted group inherits relevance from both trees on the worker's screen, including repeat entries. Android pages, interactive answers and the headless App Test use the same control ancestry. A submitted value inherits relevance from its data ancestors, so a default can still reach HQ when only its screen group is invisible.
- **The engine owns the page model**: `FormEngine.formScreens()` (the platform's screens, `rules.formScreens`: one `/data` screen on Web Apps; on Android one per section, or Core's field-list screens in a form with no sections), `FormEngine.sectionScreens()` (root sections in order, each with its `/data/<id>` path, current question visibility and any pending row insertion), `FormEngine.repeatPromptPoints()` (Android's repeat prompts in a form without sections: after the last screen of a user-added repeat outside a group shown on one screen, or where the repeat stands when it has no entry), `validateSection(uuid)` / `validateScreen(path)` (`validateAll` restricted to the paths under that section or screen, marking them touched) and `firstInvalidFieldTarget({ withinSection })` / `({ withinScreen })` (the same target, limited to the page). The controller mirrors them, with `enterScreenAsync(path)` and `validateScreenAsync(path)` beside the section pair; `hooks/useFormScreens.ts` (`useFormScreens`, `useSectionScreens`, `useRepeatPromptPoints`) subscribes through a one-string key so a keystroke does not re-render the pager; the engine keeps its last unsectioned walk keyed on the store state, tree and instance, so screens and prompts share one walk.
- **The pager follows the platform** (`components/preview/form/sections/useFormPaging.ts`): off on Web Apps (`mode: "none"`), where `form/sections/useScrolledSection.ts` writes `activeSectionByForm` with the section in view as the author scrolls, so a flip to edit mode opens on it; by section on Android in a sectioned form, the open page session state, `activeSectionByForm` (`lib/session`), shared with the edit canvas so a flip keeps the page; by screen on Android in a form without sections, the open screen (by path) belonging to the form entry. It arbitrates: the remembered page while it is visible, re-anchored (`engine/sectionPaging.ts::resolveCurrentPage`) and written back when it empties (a screen only while its path is still in the list); `goNext` validates the current page and on failure announces through the form's `role="alert"` node and reveals the first invalid question on that page; a forward `goTo` validates every page between, and both Next and jump read the active engine's pages after leaving a screen saves its shown Android dates and accepted text starting answers on single-question screens; `showPage` and `showPageOf` turn with no check, which is what Submit routing (the page holding the earliest invalid question) and Clear form (the first page) use. Stepping Next past a repeat prompt's place opens `RepeatAddPrompt` (Go back, Android's add choice, Do not add, or Do not add, I'm finished when nothing follows); Add appends an entry and opens its first screen. The prompts before the first visible screen (a repeat the form opens with) open once when the entry starts, as Android raises them on opening the form. Enter never advances.
- **`FormScreen` renders the page the pager names**: `SectionPage` for a section (the shared `SectionHeading` as a focusable `h2` the page is labelled by, over `InteractiveFormRenderer` rooted at the section, so every question reads and writes the same paths as on one page), or `ScreenPage` for a screen of a form without sections (Android's one header line, the enclosing labeled groups joined with ` > ` and a repeat entry's position, over the whole form's renderer scoped to the screen by `FormScreenScope`, so entries and capture slots keep their identities). Running as Android, groups and repeats draw no card, add or remove: a screen's groups are its header. Running as Web Apps there is no pager, and each section reaches `InteractiveFormRenderer` as a titled group (the same `SectionHeading`, not focusable as a page). The bottom bar carries the `SectionStepper` for sections alone (`nav aria-label="Sections"`, `aria-current="step"`, a polite "Section k of n: title" after a user-driven turn) plus Back / Next, with Submit, or Android's Finish (`submitLabel`), taking Next's place on the last visible page. The invalid-submit and attachment-not-ready arms turn to the question's page before the ordinary two-frame reveal.

Page announcements and pending heading focus belong to the actual controller
entry and visible page, not the retained FormScreen. `showPage`, `showFirst`,
automatic re-anchoring and entry retirement clear the old turn intent. Navigation
checks entry ownership after every asynchronous entry/validation step; a retired
or superseded continuation cannot move the page, announce or focus a question in
the new entry. Ordinary turns still focus and announce each time, and a same-entry
language change retains the current announcement in its new presentation language.

## Repeat instances are first-class

Repeat children live at CONCRETE indexed paths (`/data/orders[1]/name`), one FieldState per live instance. Authored expressions retain UUID-based node identities. `formExpressionRuntime` lowers them through `toWire` using their actual slot context and the private Preview form-node projection; `formReads` maps the same identities to index-free dependency paths. `instancePaths.ts` bridges those paths to live instances:

- **Evaluation binds to the instance.** `createEvalContext` rebases absolute `/data/` reads (the `preview` print of a `#form/` read is one) onto the evaluating node's own repeat instance by longest-common-repeat-prefix (`rebaseOntoContext`), CommCare's relative-reference semantic. A predicate on a repeat step keeps the rows it selects. Unbound descendants take only their own step’s multiplicity from the context, including when the parent selected several rows. A relative read (`../`, `current()/`) evaluates from the context node itself. A reference from OUTSIDE a repeat to children inside it materializes the complete nodeset for node-aware functions, predicates, and Core-compatible scalar coercion; it must never collapse to one guessed value or blank merely because Preview is evaluating it.
- **The TriggerDag topology is index-free; queries materialize.** Nodes and edges are keyed by generic paths, and the queries fan each generic node out over the live instance counts (a `RepeatCountResolver` the engine supplies). Repeat add/remove therefore needs NO DAG bookkeeping. A request's cascade materializes each node narrowed to the change (`getCascadeWork`): from the root, while a node's steps keep the change's names, a repeat step takes the change's index, up to the first level of a step one of the node's reads filters (Core's `stopContextualizingAt`, lowered from a dominating node); a query repeat's own node narrows to the one row whose condition the change reaches. Adding a row runs its starting values, then what the row triggers and roots, narrowed to it; removing one cascades from its place (`deleteRepeat`), so the rows after it keep what they calculated at their old places. Authoring flows (document edits, a default edited, a rebuild) still use the un-narrowed `getAffectedWork` and `getAllPaths`. The sort counts only edges from nodes, so a node whose reads include an answer still follows the nodes it reads.
- **Authoring cycle proof is a strict superset of runtime triggers.**
  `TriggerDag.reportCycles` also rejects live count feedback through count expressions, calculations, and repeat descendants. A count cannot depend on rows it creates: Core parses that loop but entry can keep creating rows indefinitely.
  It temporarily adds these other kinds of authoring-only
  edge: field-DEFAULT dependencies, so validation can reject loops through
  defaults (`build` / `rebuild` exclude them because defaults apply once
  during initialization), and the RELEVANCE CASCADE from a group or repeat
  to every descendant, because the device re-triggers everything inside a
  container when its display condition changes (`commcare-core
  .../FormDef.java::fillTriggeredElements` over
  `Condition.java::isCascadingToChildren`), so a container whose condition
  reads its own contents is "Logic is cyclical" at install and CommCare HQ
  refuses the build. Runtime includes that cascade as well: a descendant's
  changed relevance can change the value a structural read observes.
  Each report names the cascade edge it closed through (`CycleReport.cascade`)
  so the validator can explain the containment, which no authored expression
  spells out. Reads name exact addressed nodes, never every navigation prefix:
  edges come from the stored tree's reads
  (`lib/commcare/xpath/wire/formReads.ts::formReads`), resolved through the
  form's node projection, so a relative or `current()` read has its edge like
  any other read.
  Native cycle collection uses the complete finite graph, including query
  wrappers and generated count/Connect calculations, and keeps cascading
  self edges. Runtime scheduling keeps its existing settle-free handling of
  presentation and validation reads.
  Lookup-choice filter dependencies are RUNTIME edges (the `choices`
  expression below) — the proof sees them through the ordinary collection,
  not the swap. Required metadata is also outside the value-cycle proof:
  `XFormParser.java` registers its `Condition`, but `Condition.canCascade`
  returns false for `ACTION_REQUIRE`, so `FormDef.fillTriggeredElements`
  adds no outgoing ordering edge. Required reads, including self-reads, are
  collected as metadata dependencies. Each runtime pass settles affected
  values and relevance first, then refreshes required flags; a required
  change never propagates as an answer change or displaces a calculate edge.
  A field's constraint (`validate`) and its label/hint `<output>` references
  are absent from the proof too: they are evaluated on demand and never
  registered as triggerables. A loop that closes only through required,
  a constraint or a label therefore installs and runs.
  The runtime keeps those edges (validation re-runs and labels re-render
  when their inputs change) but adds them LAST and only where they close
  no loop (`addSettleFreeEdges`), so a loop through one of them drops that
  edge and never a calculate or relevance edge.
- **Instance counts are explicit.** `DataInstance` tracks cardinality in its own map, keyed by concrete repeat path — never derived from which value keys happen to exist (a repeat with only structural children still counts 1). `set` auto-extends counts from indexed path segments so restore/rename flows stay consistent. A new instance seeds the AUTHORED template shape — nested repeats restart at one instance, matching what the deployed form's `jr:template` produces — not `[0]`'s live shape.
- **Count-bound repeats follow the emitted carrier.** A count `jr:count` names directly (`lib/domain/repeatCount.ts::directRepeatCountReference`: a hashtag or absolute read of an integer question, of a single select whose inline choices are all whole numbers, or of a Hidden Value calculated as a whole number) is read from that node through JavaRosa's `IntegerData.cast`: blank means zero, while every nonblank value must be an exact base-10 Java `int` lexical value (`2.0` and `2.5` are errors, not two rows). Every other count, and every relative or current read, is different because the emitter calculates it in Nova's generated `xsd:int` node; Preview retains that node's numeric coercion before materializing the count. Both synchronous and worker execution use this same split.
- A generated repeat count is also a typed node when the compiled form carries it.
  Preview places it next to the repeat and schedules its calculation in the
  same dependency graph as the questions that read it. A negative calculated
  value remains visible to expressions. The repeat uses zero for growth in
  that case and keeps rows the worker already opened.
- **The runtime store is dual-keyed.** Every field keeps its uuid key (edit-mode rows); every path with an `[N]` segment ALSO gets a path key — the interactive renderer subscribes via `useEngineStateAt(uuid, path)` and writes through `controller.setValueAt(path, …)` / `touchAt(path)`, so two instances of one field hold independent value/visibility/validity. Uuid-keyed flows (`onValueChange`) address the `[0]` template only.
- **Doc mutations land on every live instance.** The controller's incremental handlers (field added / removed / retyped / expression edited during live preview) route through the engine's instance-aware ops. Authored topology is reconciled once per committed batch from complete pre/post path maps, so two independent renames or a cross-parent subtree move cannot observe a half-updated map. `materializePaths` expands the uuid map's `[0]` template path over the live counts, and `renamePaths` moves all values/states in one call (materialize-before-move, since renaming or moving a repeat container relocates the count its descendants materialize through). A repeat→group conversion keeps only instance 0; the other instances' values are dropped with their states unplugged.

In render paths, read repeat instance counts from `state.repeatCount` (via the engine-state hooks), not from `controller.getRepeatCount(uuid)` — the latter is a non-reactive method call. `addRepeat` / `removeRepeat` bump `repeatCount` on the repeat's own `FieldState` precisely to give subscribers that signal. `getRepeatCount` is fine outside render or in render paths whose lifecycle guarantees no add/remove can happen while mounted (e.g. edit-mode-only rows).

## One printing path for every surface, one lookup snapshot

`FormEngineInput` carries the real `BlueprintDoc` and form UUID.
`formExpressionRuntime` reads the stored slot directly; authoring display text
never becomes evaluator input. Preview keeps the answer store's paths for
query rows. When a formula walks the submitted hierarchy with a wildcard,
the XPath runtime uses the physical primary instance from the XForm emitter.
This supplies the same child order, query wrappers, metadata, case
transactions and question companions that the worker's form holds. The
worker projection carries each physical occurrence separately, including
siblings with the same name. Repeat indices in the answer store still refer
to the same worker rows.

A child wildcard borrows a name from the evaluating reference while their
prefixes agree. An unbound wildcard walks the physical siblings in their
order. Core counts positions separately for each parent and for the survivors
of each preceding predicate. Expansion starts at the actual instance root,
so a predicate on that root stays in the stored expression and does not run.
The subsequent steps evaluate their predicates normally. These rules are
shared by synchronous and worker-backed evaluation. Native export and cycle
admission use the native form projection.

Bulk Search evaluation carries `{ doc, moduleUuid, lookup }` and derives a
separate context for every prompt's default, hidden value, condition or lookup
filter. A single-expression helper requires that expression's own context.
A table lookup's nested filter obtains its lexical row context from the typed
expression path, rather than inheriting a caller's case-type bag.

Preview never grows a second interpreter and never rewrites an expression
into a value before printing it. Every surface (form logic, prose outputs,
Connect, form links, navigation display conditions, Search defaults, hidden
values, conditions and checks, lookup filters, case-backed choices) builds its
slot's wire tree with the one device emitter, `toWire(expression, { target:
"preview" })` with its actual slot-derived `ExpressionContext`, prints it with
`serializeWire(tree, { target: "preview" })`, and evaluates the printed text
with Preview's evaluator over instances shaped like the device's. A label or
hint reference prints the same way, as the XForm's `<output>` for it reads
(`labelRefs.ts`). The Preview target differs from the wire in one addressing
rule: a query-bound repeat's flattened rows carry `@id` / `@index` and have no
`item` step (`formExpressionRuntime.ts::previewFormNodeProjection`). Every
lowering is therefore the same code in Preview and on the wire. A form
runtime prints each slot once and holds the text for its own life
(`formExpressionRuntime`); the text depends on the runtime's bindings, so the
memo belongs to the runtime, never to the document. A lookup-backed choice
list prints the wire's nodeset (`lib/commcare/lookupOptions.ts::lookupOptionsNodeset`,
shared with the XForm itemset and the Search prompt) and evaluates as Core
evaluates the itemset, over the fixture instance built under each table's
XForm id (`lookupEvaluation.ts` reads each selected row node back as its row).
A `table-lookup` prints the wire's `instance('<id>')/<tag>_list/<tag>[…]`
read: a no-match is Core's empty node-set, and missing and stored-empty cells
both read blank, the fixture boundary's semantics. Form logic reads a table
under the ID the XForm declares for its fixture. This is the tag for an
ordinary name and `item-list:<tag>` for a name the runtime also uses. A
form-link slot reads the same table under `item-list:<tag>`,
the id the suite declares (`includeFixtureAliases`).

A restored lookup table can have a storage index. Its first physical row supplies the template for an indexed fixture. Positional predicates see the iteration order of the selected platform, including the order after leading indexed comparisons. The full-scan iterator can use a covering index. Android switches to dense record-ID iteration above 1,000 and below 100,000 rows for a freshly rebuilt table. A choice retains its original fixture-row identity across these orders. The Android and Formplayer comparisons live in `proof/editors/test_lookup_itemset_position.py`.

Data is ONE Project fixture snapshot (definitions + complete ordered rows for
the doc's referenced tables): `PreviewLookupDataProvider` fetches it
generation-keyed on the reconciler scope epoch, refreshes per-table on the
Project lookup clock, and installs it on the `EngineController` like the
preview identity. **COVERAGE, not presence, decides evaluability**: the
snapshot covers only the tables referenced at fetch time, so every surface
asks the coverage predicates (`lookupOptionsSourceCovered` /
`predicateLookupsCovered` / `expressionLookupsCovered`) first and treats a
miss as its loading state — a validly committed edit referencing a
new table/column degrades gracefully while the refetch lands, and the
`requireTable`/`requireColumn` throws fire only on a genuinely bypassed
validator. An engine CAPTURES the snapshot at activation — choices stay
stable within a form session (the wire's install/upgrade fixture semantic)
and the next activation picks up the refreshed cache; an arrival rebuilds the
active engine only while its capture fails to COVER the form's carriers
(cold load, or a valid rebind the capture predates), with edited and touched values
restored. Choices are engine values: the DAG's `choices` expression
re-filters on any filter-answer change (the device's prompt-rebuild), and a
selected value the rebuilt choices no longer offer is unselected (token-wise
for multi-select), cascading through the ordinary topo pass.
`FieldState.choices === undefined` is the typed loading state, and each
choice carries its source row id as display identity (lookup rows guarantee
neither unique nor non-blank values). The predicates take form-logic and
form-link carriers too: `lookupEvaluation.ts::formLogicLookupsCovered` asks
`expressionLookupsCovered` of every expression slot of the form, its
questions, Connect block and links (`expressionSlotValues`), and
`formEngine.ts::lookupDataCoversForm` adds it to the choice sources. Printing
such a read needs the table's naming, so `EngineController` holds back an
entry whose logic reads a table the snapshot does not cover, and
`setLookupData` starts that entry once a covering snapshot arrives. A
same-entry rebuild that has to wait (an edit added an uncovered read
mid-entry) keeps its entry key and the checkpoint it began with, and the
covering snapshot resumes that entry with its answers; opening the form again
while it waits starts a fresh entry instead. While it waits the controller
watches the document, so an edit that removes the uncovered read (or the
form) starts or resumes the entry without a new snapshot, and
`EngineEntryState.lookupWait` says why it waits: `loading`; `error` when the
lookup load failed (`setLookupLoadFailed`, from `useLookupPreviewData.tsx`),
which `FormScreen` offers to try again (`usePreviewLookupReload`); or
`unavailable` when a snapshot read for exactly the tables the document
references (`setLookupData`'s `requestedTableIds`) still lacks one, which
`FormScreen` sends back to Edit. The provider compares snapshots by Project
revision and the tables read, since an edit that reads one more unchanged
table reads a snapshot at the same revision. `engineControllerLookupWait.test.ts`
holds these paths.

Navigation display conditions (`displayConditionEvaluation.ts`) evaluate at
render through the same printing path: module conditions gate the home
screen's module list; form conditions gate the case-list screen's
post-selection form menu and whether a form the worker chose before the case
still opens (over the device
snapshot, reading the chosen case through the suite's own casedb walk keyed on
`session/data/<datum>`, with the same suite emitters `compiler.ts` writes the
attributes with; the menu's session also holds the case list step's map, so
`chosen-case(<parent menu>)` reads the parent menu's datum under the id the
form's entry prints it, `entryDatumIdResolver`) and the module screen's
forms-first list. A condition that
reads case data is `pending` until the snapshot covers it. Raw absent-node semantics hold — absent
string-unpacks to `""`, numeric ordering yields NaN, no presence guards.
Visibility is three-valued: a carrier-bearing condition without loaded data
is `pending` (placeholder, never a guess); hidden items surface through the
ghosted "Hidden items (N)" reveal with `summarizeFilter` summaries; edit
mode never hides. A condition is evaluated as stored
(`displayConditionForEmission`): nothing inside it is absorbed, so
`x and never` still waits for `x`'s data.

Menu choices use `menuScreenLayout` on the current screen, including the
forms offered after a case selection. Grid and list presentations preserve
command order, button names, keyboard activation and the current case.
Web Apps grids omit spoken labels. Android grids play a label on hold and
Preview also offers a keyboard-accessible player. A list offers the player
beside its choice on either platform.

An item off the menu (`hiddenFromMenu`) is `hidden` before its condition is
read, and a module off the menu takes its forms off with it, and its child
modules too unless it shows its forms in the menu above, where a child that
keeps its screen stays on the app's first menu by its own condition, as on
both runtimes; its reveal summary reads "Off the menu" (`menuProjection.ts::
OFF_THE_MENU_SUMMARY`). App Tests cannot open one from a menu. Preview plays
the platform it runs as (`lib/preview/platform.ts`): after submit, a link's
target hidden by its condition opens on Android and lands where Web Apps lands
it on Web Apps (`afterSubmitHiddenTarget`), and an entry point keeps display
conditions on Web Apps unless it ignores them and ignores them on Android
(`entryPointDisplayConditions`). `firstMenu` opens the app's first screen on
both; `app_home` opens it on Web Apps and the device home screen on Android
(`postSubmitAppHome`); and `parentMenu` opens the parent module's screen with
its selection kept. On Web Apps a form target off the menu or whose condition
is false lands on its module, and a target the menu hides lands on the screen
that would have listed it (`menuScreenOf` of a form's module, `menuTileScreenOf`
of a module), walked up while that screen's own entry is hidden
(`afterSubmitRouting.ts::afterSubmitTargetVisibility`), as Formplayer's
`MenuSessionFactory.rebuildSessionFromFrame` walks the frame only through the
menus it would show.

A module's case list menu entry (`Module.caseListMenuItem`) plays the runtime,
formless or beside forms. `menuProjection.ts::previewCaseListMenuEntry` lists
it after the module's forms, under the item's label unit when it has one and
the module's name otherwise, with the item's icon; a bare case list
(`moduleIsBareCaseList`) keeps its landing, since the menu is its list. The
entry is a view command, and Core lists a view only while the session still
needs one of its datums (`MenuLoader.addRelevantCommandEntries`,
`getNeededDatum(e) == null` skips it); before listing a screen Core collects
every datum all of the screen's entries need first, on each screen on the way
(`getDataNeededByAllEntries`). `engine/caseListEntryListing.ts::caseListEntryStillNeedsDatum`
replays that over the datums the suite prints (`caseListSessionDatums`,
`entrySessionDatums`), and the entry is listed only where it holds. No
screen shape short-cuts it: a forms-first submenu under a case-first parent of
the same case type does not list its entry, because the parent's screen
already chose that case. Where it is listed, choosing it opens the case list.
A case-first screen lists nothing before its case is chosen, and then lists the
entry only where its datums go past that case (a menu showing its forms there
whose list chooses a child of the chosen case, say); the screen's own menu's
entry chooses exactly the chosen case and is not listed. Once a case is
chosen Preview opens a form only where one was requested (the form the worker
chose before the case, a link's or a retained command's), as that form's
command names its entry, and it opens without listing the menu, so no
display condition is read on the way, whatever it would say: Core reads a
command's condition only as `MenuLoader` lists a menu; otherwise it lists the
menu, however many forms it shows, reading every condition there
(`menuProjection.ts::previewRequestedForm`, at every choice site of
`CaseListScreen` and in `app-tests/navigation.ts`). What a list goes on to
once its case is chosen is `previewCaseListContinuation`, which
`CaseListScreen` and the menu-screens producer both read. A form the worker chose
from the menu after its case sits above the case in the session, so one step
back from it stops on that menu with the case held and a second reaches the
list with nothing chosen (`CommCareSession.stepBack` pops the form's command
and stops where the session waits for a command, `shouldPopNext`; Android
shows `MenuActivity` there and Web Apps the selections less the form). Its
target carries `formChosenAfterCase`, naming the list that chose the case
and, where that list's own form menu listed the form, `fromCaseListMenu`.
Each step has its own place in the browser's history, as each is a step of a
device's session. Choosing a case on a list that goes on into its own form
menu opens that menu on a history entry of its own at the list's URL, pushed
after the list, or in place of the case's details the choice went through,
which a device leaves behind (`CaseListScreen`'s `holdFormMenu`,
`navigate.holdPreviewMenu`); the Preview session that held them (the
session store's `previewSessionId`) keeps the held cases for the entry, in
the entry's record (`lib/routing/previewHeldMenu.ts`,
`lib/routing/previewEntryRecords.ts`), never in its history state, the list
shows its menu exactly on an entry that holds one in the session running now
(`previewCaseListHeldChoices`), and a form chosen there is pushed after it.
So Back off the form lands on the menu with the case held, Back off the menu
(its own Back, the strip's Go back or the browser's) reaches the list with
nothing chosen, and Back, Forward and Back land where a device's steps do. A
change of worker, platform or Preview run starts a new session, so Back onto
an earlier menu's entry shows the list: a case the previous worker chose has
no standing in the next one's session. A language change on the menu keeps
the menu one lens deeper, and the menu's own Back steps past all of its
entries at once and keeps the language, as a device has no language history
(`useClientPath.ts::stepBackOffPreviewHeldMenu`); where no list entry is
behind the menu (a deep-linked case's details opened with nothing before
them, a menu its case's crumb opened again from a form that is not right
after the menu), its own Back shows the list in the menu's entry instead
(`previewHeldMenu.ts::previewHeldMenuBack`). The case's crumb on a form chosen
from the menu steps back onto the menu where the form was opened from it
(`navigate.reopenPreviewHeldMenu`), as a device's Back off the form does;
a menu screen's case crumb always reaches that menu screen, whatever target a
list's form menu left in the session. A menu screen holds the case
in its selection, on the module's own URL. The marks are written by
`previewCaseListMenuChoice` and `previewMenuScreenChoice`, which the
producer calls too. Every route from a form back to a list (a refusal's
Choose another record and Back to the list, a before-case form's crumb)
goes through `previewCaseListReturn`, to the list that chose the case
holding no form, or to the form's own list holding the form where the
worker chose it before the case; the list reads its held form through
`previewCaseListFormRequest`, which ignores a form chosen after its case,
and the trail names that held form alone. The trail follows the session's
steps as Web Apps' does: a form chosen before its case reads menu, form,
case, and one chosen from the menu after its case reads menu, case, form,
whose case crumb (`holdsCaseOn`) reaches that menu with the case held. A
menu screen's trail names each case its session holds after the crumb of the
menu that chose it, App / Patients / the patient, as Web Apps' trail grows one
crumb per selection (`previewBreadcrumbs.ts::withHeldCaseCrumbs`, over
`previewMenuHeldSelections`), as Formplayer adds each step's breadcrumb
(`MenuSession.handleInput`) and Android's form title names each step of the
frame (`CommCareActivity.getTitle`). A list, a case's details and a form
name the parent cases their menu goes on with the same way (`heldBefore`,
over `previewSelectionsBefore`; `previewBreadcrumbs.ts::previewTrailHeldCases`
picks the cases for whichever screen is on show), so a submenu's list reads
App / Households / the household / Members. A parent case a list off the trail chose (a
`parentCaseModuleUuid` naming a menu elsewhere), or a forms-first menu's list
on the trail chose for its submenu (`PreviewHeldCaseSelection.askedForBy`),
was asked for by the next menu's command, so its crumb follows that menu's crumb, before the menu's
own case, or follows the form a form-first menu chose before its cases, and
it reaches the screen after it (`parentCaseOn`): that menu's list asking for
its case, the menu itself where it was the last case chosen, or the list
holding the form. Each
crumb cuts the session back to the screen it names, as Web Apps'
`spliceSelections` does: a crumb to a menu or to the first menu lets a held
target go (`previewTargetAboveForm`) and every menu's chosen case but those
held as its menu's command was chosen (`previewMenuSelectionsLetGo` over
`previewSelectionsBeforeCommand`: what a case-first menu above holds, never
a parent case a forms-first menu's list chose after the command), so a
case-first menu's crumb asks for its case again, and so does a submenu's
whose parent case its forms-first menu's list chose; a case's crumb keeps every case
chosen up to it (`keepsCasesOf`), a parent case a list off the trail chose
included, and lets every later one go. A menu's crumb, a form's and the
crumb of the form a list holds keep the cases named before them the same
way (`previewBreadcrumbs.ts::previewBreadcrumbLetGo`, the one cut the strip
runs): a menu after a parent case a list off the trail chose keeps it, and
the crumb of a form chosen before its cases lets go the parent case asked
for after the form's command, as Formplayer asks for it there. The list then
asks for it again and still holds the form: a parent case selection keeps
the form the list it resumes holds
(`components/preview/screens/moduleScreenNavigation.ts::previewTargetKeptForParentCase`,
in `ModuleScreen`'s redirect to the selector and the selector list's
continuation), so the form opens once the case is chosen. A crumb lets the searches past its
screen go too (`searchStanding.ts`, § The completed-search context). A menu's command names no
entry, so even with one entry under it `CommCareSession.getNeededData` finds
none for the menu's id (`getEntryForCommand`) and asks for a command; Android
opens `MenuActivity` there (`HomeScreenBaseActivity.handleGetCommand`) and
Formplayer advances past it only under `cc-auto-advance-menu`
(`FormplayerPropertyManager.isAutoAdvanceMenu`, off by default), which Nova
never writes, so the rule is one on both platforms. Edit mode lists every entry
(`caseListMenuEntryOf`). A case list opened from the entry
(`CaseListScreen`'s `openedFromCaseListMenuItem`: a bare case list, a
forms-first menu's list with no form chosen, or on a case-first screen the list
of a menu showing its forms there whose entry is listed) routes a chosen case
by `caseListMenuItemRoute.ts::caseListMenuItemSelection` instead of opening a
form. Web Apps steps back (`step-back`, Formplayer's
`MenuSession.getNextScreen` stepping a view command back): the entry still
needs the choice, so the list shows again with nothing chosen. Android returns to the
phone's home screen (`device-home`, which sets `previewAtDeviceHome`). With
Details columns a chosen row shows its detail first; on Android the detail's
button is the runtime message `detailDone` ("Done",
`caseListMenuItemDetailAction`), which returns to the list with nothing
chosen, and on Web Apps it is Continue and then the route. Without Details
columns a chosen row takes the route at once.

## Value persistence across engine recreation

Blueprint mutations in edit mode recreate the engine. The engine hook snapshots live-mode values before recreation and restores **edited or blurred answers**. Fields the user has left alone pick up the new engine's defaults — this is what makes editing a `default_value` expression in edit mode immediately visible in preview.

## Resolved preview identity

`engine/identity.ts` is the ONE identity contract every preview surface speaks — Search/Results session evaluation, form XPath's `commcaresession` user data, the SQL compiler's session bindings, and the acting user behind case writes. Providers are the sole constructors of `ResolvedPreviewIdentity`, and every provider must present a persisted user id: `previewAsMe` and `previewAsPersona` both refuse without one, and no session-only pseudo-persona is constructible. The device is a separate input, merged by `previewSessionValues(identity, device)` (§ Platforms): the identity carries the worker's `userid` and `username` and the user data, never `deviceid` or `appversion`, and `samePreviewIdentity` never compares a device.

**Two ids, and they are NOT interchangeable.** `actorUserId` is the signed-in member and the ONLY thing that ever authorizes. `ownerId` is the CommCare worker the preview acts as — the `owner_id` stamped on rows it writes and what `session/context/userid` resolves to. Previewing as yourself makes them the same string; previewing as a persona makes `ownerId` that persona's UUID while the member still authorizes. `ownerId` is authored blueprint content, so keying an authorization decision on it would let an app choose whose data a request reads; `resolveAuthorizedPreviewContext` passes `actorUserId` into the locked authorized-app snapshot before resolving any persona and threads `ownerId` through `withProjectContext(projectId, actorUserId, ownerId)` as the worker only, and the consumer tests pin that the two cannot be re-conflated (including Project-scoped lookup reads, which always use the actor). A Server Action accepts a persona SELECTOR (a uuid) and resolves it against the committed document; it never accepts an identity.

**The usercase reading is the ROW, not a second computation.** `commcare-user` is materialized per app and worker, and `#user/<prop>` on the wire resolves against `casedb` — so once a form can write through `usercase_update` a computed projection and the row diverge the moment a worker answers. They diverge without that too: the sync's never-remove diff keeps a key on the row after the catalog drops the property, while the projection forgets it. The derivation survives as the materializer's INPUT (`lib/domain/usercase.ts`), and `resolveAuthorizedPreviewContext` reads back what the row holds. Never compute the usercase independently here: only the row stays equal to what the device holds. Creating a missing row is a case write, which the case store authorizes against the member's `edit` capability, so a Project viewer's Preview never attempts it (`previewAuthorization.ts::withMaterializedUsercase`, `mayCreate`): it reads the row where an editor's Preview or the commit path made one (`syncUsercaseRow.ts::storedUsercaseProperties`), and the derived record where none exists. Both evaluators then give that record's answer: a form's read prints it, as the device snapshot holds no row for the worker (`previewWorkerPropertyBinding`), and a read compiled to SQL (a list's filter, column or order) answers from it where the store holds no row (`previewSessionValues` carries the identity's `usercase`, which `previewCaseStoreBindings` binds as `TermBindings.workerRecordWithoutRow`), so a list and a form of the same app read one worker (`engine/__tests__/previewViewerUsercase.postgres.test.ts`). Its case id is distinct from the worker's identity: materialization, submission writes and durable device patches resolve the app-scoped `hq_user_id` join, preserving historical row ids. Previewing as the same signed-in member in different apps therefore keeps independent stored answers.

**Two readings, because the wire has two.** `session` is `instance('commcaresession')/session/…` (`SessionInstanceBuilder.addMetadata` + `addUserProperties`); `usercase` is the `commcare-user` case `#user/<prop>` reads (`sync_usercase.py::_get_user_case_fields`). Same authored data, different built-in keys — `first_name` in the usercase, `commcare_first_name` in the session block — so collapsing them would make one of the two lie. The serializable session projection also carries `userPropertySlugs` (custom UUID→CURRENT slug), which is binding metadata rather than worker data; `previewUserPropertySlugMap` turns it into the typed emitter/compiler map. Thus `session-user-property`, in record slots and form logic alike, evaluates against the same property after a rename without rewriting the stored tree, while name-backed built-in/external arms remain literal. Every session/usercase read uses an own-key lookup, so authored `__proto__` and `constructor` values cannot inherit from the object prototype. **The three location keys diverge, and it is easy to get backwards**: `get_user_session_data` writes all three or none, so the session block omits them while nobody is assigned anywhere, but `_get_user_case_fields` takes an `else` branch to `''` for all three, so the usercase always carries them. Values are otherwise honest: `commcare_project` is ABSENT in BOTH projections until a deployment names one (the domain is never empty on a device, so an empty value would be one no worker can hold), and the worker's name rides as `case_name` rather than `name` (HQ pops `name` into the case's name and never writes it as a property), while the session's first/last/phone keys and the usercase's first/last/phone/email keys are PRESENT, derived when possible and empty otherwise, because HQ writes those slots unconditionally. `user_type` IS present and reads `"standard"` — HQ sends the key only for a practice user, but every `commcare-core .../User.java` constructor calls `setUserType(STANDARD)` before `UserXmlParser::parse` applies any `<data key>`, so the device always has it and a condition on it must behave the same here. A DECLARED property with no value is present-and-empty, matching HQ's `UserData.to_dict` seed, while an undeclared key is genuinely absent. The session instance (`xpathInstances.ts::commcareSessionXPathInstance`) holds `user/data` with no wildcard template, so a read of an absent key is Core's refusal (`DataInstance.hasTemplatePath`, then `XPathNodeset.unpack`), never a blank: a menu or Search screen that reads one shows the data refusal in place of the screen (`engine/dataRefusal.ts`, subject `worker-information`; `HomeScreen` and `ModuleScreen` hold it as state through `readPreviewScreen`, so no error leaves the render for Next's `onCaughtError` to log) and a form stops at entry, as Formplayer and Android fail the screen (`MenuLoader`'s load exception, `MenuScreen.init`, `MenuAdapter.showAnyLoadErrors`; `MenuScreensRuntimeTest` reads both on `worker-place-read`, each worker over its own parse of the suite, because Core checks a parsed expression's path only until the check first passes, `XPathPathExpr.templatePathChecked`, so an install that once read the key for another worker reads it blank afterwards; Preview reads as the worker's own install does). The one exception is `commcare_project`, which every device holds and Preview leaves out until the app is published to one project space: it stays a template and reads blank. After the gate refuses a session read by name of a key that is not built in (`undeclared-worker-field`) and a read by name of a declared slug (`worker-property-read-by-name`, so every declared read is its identity, which a declared property's present-and-empty seed always answers), the absent keys a Nova app can meet are the place keys of a worker assigned nowhere. A screen reads only the menus' conditions Core reads on it: `menuProjection.ts::previewModuleOwnVisibility` and `inheritedModuleVisibility` read each module's condition when a screen first asks (`LazyModuleVisibility`), so one menu's refusal stops the screens that list it or are its own and no other, and routing reads a refused menu as not shown (`previewRoutingModuleVisibility`) so the location lands on the screen that shows the refusal; Web Apps' after-submit walk reads a refusing condition as hidden too (`afterSubmitRouting.ts::refusedAsHidden`), so it stops on the screen that lists the item, which shows the refusal as Formplayer's rebuilt session fails there, and an entry point that keeps display conditions refuses with `entryPointLaunch.ts::ENTRY_POINT_DATA_REFUSAL`. A case-first menu reads its forms' conditions once the case is chosen (`MenuLoader.addRelevantCommandEntries`), and `CaseListScreen` holds a refusal there as the form menu's state (`readPreviewScreen`), never as an error out of a click or a render. Every read compiled to SQL binds the worker's session with `TermBindings.sessionUserAbsent` (`runtimeBindings.ts::previewCaseStoreBindings`, and the submission program): an absent key throws `AbsentWorkerFieldError` as the read compiles, except `commcare_project` (`workerSessionKeys.ts`), which reads blank. The case read actions map it (`serverDataRefusal.ts::serverPreviewDataRefusalOf`, as App Tests do) to the `data-refused` arm, so a case list whose filter, column, order or search reads the key, a case's Details and the persistent tile show the refusal in their place (surface `list`) and nothing reaches telemetry; a Search runtime value that reads it comes back as `SearchCsqlRuntimeWire.dataRefusal`. The Search screen holds its refusal as state too. As it opens it reads what Core's query manager reads as it is built, on Web Apps and Android alike (`RemoteQuerySessionManager`'s constructor, which Formplayer's `QueryScreen.init` and Android's `QueryRequestActivity` both run): each starting value and hidden value, each choice list's rows (`refreshItemSetChoices`: a table with no rows, or a row filter over a key the worker lacks), letting go each chosen value of a starting value those rows do not offer (`checkForValidSelectValue`, `searchRunState.ts::refreshSearchChoices`), each required condition, and the check of each field a starting value still answers (`searchRunState.ts::openSearchRunState`, `useSearchInputRunState`'s `refusal`), though Android then marks nothing required and checks no answer. Core gives that choice pass one round per prompt (every Search field, a hidden one included), and the round that lets a value go is still dirty, so losing a value on the final pass fails the search. An independent choice needs at most one clearing pass and one clean pass. A filter reading a sibling prompt may need further passes in declaration order. A single field with an unoffered starting choice already exhausts its pass ("Invalid itemset state"): Formplayer answers with that error and Android's `QueryRequestActivity`, which catches only an `XPathException` there, stops. Preview refuses the screen there (`searchRunState.ts::refreshSearchChoices`, reason `unoffered-starting-choice`, subject `starting-choice`), naming the field and asking for a starting value its list offers; a screen of two or more prompts lets the choice go. The screen opens only over lookup data that covers those reads (`searchScreenOpeningCovered`): until it arrives the run state is `pending`, holds no field, refuses nothing and launches no automatic search, and Results that open on the default search say the search is getting ready; a lookup load that failed opens it over what the data covers. Formplayer builds that manager before it runs an automatic search (`QueryScreen.init`), so a menu that opens on its results refuses there too, Search pane or not. The Search action's condition refuses the whole list (`CaseListScreen`'s `searchActionRead`), and a check of an answer the worker typed refuses when Web Apps judges it (`SearchInputForm`). `SearchPromptRuntimeTest` holds Core's manager to each of these on `prompt-worker-place`, and to the starting answers each opened screen holds, a starting choice the list does not offer let go (`unoffered-choice`) or failing a screen of one field for every worker (`unoffered-choice-alone`). A list that opens first keeps its cases and shows the refusal in its Search pane (or, with no field to fill in, in place of its Search button), holding no search; a menu that opens on its search or its results shows it in place of the screen. App Tests and the form check open the Search screen through the same `openSearchRunState` (`searchEvaluation.ts::evaluateSearchSnapshot`, `evaluationContext.ts::formsReadSearchFormAnswers`), so they refuse at the same step: a menu that opens on its search or its results refuses as it opens, and a list that opens first keeps its cases and refuses a Search press. The assigned-case exclusion is a rule of the Results read, which Preview evaluates as it reads Results and words as the list's; App Tests and the form check hold its refusal as data (`searchEvaluation.ts`'s `exclusionRefusal`) and throw it, named the list's, only where their records read reads Results (`serverSearchRead.ts::serverRecordsRead`), so a menu on its Search screen refuses nothing for it. A form of a menu whose forms read the search opened with no completed search behind it (a form link, an entry point), which Web Apps rebuilds through the menu's query step, opens that Search screen too, in Preview's form screen (`caseListRegistration.ts::readFormSearchAnswers`) as in the form check, so it reads every hidden value, required condition and check there and refuses in place of the form. A form whose case blocks read the key (an operation's owner, values, name or conditions, the open and close conditions) is refused when it opens, or when a row of the repeat that carries the operation exists (`dataRefusal.ts::caseBlocksReadAbsentWorkerKey`), since Core calculates those binds as their nodes exist (`WorkerIdentityRuntimeTest` holds Core's form entry to it on `worker-place-owner`, an owner read from the worker's case-sharing group). These SQL and case-block checks are static, so they refuse a read inside a branch the device never takes, and a list with no cases, which a device never evaluates a filter or a column over.

**The running app reads what the worker's device would hold, and it is a
SEPARATE axis from identity.** CommCare does not filter a restore by
ownership; it takes a fixpoint that ownership only seeds, so previewing as a
worker legitimately shows fewer cases than the builder's case data does
(`lib/case-store/CLAUDE.md` § Restore scope is the rule). The owner set is the
persona's own uuid plus every place it receives cases from
(`lib/organization/ownerSets.ts`); previewing as the member is a worker
assigned nowhere, so it is their own id alone.

A search is not a restore. A Results read of a module with an effective Search,
once its search has run (the completed search of a menu whose forms read it,
or a submitted Search action, the menu's own default search included), and the Details and selections of cases chosen from
it, pass a search population instead of a restore scope
(`QueryArgs.searchPopulation`, `lib/case-store/CLAUDE.md`): the Project's open
cases of the module's case type, with the owner exclusion and filters, as HQ's
case search reads them, each row marked `heldOnDevice` by the worker's restore.
Choosing a row the device does not hold claims it (`searchClaims.ts`). A claim
is a case row posted at the chosen result, as a case form opens in a menu
whose forms read the search, or by a Web Apps entry point's launch. A menu
claim uses `claimSearchedCasesAction`. For an Advanced form's own choice,
`claimFormSearchResultAction` verifies the pending step and the submitted
Search against the same signed opening that will receive the result. A
parent required by the source menu has no part in that Search. Web Apps
still checks the form's local list after the claim. A several-case list's saved
selection is also the source of its claim. The server checks its audience, the
current app revision and every selected record's membership in the completed
Search in one transaction. Only records absent from the selection's restore
are posted as claims. A retry can keep an existing claim, and the browser
receives a count. A reload keeps it; **Release
claimed cases** in the identity menu closes the running worker's claims. The
running screens post through `hooks/useClaimSearchedCases.ts` and go on once
the claim has landed: a chosen result continues, and a form whose entry holds
the claim (the chosen cases and, under a selected parent, the entry's other
case datums, `parentSelectClaimChoices`) opens on a device that holds them. A
claim that did not land keeps the worker where they were with its reason.
A claim that lands after the worker has moved on (a crumb, Back or Forward,
leaving Preview, another worker) goes on to nothing: `CaseListScreen` holds
the menu or opens the form only where the worker still is
(`useClientPath.ts::readBuilderHistoryMove` and the Preview session, read
as the choice was made), as it does for a several-case selection checked
after the worker moved. Until the device snapshot holds every id of the claim in flight, the screens
pass those ids to `deviceCasesHoldingClaims`, so a menu condition that reads
the device's cases waits rather than reading a claimed case as missing. An App
Test journey writes its claim rows in its own namespace (`app-tests/CLAUDE.md`).
`engine/evaluateForm.ts`'s capture runs no search and belongs to no running
worker, so it claims nothing and reads the restore closure alone. An entry
point is not a search: it opens only cases the worker's restore holds,
claimed cases included.

It rides on `AuthorizedPreviewContext`, NOT on `ResolvedPreviewIdentity`. The
identity is the one contract the browser and the server both speak, and the
browser cannot derive this — expanding a persona's assignments reads the place
tree out of Postgres. A server-only field on the shared identity would make
the client's copy quietly wrong, and `samePreviewIdentity` would then compare
a field only one side can fill.

Running screens opt in; builder chrome does not. A browse list's Results, the
canonical Details URL read, a case-loading form's preload, and the persistent
tile pass it; a search's Results does not. The case workspace, sample data, and the rename preflight do not.
`loadCaseDataAction` serves both, which is why it takes an explicit
`deviceScoped` argument rather than deriving one from the context — the
review dialog shares that action, and a derived scope would have silently
stopped it from opening the very rows it exists to inspect.

Fewer rows than the builder shows is not data loss, so `RestoreScopeNote` says
so beside a browse list's Results (a search's Results shows none, because HQ's
search is not a restore): how many cases the same query matches that this worker
would not have, named to the worker. Same doctrine as `HiddenItemsReveal` —
authoring-only inspection sitting BESIDE a runtime-faithful list, never a
blend of the two modes. It cannot list the rows, because the preview never
loaded them, which is the point. That count also OUTRANKS every other empty
state on the screen: the other causes are each read off a tenant-wide count,
so an empty restore over a populated project would otherwise report "no case
data" or blame the worker's Search values, next to a note saying the project
holds hundreds. `restoreScopeEmptyCopy` is the copy that arm renders, and
`PreviewWorkerLabel` is a discriminant rather than a name because previewing
as yourself reads in the second person and as a persona in the third.

`useRestoreScopeKey` is what makes a cached read follow its worker. The scope
is resolved server-side from the persona's assignment, the level catalog, and
the place tree — and the place tree is not in the document, so no doc
subscription can see it move. The hook signs all three (the builder stream's
organization poke covers the Postgres half) and every running surface folds it
into its request identity. Without it the preview keeps serving the previous
worker's rows with nothing on screen to say so, which is the exact failure the
note exists to prevent, arriving through the back door.

Server side, every persona-aware running path — Results/Details reads, sample populate/reset, and submission — calls `resolveAuthorizedPreviewContext` once. It authenticates the member, resolves membership plus the committed blueprint under the same app-row and membership locks, resolves the selector from that one authorized snapshot, and binds the explicit actor/owner pair. A selector naming a missing persona returns `persona-unavailable`; it never silently runs a read or write as the member. The selected owner rides populate/reset and `submitFormAction`, so all rows the persona creates belong to the persona, while the actor remains the authorization and lookup identity. Client side, `useSelectedPreviewIdentityState()` makes selected-but-missing a distinct `persona-unavailable` state rather than collapsing it with signed-out/loading or falling back to the member for one frame. It hands on the same object for as long as it names the same worker (`identity.ts::heldSelectedPreviewIdentityState` over `samePreviewIdentity`), since a session refetch mints a new user object and its consumers compare it by reference: the refusal backstop's reset keys (`PreviewDataRefusalScope`) and the engine provider's install. A peer that fakes `@/lib/auth/hooks/useAuth` returns one user object across renders too, as Better Auth's session atom does (`e2e/lib/signed-in-auth-boundary.ts`). `PreviewShell` replaces the running screens with an explicit unavailable-persona refusal and a **Preview as me** recovery action, while `BuilderFormEngineProvider` marks the `EngineController` blocked so activation cannot execute behind that refusal. Leaving Preview clears the persona selector before edit-only sample/data surfaces become active; the next preview therefore starts as the member unless the author chooses another persona. Visual consumers of the compatibility `useSelectedPreviewIdentity()` keep the server/client hydration render identity-free, while `BuilderFormEngineProvider` opts into a warm cached session and seeds that result on the `EngineController` inside its `useState` initializer — the provider itself renders no identity-dependent markup, and child effects flush before parent effects, so an effect-only install would open every warm-session form mount's entry with no worker and no hold, then discard that entry and start a new one when the identity lands. A follow-up effect tracks later session changes. The provider installs the session through `EngineController.installSessionIdentity`: an unresolved session (`null`) holds every entry (`setPreviewIdentityPending`) before the identity goes, and a resolved one installs the identity before a held entry opens, so no entry opens against a session that is not the worker's (§ Platforms). Identity is engine-lifetime state: a materially different identity starts any active entry again (one evaluation world), a re-derived-but-identical identity is a no-op (`samePreviewIdentity`), and every replacement discards, a first identity included: restoring would leak one worker's entries into another's session. The provider and the standalone field harnesses (`e2e/lib/preview-geopoint-client.tsx`, `preview-attachments-client.tsx`) install their session through `installSessionIdentity`, so no entry runs without a worker and a session resolving finds no live entry to keep answers for. The rebuilds that keep an entry and its answers are the worker language's (`setPresentationLanguage`) and the session's Android device arriving on the controller's own install id (`setPreviewDevice`), never an identity's. React adapter tests that mount `BuilderFormEngineProvider` control `@/lib/auth/hooks/useAuth` so the session atom cannot start an unowned session fetch. Native browser tests may instead exercise the real auth hook against a controlled `/api/auth/get-session` transport, and must join that request and close their browser context. `#user/<prop>` prints the wire's walk to the worker's `commcare-user` row in the device snapshot, NOT the session block, whose built-in keys differ (`first_name` there, `commcare_first_name` in the session). An absent key reads blank at evaluation, matching the device's missing property. The signed-out projection (`previewSessionValues(null)`) carries device context only.

## Several-case selection and batch forms

`caseListConfig.selection.kind === "multiple"` changes the running selection
from a scalar row action to an ordered set. `orderedCaseSelection.ts` is the
pure collection model: insertion-order-preserving dedupe, remove, re-add at the
tail, visible-page select-all capped by remaining capacity, and stale-id removal
all live there rather than in React event handlers. Search submissions, page
changes, Details, review, Back, and compatible module navigation reuse that
same set. The quick filter changes only what is visible; it never edits the
selection. Lowering the authored maximum retains the set and disables Continue
until its size fits.

Results never nests controls. The checkbox selects; the row/tile Details action
opens one record without selecting it. The review tray is persistent, keyboard
reachable, and reports zero and over-limit states through both visible text and
an announcement. Select-all considers the current visible window in its stable
row order and reports when capacity left rows untouched. A grouped tile is still
one runtime choice whose id is the first case its card holds, the group's first
match while the list is filtered; its body rows remain display-only even in
multiple-selection mode.

Continue validates the whole set in one bounded server read: distinct ids,
Project/app tenancy, declared case type, current availability, and maximum.
Rows return in database order but are restored to the worker's selection order
before use. Missing, held, wrong-type, and newly inaccessible ids are removed
with one concrete notice; no request-per-case waterfall exists. Zero surviving
ids returns to Results rather than opening an empty form. A validation attempt
retires when its screen unmounts or its selection scope changes, so delayed
replies cannot publish an obsolete target. A current transport failure retains
the choices, releases the controls, and shows retry guidance.

A batch-consuming follow-up or close form receives the collection as a typed
target, never `caseId[0]` and never N simulated form submissions. Shared form
answers and app-level effects evaluate once. Operations that run per selected
case (the own arm, a session-targeted update or close, a create linked to the
loaded case)
expand over selected ids in selection order; an authored repeat is the outer
axis and selected cases are the inner axis. Every target is reauthorized and
type-checked server-side, and the expanded operation program, storage writes, and submission receipt commit in one
transaction. A failed target or effect rolls the complete batch back. The own
arm's writes start without a preload and apply each nonblank shared answer to
every selected case; blank answers preserve every existing
value. The authored cardinality controls that behavior even when exactly one
case is selected, so the form engine never invents a representative case value.
Its logic reads the selection through
`xpathInstances.ts::selectedCasesXPathInstance(datumId, caseIds)`, Core's
`<results><value>case id</value>…</results>` in the worker's order, under the
datum id the entry's projection gives it; `entrySessionData` holds it as
`selectedCases` and the controller hands it to every rebuild of the entry.

The submission Server Action is also an open-tab deployment boundary. A
pre-deploy FormScreen may still send its one followup/close target as `caseId`:
the action keeps that raw object for the durable request digest, normalizes it
to canonical `caseIds: [caseId]` before deriving authority or effects, and
returns the old scalar `caseId` plus flat `childCaseIds` aliases alongside the
new result. The scalar alias exists only when the canonical result contains
exactly one primary case. A real several-case result never chooses a
representative. This also lets a response-lost old request match and replay a
receipt committed by either side of the deployment.

The committed form is the authority for the submission. A client
discriminator that disagrees with its committed type is rejected before
capture preparation or case effects. The form's open and close conditions are
expressions the server evaluates over the submitted answers, with the own
arm's step (`ownCase`); a false close condition still runs the form's other
case changes atomically and changes only the close lifecycle transition.

That authority covers every case write, not just the form discriminator. The
client sends answers only, and the server builds every operation from the
committed form, so a submission cannot add a schema-valid but unauthored
property, standard scalar, child type, or child create. A receipt written
before child cases were operations keeps its `authoredChildIndex` records for
replay.

## Results order and the quick filter

The Results list reads its order from the case list's order plan
(`lib/domain/caseListOrder.ts::caseListOrderPlan`), the statement the HQ JSON
and the local suite read too. `engine/caseListOrder.ts::previewCaseStoreOrder`
builds it with `mediaOn: true` (the plan of every production export) and no
lookup naming, over the live `caseListConfig` and its owning candidate document's
catalog, with option labels and an interval's text in the language Preview
shows. `loadCasesAction` takes the live document, `moduleUuid` and `language`,
checks that the supplied settings belong to that module, and resolves its order
from that same document. Membership and worker identity still come from the
saved app. The app test runtime reads the same order.
`caseDataBindingHelpers.ts::buildCaseStoreSortKeys` turns each rule
into the case store's keys in `order` (a multi select's labels are two: the
labels, then the raw value), then the case id for paging. An unsorted list is
the plan's implicit rule on its first shown column; a read with no list to
order (the selection check by `caseIds`) sorts by the case id alone. The
availability filter's sample (`loadFilterPreviewAction`, which takes
`moduleUuid` too) is the list's first rows in that same order. The case
store compares text lowercased by code point, a number only where its trimmed
text is a plain decimal, and places blanks by the rule's `blanks` whatever its
direction (`lib/case-store/postgres/store.ts`).

The list's order and quick filter share the platform's choice of entity
loader (`caseListFilterLoading`). On a deferred list in Web Apps or a
list with an optimized field on Android, Core's
`AsyncEntity.evaluateSortData` applies `StringUtils.normalize` to each
sort expression, including an uncached independent rule. Preview strips
U+0300 through U+036F after NFD before deciding blanks and comparing keys.
The quick filter uses the same comparison for ties. A Sort by pick with
no sort expression still reads the field's original template. Ordinary
loading keeps accents, as does caching alone in Web Apps.

A column read through a relation (`Column.via`) reads the related case's value
as the device holds it, which the case store projects beside the row under the
column's uuid in `row.calculated` (`QueryArgs.related`,
`caseDataBindingHelpers.ts::runtimeRelatedReads`); its sort keys read the same
walk, and the cell and the quick filter read that value through
`columnDisplay.ts::columnSourceValue` and `columnRawText`, with the related
type's catalog entry from `ColumnDisplayContext.relatedProperties`.

Independent order calculations read case rows in the same SQL query as the
visible fields' sort rules. An Android distance rule reads the current
worker fix once per query, uses Core's rounded metres, and assigns a missing
case location the sentinel 2147483647. Changing the worker fix can reverse
the row order. A visible worker-distance field keeps this sort value even
without a rank. `runtimeRelatedReads` supplies its `distanceSortId` beside
the kilometres label for Results. The case store projects the metres once
whether or not the worker picks Distance. When two named slots display
the same distance, the first can inherit the metres key from the second.
Picking the second orders by its kilometres label and leaves the first
slot's filter value in metres. Named calculations join the
Android Sort by choices under their translated name without adding a
visible cell.

For maps, `caseMap.ts::workerMapFields` follows the physical fields of the
same order plan in Preview and App Tests. A named location in a text slot
includes the localized heading and separator in the map input, even if the
result no longer parses. A raw slot loses the address format. Android skips
the named template's layer formats. Appended ordinary fields keep their
ordinary formats.

Independent calculations using `random()` or `uuid()` follow
`PreviewPlatformRules.orderDraws`. Web Apps gets fresh draws on every page
request. Formplayer filters the whole list before paging
(`EntityScreenHelper.initEntities`, `EntityListResponse.paginateEntities`).
When all results fit, editing **Filter results** requests fresh draws.
Resetting a Sort by pick already makes that request. When only a page is loaded,
Preview's **Filter this page** narrows that page in place. It keeps the
draws and the pick, since either change could replace the cases being filtered.
Before a Search runs, the empty answer map belongs to the draft. Only a
relevant action with `searchRun.hasSubmitted` supplies a Search population,
including a blank submission or automatic Search. A fixed registration
result still has its own case IDs. Android opens a list with a Search
action on the worker's device cases. Inline Search opens on its fields
instead. Back can restore a submitted Search on a newly mounted list.
While its answers or action condition are pending, `caseListReadsResults`
keeps the device browse list and its Register action out of view.
When a table refresh leaves the Search action undecided, `caseListSearch`
pauses the read. If the action still applies, the worker keeps the page,
sort and filter. `useCaseListPage` rechecks which cases the worker can
choose on every restore change, including a new lookup manifest, and
retires choices made before that change. Android keeps each case's order
draws through that read and a visit to Details. A fresh list, Search,
Preview session or replacement of the case population gets fresh draws.
The Android load key belongs to the read identity. A form menu retires
that key and pauses the Android list that drew those values. Other lists
can refresh behind the menu. A screen awaiting its replacement keeps
its rows and scroll height. On return, rows from a previous draw cannot
stand in for a pending page. When a sort pick changes or Web Apps
redraws the order after a filter edit, the quick filter waits for that
read's comparison groups and any failures. A failure from an earlier
draw cannot stop the new read. The filter stays editable. Map actions
and row choices wait for the current results and any selection check.
The worker's surviving sort rules determine whether a list draws.
This identity affects ordering alone. Search
still uses its own request criteria, order and cutoff before any device sort.
When the quick filter reads a sort value, it uses the exact value that
ordered the case. Details reads
its own calculated columns by case ID and skips independent list sorts,
including any the short detail dropped from a named tile.
Each named text slot keeps its source field's localized heading, including
the label of a hidden sort. Its U+2005 separator remains even without a
heading. Moving the sort to another slot leaves this wording in place.
Quick Filter, Sort by and the tile pinned to a form read the same short
detail. A named tile's map reads the physical slots and any fields the
worker appends to sort the list. Even the default order can append an
address with no slot. A raw slot carries no address format.
Numeric ties use the case store's range for calendar dates.
Rechecking whether a chosen case is still available uses the same Search
cutoff and device conditions without computing the list's display or
sorting values again. A full list still evaluates eager waits for every
returned case before paging, even after a worker picks a different order.

Web Apps can open a deferred list without reading a negative `sleep()`
when earlier keys break every tie. In that case the store projects the
skipped values only for the returned page. A valid blank is an empty
string. `invalidWaits` identifies a negative wait by column and `replayLimits`
identifies a column where Nova stopped repeating a calculation. If a quick filter
term reaches such a column before finding a match, `readFilteredPage`
returns the refusal instead of partial results. The worker can still
edit or clear the filter. A wait needed to order an unfiltered list or
choose a page fails on read. The case store reports that failure with
`SLEEP_NEGATIVE`. Preview, the builder sample and App Tests show the
negative wait in the list's filter or order. Only the quick filter offers
to change or clear its text.

A `list-replay-limit` refusal explains why Preview or App Tests stopped
repeating a nested fallback or date and time calculation. Show it only
when the list needs that calculation. If a negative wait failed first,
keep that reason even when a quick filter reaches the column later.
The builder can still import, edit, export and publish the formula.
In Android Results, Core's `XPathNowFunc` and `XPathTodayFunc` read the
clock again on every visit. Preview and App Tests count actual readings
inside a reached fallback, separately for each occurrence and predicate
candidate in a cell. A 65th visit stops the list even if it uses optimized
loading. Other cells and rows start with their own allowance.
Search screen checks report `search-replay-limit` at that same threshold
for clock reads, random draws, encryption and waits. Button conditions
and the owner exclusion share this evaluator. On a list, direct the
builder to those rules, even if there is no Search screen. The calling thread
and the XPath worker share the rule. Core evaluates every `coalesce`
argument before selecting one
(`XPathFuncExpr.evaluateArguments`, `XpathCoalesceFunc.evalBody`). Reuse
only stable arguments from that pass. A later failure still wins, a
deferred path stays deferred and a new blank on a restored case invalidates
an earlier read. Keep the scope inside one check, including its predicates.
Both platforms evaluate required conditions and checks on starting answers
when Search opens. Android skips field checks on submission.

Web Apps keeps the filter on a sort pick (`CloudcareUrl.setSort`).
The next read takes `filterBeforeSort` without the text. When the entire
list fits, the store returns the cases tied on every earlier comparison
as `sortPeers` for each deferred key in active comparison order.
`readFilteredPage` checks the
remaining ties after matching. A failed wait stops a comparison only if
at least two matches still need that key. The same rule covers a whole
page of tile groups before the cards are rebuilt.

On an ordinary list the quick filter
(`components/preview/shared/listFilter.tsx::rowsMatchingFilterText`)
matches each shown column's
text, each hidden field's text (the raw property, or a hidden calculated
column's value), and each carrier's raw value, in a tile list too. A field's
text is what the device's entity holds, the string its template evaluates to
(`lib/preview/engine/caseListFilterFields.ts`, Core's
`NodeEntityFactory.getEntity` over `Text`'s `string(...)`), not what the cell
draws: a link column holds `[text](address)` on both platforms though Web Apps
draws its wording; an image map holds the `jr://file/commcare/<hash><ext>` path
of the first entry its value holds, read from the image's media row
(`components/preview/shared/useImageReference.ts`, over the session's asset
registry; a row not yet read holds no text); a calculated column holds XPath's
string of its value (`true`, `false`, a date's ISO day) though a typed cell reads
Yes, No or a formatted date. Raw tile slots and Quick Filter keep the full
`last_modified` timestamp from XML Results. Indexed Results hold a calendar
day. If a formula chooses between that XML timestamp and `now()`, the
selected value determines the text. Core reads `now()` as the worker's day
in a text field. An ordinary date and time cell shows the localized date
and time for either value. A calculated column with different scalar result
types displays that same string in every cell and orders by it, subject to
the column's chosen comparator. Results and Details resolve the expression
and slot that supplied each cell (`columnDisplay.ts::calculatedColumnContext`).
Core takes the positive branch of a saved roster test even for a local
case. A fixed label or calculation over the case alone therefore uses
the Results value on both routes. Keep the case's own storage and type
context. A local row never supplies a missing query or its answers.
In an app that also runs on Android, Web Apps still evaluates Results
columns in the case query and keeps the chosen row's calculated values
for Details. A calculation over returned records can have an empty map of
submitted answers. Android evaluates against the returned records without
the submitted answer instance. A Results-only calculation uses the current
response even when no later screen needs a receipt.
Core resolves the instance of every path in a fallback formula. A
predicate on the loaded response can still wait until its path is used.
A conversion or count forces that read even if another value wins.
On an unindexed response, a leading attribute test can compare with
the displayed case. Keep that result separate for each case. When the
filter that excludes related cases comes first, both operands of a
later comparison read the candidate.
Keep the device case database separate from that response. An Android
calculation that reads cases on the device sees the worker's restore
and pending changes in Results and Details. Neither changes the server
query, its match count or the cases in the response. A calculation
over the response alone needs no device case snapshot.
When a Search calculation supplies the value, the case query skips the
ordinary formula. An error in that unused formula cannot block the row.
When a Results field supplies the implicit order or the worker's chosen
order, its calculation runs before paging. Web Apps uses the submitted
answers for both the order and the cell, including the distinction between
an absent answer and an explicitly blank one.

On Android, Preview and App Test load every Search calculation in the
ordinary list on every eligible case before paging (`EntityLoaderHelper`
and Core's `NodeEntityFactory.getEntity`). Reaching an unloaded answer
stops the list even in a field outside the order on a later page.
Supporting cases remain available to calculations without becoming list
rows. An automatic selection with no list reads no screen fields.
For a named tile, use the final short detail to identify both the
displayed columns and the fields supplying a sort. An unplaced formula
with neither role cannot stop the list or require a tile receipt.
A visible Results column with caching or deferred loading selects
`AsyncEntity` for the whole list (`Detail.shouldOptimize`). Then
`AsyncEntity.evaluateField` and `evaluateSortData` put Core's
`XPathException` text in that cell and its sort key. An unloaded
answer and a nonnegative index beyond the last selection take that
path. A negative index throws an array access error outside the catch.
When the detail enables caching, Android also primes every non-deferred
field for each eligible case on a foreground load. An array error there
stops the first page even if the case belongs on a later page. A detail
with deferred loading alone has no such priming step. A field supplying
the order still runs before the page is chosen.
Keep an ordinary calculation failure separate from a missing Search
answer. A fuzzy filter that reaches a failed sort reports the calculation
and offers to clear the filter. A Java array in a selection diagnostic
keeps its class name. The JVM's per-object identity hash is unavailable.
Preview and App Tests refuse a decoded null character before it can enter
a sort key or a stored observation.
Keep Preview limits and unexpected errors outside it too. A failed sort does
not set the word array that Android's fuzzy filter iterates. A term
that needs those words stops filtering, even if a later field matches it.
Keep the failing column identities with the page, since a successful
formula can show identical text. Details still use the
ordinary reader. Only the case store orders the rows. It returns the sort
fields with the page. Preview then checks the remaining foreground fields
once on the same eligible cases and keeps only the page's cells. Even a
formula that transforms a whole roster differently for each case drops
each off-page value as it goes. An optimized field's translated error
text can name a table used only in the ordinary formula. The list's lookup
catalog supplies those names without evaluating that formula.

Android Results bind the worker's current location and detail language
when a list or Details opens. Keep the original template for errors.
Preview reuses a deterministic calculation over the same roster once a
row reaches it. Both values and caught failures live only for that Search
response. Each cell supplies its own template when formatting the error.
A filtered case step can read the whole roster, while an unfiltered
step can bind to the current case. Share a fixed projection such as the
first case’s name even when no function surrounds it. An invariant call
keeps its own result and can release its input nodesets. Paths and calls
that depend on the current case, its
position, a missing answer or the clock still run in the row's own context.
Share a count over the device's restored cases only after its branch
runs and only for stable predicates over fixed fields. A read of a
missing dynamic property can create a blank node, so keep that count
local to the row. A fresh snapshot always starts a fresh count.
During sorting, the evaluator keeps shared text at the boundaries of the
arguments that produced it. A selected property shared by the response,
such as the first result's notes, keeps that sharing when a text operation
reads it. A join of primary cases may overlap a join that
includes supporting cases. Both travel intact as references in each cell.
A single scalar passed through `concat` or `join` keeps these boundaries.
Both functions expand a single nodeset, and `join` also expands a sequence.
A `translate` with fixed substitution strings can translate each shared
piece once. Preserve UTF-16 units until the complete cell is formed.
A transformation that needs its neighbors must see the complete text.
A multi select's raw value is its tokens joined by
one space. An independent order calculation has a blank template, so on
an ordinary list only fuzzy search can match its sort value.

`caseListFilterLoading` follows the short detail's actual loading choices.
Web Apps uses Core's `AsyncEntity` for a deferred detail
(`EntityScreenHelper.initEntities`). Android requires a deferred or cached
detail with at least one deferred or cached field (`EntityLoaderHelper`,
`Detail.shouldOptimize`). A hidden field carries neither choice and contributes
neither flag to the detail. This includes a raw named tile slot and an
Android-only custom tile cell, both stored in the invisible format. A named
tile rebuilds its slots without those field flags and can retain the detail
flags. The filter reads the surviving sorts in physical slot order.
Preview and App Tests pass that same loading decision to Android Search
columns. A cache flag lost when building a named slot cannot turn a
failure on a later page into an error in one cell.

`AsyncEntity.getNormalizedField` calls `getSortField` for **every** field.
That makes an independent calculation's returned value available to a
substring match and gives a date its raw sort value. A field without a
sort contributes nothing unless the detail enables caching and the field
itself is uncached. In that case `evaluateSortData` uses the template
verbatim. Core lowercases it for a substring match without folding accents
and uses the original words for fuzzy matching. Otherwise Core normalizes
each value, folding accents. Every term must match, with fuzzy search also
trying the words of each field's sort text (`lib/preview/listFilterMatch.ts`,
`StringUtils.normalize`, `StringUtils.fuzzyMatch`, `EntitySortUtil.sortEntities`).
The platform rule `listFilter` holds what each runtime does around it: Web
Apps splits the typed text on single spaces, skips an empty text and, with
fuzzy search on, orders the matches closest first only among the rows the
order they were read in ties on every term (`closest-among-ties`: Core sorts
the filter's matches by score, then Formplayer sorts them again with a stable
sort by the order it shows, the worker's Sort by pick alone where there is one
and the list's order otherwise, `EntityScreenHelper.initEntities`), judging a
tie by each key's text as the case store compares it
(`caseListFilterFields.ts::caseListOrderTermsForChoice` resolves the list's
`CaseListSortChoice` once before `orderTermsTie` compares the matching rows).
Android splits on runs of whitespace and puts the closest matches first across the whole list.
Android runs an emptied box as one empty term. A pick also runs the
untouched box that way (`EntitySelectActivity.getSortOptionsList`,
`EntityListAdapter.filterByString`). The required question's asterisk follows the platform rule
`requiredMark` (`platform.ts::requiredMarkShown`): every one in Web Apps, and
on Android only where the project space's
`cc-label-required-questions-with-asterisk` is `yes`, Nova's own value being
`no`. Both read the reached project space's facts
(`DeploymentTargetProvider.tsx::useDeploymentTargetFacts`, a
`PreviewTargetFacts` of `fuzzyListSearch` and `markRequiredQuestions`), which
travel as `commcare_project` does (below): `null` where Preview holds none
(no reached project space, several, or a baseline Nova never read), and then
Preview plays a new project space's exact filter and, on Android, no mark.

Where Preview orders differently from a device: an `option-label` key over a
multi select orders by known labels in catalog order and then the raw value,
where a device also appends tokens outside the catalog; text compares by
code point, where Core compares by UTF-16 code unit (they differ only above the
Basic Multilingual Plane); rows that tie on every rule come in case id order,
where a device keeps the order its storage holds them in, under the filter's
closeness too. Web Apps compares numeric ties using Core's double precision,
including `.5`, the two signs of zero and the day number of a date. Its
epoch is midnight UTC even when the worker's day begins in another zone.
Android uses midnight in the device zone. The filter reads a calculated decimal as
the case store's number text, where a device prints its own `Double`.

## The list's Sort by

The running list's **Sort by** (`components/preview/shared/CaseListSortMenu.tsx`)
is the platform's, from the platform rule `sortMenu` and the pure model
`caseListSortMenu.ts`, over the order plan in the language Preview shows
(`useCaseListOrderPlan` over the worker module, whose sort labels
`localizedBlueprintProjection.ts` localizes). `caseListSortOptions` lists
Android's every field with a header that is not blank (a shown field always,
a blank header being written as a no-break space; a hidden field or a carrier
only with its name in Sort by, `EntitySelectActivity.getSortOptionsList`),
numbered in the list's own order before a pick; and Web Apps' sort fields
(`Detail.getOrderedFieldIndicesForSorting`): every one in a tile list's Sort
By, only the shown ones in a list of columns, where Web Apps sorts by a
clicked header and Preview offers the same fields in its menu. A pick orders
by that field alone (`caseListOrder.ts::caseListPickedOrders`, rule 11).
Picking it again turns it around, and on Android a first pick of the list's
only sort field turns it around at once (`SortableEntityAdapter.sort`).
Android keeps the earlier picks, newest first, then the list's own rules, to
break ties, since it sorts the list it holds again with a stable sort; Web
Apps sorts afresh by the one pick (`EntityScreenHelper.sortEntities`), and
new full-list filter text lets the pick go (`CloudcareUrl.setSearch`).
Preview's page-only filter keeps it as described above. The choice is
`CaseListSortChoice`, plain JSON on `loadCasesAction`'s `sortChoice`,
checked by `caseListSortChoiceSchema`. `buildCaseStoreSortKeys` resolves all
retained picks against one index of the plan and puts their keys first,
so the case store orders every page by them, and a pick
the plan no longer holds orders nothing. The choice belongs to the list's
authored identity and the platform, and a pick keeps the page.

What the list keeps of the worker's place in it (the page, the filter text,
the pick) when they come back is the platform rule `caseListReturn` and the
pure model `caseListReturn.ts`. Its own case details are part of the list, so
they move nothing. `CaseListScreen` sees a return when the list shows again
after its location stopped being current or it held a form menu, and asks
`useClientPath.ts::readBuilderHistoryArrival` how: a step back (Back, Forward,
a screen's own step back) keeps the place in Web Apps, whose list address
carries `page`, `search` and `sortIndex` (`CloudcareUrl`), and on Android shows
a new list (`EntitySelectActivity` finishes when a case is chosen), at its top
in its own order with the filter text it held when it last opened a case's
details (`saveLastQueryString` as the details cover it,
`restoreLastQueryString` in the new list); any forward step (a submission
landing on the list, a menu, a crumb, Home) starts afresh on both
(`CloudcareUrl.onSubmit`, `spliceSelections`, `clearExceptApp`). A search run
again lets the page and the filter text go and keeps the pick in Web Apps
(`setQueryData` leaves `sortIndex`), and on Android opens a new list. Web Apps
restores the place an address held, and Preview the place the list holds:
Back through several visits of one list shows the latest, where Web Apps
shows the popped visit's.

## Case tiles in the running app

A `caseListConfig.tile` turns each Results row into a grid. `caseTileLayout.ts`
resolves the geometry and `caseTileRendering.ts` turns it into declarations;
`components/preview/shared/CaseTile.tsx` is the only renderer, shared by the
Results rows, the pinned tile and Web Apps Details. Each surface passes its own layout. Both files carry the CommCare citations — read them before changing
a number.

Web Apps draws an independent Details grid when configured. Android draws ordinary
labeled Details fields. A conditional tab reads the selected record. A tab with
a row source reads its own page of records under that selected case, through
`readDetailRecordsPage`. The enclosing case read leaves out fields that need a
tab's row. The tab then binds each case, lookup row or place and uses its own
field values and ordering. The worker's restore supplies local cases, lookup
rows and places. A Search Details opening holds the Search response and exact
offered case identity in the signed Details frame. The response supplies its
case values, links and order even after another worker changes a case. Explicit
case database collections still use the worker's restore, including its
submitted case changes, when the selected case came from Search.

A signed app test can open a tab by identity, read its projected record rows and
change pages. The selecting menu and case identify the data even when a different
menu supplies the display. The signed Details frame keeps the language
under which its linked response was saved. A worker can switch languages
and reopen Details. Only the server's read of that exact response uses the
original language. Form openings still require the matching language.
Older frames with a response link and no language require a fresh Search.
An older receipt with only submitted text can still open ordinary Details.
A hold placed on the selected case prevents a later Details opening, even
when its earlier values are in the response. Search keeps a response just
for Details only when it offers a case. After an Android companion
lookup, seal the primary cases on the final page after filtering and
ranking. Keep the full response for calculations on those cases. When the
companion ranks the matches, expand joined Results text only on that final
page. Required fields still check every eligible row, even for an empty page.
Inline forms and lookup arguments may need a response even on an empty page.

**The pinned tile is one rule over the session's held cases**
(`pinnedCaseTile.ts::previewPinnedCaseTile`, drawn by
`components/preview/shared/PinnedCaseTile.tsx`). Both platforms pin the tile
of the EARLIEST case the session holds whose datum names a persistent detail
(`MenuSessionRunnerService.getStepToFrame`, `BreadcrumbBarHelper.loadTile`),
and Nova's wire names one on every datum a list that keeps its tile on screen
(`persistOnForms`) chose; several cases chosen together are another kind of
step, which neither reads. The tile shows on every screen holding that case:
a menu screen, a case list's own form menu, a case list chosen past it (its
details included) and a form, on both platforms, and a search on Web Apps
only (`searchScreenCaseTile`: Formplayer sets it on every response, and
Android's search layout holds no `universal_frame_tile`). Each screen hands
the rule its held cases in the order they were chosen:
`menuProjection.ts::previewSelectionsBefore` (the cases held as a module's
command is chosen, `previewSelectionsBeforeCommand`: what a case-first menu
above holds, which stays a step of the session whatever the submenu's case
type, then the parent cases the module goes on with, which its command asked
for) and `previewMenuHeldSelections`
(those and the menu's own, with the list that chose it, a parent menu's for a
same-type submenu), and the form adds its own case with the list that chose
it. `MenuScreensRuntimeTest` holds Core's own frame walk (Formplayer's
`getStepToFrame` and Android's `loadTile` over
`CommCareSession.findDatumDefinition`) to the case and detail this rule names
on each screen of a parent-select chain, a same-type submenu and a submenu of
an unrelated case type (`pinned-tile.tiles.json`).

Android's case details add the case they show (`caseDetailsCaseTile`): where
no held case pins a tile, `BreadcrumbBarHelper.loadTile` falls back to
`EntityDetailActivity.requestEntityContext`, the case on show drawn with the
persistent detail of the datum being chosen
(`EntityDetailUtils.populateDetailIntent`'s `DETAIL_PERSISTENT_ID`, passed only
beside the datum's details screen). So it shows where that list keeps its tile
on screen and chooses for its own datum (`PreviewViewedDatum` `list`: a browse
list, or the results of a search its forms read), and not on a search action's
results, which choose for the remote request's `search_case_id`, a datum with
no persistent detail (`searchSession.ts::buildSearchSession`, as HQ writes it),
nor for a parent another list asked for, whose datum has no details screen.
`CaseListScreen` hands the rule that case and its datum as `viewing` on the
`case-details` surface (`claimsAtResult` is a search action's results,
`selectsForParentRequest` a parent request); Formplayer's details answer
carries no tile (`MenuController.getDetails`), so Web Apps' details show only
a held case's. `MenuScreensRuntimeTest` reads Android's fallback on a list's own
datum and on a search action's `search_case_id` (the `pinned-tile` walk through
Patients' Search action, whose claim then rewinds the case into the list's
datum and pins its tile).

On Android the list is flat, borderless and aligned only in the middle, as
commcare-android draws it (`tileGrouping`, `tileBorderShading`,
`tileVerticalAlign`): `caseDataBindingHelpers.ts::readCases` takes its grouped
early exit only on `"grouped"`, so Android reads, counts and pages by cases,
`caseTileGrouping.ts::splitTileGridByGroupHeader` returns one group per case,
`caseTileRendering.ts::planTileCell` draws no border or shading and keeps a
middle cell centered and a top or bottom cell at the top (what a device draws,
`proof/android/test_case_lists.py`), and a link column shows its literal
`[text](value)` in Results rows and tiles (`columnDisplay.ts`, `linkColumnInList`).

Four things the rest of the preview has to know:

- **A tile's fields are the columns it shows.** `tileResultsColumns` selects
  the order plan's fields (`lib/domain/caseListOrder.ts`, rule 1): in a tile
  list, every Results-visible column, each with the cell `tileCellFor` gives it.
  A column hidden from Results is no field of a tile's short detail; an order
  rule on it rides as a sort row with no stored column, for which the device
  appends a zero-width carrier with no `<style>` and no square, so Preview draws
  nothing for it and it neither widens the grid's extent nor flips the tile-wide
  border/shading switch. Every cell states its size and alignment
  (`tileCellSchema`), so `planTileCell` never inherits the list's size.
- **The grid never reflows.** A tile is the device's own phone-first layout, so
  compact widths change the row's gutters and nothing else; the list holds an
  18rem floor and scrolls horizontally below it rather than crushing 12 columns,
  and from the medium breakpoint up the tile is capped at a 48rem measure instead
  of stretching to an extra-large canvas. The reasoning lives on `ResultsTiles`.
- **A grouped tile draws one card per GROUP, and that card is one choice.**
  `caseListConfig.tile.grouping` puts the tile's top `headerRows` rows on the
  group (drawn once, from the group's first case) and everything below them on
  each member. `caseTileGrouping.ts::splitTileGridByGroupHeader` cuts the
  projection, `components/preview/shared/CaseTileGroup.tsx` stacks the halves,
  and both keep the WHOLE tile's `grid-template-*` because the template draws
  header and every body row as separate divs sharing one `-cell-grid-style`
  block. The split reads a cell's START row only, never its height. **Choosing a
  group opens its FIRST case** — Web Apps clones the group's models and removes
  every non-first one from the rendered collection
  (`views.js::CaseTileGroupedListView.initialize`), so the body rows carry no
  id, no checkbox, and no handler; the running list says so permanently rather
  than inventing a per-row selection the device does not have. Reading side:
  `readCases` branches onto `store.queryGrouped` for a BOUNDED read only (the
  form's unpaged auto-selection read stays flat), `rows` stays the flat page in
  clustered order so every row-reading consumer keeps working, and the extra
  `grouped` slot carries the clustering plus a window whose unit is GROUPS while
  `totalCount` still counts cases. A grouped page is therefore unbounded in rows
  — N groups arrive with however many cases they hold, which is
  `EntityListResponse::getEntitiesForCurrentPage`'s own behaviour, not a bug to
  clamp. The slot also carries `listOrder`, the page's case ids in the list's own
  order. Under the list filter the cards are made from the rows that remain, as
  Formplayer makes them (`EntityScreenHelper.java::initEntities` filters, sorts,
  then gathers groups): `caseTileGrouping.ts::groupedPageRows` puts the page
  back in list order and `tileGroupCards` clusters the matches, so the groups
  stand in the order of each one's first match and a card's first case, which
  draws its heading and is its one choice, is its first match. Cases carrying no such connection all land in the empty-key group,
  because that is what `string(./index/<id>)` evaluates to for them.
  The form's parent-IDs datum is a separate calculation. Relative reads in
  the connection predicates can still see the visited case. A predicate's
  `current()/index/…` starts at the form datum's outer context and finds no
  index, even when that same expression found connections on the list.
- **The persistent tile is a separate read.** `PersistentCaseTile` loads its own
  row with the display config attached so calculated cells project exactly as in
  Results; the form's case read stays display-free because it feeds the engine.
  It reads the case where the list that chose it reads its cases
  (`pinnedCaseTile.ts::pinnedTileSearchReading`). Choosing a case keeps the
  signed Details receipt for the page that included it, even after paging or
  sorting. The original submitted Search and form receipt keep their own
  identities. A list whose forms read the
  search chooses from that search's results (each datum of its entries reads
  `results:inline`, and Formplayer draws the tile from the datum's own nodeset,
  `getPersistentDetail` → `getEntityFromID`), so while its search stands the
  tile reads the search population with the search's answers, a case the
  device does not hold yet included (such a menu claims only as a form opens);
  every other list's tile reads the worker's device, whose search action
  claims before the choice goes on. It sticks to the preview scroller, which is why `FormScreen`'s frame grows with
  its content (`min-h-full` + a growing frame) rather than being pinned to one
  viewport height — a sticky element can only travel as far as its containing
  block.

## Case data resolution

The nav stack carries only `caseId`. Case data is looked up by id at the point of use, not stored in navigation state.

**Per-case-type refs resolve at every reachable depth, positionally.** The engine's case data is a per-case-type map (`CaseDataByType`, case-type name → property map) built by `caseRowsToFormPreloads` with the WIRE's semantic: each reachable type's namespace binds to the row at that type's blueprint depth — the wire's case read (`lib/commcare/xpath/wire/formReads.ts`) emits a blueprint-fixed casedb walk of `depth` index hops with no case-type filter, each under the index the app links that type to its parent by (`lib/commcare/caseTypeDepths.ts::caseTypeHopMap`), so when the live parent chain doesn't mirror the blueprint's `parent_type` chain, preview and device read the SAME row at the hop count (and a depth past the chain's end reads blank on both). The rows come from `readCaseData`, which walks the bound case's `parent_case_id` chain server-side through the `parent` index edges, exactly `ancestorDepth` hops (the form's `reachableCaseTypes(...).length - 1`, client-supplied, server-clamped at 64 — any deeper `parent_type` chain is pathological authoring); the chain is ENRICHMENT — a dangling parent or a mid-walk failure degrades to the rows already fetched, never fails the load. A `#<case_type>/<prop>` read prints the wire's own casedb walk (`lib/commcare/xform/formCaseRead.ts::formCasePropertyRead`, keyed on the datum that holds the form's case, `session/data/case_id_new_<type>_0` for a registration's own case) and evaluates over the device snapshot, so Preview and device read the same row by construction. The per-type map feeds preloads only. Nova's own rows name a child's parent by that same index: a submission by its link's identifier, and sample data, `evaluate_form`'s records and an App Test's seed by `lib/domain/advancedModule.ts::ancestorLink`, that name under the relationship the app's links under it state (`caseDataBindingHelpers.ts::sampleParentLink`, `evaluationScenario.ts`; the seed takes each record's parent and index from its edge, since a row's `parent_case_id` holds only a `parent` index), so a form opened on any of them reads its parent. `caseRefAcceptMap` decides at authoring time which namespaces a form may reference. Both case-loading form types preload (`followup` AND `close`) only in the module's one-case mode — from the OWN type's entry only, since ancestor namespaces are read-only reference data, and only while the engine's supplied-under type still matches the module's (a mid-preview module retype withholds preload rather than seed field values from an ancestor's row — `ownCaseData`). Several-case mode supplies no primary case-data map at all; the complete device casedb snapshot remains available for admitted operations and after-submit evaluation. Each per-row map (`caseRowToFormPreload`) carries the JSONB document PLUS the reserved scalar columns under their canonical Nova names (`date_opened`, `last_modified`, `case_id`, …), mirroring what the device's casedb exposes.

Case-list sorting belongs to the Results composition. Equal authored sort priorities tie-break by Results position (`listColumnOrder`), never by Details; this is shared with the short-detail wire emitter. The confirmation screen independently renders `detailColumnOrder`, so rearranging Details has no effect on row query order. Both are read through `orderedColumns(config, surface)`.

Case-data authoring is builder chrome, never simulated-app UI. `BreadcrumbStrip` owns the single persistent **Case data** manager: `loadCaseCountAction` reports the complete unfiltered population, an empty type may create samples, and replacing a populated type requires an explicit warning that ALL rows (including hand-entered / Preview-entered cases) are deleted. Successful populate/reset hooks and case-bearing form submissions advance `caseDataInvalidation` for each affected materializable `(appId, caseType)`; `useCases`, `useCaseData`, and `useCaseCount` all subscribe to that revision so one write refreshes every real-data representation instead of manually reloading the surface that launched it. Results and Details edit canvases do not query one case for decoration; real values belong to the running Preview.

The Case data manager's app-wide property-rename review uses
`engine/casePropertyRenamePreflight.ts`, not an optimistic client row count.
The action authorizes current Project view access, loads the authoritative
Blueprint and mutation sequence, admits the exact exclusive rename, evaluates
the complete candidate with the current lookup-definition snapshot, and reads
all live and parked storage counts in that same transaction. Its result is
explanatory only: no write token exists. A scope change makes
`hooks/useCasePropertyRenamePreflight.ts` discard the report, and the dialog
compares its returned `mutationSeq` to the reconciler's current base sequence
so any intervening app commit requires Review again. The later save rechecks
every fact under the authoritative write locks.

Case-search scalar prompt defaults run through `engine/searchExpressionEvaluation.ts`: it emits the authored expression to the same XPath shape as the device and evaluates it with the preview XPath evaluator plus the authenticated user's session values. A date-range default yields one device answer. The pinned Core formats a human-readable pair with its lenient Java date parser and prints the day of the converted instant in the JVM zone. A fixed encoded pair survives unchanged. Preview uses the same zone and calendar for displayed bounds, keeps a failed conversion as the original text, and projects the Web Apps date input only for the visible Search. An out-of-picker answer on a submitted read must match the persisted field and the worker's starting result. Either edited bound claims the whole answer for subsequent default refreshes. `hooks/useSearchInputRunState.ts` applies supported defaults once per module, refreshes only untouched prompts when a default/session value changes, and resets submitted state on a module switch; the flipbook therefore preserves worker edits without leaking the prior module's query. `caseSearchConfig.excludedOwnerIds` evaluates once at the authenticated Server Action boundary (so `session-context(userid)` is real), before any case row exists; the shared gate rejects property and relationship reads, while literals/session/Search values and pure calculations remain available. The result splits exactly like CCHQ on whitespace and joins `caseListConfig.filter` + submitted prompts as one Postgres predicate — never a client-side post-filter.

Preview derives navigation from the effective Search action, not from the mere presence of the compatibility settings bag. An explicit zero-input Search action on the worker's list renders one functional manual Search action; what launches on its own is the author's workflow, below. An owner-only exclusion still constrains every Results query, but it mounts no Search screen and triggers no automatic transition by itself. For a prompted Search, `searchButtonDisplayCondition` gates the whole combined Search pane in the list action's pre-prompt context. A count of the worker's cases waits for the device snapshot and evaluates over its `casedb` instance. An unavailable snapshot puts a retry in Results. The condition never reacts to the pane's draft, and the pane's submit remains available whenever the action is relevant.

What a worker sees first is the author's workflow (`moduleSearchWorkflow`) as the platform plays it, decided by `lib/preview/caseListPhase.ts::caseListStep` in order: Android keeps the Search screen after a submitted search found nothing (`zeroSearchResults`); a module with no effective search is `browse`; a menu whose forms read the search (`moduleFormsReadSearch`) starts in `results` under skip to results in Web Apps. Android waits in `search` for the worker to submit the query in either inline workflow. A held Android case can open from Results; an unheld case returns to the device home with Session Refresh Required and the form does not post a claim. On Web Apps (`searchActionAutoLaunch`), with the Search button's condition holding, skip to results is `results` and search first is `search` until a search is submitted; everything else is `browse`: list first, search first and skip to results on Android, and a false Search button condition in Web Apps. A Search-first menu with no visible fields still checks its hidden answers on submit. Web Apps can offer Clear to empty them and dismiss the errors. `search` shows only the Search pane, no results query runs (`useCases` gets no case type); `results` shows a search's rows with a **Search again** ghost action that reopens Search and refocuses the first prompt, and for skip to results Search again opens the Search screen until the worker searches, as the Web Apps client asks for the query screen with a forced manual search; that request is the module's search state `manual`, which stands and lets go as a search does (`searchStanding.ts::previewSearchReopened`), so a crumb above the list, Home, a submission or a new session drop it and the menu runs its default search again, as Web Apps drops `force_manual_search` with the address's query data (`proof/formplayer/test_search.py::test_formplayer_runs_the_default_search_unless_search_again_forces_its_screen` holds Formplayer to the switch, and `proof/webapps/test_search.py::test_web_apps_forces_the_sidebars_search_and_runs_the_default_search_again_after_home` the client to forcing its own search and dropping it at Home). The default search runs where the step is `results` with nothing submitted, and those Results read nothing until it has (`caseListPhase.ts::caseListReadsResults`): their rows are the default search's, hidden values included. A search that stands on the screen is the list's standing query, whether its menu's forms read it or a Search action ran it: a list shown again takes it back with the worker's answers, and no default search runs over it (`caseListPhase.ts::caseListLaunchesDefaultSearch`), as Formplayer answers the prompts from the session's query data before it runs the query (`MenuSessionRunnerService.java::handleQueryScreen`) and Web Apps restores that query data with the page's address on a step back through history (`cloudcare/js/formplayer/utils/utils.js::CloudcareUrl.fromJson`). A search the worker left behind (a crumb above the list, a submission, Home, § The completed-search context) stands no more, so the list runs its default search again, or opens on its list, on a list Preview only hid as on one built afresh: the screen's run follows the module's search where it stands, a Search action's included (`searchStanding.ts::previewSearchRunFollows`). The list's search run and its default search belong to one Preview session (`previewSessionId` in the run's scope and in the opening, `caseListPhase.ts::caseListDefaultSearchOpening` and `caseListDefaultSearchLaunch`): a new worker, platform or Preview run starts the run over and runs the default search again with the list's settings unchanged, as Formplayer builds a new session's query screen afresh, and a Search screen refused as it opens runs none (`caseListLaunchesDefaultSearch`'s `refused`), until the refusal lifts. A list Preview only hid (a form of the menu returned to it) keeps its state; one built afresh (history returning to it past another module's list) is where the gate decides, which `e2e/tests/app/search-workflow.spec.ts` holds. Where the Search button's condition decides the step (Web Apps' search first and skip to results) and is not yet decided (the session waiting for its worker, its lookup tables loading), the screen waits, showing neither the worker's list nor the Search screen (`caseListScreenStep`); a condition whose lookup load failed is false. The `results` of a menu whose forms do not read the search is the Search action's Results (the search population, `heldOnDevice`, the claim at the chosen result). `resultsConstraintContext` reads an unconstrained empty answer on `results` as the worker's search rather than an invitation to add case data, so the empty state and the unfiltered-count probe say "nothing matched" there. Post-submit routing reads the after-submit plan, so a case form in a menu whose forms read the search returns to the module (Search) rather than to a previous screen that was the search itself.

In wide Web Apps, the Search pane belongs to the query and Results screens.
Choosing a case that opens a form menu hides the pane until the worker goes
back. This follows `isSidebarEnabled` and `showMenu` in HQ's Web Apps client.
Back waits for the returning Search and its page before restoring focus.
A manual search can replay new answers under the same submission. If
the chosen case is gone, the first match takes focus. A newer keyboard
or pointer action cancels that handoff.

On Android, a list with a standalone Search action opens on the worker's
device cases. The draft and a blank submission can both hold an empty
answer map. Only a relevant action with `searchRun.hasSubmitted` supplies
Search results, including a blank or automatic Search. A fixed registration
result has its own case IDs. When Back restores a submitted Search on a new
screen, `caseListReadsResults` keeps the device list and its Register action
out of view until the action condition and the answers are ready. If the
condition is false, the worker can browse the device list again.

Expression-bearing Results and Details reads carry the caller's actual live
`BlueprintDoc` plus module UUID. The action authorizes the app and worker from
the saved app, then parses that candidate and checks that its module owns the
requested configuration. Expression contexts, SQL type catalogs and immutable
worker-property names come from the same candidate, preserving edits made
before autosave. Localized display projections stay in the UI; requests carry
the canonical module configuration. `usePreviewMenuSource` reads the store's document, which is a
new object only when the document changes, so a write of the store's flags
never restarts an unchanged request. A menu source carries the settled document it was
made from (`doc`), and a reader that asks a whole-app question (the selection
path of `previewMenuCaseContext`) asks it of that document, never of the menu
source itself: `menuProjection.ts::previewMenuSourceOf` makes the one menu
source of a document (an answer of the table, `lib/domain/answers.ts`), and no
caller spreads a document into one. Every other answer Preview derives from a
document (presentation fields and trees, a case list's datum need, search
declarations, the search results document, the document digest) is an answer
of the same table, and Preview's sites that read the form link projection
context ask for the document's one context
(`formLinkProjection.ts::formLinkProjectionContext`) instead of keeping their
own. At action dispatch, `toRscSerializableDoc` makes the plain-object copy
React Flight accepts, including records the store holds with a null prototype.
Raw identity reads need no candidate.

React Flight omits an object member named `__proto__`. Preview encodes that
exact case property only at the action response boundary
(`engine/casePropertyTransport.ts`). NUL is unavailable to XML names and
Postgres jsonb. The client restores the name before any display, formula or
form opening reads the value. This includes the property type, related
records, completed searches and submission patches. Signed openings and stored
cases keep their original names. App Tests validate scenario records with
the same escape around Zod's record parser and an exact Ajv pattern for a
declared property of that name. A read alone grants no write.

Running Results reads at most 50 cases per page. The action clamps every caller to a bounded window, appends a stable case-id sort tie-breaker, and returns the full matching total plus the effective offset (which may move backward after concurrent deletion). The client resets to page one whenever module, case type, authored configuration, submitted Search, assigned-case exclusion, or destructive replacement changes; an ordinary data update may retain the page, and the server's effective offset keeps a shrunken population from producing a false no-data state. Quick Filter is explicitly page-local whenever more matching cases exist. A canonical Details URL loads its case directly by identity when the row is off-page or excluded, but still sends the live display configuration and case-type catalog so that one row receives the same calculated-column projection as Results; the identity read never inherits Results filtering, sorting, or pagination. Empty worker searches carry an authored-only match count, so Preview says Search caused zero matches only when Cases available would otherwise reveal a row. Deterministic input/config failures use `invalid-search`, not a retryable transport error.

### Case order on one Preview device

Core walks `casedb` in the order cases entered the device. A Search default
or check that reads `[1]` keeps using the first held case after another
case arrives or an opened date changes. A sync drops cases the worker no
longer receives. If the worker receives one of them again, it joins the end.
Search Results still follows the list's configured sort.

Preview keeps the first-seen order in Postgres for the signed-in account,
worker, Project, app, platform and browser install. The first restore uses
Nova's previous complete restore order. Later restores keep the order of
cases the worker still receives and append new arrivals in delivery order.
The store rechecks authorization and current rows on every read. Case
updates still supply their current values and signed submission receipts
still carry changes the current device knows before its next restore.

## Places and the form's own wording

A form or link that reads places reads `xpathInstances.ts::locationsXPathInstance(rows, organization)`,
HQ's flat `locations` fixture (`locations/fixtures.py::FlatLocationSerializer`):
places ordered by site code (code point; HQ's `order_by('site_code')` runs
under its database's default collation, which `SQLLocation.site_code` does not
pin and Nova cannot read, so codes that differ at a `_` or `-` can sort
differently on a device than here, while codes of letters and digits agree),
each `<location>` with `@type` (its level code),
`@id`, and an `@<code>_id` for every level, filled from the place's own id and
then its parents' as HQ walks them, so an ancestor at the place's own level
wins, the rest empty; the children `name`, `site_code`, `external_id`,
`latitude`, `longitude` (ten decimal places), `location_type` (the level's
name, as HQ writes it), `supply_point_id` and `location_data` with one child
per place property, empty where unset. The rows are the worker's fixture
(`lib/organization/footprint.ts::locationFixtureRows`, one
`LocationFixtureRow` type), returned as plain JSON by
`loadCaseDatabaseSnapshotAction` beside the device's cases, so they follow
its restore-scope key; a read of places loads that snapshot
(`expressionCaseReads.ts`), and the snapshot carries places only when some
form reads them (`expressionCaseReads.ts::appReadsPlaces`: a `locations`
read or an `owner-location-at-level` owner, over the builder's document,
passed as the action's `includePlaces` and part of the snapshot's reload
key), a submission's patch keeps them
(`caseDatabasePatch.ts`), and a worker assigned nowhere, or an app with no
levels, reads an empty list, in which, as on a device, `count()` is 0 and
every read of a place's field is refused (the path rule below).
`engine/workerLocationFixture.ts::workerLocationFixture`
loads them for that action and for the form check (`evaluate_form`), and App
Tests build them from their pinned places, each by the same `appReadsPlaces`
answer, so a form reads the same places wherever it runs. Only form logic and form links read
places: every module and case-list slot, and a form's display condition, is a
record rule, which refuses a `locations` read (`typeChecker.ts::admission`),
so menus and case lists need no place instance.

`jr:itext` and `jr:choice-name` read the form's own wording.
`engine/formText.ts::previewFormText(doc, formUuid, language)` builds the
itext table from `lib/commcare/xform/itextIds.ts` and the filled prose,
leaving out the entries the XForm leaves out, and maps each select's path to
its written choices, or to `null` where they come from a table or cases; a
language the app doesn't hold reads the default. `xpath/functions.ts::invokeFormTextFunction`
follows Core's `FormDef.initEvalContext`: `jr:itext` of an id with no entry
returns `[itext:<id>]`; `jr:choice-name` compares by exact equality and
returns `''` when nothing matches or the path is no select, and fails for a
select whose choices come from a table or cases, as Core does; outside a form
neither function exists. The form engine builds the table once per document
and sends it to the worker only for a form that reads its wording (`formReadsFormText`);
`formText` crosses as one more field of `XPathWorkerInstances` under worker
protocol 8, since the page and the worker ship in one build.

`secondaryXPathInstances` serves every one of these beside `casedb`,
`commcaresession` and the lookup tables: the selected cases, the search
results, the places and the table aliases, for the form engine and link
evaluation alike.

**Each instance is built as Core checks its paths.** Core checks an absolute
path before reading it (`DataInstance.hasTemplatePath`): every step must reach
a template child or some concrete child, predicates ignored. A path that
reaches nothing is an invalid nodeset: `count()` reads 0, and a value read or
`join` is refused (`runtimeValues.ts::XPathInvalidPathError`, whose `missedIn`
names the secondary instance the path missed, `null` for the form's own). The
places, the lookup tables and the selected cases are plain `TreeElement`s on a
device, so their instances declare their data and no templates: an empty list
refuses every read below it, and a choice list over a table with no rows
refuses its question (`lookupEvaluation.ts::lookupChoicesFromNodeset`, as
`ItemSetUtils` does). `casedb` and `results:inline` are checked against
Core's static casedb spec, whatever the data holds, so they carry that spec
(`xpathInstances.ts::caseTemplate`). Search answers have no template.
On the Search screen, a skipped or cleared widget supplies no node. A
present empty default at opening and Web Apps' explicit **Search for blank**
each supply one empty node. Android keeps an initialized empty answer in
the query manager until that field changes. Editing another prompt leaves
it in place. Clearing the field removes the key. Web Apps posts its
widgets, which omit an empty text box unless **Search for blank** is
checked. `searchInputInstanceValues` uses the platform's
`searchAnswerSource` to make this distinction before handing the instance
to a filter, a result screen or a form. Required marks use the manager's initialized
answers until a field changes or Web Apps posts a request. On a manual
Search, `searchInputValidation.ts::manualSearchSubmission` checks the
opening errors first, including generated checks on the original answers.
Web Apps then applies each required flag to its decoded widget
(`query.js::getError` and `hasRequiredError`). A text default with several
nonempty tokens gives an empty widget. Whitespace alone also fails a
required field. A blocked press keeps the opening errors and required marks.
If the opening check passes,
Formplayer checks the posted widget values separately. Preview and App Test
share both checks. A saved address default supplies a node only in the
opening check. Web Apps skips the address picker when posting answers.
With no answers, bare value reads refuse as Core does.
Nova prints every value read of these data-built instances guarded by its
rows' count (`lib/commcare/xpath/wire/CLAUDE.md`, "Reads of rows that may be
empty"), so the Search screen's required marks, a case list registration form's search
reads and a form's place and table reads read blank over empty data here as
on a device; what still refuses is a read Nova leaves bare (an itemset, and
the few node-set arguments listed there).
`engine/__tests__/emptyInstanceParity.test.ts` holds each instance to the
answers of a probe of Core at the pin.

**Empty data is a refusal, never a fault** (`engine/dataRefusal.ts`). A miss
in a secondary instance (no places for the worker, a table with no rows) and
a choice list over a table with no rows (`lookupChoicesFromNodeset` throws
`PreviewDataRefusal`, which `FormEngine.computeLookupChoices` stamps with the
question) are the Project's data turned away, so `previewDataRefusalOf` tells
them apart from a fault by the error's type, never its message; a miss in the
form's own instance stays a fault. The worker carries the instance id as
`XPathRuntimeFailure.refusal`, beside the diagnostic `error` (which names no
authored data), and `workerFailureError` raises it on the host as the same
`XPathInvalidPathError`. A missing choice under `/session/data` also
carries `missingSessionDatum` without the key. Only a missing worker value
under `/session/user/data` calls for guidance about the worker's assignment.
Each surface says what a phone does and what to
change (`runtimeMessages.ts::dataRefusalCopy`, from
`previewDataRefusalSubject`: places, a table by name, a question's or Search
field's choices, a blank search answer), and nothing reaches `faultReporter`
or the client error funnel:

- A form: `EngineController.recordRuntimeFault` records an entry refusal of
  kind `data` (`EngineFormRefusal`, beside the setvalue refusal), with stage
  `form`, or `links` when `evaluateFormLinkXPaths` read it after the save; the
  after-submit route then settles quietly and `FormScreen` shows the panel. A
  refusal at open clears on the next document revision or case-data change
  (the places ride the device snapshot), each opening the form again with the
  entry as now requested, and on a new lookup snapshot only when a table held
  what it found empty (`previewDataRefusalReadsTable`). A refusal at the links
  comes after the submission wrote its cases, so it ends the entry: the
  requested activation goes, nothing opens that form again until `deactivate`
  starts a new entry, and the panel's **Back** is the next step. Opening it
  again would submit the same answers twice.
- A menu's display conditions, the Search action's condition, the Search
  screen's opening reads and each Search prompt's choices are read as their
  screen's state (`dataRefusal.ts::readPreviewScreen`): `HomeScreen` and
  `ModuleScreen` hold a menu's refusal, `CaseListScreen` the Search action's
  and the opening reads' (`useSearchInputRunState`'s `refusal`), and
  `SearchInputForm` each prompt's choice rows (`choicesRead`), which it shows
  through the screen's `renderRefusal`, naming the prompt. No refusal leaves a
  render as an error. `PreviewShell` still wraps the home, module,
  case-list and form screens in `PreviewDataRefusalScope`
  (`components/preview/shared/PreviewDataRefusal.tsx`), a backstop for a
  read no screen holds yet: an error boundary that renders the refusal for
  `previewDataRefusalOf` errors (`boundaryRefusalPanel`: a refused choice
  list as the Search screen's, any other read as the menu's, or on the form
  screen as the form's, or the links', with the form's Back) and rethrows
  every other error to the canvas boundary. It catches only while Preview
  runs the app: the same screens draw the authoring canvas, which reads no
  worker's data and shows no phone's stop, so there it rethrows a refusal as
  the fault it is. It tries again when the screen, the lookup status, the
  worker or the mode changes, and on the next document revision, which it watches only while a
  refusal shows: it notes the document's state when it catches the refusal,
  and a commit that landed before the watch began, or a different document,
  tries the screen again at once (`PreviewDataRefusal.tsx::refusalWatchStep`).
  A caught refusal is still an error React hands to the root's
  `onCaughtError`, which Next's production build logs with `console.error`,
  so the backstop is a floor, never a screen's way to show a refusal.
  `e2e/tests/browser/preview-refusal-backstop.spec.ts` holds the shell's
  form wiring: the real `PreviewShell` over a form screen that throws as it
  renders shows the form's (or the links') panel with Back, the authoring
  canvas when Preview stops, and the module after Back.
- `evaluateFormSnapshot` (App Tests, `evaluate_form`) reports the same refusal
  as a `FormEvaluationInputError` carrying the sentence in the evaluation's
  language, the one `FormEngine` meets as it is built (a case block reading
  an absent worker key, an owner moved to no place) included. The Search and after-submit evaluations throw the refusal itself,
  named with the surface Preview shows it on
  (`engine/surfacedDataRefusal.ts::SurfacedDataRefusal`: the Search action's
  condition is the case list's, every other read of the Search screen the
  search's, and every read of an after-submit evaluation the links'), and the
  bounded thread they run in sends it back as its reason, stage and surface
  (`DataRefusalTransfer`), since a structured clone keeps an error's message
  and drops its class. App Tests and the form check word it from there, and a
  refusal of the links keeps the saved form (`app-tests/CLAUDE.md`).

A case owner moved to the worker's place at a level prints bare, so a phone
refuses that form for a worker assigned nowhere as soon as it calculates the
owner: when the form opens for one of the form's own operations, and as soon
as a row exists for an operation inside a repeat. Preview's owner runs in SQL
at submission, so `FormEngine` refuses at those same points
(`dataRefusal.ts::ownerMovesToNoPlace`, reason `owner-without-place`) when the
snapshot carries an empty place list: at open, and after any change that
leaves a row of such a repeat (`refuseOwnerRowWithoutPlace`). The copy says
the case has no owner to move to. The SQL owner resolves the destination only
among the places of the worker's own fixture (the program's
`workerPlaceIds`), as a device does, reading each place's lineage from the
whole tree. Those are the places the entry opened with: Preview's form
screen sends the ids its device snapshot held with the submission, and an App
Test passes its own snapshot's, so the owner resolves among exactly the
places the form read. Only an entry that carried no snapshot of places has
them read again at submission (`workerLocationFixture.ts::workerPlaceIds`,
the footprint's ids alone).

A choice list Preview computes at form open, so Preview refuses the form at
open where a phone refuses when the question is reached. The export boundary
refuses the same choice list (`LOOKUP_SELECT_SOURCE_EMPTY`, `lib/export`).

## End-of-form links

`previous` is the preceding task from the source entry, never browser Back or
visited-screen history. The wire owner's `previousEntryFrameChildren` also
feeds `previousTaskProjection.ts`, which exposes stable destination and
selection identities without wire names. `engine/previousTask.ts` resolves
only those retained ordered selections against the submitting entry plus its
receipt, and lands the frame where `engine/frameLanding.ts::screenOfFrame`
lands every frame (`previousTask.ts::previousTaskDestination`, over
`previousTaskProjection.ts::previousTaskFrame`), so a menu that shows its forms
above lands on the screen that lists them. Forms-first reopens the exact form's missing record selector;
case-first returns to the module menu with its selected records and updated
values. Computed slots remain runtime values, never invented selections of a
newly created record. Browser and App Tests use this same resolver for both a
static destination and a conditional link's false fallback. Normal Back keeps
its visited-destination behavior.

The first local case change can switch the next entry from a direct
form to a signed opening. Keep the submitting form's worker available
until its links finish evaluating. A signed Previous lookup reads the
journal as it will stand after this submission (`journalAfterSubmission`).
Publish the receipt with the write when the lookup returns. A stale
entry or a failure while routing still publishes the committed receipt
once if the run is current. The journal checks generation and order.

On Web Apps a choice shared before the form commands belongs to the
menu. Read that prefix from the command frame, even when one form asks
for another record after its command. Both a link to a form and Previous check the carried ID against
the local list before reaching the command. `readSharedMenuCase` does
this without evaluating a form's opening calculations. If the ID no
longer qualifies, picking a replacement leads to the menu. The new
choice travels with the menu's history entry and is checked again by
the signed opening of whichever form the worker chooses. A survey has
no submitted primary case, even if one of its own choices has the
menu's case type. Previous also replays an ordinary case-first choice
on Web Apps. Closing the case takes it off the open list. Android can
continue on the same case through the submitting entry's exact receipt.

When Previous keeps the form command and its first choice, a later
picker can reopen after a write changed the first case's type. Web Apps
rechecks the submitted primary on its own list, even when the form
command came first. Match the walked selection and the ID in the
submission before handing that choice to the opening action.

When a Web Apps submission tries to carry a choice that the list rejects,
Formplayer's `MenuSessionFactory.rebuildSessionFromFrame` has checked the
references but has not requested a full list. Core's
`EntityScreen.initListSubScreen` supplies no rows. This first response can
show an empty list with eligible records still available. Search and
automatic selection still follow the list settings. A fresh list request,
including a blank filter submission, reads the eligible records. The
empty response belongs only to that arrival and that choice. When a
link supplies the same new case to several independent choices, each
picker checks that ID against its own list. The first rejection drops
the rest of the carried choices. A signed restart for an unavailable
case never licenses using it as a replacement.

Where the rejected choice precedes the form command, its replacement
opens the menu. This includes an ordinary case-first list whether or
not it opens a sole match automatically. A link can supply the submitted
primary ID or a newly created case, even one the form just closed.
Even a link to the same form starts a new entry. A Basic list offers
all its configured case types. A replacement can come from the list's
standalone Search. Verify the signed pending choice and the Search
result before a claim, then check the claimed case against the original list.

Each form uses its own selection identity for the same physical datum,
even when two named choices have different source forms. A second
picker after the command still needs a separate answer. Android can keep
the exact new case a registration just closed when its link supplies that
ID, or the original selection that Previous kept on this menu.
For a built-in Otherwise, replay the emitted conditions. A destination
without a condition can sit below Previous when the other links fail.
A separate Browse entry asking for a different case makes
Core choose the command first. Where the choice follows the command the
worker stays in that form. A retry must still identify the picker and rejected
ID from the submission.

A retained command continues its task even if the save changes its menu
visibility; a retained form command also continues that exact form through its
selector without choosing again or rechecking its offering condition. A module
command still evaluates its form offerings against the saved values. This is
ephemeral continuation state, never authored configuration or an authorization
bypass. Its captured case database travels into the next form so a just-closed
retained record does not disappear through a fresh restore. It expires when the
worker leaves the task and with the ordinary worker/mode/Project/Home resets. Choosing another form on a retained menu uses the owner's actual entry datums for its missing selectors; it carries the same device world into case forms, registration and surveys. Ordinary Back to that retained menu preserves its world without changing visited-screen history. A successful non-Previous submission retires the completed task and its case target before routing, so returning to the same menu cannot reinstall an older receipt as though the person pressed Back. An explicit module destination also removes its own leaf selection when the owner's target frame omits that slot; separately owned parent selections and explicit form-link selections remain intact.

A form's destinations and its otherwise run in the running app the way they run on a device, through the ONE projection the wire reads (`lib/commcare/formLinkProjection.ts::projectAfterSubmit`): which frames open, in which order, and which case each next form opens with are never re-derived preview-side. `engine/formLinkEvaluation.ts` is the rule, `lib/preview/afterSubmitRouting.ts` is the routing table, `lib/preview/afterSubmitStack.ts` is the stack, and `FormScreen`'s `dispatchAfterSubmit` performs the effect once the submission has landed; a form with no destinations takes its `postSubmit` destination, as the one frame of its stack.

- **Every destination that holds, evaluated as the device's XPath after the write, then each platform's stack.** The frames are the projection's (`projectAfterSubmit`): every destination whose condition and carried-case guards hold, in emitted order, and the otherwise when none that may not run does. Android runs each after the one above it finishes and drops the rest when the worker leaves the path a destination opened; Web Apps opens only the top one (`platform.ts::PreviewPlatformRules.afterSubmitFrames`, `"stack"` or `"top"`; `afterSubmitStack.ts::completeAfterSubmit`). Under `"top"` only the frame on top is routed. The frames still pending are the session's `previewAfterSubmitStack` (`lib/session`), and every registration return whose saved button shares the supplied menu ID is pushed in app order. The frame carries its own submitted case, selection and Search state. Each condition lowers through `projectFormLinkSessionExpression` with its actual document, source form, and link slot, prints at the `preview` target, and the preview evaluator decides it in the entry's post-form scope: `instance('commcaresession')/session/context|user/...` from the identity, `/session/data/<id>` from the entry's session map, which the form's close leaves unchanged, as a device's session is, and `#user/<prop>` and `#<type>/<prop>` through the wire's casedb walk over the device casedb captured at entry and patched by the submission, with the lookup fixtures beside them. The shared checker refuses reads of the closed form. Any case-bearing app with an after-submit link or Previous loads the complete entry-time device casedb even when no expression reads the case database: a link can carry an unchanged existing case or ancestor, while the transaction patch contains only affected rows. `applySubmission` reads every affected row and direct index edge before its transaction commits and persists that exact patch in the durable receipt. Preview applies the patch to the device casedb captured when the entry opened, then derives source and target case preloads from that one world. There is no post-commit case read: it could observe a later writer, and a fresh restore can omit a just-closed case the device still retains locally until sync. Registration-created cases, advanced-operation targets, and the worker usercase all enter through the same patch. A survey with no case or usercase effects contributes an empty patch. A direct linked form carries both its case preload and this patched casedb across navigation so its first render cannot replace a just-closed case with a newer restore. A form that opens on its signed opening (`formOpeningAction.ts`) cannot take that casedb from the browser: the session holds the entries this run's device submitted since it last synced (`previewUnsyncedEntries`, cleared by a sync and left behind by a new run), each opening names their receipt range (`receiptRange`, the first and last receipt of the run's device journal), the server lays each committed receipt patch in that range, read only from receipts bound at commit to this app and Project, authenticated session, selected worker, and device run (`CaseStore.readSubmittedCaseDatabaseJournal`), over the restore in the journal's order, and the opening signs those case ids (`submittedCaseIds`) so a restore of the entry keeps them. The destination's bound record must still have its expected type and parent connection. A new manual choice uses the live list filter even when a submission patch also holds the row. A bound case neither the restore nor that patch holds answers `record-unavailable`, which offers another record. Every case the worker chose on a list plays `platform.ts::PreviewPlatformRules.chosenCaseFilter` (`formOpeningAction.ts`, `chosenAvailable`): a parent chosen before the menu, the menu's own selection and the form's own choices alike, since Formplayer walks every choice of the entry again and Android keeps each as its list showed it (a parent or a form's own choice the list no longer holds, whatever its filter says, still answers the records-changed reopen): Web Apps tests the chosen case against the list's filter again (`EntityDatum.getEntityFromID` over the nodeset expanded anew), so a filter that draws `random()` draws again, and a case the filter alone now refuses answers `record-not-selectable`, Web Apps' "Could not select case", which also offers another record; Android keeps the case its list showed (`EntitySelectActivity.onEntitySelected`, `HomeScreenBaseActivity.processSuccessfulGetCase`), so a filter that draws anew on each check (`lib/domain/expression/vocabulary/caseRowDraws.ts`: `random()` and `uuid()`) is left out of its check, while any other filter keeps its live check: with unchanged case data it answers as the list did, it refuses only a case whose data changed in the Project's live store (which a device sees only after a sync), and it is how the signed opening holds a browser-named case id to the cases the worker's list could show. Web Apps' refusal says whether the filter draws (`record-not-selectable`, `filterDraws`) and which choice it refused on which list (`refused`: `parent`, `own` or `form-step`, with that list's `menu`), and Preview names the cause from it and sends the worker back to that list: a refused parent drops that choice and every choice made under it and opens the earlier list as a parent case request that asks for that case again on the way to the form (the refusal names the lists chosen after it, `laterLists`; `moduleScreenNavigation.ts::previewEarlierListAgain`), so on a menu listing another menu's forms it is the listing menu's parent screen over the source's parent cases the worker chose from, and choosing there goes on to the form's own list or the form; a Search the form reads that ran on such an earlier list (`search-unavailable`) goes back to it the same way; a refused step choice shows the step's list again, and the form's own case returns to the form's list. The write is announced to the other running surfaces (`invalidateCaseData`) only once the route is decided: announcing earlier could reload or clear the source binding before routing finishes.
- **The carried case is the wire's match, valued from the complete case session.** `carriedCaseFor` asks `selectedCaseDatumId` for the target's projected own-case selection datum (`case_id` when flat, potentially `case_id_<type>` after root-menu alignment), evaluates a manual datum under that exact id when the link names its datums, and otherwise reads the source datum `matchFrameToSource` picked. The entry's session map (`entrySessionData`, held by `EngineController.entrySession`; `afterSubmitSessionDatums` adds the names the submission saved) is the one mapping from source datum ids to values: the projected own-case datum is the case the form loaded; every projected ancestor/inherited selection reads the module-keyed case session that `FormScreen` already resolved through `previewMenuCaseContext`; a registration's `case_id_new_<module type>_0` is the id the submission created its case with: the id the entry minted, or the id a receipt replayed from before entries minted ids saved; and a non-repeat child's `case_id_new_<type>_<n>` is the id its child was created with. `projectTargetCaseSelections` values EVERY matched selection datum in the target frame; the exact `FrameDatum` already carries its stable source-module UUID through root alignment and frame-prefix projection, so Preview never reconstructs ownership from menu shape or display names. `FormScreen` applies that root-to-leaf projection before navigating, so manual parent datums and automatically matched created cases establish the same nested menu session the device frame establishes. Parent changes clear stale descendants before later target selections replace them; a defined blank datum stays installed so Core and Preview both skip a picker, while its empty id still binds no case. A nonblank selection is hydrated from the exact matching row in the transaction-captured post-submit patch before a module menu evaluates case-property conditions. Module landing is decided from that prospective session, including same-type structural inheritance, not from the pre-submit menu snapshot. The created-child mapping comes from the durable structured receipt: every concrete child names its authored child index and selected/generated parent, so `FormScreen` never infers metadata from flat result order. A historical receipt that carries only flat child ids remains replayable, but contributes no created-child metadata because that mapping cannot be proved. A child created in a repeat takes a fresh id per iteration and has no session datum, as on a device, so a repeat bucket of the same type never shadows a non-repeat child's datum. A manual XPath reads the same map, so `instance('commcaresession')/session/data/case_id_new_patient_1` names the created child.
- **A blank carried value binds nothing, visibly.** A value the held-case guard covers (a carried value on a single-case selection) never opens a frame with a blank id, since no case on the device has it; an automatic match can still carry one. `previewCaseTarget.caseId === ""` is a case the navigation bound, to nothing; `FormScreen` opens the form without auto-selecting a case, loads nothing, disables Submit, and says the link carried no case. Absent `caseId` keeps meaning "direct preview, auto-select the first case".
- **Running menus use one UUID/topology projection.** `menuProjection.ts` consumes `lib/domain/moduleHierarchy.ts`: Home renders root modules only, while a parent module renders its native Forms plus its child-module tiles, a case-first parent's only once its case is chosen. `PreviewScreen` carries module/Form UUIDs, and retained component + scroll keys come from those UUIDs, so reorder cannot transfer state to a sibling. Module conditions combine through ancestry with `hidden` winning over `pending`; a child condition previews on its structural parent menu rather than Home.
- **A listed form keeps the menu that opened it.** `routeContainsForm` admits the source form only on menus that list it. For a Basic form, `basicMenuSelectionPath` gives the source of each selection and the menu supplying its details. The original menu provides types and cardinality for the whole chain. The listing menu supplies its own case screen and can replace the immediate parent's screen when the source has a parent selection. Browser Preview and signed opening use that path to choose and validate rows. The form session binds the listing's actual choices to the emitted datum IDs. Submission uses the source form's writes and returning to the same form uses the executing menu.
- **A module target lands where the home screen lands it.** `moduleLanding.ts` reads the module-URL rule (`lib/domain/navigation.ts::moduleScreenLanding`) from the outside: a case-first or bare-case-list screen opens Results unless its menu already has a selected case, submenus or not, because CommCare asks for the case before it lists anything on the screen, submenu tiles included (`CommCareSession.getNeededData` over the entries of every `<menu>` with the screen's id; a submenu is a `<menu root>` of its own), and lists the forms and the submenus once it is chosen. `MenuScreensRuntimeTest` holds the landing (`landsOnCaseList`) to Core. Edit mode keeps a menu with submenus, so an author reaches them. Home tiles and after-submit module targets use the same rule. The list takes the module URL's place in history (`ModuleScreen` replaces it), so Back from it reaches the screen before, a submitted form or the screen a crumb was pressed on, rather than a module URL that routes the worker to the list again.
- **Menu selection and Form launch are separate session facts.** A case-list/case-first parent selected on the case list it lands on stores a UUID-keyed ordered case set and returns to the parent menu; it does not seed a Form target. Same-case-type structural children may reuse that complete set only when `caseSelectionCanFlowBetweenModules` proves their authored type, cardinality, and maxima compatible. Different-type modules follow their explicit `parentCaseModuleUuid`, independently of structural menu parentage. An absent selector leaves the list flat even when its record type has a parent; Preview records an ordered selector/return chain, selects there, then constrains the child's Results query to the union of direct non-extension children of EVERY selected parent before continuing. An advanced chain's list step is constrained through its named index instead: the browser's screens and App Tests take one constraint (`caseSelectionNavigation.ts::parentCaseConstraint`), which carries the index identifier `advancedChainIndex` gives where the menu is emitted advanced (`ParentCaseSelection.index`, the store's `SelectedParentCases.index`), and the list holds the children whose index of that name names the parent, whatever its relationship, as HQ's advanced load reads `index/<identifier>`. A direct running Form or Results URL enters through that same module checkpoint while the parent selection is missing, so deep links cannot skip the chain. For a basic registration form, the selected parents remain navigation/session context: the form does not preload them or persist a primary-case index. Never infer case ancestry from `parentModuleUuid`.
- **The submit row stays running until the next screen is pushed**, because the write has landed and a second press must not land it again. A failure after the write (the read-back did not answer a row, the target is not in the document, the evaluation threw) settles an inline error that says the answers were saved and logs through `log.error`; it never throws and never silently goes back.

## The completed-search context and the case list registration form

Search requirements, validations and the device side of a request can read
the whole answer collection. Use the query's actual answer nodes in worker
order, including multiple values, named inputs and blanks. A named parent
query uses the earlier menu's answers. A disabled reference to an unavailable
source relies on Core’s lazy operators. Never evaluate the skipped arm or
substitute answers from the active menu for that source.

A Web Apps Details-only calculated column can show an optional text prompt
from the same non-inline, search-first menu. The row-selected Detail entry
keeps the result-page receipt in `previewEntryRecords.ts` while the Preview
session stands. The browser history state and URL carry neither the receipt
nor the submitted values. The server seals the completed submission and its
actually offered primary page under the authenticated worker, physical Preview
run, and configured Search target. A later Details read reauthorizes that
exact receipt and case before applying the text branch. The language lens
chooses the current display wording without changing the submitted answer.
An unanswered prompt contributes empty text.
An ordinary direct case read uses the column's literal text expression.


The search of a menu whose forms read it is ONE fact per module in the session
store, `previewSearchStates[moduleUuid]` (`lib/session/previewSearchState.ts`):
`not-searched | running | failed | completed { matchCount, registeredCaseId? }`,
each attempt numbered, each carrying the answers the worker searched with
(on Web Apps the prompt views supply their answers, including the decoded hidden defaults;
on Android the worker may replace or clear any hidden text prompt). A prompt excluded
from the request still contributes its answer to the local search-input instance. `CaseListScreen` is the only writer: `submitSearch`
begins the attempt (the menu's default search included), and the settle
effect completes or fails it from `engine/searchPhase.ts::searchOutcomeFromLoad`
over the `useCases` load, but only after it has SEEN a fetch start and end for
that attempt (`awaitingSearchFetchRef` / `sawSearchFetchRef`), because the
submit commits before the query effect fires and an earlier load's `rows`
would otherwise settle the new attempt. **Search again** replaces it with
the Search screen asked for again (`manual`), so the next search is attempt 1.
Every other list's search is held there too, so it stands and lets go by the
same rule: a Search action's search, on a menu whose forms do not read it, is
`action` with its answers (its device values stay the screen's own, per Search
press), and none of the attempt readers (the registration form, the results
snapshot, the device-values recorder, the pinned tile) reads either kind
(`previewSearchState.ts::searchAttemptOf`). Failure is its own state: an `invalid-search`, transport, or
persona refusal is not "no matches", and nothing is offered on it. The
screen's run state (`useSearchInputRunState`) is screen-local while the
context outlives the screen, so `CaseListScreen` keeps them one search
(`searchStanding.ts::previewSearchRunFollows`): a search that stands and the
run does not hold is taken back (`restore`, on a list built afresh, a form of
the module that returned to its list, or history returning to an entry the
search stands on, as the device re-runs the query it kept); a search let go
clears the run state; and a run state the screen dropped on its own while
holding the standing search retires the context. The screen remembers what
its run last took, the search and the answers it ran with
(`previewSearchState.ts::submittedSearchKey`), which is what tells the last
two apart and what makes a search history gives back with other answers run
again.
The screen reads its module's context only where that search stands on the
current history entry (`hooks/usePreviewStandingSearch.ts`), and both effects
act only while the location on show is a list's (`current`): PreviewShell
keeps the screen being left visible over the changed session while the next
one renders (`useDeferredValue`), and it must neither clear its run state
nor launch the default search there. `ModuleScreen` routes only while it is
the screen on show for the same reason, so a crumb to Home that lets a
case-first menu's case go does not send the worker to that menu's list.

**When a search lets go** is one rule, `searchStanding.ts`, read where
Web Apps keeps each query on the page's address with the selections that
led to its list (`utils.js::CloudcareUrl.setQueryData`) and Android keeps it
as a step of the session frame. Each browser history entry records the
searches that stand on it (`lib/routing/previewSearchHistory.ts`): a search
stands on the entry it was begun on (`useSetPreviewStandingSearchState`
records it before the session holds it) and on every entry a step forward
pushes from one it stands on, as `addSelection` keeps the address's query
data; arriving on a screen, by a step or by Back and Forward, keeps only the
searches whose list is on the path to it (`hooks/usePreviewSearchArrival.ts`
over `searchStanding.ts::previewSearchArrival`; `previewSearchScreenOf` and
`previewSearchPathModules`: the lists whose cases the session held as the
screen's menu's command was chosen, `menuProjection.ts::previewSelectionsBeforeCommand`,
its own menu's list and every case its menu holds where the screen is past
that list, and a list it was reached past, the host of a Register action, a
Results launch, the list that chose a form's case, a parent case request).
When a form asks another menu for a list, the address stays on the form.
Its signed opening names the current list and the choice that needs it.
Standalone Search and Search again belong to that entry and choice, so
Back can restore them on that step and another choice using the same
list opens with its own Search settings.
A structural menu above is on the path only where it chose its case before
the command: a forms-first menu's list that chose a submenu's parent case did
so after the submenu's command, so the submenu's own menu, and its crumb,
are above that search, as `spliceSelections` drops the query recorded after
the cut.
A crumb keeps only the searches recorded strictly before the screen it names
(`spliceSelections`; `BreadcrumbStrip`'s `cutSearches`), so a crumb to a
list's menu, or to a form chosen before the list's case, lets that list's
search go, and a case's crumb keeps it. Back and Forward return to the
searches each entry held. A submission lets every search go on the screen it
lands on: Web Apps clears the query data of the address it pushes after one
(`app.js`'s submit handler, `CloudcareUrl.onSubmit`) and Android's frame ends
with the form, so the list it returns to runs its default search, while the
entries before it keep theirs and Back returns to them. `FormScreen` marks
the form's entry (`useClientPath.ts::endPreviewStandingSearches`) and the
next write from it carries on only the searches begun there since, a landing
that keys a menu's search to a registered case among them
(`previewSearchHistory.ts::previewSearchHistoryWrite`). Home
(`clearExceptApp`) and Android's home screen (`setPreviewAtDeviceHome(true)`)
clear them with the session. The session keeps one context per module, the
search its list runs now, so each entry also records the context of each
search standing on it, with the Preview session that ran it: where the
session has since replaced a search that stands on the entry history returns
to (the menu's default search run again after a submission or a crumb, or a
later search), the entry's context is the module's search again
(`previewSearchHistory.ts::previewSearchesOnEntry`, which the screens read
through `usePreviewStandingSearchState` and the arrival hands back to the
session), and the list takes it back. What answers it runs with is the
platform's (`platform.ts::searchReplay`, `searchStanding.ts::PreviewSearchReplay`).
On Web Apps an address records only that its query ran (`execute`,
`force_manual_search`), and `CloudcareUrl.fromJson` takes the answers from
the ones the page keeps per query key (`Utils.getCurrentQueryInputs`), which
every `setQueryData` writes and no submission, crumb or Home clears: a Search
press, every field the worker changes as the client checks it
(`query.js::_updateModelsForValidation`, Search pressed or not), and the
Search screen as it is drawn, with no answers (`menus/utils.js::getMenuView`).
A field change's validation round trip draws nothing: it asks Formplayer
through `app:select:menus` directly and only updates the field models
(`QueryListView.updateModels`), never through `menus/controller.js::selectMenu`,
whose `showMenu` is what calls `getMenuView`. So the Search screen writes
its empty answers only as it is drawn (a menu that asks first, Search again,
history returning to its address), and Clear on its own writes nothing: it
empties each field (`QueryListView.clearAction` over `QueryView.clear`, which
fires no field change) and the page keeps the answers the worker last gave
(`searchStanding.ts::previewSearchAfterClear`, which also keeps a Search
screen asked for again on show, never the menu's default search). A menu with
`caseSearchConfig.searchOnClear` (written as `search_on_clear`) searches again
after Clear where `searchStanding.ts::searchAfterClear` says the platform does:
Web Apps at a window at least `PreviewPlatformRules.searchOnClearMinWidth`
(992px) wide, as `query.js` turns it off on a small screen. That search is
quiet: `clearAction` calls `updateSearchResults`, which skips the submit while
any required field is blank and never shows errors, so Preview's Search pane
submits the emptied fields without painting errors and stays on Search when
they don't pass. Clear is Web Apps' alone (`rules.searchClear`,
`searchStanding.ts::previewSearchClearOffered`): Android's search screen
holds its prompts, its search button and its error line
(`QueryRequestUiController`), so Preview playing Android offers no Clear, and
a search that found nothing stays on its Search screen
(`zeroSearchResults`) until the worker searches again or goes back.
The session keeps those per module for the running Preview session
(`previewSearchInputs`, written by `CaseListScreen`'s Search press and its
draft changes, each with every hidden field's value beside the worker's
answers, as `query.js::getAnswers` gives every prompt view's, and by its
Search screen shown with no search standing, which gives none, once as it
appears). Formplayer
answers every prompt from them, a hidden one included, and a prompt they
leave out has none (`QueryScreen.answerPrompts`), so a search history gives
back after the Search screen was drawn runs with no answer at all
(`previewSearchState.ts::searchWithLatestInputs` over
`searchRunState.ts::searchPromptKeys`), an attempt running again where the
answers differ. That replay runs only where the arrival shows the module's
own list (`PreviewSearchScreen.listShown`, from the shell's projected screen),
the one screen that runs the query and settles it. The menu of forms
after Results can have the same address and Search record as Results.
`usePreviewSearchArrival` follows `usePreviewHeldMenu` so it sees Back
between those two screens. A covered list waits for its return before
reading the page for new answers. Only a move to the screen
(`readBuilderHistoryMove`) triggers replay. Writing the settled result
to that same history entry does not. A search standing on a menu, a form or another list keeps the
answers it ran with until its list is on show, so a form that reads the
search opens over the search it was opened under rather than waiting on one
nothing runs. Web Apps replays the whole address on every request, so a
step back onto a menu or a form past the list runs its query with the latest
answers there too (`MenuSessionRunnerService.advanceSessionWithSelections`),
and a form opened from that menu reads those results. Preview plays it with
the search held completed there (`previewSearchState.ts::searchRunPastItsList`):
it takes the latest answers and drops the device values worked out for the
old ones, which the session works out again (`searchesAwaitingDeviceValues`),
so the form reads the new run's named results (`results:inline` by default); it is marked
`rerunPastList`, since no list counted what these answers find, so it offers
no registration (`noMatchesActionAvailable`, and a Register launch from the
earlier empty result is stale), and its list runs it again as it comes on
show. The case the list chose stands: Formplayer trusts it while it holds the
selections as confirmed (`RestoreFactory.isConfirmedSelection`,
`MenuSession.handleInput` setting the datum with no lookup), which every
navigation records for an hour and a submission's commit clears
(`RestoreFactory.commit`); past a submission the case is looked up in the new
results again, and one they lack fails the step with "Could not select case"
(`EntityScreen.setSelectedEntity`), shown over that list's results
(`proof/formplayer/test_search.py::test_confirmed_visit_keeps_its_case_when_history_changes_search_answers`
holds both halves: the case kept before a submission, the step refused after
it), which Preview does not play: a worker who steps back past such a list
after a submission sees Preview keep the case where Web Apps refuses it. A form opened there runs the search with the latest
answers on the server (`caseDataBinding.ts::loadSearchResultsSnapshotAction`
with `replayedSearch`, the response the list served, which the search keeps
as `previousResultReceipt` through every later rerun, and `replayedSelection`,
the cases the worker chose on that list): the choice must be among that
response's primary matches, as Formplayer checked it when the worker made it,
and the run is kept under a fresh receipt carrying exactly that choice as
`confirmedSelectionIds`. A rerun from such a receipt served no list, so it
takes the same choice and no other. `submissionSearchFrames.ts` opens the form
only on exactly the confirmed cases, in place of the new matches, so another
case the earlier list served cannot stand in for the choice, and no Register
launch after an empty result accepts such a receipt. A rerun reference stands only on its own menu, on
the platform that runs a form's Search again (`formSearchRerun`: Web Apps), in the session and for the worker whose response it names, and
never beside a keyed read or a claim; anything else is refused as a changed
search. The
menu's default search (`automatic`) writes no query data and runs as the
default search again; a Search screen asked for again and a search
keyed to a registered case keep theirs. On Android a search is a step of the
session frame, which holds the query it ran (`CommCareSession.setQueryDatum`),
so a search that stands again keeps its own answers.
The context keeps the screen's answers (a date range as its two bounds);
`runtimeBindings.ts::searchInputInstanceValues` folds them to the instance's
one field per prompt where `FormScreen` hands them to the engine.

A form that reads its menu's completed search
(`xpathInstances.ts::formReadsSearchResults`, including links) reads
`results:inline`. On a new browser Search, `querySearchResults` reads the
complete case instance from the same bounded primary and supporting IDs,
within the same repeatable-read transaction as the Results page. It keeps the
record values and direct indices that were returned. `engine/searchResultReceipt.ts`
stores the response in the existing expiring form-opening store and returns
only a digest to the session. Form entry reads that receipt while rechecking
the app, Project, worker, browser session, Search attempt, device, current
Search settings and the document the Search ran on
(`searchResultReceipt.ts::searchDocumentDigest`, the digest a signed opening
holds). A search runs on that document's own settings for its menu: a read
that leaves out the menu's list settings or its owner exclusion is refused,
not read as having none (`caseDataBinding.ts::candidateSearchEnvironment`).
That document is the one the menu's Results list sends, and the list and
every reader of its response name it through one function
(`workerModule.ts::searchResultsDocument`), given the menu whose entry the
worker is on and the list's purpose: the app as the builder holds it, except
that a menu listing another menu's forms carries the case type and selection
of the menu it lists, and the parent list of such a menu's entry, where its
own parent menu differs from the listed menu's, carries the listed menu's
parent's (`workerModule.ts::searchSelectionSource`, the source
`listedForms.ts::basicMenuSelectionPath` names) and sends that parent's
parent case (`menuProjection.ts::searchListParentCase`). Every reader of a
kept response, in the browser (`StandingSearchKeeper`, which takes the entry
from the screen on show through `standingSearchRunAgain.ts::previewSearchRoute`,
`useSearchResultsSnapshot`, `FormEntryScreen`, `FormScreen`) and on the
server (`submissionSearchFrames.ts`, with the form's own menu), names that
document, never the app's whole digest, so such a menu's response is found
and stays current until the app changes.
Preview runs a Search on the app as the builder has it, saved or not;
a form opens on that response, and a submission reads it, only where the
saved app is that document. The session holds the document each kept
response ran on (`PreviewSearchState`'s `resultDocument`, and
`previousResultDocument` with the `listed` answers and device values for the
response that served a list history ran past). Once the builder holds another
document (the author's edit, or another member's arriving over the realtime
channel), `hooks/StandingSearchKeeper.tsx`, mounted beside
`SearchDeviceValuesRecorder` above every screen, runs each standing Search
again on the server for that document with the same answers and device values
(`caseDataBinding.ts::keepStandingSearchAction`: authorized and checked against
the live document's own settings as any Search is, kept under the search's
own identity for that document's digest) and writes the new receipt, document
and match count onto the search (`previewSearchState.ts::searchRanAgain`), on
the platform that runs a form's Search again (`formSearchRerun`). The list on
show reads the same Search for the same document, so a Register offered after
an empty Search stays exactly where the run found nothing. A response kept
before the edit stays evidence for its own document only. A fresh opening
(`FormEntryScreen.tsx`) and a form's first read of the results
(`hooks/useSearchResultsSnapshot.ts`) wait while the run is in flight
(`standingSearchRunAgain.ts::standingSearchResponseStatus`); a running entry
keeps the snapshot it opened with. What a run cannot cover stays with Search
again: answers naming a field the edited Search no longer has, a menu whose
forms no longer read the Search, device values worked out from Search rows,
filter values or worker values the edit changed (each recorded value carries
`searchCsqlRuntime.ts::searchDeviceValuesSource`, what it was worked out from,
and the server folds whatever sits at a row position into the edited row, so a
value is carried only where that source is unchanged)
(`standingSearchesToRunAgain`'s `changed`), a run the server refuses, and a
platform that keeps its step's response. The action builds its read from the
fields a standing Search carries and keeps a response only where the server
ran that Search's request: a read keyed by case ids is never kept as one. A form
whose Search is no evidence for it (run before an edit and not run again,
gone, or not the Search the form names) says so with Search again in place of
Reopen form, since reopening would name the same Search
(`submissionSearchFrames.ts::SearchFrameUnavailableError`, reason
`unavailable`; `menuProjection.ts::previewSearchAgainReturn`): it opens that
menu's Search screen, and the form opens on the Search the worker runs there.
Where the run's results no longer hold the case the form opened on
(`case-not-in-results`), or the registration offered after an empty Search
stands on a run that now finds cases (`finds-cases`), the form says so with
Back to results, which returns to the standing results. The run marks its count
(`PreviewSearchState`'s `ranAgain`), so the client's admission of that
registration (`caseListRegistration.ts::caseListRegistrationAdmission`) refuses
`has-matches` only for the count of the worker's own Search: an entry already
open stays open, and a fresh opening takes the server's answer. App Tests pin the
revision they started on and refuse a continuation after an edit
(`lib/db/appTests.ts`), so no journey stands on a Search across one. Case edits and live claim authorization do not rewrite it.
The case a no-matches form registered, and the explicit Web Apps history query
that runs with changed answers past the list, use their own entry reads.
`xpathInstances.ts::searchResultsXPathInstance(rows, catalog)`
writes HQ's `CaseDBXMLGenerator` shape: every row `status="open"`,
`last_modified` in `json_format_datetime` (a calendar day once indexed),
`date_opened` as the UTC day,
`external_id` only when set, a date-and-time property in HQ's spelling, and
`index` only when the case has indices, sorted by identifier, with
`@relationship` only for an extension; no related rows and no score.
`hooks/useSearchResultsSnapshot.ts` loads it for `FormScreen`, keyed by the
attempt, its answers, the case a case list registration added, the worker and
the parent selection. It is never keyed by claims, because a search reads the
Project's open cases rather than the restore and the claim posts as the form
opens, nor by the document's identity or the receipt: the entry keeps the
snapshot it opened with through every rebuild, **Clear form** and run of its
Search for an edited app, as a device's session keeps its query step, and a
new attempt reads again. The engine waits for it
(`FormEngineRuntimeOptions.searchResults`, carried by `entrySessionData`), and
the after-submit links read the same snapshot. With no completed attempt the
form shows the case list registration form's refusal panel with **Go to Search** and the
engine never activates; while the snapshot loads one line says so, and a
failed read offers to try again. A search its own inputs or settings refuse
(`invalid-search`, `useSearchResultsSnapshot.ts::searchResultsLoadState`)
fails the same way on every try, so the form shows that refusal's message in
the same panel with **Go to Search**, never a retry. When the search found more than 500 cases,
one line says the form reads 500 of them, as a device does. `evaluateFormSnapshot`
refuses a form that reads search results when its caller supplies no
snapshot, with the panel's sentence. The server-side runs of a session, an
App Test's steps and the form check (`evaluate_form`), compose the same read
through `engine/serverSearchRead.ts::serverRecordsRead` (the search screen in
the bounded worker, then the Results read without a page window) and
`serverSearchResults`, which hands it to `readSearchResultsSnapshot`. An App
Test reads it once, at the entry's first evaluation, and holds it on the form
screen for every later step and the submission (`app-tests/run.ts::appTestFormContext`);
a new entry reads again. The form check runs the search screen first and
refuses with its own sentence when the module's Search action is hidden for
the worker (its display condition is false), since no `searchAnswers` can
open that form (`evaluationContext.ts::formSearchContext`).

The case list registration form (`Module.caseListRegistrationForm`, the
wire's `case_list_form`) is admitted or refused by
`lib/preview/caseListRegistration.ts::caseListRegistrationAdmission`, which
reads the module's slot, and both screens ask it. Results renders the **Register** action inside the
empty notice only while `noMatchesActionAvailable` (completed with zero
matches); pressing it sets `previewCaseTarget.searchLaunch = { moduleUuid,
attempt }` and opens the form. The form is admitted only for a launch
naming its own module and the CURRENT completed empty attempt; a direct URL,
another module's launch, a search still running or failed, matches found, or a
launch a later search superseded shows the refusal panel
(`components/preview/screens/CaseListRegistrationRefusal.tsx`: "This form
opens after a search finds no matches" plus the next step and **Go to
Search**), and the engine never activates. `FormEntryScreen` reads the same
admission (`hooks/useCaseListRegistrationAdmission.ts`) before it asks for the
form's signed opening, which this form always needs, so a refused entry shows
that panel rather than the opening's answer that the Search is no longer
available, and `FormScreen` reads it again before it runs the form. An admitted launch hands the attempt's answers
to `useFormEngine → engineController → FormEngine.runtimeOptions.searchAnswers`:
`xpathInstances.ts::searchInputXPathInstance` synthesizes the
`search-input:results:inline` instance beside `commcaresession`, and
`#search/<name>` prints as the wire's
`instance('search-input:results:inline')/input/field[@name='<name>']`.
Web Apps sends an empty string for **Search for blank** and omits a skipped
prompt. Core's `QueryScreen.getUserInputInstance` and
`VirtualInstances.buildSearchInputInstance` produce one field per supplied
answer. In both engines `count()` sees one node for the explicit blank and
zero for the skipped prompt, including in a later Search reading an earlier
one. Android keeps only the results after Search.

When a check supplies Android edits, `searchEvaluation.ts::managerEdits`
uses their order. Both dates from a range picker take effect together
at the first supplied endpoint. A changed dropdown or checkbox refreshes dependent
choices. A cleared selection stays cleared even if a later edit offers
it again. An edit to text or a date changes the answer but does not itself
refresh the choices. A named dependency needs only those inputs unless
it reads a node's position. A positional read or a query over all the
fields can observe the full ordered answer instance.
The draft keeps the last value a choice saw for a text or range answer
edited since the last picker refresh (`searchChoiceReadings.ts`). A new
picker selection retires those readings. Only dependent choices use them.
Verify selections against the actual options from the device data at that
refresh and compare the complete submission. Keep these private keys out
of worker-visible answers, expressions and Search requests.

The generated child-count filter sends a bare number. Fold the value
Core prints at the bound, including its conversion of any numeric zero
to the token `0`. Only a selected branch tests the spelling of a nonzero
token. A date such as `2026-01-01` passes Core's number check, but HQ
rejects that bare token. Surface a failed Search and keep registration
after an empty result unavailable. A month calculation instead passes its argument through HQ's
`double()`, which converts dates to day counts as Core's `number()` does.

A form of a menu whose forms read the search receives its completed search's answers, or
each Search field's starting value when a form link (`PreviewCaseTarget.openedByLink`,
even after a search in that module) or an entry point opened it
(`caseListRegistration.ts::formSearchAnswers`). Starting values read the device's
cases and lookups, and the engine captures its answers once, so such an entry
waits for both (`useSearchCsqlRuntime.ts::searchWorld`) before it starts; the entry session writes
`session/data/stringquery` from the case list's filter text
(`entrySessionData.ts`).

After submit, `FormScreen.dispatchAfterSubmit` lands a case list registration
BEFORE any link (the form has none), as the wire's return frame does. A host
with menu forms records the new case on the module's state
(`recordRegisteredCase`: the same attempt, now completed with one match and
`registeredCaseId`, which also closes the registration door) and opens the case
list, where Results reads only that case (`useCases({ caseIds })`, the
answers no longer narrowing it), mirroring the `case_fixture` frame. Where
the frame ends on that search (the `case-list` return), Results read no row
(`listsNoRow`): Formplayer rebuilds a frame counting no query step toward a
full entity screen (`MenuSessionFactory.rebuildSessionFromFrame`), and Core
lists no reference on a screen it did not fully build
(`EntityScreen.initListSubScreen`), so Web Apps shows the list empty and,
the results instance holding the case, no Register. Nova's publish and the
same journey made on HQ's own pages land there alike
(`proof/formplayer/test_search.py`, `proof/webapps/test_empty_search_registration.py`). A host
without menu forms has a frame of the host command alone, so its context
retires and the module opens on Search again (or its default search's Results). The
form is on no menu:
`ModuleScreen`, `HomeScreen`'s form counts, and the case-list form menu read
`useOrderedMenuForms` / `useMenuFormCounts`, while `screenProjection.ts` still
projects the form URL so a stale link meets the refusal rather than a blank
screen.

The `always` arm (`{ kind: "always", … }`) offers a registration form that
stays on its own menu. `caseListRegistration.ts::previewRegisterAction` is
what a case list draws: the action shows whenever the host's list shows
(before its forms, from its case list entry, as another menu's parent
choice), with the arm's icon and spoken label on Android alone
(`platform.ts::PreviewPlatformRules.caseListActionMedia`, `"shown"` or
`"text-only"`). Choosing it opens the form in its own menu and sets the
session's `previewCaseListRegistrationEntry = { hostModuleUuid, moduleUuid,
formUuid }` (`lib/session/types.ts::PreviewCaseListRegistrationEntry`,
ephemeral), its own fact rather than part of the case target, which other
screens rewrite. It belongs to the one form entry that launch opened:
`PreviewShell` ends it at every location off the launch's path
(`caseListRegistrationEntry.ts::caseListRegistrationEntryContinues`: the
launched form's own locations, and the case list of a parent case selection
resuming that form, are on it), whatever moved there, and `FormScreen` ends
it when the submission lands; the form reads it only where it names that form
in that menu. So the same form reached later by any route, the app tree and
browser history included, is an ordinary form. After submit,
`caseListActionReturn` decides the landing before ordinary routing
(`FormScreen.dispatchAfterSubmit`, `app-tests/submission.ts`): undefined, which
is ordinary routing, where there is no launch, where the host no longer offers
the form, or where the form's own after-submit is in force
(`caseListRegistrationReturnOf` gives `own`); otherwise the frame whose guard
holds of `formLinkProjection.ts::caseListFormReturnFrames` (the one frame of
`case-list`; for `new-case` the first where the submission created a case,
else the second), landed by `screenOfFrame` as every frame is, the created
case set as the host's selection where the frame carries it. Where the frame
keys a menu's search to the registered case (a host whose forms read the
search, `CaseListFormReturnFrame.newCaseSearchModuleUuids`), that menu's search
state is `recordRegisteredCase` of it, one match where the form created the
case and none where it did not, so Results and the forms' `results:inline`
read that case alone, as the frame's `case_fixture` query does; App Tests carry
the same `registeredCaseId` on that menu's records screen. In Web Apps, where
the frame goes on past that search and chooses the created case, the keyed
query serves the landing alone: Web Apps clears every query's answers as it
renders the screen (`app.js`, `CloudcareUrl.onSubmit`), so a form opened there
replays the address with none, and Formplayer runs the Search screen afresh
from its starting and hidden values
(`MenuSessionRunnerService.answerQueryPrompts`,
`RemoteQuerySessionManager.initUserAnswers`) and looks the case up in what
that run finds, the submission's commit having cleared its confirmed
selections (`RestoreFactory.commit`). On a menu that opens on Search,
`completedSearchRequest` sends each initialized answer whose prompt is
included in the request. Core's `getRawQueryParams(false)` includes an
empty value and a saved address unless the prompt excludes it. HQ matches
an empty property parameter to a missing value
(`corehq/apps/es/case_search.py::case_property_query`). A widget post
omits a cleared field and the address picker. The registration return
validates the same starting and hidden answers it uses for the request,
without applying a widget edit. A failed requirement stops the query
before it reaches HQ. In the three-prompt registration proof, Formplayer
then passes the case ID to the waiting query screen as a single answer
and reports an index error. Preview stops at the failed check and shows
its message or names the field (`proof/formplayer/test_search.py`).
On a menu whose query is its
default search (skip to results), the replay runs it as one (`doQuery` with
`isDefaultSearch`): no prompt's answer is sent and a prompt's error stops
nothing, so the server reads the run with `defaultSearch` and refuses a
`startingSearch` whose `defaultSearch` differs from the menu's. The search
records `searchesFromStart` (`registrationReturnSearch.ts::
registrationReturnSearchesFromStart`, the one rule for the browser and App
Tests, which reads the platform's `formSearchRerun`, whose records screen carries it too); the form's reads run that search
(`registrationReturnSearch.ts`, which decides which menus a form's opening
reruns, builds the request and judges the result for both browser callers,
`hooks/useRegistrationReturnSearch.ts` for the device's starting values,
`loadSearchResultsSnapshotAction` with `startingSearch`; App Tests'
`records.ts::appTestStartingSearch`, the Search screen completed for the form
with no answer) and read the starting answers (`formReadsCompletedSearch` is
false), and a run that lacks the case stops the form as Web Apps does
(`proof/formplayer/test_search.py::
test_the_visit_after_registration_fails_where_the_starting_search_lacks_the_new_case`,
`proof/webapps/test_empty_search_registration.py`). The kept response marks
itself `fromStart`, and a form opens on it only where its answers are the
starting values the opening evaluates for that menu on the worker's device
(`openingSearchAnswers.ts::holdsStartingSearchAnswers`), a default search's
prompt values included, which the request carries for its hidden values to
read; an input whose starting value reads the clock, chance or the device's
place is not compared. Preview always runs that search fresh. Formplayer does not where it still keeps results
for the same request (`CaseSearchHelper`'s indexed storage, keyed by user, URL
and parameters, released only by `clearVolatiles` for the query steps of the
frame a form ends): a skip-to-results menu whose worker searched again before
registering, or a search-first menu whose worker earlier pressed Search on its
starting values, reads those results, which lack the new case, and Web Apps
answers "Could not select case" (`proof/formplayer/test_search.py::
test_the_visit_after_registration_reads_the_starting_search_formplayer_kept`,
`..._on_a_skip_to_results_menu_reads_its_kept_default_search`). Android never reaches this landing: it stays
on Search after an empty result (`QueryRequestActivity.processSuccess`), and
its forms never read a search. Where the frame ends
on that search (`RegistrationReturnLanding.endsOnSearchOf`), Results read no row
(`listsNoRow`, above), on the records screen too. So `case-list`
lands on the host's screen with no case chosen and no row, `new-case` with a
created case lands there with that case chosen, and a bare case list lands on
its list under either value. The form opened any other way is an ordinary form. App
Tests reach the action as a worker does: a records read of the host returns
the form as `registration`, and the form screen carries the launch; Back to a
form opens a fresh entry without it (`app-tests/navigation.ts::appTestBackScreen`).

## Menus that show their forms above

A menu holding `formsInMenuAbove` has no screen of its own. The home screen
and each menu screen list `menuProjection.ts::previewScreenEntries` of their
screen (`lib/domain/menuScreens.ts::menuScreenEntries`), each entry by kind in
the projection's order: a menu tile, a form row with the form's own name,
media and condition, and a case list row. A contributor's rows show by
`previewContributorVisibility`, the conjunction of the conditions of
`conditionModulesOf` (the module, and its parent where it shows above), and
then by each form's own condition. Whether a screen opens on a case list is
`screenChoosesCaseFirst` of the screen (`ModuleScreen`, `CaseListScreen`): a
case-first screen opens on the host's case list, submenus or not, and, once the
case is chosen, lists every form, its submenu tiles and the case list entries
that still need a case (`previewCaseListMenuEntry`); a screen any of whose
entries asks for another datum first is not case-first
(`menuScreens.ts::screenCaseFirstBlocker`: an advanced form's first datum is
its first load's `case_id_<tag>`, `form-chooses-apart`, and an advanced case
list entry's `case_id_case_<type>`, `case-list-entry-apart`); any other screen lists its entries at once, and a form that
opens a case then opens its own menu's case list. A route naming a menu with no
screen resolves to `menuScreenOf` of it
(`screenProjection.ts::previewRunningScreenForLocation`), and the breadcrumb
trail names no such menu (`lib/routing/previewBreadcrumbs.ts`).
After submit a frame lands where `engine/frameLanding.ts::screenOfFrame` says:
the screen of its last menu command (the first menu where it holds none),
with its selections applied to the menus that supply them, then the form its
form command names. An entry point refuses a form whose entries are off the
menu (`lib/domain/menuScreens.ts::moduleEntriesOffTheMenu`). App Tests list and admit
choices by the same projection.

A deep link, form link or list action can supply a case before the frame's first command. `frameLanding.ts::firstMenuCases` records the physical datum ID and the menus whose entries read that ID with the same cardinality, whatever type they list. The destination receives its selection immediately. On Android, Back to the first menu retains this case for every compatible command. Web Apps opens a fresh first menu. A new worker, app or Preview session starts with fresh selections on both platforms. A static menu return reads the submitting form’s exact session value and transaction-captured case snapshot. Register uses the chosen list action’s return case and preserves any earlier selections the return frame names; each of those is matched to the form’s own datums, so a case the form creates replaces the earlier selection of its type (`CaseListFormReturnFrame.createdSelections`). A deep link’s Android carry is its first claimed case, whatever menu the destination is in (`EntryPointProjection.homeFrame`, `lib/commcare/CLAUDE.md` § Named entry points), and it stands for a menu or case list destination only: on Android the first form of a visit a deep link opened ends the visit, submitted (`FormScreen.dispatchAfterSubmit`, before any after-submit or form link) or left by Back or a crumb (`BreadcrumbStrip`), on the phone's home screen and a new session (`previewEntryPointVisit`, `SessionLaunchDelegate.kt::exitFromExternalLaunch`), so a form destination's launch installs no first-menu history entry (`useEntryPointLaunch.ts`).

## Case-data Server Action wire shape (edge-WAF constraint)

Two rules govern the args these `caseDataBinding` Server Actions take. The edge Cloud Armor CRS rules that punish breaking them run in **log-only / preview** mode today (`scripts/infra/setup-cloud-armor-lb.sh` — they record would-be blocks, they don't 403), so this is wire hygiene that keeps the previewed-match logs clean enough to eventually enforce, not a hard gate:

- **Args must be plain JSON — never a `Map`/`Set`/`File`/`Blob`/`Date`.** React also refuses records with a null prototype; document arguments use `toRscSerializableDoc` at dispatch to make plain-object copies. React encodes a Server Action call as `multipart/form-data` the moment any argument holds one of those built-in objects (a `Map` serializes as `$Q`, which forces a `FormData`); a plain-JSON payload goes as a `text/plain` body. The multipart envelope's `\r\nContent-Disposition: form-data; name=` part-header is what CRS `921150` reads as header injection. The running-app search bag is a `Map` in the client (`SearchInputValues`) and crosses as a plain object (`searchInputValuesToWire` / `…FromWire`) for exactly this reason. A claim's case ids cross as a plain string array, and the viewer's position as a plain `{ latitude, longitude }` or `null`. A Search's runtime query values, evaluated in the browser, cross as plain objects (`{ segments, choices }`) for the server to fold: `engine/searchCsqlRuntime.ts::evaluateSearchCsqlRuntime` composes the module's filter and advanced-input rows as the export does (each in its own slot's context, each chosen case under the case list step's datum id), evaluates each runtime segment's value, each runtime choice's condition and each row's obligations over the Search screen's world (answers, the step's `session/data`, the device's cases and places, lookup tables), and keys them `<row>:<segment key>`, a row whose obligations hold as the choice `<row>`; `foldSearchCsql` folds each row with `lib/commcare/csql/fold.ts::foldCsqlRuntime`, a rejected row makes the read `empty`, unless the platform is Web Apps and one of its obligations that holds names no prompt and carries a worker message: the browser reports the kind of the obligation that holds first in such a row (Core evaluates no later one) as the wire's `refusal`, and the read is `invalid-search` with that kind's `searchRuntimeGlobalValidationMessage`, the message the server's own pass gives for an obligation it judges itself (a blank comparand and a broken list item stay silent). A simple input's answer still binds as its literal (`composeRuntimeFilter`). Android also evaluates a simple input's generated row for a possible rejection. Each row is evaluated as Core evaluates its wrapper: its obligations in turn until one holds, then (if none does) its text, each choice's condition before the one branch it takes, so no piece of an untaken branch, or after a holding obligation, is ever evaluated. Each piece runs in Preview's synchronous evaluator first and, where that can't run it (a pattern the author wrote), in the Search screen's XPath worker, one piece at a time, each answered before the next is sent: the worker's watchdog starts when a request is sent and a timeout retires the whole worker, so a piece queued behind another would spend its budget waiting and take its siblings down. A piece with no value (or an obligation with none) marks the wire `unevaluated`, stops that row, and the read refuses the search. The values are worked out once per submission (`hooks/useSearchCsqlRuntime.ts::useSubmittedSearchDeviceValues`), once lookups are there and, for a search with a runtime piece that reads the device's cases (`moduleSearchReadsCaseDatabase`, the one predicate `caseDatabaseRequirements` also loads the snapshot by, memoized per case list config), once those are there; a failed load of them shows as a cases-load failure whose retry reads them again. Results wait for them; a menu whose forms read the search keeps them on its search (`PreviewSearchState.deviceValues`) under the search's own `submission` id, never its `attempt` (which restarts after Search again), worked out on the session from the Search press by `hooks/SearchDeviceValuesRecorder.tsx` (mounted beside the case database and lookup providers), so Results leaving before they are in loses nothing; its Results and its forms' snapshot only wait for that record (`waitsForRecord`), never work them out after a claim, so a claim posted mid-entry reads nothing again. A search action's values belong to its screen's own Search press. A read keyed by the registered case's id applies no row of the search. App Tests' records reads (`serverSearchRead.ts`) evaluate the same values on the server over the session's device. A browse list's filter that reads the case chosen in an earlier menu sends `chosenCaseIds` (module UUID to case id, from the same step map) as plain JSON, bound as `TermBindings.chosenCaseIds`. The server's own pass of a search's checks judges only obligations whose reads it holds (the answers and the session context); one that reads the device's cases, a lookup or a session datum is the browser's to judge, through the row it reports.
- **Expression-bearing reads carry their actual live document.** `loadCasesAction` and the Details projection of `loadCaseDataAction` take the live `BlueprintDoc` and `moduleUuid` beside their list settings. They validate the document's shape and require the supplied settings to match that exact module before deriving slot context, catalog types and order. Membership, actor and worker identity still resolve from the saved app; the candidate never authorizes data access. This keeps a property rename, retype or expression edit in one evaluation world. The payload is plain JSON, including its document and search answers. Raw form loads omit the expression context. `loadCaseCountAction` takes `(appId, caseType)` plus an optional parent selection, while sample populate/reset take the live `CaseType`. A nested parent-select Results or Details request carries one plain-JSON `ParentCaseSelection` with the selected parent type and ordered case-id set. The case store validates the complete set against the app, Project and type, then constrains both reads through the same union of direct non-extension case-index populations.

When Results reads the submitted query, `foldSearchCsql` groups the pieces
by row once per request. A key with no colon says whether the row was
rejected. Only the first colon in any other key separates the row from
the position. A rejected generated check takes the same path as a rejected
authored check without inspecting other fields' answers.

When a Web Apps Search opens first after registration or a link with
case IDs and has no posted answers, the opening check also decides
whether to submit. Preview and App Tests evaluate each pattern once
against the initialized answers.

A Web Apps link into an inline Search carries two distinct values.
Formplayer loads the supplied IDs into the endpoint frame through HQ's case
fixture service, then reruns the configured Search before the form reads
the result. In Preview, the entry action validates the supplied records in
Postgres and runs the configured Search with those IDs as a request filter
before ranking or paging. The form's selected records retain their argument
order and repetitions. Its Search instance has the matching result rows,
including related rows when the Search requests them. The signed opening
retains this Search data under the same app, Project, worker, session, link
and Preview run as the selected records. A later update to a case can change
the current restore without replacing the retained Search result.

The query still runs when the menu hides the ordinary Search button. After
the request and the selection screen's filter, Formplayer must be able to
select every occurrence in the link. A failed selection returns the query's
empty Results with the unavailable case identified, before opening or
submitting a form. Preview installs that Results state and lets Search again
clear it. A list icon leaves the worker on the original list when its
background form cannot open. Successful icon opens use the same signed Search
data, then return to that list on submission. Rebuilding the Search opens its
screen first, which reads its starting and hidden values as Core's query
manager does. Where that screen refuses data the worker's device lacks, the
link stops at that query step: a form destination opens with the refusal on
its target (`PreviewCaseTarget.searchRefusal`), and its place shows it with
Back to the menu, never opening the form, as the form screen shows the same
Search screen's refusal for a link with no Search behind it
(`caseListRegistration.ts::readFormSearchAnswers`); a list destination lands
on its own Search screen, which refuses as it opens.

The installed Android endpoint stack makes no remote Search request.
`proof/android/test_navigation.py` holds a form with no Search read, a guarded
read whose branch is skipped, and a calculation that stops on the missing
instance. This is part of the original Web Apps platform boundary for apps
whose forms read Search.

## `commcare_project` comes from the deployment record

Preview names the project space a worker signed into exactly when one
deployment of this app has reached `uploaded` — the app is genuinely on that
project space, so a worker could have signed into it. It stays ABSENT when none
has, and when several have: choosing between two real answers would make a
condition on `commcare_project` pass here and fail for half the workers.
`lib/deployment/previewTarget.ts` is the rule, the builder page resolves it
server-side, and `DeploymentTargetProvider` carries it — durable server state,
so deliberately not the ephemeral session store.

The same rule carries two kept settings. With the project space's
`cc-fuzzy-search-enabled` on, Core's list filter also tries a near miss
against the words of each field's sort value (see Results order and the
quick filter). The platform rule `listFilter` holds what each runtime does around it:
Web Apps splits the typed text on single spaces, keeps the list's own order and
skips an empty text; Android splits on runs of whitespace, puts the closest
matches first and, once the worker has typed, runs an emptied box as one empty
term. The asterisk on required questions: the platform rule `requiredMark`
marks every required question in Web Apps and, on Android, only where the
project space's `cc-label-required-questions-with-asterisk` is `yes`
(`requiredMarkShown`). The facts arrive as the `preview-target-facts` frame and
through `DeploymentTargetProvider`; with none, the filter is exact and Android
shows no mark.

It IS a usercase property in a way it is not a session key —
`callcenter/sync_usercase.py::_get_user_case_fields` ends with an unconditional
`fields.update({... 'commcare_project': domain})`, while
`users/models.py::CouchUser.get_user_session_data` is the sole injector of the
session copy. But **neither projection emits it empty**, and that is the split
from `language` and `phone_number`: HQ genuinely writes those as `''`
(`user.language or ''`), whereas the domain is never empty on a device. An
empty `commcare_project` is a value no worker can hold, so `= ''` would fire
here and never in the field; absent behaves like the device for every
comparison.

**The name key is `case_name`, not `name`.** `_get_user_case_fields` does put
`name` in its dict, but both writers pop it straight back out into the case's
name (`_UserCaseHelper.create_usercase`: `case_name=fields.pop('name', None)`;
`::update_user_case`: `kwargs['case_name'] = fields.pop('name')`), so it never
reaches the case's `<update>`. The device exposes the casedb's own `case_name`
node (`commcare-core .../CaseChildElement.java`), and HQ's
`app_schemas/case_properties.py::get_usercase_properties` lists no `name`
either.

**Every identity resolver threads the project space, not just the client one.**
`useSelectedPreviewIdentity` (browser), `resolveAuthorizedPreviewContext`
(server actions), and `submitFormAction` all pass it, because the
server-resolved identity is what binds `sessionUser` for the SQL compiler. A
client that had it and a server that did not would make one expression answer
two ways depending on which side evaluated it — the hardest kind of difference
to notice, since both halves look right alone. `lib/deployment/previewSpace.ts`
is the one resolver, kept out of the publish lifecycle module so a case-data
action does not import the expander and the HQ client to ask one question of
one table.

**The client copy follows every path that can change it, own-tab and
cross-tab alike.** The builder page resolves it server-side on load, the
publish response carries the server's fresh answer whether the publish
landed or was refused, and every Check status returns `preview` beside the
refreshed record (`RefreshedDeploymentView`); the publish dialog and the
Publishing section apply each through
`DeploymentTargetProvider::useApplyPreviewDeploymentAnswer`. A response that
carries no answer (the server's read faulted) changes nothing, and the stream
brings the answer. Every OTHER tab — a
co-member's open builder, a second tab of your own — converges through the
shared realtime stream: each deployment write pokes the app channel's
deployment lane in its own transaction, the relay re-resolves the rule and
emits a `preview-project-space` frame, and `DeploymentTargetProvider`
subscribes through the reconciler's `subscribePreviewProjectSpace` seam.
Every value on every path is the SERVER's resolution; a client-asserted one
would bypass the ambiguity rule only the server can apply.

The project space's kept facts ride beside it on every path:
`previewSpace.ts::readPreviewDeploymentAnswer` resolves both from one read of
the records: the one `(server, domain)` the deployments display as uploaded at
(`previewTarget.ts::resolvePreviewFactsTarget`, which de-dupes on both, since
the facts are one deployment's), whose `readTargetFacts` it projects to the
two settings Preview plays. A fault throws: the stream's deployment lane then
retries the run and sends neither frame, since a failed read is no answer and
`null` is one. `previewDeploymentAnswerFor` gives `null` for a fault with one
`log.warn`, for the page's seed (Nova's own values until the stream's
connect-time read) and the answers to a landed write. The page load seeds it
(`initialTargetFacts`), a publish answers `preview_target_facts` and a Check
status `preview.targetFacts`, and the stream's deployment lane sends a
`preview-target-facts` frame (`lib/collab/previewTargetFactsFrame.ts`) when
the canonical JSON of the facts changes, the connect-time emit included. It
is its own frame name, not a key on `preview-project-space`, whose strict
schema would make an older tab drop the widened frame and lose
`commcare_project` with it.

## Entry-point launch

`entryPointLaunchAction.ts` resolves the committed app, actor, Project, and optional
persona through the ordinary authorized Preview context. Its sequence must match
the caller's saved revision before reads and a fresh authorized snapshot after
reads. Case bindings come from one mandatory restore-scoped device snapshot; the
pure `prepareEntryPointLaunch` checks shared endpoint selection requirements,
ordered distinct IDs, case types, direct child indices, and prospective navigation
visibility. It never records a completed search or fabricates Search answers.
Each platform plays its own launch (`rules`):

| | Web Apps | Android |
|---|---|---|
| Display conditions | A form off the menu, or in or under a module off the menu, opens only when the entry point ignores display conditions; a hidden module refuses. | Ignored. |
| Claims | Every chosen case of a menu whose forms do not read the search is claimed (`claimCaseIds`): the launch writes its claim rows before it returns `ready`, as HQ's claim frame posts before it navigates. | None. |
| A case this worker's phone does not hold | Claimed: the form reads it with its saved values. | Opens with blank preloads and no persistent case tile (`blankCaseIds`), as Core checks only the datum's key. |
| Submitting a form for such a case | Saves as any submission does. | A form that updates or closes the case (`unheldCaseSubmit.ts::formChangesSessionCase`: a close whose condition holds, a primary update, an update or close operation on the session's case) saves nothing and lands where its after-submit destination lands, with the toast "CommCare couldn't save this form": Core's `loadCase` refuses it and the phone quarantines the form (`entryPointUnheldCaseSubmit`, read off a device by `proof/android/test_navigation.py`). App Tests open no entry point, so no journey meets it. |

The case picker offers, under the worker's cases, the Project's open cases of
the type the worker's restore does not hold (`loadEntryPointOtherCasesAction`,
a search population read with `onlyOutsideRestore`); the launch reads a chosen
one with its index edges as a claim of it would deliver it. A case in neither
group refuses the launch.

The session installer publishes the complete identity and case bindings together.
The launch hook discards a response after a document, scope, identity, or request
generation change. The shell owns launch lifetime after the setup picker unmounts:
an edited document or changed persona retires the endpoint and returns to setup;
normal navigation expires its display-condition bypass while preserving the
ordinary menu selections needed by the next screen. A bypass applies only to an
explicit form entry point at its exact active destination, never to a normal URL.
A bare module entry point keeps the actual module menu, with Cases as a separate
choice; ordinary bare-module navigation follows the module-landing rule (`moduleLanding.ts`).

An explicitly authored `postSubmit: "firstMenu"` on a case list registration
returns to the home screen and retires that search/form/parent request, matching
HQ's empty root frame. It never records the newly registered scalar case as a
completed-search result. With no explicit override it returns to Results, keyed
to the registered case and listing no row (§ The completed-search context,
`listsNoRow`); admission excludes that
implicit return for a multiple-selection host.

Unexpected lookup-preview, filter-preview, sample-data, and submission failures return stable retry copy. Typed domain refusals keep their actionable payloads; unexpected exception details stay in server telemetry.


## Authoring evaluations

`app-tests/` owns disposable multi-form journeys exposed to agents and retained
as Builder Test journeys. Read its `CLAUDE.md` for authorization, pinned inputs,
transaction isolation, checkpoints, expiry and observation boundaries. Ordinary
Preview continues to submit real records. Navigation conditions stay pending
while client identity is unresolved; a missing worker is not a worker with blank
role values.

`engine/evaluateForm.ts` owns one Node worker per non-writing form evaluation.
`engine/evaluateFormSnapshot.ts` uses the same `buildEngineInput`, FormEngine,
lookup projection and XPath dispatcher as Preview. The thread captures authorized
records and lookup rows without materializing schemas, usercases or sample data.
It is bounded to 30 seconds (a submission's replay to its own allowance, above) and a 128 MiB V8 heap, and the host always terminates and joins
it. A result is question state and a proposed submission, not a storage receipt.
A form Core would refuse at a setvalue is `FormRefusedError` (`form-refused`),
with the sentence Preview shows. Each evaluation mints its own entry key before
it builds the entry's session map, so its proposed submission names the case ids
its logic read.
The authoring tool can supply an explicit scenario instead of reading stored
records. That population is admitted against the app's derived case schemas,
kept separate from real records, and discarded after evaluation. It does not
change the running app's real-data model or validate a storage transaction.
The build script emits its server asset beside the separately bundled browser
XPath worker; neither server execution nor form-engine code enters the browser
XPath asset.

The observation worker retains typed XPath failures until FormEngine has applied
the same custom-constraint wording policy as interactive Preview. Ambiguous or
empty wording yields the localized invalid warning and a retained invalid entry,
without a submission. Uncaught failures from rules, ordinary prose and other
expressions keep the existing authoring-input fault with its path, expression,
code and bounded reason.

Request authentication and Preview worker resolution live in
`engine/previewAuthorization.ts`. The production I/O and submission helpers in
`engine/caseDataBindingHelpers.ts` accept authorized stores and do not import
request authentication; disposable tests and background callers can use them
without manufacturing a Next.js request. Submission worker overlays match the
`commcare-user` row's `hq_user_id`, not its distinct case UUID. The menu's
default search runs where `caseListPhase.ts::caseListStep` is `results` with
nothing submitted, in both the running app and journey observations.

Resolve the case placement plan before evaluating a saved change, even on a
form that has never been published. Case Management can assign the owner
in an update after creating a case. An Advanced extension can generate that
assignment from the current worker. Keep the initial owner and the update
separate when a later calculation reads them.

Form checks and isolated journey answers share `engine/formAnswerValue.ts`: typed location coordinates use the production picker formatter; malformed supplied values fail as test-input errors before evaluation. Raw location strings must satisfy the same grammar as case storage. Authored defaults and worker validation remain engine observations. This does not exercise the map or device GPS.

## Spoken field positions

Interactive Preview numbers rendered siblings within each container.
`engine/formPresentation.ts` walks the authored field tree in order and expands
concrete repeat instances. Its worker hierarchy retains headings, resolved prose,
media, page membership and manual repeat controls. Its complete field projection
also retains hidden calculations and excluded answers, separately from worker
visibility. `evaluateFormSnapshot` uses this projection rather than runtime-store
insertion order, including after restoring an entry checkpoint.

`useVisibleFieldOrder` and `useVisibleRepeatInstances` use the same presentation
rules with the controller's concrete runtime paths. An automatic repeat with no
title, media or visible content adds no shell; its hidden calculations still run.
Automatic iterations with no visible content add no instance dividers. Worker-added
repeats retain their controls even with no visible questions. The hooks' shallow
UUID/index projections do not publish value-only updates. Retained field and
repeat-instance keys keep input identity stable as conditional siblings appear
or disappear. Browser acceptance still owns layout, focus and physical control
behavior; an ordered hierarchy is a structural observation.

The running home screen shows authored module names. Internal case-type badges
belong only to edit mode; they are not worker instructions or record labels.

Successful post-submit navigation forgets section memory for the completed form
and an immediately linked destination form. The fresh entry chooses its first
visible section from fresh answers; failed submissions and edit/Preview flips
keep their page.

Case-list values share `columnDisplay.ts` across the browser renderer, Quick
Filter and disposable Details observations. It owns typed formatting and value
fallbacks without React. `caseColumnLabel.ts` shares the property-label projection
from `lib/domain/propertyDisplay.ts`; neither test observations nor UI invent a
second fallback label.

Section entry uses the shared engine in browser and form workers. Pages whose
pending rows may reveal prompts stay available until insertion resolves them;
an empty result re-anchors through the shared paging projection. Revealing an
uncreated repeat on the current page also inserts it, under the controller’s
atomic topology barrier. Later input cannot interrupt a partially created row.

The `preview` print reads record metadata (`case_id`, `case_type`, `owner_id`,
`status`) through the attribute steps form export writes. The casedb
projection includes external ID as both its attribute and copied child,
as Core does. It reads `@state` from `state`, falling back to
`current_status`, and `@category` from `category`, falling back to
`patient_type`. The child paths use only their literal names. When a
case supplies none of these values, the optional attributes are absent.
Its opening/modification DateData values remain calendar dates in
expressions, even though Postgres stores timestamps.

A case-loading form opened in Edit also defers its first engine activation until
the selected record and ancestors are ready. The authoring canvas remains
available without a running entry; entering Preview supplies its selected record
before one-time defaults or query membership run. Returning to Edit from an
already initialized Preview retains that entry and its answers.

Results/Details and their Quick Filter share `columnDisplay`'s read projection
under the list's reading: in a browse list (`casedb`) built-in
opening/modification timestamps show the worker's calendar date, and over a
search's results (`results`) `date_opened` shows HQ's UTC day.
`last_modified` shows the UTC day in indexed Web Apps results and the
instant in XML results. Use the response's storage for direct plain, date,
mapping and interval columns, including Details and App Tests.
Raw row and form-preload accessors remain unchanged. Calculated
columns compile under the same reading (`lib/case-store/sql/CLAUDE.md`,
"Readings"), so a search's plain and calculated `date_opened` show one day, and
their display type follows value branches without changing authored admission.
A column that reads `here()` runs with the browser's position as one bound text
parameter (`TermBindings.viewerLocation`, the spelling a CommCare location
handler given a browser position returns, `''` until a position arrives). The
browser asks only while a list whose Results show such a column is on screen
(`engine/viewerLocation.ts::columnsReadHere`), once per session; each list
that mounts watches (`hooks/useViewerPosition.ts`), and the list's read keys
on the position state's move counter (`lib/session/viewerPosition.ts`), so it
reads again on the first position and after a move of more than 30 metres from
the position it last showed, and the watch stops once a fix of 1,600 metres
accuracy or better is in hand. That is CommCare Android's rule
(`AndroidHereFunctionHandler.java::REFRESH_METER_DELTA`,
`::shouldRefreshEntityList`, `GeoUtils.java::DEFAULT_ACCEPTABLE_ACCURACY`): Web
Apps' list rows never read the worker's location, so Android's handler is the
one CommCare rule for a moving position. Android's value holds four numbers,
latitude, longitude, altitude and accuracy, the last two floored to two
decimals (`hereValue`); an app that runs in Web Apps cannot hold `here()`. A list read sends the latest fix and
records it as shown; Details and the tile send the latest without recording it.
The note beside the list (`runtimeMessages.ts`, `hereColumns*`) says why the
columns are blank and offers **Share your location** while the browser has
not answered, or **Try again** after it could not find a position. Nova stores and logs neither. A custom datetime retains its clock; metadata
columns cannot recover time by adding a clock pattern.

Case-backed single/multiple-choice questions join the same choices DAG and
retention path as table choices. They require the existing device-scoped captured
case database even without a filter. The shared itemset emitter runs through the
ordinary XPath worker; the engine indexes its existing immutable secondary case
nodes once for labels. It does not fetch Project-wide cases, approximate ownership,
clone the snapshot per candidate or interpret predicates in another evaluator.
Absent snapshot remains loading; an available empty snapshot produces no choices;
evaluation errors use the existing runtime error boundary.

Read-only form evaluation may inspect a private form whose case-change names
are incomplete. Its session identities come from placement metadata without
emitting those changes; evaluation still reports case operations as unevaluated.
Unexpected worker failures cross the thread boundary as structured-cloned Error
objects, preserving their original stack and cause for server reporting.

Case calculations bind pieces of wording from the running app’s language
before projecting a value or sorting its cases. A blank translated piece
uses the native locale string’s nonbreaking space.
A field can appear on a different screen from its submitted group. `engine/fieldTree.ts::formFieldTrees` derives both orders from one field identity. Data initialization, expression paths, captures and submission use the submitted order. Screen traversal, required-answer focus and section progress use the control order and resolve each question at its submitted address in the current repeat row.

A retained App Test observes current validation without answering a message. A forward page turn commits the page it leaves. An explicit Submit on the final page commits the form and builds its submission. A standalone form check computes its proposed submission on its own entry.

Repeat row requests from a worker require the repeat to be reachable by its control ancestry and submitted relevance. An Android invitation may first require a successful page turn. Restoring a previously authorized entry/checkpoint retains rows on pages the worker has left.

A menu, form, search field or case column can supply its own worker wording in
the selected language. Home, menu and form screens use the stable control's
output. Web Apps reads its form's submit label. Android keeps its native form
action. A case row, a case detail, a search result and a search result detail
can each give the same option a different label or image description. The
Preview column display context shares those labels with the quick filter. Its
image description supplies the accessible name while preserving the case value.
A field's search check can combine an authored predicate and a generated
guard. A generated wording override replaces that complete message.

### Android location at form entry

The Preview phone supplies a simulated fix when a form opens. The committed form and platform decide whether the submission may carry it. `SubmissionEnvelopeResult.submissionLocation` records the point, null for a requested fix the platform did not provide, and no property for a form that requested none. The same receipt replays on retry. The geopoint question’s answer stays independent. A worker test session’s optional `locationFix` supplies the same evidence. An Android session takes its own fix or the test’s; a Web Apps session takes none, and a fix it names itself, or a test fix no Android session takes, is refused. A form mounted from the server's opening checkpoint keeps the phone's own fix (the server holds no sensor, so that checkpoint records none), and the submission's replay reads the fix the submission carries, so both compute what a fresh entry does.

### Worker question presentation

`choiceMatch.ts` selects the match rule of the active platform. `workerCalendar.ts` maps calendar days to civil ISO dates, including the Nepali year lengths at the Core pin. `questionRows.ts` uses the Web Apps twelve-column rule. A Web Apps address or attachment publishes only to the concrete form or repeat instance that owns its question. Capture publishes the original filename after successful acceptance. Receivers use the ordinary answer queue, including validation and calculation. A quick Android choice advances through the pager's ordinary validated Next action.

Web Apps' address search (`components/preview/form/fields/AddressEntryField.tsx`) searches with Google's Places API and saves what `addressMessage.ts` builds: the JSON of Web Apps' `getAddressBroadcastObject` keys, in its order, from the address part of the same rank, sent to the question's channels through `applyDisplayMessage`. Typing over a choice lets the answer go and sends nothing; clearing sends `null`. An attachment broadcasts its original filename. Receivers using the legacy field `indexed` and those using `filename` both read that value. With no Maps key nothing searches and no answer is made up. Below the question a line names the target condition (`lib/domain/platforms.ts`, `PlatformTargetCondition`) unless the reached project space's facts carry `geocoderConfirmed`, which `previewSpace.ts` reads from the deployment's live confirmations in the facts' snapshot. Android draws a text, password, whole-number or decimal question under a compact group (`androidCompact.ts`) as its label's one shortened line beside a fixed-width answer box, with no media, hint or help; every other kind draws as anywhere, and the screen still pages as before.

An Android Date question has a widget value and an instance answer. An empty answer opens the picker on the device's civil day. The engine keeps this proposed day on the live visible widget until Next, Back, a jump or Finish saves it. A cleared Gregorian picker stays empty for this visit. Opening that unanswered question again constructs a fresh widget. Hidden questions, skipped screens and a retained App Test inspection contribute no day. Web Apps date questions stay empty until answered. `questionCalendar.ts` is read by both native submissions, with a preloaded retained date, a deliberately cleared sibling and the five untouched picker types.

Question display uses the effective widget for the current platform. Android
screens put colored banners above their questions, pair short labels after their values and formatting are resolved,
and keep the first label's color. A Web Apps group can start collapsed and
keep its children in the running form. Android's usual screen ignores that
collapse. Android's last text question on a screen gets Done on an applicable
keyboard, with Next moving between the screen's other text questions.
Search uses the platform's own matching rule. A choice, date or attachment
still goes through the existing answer or staging path. A Web Apps message is
delivered within the current form session and nearest repeat instance only.

## Worker groups and shared new cases

A worker sees their own cases and the eligible case owners from their restore. Group rows retain location groups and classic case-sharing groups, including their distinct metadata. Row assignment and case ownership use different location rules. A form using the automatic group owner admits exactly one group before entry and checks it again before any database write. The server derives the owner from current scoped state, compares the group with the entry and locks membership and place revisions through submission. An explicit owner and an unowned operation preserve their authored meaning.

Lookup rows and group names and details read trimmed, as Core's `TreeElementParser` reads every fixture text, so a cell HQ serves as ` 007 ` reads `007` on every platform; the stored value keeps HQ's spelling. A row detail and a value detail are attributes there and read as stored. A select's choice labels and sort text follow the same reading (`lookup/read.ts::lookupReadText`), and so does the SQL that decides a list's rows, counts and targets (`lib/case-store/sql/compileLookup.ts::lookupCellRead`, Java's trim through `btrim`), so Preview's list, Preview's form and a device agree on a padded cell.

App Tests bind group fixtures and lookup rows to each authorized Preview identity. A test-only place assignment may replace the journey's local place groups. The classic groups keep their verified membership.
## Forms listed in another menu

When a menu lists forms from another menu, Preview carries both the route menu UUID and the source form UUID. The route supplies the visible menu, case list and navigation history. The source supplies questions and case writes. The same source form can have independent deep links through its own menu and another menu. A listed form whose menu link or visibility has been turned off keeps its link ID and its entry point explains how to turn it on again.

### Home with a retained case

A commandless Previous frame lands on Home. Formplayer rebuilds the menu with fresh choices. Android keeps each selected datum and makes it available to any form or case-list command with the matching datum. The retained choice and its record properties belong to the corresponding browser history entry and worker. A fresh Home starts empty. An unrelated selector still asks for its own case.

The same navigation evaluator reads a menu or form's calculated badge.
A restored-record count waits for the signed-in worker's snapshot even when
no form or display condition reads cases. Text badges use the owner's
translation unit. Android's menu adapter formats a long badge after the
expression has evaluated. Web Apps renders the value as text.

**Server search settings.** `searchSettings.ts` distinguishes an unconfirmed
limit, calendar or matcher list from a confirmed 500-result limit, UTC, or exact
matching. The chosen local profile starts with those three defaults. A newly
reached project space starts with all three unknown. With several project spaces,
Preview can use a fact that agrees across the destinations. The revision includes
the Nova Project, qualified destination selection and contributing revisions. A
worker read resolves the facts inside its authorized database snapshot. A
changed revision invalidates the result a worker completed under the old one.


A search's fuzzy properties and ordered ignored text are separate. Each ignored
literal names a record type and property and retains its position among all
rules for a property. On the requested types, Preview compares whether any type
uses fuzzy matching plus the actual sequence of applicable literals. Differences
in how the team spelled exact matching, including an explicit exact rule, do
not hold an otherwise decidable search.

Preview compares project calendars by the named Zone and Link identities from HQ’s pinned pytz data. The user-supplied spelling remains part of the saved confirmation and exact retry. Short ambiguous abbreviations cannot confirm a calendar. A saved calendar is read by that pinned table alone (`searchSettings.ts::searchTimeZoneSchema`), never by this runtime's `Intl`, so a browser whose time zone data lacks a newer zone still reads every other setting and `resolvePreviewSearchFacts` leaves only the time zone unconfirmed; a calendar being saved must also play where it is saved (`playableSearchTimeZoneSchema`, the time zone of `previewSearchChangesSchema`).

The same authorized Project/destination catalog carries `caseListMap`, the team’s confirmation of Web Apps record map availability. The pinned HQ toggle is domain-scoped (`corehq/toggles/__init__.py::CASE_LIST_MAP`). Its worker list also needs an address and a populated result (`cloudcare/js/formplayer/menus/views.js`). A missing or null confirmation is unobserved, including on Local Preview. It leaves ordinary search and Android’s address-driven map independent.

A form's completed search holds its answers and Results together. A separately opened form reads the original answers from its own query manager. `runtimeBindings.ts::searchInputInstanceValues` converts each draft once. An automatic search or a separate opening keeps empty starting values. A press of Search drops cleared fields unless the worker chose **Search for blank**. Form and earlier Search frames hold the resulting field names and values, so an empty string in a frame always represents a present field. A signed range opening belongs to the admitted worker, app language and resolved time zone. A resize keeps the opening and its already evaluated dates.

A completed search's server order (`completedSearchRequest.ts`: the filters' orders, then `requestOrder`) reaches the store as HQ's index keys, and `case-store/postgres/searchPopulation.ts` compares each as HQ's index does before the cap: exact text by binary keyword order, numbers as doubles, dates by the index's date reading, missing values first ascending and last descending. An index fallback replaces every earlier order rule, uses the property’s number, date and text keys in the chosen direction with missing values last, then applies the remaining rules. A value whose reading is uncertain stops the search only where it could change which records arrive or an order the app observes. A list's own sort reorders only what arrived. A search's own owner exclusion is evaluated with the Search answers and leaves those owners out of the server population before the cap; it replaces the shared assigned-case rule for the search only (`caseDataBinding.ts`, `serverSearchRead.ts`), and a browse keeps the worker's restore and the shared rule.


### Recent Web Apps form activity

A complete signed Web Apps opening evaluates the activity key, title and
window through the same engine that initializes the worker’s form. The server
evaluates before any answer or validation. The signed projection holds the
worker’s entry and a keyed digest of the app, ordinary form and evaluated key,
so a shadow shares the original form’s activity. The Preview notice uses the
prior worker’s event only when the opening’s restore includes its selected
records. The worker’s first successful restore establishes the comparison
time, measured at the start of the read. A submission writes its event inside
the transaction that completes its receipt. Replays return the receipt
without writing a fresh event. Android ignores these settings.

### Android incomplete and saved forms

An incomplete save keeps the engine checkpoint, entry key, signed opening and authorized case/session inputs in the current Builder tab. Android home resets navigation while retaining its records. Reopening requires the same saved blueprint and effective worker. The restored engine reuses its answers and repeat identities, while submit still checks current Project access and the signed opening. Drafts keep their attachment entry key and drop its local capture queues on discard, successful submission or scope loss. A successful submission replaces the incomplete record with its completed metadata when the saved list is on.

`FormEngine.savedFormDescriptor` evaluates the carrier in the current language at the form root, as Android's `SaveToDiskTask` calls Core's `FormMetaIndicatorUtil`. The displayed label is saved with the record. An empty label uses the entry's selected case title where available.

### Android app answers

Android's `WidgetFactory` calls `IntentCallout.generate` when it builds the
question. The form engine evaluates the sent values in the invoking row
when that question is drawn. Case reads therefore occur even if the worker
never presses the button or cancels the dialog. Launch adds the question's
current answer to the prepared inputs. A live document edit refreshes
the inputs even if the worker remains on the same screen. The
Preview dialog offers local result entry. `androidAppWrites` implements the
ordered native protocols and tracks the native return flag separately from
the writes. The controller checks entry and row identity when a return
arrives. Chosen files use the normal staged capture owner and cleanup.

Signed openings for a case write with `fromLinkedRecord` include the case the owning load selected and every record its ordered connections reach. Submission follows the signed index names from that case. It locks the signed route and checks actual types and current worker access. Repointing the index after entry leaves the submitted destination ID intact. Losing access to that destination rejects the whole submission. The committed form supplies the answer type.


An address prompt has two distinct opening values. Core evaluates its expression into the Web Apps Search instance, which supplies calculated query data during automatic Search. A Search-first replay after registration also sends that value under the prompt's name unless `excludeFromRequest` is set. The browser's address picker opens blank and manual Search supplies no address answer. Android skips the address prompt and its expression.

A Web Apps link that supplies case IDs replays the initialized query without posting widgets. Keep the case IDs as extra parameters and sign the manager's expression values, including initialized empty fields and address values. A manual Search checks even a screen holding only hidden fields. A failed required check with no message can mark a visible question. When a registration return offers no question to mark, the refusal names the translated field.

Web Apps opens a Search picker from Core’s original prompt instance. After a field changes, the browser posts the values of all its widgets, including hidden text fields. Thus a hidden starting value of `#,#d2` can offer no district on opening and offer district `d2` after a worker types. `webSearchOpeningState` prepares these widget values for both the running screen and App Test. A cleared hidden widget stays unanswered through validation and submission. An address subscription fills a hidden text field just as it fills a drawn one. Android opens the hidden field as editable text and receives no address broadcast.
