# lib/commcare/reader

`readHqApp` (`index.ts`) reads a CommCare HQ app into a Nova document, or into an account of why
it cannot be held; `readHqAppSteps` is the same reading stopping after each stage, and inside a stage long at the
byte cap between its parts (`index.ts::STAGE_PARTS`: the forms, the case lists, the entry facts,
the binding and every pass of the expression stage inside it, the case management settle, the
menus' settle and the assembly), which a request drives a piece at a time so the event loop turns
between them, and a stage therefore keeps nothing outside the reading's own context across a
stop. `STAGES` stays each stage whole, for a test that runs stages one by one. A grammar read
(`syntaxRead.ts::readFormSyntax`) is answered from the tree an earlier read of the same text gave
(`heldByText.ts`), copied, so each read still has its own nodes. A form's XForm text is parsed once
(`xmlParse.ts::heldXmlParse`, a frozen document shared with `hq/publishedCaseBlocks.ts` and
`hq/sourceIdentity.ts`); the ledger tells forms apart by their document, so a second form of the
same text in one reading reads a copy. The emissions a reading compares with (the entry facts'
and the menus' settle) go through `projectionInputs.ts::readExpansionSteps`, which answers from
`ReaderOptions.heldExpansions` (`heldExpansions.ts`) where another reading of the same request
emitted the same settled document under the same projection inputs, compared in full; a bring-in's
first reading and its fixed point's re-read share one. `lib/commcare/CLAUDE.md` ("The reader",
"Reading expressions", "Reading case management back") states the accounting, the stage order
and the expression contract; this file is the method a change here keeps, the canonical rows,
and what the reader is told.

`ReaderOptions.onStage` is told each stage's index in `STAGES` before it runs, then `close`; a
caller that catches a throw names where it came from by the last one it was told, never by the
thrown message, which can quote the app.

## The work a reading does

A reading's work is counted, never timed: every part of every stage runs under the reading's
work meter (`lib/commcare/workMeter.ts`), which the reader's few doors charge by the size of
what each handles: a grammar read its text's characters (`parse`, `syntaxRead.ts`), a
candidate document the objects its patch makes (`propose`, `candidate.ts::withCandidate`),
a print the characters the XPath and XML serializers write and the documents an emission plan
reads (`print`), a comparison the nodes it compares (`compare`, `jsonCursor.ts::sameJson`,
`syntaxCompare.ts`), and a walk the reader makes of a collection the source holds the members it
examines (`visit`). `ReadWork` carries the units by door beside the reading's limit, which is a
function of the source's size alone (`work.ts::readWorkLimit`: `READ_WORK_BASE` and
`READ_WORK_PER_SOURCE_CHARACTER` a character, each set at four times what a measurement saw,
which `__tests__/readWorkLimit.test.ts` holds every retained base and published document under a
quarter of). A charge past the limit stops the reading, and `readHqAppSteps` alone turns that
stop into its outcome: an account of one finding at the app, `too-intricate`, the same on every
run. This includes the final walk of unclaimed keys and XML nodes. A stopped reading reports its
work and claims where it stopped. It does no further accounting. A request's signal (`ReaderOptions.signal`, or the request's own meter, which a reading's
meter charges as its parent) stops a reading at its next charge, and the stop is thrown to the
caller. A stop is sticky, so a meter that stopped throws at every later charge, and every
`catch` in the reader rethrows it first (`rethrowWorkStop(error)`, which a Biome plugin,
`lib/lint/workStopCatch.grit`, requires as the first statement of every `catch` here but
`index.ts`'s).

So a stage keeps its work linear in what it reads: it decides a choice from that choice's own
evidence and prints the whole once to confirm, and never builds the set of combinations of
independent choices (the search settle chooses each Search field's rule on its own printed
property, `search/settings.ts::settleSearchSettings`), and a lookup inside a loop over a
collection is an index built once (a language's shown text, `hqText.ts::shownText`; the menus by
id and the parent selections a build walks, `menus/modules.ts`, `hq/entryFacts.ts`; a
reading's findings, `Accounting.findings`, `findingCount`, `findingRaised`; the first child of a
name for bind and control paths, and repeated sibling names, `xform/model.ts::readDataTree`).

What the source hands the reader is held to three rules at the reader's own doors, never at a
call site. A collection of HQ's objects is read whole or not at all: `JsonCursor.list`, `map` and
`coveredList` (and every raw read of such a list, through `jsonCursor.ts::objectMembers`) take a
list or map only where every member is an object, so a cursor's index is always the member's
stored position, and any other collection is left unclaimed for the close (a bare-string update
map is refused at its key, `basicActions.ts::readUpdateMap`). A table looked up by a name the
source supplies (a column's format, an appearance, a `vellum:role`, an element's name, an upload's
media type, an after-submit word) is a `lib/commcare/sourceKeys.ts::SourceTable`, a `ReadonlyMap`
made by `tableOf`, so a name every object inherits (`constructor`) answers nothing and takes the
site's ordinary verdict for an unknown name. A record built under names the source supplies (a
language's texts, a mapping's labels, a table's columns, the claims a reading registers) comes from
`lib/domain/records.ts::recordFromEntries`, with no prototype, so `__proto__` is an entry like any
other; an absent one reads as `NO_ENTRIES`, and a record the reader did not build (a document it is
told) is read under such a name through `ownRecordValue`. Every object of HQ's JSON comes in with no
prototype (`lib/commcare/hq/jsonText.ts::parseHqJsonText`, which also reads the JSON a form's source
holds), and so does every element's attributes (`xmlParse.ts`). A Biome plugin
(`lib/lint/sourceKeyedRecord.grit`) refuses, here, in `lib/commcare/hq` and in the reading code of
`lib/deployment`, the forms that build a record with a prototype (`{}` typed as a record, `?? {}`,
`Object.fromEntries`, a computed key, an object literal typed as a table). And a name an app supplies is cut once, where the
finding is made (`hqFindings.ts::cutFindingName` and `shownPlace`, over
`lib/publish/shownText.ts::cutShown`: 200 characters and 800 code units), so no caller cuts one
first. A form's text past what one parse builds (`xmlParse.ts::XmlLimits`) is `unrecognized` at
the form, and an app whose forms together pass a reading's total never reaches the reader
(`lib/deployment/reading/gather.ts::formsWithinReading`, `too-large`).

## The method: propose, print back, compare trees

Every recognition is a proposal the production emitter prints back. A reader stage proposes the
Nova content it believes a piece of the source is, builds the candidate document
(`candidate.ts::withCandidate`, `settled.ts::settledEditOf` over the settled document it proposes against:
a settled document of its own, sharing every part the proposal leaves alone, or that document
itself when the proposal changes nothing, so the answers the emitter reads
(`lib/domain/answers.ts`, kept per settled document) never see a half-built draft and answer an
unchanged proposal from what the table already holds), prints the
candidate through the same function the export uses (the XForm builder, `planFormCaseWire`,
`projectCaseListForHq`, `toWire` in the slot's own mode), and
compares the parsed trees with the source's. A match is the reading; a mismatch is a finding or
the next candidate. Nothing is recognized by a text pattern, and no XPath is read with a regular
expression: XPath text is read through `syntaxRead.ts` and compared through
`syntaxCompare.ts::sameXPathText`. Two stored values (JSON, a document's slot, an expression tree)
are compared through one equality, `jsonCursor.ts::sameJson`: key order never matters, and a key
whose value is `undefined` is absent, as JSON leaves it out. Two XML elements are compared whole
through one equality, `sameElement.ts::sameElementWhole` (name and namespace, attributes as sets, own
text trimmed of XML's whitespace, children in order).

A claim that covers a stored subtree under a held entry (`XmlCursor.takeSubtree`, `derivedSubtree`)
hides every node under it from the close, so it stands only where the subtree was compared whole with
the element the emitter builds for the reading, or every node of it was read: a Connect block against
`xform/builder.ts::connectBlockData` over the slots read (`xform/connect.ts`), a Save to Case block, a
bind on an attribute and a leaf of the region by test 4 (`caseManagement/saveToCaseCompare.ts`), an
itext media value against `itextMediaValues`' element for the path read (`xform/media.ts`), a
markdown copy and a protected message's forms by their attributes beside the content compared
(`xform/prose.ts::claimMarkdown`, `xform/afterBinding.ts`). A setvalue of a case region and an
itemset's `label` and `value` are claimed node by node, only the nodes the reading read
(`saveToCase.ts::claimSetvalue`, `options.ts::settleCaseChoices`), so anything else is reported at the
close. What a source element does is read as Core reads it, never as Nova would print it: a setvalue's
target (`xform/model.ts::heldSetvalueRef`: `bind` before `ref`, a relative `ref` from `/`, an attribute
of the name in any namespace but the form builder's, a text value where `value` is absent), a
control's node (`xform/body.ts::coreControlPath`: `bind`, then a repeat's `nodeset` or any other
control's `ref`) and a bind's (`nodeset` alone), and only Nova's one spelling of each is held.

Four rules hold everywhere here:

- **Pure.** The reader reads only its arguments, changes none of them, and never throws for an
  app's content. The identity resolver an input names holds nothing: the keys a reading claims are
  its context's own (`ReadContext.identities`, `identity.ts::claimsUnder`), so one input object read
  twice, or read frozen, reads alike (`__tests__/readerPurity.test.ts`). Content
  it cannot hold is a finding, and what the reader itself got wrong is a `ReaderDefect`
  (`defects.ts`), logged and never shown. A throw is left only for a caller's broken input (menus
  from another reading) or a broken invariant of the reader's own.
- **One pass.** Every finding of a reading is reported at once: a stage that refuses something
  keeps reading the rest, and the expression stage binds every slot over a provisional document
  built whether or not a finding stands (`provisional.ts`). A question's lookup filter is first
  tried alone (`provisional.ts::resolveFilteredChoices`): one the lookup slot holds stays there,
  and any other is read again as the question's choice query, so the lookup slot names no entry for
  a refusal, and the full reading refusing a filter the try held is the reader's defect
  `lookup-filter-unbound`.
  The structure stage reads each form's automatic location setting independently. Once the forms
  have supplied their Connect roles, `appShell.ts::readApplicationLocation` reads the app-wide
  setting or accounts for it as derived on Connect. Every provisional document can then bind
  `meta/location` under the form's own root when the app or form captures location. A GPS question
  alone supplies only its own answer.
- **Claimed or unrecognized.** A stage reads nothing it does not claim against a manifest entry
  (`claims.ts::defineClaims`), and whatever is left is `unrecognized` at the close. A held claim
  that takes a value whole (`take`, `derived`) stands for the keys each of HQ's objects in it
  declares, never for one it does not: such a key is claimed by its class's rule
  (`jsonCursor.ts::registerUndeclaredKeys`, the same rule a stage visiting the object applies)
  or reported at the close. Every claim that takes a value whole, or reads past it (`drop`,
  `account`), is recorded also at each key of each of HQ's objects inside it that holds a value
  other than its class's default and that the claim's entry names, at the key's own pointer
  (`jsonCursor.ts::within`; a key the class does not declare, under a claim that reads past it,
  as `schema:<class>.<undeclared>`), so the entry of a container read whole names each key inside
  it the lane's parity reads there (the reference details HQ never builds, an inactive case
  action under its form's type, a hidden case list menu item). A key at HQ's default is no use, and a claim on one is recorded, with
  no surface key, only under a kept entry or where it takes the value whole under an allowing
  entry with a value class (`accounting.ts::claimAtDefault`): a stage picks such an entry by the
  value it read, so it claims under one only a value of that entry's class, and leaves a key at its
  default unclaimed rather than name a class the default is not of (the keys of a search a menu
  does not offer, `search/index.ts::deriveInactiveSearch`). A claim names the surface key whose value it reads and is recorded
  where that value sits: an update map's entry refused for its key, or read through the cases
  above, is recorded at the map (`refuseMapEntry`, `holdMapEntry`), the key in `detail.name`;
  a claim on a key that names the schema key of an object above it (a profile setting refused
  under `schema:Application.profile`, a language's key under `schema:Application.translations`)
  is recorded at that key (`jsonCursor.ts::recordedAt`), as is a whole object read past under
  such a key (`refuseWhole` with `account`: a language the app does not hold) and a media
  reference with no file, at the app's `multimedia_map` (`lib/deployment/reading/gather.ts`),
  while the menu or form map naming it is read at its own key by the paths it shows
  (`menus/navMedia.ts::readMap`), and so is a part of a value refused
  beside the key's own claim (`refusePart`, a `logo_refs` slot); a claim on an element that names
  one of its attributes is recorded at the attribute, and one naming an itext form at the
  `<value>`'s `form` (`xmlCursor.ts::recordedNode`, a media form's hand-off too), while the
  `<value>` element itself, a text's value whatever form it names, stands under the text value's
  claim (`xform/prose.ts::claimFormValue`). A form's frame is claimed element by element under
  the key used there (`xform/parse.ts`: the model, the main instance, the itext block), and the
  XHTML wrappers Core passes over, like an attribute of an instance's content Core copies as
  answer data, are part of a claim with no record (`xmlCursor.ts::partOf`). A claim that covers a
  subtree of a form is recorded also at each node in it the lane reads, under the key the lane
  names that node by where the claim's entry names it (`xmlCursor.ts::within`: a Save to Case
  block, a Connect block, a translation for a language the app does not hold, an itemset's `copy`),
  and a refusal or an account covering an element stands also at each attribute under it whose
  key its value spells (a setvalue's `event`, an `appearance`) where its entry names that key
  (`xmlCursor.ts::findingWithin`). A finding that is a relation, made of one value, stands also
  where that value sits: in a form, at the node whose value makes its class
  (`Accounting.findingAtNode`: a control's `ref` whose data node sits under another repeat, a
  data node holding text, a repeat a worker adds rows to inside a question list, a model
  iteration's `vellum:role`; a data root's `uiVersion` other than `1` and a data root named other
  than `data` stand at the data root, whose key the entry names), and in the app's JSON at each
  node its class reads around the value (`Accounting.findingAt`: a form's name, its stored
  after-submit word, the language list, the menu order, a menu's display condition, a detail's
  tabs and its tile's cells and template, an empty case list's details, a key a search's request
  carries twice and a name a default filter shares with a Search field). A subtree refused for
  one node in it records its refusal at that node (`XmlCursor.refuseSubtreeAt`: a Save to Case
  block's attachment, a case element no role marks, a row of the worker's record no worker
  property takes or that retypes it, a create owner's condition that leaves an aliased create
  without its guard, and a guard under its block's), an object refused under a narrower class is recorded under the wider one it is in
  too (`JsonCursor.alsoOfClass`: a mirror under a mirror menu is a version 2 mirror), an entry
  that names no surface key records none, its slot standing under the slot's allowing entry
  beside it (`Accounting.claimEntry`, `expressions/index.ts`), and a claim's reach and a finding's
  class add no record of the app's JSON that one already stands as (place, key and entry). Every
  record names no key, or a key its entry names that names the node the record stands at
  (`Accounting.#recordKey`; in a form, `xmlCursor.ts::keyNamesNode`, the lane's naming of a
  node: an attribute by its own name, an instance's node by the most specific item its depth
  matches, any other element by its last step). A claim under a key its entry does not name is
  the defect `key-not-named` and records nothing, but where its caller makes it `keyless`
  (`Accounting.claimEntry`: an expression's refusal whose entry names neither the slot's key nor
  a use's, `provisional.ts::claimExpressionEntry`, a search row's refusal at its value,
  `search/rows.ts::claimRowKey`); a claim whose key its entry names but whose node that key does
  not (a refused question's itext, binds and control, which the refusal reaches past its own node)
  is recorded under the entry's key that names the node, else with no key; and a claim's reach
  records a node only under the first of its keys that holds (`Accounting.within`). So what a
  refused Save to Case block reaches, its binds, setvalues and wrappers, is part of the refusal and
  recorded only at the key the lane names each node by where the refusal's entry names it
  (`caseManagement/saveToCase.ts::reachNode`), and a declaration only a refused expression reads
  stands under that expression's finding (`provisional.ts::claimDeclarations`). A Save
  to Case region's nodes, binds, setvalues and controls are each recorded by place
  (`caseManagement/saveToCase.ts::regionKey`), with the type HQ's question reader gives a node of
  it, and no record names a type HQ's reader never gives (`mug:SaveToCase`, `mug:Connect*`).
  Every language's outputs bind in the owning field or choice context. Each output is claimed with its namespace. An output of a markdown copy is claimed under every claim the expression stage made of its twin in that language (`xform/prose.ts::claimTwin`); a text Core parses that no slot holds (the emitter's own
  texts in a Save to Case region, an output of a translation the app does not hold) is
  registered for the uses its syntax makes alone (`pendingExpressions.ts::PendingExpression.usesOnly`).
  So is every attribute Core parses as XPath (the surface's `parsedAs: xpath`) that a claim read
  and no registration holds whole, as the expression stage opens: a reference path (a bind's
  `nodeset`, a control's, a setvalue's or an itemset part's `ref`, an itemset's `nodeset`, a
  repeat's `nodeset` and a count no slot reads), the logic written on a node no question holds,
  an output of a text no slot reads, and a value a slot reads only a part of (a model iteration's query in its `join`, an itemset's
  filter, a Save to Case row's trim), whose part keeps its own uses and whose whole claims each
  use no other claim at the node names (`xform/attributeUses.ts`, `Accounting.claimEntry`'s
  `unlessClaimed`). Such a text is read in the logic of its form's first field, since a path's
  uses are classed by its form's rules alone.
  A form reads each local instance ID through the source it declares. HQ fills a missing ID
  when its factory and its whole-form scanner supply it on the default build and every retained
  language profile. The concrete basic and advanced form builds also supply the session and the
  instances their active case actions generate. The reader checks that each generated
  case or submission expression reads its intended concrete source, including references
  with no authored XPath. Multi-select's added declaration alone is no generated read.
  HQ dispatches each scanner-visible ID before checking existing declarations. A fixed
  preset with a suffix prevents the build even when the form has declared that ID. A grouped path can read these without a scanner match.
  A named results or Search input factory requires the app to name that results source. Report factories
  depend on the source project’s Mobile UCR setting. HQ replaces each report configuration’s UUID in
  every source read, so a slug that needs the original UUID stays unresolved. An implicit places reference
  uses the source project’s effective location fixture. Where the legacy location setting applies,
  the reader checks the source app’s working resource and verifies the source again. An unavailable
  source leaves the path unresolved; explicit declarations retain their stated source. The scanner sees HQ’s rendered XForm: it normalizes itext, rewrites the default
  language and version, and omits comments, excluded translations and Vellum attributes. A suite
  expression gets one HTML-unescape pass for the scanner; Core executes its original XPath. A dotted lookup ID, for
  example, needs an explicit declaration in the XForm. A selected-entities datum, remote
  search and lookup fixture can have identical suffixes and still supply different data.
  Binding, lookup row discovery and source accounting follow those source families.
  Core accepts nested parentheses around an instance’s one literal ID. HQ’s missing-instance scanner needs
  an ordinary spelling elsewhere when that ID has no declaration. Search itemsets, required tests and
  validations in one remote request can supply one another’s instances. Its `itemset.instance_id` is checked
  by HQ’s validator. The scanner reads the request’s actual XPath texts. A different command’s expressions
  cannot establish that a Search field can load its table.
  For a table read only in a calculated choice’s label, code or sort, check the declarations of the
  working suite entries carrying that Search’s prompts. HQ’s suite scanner reads the choice nodeset
  but skips those three projections. The check covers inline and standalone Search and every build profile.
  Search choices can read the worker’s case-sharing groups, restored cases or Search answers.
  Keep the Case List editor’s lookup table identity separate from the four worker paths. Recover a
  missing table only from the named lookup root of the rows path, including paths to wildcard rows
  and columns. Record the repair at `itemset/instance_id` under `list-settings-respelled`. A lookup
  read in a predicate, label, value or sort cannot identify that table. If no source can be recovered
  or a worker path is missing, place the editor refusal at the Search field. The editor requires a
  sort even when Core would keep the restored order. Never supply an arbitrary table or label sort.
  A calculated case column can read a table supplied by another field on the same physical
  Results or Details screen. A generated search-results copy of either screen also participates. For a source that depends on a different screen or another part of the
  command, the reader checks the authenticated working suite and each retained build profile.
  It follows session datums to their named detail and checks the declaration of every entry and
  remote request that reaches that screen. It verifies the working source again before using the
  result. The reading of an emitted form or a different historical source establishes its own scope.
  A secondary instance's source is recorded at its `src`, and its id under
  `xform:model/instance@id` (`provisional.ts::claimDeclarations`). A search row's key is
  recorded at its `property`, and the class its Search field's presence test chooses it in at
  its value (`search/rows.ts::claimRowUses`); the CSQL a row uses is each text Core's
  `xpathStrings` gives the row (`expressions/csqlRead.ts::sentTexts`), a key in every class those
  texts give it (`accounting.ts::claimEntryClass`). Three Search classes are claimed the same way
  by the assembly, once the expression stage has claimed the key and the settle has chosen each
  field: a choice label that is a translation key, a Name check that lets both quote marks reach
  HQ's quoted Name query, and a heading whose saved key no field, heading or app string words
  (`assemble.ts::claimSearchTranslationLabels`, `claimNameChecksAdmittingBothQuotes`,
  `claimSearchHeadingsWithoutWording`, from the rows `ReadContext` records); a check that calls
  `current()` itself is its own class at the expression stage. A text holding a hashtag, which Core's lexer
  refuses, is used for its hashtags alone (`expressions/surfaceUses.ts::xpathUses`). The slots
  HQ's build reads through `xpath.py::interpolate_xpath` are a menu's and a form's display
  condition, the case list's filter, a detail tab's filter over a case type's children (a tab
  with `has_nodeset`, a `nodeset_case_type` and no `nodeset` of its own, bound to its child row and registered
  for its uses on a refused enclosing span by `caseList/details.ts::registerTabFilter`) and a Search field's required and validation
  conditions; in each, every pattern HQ replaces that the text holds, inside a string too
  (`#session/`, `#user`, `#case`, `#parent`, `#host`, and `$fixture_value` in a form's
  condition where its menu's lookup table selection is active), is a use under its own key,
  found by the text as HQ's replacement finds it (`surfaceUses.ts::shorthandUses`; a `#case` in the
  class of a menu's case named by its slug where the text holds `#case:`), and no other
  slot holds one: the lane reads the same slots (`proof/checks/manifest_usage.py::_interpolated`).
  The text is the one HQ interpolates at the node the claims are recorded at
  (`PendingExpression.slotText`): the whole stored filter where a registration reads the operand
  beside an owner clause or the clause alone, a Search field's whole condition beside a rule read
  apart from Nova's guard; where that whole text holds a hashtag, Core refuses the slot, so its
  uses are its shorthand alone; and an owner clause recorded at the menu's `case_details` makes no
  shorthand use (`expressions/index.ts::registrationUses`).
  A question's data node is recorded under the type CommCare HQ's question reader gives it
  (`xform/hqQuestionType.ts`, a port of `xform.py::VELLUM_TYPE_INDEX`, which compares each field
  exactly), under the entry the reading holds the question by: an image upload is an Image
  whatever its appearance, a Question List a Group where its appearance is `field-list` in
  another letter case, and a typed input whose bind's `type` is spelled other than as that index
  holds it (`int`, `xsd:geopoint`) a Text.
  A language's key a runtime reads as one of its own UI
  strings is that `ui-string:` item, claimed under it at the key (`appShell.ts::uiStringClaim`);
  every other key of a language's strings is data, recorded at `translations`. An expression
  refused under an entry that names the key of a use its text makes and not the slot's own key
  stands under the slot's allowing entry at its key, the refusal beside it at the use's key
  (`expressions/index.ts::allowingEntryBeside`, `ExpressionClaim.refusal`). The lane's parity
  joins the claim log to its own uses at exactly those places.
  A refused thing is refused whole: what belongs to a refused question, choice, repeat, control,
  message or block and stands elsewhere in the source (the itext its references name, its bind's
  type and logic, a refused repeat's wrapper label, the node a refused control names) is claimed
  under that refusal (`xform/refusals.ts`, `xform/itext.ts::settleItext`), and so is an
  expression's read of a text the form refuses because only expressions name it
  (`provisional.ts::applyExpressionClaim`), and so is a form's read of the results of a search
  whose instance name the reading refuses (`search/settings.ts::refusedInstanceNameOf`), the
  own close's block of a form whose case management is refused
  (`caseManagement/saveToCase.ts::settleSaveToCase`), and the list filter's owner clause of a
  refused owner exclusion, which the list compares less that clause
  (`caseList/index.ts::listDifference`), and every key a refused case list column, custom tile
  cell or callout leaves, at the key under the refusal's entry where that entry names it and
  covered by its finding otherwise (`caseList/refusedWhole.ts`); a source refused whole (blank,
  holding no question as HQ counts one, a DOCTYPE, a data root named other than `data`) refuses its form whole, so nothing
  of the form is read.
- **No content in a finding or a log line.** A finding names a surface key, and the app's own
  value only in `detail.name`; a defect and its log line name places, codes and shapes, never an
  app's text.

The exact `profile.doc_type: "Profile"` on an earlier Nova export is metadata
of the profile container (`appShell.ts::readProfile`). HQ stores a dictionary.
`util.py::get_settings_values` takes the app type from the app itself.
`views/settings.py::edit_commcare_profile` saves the settings maps and
`Application.create_profile` builds from them. The marker stays with its HQ
target (`targetOverlay.ts::projectProfileForTarget`). Nova gives it no setting
or ownership and never adds it to a new target. The maps are still read key by
key. Any other marker value or unknown root member stops the reading.

Both screens of a menu with no case type use the same detail key rules as a
case menu (`caseList/details.ts::readDetailCustomizations`). HQ's
`models/case_list.py::Detail` no longer declares `custom_variables`, including
the null earlier Nova exports wrote. The migration converted XML to
`custom_variables_dict` when absent. The Case List editor and
`DetailContributor._add_custom_variables` use the dictionary. Nova omits the
old key, `type` and `print_template`. Custom XML, a nonempty dictionary and
any other undeclared detail key still have their own findings.

A Details tab is identified by its least external column key among its members.
Read its offset and title independently. Reordering the fields or renaming the
group in HQ preserves its identity. An explicit collection can name a separate
child case type to include in a Search result. HQ's `get_child_case_types`
reads the stored child type even when `DetailContributor` renders the explicit
collection instead. Conditions use the enclosing selected case for every tab.

## The bar and the canonical rows

Every document Nova's own emitters write reads back to the same document, after the reader's
canonical choices, with no finding and no defect. A read-back that returns a different document
with no finding is a break even where no test names it, and each one gets a test.

Two documents can print one source. Where they do, the reader returns one of them, and the choice
is a row of `assemble.ts::READER_CANONICAL_CHOICES`, `{ id, kind, apply }`: `apply` rewrites the
other member into the one the reader returns and leaves every other document as it was. `kind` is
`one-wire` where both members print the same bytes, `not-carried` where the content is in no
export at all. A print collision inside one expression slot is not a row here but a row of
`expressions/canonical.ts::PRINT_COLLISIONS`, applied through `canonicalExpression`.

In form logic, an unfiltered table lookup and a projection of the first row's
column both print the row position `[1]` and the same column path. The reader
binds that path as a projection (`xpath/formPathBinding.ts::instancePath`).
After `filter-identities` simplifies the lookup's filter, `form-first-row-lookup`
uses that projection for a `match-all` lookup. A filtered lookup still prints
its predicate before `[1]`. A record slot keeps the lookup even without a
filter. The rule leaves existing projections and the rows a count reads intact.

`canon.ts` is the canonical form of a whole document: `CANONICALIZATIONS` wraps each row of
`READER_CANONICAL_CHOICES`, then `expression-print-collisions`, which applies `canonicalExpression`
to every expression slot in its own context (`slotContext` with no Project lookup types, the
slot's print under the identity lookup naming) and drops a case list filter whose canonical tree
is `match-all`; `canonDocument` applies the list until nothing changes, and throws where it never
settles. A read back of a Nova document is compared with `canonDocument` of it, never with the
rows applied once. `__tests__/canon.test.ts` holds one pair per row with every file of both exports
equal, the local archive's included, and names the test of each row that has its own.

When the first matching Results field takes a sort rule, its translated
Sort by name follows the rule. The displayed headers still belong to
their columns. Joining Results and Details can give the rule and the
header different sources. Index each side once and choose the first
unused match in Details order. Carry each translation with its own
source through a change of column identity, including a swap. Both tab
anchors and a row tab's ordering fields follow their Details identities.

A new row:

1. is written by the reader module that makes the choice and registered in the list, after any
   row whose result it reads (`order-rules-on-the-columns-they-land-on` before
   `unsorted-hidden-tile-columns-are-off-the-list`). A row's pair is two documents that print one
   export, not two that read one way: an order rule whose element is positional
   (`_cc_calculated_<n>`) names the column it is on, so the landing row moves only property
   elements;
2. gets its case in `__tests__/assemble.test.ts`, "the reader's canonical choices", or in its
   module's own test, which that case names: both members built from production builders,
   `expandDoc` of each equal byte for byte (for a `not-carried` row, the proof that no export
   carries what it removes), the row a fixed point on its own result, and, where the reader takes
   the pair, a reading of the export that gives the row's member;
3. states in its doc comment its pair, the member the reader returns and why both print one
   source, naming the function that applies it;
4. derives its member from the document's own evidence and confirms it with a bounded number
   of prints of the document, never one a candidate: a row never enumerates orders or subsets
   (`menus/afterSubmit.ts::searchLinkGuardsAreCarriedValues` reads each link's order off one
   print and confirms every form with one more).

A row never parses, and never hides a difference a runtime reads: if the two members'
exports differ, the reader is wrong and the reader module is corrected instead. The contract is held
where the rows are applied: `canon.ts::canonicalSlots` takes each expression rewrite only where the
slot's production print with the rewritten node in place (`expressions/readExpression.ts::printSlotUnder`)
is the print of the slot as given (`expressions/canonical.ts::RewriteGuard`, over `settledBy`), and
tells each rewrite it withholds (`canon.ts::WithheldRewrite`, a row id and a slot kind), which is
Nova's own defect; and a respelling Changes in HQ writes into an app is written only where the app's
export is the same bytes (`lib/deployment/hqChanges/plan.ts::sameExport`).

The yardsticks that hold the bar: `__tests__/targetedReadBack.test.ts` (every targeted and
producer document, compared whole: every place of the document but its expression slots, which
are compared tree by tree, and but what no export carries and the reader is never told),
`expressions/__tests__/expressionReadBack.fuzz.test.ts`,
`caseList/__tests__/order.roundTrip.test.ts`, `__tests__/identityMapParity.test.ts` and
`xform/__tests__/formFixedPoint.fuzz.test.ts`. `caseManagement/__tests__/caseReadBack.test.ts` also
holds each reading to the commit gate under the platform declaration its document holds, since a
canonical row can carry the reading and the canonical document past a rule together: every key a
reader stage reads as a write is refused there where the gate refuses it. Every whole reading the
case management tests make goes through `caseManagement/__tests__/heldReading.ts::readHqApp`, which
holds a reading with no finding to the gate under the declaration it proposes, so a reading the gate
refuses with no finding fails the test that made it. A stage reading
(`caseManagement/__tests__/caseReading.ts::readCases`) stops before any expression is bound, so its
draft is no document the gate can judge; every source it reads is also read whole through
`heldReading.ts` (but a source told lookup tables, which its own test holds under their context). Each compares a reading with the canonical document
(the rows applied in list order) and is never weakened, skipped or special-cased. Beside them,
`__tests__/canonicalRowsKeepExport.test.ts` applies every row of `canon.ts::CANONICALIZATIONS`, in
list order, to every document
`targetedReadBack.test.ts` reads (`__tests__/publishedDocuments.ts`, the documents and the publish's
expansion of each) and holds `expandDoc`'s output byte for byte after every row that changes the
document, since a read-back that compares documents passes a row that moves content to a place
that prints differently.

The proof lane holds the bar where CommCare HQ serves the app. Its proof 6 runs this reader,
bundled from the production code (`proof/reader/`: `laneReading.ts::readForLane`, which calls
`lib/deployment/reading/gather.ts::gatherFromHq` for a first reading and reads a read back with
`matchingResolver`), over HQ's own answers for every corpus document and every app the lane authored
in HQ's own pages (`proof/hq-apps/`), and compares a read back with `canonDocument`: a
canonicalization exists only as a row of `canon.ts::CANONICALIZATIONS`, never in the lane. Its
parity joins the claim log (`accounting.ts::serializeClaimLog`) with the lane's own manifest
classifier at the place each key's value sits, so a claim recorded anywhere else is a difference,
never a match. A record whose key names a key above the value it reads (a language's key under
`schema:Application.translations`, a language read past whole) also carries `at`, the value's own
pointer, which the join does not read and the first-publish judge's inert allowance does
(`proof/checks/parity.py::claim_places`), so an inert key's removal is told apart from a kept one's. The bundle's digest keys every judgment of the corpus, so a change here judges every
corpus document again. `__tests__/bases.retained.test.ts` holds the reading of every retained base
to the lane's `expected.json` in ordinary CI. No production module imports `proof/reader/`.

A reading records each stored value Nova writes back another way on purpose in
`ReadFacts.sameStateRewrites`, under the first-publish register's id it falls under
(`types.ts::SameStateRegister`): `SAME_STATE_REGISTERS` are the ids of a same-state rule a
comparison allows, and `FIRST_PUBLISH_READING_RECORDS` the ids a stage records where no comparison
has a rule (a Save to Case date and time in Nova's earlier spelling, a Register label with no text,
a name map, an app string a worker reads otherwise, a navigation media map, a form text written as
literal outputs, a Hidden Value's unread default, a blank-named Sort by entry, a form's title). Each
id is an entry of `lib/deployment/reading/firstPublishChanges.ts::FIRST_PUBLISH_CHANGES` whose
`applies` reads that record, the two lists together are every such entry, and the lane holds each id
to a retained base whose `expected.json` lists it (`entryCoverage.test.ts`, rule 3).

The app shell reads both menu layout policies. An ordinary module keeps its
individual grid choice even while a global policy is active. Its HQ editor
keeps that choice and can make it effective again. Unsupported layout values
produce a finding with the menu display settings that can recover the read.

## What the reader is told

`ReaderInput` (`types.ts`) is everything a reading takes. Beside the source as HQ serves it and
the aligned menus, it carries what no export holds: the identity resolver (`mintingResolver` for a
first reading; `matchingResolver` with the identities of the document Nova holds for a re-read,
which `identityMapParity.test.ts` holds to `externalIdentityMap`; a reading's own entries key each
calculated sort and conditional column row by the text Nova's print writes for it, as
`externalIdentityMap` does, not by HQ's text, `identityMap.ts::entriesAsPrinted`, so a slot the
first publish respells keeps its UUID through the fixed point's re-read), the source project space's
lookup tables, organization levels and media files, the app strings Nova's build gives a
document (each case list column named by the word the reading found it stored under, which HQ's
build names the column's app strings by, so a translation stored under HQ's id for a column's
header is judged against that id; asked of the reading's document under the declaration it
proposes, `assemble.ts::underProposedDeclaration`, since a document that declares nothing runs on
both platforms and the gate refuses content only one of them runs, a list choosing several cases
or `here()` in a calculated column), the record dialect's judge, whether the project space applies
"save only if changed",
and, for an app Nova already holds, `held` (`held.ts::heldAppOf`, the one way to build it, so a
re-read of a held app is told every part below or none): its case types, the case type each index of a type reaches,
consulted only where the app itself fixes none, and the type the document declares for each
property, which every property the reading holds takes (`catalog.ts::noteProperty`,
`declareToldTypes`) unless a question writing it gives values that type cannot hold, since no print
tells a reading a declared type and a sort's comparator, `datetime-coerce`, `format-date` and a
comparison of dates and times each lower by it (`case-catalog-is-as-read` keeps every declared type
of a property it keeps); its language codes
(`languages.ts::knownLanguageCodesOf`), the language each stored wire code names, read before
`languageIdentityForHqCode` because a stored code is never re-minted while the minter's spelling
for an identity can change; its positioned operations' ids, form-entry choice names, explicit Search
rows, calculated address defaults, parent Search field names and search names; and where the held
document runs, since HQ's Web Apps setting is on for an app on Web Apps alone and for one on both
platforms alike (see "Menus reached through a selected case on Home"). Beside `held`, where Nova's
last publish left HQ's Search indexing key unwritten (`knownUnwrittenSearchIndexing`, from
`searchResultMode.ts::knownUnwrittenSearchIndexingOf` over the baseline's ownership: a fact of the
deployment ledger, not of the held document), the Search result mode the published document holds,
which a source still holding no key reads as. A first reading is told none of them. A test builds the input through
`__tests__/readerInput.ts` and `__tests__/novaExport.ts`, never by hand.

For a form's case query, `expressions/scanReads.ts` discovers the row's case type before declaring
the properties read by its predicates and projection. It uses the XPath binder's
`caseRowIdentities` for equalities across consecutive predicates and conjunctions. Either
operand can be grouped or come first. An explicit type takes priority. For an ID, bind the key
in the form's source context and use the checker’s case type for that value. The case another
menu chose and each new child keep their own identities, even if their type matches the form's.
For an advanced form, resolve a selection by the entry step's UUID. Only the
step that supplies the form's own case can start a read of that case. An
earlier step can choose another case from the same menu.
Already saved queries with an unqualified ID for that step retain their
property bindings. A positional read from the declared list of selected
cases also carries the chosen cases' type. Its list is never a scalar datum.
An allocated ID identifies a query key without asserting that the device already holds a case
with that ID. An unknown key or conflicting types establish no declaration. Nested predicates
read their own rows. Only properties still read by a held expression survive the final pass.
For a query keyed on `index/<name>`, the scanner and checker use `caseIndexTarget`
to follow the named link from the source row. Only one declared destination can
supply the type of the outer row.
For a query-bound repeat, the scan resolves its row ID by repeat UUID. A query
ending in `/@case_id` carries the source case's ID, while one ending in
`/index/<name>` carries the linked case's ID. In both, filters on the query
read the source case. A nested
`/@case_id` projection follows the inner query's guaranteed equalities before any
property in its filters needs a declaration. The scan and full binding each process
enclosing repeats first, one pass per nesting level, then bind the other row sources
and the repeat's calculations and conditions.
Questions can also read a Save to Case create's physical ID path directly, by an absolute or
relative path or from `current()`. Such a read binds to the operation's `form-case-effect`
node with facet `case-id` and keeps its original spelling. The checker types that node as text.

In a saved Save to Case property calculation, a path from `current()` to
a question keeps its origin at the update bind. Answers in the same or
an enclosing repeat still use the default path for that row.

Within a Save to Case bind, an expression can also reach another generated value or
an answer by climbing from the bind's own node. `readExpression.ts::operationPlaceReads`
supplies that node's path. The XPath binder keeps the relative spelling and resolves
each step through the source projection, so a sibling property and a property on
the selected case keep separate identities. A case or link ID taken from inside a
generated case query still runs from that query's candidate row. This also
holds for a link target. A relative answer in a direct numeric calculation
uses the same conversion as the equivalent absolute answer.
For a shared update, the condition group and each property test for an
answer from different bind depths. Compare those tests from the group,
preserving the current selected row and the context inside predicates.
A filter on the current case in `count(self)` runs inline. The checker
and printer both keep the form context for its relative answers.

A root create evaluates its ID expression at the target of its `xforms-ready`
action, in ready order. A later assignment cannot supply it. The
blank-ID check resolves a direct relative answer there, just as it resolves
the dependencies of an earlier calculation. A repeated create uses a live
bind. For a direct answer in an update, recognize the generated presence
check from that property's bind and retain any remaining condition. On a
follow-up, only a change assigned to the basic slot owns the case block
HQ appends. The empty block beside Save to Case contributes no second
location for the authored change.
For a conditional type change the emitter prints its test again at each
guard. Compare both reads from their respective type leaves, keeping
predicate-local paths and any steps out of a repeat distinct. An independent
guard calculation stays a separate expression.

A date sort can supply a missing type only on the record its field reads.
For a worker field, the reader keeps the worker's text comparison and
records the change from `date` to `plain` on first publish. A same-named
menu property keeps its own type. The same rule covers hidden sort fields.

Calculated case columns and device list filters bind HQ's `cond` through the
nested `if` syntax they publish. This gives repeated equality tests against
one subject the same `switch` on the first reading and on the re-read.
Save to Case keeps its own `cond` call.

When several slots address the same list, `expressions/index.ts::sitesOf`
resolves the member positions on its settled collections. A Results
calculation and the ordinary calculation in the same column share that
column position and keep separate paths. Binding replaces expressions
in place and rechecks the identity before writing into the draft.

For a calculated column sorted by distance, HQ supplies the calculated
value to `distance()` whenever it isn't blank. A reachable result that
cannot hold coordinates gets its own order finding at the formula
(`distanceColumnResult`). The same expression can still be a valid
display value. A translated calculation missing its sort variable and
an independent order calculation missing its location field are separate
findings on the sort element (`caseList/order.ts`).

A first reading is told no property's type, so a property no writer types takes the type the
record slots that compare it give (`expressions/comparedTypes.ts`): a comparison with a value of a
known type, through each branch of an `if`, `coalesce`, `switch` or `cond` the property stands in
(`coalesce(seen, now()) > now()` compares `seen` with `now()`), and the known type of a branch
beside it where record branches must agree on one type. A calculated case column can
display alternatives of different types. A property keeps its own type even beside
a numeric fallback when the column displays the choice directly or through
`concat` and `string` (`columnOutputPathIndex`). This applies to both the ordinary
and Search calculations. The tests that choose an alternative and typed operands
still supply their own evidence. A type one comparison gives a property
reaches every node that reads it: `if(c, age, 3) = weight` types `age` by the `3`, then
`weight` by the branch node `age` and `3` then type (`comparedTypes.ts::comparedTypes` scans
again over what it found until it finds nothing new). A property of the case a menu above chose
(`chosen-case-property`) is typed as a property of the row is, and a form's own slot (its display
condition, its case changes) declares it on that case's type, by the datum the form's entry
holds for it (`scanReads.ts::chosenCaseType`), as a value a device works out inside a search's
row declares it by the datums the searched menu's entry holds (`scanReads.ts::searchRowHoleReads`,
which the search stage declares before the rows bind, since `searchRowProperties` and
`searchRowRelations` read only the searched case and the cases related to it). A simple date range Search field over such a
property declares it `date` before any expression binds (`search/dateRangeGuesses.ts`), since its
print is HQ's prompt alone, and a record slot's comparison overrides that guess (an ordering against
a branch node whose values are all literals spelled as one of the two types orders that type).
A property a function's signature fixes the kind of (`format-date`'s and `date-add`'s date, a
number a sum, a product, a negation or a distance reads, `quotient`'s whole numbers, and the value
`datetime-coerce` reads, which tries text before a date and a date and time) takes the first type
that position admits under which every slot reading it binds, passes its checker and prints the
source (`comparedTypes.ts::requiredTypes`, `expressions/index.ts::withRequiredTypes`), every
position that reads the property deciding the order together (`comparedTypes.ts::mergedCandidates`:
the type a list's numeric sort tells first, then each position's own order, of the types every
position admits). A numeric sort on a calculated column can type a bare property.
Where a column selects among alternatives, the comparator applies to the result
and gives no storage type to properties supplied as individual alternatives.
Two untyped properties ordered against each other take one type in the same try, since the checker
admits neither alone, and so do the properties of an ordering whose two sides, a branch node among
them, give only untyped properties (`comparedTypes.ts::orderedProperties`, a date tried before a
number, `seen >= coalesce(seen)` among them), two untyped properties compared, each side itself or
through a value-giving branch, take a date and time first where only the print a device makes of
two moments is the source's (`expressions/index.ts::withComparedTypes`), and where no type holds
while the slots' other
untyped properties stay text (a `date-add` of two of them), the try is made again with each of
those at the first type its own position admits, typing only the property tried.

**A Hidden Value that orders text from root answers against a text literal.** A root calculation
of the form `if(answer < 'text', 'early', 'late')` becomes the same comparison with `number()`
around each operand. Core's ordered comparison and `number()` call the same conversion, and
Preview shares its conversion between both paths. The parsed reader binds the answer to the
same field UUID and keeps the literal and both branches. The answer can appear with other root
Text answers and literal text in a flat concatenation, including a literal prefix. The independent XML comparison
requires the matching root text input and Hidden Value. Empty literals, clock-time and
instant-shaped literals, form conditions, other operand shapes, and record and Search
expressions are outside that form calculation rule.

An address prompt's starting expression enters the same typed slot as a text Search default. Existing saved text and worker-prefix spellings retain their original emission. Grouping, receivers, and the Search workflow are independent settings.

A visible simple text Search prompt has the authenticated worker session
when it computes a starting value. A direct greater-than comparison of the
worker name and a nonblank, untyped text literal keeps its raw comparison
and worker reference. Both native workers apply Core's numeric coercion
before the first manual Search sends the value. The rule belongs to the
prompt default, whose runtime supplies the session.

Search prompt defaults read the device's current restore, including an ordered
case selection followed by a property projection. Text defaults can also use a
count over the restored cases or their projected properties. The same case reads
are available to visible defaults, settings hidden by Web Apps, and excluded
system values. Preview resolves them from the selected worker's case snapshot.
HQ server Search filters keep their own expression profile.

**Where a literal spelled as a date or a date and time is typed.** A typed date or date-and-time
literal prints the text the untyped literal of that text prints, so which one a record slot holds
is decided by the position it stands in, never by the print, one rule for the reader and the
canonical form alike: it is typed by its shape exactly where its position requires that type, and
untyped everywhere else (`expressions/temporalLiterals.ts::typedWhereRequired`, which every bound
record slot passes through, a search's CSQL rows included). A position requires a date or a date
and time where the checker refuses the text there: the date a function's signature takes
(`format-date`'s and `date-add`'s), an operand compared with a value of that type or ordered
against a value of no known type (a `between`'s bounds against its subject, and a literal or a
branch node of literals ordered against another, among them), the whole value of a slot that
expects one (a date Search field's starting value), and each branch of an `if`, `coalesce`,
`switch` or `cond` standing in such a position or beside a branch that gives one. Every other
position takes the text as it is: a part of a `concat`, the value of `date()`, the value of a
`datetime()` that stays one (in a comparison by day), the whole value of a slot that expects no
type (a calculated column), and a branch node in one of those with no branch beside it that gives
a type; there the reading gives the untyped literal and the canonical row
`untyped-value-literal` returns it. `in`'s values and a `switch`'s cases are typed against their
subject by `folds.ts` and the canonical row `literal-type`, and again once the subject is typed
(`typedWhereRequired`), since a subject whose own literals a later pass types is text when the
fold reads the values. A time literal is typed the same way beside a branch that gives a time, or
compared with one. A `datetime-coerce` of a literal printed as a value prints the literal's own
instant text, and is that typed literal wherever a device folds it, `format-date`'s date among
those places (`coerced-instant-literal`). A search's condition prints as CSQL, which keeps a
`date()` or `datetime()` of a literal as written, so there the literal inside one is typed by its
shape (`coerced-literal-type`). Form logic holds no typed literal: the checker refuses one
(`literal-not-spellable`).

**Repeated comparisons in a condition.** A chain of `if` values that compares
the same subject to literals can read as a `switch` only where each test
keeps its meaning. A Text or single-choice answer compared with a number,
or a whole number compared with its canonical text, relies on the conversion
of that individual equality. Keep those comparisons in the original branches,
including inside a lowered moment. A membership already checks each equality.
In either shape, quoted codes that name inline choices keep the choices'
identities, including in the rest of a chain after a numeric comparison.
For a device membership test on an answer, the source of the token matters.
A fixed text value follows the inline option it names. A single-choice
answer stays a reference to its own question even when it has the same
set of options. The device reads each token separately.
For an unwritten property, a device test against a number literal alone
suggests a number. Leave it as Text if another test needs its exact text
and no ordering, writer or other position requires a number.
Keep the links between unwritten properties compared for equality or
returned by branches that need one type until all record slots have
contributed their evidence. Directly displayed alternatives supply no
such link. A list filter can compare `code = 1` and
`code = backup` while a column tests `code = 'waiting'`. Both properties
stay Text. An inferred number must not become a requirement on another
property before the reader has seen the column.
An ordering in the same slot can still use a local numeric hint.
For `code = 1 and code > backup`, that ordering reads both as whole
numbers. The separate tests of `backup` must still agree with that type.
A decimal comparison also accepts a whole number. When an ordering
requires a number and a quoted integer needs a whole number, the
property with both constraints reads as a whole number.
A whole-number position such as an operand of `quotient` can also narrow
a decimal suggested by a comparison with another property. The reader
checks the whole-number spelling against the source before keeping it.
The same distinction applies when comparing the accepted document with its
export. Search still refuses conversions that only a device can perform.

**What a lowered comparison reads back as.** A comparison a device lowers to microseconds prints
each leaf of each side, through any nesting of `if`, `coalesce`, `switch` and `datetime-coerce`, by
one function, `lib/domain/expression/instantOperand.ts::instantLeafSpelling`: the emitter prints the
spelling (`xpath/wire/instant.ts::instantOperandWire`), the checker refuses a comparison with a
leaf spelled `refused` (`unlowerableLeaves`), and the reading of each spelling and the canonical
form both take the member `instantSpellingMember` gives it (`folds.ts::instantOperandProposal`,
the canonical row `instant-operand` over `instantOperandMember` and `loweredComparisonMembers`): a
folded literal the canonical text of its moment, a literal branch its own text, a typed date and
time or text the value with no coercion, a midnight or a text that may be a date the value's
`datetime-coerce`, and two sides neither of which is parsed (two folded literals, a day number) the
numbers they print. The row holds for every container whose tests a device lowers: a comparison,
each bound of a range (a range one bound of which prints two numbers and the other a parse reads
as the range of the members of a parsed side, `folds.ts::momentPair`), each equality of a
membership and each case test of a switch. The coercion of a value as a value is refused by the
emitter and the checker alike through `coercedValueRefusal` (a literal that names no moment, a
blank or a yes or no, a branch node coerced to a day in some branches and a moment in others), and
a value-giving node whose branches give a day beside a moment through `branchesMixCoercedDays`. A
coercion an enclosing `datetime-coerce` reads through value branches is printed by that one, leaf
by leaf, and never as a value of its own, so the rows that read a coercion as a value
(`coerced-day`, `moment-text-coercion`) leave it to the enclosing one (`readByEnclosingCoercion`);
`coerced-day` reads a coercion as `date()` exactly where `coercesToDay`, the emitter's own test,
does.

When the source instead holds a bare comparison of dates and times, the
plain binder and the typed-literal folds keep the source operator on the
comparison (`heldCoreComparison`). A range, membership or switch fold would
discard the individual test, so the reader and canonical form keep those
clauses or nested conditions. The `instant-comparison` fold recognizes the
existing microsecond calculation that Nova emits for a comparison of
moments. That comparison continues to use the instant calculation.

**A `name` step in a searching menu's list filter.** HQ's build writes the Case List filter into
the device's detail alone, where Core answers a case row's `name` step with the saved `name` leaf
(`CaseChildElement.buildAndCacheInternalTree`), while CommCare HQ's search reads a query's `name`
as the case's name (`case_search/const.py::INDEXED_METADATA_BY_KEY`; `csqlRead.ts` reads it as
`case_name` under `searchNameAlias`, which prints `name` back). The expression stage checks a
searching menu's list filter as the search's condition too before the search stage settles it,
so it leaves a `saved-name-in-search` refusal of that slot to the search stage
(`expressions/index.ts::refusals`). That stage shares the list's own filter with the search only
where it type-checks as the search's (`search/rows.ts::typesAsListFilter`), and the search's
reading only where it prints the list's text, which the case's name never does for a `name` step
(it prints `case_name` on the device), so the list's read of the leaf stays apart from the
search's own condition. The same holds for any searching menu's list filter the device's own
reading holds whole, such as `random() > 0.5`, a call HQ's search registers no function for:
`refusals` leaves the search's refusals of it to that stage, which keeps the search's condition
apart, and the commit gate checks the result. A project search's menu is not left to it, since a
project search's condition is not settled there, and the gate gives that menu's list filter to
HQ's search (`context.ts`), so a call HQ's search does not read stays refused there. A column's and a sort's `name` are HQ's word for `case_name`
(`HQ_COLUMN_PROPERTY_WORDS`), and a form's `name` update or preload is the case's name
(`xform.py::add_case_updates`, `add_case_preloads`).

**A range in a list filter its search restates.** A device prints a range and the `and` of its two
comparisons alike, and so does a search's CSQL inside a parenthesized join; but each top-level
conjunct of the filter is a row of the search of its own, so there the range prints one row,
parenthesized, and the two comparisons two. The reading of the list's own filter keeps two
top-level comparisons apart in such a slot whatever they read (`folds.ts::conjunctsPrintAsRows`;
a value a device works out inside a row is no slot's whole source, `ExpressionReadEnv.rowValues`,
so a range there is read as one); a row reads a parenthesized lower and upper bound's comparisons
of one operand as the range (`csqlRead.ts::CsqlBinder.rangeJoin`, after a date and time's
equality, which prints as the range from its value to itself), and `search/rows.ts` takes the run
of the list's clauses one row restates, in the row's spelling or as the range the run's own two
comparisons make (the range from a value to itself, which the row reads as the equality), before
one clause in another spelling. The canonical row `range` folds the two comparisons only where the
join prints as the range (`joinPrintsAsRange`).
In the same slot the canonical row `csql-anchor-left` touches only a comparison inside a Search
field's presence test, the one part of the filter a device leaves out
(`walk.ts::substituteUnansweredSearchInputs`), which the reader reads from the search's row.
The reader and canonicalizer turn a guarded condition into a simple Search
field only if its property fits `authoredCasePropertyNameSchema`. Other
readable names stay in the field's advanced condition.
A clause that reads Search fields stands in the list filter or in an advanced field's condition by
one test, `search/rows.ts::waitsForFields`, whether a device prints nothing for it in the list's
own filter, whether a presence test or the device covers each read (a hidden field's read the
device works out among them): the reader places a row on the list filter as such a clause only
where it holds, and offers no field that holds no condition (a simple or a hidden one), and the
canonical rows `search-filter-conditions-of-a-field-are-its-own` and
`search-field-conditions-over-other-fields-are-the-filter-s` move only a clause it holds for, each
where the search's rows come out the same.
A clause a device prints (a presence test under a negation, which a device reads as never there)
is a clause of the list the case list stage reads, which a row restates. A field's conjunct whose
first field read, in the fields' order, is another advanced field is that field's
(`search-field-conditions-of-another-field-are-its-own`), where the search's rows come out the
same, as the reader's kind D tries that field's condition first.
A conjunct that reads no Search field (`searchConditions.ts::readsSearchField`) is a condition on
the whole search, never on a field it does not read: the reader places such a row as the search's
own filter (kind F), joined to the list filter on a menu whose forms read the search where the
device reads it as HQ's search does (`joinReadsAlike`), and else as the search condition alone,
the list a device runs keeping its own condition. Nova writes every field's conjunct that reads no
field with the search condition's rows, ahead of every field's
(`suite/case-search/xpathQuery.ts::composeXPathQueryClauses`), so the canonical row
`search-field-conditions-reading-no-field-are-the-search-s` moves such a conjunct of a field's
condition to the search condition where the rows come out the same, and a source that holds such
a row after a field's row is written in Nova's order (`search-filter-rows-recut`), which HQ's
search runs as the same filters (`case_search/utils.py::_apply_filter` applies each row as its own
filter). A row the search condition's slot does not admit but an excluded field's does is still
that field's.

A direct Android survey without any producer for a lookup count can keep a root Hidden Value’s guarded literal fallback. The guard must test for zero count and read the first value only in its nonempty branch. With the exact absent source established, the next publish writes the fallback by itself.

A literal Search order keeps each property, comparison and direction in request order.
HQ strips all leading signs from a term and takes direction from the first sign.
Nova publishes only that first sign and records the exact source value under
`search-order-direction-signs-respelled`. The proof judge only allows a change
that leaves the rest of the order intact. The receiver also ignores a suffix
after an explicit comparison. A literal with a single nonempty suffix on a
supported term is written without that suffix and records
`search-order-unused-suffix-removed` at its saved value. A blank comparison
resets the preceding sort. One ascending index fallback on a custom property
is supported in a basic built-in Search that opens on results for one record
type without prompts, related records or a dedicated order. The reader keeps
the measured `+property::ignored` spelling. A preceding literal order with an
unmapped comparison keeps its spelling as a discarded order. The reset must
stay later in the same Search while the discarded order is present. A single literal default order
over a custom property with no competing order or request control on the
built-in Search path gets an exact refusal for an unmapped comparison
(`case_search/models.py::_parse_commcare_sort_properties`,
`es/mappings/case_search_mapping.py::CASE_SEARCH_MAPPING`). Core appends an
answered `commcare_sort` prompt after the default. Prompts under
`x_commcare_endpoint_id` or `x_commcare_data_registry` can change the receiving
endpoint or index. These sources keep the existing unsupported-order finding.

A literal `x_commcare_custom_related_case_property` default filter is the typed
related record row when Nova's catalog can hold the name. Any other literal (a
record attribute such as `name`, a spelling such as `date-opened`, a blank, a
number) stays the filter's value, as a calculated one does, under the
literal-value entry: HQ follows only an ID a match saved under exactly that
name (`utils.py::get_expanded_case_results`, `dynamic_only=True`). A literal
`commcare_sort` the order rows do not spell is that entry's too. Two default
filters under the related key are refused whatever their values: Core sends
every value, a blank one included (`ValueQueryData.getValues`), and HQ refuses
the key sent twice.

A Search field's name is its request key. A bare name outside Nova's catalog is
a literal key (`_x`, `date-opened`), and so is a bare `@case_id`, `@case_type`,
`@owner_id` or `@status`, which HQ's index keeps beside the properties
(`case_search/const.py::INDEXED_METADATA_BY_KEY`;
`nativeFilters.ts::isNativeLiteralSearchProperty`). A name outside
`SEARCH_INPUT_NAME_PATTERN` is refused on any field: HQ's build writes the label
under a key Core's locale reader cannot find, or stops. An active name holding
`/` that HQ's search reads as no related property is refused
(`related-prompt-key-hq-s-search-cannot-read`): HQ compiles `<key> = "<answer>"`
and raises for any answer. One that joins conditions with `and` or `or`
(`nativeFilters.ts::searchKeyJoinsConditions`), or is one `subcase-count` call
(`nativeFilters.ts::searchKeyCountsRelatedRecords`, the answer the count it
compares with), is held-new: HQ compiles it as a query of its own.

`matchingResolver` answers a key the map holds with its UUID and gives any other key a UUID the
map holds under no key (`identity.ts::freeEntityUuid`): a map holds a renamed entity's UUID, minted
from its old key, under its new one, so an entity CommCare HQ later adds under the old key must not
take it. A canonical row that gives an entity the UUID a re-read gives it asks
`identityMap.ts::reReadUuidOf` (the same rule over the document's own map, `identity.ts::matchingUuidOf`)
or claims through a matching resolver over the document's entities of that kind
(`worldEntities.ts::heldResolver`), and never calls `mintEntityUuid` itself.

A raw choice column and the localized label column over the same property have distinct identities.
A label projection supplies the property's catalog wording and choice order. When only raw columns
use the property, its select writers still supply the choices in the catalog. The raw column
continues to show the saved value after a label edit, an HQ column reorder or a reread.
Where an entire stored XPath resolves to a native column (choice labels, an interval,
a link or an attribute), each screen registers the syntax of its own field for accounting
before the columns join. An ordinary property name contributes no XPath uses.

A document holds a case list column's property and not the word its `field` stores it under,
where CommCare HQ names the property by two (`name` or `case_name`, `date-opened` or
`date_opened`, `external-id` or `external_id`): both read as one property, and the reading carries
the word each column stores on each screen beside the document (`ReadDraft.identities.columnFieldWords`,
`caseList/fieldWords.ts::columnFieldWordsRead`), as it carries a form's id and a keyed create's
prefix, which the deployment's target-identity record holds (`lib/deployment/CLAUDE.md`,
"Identities") and every export to that project space prints the column under.

A document holds a media slot's asset and no path, so a projection prints each asset at one path,
the first in code-unit order of those the source spells for it (`projectionInputs.ts`). Where
CommCare HQ holds one file under several paths, every comparison of a stored media path reads it
through `projectionInputs.ts::keptMediaPaths`, so no comparison depends on which path is kept: the
first publish keeps one by its own rule (`assignMediaPaths`, which first drops a path it cannot
hold, and declares each move), not necessarily this one. The media reader
holds several paths the index resolves to one asset as that one file (`xform/media.ts`).
Each hint, validation message, group label or repeat label that references an itext file is
recorded in `unheldMedia` when its path resolves, with its question, role, language, kind and
path. Project data checks whether HQ serves the file. If a question’s label also uses it, the
draft keeps the asset on that label and the first publish discloses its removal from the other slot.

A menu, form, case list item or Register button keeps the image and spoken label shown in each app language. A generated navigation icon or spoken label can select an ordinary file carried in another language. The reader checks the full build at the exact source path before adopting the file. A named installation that excludes its carrier keeps the translated address and shows the native fallback. A generated local address with no file in the full build stays saved as an address, so publishing preserves the unavailable result. So does any other path no ordinary carrier or logo requests, mapped or not: HQ's build prunes such a `multimedia_map` key before its media suite reads it (`ApplicationMediaMixin.remove_unused_mappings`), so a worker meets the value as an address (`navMedia.ts::readOverrides`, `proof/hq/test_generated_navigation_media.py`). An icon value whose first line holds nothing before a carriage return defines no string in that language, spaces or none, and is kept as that address. HQ's default table merge reads lines split on line feeds alone, so it keeps such a value whole from the first build language that holds a value Python does not read as blank, and Core then reads no icon from the default table either (`navigationMediaLocale.ts`, `proof/hq/test_generated_navigation_media.py`). A generated navigation value the reading neither packages nor keeps as an address stays under `translations-generated-navigation-file-not-packaged` (`accountNavigationMediaOverride`): one holding a NUL, which Postgres text holds none of; an override on an item whose ordinary map went to the media plan (`readMap`, `ordinaryLeftOut`), since without that ordinary file no language reads the key after a publish; a value that starts `http://` or `https://` but does not parse; an asset no installation carrier Nova models packages; and an address its adopted carrier does not read back. A file key both readings leave, an image map override holding a NUL among them, stays under `translations-generated-key-anything-else`. A missing menu file uses the installed default strings table. The full app and named installations can choose different fallbacks: preserve strict missing and empty entries and any former language whose file changes the complete app. `use_default_*_for_all` always reads the app's first language. The ordinary carrier can also be an itext image, audio or video on a hint, validation message, group or repeat caption. When a generated locale names that exact address, the reader retains the form attachment with its source language placements. The same site feeds HQ's package and Nova's signed Preview. An unshown attachment with no such dependency keeps its first-publish disclosure. A question, help or choice uses its form's default locale. A target language with no media entry inherits. A key present only outside the default raises Core's `NoLocalizedTextException` and needs repair in HQ.

A hidden Register action can still supply an ordinary file to another locale.
`registration.ts` retains that package dependency with the form identity and
`navMedia.ts` accounts for the exact installed language and path. Preview
keeps the action hidden, and the gate still checks the HQ case rules before
a Case Management edit can invalidate its file carrier.

App string text follows `hqText.ts::shownText`. A search title follows `search/settings.ts::shownTitles`. A form's itext follows `ItextReading.defaultLanguage`, the first app language where present, otherwise the first translation in the form. A source label without a plain value or a missing default text can also prevent HQ from building the form (`ItextReading.buildRefusesLabel`). A protected validation message's `__nova_` forms
are read the same way, form by form, as Core merges the default locale's keys under each
language's (`xform/afterBinding.ts::shownForms`), and its `jr:constraintMsg` is rebuilt over the
branches the source holds, in the order it tests them, each the message of the language whose
forms name it (`messageBranches`), never over the document's languages: CommCare HQ rewrites
neither when it adds, renames, reorders or removes a language. So a language HQ added after the
publish, one that lacks the forms and one holding the default's copy a save in HQ's form builder
writes show the default's message through the default's branch, and the branch of a language HQ
removed, which no language's forms name, is rebuilt from the stored expression alone
(`rebuiltMessage`), whether the source keeps that language's translation or a save in HQ's form
builder dropped it, since no language a device shows reads it. A text's `markdown` copy is read the
same way (`prose.ts::claimMarkdown`): a language whose text lacks it shows the default's copy where
a runtime asks for it and its own value elsewhere, and one whose text holds it beside no value shows
its copy and the default's value, so the copy is held where each language shows one text (the
default's copy, or a blank, as the value; the default's value as the copy) and refused where the
two differ. Nova then prints every language's text or path in full, so a
first publish fills the languages a stored map or translation left out: a media map's under
`media-maps-respelled`, which `navMedia.ts::recordRespelling` records with each stored map Nova
writes again, and a form's under `forms-and-settings-rewritten`.

Every app string a reading holds (the app's, a menu's and a form's name, a case list menu item's
and a Register button's label, a column's header, a mapping's label, an interval's text, a Search
field's texts, the search screen's title and subtitle, and a generated output's own wording) is
held through one function, `heldText.ts::heldText`, by its translation unit's role: what a device
shows is the bar (`hqDeviceText`: HQ's build writes a blank text as a non-breaking space, a line
break as `\n` and a `#` no backslash precedes as `\#`, and Core's locale reader ends a line at a
carriage return and trims its end before it reads `\#` as `#` and `\n` back, so a line break at a
text's end is shown and its spaces are not, the two characters `\n` show as a line break, a
backslash before `#` does not show, and nothing after a carriage return shows), each text is held
as a device shows it (the text before a carriage return, each `\#` a `#`, each `\n` a line break,
`holdText`) less the characters
up to U+0020 at both ends unless it is only spaces, and for a role whose translation is never blank
(`translationRoleRequiresNonblank`) a blank-looking language beside a source that holds text takes
the source's text.

Search requirements and checks run in Core's query context. Bind the current
answers and their legacy alias there. A named earlier Search must have run
on every route to this menu. An earlier answer needed by a request or
when the screen opens limits the app to Web Apps. Android drops the
answers as it keeps the results, and ignores a check on a field that
always starts blank. An unavailable answer source can be retained
only behind a guard Core can never take. The same availability check applies
to a device decision that selects the filter sent to HQ. Keep a raw string
inside an assertion intact when HQ's scanner finds an instance after one
HTML decode. The writer cuts the ampersands to prevent a false discovery.
The assertion alone compares those exact cuts as one literal. Each real
table read must still have its source in the same request.

When Search contains a date calculation on a lookup, reviewing its prompt
checks can precede loading the table definitions. `inspectXPathQueryChecks`
can supply those checks only if both date interpretations give the same
guards and use the same related cases. Publishing the query still needs
the actual types. A Search field's validation message is held apart from the runtime guard's text
joined after it (`search/prompts.ts::readValidation`, `search/guardSplit.ts::sharedGuardText`); where
no language's message tells whether the guard is joined, the whole test is the rule, its refusal
waits for the search settle (`PendingExpression.deferRefusal`), and a test ending with the guard the
projection joins to the field (`search/settings.ts::runtimeGuardEndings`) is `unrecognized` at its
message, which keeps it out, rather than refused for the guard's reads, and the rule before the
guard is read on its own, its refusal standing beside the message's where Nova cannot hold it
either. `search/index.ts::readChecks` binds independent checks together. A
failed prefix gets a separate pass over just the full checks that need it.
A rejected message gets a diagnostic reading that commits no declarations.
Neither pass reopens a removed validation permanently unless its rule binds.
Claims, levels and rewrites follow each registration back to its own source.
Where a message does name a guard's sentence, alone
or after the field's own, the split holds only where it is the guard Nova's publish joins to that
field (`search/settings.ts::projectedRuntimeGuards`): the stored test ends with that guard's
clauses and the sentence is that guard's, or the guard read alone holds part of its clauses, which
the first publish completes (`search/settings.ts::partOfGuard`). The rule's claims, and the record of the message's text,
wait for the settle (`PendingExpression.deferClaims`, `PromptReading.toldGuard.recordText`).
Elsewhere the check is the field's own, as the same check with a message of its own reads
(`search/index.ts::settleToldChecks`): on a field Nova guards nowhere (every field of a project
search, a field whose answer its menu's query never quotes) the whole stored test is the rule and
the whole stored text its message; on a guarded field whose test holds none of the guard's clauses
in place, the whole test is the rule, the message told apart where the sentence is that guard's
(the publish joins sentence and guard as stored) and otherwise the whole text kept
(`keepMessage`), the guard joined at the first publish; on a guarded field whose test holds the
guard's clauses under another sentence or in another place, the clauses around them are the rule,
placed as stored, with the whole text kept. Each is held where Nova types it and refused for its own
reason where not. A
respelling no worker meets is recorded under the surface's own id (`names-respelled`,
`list-settings-respelled`), and one a worker meets under `text-spaces-dropped`
(`heldText.ts::recordTextRewrite`); a question's or group's appearance whose display settings Nova
writes in another spelling, or drops where no runtime reads it on that control, is listed per form
(`ReadFormFacts.respelledAppearances`, `inertAppearances`) and stands under
`question-display-respelled` at each control's node. A text whose rest after a carriage return is a line that
defines an app string (`keyDefinedAfterLineEnd`) is refused under
`app-text-holding-a-carriage-return-whose-rest-defines-an-app-string`: a held text where its
rewrite is recorded (`heldText.ts::recordTextRewrite`, which every held text with a carriage return
reaches, or `refuseLineEndKey` where another register records the rewrite, a Register label's
`registration-label-fixed`), at the app, menu, form, case list or search the pointer names; and at
its own key every value of an app language's `translations`, whatever the key names, since HQ's
build writes each non-empty one into the language's file (`appShell.ts::readTranslations`), the
search screen's title, and each text compared with HQ's default (a detail's empty-list and continue
texts, the Search button's label, an image map's alt text). A text the gate admits no spelling of
(`heldText.ts::unheldText`) is one finding at the text's place, refused at its key where the key
is still unclaimed (`unheldRefusal`) and beside its claim otherwise (`refuseUnheldText`), and what
holds it is still read (a Search field keeps its place in the reading over the texts HQ's build
shows, `search/prompts.ts::promptText`), so one text is one finding: a text a device shows none of
(nothing after the line's key before a carriage return) under the line-end entry where its rest
defines another app string and under
`application-and-settings/app-text-holding-a-carriage-return-before-which-a-device-shows-nothing`
otherwise; one a device shows with a backslash before `#` (two backslashes then `#` stored) under
`application-and-settings/app-text-a-device-shows-with-a-backslash-before-hash`; a text of a role
some screen reads through Core's argument filler (a menu's or form's name, a case list menu item's
or Register button's label, a Search field's label) holding a `${` that screen shows otherwise
(`localeFile.ts::argumentScreenIssue`, applied by `heldText` per role) under
`application-and-settings/name-or-label-holding-a-placeholder-a-screen-fills`; and one holding a
character XML 1.0 cannot carry, which the gate admits in no app text (`APP_TEXT_UNREPRESENTABLE`),
under `application-and-settings/app-text-holding-a-character-xml-cannot-carry`.
For a choice label, ID mapping label, interval message or calculation text the reader matches
the exact field spelling and position stored on that screen, including positions taken by
unused filter columns (`caseList/fieldWords.ts::sourceChoiceWordings`). HQ removes `#` and
`=` from a locale key but preserves surrounding spaces. For each mapping or calculation text,
the reader pairs its saved MappingItem key with the text's identity separately on each screen.
When a publish changes the field spelling, column position or variable name, the active wording
moves under `column-choice-wording-rekeyed`. A key read only after that move cannot displace
the saved wording or supply a missing one.

No generated key folds into the text its output is based on: a fold would change every other
place that text feeds. A key one of the document's generated wording units writes
(`table.wordingUnits`) is always that unit's own wording, whatever its value, even one equal to
the text its base gives (`generatedTranslationKeys.ts`, marked `own` in the sink,
`translations.ts::ownWordingEntryFor`), and the emitter writes it back the same, so it
round-trips; it is held as a device shows it (`assemble.ts::decideGeneratedKeys`), and one a
device shows as blank for an output whose text must show (a name, a label) is held as none,
recorded under `text-spaces-dropped`. A language whose own text CommCare HQ holds blank takes the
text HQ's build shows there, the first build language's, wording included, as that language's
wording (`assemble.ts::fillShownWordings`). The app name's two strings, `app.display.name` and
`homescreen.title`, are each a wording unit's too; alike and other than `name` in a language other
than the source, they are the app name's translation there (`appShell.ts::readTranslations`, and
the canonical row `app-name-strings-as-read`). Every generated pattern of HQ's has a row in
`lib/commcare/generatedStringProducers.ts` naming its producer in `app_strings.py` and where Nova
holds an override of it: a wording role, a file a media map or an image map writes, a string no
suite names and no runtime spells (`unread`), a feature the manifest refuses, or the project
space's own. A key no unit writes is inert where it is blank, only an `unread` or `feature`
producer spells it, it names no string of the app, or it equals the table's string. A file key
the navigation and case image readings leave is
not yet held (`translations-generated-key-anything-else`). Nova's build writes no other generated
string without its wording (`lib/commcare/__tests__/generatedStringOwners.test.ts` holds it over
the corpus and the generators), so any other key is the reader's defect
`generated-string-unworded`, as is a key naming a menu or form that did not read whole with no
finding there.
The generated-key reader takes its exact control identity and output role from the string registry.
Each case and search column registers its own positions while producing its short and long detail.
A menu or form text badge keeps the editor’s ordinary text in `custom_icons` and registers its own generated badge wording. Commands in menus that list another menu’s forms reference the source form’s `forms.m#f#.badge` locale. Independently stored shared form entries have their own form badge wording. Synthetic empty-Search registration commands cannot carry badges.
A shared owner exclusion can choose its IDs with a numeric comparison of
the worker’s username against a text literal. The reader requires the
same rule in the short list and Search. Web Apps, Android and Preview
coerce the operands before selecting the branch. A nonnumeric operand
makes greater-than false.

An Android lookup results heading registers one module-owned `case_lists.m#.callout.header` for the case and standalone Search short details. The typed `lookup_field_header` keeps the ordinary Case List editor label. A present whitespace value gives Android a visibly blank heading. A zero-length locale value lets the runtime use its default locale. The reader retains saved empty values and omissions so that each installation can compute that default from the languages it includes. Named locale files still use the full app’s language order. The local archive and Android Preview apply both parts of that lookup. An absent or empty map produces a header with no text element, which Android cannot install. A companion argument list owns the ordered protocol. Each evaluated argument attributes its XPath uses to that argument’s own saved value, including when several arguments use the same operator.

A lookup argument can be a saved sum of two fixed whole numbers. Pinned Android normally evaluates it and sends a string, but its legacy reporting-domain mode sends the saved value verbatim unless `force_xpath_parsing` is `yes`. The reader preserves a canonical addition of two nonnegative whole numbers up to the signed 32-bit sum limit, with or without spaces around the plus sign. Both publishers send the original two-operand spelling. Other calculation and configuration shapes follow their existing gates.

A lookup that reads a worker detail can be the only use of the session on
its list. `caseList/details.ts::lookupSessionStatus` checks the HQ routes.
The reader keeps the typed arguments and checks which plain lists the
publisher will give a hidden column. `lookup-session-column-added` names the
arguments and the new column, binds the recipient and automatic launch to
the review, and applies again if HQ removes the column. A custom tile that
needs this column limits the app to Web Apps, where the lookup is ignored.

A plain Results-only column can read an offered text prompt from Search in
Web Apps. The menu opens Search first and has no local list entry. The column
keeps the prompt identifier and emits the exact result-input path for the
Search list. A skipped prompt contributes empty text.

When a menu lists another menu's forms, its own Search matches the
source menu's case type. After draft assembly, derive that type with
`menuWithInheritedCaseSettings` for field paths, date inference, clause
placement, generated checks and the comparison with emitted rows.
The declared type stays on the source and the Search stays on the listing.

A Search check that counts answers binds the named field's UUID, including
in a test for both kinds of quotation marks. Even a fully typed check can
include a generated guard. The reader settles its claims after comparing
the saved clauses with the guard the field's request actually generates.
On an unguarded field the full test and all its wording belong to that field.
A refusal of a provisional prefix waits too. A numeric count at the start of
an `and` group can pass in the complete check even when it fails alone.

A Search prompt can count every case in the worker’s restore, restrict the
count to a type, or filter by properties before counting. These checks use
normal case queries and the typed expression tree. Web Apps evaluates the
requirement before it sends a Search. Android leaves required marks off the
screen. Preview loads the authorized worker restore at Search entry and
verifies the scope server-side before using its response. A positional Search
value uses the restore’s row order after the expression’s filters. A scalar
Boolean cast of a bare case container reads its empty value. Applying the cast
to several case nodes raises the worker’s scalar cardinality error.



A root Advanced menu whose two manual loads agree on the same stored child
link keeps that link even when another case writer uses a different name
between the same types. The stored name is tied to the parent menu that
supplies the first choice. Preview and suite emission use that same link.

A Search group heading uses the route’s group UUID and the exact `search_property.m#.group_header_#` emitted for its current row. Its ordinary label stays in the Case List editor. Web Apps draws the heading; Android draws the ordered fields. A unique legacy heading with complete, stable ordinary labels may move its exact wording to the canonical key of the same group. The first-publish notice records both source paths. In a single-language app, the same nonblank wording saved at both keys may also be combined when both belong to the same group. For an English and Spanish app whose ordinary build includes both languages, a live English heading can replace dormant canonical English and Spanish values when the ordinary Spanish label is absent. The first publish lists the removed Spanish value at its original path. A different build or a key with another possible role stays held. A key absent from the saved group rows never acquires wording ownership through respelling. A displayed heading that shares its locale with an ordinary field is refused before either role can supply wording for the other.
A source or target override is held as the word the device reads for that language, including
escaped line breaks and number signs. The app's `name` is also the profile's `name`, which Android's list of the apps on a
phone shows (a carriage return or a line break there as a space), and the name Web Apps' list of
apps shows as stored, so one holding `\n`, `\#` or a carriage return, which the app's own screens
show otherwise, is refused at the app under
`application-and-settings/app-name-holding-backslash-n-a-backslash-before-hash-or-a-carriage-return`
(`appShell.ts::holdAppName`);
a form's name read with a line break is written into its `<h:title>` and data node. A form whose
`<h:title>` Core reads as other text than that name (HQ's new form holds it blank) is recorded under
`form-titles-written` (`assemble.ts::recordTitleRewrites`): CommCare Android shows the title at the
top of a saved form a worker opens again. A comparison of a stored text with Nova's print
compares both as held, and a text compared with HQ's default (a detail's empty-list and continue
texts, the Search button's label) is the default where a device shows the default in every
language, its map respelled by the first publish under `list-settings-respelled` where Nova writes
it another way. Blank is what a device shows (`hqDeviceText`), never JavaScript's `trim`: an image
map's alt text and the search screen's title read U+001F as blank and U+FEFF as text. A form's
itext is no app string: Core trims a value at both ends as it parses the form, so it is read as stored.

What the project space holds rather than the app (levels, worker and location properties) is read
from what the reading is told and what the logic reads, so its canonical rows run the reading's
own functions (`worldEntities.ts::levelsFromHq`, `worldEntitiesFromReads`) over what a document's
publish gives them (`levelsAsPublished`). Of worker names that differ only in capitalization, which
CommCare keeps apart and HQ's user-data schema and the gate hold as one, a reading declares one
profile property for a session read or a declaration known on re-read.
A form can read and write exact worker case keys in both capitalizations independently of
profile data. A case read with no matching profile declaration stays name-backed. An entity a reading mints that the document did not hold
(a worker property for a field read by name) takes the UUID a re-read of the app mints under the
app's own id, so a test that reads Nova's export whole passes `matchingResolver(doc.appId, …)`.

## The source language

The first language opens by default. A first reading chooses the first
language that agrees with the app name and generated system sentences, or
the first language when there is no evidence. On a later read the known
source keeps its place when it still satisfies that evidence. If HQ's edits
select a different source, the same conversion used by document replay
assigns the effective texts to the new source and its overlays. Each
retained language keeps a value held only in the previous source.

The reader reserves all known wire-code bindings before identifying new
codes. Among codes naming the same registered language, its preferred wire
spelling wins, then the lexically first spelling. A remaining code, and a
code with no registered match, becomes a distinct project language. Its
selector wording from HQ stays in the deployment overlay.

The places that tell, each held by a pair in `__tests__/readingSource.test.ts`:

- **The app's name.** HQ JSON's `name` is the source language's name, and a language's
  `translations[<code>]["app.display.name"]` and `homescreen.title` are written only where its
  name differs (`expander.ts::appLevelValues`). A language holding a non-empty
  `app.display.name` other than `name` is not the source, unless its rest after a carriage
  return defines an app string: no export holds that, and the reading refuses it at its key
  whatever the source (`appShell.ts::readTranslations`), so it tells nothing.
- **Nova's own sentences.** A system unit's source is Nova's sentence (`lib/domain/translationUnits.ts`:
  each Search runtime guard's message, the required message of a Search field with none of its
  own), so the source language's text for each one the app's searches print is the sentence
  (`search/systemSentences.ts::systemSentenceHolders`).

The places that look as if they could and do not:

- every other language map of HQ JSON (a menu's, form's, column's or Search field's texts) and
  every itext text is one projection of each language's text (`localization.ts`), the same bytes
  whichever language holds it as the source; a missing or stale translation prints the source's
  text, which a reading reads as no translation whatever its source;
- itext's `default` attribute, a form's `<h:title>` and its data node's `name`, and the form
  builder's fill (`lib/domain/translationFill.ts`) mark the default language, `langs[0]`, never
  the source;
- media is one per slot for every language (`media-is-shared-across-locales`);
- an intentional change of references in translated form text survives read-back. A missing or stale translation prints its source;
- the local `.ccz` writes each language's own name under `app.display.name`, but the reader reads
  HQ JSON.

## Known conservative refusals

In a Save to Case update or close, a required direct comparison of `*` on
a case in the target selector cannot yield a usable ID. Core unpacks a
scalar for the comparison and every case has several children. An empty
selection leaves the required ID blank. `unusableCaseSelector` distinguishes
that device refusal from a named child comparison and a collection count.

Shapes CommCare HQ can give that the reader refuses rather than holds, each with a true finding.
A change that holds one removes its line.

- **A case name read from every row of a repeat** has no stable single
  source. Core's `XPathLazyNodeset.unpack` tries direct resolution first.
  `DataInstance.resolveReference` can reuse the answer it saw when just one
  row existed. Without that cache a multi-row expansion can fail, and
  deleting a repeat clears the cache (`FormDef.deleteRepeat`). Never
  replace this reference with a fixed first or last row.
- **A Save to Case block's case ID read from an unrelated repeat** still has no
  proven row binding. A direct path to an earlier create at the root or in the
  same or enclosing repeat is preserved by operation identity. Core binds an
  absolute path to each shared repeat row, and Nova emits a reference to that
  same row. Positioned case changes keep the order of the source controls,
  including a create in an enclosing row before a nested repeat reads its ID.
- **A read of a restored case property** keeps the exact name of a single
  worker path step, including `Ωprobe`, `_x` and `first.name` in a calculation.
  A link, interval or choice-label formula stays calculated if its property
  falls outside the native column's property names.
  Test the property and each connection before projecting a calculation
  into a distance sort. A leading user connection would select a worker.
  A question that offers cases as choices also reads its label, sort and
  property-match names on the device, even without a written formula.
  In a Search row HQ reads the server query's property names. Only the
  paths the device evaluates before the search can require Web Apps. The
  declaration planner and the reader use the same walk for these paths.
  A child read across restored case types (`restored-property`) counts even
  if a position selects a single case. Both Search rows and registered
  expressions check the child's name. Attributes retain their own rules.
  Case Management preloads still need an ASCII letter first
  (`helpers/validators.py::validate_property`). HQ's own XPath checks on
  form and menu display conditions and some Search options reject Unicode
  path steps. Its path interpolation replaces a period away from a digit
  in some slots, including a Children tab's filter and a column's mapping
  condition (`xpath.py::dot_interpolate`). The reader prints the filter
  under `slotReadMode`'s `no-case` interpolation so literal `#user` and
  `#case` stay split when compared with the source. A custom tab's rows
  keep `none`. Preview carries the exact property name `__proto__` across
  React Flight by encoding just that key at the action boundary. A legacy
  preload ending in one newline can bypass HQ's `name` or `owner_id` alias.
  When an opening default has the same timing it reads the literal child
  on the selected record, preserving the distinction from an attribute.
  The HQ slot-specific restrictions above keep the
  `expressions-and-data/case-property-read-by-a-name-outside-nova-s-property-names`
  finding, reason `name:case-property` (`expressions/findings.ts::nameGrammarEntry`).
  A non-ASCII name outside both pinned worker lexers is still
  `forms-and-case-writes/update-key-holding-a-non-ascii-core-name-character`.
- **A carriage return in an app string whose rest defines another app string**: refused under
  `application-and-settings/app-text-holding-a-carriage-return-whose-rest-defines-an-app-string`
  at the text's place, or at its key in `translations` (`heldText.ts::refuseLineEndKey`,
  `appShell.ts::readTranslations`). Core reads that rest as a line of its own, so it sets the
  wording of the string it names, which no document holds and Nova, printing no carriage return,
  would drop. A text a device shows none of (nothing before the carriage return) whose rest
  defines an app string is refused under this entry wherever it stands: a text held through
  `heldText.ts::heldText` by `unheldRefusal`, whether or not another language holds the blank HQ's
  build fills, and the app's `name`, a `translations` value and the texts checked at their own
  key, which check the rest first.
- **A key of an app language's `translations` that is no locale record under its own name** (a
  space or a control character at either end, `=`, `#` or a line break in it,
  `localeFile.ts::isLocaleFileKey`): refused at `translations` under
  `application-and-settings/translations-key-that-is-no-locale-record-under-its-own-name`, naming the
  key (`appShell.ts::readTranslations`). HQ's build writes the key stripped and on one line
  (`commcare_translations.py::dumps`), so it sets another string than its own name there (` home.start`
  sets the target's `home.start`, `x=y` sets `x`) or none, which no document holds, and no publish carries
  it (`appStringKeys.ts::translationKeyOwner`, `not-its-own`); a key with no `=` before a `#` or a line
  break stops HQ's build, whose read-back of each language's strings raises on a line with no `=`.
- **A text a device shows none of**, nothing but spaces before a carriage return and a rest that
  defines no app string: refused under
  `application-and-settings/app-text-holding-a-carriage-return-before-which-a-device-shows-nothing`
  at its place (`heldText.ts::unheldRefusal`). The language's file defines no string under the
  key, so a device shows the default table's text where that table defines the key, and where it
  does not (the first language's text is the one that shows nothing) fails to load every language
  whose file defines it and to show the screen in the rest; Nova holds no text that shows so.
  The app's `name` holding a carriage return is refused under its own entry (below).
- **An app `name` holding the two characters `\n`, a backslash before `#` or a carriage
  return**: refused at the app under
  `application-and-settings/app-name-holding-backslash-n-a-backslash-before-hash-or-a-carriage-return`
  (`appShell.ts::holdAppName`), one whose rest after the carriage return defines an app string
  under the line-end entry. Android's list of the apps on a phone shows the profile's `name`,
  which HQ's build writes as stored (a carriage return there read as a space), and Web Apps' list
  of apps the app's `name` as stored, while the app's own screens show the app strings' line
  break, `#` alone or the text before the carriage return; no one name Nova prints into both gives
  both back. A line break inside the name is held: the lists show it as a space and the screens as
  a line break, but Nova prints the source's `name` and app strings again, so HQ's build shows
  what it showed.
- **An app text holding a character XML 1.0 cannot carry** (a control character but a tab, a line
  break or a carriage return, an unpaired surrogate, U+FFFE, U+FFFF), but at an end of a text a
  device trims it from: refused under
  `application-and-settings/app-text-holding-a-character-xml-cannot-carry` at its place
  (`heldText.ts::unheldRefusal`, `refuseUnheldText`). HQ's build refuses it as an unpaired surrogate
  anywhere (it encodes each app strings file and the profile as UTF-8), and HQ's form settings
  refuse it in a form's name (lxml, `XForm.set_name`); elsewhere HQ's build writes it into the app
  strings and, for the app's name, into a profile no step of the build parses, and Core reads both
  as text, so the refusal is the gate's alone (`APP_TEXT_UNREPRESENTABLE`), which admits it in no
  app text.
- **An app string a device shows with a backslash before `#`** (two backslashes then `#`
  stored): refused under
  `application-and-settings/app-text-a-device-shows-with-a-backslash-before-hash` at its place
  (`heldText.ts::unheldRefusal`). Core shows one backslash then `#`, which only a text holding a
  backslash before `#` spells, and the gate refuses that (`localeFile.ts::localeFileValueIssue`).
- **A menu's or form's name, a case list menu item's or Register button's label, or a Search
  field's label holding a `${` some screen reads as a placeholder**: refused under
  `application-and-settings/name-or-label-holding-a-placeholder-a-screen-fills` at its place
  (`heldText.ts::unheldRefusal`). Android's menu list, action bar and Search screen and every
  screen title read the text through Core's `Localizer.processArguments` (`Visits ${0}` shows as
  `Visits`), while Web Apps' menu list shows it as stored, so no text Nova holds shows alike on
  every screen, and the gate refuses each (`localeFile.ts::appStringValueIssue`).
- **A setvalue Core reads otherwise than an absolute `ref` and a `value`** (a `bind`, which Core
  reads in place of `ref`; a relative `ref`, which Core resolves from `/`; an attribute of either
  name in another namespace before the plain one; no `value`, where Core sets the text): one finding
  at the form under `questions/setvalue-event-xforms-value-changed-authored-xforms-revalidate`
  (`xform/model.ts::heldSetvalueRef`, `xform/logic.ts::readDefaults`). Core's reading of each is a
  default or an id Nova could hold, but not in the one spelling it prints, and a reading from the
  form builder's spelling would aim it elsewhere.
- **A Connect delivery can identify the area visited** using a calculated `work_area_id`, including a
  quoted fixed case ID. The delivery's calculation reads under
  `questions/connect-deliver-unit-work-area-id-expression`. A fixed value written directly in the
  submitted data is a different spelling: Vellum clears it on save.
- **A Connect work-area request with photo evidence** stops under
  `questions/connect-work-area-update-photo-not-forwarded`. HQ keeps the file. Its Connect forwarder
  carries the filename, and Connect requires the attachment map as well. The receiver declines the
  whole submission. The original malformed block remains under `questions/connect-work-area-update`:
  Vellum replaces its element or children on save. The repaired form can link its delivery to the
  area for a visit. Inaccessible-area requests stay in the opportunity's separate work-area process.
  The forwarding stop can retire when the receiver commits the request with the file from the
  original saved field, on both workers, under the same identity.
- **A form expression no XPath grammar reads, outside a bind** (a setvalue's `value` of `((((`):
  `unrecognized` at the question under the slot's key, with the `expression-not-written-back`
  defect beside it (`expressions/findings.ts::parseIssueEntry`, `parse:syntax`, which names an
  entry only for a bind attribute, a menu's display condition and a case list's filter;
  `provisional.ts::applyExpressionCircumstance`). No entry yet names a syntax error in a setvalue,
  an output or an itemset's filter.
- **A processing instruction in a text Core reads** (a title, label, hint, help text, alert, an
  itext or choice value, a repeat's caption, a setvalue's or an instance node's text): `unrecognized`
  at the element's place, `xform:<element>/processing-instruction()`, wherever a claim of the
  element or of a subtree that reads it stands (`accounting.ts::coreReadsTextOf`). CommCare HQ's
  build removes comments and keeps processing instructions, and Core's `getXMLText` stops at one
  (a title it starts reads null) while `getLabel` writes it as `null`; the reader reads the text
  around it. One beside an element in an element Core reads by its children alone is inert, as
  every comment is.
- **A `required` on a Hidden Value's bind**: `unrecognized` at the question,
  `xform:bind@required` (`xform/logic.ts::readBindLogic`, which claims a `required` only on a kind
  that holds one and refuses it only on a label), wherever no other reader claims it.
- **A hidden value with a starting answer and a calculation** holds both expressions.
  The bound reader records whether a later opening assignment can observe the
  starting answer in the coverage ledger. A repeat can observe the starting
  answer when its row is inserted. Neither observation changes the document.
- **Advanced loads and computed datums**. `caseManagement/advancedActions.ts`
  reads each load by the entry and its tag. Stored worker-first loads, manual
  loads from another list, independent loads from the same list, and earlier
  direct-index sources retain separate identities. A manual choice can narrow
  to a worker record loaded earlier. An entry expression binds against the
  completed prefix. A missing earlier datum, missing table or column, and an
  invalid earlier-load reference have their own recovery findings.
  The selected case’s Advanced load can save a root passive label to a custom text property, including
  on the same load that closes the case. In a manual two-case entry, the passive label can take a
  starting value from either selection. The selected case’s assignment runs last if both supply it.
  On a follow-up that leaves the case open, confirmations and visible banners can also save their
  answer. A present empty answer keeps the property present and empty. An irrelevant label leaves
  the previous value.
- **An after-submit link's condition or carried value that prints as the source only with a
  rewrite withheld**: `unrecognized` at the form, `schema:FormLink.xpath` or
  `schema:FormDatum.xpath` (`menus/afterSubmit.ts::compareLinks`). The links are compared with
  the expansion's print, which applies every rewrite, and no held level reaches that print.
- **Independent Search owner exclusions.** The Search request sends its saved owner value even on a
  menu with a different assigned-case filter. The reader joins the setting to a shared rule only
  when evaluating the same expression without Search answers reproduces the assigned list's owner
  clause. An independently saved value keeps its own typed expression, including the whitespace
  collapse written as nested replacement calls by CommCare apps. The separate values survive
  publishing in their original request and list positions.
- **Two rewrites that print at one node, one inside the other's spelling, each spelled otherwise
  than the source**: refused under the slot's own entry (`expressions/index.ts::siteLevel`). No
  single site's flip moves the first difference on, so the search finds no level.
- **An ancestor read across a pair of case types the app links under several names, where no
  one name is on every case it links, or the one name its child links use is not**: refused at
  the reading slot, the checker's `relation-ambiguous` reason `ancestor-link-names`
  (`lib/domain/advancedModule.ts::ancestorWalk`, the gate's `FORM_CASE_READ_ACROSS_SEVERAL_LINKS`).
  A walk through any one name reads blank for some case, or a case other than the one a worker
  chose. Where every create writes the several names, the read is held and walks the child
  links' name, else `parent`, else the first in document order.
- **A later writer can change the type of a previously declared case property.** When
  the bound writers disagree and infer a shared text representation, a prior Nova declaration
  is removed from the incoming document. Check the bound calculations together before
  judging each assignment against that earlier type. The reviewed schema change follows the existing
  case-data conversion path. A clock bind on a Hidden Value can also provide a
  provisional type on first import. Check the other forms' calculations before
  treating the property as a timestamp. All entries using one physical update
  share its conversion to a calendar day. An existing text declaration can
  require that conversion even without another writer.
  Individual answer bindings and wire writes stay with their forms.
  Index the writers by case type and property once per catalog. A preload
  can declare a name but supplies no writer. Collect new entries before
  ordering them and keep the first label for each choice value. A clock
  reads its first starting assignment by event and path. All opening dates
  are checked on the same settled document before comparing the blocks
  and again after resolving the catalog. Apply each set of changes together.
  The reader and `catalogAsRead` add linked writers after collecting
  direct writers. A resolved link contributes its answer type and any
  inline choices when a direct writer also reaches that property, in
  either menu order. A linked write alone adds no property unless the
  saved day needs a declaration.
  A block that can create several case types and save text beside a declared number keeps the
  declaration even when another block saves a number there. The existing refusals for changes
  across unlike declarations still apply. Marked saves to `date_opened`, `last_modified`,
  `case_id` and `status` leave the standard read types in place. A timestamp written
  as literal text to a marked property keeps its exact spelling. Settle the
  opening-day mark before comparing a Save to Case block to its export. A
  provisional mark would bypass the instant formatter for a stored timestamp.
  A formatted save of a Hidden Value's clock keeps the direct reference,
  even if that clock also supplies another property. A bare read of that
  same typed clock that saves its day retains the calendar projection.
  Keep the date and time bind explicit when the answer supplies Date opened.
  `assemble.ts` gives the same spelling to an automatic clock with that
  bind. A calculation choosing a day or ISO day text can need a mark
  once that bind becomes explicit. A second bare Save to Case row into
  a text property keeps the answer class that ran. A Basic or Advanced
  action naming this reserved property remains
  refused at the action key.
  Apply the marks together across forms. Check the result again before
  comparing the blocks because changing a Hidden Value's first destination
  can change the type of another property that a later form reads.
  The mark also hides the opening date from a Hidden Value's automatic bind.
  `xform/afterBinding.ts::settleHeldOpeningDays` tries the automatic answers
  together with the settled marks. Keep an automatic clock only for a
  lookup-backed opening assignment whose mark clears and whose original
  date and time bind still prints. The reader and its canonical comparison
  share `automaticLookupOpeningClock`. A bare sibling property must remain
  untyped and receive only calendar days held as text. Restore any required explicit binds and
  check the remaining assignments together. A Project table choice reuses
  that judgment across the affected forms and preserves the reviewed binds.
  When one follow-up writes a whole number and another writes free text to
  the selected case's opening date, both Save to Case blocks claim the
  mixed-writer relation alongside their individual updates. A missing day
  projection or unresolved storage disagreement after binding is a reader
  defect (`unsettled-case-writers`). It stops the read.
  Each source must still work on its own. A Date and time question saved
  directly as a location ID still stops at that assignment, with or
  without a second writer. Both Basic spellings of a registration's
  external ID give the same update. Only the question naming the new
  case uses the create-name rules.
- **A calculated Hidden Value can supply a clock or text.** A bare path
  into an ordinary case property in Save to Case uses the same
  `hiddenClockAnswer` check as a direct Case Management update. Keep
  the typed source, the question identity and any relative path. A
  calendar answer saves its day. Where the calculation can return a
  scalar instead, the write carries `untypedAnswer` and contributes text
  to the catalog. A second Save to Case block can read the same answer
  as an opening day. Where every nonblank result through copies and
  starting assignments is a day held as a string, an ordinary sibling
  that stays untyped without the annotation already copies that string
  intact. The automatic answer and the plain sibling then read together.
  Keep a real clock branch, calendar projection or typed sibling intact.
  An explicit instant formatter, fixed column or saved metadata write
  retains its own conversion. A preload alone casts a Hidden Value to
  its date-and-time bind. Resolve the opening assignment before comparing
  its Save to Case block so a bare path keeps the day and a formatted
  path keeps the instant.
- **A Basic close or child update that names a hidden clock directly saves its day.**
  `caseManagement/basicActions.ts` records that projection on each write. Only the plain
  follow-up can rely on the implicit day of a calculated Hidden Value. Where HQ also
  sets a starting answer or loads the clock at form opening, the reader records its
  day before inferring property types. A clock with no case write of its own keeps
  its source bind before checking other calculations that read it. A bind the
  calculation already supplies stays automatic. The export still names the original question
  and keeps its date and time bind.
- **Case changes that share an answer-keyed case ID.** The reader preserves the source
  sequence within each physical scope. A worker's device applies the resulting document order.
  HQ groups the submitted blocks by their case ID and applies the create first. Signed Preview
  exposes the device result as the worker continues, and persists the HQ result for the next sync.
  The physical-scope order rule still protects the order of authored changes when no positions
  are stored. No probed source reaches an order that rule refuses (`caseManagement/__tests__/
  operationOrder.test.ts` holds every probed family, one repeat and two, an advanced form, and an
  app made in CommCare HQ whose Advanced open closes under a condition beside a repeat's block that
  links its case), so `CASE_OPERATION_EXECUTION_ORDER` on a reading names no entry: where no other
  finding stands anywhere in the form it is the reader's defect `gate-refusal-unplaced`, and beside
  such a finding it is that finding's (`__tests__/executionOrderGuard.test.ts`).
- **A menu's kind.** A reading never holds a menu Nova would send back with a kind other than the
  one CommCare HQ holds. The entry facts compare `moduleKind` as they compare every fact
  (`caseManagement/index.ts::compareEntryFactsSteps`): a difference no finding at the place or in
  the menu explains is `unrecognized` `entry-fact:moduleKind`. No source CommCare HQ holds reaches
  one: every kind blocker a reading meets on an advanced menu is refused under its own entry first
  (`caseManagement/__tests__/advancedModuleKind.retained.test.ts`), and every trigger an ordinary
  menu could carry reads under its own entry or keeps the menu ordinary
  (`caseManagement/__tests__/basicMenuWrittenAdvanced.retained.test.ts`). So no manifest entry
  names a changed kind, and an advanced menu the settled document still blocks, with no finding in
  the menu, is the reader's defect `advanced-kind-unplaced` (`advancedActions.ts::guardAdvancedKind`).
- **Names of profile or place information that differ only in capitalization**: a
  `location_data` read of another such name, or one the gate refuses for a location property, under
  `expressions-and-data/a-read-of-a-place-s-location-data-under-a-name-no-location-property-takes`
  (`worldEntities.ts::locationDataNameRefused`); a session read of the worker's `user/data/` under a
  second such name, or under one the gate refuses for a worker property, under
  `expressions-and-data/a-read-of-the-worker-s-session-data-under-a-name-no-worker-property-takes`
  (`worldEntities.ts::workerDataNameRefused`, routed from the checker's `undeclared-worker-field` by
  `expressions/findings.ts::checkErrorEntry`), since the gate holds a session read of worker
  information only by identity, while a read of the worker's own case stands by name and the
  reading declares the name the session reads where one of the pair is read there
  (`worldEntities.ts::heldWorkerSlugs`). CommCare HQ's
  user-data and location-data schemas hold one slug of such a pair as well
  (`CustomDataFieldsForm.verify_no_duplicates`), so neither a worker property nor a location
  property can take the second name. Level names are not folded: HQ's `LocationType` holds two
  names that differ only in letters apart (`unique_together ('domain', 'name')`), and so do the
  reading (`worldEntities.ts::levelsFromHq`) and the gate (`validator/rules/organization.ts`), each
  level under its own code.
- **A Save to Case block that gives a case another type beside a change that may read it as the
  earlier one**: one finding at the form under
  `questions/a-savetocase-change-of-a-case-s-type-another-change-of-the-form-may-read-as-its-earlier-type`
  (`caseManagement/index.ts::settleCaseChanges`, over the gate's own
  `caseOperationTargetTypeOrderViolations`, reason `type-change`): a link to a case an earlier
  create or `case_type` row may give another type, a later block that selects such a case by type,
  a `case_type` row in a repeat on a case other than its row's, or a later change that writes a
  property the types hold as different kinds other than text and a number. A keyed id may name a
  case an earlier submission made, and a device and HQ's server both give a case that exists the
  type its create names, so Nova cannot prove the later change is of another case.
- **A Save to Case change of a case it names directly after an earlier change that may give that
  case another type**: held under
  `questions/a-savetocase-change-of-a-case-an-earlier-change-of-the-form-may-give-another-type`
  (`operationOrder.ts::ORDER_CLAIMS.typeChangeMet`, at the later block and the earlier change's
  block, from `lib/domain/caseTargetOrder.ts::analyzeCaseOperationTargetOrder`'s `typeChangesMet`).
  An update of the case a menu chose, a case a create of the form makes or a case an opening step
  chooses submits that case's id and nothing of its type, and both runtimes apply it to the case of
  whatever type an earlier create of a case that exists or a type change left
  (`CaseXmlParser.updateCase`, `update_strategy.py::_apply_update_action`). The gate holds it with
  every type the case may hold there (`directTargetTypes`), each property it writes declared alike
  on each, or as text on one and a number on another, where a text answer stays its text. The
  reading holds it here where the types declare each property alike or one declares it nowhere.
  Case Management's change of the form's own case after such a create is not among them: the gate
  admits it whatever kind the other type holds its properties as, and it reads under Case
  Management's own update rows, as any own change does, where the other type declares the property
  nowhere or alike. Both platforms walk that shape (`proof/formplayer/test_type_met.py`,
  `proof/android/test_type_met.py`): HQ's build appends the own block after both Save to Case
  blocks, and a device and HQ write the answer on the case whatever type the create left it.
- **A change of a case that may hold several types, writing a property they declare unlike, in a
  shape no walk shows**: not yet held, under
  `questions/a-change-of-a-case-that-may-hold-several-types-writing-a-property-they-declare-unlike`
  (`operationOrder.ts::ORDER_CLAIMS.unlikeDeclarations`, at the block, or at the form for Case
  Management's own change). A skipped conversion can leave a direct ID
  on either type. Keep the declared number beside the text in that case
  too. A prior form can supply another type on Android even if the
  receiving form has just one change. Check the type receiving the
  property before any later guard assigns the final type.
  The checks in `validator/rules/caseOperations.ts::
  changesHeldAcrossUnlikeDeclarations` cover a met change where two of its types declare a property it
  writes unlike (text beside a number); a change the gate holds by `writesFitCaseTypes`'
  `possibleTypes` beyond the met types (after a conditional or calculated type change, or a
  menu's several types); a text write in the block of a conditional or calculated type change
  itself, or of a create whose own type a calculation or a condition chooses, to a property a type it may give
  declares a number (a condition's two types must both declare it: a number beside a type that
  declares it nowhere stays refused, `writesFitCaseTypes`' `everyTypeDeclares` over `doc.caseTypes`) (`lib/domain/caseTypeFormula.ts::severalTypesOfBlockWrites` and
  `textHeldBesideNumber`, which the write's own slot and the field-kind rule both read), named only
  where the write stands by that hold (`lib/domain/expression/textHeldBesideNumber.ts`). A text
  write of a create whose type a calculation or a condition chooses, under no condition of its own,
  with no type change in its block or one a calculation gives on every run, no link, no close and no
  conditional write, is not named: an exhibit made in HQ's editor walks it on Core and HQ's server
  (`proof/editors/test_save_to_case_type_expression.py::
  test_hq_applies_both_case_type_calculations_in_a_single_save_to_case_block`,
  `caseOperations.ts::sameBlockTextWalked`). A re-read of
  a Nova document keeps every told type a block's type calculation names, with the writes the block
  gives it, as `catalogAsRead` does, and the told number beside the block's text
  (`catalog.ts::declareToldTypes`, and `reconcileKnownWriterTypes` leaving held writes out of its
  conflicts); any reading gives a type the app holds otherwise (a menu, another change) the writes
  of a block whose type calculation names it, at the block's place (`catalog.ts::readCaseCatalog`'s
  second pass), so the first reading of an app made in CommCare HQ and its re-read agree; a reading
  of an app made in CommCare HQ declares no type a calculation alone names, relearns types from writers and joins the block's text answer with any number writer
  as text, so it holds that shape as written. And Case Management's own change after
  a keyed create of another type that declares a property the own change writes as another kind.
  The gate holds each as the 2026-12-08 retype ruling asks (`caseManagement/__tests__/
  typeChangeMet.test.ts`).
- **A Save to Case formula must supply one typed value in the row where it runs.**
  A name at the root cannot read a whole repeat of answers. A change cannot
  choose which case from a different repeat it will update without a row
  identity. Reading an enclosing row is distinct from reading every row.
  A link to a captured file needs a custom property, since a system column
  cannot hold that link. A direct update or close ahead of the new case it
  names fails in Core even though the form already holds its fresh UUID.
  A lookup in the restored cases by that UUID, alone or kept whole in
  a longer ID, gives a blank target even after the create. The restore
  is the set of cases available at opening. Reading the earlier ID
  directly lets a later block address that create.
  Keep that order failure separate from untyped expressions. A create
  using an authored ID could target an existing case
  (`proof/editors/test_save_to_case_scalar.py`).
- **Save to Case selectors.** A comparison that requires every candidate's
  `*` as a single value fails in Core because every restored case has
  multiple children. An optional comparison can be skipped. A direct
  ID test can pick one row. Keep its exact operands and any fixed type
  check as a typed projection when its order differs from the usual
  selector. A type mismatch leaves the ID empty.
- **Save to Case markup.** Vellum regenerates four actions from the saved
  block. A child like `note` beside those actions disappears on save.
  Keep the specific attachment refusal and identify any other lost child
  at the child itself. A manually added `required` on the case name bind
  has no Save to Case setting. Record that refusal at the bind. The
  question that supplies a case name can still be required
  (`proof/editors/test_save_to_case_children.py`).
- **A Save to Case connection removal** keeps the difference between no calculation and
  an explicit empty string. Both forms require the `case_type` attribute and a supported
  relationship. A typed case ID selector with no
  matching check in the sibling guard keeps the selector and removes the connection on
  a miss. `saveToCase.ts::retainMixedIndexLookups` matches each check to the entire
  selector at the original bind, including the type at form opening and repeated
  answers inside a formula. `sameAtGeneratedBinds` compares selectors and
  retype conditions from their respective binds. A bare path in a predicate
  starts at the candidate. A `current()` path starts at the bind. Prefer
  the exact route when matching a guard. When an unfiltered `current()`
  path returns through a repeat, Core copies the original row's position
  over the shared prefix, so a shorter route to the same answer also
  qualifies. This comparison never substitutes a bare or absolute path
  for `current()`. A check can belong only to a link that names a type
  the selected ID can have at that point. A different label needs an
  earlier type change on the same ID. The checked operation inherits
  that change's condition. An empty label never owns the check.
  Among eligible names, keep as many previous guarded names as the
  ordered checks allow, including when an update beside a bare own arm
  reads as the own arm at the same block path. Break ties in index order.
  An independent type assignment on a check keeps that update separate.
  A later connection to the selected ID keeps its saved label even when
  only an earlier check changed the selected case's type.
  The full block comparison still checks every active bind, attribute
  and guard. A shared update of several selected cases always prints its
  typed lookup without a guard. An added type guard and its shared update
  are one unsupported block,
  including their binds and the wrappers they alone use. The
  `shared-case-lookups-are-explicit` row compares older saved links with the
  explicit `nativeIndex: "lookup"` the reader returns. It leaves the saved
  document untouched. A separate update of each selected case can still
  require a match.
  An unguarded selector can test a household ID and write a clinic label.
  In this case `nativeIndex.lookupType` keeps the opening filter and
  `targetType` keeps the submitted label. The label can also be empty on
  a removal, a direct ID or a lookup with a separate opening filter.
  Both case processors preserve the label on a match, including a blank
  one (`proof/editors/test_retained_case_links.py`). The grammar
  refusal is for a nonempty type with invalid characters or length.
  Attach each relationship to the type the record holds after the last
  change to that same ID. This includes a later block that changes the
  type without writing the index again. Keep the opening type filter on
  a lookup distinct from the record's final type.
  Index the form's binds once by parsed path. Each block reads only
  its own branch in source order, including later binds on the same
  node. Preserve exact spellings for refused index names. Matching
  guarded and unguarded links reuses the case ID selector of each
  earlier type change and charges the comparisons to the work meter.
  The first read, `catalogAsRead` and the read of later HQ
  changes must agree, including when only that guard names the type.
  Compare a fixed type on a guard with the type Nova would emit after
  resolving the target. A literal may restore the original editor type
  after another guard changes it, or override a calculated value.
  Keep the assignment in both cases.
  Keep ordinary property destinations and writes through a link separate.
  The first catalog supplies provisional links for expression binding.
  While a condition on a group, a case change or a change of type
  still needs a name, consider the outcomes both when the condition
  holds and when it does not. This includes a new case whose type can
  change on creation. A Hidden Value used in that condition may itself
  need a link from each outcome.
  After binding the targets and conditions, rebuild affected relationships
  from the actual writers, selections and retained declarations. Where
  ownership changed, scan and bind again until the type receiving each
  link agrees with the bound changes, within the expression round limit
  and the shared work meter. A property inferred through an earlier
  destination cannot justify itself, and a formerly unambiguous link can
  now have two targets. Keep the original output positions in labels and
  resolve newly visible worker and place names before narrowing the
  types a conditional change can leave. Try those names against a copy
  of the same reservations, then claim their identities once.
  Check owners again after placing the case changes. Keep the
  parent supplied by a typed subcase count in Search or a calculation if
  no settled declaration supplies one, even if a provisional link hid it.
  Earlier readings could record a link under the types that received
  property writes before the final guard. `declarationsForReadBack`
  recognizes those copies only when the old owners all have the exact
  connection and the added owners are declared but lack it. There is
  no separate origin marker on a stored connection. Keep a distinct
  declaration, evidence from another read and the old owner's copy
  when the final owner already has one.
- **A Save to Case update, close or link that names its case by a type the case does not hold**,
  with no change of its type before it (a link's `case_type` other than the menu's case type, an
  update of a case a create of the form makes as another type): one finding at the block under
  `questions/a-savetocase-change-whose-case-type-is-not-the-type-of-the-case-it-reaches`
  (`caseManagement/index.ts::settleCaseChanges`, the gate's `CASE_OPERATION_TARGET_TYPE_MISMATCH`
  reason `declared-type`, a violation that is not `retyped`). Neither runtime reads a block's
  `vellum:case_type`, and both keep a link's `case_type` as written; Nova types a change by the
  case it reaches.
  A direct property-only root update in a basic follow-up can keep its generated Save to
  Case block when its editor label differs from the selected case type. The submitted
  case ID still names the selected case. The operation uses that case's type and stores
  the original editor label as part of its held placement, so re-emission preserves it.
- **A Save to Case `case_type` row that gives a case a type holding one of the earlier type's
  properties as another type**: one finding at the block under
  `questions/a-savetocase-change-of-a-case-s-type-to-a-type-that-holds-one-of-its-properties-as-another-type`
  (`caseManagement/index.ts::settleCaseChanges`, the gate's `CASE_OPERATION_RETYPE_UNSAFE` told apart
  through `lib/domain/caseRetype.ts::planCaseRetype`). Both runtimes change only the case's type and
  keep every property, and Nova changes a type only where the later type holds every property as the
  same type. A property the later type holds nowhere, or holds only through a read that no writer of
  its own and no declaration the reading derives types, is carried onto it, typed as the earlier type
  types it (`caseManagement/catalog.ts::carryRetypedProperties`, which the settle and the canonical row
  `case-catalog-is-as-read` both apply), so that shape is held; a change of the type of a case a
  create keyed by an answer makes is the type change's finding at the form.
- **A link to a captured file as a case's name or external id** in a Save to Case block: one finding
  at the block under `questions/savetocase-expressions-outside-nova-s-typed-vocabularies-case-id`
  (`caseManagement/saveToCase.ts::readBlock`). CommCare keeps a name and an external id as the case's
  own value, and the gate holds a link only in a property of its own
  (`CAPTURE_CASE_WRITE_STANDARD_PROPERTY`).
- **Labels on Advanced case actions** use their submitted value. Starting values run in the
  order HQ saves and the case action keeps its own selection, connection, and close condition.
  An independently loaded case can update a custom property on the loaded case or follow a
  saved connection from it. A passive label or confirmation can supply the value when it
  stands outside a repeat, including in a group or Question List. With the edited-only
  project setting enabled, the write compares with the property's opening value.
- **A Save to Case create whose owner has a condition** comes in with it. Beside any
  other Save to Case block whose case ID is blank unless the owner holds text
  (`if(<checks>, <id>, '')` with `string-length(owner) > 0` among the `and` checks, as
  HQ's form builder keeps a text guard written before the owner had its condition, or
  as any author writes one, whatever its name or rows), and that is sent where the owner
  is left out, the block is refused in pass 1 under
  `savetocase-owner-condition-on-an-aliased-create`, its owner condition recorded under
  that entry: the other block then goes with a blank case ID and Core refuses the
  submission, whether the create's case ID is fresh or can reuse a case. The other block
  is sent without the owner when every condition that can leave it out also stands
  above the owner (the same node) and the owner's condition and the conditions above it
  are not all among its own (`ownerLeftOutBesideRequiringBlock`, the lane classifier's
  test too). Where they are, or where it has a condition the create does not share, no
  runtime refusal is shown and the create settles as any other: beside Nova's named guard
  it is one outside Nova's shape, since Nova prints no guard that requires an owner its
  condition can leave out. On a create with
  no such block, HQ preserves an existing owner when the owner field is left out and
  Core assigns the submitting worker.
- **A Save to Case create with a later owner** holds both owner leaves in its one case
  block, on any create: at the root or in each row of a repeat, under a fresh, keyed or
  expression case id, beside other changes, guarded or a bare answer as HQ's form builder
  writes it. The reader keeps the initial owner on creation and reads the later owner and
  its condition as `ownerAfterCreate` with its `nativeUpdate` place. A blank update
  clears the owner on a device and assigns the case to the submitter on HQ. A
  guard requiring that update to be nonblank precludes a fixed blank owner, on
  a create's later owner and an update's owner alike.
- **An owner update on an existing case** keeps its own condition and its place among
  the other Save to Case leaves, including an explicit raw calculation and an absent
  text guard. A Save to Case condition can run independently for each selected case.
  The own arm still keeps the shared-answer semantics where the original source has
  that exact layout.
- **Save to Case updates of the worker's record** keep their authored positions and
  inherited visibility, at the root and inside repeats. Each live row updates the
  same restored worker in submission order. Several direct property updates can
  write the same property. An answer omitted by relevance contributes no property. A present blank
  answer can overwrite the earlier value. When HQ appends Basic Case
  Management's worker update, Preview applies it after the authored blocks. A block
  beside any other update of the worker's record (another block, Case Management's
  worker update, or the record an entry that shares the form loads in place of one of
  its cases) is held as written under
  `questions/a-savetocase-update-of-commcare-user-beside-another-update-of-the-worker-s-record`
  (`caseManagement/index.ts::workerUpdatesBesideAnother`): every such change is an
  update, and a device and HQ's server both apply one case's updates in the form's order.
  Beside the form's own Advanced load of the worker's record, the shape CommCare HQ's
  editor makes is held the same way (`walkedBesideAdvancedWorkerLoad`): one load whose
  own change only writes properties, and one block in a repeat no other repeat holds,
  with no condition of its own, every write saved on every run. That app runs on Core
  against a device case database and through HQ's server case processing, with a filled
  and a blank final answer, and both keep the load's value
  (`proof/editors/test_save_to_case_worker_condition.py`, `managed`). Any other shape
  beside an Advanced action of the form on the worker's record (a block at the root,
  under a condition of its own, in a repeat inside another or beside a second block; a
  write under a condition, saved only if changed or only when its answer is present; a
  rename, owner, link or close; an Advanced change that does more than write properties;
  two Advanced actions) has no such exhibit and reads under
  `questions/a-savetocase-update-of-commcare-user-beside-an-advanced-action-of-the-form-on-the-worker-s-record`
  (`SAVE_TO_CASE_CLAIMS.workerBesideAdvanced`).
- **Separate changes to the same case**. HQ appends the managed changes
  after authored nodes in the submission. A form that opens an existing case
  can keep a direct authored change followed by its managed write, including
  an ordinary property, the case name, or the owner. Preview preserves the
  physical sequence and the managed write's condition. An authored
  registration block can use the exact ID a preceding authored block
  created and update or close the same case. When a Basic registration
  supplies its new case ID from a session datum, the related authored
  update or close cannot run before Case Management creates the case.
  `saveToCase.ts::readBlock` reports that block under
  `questions/savetocase-reaches-registration-case-before-managed-create`
  when the source establishes this order. Formplayer observes the refusal
  before the submission gets to HQ. `validateCaseOperations` checks the same
  dependency for Nova-authored changes; a Basic child or advanced open create
  that an earlier block updates or closes is kept out of Case Management
  (`case-changed-before-create`).
  A positioned block that sets something of a case an HQ case action may set
  too is held as written under
  `questions/a-positioned-case-change-coupled-to-an-hq-case-action`
  (`operationOrder.ts::positionedChangesBesideCaseManagement`): where both
  updates keep one order, both runtimes keep the later block's value
  (`same-order`), and the builder names it
  (`lib/doc/casePlacements.ts::caseChangeOrderNotes`). A change ahead of a
  create whose case id may name an existing case (`after-sync`: the device
  keeps the create's result until sync and HQ's server the earlier change's
  after it) is held as written under the rows that hold its blocks, the
  shape an installed Android app and Web Apps walk
  (`proof/editors/test_remaining_save_to_case.py::
  test_guarded_retype_after_an_earlier_change`, `existing-keyed-*`; Web
  Apps shows the type the device keeps) and CommCare Core's runtime walks
  for a root rename ahead of the create
  (`test_case_name_written_before_a_repeat_create_depends_on_native_order`). A
  form two of whose blocks a device and HQ's server apply to one case in
  opposite orders where neither is a create (a link-only block ahead of a
  later update that sets the same link; `operationOrder.ts::
  afterSyncUnwalked`) reads under
  `questions/a-savetocase-change-a-device-and-hq-s-server-apply-in-opposite-orders`
  at the form (`ORDER_CLAIMS.afterSync`): the gate holds it, and no walk yet
  shows both results. A block of the case a follow-up or close form loads
  that writes a property Case Management's appended own change writes
  (`external_id` among them) is held as written under
  `questions/a-savetocase-change-of-the-form-s-own-case-beside-the-form-s-own-change-of-it`,
  the shape both platforms walk; beside an own change that is a Save to Case
  block itself (on a several-case form, or where Case Management cannot state
  it), or setting the case's name or owner or closing it, the block reads
  under
  `questions/a-savetocase-change-of-the-form-s-own-case-s-name-owner-or-close-or-beside-an-own-savetocase-block`
  (`SAVE_TO_CASE_CLAIMS.ownCaseBesideUnwalked`; both from
  `placement.ts::ownCaseChangesBesideOwn`). A block that writes what the
  own change writes or closes the case, on a registration ahead of the
  create, reads under the registration refusal where Case Management's Basic
  registration creates the case and the block runs. No reading holds any
  other change ahead of a registration's create: a block names a create of
  its form by that create's case id only where the create's block comes
  earlier (`saveToCase.ts::readTarget`), and a block that names Case
  Management's create by its session value and never runs, or names an
  Advanced open's case, reads as a block outside Nova's shape, since Nova
  prints a create another change reaches as a block of its own
  (`case-changed-before-create`). Any other change of a registration's new
  case ahead of its create is refused only by Nova's own authoring rule, on an
  order authored in Nova (`validator/rules/caseOperations.ts::ownCaseIndependenceFindings`:
  `CASE_WRITE_DUPLICATE_PROPERTY` reason `own-case`, `CASE_OPERATION_CLOSES_OWN_CASE`), which
  no manifest entry names, since no source CommCare HQ holds reaches it
  (`caseManagement/__tests__/ownCaseBeside.test.ts` holds where each HQ shape reads). A
  gate own-case refusal `settleCaseChanges` places at no
  block, where no other finding stands, is the reader's defect `gate-refusal-unplaced`, so a
  reading never holds such a document with nothing said.
- **A Save to Case block a runtime refuses or does not act on as written**: one finding at the
  block, read in `caseManagement/saveToCase.ts::readBlock` where the source spells it and in
  `caseManagement/index.ts::settleCaseChanges` by the gate's typed `details.reason` otherwise. A
  case id blank on every submission, a session case on a form that chooses none, or a link of a case
  to itself, under `questions/a-savetocase-change-a-device-refuses-a-blank-case-id-or-a-link-of-its-case-to-itself`;
  the same entry holds a block whose structure Core refuses whenever it is submitted
  (`saveToCase.ts::deviceRefusedStructure`, before any other reading of the block): a non-create's
  `case_id` or any block's `date_modified` that no bind calculates, no setvalue sets and the source
  leaves empty (HQ's form builder saves an empty Case ID or Date Modified, and a question with no
  case action, this way), and a create with an element other than its type, name and owner, or
  whose owner is always blank (an `owner_id` with no value, or none beside an always blank
  `user_id`); a create with no `case_type` or `case_name` element, which HQ's build also refuses
  once HQ's form builder has saved its form, under its own entry,
  `questions/a-savetocase-create-with-no-case-type-or-no-case-name`;
  a link to, or a read of, the menu's case on a form whose menu chooses none, under
  `questions/a-savetocase-change-that-reads-the-case-a-menu-chooses-on-a-form-whose-menu-chooses-none`;
  a link name over 255 characters, under `questions/a-savetocase-link-name-longer-than-commcare-hq-stores`;
  and a case type outside the grammar or over 255 characters, under
  `questions/a-savetocase-case-type-outside-the-case-type-grammar-or-longer-than-255-characters`.

A plain Short calculation can read one declared text property from the primary result with
the same case ID as the selected row. The reader recognizes the whole XPath, keeps the typed
property identity and preserves that calculation on both exports. It admits the qualifier only
for visible, unsorted Short columns on the default inline Results instance, where every actual
session datum that uses that detail is supplied by the preceding query from the same menu.
Long, keyed registration returns, other instances and wider result queries stay held. Running
Preview projects the marked property only from a completed Search result set.

CommCare counts the root at `current()/../../results` even on a local case.
Keep both arms of a saved roster test. Only an actual query can supply
the returned records and prompt instance. Check the menu and each
selection that reaches its layout. A hidden Search action can leave a
standalone list without its query even with automatic launch enabled.
For Details expanded above a form, only the selecting Basic menu’s own
inline query remains available. Check the menu that owns the expanded
fields, including a fallback to the selecting menu’s own Details. A
borrowed layout cannot read another menu’s answers even if the prompt
names match. Locate a missing query on the original calculated field.
Use `search-calculation-without-query` only for a reachable read on a
route without that query. Name the column in the finding. Fixed text
and branches that never read the query still work.

HQ's Case List editor can keep a legacy Translatable Text selection that
it no longer offers on a property. A non-calculated owner name reads
groups and the worker. A property calculation would read the ID instead.
Keep the specific format finding for own, worker and reached owner names.
The existing Search relation finding still takes precedence.

An inline owner's ordinary calculation can hold a prompt when the author
adds a Results calculation. Bind both parts of the saved roster choice
against that owner. Core uses only the Results arm above a form, so the
borrowing menu need not supply the prompt in the saved alternative. Check
its availability again if an edit makes the alternative active. A separate
Search still supplies no answer to an ordinary calculation.
An explicit positional sort on the calculated column keeps the Results
formula and its saved alternative. Check the sort on the selected value.
Keep a nonempty sort override distinct from both calculations. HQ's
`FormattedDetailColumn.sort_node` evaluates it directly. The normal
column sort binds `$calculated_property` first, and Core's
`EvaluationContext.setVariable` folds whitespace-only text to blank.
The ordinary half of a Search column cannot establish that an override
is redundant. For an ordinary conditional with the same calculation,
check the possible outputs before removing the override. Keep the
format-owned sort exception where HQ ignores the override.
Judge each saved field separately even when Results and Details share
one calculation. An Advanced choice can open Results and skip confirmation
when the next list is narrowed by the selected case. A named tile runs
the calculations in its slots and its sort fields, including the default
order on a field outside the slots. Apply the same rule when another
menu borrows the tile without its query.
On a named tile the authored sort can stay on a later field. HQ uses
the first short field with exactly the same stored text for the sort.
Locate a missing query there before adding any guards. A named field
that reads a submitted answer keeps its Search formula claim even if
the document stores that answer in the ordinary calculation.

A calculated column over a menu's Search instances reads as a search-only result calculation on
the Short detail of a menu whose search launches by itself, and on both details of a standalone
search (`caseList/columns.ts::readColumn`). The Long detail of a menu whose forms read its search
can open from another route (a registration's return, another menu's tile or form), so there
only a formula over the answers alone reads as one. An ordinary calculation can also
hold that formula (`lib/domain/searchResultDetail.ts::readsOnlySearchAnswers`, tested on the
wire before the formula is parsed). One that reads the results stays held. A column showing that
one formula on both details joins into one column (`details.ts::sameProposal`). On such a menu
the reading then settles a column over the answers alone to the shape an edit stores
(`caseList/index.ts::settleSearchAnswerColumns`, `canonicalSearchAnswerColumn`): search-only
where it can run, ordinary where a sort, a tile or a case list menu item keeps it from running.
On Android a separate Search can open local cases first. Offer Web Apps only
for a column that needs that Search, even with a saved alternative. An inline
Search supplies the returned cases. Android still lacks submitted answers.
For an explicit `string(answer)`, Results prints the answer node directly
inside the call. The ordinary slot adds an empty-rows guard there. Compare
the saved field against the slot that will print it. List a new guard in
review only when the publish adds it. Check the implicit order first when
it preserves the saved field and sort, including after a hidden field.
Keep the locations of guards with the projection that determined them.
Both screens must reproduce the source with the unchanged expression tree.
A column with separate ordinary
and Search calculations keeps each spelling on its own branch.
When Results and Details share a calculation, each saved field owns its
XPath uses and any change listed in review. A calculation or mapping
condition can bind once even when one screen spells a call `cond` and
the other spells it `if`. Each screen claims only the syntax it stores.
For a calculated column, comparison already reads `cond` as nested
`if`. Keep that reading while testing a guard within a branch.
Two spellings that differ by guards around Search answers can share a
column only when both bind to the same tree and reproduce their own
source. Check the actual exported
fields too. HQ assigns a positional sort to the first matching field text.
When a rewrite would move a sort to another header, keep the distinct
fields grouped with `separateSortGroup` and verify the final landing again.
Resolve comparisons, implicit rules, Search fields and sort groupings
in that order. Each pass plans its changes against one settled document
and applies them to all menus together. The entry datums that supply
inline Results are indexed once for that document, including entries
in other menus. Judge every final list against the grouped document.
Assign ranks in physical field order, reusing one rank for copies of
the same source. A normalized formula has its ungrouped spelling and
up to 64 additional sorted aliases. Core's `Parser.parseBalanced`
recursively rescans each nested group, so this bounds added work
per field and keeps total projection linear in list width.
An original shared field must still land on its first matching header.
A remaining change of ownership stops the read.
This includes guards on session values. On a menu listing another menu's
forms the same rules apply, using the source menu's case type and the
listing menu's own Results fields and Search. Compare the source rule's
original position even when the reading already put the rule on the first
matching column. In a Details tab showing related records, use the row's
case type even when the column also appears on Results. A shared column
can show different choices for the same property name on each screen.
Read the values, labels and translations from each screen's own field.
Results and ordinary Details take their choice labels from the menu's
primary type. Additional record types can supply the property value
without inheriting those labels. Hidden fields, including a tab's ordering
fields, supply no labels. Two fields showing labels for the same case
type and property must still agree when printed back.
A qualified read of the result's own property keeps the query instance
in both exports.
So a sorted column over the answers reads back ordinary and an unsorted one search-only, and the
`search-answer-column-shape` canonical choice moves a document holding the other shape to the
one the reading returns.

The first-publish comparison carries the actual source that a registered change rewrites. A saved-form title uses the same trimmed text Core reads. A dropped default or changed XForm expression uses the reader’s parsed spelling rules. An untranslated slot identifies its field, choice and language. These facts live in the reading and let a second request distinguish another worker-facing change at the same place.

Proof locations describe where an export changes, including the resulting case property. A review binds the source question, case operation and write slot or the earlier date/time row the reader recognized. Native source exports can rekey form attachment IDs on every call. Those IDs and unrelated actions never enter a case consequence. Stored object-valued settings use a fixed-size digest of their recorded operand.
An ID mapping keeps each original key, including the empty string and keys
with spaces. A blank key owns a mapping-label translation in each language.
The device matches the trimmed key between literal spaces in the intact value.

Relative dates retain the selected signed period and overdue markers retain
their integer day threshold. These are independent of Nova’s authored
interval wording. The marker’s short header is empty and its long header
keeps the app’s localized heading.

A version-two menu listing another menu’s forms resolves its source menu through the app’s actual menu ID. The HQ source download can regenerate a form’s ID while the secondary menu’s exclusions and deep links continue to name the ID held on the application resource. Read the aligned owning form’s namespace before binding those references. Missing or ambiguous source forms, and a missing required source submenu, receive a finding on the secondary menu. Never synthesize the absent submenu or a second XForm while reading.

### Menus reached through a selected case on Home

Form links, deep links and Register can carry a case before the first menu command. The reader resolves the finished menu and form structure through the wire frame projector. It accounts the original feature on the physical field that supplied the route. A first menu that would let one datum name a different number of records has a separate, placed finding. It reads as not yet held, never as refused: CommCare runs the carry (Web Apps asks again, Android keeps the choice), and only Nova does not play it yet. Changing the menu structure or the destination in HQ allows the person to retry the read.

The gate judges these routes one way wherever the app runs, and the reading does too (`menus/index.ts::settleMenuFrames`, `menus/registration.ts::gateFindings`). Android keeps the first menu's case when a worker steps back, for the next command that reads its datum by ID (`CommCareSession.stepBack`, `getNeededData`), while Web Apps rebuilds only the chosen destination (`proof/formplayer/test_end_of_form.py`); a case read there as another type is held on both platforms (the user's ruling of 2026-12-08). A count is set only by a list that chooses several cases, which no Android runs (`platforms.ts`'s `several-cases`), so a count that differs is judged at the route's destination, as Web Apps meets it (`previousTaskProjection.ts::homeSelectionConsumers`'s `destinationConflict`), and the declaration a reading offers is Web Apps alone by that feature, never by a first-menu rule. A first reading and a re-read of an app Nova holds for either platform read these routes alike (`menus/__tests__/firstMenuCase.test.ts`).

### A link to a case the form creates

Every automatic link is matched against the same provisional document from before
link registration. `createsCarriedByLink` takes the link as an argument, including
when two opens have the same type and their order depends on which case the link
carries. The reader compares its destination with the ordinary form’s session
values, leaving out creates that HQ cannot hand on. A second destination can
carry the same create and gets its own finding.

Nova's link carries a case the form creates into a destination that chooses one of its type, and writes the menu advanced where an ordinary form gives the create no session value (`advancedEntryDatums.ts::carriedCreates`, `advancedKindTriggers`). On a form CommCare HQ holds ordinary, which creates have a session value is decided from the form as HQ holds it (its active `open_case` and its Case Management subcases outside a repeat, `menus/afterSubmit.ts::hqNewCaseTypes`), never from Nova's plan, which moves a carried Save to Case create into a subcase. HQ's link hands on no Save to Case create: its frame reads the session's value of the destination's own name, so Web Apps stops at the destination's case list, Android opens the destination on the form's own case, and where the session holds no such value both stop once the form is sent. In a form whose list chooses several cases, HQ's link reads a subcase's session value, under which HQ's build creates no case, so Web Apps stops at the destination's case list (`proof/formplayer/test_form_link_unhanded_create.py`, `proof/android/test_form_link_unhanded_create.py`). `menus/afterSubmit.ts::unhandedLinks` decides this link by link as the links are registered and refuses each such link there, under `automatic-form-link-matching-a-created-case-hq-hands-on-to-nothing`, the empty-target entry or `form-link-reading-a-several-case-form-s-subcase-no-case-is-created-under`, before any stage plans the form with a link that carries the case; the form's other links are read on. A carried value or condition that reads a several-case subcase's value is placed under the last entry as its expression is read (`expressions/findings.ts`, `FormDeclarations.severalCaseSubcaseDatums`). The same frame with no create at all, an automatic link from a form whose list chooses one case to a destination whose case matches nothing the form opens or creates, reads the session's value of the destination's own name where the session holds one, a case of another type: Web Apps stops at the destination's case list and Android opens the destination on that case (`another-type` in both walk files). `unhandedLinks` refuses it under `automatic-form-link-reading-the-form-s-own-case-of-another-type` (`readsAnotherType`); where the session holds no such value, `settleAfterSubmit` places the form under the empty-target entry, whose sentence is true there.

A module's or form's first badge comes from its `custom_icons` list. Its
nonempty XPath takes precedence over its localized text. A case-list item
and its registration button inherit the storage field but their suite
commands never read it. `reader/menus/modules.ts` accounts for each carrier
at its source pointer. The expression reader binds badge calculations in
the navigation slot with no HQ hashtag interpolation.
An ordinary submitted `case` is refused even when HQ builds the form. The source reader distinguishes it from the app’s case transaction and its property subtree. Device and source export check the actual primary instance from its children. Hidden Value namespace identity is read from the literal declaration, and an explicit empty namespace that Vellum loses is refused. A supported `vellum:lock="all"` becomes `Field.lockedInHq`; data-only Hidden Values emit it on their node and ordinary questions on their bind.

A generated Search check has a stable wording unit even while no current filter
would produce it. A hidden case list entry, disabled registration action, registration form taken off its hidden menu, column hidden from a view and disabled Search keep
their saved wording under the same owner. Only the wire comparison erases
these unprinted values. Reading HQ over the published reference can replace a local
worker-visible edit in the reviewed change list. When the original language
changes, that same review preserves the head's dormant checks and the saved
review metadata for generated wording that the resulting app still shows.
A form whose root questions are all qualifying Question Lists reads them as sections. Root Connect activities retain their own submitted data positions, including before or between those sections. A Connect activity inside a page keeps that page in its submitted path.

### Reading a shared form

An after-submit link can open a shared entry. Check the case operations
on the original form before comparing the link with the published app.
The destination and the case choices still belong to the shared entry.

Settle the owner of a connection after binding the original form and
its shared entries. A replacement choice can address another case type
with the same selection ID. Keep every final type that can receive the
connection, including when the form has no other property to save.

Ordinary forms are identified by their namespace. A shadow's external identity uses its real aligned form id because every command sharing the parent's questions has the same effective namespace. Match `shadow_parent_form_id` within this source's scrubbed ids before resolving its ordinary parent. Only the parent supplies an XForm, question identities, case blocks and writes. Read a shadow's `extra_actions.load_update_cases` in its stored sequence and resolve each repeated tag against the parent. On publish, derive or look up the target parent id independently from the entry's own id. On read-back, align both real ids even after names or menu positions change.

Use `entryOperationCaseType` for the catalog, writer inference and agreement.
The replacement receives the Advanced load's writes and any Save to Case
change that takes its ID directly. A typed lookup in the parent's XForm
retains its case type filter, even when its input is that same selection.
A miss leaves the ID blank. It supplies no writer for the replacement type.
When Android returns to Previous with an ID from a shared entry, a direct
answer can reach a case that entry already checks. Count each destination
once. A third type from another form still needs the full comparison, as
do type changes, links and files.
When `withoutInheritedConditions` removes a producer's condition from a
later update, its held lookup still uses the opening type. The placement
validator counts the inherited group when it checks the block's path.

An ordinary Search address picker keeps a canonical single-quoted text
default, a join of two fixed nonblank text pieces, or a fixed prefix followed
by the worker’s username, user ID, device ID, app version or clock drift. The picker
uses the manual Search flow, without a group, exclusion, automatic clear,
or an address subscription. The Reader takes the exact
`CaseSearchProperty.default_value` leaf without registering a pending
expression. HQ keeps the setting. Web Apps opens Mapbox blank and leaves
the address out of the manual request, and Android leaves the picker and its
default out before the query manager seeds answers.
When a text receiver uses a reserved object member as an address part, the
reader offers a repair because the picker publishes no part under that name.
An address field whose name, past a leading digit, is no plain CSS
identifier is refused (`address-picker-name-web-apps-cannot-select`): Web Apps
selects the picker's place by `#<name>_mapbox`, unescaped. A field whose name
Nova refuses for its own reason keeps its address appearance under that
refusal. HQ's build writes `receive` only with no appearance or with a choice
list, so `receiverUnbuilt` drops any other receiver as INERT before the
receiver rules run, and an address appearance beside any other `input_` is
read as that input, which HQ's build writes over it.

The receiver's event list can name several pickers or a namespaced
subscription. Bind each active event to its picker UUID independently.
Keep inactive events, event spacing, namespaces, the address parts and
the suffix. Web Apps groups recipients by the exact complete string.
Preview uses the same grouping and either active picker can update it.


A Save to Case survey can retype its freshly created, unlinked case. The one
property reads a root Text question before the retype and a root Date question
in the unconditional replacement. The required Date stays visible. An optional
Date that is blank or irrelevant writes a present empty value. A conditional
replacement write cannot prove the conversion.

A root survey create can also name two case types and keep the primary type
label on the adjacent text guard. The guard preserves the chosen type during
submission. The reader derives both types for the catalog and compares the
original create and guard together when it checks emission.

When a pure root close selects an existing case from the opening snapshot, a
plain namespaced create inside a repeat can reach the same case of the same
type. Both placements retain their order. The create updates its name and owner
while keeping it closed. The order gate still rejects overlapping writes that
change meaning when HQ sorts creates before other blocks.

An ordinary answer through a single unqualified `parent` or `user` on a Basic follow-up or the first manual Advanced load can leave its destination type open. Retain the literal identifier, property and operation placement with `fromLinkedRecord`. The answer never declares a property on the starting case type. The four original Step 7 variants exercise import, export, signed Preview and a native HQ editor save.

A Vellum save can add `vellum:jr__constraintMsg` and successively nested `vellum__` attributes to a validation message. The form builder reads the actual JavaRosa attribute using `lookForNamespaced`. The reader evaluates that message and accounts for the editor-only copies, including after further HQ edits.
