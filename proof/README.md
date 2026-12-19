# The proof harness

The proof lane holds Nova's exports to the code that reads them. CommCare HQ's
own import, build, case processing, app editors, receiver, restore, search
views and Connect repeater, CommCare Core's own form engine, session engine
and archive installer, Formplayer's own application, HQ's own Web Apps
client, CommCare Android's own application, installers, activities and
views, and CommCare Connect's own server run at the upstream commits
`proof/pins.json` names, over a corpus of admitted Nova documents that
Nova's real publish client and compilers export: everything but Android
inside one pinned image, and Android beside it in the same container, its
network answered by HQ's own views ("Android in the unit"). Every pull
request runs the lane in CI without the served readers
(`.github/workflows/ci.yml`: HQ, Core and HQ's editors), each scheduled
night runs it with every reader over what changed and each week whole
(`.github/workflows/proof-audit.yml`; "The lane in CI"), and `npm run proof`
runs it on your machine.

Each check reports the complete set of differences it finds, never only the
first. The lane passes when every difference is erased by a proven spelling
rule, held by an entry of the known-defect register, or, on an app made in
CommCare HQ, named for that app by the first-publish register ("First-publish
changes"), every known-defect entry still shows its symptom on its document and on its control, and every
entry of the fixed-defect register still shows its symptom on its control.
So a new failure fails CI, and so does a fixed defect whose entry is left in
the known-defect register, and a control that stops showing what its fix
took off the corpus.

HQ's Elasticsearch client uses HQ's ordinary deployment request timeout
(thirty seconds at the pinned source), in place of the five-second shortcut
in its unit-test settings. The export client's longer allowance stays intact.
A transport failure still fails the check; its server logs are retained under
`elasticsearch-failures/` in the run's output, before teardown removes the
server's scratch directory. These logs distinguish a stalled request from a
server process failure without turning either into proof evidence.

`proof/CLAUDE.md` holds the rules every change to the harness keeps, each with
its reason. This document says what the lane proves, how to run it and read
what it reports, how to extend it, and how each part works.

## What the lane proves

### A, B and B-edit

For each corpus document D, under each configuration it is checked under, the
lane publishes D into a fresh HQ project space the way Nova's publish does.
The request bodies are the ones Nova's own client sends (the lookup workbook,
`lib/commcare/hq/lookupTables.ts::uploadLookupTableWorkbook`; the app,
`lib/commcare/client.ts::importApp`; then its media, `uploadAppMediaBundle`),
captured from a loopback peer when the corpus is emitted
(`proof/corpus/publish.ts`), and HQ applies them with its own code: the
workbook through its lookup upload
(`fixtures/upload/run_upload.py::_run_upload`), the app and its media through
its own views (`app_import_api.py::_handle_import_app` and
`_handle_upload_multimedia`) called with Django's `RequestFactory`
(`proof/observe/publish.py`):

- **A** is what Nova's first publish of D leaves in HQ, and what a person
  then saves there. A first publish is two imports, as Nova's is: a shell
  create that makes the empty app, then the update that fills it with D's
  content, so state A is HQ app version 2 (3 after its media). Every publish
  derives its menu ids, form ids and `xmlns` from the document, so A, B and
  B-edit carry the same ones for every menu and form D and D′ share. What a
  person saves over it is part of A where the document carries it
  (`hq-side.json`): UI translations, app settings, add-ons, the app's
  CommCare settings (its profile), build profiles, a lookup table kept with
  a field property, row attributes, owners and a description, and saves to
  the app's content (a question's label reworded in HQ's form builder, a form
  saved there with no change, questions added and removed, a form's settings
  and its case management, a menu's name and its case list, a form removed
  and a survey added, a menu and a form moved, and a picture replaced under
  its path: `proof/corpus/documents.ts::HqSideContentSaves`), each saved
  through the HQ view a person's page or upload reaches, before A is built
  (`proof/observe/hqside.py`);
- **B** is what Nova's next publish of D leaves over A;
- **B-edit** is what Nova's publish of D′ leaves over A, where D′ is D after
  the document's edit batch.

A migration witness's A is the retained export of the app from before its
migration, and B is Nova's republish of the migrated document over it; the
bar, the intent and manifest checks and proof 4 judge B, proof 1 compares the
two, and proofs 2, 3 and 5 and configuration sensitivity do not run on it.

An app made in CommCare HQ (the source `hq-authored`, "Apps made in CommCare
HQ", below) has no first publish. Its A is the app HQ's own pages, models and
form builder made, a base, saved again in the unit from its retained stored
document (`proof/observe/publish.py::create_authored`: its lookup tables and
places with HQ's models, then the app through
`proof/hq/operations.py::save_authored_app`, `Application.from_source` and
`save_attachments`, never Nova's import), so A holds exactly the menu ids,
form ids and `xmlns` the emission read. D is Nova's first reading of that app
(`proof/corpus/hqAuthored.ts`). B is Nova's publish of D over A as over an app
it brought in (`proof/corpus/publish.ts::PublishInput.hqAuthoredA`: the
capture's peer starts from HQ's retained source answer, and the ledger is the
one a bring-in leaves, one identity row a menu and a form, so every id comes
from those rows, and a row for each case list column whose field A keeps
under the word Nova does not write, so B and the local archive write the
column, and name its app strings, as A does), and B-edit is Nova's publish
of D′ over A, where the base states an edit. Its case database is seeded
from A alone (`proof/matrix/seed.py`). Which checks run on that hop is one rule,
`proof/checks/eligibility.py` (every check but sensitivity, and parity, the
stored-app comparison and the first-publish judge on this source alone):

| Check | On an app made in CommCare HQ |
| --- | --- |
| the bar | A, B and B-edit; A must build, since a base is an app HQ accepts |
| intent | A, B, B-edit and the local archives, A's stored profile values read as what a person saved (`proof/checks/intent.py::saved_profile`); the Web Apps setting is held to D's declaration at B and B-edit and not at A, which holds the setting its author left |
| value expectations | each of the base's hand-written expectations at A, at B and, where D's declaration includes Android, on the local archive ("Apps made in CommCare HQ") |
| manifest | A (`authored/app.json`, read as HQ's source read serves it), B, B-edit and the local archives; at A it is the check that the base holds nothing refused, undecided, unnamed or held-new, and the class of a file A's multimedia map names is read from the file HQ holds at that path (`authored/media.json`), never from Nova's local archive |
| proof 1 | A against B; a difference is accepted only where the first-publish register names it for the document, and `proof/identity-moves.json` never applies |
| proof 2 | every build file but a form's XML (`eligibility.form_xml_unjudged`): a form's bytes are Nova's own spelling of HQ's form, which proof 3 and intent judge |
| proof 3 | always on B's aligned build (`proof3.py`'s `always_b`), over the database seeded from A, and the local archive against A where D's declaration includes Android |
| proof 4 | over B and B-edit |
| proof 5 | where the base states an edit |
| sensitivity | none: its flips rebuild A, and a gate's effects are what HQ's build changes of a Nova export; every flag HQ reads building B is still held to a gate entry by the manifest check |
| stops | A, and proof 4's B and B-edit |
| proof 6 | `read(A) = D`, `read(served(D)) = D` and, at B-edit, `read(served(D′)) = canonDocument(D′)` |
| parity | A ("Parity with Nova's reader") |
| source | A's stored app against B's, as HQ's source read serves each (`proof/checks/source.py`) |
| changes | the first-publish judge ("First-publish changes") |

Nova's publish compares what HQ holds with what its last publish left there
before it writes anything, and stops when a person changed it (`hq_changed`,
`lib/deployment/remoteChanges.ts`) or when a table under Nova's tag is one it
cannot account for (`hq_resource_conflict`). A document whose
`hq-side.json` a person saved states what Nova's next publish over those
saves does (`republish`): it `proceeds`, going through with no stop, because
Nova owns none of the values the saves change and its overlays carry them
back; it `discards`, going
through only after the confirmation a person who saw the stop would give;
it `stops`, refused by Nova with the failure code the document names
(`stopCode`), and leaves no B; it `records`: Nova stops it over a change of
the app it can bring in, its review finds nothing to bring in for the reason
and with the changes of the next publish the statement names (`recorded`),
the record moves the pair, and B is the publish that follows; or it
`brings-in`: Nova stops it over a change of the app's content it can bring
in, its review lists the change and exactly the changes of the next publish
the statement names (`publishChanges`), the bring-in takes exactly the
document the statement names (`bringsIn`), a second review finds the app
unchanged, and B is the publish of that document that follows. The capture runs the review,
the record and the bring-in through Nova's own functions over the peer that
holds the saves (`proof/corpus/publish.ts::bringInOverPeer`,
`lib/deployment/hqChanges/review.ts::checkHqChanges`, each file the review
names read from the peer and judged by `judgeReadingMedia`) and records them
beside the republish (its sidecar's `broughtIn`: the review, what was taken,
the ids CommCare HQ holds for each menu and form, the second review, the
summary of the app the review read, `proof/corpus/hqSummary.ts`, and the
document taken; `proof/checks/corpus.py::BroughtIn`). A document that
brings the saves in holds, in its `document.json`, its local archives and
its import file, the document that republish sends, the one the bring-in
gave, compiled under the target-identity record the bring-in left (the ids
it read of the app and each keyed create's prefix), as the republish sent it
(`proof/corpus/entryWriter.ts::republishedDocument`): A after the saves and
B both hold it, so the intent check and proof 3 hold A, B and the local
archive to that document, and D is what the first publish's captured
requests send. The bring-in names a form HQ's `new_form` added by the id
its reading found, where the capture's reading found the one its peer drew,
so the HQ side writes the id HQ minted in its place before it applies the
republish (`proof/observe/publish.py::held_ids`), as it writes A's id in
place of the peer's app id. The second review holds
the capture's own ledger, which the publish that follows compares against,
its files' record among it, to name the app as the peer then holds it; the
production record's writes are held by
`lib/deployment/__tests__/hqChanges.postgres.test.ts`. A document that
brings the saves in may also state `alsoPublishesOver`: the capture then
runs the person's other choice over the same saves, a publish that stops,
is sent again with the discard, and leaves HQ's map naming the document of
Nova's own bytes at every path it sent (its sidecar's `publishedOver`,
`proof/corpus/publish.ts::publishOver`).
`proof/checks/corpus.py::Document.republished_as_stated` holds each export's
republish to its statement. A stop is written to the export's
`outcome.json` and no republish request is captured, so the document's `b`
inputs are that file, the unit records the stop in place of B
(`proof/observe/unit.py`), and proofs 1 and 2 and the manifest check read no
B there, as where HQ refused it. The capture discards only where preflight
answers `hq_changed`: it records the stop in the update's sidecar and sends
the update again with each table in conflict taken over and each change
written over at the digest the stop showed. A capture whose outcome differs
from the statement, or whose stop carries another code, fails the emission
and names the document and the changed parts. Over any other document a
stop ends the emission and names the document: Nova's own push must never
read as a change.

HQ builds each state (`validate_app()`, `create_all_files()` and
`create_all_files(build_profile_id)` for every build profile). B and B-edit
are built with HQ's saved copy of `build(A)` as the previous build, so HQ's
own `set_form_versions` decides each form's version. Each build runs in a fork of
the unit (`proof/observe/unit.py::_build`). HQ builds a copy of the app
(`make_build`). Validation can save missing menu ids and the media suite
can prune and save unused multimedia mappings, even between writing the
suite and writing the forms. The lane renders at the working app's address
so the inputs have stable URLs. Those saves keep the build copy's version
(`proof/hq/operations.py::build_copy_saves`). The aligned build and each
editor save's build also run in their own forks. The device archive comes
from the build copy. The independent release, next editor save and next
publish each read the working app as it was before the build.
Beside them, Nova's local
`.ccz` is exported twice for D (`local.ccz`, `local-again.ccz`) and once for
D′, each compiled for the configuration's project space as every archive Nova
serves is, naming a placeholder app id that the HQ side replaces with A's id in
the archive's runtime URLs before any reader takes it
(`proof/hq/operations.py::with_runtime_app_id`). An archive writes the
empty-list text exactly where the project space's `USH_EMPTY_CASE_LIST_TEXT`
is on, as HQ's build does, so each configuration's A is read beside the
archive compiled with that configuration's flag ("The layout on disk").
The two exports of D are one archive, byte for byte: a `.ccz` profile's
`uniqueid` is derived from the app's id and its project space, and its
versions from the document's sequence.

### The bar

On every export (`proof/checks/bar.py`):

- HQ accepts each of Nova's uploads, both imports of a first publish among
  them, each refusal reported under its own artifact, each lookup workbook
  Nova's push sends before the app's content, and maps every file of the media
  upload after them;
- `validate_app()` returns no error and raises nothing, and
  `create_all_files()` and every build profile's
  `create_all_files(build_profile_id)` succeed, for A, B and B-edit;
- the Core runner admits HQ's build of each state (arranged as HQ's archive
  download arranges it) and each of Nova's local archives, parsing the suite,
  the profile, the app strings and every form;
- every soft assertion HQ notes while it publishes and builds is a difference.
  HQ notes them and goes on, as production does (`proof/hq/boot.py`), so what
  would have raised under a test boot is evidence the register classifies.

### Intent checks

A comparison cannot see a defect both sides share, such as a display condition
HQ cannot build or a validation Nova drops from every export. So the intent
check (`proof/checks/intent.py`) holds what HQ builds and what Core runs to
what the Nova document states, read from `document.json` and never from Nova's
emitter or evaluator. On every document the checks are structural: each
module's case type, the case properties HQ learns each form writes
(`FormBase.get_all_case_updates`), the data dictionary rows HQ's save writes,
each attachment path, the profile's required version and settings, and on
Core's side each case a form creates, each property it writes and each
validation Core holds at its node, in HQ's builds and in the local archives.
The properties HQ learns are compared as custom properties only, and a
standard property, one of the case's own fields, is left out. `case_type`
is a standard property, since HQ learns it from every Save to Case create's
list (`FormBase.get_save_to_case_updates`), where Vellum lists it beside the
block's properties and HQ's build check requires it
(`check_save_to_case_references`).
HQ's built profile and the local profile are held to the settings Nova
states, fixed by hand in the judge: the fifteen constant settings and the
document's two form-list settings (`appSettings`), and, where the document's
`hq-side.json` saves a setting, HQ's built profile to the saved value
(`profile_settings`). The local archive's versions are held to the
document's sequence: the profile's `version`, `cc-content-version` and
`cc-app-version`, both suite resources, `<suite>`, every form and locale
resource and each form's data node `version`, with every media resource at
`1` (`local_archive_versions`). A control retained without the settings is
read as stating HQ's settings for none, and one retained without the
sequence makes no version claim. HQ's own in-use verdict for every add-on
(`add_ons.py::_ADD_ONS`, each slug's `used_in_module` and `used_in_form`)
over each stored state Nova published is held to the stored `add_ons`: a slug
HQ sees in use that the app does not hold `true` is reported
(`add_ons_in_use`). The A of a document made in HQ holds the map its author
left, which HQ's pages read beside the use (`add_ons.py::show`), so it is held
to none.
On a targeted document the value-level checks run too: each expectation in its
`expected.json` names an export, a form, a request Core's `evaluate` runs
there (answers, constraint checks, expressions, instances, a session and a
restore) and the values Core must give, fixed by hand from the document's
authored meaning. Use `B` to check the unchanged republish and `B-edit`
to check the edited app. An edited expectation needs a publish for that
configuration and uses the edited form order. For example, in
`targeted-lookup-opening-day` the original case write reads a text column.
In `targeted-lookup-opening-day-hidden` it reads a Hidden Value and only
the calculation changes. In both examples A and B give February 29.
B-edit reads the date column and gives March 1. The session gives every
datum the form reads (a case the
form creates, the worker's own case, the cases a several-case list chose), and
a label whose itext id one state spells otherwise than another is read as Core
shows it in the request's locale (an answer's or a check's `label`), since an
itext id is local to one form's source. On HQ's side the check also compiles every CSQL string a
run sends HQ (each literal `_xpath_query` of build(A)'s suite and each one
proof 3's sessions send) with HQ's case search compiler under the
configuration's flags, and reports each it refuses by the exception and
where HQ raised it (`csql@A`).

### Manifest checks

A surface item no manifest entry names is refused wherever an app uses it
(`lib/commcare/CLAUDE.md`, "The surface manifest"). The manifest check
(`proof/checks/manifest_usage.py`) holds Nova's own exports to that: every
surface item an export uses, read from its parsed artifacts by the reader the
surface records for it (a schema field at a value other than HQ's default, a
format, a question type, an XPath function or grammar, a parser element or
attribute, an appearance token, a setting, a hashtag, CSQL), must be held by
an inventory entry, and every flag HQ reads while it builds the export must
have a gate entry. Where entries split an item by value class, a use is held
only by the entry whose class takes it
(`proof/checks/manifest_value_classes.py`, which reads each use where it sits
in the export by the rule the entry's row states): a use a REFUSED class takes
is refused under that class's name, and a use the check cannot place in or out
of a REFUSED class is undecided, a gap in the check that a value-class reader
closes and that the register refuses to hold. So a REFUSED entry with a value
class lands with its reader (`VALUE_CLASSES`, with its refused and accepted
shapes), unless HQ's build alone refuses it or no export uses its keys
(`test_manifest_value_classes.py::KNOWN_GAPS`); ordinary CI holds that before
the lane runs (`proof/ci/__tests__/manifestReaders.test.ts`). A use whose key only HELD-NEW
entries name is held-new: Nova emits an item the manifest says it does not
hold yet, so the entry's disposition or the emitter is wrong, and the register
refuses to hold it too. A HELD-NEW class with a value-class reader takes its
uses wherever its key is named (seventeen classes, `VALUE_CLASSES`): where
such an entry cuts one value of a key an allowing entry also names by that
value's grammar or bound, the reader decides by the use's own value, and a use it
takes is held-new whatever allowing class names the key. Such a reader is
kept to a HELD-NEW entry that shares a key with an allowing entry, one of
whose keys is of a family the extraction reads from an app's source
(`proof/checks/fixtures/source-families.json`, which `test_manifest.py` holds
to the extraction).

What a person saved in HQ (`hq-side.json`) and Nova writes back is the
project space's, not a use of Nova's. An upload carries each UI translation
and add-on at the value saved (`manifest_usage.py::without_carried`), and a
local archive, made for its configuration's project space, writes each saved
runtime UI text into that language's strings and HQ's merge of them into
`default` (`manifest_usage.py::carried_app_strings`, each text as HQ's reader
reads back what HQ's build writes of it). The same key at any other value is
the export's use, held to the entries as every other use is.

An allowing class is a HELD, TARGET-OWNED or INERT entry's. An allowing class
is what its row describes and is never read: it holds the rest of its item's
values, every use no REFUSED class takes, so a value is a use only where a
reader of it reads it (an appearance token only on the elements whose
appearance that reader compares). A REFUSED class refused only because HQ's
build refuses its state is the bar's, which reports every export HQ cannot
build; a use every other class naming its key rules out is the bar's too,
since that class is the one left and the check does not read it. In Nova's own local archives, which runtimes read and no editor does, a
REFUSED class refuses only for what a runtime does: a use a class refused for
how HQ's editors treat the source takes is judged on the app JSON that carries
it, and a use no class takes (what HQ's build adds to the source) needs an
allowing entry like any other. Each standing is its own symptom, named in the
difference's path after the surface key: `/<key>` (no entry names it),
`/<key>/refused/<value class>`, `/<key>/undecided/<value class>`,
`/<key>/held-new` (only HELD-NEW entries name the key) and `/<key>/unheld`
(every entry naming the key rules the use out, none of them the bar's). A REFUSED class whose uses are
two defects' names the part a use is after its class
(`/<key>/refused/<value class>/<part>`,
`manifest_value_classes.py::VARIANTS`): Nova's scaffolding nodes by their
name, apart from the ids a person authors.

Protected custom validation messages are one derived wire class, read from the
artifact after its recorded Core parse and HQ XPath structure are installed.
The classifier requires the expression's outer media choice to name the same
base itext group as an exact empty, irrelevant, readonly sibling input's sole
label. Every translation must carry the finite identity, locale, mode and
ASCII JSON piece forms with their expected payloads and output-form suffixes.
Piece ordinals can be noncontiguous, localized pieces can be blank, media forms
can be absent, and the typed composition can contain any supported XPath.
Its functions and grammar are still classified from the recorded Core parse.
Only owned helper forms lose their unknown-form use; their ordinary generic
`value@form` use remains. A prefix alone, an unrelated group, a raw message,
or any other readonly bind receives the existing refusal. Missing readings
cannot establish ownership.

The export-use rows cite the accepting owners: Core's
`XFormParser.parseTextHandle` registers named forms, `Constraint` evaluates the
message, `FormDef.initEvalContext` selects output-form keys, and
`XPathJsonPropertyFunc` decodes pieces. Vellum's `javaRosa/plugin.js` loads and
writes arbitrary forms, preserves the raw message, and retains the group through
the technical label; `parser.js::parseBindElement` and `writer.js::getBindList`
preserve readonly. HQ's `ItextNodeGroup` equality includes the identity form,
preventing `XForm.normalize_itext` from merging groups while rewriting only
direct base references. The generated inventory, upstream pins and known-defect
register do not change for this classification.

### Parity with Nova's reader

Nova's reader and the manifest check are two classifiers written apart over
one manifest, and parity (`proof/checks/parity.py`) holds them to each other
on every app made in CommCare HQ, wherever the lane's check decides. The
lane's uses are the manifest check's extraction of HQ's source answer to the
unit's `authored` read at A (`manifest_usage.app_json_uses`, each form's XForm
read under `form:<m>.<f>`, each form opened by the entries of the suite HQ
built of A, as the manifest check reads A), each with its standing
(`manifest_usage.standing`). The reader's are the claim log the bundle gives
for the same read (mode `claims`, `serializeClaimLog`): one record a claim,
with its artifact, place, key, entry and standing. The two are joined on the
place where a key's value sits: each use the lane decides needs a record
there naming an entry that names the use's key, with a standing that
projects to the lane's (`PROJECTS`), and every record that names a key is a
use the lane extracted there. Nothing loosens the join: a record that sits
elsewhere is `unclaimed` at the use and `unseen` at the record, and the side
that is wrong is corrected (`proof/checks/fixtures/place-vectors.json` holds
the two place vocabularies alike). A use the lane does not decide (an
`undecided` one, a `held` use of a key a HELD-NEW entry shares with no
value-class reader, a use of a `parser:` key or of standing `source`) is
counted by key in the check's evidence (`undecided`). A difference is
`claims@A` at `/<key>/<unclaimed|entry|standing|unseen>`, the place in `at`,
and no register entry may hold one. `proof/matrix/test_retained.py` joins each
variant's added uses to its claim log with the same two functions
(`added_uses`, `join`).

An appearance is joined once, on its inventory row. The inventory sorts an
appearance by its whole value, on the control it stands on, into exactly one
row (a single word a runtime reads under that word's row, several words under
the multi-token row, a per-row count, a case variant and so on), while the
manifest check makes a use of the attribute's own key at every appearance and
one of each token a runtime reads in it, which no single record can name. So
parity puts each appearance attribute in its row with the lane's own
classifier (`proof/checks/appearance_rows.py::row_of`), written from each
row's predicate in `lib/commcare/surface/entries/questions.json` and the
upstream readers it names (Web Apps' `form_ui.js::getMatchingStyles` and
`entries.js::getEntry`, Android's `WidgetFactory.java` and `TriggerWidget`,
Core's `isHostWithAppearance` and `collapseRepeatGroups`) and the lane's own
value-class readers, never ported from Nova's reader, and needs the reader's
record there under that row with the row's standing. The per-token uses stay
the manifest and sensitivity checks' evidence of each runtime's reading. An
appearance the classifier does not decide is listed by place and value in the
check's evidence (`undecidedAppearances`), and
`proof/checks/test_appearance_rows.py` fails where a retained base exhibits one.

### Configuration sensitivity

Collection and aggregate audits share `proof/checks/eligibility.py`. Migration
witnesses intentionally run no sensitivity check. The queue carries each
corpus document's source in `corpusSources`, including cached documents and
parents of configuration pieces, so its audit uses the same eligibility as
the emitted corpus. An absent or incomplete inventory fails closed; for an
older archived queue, name its emitted corpus with `--corpus` instead of
`--queue`. Sampled and selected queues cannot establish whole-corpus effects,
and a cached eligible document still needs fresh evidence for this audit.

Each document's A is built again once for each gate HQ read while building it,
with that gate flipped and everything else as it was: each feature flag HQ
read, and each project-space setting it read (CommTrack, sync cases on form
entry, the flat location fixture). Every difference from the plain build must
be named in that gate entry's `effects` (an artifact and a structural path,
the register's vocabulary) or fall in a register class
(`proof/checks/sensitivity.py`). A flip to a configuration Nova's publish
refuses is still built, since a gate's effects are what HQ's build changes,
and its differences are held to the gate's effects alone. The flips are built,
never run: no session runs over a flipped build.

```bash
python3 -m proof.checks.sensitivity effects <output>/blocks/* --corpus <corpus>
```

writes every gate entry's effects (into
`lib/commcare/surface/entries/gates.json`, or the file `--out` names) from the
evidence of one whole run over a whole corpus, for review in the pull request
that changes them. It reads only each named block directory's
`checks/sensitivity/`, and a group the queue cached runs nowhere and writes
none, so the run must be one in which every corpus document's group ran. The
writer holds the evidence to that itself: where a document of the corpus is
missing, or two runs both wrote one, it writes nothing and names them, so
handing it a run that is not whole costs nothing. Name every block of the run
(of every shard), and the corpus it read.

**When a pull request writes them again.** When its sensitivity check fails
on a difference a flipped gate made that the gate's effects do not name, and
when it adds or removes a gate entry. Under a flip Nova's publish refuses,
the check's message says to write the effects again; under one it accepts,
the difference is first refused as one no register entry names, its artifact
ending `@<the gate>` (`suite.xml@toggle/...`). A pin move, an emission change
that reaches a part of the build a gate changes, and a new document are what
bring one. No check of one document fails for an effect no flip shows any
longer, since a check sees only that its own differences are named; the
weekly's whole fresh run does. It holds the file to its own flips both ways
(`python3 -m proof.checks.sensitivity held`, in `proof-audit.yml`'s lane
without the readers, which observes every document): each effect the file
names that no flip showed, each a flip showed that the file lacks, an
effects list on a gate no flip measured and a file that is not the writer's
bytes each fail it by name, and the week's issue lists them with the lines
that write the effects again from that run. So a stale effect, which would
let its class of difference pass if it came back, lasts a week at most.

**From which run.** With no cap on the pull request lane, a pull request's
own CI run is whole whenever none of its documents was read from the store:

- **The change moved every document's key**: the observation's code (most of
  `proof/`, and `gates.json` itself, which the observation partition holds),
  the image, a judge's file (every document judged again from its records),
  or an emission change that reached every document. Write the effects from
  that run's artifacts: each shard's output (`proof-out-<attempt>-<shard>`,
  kept fourteen days) and the corpus it read (`proof-corpus-<attempt>.tar.zst`,
  kept fourteen days). After expiry, emitting the corpus again at the same commit
  lists the same documents:

  ```bash
  gh run download <run id> --pattern 'proof-out-*' --dir <outputs>
  node --conditions=react-server --import ./proof/corpus/entropy.mts --import tsx proof/corpus/emit.ts --out <corpus>
  python3 -m proof.checks.sensitivity effects <outputs>/proof-out-*/blocks/* --corpus <corpus>
  ```

- **The change moved only some documents' keys**: the run read the others
  from the store, their evidence is not in its blocks, and the writer refuses
  it. Run the lane whole on the branch: dispatch CI with `proof_fresh` (`gh
  workflow run ci.yml --ref <branch> -f proof_fresh=true`), which queues
  every group fresh, reads nothing from the store and keeps nothing (about
  thirteen minutes, "Timings and what the lane is expected to take"), then
  write the effects from that run's artifacts as above. Where CI is not to
  be used, the same on a machine with Docker and no `PROOF_STORE`, about four
  worker-hours, since a document is observed whole whichever check asks:

  ```bash
  PROOF_READERS=0 npm run proof -- --workers <n> proof/checks/test_sensitivity.py
  python3 -m proof.checks.sensitivity effects .proof/out/blocks/*
  ```

The readers change nothing here: the flips are built, never run, so a run
without them writes the same evidence. A run whose sensitivity check failed
is a run to write from, since the check writes its evidence before it fails.
The push that carries the new effects changes `gates.json`, which the
observation's fingerprint names, so its CI run observes every document again
and holds each to the effects as written.

### Proofs 1 to 6

1. **Identity** (`proof/checks/proof1.py`). Every identity in the research's
   "External identity" table is equal between A and B, and, after an edit
   batch, for every entity outside the batch's footprint: the app id, each
   module's and form's `unique_id`, each form's `xmlns`, session endpoint ids,
   the session datum ids form logic reads, every answer leaf's data path and
   repeat, question order (the order of the questions both hold, one
   difference at `/order` naming both orders) and type class, select values, case block positions,
   `case_references_data`, case types, properties and index identifiers,
   each lookup table by its tag (its id and description, its fields and their
   properties, its row attributes, and each row in the table's order with its
   id, attributes and owners), location type codes, worker-data slugs, media
   paths, language codes, and menu and form order. On the local path, two
   `.ccz` exports of one document carry the same form `xmlns` and profile
   `uniqueid`, and a version no lower than the first. Only a difference
   `proof/identity-moves.json` names is accepted, or, on a document whose
   saves in HQ are brought in, one a change its review lists for the next
   publish names ("Changes a review lists for the next publish").
2. **Build equivalence** (`proof/checks/proof2.py`). `build(A)` against the
   build of B after B's module and form ids and `xmlns` are mapped to A's by
   position, so identity is judged once, by proof 1: both `validate_app()`
   results and every file every `create_all_files()` writes, each parsed by
   its comparator (one that has none refuses the file), after the spelling
   rules. A form's or resource's version may differ only where its content
   does. A form's content is its bytes as HQ built them, its data node's
   `version` value aside (`proof/checks/compare/versions.py::form_content`),
   because HQ hashes the bytes: one tree in two layouts, as a save in HQ's
   form builder lays it out, is two contents. A build profile's build is the
   app's kept to the profile's languages, so a difference its file shows as
   the main build's same file does is reported once, on the main build.
3. **Behavioral equivalence** (`proof/checks/proof3.py`). The Core runner's
   scripted sessions, derived once on `build(A)` (every menu command, every
   reachable form with the first case of each list), replay over the
   document's case database on Nova's local archive always, and on B's aligned
   build wherever proof 2 still finds a difference. Each configuration's A is
   compared with that configuration's own local archive ("The layout on
   disk"). The traces are compared, a case list's rows by the case each
   selects, a form's events by where Core stepped to each (the event's kind
   and instance path, a repeat's prompts by their order at one place), so a
   question one side alone shows is one difference and moves no other, and
   their order is one difference (`/runs/*/trace/*/events/order()`), a
   search's `_xpath_query` values as a multiset, since HQ's case search adds
   each as one more filter in no order (`compare/trace.py::queries_as_multisets`;
   a suite query's `_xpath_query` data are keyed by their `ref` alike,
   `data[@key=_xpath_query][@ref=*]`), a
   submission's version between A's and B's builds under proof 2's
   version clause, and across the two paths as each path's own counter: HQ's
   form version on HQ's build and the document's sequence in the local
   archive, so the local archive's form version is read as the one `build(A)`
   carries for the same suite entry, as its form `xmlns` is, wherever it is
   the version that archive's own form declares. HQ's case processing of
   every submission is compared too, read as HQ applies it (case by case,
   each case's blocks where the form holds them, a block with an empty case id
   by the action HQ applies it at), and so is each language's app strings as
   Core reads them (over the default file's). What HQ holds that the local
   archive cannot carry and its download says so is held both ways as the
   statement holding: a profile setting a person saved in HQ outside the kept
   ones (`hq-side.json`), and on an app made in HQ each Android logo its
   stored `logo_refs` holds, whose `brand-banner-*` property HQ's trace holds
   forced at the logo's path and the archive's profile lacks
   (`proof3.py::stated_android_logos`, `kept_android_logos_absent`). Formplayer's sessions are compared
   the same way, each state served to it by HQ's own views ("Served
   states"): Nova's local archive against A always, and B's aligned build
   against A wherever proof 2 still finds a difference, with the Web Apps
   client's screens on it; and every request HQ's views refuse while
   Formplayer walks A is a difference of its own. For a Connect app, HQ
   forwards each state's submissions to one opportunity in CommCare Connect
   ("Connect in the unit"), and what Connect made of them is compared the
   same way: the local archive's and B's against A's, and what stands on
   its own at A (a payload Connect did not take, a visit rejected for the
   task its own form completes).
4. **HQ editability** (`proof/checks/proof4.py`). Over B and over B-edit,
   under each configuration: every app-manager section HQ offers is saved the
   way a person saves it without changing a value (app settings, add-ons, UI
   translations; each module's settings, case list with its case search, and
   case detail; each form's settings, case management and user properties),
   and every form is opened and saved twice in HQ's vendored Vellum, the
   second time over what the first left. Each save is made in a fork of B and
   judged against B (the second Vellum save against the first's result): the
   editor's own report, the stored app, then, where the stored app changed,
   its build against B's as proof 2 compares builds, and, where that still
   differs, its sessions against B's as proof 3 compares them. Where the
   build differs, or what HQ's Web Apps page hands the client of the app
   does, the saved app is served too, and Formplayer's sessions and the
   client's screens on it are compared with B's, and for a Connect app so
   is what Connect made of its submissions. So a change shows as a build
   failure, a build difference or a behavior difference, in Core, in
   Formplayer, in the client or in Connect. For a Connect app, what Connect
   makes of B's and of B-edit's own submissions is also held to the
   opportunity it made from A: a payload it no longer takes, and a Connect
   id that moved under it.
5. **Locality** (`proof/checks/proof5.py`). After an edit batch, every entity
   outside its footprint keeps the canonical digest of its emitted wire: its
   module or form JSON and XForm source in the upload, and its form, suite
   part and app strings in the local archive, each suite element placed by
   Core's parse of the archive. A suite element no runtime reads (no menu,
   endpoint, datum or stack step reaches it) is its entity's where the other
   archive names the same element and an entity at that position owns it; a
   detail is otherwise the module's whose one menu its name declares (Nova
   names a module's details `<menu>_<case|search>_<short|long>` and emits
   them whether or not a datum reads them, as for a case list where no form
   selects a case), with the search its action opens; an element is a
   module's where the other archive lacks it and that module alone (a module
   the edit removed or added: its elements leave and arrive with it); any
   other is compared as one record with its own names read out, inside the
   footprint where the footprint reaches the app or holds every module.
   The footprint (`proof/corpus/footprint.ts`) is the entities the batch's
   mutations touch, every entity the reference index says reads one of them,
   and every entity whose wire Nova derives from what the batch edits. A local
   form is compared without its data node's `version`, which is the
   document's sequence and so moves with every edit; the intent check
   `local_archive_versions` holds it.
6. **The fixed point** (`proof/checks/proof6.py`). Nova reads back from
   CommCare HQ the document that made what HQ serves. The unit reads each
   state through HQ's API in a fork, as Nova's own reading reads an app
   (`proof/observe/unit.py::_Unit.api_reads`, the records' `apiReads`, by
   label: `published`, `authored` or `saved`), and the judge hands those
   answers to Nova's reader, the bundle the corpus carries
   (`proof/checks/readerbundle.py`, one Node process a document). For a
   Nova-born document, `read(served(D)) = canonDocument(D)` at A, and
   `read(served(D′)) = canonDocument(D′)` at B-edit where the document
   carries an edit and no `hq-side.json`; for a migration witness the same
   at B; for a document whose republish brings a person's saves in, the read
   at B against the document the bring-in gave, and none at A, which serves
   the document before the saves while `document.json` is the one the
   bring-in gave; for an app made in HQ,
   `read(A) = D` under the declaration it was read under, `read(served(D)) =
   D` at B with no canonical form applied to D (it is in the reader's image),
   and `read(served(D′)) = canonDocument(D′)` at B-edit. Where a republish
   runs Nova's review of a person's saves (`brings-in` or `records`), HQ's own
   answer after the same saves (the `saved` read at A) must read as the review
   read the capture's peer (`broughtIn.reading`, `saved_requests`), with
   `canon`, each path of HQ's media map named by the asset whose bytes HQ
   served there (the `saved` read's media reads, `servedMedia`,
   `proof/reader/laneReading.ts::servedFiles`), never by a path the review
   recorded; the ids HQ mints for a menu or form a person adds are not
   modeled, so a row of the review's identity naming ids HQ's source does not
   hold is HQ's entity at that position (`aligned_identity`). `canonDocument`
   is the reader's one closed list (`lib/commcare/reader/canon.ts::CANONICALIZATIONS`),
   each row proven there to print the same bytes; the lane keeps no second
   list. Every read back is told the document's own case types and language
   codes, as production's re-read of an app Nova holds is, and the overlay
   keys the publish of Nova's that left the state wrote
   (`<import>.ownership.json`, `publish_ownership`; nothing for an A HQ
   made), as production's re-read is told its baseline's, so a Search
   indexing key that publish left unwritten, as it does in a project space
   without `CUSTOM_PROPERTIES` (`minimum`), reads as the document's own
   Search result mode (`lib/commcare/reader/searchResultMode.ts`). It names a file
   by the asset the document's media give the path it was published at, a
   built-in icon at its content path among them, where two assets of the
   document's media went to one path the first of them, as one Project keeps
   one asset a file (`proof/reader/laneReading.ts::publishedFiles`), but the
   `saved` read, which names it by the bytes HQ served. A
   difference is `document@<state>`, the reading gave another
   document, at the differing entity's place and slot with every UUID and
   position `*` (kept in `at`), with the two documents' values there as its
   `before` and `after`, or `reading@<state>`: the reading is an
   account (`/<finding code>`), a recorded media read whose bytes are not the
   document's own file (`/media/sha256`), or a state with no reads
   (`/no-reads`); a base whose first reading does not offer the declaration
   it was read under is `document@A` `/appSettings/runsOnlyOn`. A bundle that
   exits non-zero or runs past its deadline fails the test by name. No
   register entry holds a difference of proof 6.

   What proof 6 does not hold: a consistent misreading, which prints back to
   itself and so reads back to the same document. One base is held to a
   document a person wrote from what its builder authors (`hq-plain`,
   `proof/matrix/hand/hq-plain/document.ts`, compared by external key in
   `proof/corpus/__tests__/hqAuthored.test.ts`), and parity holds the reader's
   claims to the lane's own classifier ("Parity with Nova's reader"); a
   `saved` read is a person's save and no export of Nova's, so no fixed point
   is claimed of it. Outside the lane the fixed point is held more cheaply
   and narrowly by `lib/commcare/reader/__tests__/bases.retained.test.ts`
   over every retained base and by the reader's own read-back suites.

A few of the reports a check makes are no part of Nova's export: a reader
makes the same report of an app made in HQ's own pages, and nothing Nova can
spell removes it. Each is a member of the closed set
`proof/checks/hq_own_reports.py::HQ_OWN_REPORTS` ("Spelling rules and the
registers"), and the check that makes it asks the set. Proof 4's report of a
Vellum save leaves out the alert "This registration form is missing a case
name" on a follow-up form that opens one child case outside a repeat
(`registration_alert_child_case`, finding 50), and its warning that a question's ID "may cause problems with form parsing" on a question named `script`, or `registration` in an app whose Web Apps setting is off, whose answer workers submit and HQ keeps (`vellum_reserved_question_name`, defect 70); proof 1's Android comparison
leaves out home's failure to reopen a form whose stored session ends at
grouped tiles' empty `<case datum>_parent_ids` datum (`android_grouped_tile_reopen`,
finding 67); and the Connect judge leaves out of B-edit's report what Connect
does with a block the edit renamed under the opportunity
(`connect_block_renamed`, "Connect in the unit"); and proof 4 leaves out of
the app settings page's save, on a document made in HQ, each of the fifteen
settings Nova seeds that the page writes where the stored app held no value
for it, which is every one of them on such an app that no person saved the
page of, since Nova's publish over an app it brought in seeds none
(`settings_page_writes_unset_settings`). The added value must match the default HQ's
editor posted. Each built profile and Core's installed setter must also match
the value and whether HQ forced it. On an app Nova made, which holds
all fifteen, a setting the save adds stays reported: Nova's publish left it
out (finding 40). Android also reads an unset setting differently from the
explicit default HQ's page writes for multimedia validation, GPS accuracy and
fuzzy search. On update, that save can replace the worker's text-to-speech
and automatic-update preferences. The device reports count as HQ's own only
when the original HQ app and Nova's publish both left the setting absent,
the page wrote its exact default, and Android reported the transition its
own release control reproduced. An installed fuzzy-search result also requires Android's
forced-on and forced-off results to agree across builds for that list, with
each install matching its own setting.

### Spelling rules and the registers

A spelling rule erases one difference in how an artifact is spelled that no
reader of it depends on, and tests prove that by running both spellings on
every one of those readers: HQ's build, Core, Formplayer, the Web Apps
client, Connect and CommCare Android ("Spelling rules", below). Every other
difference is a symptom: it is held by an entry of the known-defect register
or it fails the lane ("The registers", below).

What HQ, CommCare or Connect does itself is neither. A report a reader makes
of an app HQ's own pages made, with no Nova bytes in it, is no symptom of
Nova's export. Each such report is a member of `HQ_OWN_REPORTS`
(`proof/checks/hq_own_reports.py`): the artifacts and the structural paths of
the reports it names, and the condition under which a report it names is the
reader's own, read from what the check holds of the state. A check asks the
set for each report it makes at a member's path and leaves the report out
only where that member names it and its condition holds; no check carries a
condition of its own. The set is closed and proven, as the spelling rules
are: every member names the lane test module that proves it, which holds
`test_<member id>` and runs the reader's own code over an app made in HQ's
own pages, with no Nova export, to the same report, and
`proof/checks/test_hq_own_reports.py` fails on a member with no proof and on
a proof module (`test_hq_own_*.py`) no member names. A proof whose reader is
served is marked as that reader's and runs where it runs, so the pull
request lane leaves it to the nightly. The members:

| Member | The check that asks | Its proof |
| --- | --- | --- |
| `registration_alert_child_case` (finding 50) | proof 4, Vellum's pre-save alerts | `proof/editors/test_hq_own_registration_alert.py` |
| `android_grouped_tile_reopen` (finding 67) | proof 1, Android's reopen of an incomplete form | `proof/android/test_hq_own_grouped_tile_reopen.py` |
| `connect_block_renamed` (defect 15's Connect ids) | the Connect judge's report of B-edit beyond A | `proof/connect/test_hq_own_rename.py` |
| `settings_page_writes_unset_settings` | proof 4, the app settings page's stored app, built profiles and Core's reading of the profile | `proof/editors/test_hq_own_settings_page.py` |
| `android_settings_page_writes_unset_settings` | proof 4, Android’s reading of HQ’s first settings save and the worker’s update | `proof/android/test_hq_own_settings_page.py` |

To add one, settle at source that an app made in HQ's own pages meets the
report, write its proof, add the member with the narrowest condition that
holds, have the check that makes the report ask the set, and record it under
"What HQ does itself" in `docs/research/2026-09-26-hq-round-trip/harness-findings.md`.
A pin at which the reader no longer makes the report fails the member's
proof, and the member leaves the set in that pin's pull request.

### First-publish changes

Nova's first publish over an app it brought in from CommCare HQ changes some
things there on purpose, and tells the person which before it sends anything
(`lib/deployment/reading/firstPublishChanges.ts::FIRST_PUBLISH_CHANGES`). On
every app made in HQ the lane holds that list both ways
(`proof/checks/changes.py`), over `proof/first-publish-changes.json`: one
object a change, in the typed register's order, each with the kinds of place
it stands at (`placeKinds`) and the rows of the differences the change allows,
in the lane's own vocabulary, since a shard holds no TypeScript. An entry
applies on a document where its `first-publish.json`
(`{"changes": [{"id", "places"}]}`) lists it, which the emission writes from
the reading under the declaration it was read under: the changes Nova's
review would tell the person this app's first publish makes, each with the
places it stands at on this app.

Each configuration judges its native differences against the worker sessions and archives that produced them.
A changed native field must resolve to the same place on both sides. Formplayer identifies a question by its
form's namespace in the installed suite and its binding in the returned tree. Android records the form command
and question reference. For a blank caption that the first publish fills, the original app's source must give an
empty label in the worker's language and the displayed replacement in its first language. A review of later HQ
edits uses the source read after the person's saves. An unresolved slot or unavailable source leaves the native
text difference visible.

When a person chooses to split a date-and-time question, the installed form must link the reviewed question
to the two new inputs through its hidden join. Android compares the original widget with the date and time
widgets and checks every following screen. Web Apps compares the fields the worker saw and their answers
on desktop, small screens and in App Preview. Formplayer follows the index change through later questions,
repeats, answers and resends, and checks the joined instant in the submission HQ received. A change to a
neighboring question, an unexpected answer or a different joined time remains visible. An added hidden
validation node in a Formplayer instance must belong to the reviewed question and carry the count or
protected message its installed validation produces. When that hidden carrier shifts a trigger's form
index by one, the lane verifies that Web Apps still submits the same trigger with the answer `OK` at its new index.

A row says what a change may change; a place says where. A place is a JSON
Pointer over one tree of the app by position
(`lib/deployment/reading/firstPublishPlaces.ts`): `/app/<key>`,
`/menu/<m>/<key>`, `/form/<m>.<f>/<key>`, a form's XForm under
`/form/<m>.<f>/xform` (`xform/data/...` a node of its data, `xform/title`,
`xform/**/:itext` its texts under any node), `/case/<type>/<property>`; the
empty pointer is the whole app, the place of `forms-and-settings-rewritten`
alone, the one entry whose `placeKinds` is `["app-wide"]`. Each difference is
located in the same tree (`changes.locate`: a stored-app difference by its
pointer and, in a form, by the part and node `proof/checks/xform_parts.py`
names; proof 1's by its form and question or case type and property; proofs
2 and 3 through what the document's records say of where each stands,
`changes.Sites`: a build element by the positional id in CommCare's own
vocabulary its pointer carries, a suite menu's, detail's or command's, an app
string's key,
or, named only by position, by what the builds hold there, and a sort-only
element's header, whose key's number is no column's, at the sort element by
what the stored apps hold (`proof2.header_sites`); a session's step
by the form or menu its run's script opened, a menu's choice by what it
opens, a case by its type; whatever no record places stands nowhere, where
only the change that stands everywhere stands). A text HQ's build writes from
two names stands at both (`changes.locations`: a form's suite descriptor at
its form's name and its menu's, and the profile's `name` and the
`homescreen.title` string at the app's name). A
change holds a difference where a row of it names the difference's class and
one of its places stands at the difference's location or above it; of those,
the change whose place there names the most steps alike sees it
(`changes.exactness`; two at one node both see it), so
`forms-and-settings-rewritten` sees only what no other change's place holds.
A difference of a change's class at another form or another node is not that
change's. The loader refuses an entry that declares no kind of place of its
own, and the emission an applying change that names no place
(`firstPublishChanges.ts::firstPublishChangePlaces`): either could never be
seen apart.

Formplayer identifies a root menu choice by its index and displayed text.
To place a trimmed name, proof 3 checks the complete list of choices in
the requested language against the suite's menu-name resources and the
command ids Core actually offered. Both builds must identify the same menu,
and the new label must equal the old label with the exact end characters
removed by Nova's reader (`proof/checks/formplayer_menus.py`).

For a child case created inside a repeat, Core’s submission and HQ’s processed
block can both show the same first-publish change to its name. The judge
follows the child-case action in the reviewed HQ source to its repeat, case
type and name field. Each installed form must open under the same command
and bind that child’s name to the original field on A and its checked
sibling after publish. It compares the raw text, repeat occurrence and case ID
on both sides. For a processed block, the ID, block path, type and name must
also agree with the submission. Only removal of boundary characters by
Java `String.trim()` can match the declared field. The pre-fix
`case-capture-repeat` control still exhibits defect 33 on its original builds
(`proof/checks/repeated_case_names.py`).

- A `source` row is one of the entry's paths in the typed register, a JSON
  Pointer over HQ's stored app (`*` for a position or an app's own key), that
  covers everything under it. It matches a difference of the stored-app
  comparison (`proof/checks/source.py`: A's stored app against B's, as HQ's
  source read serves each, with every form's re-minted `unique_id` compared
  as the position it names and `last_modified` left out) whose pointer it
  covers. A form's source is compared by its parts, each under the data
  node it is about (`/_attachments/*/data/*/:bind/@calculate` at
  `/_attachments/form:0.1.xml/data/visit/when/:bind/@calculate`; an itext
  text by what reads it, so one Nova keeps under another id is no
  difference), as its readers read it: no whitespace that stands only
  between elements or that Core drops inside a text, attributes in name
  order, an output's `vellum:value` a part of its own beside its text, an
  order holding only what both forms hold, a translation in a language the
  app does not hold one part (`/:unlisted-translation/<lang>`), an itemset by
  its attributes and references, the form builder's escaped copies of an
  attribute as one class (`@vellum:vellum__*`), a slot's expression
  under `:respelled` where both texts are one expression to Core's parser
  (`proof/checks/xpath_tree.py`; a path from `current()` only outside a
  predicate, where Core reads it against the slot's node), so a changed
  expression stands at the slot itself, and a bind's `xsd:string` the after
  form adds to a select's or an unasked node's bind under `:implied-string`,
  any other type change staying at `@type`. A language's strings only one app
  holds are compared key by key.
  A `source` difference at a place the reader's claim log holds as
  inert, or under one, is matched by `forms-and-settings-rewritten`
  (`parity.claim_places_of`, `changes.inert_holds`), but not where the log
  holds a claim of another standing at that inert place or under it on the
  difference's branch. A record that stands at a key above the value it
  reads (a language's key at `/translations`, where parity's join reads it)
  also names that value (`at`), which is the place the allowance reads. A media path the
  document holds is compared apart, at `/multimedia_map/*/held`, and so is a
  case list column's `field` that differs where the column is not calculated
  on both sides (which property it shows), at
  `/modules/*/case_details/<detail>/columns/*/held`; no row matches either,
  however wide, the inert allowance holds neither, and the register refuses
  a row that names one (`changes.held`), so a change there always fails the
  base. A calculated column's expression is reported at its own `field`. The comparison applies no
  spelling rule: a rule is proven on HQ's builds and the readers it names,
  while a person reads the stored app on HQ's own pages, which tell
  rule-equal spellings apart (the form summary's comparison of two
  versions, `proof/rules/form_filter_blank.py`), so every stored difference
  is one an entry names.
- A `proof1`, `proof2` or `proof3` row names a class as a known-defect entry
  does: the check, the artifact, the exact structural path and, where it
  names one, the kind. It is written from a base's own evidence, never by
  typing a path: `python3 -m proof.checks.changes rows <output> <base>` prints,
  for each difference of the base no applying change holds at its places,
  the row that names its class and the changes whose places stand most
  exactly where it is (`{"row", "at"}`, proofs 2 and 3 located by the sites
  the run's `changes` check wrote); write the row under the change `at`
  names where that change's sentence describes the difference.
  `forms-and-settings-rewritten` names a form's source only by part classes
  written so (`/_attachments/*/data/*/:bind/@vellum:nodeset`): the loader
  refuses it a row over a form's whole source, so a question no change
  touches is never held there, and the register types each part class with
  the function of Nova's builder that writes it again on every first publish
  (`firstPublishChanges.ts::RESPELLED_FORM_PARTS`, which the Vitest holds
  the file's part rows to). The `changes` check writes beside its
  differences everything the judge read (`changes.evidence`: the places, the
  claims, the sites, the readers, every difference of the four checks), so
  the command reads one run's output or a directory holding a sharded run's
  outputs, and `python3 -m proof.checks.changes replay <output> <base>`
  makes the judgment again with the tree's register and judge, counting what
  is held, undeclared, unsaid and unseen.

Only proofs 1 to 3 and the stored-app comparison ask the register
(`changes.declared`, before `cases.hold`), and only on a document made in HQ
and on one whose saves in HQ are brought in, where the changes its review lists
for the next publish apply ("Changes a review lists for the next publish");
a difference no applying row matches is held to the spelling rules and the
known-defect register like any other. The judge
(`proof/checks/test_first_publish_changes.py`) holds three things over the
differences of all four on every base: nothing changed that Nova's review
would not have said (`/<id>/unsaid`, once for a difference no applying change
holds at its places, of the one entry that names it as its own where that
entry does not apply: of the matching rows no other entry shares, the most
exact are that entry's alone, `changes.naming`; a class several entries share
names none, and the check that reports the difference says it); nothing it
would say failed to show (`/<id>/unseen`, an applying entry that sees no
difference at its places, even while `forms-and-settings-rewritten` sees its
form, but where every row
of it names a served reader's artifact and the run observes no served
reader, which leaves it to the run that does); and a behavior difference
(`proof3`) matched only by a `proof3` row. `test_first_publish_changes_controls.py`
holds the three over planted evidence in both profiles, over registers whose
rows overlap, and each place reader over a planted trace and build. One thing
stays wide, named: a list's header and a search's request name no column and
no Search field, so they stand at the list or the search. The known-defect
register takes no entry naming `proof6`, `parity`, `source` or `changes`
(`proof/checks/registers.py` refuses one): a difference of theirs means
Nova's reader, its manifest, the review's list or the register's rows are
wrong, and it is fixed where it is found. A run whose documents hold no app
made in HQ (a sample, documents named by hand, a self-test's private corpus)
collects no item of the stored-app comparison, the judge or parity.

### Every walk reaches its end

Proofs 3 and 4 compare two states' walks, so a run that ends early on both
sides alike passes with the rest of it unseen. The `stops` check reads each
walk on its own (`proof/checks/stops.py`, one item per document and per
control): on every
state a document's unit serves as a baseline (A, and proof 4's B and
B-edit), each run of Formplayer's walk ends where the app ends it, and the
Web Apps client follows it in App Preview and, when the release is available
to the worker, on desktop and phone. For a source app with Web Apps off,
both worker windows show the home and establish the release's absence. A
first publish that enables it must show the named release and complete the
new worker walks. A run that ends anywhere else is a stop, and
`proof/walk-stops.json` holds every stop by name with the reason the reader
ends there, strict both ways ("Walk stops", below).

### What the lane does not observe

What the lane observes is bounded by what Nova emits: a behavior that
depends on nothing in Nova's app is outside it, because no export can change
it and no symptom of an export can show in it. A worker's sign-in form, a
web user signing in as a worker, and the notifications Connect sends a worker
through ConnectID are such behaviors. The lane passes through the first two
where a walk needs them (every person signs in through HQ's own sign-in
form, and App Preview's admin logs in as the worker through the client's own
Log in as), and holds no claim about them; ConnectID is not in the lane, and
each notification task Connect queues runs up to that request, which is
recorded and fails as a connection that could not be made. Everything that
depends on Nova's export is observed; which paths, cases and languages each
reader's walk takes of an app, and where a walk ends, is told where the
reader is ("How the lane observes", below).

### Claims held outside a document's checks

A configuration Nova's publish refuses is not checked (decision 19): each
document's configurations hold the flags and case search Nova's publish
requires for it, so a symptom that shows only where Nova refuses to publish
reaches no one and is not a defect. Configuration
sensitivity alone still builds a flip into such a configuration, since a
gate's effects are what HQ's build changes wherever that is, and holds its
differences to the gate's effects, never to the register.

The lane's accepted seams each stand for a state production can be in, and
`proof/CLAUDE.md` gives each its reason. A restore hands a worker's cases, and
HQ's lookup table resource lists its tables, in the order of their ids
(`proof/formplayer/hq.py::cases_in_id_order`,
`proof/hq/operations.py::lookup_tables_in_id_order`; HQ asks its database for
no order, so every fixed order is one production gives); a page's repeating
timers of 10 s or more and Elasticsearch's own refresh timer are held; the
Connect opportunity's own rows (its worker, payment unit, claim and assigned
tasks) are made with Connect's own factories; and Connect's source is fetched
at its pin when a run starts.

These claims are held by a test of their own, or by a document and check
named here, rather than by every document's checks:

| What | Held by | What it shows |
| --- | --- | --- |
| Case property reads | `proof/editors/test_case_property_reads.py` | Core, Web Apps and Android select the same member after HQ editor saves and two Nova publishes. A Case Management preload and a calculation read `aΩprobe`, then another property already on that case. An independent calculation still reads the original value. The test checks missing values, case list filtering and the separate names HQ accepts in a preload, a calculation and a form display condition. |
| Defect 4's add-ons | `proof/views/test_add_ons.py` | an add-on a person turned on in HQ (Menu Mode, over `targeted-hq-side-state`) is offered by HQ's module page after their save, and still offered after Nova's next publish |
| Finding 56 in every device zone | the `expression` native family ("Native proofs") | the lane's documents run every runtime in UTC (`proof/core/client.py::JVM_OPTIONS`, `proof/formplayer/webapps.py::TIMEZONE`, the container's `TZ`), so a comparison that depends on the reader's zone is held in four device zones and three Formplayer setups, each a JVM of its own, with values written in two further zones, and Nova's lowered comparison orders and compares by instant in each of them |
| Finding 75's HQ half | the `csql` family's `datetime-equality` scenario | no lane check compares what HQ's search finds with Nova's meaning (`csql@A` is a refusal check, and proof 3 compares the readers with each other), so HQ's case search over cases its receiver saved returns the expected ids for `=`, `!=` and `in` on a date and time, as Postgres does |
| Defect 5's "Upgrade Required" answer | `proof/views/test_lookup_upload.py`, and `proof/views/__tests__/lookupUploadAnswer.test.ts` for Nova's side | without the Lookup Tables privilege, HQ's upload API answers Nova's own push with its HTML upgrade page and HTTP status 200, and writes no table; handed an answer of that status and type, Nova's own client reports that nothing landed and that the plan lacks Lookup Tables (`upgradeRequired`) |
| Defect 5's 32-character tag | `proof/views/test_lookup_upload.py` | HQ's upload takes a 32-character tag and answers a 33-character one with a 500 (a database error; it checks no length) |
| A table CommCare HQ manages, left out of Nova's workbook | `proof/views/test_lookup_upload.py::test_a_replacing_upload_leaves_an_unnamed_table_alone` | HQ's upload with "replace" on, as Nova's push sends it, replaces only the tables its workbook names: another table of the project space keeps its id, its definition and every row under its own id, while the named table loses the row the workbook no longer holds |
| Defect 12's inline search, multi-select lists and `exclude` | `proof/views/test_case_list_offers.py` | HQ stores each without `CASE_SEARCH_ADVANCED`, its Case List page holds the control for each only under the flag, and Nova's publish asks for the flag before it sends any of them |
| Defect 14's `both_fixtures` | `proof/views/test_location_fixture.py` | every app Nova publishes carries `project_default`, so a device's restore and Web Apps' agree: both hold the places where the project space syncs its flat list and neither does where it does not, and on a plan without Locations neither does; `both_fixtures`, written into the stored app, still gives a device the list whatever the project space says while Web Apps follows the project space (finding 69); HQ's Location Fixture page answers 404 without `HIERARCHICAL_LOCATION_FIXTURE` and, with it, turns the list off and on |
| "20, CommTrack" | `proof/targeted/__tests__/unproducedInputs.test.ts`; the control `targeted-supply-point-read`, the manifest check and proof 4 | Nova's parser refuses the session's `supply_point_id` as an unknown datum, which no menu of a Nova app supplies, and a read of a datum the form's entry declares is admitted (finding 68) |
| Defect 20's `product_id` datum | `proof/targeted/__tests__/publishChecks.test.ts` | HQ adds it to an advanced module's case list menu item, and only where CommCare Supply is on (`suite_xml/sections/entries.py::EntriesHelper.entry_for_module`), so Nova's publish asks the person to confirm CommCare Supply off (`commtrack-off`) for an app with such a menu item |
| Defect 12's `VIEW_FORM_ATTACHMENT` | `proof/views/test_form_attachment.py` | a link write's file, submitted by a worker through HQ's receiver, is served by HQ's attachment view to the worker only under the flag, to an administrator either way, and to a web user without Submission History only under the flag |
| Defect 14's logos on a linked app | `proof/views/test_linked_logos.py` | Nova writes no `logo_refs`, and HQ's own Copy Application view links the app as Nova publishes it; written into the stored app, an entry whose only key is `path` makes the copy fail (`LinkedApplication.reapply_overrides` reads its media object), and the copy succeeds again after the update Nova sends over that entry and over the record HQ's own uploader leaves in that slot |
| Defect 30's export column | `proof/views/test_exports.py` | HQ's own form export of a walked submission, made from the app's builds and the forms index, holds a `nova_count_<repeat>` column the document does not author, holding the count |
| Defect 24's export columns | `proof/views/test_exports.py` | the inert subcase's `form.subcase_<i>.case.*` columns hold HQ's missing-value mark in every row while the basic child case beside them holds its id, and after HQ's Case Management save its index columns move and lose `@relationship` |
| A CSQL string a device builds from a typed answer | every served state's device (`proof/android/src/.../Queries.java`, `query/typed`), proof 3 (`proof/checks/android.py::hq_refusals`) | the search screen sends what it built from the answer table's search answers typed into its own views to HQ's own search view, which compiles it against HQ's real Elasticsearch; each request HQ's views refuse while A is served, with a view, status and cause HQ did not refuse Formplayer's walk of A with, is `android@A`, `/hq/<view>/<status>/<what HQ said>` |
| Defect 16's media slots | `targeted-media-slots`, `proof/formplayer/test_media_slots.py`, `proof/webapps/test_media_slots.py`, `proof/android/predicates.py` | Over the form as Nova emitted it before the slots left the model (`proof/formplayer/media_slots/`), Formplayer hands the client a question's label media, its hint's text and a group's label image, and nothing naming the hint's or the validation message's image; the Web Apps client lays out the question's label image, sound and video and nothing in the group's header, and shows the message's text; a device lays out the same screen with a hint's, a group label's or a message's image as without it. The corrected sentences each run their reader: `proof/core/test_evaluate.py` (`selected()` and a hidden value's default beside its calculate), `proof/hq/test_publish.py` (`case_sharing` and `cloudcare_enabled` written by an update), `proof/hq/test_case_processing.py` and `proof/hq/test_build.py` (an `owner_id` update), and `proof/android/predicates.py` (the File question's `DocumentWidget`, `FaceCaptureWidget` for `face`, and a local archive missing a media file refused) |
| Findings 76 and 77, text HQ's build reads as an instance | `proof/hq/test_instance_text.py`, over `proof/hq/fixtures/hq-instance-scan-vectors.json`, which `lib/commcare/__tests__/hqInstanceScan.test.ts` also reads | HQ's own `get_instance_names` reads each vector as its `hqReads` column says, and every row it reads a name in is one Nova refuses (`FORM_TEXT_READ_AS_INSTANCE`); HQ's own build refuses a label written as one text node holding `instance('nova_absent')` and declares `casedb` for one holding `instance('casedb')`, and builds both as Nova writes them, the bracket a literal output, with no added declaration; a learn module's description and a form's title with its data `name` holding `instance('nova_absent')` stop the build, holding `instance('item-list:nova_absent')` gain that fixture's declaration, and holding `instance ('nova_absent')` build as typed with nothing added |
| What a similar-match search finds | `proof/hq/test_similar_match.py`, over `proof/hq/fixtures/similar-match-vectors.json`, which `lib/case-store/postgres/__tests__/similarMatch.postgres.test.ts` also reads | HQ's own case processing writes each group's records into HQ's own case search index, each value stored as written, and HQ's own query builder, with the property matched fuzzily, finds exactly the records each search names: words split on Java's whitespace only (punctuation, hyphens, apostrophes and digits stay in a word; no-break spaces join words), no accent folding, Java's simple lowercasing of the words and Python's of the whole query, AUTO edits by code points with a two code point prefix and no transposition, and at 101 words within reach the last in byte order dropped, at 100 none; Preview's store finds the same records or refuses only the 101 group and a query whose final sigma it cannot place |
| The version floor | `lib/deployment/__tests__/publishGates.postgres.test.ts`, `proof/hq/test_version_floor.py`, `proof/editors/test_version_raise.py` and `proof/android/predicates.py` | Nova publishes to no app below CommCare 2.57; HQ serves a new app's version from the project space's default and builds differently on each side of the floor; HQ's settings page changes these paths of the app's source when the version is raised there; a device neither installs nor updates to an archive that requires a newer CommCare |
| The confirmations a publish asks for | `lib/deployment/__tests__/publishGates.postgres.test.ts` and `proof/checks/test_corpus.py` | Nova's publish stops until a person confirms each plan feature and project-space setting the app needs; the list Nova derives for every corpus document equals the one `proof/checks/configurations.py::required_privileges` derives from HQ's own model of the exported app |
| The form validation HQ asks Formplayer for | every unit's seams (`proof/hq/seams.py::formplayer_validation`), `proof/formplayer/test_validation.py` | every form every build of every document sends is validated by Formplayer's own controller, sent the headers and the digest HQ wrote; the same form HQ signs with another key is refused |
| What Formplayer's and the client's own tests read of HQ | `proof/formplayer/test_*.py`, `proof/webapps/test_*.py` | HQ's own views answer every request Formplayer makes, over a worker HQ made, cases its receiver saved and a build it released; the states a save leaves are saved by HQ's own pages and views |
| The drift verdict on a live target | `proof/corpus/__tests__/publish.postgres.test.ts`, with `lib/deployment/__tests__/publishSequence.postgres.test.ts` | Nova's own publish, over a peer that serves HQ's retained reads, stops before any write when the app, a table or a place changed since its last push, lists every change, and lands only after the discard a person confirmed |
| The drift comparison | `proof/hq/test_retained_reads.py` and `proof/editors/test_retained_reads.py`, with `lib/deployment/__tests__/hqSourceBaseline.test.ts` and `hqResourceBaseline.test.ts` | HQ writes every answer under `proof/hq-reads/` again on each run and the committed copy is held to it byte for byte; Nova's production comparison over those files calls two reads of an unchanged app equal and names the part each of HQ's own saves changed. Its `reading/` group holds HQ's answers to the reads that bring an app in. |

Step 1's exit asks the register for an entry for every row of its defect table
("The defect rows", below). Every row now has entries that reproduce on their
controls, a document whose checks show it, or a test of `proof/views` that
runs HQ's own page or view.

## Running the lane

### What you need

Docker, and the image `proof/image.lock` records (pulled on the first run), or
a local build named by `PROOF_IMAGE` ("Building the image", below). The first
run on a machine also fills a Docker volume with Nova's dependencies for Linux
(`npm ci` inside the image, once per `package-lock.json`), since a macOS
checkout's native binaries cannot run in the container; on Linux a checkout's
own install is used in place. Either is mounted read-only. HQ's state lives in
a Postgres the run starts beside the image and removes when it ends
(`proof/compose.yaml`).

### What the container sees, and what it leaves

The container runs HQ, Core and every other upstream at its pins, so it is
handed nothing it does not need and nothing it wrote is trusted. It sees a
view of the checkout at `/work` (`proof/run.mjs::checkoutView`, under
`.proof/views/` while the run lasts): the files git lists, tracked or
untracked but not ignored, so an uncommitted edit runs, and never a file git
ignores (an `.env`, a key) or `.git`. A CI shard and the surface extraction
see only the harness, the surface and the files that pin its dependencies.
The view and `node_modules` are read-only, so nothing the container runs
writes there: the corpus's and the native producers' Vitest runs load
`vitest.config.mts` with Node's own import, where Vite's default loader
would bundle it into `node_modules/.vite-temp`, and keep neither of Vitest's
caches (`proof/corpus/emissionProcess.ts::VITEST_WRITER_OPTIONS`); Python
writes no bytecode (the image's `PYTHONDONTWRITEBYTECODE`) and pytest keeps
no cache (`-p no:cacheprovider`); and every other tool writes in the
container's own temporary directory, its home, or the output.
Once the container exits, the run's output is sealed
(`proof/ci/untrusted.mjs`): an output holding anything but directories and
plain files (a link, a pipe, a device) is moved to `<output>.refused`, each
entry is named, and the run exits 6, so no upload (which follows links), no
gate and no adoption meets it. `node proof/run.mjs --seal <directory>` seals
another container's output the same way. CI, the reader lanes, the diagnostic
slice and the weekly pin run check the seal's result before uploading the
output. The pin run also seals it before adoption. A CI shard's claim and wait
commands, which carry the job's artifact-service credentials, run on the
host beside the container (`proof/ci/hostCommands.mjs`): the server asks for
one through a relay (`python -m proof.lane.relay`) that names a block of the
queue. Its exit status goes back through the relay. Its diagnostics go straight
to the host job log so the runner can mask credential-bearing messages from
its artifact client.

### Selecting what runs

```bash
npm run proof                                           # the whole harness, with every reader (the nightly's lane)
PROOF_READERS=0 npm run proof                           # the pull request lane: no state served to a reader
PROOF_READERS=android npm run proof -- proof/checks -k <document>  # prove an Android change: Formplayer and a device only
npm run proof -- proof/checks/test_bar.py               # one check over every document
npm run proof -- proof/checks -k targeted-search-hq-compile # every check of one document
npm run proof -- proof/native                           # the native proofs
npm run proof -- proof/connect                          # the Connect proof
npm run proof -- proof/views                            # HQ's own pages and views over Nova's exports
npm run proof -- --workers 4 proof/checks               # four forked workers
npm run proof -- --bin 2/4                              # bin 2 of 4 of the collected groups
```

Everything after `--` but `--workers k` and `--bin i/n` is pytest's
(`proof/pytest.ini`), and a path in this checkout is rewritten to the same
path under `/work` in the container. With no path the whole of `proof/` runs.
Inside the image one fork server (`python -m proof.lane.serve`) boots HQ once,
restores HQ's migrated database as a template, compiles the Core runner, warms
HQ and forks `k` pytest workers (1 by default), each with its own database
clone, Core runner JVM and editor driver. The items of one corpus document are
one group and run together on one worker, so the document's records are
observed once for all its checks. If the store's read guard refuses an input
during a seeded whole-document observation, each check asking for that same
observation fails with the original diagnostic. The worker keeps the
refusal in memory for that document. A changed input gets a new attempt.

The server collects each phase before it forks, and every worker collects it
again in the server's memory; a worker whose items or groups differ stops the
phase before it runs anything ("a collection must not depend on the
process"). pytest keeps the ids a parametrization's `ids` resolved on its mark
and escapes them again on a second collection in one process, so an id is
spelled in printable ASCII with no backslash, and no parametrization is read
from a set, a hash or anything else of the process.
`proof/test_collection.py`, in the early phase, collects the whole harness as
the server and a worker do and under a second hash seed, and names each item
that differs.

With no corpus named, the run emits one into its output first
(`proof/checks/corpus.py::emit_corpus`, inside the image), at the default seed
and fuzz sample (`proof/corpus/defaults.ts`).

### The lane's two profiles

The lane runs in one of two profiles (`proof/lane/readers.py`), and
`PROOF_READERS` picks it; a slice may also name some readers alone:

- **With the readers** (the default; the nightly and the weekly run it
  beside the other profile): every state a unit
  serves is handed to Formplayer, the Web Apps client, a device and, for a
  Connect app, Connect's own server ("Served states"), and every test runs.
- **Some of them** (`PROOF_READERS=android`, or a comma list of
  `formplayer`, `webapps`, `android` and `connect`), for proving one
  reader's change on a slice: a document's group walks every reader in about
  an hour on one worker (twenty minutes to more than two and a half hours for
  eight documents in ten), and one reader in a fraction of that. Every
  reader named brings Formplayer, whose walk the client replays, whose
  submissions Connect receives, and along which B and proof 4's saves are
  served to a device. The served hook observes those readers alone and names
  them in its parts' keys, the tests that start another are left out, and the
  gate leaves exactly the entries whose artifacts the others write and says
  which. CI never sets anything but `0` and every reader.
- **Without them** (`PROOF_READERS=0`, the pull request lane's): HQ, Core and
  HQ's editors run as they always do, every check holds its differences to
  the register as it always does, and nothing is handed to a reader. The unit
  leaves its `served` hook out, so proof 4's saves are served to nothing; the
  tests that start a served reader are deselected (each is marked `reader`:
  by `proof/conftest.py` where its fixtures start one, `formplayer_runner` or
  `connect_runtime`, and by hand where it starts one itself, as a spelling
  rule's `served_readings` does; a test whose fixture starts one reader and
  that reads another's record too names the other by hand beside it, so a
  slice of Formplayer alone leaves out the test that reads a whole
  observation, the client's part included); the session's services refuse to
  start a reader, so a test that starts one unmarked fails instead of running
  half;
  and the gate leaves the register's entries whose artifacts only the readers
  write (`formplayer@`, `webapps@`, `android@`, `android-tablet@`,
  `connect@`, `release@`, the names `proof/checks/differences.py` gives every
  check that reports one, and a soft assertion HQ noted answering a reader's
  request, named under that reader, `android@soft_assert:request:...`) to
  the nightly, saying how many. A run with the
  readers holds every test marked by hand to asking for one, so no test
  leaves the pull request lane for a reader it never starts.

Formplayer's form validation is HQ's own (its build asks for it,
`proof/hq/seams.py::formplayer_validation`), so it runs in both. The two
profiles keep their records apart: `PROOF_READERS` is one of the variables
every key of the evidence store names (`proof/store/keys.py`), so neither
reads what the other observed, and their queues say which they were built for
(the server refuses a queue of the other profile).

### Seeing a reader's verdict before a merge

The pull request lane runs no served reader, and nothing more is asked of a
pull request. The readers run where the schedules run them: each night reads
what a merge changed with every reader and opens an issue when it fails, and
each week reads everything. Someone who wants a reader's verdict before
merging can start a run by hand over the documents the change touches, on
GitHub's runners, which costs nothing on this public repository. The changes
a reader would show are a change to Nova's emission, which every reader
reads, and a change to anything a reader observes or judges: the reader
packages (`proof/formplayer`, `proof/webapps`, `proof/android`,
`proof/connect`), `proof/observe/served.py` and `proof/observe/connect.py`,
`proof/checks/served.py`, `proof/checks/android.py`, `proof/checks/connect.py`,
a register entry naming a reader's artifact, and a pin. A proof machine, for
whoever has one, is another way to the same verdict.

**Rerunning specific failed checks.** A failed issue's pytest paths can run
on one native amd64 worker without running a document's whole proof group:

```bash
gh workflow run proof-audit.yml --ref <branch> -f nightly=false \
  -f slice='proof/android/test_navigation.py -k entry_point' -f slice_readers=android
```

The bounded `proof-slice.yml` job runs only the selected tests, keeps its
output as `proof-slice-<attempt>`, reads and saves no evidence store, and has
a 90-minute limit. It accepts specific test files or items with `-k` or `-m`, uses one
worker, and continues after assertion failures. `slice_readers` accepts
`all`, `0`, or the reader comma list local `PROOF_READERS` accepts. A slice
loads the Android runtime when selected but runs only its selected checks;
the scheduled lane still runs every reader selfcheck and predicate. This
is a verdict on those tests alone, not the corpus gate.

For an image comparison failure on arm64, dispatch the slice with
`architecture=arm64` and `readers=0`. The Android reader requires amd64.

To reproduce a weekly audit's conditions on those same checks, dispatch the
slice directly with `mode=verified`, `unseeded`, or `unseamed` (`normal` is
the default). Verified enables memo comparisons, editor replay and all
edited documents' branch comparisons; unseeded leaves Nova's and HQ's
entropy and HQ's runtime clock unfrozen; unseamed disables the HQ speed seams.
The worker's creation alone uses the user-case date authored in the case
database, as the other seeded cases receive their authored dates through
case blocks. HQ creates that user case synchronously when saving its worker.
This supplies the same setup input to each app state; subsequent saves,
builds and reader requests retain the audit's real clock, and all timestamp
comparisons remain in place.

```bash
gh workflow run proof-slice.yml --ref <branch> -f readers=0 -f mode=verified \
  -f selectors='proof/hq/test_branches.py -k targeted-hq-side-state'
```

A failed Android request retains its complete JVM output under
`android-failures/` in the slice or shard output. Its exception message also
includes the context before JUnit's assertion, where the upstream test
application prints a background thread's original exception.

### Matching signed Preview to a native HQ round trip

The signed Postgres journey imports the recorded HQ source through Nova's
bring-in service, edits it, submits Preview as a worker, and passes the
result through the production publisher. The recorded native journey sends
the same app file to pinned HQ, reopens it in the editor, and observes the
worker and server effects. The signed test compares the entire app file it
sent and uses the recorded later HQ edit to exercise review and acceptance.
For service visits and the assigned multilingual grid, these boundaries
meet in `lib/deployment/__tests__/sharedLookupJourney.postgres.test.ts` and
the synthetic receipts under `proof/hq-reads/worker-choice-journeys/`.
The grid's pinned editor and Web Apps observations are in
`proof/webapps/test_multilingual_grid_lookup_journey.py`. The source file
download can renumber forms. The proof compares the live application
resource's identities and checks that the update targets its original app.

### Replaying one operation on a republished app

An interrupted corpus group can leave an input digest for the operation that was active.
Look for the checkpoint’s `inputScope` and `inputSha256`, or its last finished input.
Use the emitted configuration name. In the ordinary worker log, `single flag N` refers
to the Nth single-flag configuration in sorted order. A group split across workers
keeps the same corpus document and configuration in each piece.

On a machine with the original pinned image, architecture and reader profile, the following
command reconstructs the original HQ app, republishes the captured update, and runs one
operation. Here the selected reader is Formplayer on the first save of form 0 in menu 0.
Replace the example digest with the one from the source checkpoint.

```bash
PROOF_CORPUS="$original_emitted_corpus" PROOF_READERS=formplayer \
PROOF_REPLAY_STAGE='{"document":"hq-plain","configuration":"minimum","stage":"vellum/0.0/first/formplayer","inputSha256":"<64 lowercase hex digits>","seconds":300}' \
  node proof/run.mjs --workers 1 proof/diagnostics/replay.py::test_selected_stage
```

The original B accepts `formplayer`, `webapps`, `android/phone` and `android/tablet`.
A whole editor is `vellum/M.F`, `page/app_settings`, `page/view_module/M` or
`page/view_form/M.F`, with zero-based menu and form positions. For one native call
on a saved release, use the checkpoint’s exact scope. A Vellum form adds
`/first/<reader>` or `/second/<reader>`. A page adds `/section/<section>/<reader>`,
such as `page/app_settings/section/app-settings/webapps`. A saved-state selection
derives B’s actual Formplayer script, performs the necessary editor saves, and opens
the selected reader if the original observer would run it. An unchanged or unavailable
release can therefore yield a message that the editor did not issue that call.
Preparation includes Web Apps’ map walks where the reader profile requires them. Android uses the
pinned runtime on a Linux amd64 host.

To iterate after changing code, keep the same stage and set `"mode":"fresh"`. A supplied
`inputSha256` lets the receipt compare the new input with the original. Omit the digest
to investigate a run that predates input checkpoints. If the generator changed, point
`PROOF_CORPUS` at its freshly emitted corpus. The manifest must agree with those bytes.
The default `reproduce` mode checks the prior digest before entering the native call.

The requested deadline covers 1–1200 seconds of preparation and native work. The local
launcher also enforces a host deadline with ten minutes allowed for a cold start,
20 seconds for graceful shutdown, up to 20 seconds to confirm its process group exited,
15 seconds for container cleanup and up to three minutes to confirm the writer is gone and seal the files.
The adjacent `<output-directory>.host-status.json` records the host outcome. After the launcher
group has exited, the host verifies that Docker removed the reader and seals its output. An
interrupted run can supply diagnostic files only when that check completed.

The output’s `blocks/*/diagnostics/stage-*/stage.json` records preparation, entry into
the native call, actual input, elapsed time, and completion or interruption. An abrupt
process loss leaves its last marker. A completed diagnostic also has `native.json` and
its content-addressed `blobs/`. Compare these to read what changed. The run keeps editor
transcript writes in its separate diagnostic directory. Release judgments continue to use
the ordinary complete records. Replays cover seeded emitted corpus-group B observations.
Apps with Connect at A or B rely on an opportunity and its forwarding history. Those
apps, other release states, Android update flows and unseeded audits use their ordinary
test or corpus selections.

**What the night after a merge takes.** A night observes every group whose
key the merge changed, and on most nights that is minutes. A merge that
changes the emission, the observation's code or a pin changes every
document's key, and the night after it is the whole lane with every reader:
potentially longer than a day on up to fourteen of the account's twenty runners, which leaves
six to pull requests until it ends ("The other workflows", When the
scheduled lanes run). The first night after the lane's workflows reach main
is that night whatever merges with them, since a lane reads only a snapshot
its own image wrote on its own architecture and main has none until a run
there saves one: on 2026-10-13 main's two snapshots were arm64 ones of an
earlier image (`gh cache list --key proof-store-`), which this lane's amd64
keys never name.

**The run started by hand.** `proof-audit.yml` runs the lane with every
reader over documents named by hand, at the head of a branch GitHub holds
(its `mechanics` dispatch, "The other workflows"):

```bash
gh workflow run proof-audit.yml --ref <branch> -f nightly=false -f mechanics=<document id>,<another id>
gh run list --workflow proof-audit.yml --branch <branch> --limit 1   # the run it started
gh run watch <run id> --exit-status                                  # its jobs, failing where the gate fails
gh run view <run id> --web                                           # its summary, where the report is
```

- `nightly=false` is needed: the input is ticked by default, and a dispatch
  that leaves it so runs both nightly lanes as well.
- `mechanics` names corpus documents by their ids, the ones your change
  touches. One of them must carry an edit (proof 5's check is collected over
  those, and the queue builder refuses a selection without one), so name an
  edited document beside yours where yours carries none. `mechanics` may
  name a control as `control:<id>`, so a fixed entry's class is seen on its
  control before a merge: the control runs and its fixed entries are held,
  and a name that is no directory of `proof/controls/` is refused.
- `mechanics_readers=false` runs the same selection without the readers.
  Left as it is, every reader runs, never some of them.
- `mechanics_shards` is how many shards run it, 2 unless you say (`auto`
  sizes them from the queue). `mechanics_split` is the seconds of one worker
  past which a document is observed in pieces, 0 unless you say, which puts
  every document and control under more than one configuration in pieces
  (`none` for no pieces).

It runs the documents and controls you name and the controls of the
register's entries naming those documents, each state served to Formplayer, the Web Apps client, a device
and, for a Connect app, Connect; the Android reader's own checks and its
predicates, in the job that builds or finds the reader's runtime; and the
groups that read no corpus (the packages `proof`, `proof/android` and
`proof/core`, and the surface block). It runs nothing
else: no other document, no other control, and no package that reads the
corpus (`proof/lane/blocks.py::CORPUS_PACKAGES`: `proof/checks`,
`proof/connect`, `proof/editors`, `proof/formplayer`, `proof/hq`,
`proof/lane`, `proof/native`, `proof/rules`, `proof/store`, `proof/views`
and `proof/webapps`). So it proves what a document's checks show with every
reader, and no test of a reader's own package, of a spelling rule's readers
or of `proof/checks` beside the documents' checks: no input names a package
or a test.

Its gate holds the run as it holds a slice told its documents ("The gate
over a slice", below), and the surface too, which this run extracts: every
block ran once and every item passed; every difference and every walk stop
the documents and their controls showed is held to the whole register and
the whole `proof/walk-stops.json`; every entry naming one of the documents
was seen on the document and on its control; and it says what it left,
which is every other entry and every group above. The run's conclusion is
the gate's. Whatever the verdict, the run's last job writes into its summary
what a failed night's issue would say: each failing group, why, and the line
that reruns it. The verdict itself is the artifact
`proof-lane-verdict-mechanics-<attempt>`. The run saves no store and opens
no issue.

Executed 2026-10-13, run 38446445107 at `c3eff982`, over
`targeted-invalid-question-ids` and `container-query-conditional-parent`
with every reader, on two shards: 39 minutes from the dispatch to the
report, 24 of them the job that built the Android reader's runtime, which no
cache held yet, and the shards 11 and 15 minutes after it. Every section of
the gate held, and it said what it left to the nightly and the weekly: 868
of the register's 885 entries and 108 groups.

A reader package's own tests, and a rule's reader tests, are in neither of
that run's queues. With the readers they run in the nightly lanes, which a
dispatch also starts at a branch's head (`gh workflow run proof-audit.yml
--ref <branch>`, with `nightly` left ticked): both profiles, one after the
other, each queued against main's newest snapshot as a pull request's lane
is, so every group whose key the store lacks is observed, and every package
group is one wherever the branch changes a file of the harness. Started so,
it saves no store (`proof/ci/store-keys.mjs` names no key for a dispatch on
a branch other than main), opens no issue (only a scheduled run's failure
does), and trims main's older snapshots as any night does (its last job
keeps the newest two, and takes a snapshot GitHub already evicted, or
another run already deleted, as trimmed; a delete that fails while the
snapshot is still held fails the job). It holds up to fourteen of the account's twenty
runners for as long as it runs, and joins the full workflows' FIFO queue so
it waits for a scheduled lane instead of taking the runners left to pull requests. A branch that changes the emission,
the observation's code or a pin changes every document's key, and its run is
then a night's where every key moved: potentially longer than a day, nearly all of it the whole
lane with every reader ("The other workflows", When the scheduled lanes
run). It is rarely worth starting by hand: the night after the merge runs
the same lane over the same change, saves what it observes, and opens an
issue when it fails.

**On a proof machine, where one is at hand.** A proof machine is a Linux
amd64 machine with Docker and the Android reader's runtime ("Android in the
unit", "Running the lane on another machine"), the only platform where every
reader runs. Nothing above needs one. It runs what the run started by hand
cannot name, one reader's slice or a package's own tests, and from a working
tree GitHub does not hold. Run that reader's slice with that reader on
(`PROOF_READERS=<reader>`, or every reader, the default), over the documents
your change touches:

```bash
export PROOF_ANDROID_RUNTIME=<the runtime build-runtime.sh built> PROOF_ANDROID_JDK=<the JDK it was built with>
npm run proof -- --workers 4 proof/checks -k "<document id> or <another id>"   # each served state, every reader
python3 -m proof.lane.gate .proof/out --documents <document id>,<another id>   # the slice, held to its documents
PROOF_READERS=android npm run proof -- --workers 4 proof/checks -k "<document id>"  # one reader: each state, on a device
python3 -m proof.lane.gate .proof/out --documents <document id>
npm run proof -- --workers 4 proof/formplayer proof/webapps                     # the readers' own tests
npm run proof -- --workers 4 proof/connect proof/rules                          # Connect, and the rules' readers
python3 -m unittest proof.android.selfcheck proof.android.predicates -v          # the Android reader's own checks
```

A document's checks are one group on one worker, and its control's another,
so more workers than the documents and controls you select buy nothing.
`-k` matches a test's id by substring: a document's id selects its checks,
the checks of the control of the same id (`control-<id>`) and those of any
document whose id holds it. Where a register entry naming your document
retains a control of another id (its `control`), name that too (`or
control-<that id>`).

**The gate over a slice.** A run by path and `-k` writes a queue of its own
(`queue.json` in its output) that names no documents. Held to that queue as
it stands, the gate reports every entry of the register that names a
document the slice did not run, and the surface the slice did not extract,
so its verdict fails whatever the slice showed. Tell it the slice's
documents, by their ids: `--documents <id>,<id>`. It then holds the run as
it holds a run over documents named by hand ("The gate"):

- every block of the run ran once and every item passed;
- every difference the run's documents and controls showed is held to the
  whole register, and every stop their walks showed to the whole
  `proof/walk-stops.json`;
- every entry naming one of those documents was seen on the document and on
  its control, with the readers the run observed (`PROOF_READERS`); the
  entries only another reader shows, and every entry naming another
  document, are left to the nightly and the weekly, and the gate says how
  many;
- it fails by name where an entry of the slice's was not seen, where the
  control an entry retains did not run, and where a document it was told
  did not run;
- every fixed entry and every `control` walk-stop entry of a control the run
  ran is held there, strict both ways, whichever documents the slice names;
  the rest are left and counted;
- the surface is left to the lane that extracts it, every pull request's.

A slice of controls alone (`proof/checks -k control-<id>`) has no gate:
`--documents` takes at least one document, and without it the gate holds
the whole lane. Its items are its verdict, so run every check on each
control, never the stops module alone where the control also holds fixed
entries. A walk stop whose document left the corpus is run by its control,
and the gate is never told the document's name.

A run of package tests (`proof/formplayer`, `proof/connect` and the like)
names no document: its own exit is its verdict, every item passed.

Executed on a proof machine, 2026-10-13, over `targeted-shared-property-sort`
and `targeted-sync-on-form-entry` with their controls (23 items): without
the readers through `npm run proof` (`PROOF_READERS=0`), and with Formplayer
through `proof/remote/run.sh <host> --env PROOF_READERS=formplayer`. Told the
two documents, each gate holds: 11 of their 23 entries held without the
readers, 16 with Formplayer, the rest left to the readers that show them.
The same slice run without one document's control fails by name, once for
each of that document's ten held entries ("retains its control
targeted-sync-on-form-entry, and no shard ran proof3 on it"), and so does
the clean run told a third document it never ran. Held to its own queue as
it stands, the clean run without the readers shows 1,250 register problems
and the absent surface, and the run with Formplayer 1,428, 24 walk-stops
problems and the absent surface, none of them the slice's.

Each scheduled night runs the lane with every reader over what changed and
each week runs it whole, each opening an issue when it fails. They are where
the readers' verdict on a merge comes from; a run started by hand or a slice
shows a part of it sooner, for whoever wants it.

### Running the lane on another machine

A slice with every reader, or the whole lane, wants a machine larger than a
laptop: Linux on amd64 (the Android reader's native runtime ships for no
other Linux), about 5 GB of memory a worker with every reader (a run of
twelve workers peaked at 58 GB and its Postgres at 1.6; a device's JVM alone
may hold 2.3) and 3 without, and a vCPU a worker, which saturates it (more
workers than vCPUs only slow each: under twice the load, a document took
about one and a half times as long). `run.mjs` sizes
Postgres's client cap from the worker count (125 a worker, at least 500,
`proof/compose.yaml`). `proof/remote/` runs the lane on such a machine from
your working tree, over ssh:

```bash
proof/remote/run.sh <host> --provision --android-licenses <a directory holding an accepted SDK's licenses/>
proof/remote/run.sh <host> -- --workers 4 proof/checks -k "<document id> or <another id>"       # a slice, every reader
python3 -m proof.lane.gate .proof/remote/<slot>-<stamp> --documents <document id>,<another id>  # held to its documents
proof/remote/run.sh <host> --env PROOF_READERS=formplayer -- --workers 4 proof/checks -k "<document id>"  # one reader
proof/remote/run.sh <host> --env PROOF_READERS=0 -- --workers 32                  # the pull request lane, whole
python3 -m proof.lane.gate .proof/remote/<slot>-<stamp>                           # a whole lane, held whole
```

`--provision` copies the tree to the host and runs `proof/remote/provision.sh`
there, which makes a fresh Ubuntu 24.04 amd64 machine a proof machine: Docker,
with an address pool of 1,024 networks in private space (172.20.0.0/14 in
/24s: each lane in flight holds one network, its compose project's, and
Docker's own pools give about thirty, so a machine running more lanes than
that at once would refuse the next), the Node and npm versions `.nvmrc` and
`package.json` name, the JDK `proof/android/toolchain.json` names (at
`/opt/proof-jdk`), the limits many workers reach, one install of Nova's
dependencies for the lock, the harness
image and Postgres pulled, and the Android reader's runtime built and held to
its own checks (`~/proof-android-reader`; its build installs Android SDK
packages, which only an SDK whose license a person accepted may receive, so
it is built only where `--android-licenses` names one). A run copies the
tree's files git lists (never `.git`, an `.env` or any other file git
ignores, which the copy also removes from the slot; uncommitted edits run),
with that list as `.proof/checkout-files`, to `~/proof-remote/<slot>` on the
host (`--slot`, the tree's directory name
by default, keeps two trees apart on one host), links its `node_modules`
from that install, runs `npm run proof -- <arguments>` there with the
runtime and the JDK and each `--env`, and copies the output back, as plain
files and directories only, to `.proof/remote/<slot>-<stamp>/` (it prints the
directory), where
`python3 -m proof.lane.gate` reads it: told a slice's documents
(`--documents`, "Seeing a reader's verdict before a merge"), or with nothing
more for a whole lane. The output comes back without the emitted corpus and
the store's blobs, neither of which the gate reads.

On Google Cloud, for example, a spot VM is the cheapest such machine: create
one from the `ubuntu-2404-lts-amd64` image family with no external address
(`gcloud compute instances create <name> --project <project> --zone <zone>
--machine-type n2-standard-32 --provisioning-model SPOT --image-family
ubuntu-2404-lts-amd64 --image-project ubuntu-os-cloud --boot-disk-size 200GB
--no-address`), reach it through Identity-Aware Proxy with an ssh config
entry whose `ProxyCommand` is `gcloud compute start-iap-tunnel %h 22
--listen-on-stdin --project <project> --zone <zone>`, and name that entry as
the host. A preempted spot VM keeps its disk: start it again and rerun.

### Where a run writes

Each run writes into a directory of its own under `.proof/runs/`, and
`.proof/out` links to the latest. A run removes only earlier runs whose
process has ended, so two runs in one checkout never remove each other's
output. `PROOF_OUT_DIR` names another directory, which must be new or empty.
In it:

- `serve.json`: the run's fixed costs, forks, phases, claims, workers and
  every problem;
- `queue.json`: the queue the run made of what it collected, all of it one
  block it claims itself (with `--bin`, a block per group);
- `blocks/<id>/block.json`: each group's items, outcomes and seconds, and why
  a group failed when its worker could not finish it;
- `blocks/<id>/checks/<check>/corpus-<id>.json` and `control-<id>.json`: each
  check's evidence, the complete set of its differences on that document;
- `blocks/<id>/native/`: the native proofs' artifacts ("What each run leaves",
  below);
- `workers/w<n>.log` and `workers/w<n>/`: each worker's output;
- `timings/`: each group's seconds per worker, which
  `node proof/run.mjs --timings <output>...` turns into `proof/timings.json`;
- `blocks/<id>/connect-unit/w<n>/`: the logs of the Connect runtime worker
  n started for the first Connect document it observed, in that document's
  block (its fetch, its services, its migrations and each served session of
  the run; each worker's are its own, since two workers may start theirs in
  one block, as the two pieces of a Connect document do);
- `store/`: what the run observed for the evidence store, and `audit/`, any
  record the audit sample observed differently from the store;
- `corpus/`: the corpus the run emitted, and `corpus.log`.

`python3 -m proof.lane.gate .proof/out` holds a finished run to the lane's
verdict, as CI's gate does ("The gate", below); a slice of documents is held
to them with `--documents <id>,<id>` ("Seeing a reader's verdict before a
merge").

### The switches run.mjs passes

`run.mjs` reads these on your machine, each only when set:

| Variable | What it does |
| --- | --- |
| `PROOF_IMAGE` | The image to run instead of the one `proof/image.lock` records. |
| `PROOF_OUT_DIR` | The run's output directory, new or empty, instead of one under `.proof/runs`. |
| `PROOF_CORPUS` | A corpus directory on your machine (one `proof/corpus/emit.ts` wrote), mounted read-only at `/corpus` and read instead of emitting one; the container sees `PROOF_CORPUS=/corpus`. |
| `PROOF_STORE` | An evidence store snapshot directory to read records and judgments from, mounted read-only at `/store`; the container sees `PROOF_STORE=/store`. Without one the run reads nothing from the store and still writes what it observed into its output. |
| `PROOF_SURFACE_EXTRACTION` | A surface extraction `npm run surface` left in `.proof/surface`, mounted read-only at `/surface-extraction`, which the surface tests read instead of extracting again when its key is the run's. |

It passes these into the container unchanged, each only when set:

| Variable | What it does |
| --- | --- |
| `PROOF_CORPUS_SAMPLE`, `PROOF_CORPUS_SEED` | The fuzz sample's size and the corpus seed, for a corpus the run emits. |
| `PROOF_READERS` | The readers the run hands its states to: unset or `all` for every one, `0` for none (the pull request lane's profile), or a comma list for a slice ("The lane's two profiles", above). |
| `PROOF_HQ_SPEED=0` | HQ without its speed seams (`proof/hq/speed.py`), to compare. |
| `PROOF_HQ_DETERMINISM=0` | HQ's entropy and clock left real (`proof/hq/determinism.py`), to compare. The tests marked `under_determinism` are skipped, and the store holds two records of one key to each other with their drawn values masked. |
| `PROOF_VERIFY_MEMOS=1` | Every memo, kept build and kept trace computed again on every hit and held to the kept answer. |
| `PROOF_EDITOR_AUDIT=<fraction>` | That fraction of editor views and Vellum runs rerun on a fresh page and held to the reused one (CI uses `0.03`). |
| `PROOF_BRANCH_DOCUMENTS` | Which corpus documents the HQ branch proofs hold to fresh states (`proof/hq/test_branches.py`; `all` for every one that carries an edit). Each document's branch items run in that document's group, so shards share them. |

Nothing else of your machine's environment reaches the harness. The
container's environment is otherwise the image's and `proof/compose.yaml`'s
(the Postgres host, `PROOF_OUT=/out`, `PYTHONHASHSEED=0`, `TZ=UTC`), with
what `run.mjs` computes: `PROOF_IMAGE_ID`
(the image's content-addressed id) and `PROOF_FINGERPRINTS`
(`python3 -m proof.store.fingerprints`, computed on your machine), which key
the surface extraction and the evidence store. Where `python3` or `git` cannot
compute the fingerprints, the run says so and keeps the store off.

### Regenerating the surface

```bash
npm run surface
```

extracts the surface in the image with no network
(`python -m proof.lane.extraction`), writes
`lib/commcare/surface/surface.json`, and leaves the extraction, its timings
and its key in `.proof/surface`, where `PROOF_SURFACE_EXTRACTION` can name it.
Commit the regenerated file with the change that moved it: CI's gate fails
while the committed surface is not byte for byte the extraction at the pins.

### Building the image

From the repository root:

```bash
docker build $(node proof/image/build-args.mjs) -f proof/image/Dockerfile -t nova-proof:dev .
PROOF_IMAGE=nova-proof:dev npm run proof
```

`proof/image/build-args.mjs` turns `proof/pins.json`, `.nvmrc` and
`package.json` into the build arguments, so a local build and the image
workflow build from the same inputs. The default target is `slim`, the image
every run pulls; `--target full` builds everything the stages install, which
the image workflow compares with it. The image holds HQ at its pin with its
submodules and a virtualenv from HQ's own `uv.lock`, HQ's database schema as
HQ's migrations leave it (`/opt/hq-schema/hq.sql`), JDK 17 and Gradle with
Core compiled at its pin and its test classpath recorded, Formplayer at its
pin with the Core it vendors, its boot jar built by its own Gradle build and
unpacked with its classpath recorded (`/opt/formplayer`,
`/opt/formplayer-app`), a `redis-server` for it, the Android sources
at their pin, the HQ pin's commit time (`/opt/hq-pin-time`, HQ's clock), node,
Playwright's Chromium (the slim image keeps only the headless shell every
launch runs), the page bundles built from HQ's node packages
(`/opt/editors`: the editor pages' and the Web Apps page's), HQ's node
packages themselves where HQ finds them (`/opt/hq/node_modules`: HQ's XPath
validator reads two, and HQ's static finders and stylesheet precompiler the
rest for the Web Apps page), and the `sass` that precompiler runs, among the
image's own Node tools. It holds only public, licensed upstream sources and
the harness's own code; Nova's checkout is mounted at run time. The Android
reader's runtime is not in it (`proof/android/README.md`): it holds
SDK-derived and Google libraries, so it is built from the pins on
linux/amd64 (`proof/android/build-runtime.sh`), kept in the repository's
Actions cache, and mounted into the harness's container with its JDK where
a shard runs ("Android in the unit"). Robolectric's native runtime has no
linux/arm64 build, so on an arm64 machine every reader but Android runs,
and a device's observation says why it cannot. Connect's checkout carries no
license file, so none of Connect's source is in the image: the Connect proofs
fetch it at its pin when they run (`proof/connect/checkout.py`). The image
holds what Connect runs on (the `full` stage): Python 3.11, a virtualenv from
Connect's own lock at its pin (`/opt/connect-venv`, the environment
Connect's own tests run in), the libraries Connect's Dockerfile installs for
GeoDjango, and the two services its `docker-compose.yml` starts, Postgres 15
with PostGIS and Redis, which a Connect proof starts as its own processes.

The Connect runtime is its own stage over everything else, so it can be built
over an image this recipe already made, in about a minute:

```bash
docker build $(node proof/image/build-args.mjs) --build-arg FULL_BASE=<image> \
  --target full -f proof/image/Dockerfile -t nova-proof:dev .
```

Vellum is not pinned on its own: the harness runs the build HQ vendors at its
pin, and the image's self-test (`proof/hq/test_boot.py`) holds HQ's
`version.txt` to the research's Vellum pin, beside each checkout's commit and
HQ's offline boot.

## Reading a failure

A check is one test per document (`test_every_export_meets_the_bar[<id>]`,
`test_identity_survives_the_next_publish[<id>]` and the rest). When it fails,
its message says which of three things happened
(`proof/checks/registers.py::Reconciliation.explain`):

- **differences no entry names**: a new failure. They are listed by class
  (check, artifact, structural path), with one example of each;
- **an entry the check no longer shows** on its document: a defect fixed, or a
  symptom moved. Move the entry to `proof/fixed-defects.json` in the same
  change ("Fixed defects"), or find where the symptom went;
- **an entry every one of whose differences another entry also holds**: one of
  the two is redundant.

Where a difference no entry names is in the class of a fixed defect, the
message says which: the defect is back, or a new symptom shares its class.
A fixed entry its control no longer shows fails under the control's group,
`control:<id>`, and is repaired only as "Fixed defects" says.

The evidence file (`blocks/<id>/checks/<check>/corpus-<id>.json`) holds every
difference the check found, whether the register held it or not. A difference
names its `check`, `document`, `artifact` (what was compared: `validate_app@A`,
`form:0.1@A`, `suite.xml@toggle/SESSION_ENDPOINTS`, `trace@local.ccz`,
`editor:case list@B@minimum`), `path` (where, with every position and every
name the app authored written `*`, so one symptom has one path on every
document), `at` (the same path with the concrete positions and names), `kind`
(`changed`, `added`, `removed`, `error` or `refused`) and the two values. A
`refused` difference is a comparison that could not run, and its path names
why (`/unbuildable/...`, `/not_admitted/...`, `/status/<HTTP status>`); a
check never reports a refusal whose cause the bar already reports.

What a failure calls for:

- **A defect in Nova**: fix it; or, where the fix is a later step's, register
  its class ("Adding a register entry and its control", below).
- **A spelling no reader of it depends on**: a spelling rule, with the tests
  that run each reader on both spellings ("Spelling rules", below).
- **The harness's own fault** (a comparison that reads a position its reader
  does not, a name kept that is the app's, a refusal that names no cause): fix
  the comparator or the observation, never the register.

A worker that failed to run a group says why in `block.json` and its log; a
problem of the run itself (a fork, a claim, the corpus) is in `serve.json`.
While a group runs, the fork server prints its current observation part and
reader operation to the job log every two minutes, with elapsed time and the
last completed native operation and observation part. HQ editor positions, Web Apps
viewports and device walk ordinals locate slow work without logging scripts or
form values. The server can report a worker waiting on a reader even if the
worker produces no more output.

## The corpus

### Where documents come from

A corpus document is one admitted Nova document with what Nova's publish reads
beside it (its Project's lookup data and uploaded media), under an id that is
the same on every run and machine (`proof/corpus/documents.ts`). Six sources
feed it:

- **the native producers' documents** (`proof/corpus/producers.ts`), read from
  the same fixture modules the producers emit from, so every document a native
  proof reads is also held to every check;
- **the workforce documents** (`proof/corpus/workforce.ts`): producer
  documents that also hold roles, personas, place properties, automations and
  worker properties, so every removal kind has a document to land on;
- **the admitted expander corpus**, captured from
  `lib/commcare/__tests__/expander.test.ts`;
- **the targeted documents** (`proof/targeted/`), below;
- **apps made in CommCare HQ** (`proof/corpus/hqAuthored.ts`, the source
  `hq-authored`): one document a base the lane authored in HQ's own pages
  and retained under `proof/hq-apps/<base>/`, D being Nova's first reading of
  it ("Apps made in CommCare HQ", below);
- **a fixed-seed sample of the compiler fuzz generators**
  (`proof/corpus/fuzzSample.ts`: the XForm oracle's and the suite oracle's,
  24 documents by default, plus eight of the expression generator and eight
  of the advanced generator, a third stream of its own). The
  expression family has its own sample: it adds plans to an already drawn
  suite document and never redraws because a target is absent. The advanced
  family's draws are suite draws whose form creates a case an after-submit
  link carries, which makes the creating form's menu advanced
  (`lib/commcare/__tests__/advancedDocArbitrary.ts`), so every check reads
  Nova's own advanced menus and carried cases;
  `proof/corpus/__tests__/fuzzSample.test.ts` holds that its draws at the
  corpus seed hold at least one advanced menu. The original
  24 keep their draws; a select's default maps onto its first drawn option
  after the draw, so the default is offered without changing another draw.
  A document's id
  names its generator, seed and index, so a smaller sample is a prefix of a
  larger one.

Every document passes Nova's strict schema and full validation, or the
emission stops. A document Nova's publish or local export refuses is not a
corpus document: the emission leaves it out and names it, with the boundary's
findings, in the census (`index.json`). The emission holds that list to
`proof/corpus/left-out.json` and stops where it moves.

### Platforms

Every document declares where its app runs (`appSettings.runsOnlyOn`, absent
for Web Apps and Android), and each reader reads it only on a platform it
declares (`proof/CLAUDE.md`, "A reader reads an app on the platforms it
declares"). A document declares the platforms on which none of its uses is
unavailable, as Nova's own rule gives its content
(`lib/domain/platformUses.ts::contentRunsOn`), or what a targeted document
states for its witness; a declaration is never chosen to make the lane pass.
Proof 4 keys a served B or B-edit by the platform set D or D′ declares.
Every release after an editor save takes that set and the case database used to derive the part key.
Every corpus source of a document narrower than both writes its declaration
in the module that builds it (the producer fixtures in
`lib/commcare/__tests__/`, the expander documents and the targeted specs),
except the Connect fixtures, which take `buildDoc`'s derivation, and the
workforce documents, which carry their producer base's. The fuzz generators
draw no declaration: the last step of each generator's `lowerToDoc` maps each
step 5 shape of the draw as the cutover maps a stored app (whole-number
counts, field writes into operations, explicit preloads, `fieldList` on each
labelled group that holds no repeat workers add entries to, and each search's
workflow and whether its forms read the search, through
`lib/doc/searchWorkflowPlan.ts::authoredSearchWorkflow` with Web Apps
declared), then maps the draw through
`lib/doc/platformDeclaration.ts::declaredForContent`, the cutover's own
planner, with no further random call. The draw `fuzz-suite-20260930-8`
keeps its inline Search and date-and-time question in its Android declaration.
The edit kind `setConnectRoles` narrows the app to Android in the batch that
gives it a Connect role, as the builder commits it.
`proof/checks/test_corpus.py::test_the_corpus_holds_each_declaration_and_a_narrowing_edit`
holds that some document declares each of both, Web Apps only and Android
only, and some D′ declares fewer platforms than its D, so no branch of a
reader's policy is left with no document to read.

### Emitting it

```bash
node --conditions=react-server --import ./proof/corpus/entropy.mts \
  --import tsx proof/corpus/emit.ts --out <dir> [--sample <n>] [--seed <n>] [--jobs <n>]
```

CI emits it once, in the `proof-corpus` job; a local run emits it inside the image
unless `PROOF_CORPUS` names one. Every file but `timings.json` is the same,
byte for byte, on every run at one seed, on every machine: the entropy preload
answers every random draw made inside an export from a generator seeded by the
corpus seed, the operation's ordinal and the configuration
(`proof/corpus/entropy.mts`). The seed names no document, so two documents
with the same content export the same bytes. No export draws an id on either
path: a publish derives its ids from the document, and a `.ccz` profile's
`uniqueid` is derived from the app's id and its project space. The ordinals
keep a regression visible: a change that mints an id per export again draws
another value at each ordinal, and proof 1 reports it. `PROOF_ENTROPY=real`
leaves every draw real,
which the weekly audit compares against.

### The layout on disk

`proof/corpus/emitCorpus.ts` documents the layout and `proof/checks/corpus.py`
reads it. Per document, under its id:

- `document.json`: D as Nova stores it, its lookup snapshot and media, its
  source, and where its modules, forms and languages sit on the wire
  (`wire.modules`, `wire.languages`); beside them, `catalog` is
  `materializableCaseTypes(D)`: each type's name, parent, relationship and
  properties' names, effective data types and options. It includes properties
  derived from writers and omits standard properties no author declared;
- `configurations.json`, `verdict.json` (Nova's publish verdict for D);
- `export/<configuration>/`: the captured requests, each a body and a JSON
  sidecar: `create` (the shell), `content` (the update that fills it, naming
  the placeholder app id) and `republish`, with the lookup workbook and media
  upload a sidecar names. Each sidecar carries `"layout": 2`, and an update's
  names `assumedSource`, the fields of HQ's app source its body was built over,
  which the HQ side holds to HQ's own read before it applies the update
  (`CapturedSourceNotHeld`); an import that pushes lookup tables names
  `assumedResources`, what the peer answered for each table before anything
  was sent (its definition under the tag, without the id HQ mints, and its
  rows where the publish compared them), which the HQ side holds to HQ's own
  table and row resources (`CapturedResourcesNotHeld`); and an update that
  met a stop over a person's saves names `confirmed`: each stop, and the
  discards and adoptions the resend sent. Every import's sidecar names the
  capture peer's save counter around it (`saveCounter`, `{before, after}`,
  `before` null for the create), and an update that sent media the counter
  around that upload (`mediaSaveCounter`): the HQ side holds HQ's own
  counter's move over the same write to it (`proof/observe/publish.py`,
  `CapturedCounterNotHeld`), the create by where it leaves the counter, an
  import and a media upload by how far each moves it. An import that removes
  an unused media mapping can advance the counter twice. A
  control retained before the counter was recorded names none, and only its
  imports' acknowledgements are held. Beside each import,
  `<import>.ownership.json` (`create`, `content`, `republish`, and the edit's
  `update`) holds the overlay keys its body writes (`hqImportApplication`'s
  `ownership`, what a deployment's baseline records), which the retained HQ
  reads copy for the first publish
  (`proof/hq-reads/<document>/ownership.json`), proof 6 tells its read back of
  the state that import left (`proof6.py::publish_ownership`, as production's
  re-read is told its baseline's), and no observation reads. A control retained before the shell create holds
  the legacy layout: no `layout` key, one full `create` that is state A's whole
  app, and `assumedSourceProfile` in place of `assumedSource`. The control
  `targeted-hq-side-state` names that profile with an empty
  `custom_properties` under `maximum` (its B and its B-edit): a person's
  save of the app settings page there (`views/settings.py::edit_commcare_settings`)
  runs `edit_commcare_profile`, which sets the key to `{}` under
  `CUSTOM_PROPERTIES`, and the publish the control keeps read the profile
  only for the custom properties Nova owns (`custom_properties ?? {}`,
  `lib/commcare/targetProfile.ts::projectUpdatedAppProfileForTarget` as it
  was captured), so it sent the same bytes over either profile.
  `proof/checks/corpus.py::Export.content` reads state A's app, workbook and
  media from either, so no reader of them asks which layout a directory holds;
  the few that must know ask the marker (`Export.two_imports`), and any other
  value of it is refused by name (`CorpusLayoutError`);
- `import-file.zip`: the HQ import file for D, built by the function
  `/api/compile/json` calls, which `proof/hq/test_import_file.py` imports
  through HQ's own import page (`Document.import_file`);
- `local.ccz`, `local-again.ccz`, one archive written twice, compiled
  without the empty-list text; proof 1 reads the two as its local pair. A
  document with a configuration that holds `USH_EMPTY_CASE_LIST_TEXT` also
  holds the archive compiled with that flag's text, the same export of D for
  that project space, so each configuration has its own local archive. Each
  is an input of the document under the `local` role of `inputs.json`, the
  bar admits each, the manifest classifies each, and Core's sessions,
  Formplayer and the devices take the archive of the configuration they
  observe. A control retained before the archive per configuration holds one
  `local.ccz`, which proof 3 compares with every configuration's A;
- `local-refused.json`, in place of the local archives, where the project
  space's app keeps a custom base URL whose origin is not the server's own:
  Nova's download makes no `.ccz` for that project space
  (`lib/deployment/runtimeTarget.ts::workersSentElsewhere`), and the capture
  answers its refusal (`proof/corpus/publish.ts::localCcz`), which the
  document states as `{reason: "workers-sent-elsewhere", host, server}`
  (`Document.local_refusal`; `edit/local-refused.json` for D′) under the
  `judge` role of `inputs.json`. The bar holds it to A
  (`proof/checks/bar.py::local_outcome`: a document that declares Android
  carries the archive or states the refusal its base calls for, never both and
  never neither, at `local@D`), proof 3 compares A's and B's sessions with no
  local run, no device or Formplayer walk of an archive runs, and a base's
  value expectations at the local archive are left out of its
  `expected.json`. The base `hq-kept-settings`, which keeps
  `https://example.org/hq/`, states it;
- `edit/`: the edit batch with its footprint (`batch.json`), D′
  (`document.json`), its verdict, its `update` capture per configuration and
  its `local.ccz`;
- `expected.json` and the restores it reads, on a targeted document and on
  an app made in HQ (whose expectations and their `restore.xml` are the
  base's hand-written ones, `proof/matrix/hand/<base>/`, one expectation for
  each state it runs at, `<id>@A`, `<id>@B` and `<id>@local`);
- `authored/`, on an app made in HQ: what its A is made of, copied byte for
  byte from `proof/hq-apps/<base>/` (`app.json`, `seed.json`, and
  `media.json` with `media/`, `tables.json`, `places.json` and
  `practice-workers.json` where the base holds them), so the document's key
  names every byte of A; beside it
  `first-publish.json` (`{"changes": [{"id", "places"}]}`), the
  first-publish changes the reading predicts, each with the places it stands
  at ("First-publish changes"). Such a document has one
  configuration, the base's (`base.json`'s, as both `minimum` and
  `maximum`, with no single flag), holds no `create` or `content` capture and
  writes `export/minimum/` alone (the republish over A and D′'s update), and
  carries no `hq-side.json`;
- `hq-side.json`, where the document carries what a person saves in HQ over
  A before Nova's next publish, and what that publish then does
  (`republish`, with `stopCode` where it `stops`);
- `inputs.json`: the digest of every file a check reads, by the part of the
  document's HQ tree that reads it.

`<corpus>/native/` holds the native proofs' products, which CI's `proof-corpus`
job writes beside the corpus (`python3 -m proof.native.produce`), and the
reader bundle (`native/reader/`, `produce_reader` over
`proof/reader/build.mjs`): `reader.mjs`, Nova's reader of HQ's apps built to
one file; `reader.json`, its digest; and sharp's runtime for the producing
platform (`node_modules/`, each file named with its sha256 in
`runtime.json`), so the image's Node runs it with no checkout
`node_modules`. Every judge that runs it holds the runtime to `runtime.json`
by name (`proof/checks/readerbundle.py::held_runtime`), as CI's comparison of
the products does (`proof/ci/products.mjs`), which compares the runtime by
what it is across architectures.

### Configurations

Each document is checked under the project spaces its `configurations.json`
names (`proof/corpus/configurations.ts`), each building at CommCare 2.57.0,
the highest minimum version HQ's feature support names:

- `minimum`: the flags Nova's publish check requires of a project space for D
  and D′, and case search where Nova requires it;
- `maximum`: the minimum and every app-building flag a gate entry classes as
  target-owned;
- a single-flag configuration, the minimum and one flag, for each flag a
  reproduction names.

Sync cases on form entry and CommTrack are each off, but where a reproduction
turns one on for the document (`CorpusDocument.projectSettings`:
`targeted-sync-on-form-entry-web-apps`, and the control `targeted-supply-point-read`).
A document whose verdict requires sync on form entry off
(`minimumConfiguration.syncCasesOnFormEntry: false`, where Nova's publish asks
the `form-entry-sync-off` confirmation) may not turn it on: the corpus
refuses one that does (`proof/corpus/entryWriter.ts`), since a check runs only
against a target Nova's publish accepts. A document whose verdict requires
CommCare Supply off (`minimumConfiguration.commtrackEnabled: false`, where
Nova's publish asks the `commtrack-off` confirmation) may not turn it on.
A flag a verdict lists in `minimumConfiguration.flagsOff` is never on in its configurations.

The plan privileges a document's content needs are HQ's to say: the lane
derives them where HQ runs, from the apps Nova sends, one rule per privilege
gate (`proof/checks/configurations.py`), so the emission never starts HQ.
Web Apps (`CLOUDCARE`) is one of them where an app Nova sends declares it,
which every app sent before step 4 did (finding 64). Web Apps lists an app
only in a project space that has it, so the configuration of every document
that declares Web Apps grants it and every app such a document builds is one
Web Apps runs (`_needs_cloudcare`: an app body that carries
`cloudcare_enabled: false` needs none, and one that says nothing needs it).

Each document publishes with the confirmations its content needs: Nova's
publish asks a person to confirm each plan privilege its app needs, since no
API key reads a plan (`lib/commcare/planPrivileges.ts`), and every
configuration grants them. `proof/checks/test_corpus.py` holds the plan
privileges Nova's verdict names for D and D′ (`verdict.json`'s
`planPrivileges`) equal, on every corpus document, to the ones these rules
derive from HQ's own model of what the publishes sent, Data Forwarding among
them for a Connect app; Web Apps is not among them, since Nova reads it after
a publish and confirms nothing about it.

### Edit batches

Every document but a targeted one carries one edit batch
(`proof/corpus/editBatches.ts`), drawn from one mutation kind the reducer
defines, targeting the document's own entities, and kept only when Nova's real
commit gate admits it, the commit kernel's placement rule admits it as an
editor's save over D's holds as the latest recording
(`lib/db/placementAuthority.ts::placementChangeRefusal`), D′ differs from D,
and Nova's publish accepts D′. The fixed documents' batches are balanced so
every kind lands on one of them, a targeted document's written edit counting
as one, and the emission fails, naming the kind, when one lands on none. The
kind `holdPlacements` is an edit that strands a hold in Case Management's
slot, planned with its move by `lib/doc/identityMoves.ts::withIdentityMoves`
as an editor's batch is; no editor gives birth to a hold, so it lands where D
holds one, `targeted-held-placement`'s written edit, which stands for the
kind because it moves a hold. Each batch's
footprint (`proof/corpus/footprint.ts`) is what proof 5 holds everything
outside of.

### Adding a corpus document

- **From a native family**: add its scenario to `produced()` in
  `proof/corpus/producers.ts`, with the lookup data and media its Project
  holds. The fixed documents' edit batches are balanced together, so adding
  one can move another's batch, and with it that document's records.
- **From the expander corpus**: an admitted document `expander.test.ts`
  captures joins the corpus by itself.
- **A targeted document**: below.

### Targeted documents

A targeted document (`proof/targeted/`) shows one defect part's symptom with
values fixed by hand: one per work item 12 row no other corpus document shows,
and one per symptom only the fuzz sample shows, since the sample's size is the
budget's and a register entry must never depend on it. Each is written as the
document it must be, a `buildDoc` spec with every identity named from the
document's id (`targetedUuid`), and made the way an editor makes one: Nova's
diff planner turns the empty document into it as one mutation batch, and
Nova's commit gate admits that batch (`proof/targeted/build.ts`); a planner
that dropped or reshaped anything stops the corpus there, by name. It carries
the hand-fixed values the intent check holds Core to (`expected.json`,
`proof/targeted/expected.ts`, with the restores they read,
`proof/targeted/restore.ts`), and no edit batch but the one it writes: where
its symptom shows on Nova's publish of an edit, it writes D′ too, which Nova's
planner makes from D as one batch and Nova's gate admits over D. A D that
holds placements has them laid on as the recording that wrote them would; the
edit's content is planned with those holds as they are, the moves it needs are
appended by `lib/doc/identityMoves.ts::withIdentityMoves`, and the commit
kernel's placement rule must admit the batch as an editor's save, so a D′
holding any other placement stops the corpus by name. Adding one
changes no other document. Where its symptom needs it, it names what a person
saves in HQ over A (`hqSide`, written as `hq-side.json`) and project
settings every configuration holds (`projectSettings`).

The harness's own tests also use targeted documents when their contract
needs a precise edit. `stableWitnesses.ts` keeps the two parent-registration
edits that reorder a child menu's frame, and a purpose edit whose republish
and update have identical bytes with a real case-writing form. The intent
self-check independently observes B and B-edit with matching complete keys,
requires a parsed form and its authored data-dictionary property, and retains
both records under the block's `witnesses/wire-equal-intent/` directory.
`targeted-ancestor-index-names` witnesses a form's read of a case above its
own through the index the app links it by (`advancedModule.ts::ancestorWalk`):
a member linked to its household as `home`, read from a basic menu and from
an advanced one (each a Hidden Value, a question starting on the read and a
note shown while it is blank), and a pledge extending its household as `host`.
Its intent values open each form on a case the restore links to the Hill farm
only under that name (and a member holding a `parent` index to another
household beside it), on HQ's build and on Nova's archive, so a read through
`parent` would read blank or the other household.
`targeted-save-to-case-read` is defect 3's last clause: one form writes a
property through a case operation alone and another validates an answer
against it and against a property an ordinary field writes, so HQ's form
builder warns about the first read and not the second.
Six documents hold menus that show their forms in the menu above and registration
from the case list (`formsInMenuAbove.ts`, `formsInMenuAboveNested.ts`,
`formsInMenuAbovePrefixes.ts`, `registerFromCaseList.ts`):
`targeted-forms-in-menu-above` is the starter shape and its neighbours, with a
link and an entry point into a form the first menu lists, a menu above off the
menu whose submenu keeps its screen, and an edit giving that menu its own screen
again; `targeted-forms-in-menu-above-nested` holds submenus that show their forms
in a parent that keeps its screen, case first and forms first, with their
conditions, the previous screen and links into them;
`targeted-forms-in-menu-above-registration-only` is a first menu whose one form
registers a case, with a link and an entry point that open with that form's
computed datum ahead of its command; `targeted-forms-in-menu-above-one-case` is a
first menu whose forms open one chosen case. The Visit deep link opens a specific
patient. After Previous, Android keeps the patient on the first menu and Formplayer
rebuilds a fresh choice for Check.
`targeted-register-from-case-list` offers one registration form per case
type from every host shape both platforms run (case first, a bare case list, a
parent chosen first, a tile, a submenu, an ordinary search, a screen that lists
forms first, two hosts offering one form, a form with its own after-submit), with
an edit changing where a worker goes after registering; and
`targeted-register-from-case-list-web-apps` holds the two hosts Web Apps alone
runs, one whose forms read the search and one that selects several cases.
The control `targeted-supply-point-read` keeps a form that reads the
session's supply point in a project space with CommTrack on (finding 68); its
document left the corpus when Nova's gate began refusing the read. The form
parser now refuses it as `unknown-datum` before a document can hold it.
`targeted-media-slots` holds a question's
label image, sound and video inside a group, beside a hint and a validation
message that carry text alone (defect 16 took media off a hint, a validation
message and a group's or repeat's label); it is the one targeted document
that carries uploaded media (`TargetedSpec.media`).
`proof/formplayer/test_media_slots.py` and `proof/webapps/test_media_slots.py`
write the form as Nova emitted it before defect 16 (`proof/formplayer/media_slots/`)
over a fork of its published app, and of `media-rich`'s, and read the slots on
Formplayer and in the Web Apps client.
`targeted-missing-media` names a picture, a sound and a second picture on
every slot a worker meets media on: a question's image and sound, a choice's
sound, a menu's icon, a form's sound, a case list's image column and its
Register action's icon. `proof/formplayer/apps.py::with_missing_media` takes
their files away over a fork of its published app, as an app made in HQ can
hold them: three paths lose their multimedia map entries, and the second
picture's file is deleted from the project space while its entry stays.
`proof/webapps/test_missing_media.py` and `proof/android/test_missing_media.py`
read what each runtime then draws on each slot, the reading Nova's bring-in
decides a reference with no file by.
`targeted-capture-widgets` holds one question of each kind a worker answers
with a gesture (an image, a sound, a video, a document, a signature and a
location), which `proof/webapps/test_widgets.py` holds Formplayer's walk and
the Web Apps client to answering as a worker does.
These documents join the emitted corpus without joining balanced edit
assignment. `targeted-form-link-hidden-target` is the Formplayer runner's:
three forms each link to one target, a shown form, a form and a menu whose
display condition is false for the lane's worker (a target off the menu for
every worker is `targeted-hidden-from-menu`'s), which
`proof/formplayer/test_end_of_form.py` runs on Formplayer and on Core, and
`proof/android/test_navigation.py` on Android (finding 58).
`targeted-hidden-from-menu` passes with no entry and no control: a menu and
two forms off the menu (`hiddenFromMenu`), one keeping a display condition
for when it is back on the menu, reached by after-submit links and by entry
points with and without `ignoreDisplayConditions`, which
`proof/formplayer/test_end_of_form.py`, `proof/webapps/test_links.py` and
`proof/android/test_navigation.py` read on each runtime.
`targeted-multi-select-destinations` holds one follow-up for each
after-submit destination a menu offers (`module`, `firstMenu`, `parentMenu`
and `previous`), in menus that select several cases and under them, which
the same three tests read. `targeted-several-case-close` holds three close
forms in a menu that selects several samples, each closing every chosen
sample with a close-only block in that sample's row of the selected cases:
one whose close condition holds (the block in the row's
`nova_condition_close` group), one whose condition does not hold, and one
with no condition (the block directly in the row's `nova_operations` group),
beside a menu that selects one sample, whose close form carries the value
check. The lane's walk chooses one case from a list at a time, so
`proof/formplayer/test_several_case_close.py` chooses two of the three
samples together, as the Web Apps client sends a selection of several, and
reads HQ's own records after each form: where the condition does not hold,
the instance holds no case block, and each chosen sample stays open with no
transaction of the form and its dates unmoved; where it holds, and where
there is none, each chosen sample is closed by the form; and the sample
left unchosen is untouched in every run. `targeted-empty-list-no-english` is the
Web Apps driver's: an app written in Spanish alone, whose empty-list message
`proof/webapps/test_empty_list.py` reads in Web Apps before and after HQ's
module settings save (finding 41), and whose second menu lists no case, so
the lane's own walk of each state shows the client that message too and
proof 4's records hold it (`webapps@module settings@*`).
`targeted-hq-side-state`, `targeted-hq-side-owned` and
`targeted-hq-side-lookup` carry what a person saves in HQ over A: the first a
UI translation, the add-ons section saved with Menu Mode on (every add-on as
the section posts it, the rest off), a CommCare setting (`cc-autoup-freq` at
`freq-daily`) and a build profile, whose republish proceeds with no discard,
since Nova owns none of what they change; the second Auto Capture Location
and a required Android app, two settings Nova owns and writes on every
publish, over which Nova's republish stops (`hq_changed`) and goes through
only once the person confirms the discard (`republish: "discards"`), writing
Nova's values back, and proofs 2 and 3 hold exactly the differences that
discard makes to its statement (`proof/checks/discards.py`); the third a
lookup table and its `lookupTable` save, over which Nova's republish stops
before it sends anything (`hq_table_content_unsupported`, defect 5), so no
B exists and HQ's table stays as the person left it.
Ten documents (`proof/targeted/documents/hqChanges.ts`) carry saves a
person makes to an app's content, each through the view a person's save
reaches (`proof/observe/hqside.py`): `targeted-hq-changes-label` a label
reworded in the app's first language in HQ's form builder, in an app with a
second language whose text is kept and marked for review; `-resave` a form
the form builder opens and saves with no change, whose bytes its save writes
again; `-questions` a question
added and one removed (`patch_xform`); `-form-setting` where a form goes
after it (`edit_form_attr`); `-case-management` one more answer saved to the
case (`edit_form_actions`); `-menu` a menu renamed and a column added to its
case list (`edit_module_attr`, `edit_module_detail_screens`); `-forms` a form
deleted and a survey added with its questions (`delete_form`, `new_form`,
`patch_xform`); `-order` a menu and a form moved (`rearrange`);
`-location-list` the location list setting set to both lists (`appAttributes`);
and `-media` the picture a question shows replaced under its path on HQ's
media page (`hqmedia/views.py::ProcessImageFileUploadView`), the person's
picture among the Project's files, so the bring-in's publication of it
finds it by its bytes. The resave and the location list state `records`,
each a review that reads the saves as the same app (the location list's
listing the setting Nova's next publish sets back), the other eight
`brings-in`, each with the document the bring-in gives, made from D by Nova's
planner and admitted by Nova's gate (`proof/targeted/build.ts::broughtInDocument`),
and the media document also publishes over the same save
(`alsoPublishesOver`). The capture's peer keeps the files of each upload and
the app's `multimedia_map` as HQ's bulk upload and image upload leave them,
and serves each file Nova reads to settle a path by its content
(`proof/corpus/targetPeer.ts`, held by `proof/corpus/__tests__/peerMedia.test.ts`
to a map entry HQ wrote); `proof/corpus/__tests__/bringsIn.test.ts` holds the
capture of each document to its statement in ordinary CI. The form builder's saves run in the unit's editor
driver: `proof/editors/vellum.py::open_and_save` makes the run's one edit
between the open and the save (`steps/vellum/edit.js`, the way
`hq-side.json`'s `edit` names), between the unit's scopes, as proof 4 runs
the builder, so the in-band audit can rerun it in a fork of the unit.
`targeted-save-to-case-shapes` (`proof/targeted/documents/saveToCaseShapes.ts`)
holds every Save to Case shape Nova writes (a root create, a keyed create, a
create in a repeat, a conditional update, a close, a several-case form, the
own arm in a block, the own close's block) and one form with no Save to Case
operation whose validation holds a lifted count ("Plan a round"). Its first
publish is what the base `hq-nova-then-builder` saves again in HQ's form
builder, so a change to its capture changes that base too.
`targeted-attribute-display-condition` holds defect 2's fix where a session
reaches it: one case-first menu with two follow-up forms, shown when the
selected case's `status` is `open` and when its `owner_id` is `handover`,
which the lane's case is not, so Core's sessions on both paths list the
first form alone and its `expected.json` holds the two reads true and false.
`targeted-gps-question` is a survey menu whose one form holds one GPS
question in an app that is not a Connect app, so the local archive writes
the bare `pollsensor` HQ's build writes for it (finding 34). With
`targeted-survey-menu`, `targeted-attribute-display-condition` witnesses the
two form-list settings at both values: the first turns saved forms off and
incomplete forms on, the second the reverse. `targeted-datetime-ordering`
(finding 56: a survey form that orders two date and time answers an hour
apart, and a follow-up form that orders two case properties held as text)
and `targeted-datetime-operands` (finding 56 on the operands
`targeted-datetime-ordering` lacks: a Hidden Value copying a date-and-time
property ordered against `now()` under a fixed clock, and two case list
filters, one ordering such a property against a literal and one ordering
two of them) are witnesses of finding 56's fix, their entries held on their
controls, and `targeted-datetime-equality` (finding 75: a case list filter
asking for a date and time equal to a literal and one asking for it not
equal, over a restore in HQ's stored spelling, and an advanced Search
input's equality on `date_opened`, which no device evaluates) of finding
75's fix, its entries and its search's walk stop held on its control. `targeted-case-id-column`
(finding 57: a list showing `case_id`, with a hidden order rule over
`owner_id`) is a witness of the fix, its entries held on its control, and
`targeted-attribute-columns` keeps every column over `case_id`, `owner_id`
and `status` Nova writes in every run: an expression column over the
attribute, a hidden `case_id` column whose rule HQ joins to the shown one,
and a shown link over `status` whose sort row HQ carries in a field of its
own. Two more pass with no entry and no control:
`targeted-hidden-calculated-column` (defect 16: a calculated column hidden
from both screens that reads a lookup table, so the entry declares the table
and the list's search finds a case by the looked-up label) and
`targeted-tile-hidden-order` (the corrected tile clause: a tile ordered by
two columns hidden from Results, each a sort row with no stored column, one
over `owner_id`). `targeted-label-sort`'s third menu (defect 10) is a list
with no order rule over every column kind that keeps a sort key, its first
column hidden, ordered by its first shown column on both paths. Five
documents left the corpus when Nova's validator began refusing what they
showed, and each control keeps it: `targeted-reserved-question-names`
(finding 70), `targeted-form-root-read` (finding 71: a calculation and a
repeat's count over `/data`, and a repeat's ids query over it),
`targeted-parsererror-node-name` (finding 43: a question named
`parsererror`, which stops HQ's form builder opening the form), and
`targeted-connect-deliver-key-names` (finding 60: deliver units named
`deliver` and `work_area_update`), whose learn counterpart left with no
control; the Connect proofs write each such name by hand
(`proof/connect/conftest.py`). `targeted-invalid-question-ids`,
`targeted-invalid-connect-ids` and `targeted-reserved-node-names` hold what
Nova writes in place of the ids and names it refuses (defect 15, finding
43), and each control keeps the refused ones. `targeted-shared-property-sort` holds two menus: a shown and a hidden
column over one property, and a list whose image map carries the order rule
beside a hidden column over the same property, the one shape where a sort
key on another field would change what a fuzzy search finds (finding 51);
its control holds the rule on the hidden column, which Nova now refuses
(`CASE_LIST_SORT_PROPERTY_AMBIGUOUS`).

`targeted-hyphenated-question-ids` holds question ids with hyphens (`first-name`, `copy-1-of-age`,
`a-`), two groups whose paths differ only in where a hyphen falls, a question beside each generated
name a hyphen could collide with, and an edit that renames two of them.
`targeted-case-type-names` holds menus of the case types `case`, `parent`, `1st-visit`, `-flagged`
and `2024`, a read of the type `case` written `#record/case/region`, and a Save to Case block named
by each id Nova mints for a type that is no question ID as it stands.
`targeted-choice-values` holds a single select and a multi-select with one choice each, and choice
values holding an apostrophe, a double quote and a backtick, each compared in a display condition,
saved to a case and shown in a case list column.
`targeted-lookup-names` holds a table whose tag and column names hold hyphens and one column name
that starts `XML`, read by a select, a calculation, a calculated column, a case list filter and two
display conditions, the three slots CommCare HQ's build rewrites as text among them.
`targeted-search-field-names` holds a Search field named `first-name`, read by a filter and by the
forms the search opens.
`targeted-case-write-names` holds saves to `state`, `category` and two hyphenated properties, from a
form's own case and from a Save to Case update of a parent, each read back by a follow-up form and a
case list column.
`targeted-connect-deliver-hyphen-ids` holds a deliver unit and a task whose ids hold hyphens, on
Android only, with an edit that renames both.
`targeted-connect-learn-hyphen-ids` holds a learn module and an assessment whose ids hold hyphens,
on Android only, with an edit that renames both.

`targeted-tile-group-filter` holds a grouped tile list with and without text in its filter: Core's
rows, the groups in the order of each one's first match, and in `proof/webapps/test_tiles.py` the
client's cards, each one its group's first match. It is the rule Preview's cards follow
(`lib/preview/caseTileGrouping.ts::tileGroupCards`).

`targeted-blank-labels` passes with no entry and no control: a question whose
label is blank in every language and carries no media, one with label media
and no text, and a choice with media and no text, which two saves in HQ's
form builder leave as they are and HQ builds. The focused
`stableWitnesses.test.ts` holds every emitted byte to an emission after an
unrelated document advances the fixture counter and changes that balance.

`targeted-expression-renames` holds relative, current and absolute question
paths, typed case queries and case queries whose property identifies one
type, and static choice identities across one batch that renames, moves and
changes an option value. `targeted-expression-property-renames` holds the
same case-query references across the separate command that renames their
case properties. `targeted-session-reads` holds session datum
identities: a selected case, a new case, a new child case, the worker's
record and a tile group's parents, and, in a form that works on several
cases, the cases chosen together (`count(instance('selected_cases')/results/value)`).
Its edit gives the source menu a parent,
so a datum's physical name changes while the reference keeps its identity.
`targeted-form-link-session-reads`, `targeted-nested-menu-session-reads` and
`targeted-tile-session-reads` hold the corresponding native runtime scenarios.
`targeted-instance-reads` reads lookup tables and flat locations in form logic
and in a form link's condition, and counts, in each entry of a repeat, the
table rows whose code is the entry's own answer, a form read inside a row
predicate that Nova prints `current()/../region`; `targeted-inline-search-reads`
reads what the search found in the forms of a menu whose forms read the search
(`formsReadSearch`, CommCare's inline search), a search answer in the menu's
case list registration form, and the same answer in a hidden value of a form
of that menu and in its calculated column; and
`targeted-text-reads` reads `jr:itext` and `jr:choice-name` in two
languages. Each passes with no entry and no control. The first two are also
native scenarios: `LookupRuntimeTest` and `LocationOwnerRuntimeTest` read
`targeted-instance-reads`, whose places copy the location family's skipped
fixture so HQ's own serializer writes them, and `SearchRuntimeTest` reads
`targeted-inline-search-reads`. Core's evaluate seeds no search's results, so
those reads hold no hand-fixed value and every walk of their documents reads
them; a several-case selection is a datum given the list of case ids chosen
together (`Evaluate.java::selectSeveral`), which `targeted-session-reads`
counts on HQ's builds of A and B.
`targeted-csql-composition` holds one search per authorable CSQL construct,
so `csql@A` compiles each under every configuration; what each finds is the
`csql` native family's.
`targeted-datetime-split` is the date-and-time split: the shared original
`lib/doc/__tests__/datetimeSplitFixture.ts` with Nova's planner's splits applied
(`lib/doc/datetimeSplit.ts::planDatetimeSplits`), a writer that starts from the
case and keeps its validation, and two non-writers read by a constraint, a
label, a relevance comparing the two joins and a Hidden Value making the same
comparison. Its expectations answer each date and time question with a wall
clock and read the join back on the local archive: the writer's and a
non-writer's clock (through `coalesce`, since Core's `format-date` of a node
rounds its date to the day), and one join later and earlier than the other.
It declares nothing, since the split runs on both platforms, so every reader
reads it, and HQ's two editor saves of each form hold the typed bind of the
joined value. It passes with no entry and no control; the
`expression` native family's `DatetimeSplitRuntimeTest` runs the same forms in
Core in four device zones.
`targeted-platform-declaration` narrows an app from both platforms to Android
only: D is a follow-up form whose text question writes the patient's note,
and D′ declares Android only and adds a date-and-time question the narrowing
admits, so the gate judges the two as one batch. At A every reader reads it,
the client replaying it; at B-edit Formplayer's walk answers the date and time
question as Core's session does, a device walks it, and the client does not
replay it. It passes with no entry and no control.
Their Core families read these targeted archives on both export paths, so
the added scenarios do not change another fixed document's balanced edit.
The native package's cache key includes the five target directories the native
adapter names (`proof/native/steps/session_reads.py::DOCUMENTS`, read by
`proof/store/queue.py::PACKAGE_DATA`), including when a sampled corpus index
does not list them; their files remain available to the native reader.
`targeted-sync-on-form-entry-web-apps` is `targeted-sync-on-form-entry`'s app
declared Web Apps only and published with sync cases on form entry on, which
Nova's publish accepts for an app no phone runs (it asks the
`form-entry-sync-off` confirmation only of an app that declares Android). It
carries defect 21's `requests` class, which the Case List save shows under that
setting, and has no control of its own: the entry keeps
`targeted-sync-on-form-entry`'s. `targeted-sync-on-form-entry` itself is
published with the setting off from step 4, so its two paths agree, and its
control keeps the session from before the fix.
`targeted-preview-android-renders` holds the three Android readings Preview's
rule table (`lib/preview/platform.ts`) waits on, which no source reading
settles: a survey whose label question writes a single newline, a Markdown
image and a raw tag (Markwon's rendering), a custom tile whose three cells are
aligned top, middle and bottom (`EntityViewTile.java::computeGravity`), and a
follow-up form updating the visit's status with an entry point, launched on a
case no project space holds (what a phone does with a form it cannot process).
It declares Android only, so Formplayer and a device read it and no client
replays it, and it passes with no entry and no control. Its three readings are
`proof/android`'s `test_form_reads.py::test_a_markdown_label_renders_as_markwon_renders_it`,
`test_case_lists.py::test_a_tile_cell_takes_only_middle_vertical_alignment` and
`test_navigation.py::test_an_entry_point_to_a_case_the_phone_lacks_opens_blank_and_its_completion_is_read`,
each asserting what the device showed, so a change in Android's behavior fails
the lane.
`targeted-styled-value` holds the order in which a runtime shows a label's
value: a question labelled `Styled ` then a Hidden Value calculated as
`'**x**'`. Core splices the value in as written, so its intent expectation
reads the label `Styled **x**` on the local archive and on HQ's build; a
device draws `Styled x` with the value in bold
(`proof/android/test_form_reads.py::test_a_labels_value_is_formatted_with_the_label`),
and Formplayer hands the client `caption_markdown` `Styled **x**`, which the
client renders with the value in bold
(`proof/webapps/test_label_values.py`). Preview plays the same order
(`lib/preview/engine/labelRefs.ts`), so the two readers' tests are what holds
it; both start a served reader, so the pull request lane leaves them to the
nightly.
`targeted-session-context-reads` reads the session context where CommCare
supplies it, declared Web Apps only, since Android has no window width: its
module shows only when the window width is above 0, shows the width, the clock
drift and the app language in calculated columns, and starts a Search field
from the width, all slots CommCare evaluates while a menu or a list loads; its
follow-up form reads the drift, the language, the app version and the device
id in hidden values. Each runtime gives its own context values, so the readers'
records hold them and proofs 3 and 4 compare them across states; the app
version and device id Formplayer gives are pin facts Preview states for Web
Apps, which the document's `formplayer-session.json` holds and
`proof/checks/intent.py::formplayer_session_values` holds every Formplayer
submission of the form to, wherever a record holds Formplayer's walk.
`targeted-case-list-search-text`, declared Android only, since Web Apps keeps
no case list search text, reads what a worker typed into the case list's
search box in a follow-up form's calculate and in a question's relevance, as
the guarded `session/data/stringquery`; a device's walk taps cases without
typing, so it reads the blank. Both pass with no entry and no control, and the
`expression` native family's `SessionContextRuntimeTest` runs the same guarded
reads with each node present and absent.
Three documents hold defect 26's fix, each passing with no entry and no
control, its intent a value check of one form's answer (`./echo.ts`); the
order each runtime runs the destinations in is held by proofs 3 and 4 over
their walks and by the `form-link` native family. `targeted-form-link-chain`
holds a form with three every-time destinations, the first with one of its
own, so Core's session and a device run them in the author's order and
Formplayer and the client only the first, and a form whose two destinations
both hold as alice; its D′ moves a destination first (`moveFormLink`), so
proof 5 runs over a reorder. `targeted-form-link-otherwise` holds a form that
starts itself again (`this-form`), two forms that link to each other, a follow-up
for each built-in Otherwise its menu offers, an otherwise link carrying the
household and the member, and a link to a submenu HQ's form settings page
offers; `proof/views/test_form_link_targets.py` holds that page's targets for
each of its forms to the ones Nova admits
(`proof/views/fixtures/form-link-targets.json`, written by
`lib/commcare/__tests__/formLinkTargets.test.ts`).
`targeted-form-link-carried-case` holds the held-case guard: three
destinations to one form carrying a literal no case holds, the member the
form creates and a case of the wrong type, so only the second opens, and a
form whose guarded destinations both fail, so its Otherwise does; every case
its walk reads it makes itself. `targeted-form-links-hidden-and-fallback`
holds the shape the form-links migration gives the form whose save once
dropped a link and cleared its fallback
(`lib/doc/formLinkSemanticsMap.ts::mapFormLinkSemantics`), and its control
keeps the bytes and symptoms from before the fix.
`targeted-list-first-places` adds a location question behind a searching
menu of an app that declares Web Apps. Before step 5 the menu listed first,
and HQ's Case List save turned it search first (defect 21), which changed the
runs that reach a location and the viewport each client replay uses. Its
retained control keeps three proof 4 classes beside the list-first symptoms
`targeted-list-first-web-apps`' control keeps: added runs, changed viewport
values, and a removed viewport member where the longer desktop run list
displaces a small-screen run at the same position, the two viewport kinds
registered separately. From step 5 both documents open on Search first, which
the Case List save keeps, so each is the witness of the fix and its entries
are fixed ones held on its control.
`targeted-query-repeat-placements` holds each placement defect 25's fix
gives a query repeat, in a survey declared for both platforms: `visits`, over
`'a b'` at the root, in model iteration; `readings`, whose query reads the
answer `site`, in the count placement; `children`, in the count placement
inside the user repeat `households`, its query reading the household's own
answer; and `stock`, in the count placement, whose results shrink once `site`
is answered, with a case created for each row. The intent check holds Core
to each one's rows: `a` and `b`; the rows the answer's query finds; each
household's own ids; and after the shrink only the rows still relevant, with
their case blocks, in the submission. Proof 4 holds each placement a fixed
point of both Vellum saves.
`targeted-repeat-count-whole` holds defect 30's fix: repeats counted by an
integer question, an integer single select (`1`, `2`, `3`) and a Hidden
Value calculating `2`, each named by `jr:count` directly with no
`nova_count_<repeat>` node, and one counted by `int(#form/weight div 2)`,
which keeps its node, since a count that is an expression needs one; the
intent check holds the submission's nodes. Neither needs a control.
`targeted-case-writes-one-concept`, declared for both platforms, holds case
writes as one concept, every change a form makes to a case one of its case
operations, the form's own case first: a registration whose own case saves
three answers, is created under a consent select and closed at once under a
choice of an outcome select, with a child at the form's root (`subcase_0`), a
child in each row of a repeat under a select of that row (the row's one
subcase) and a write of the worker's own record; a follow-up whose own case
saves the weight, which opens with the patient's weight, a note, which opens
blank, the household's district through the `parent` index and the risk only
when the worker changed it (`update_mode: edit`, so its configurations hold
`SAVE_ONLY_EDITED_FORM_FIELDS`); a follow-up whose computed write alone takes a
Save to Case block; and a close form whose condition is a choice. Its D′
renames the outcome choice's value, so proof 5 holds the registration's close
condition reprinted. `targeted-load-time-values` holds defect 28's fix: its
weight writer opens with the read of the patient's weight, the form builder's
own default at the question's place, so the note's later default reads the
case's weight, and its export holds no `case_preload`; its retained control
still shows the class. Neither needs a control.
`targeted-held-placement`, declared for both platforms, holds case changes
where a publish put them, as a published app's document does: a follow-up
"Update" whose own case is held in Case Management's slot, and a follow-up
"Weigh" whose own case is held in its Save to Case block because it writes a
computed value. Its D′ adds to Update a computed write, which the slot cannot
hold, and removes Weigh's: the edit's batch carries the move of Update's own
case to its block, planned by `lib/doc/identityMoves.ts::withIdentityMoves`
as every editor's batch is, so proof 1 holds the move inside the edit's
footprint and proof 5 nothing moved outside it, and Weigh keeps its block
though Case Management could now hold its change. Its D's holds are written
by its spec, laid on as the recording that wrote them would
(`proof/targeted/build.ts`), and its edit is admitted by the commit kernel's
placement rule as an editor's save; a written edit that moves a hold is the
corpus's `holdPlacements` batch. The intent check holds Core to Weigh's block
writing the computed weight with its unit. It needs no control.
Five documents (`proof/targeted/documents/advancedModules.ts`), each declared
for both platforms and each needing no control, hold what CommCare HQ receives
as an advanced module, which Nova emits where a create of a menu's form is
carried by an after-submit link into a form of the new case's type, or where a
publish recorded the kind (`lib/commcare/moduleKind.ts`), and defect 24's fix.
`targeted-advanced-module` holds households and patients chosen under their
household, the Patients menu made advanced by a carried extension create: a
registration of the patient (its own open action, under an open and a close
condition) creating an `episode` extending it, carried into "Review episode";
a follow-up loading the household and the patient (a load indexed to the one
before it), writing three answers, closing the household on its load, writing
the worker's record through the worker's load, and creating two indexed visit
cases in each row of one repeat, the second linked to the first; and a close
form. Its advanced forms are what `AdvancedFormRuntimeTest` and
`proof/native/test_advanced_emission.py` run ("The families").
`targeted-extension-carried` holds a menu whose registration creates a
referral extending the client, carried by its link (an advanced open action
whose datum `case_id_new_<type>_<i>` the link matches), beside a basic menu
whose extension create no link carries (a Save to Case block in
`nova_operations` with a `uuid()` id). `targeted-advanced-child-module` holds a
basic case-selecting root menu with an advanced child menu of its type, whose
loads HQ aligns to the root's datums (`add_parent_datums`), and a create
linked to the aligned load, which takes a Save to Case block
(`link-renamed-load`). `targeted-advanced-held-kind` holds a menu advanced by
a carried create, whose first publish records the kind; its D′ removes the
link, and the held kind keeps the menu advanced, so proof 1 sees no move.
`targeted-root-case-block-names` holds a root question `subcase_0` beside a
child create at the root, and a root question `commcare_usercase` in a form
writing the worker's record, the names HQ's build would give the blocks it
appends for those Case Management slots; neither slot
is eligible, so each change takes Save to Case, which `CaseOperationRuntimeTest`
also opens.
`targeted-same-type-child` holds defect 12's same-type row: a basic menu of
patients whose "Add twin" follow-up creates a patient linked to the patient
it works on, in a basic subcase slot. HQ's build writes that link only where
the project space leaves `DONT_INDEX_SAME_CASETYPE` off
(`xform.py::XForm._create_casexml`), so Nova's publish checks
`same-type-child-links` and the form's verdict lists the flag in `flagsOff`.
Beside it, "Add sibling" carries a write condition, so a Save to Case block is
its simplest placement: the accepted counterpart, whose link the flag leaves
alone. Its written D′ gives Add twin the same condition, which moves the
create to the Save to Case block the `same-type-child-links` offer names
(`lib/deployment/placementMoves.ts::placementMoveOffer`), and D′'s verdict no
longer needs the flag off. Configuration sensitivity builds the flag's flip,
which Nova's publish refuses, and holds its differences to the gate's effects.
`targeted-supply-point-text` is a survey in English and French that puts
`instance('commcaresession')/session/data/supply_point_id` in a text
question's label in both languages and, as a string literal, in a hidden
value's calculate. HQ's build gives an entry a `supply_point_id` datum where
the form's source holds that text and CommCare Supply is on
(`suite_xml/sections/entries.py::EntriesHelper.entry_for_module`). Nova's
export writes the label's bracket after `instance` as a literal output and
splits the string there, so no stretch of the source holds the text, before
or after a save in HQ's form builder, and the publish asks nothing about
CommCare Supply. Proof 4's form builder saves and
`proof/editors/test_commtrack_supply_point_text.py` read it: four builds, with
CommCare Supply off and on, before and after the save, none with the step.
`targeted-commtrack-advanced` is the document whose verdict holds
`minimumConfiguration.commtrackEnabled: false`.
`targeted-field-list-flags` holds a group's one screen as its `fieldList`
decides it, whatever its label: a labelled group with the flag, a labelled
group without it, an unlabelled group with it, a count repeat inside a group
with it and a repeat workers add entries to inside a group without it, since
a group with the flag refuses one (`FIELD_LIST_USER_REPEAT`). A group with the flag is `appearance="field-list"`
on the wire and one screen on a device, its count repeat's rows on it
(`FormEntryController.java::getQuestionPrompts`); every other question is a
screen of its own. It declares both platforms, and Preview's paging cells for
each platform are its readings.
`targeted-plain-labels` labels four questions, a select's four choices and
four groups with `*not bold*`, `# 5`, `1. first` and `<b>tag</b>`, once with
`plainLabel`, which Nova writes with no markdown form, and once without, which
Nova writes with one. A device draws a label's markdown only where its text
holds that form (`QuestionWidget.java::setTextFromPrompt`, `setChoiceText`),
so `proof/android`'s
`test_form_reads.py::test_a_label_without_markdown_renders_its_text_as_written`
asserts the plain half shows each text as typed and the other half formatted.
HQ's form builder reads a text's markdown form as its own switch and writes
the form back only where it read one (Vellum `src/javaRosa/plugin.js`,
`item.hasMarkdown`), so proof 4's saves hold both halves as Nova wrote them. It declares both platforms and passes with no entry and no
control.
`targeted-plain-help` asks two questions with the help text `**bold** and a
[link](https://example.org)`, once with `plainHelp`, which Nova writes with no
markdown form, and once without, beside a hint and a validation message typed
with the same symbols, which Nova writes with no markdown form either way, each
a text of its own (HQ's build merges a form's texts that hold the same values,
`XForm.normalize_itext`, so a hint equal to a help would be built as it); its
second form holds `plainText`, so it carries `vellum:ignore="markdown"` and no
markdown form on its label, its choice or its help text. Android draws a help
text's markdown only where its text holds that form
(`QuestionWidget.java::createHelpLayout`), so `proof/android`'s
`test_form_reads.py::test_a_help_text_without_markdown_renders_its_text_as_written`
asserts the first help shows as typed, the second formatted, and the second
form's texts as typed. A form HQ's form builder saved can hold a markdown form
on a hint or a validation message where Nova's holds none; no runtime reads
it, and the spelling rule `hint-validation-markdown-form` erases it, proven by
`proof/rules/test_hint_validation_markdown_form.py` over this document's
first form. Proof 4 compares each save after that rule and
`vellum-attributes`, so whether HQ's form builder adds such a form or drops
`vellum:ignore` on a save is read before any rule, from what HQ stores after
two saves of each form:
`proof/editors/test_text_formatting_saves.py` holds that the hint, the
validation message and the `plainHelp` help keep no markdown form, the other
help keeps its own, and the second form keeps `vellum:ignore` naming
`markdown` and no markdown form at all. It declares both platforms and passes
with no entry and no control.
`targeted-search-workflow`, `targeted-search-workflow-inline` and
`targeted-search-workflow-android` hold what a worker sees first when a menu
searches (`caseSearchConfig.workflow`, absent for search first) and whether
the menu's forms read the search (`formsReadSearch`). The first declares both
platforms and holds one case type and three searching menus whose forms do
not read the search: search first with a visible field and a Search button
condition, search first with only a hidden field, and skip to results with a
visible field. The second, Web Apps only (forms that read the search run in
Web Apps alone), holds search first with only a hidden field and skip to
results with a visible field, whose case list offers its registration form,
under its own label, where a search finds nothing. The third, Android only,
lists first with a visible field, the one place Nova authors list first. HQ's
Case List page draws its Web Apps search workflow selector where the app has
Web Apps on, the project space has `CLOUDCARE` and `SYNC_SEARCH_CASE_CLAIM`
(`views/modules.py::get_module_view_context`, `show_search_workflow`), and
offers search first and skip to default results, and list first only under
`CASE_SEARCH_DEPRECATED_NORMAL_CASE_LIST`
(`partials/modules/bootstrap5/case_search_properties.html`), so proof 4's
Case List saves keep every workflow of the first two, and the third's page
draws no selector. `proof/views/test_search_workflow_offers.py` reads the
page for the first and the third. Each passes with no entry and no control.
`targeted-case-list-menu-item` holds a menu's case list as a menu entry of
its own beside its forms (`Module.caseListMenuItem`), which HQ lists after
the forms (`case_list.show`,
`suite_xml/sections/entries.py::EntriesHelper.entry_for_module`): a forms
first menu, with a registration and a follow-up form, whose entry carries a
label and an image and whose columns show in Details, and a case first menu,
with a follow-up and a close form, whose entry takes the menu's name and
whose columns show in no Details. It declares both platforms and passes with
no entry and no control.
`targeted-commtrack-advanced` holds a menu made advanced by its own content
(a registration's extension case carried by its link), its case list a menu
entry beside its forms, no filter, and the product details Nova writes for
every advanced menu. HQ's build adds a `product_id` datum to that entry where
CommCare Supply is on (`EntriesHelper.entry_for_module`, under
`app.commtrack_enabled`), which Nova does not write, so the publish asks the
person to confirm CommCare Supply is off (`commtrack-off`) and the verdict
holds `minimumConfiguration.commtrackEnabled: false`. It declares both
platforms and passes with no entry and no control.
The eight migration witnesses (`proof/targeted/documents/migrations.ts`, each
spec marked `migrationWitness: true`, so its source is
`targeted-migration:<rows>`) are small apps, one per step 5 migration that
changes the wire or an identity: `targeted-migration-search-workflow` (Web
Apps only) the search workflow, `targeted-migration-case-writes` (Web Apps
only) case writes as one concept, `targeted-migration-attachment` the
attachment mode, `targeted-migration-extension-children` extension child
cases, `targeted-migration-query-repeats` repeats over a query,
`targeted-migration-form-links` form links,
`targeted-migration-groups-preloads` field lists and preloads, and
`targeted-migration-repeat-counts` whole-number repeat counts. Each one's A is
its app's export from before its migration, retained under
`proof/migrations/<id>/` (`python3 -m proof.checks.controls <corpus> <id>
--migration-a`, which refuses any other document), and its B is Nova's
republish over that A of the document its spec holds: the app as the
migrations that have landed leave it, which is the app itself until its own
lands ("A, B and B-edit", "Identity moves"). Together they hold every
placement class of a case block Nova's first publish wrote before step 5, so
HQ's read of each A, which `proof/hq/test_retained_reads.py` retains as
`proof/hq-reads/<id>/app-source.json`, holds how HQ keeps each one.

To add one: write `proof/targeted/documents/<name>.ts` returning
`targetedDocument({id, rows, doc, expected, ...})`, with its id
`targeted-<what it shows>`, the work item 12 rows, finding numbers or harness
contracts it shows
in `rows`, `singleFlags` where its symptom needs a flag beyond the
minimum, and `edit`, `hqSide` or `projectSettings` where it needs them;
list its maker in `TARGETED_DOCUMENTS` (`proof/targeted/index.ts`).
`proof/targeted/__tests__/targeted.test.ts`, in ordinary CI, holds every
targeted document to admission, and `publishable.test.ts` beside it holds
each, and each edit written for one, to Nova's publish and local export as
the emission judges them, so a document whose Project data or export Nova
refuses fails there by name rather than at the lane's emission.

### Apps made in CommCare HQ

The corpus's sixth source holds Nova to apps it did not make. A **base** is an
app CommCare HQ's own pages, models and form builder make in the lane
(`proof/matrix/`), retained whole under `proof/hq-apps/<base>/` and held to HQ
at its pin byte for byte on every lane run. Its corpus document (id the
base's, source `hq-authored:<base>`) is Nova's first reading of the retained
answers (`proof/reader/laneReading.ts::readForLane`, the reader bundle's own
code), under the declaration the base states or the reading's preselected
one. A base whose reading is an account, or whose stated declaration the
reading does not offer, is no document, because a base is made only of what
Nova holds: the emission sets it aside by name (its notice printed and listed
in the corpus's `index.json` as `setAside`) and emits the rest, so the lane
still runs and authors that base again, and the gate fails every run whose
corpus set a base aside ("Authoring bases again", below). Beside D the reading gives what a bring-in of A
records and leaves (`CorpusDocument.hqAuthored`): the ids HQ holds for each
menu and form, each form's `xmlns`, the prefix each keyed create's cases
stand under, the word each case list column of D keeps its field under on
each screen where A stores the property under the word Nova does not write
(`case_name`, `date_opened`, `external-id`; `HqAuthoredFacts.columnWords`),
the files D holds and the path HQ keeps each at, and the lookup
tables D reads, with HQ's rows under the ids Nova's store gives them, managed
in CommCare HQ from A's project space. D holds a file only where the reading
read it: one HQ maps that nothing references, or that only a setting kept in
CommCare HQ names (an Android logo), stays HQ's, as it does after a real
bring-in. So the republish leaves those tables out of its workbook, as a
publish after a real bring-in does. `proof/corpus/__tests__/bases.emitted.test.ts`,
in ordinary CI, emits every retained base as the lane's emission does, so a
base the emission cannot write fails there by name rather than stopping the
lane's emission.

**The tree.** Nothing under `proof/hq-apps/` is written by hand. Each base's
directory holds `base.json` (the registry's row: the one configuration, the
declaration it is read under, `"preselected"` where it states none, and the
entries it exhibits); `app.json`, the app as HQ stores it after one wrap round,
its forms' sources under `_attachments`; `media.json` and `media/` where it
maps media, the lane's stand-in files (`proof/CLAUDE.md`'s seams);
`tables.json` and `places.json` where its project space holds lookup tables or
places, each as HQ's models hold it, the places with the project space's
location fields (`{slug, label}`), which the unit makes before the places;
`practice-workers.json` where it holds a mobile worker in practice mode, each
`{user_id, username}`, which the unit makes again under that id and puts in
practice mode before the app (`hq-kept-settings` names one as its practice
worker, and HQ's build of an app whose practice worker the project space does
not hold raises `PracticeUserException`); HQ's answers to every read Nova's own reading makes (`app-source.json`,
`application.json`, `current-version.json`, and, only where the first
reading asked for them, `project-spaces.json`, `project-spaces-flag.json`,
`source-factories.json` with the source project flags and working resources it consumed,
`lookup-tables.json`, a fixture-row answer for each table read, `location-types.json`,
`locations.json` and `media-reads.json`), so a base keeps only the answers a
reading uses; `seed.json`, the case seed made from A alone
(`proof/matrix/seed.py`); and `expected.json`, `{reads, declaration, claimed,
firstPublish}` from the bundle's first reading of those answers. A base whose
reading does not come in is written under `$PROOF_OUT/hq-apps-unread/<base>/`
instead, with the bundle's whole answer (`reading.json`), and is never
adopted. What a person writes about a base lives apart, under
`proof/matrix/hand/<base>/`: `expectations.json` and the `restore.xml` its
expectations run over, written from what the base's builder authors and never
from a reading, `edit.ts` where the base states an edit (`hq-plain`,
`starter-health`, `hq-case-management`), and, for `hq-plain` alone,
`document.ts`, the document a person wrote, which
`proof/corpus/__tests__/hqAuthored.test.ts` holds the reading equal to by
external key.

**Authoring a base** (`proof/matrix/author.py::authored`): one HQ check under
the base's configuration, with HQ's API access granted beside it, each step a
determinism operation of its own (`matrix:<base>:<step>`): the web user Nova
reads the app as, with its key (`api-user`); the base's `build`
(`proof/matrix/bases/<module>.py`), which reaches HQ through its own views,
models and form writer only; each form `Base.vellum` names opened and saved
once in HQ's form builder; the retained files written to
`$PROOF_OUT/hq-apps/<base>/` (`proof/matrix/retain.py`); and each variant
over it. A starter base is `views/apps.py::load_app_from_slug`'s calls but its
last, `_build_sample_app` (a build of the new app, released): nothing Nova
reads of an app is a released copy of it, and the unit builds A itself. The
shapes several bases share are helpers of `proof/matrix/bases/_pages.py`, and
`lookups.py` and `connect_deliver.py` export the table, select and Connect
block builders other bases import. Each base module’s docstring describes the app it authors.

| Base | What it is |
| --- | --- |
| `hq-plain` | an app holding only what Nova holds, made as a person makes it in HQ's pages and form builder; the one base with a hand-written document |
| `hq-new-app` | an app just made in HQ, read as both platforms, so its first publish turns Web Apps on |
| `hq-saved-pages` | `hq-new-app` after every app-manager section is saved once with nothing changed |
| `starter-health`, `starter-agriculture`, `starter-wash` | HQ's three starter apps, as HQ's template loader makes them, with stand-in media |
| `hq-kept-settings` | every value a project space keeps, each at a choice of its own |
| `hq-languages` | three languages, with the texts a person leaves blank or renames and a menu badge saved in one |
| `hq-menus` | each navigation shape a person sets on HQ's pages |
| `hq-questions` | every kind of question Nova holds, as HQ's form builder writes each, read with date and time questions split |
| `hq-names` | the characters HQ's grammars take and Nova holds |
| `hq-case-management` | each case setting HQ's Case Management page writes and Nova holds |
| `hq-advanced` | advanced menus that load a two-menu chain |
| `hq-nova-then-builder` | Nova's first publish of `targeted-save-to-case-shapes`, saved in HQ's form builder; the one base Nova's emitter can stale |
| `hq-case-lists` | the column formats, sort rules and property words HQ's pages write, with a header's override under the id its stored word names |
| `hq-search` | a search on each menu, as HQ's Case List page sets one |
| `hq-expressions` | each expression Nova's first publish writes another way |
| `hq-media` | media in every place and shape the first publish reads, videos among them |
| `hq-large-media` | a picture and a sound each past Nova's upload cap for its kind, which HQ stores at any size; the picture at a path the first publish moves, so HQ's bulk upload takes it again |
| `hq-lookups` | a form that reads the lookup tables its project space holds |
| `hq-assigned-lookups` | a survey that filters public districts and villages assigned to the signed-in worker |
| `hq-shared-table-journey` | a multilingual visit that keeps its shared lookup through two publishes and the manual installation of the edited app in a second project space |
| `hq-lookup-data` | a table whose field holds a property and two values a row, whose rows hold an attribute, and whose third field one row holds, one holds no value of, one does not hold and one holds empty, read by two selects |
| `hq-lookup-types` | a table tagged `types`, the sheet name CommCare HQ's workbook keeps for itself, read by a select and a hidden value beside an ordinary table |
| `hq-lookup-aliases` | lookup choices whose table tags coincide with the form’s session and location instances, exercised together on both platforms |
| `hq-lookup-name-lists` | a case list whose filter and calculated column read a lookup column named `région`, and a menu with a search its variants change |
| `hq-runtime-name-tables` | tables tagged with every id HQ's form builder holds but `hasOwnProperty`, beside a form reading the worker's places and groups undeclared and a builder-saved form reading each table under its bare tag |
| `hq-places` | a form that reads the worker's place in its project space's organization |
| `hq-connect-deliver` | a Connect deliver app, read as Android only, so its first publish turns Web Apps off |
| `hq-connect-learn` | a Connect learn app |

Three bases state a declaration, each to show a first-publish change that
depends on the person's choice in the review (`hq-new-app`, `hq-connect-deliver`
and `hq-questions`); every other is read under the preselected one, which
its `expected.json` records. A declaration is never chosen to make the lane
pass. Every string, name and value in a base is invented for the lane.

**Adding a base**: write its module under `proof/matrix/bases/` with its
`BASE` row (`registry.py::Base`: its build, configuration, the entries it
exhibits, the forms the form builder saves, a stated declaration and the
worker's place where it has them), add it to `registry.py::BASES` and to
`proof/matrix/bases.json` (`test_registry.py` holds the two equal), write its
hand files, run the lane over `proof/matrix/test_retained.py` on GitHub's
runners or a proof machine, and adopt what it wrote. `test_expectations.py`
holds the hand files to their rules by base: a restore that parses and
matches the seed's catalog, an expectation on every form, one for every
HELD entry the base exhibits in a form or on a case list, a `:before` and
`:after` pair for every first-publish change whose entry holds a `proof3` row,
and a base of several languages or with a case list expectation read under a
declaration that includes Android.

**Adopting what HQ made.** `test_retained.py` writes what HQ made under its
block's output before it holds the committed tree to it, so a failing run
carries the new tree: `python3 -m proof.matrix.adopt <output>...`, handed
every output of the run (one a shard, or the one output of a run on one
machine), merges what the run's blocks wrote by file over `proof/hq-apps/`
and `proof/hq-reads/`, refusing two blocks that wrote one file apart. Two
tests write files of one retained directory
(`proof/hq/test_retained_reads.py` and `proof/editors/test_retained_reads.py`
both write `proof/hq-reads/navigation-base/` and `shell/`), and a sharded run
puts them on different shards, so a committed file the run did not write is
removed only where a comparison of the test that writes it recorded it as
committed and not made (`<block>/retained-held/<tree>/<directory>/<test>.json`,
`proof/matrix/retained.py::Retained.record_held`, one record a comparing
test, which no other test writes or reads): a file another test writes, or
one of a test that stopped before its comparison, stays. Every file is
written whole before it takes its name, and a base's directory takes its
name only once every file of it is written (`Retained.settle`), so a run
stopped partway leaves no `expected.json` beside an old seed; a write left
beside its name (`.<name>.<pid>.partial`) is no file the run made, and is
passed over unread. A file at the top of a block's tree, in no base or
group, is refused by name. `--report --corpus <corpus>` names each base
whose stored app, answers or reading changed, reading the old answers and
the answers as adopting leaves them with the reader bundle of a corpus made
on your own machine (never one inside an output), before anything is
written. A run's output is data its container wrote, so adopt reads every
output through the retained layout (`proof/matrix/layout.py`, which
`proof/matrix/retained-layout.json` declares): each member and held record
opened without following a link, every name, type and size checked before a
byte is read, a held record able to name only a file its directory may
hold, and a run holding anything else, in any output, refused whole, by
name, with nothing under `proof/` changed. A new file the lane retains is
named in the layout in the same change: the lane refuses one the moment a
test makes it (`proof/matrix/retained.py::Retained.keep`), and
`proof/matrix/test_layout.py` holds every name `retain.py` keeps to the
layout. Adopting runs on the standard library,
with no image. `hq-nova-then-builder` starts from Nova's
own capture of `targeted-save-to-case-shapes`, so a change to that
document's capture fails `test_retained.py` on this base and is adopted the
same way.

**Authoring bases again.** A change moves retained bases when it changes a
base's builder (`proof/matrix/bases/`), HQ at its pin, Nova's reader where a
base's reading moves (its `expected.json`) or where the reader starts
refusing what a base holds, or the capture `hq-nova-then-builder` starts
from. Until the new copies are adopted, the corpus is emitted from the
committed ones: a document is judged against the app HQ made under the
builder and pin the tree was retained at, which is still an app HQ made, and
`test_retained.py` fails on each base whose copy moved (Copy L3), so no run
is green over a stale base. A base the reader now refuses is set aside by the
emission and is no document of the run, and the gate's base section fails the
run on it. Never delete a retained directory by hand: the set-aside is what
lets the lane run while the reader refuses it. The round, in order:

1. Make the change, and run `npx vitest run
   lib/commcare/reader/__tests__/bases.retained.test.ts` locally: it reads
   every committed base with the reader and names each whose `expected.json`
   the change moves, or that no longer comes in. Those, and every base whose
   builder the change edits, are the bases that move.
2. Run the tests that author and retain on GitHub's runners, in one run, so
   their outputs are one run's: `gh workflow run proof-slice.yml --ref
   <branch> -f readers=0 -f selectors='proof/matrix/test_retained.py
   proof/hq/test_retained_reads.py proof/editors/test_retained_reads.py'`
   (drop the two `hq-reads` tests where the change moves no retained read).
   The pull request lane runs them too, but it also judges every document,
   and with a stale or set-aside base it cannot pass, so the slice is the
   cheaper first run. The run fails where a copy moved: that is the run that
   carries the new copies.
3. Download every output of that run and adopt them in one command:
   `python3 -m proof.matrix.adopt <output>... --report --corpus <corpus>`,
   the corpus one made on your own machine (or a directory holding the reader
   alone, `node proof/reader/build.mjs --out <directory>/native/reader`):
   the report runs no reader a container or another job wrote. A base whose new copy did not come in is left out by name, with
   what HQ made and the whole reading under its block's `hq-apps-unread/`:
   the reader or the base's builder is wrong at that place, so fix the one
   that is and go back to step 2. Read the report: each base whose stored app,
   answers or reading changed. Adopting refuses the whole run, by name, with
   nothing under `proof/` changed, where an output holds what the retained
   layout (`proof/matrix/retained-layout.json`) does not declare, and says
   which: an output with no `blocks/`, or a block that is a link; a file name
   the layout does not list (a new file the lane retains: name it in the
   layout in the same change, and run again), a hidden name, a directory
   deeper than a retained tree goes, or a directory no base of
   `proof/matrix/bases.json` names; a link, a pipe or anything else that is
   not a plain file or a directory; a member over its bound (8 MiB a JSON
   file, 16 MiB a media file) or a tree over 64 MiB; a `.json` member that
   is not strict JSON, or a `media.json` row naming no media file of its
   base; a held record naming a file its directory may not hold; and two
   blocks that wrote one file differently, where HQ answered two blocks of
   one run apart. A refusal of what the run wrote is fixed in the run (its
   builder, or the layout), never by editing the output; two blocks that
   answered apart is a determinism failure to find before adopting.
4. Correct what the new copies contradict, by reading them: a base's hand
   files (`expectations.json`, `hq-plain`'s `document.ts`, an `edit.ts`) and
   a variant row (Copy L12, L17, L18). Run step 1's suite again: it holds
   every adopted `expected.json` to the reading.
5. Commit the adopted trees with the change, and run the whole pull request
   lane. It emits the bases from the adopted trees, judges each, and
   `test_retained.py` holds the trees to HQ again. A first-publish register
   path the new copies moved shows in that run's `changes` evidence, and is
   written from it (`python3 -m proof.checks.changes rows`).

A test that stopped before its comparison records nothing, so adopting its
run removes nothing of it and leaves each base or group it never made at its
old copy, which step 5's run fails on again: adopt from a run whose authoring
tests reached their comparisons.

**What the package holds** (`proof/matrix`: `test_retained.py` runs as one
lane group a base, `proof/matrix/test_retained.py[<base>]` for each base
`proof/matrix/bases.json` lists, since its three tests share one authoring
of the base (`proof/checks/sharding.py::SPLIT_BY_PARAMETER`), and the rest
of the package is one group more):

- `test_retained.py::test_the_hq_apps_nova_reads_are_hqs_own`: the committed
  `proof/hq-apps/<base>/` is what HQ made, byte for byte; `test_each_variant_reads_as_its_row_says`:
  every variant reads as its row says (below); `test_a_base_exhibits_what_it_names`:
  every entry a base's row names is counted by its reading's claim log;
- `test_remade.py`: A made again from its retained files in a unit is the
  app HQ made, its ids, content and places alike;
- `test_seed.py`: the case seed is read from A alone, and a database
  generated from it holds every literal A's expressions compare;
- `test_media.py` and `proof/matrix/__tests__/standIns.test.ts`: each
  stand-in file is the kind HQ's classification and Nova's judge of a file
  read it as, a refused format's file is refused under its entry, and a
  held format's beyond png, mp3 and mp4 (`media.py::HELD`: BMP, ICO, Ogg
  Opus, AMR and MKV with VP8, which the `hq-media` variants attach) is held
  as the format its entry holds;
- `test_expectations.py`, `test_registry.py` and `test_adopt.py`.

**Variants.** A variant is one change over a base, made in HQ in a fork of
the base's state and read there by the reader bundle, never retained: a row
of `proof/matrix/variants.json` names its base, the manifest entry it shows,
and either the standing (`never`, `fix-in-hq` or `not-yet`) and the place of
the refusal its reading must be, or, for a holding row, what its reading
holds (`holds`, a list of fragments, empty where no fragment of the document
changes, as for an INERT entry: such a row is held by its reading being
`read` and its claim log counting the entry). Its change is a JSON value set
at a pointer of the stored app (`set-json`) or a function of
`proof/matrix/variants/<area>.py` (`named`), one module a manifest area;
`registry.py::load_variants` refuses a row whose function is missing and a
function no row names. A row or a change names a menu or a form of its base
by position, never by an id or an `xmlns` an authoring of the base minted:
`{"$menu": m}`, `{"$form": [m, f]}` and, for a form's `xmlns`,
`{"$xmlns": [m, f]}`, in a set-json value at any depth and in a `holds` key
given as a list (`retain.py::hold_key` writes the key's text with the id HQ
keeps for the base's menu, the `xmlns` of its form, and for a form reference
the real id the variant's own application resource serves for the form at that
position, which is how the reader keys a shared entry: it holds no `xmlns`, and
an authoring mints its id anew). `ops.set_json` writes what the stored app holds there before the
change (a form's as stored, since HQ's source read gives every form a new id
on every read and moves each reference to it), the served check reads the id
the variant's source read serves for that menu or for the form of that
`xmlns` (`retain.py::served_ids`), and `load_variants` refuses a reference
anywhere else or one not well formed. One row may compose a second change
beside a refusal (`second`). A row whose value HQ's own import refuses, or
whose source read serves something else, states that (`hqNeverServes`:
`{raised}` or `{notServedAt}`), and `test_retained.py` holds it so on every
run, failing where HQ starts serving the value. A row may expect the
circumstance `unrecognized` in place of an entry (`"entry": "unrecognized"`),
naming the surface key the reading leaves unclaimed (`key`), which the judge
holds to the finding's `detail.name`; coverage counts it for no entry. Where
the lane's Python check decides the entry's class, the variant's added uses
are joined to its claim log as parity joins a base's, and the rows it decides
of each base are held both ways to `proof/matrix/parity-decided.json`, so a
change that leaves a row's added uses empty fails by the row's name rather
than leaving the join nothing to judge; a change meant to move the list
writes it from the run's `matrix/<base>/unchecked-by-python.json`. A
collection of HQ's objects holding a member that is no object (a `null` HQ's
wrap keeps) is a use the check leaves undecided (`manifest_usage.py::standing`,
`Use.holds_non_object`), since whether Nova's reader takes it whole or leaves
it unclaimed is the reader's stage's. A `holds` fragment speaks of an entity
the reading holds: the bundle answers whether each key names one (`named`),
and a fragment of a key that names none fails whatever its value.

**Coverage.** Every manifest entry is shown by a base that comes in (its
`expected.json` claims it), by a variant with its expected finding, or
exempted in `proof/matrix/exemptions.json` with one of five reasons
(`stated-by-its-part`, `hq-never-serves-the-value`, `no-surface-key`,
`not-in-app-source`, `only-in-a-build`), held both ways in ordinary CI by
`lib/commcare/surface/__tests__/entryCoverage.test.ts` over
`entryCoverageRules.ts`. The reader's suites over the retained bases run in
ordinary CI too: `lib/commcare/reader/__tests__/bases.retained.test.ts` holds
each base's reading to its `expected.json` (its declaration, claimed entries
and first-publish ids), every retained answer to one the reading asked for,
and every request the reading makes to an answer the base holds.

## How the lane observes

Observation runs HQ, Core and Chromium and writes records; judgment reads the
records and runs none of them. The evidence store fingerprints each side's
files apart (`proof/store/fingerprints.py`), and a record is reused only under
its side's fingerprint:

- **observation** (`proof/store/fingerprints.py::in_observation`): the
  observation partition (`proof/observe/partition.py::observes`), which is
  every file under `proof/observe`, `proof/hq`, `proof/core`,
  `proof/formplayer`, `proof/webapps`, `proof/connect`, `proof/editors`
  (but its driver), `proof/lane`, `proof/store` and the comparators
  (`proof/checks/compare`), the files of the checks the observation runs but
  does not own (`proof/checks/corpus.py`, `differences.py`,
  `configurations.py`, `sharding.py`), the session's fixtures and process
  handling (`proof/conftest.py`, `proof/processes.py`, `proof/pytest.ini`),
  the pins (`proof/pins.json`, which a Connect document's observation
  fetches Connect at) and `lib/commcare/surface/entries/gates.json`; and,
  beside it, the lane's
  container configuration (`LANE_FILES`: `proof/compose.yaml` and
  `proof/run.mjs`), which decides what that code runs under;
- **browser**: the editor driver, `proof/editors/driver/`, which node runs;
- **judge**: the rest of `proof/checks`, `proof/rules`, the registers (the
  known and fixed defects, the identity moves and the walk stops) and the
  rest of `lib/commcare/surface/`.

The judges are pure functions of records: `proof/checks/test_judge_purity.py`
imports every judge where HQ cannot be imported, and holds the observation's
import closure to its partition. The surface extractor (`proof/surface`), the
spelling rules' proofs (`proof/rules`' tests) and the native proofs
(`proof/native`) also boot HQ or run Core, but as package groups: their
outcomes are kept under the **harness** fingerprint, every file under `proof/`
and `lib/commcare/surface/` with Nova's package manifest, lock and Node
version, so any change to the harness runs them again.

### One HQ unit per document and configuration

`proof/observe/unit.py::observe_document` opens one HQ unit per configuration
and runs every step every check reads, each inside an operation keyed by the
digest of its input:

```
seed → lookup upload → create(D) → media → reads → HQ-side saves → reads → build(A) → admit → identities, flag reads
  mark@A → A's restore for proof 3 → intent hook at A → A served (a Connect app's opportunity made) → sensitivity: each gate read, flipped, in a fork
  b:         restore@A → republish(D) → media → reads → build(B) → admit → identities
               mark@B → intent hook at B → proof 4 over B (B served, and each save that can differ) → restore@B
  b_aligned: B aligned to A → build → proof 3's sessions (local archive and A; B where the raw builds differ)
               → the local archive served over HQ's state, and B aligned where the raw builds differ
  b_edit:    restore@A → update(D′) → media → reads → build(B-edit) → admit → identities
               mark@B-edit → intent hook at B-edit → proof 4 over B-edit → restore@B-edit
local: Core's admission of local.ccz, local-again.ccz, each configuration's own archive and edit/local.ccz → the intent and manifest local hooks
```

The HQ-side saves are what a person saves in HQ over A, where the document
carries them (`hq-side.json`, `proof/observe/hqside.py`), each an operation
of its own, so B and B-edit are published over them. An app made in HQ has
no first publish: its `create` makes A again from the document's `authored/`
files with HQ's own models (`proof/observe/publish.py::create_authored`),
keyed by their digest, and sends no media, which it attached already; no
HQ-side save follows it.

`reads` is what Nova's own reading of the app asks HQ's API
(`_Unit.api_reads`: the application resource, the source, the version, the
project space lists, the lookup tables and their rows, the levels and the
places, and each mapped file), made in a fork, so nothing HQ writes as it
answers reaches a later step, and kept as the part's `apiReads` by label
(`api_read_label`): at A, `published` after Nova's first publish (on every
document but a migration witness), `authored` for an app made in HQ, and
`saved` after the saves a person makes in HQ whose review Nova runs
(`hq-side.json` stating `brings-in` or `records`); at B and B-edit,
`published` where proof 6 reads that state. A state made again under a stored
part makes no reads, which the fork left out of every later state. Proof 6,
parity and the stored-app comparison read them.

The records are split into parts (`a`, `b`, `b_aligned`, `b_edit`, `local`),
each under a key that names exactly the inputs it reads
(`proof/observe/record.py`). Where B-edit's inputs equal B's, its record is
`{"same_as": <b's key>}` and nothing is observed twice. Records are canonical
JSON with no timing, path or clock in them; bytes (every built file, stored
app, restore and trace) are blobs named by their sha256.

Before a part is observed the store is asked for it, and a part the store
holds is not observed again ("The evidence store and its audits"). A part it
lacks is observed over the state the held parts stand for, made again by the
same operations: A under a held `a` (its create and media, the HQ-side saves
where the document carries them, its build and the saved build), and B under
a held `b` (the republish, its media and its build). A
build made again asks HQ for its identities as the first build did and keeps
none of the answer, because HQ can write as it answers: with the `USERCASE`
privilege, its case property map creates the project space's user field
definition the first time it is asked
(`app_schemas/case_properties.py::_get_usercase_default_properties`). A build
that left the question out would leave that write to the next build, whose
record would then say it wrote where the first observation's says it did
not. Core's admission and the device archive are read only where a build is
first observed, and neither writes to HQ. The admission reads the build's
files alone. Under the archive's arrangement
(`hqmedia/views.py::iter_app_files`) the one save a unit can reach is of an
app whose media map names a path the app no longer does
(`hqmedia/models.py::ApplicationMediaMixin.remove_unused_mappings`), and
HQ's own build has made it by then, writing the same app's media suite
(`suite_xml/generator.py::MediaSuiteGenerator.media_resources`).

### HQ, booted offline

`proof/hq` is the one HQ package every HQ-side check imports
(`proof/hq/__init__.py` names its modules):

- **The boot** (`boot.py`) takes HQ's own test boot (`CCHQ_TESTING`,
  `testsettings` with the harness's local settings, `init_hq_python_path`,
  `run_patches`, `django.setup`) with `DEBUG` left on, refuses every Python
  socket, UDP send and name lookup but the lane's Postgres, moves every cache
  and every quickcache tier to local memory, and runs Celery tasks inline with
  their errors propagated. HQ's soft assertions behave as production's: noted
  and passed over, each kept in the record. An exception a view raises is
  answered by HQ's own handlers (`handler500`, an empty 500 under the lane's
  `UNIT_TESTING`; `handler404`; `handler400`), never Django's DEBUG pages,
  which format every frame local, the seams' record among them, and print
  per-process addresses.
- **State** (`state.py`, `database.py`, `couch.py`, `branch.py`): Postgres is
  a clone of the database HQ's own migrations create, restored once per
  session as a template and cloned once per worker; each unit is one
  transaction, always rolled back, with HQ's deferred constraints checked
  where production would commit. Couch is HQ's in-memory test double with
  every view a path queries computed from the stored documents by that view's
  own map function, and an unanswered view raising. Blobs live in HQ's
  temporary filesystem blob store, and the change feed is recorded. A unit's
  state has a key: each operation moves it to `sha256(key | label | digest)`,
  a mark takes a savepoint, every sequence, Couch's documents, the blobs and
  the key, and a restore puts them all back. A new connection or an aborted
  transaction inside a unit ends the check. An `on_commit` callback is also
  refused in a rollback unit, whose transaction never commits. The existing
  fresh-database mode (`open_unit(transactional=False)`) commits HQ's actual
  transactions and runs their real callbacks; its database is dropped at exit.
- **Seams** (`seams.py`) answer what HQ reads from outside
  its state, from the configuration: every feature flag off unless named (each
  read recorded), the plan's privileges, the project settings through HQ's own
  test utilities, the previous build, HQ's resource overrides, and the
  form validation HQ asks Formplayer for, answered by Formplayer's own
  application (`formplayer_validation`, sent the headers and the digest HQ
  wrote, `proof/observe/services.py::validator`): in the lane, one
  Formplayer the server starts while HQ boots answers every worker's, as
  Formplayer's validation keeps no state between requests
  (`proof/formplayer/shared.py`); elsewhere a runner of the session's own).
  One privilege a
  part of the lane states of the project space beyond what the document's
  content needs is granted for that part alone (`also_granted`: Log In As,
  in App Preview), and a privilege the content needs is taken away for the
  part that shows what its absence does (`withheld`: Data Forwarding, in
  `proof/connect/test_forwarding.py`). Every other read is HQ's, against
  HQ's state.
- **Elasticsearch** (`elasticsearch.py`) is HQ's own: the version and the
  plugin HQ's image of it holds (`docker/files/Dockerfile.es.6`, 6.8.23 with
  `analysis-phonetic`, held to the image by `test_elasticsearch.py`), one
  server a worker on a loopback address of its own, and the four indexes the
  lane's paths read (cases, case search, forms and users), each created as
  HQ's own test suite creates one (`es_test`'s `CreateIndex`). HQ writes
  them with its own code: a user's save writes the user, and every change
  HQ publishes for its pillows (which the unit records in place of Kafka) is
  read as HQ's change feed reads a Kafka message and handed to the
  Elasticsearch processors of the pillows that read its topic, as HQ
  constructs them (the case pillow's cases and case search processors, the
  form pillow's forms processor), as each operation or request ends, under
  its own key and clock: a pillow runs behind production's requests, and
  here it has caught up before the next one. HQ's client answers only inside
  a unit opened with its seams, and is refused on any other index. What a
  unit holds is held to its marks as Postgres is: each unit starts with
  every index empty, a mark keeps what each index holds (its documents in
  the order it holds them), and a restore puts back each index a write
  touched since. Each index is refreshed before it is emptied, so a write no
  operation settled goes too, and one still holding a document once emptied
  is refused. Elasticsearch's own refresh timer is held, as the pages'
  repeating timers are, and each index a scope wrote is refreshed and merged
  to one segment as the scope ends, so what a search scores against and the
  order it gives documents that score alike (HQ's case search sorts by score,
  then by `_doc`) never depend on when Elasticsearch's own merges ran. Its
  disk watermarks are off: they measure the host's whole volume, and past
  the flood stage the server makes every index read-only, which would make
  a lane on a fuller machine read differently. Each related-case lookup HQ's search compiler runs while it compiles, each case
  search Formplayer sends, Vellum's question of whether a form has
  submissions, the practice workers the app manager's pages list and the
  case types the data dictionary refresh clears are HQ's own queries of
  these indexes.
- **What HQ's receiver needs** (`redis.py`, `localcache.py`,
  `branch.py::Unit.committing`): HQ takes a lock in Redis around each form,
  case and user it writes, and admits a mobile endpoint's request by finding
  in Redis the token Formplayer wrote for it, so while a state is served HQ
  shares the Formplayer runner's Redis, as production does (the network
  guard admits that one loopback address; outside a served state HQ's raw
  Redis client is refused as before). HQ's receiver saves a form and its
  cases in one atomic block and runs what follows from it when that block
  commits; a unit's transaction never commits, so inside `committing()` the
  unit runs each such function where production's commit runs it. HQ's rate
  counters make two django-redis calls of the Redis-alias caches, which the
  local caches answer as Redis does.
- **Determinism** (`determinism.py`): inside an operation every entropy source
  HQ draws from is a DRBG seeded by the operation's key, and HQ's clock is
  frozen at the HQ pin's commit time plus one second per depth, so the same
  operation over the same state gives the same bytes in any process.
- **Speed** (`speed.py`, `buildcache.py`): only `DEBUG`'s speed effects (the
  cached template loader, no query log, the memoized webpack manifest), the
  settings YAML parsed once, each SCSS source a page names compiled once,
  HQ's XPath validator in one long-lived node child, and the build's pure
  computations kept once computed. Each computes
  exactly what HQ computes; `PROOF_HQ_SPEED=0` leaves them all out to compare.
- **Operations** (`operations.py`): publish, the media upload, app source,
  build, HQ's case processing of a submission, standalone form retention,
  the case search compiler and request reading, and the lookup workbook
  upload, each HQ's own code.

`proof/hq/test_report_retention.py` saves two case-free submissions through
HQ's SQL processor and attachment writer in a fresh database, then reads new
domain-scoped form models. It checks their stored XML and answers, distinct
rows from HQ's `TableConfiguration`, a workbook from its export writer, and
zero cases. The paired rollback-unit test refuses the real attachment commit
callback. This proves storage and row generation from known saved forms; HQ's whole
export over the forms index, from a schema HQ makes of the app's builds, is
`proof/views/test_exports.py`. Run it with
`npm run proof -- proof/hq/test_report_retention.py`.

### The Core runner

`proof/core` is one long-lived JVM per worker (`client.py`), compiled from
`proof/core/src` against Core's recorded test classpath, speaking one JSON
line per request with a deadline on each: `validateForm` (Core's parse of a
form as a report, the runner's own lifecycle tests' probe; HQ's validation is
Formplayer's own), `admit` (Core's archive installer over a `.ccz` or HQ's build; Nova's local
archive, which only CommCare Android reads, over Android's own strings at the pin, registered as the
default locale's first source before the app's files as `CommCareApplication.initializeDefaultLocalizerData`
does on a device, so a key one language holds and the archive's default file lacks is refused only where
Android's strings lack it too: `client.ANDROID_DEFAULT_STRINGS`, `Admission.java`; proof 3's sessions of
every build of an app that declares Android, A's and B's as well as the archive's, run over the same strings,
as a device installs HQ's build over them too, so a text Core localizes from the runtime's own strings, such as a
missing lookup table's message, is one runtime's on each side: `proof/observe/sessions.py::observe`), `session` (a
scripted session's trace: every screen, command, row, question with its
prompt, answer, the submission, the case database after it and the stack;
answers come from a fixed table per question type, `proof/core/answers.json`,
with up to three tried where Core refuses one. If an optional question’s constraint
refuses the candidates, the runner then sends a null answer to the same controller. The
trace keeps each refusal and the result of clearing the answer), `evaluate` (an intent
expectation), `formShape`, and the XPath readings the judges compare by
(`xpathParse`, `xpathStrings`, `xpathSame`). A session's and an evaluation's
case database reads cases' indices through a case index table answered from
the case storage (`ProofSession.java`, `CaseIndexes.java`), as Formplayer's
(`FormplayerCaseIndexTable`) and Android's (`AndroidCaseIndexTable`) do: Core's
own CommCareInstanceInitializer gives its casedb none, and a list reading each
row's related case past `QueryContext.BULK_QUERY_THRESHOLD` rows raises
NullPointerException there (`CaseIndexQuerySetTransform`). Core's clock readers are frozen
to each request's clock, and every id the runtime generates is marked, so two
traces name each generated id by the first place both hold it. Each document's
sessions run over its case database (`proof/observe/casedata.py`): cases of
each of its case types with values whose text and numeric orders differ ("10"
and "2"), with each property's values drawn from the emitted effective
`catalog`, then from the literals the document's module, form and field
expressions compare. A document made in HQ takes its database from A
instead: `proof/matrix/seed.py` reads A's case types, properties, their types
and the literals A's expressions compare into the base's `seed.json`, and
`casedata.py::seeded_case_database` generates the database from it, so a
reader that drops something cannot empty both walks; its worker is placed
where the base names (`proof/formplayer/hq.py::create_worker`), and a case
the base names (`Base.cases`) puts together literals A gives one by one,
where a walk needs one case that holds two (`hq-search`'s client both `open`
and in `north`, which its inline search's list keeps). Python infers
no property type; an untyped property stays text, and standard properties
stay the case's own attributes. Custom
worker-record reads seed the same user data as session reads, while the
worker case keeps its managed identity even when session data uses one of
those names. HQ's own code writes the restore. In proof 3's and proof 4's
sessions a case search is answered by HQ: the runner asks the client for each answer
(`Runner.java::ask`, a callback line the client answers with the handler the
session request was sent with, `proof/core/client.py::search_answers`), and
`proof/observe/sessions.py::HqSearches` posts Core's request, signed in as the
document's worker, to HQ's own search view over a fork of the unit in which
that worker and the document's cases were made through HQ's receiver and
indexed by HQ's pillows, as a served state makes them, so a search finds what
HQ's search finds. Where the unit holds B while A's sessions run, A's
searches read A's menus, the one part of the app HQ's search reads
(`sessions.py::_held_as`). Proof 4's sessions (B's, and each save's, which
replay B's script) are answered in the same way, each in a fork of the state
its build was made from, so HQ's search reads the menus of the app it built
(`proof/observe/proof4.py::_Observation.sessions`). An answer of every case of
the searched type, with no filter, would hide there what a save does to a
search: a save that changes which cases a search finds would show only as
the request's changed values, never as the cases and forms a worker then
reaches. It would also show differences over cases HQ's search never returns,
as proof 3 once showed a joined list filter dropping a case HQ would not have
found. A session given no answers is answered that way still, and only the
packages' own tests run one: the Core runner's, Formplayer's
(`proof/formplayer/apps.py::core_sessions`, held beside Formplayer's walk) and
the Connect proofs' (`proof/connect/conftest.py::_Paths`, whose submissions
HQ's repeater forwards). Each compares nothing a search finds, and the last
two refuse a session that sends a search (`sessions.py::searched`), so a
document they name that comes to search fails by name rather than following
cases HQ might never return.

The lane keeps two clocks. The runtimes (Core here, Formplayer and Android
through their own `ProofClock`) read one fixed instant,
`proof/core/client.py::DEFAULT_CLOCK`, and HQ reads its pin's commit instant
(`proof/hq/determinism.py::EPOCH`), so a search's `today()`, which HQ
evaluates in the project space's zone, reads another day than the device's.
HQ's clock follows its pin so its date-gated code runs as it does at that
commit; the runtimes' stays fixed because their pins move apart from HQ's
and Android's runtime is checked outside the image, so a runtime clock that
followed HQ's pin would change every runtime record and hand-written
expectation with each weekly HQ pin. Production reads one day on both sides,
so the gap matters only where HQ's search compares a case's date with its
clock. Each query HQ has answered that calls `today()` or `now()` (read with
HQ's own parser) is asked again at the runtimes' instant
(`proof/hq/determinism.py::clock_at`), in a fork, with nothing of it kept,
and `HqSearches` refuses the search where the two answers list other cases
(`sessions.py::HqSearches._hold_to_the_runtimes_clock`, `ClocksApart`,
`proof/hq/test_search_clocks.py`): HQ evaluates every shift of its clock
itself (`date-add` of `today()` by a literal or by a Search field's
answer), so no window of dates is guessed. Give the cases the search
compares dates both instants read alike. A
session's bounds (400 screens and 64
choices of a run, 5,000 derived runs) are safety nets no app the lane walks
comes near: a run that reaches one fails the request by the bound's name,
and is never handed back as a run that ended there.

### The Formplayer runner

`proof/formplayer` runs Formplayer's whole application, one per worker
(`client.py`), started by Formplayer's own `main` on the classes and
libraries of its boot jar in its launcher's order, which the image builds at
the Formplayer pin with Formplayer's own Gradle build
(`proof/image/formplayer/build.sh`). Its web server, security chain,
aspects, controllers, services and JSON serialization are its own, and so are
its services: a database of its own on the lane's Postgres, migrated by
Formplayer's own Flyway migrations as it starts, and a real `redis-server`
the runner starts on a loopback address of its own (Formplayer keeps each
worker's last sync, each archive it installs and each form's volatility
there). It runs the Core it vendors (`libs/commcare`, the commit
Formplayer's tree records, which the runner announces), with that Core's
three clock readers reading the request's clock, as the Core runner's do.

The one address Formplayer is given in place of production's is HQ's
(`commcarehq.host`). It is the runner's own loopback peer, which answers
nothing itself: every request Formplayer makes of HQ is written to the
client as a protocol line and answered there, by HQ's own views over the
unit's state wherever the lane serves a state (`hq.py`, below), and every
one is recorded. Formplayer
runs in its own `replace-host` mode, so the URLs an app names (its
submission URL, a search's, a claim's) reach the peer too. That mode covers
only Formplayer's RestTemplate; Core's `JavaHttpReference`, which an install
reads a form from at the remote location HQ's profile names under the
build's own address when the archive's copy cannot be installed, opens a URL
connection of its own, and it left for the address HQ's settings name over
the network (a hosted run waited on one past the request's deadline). The
runner sends every http and https URL connection the way replace-host sends
the rest (`src/.../PeerUrls.java`, through Tomcat's own handler factory), so
HQ's download view answers it (`test_observe.py`). The runner speaks
one JSON line per request, shaped as the Core runner's, with a deadline on
each: `http` (one HTTP request to Formplayer's own server, with Core's
random source seeded from the request's ordinal), `clock`, `syncTimes`
and `ageSync` (a worker's last sync as Formplayer keeps it, read and moved
back through the same Redis template bean Formplayer writes it with, for
what a worker's absence does, which no run can wait for), and
`forgetCaches`, which empties every cache of Formplayer's own
`CacheManager`. Formplayer keeps what a query fetched, each form
definition and each session in memory for five minutes of the machine's
time (`application.properties`, `caching.specs.*`), and a worker's
`clear_user_data` leaves them, so a run started within five minutes of an
earlier one read that one's answers without asking HQ, and one started
later asked: on a loaded hosted runner one key held both for
`search-hidden-link`, whose end-of-form link fetches the chosen case again
(HQ's `case_fixture`). Every run of a walk and of the Web Apps client now
starts with them empty, as on a fresh Formplayer
(`test_observe.py` observes that document twice and holds both alike; with
the caches left, the second omits the fetch).

- **HQ's own views** (`hq.py`): where the lane serves a state, each request
  Formplayer makes of HQ is built from the bytes Formplayer sent, handed to
  Django's handler loaded with HQ's own middleware, resolved by HQ's URLconf
  and answered by the view that URL names, over the unit's state: the
  session's user (`SessionDetailsView`, which reads the Django session the
  worker's browser holds), the app's archive (`direct_ccz`, HQ's own
  download of the released build), the restore (`ota/views.py::restore`,
  HQ's restore of the cases HQ holds, with the tables Nova's push uploaded
  and the user case HQ made), a submission (HQ's receiver whole:
  `SubmissionPost.run`, its locks, its case processing and what it does on
  commit), a case search (`app_aware_search`, its query applied by HQ's own
  Elasticsearch to the cases HQ's pillows indexed as its receiver saved them) and a claim (`claim`, which makes the claim case HQ makes).
  `serve` makes what HQ needs for that with HQ's own code: the project
  space's default roles, the worker (`CommCareUser.create`), the document's
  cases submitted through HQ's receiver as the worker, and a build released
  as HQ's Releases page releases one. A view that raises answers Formplayer
  a 500 from HQ's own `handler500`, never Django's DEBUG page, and is
  recorded with what it raised.
- **The package's own tests** (`apps.py`): a document published as Nova
  publishes it and served by `hq.py` as the lane serves it, and a state a
  person's save leaves saved by HQ's own App Settings page in Chromium
  (`saved_page`) or by HQ's own settings view (`saved_profile`), never
  written by hand.
- **The Web Apps client's requests** (`webapps.py`): each body holds the
  fields HQ's client writes (`cloudcare/js/formplayer/menus/api.js`,
  `cloudcare/js/form_entry/web_form_session.js`), with HQ's session cookie
  and Formplayer's CSRF cookie as a browser holds them.
- **The walk** (`walk.py`): scripted sessions as the Core runner's, derived
  (every menu command, every case of each list, each list action once, each
  search each way a worker can send it, each in every language the app
  holds: `proof/observe/walks.py`, below) or replayed, each run starting as a
  worker starts after
  clearing their data, with Formplayer's caches empty and no row of an earlier run's uploads (the lane seeds
  the ids Formplayer draws for uploads by a request's place in its run, so two runs draw the same ones, where
  production's never meet: `FormplayerRunner.forget_media`), each form answered from the Core runner's answer
  table (a file question, signature included, given the table's file for its kind from `proof/core/captures`,
  uploaded as the client uploads one to Formplayer's `answer_media`) and submitted as the client submits it,
  the files with it: a question the client draws no widget for (a date and time, `walk.py::answerable`) is
  left as a worker in Web Apps leaves it, one that refuses every value the table holds for it is cleared, as
  the client sends a cleared widget (`CLEARED`), a repeat a worker adds to is added to by the request the
  client's Add sends (`new-repeat`, as many repetitions as the table's `repeats.add`), and the submission
  holds every question the client holds valid with
  `prevalidated` only where it holds each one so (`walk.py::submission`), which the client's own submission of
  the same run is held to wherever the client replays it (`proof/webapps/observe.py::submitted_alike`: a
  difference ends the observation as the harness's own). A search screen gives each search a worker can send
  a run of its own (`search_ways`): the prompts as the screen shows them, sent as the client's Search sends an
  untouched screen, defaults and all (`shown_inputs`; an empty `inputs` would clear them in Formplayer, which
  no click of the client does); cleared, as its Clear leaves them, where a default fills one and none is
  required; and typed with the table's search answers, each prompt validated by the request the client sends
  when a field changes (`execute` false) and one Formplayer refuses typed again with the table's next answer
  (`searchPrompts.retyped`). Where the client would keep the search back (a prompt in error, a required one
  left blank: `unsendable`), the walk sends none, records what held it (`unsent`) and ends the run
  `search-refused`; the client's own refusal of the same search is its outcome in the replay, and every search
  the client does send is held to the walk's (`proof/webapps/observe.py::searched_alike`). The walk sends a
  desktop's window width (`webapps.py::WINDOW_WIDTH`) and the client its own window's (`menus/api.js`,
  `window.innerWidth`), so a prompt starting from the window width is each window's own: where a phone's or App
  Preview's search differs from the walk's and the client sent another width, the run is walked again with that
  width (`walked_in_window`, a run of the state of its own that leaves nothing in its records) and the client's
  search is held to that walk's. The trace is
  Formplayer's own JSON for every request, with what it asked HQ during each, the submission HQ received and
  the screen Formplayer's end of form navigation names next. A run's `end` names where it ended; every end but
  the app's own is a stop the walk-stops list holds ("Walk stops"), and the walk's bounds raise by name.
- **Canonical JSON** (`canonical.py`): each id Formplayer or its Core drew
  is marked by its first appearance, as the Core runner marks its traces, so
  the same inputs give the same bytes.
- **A served state's record** (`observe.py`): the marked trace of
  Formplayer's walk, every request an HQ view did not answer 2xx, how often
  Formplayer asked each view, and each search's parameters ("Served
  states", below).

The runner costs each worker about four seconds once (its compile, its
database, its Redis, and Formplayer's start, which is most of it), and a
document's walk of one build between half a second and three seconds.

What its own tests observe on HQ's releases of real Nova exports, served by HQ's own views:

| Claim | Observed | Test |
| --- | --- | --- |
| A form link whose target is hidden (finding 58) | Core's session opens the hidden form, or asks for a command of the hidden menu; Formplayer stops at the menu that holds the hidden form, or at the app's first screen | `test_end_of_form.py` |
| Each after-submit destination (defect 14, multi-select destinations) | Formplayer lands `module` on the menu's case list, `firstMenu` on the app's first screen, and `parentMenu` and `previous` on the parent menu listing its forms and child menus, in menus that select several cases and under them | `test_end_of_form.py` |
| A menu and forms off the menu (`hiddenFromMenu`) | the menus list neither; a link to a hidden form lands on the menu that holds it and a link into the hidden menu on the app's first screen; an entry point opens its hidden form only where it ignores display conditions, and otherwise lands where a link would | `test_end_of_form.py` |
| A lookup prompt's choices (defect 14, search settings) | Formplayer hands the client both lookup prompts' choices in label order, where the table's row order differs | `test_search.py` |
| A search answer holding both quote marks (finding 48) | Formplayer answers the search screen again with the validation's message and sends HQ nothing; an answer with one mark is sent inside the CSQL, HQ's own search view answers the search 200 and Formplayer shows its results, and HQ's compiler takes every string of the request | `test_search.py` |
| The empty search description (finding 54) | Nova's export stores the blank description the Case List save writes, the save changes neither map, and Formplayer hands Web Apps a non-breaking space for HQ's build of Nova's export, for the saved app and for Nova's local archive | `test_search.py` |
| `cc-autosync-freq` absent (an app published before Nova wrote it), Nova's `freq-never`, or as HQ's App Settings save keeps it (finding 40) | Formplayer asks HQ for one restore on the first visit and none on return after eight days in all three; with `freq-daily`, which HQ's settings view saves for a person's change, it asks again on return | `test_settings.py` |
| `cc-fuzzy-search-enabled` absent, Nova's `no`, or as the same save keeps it (finding 40) | a search one letter off a case's name finds nothing in all three; with `yes`, a person's change, it finds the case | `test_settings.py` |
| The case blocks Nova's generated groups hold (defect 13): every block inside `nova_operations`, a conditional one inside its `nova_condition_` group, guards as update-only blocks, a keyed root create in a one-row repeat, reads between blocks through `current()` | with every condition true and with every condition false, Formplayer submits for each form the case blocks Core's own session submits, each where Core's holds it, and HQ's case processing of the two leaves the same cases; a failing text guard blanks its block's `case_id` and Formplayer refuses the submission, sending HQ nothing | `test_case_blocks.py` |

### The editor driver

`proof/editors` drives HQ's own editors in Chromium (`driver/driver.mjs`, node
with the image's playwright-core). Every request a page makes to HQ comes back
to Python and is answered by HQ's own URLconf, decorated views, templates and
context processors over the unit's state (`hq.py`); the page's JavaScript is
HQ's own, bundled at image build time with an esbuild configuration derived
from HQ's webpack configuration.

- **Pages** (`pages.py`) are rendered by HQ's page views through
  `view_generic`. A view is loaded once on a reused page; each section HQ
  offers is armed the way a person arms it (the change event its listeners
  watch, or a control changed and changed back), its Save clicked and its
  request held; then each held save is released into a fork of its own, where
  HQ answers it and everything the page asks after it. A page that answers
  Save with a dialog and sends nothing (HQ's Case List page refusing a
  configuration it finds errors in, `details/bootstrap3/screen.js::save`)
  leaves the section unsent, named by that dialog, which proof 4 reports as
  the page's refusal (`/save/unsent/<what the dialog says>`).
- **Vellum** (`vellum.py`) runs HQ's vendored build with the options HQ's form
  designer computes (`views/formdesigner.py`'s own helpers), on a warm host
  reset between forms as Vellum's own tests reset theirs, with what every
  instance shares (its check for submissions, the mug types and property
  specs its plugins extend) put back as a fresh page starts it, waiting on
  Vellum's load and save events, never a fixed time. The parse is held until
  the data sources arrive, as on HQ's page. A run that does not end clean is
  followed by a fresh load.
- **Determinism** (`seeding.py`, `driver/steps/page/seed.js`): the page's
  `Date` reads HQ's epoch, `Math.random` and `crypto.getRandomValues` draw
  from a generator seeded from the run's spec, and the origin's storage and
  cookies are cleared before each load.
- **Polls** (`driver/steps/page/polls.js`, `test_polls.py`): every document
  of every page the driver opens, seeded or not, holds each repeating timer
  of ten seconds or more. HQ's app manager asks `current_app_version` every
  20 seconds of real time (`app_manager/js/menu.js`), so a slow run's
  records gained a second check, and on a loaded runner one landed while an
  App Settings section's save was in flight and the writes-alone guard
  refused the view (`ConcurrentWrite`). The check the page makes as it
  loads still runs, and so do shorter repeating timers and every one-off
  timer.
- **Transcripts** (`transcripts.py`): a view or Vellum run keeps what it asked
  HQ and what it showed. A replay has HQ answer every recorded request again
  and stands for a live run only when every answer is byte for byte the one
  recorded; at the first difference the fork is put back and the browser runs
  live.

The reused page and the warm host are proven equal to a fresh page per section
and per form (`test_view_equivalence.py`, `test_vellum_warm_equivalence.py`),
and `PROOF_EDITOR_AUDIT` reruns a share of live runs the fresh way in every
run. `test_control.py` is the driver's control: a Case List save of a
single-date search input keeps it under `CASE_SEARCH_ADVANCED` and drops it
without, as HQ's template gates decide.

### The Web Apps driver

`proof/webapps` runs HQ's Web Apps client, the JavaScript a worker's browser
runs, in the editor driver's Chromium, against the lane's Formplayer, over a
build HQ released of a Nova export. Nothing of the client is copied or called:
a step clicks what a worker clicks, or reads what the page shows.

- **The project space and the release** (`hq.py`). Web Apps lists an app only
  where the project space has Web Apps (the `CLOUDCARE` privilege, from which
  HQ sets a new app's `cloudcare_enabled` when Nova's upload lands) and the
  app has a released build. A configuration grants the privilege where the
  document declares Web Apps (finding 64), so every app such a document
  builds is one Web Apps lists; a document declaring Android only is not
  replayed by the client (`hq.py::project` refuses one). The
  build is made as HQ's Releases page makes one
  (`Application.make_build` and the build's save, then HQ's own
  `release_build` view), optionally after HQ's own editor pages saved the app
  in the same Chromium (`released(saves=...)`, `proof.editors.pages`), so a
  test reads Web Apps over Nova's export and over the app a person's save
  leaves. Each release's operation is keyed by the stored app's content, so
  each build has an id of its own, as HQ's builds do and Formplayer's kept
  installs need. The release is served as the lane serves a state
  (`proof/formplayer/hq.py::serve`): the page is answered for a mobile
  worker HQ made, their cases saved through HQ's receiver, and every
  request Formplayer makes of HQ answered by HQ's own views.
- **The page** (`session.py`). HQ's `FormplayerMain` view answers the
  navigation through HQ's URLconf, decorators and templates; the script is
  the bundle the image builds from HQ's `cloudcare/js/formplayer/main` entry
  under HQ's webpack configuration (`proof/image/editors/build.mjs`). The
  page is told Formplayer lives at `/formplayer` on HQ's own origin, where a
  deployment's proxy serves it, and each request the client sends there
  goes, headers and body as the browser wrote them, to Formplayer's own web
  server, whose answer and cookies go back to the page. The lane has two
  names for HQ where a deployment has one (the browser's origin, and the
  address Formplayer reaches HQ at), so the `Origin` and `Referer` the
  browser wrote are sent under Formplayer's name for HQ, and Formplayer's own
  CORS rule and CSRF token then judge the request as they judge
  production's. Every run starts as a worker who cleared their data, on
  Formplayer's own install of the build.
- **App Preview** (`session.py`, `preview`). The same client under the page
  HQ's app builder shows the app in (`cloudcare/views.py::PreviewAppView`,
  the bundle the image builds from `cloudcare/js/preview_app/main`), opened
  at the size of the builder's frame (250 by 444 pixels,
  `app_manager/partials/preview_app.html`) for the project space's admin,
  signed in through HQ's own sign-in form. The client hands Formplayer the
  app's own id, and HQ's download makes the archive from the stored app as
  it stands (`views/cli.py::direct_ccz`, `latest=save`), where Web Apps runs
  the release. Once App Preview has finished starting (it drops Formplayer's
  install of the app and draws its first screen again when Formplayer
  answers, `formplayer/app.js::refreshApplication`, which the replay waits
  for: `steps.py::preview_started`), the admin logs in as the worker from
  the app's first screen,
  as a person in the builder does (its Log in as, the worker's row of the
  list HQ's `LoginAsUsers` view answers over HQ's Elasticsearch, and the
  confirmation), so the preview runs over the worker's cases; HQ draws Log in
  as only where the plan has it, so for App Preview's runs the project space
  states the plan has Log In As (`proof/hq/seams.py::also_granted`), without
  which the admin previews the app as themselves, with none of the worker's
  cases. App Preview opens an app in the person's own language, or English
  where they have none (`cloudcare/preview_app.html`), and offers a
  language in its Settings alone (`layout/views/settings.js::
  LangSettingView`), so the admin sets the app's first language there
  before each run, as a worker meets it in Web Apps, and a run that chooses
  another chooses it there too. The client shows a person who is not Dimagi's a form one question a
  screen (`preview_app/main.js`), so each question is brought on screen by
  the form's own Next before it is answered and the form submitted by its
  Complete at its last screen (`driver/steps/webapps/advance.js`, the
  driver's `advance`); a Next the client keeps from being pressed is
  recorded `held`. Where the one-question form does not go on (the client
  keeps its Next, or Formplayer answers it with an error: at a repeat a
  worker adds to, "Cannot get question prompts from a non-field-list group",
  and at a form that shows no question, "Index -1 out of bounds"), that way
  of showing the form has ended, and the person switches "Use one question
  per screen" off in App Preview's Settings (`settings_view.html`,
  `DisplaySettingView`, offered to every person there): the run is replayed
  from its start with that switched off after the language is set
  (`steps.py::show_forms_whole`), its form answered and submitted as on Web
  Apps' own page, and that replay is the run's record, with where the
  one-question form ended kept beside it (`oneQuestion`). Its submission is
  held to the walk's, as a desktop's and a phone's are, but where the run
  gave a location question its place: the frame lays the map out at another
  size, so the same drags bring it to a place of its own, and the walk holds
  a desktop's places and a phone's.
- **Stylesheets** (`static.py`). What a worker sees is the client's markup
  under HQ's stylesheets, so the page has them: HQ's own precompiler compiles
  the SCSS the page names (HQ's test settings switch it off, and HQ's own
  note there says how a test turns it on), and HQ's static finders serve the
  compiled files and every other static file the page asks for. The web
  font HQ's pages load from Google Fonts, Nunito Sans (OFL-1.1), is served
  from the image's own copy of it (`proof/image/tools`), so text is laid out
  in HQ's own face.
- **Steps** (`steps.py`, `driver/steps/webapps`): a click on the one element
  a selector and a text name, an answer given through a question's own
  widget (`answer.js`: a text box typed into, an option or check box
  clicked, a drop-down's option chosen, a date or a time typed in the format
  the client's picker reads; with no answer, the widget cleared as a worker
  clears it, a select by its own Clear), a repetition added by the repeat's
  own Add (`repeat.js`), a search prompt filled through its field
  (`prompt.js`) and the search screen's own Clear, a form's Submit
  (`submit.js`, which reports a Submit the client keeps disabled), and
  `screen.js`, which reads the screen
  the client rendered: the home screen's tiles, a menu's rows, a case list
  (headers, rows, the empty-list message, and each tile cell's grid area,
  alignment and font size as the browser computed them), a case's detail
  dialog, a search screen and its description, a form's title and
  questions with the answer each widget shows, the error the client shows
  for it and the images, sounds and videos the browser lays out with it,
  each group's label with the media its header holds, and the client's
  alerts.
- **Arriving, never a time.** Every step that leads somewhere waits until
  the client itself says it is there (`arrived.js`): its route (the address
  it keeps a worker's session in, which it sets before it asks Formplayer
  and then sets to the selections Formplayer's answer hands back) holds
  what the walk's request and Formplayer's answer say it holds, its own
  flag of a request in flight (`formplayerQueryInProgress`, cleared at
  jQuery's `ajaxStop`, once the answer is drawn) is down, no dialog is open
  or moving, and no notification is fading. A case's detail dialog is
  waited for until it is done opening (`detail.js`: Bootstrap focuses it in
  the callback that ends its opening, the same one that lets it close), and
  only then is its Continue clicked: a Continue clicked while the dialog
  was still opening was a close Bootstrap ignored, which left the dialog
  over every later screen, and was what made the client's records differ
  between states on loaded runners. An answer waits for the request the
  client sends for it (after its knockout bindings and a throttle), and
  Submit for Formplayer's answer to the submission and the client's
  arrival wherever that takes it. After every step the page is quiet only
  once none of the client's own short one-off timers (under a second, which
  `steps/page/timers.js` counts from the moment the page sets one) is still
  set and none of its requests is in flight: Formplayer hands back a stored
  text answer trimmed once it reads the form again, the client then sends
  Formplayer's value as that question's answer, from its answer throttle's
  trailing timer where the question was answered under 200 ms before, and a
  step that waited only for requests went on while that timer was set, so
  which value the client submitted depended on the runner's speed (a hosted
  run's list showed a case more). A notification's fade is a longer timer,
  a lifetime a worker watches, and is not waited for. Nor are the timers of
  the progress bar the client shows while it waits on Formplayer
  (`cloudcare/js/utils.js::showLoading`, nprogress's `NProgress.start` and
  `done`): it re-arms a timer every 800 ms to creep forward while it shows,
  which runs once more after the bar is done and does nothing, and fades
  out over two of 200 ms. Counted, they held every step that asked
  Formplayer for up to 800 ms after the client had drawn the answer, most
  of a run's time. A step that waited out its deadline says what the
  client was still doing.
- **A document's record** (`observe.py`): Formplayer's own walk of the
  release (every case of each list, every language the app holds:
  `proof/observe/walks.py`), every run replayed whole in the browser, each on
  a fresh page in a fork of its own, in a desktop's window, again in a
  phone's (390 by 844 pixels, where the client lays its screens out for a
  small screen and pages a list five cases at a time, so a case on a later
  page is reached by that page's button), and again in App Preview: the app's
  first screen, a language chosen from the menu over the app's screens where
  the run chose one. Where the build hides breadcrumbs, the client offers no
  language menu. The worker enters with that language set on their HQ account,
  and in App Preview the admin chooses it in Settings before Start. Each replay
  checks the locale the browser actually sends Formplayer. Each choice is
  clicked as a worker clicks it (a case's detail
  read where the client opens one), and where the run reached a form, each
  of the walk's answers given through its widget in the walk's order (a file
  question's file chosen through the widget's own file input, a signature
  drawn on its pad with the pointer, and a location question's map dragged
  with the pointer until its centre is the walk's place, to the nearest
  pixel: `steps/webapps/widget.js`, the driver's `files` and `draw` steps),
  and Formplayer's walk gives what the client gives: where the build holds a
  location question, the walk is derived once, each run that answers one is
  replayed in a desktop's window and a phone's, and the walk is derived
  again with the place the client's map gave each (`observe.py::derived_places`),
  kept as the run's script's last choice with the table's places the map was
  dragged toward (`proof/observe/walks.py`). Both follow Formplayer's full
  field binding and the occurrence of each enclosing repeat. The replay uses
  the new form's own question index even when an earlier control split or
  moved. Each replay makes the same drags. The client's submission is held
  to the walk's (`observe.py::submitted_alike`),
  the form read as the worker leaves it, Submit, and the screen the client lands
  on, with what became of each answer (`answered`; `unanswerable` where the
  client draws no widget a worker could answer with it; `absent` where it
  draws no such question; `unchanged` where the widget already shows it, a
  default, for which the client sends nothing; `refused` where the widget's
  own check refuses it and sends nothing; `held` where App Preview's Next was
  kept from being pressed before it) and of Submit (`submitted`, `disabled`,
  `absent`, `held`),
  each decided once the client is idle, never by a time. A search is made
  the way the walk made it (Search alone, the screen's Clear first, or each
  prompt the walk typed filled in its order), and what became of it is
  recorded (`searches`: `sent`, or `refused` where the client keeps it back,
  as the walk holds it does). Where the client shows nothing to click
  for a choice, its record of that run ends there, with `stopped`: the
  screen it stood on and what the run was doing (`at`: the position of the
  choice it was making, or `form`), which is a stop the walk-stops list
  holds ("Walk stops"). It holds no id Formplayer drew, no time and no path,
  so the same inputs give the same bytes: an id Formplayer drew that the
  client names in its route (the one a multi-select list's chosen cases are
  kept under, and a case the submitted form made, where the form's link
  leads on to it) is written as its mark (`observe.py::_drawn_selections`),
  since Core's random source draws a case's id at a request's place among
  every request Formplayer answered since its last walk, which the earlier
  runs' requests decide; `test_observe.py` holds two
  observations alike, and they hold alike with Chromium's processor slowed
  eightfold.

The page's randomness is seeded, as an editor page's is, and its clock starts
at HQ's epoch and runs on (`steps/page/seed.js`, `advancing`), so the
client's own animations end and its debounced handlers run as in a worker's
browser; nothing the client shows reads its clock. On one worker of a
laptop a run costs about two seconds on a desktop or a phone and four to
five in App Preview, against one for Formplayer's own walk of it; HQ
compiles each stylesheet source a page names once a worker
(`proof/hq/speed.py`, about 1.3 s of every page load before), and the
progress bar's timers are not waited for (about 0.8 s of every step that
asks Formplayer before).

What its own tests observe on released builds of real Nova exports, each on
the client itself:

| Claim | Observed | Test |
| --- | --- | --- |
| A tile cell's alignment and font size, which Nova writes as the Case List save does (finding 42, defect 14) | `text-align` and `justify-self` `left`, `align-self: start` and 16px for every cell, before the save and after it | `test_tiles.py` |
| A tile's order rules on columns hidden from Results, neither on the tile (the corrected tile clause) | the rows follow the rules, each row lays out its placed cells alone, and a search for a value only a hidden column holds finds its case | `test_tiles.py` |
| The empty search description, which Nova writes as the Case List save does (finding 54) | no description element for the non-breaking space Formplayer hands for Nova's export and for the saved app, on a search opened from a list, one the menu opens and an inline one; a description with text is shown | `test_search.py` |
| List-first turned search-first by the Case List save (defect 21) | the menu opens the list for Nova's export and the search for the saved app | `test_search.py` |
| A column hidden from a list (defect 16) | a list search for its value finds the case that holds it, and the list shows no header and no cell for the column | `test_search.py` |
| A sort-only column, and a column hidden from Results | no header and no cell for either column Formplayer hands with a width hint of 0 | `test_search.py` |
| The empty-list text in an app without English (finding 41) | "List is empty." for Nova's export and after the module settings save | `test_empty_list.py` |
| The app's logo in Web Apps | the tile of an app Nova publishes shows the client's own icon and asks HQ for no image; after HQ's own uploader stores `hq_logo_web_apps` it shows HQ's URL for the uploaded file, served; a path-only entry written into the stored app shows HQ's URL for the mapped file | `test_app_list.py` |
| `cc-show-incomplete`, as the app's incomplete forms setting stores it, and after the App Settings save (defect 7, finding 62) | the Incomplete Forms tile shows where the app turns incomplete forms on (`targeted-survey-menu`) and not where it leaves them off (`media-only`), and each is as it was after a save that changes nothing, the stored value unchanged; an app that stores no value (the create of the control `case-operation-query`) still loses the tile at the save | `test_app_list.py` |
| A media reference with no file, on each slot (`targeted-missing-media`) | a question's sound with no map entry is a player with no address, its picture and a choice's sound show nothing, no menu or form row shows a picture, each list image cell is a picture with no address, which the browser draws as broken where the case's value maps to the picture with no entry and draws nothing where it maps to none, the Register action is offered by its label, and a question's picture whose entry stays while its file is deleted is laid out at the address the entry gives | `test_missing_media.py` |
| Every question a worker answers with a gesture (`targeted-capture-widgets`) | an image, a sound, a video and a document question each answered with the file Formplayer's walk uploaded, chosen through the widget's file input, a signature drawn on its pad and a location dragged on its map to within a pixel of the answer table's place, which the walk then gives as the client gave it; the form as left shows each file's name, the drawn pad and the place; HQ's receiver is handed the five files with the walk's submission and with the client's | `test_widgets.py` |
| An after-submit link to a hidden target, end to end (finding 58) | the link to a shown form opens it; to a hidden form, the menu that holds it, listing its shown form alone; to a hidden menu, the app's first screen; HQ's receiver processes one submission each time, and the client shows the message it answered | `test_links.py` |
| Each after-submit destination, end to end (defect 14, multi-select destinations) | each follow-up opened as Formplayer's walk opened it and submitted with its own Submit button: `module` leaves the worker on the menu's case list, `firstMenu` on the app's first screen, `parentMenu` and `previous` on the parent menu; HQ receives each submission once | `test_links.py` |
| A menu and forms off the menu (`hiddenFromMenu`), end to end | the menus list neither; a link to a hidden form leaves the worker on the menu that holds it and a link into the hidden menu on the app's first screen; an entry point opened by HQ's own link view opens its hidden form only where it ignores display conditions, with no error and no dialog | `test_links.py` |
| A lookup prompt's choices (defect 14, search settings) | the client's drop-down lists both lookup prompts' choices in label order | `test_search.py` |
| The groups Nova generates to hold a form's case blocks (defect 13): `nova_operations`, `nova_condition_` groups, the keyed repeat and its row | the client lays out no box for any of them, with every condition false as the form opens and with every condition true before Submit, while every group that holds a question is laid out; the form's visible text is its title, its questions' text and Submit | `test_generated_groups.py` |

### Served states

A document's unit serves each state of its app as HQ serves an app to Web
Apps and keeps what its two readers make of it (`proof/observe/served.py`).

Each reader reads a state only where the state's app declares the platform
it runs the app on (`proof.lane.readers.PLATFORM_OF`, `Served.platforms`):
the client an app that declares Web Apps, a device one that declares
Android. Formplayer's walk runs for every app, the serving every other
reader relies on, and models the client only where the app declares Web
Apps (`proof.formplayer.walk.Walk.web_apps`): elsewhere it answers a date
and time question as Core's session does, and submits no placeholder. A
document's declaration is `Document.platforms` (its `document.json`'s
`appSettings.runsOnlyOn`, both where absent); a control's is what its
`derived.json` retains, and a control retained before step 4 reads as both.
Nova's local archive is walked, installed on a device and replayed by Core
only for a document that declares Android, the only app Nova hands one
(`proof/observe/sessions.py`, the local-archive checks of proofs 1, 3 and 5).

What the served observation holds:

- **Which states.** A (the unit's `served` hook, the baseline of proof 3's
  comparisons); with `b_aligned`, B aligned to A wherever its raw build
  differs from A's, and Nova's local archive, which Formplayer walks over
  HQ's state. Formplayer receives the archive with the Android fallback rows a language needs
  when its app strings include a key missing from the archive's default file
  (`proof/formplayer/observe.py::with_android_locale_fallbacks`). Core's
  localizer requires that default, and Android supplies some keys, such as
  `home.sync`, that Formplayer lacks. Other runtime strings come from
  Formplayer unless the archive supplies them. HQ can fill a key from its catalog
  because another language, even an inactive one, names it. A target-local CCZ
  can instead use Android's built-in wording. The download reports
  `kept_ui_text_falls_back`. For the repeat prompt and file-clear label that
  Formplayer publishes, proof 3 checks this advisory, HQ's selected catalog at
  the actual build version, each archive's language files and the locale of
  each observed form response (`checks/formplayer_catalog.py`).
  On an adopted app the CCZ download can also say that a language name
  differs. The device comparison checks each wire code against HQ's built
  name and Nova's picker label before accepting that difference. It applies
  only where the source stored no override and only to the corresponding
  row in Android's language picker, including its open dialog.
  Core and the Android device use Android's whole runtime catalog. Proof 4 walks
  B and each editor save whose build differs from the state it was saved
  over or whose app differs in what HQ's Web Apps page hands the client
  (`cloudcare/utils.py::format_app_doc`: its name, languages, profile, logo
  and multimedia). The saved states are the ones HQ's editor pages saved in
  proof 4's own forks, never an app written by hand.
- **Formplayer** walks each: the walk is derived on the baseline (A, or B in
  proof 4) and replayed on every other, as Core's script is. Each run is a
  fork of the unit with the worker signed in afresh, so a submission HQ's
  receiver processed is in HQ while its run lasts and gone for the next.
- **The Web Apps client** is shown the same walk in a browser of its own
  (`proof/observe/services.py::client_browser`), every run whole, on a
  desktop, on a phone and in App Preview, its forms
  answered through their widgets and submitted, and its screens are read
  after every step that leads somewhere. Its submission of each run is held
  to the walk's (`proof/webapps/observe.py::submitted_alike`), since the walk
  submits what the client submits; App Preview's, which holds only its last
  screen's answers, is not. It is shown a state only where Formplayer's trace or
  what HQ's page hands it of the app is not the baseline's: the client
  reads nothing else, so the same answers and the same page show the same
  screens (`PROOF_VERIFY_MEMOS=1` serves every kept state again).
- **The release is the build.** HQ makes the release with `make_build`, the
  other checks build with `validate_app` and `create_all_files`; each served
  state's archive is held to the build's files entry for entry, but for the
  profile, which names the build itself (`release@<state>`,
  `/release-differs`).
- **What is compared** (`proof/checks/served.py`). Formplayer's
  traces as the client reads them: a list's rows by the case each selects
  with their order beside them, a form's instance and each submission as
  parsed XML, a form's version under proof 2's version clause, and one
  difference a symptom (a response of another kind is its kind; a refused
  submission is its status and what Formplayer said, and what follows from
  it is not reported again). On the local archive, a message of Core's that
  names a question by its label's text id is read with HQ's id for the same
  texts, where HQ's build of that form merged them
  (`XForm.normalize_itext`; `merged_text_ids` reads the pairing from the two
  forms, from each question's own label alone, since Core names a question
  by its label, and a message naming another question stays a difference). A
  submission's `path` names the app it posts to, the working app's id from the
  local archive and the release's from HQ's build, so the judge hands it to
  the spelling rule `runtime_url_app_id`. The client's screens the same way, its own home tiles by their kind. A difference is `formplayer@<state>` or
  `webapps@<state>` in proof 3 (`local.ccz`, `B`) and
  `formplayer@<editor>@<B>@<configuration>` or `webapps@...` in proof 4,
  held by the register as any other. Each request HQ's views refused while
  Formplayer walked A is `formplayer@A`, `/hq/<view>/<status>/<what HQ said>`.
- **Cost.** A served state costs one to two seconds of Formplayer and three
  to four of the client, and a document has between four and twenty of
  them a configuration, so a document that took five to ten seconds takes
  forty to a hundred ("Timings and what the lane is expected to take"), which is why
  the pull request lane runs without the readers.

### Connect in the unit

Where a document's app holds a Connect block (an element of Connect's
namespace in one of its forms, `proof/observe/connect.py::is_connect`), its
unit also observes Connect, the last reader of a Connect app, on every state
it serves (`proof/observe/connect.py`). Each link is its owner's code at the
pins, and nothing is called on a system's behalf:

- **The opportunity** is made once, while A is served, as a manager makes
  one. Connect is a served process of its own for the life of the unit
  (`proof/connect/runtime.py::ConnectSession`: Connect's own WSGI
  application on a loopback address, its own Postgres and Redis). It asks
  HQ for the app's released build, which HQ's own archive view answers
  (`views/cli.py::direct_ccz`, `latest=release`), and reads its learn
  modules, deliver units and tasks
  (`opportunity/tasks.py::sync_learn_modules_and_deliver_units`,
  `app_xml.py::get_task_units_for_app`). Every deliver unit is paid for, the
  worker's claim is made, GPS verification is on and one task of each type
  is assigned. Connect's database as the opportunity then stood is kept, and
  every later state of the document is received by that opportunity, as an
  app republished, edited or saved in HQ goes on being received by the
  opportunity made before. An app that only an edit makes a Connect app gets
  its opportunity from B-edit's release.
- **Each served state forwards.** The project space holds a Connect
  repeater (`proof/connect/hq.py::forwarding`). HQ's receiver view takes
  each form whole (`SubmissionPost.run`), HQ's own signal registers the
  repeat record, HQ's own task fires it, and HQ's own HTTP client asks
  Connect for a token (OAuth's client credentials grant, at Connect's own
  token endpoint) and posts the payload to Connect over a real connection.
  Connect answers through its own URLconf, middleware, authentication and
  request transaction, and HQ keeps the answer on its repeat record.
- **Whose submissions.** A Connect app declares Android only (no Connect
  worker signs in to Web Apps), so Formplayer's runs of it are Core's
  sessions on a server, kept because Connect reads them as it reads a
  device's, all but the location; a `connect` run brings Formplayer and no
  device. Formplayer's are the ones its walk of the state
  makes, and a device's are the ones CommCare Android's own send made as
  its walks of the state saved each form ("Android in the unit"): to the
  address the archive's profile names, with the worker's own credentials,
  and with the location the form's own sensor poll wrote from the device's
  GPS where the form holds the node. Nova's local archive names its
  configuration's project space, so its device sends each form to HQ's
  receiver at the address its profile names, under A's id. A control retained
  before the archive named one holds an archive that names no address, so its
  device given the lane's input sends each form to HQ's receiver under the
  app's id.
- **Each run is one worker's.** It meets HQ as the unit's fork leaves it
  and Connect as the opportunity stood, so no run reads what another's
  submission left in either. After it, Connect's queued tasks are run by
  Celery's own task machinery, and the run is kept: what HQ's receiver
  answered, what HQ kept of each forward, each payload as it reached
  Connect with Connect's answer, each task, and the rows Connect holds
  (its modules, units and task types, the worker's progress and pay, the
  visits, completed work and assigned tasks).
- **What is compared** (`proof/checks/connect.py`). Connect is the reader,
  so what is compared is what Connect did: its answer to each payload, the
  tasks it ran and the rows it holds, run by run. A payload is never
  compared: two payloads Connect answers alike and makes the same rows of
  are two spellings to it. One symptom is one difference (a payload one
  side had taken and the other refused is its answer, and the rows that
  follow are not reported again; a visit Connect flagged on one side and not
  the other is its flags, and what Connect sets from flagging it alone, its
  `flagged` and the approval its auto-approval gives only an unflagged
  visit, is not reported again), and a run only one side made, or one HQ's
  receiver answered otherwise, is left to the walks and the case processing
  that report it. A difference is `connect@local.ccz` or `connect@B` in
  proof 3 and `connect@<editor>@<B>@<configuration>` in proof 4.
- **What stands on its own** of one state: a payload Connect did not take
  (`/runs/*/refused/<status>/<cause>`), a visit rejected for the task its
  own form completes, a unit Connect made of its own on receiving a form, a
  task that completed nothing, and, after an edit, a Connect id that moved
  under the opportunity (`/ids/<kind>/moved`). Proof 3 reports A's
  (`connect@A`); proof 4 reports B's and B-edit's that A did not show
  (`connect@<B>@<configuration>`). An edit changes what a form submits, so
  B-edit's rows are not held to A's; what the edit breaks in Connect is.
  What Connect does itself with a block the edit renamed under the
  opportunity is left out of B-edit's report: the block's id moved, every
  delivery of a renamed deliver unit refused for its payment unit, a second
  learn module, and a renamed task's form, in a form of its own, that
  completes no task the worker was assigned. Connect keys an opportunity's rows by each block's id,
  so an app whose block is renamed in HQ's own form builder meets the same
  (`HQ_OWN_REPORTS`, `connect_block_renamed`, proven by
  `proof/connect/test_hq_own_rename.py`). A report is left out only for a
  block A's forms hold that B-edit's forms hold under another id at the same
  place, where that place lost one block of its kind and gained one; a
  refusal of another cause, an id that moved with no block renamed, and a
  block added beside the old ones are still reported.
- **Cost.** Connect starts once per worker that meets a Connect document
  (its fetch and its migrations, about thirteen seconds); an opportunity
  costs about two seconds, and a run that reaches Connect about a third of
  one.

The project space's admin saves HQ's Connection Settings page and its Add
Forwarder page for Connect as a person does (signed in through HQ's own
sign-in form, each page opened in Chromium with its own JavaScript, typed
into, chosen from and saved by its own button,
`proof/connect/hq.py::forwarding`), and the forwarder is then given the 404
retry that page gives a forwarder to production's Connect address. Each run
meets the opportunity as it stood once A was served, so what a manager does
later (asking for its units again after an edit, paying for a renamed unit)
and the distance check between two visits run in the Connect proof's own
tests (`proof/connect/test_receiver.py`, "The Connect proof"). HQ's Connect
payload carries no attachments, so Connect's download of a visit's
attachments runs and asks HQ for nothing.

What the unit states of the world for that, each named where it is done: the
project space's plan has Data Forwarding because its configuration grants it,
as it grants every privilege a Connect app's content needs
(`proof/checks/configurations.py`, the rule `privilege/data_forwarding`);
Connect is reached over plain HTTP at a loopback address
(`proof/connect/hq.py`); HQ's count of the devices a worker submits from
lives in the Redis HQ shares with Formplayer (`proof/hq/redis.py`); and the
address Connect knows HQ by is answered by HQ's own views over the unit's
state, as Formplayer's requests are.

### Android in the unit

CommCare Android's own code reads each state the unit serves, as Formplayer
and the Web Apps client do, in the same container as HQ's unit, so the
device's network is HQ's own views over that state. Robolectric's native
runtime, which commcare-android's own tests run on, ships for Linux on
x86-64 alone, so the lane's shards run on amd64; the reader's runtime
(`proof/android/README.md`, "The runtime") is built once a pin outside the
image and mounted, with the JDK it was built with, at the paths it was built
at (`proof/run.mjs::androidRuntime`, `PROOF_ANDROID_RUNTIME` and
`PROOF_ANDROID_JDK`).

**What a device is handed** (`proof/android/observe.py`, called from
`proof/observe/served.py` and `proof/observe/proof4.py`). Every served state
is handed to two devices, a phone and a tablet held in landscape (where the
app shows a case list beside the chosen case's detail), each Android 10
drawing with Robolectric's native graphics, so a list's header and rows are
drawn as a worker sees them (each text's lines, whether its layout cut it
short, and the picture, whose PNG the record keeps). Each installs the state
as a worker installs it from a file: HQ's own
download of the released build with the app's multimedia
(`hqmedia/views.py::iter_app_files`), and Nova's local archive for the
local state; a state HQ releases no build of (its validation refuses A, say)
is handed to no device, as it is served to no Formplayer. The worker HQ made
signs in, and the device walks every path
the app's menus offer, every case each list shows (a walk of its own named
by the case) and all of it again in each other language the app holds,
chosen on the app's own Change Language dialog (a walk named by the
language), the shape every reader's walk takes (`proof/observe/walks.py`),
all in the one device (`app`, `proof/android/README.md`). Beside them, on
`b_aligned`, two exports of one app go on one device in turn and one is
updated to the other, with every form left incomplete before it and a
worker's own settings (`installs`, `update`): Nova's two local exports (the
updated device given the input the lane gives Core over them, below, so
its worker signs in and leaves forms to reopen), and HQ's builds of A then
B; and in proof 4, a device on the state a save was
made over is updated to the saved app where the save changed the profile,
and to the state's own next build (its archive with the profile's
`version` raised by one).

**The network** (`proof/android/peer.py`, `proof/android/hq.py`). The
app's own HTTP client goes through a loopback proxy the reader answers: an
`https` request through a tunnel whose TLS speaks for the host the app
named, with a certificate of the harness's own authority, the one trust the
device's client is given (`Peer.java`). Each request is answered by the
view HQ's URLconf names for its path, behind HQ's own middleware, over the
state's fork (`proof.formplayer.hq.HqViews`, which Formplayer's requests
reach too). So:

- the worker signs in through the app's own pipeline
  (`LoginViewModel`, `LoginController`): HQ's key record view, then HQ's
  restore view, with the worker's own credentials;
- each form a walk saves is the app's own send (home's
  `FormAndDataSyncer`) to the receiver the archive's profile names, taken
  whole by HQ's receiver, and forwarded to Connect by HQ's real repeater
  where the app is a Connect app, carrying the location the form's own
  sensor poll wrote from the device's GPS;
- a search goes to HQ's search view, which compiles it and queries HQ's
  real Elasticsearch; a claim goes to HQ's claim view, and the sync after
  it to HQ's restore view.

Each device is a fork of the served state, its sign-in at the fork's base,
and each walk a fork of that base, as each run of Formplayer's walk is, so
nothing a walk sent HQ is there for the next. Core's random source is
seeded at each walk (`Peer.seed`), so the ids a device sends HQ (a form's
instance id, a case it makes) are the same on every run.

**Nova's local archive** names its configuration's project space: its
profile's `ota-restore-url`, `PostURL`, `key_server` and `cc_user_domain`
name that space, and its runtime URLs name A's id, which the HQ side writes in
(`proof/hq/operations.py::with_runtime_app_id`). So its device signs in,
syncs, searches and sends each form at the addresses the archive names, and
HQ's views answer them. Each configuration's device installs that
configuration's own archive ("The layout on disk"). A device on A installs HQ's release, whose id is not
the working app's an archive names, and the two ids read as one in a runtime
URL (the spelling rule `runtime_url_app_id`).

**A control retained before the archive named a project space** holds an
archive that names no server (finding 59), so its device meets Android's own
defaults (`R.string.ota_restore_url`, `R.string.PostURL`, the username as
typed): HQ's views answer those requests as they answer any, and the sign-in
fails where HQ's build's succeeds (`android@local.ccz`, `/network/signIn`). A
second device on the same archive is given the input the lane gives Core over that archive: every
request it makes carries the worker's credentials by the full username HQ
made, its restore is what HQ's own restore view answers the worker, and
each form it sends is taken by HQ's receiver under the app's id, as the
released build's profile addresses it (`DevicePeer.delivered`). Every
other request goes where the archive addressed it, so its searches meet
finding 32 at HQ's own search view. Only the transport differs; the
request the app wrote is kept as written, and its walks are the ones
compared with A's, each configuration's with that configuration's A: one
archive, but its device's network is that configuration's HQ, which
compiles its searches under that configuration's flags. The device updated
from one local export to the other is given the same input.

**What is judged** (`proof/checks/android.py`, pure functions of the
records, called from proofs 1, 3 and 4, each difference under an
`android@...` artifact):

- **Proof 3**: what a device shows of Nova's local archive against HQ's
  release of A (`android@local.ccz`), and of HQ's release of B aligned to A
  against A's (`android@B`), per configuration; where the local archive's
  own device signs in (`/network/signIn`). A tablet's differences are held
  apart (`android-tablet@...`), and only where the phone does not show the
  same one at the same place: a symptom both show is the phone's.
- **Proof 4**: what a device shows of the app each editor save left against
  the state it was saved over (`android@<editor>@<state>@<configuration>`),
  and each of the worker's own settings the update to that app replaced
  that the update to the state's own next build did not
  (`/update/workerSettings/<setting>`, `settings_replaced`). A forced setting
  replaces a worker's own at every update, on HQ's builds and on Nova's
  archives alike, so a reset both updates make is not one the save made.
- **Proof 1**: the two installs and the update of the local path against
  HQ's (`android@local.ccz`: each install's status, where the update
  stopped, and, where both installed one, whether it is the same app at no
  lower a version). Nova's two local exports of one revision are one
  archive, so the second install is refused as a duplicate, as HQ's is, and
  the update answers `UpToDate`, which is the same outcome as HQ's install
  of its newer build where the two archives carry one `uniqueid` and one
  version: both leave the device on the app's current content. The update's
  record names each archive's `uniqueid` and `version` for that reading.
  And, of each path alone, each form a worker left
  incomplete before the update that the device no longer opens after it
  (`/update/reopened/*`, under `android@local.ccz` and `android@B`), or
  whose session, as Android itself stored it, home cannot read
  (`/update/reopened/*/session`). A session that ends at the
  `<case datum>_parent_ids` datum HQ's build gives every form under grouped
  tiles (`case_id_parent_ids` for one selected case), with no value after it, which home raises
  `ArrayIndexOutOfBoundsException` reading, is CommCare's own reading of
  grouped tiles on any app HQ builds, and is left out (`HQ_OWN_REPORTS`,
  `android_grouped_tile_reopen`, proven by
  `proof/android/test_hq_own_grouped_tile_reopen.py`).
- **Of each state alone**, under proofs 3 and 4: a search that sent, for
  an answer holding both quote marks, the query HQ refuses, whatever errors
  Core holds for its prompts, which the screen never reads (`android@A`,
  `…/query/withAnswer/sent-unquotable-search`, with HQ's answer to that
  request, which is the same symptom and no difference of its own); each
  other request of A's device HQ's own views refused with a view, status
  and cause it did not refuse Formplayer's walk of A with (`android@A`,
  `/hq/<view>/<status>/<what HQ said>`, a search built from a typed answer
  among them; one Formplayer's walk met too is `formplayer@A`'s); and a
  form the
  device did not save and yet left a mark of
  (`…/form/saved/applied-though-refused`: the cases it holds are not the
  ones it held as the form opened), which Android's one transaction a form
  should never give.

One symptom is one difference: a walk whose screens part from the
baseline's is named by where they part
(`/walks/*/screens/after-<screen>:<the baseline's next>:<the other's next>`,
the screen a walk stopped at named with the alert it holds for the worker,
`FormEntryActivity!Error Saving your Form`), and its steps are compared
only as far as both walks showed the same screens (so a search refused on
one device still shows what the worker read on the search screen);
a form that takes another path of screens, a list whose rows are another
kind of view, an archive Android does not install, each is that. A list
records which case each row is and which case the walk opened: two lists
that show their cases in another order are that once (`/list/order`), with
each row compared against the same case's row, and where the two walks
opened another case (`/list/chose`) nothing past the choice is compared,
since every screen there is of another case. A walk is named by what it
chose, so each case's and each language's walk is compared with the same
case's and the same language's: the walk of a case the other device's list
does not show is that list's difference (its order) and no walk one device
lacks, and a language one device's app does not offer is that walk's one
difference (`/walks/*/language/offered`). What a reader keys by a name
is compared by that name (a menu's items, a Sort choice, a search's term, a
hidden button, and a case a form left, each case one value). Left out,
because it names an install and not what a worker reads, or says again what
a reader beside it says: the app's id and version (proof 1's), the
profile's stored values (each reader's answer is compared, so a stored
value no reader reads differently is no difference on a device that
installs either), the media check's flags beside its reader, what a
successful sign-in names (the app's id and the worker), and the ids HQ drew
for the app and for a state's release (the address a release's profile
hands a device, and every request the device addresses by it), which a
device's record writes `@app` and `@build`. A drawn picture is
compared only where nothing else of its row or header differs: a row whose
text or layout differs is that difference, and its picture would say it
again.

**What it costs.** A document makes some fifty device requests (34 to 68
over a sample of twelve documents): an `app` request for each served state
on a phone and on a tablet (A, B, each of HQ's editors' saves and the local
archive as delivered, in each configuration), and the installs and updates
beside them. Each is a JVM of its own, so each pays the JVM's and
Robolectric's start, the install and the sign-in before it walks, twelve
seconds and some twenty processor seconds of it; a walk beside HQ is a
second or two more. Measured in processor seconds, which hold whatever else
the machine runs (`android_request_cpu` beside `android_request` in
`workers/w<k>/hq-timings.json`): over twelve documents drawn from the
whole corpus a request cost 25 and a document's devices 1,270 (680 to
2,040); over fifteen drawn from the documents with a case list, and over
the documents that hold more than one language, 35 and 1,870 (1,150 to
4,220, the most where every list's every case is walked in two languages
or a form leads back to its list). The starts are most of it: fifty of
them are about a thousand processor seconds a document whatever it walks.
With every reader the devices were 45 and 60 percent of a group's time over
the two documents run that way (case-list-inline and localization-bilingual,
each with its control). The whole lane of 2026-10-13 made 24,662 device
requests over its 441 documents and controls, 56 a group, each 41 seconds
and 40 processor seconds on machines other runs loaded: 280 hours of the
workers' 570, and 272 processor-hours.

Three things keep a request to that. Each walk's screens end with it
(`Opened.java`): Robolectric holds a screen it built, with every theme its
views were made with, until its controller is closed, and a device that left
them open filled its heap within a hundred walks and spent two thirds of its
time collecting. A screen is read once where the device is the same, so the
walks that pass a list or a detail do not read it again. And the JVM is set
for both kinds of request, the short ones that are most of the fifty and the
long ones lists and languages make (`proof/android/client.py`,
`JVM_OPTIONS`, which gives the measurements): the second compiler only for
code a long request keeps hot, and a young generation the themes die in. The
106 walks of the reader's own two-case request took 263 seconds with every
screen left open, 96 with each walk's screens ended, and take 75. A request
past its deadline (fifteen minutes) says how far it had walked. The devices
of one shard together run on half its processors (a
JVM waits for one of `cpu_count // 2` places before it starts,
`proof.android.client._slot`), so the browser's pages, HQ and Formplayer
beside them keep the rest and meet their own deadlines; the wait is never
counted against a request's. The runtime's build, when a pin or the
toolchain moves, takes about eleven minutes with the reader's own checks,
in the job before the shards.

**Its tests.** `proof/android/test_peer.py` holds the proxy's transport in
the lane: a request through it, plain or tunnelled, reaches the harness as
the client wrote it, and its answer the client; and a device past its
deadline is stopped and reported as a request left unanswered, with how far
it had walked. `proof/android/test_screens.py` holds that every screen the
reader builds is built where its end is kept.
`proof/checks/test_android.py` holds the judges over planted differences
and the records a shard keeps. `proof/android/selfcheck.py` and
`proof/android/predicates.py` run commcare-android's own code where the
runtime is built or restored, before any shard starts: the reader held to
itself, a planted difference the judges must report on what Android read,
and each Android predicate the register rests on over both spellings of its
difference.

### HQ's own pages and views

`proof/views` holds what reaches a person only through one of HQ's pages or
views that no per-document check runs, each test over a real Nova export
published into a check's own project space
(`proof/views/conftest.py`):

- **A request as a client sends it** (`ask`): resolved by HQ's URLconf and
  answered by the view that URL names, behind HQ's own middleware and that
  view's own decorators, by the handler that answers Formplayer's requests.
  Nova's lookup push is the bytes Nova's own client sent (the corpus's
  capture), with an API key HQ's own model made; a device's restore is asked
  at the address the released build's profile names, with the worker's own
  credentials.
- **A page read for what it offers** (`offered`): HQ's module page loaded in
  the editor driver's Chromium by HQ's own page view, its JavaScript run,
  and each control counted in the document
  (`proof/editors/driver/steps/pages/offered.js`). A control HQ's template
  leaves out under a flag or an add-on is not in the document; each test
  also reads a control no gate holds back, so a page that offered nothing
  would not pass.
- **A person signed in** (`test_form_attachment.py`, `test_linked_logos.py`,
  `test_location_fixture.py`):
  a person HQ's own models made (a mobile worker, an administrator, a web
  user of a role HQ made) signs in through HQ's own sign-in form, their
  username and password posted as their browser posts it
  (`proof/formplayer/hq.py::sign_in`), and the session HQ set is sent as the
  browser's cookie, with the CSRF token HQ set and its own origin where a
  page's form posts. A second project space a test states (a linked app's
  downstream) is seeded as the unit's own is, and its plan named to the
  privileges seam (`proof/hq/seams.py::another_project_space`).
- **A worker's submissions kept for HQ's export** (`test_exports.py`): the
  release walked by Formplayer in one run of the served state, so every
  submission HQ's receiver took stays for HQ's own export, which reads them
  from the forms index HQ's form pillow filled.

Each test pairs what it shows with its counterpart: the flag on, the
privilege granted, the project space's setting on. One thing stands in, named
where it is done: the "Upgrade Required" page's own script is named by HQ's
webpack manifest, which the image's build writes only for the pages its
browsers run, so that test names the base page's entry in the manifest for
the block (`test_lookup_upload.py::base_page_script`); the answer's status,
type and text are HQ's. That answer's status and type are retained
(`proof/views/retained/`), held to HQ by the lane, and handed to Nova's own
client over real HTTP by the package's Vitest test in ordinary CI, so what
Nova reports of it is observed on Nova's code too.

## The registers

### Known defects

`proof/known-defects.json` lists each symptom class the lane reproduces
(`proof/checks/registers.py` loads and enforces it):

```json
{"id": "d1-ids-app-xmlns", "defect": 1, "part": "ids and xmlns",
 "check": "proof1", "artifact": "app.json", "path": "/modules/*/forms/*/xmlns",
 "document": "<a document that shows it>", "control": "<its control>"}
```

- `defect` is the research's number (1 to 30) or one of the harness's own
  findings, numbered from 31 in
  `docs/research/2026-09-26-hq-round-trip/harness-findings.md`; `part` names
  the part of the defect the entry shows: a row's part below, a narrower name
  for one of its symptoms, or the finding's. Every live entry's defect is a
  key of `proof/checks/registers.py::OPEN_DEFECTS`, which names the later
  step that owns its fix (`test_registers.py::test_every_live_defect_is_a_later_steps`):
  steps 2 to 5 fixed every defect they registered, and the register holds
  none from step 5's exit; a later step that registers one adds it to
  `OPEN_DEFECTS` with its step.
- `check`, `artifact`, `path` and `kind` name the class. A difference is in it
  when its check is the entry's, its artifact matches the entry's (`*` matches
  any run of characters), its structural path is exactly the entry's, never
  read as a pattern, and, where the entry names a kind, its kind is that one.
  An entry without `kind` holds every kind at its path.
- `document` is a corpus document whose current export shows the symptom: a
  non-fuzz document or a targeted one. The loader refuses an entry on a fuzz
  document: the fuzz sample's size is the budget's, so such an entry would
  fail whenever the sample shrank past it or the corpus seed changed.
- `values` (`{"before", "after"}`) pins the exact values, only on an entry
  whose document is targeted. A pinned entry owns the differences it
  matches, so one class holds two defects where one of them is pinned on
  its targeted document and the other names the class everywhere else
  (defect 10's and finding 51's Sort orders on Android).
- An entry whose artifact is `android@...` is a difference in what CommCare
  Android's own code made of two states the unit handed a device ("Android
  in the unit", above), reported and held by the entry's check like every
  other entry. What a defect does on a device is such an entry, never a
  citation of Android's source.
- An entry is a symptom, never an equivalence. Two spellings every reader
  of which reads alike are a spelling rule, proven by tests that run each
  of those readers on both ("Spelling rules"), and the register holds no
  entry for them; the loader refuses an `equivalence` field, and an
  `android` field that cites a class in place of a run.
- `control` names the entry's control under `proof/controls/`.
- A manifest entry never names an undecided use, a gap in the check, or a
  held-new one, a disposition to correct or an emission to stop.

The register is strict. A check on a document passes only when every
difference it reports falls in an entry, every entry naming that document and
check matches a difference, and each such entry holds some difference no other
entry holds. Over a whole run, every entry must have been seen on its document
and on its control: the gate's register section holds that, reading the
evidence of every block that ran and, for the groups the queue cached, the
store's. A run over a sample of the corpus (`python3 -m proof.store.queue
main --documents sample:N`, the weekly runs) checks only the sampled
documents: the sample's `index.json` lists the others under `unsampled`, whose
files stay for the tests that name them, and the queue names them too, so the
gate holds each entry naming one on its control alone and its register
section says how many entries it held so. On a run's own output,

```bash
python3 -m proof.checks.registers verify <output>/blocks/*
```

does the same from the named block directories' `checks/` alone, so it holds
only a run that reused no stored judgment and checked the whole corpus: a
local `npm run proof` with no `PROOF_STORE`, or `proof-lane.yml`'s fresh run
of every document (every block of every shard).
So a new failure fails, and a fixed defect left listed fails until its pull
request moves the entry to the fixed-defect register ("Fixed defects",
below); `test_registers.py` proves both, including that removing any one
entry fails.

A control is a retained pre-fix input: a directory under `proof/controls/`
holding one document's files in the corpus layout, the upload bodies and
export bytes the checks read and the expected values they compare against. The
checks read it the way they read a corpus document (`control:<id>`, a group of
its own in the main queue), and every entry naming it must show its symptom
there. A check runs on a control only while an entry of that check, in
either register, names it (`proof/checks/cases.py::control_params`), and
every directory under `proof/controls/` is named by an entry of one of the
two registers, so no control stops running unseen
(`proof/checks/test_registers.py`). One control serves every entry its
document shows, so the controls are kept to the smallest set of documents
that covers every entry, each keeping only what its entries' checks read
(`proof/checks/controls.py`): the edit only where the bar, the intent or
manifest check, or proof 1, 4 or 5 names it (proofs 2 and 3 and configuration
sensitivity read A and B alone, and the unit observes no B-edit for a control
without one), and each local archive only where a check that opens it names
it (`local.ccz` for the bar, the intent and manifest checks and proofs 1, 3
and 5; `local-again.ccz` for those but proofs 3 and 5; `edit/local.ccz` for
the bar, the intent and manifest checks and proof 5; the archive compiled
with the empty-list text, as `local.ccz` is kept, wherever a check that opens
it names the control). Since a control keeps the bytes the export sent before the
fix (the upload bodies, the archives) and the values the checks compare
against, it keeps showing the symptom after the emitter that made it is
fixed. It keeps no `document.json`, whose `doc` is Nova's persistable shape,
which a later cutover changes: what the checks derive from D and D' (the
wire layout and languages, the intent, the lookup tags, the case database
and each case property's effective type from the emitted `catalog`) is
written beside its files when it is retained (`derived.json`,
`proof/checks/controls.py`), and each check reads
it there; a control retained before the case types were kept reads no type,
which the manifest's readers answer as undecided, as they did when it was
retained. A control taken from an HQ-authored app also keeps the original app,
its case seed and its native sidecars under `authored/`. HQ replays them for A,
and the control runs its sessions over the same seeded cases. If the original
republish stopped, the control keeps that refusal. A control does not keep
an `inputs.json`: its part keys and the evidence store's guard read its
input files from the files themselves (`proof/observe/unit.py::input_files`),
so a control edited by hand is keyed by what it holds, and its records and
judgments are kept and read back as a document's are ("The evidence store
and its audits", below).

### Fixed defects

`proof/fixed-defects.json` holds the entries of the defects a fix took off
the corpus (`[]` when it holds none; the file must exist). A fix moves its
entries there in its own pull request, each without `document` and with the
id, check, artifact, path, kind, values and control it had:

```json
{"id": "d52-output-in-validation-form-alert", "defect": 52,
 "part": "validation message with an output", "check": "proof4",
 "artifact": "form:*@vellum@*", "path": "/html/body[*]/input[*]/alert[*]",
 "control": "expander-form-hashtag-expansion-declares-the-casedb-02e7ce76-0"}
```

The control keeps the bytes from before the fix, so it keeps showing the
symptom, and every check that read it keeps reading it: a fix that also
blinds a check (a comparator, a spelling rule or a name the check reads)
fails on the control. `proof/checks/registers.py` loads the file, and the
loader and the gate hold eight rules:

1. A fixed entry meets the field checks of a known one: its check is one the
   register holds, its path is from the root, its kind is a known kind, it
   names no undecided or held-new manifest use, and its control directory
   exists.
2. An id is in one register only, and no two fixed entries share check,
   artifact, path, kind, values and control.
3. A fixed entry is held on its control alone, by every run that runs its
   control: the check ran there and some difference matches it (its class,
   and its values where pinned). Configuration sensitivity holds a control's
   fixed entries before the gate's effects, as it holds a document's known
   entries (`sensitivity.flip_entries`). It fails by name under `control:<id>` where
   its control ran without its check or does not show it. A sampled run and
   a whole run run every control; a run over documents named by hand holds
   the fixed entries of the controls it ran and leaves the rest, since a
   fixed entry names no document. A run that observes some readers, or
   none, leaves a fixed entry whose artifact only an unobserved reader
   writes to the nightly, as it does a known one.
4. A fixed entry owns nothing on a corpus document. A difference in a fixed
   class there fails as unregistered, and its message names the fixed
   defect whose class it is in: the defect is back, or a new symptom shares
   its class. Where a known and a fixed entry share a check, a path and
   artifacts, the gate says so in a note, never a failure.
5. Every directory under `proof/controls/` is named by an entry of one of
   the two registers or by a `control` entry of `proof/walk-stops.json`,
   and every control either register names is a directory.
6. A directory a fixed entry or a held stop's `control` entry names is
   never retained again (`proof/checks/controls.py::retain` refuses it). A remaining defect whose
   symptom moves on such a document gets a new control under a new name
   (`--as`, "Adding a register entry and its control").
7. A fixed entry pins `values` without a targeted document: it names none.
8. A fixed entry is repaired in exactly two ways, each named in its pull
   request with its citation. Where the check's vocabulary or the pinned
   upstream text moved (a renamed Vellum message, a moved HQ function, a
   renamed value class, a spelling rule that now writes the pinned values
   in its own spelling) and the control shows the same symptom at a new
   path or in new values, it is re-pathed or re-valued from the control's
   evidence: the d20 supply-point entries' suite values took
   `suite-xpath-lexemes`' spelling so, each the rule's own writing of the
   old value. Where upstream changed
   the behavior so the bytes from before the fix are no longer a symptom,
   where a judge change deliberately stops reporting the class on the
   control too, or where a change to how the lane runs a control (the
   privileges its oracle grants it) takes the symptom off the control with
   no configuration left that shows it, it is deleted, with its control
   where no other entry names it. A fixed entry is never loosened or widened
   to a pattern, and one that stops showing for any other reason is the
   regression in the harness its control is there to catch.

A control runs while an entry of either register names it: the stops
check, the queue (`proof/store/queue.py::control_groups`) and each check's
items (`proof/checks/cases.py::control_params`) read both files. Editing
`proof/fixed-defects.json` changes the judge's fingerprint and no
observation key.

### The defect rows

Step 1's plan (its work item 12) named a row for each defect part whose harm
shows in a system the lane runs, and the register holds entries for each row
the lane reproduces, one per symptom class. The table gives each row's
symptom, the checks whose differences its entries hold, and the documents that
show it. "Proof 4, then 2" or "then 3" means the editor-saved app's build or
its sessions differ from B's, as proof 4 compares them. The manifest check
shows most rows as well, where the shape a defect rests on is a REFUSED value
class; the table names it where it shows what the row's other checks do not.
"Correction n" is the research claim `harness-findings.md` corrects under that
number.

Four findings made while step 2 was planned have rows of their own at the
table's end (56, 57, 70 and 71), each shown by a targeted document.
Finding 75, made while step 3 was planned, has its row after them, shown by
a targeted document.

"12, same-type child", which step 1 left out because no Nova document held
its input, is a reproduced row: a basic child case of its own menu's type,
which Nova's publish refuses where the project space has
`DONT_INDEX_SAME_CASETYPE` and offers to move to a Save to Case placement;
`targeted-same-type-child` holds it. "20, CommTrack", which step 1
left out the same way, is a row again: its supply-point part is a read Nova's
parser refuses as an unknown session datum (`unknown-datum`, finding 68), still
shown by its control. Recognized identity-bearing session reads reach the
commit gate, which refuses a datum the form's entry does not supply
(`SESSION_DATUM_NOT_SUPPLIED`).

| Defect, part | Symptom | Shown by | Documents |
|---|---|---|---|
| 1, ids and `xmlns` | every module and form `unique_id` and form `xmlns` differs between A and B, so HQ gives every form a new version. Fixed in step 2: every publish derives them from the document | proof 1 | fixed; still shown by the controls `case-operation-query` and, on a device's reopen of B's saved form, `case-capture-followup` |
| 1, local path | two `.ccz` exports carry different form `xmlns`. Fixed in step 2: an archive derives each form's `xmlns` from the document | proof 1, local path | fixed; still shown by the control `case-operation-query` |
| 1, language codes | adding a language whose code collides with an existing one, or removing one of a colliding pair, renames the existing language's code, and a build profile a person saved in HQ naming the old code then fails `create_all_files(profile)` ("Form does not contain any translations for any of the build languages", `xform.py::XForm.exclude_languages`). Fixed in step 2: the document stores each language's code from the mutation that adds it (`localization.wireCodes`). A language an author removes would leave the same profile behind; a publish stops before it does (`hq_build_profile_language_missing`) | proof 1 over the edit; the bar on B-edit, over A's build profile | fixed; still shown by the control `targeted-hq-side-state` |
| 4, translations | a UI translation saved in HQ (`views/apps.py::edit_app_ui_translations`) is gone from `app_strings.txt` after the next publish, whose import replaces the app's translations with Nova's (`_merge_source_into_app`). Fixed in step 2: an update carries every key HQ holds that Nova does not write back as HQ held it at the publish's last read (`lib/commcare/targetOverlay.ts`) | proof 2 | fixed; still shown by the control `targeted-hq-side-state` |
| 4, `auto_gps_capture` | the setting saved in HQ (`views/apps.py::edit_app_attr`) is set back by the next import, so each form's meta loses its location and its poll of the location sensor (`xform.py::XForm._add_meta_2`) and its submission the location. Fixed in step 2: an update carries the key only for a Connect app, and HQ keeps what it holds where the key is left out | proof 2; proof 3 between A's and B's builds | fixed; still shown by the control `targeted-hq-side-state` |
| 5, table content | Nova's next push uploads its workbook for a table a person keeps in HQ (a field property, row attributes, owners and a description) with `replace`; HQ's upload sees another table (`run_upload.py::table_key`), deletes it and makes it again, so the table and its rows get new ids and lose the property, the attributes, the owners and the description. Fixed in step 2: Nova's preflight reads a field property, a row attribute or a table that is not global from HQ's definition list and stops before it sends anything (`hq_table_content_unsupported`), so `targeted-hq-side-lookup`'s republish stops and no B exists | proof 1 (the project's lookup tables) | fixed; still shown by the control `targeted-hq-side-state`, which keeps the table from before the two documents were split; `proof/checks/test_hq_side.py` holds that HQ's table is what the person left |
| 2 | `validate_app` fails with "Expecting 'QNAME', got 'AT'" (`helpers/validators.py`, the form's `validate_for_build`). Fixed in step 2: the HQ JSON prints a display condition's read of the case's status, id, type or owner as the expanded read of the selected case | the bar | fixed; still shown by the control `expander-display-condition-hq-projection-projects-typed-c7fa4700-0`; `targeted-attribute-display-condition` holds the fix |
| 3 | the case properties HQ learns each form writes (`FormBase.get_all_case_updates`) and the data dictionary rows its save writes (`refresh_data_dictionary_from_app`) lack the properties Nova's Save to Case blocks write, and a Vellum save rewrites `case_references_data.save`. Fixed in step 2: each form stores the `case_references_data.save` map Vellum computes from its Save to Case blocks (`lib/commcare/xform/caseSaveReferences.ts`), so HQ learns their properties at the publish and a Vellum save leaves the map as it is; an attachment under a block, which Vellum's map never lists, is defect 23's | intent (HQ); proof 4; manifest (`save_differing_from_vellum`) | fixed; still shown by the control `case-operation-query` |
| 3, unknown question | HQ's form builder warns "Unknown question: #case/<property>" where a form reads a property only a Save to Case block writes, and not where an ordinary field writes it. Fixed in step 2: no form Nova writes holds a `#case/` hashtag, so the form builder reads a raw read of an unlisted property as it stands | proof 4 (Vellum's report) | fixed; still shown by the control `targeted-save-to-case-read` |
| 4, add-ons | an add-on a person turned on in HQ (`views/apps.py::edit_add_ons`) is gone after Nova's next publish, whose upload writes its own ten, and HQ's module page no longer offers the section. Fixed in step 2: Nova writes only the add-ons its app needs, each `true`, over the map HQ holds | `proof/views/test_add_ons.py` (HQ's page in Chromium); proof 2 (`add_ons@<state>`); intent (`add_ons_in_use`) | fixed; `targeted-hq-side-state`, where Menu Mode stays offered after Nova's next publish |
| 5, the upload's answers | without the Lookup Tables privilege HQ's upload API answers Nova's push with its "Upgrade Required" page, status 200, and writes nothing; it takes a 32-character tag and fails with a 500 on a 33-character one. Fixed in step 2: Nova's own client reports that page as an upload that wrote nothing and a plan without Lookup Tables (`upgradeRequired`), and a 32-character tag pushes, since Nova's cap is the 32 HQ's column holds | `proof/views/test_lookup_upload.py` (HQ's view, to Nova's captured request), and `proof/views/__tests__/lookupUploadAnswer.test.ts` for Nova's side | fixed; `lookup-app`; `targeted-lookup-reserved-tags` pushes a 32-character tag |
| 12, what no editor offers | HQ's Case List page holds the control for an inline search, a multi-select list and an excluded search input only under `CASE_SEARCH_ADVANCED`, which Nova's publish did not ask for. Fixed in step 2: the publish asks for the flag before it sends any of them | `proof/views/test_case_list_offers.py` (HQ's page in Chromium), `proof/editors/test_gated_pages.py` | `case-list-inline`, `search-multiple`, an expander search document |
| 14, `both_fixtures` | a device restores the flat location fixture by the app's own choice, and Web Apps by the project space's setting, so with that setting off the same app has its places on Android and none in Web Apps, where its form moves no case (finding 69). Fixed in step 2: every app carries `project_default`, so both follow the project space's setting, which a publish asks the person to confirm | `proof/views/test_location_fixture.py` (HQ's restore view, as a device and as Formplayer ask it) | `location-direct` |
| 20, CommTrack | Nova's gate admitted a read of the session's `supply_point_id`; no session of a Nova app holds it, so the form does not open; under CommTrack HQ's build gives the form the datum only once a save in HQ's form builder has respelled the source, and then a worker without a supply point is refused the form (finding 68). Fixed in step 2, its supply-point part: the gate refused an undeclared session datum. The unified expression parser now refuses `supply_point_id` as an unknown datum (`unknown-datum`), while the gate still checks that recognized session identities are supplied by the form's entry (`SESSION_DATUM_NOT_SUPPLIED`) | manifest; proof 4, then 2 and 3 | fixed; still shown by the control `targeted-supply-point-read` |
| 5, reserved substrings | a select over a table whose tag contains `casedb` reads the case database, and one containing `ledgerdb` the ledger database, not the table (`CommCareInstanceInitializer.generateRoot` tests `ledgerdb`, then `casedb`, before `fixture`). Fixed in step 2: Nova refuses a tag that contains either word, case-sensitively, and the cutover renamed each stored one | intent (Core); manifest (the instance source Core gives the table) | fixed; still shown by the control `targeted-lookup-reserved-tags`; the document, rewritten with the split tags and one of 32 characters, holds the fix on every runtime |
| 6, CSQL | HQ's compiler raises `CaseFilterError` for an ordering against a time of day, and for `''` or a number compared with `date_opened`, `closed_on` or `last_modified`, and HQ's search view answers Formplayer's search 400. Fixed in step 2: Nova's gate refuses an ordering on a time (`XPATH_TIME_ORDERING`, and the type checker's `time-ordering`) and, on a system date, `is-blank` and the null literal; a comparison with a runtime value is guarded, so a blank one sends `match-none()`; and the document orders `date_opened` against a date turned into a date and time | intent (HQ): each CSQL string a run sends, compiled by HQ (`build_filter_from_xpath`); manifest: each search's CSQL, read by HQ's CSQL parser, falls in those comparisons' REFUSED classes; proof 3 (Formplayer's search) | fixed; still shown by the control `targeted-search-hq-compile`; the document, whose every search HQ compiles, holds the fix |
| 6, Core | `'14:30' < '15:00'` is false on the device while the document orders it. Fixed in step 2: Nova's gate refuses an ordering on a time, so no admitted document holds one, and the cutover rewrote each stored one as never true | intent (Core); manifest | fixed; still shown by the controls `targeted-time-ordering`, whose document left the corpus, and `targeted-search-hq-compile` |
| 7 | HQ's profile sets `cc-show-saved` and `cc-show-incomplete` to `no`; Nova's `.ccz` profile omits both, which Android reads as yes, and holds no `checkoff` feature, so Android hides Saved and keeps no sent form; HQ's App Settings save stores `cc-show-incomplete` `no`, and the Web Apps client's Incomplete Forms tile goes (finding 62). Fixed in step 2: the app holds both settings (`appSettings`), and both paths write them, with `<checkoff active="true"/>` in every local profile | proof 3 across the two paths (the profile in the trace, Android's readers, home buttons and send); proof 4 (the Web Apps client after the App Settings save) | fixed; still shown by the controls `case-operation-query` and `case-capture-followup`, and for finding 62 `targeted-custom-tile` and `targeted-invalid-question-ids` |
| 8 | a barcode or secret answer that breaks its authored validation is accepted (`FormEntryController.answerQuestion`). Fixed in step 2: the emitter writes the validation on every kind the validator admits it on | intent (Core) | fixed; still shown by the control `targeted-validated-barcode-secret` |
| 9 | two `.ccz` exports of one document carry different profile `uniqueid`s, both at version 1, and Nova's profile declares no required CommCare version where HQ's does. Fixed in step 2: the `uniqueid` is derived from the app's id and its project space, the versions are the document's sequence, and the profile requires CommCare 2.57 | proof 1, local path; proof 3 across the two paths | fixed; still shown by the controls `case-operation-query` and, on a device's installs and update, `case-capture-followup` |
| 10 | a list sorted by an ID-mapping or a select column was sorted by the label it shows on HQ's build and by the raw value in Nova's `.ccz`, so its rows came in another order on each path; so did an interval column with text and an image-map column (correction 3), and an unsorted list differed where HQ sorts its first column by a date or an image map (correction 10). Fixed in step 2: every path reads one order plan (`lib/domain/caseListOrder.ts::caseListOrderPlan`): an ID mapping is HQ's `enum`, ordered by its mapping position, an unsorted list is ordered by its first shown column, and each field keeps the sort key HQ's build gives it (defect 51). Rows are compared by the case each selects, so a reorder is its order alone | proof 3 across the two paths, over a case database holding "10" and "2"; Core's order under each comparator, which Preview is held to, by `proof/native/core/CaseListOrderRuntimeTest.java` | fixed; still shown by the controls `targeted-label-sort` and `expander-expanddoc-hq-json-projection-sort-elements-5899296f-0`; `targeted-label-sort` holds the fix |
| 12, related lookups | HQ's compiler raises without `CASE_SEARCH_RELATED_LOOKUPS` (`filter_dsl.py::_require_related_lookups_flag`). Fixed in step 2: the publish asks for the flag before it sends a search that reads related cases | intent (HQ), under the minimum configuration | fixed; still shown by the control `targeted-search-related-lookups` |
| 12, custom tile | a Case List save under `CASE_LIST_TILE` alone drops the custom tile. Fixed in step 2: the publish asks for `CASE_LIST_TILE` and `CASE_LIST_TILE_CUSTOM` before it sends a tile, so no document has a `CASE_LIST_TILE` configuration | proof 4 under that configuration, then 2 | fixed; still shown by the controls `targeted-custom-tile` and `targeted-custom-tile-explicit-cells` |
| 12, single-date prompt | a Case List save without `CASE_SEARCH_ADVANCED` drops the date input. Fixed in step 2: the publish asks for the flag before it sends a one-date Search field or one Nova matches by its own filter | proof 4 under the minimum, then 2 | fixed; still shown by the controls `navigation-search-date-add` and `navigation-search-datetime-add` |
| 12, same-type child | a basic child case of its own menu's type, which Nova's publish refuses where the project space has `DONT_INDEX_SAME_CASETYPE` and offers to move to a Save to Case placement; HQ's build under the flag writes the child no index to the case its form updates (`xform.py::XForm._create_casexml`) | configuration sensitivity (the flag's flip refused, its differences held to the gate's effects, `toggle/DONT_INDEX_SAME_CASETYPE`) | `targeted-same-type-child` |
| 13, shadows | the saved form's calculate, relevance or constraint holds a predicate on a form path, which Core's parser rejects, so HQ's build fails. Fixed in step 2: a shadow carries `#form/` only, and none is written where a hashtag would be a predicate's base or the head of a longer path | proof 4, then 2 | fixed; still shown by the controls `container-query-conditional` and `container-query-conditional-parent` |
| 13, guard blocks | the saved form loses each guard's case-id bind, and HQ's case processing refuses the empty id (`AbstractCaseDbCache.get`, "case_id must not be empty"). Fixed in step 2: a guard is an update-only Save to Case block, `nova_guard_<operation>_<kind>`, that writes its case's type to itself, so a save keeps its case id | proof 4, then 3 | fixed; still shown by the controls `case-operation-conditional`, `case-operation-link`, `case-operation-query`, `case-operation-repeat` and `case-operation-sequence`, and on a device by `case-operation-expression-retype` and `case-operation-key` |
| 13, reserved names | Vellum reports each `__nova_` node as not a valid question id. Fixed in step 2: every generated node is `nova_<purpose>...`, named by one allocator that steps around authored names (`lib/commcare/xform/generatedNodes.ts`) | proof 4 | fixed; still shown by the controls `case-capture-multiple`, `case-extension-multiple-repeat`, `case-extension-registration`, `case-extension-repeat`, `case-operation-query`, `case-operation-sequence`, `container-query-conditional` and `container-query-conditional-parent` |
| 13, wrapper containers | Vellum asks to "Add at least one property to update, or deselect the Update action." on every Save to Case block that creates and updates a case inside a wrapper container (correction 9). Fixed in step 2: `nova_operations` and `nova_subcases` are groups, each control placed where the form builder's parser keeps it | proof 4 | fixed; still shown by the controls `case-extension-registration`, `case-extension-repeat`, `case-operation-query` and `case-operation-sequence` |
| 13, wrapper conditions and leaf guards | the save drops an operation's condition, so the operation always runs, and its case-leaf constraints. Core's behavior is the same with or without a leaf constraint. Fixed in step 2: a conditional create carries its condition on `<block>/case`, a conditional update or close sits in a `nova_condition_<operation>` group whose `relevant` a save keeps, and no leaf of a case block carries a constraint | proof 4, then 3 | fixed; the conditions still shown by the controls `case-capture-multiple`, `case-operation-conditional`, `case-operation-expression-retype`, `case-operation-query`, `case-operation-relation`, `case-operation-repeat` and `case-operation-retype`, the leaf constraints by `case-extension-registration`, `case-capture-multiple`, `case-extension-multiple`, `case-extension-multiple-repeat`, `case-extension-query` and `case-extension-repeat` |
| 13, datetime leaves | the save drops the leaf's type and HQ stores only the date. Fixed in step 2: a write to a datetime property is an untyped leaf whose calculate prints the instant, which a save keeps | proof 4, then 3 | fixed; still shown by the control `case-operation-sequence`, and Formplayer's screen after the submit by the control `case-operation-retype` |
| 13, root create id | the save turns a live create id into a load-time value, and a later update fails ("Unable to update or close case", `CaseXmlParser`). Fixed in step 2: a root create keyed by an answer sits in a one-row repeat no worker sees, `nova_keyed_<operation>`, where the form builder keeps its id as a live bind | proof 4, then 3 | fixed; still shown by the control `case-operation-key` |
| 13, `#form/` defaults and block ids | Vellum marks a default that reads `#form/…` and a read of another block's `case/@case_id` as errors. Fixed in step 2: the defaults read `current()/…`, a registration form's read of its own new case id reads the session, and one block reads another's id through `current()`, which the form builder does not check | proof 4 | fixed; the defaults are still shown by the control `targeted-load-time-values`, and the registration read by the control `expander-form-hashtag-expansion-records-no-case-id-load-39a69840-0` |
| 13, blank translations | the save fills an explicitly empty translation from the default language, so a worker who chose that language is shown the default language's label, hint and help where they were shown nothing (Formplayer's form and the Web Apps client's screens, walked in each language). Fixed in step 2: Nova writes the same fill | proof 4, then 2 | fixed; still shown by the control `localization-optional` |
| 14, non-writing follow-up | a Case Management save turns `update never` into `always` with a touch block, which HQ applies as an update: the touched case moves after the cases it ties with in HQ's next search, which sorts ties by index order, so a device lists and opens another case; and where a form link gives the form no case id, a device refuses to save it ("The case_id attribute of a <case> wasn't set"). Fixed in step 2: every registration, follow-up and close form writes `update_case` `always`, so a follow-up that writes nothing carries its touch block from Nova's own export and the save changes nothing. A case id a form link forwards that no form created is defect 26's | proof 4, then 3 | fixed; still shown by the controls `case-operation-query`, `targeted-form-links-hidden-and-fallback`, `search-registration-link` and `case-list-inline` |
| 14, close conditions | the save strips an answer's surrounding quotes, and clears a condition on a question its tab does not offer, after which HQ's build of the saved app fails (correction 6); an answer holding `'` builds unescaped, so Core refuses HQ's build or reads another condition. Fixed in step 2: a condition the tab cannot state is a Save to Case close in the form's source, `nova_close` in the group `nova_condition_close`, with `close_case` `never` (`lib/commcare/placement.ts::planPlacements`, the condition Case Management can state) | proof 4, then 2 and 3; the bar (Core's admission of HQ's build); proof 3 across the two paths | fixed; still shown by the controls `targeted-close-conditions`, `targeted-close-condition-unparsable` and, on Formplayer's submit of the local archive, `targeted-close-conditions-after-59`; the two documents hold the fix |
| 14, multi-select destinations | the form settings save refuses them, and HQ's build refuses the mismatch. Fixed in step 2: a form holds only a destination its menu offers (`POST_SUBMIT_NOT_OFFERED`), with `firstMenu` and `parentMenu` beside the three, and a follow-up in a menu that selects several cases defaults to `module` | proof 4; the bar | fixed; still shown by the controls `targeted-multi-select-destinations` and `case-capture-multiple`; `targeted-multi-select-destinations` holds every destination |
| 14, search settings | a Case List save resets the search button label and refuses a lookup prompt without a sort; the Case List page refuses to save an input named like a default filter, with an alert (`details/bootstrap3/screen.js::save`), and sends nothing; HQ's search takes an input with a reserved name as configuration or a filter. Fixed in step 2: every search button reads "Search All Cases", the label the save keeps; a lookup prompt's itemset holds a sort, the label column unless another is chosen; and Nova refuses an input named `_xpath_query` or, where it reaches HQ as its own key, a name HQ's search request reads | proof 4, then 3; manifest (the search keys HQ's search reads as its own, and a name a filter and a prompt share) | fixed; still shown by the controls `case-operation-query` and `case-list-match-none` (the label), `prompt-widgets` (the sort), `targeted-search-default-filter-name` and `targeted-search-hq-compile` (the names) |
| 14, survey menus | the module's case type is `''` where the document holds one. Fixed in step 2: a menu uploads its own case type, and only what is built from the type follows whether the menu holds a case form | intent (HQ) | fixed; still shown by the control `targeted-survey-menu` |
| 14, tiles | the save wrote a font size and an alignment into every custom-tile cell (defect 42) and placed a hidden column that carries an order rule, changing the suite. Fixed in step 2: every cell states its alignment and size as the save writes them, and a tile's hidden order rule is a sort row with no stored column | proof 4, then 2 | fixed; still shown by the controls `tile-grouped-browse`, `tile-persistent` and `targeted-custom-tile`; `targeted-tile-hidden-order` holds the tile's hidden order |
| 14, data node name | Vellum's save rewrites the data node's `name`, which HQ reads as the submission's name. Fixed in step 2: the `name` is the form's name in the default language, which the save writes | proof 4, then 3 | fixed; still shown by the controls `case-operation-query`, `targeted-form-links-hidden-and-fallback`, `case-extension-registration` and `targeted-custom-tile-after-59` |
| 15 | Vellum rejects question ids with a leading underscore, a leading `XML`, or `meta`, and Connect ids of those forms; a question named `meta` in any case also loses its data node in HQ's build, so Core will not install the build, and HQ's form settings page warns of a meta block (correction 5); an entry-point id that is not a `slugify` fixed point fails the settings save under `SESSION_ENDPOINTS` (`views/utils.py::set_session_endpoint`). What Connect does with a Connect id renamed under an opportunity that holds it is Connect's own, the same for an id renamed in HQ's form builder ("Connect in the unit"). Fixed in step 2: a question id and a Connect id start with a letter, hold letters, digits and underscores, never start with `XML`, and are none of the names CommCare keeps (`lib/domain/questionId.ts`), and a deep link ID is a `slugify` fixed point (`lib/domain/entryPoints.ts::ENTRY_POINT_ID_PATTERN`, held to HQ's own function by `proof/hq/test_endpoint_ids.py`) | proof 4; the bar | fixed; still shown by the controls `targeted-invalid-question-ids` and `targeted-invalid-question-ids-after-9`; `targeted-invalid-question-ids` and `targeted-invalid-connect-ids` hold the replacements |
| 16, hidden columns | a case list search did not match a hidden column's values, because Nova dropped the column (`EntitySortUtil.sortEntities`). Fixed in step 2: in a list with no case tile a column hidden from Results is HQ's `invisible` column on both paths | intent (Core) | fixed; still shown by the control `targeted-hidden-column`; `targeted-hidden-calculated-column` holds a hidden calculated column |
| 20, sync on form entry | with the setting on, HQ's build gives the entry of each form that loads a case in a module that offers search a claim with no condition, and Core's session asks for a sync on that form entry (`CommCareSession.getNeededData`), which Android meets by clearing the session (`HomeScreenBaseActivity.launchRemoteSync`). Fixed in step 4: Nova's publish asks a person to confirm the setting is off for an app that declares Android and holds such a form (`form-entry-sync-off`), and an app for Web Apps only publishes with it on | configuration sensitivity; proof 3 across the two paths, under the setting, where HQ's build's session takes a sync step the local archive's does not | fixed; still shown by the controls `targeted-sync-on-form-entry`, `targeted-list-first-web-apps`, `case-list-inline` and `search-multiple` |
| 21 | a Case List save where the Web Apps workflow selector shows turns list-first into search-first, since the selector offers no list first. Fixed in step 5: a searching menu of an app that declares Web Apps opens on Search first or skips to its results (`caseSearchConfig.workflow`), and Nova authors list first only where Web Apps is not declared (`list-first`), so the save keeps every workflow | proof 4, then 2 and 3 | fixed; still shown by the controls `targeted-list-first-web-apps`, `targeted-list-first-places` (the location question's runs and viewports), `tile-grouped-search`, `case-list-match-none`, `case-operation-query`, `targeted-sync-on-form-entry` and `expander-form-links-emission-forwards-literal-condition-47c96355-0`; `targeted-search-workflow` holds each workflow and `proof/views/test_search_workflow_offers.py` what the page offers |
| 23 | a Vellum save drops the Save to Case attachment. Fixed in step 5: a capture saves only a link to its file, written to the generated `nova_url_<question>` node, so no export writes a case attachment | proof 4, then 3; manifest; intent (HQ) | fixed; still shown by the controls `case-capture-followup`, `case-capture-multiple-after-3`, `case-capture-multiple-after-13`, `case-extension-registration-after-13`, `case-extension-multiple-after-13`, `case-extension-multiple-repeat-after-13`, `case-extension-query-after-13` and `case-extension-repeat-after-13` |
| 24 | a Case Management save turns the inert subcase's relationship from extension to child; and the local archive placed a repeat's single subcase block after the item's other children, where HQ's build places it first, so Formplayer listed the item's ids in another order. Step 2 fixed the repeat item's position (finding 37): the block is the item's first child on both paths. Fixed in step 5: no export writes the inert subcase. An extension child case is a create operation with an extension link, at the placement Nova plans for it: a Save to Case block whose case id is `uuid()`, or, where an after-submit link carries the new case, an advanced open action whose index carries `relationship="extension"`, which makes its menu an advanced module (`lib/commcare/moduleKind.ts`) | proof 4; proof 3 across the two paths; manifest | fixed; still shown by the controls `case-extension-registration-after-13`, `case-extension-registration-after-59`, `case-extension-repeat-after-13`, `case-extension-repeat-after-59`, `case-extension-query-after-13` and `case-extension-query-after-59`, the item's position by `case-capture-query`; `targeted-advanced-module` and `targeted-extension-carried` hold the fix |
| 25 | a Vellum save rewrites a query repeat into model iteration, whose rows are built by setvalues that run as the form loads. Where that breaks is a REFUSED class of the model-iteration entries (`lib/commcare/surface/entries/questions.json`): a repeat nested in another; a query reading an answer still blank where those setvalues run; and a repeat under a group that Core's load has already left not relevant there (its condition reads what an earlier load-time setvalue wrote) and that becomes relevant later: the repeat stays empty. Otherwise a group relevant later costs no rows: `FormDef.initialize` runs the load-time setvalues before it evaluates the form's conditions (`initAllTriggerables`), and a group whose condition nothing has evaluated yet reads as relevant (`XFormParser` leaves it so), so for a query that reads no form answer the repeat keeps its rows after the save, and one under a group never relevant submits none either way (correction 7). Fixed in step 5: a query repeat takes its placement from what its form holds (`lib/domain/queryRepeatPlacement.ts`). It is model iteration in the form builder's own spelling, which a save keeps, only where nothing model iteration cannot run holds it (a repeat nested in another, a query reading a form answer, an enclosing group whose condition can change while the form is filled in); anywhere else it is the count placement, Nova's `nova_query_ids_<repeat>` node and a live count the save leaves alone | proof 4, then 3; manifest | fixed; still shown by the controls `container-query-conditional-after-13`, `container-nested-query`, `case-operation-query`, `container-query-conditional`, `container-query-conditional-parent` and `targeted-query-repeat-places`; `targeted-query-repeat-placements` holds each placement |
| 26 | the form settings save drops a hidden link beside a visible one and clears a navigation fallback its page does not offer, which changes the stack. Fixed in step 5: a link targets only a menu HQ's form settings page offers from the form's menu (`lib/domain/formLinkTargets.ts::menuTargetOffered`, `FORM_LINK_TARGET_NOT_OFFERED`), and a form's Otherwise, its own slot `Form.otherwise`, is only a destination that page offers (`FORM_OTHERWISE_NOT_OFFERED`), so the save keeps every link and the Otherwise; every destination that holds runs, in the author's order, emitted reversed | proof 4, then 2 and 3 | fixed; still shown by the controls `targeted-form-links-hidden-and-fallback` and `expander-form-links-emission-forwards-literal-condition-47c96355-0`; `targeted-form-link-chain`, `targeted-form-link-otherwise` and `proof/views/test_form_link_targets.py` hold the order, the Otherwise and the targets the page offers |
| 26, a link's case value | a form link that names its target's case by a value no case holds makes the target write to a case no form created; HQ makes that case without a create block and notes the soft assertion `corehq/form_processor/casedb_base.py::get_case_from_case_update` answering the device's requests. Fixed in step 5: each carried value on a single-case selection adds a held-case conjunct to its link's condition (`lib/commcare/formLinkProjection.ts::formLinkCarriedCaseGuards`), so a destination whose case is not on the device never opens | proof 3 and proof 4 (Android's soft assertions) | fixed; still shown by the controls `targeted-form-links-hidden-and-fallback` and `expander-form-links-emission-forwards-literal-condition-47c96355-0`; `targeted-form-link-carried-case` holds the guard |
| 27 | Vellum reports "Repeat Count is required." for a user repeat in a labelled group, which Nova wrote as a field list because the group's label decided it. Fixed in step 5: a group shows on one screen only when it holds `fieldList`, and a group holding a repeat workers add entries to is born without it (`FIELD_LIST_USER_REPEAT`) | proof 4; manifest | fixed; still shown by the control `targeted-labelled-group-repeat`; `targeted-field-list-flags` holds each group with and without the flag |
| 28 | a question that opens with its case's value was sent as Case Management's `case_preload`, which HQ's build loads after every other load-time `setvalue` (`app_manager/xform.py::XForm.add_case_preloads`), so a default later in the form that read the answer read it blank. Fixed in step 5: a question opens with its case's value only where its default reads it, written as the form builder's own default at the question's place, so no export holds a `case_preload` | manifest | fixed; still shown by the control `targeted-load-time-values`; `targeted-load-time-values` and `targeted-case-writes-one-concept` hold the fix |
| 30 | Core serializes a second `nova_count_<repeat>` node holding a hidden value's count, truncated where the count is fractional. Fixed in step 5: a repeat's count is a whole number (`REPEAT_COUNT_TYPE` refuses any other), and a count that names an integer question, an integer single select or a Hidden Value calculating an integer is written into `jr:count` directly, so only a count that is an expression keeps its `nova_count_<repeat>` node | intent (Core), over the submission; manifest (a count from a hidden value that is not an integer) | fixed; still shown by the controls `targeted-repeat-count-copy` and `container-live-count-entry`; `targeted-repeat-count-whole` holds each whole count |
| 56, datetime ordering | A bare comparison on the device orders two typed dates and times by calendar day. An ISO timestamp held as text can make the ordering false. For instant comparisons authored in Nova, step 3 lowered each operand by its type (`lib/commcare/xpath/wire/instant.ts`) so the device and Preview compare instants. | intent (Core), on the local export and on A | The controls `targeted-datetime-ordering` and `targeted-datetime-operands` still show the original defect. The manifest's `time-operand` class covers a time of day. The reader keeps a bare HQ comparison with Core's conversions and recognizes Nova's existing instant calculation separately. |
| 57, `case_id` column | a case list column over `case_id` was blank on HQ's build (`detail_screen.py::CASE_PROPERTY_MAP` has no entry for it, and the case database holds the id only as an attribute), and a hidden sort column over `case_id`, `owner_id` or `status` made HQ's Case List page refuse to save. Fixed in step 2: every column over the three is an expression column over the attribute | manifest; proof 3 across the two paths; proof 4 | fixed; still shown by the control `targeted-case-id-column`; `targeted-attribute-columns` holds every column over the three |
| 70, reserved question names | HQ's form builder warns about a question named `case`, `registration` or `script` in any capitalization (Vellum `src/mugs/baseSpecs.js`, `RESERVED_NAMES`), and a root question named `case` in a form that saves a case stops HQ's build ("You cannot use the Case Management UI if you already have a case block in your form.", `xform.py::XForm._create_casexml`). The warning is advice: what breaks is what a runtime does with the name. Every device reads an answer named `case` as a case change, and Web Apps reads one named `registration` as a user registration and refuses the form (`CommCareTransactionParserFactory`), while workers submit an answer named `script` on both platforms and one named `registration` on Android, and HQ stores each form and its case changes (`proof/formplayer/test_receiving_answers.py`, `proof/android/test_receiving_answers.py`). Fixed in step 2 by refusing the three names; since step 7 Nova refuses `case` everywhere and `registration` where the app runs in Web Apps, and holds `script` and Android's `registration`, whose warning is HQ's own report (`vellum_reserved_question_name`, `proof/editors/test_hq_own_reserved_question_name.py`) | the bar; proof 4 | fixed; still shown by the control `targeted-reserved-question-names` |
| 71, the form's root | HQ's form builder reports "Unknown question: #form" on a calculation or a repeat's count that reads the form's root (`/data`), which Nova admitted. Fixed in step 2: Nova refuses a read of the form's root alone (`INVALID_REF`) | proof 4 | fixed; still shown by the control `targeted-form-root-read` |
| 75, datetime equality | a case list filter that asks for a date and time equal to a value compares text on a device (`XPathEqExpr.java::testEquality`), so it lists none of the cases holding that instant in HQ's stored spelling, and `!=` lists every case; HQ's search matches the text in `case_properties.value.exact`, so an instant in another spelling finds nothing, and sends a system date's date-and-time value as a raw term, so the minute-precision value the builder writes makes the search answer 500; Preview compares instants. The device half is fixed in step 3: `=`, `!=`, `in` and `switch` between two dates and times lower to instant equality (`lib/commcare/xpath/wire/instant.ts`). HQ's half is fixed in step 3 too: a search's `=`, `!=` and `in` on a date and time are a closed instant range (`lib/commcare/csql/emitter.ts`), which HQ's range query parses in every spelling, held by the `csql` native family's `datetime-equality` scenario | intent (Core), on the local export; proof 3 and a walk stop, with every reader (the error HQ's search view raises answering Formplayer) | fixed; still shown by the control `targeted-datetime-equality`, which holds the search's walk stop |

The harness's own findings, numbered from 31, are in
`docs/research/2026-09-26-hq-round-trip/harness-findings.md`, each with what
goes wrong, its source evidence, where its harm shows, and the research claim
it corrects, if any.

### Adding a register entry and its control

1. Settle at source that the class is a defect and which: a numbered one, or a
   new finding in `harness-findings.md` with what goes wrong, its source
   evidence, where its harm shows and what research claim it corrects. A
   class every reader reads alike is a spelling rule, never an entry: its
   proof runs every one of those readers on both spellings ("Spelling
   rules"), and where one of them reads the two apart in any state a device
   or a project space can be in, it is a defect and an entry. A difference
   in what Android reads is an entry whose artifact is `android@...`, held by
   the check that reports it like any other.
2. Name a non-fuzz document that shows it, or write a targeted document that
   does. Pin `values` only on a targeted document.
3. Retain that document from an emitted corpus before its fix, unless a
   control already retains it: `python3 -m proof.checks.controls <corpus>
   <document id> <check>[,<check>...] [<controls dir>] [--as <control
   name>]` writes `proof/controls/<document id>/` with the files those checks
   read and what they derive from the document. Name every check an entry of
   that control names: a control keeps an archive or the edit only for a
   check that reads it. `--as` writes the control under another name and
   leaves the document's own directory as it is, for a control that must
   keep other bytes than one of the document's id already keeps. A directory
   a fixed entry or a held stop's `control` entry names is never retained
   again: `retain` refuses the name, because its bytes are what those
   entries are held to.
4. Add the entry, run the document's checks and its control
   (`npm run proof -- proof/checks -k <document id>` and `-k control-<name>`),
   and confirm the entry holds what the check reported and nothing more.

**Moving an entry when its defect is fixed.** The fix's pull request moves
each entry the fix takes off its document from `proof/known-defects.json` to
`proof/fixed-defects.json`, in the same change: the same id, check,
artifact, path, kind, values and control, without `document`. This applies per
entry when an authoring or mutation gate removes its exact registered symptom
from the admitted corpus and the unchanged retained control still shows it;
it moves with only `document` dropped even while other entries of the same
defect remain live. Its control was retained before the fix, since after it
Nova no longer emits the bytes, so the entry keeps showing there. A remaining
entry whose class a fix moves
to a new path on its document is re-pathed from the run's evidence
(`blocks/<id>/checks/<check>/corpus-<id>.json`), never by editing the old
path's text, and where its control keeps the old bytes and a fixed entry
names that directory, it gets a new control under a new name (`--as`). A
held walk stop moves with its fix the same way ("Walk stops").

### Identity moves

`proof/identity-moves.json` lists each identity change a migration decides,
`{"defect", "entity", "path", "documents"}`, and proof 1 accepts a move only
on the migration witnesses it names: targeted documents whose state A is the
export of an app from before the migration, retained under
`proof/migrations/<id>/`, and whose B is Nova's republish of the migrated
document over it. On every other document proof 1 compares two exports of the
current document by the current code, where no move applies, so a move never
hides a regression elsewhere. Each move is written from its witness's proof 1
evidence, and the cutover's planner tests hold each witness's document to what
the planner makes of the app it was before. A step's one-time changes for
existing deployments are held by its cutover's tests and notices.

A harness self-test that names a private corpus and `PROOF_KNOWN_DEFECTS`
also reads `identity-moves.json` beside that private register, just as it
reads `fixed-defects.json` there. An absent private file means no moves;
the repository's register and any explicitly requested file must exist.
The forkserver tests retain their complete nested process logs under
`nested-runs/` in the outer run's output, so a later failure cannot hide an
earlier traceback behind the assertion's log tail. Nested Elasticsearch
failure directories are retained there too, under each run's name and
original block path; its temporary evidence store and index data are not copied.

### Changes a review lists for the next publish

Nova tells a person what its next publish changes in CommCare HQ before that
publish. Over a person's saves Nova brings in, its review lists them
(`lib/deployment/hqChanges/review.ts`'s `publishChanges`), each an entry of the
register of what a publish over an app Nova reads from HQ may change on
purpose (`lib/deployment/reading/firstPublishChanges.ts::FIRST_PUBLISH_CHANGES`).
A replaced picture whose path spells the old file's hash takes the path of its
own bytes, and the next publish moves its reference there
(`media-files-renamed`). Such a change is meant, and the lane accepts it only
where the review said it.

`proof/first-publish-changes.json` is the lane's copy of that register: one
object a change, in the register's order, each with the rows of the
differences the change allows. A `source` row is one of the entry's stored-app
pointers (`proof/ci/__tests__/firstPublishChanges.test.ts` holds them to the
register); a `proof1`, `proof2` or `proof3` row names a class as a known-defect
entry does (check, artifact, exact structural path and kind), is written from
a document's evidence, never typed, and stands only under an entry that
touches workers where it is a `proof3` row, but a row of a value a search sends
CommCare HQ (a step of `_xpath_query`): HQ ANDs each value as one more filter,
so how the values are cut is nothing a worker meets, and the cases HQ answers
with are compared apart (`search-filter-rows-recut`).

The source comparison reads added profile properties one key at a time even
when HQ originally stored no properties object. For Nova's two saved-form
settings it accepts only the addition of an explicit `no`. Where the source
app was available in Web Apps and had no incomplete-forms setting, the
worker's first-publish notice owns that key and the removal of the matching
Incomplete Forms tile from the Web Apps home screen.

A document whose saves are brought in states, in its `hq-side.json`, the
changes its review lists for the next publish (`publishChanges`), which the
capture holds to the review's own list (`proof/corpus/publish.ts::bringInOverPeer`)
and `proof/checks/corpus.py::Document.next_publish` reads. A document made in
HQ states no saves, so a document has the first-publish list, this one, or
none (`changes.py::placed`). A review that newly lists `unshown-form-media-removed`
records the current reading's exact itext, form media listing and mapping places
in the capture. A media value can disappear only at its own language and slot.
A file can leave the form listing or app map only when the reading gave that exact place.
For `lookup-session-column-added`, the capture names the lookup's arguments
and the new hidden column on that list. Only the generated session read can
explain the added column. On such a document, proofs 1, 2 and 3 accept
exactly the differences a row of a listed change names (`proof/checks/changes.py::undeclared`, called before the
register), and the check `changes` (`proof/checks/test_next_publish_changes.py`)
holds the list strict both ways over the three proofs together: a difference
only a row of a change the review did not list matches is `/<id>/unsaid`, and a
listed change that matches no difference is `/<id>/unseen` (left to the run
that observes a served reader where every row of the change names one, and to
a judge handed the stored-app comparison where every row names `source`). No
register entry may name `changes`. A run whose documents hold none that brings
its saves in collects no item of that check. Its planted evidence,
`targeted-hq-changes-media`'s own move among it, is in
`proof/checks/test_next_publish_changes_controls.py`.

To write the rows of a change a document shows, run the lane over the
document, then

```sh
python3 -m proof.checks.changes rows <output> <document>
```

which prints, for each difference of the document's evidence no change its
review lists holds, the row that names it and the changes standing there; write
each under the change whose sentence describes it.

### Walk stops

`proof/walk-stops.json` lists each place a reader's walk of a document ends
short of the app's own end (`proof/checks/stops.py` loads and enforces it;
`proof/checks/test_stops.py` is the check):

For a declared Web Apps target, App Preview opens the working app independently of its
worker release. Each worker window checks the release’s Web Apps switch against the
build ids in HQ’s actual worker page and the named app tile Chromium draws. When the
release is absent the worker’s journey ends at that home. Once first publish enables it,
proof 3 requires every newly reachable worker script in its window, including the
submissions Formplayer completed. It compares those worker screens to the ordinary first-published
release’s independently walked screens and all App Preview screens directly across A and B.

The five choice-default stops of finding 72 are removed: Nova refuses a
literal default outside the field's static options, and the fuzz generators
map each drawn default to its first drawn option without another draw. The
date-preload stop of finding 73 is removed too: the emitted effective catalog
gives the proof case's writer-derived property its date type. These six
stops need no retained controls; their fixes are held at the authoring,
generator and case-data boundaries.

The corrected walk then reaches finding 74 on `fuzz-xform-20260930-0`: its
"Form 1-0" opens with both selects already answered, so no later answer
request replaces the datetime question's `UnsupportedEntry` placeholder.
Formplayer refuses that submission. Its `submit-refused:validation-error`
entry joins the unchanged one on `targeted-datetime-ordering`; both belong
to step 4. The list then held 25 entries: 30 before these six removals,
plus this newly reached stop (R5 run 39129168950); finding 75's stop on its
control (step 3) made it 26.

Step 4 offers a date-and-time question only in an app that does not declare
Web Apps. `targeted-datetime-ordering` declares Android only, so its stop
moved to its control, which keeps the form an app declaring Web Apps held;
`fuzz-xform-20260930-0` is declared Android only by the fuzz mapping, and its
entry is removed. The list holds 25 entries.

```json
{"document": "tile-grouped-one", "reader": "webapps", "cause": "case-not-listed",
 "reason": "<one line a reviewer can check at the reader's source or in the record>"}
```

- **A run's end.** Formplayer's walk ends a run where the app ends it: a form
  submitted (`submitted`), a menu that offers nothing (`empty-menu`), a list
  that holds no case (`empty-list`). Every other end is a stop: Formplayer
  answered with no screen (`notification`), did not take the form
  (`submit-refused`), was sent no search because the client keeps it back
  (`search-refused`), answered a search with the search screen again
  (`search-not-run`), refused a request (`refused`), or the run could not
  make a choice it was scripted (`unreplayable`, `language-unoffered`). The
  client's replay reaches its end where it follows the walk to the walk's;
  where it shows nothing to click for a choice, or holds a form from going
  on, its record says where it `stopped`, and that is a stop.
- **`reader`** is `formplayer`, `webapps` (the client on Web Apps' own page,
  in a desktop's window and a phone's) or `preview` (the client in App
  Preview).
- **`cause`** is a class written from the reader's own words, never from a
  name the app authored (`stops.py::said`): what Formplayer said
  (`notification:unable-to-find-lookup-table`), the alert the client shows
  where it stopped (`alert:...`), or, with no alert, what the client did not
  show for the choice the run was making (`case-not-listed`,
  `command-not-listed`, `action-not-offered`, `search-not-offered`) or that
  it held its form (`form-held`).
- **`reason`** is one line saying why the reader ends there.

An entry names where its stop shows by exactly one of two keys: `document`,
a corpus document, or `control`, a directory under `proof/controls/`
(`{"control": "<control>", "reader": ..., "cause": ..., "reason": ...}`).
The list is strict both ways, as the known-defect register is: a stop no
entry holds fails its document's or its control's check and the gate by
name, and so does an entry whose stop no run of its document or its control
showed. A `document` entry holds the walks of its document and of the
control of the same name, and must show on the document; a `control` entry
holds its control's walks alone and must show there. One stop has one
entry: the loader refuses an entry with both keys or neither, a `document`
the corpus does not hold, a `control` that names no directory, and a
`control` entry beside the `document` entry of the same name, reader and
cause, which already holds that control. The stops check and the queue read
every control the list's `control` entries name, beside the controls the
two registers name, so a control only the list names still runs.

A held stop moves with its fix, as a register entry does. A pull request
that takes a stop off its document, or removes the document, changes the
entry in the same change: where a control keeps the bytes from before the
fix and its walks still stop there, the entry's `document` key becomes
`control`, naming that control, with reader and cause unchanged and a reason
that says what the control retains; where no control shows the stop, the
entry is removed. A control retained under another name than its document,
from a document that stops, gets a `control` entry of its own.

A run that hands its states to some readers holds the entries of those
readers and leaves the rest to the run with every reader. An entry may name a fuzz document, since a
reader's own limit shows wherever a form meets it; when the fuzz sample
changes, the gate names each entry to remove and each stop to add.

**An entry is the reader's own end, never an answer the lane failed to
give.** Before adding one, read the run (the check's evidence,
`checks/stops/<kind>-<document>.json`, names one of each class with its
script). Where a worker at that screen would go on, the walk or the replay
is to give what a worker gives, on Formplayer and the client alike, and the
lane does:

- a question that refuses every value the answer table holds is cleared, as
  a worker leaves a question they cannot satisfy, so a validation message is
  no end of a form (`walk.py::CLEARED`);
- a question already showing the table's answer sends nothing, as the
  client's unchanged widget does. The walk reconciles only a changed
  answer, so an unnecessary request cannot make Formplayer reread and trim
  an earlier text answer (`walk.py::_fill`, `_reconcile`);
- a question a worker answers on a number keypad is given the table's
  `numberKeypad` values, which hold no letter: the client's phone number
  box sends Formplayer only what its pattern takes, so a text answer typed
  there is never sent and the form is submitted otherwise
  (`walk.py::number_keypad`; Core's and Android's walks read the same list,
  `Answers.java::numberKeypad`);
- a repeat a worker adds to is added to, as many times as the table says
  (`repeats.add`), so its repetition and the case it creates are submitted
  (`walk.py::addable`);
- a search is sent each way a worker can send it, each a run of its own: as
  the screen shows it, which carries the prompts' defaults; cleared by the
  screen's Clear, where a default fills a prompt; and typed, a refused
  answer typed again with the table's next (`walk.py::search_ways`,
  `retyped`). A search the client keeps back is never sent, and its run ends
  `search-refused`;
- App Preview shows a form one question a screen, and Formplayer answers
  that form's Next with an error at a repeat a worker adds to, and at a form
  that shows no question. A person there switches "Use one question per
  screen" off in App Preview's Settings, so the replay does, and the run
  goes on with its form shown whole (`proof/webapps/observe.py::shown`). The
  run's record keeps where the one-question form ended (`oneQuestion`), and
  the check's evidence lists those runs beside the stops (`replayedWhole`):
  they are no stop, since nothing of the run is left unseen.

A walk's bounds are safety nets, never an end, and none is a time (a loaded
machine would reach one an idle machine does not): Formplayer's walk raises
`WalkBound` past 500 derived runs, 400 screens of a run or 2,000 answers of
a form, the Core runner fails its `session` request past 400 screens or 64
choices of a run, and each failure names the bound.

## Spelling rules

A spelling rule erases one difference in how an artifact is spelled that no
reader of it depends on. The rules are a closed set in `proof/rules/`: each is
a module, `proof/rules/<rule>.py`, exporting
`RULE = SpellingRule(id, artifact_glob, description, normalize, readers)`, and
`RULES` in `proof/rules/__init__.py` lists them in the order the comparators
apply them. The comparators apply those and no others; the observation
compares raw builds without them, so registering a rule changes judgments
only. A rule that holds only under a condition (a tile cell only outside a
custom tile) states the condition in its docstring and leaves the artifact as
it is elsewhere. A rule reads an
XPath expression's shape (a path of plain steps, a value that reads no node,
the functions it calls) only through `proof/rules/_xpath.py`, a port of Core's
XPath lexer that `proof/rules/test_xpath_reading.py` holds to Core's own
parser, and leaves an expression the port does not read as it stands.

The `setvalue-order` rule also reads the exact
`format-date(now() or today(), string literal)` shape as reading no node.
Core's `XPathFormatDateFunc` only formats its evaluated arguments. The
rule's proof runs both clock spellings before and after the other actions;
field reads, nested calls, wrappers and random or uuid date arguments stay
outside that shape and retain their order.

**A rule is proven by running every reader of its spelling on both
spellings.** Each rule has its own proof test, `proof/rules/test_<rule>.py`,
run in the lane as the `proof/rules` package. It publishes a corpus document
into HQ as Nova's publish leaves it, writes the app document or a form's
source both ways in forks of that state (`proof/rules/conftest.py`), and shows
that HQ builds both alike or, where HQ's build carries the spelling, that
Core's sessions over both builds and HQ's processing of their submissions
compare equal, and that the rule erases exactly the spelled difference. Where
the rule's condition does not hold, the test builds or runs the two spellings
there and shows that they differ and that the rule leaves them. Where a rule
leaves a spelling only to stay narrow (a neighbour HQ reads alike, such as a
preload's `if` condition, or a case the source settles and no corpus document
holds, such as a `send` between two setvalues), the test shows on the parsed
artifact that the rule leaves it. `conftest.py`'s `DOCUMENTS` names every
corpus document the tests read, and its `rule_documents` hands a test those
alone.

Where the spelling's readers reach past HQ's build and Core, the rule names
each in `readers`, with the test that runs that reader on both spellings
(`proof.rules.READERS`):

| Reader | How a rule's test runs it | Where the test is |
| --- | --- | --- |
| `formplayer` | each spelling released as HQ's Releases page releases a build and served by HQ's own views; Formplayer's own walk of each, compared by the lane's judge (`conftest.py::served_readings`, `formplayer_differences`) | the rule's own test module |
| `webapps` | HQ's Web Apps client shown the same walks in Chromium, under HQ's own stylesheets; its screens compared by the lane's judge (`client_differences`) | the rule's own test module |
| `connect` | HQ's own receiver and Connect repeater forwarding each spelling's submissions to one opportunity in CommCare Connect, whose answers, tasks and rows are compared (`proof.observe.connect`) | the rule's own test module |
| `android` | both spellings installed on a device and read by commcare-android's own code: the install, every profile reader, the home screen and every walk | a method of `proof/android/predicates.py`, which runs where the reader's runtime is (the `proof-android-runtime` job, on every run) |

A rule's proof comes in halves. The test that builds both spellings in HQ and
runs them in Core takes no served reader, so the pull request lane runs it.
The test that serves both spellings to Formplayer, and through it to the Web
Apps client, takes the session's Formplayer from its `formplayer_runner`
fixture, which marks it `reader` (`proof/conftest.py`), and one that reads the
client's screens is marked `reader("webapps")` too, so the pull request lane,
without the readers, leaves that half to the nightly. Android's method runs
on every run of the runtime's job.

`test_closed_set.py` fails while a module is unlisted or untested, while a
rule names a reader whose test does not exist, and while a rule that reads
what Formplayer hands on (the `formplayer` artifact, a Formplayer trace as it
is compared) names no test of the client that reads it. Android's method is
found by reading `predicates.py`, never by importing it: nothing in the image
runs it.

The rules whose readers reach past HQ's build and Core:

- **`runtime-url-app-id`** (`runtime_url_app_id`): in a runtime URL (the
  suite's search and case fixture URLs, the profile's `PostURL` and
  `ota-restore-url`, and each request a reader sends to them) the release's
  id and the working app's id read as one. A device on A installs HQ's
  release, a copy of the app with an id of its own, and a `.ccz` names the
  working app's id. Its test holds HQ's own search, restore and receiver views
  answering alike under each id, and Formplayer's walk of the release with
  the working app's id written in. It covers the URL alone, and it holds only
  because the lane releases every state before it serves it, which is the
  rule's condition. It reads one artifact, `request-url`, the address of a
  request a reader sent HQ, which `proof/checks/served.py` hands it for each
  submission in Formplayer's trace and `proof/checks/android.py` for each
  address the device's answer holds; `proof/rules/__init__.py::ARTIFACT_READERS`
  names Formplayer and the device as its readers. It is the one rule that
  compares the two export paths; every other rule judges HQ's stored app, HQ's
  builds and HQ's forms against each other.

- **`suite-xpath-lexemes`** (`suite_xpath_lexemes`) and **`suite-cond-as-if`**
  (`suite_cond_as_if`): an attribute of a suite that Core's suite parsers hand
  to its XPath parser (`proof/rules/_suite.py::XPATH_ATTRIBUTES`, held to the
  surface's `parser:` items marked `parsedAs: xpath`) read as the tokens
  Core's lexer reads in it, a string by its value, so whitespace and quote
  marks are one spelling; and a three-argument `cond` read as the `if` Nova
  prints, which Core evaluates alike (`XPathCondFunc.evalBody`,
  `XPathIfFunc.evalBody`). HQ's build writes a stored calculated column or
  list filter into the suite as its author typed it, and Nova writes its own
  spelling. Each test publishes `case-list-local` with its calculated column
  written both ways, holds HQ's builds apart at that `xpath@function` alone,
  Core's sessions (which show the list with its case and then launch its
  search, opening no form, so the test holds them to a list that showed the
  column), Formplayer's walk and the Web Apps client's screens alike,
  and another string or test still apart; Android's are
  `predicates.py::test_a_list_reads_a_suite_expression_alike_in_either_spelling`
  and `test_a_list_reads_a_cond_and_its_if_alike`.

- **`menu-image-without-media`** (`menu_image_without_media`): a menu item's
  image in Core's trace whose path no media resource of the build installs,
  read as no image. Core's runner records the reference a menu names whatever
  the build installs (`MenuDisplayable.getImageURI`); CommCare Android draws
  its default icon for a reference whose file it does not hold as for none
  (`MediaUtil.inflateDisplayImage`, `MenuAdapter.setupImageView`), and the Web
  Apps client draws no image for a path the app's media map does not hold
  (`formplayer/app.js`, `resourceMap`). The rule reads the trace beside the
  media its build installs, which proof 3 lays there from Core's admission of
  each build (`proof3.comparable_trace`, `compare/trace.py::INSTALLED_MEDIA`,
  which the comparison never reports), and leaves an image a media resource
  installs, so a picture the map names with no file HQ serves stays a
  difference (`broken-pictures-removed`). Its test publishes `case-list-local`
  with its first menu's icon at a path the map does not hold and with none,
  holds HQ's builds apart only where the menu names its icon, Core's sessions
  (which list the menu and open no form) apart only at the item's image, erased given each build's admission and kept
  where the other build's media table installs the path, and the Web Apps
  client's screens alike; Android's is
  `predicates.py::test_a_menu_icon_no_media_resource_installs_draws_as_none`.

  The comparison applies the same rule to Formplayer's command image URI and Android's menu image.
  Android must also report the file absent. On HQ's builds, a path present in the saved media map stays
  visible to the comparison, including a mapped image whose download fails.

  A mapped menu picture that HQ returned 404 for can be a declared first-publish change.
  Core identifies the root command in each build. Formplayer must show its original image URI
  and then the same command without an image. On Web Apps the browser must show the URL for
  that same missing file, followed by the default icon for the command’s navigation state.
  The judge attributes these observations to the original menu or form’s image field
  (`proof/checks/broken_menu_images.py`).

- **`media-path-of-a-shared-file`** (`media_path_of_a_shared_file`): an image,
  sound or video in Core's trace whose build installs the same file under
  several paths, read as the first of those paths in code-unit order, the
  path Nova keeps for the file (`adoption.ts::assignMediaPaths`,
  `media-paths-joined`, which touches no worker). An app made in HQ can name
  one multimedia document at two paths (`hq-media`'s menu and form icons).
  HQ's build installs a media resource at each, fetched from HQ's media file
  view for the one document (`SuiteGenerator.media_resources`), so a device
  holds the same bytes at both and CommCare Android draws the file at the
  path it is given; Formplayer hands the path on and the Web Apps client asks
  HQ for `/hq/multimedia/file/<type>/<multimedia id>/<name>`
  (`formplayer/app.js`, `resourceMap`), which `ViewMultimediaFile` answers
  with the document's file whatever the name. The rule reads the trace
  beside the file each media resource of its build installs, which proof 3
  lays there from the build's own media suite (`proof3.media_files`,
  `compare/trace.py::MEDIA_FILES`, never reported: the bytes where the build
  carries them, else the address HQ serves the file from less its name), and
  leaves a path no other path of its build shares a file with, so a renamed
  file (`media-files-renamed`) and a picture with no file
  (`broken-pictures-removed`) stay differences. Its test publishes
  `media-only` with its menu's icon at its own path and at a second path the
  map names with the same document, holds Core's sessions apart only at the
  menu item's image, erased given each build's media suite and kept where the
  second path names another document, Formplayer handing the path on and HQ
  answering the client's address for either name with the same file;
  Android's is `predicates.py::test_a_picture_two_paths_name_draws_alike`.

  The two native menu readers use the same within-build file identities. A Formplayer question's renamed
  caption image remains a difference. The first-publish judge attributes it to `media-files-renamed` only
  at the question's observed binding and when its destination is the digest-named file with the bytes HQ
  served at the original path. On the first publish, HQ must match the image in the upload. The local
  archive must carry the file with those bytes. After a person replaces a picture in HQ, the judge starts
  with the file HQ returned after that save. On the next publish, HQ must match the upload or serve the bytes
  named in the verified media receipt for a reused file. Both builds must install the referenced file from
  the multimedia document in their own app’s mapping, or from the archive for a local export. A media
  suite that differs from the release cannot establish a rename. Formplayer’s captions must come from
  the same script, effective language, navigation requests and selections. A multi-select token must name
  the case the walk selected from that list. The reviewed form and each installed form must bind the URI
  to the question’s label in that language. Web Apps must display the image in that question, in the
  same viewport and script, at the app and selections where Formplayer opened the form. Where the
  comparison moves a widget, it keeps the raw addresses for this check. Newly reachable worker runs
  keep their ordinary comparison against the published release.

- **`hidden-sort-header`** applies to the list of cases Formplayer sends to Web Apps. A table can carry
  a single no-break space or an empty header for a sortable column whose two width hints are zero.
  Web Apps omits its header, cells and column preference in both cases. The rule reads only Formplayer's
  entity-table response. Android's Sort by chooser reads its own header and can lose a blank choice.

- **`field-list-appearance-case`** (`field_list_appearance_case`): a group's
  appearance `field-list` in another letter case, read in lower case in Core's
  trace (a group event's `appearance`) and in Formplayer's answers (a group's
  `style.raw`), where the whole value equals `field-list` as Java's
  `equalsIgnoreCase` compares it. Core decides a field list that way
  (`FormEntryController.isHostWithAppearance`), Formplayer and Android ask it
  there (`FormController.indexIsInFieldList`), and the Web Apps client reads
  only its own tokens of a group's style (`form_entry/form_ui.js`). It reads no
  form source: HQ's form builder reads only the lower-case token as a Question
  List (`Vellum/src/parser.js`). Its test publishes `targeted-plain-help`,
  whose first form Core's sessions open from its menu, with that form's last
  control in a group written `field-list`, `Field-List` and
  `FIELD-LISTS`, holds HQ's builds apart at the group's `@appearance` alone,
  Core's sessions apart only at the event's appearance, erased for
  `Field-List` and kept for `FIELD-LISTS`, and Formplayer's walk and the
  client's screens alike; Android's is
  `predicates.py::test_a_form_reads_a_field_list_group_alike_in_either_letter_case`.

- **`repeat-row-count-without-a-repeat`** (`repeat_row_count_without_a_repeat`): a
  group's appearance made only of `<n>-per-row-repeat` over a group that holds no
  repeat, taken away in Core's trace (a group event's `appearance`, where no repeat
  event of the same step stands directly under the group) and in Formplayer's
  answers (a group's `style`, where none of its children is a repeat). Nova holds a
  repeat row count only on a group that holds a repeat and drops it elsewhere
  (`question-display-respelled`). The Web Apps client lays the count onto the
  group's repeats alone (`form_entry/form_ui.js::processNPerRowRepeatStyle`), and
  the group's own row layout reads `<n>-per-row` followed by a space or the end;
  Core reads a group's appearance only as `field-list`, and Android as
  `field-list` or `compact`. Its test publishes `targeted-plain-help` with that
  form's last control in a group with no appearance, `2-per-row-repeat` and
  `2-per-row`, holds Core's sessions apart only at the event's appearance, erased
  for the count and kept for `2-per-row`, and Formplayer's walk and the client's
  screens alike; Android's is
  `predicates.py::test_a_form_reads_a_group_alike_with_and_without_a_repeat_row_count`.

- **`search-assertion-literal`** applies to a Search field's required and
  validation tests. HQ decodes HTML once while discovering instance names.
  Core sees the literal's original characters. The writer cuts the text
  after each ampersand so an escaped name cannot cause a false discovery.
  The rule recognizes just that spelling in plain literals. The stored
  check, the suite's declarations, the worker's answer and its message are
  tested separately. Changing one character in the joined text changes
  which answer Formplayer and Web Apps accept.

- **`search-check-grouping`** (`search_check_grouping`): a Search field's
  check (`search_config.properties[].validations[].test` in `app.json`, the
  prompt's `validation@test` in a suite) read without the parentheses around
  the whole test, and without those around a conjunct of its `and` chain that
  hold no `or` at their top, each with the whitespace inside it. Core builds a
  parenthesized expression as the expression it holds (`Parser.parseParens`,
  `ASTNodeAbstractExpr.build`) and evaluates an `and` chain's conjuncts in
  order to one Boolean however they are grouped (`XPathBoolExpr.evalRaw`);
  Nova's reader holds Nova's own guard grouped so with no message (`(G)`,
  `(G1) and (G2)`, and after `true()`), whose publish prints it without the
  parentheses. It applies before `search-check-true-before-guard`, so
  `true() and (G)` is read as `G`. A stored test the port of Core's lexer does
  not read is left whole, among them one holding HQ's hashtags (`#user`,
  `#session/`); Nova's reader holds no Search check that holds a hashtag, so no
  publish drops parentheses the rule leaves. Its test writes `case-list-local`'s Search
  field `code` with Nova's quote guard alone and beside a second clause, with
  and without parentheses, holds HQ's builds and stored apps apart at the check
  alone, erased by the rule, and an `or` grouped ahead of the guard kept, and
  releases `hq-search`'s Clients search with no message as Nova spells the
  guard, grouped, grouped after `true()`, the whole check grouped after
  `true()`, and with a clause refusing a capital first letter without and with
  parentheses, where Formplayer and the Web Apps client accept and refuse the
  same answers with Core's own message and run the search alike. CommCare
  Android has no reader of the rule, for the reason the next rule gives.

- **`search-check-true-before-guard`** (`search_check_true_before_guard`): a
  Search field's check (`search_config.properties[].validations[].test` in
  `app.json`, the prompt's `validation@test` in a suite) with `true()`
  conjuncts, bare or in parentheses, ahead of a rest that is a Boolean
  whatever it reads, read as that rest. Core alone checks a typed answer
  (`RemoteQuerySessionManager.validateUserAnswers`, `QueryPrompt.isInvalidInput`,
  which casts the test's value to a Boolean), and evaluates `true() and X` as
  `X` (`XPathBoolExpr.evalRaw`); Nova's reader holds such a check with no
  message ahead of its own guard as the rule `true()`, whose publish prints the
  guard alone. A rest that is no Boolean (a path, a `concat`) is left, since
  Core would cast its own value. Its test writes `case-list-local`'s Search
  field `code` with Nova's quote guard as Nova spells it, after `true()`, after
  `(true())` and after `false()`, holds HQ's builds and stored apps apart at
  the check alone, erased for the two `true()` spellings and kept for
  `false()`, and releases `hq-search`'s Clients search in the same four
  spellings with no message, where Formplayer and the Web Apps client accept a
  plain name, refuse one with both quote marks with Core's own message and
  run the search alike under `true()`, and refuse even a plain name under
  `false()`. CommCare Android has no reader of the rule: it builds Core's
  `RemoteQuerySessionManager`, whose constructor computes the checks
  (`refreshInputDependentState`), but nothing in CommCare Android reads their
  outcome (no call to `getErrors`, `getRequiredPrompts`, `isInvalidInput` or
  `getValidationMessage`; `QueryRequestActivity` and `QueryRequestUiController`
  only answer prompts and build the request), so no spelling of a check
  changes what an Android worker meets. Formplayer reads it
  (`QueryResponseBean`, `MenuSessionRunnerService`).

Formplayer's traces take the rules for an `instance` (each XML document a
trace holds).

`profile-unread-properties` reads the stored app as well as HQ's built
profiles. HQ's App Settings save, even one that changes nothing, still adds
six settings Nova does not write to an app that stores Nova's seventeen:
`log_prop_daily`, `loose_media`, `purge-freq`, `restore-tolerance` and
`user_reg_server`, which no runtime reads, and `log_prop_weekly` at
`log_short`, which HQ's build writes alike when the key is absent. The rule
removes the five from `profile.properties` of `app.json`, and
`log_prop_weekly` only where it is `log_short`; its test holds HQ's builds
before and after the save to the same `log_prop_weekly` and Core's sessions
over the other five to each other.

To add a rule: write `proof/rules/<rule>.py` and its test, list its `RULE` in
`RULES` where its artifact's rules apply, name each reader beyond HQ's build
and Core with its test, and add any document its test reads to `DOCUMENTS`.
Two spellings are a rule only where every reader reads them alike in every
state it can be in: the ten profile settings HQ's settings save writes at
their readers' defaults read alike on a device that never held another
value, and apart on one an earlier profile gave another, so they were a
defect (finding 40), not a rule, and Nova now writes each of them itself. When an emitter starts
writing the editor's spelling, the rule that erased Nova's former spelling
goes in the same change.

## The surface extractor

`proof/surface` regenerates `lib/commcare/surface/surface.json` from the
checkouts the image holds at the pins: every item HQ, Core and Android accept
in an app, keyed `<family>:<name>`, with the facts whose change matters (a
toggle's tag and namespaces, a field's choices, a gate's minimum version, an
API view's decorators with their arguments) and where each was read. Each
family is read from its authoritative source by the method that sees every
reader (`proof/surface/__init__.py` lists the families and their key
grammars): HQ's registries after HQ's own boot, Python's `ast` over HQ's
source, JavaParser and reflection over Core's and Android's Java, acorn over
HQ's JavaScript, and HQ's vendored Vellum run headless. Nothing matches source
text with a regular expression, and the same pins always give the same bytes.
The surface tests (`proof/surface/test_*.py`) hold each family to an
independent reading of the same source and plant a change into a copy of an
upstream file to show the extractor sees it.

In the lane the surface is one group of the early queue (`surface`); its
extraction is keyed by the image and the extractor's code
(`proof/lane/extraction.py`), and the gate holds it to the committed file.

## The evidence store and its audits

The lane reuses what it observed and judged only under keys that name every
input that could change it (`proof/store`). A document's record parts
(`proof.observe.record`) are kept under their part keys and the fingerprints
of the observation code, the image, the Postgres image, the architecture and
the observation's environment (the parts that drive the editors, B's and
B-edit's, name the browser's code in their own keys); each check's evidence on
a document under the document's files, the observation's and the browser's
code, every record it was judged from and the judge's code (which includes
the registers: the known and fixed defects, the identity moves and the walk
stops) and, for a corpus document, the reader bundle the corpus carries
(`proof/store/keys.py::judged_under`, `group_judge`: a reader change judges
every corpus document again from its records and observes no Nova-born
document again); a browser transcript under the observation's and the
browser's code (which start the browser, hand it what HQ does not answer and
record what it did), the platform, the environment and the run's spec and
first answer, replayed only where HQ, really run again, answers every recorded
request alike; and each package group's outcome under every file of the
harness and the corpus data its tests read (every document, or the sample a
test module names). While a part is observed, an audit hook refuses any read
of a file its key does not name, and any archive the Core runner is sent to
admit (`proof/store/guard.py`); an observation hook may declare only files of
its document's directory, so a document's key names everything any of its
parts reads. A control (`control:<id>`) is a document here: it keeps no
`inputs.json`, so the input files its part keys read and the guard allows
are computed from its own directory (`proof.observe.unit.input_files`), and
a run whose fingerprints and control files are unchanged judges or caches it
rather than observing it again.

The observation's code is the files `proof/observe/partition.py` names: the
observation's directories, less every pytest test module (`test_*.py`; a
`conftest.py` and every helper stay). A test calls the observation and is
no part of it, so an edit to a test module moves the package groups' keys
(the harness's fingerprint names every file under `proof/`) and observes no
document again. That is exact while nothing the observation can import is a
test module, which `proof/store/test_partition.py` reads from the sources
(`ast`, over the observation's whole import closure, naming the module that
imports one), and the read guard refuses a test module's file to an open
observation as it refuses any file outside the partition. One test module
outside the checks has items that run in documents' groups, HQ's branch
proof (`proof/hq/test_branches.py`): it is the judge's
(`proof.store.fingerprints.DOCUMENT_GROUP_TESTS`), so an edit to it judges
every document again from its records, and the same test holds every
collected item of a document's group to a module the judge's fingerprint
names.

### Recovering complete parts from an interrupted hosted run

A hosted checkpoint can preserve an ordinary, seeded A, B, aligned B, edited B or local
record from a retained `proof/hq-apps` base as soon as the worker seals that part in its
delta. A completed upload carries its record, the original part key and every named
blob. A live walk, a partially observed B and an editor partition local to the original
run still require their own native observation. The last progress report lists confirmed
uploads and known omissions. A part can also finish uploading between the last report
and cancellation, in which case its own artifact contains the source receipt.

Download the `proof-part-…` artifacts and original queue from the trusted source
repository, run ID and attempt. Keep each part's `identity.json` and binary together in
its own directory. Run the importer in the same proof checkout and reader environment
using a fresh emission. Supply the expected source commit and Docker image ID from that
run, and the replay's usual `PROOF_FINGERPRINTS`, `PROOF_READERS`, determinism, hash
seed and timezone. The identity file is meaningful only with the artifact from that
designated GitHub run. For example, with those inputs mounted in the reader environment:

```sh
python3 -m proof.store.checkpoint --from-run "$run_id" --attempt "$run_attempt" \
  --commit "$source_commit" --image-id "$reader_image_id" --queue /input/queue.json \
  --corpus /corpus --out /output/recovered-store /input/downloaded-parts/*
```

Use a new destination and part artifacts from the named queue phase. Intake checks the
queue's bytes and group membership, source and replay fingerprints, the digest of the
entire transfer, every record and blob, and the current input files behind each ordinary
part key. It publishes the new snapshot only after the whole selection verifies.
`PROOF_STORE=/output/recovered-store` gives a later run exactly these ordinary parts.
A fresh observation still audits any matching part. Agriculture's split all-reader B
still requires both fresh workers and their current-run fragments. The queue and gate
still require the ordinary group outcomes, judgments and evidence.

The queue builder (`python3 -m proof.store.queue`, standard library and git)
reads the restored store and makes each group cached (its every judgment held
whole, its items passed: it runs nowhere, and the gate holds the stored
evidence to the register), judged (its records held: only its checks' judges
run) or observed. Documents that share a record part's inputs go in one block,
so the second reads what the first kept. `python3 -m proof.store.pack` makes a
snapshot of the shards' outputs, merges snapshots, and writes a pull request's
delta over main's with every blob its entries name; an entry whose blob no
source holds is dropped and read as a miss. A queue, and each main-phase
block's manifest, names the reader bundle its corpus carries (`reader`), and
the packer refuses outputs that judged corpus documents under two bundles,
since one pack is of one tree. A snapshot is one GitHub cache entry:
`index.json` and `blobs/`.

`PROOF_STORE` names the snapshot a run reads (`npm run proof` mounts it at
`/store`), and every run writes what it observes into `store/` in its output.
Inside the container `PROOF_STORE=off` turns the store off entirely (nothing
read, written or guarded), and without `PROOF_FINGERPRINTS` it stays off.
Outcomes and judgments are kept only from a run of the lane's own selection
(no pytest arguments, no `PYTEST_ADDOPTS`), and a package group's only from a
run in the environment its queue keys it under.

The register's hold over every judgment runs fresh on every pull request: the
gate holds each stored judgment to the register as it holds a new one. What is
reused is only what a key names whole, and the reuse is audited:

- **every pull request**: the queue builder marks documents fresh, chosen by
  the run's id, until they hold eight (document, configuration) units; each is
  observed whole and held to the store, a mismatch written under `audit/` and
  failing its group. A share of live editor runs (`PROOF_EDITOR_AUDIT`) is
  rerun on a fresh page;
- **nightly, on main** (`proof-audit.yml`, Tuesday to Saturday; "The other
  workflows" gives the week): the lane in both profiles ("The lane's two
  profiles"), without the readers and then with every reader, each queued as
  a pull request's is, against main's newest snapshot: every group whose key
  changed since it was saved is observed, the audit sample afresh, and the
  rest read. Each is merged over main's snapshot as soon as its lane ends,
  into the newest one every pull request reads, so the records without the
  readers are saved before the lane with them starts; a profile one of whose
  shards could not run packs nothing and saves nothing, where main's records
  for it stay, so a failed shard with the readers never keeps back the
  records without them. A scheduled night that fails in either profile
  opens an issue. A merge to main writes nothing to main's store (only the
  nightly, the weekly audit and the pin pull request's prewarm do, "Changing
  a pin", below), so a pull request opened right after a large merge is
  cold: its queue observes every group the merge changed until the nightly
  refreshes main's store;
- **weekly** (`proof-audit.yml`): the fresh audit, what proves the store's
  keys. The whole lane runs fresh, nothing shared between documents, in both
  profiles, each compared with main's newest snapshot (`python3 -m
  proof.store.audit compare`); the two replace that snapshot whole, so a key
  no current run reads leaves the store once a week. Three more fresh runs,
  each with every reader, hold a 24-document sample: a baseline, one with
  Nova's emission and HQ unseeded, compared with the baseline (equal once
  every drawn id and clock reading is read as one value, with no identity
  difference), and one with HQ's speed seams off, compared with it
  (equal). The sample turns each week: the run's ISO year and week is its
  seed (`python3 -m proof.store.queue --sample-seed 2026-W42`), each week
  takes the next 24 of the corpus's documents ranked by the sha256 of their
  ids, wrapping at the end, so every document is compared within the
  corpus's size over 24 weeks, rounded up (twenty for 475), and the three
  runs of a week check the same sample. The
  seed and the sample's documents are in each sampled lane's job summary,
  its verdict and a failed week's issue, and a dispatch that names the seed
  (`sample_seed`) runs the same sample again. A sampled run checks every
  control and package but only the sampled documents, so it holds each
  register entry naming a document the sample left out on its control alone
  ("Known defects", above). The
  whole lane with every reader also verifies every memo on every hit, reruns
  every editor view the slow way and holds every document's HQ branches to
  fresh states, and the whole lane without them holds the committed
  sensitivity effects to what its own flips showed, both ways
  ("Configuration sensitivity"). Each must hold, and a scheduled week that fails opens an
  issue. Each lane with the readers hands every served state to a device in
  its shards ("Android in the unit"), its queues keyed under the lane's own
  environment (`--lane-env`).
  `proof-image.yml` compares the slim image with the full one, both on
  amd64, where the lane's shards run.

## How the harness proves itself

| Contract | Plausible failure | Where it is held |
| --- | --- | --- |
| The boot is offline and pinned | a socket other than the lane's Postgres, or a network cache, reached; another commit | `proof/hq/test_boot.py`, the image's self-test |
| HQ's state is complete | a path reaches a table or a Couch view the harness lacks | by construction: Postgres refuses a missing relation, the in-memory Couch raises on an unanswered view (`proof/hq/test_state.py`) |
| A unit's branches are fresh states | a restore that leaves a row, a sequence, a document or a blob behind | `proof/hq/test_branches.py`, against fresh databases |
| A seam changes only what it names | a flag read leaking from one check into another | `proof/hq/test_seams.py` |
| The same inputs give the same bytes | an unseeded draw or a real clock inside an operation | `proof/corpus/__tests__/emitCorpus.test.ts` (the corpus), `proof/hq/test_determinism.py` (HQ), `proof/checks/test_record_determinism.py` (the records), `proof/editors/test_seeding.py` (the browser), the weekly unseeded comparison |
| What a browser run asks HQ does not depend on how long it took | a page's poll reaching HQ in a slow run, or a hold that stops a timer a page needs | `proof/editors/test_polls.py`: a ten-second poll never runs, one just shorter does, and so do a quick poll and a longer one-off timer |
| The harness publishes as Nova does | bodies other than the ones Nova sends | `proof/corpus/__tests__/publish.postgres.test.ts`: the captured requests are the ones Nova's real `publishAppToHq` sends, in its order, and three runs of it send the same menu ids, form ids and `xmlns` in every import body; `proof/hq/test_publish_capture.py`: an update applies only over the source it was built from |
| The reads Nova is proven over are HQ's own answers | an answer a person wrote, or a pin move that changes an answer unseen | `proof/hq/test_retained_reads.py`: every file under `proof/hq-reads/` is written again on each run, each read made through HQ's own URLconf, API-key authentication, permission and privilege checks and rate limiter, the limiter over counters the lane answers (within limits, and as Redis does for the 429 answers), and held to the committed copy byte for byte (its `publish` group, its drift groups: six documents' reads before and after a person's saves, `hq-built/`, `shell/`, `lookups/`, `places/` and `lookup-upload/`, its migration groups: each migration witness's A read once, and its `reading` group: the reads that bring an app in); and `proof/editors/test_retained_reads.py`: the reads after each of HQ's pages is saved with nothing changed, through the editor driver |
| The Core runner's traces are faithful | a trace that omits a difference | `proof/core/test_session.py`: one altered answer path changes exactly the runs that reach it |
| What runs is Formplayer's own application at its pin | another commit, or a runner that started something else | `proof/formplayer/test_boot.py` |
| HQ's form validation is answered by Formplayer's own controller, with HQ's own request | a seam that answers validation itself or signs HQ's request again; a report not Formplayer's | `proof/formplayer/test_validation.py`, `proof/hq/test_build.py` |
| Formplayer's walk gives the same bytes and is faithful | an id or an install left unmarked; a trace that loses a difference | `proof/formplayer/test_walk.py`, `test_canonical.py`, `test_observe.py` |
| What answers Formplayer in the lane is HQ | a request answered from outside HQ, a submission acknowledged and not processed, a walk that passes with no worker signed in | `proof/checks/test_served.py` |
| A served state gives the same bytes, and each reader shows a planted difference and only it | an id HQ, Formplayer or the browser drew in a record; a walk or a screen reading that loses a difference | `proof/checks/test_served.py`, `proof/formplayer/test_observe.py` |
| A run of a walk leaves HQ as it found it | a run reading the cases an earlier run's submission made | `proof/checks/test_served.py` |
| The release Formplayer installs is the build the other checks read | a release built from another state | `proof/checks/test_served.py`, and `release@<state>` on every document |
| HQ's commit callbacks run where a commit would, and its locks are a real Redis's | a callback run before the rows it reads exist, or after a rollback; a lock answered by a stand-in | `proof/hq/test_commits.py` |
| The Formplayer runner is always joined | a JVM, a Redis or a database left behind | `proof/formplayer/test_lifecycle.py` |
| What a Web Apps session runs is HQ's own page, bundle and stylesheets on Formplayer's own answers, each build under its own id | a stubbed answer, a page with no stylesheet, a request around Formplayer's security chain, an earlier build's install | `proof/webapps/test_session.py` |
| A document's Web Apps record reads every screen and gives the same bytes | a screen read before its click's answer rendered; an id or a time reaching a screen | `proof/webapps/test_observe.py` |
| Proof 2 compares everything HQ builds | a file left out | `proof/checks/test_build_files.py`: a file no comparator reads refuses the comparison |
| Each spelling rule is sound | a rule that hides a real difference | `proof/rules/test_<rule>.py`, and `test_closed_set.py` for an unlisted or untested rule |
| A rule's readers beyond HQ's build and Core are each run on both spellings | a rule proven for HQ and Core alone that Formplayer, the client, Connect or a device reads apart; a rule naming a test that is not there | `test_closed_set.py` (each named test exists; a rule reading Formplayer's answers names a client test), the named tests of `proof/rules`, and the named methods of `proof/android/predicates.py` |
| What reads a device's archives is commcare-android's own code at its pin | a reader that answers from something other than the app's classes; a runtime built from another commit; a classpath the app does not ship | `proof/android/selfcheck.py` (the reader held to itself, and a planted difference Android must show), on every run of the `proof-android-runtime` job |
| Each Android predicate a register entry or a rule rests on holds on both spellings | an entry claiming a harm a device does not show; a rule erasing what a device reads apart | `proof/android/predicates.py`, on every run of the same job |
| A device's network is HQ's own views, and the device's requests reach them as the app wrote them | a request answered by something other than HQ's view, a tunnel's inner request read as the tunnel's, an answer the device never reads | `proof/android/test_peer.py` (the proxy, in the lane), every served state's device (a request no view answers is HQ's 404, a harness refusal ends the observation) |
| The judges read every device a shard kept | a device read and never judged, or one state's answer judged as another's | `proof/checks/test_android.py` (planted differences, and the records a shard keeps) |
| HQ's own pages and views answer a real Nova export | a page read before its bindings ran; a view answered around its decorators; a request other than the one Nova's client sent | `proof/views/test_*.py`: each pairs what it shows with its counterpart (the flag on, the privilege granted, the project setting on) |
| An aligned source keeps its own spelling | HQ's build of B aligned to A reading a source another way than it reads B's own (its CommTrack test is a substring test on the stored text) | `proof/checks/test_alignment.py` |
| The register is strict | a fixed defect left listed, or a new failure absorbed | `proof/checks/test_registers.py`: removing any one entry fails |
| A fixed defect stays visible on its control | a fix that also blinds the check that showed it; an id in both registers | `proof/checks/test_registers.py`: a fixed entry its control stops showing fails, and so does one whose control ran without its check |
| Every control is named | a control no entry names, which no check reads | `proof/checks/test_registers.py`: every directory under `proof/controls/` is named by an entry of one of the two registers, and every control they name is a directory |
| A report left out as HQ's own is HQ's own | a member that hides a symptom of Nova's export; a member with no proof | `proof/checks/test_hq_own_reports.py` (each member's condition, and the set closed over its proofs), and each member's proof over an app made in HQ's own pages |
| The editor driver saves as HQ does | a page rendered without HQ's template gates | `proof/editors/test_control.py` |
| A reused page and a warm Vellum host save as fresh ones | state one view or form leaves for the next | `proof/editors/test_view_equivalence.py`, `test_vellum_warm_equivalence.py`, and the in-band audit |
| Judges are pure | a judge that runs HQ, so a stored record no longer stands for its observation | `proof/checks/test_judge_purity.py` |
| Only proof 6's and parity's judges run Nova's reader, and no observation does | another judge's verdict resting on a product no key names; an observation that runs the reader, so a reader change observes unchanged documents again | `proof/checks/test_judge_purity.py`, and `proof/lane/test_blocks.py` for the packages whose tests reach the bundle |
| The reader bundle is what the corpus job built, and its key names it | a bundle or a sharp runtime changed after the build; a reader change that leaves a judgment or a package verdict cached | `proof/checks/test_readerbundle.py`, `proof/ci/__tests__/readerBundle.test.ts`, `proof/store/test_keys.py` and `test_pack.py` |
| The apps Nova reads as made in HQ are HQ's own | a retained app or answer a person edited, or one a pin moved unseen | `proof/matrix/test_retained.py::test_the_hq_apps_nova_reads_are_hqs_own` |
| Every variant reads as its row says, and every base shows what it names | a refusal with another code, standing or place; a variant that reads when it must not; a value HQ cannot hold counted as one an app can carry; a builder that stops authoring a shape at a pin | `proof/matrix/test_retained.py::test_each_variant_reads_as_its_row_says`, `test_a_base_exhibits_what_it_names` |
| A in the unit is the app HQ made | A holding other menu ids, form ids, `xmlns`, content or places than the emission read | `proof/matrix/test_remade.py` |
| A base's case database is A's own | a seed that reads D; a compared literal missed, so both walks show an empty list | `proof/matrix/test_seed.py` |
| A stand-in file is the kind it stands in for | a stand-in HQ stores as another class, or Nova's judge reads as another kind | `proof/matrix/test_media.py` and `proof/matrix/__tests__/standIns.test.ts` |
| The stored-app comparison reports what changed and only it | re-minted form ids reported as a change; a form link moved to another form not reported; a column's changed property reported where a calculated column's respelling is; a spelling rule erasing a stored difference | `proof/checks/test_source.py` |
| Proof 6, parity and the first-publish judge each report a planted difference | a judge that reports nothing | `proof/checks/test_proof6_controls.py`, `test_parity_controls.py`, `test_first_publish_changes_controls.py` |
| A stored record stands for a fresh one | a key that misses an input | `proof/store/test_keys.py`, `test_guard.py`, the per-pull-request audit sample and the nightly audit |
| A state made again under a stored part is the state first observed | a build made again that leaves out a read HQ writes on (with `USERCASE`, the first read of its case property map creates the project space's user field definition), so the builds after it write what the first observation's did not | `proof/checks/test_record_determinism.py`: the cheapest document a configuration of which grants `USERCASE`, observed without the served hook in every profile, whole and then under a stored `a` |
| Forked workers observe what one session does | state a fork shares | `proof/lane/test_forkserver.py` |
| Connect runs at the pin, each scenario alone | a virtualenv from another commit's lock; a row or queued task one scenario leaves the next | `proof/connect/test_runtime.py` |
| What reaches Connect is what HQ's own receiver and repeater sent | a payload built beside HQ's repeater; a forward acknowledged without reaching Connect; an opportunity made from an archive HQ did not serve; a project space forwarding without Data Forwarding, or without a Connect forwarder | `proof/connect/test_forwarding.py` |
| A Connect document's records hold every state, give the same bytes, and are the same under a stored part | a state that forwards nowhere; a run reading another's rows; Connect's address or a drawn id in a record; an opportunity made again from another release | `proof/checks/test_connect_unit.py` |
| The Connect judge shows a planted difference and only it | a row difference lost or reported with what follows a refusal; two spellings Connect read alike reported; an added unit read as a moved one | `proof/checks/test_connect.py` |
| The manifest names only what exists | a dangling key or gate | `lib/commcare/surface/__tests__/manifest.test.ts`, in ordinary CI |
| Nothing Nova emits is unclassified | an export using an item no entry names, or HQ reading a flag no gate entry names | the manifest check |
| The surface matches the pins | a hand edit or a stale regeneration | the gate's surface section |
| The weekly pin pull request reports every outcome once | no change, a second pull request, how CI starts left unsaid, pins without their image, a failure that reports nothing | `proof/upstream/__tests__/pins.test.ts`, with controlled `git` and `gh` |

## The Connect proof

`proof/connect` holds what runs CommCare Connect at its pin (its runtime, its
driver and HQ's forwarding, which a Connect document's unit uses: "Connect in
the unit", above) and the package's own tests, which run scenarios the unit
does not: a manager who asks for an app's units again, pays for a renamed
unit or turns a verification on, a second visit, and each name Connect's
receiver looks for. They run in the lane as the package group
`proof/connect`:

```bash
npm run proof -- proof/connect
```

### The chain

Every link is its owner's code:

1. **Nova** exports the app (the corpus document's captured publish and its
   local `.ccz`), and for a document that carries the edit renaming its
   Connect ids, the publish and the local archive of the edit.
2. **HQ** imports and builds it (`proof/rules/conftest.py::published`, the
   path every spelling rule's test takes), applies Nova's publish of the edit
   over it and builds that, and builds the form as its own form designer
   saves it (`proof.editors.vellum`).
3. **Core** fills and submits the form on each build and on each local
   archive (`proof.core`, the script derived on HQ's build and replayed on the
   rest), on the lane's day and on the day after.
4. **HQ** receives each submission and forwards it
   (`proof/connect/conftest.py::_forwarded_by_hq`): the submission is posted
   to HQ's own receiver view as a device posts it, HQ's receiver takes it
   whole, and HQ's own Connect repeater sends the payload, with a token it
   asked Connect for, to a served Connect over a real connection
   (`proof/connect/hq.py::forwarding`). The payload is read where it
   arrived, so its bytes are the ones HQ sent.
5. **Connect** reads the app's learn module, deliver unit and task from the
   archive HQ's own view serves it of HQ's release
   (`proof/connect/conftest.py::served_download`: the app released as HQ's
   Releases page releases one, and the very request Connect's sync makes,
   `download_ccz` with `latest=release`, answered by `views/cli.py::
   direct_ccz` behind HQ's middleware), and of the release of the edit
   (`opportunity/tasks.py::sync_learn_modules_and_deliver_units`,
   `app_xml.py::get_task_units_for_app`) and receives each payload through
   its own URLconf, OAuth authentication, serializer and request transaction
   (`/api/receiver/`, `form_receiver/views.py::FormReceiver`,
   `processor.py::process_xform`).

What stands in for a person or a machine the lane does not have is written
down where it is done: the opportunity, its worker, a payment unit, the claim
and an assigned task are made through Connect's models with the factories
Connect's own tests use (`proof/connect/driver.py`); a scenario runs in
Connect's process with no HQ beside it, so its download of an app's archive
is answered with HQ's own answer to that same request, kept when HQ's view
answered it, and a request HQ's view was not asked is refused; and a
device's location is the fix its GPS gives the app (`Sensors.java`), which
the form's own sensor poll writes into the form a device's walk saves and
sends HQ (`proof/connect/conftest.py::_devices`).

### The runtime

`proof/connect/runtime.py::ConnectRuntime` fetches Connect at its pin, starts
a Postgres 15 with PostGIS and a Redis from the image as processes of its own
(`proof.processes`), and runs Connect's own `manage.py migrate` once into a
template database. One runtime serves a session
(`proof/observe/services.py::connect`), started the first time a test or a
Connect document's observation asks. It runs Connect two ways, each on
Connect's interpreter and virtualenv with Connect's own test settings, in a
clone of the template over an emptied Redis:

- **a scenario** (`ConnectRuntime.run`): one run of `proof/connect/driver.py`
  over a list of steps (make the opportunity, sync, pay for deliver units,
  claim, set verification flags, assign a task, post a payload), whose
  result holds, after each step, every row the receiver reads or writes, by
  the names the app and HQ gave them, and the tasks Connect queued;
- **a session** (`ConnectRuntime.session`): Connect served for as long as an
  opportunity is observed. Connect's WSGI application answers on a loopback
  address of the worker's own, where HQ's repeater reaches it, and the same
  steps are taken one at a time. A request Connect makes of its HQ server is
  handed back to the harness, which answers it with HQ's own view; one to
  ConnectID is recorded and fails. A session keeps named copies of its
  database and goes back to one, which is how each run meets the
  opportunity as it stood.

Starting the runtime costs about thirteen seconds (the fetch two, the
migrations ten), a scenario under one, and a session about one.

### What the package's tests hold

`proof/connect/test_forwarding.py` holds the chain itself (above, "How the
harness proves itself"). `proof/connect/test_receiver.py` states each of
these as a test, over `targeted-connect-deliver-rename` and
`targeted-connect-learn-rename` (a deliver app and a learn app that each
carry the edit renaming their Connect ids, the deliver app holding its task
in a form of its own), and `connect-deliver-default`. Each shape Nova's
validator refuses is written by hand into a fork of the published app
(`proof/connect/conftest.py`: `REFUSED_NAMES`, `ACCEPTED_NAMES` and
`BOTH_IN_ONE_FORM`), released and built by HQ, and submitted by Core on that
build:

- Connect reads exactly the authored learn module, deliver unit and task from
  HQ's releases.
- A learn submission and a delivery, from HQ's build and from Nova's local
  archive, each received under the app's id, leave Connect the same rows: the
  module completed and the assessment scored; the visit approved and paid.
- A local archive that names no submission URL, as a control retained before
  the archive named its project space holds, has its submission received with
  no app named, forwarded with a null app id, and refused by Connect.
- Finding 34: with GPS verification on, a delivery with no location is
  flagged and left pending, the local archive's always; the distance check
  passes over it on both sides.
- Finding 55: Nova's deliver unit holds the empty `work_area_id` a Vellum
  save writes, and Connect leaves the same rows for it as for the same form
  with the element taken out.
- Defect 15: after a rename, deliveries are refused ("Payment unit is not
  configured for the deliver unit") until a manager pays for the new unit; a
  renamed learn module leaves a later learner at half, never finished; a
  renamed task's form is taken and completes nothing, so the task a worker
  was assigned stays assigned and rejects each of the worker's deliveries.
- Finding 60: a block whose id is one of the names the receiver looks for
  (`task`, `deliver`, `work_area_update`, `module`, `assessment`) fails the
  receiver on every submission of its form. The names Nova offers in their
  place (`q_task` and the others), the same names in another case or in the
  other kind of app, and a hidden value named like a key, which HQ never
  forwards, are received. Its accepted names hold four hyphenated ids, one
  for each kind of block.
- Finding 61: a deliver form that also holds a task loses its own visit while
  the task is assigned. With the task in a form of its own, in either order,
  the task is completed and the next delivery is approved and paid.

Each run leaves, under its block's `connect/`: each document's archive as
HQ's view served it, each
path's submission and HQ's payload for it (`<document>/`), every scenario's
steps with the rows after each (`scenario.<name>.json`) and its timings. A
document's observation in the lane leaves its runtime's logs, with each
session's, under `connect-unit/w<n>/` ("Where a run writes").

## Native proofs

The native proofs read Nova's exports with the systems that consume them: HQ's
own classes regenerate what HQ builds from each export, and CommCare Core's
own parsers, form entry, session engine and case processing run both paths
(Nova's CCZ and HQ's regeneration). They live in `proof/native/` and run in
the proof lane like every other check.

A native proof stays only where it proves something the checks over the corpus
(`proof/checks`) do not. Every admitted document a producer emits is a corpus
document too, but for the two nested-menu shapes Nova's publish refuses,
the `menu-screens` family's three controls, which Nova's gate refuses,
the documents that read a place a worker assigned nowhere lacks
(`menu-screens`' `worker-place-*`, `prompt`'s `prompt-worker-place` and
`worker`'s `worker-place-owner`), whose screens and forms stop for the
worker every reader's walk signs in as, whom HQ assigns no place
(`proof/formplayer/hq.py::create_worker`),
and the `container` family's three query-repeat scenarios, `query-follows`,
`query-nested-gated` and `query-hidden-row`
(`proof/native/producers/emit-container-evidence.ts`),
whose forms are inputs to `ContainerRuntimeTest` alone, the corpus holding
each placement in `targeted-query-repeat-placements`
(`proof/corpus/producers.ts` builds each from the producer's fixture module,
and the expander corpus comes from the same capture of `expander.test.ts`), so
the checks already hold each one to the bar (Nova's publish, HQ's whole
`validate_app()` and `create_all_files()`, and Core's admission of HQ's build
and of the CCZ, which parses the suite, the profile, the strings and every
form), to the structural intent checks, and to proofs 1 to 6 (proof 6 reads
back every Nova-born corpus document, the native families' among them). What stays
native is what those cannot say: values fixed by hand from what a document
authors, read back from Core's runtime with chosen answers and case data (the
checks' sessions answer from a fixed table, and their intent checks read
structure); whole suite elements compared between the two paths (proof 3
compares only what its sessions reach, and no session opens an endpoint); HQ
code no check runs on these inputs (Connect's extractors, the flat location
fixture, the lookup workbook reader, the CSQL compiler on the queries Core
builds from chosen answers, HQ's validators and its language-code rule); and
inputs that are not corpus documents (wire corpora, pre-fix controls, and the
shapes Nova's publish refuses). An HQ step whose family has no HQ check of its
own still runs, because its Core classes read what it regenerates.

```bash
npm run proof -- proof/native                        # every native proof
npm run proof -- proof/native/test_case_emission.py  # one family's HQ checks
npm run proof -- proof/native -k media               # a family across HQ and Core
```

### How a family runs

A family is one corpus, and each runs as one chain:

1. **The producer** (`proof/native/producers/emit-*.ts`) builds its admitted
   Nova documents from the same fixture modules Nova's ordinary tests use, and
   emits them through Nova's real expander (`expandDoc`) and CCZ compiler
   (`compileCcz`) into `native/<family>/` (below). A producer runs as
   `node --conditions=react-server --import tsx` (`families.py::NODE`, as the
   corpus emitter runs): a Nova server module starts with `import
   "server-only"`, which throws at import under Node's default conditions.
   Each HQ step names which of the family's files it imports as apps
   (`hq_support.app_sources`, which never takes a proof's
   `*.evidence.json`), and what else a producer writes takes a name its step
   does not import. The search families' step (`suite_emission.searches`:
   search, prompt, function, csql, quote, static-quote, form-link) imports
   every other `.json`, so their producers write nothing else as `.json`
   (csql's reader vectors are `csql-reader.jsonl`, as `scenarios.jsonl`);
   a step with a prefix imports only its prefix (`endpoint-*.json`,
   `container-*.json`), and menu-screens skips its own `.screens.json` and
   `.offers.json`. Two families come from
   Vitest suites that already build them: `expander`
   (`lib/commcare/__tests__/expanderEvidence.ts`, run by `expander.test.ts`
   with `NOVA_EXPANDER_EVIDENCE_DIR`) and `hq-oracle` (`hqJsonOracle.test.ts`
   with `NOVA_HQ_ORACLE_EVIDENCE_DIR`). `npm run proof` runs each inside the
   image from the checkout, with the Linux `node_modules` it mounts. CI's
   shards mount none: there `proof-corpus` runs every producer once
   (`python3 -m proof.native.produce`, `proof/native/produce.py`) and the
   corpus carries what they wrote as `native/`, which the session copies in
   place of producing (`NativeSession.family`), a producer's failure with its
   output. A test outside `proof/native` reads a family the same way
   (`produce.family_product`), and no test starts Nova's TypeScript or a
   `scripts/` file itself (`proof/native/test_produce.py` holds it): Nova's
   code a test runs on what HQ made is a family that bundles it for the
   image's Node, as `lookup-workbooks`
   (`proof/native/producers/build-lookup-workbook-tools.mjs`) bundles the
   assignment workbook writer, the selected-workbook reader and the Office
   parser that `proof/hq/test_assigned_lookup_runtime.py` runs.
2. **The HQ step** (`proof/native/steps/`) imports each export into HQ
   (`Application.from_source`) and runs the HQ classes the proof names,
   writing each regenerated artifact beside its input: `<scenario>.hq.xml`,
   `<scenario>.hq-suite.xml`, `<scenario>.hq-details.xml`, and the like.
3. **The HQ checks** (`proof/native/test_*.py`), for the families whose HQ
   output carries a claim the corpus checks do not make, assert what HQ
   produced against the export and write the family's evidence record
   (`<family>/<proof>.evidence.json`: the HQ commit, the source and artifact
   digests, and what was compared).
4. **The Core classes** (`proof/native/core/*.java`, JUnit, package
   `nova.compatibility`) run in Core's own Gradle test build at the pin,
   compiled into Core's test source set by `core/native-proof.init.gradle`,
   offline against the image's Gradle home. Gradle runs every class once per
   session, after every family's producer and HQ step, and a zoned class
   once per zone, each zone in a test JVM of its own ("What each run
   leaves"); `test_core_runtime.py` reports one class per test from its
   JUnit XML, and a zoned class once per zone
   (`InstantOrderingRuntimeTest[new-york]`), so a failure names the class,
   its zone, each failing method, and anything that failed before Core for
   that family.
5. **HQ payload checks** read what four Core classes write back
   (`NavigationRuntimeTest`, `CsqlFunctionRuntimeTest`,
   `CsqlQuoteRuntimeTest`, `CsqlCompositionRuntimeTest`): the search queries
   Core's query manager builds, which HQ's case search compiler then
   compiles, and, for `CsqlCompositionRuntimeTest`'s, HQ's case search then
   runs over cases HQ's receiver saved.

`NativeSession` (`proof/native/session.py`) runs each producer, step and
Gradle build once per session, whichever test needs it first, and produces
every family the selected tests name at the start, several at a time. It
empties its `native/` and `native-core/` directories when the session starts,
so no earlier run's artifact stands in for this one's.

HQ runs on the harness's shared boot, state and seams (`proof/hq`), one
project space per check (`proof/native/hq_support.py::native_check`): the
proof's domain, the flags HQ answers on (every other flag is off), the
privileges its plan grants (every other is refused), and HQ's default build at
CommCare 2.53.0, the version these proofs have always built at (2.60.0 for the
HQ-JSON oracle, whose probes carry no build of their own, and 2.57.0, the
version Nova publishes at, for `menu-screens`, whose menus' conditions HQ
declares their instances for on the menu only from 2.54). Proofs that build
remote requests also name Nova's server (`https://www.commcarehq.org`) as the
app's base URL and as HQ's own address. Formplayer's form validation is
Formplayer's own application (the lane server's validation Formplayer, or
the session's own outside the lane). The network is refused except for the
lane's Postgres and the loopback services the harness starts for HQ, and a
step or test that reaches for anything else fails.

### What each run leaves

The native proofs write into `native/` under `PROOF_OUT`, which in the lane is
the directory of the block that runs them (`<output>/blocks/<block>/native/`,
`proof/lane/blocks.py`; a local `npm run proof` runs one block). In it:

- `<family>/`: the producer's corpus, HQ's regenerated artifacts, each proof's
  `*.evidence.json`, and the files Core writes back for HQ.
- `logs/`: each producer's output, and the Connect fetch.
- `timings.json`: what each producer, step, fetch and Core run cost.

Core's logs and reports live beside `native/`, in `native-core/<run>/`
(`suite`, and `media-certificate`): `gradle.log`, unzoned JUnit XML under
`junit/suite/`, and zoned XML under `junit/zones/<label>/`, one directory per
zone `proof/native/families.py::ZONES` names. `test_core_runtime.py` fails on
a zone directory it does not name. Each test task owns a disjoint report
directory outside the native classpath input, so none consumes another
task's output as resources.

Core loads each family's artifacts from its own classpath namespace,
`/<family>/<file>`: the test JVM's classpath holds that `native/` and the
checked-in controls in `proof/native/core/resources`, each with one
subdirectory per family, so two families' scenarios of the same name never
meet. Every class but a zoned one runs in one test JVM, as Core's own tests
do; none reads Core's static state (the global localizer, the reference
manager's roots) as another left it, so the suite passes with its classes in
any of the orders tried and with a JVM per class. A zoned class
(`proof/native/families.py::ZONED_CLASSES`) answers by the JVM's default
time zone, which Core reads where no installed provider reaches
(`DateUtils.fractionalDaysSinceEpoch`, and `EPOCH_DATE`, built at class
load), so it runs once per zone it names, each a Gradle `Test` task with
`user.timezone` set (`GRADLE_OPTS` reaches only Gradle's client), never in
the suite's JVM; its first assertion is its own zone, so a zone that
silently stops applying fails by name before any value is read.

### Adding a family

Add its producer under `proof/native/producers/`, name it in
`proof/native/families.py` (`FAMILIES`, and `CORE_CLASSES` for each Core class
that reads it), add its HQ step to `proof/native/steps/` and `STEPS`, and its
checks to a `test_*.py` whose module names the families it reads in
`FAMILIES`. Its documents join the corpus through `proof/corpus/producers.ts`,
so give the family a native check only for what the corpus checks cannot say
(above). A Core class loads its resources from `/<family>/...`, and writes
anything it hands back to HQ into `NativeProof.familyDirectory(<family>)`.
A Core class whose answer depends on the time zone is listed in
`ZONED_CLASSES` with the zones it runs in (`ZONES`, `DEVICE_ZONES`), and
asserts its own zone first.

### The families

#### Case emission (`case`, `relation-instance`)

The case producer emits strictly admitted documents through the real expander
and CCZ compiler. Six extension scenarios (registration, followup, user
repeat, query repeat, multiple selected parents, and repeats under multiple
selected parents) each create two extension cases with an ordinary child
between them; registration also links to the first new extension, and an
extension carries a captured file, including the combined repeat and selection
scope. The same fixtures drive `extensionCaseEmission.test.ts`. Two documents
write a worker record from a survey and from a followup form
(`usercaseWriteWire.test.ts`); the followup app has a separate browse module.
Five capture documents combine both capture modes on registration, followup,
user repeats, query repeats and multiple selected cases
(`caseCaptureEmission.test.ts`). Twelve operation documents cover submission
order, conditions, retypes, generated and authored repeat ids, scalar bounds,
dynamic links, relation context and nested-menu selection
(`caseOperationEmission.test.ts`), and one more document covers operation
relevance. The `relation-instance` producer emits four admitted forms that
count, condition on, test for and read the absence of related cases.

HQ's basic case builder ignores `OpenSubCaseAction.relationship`
(`xform.py::XForm._create_casexml` calls `add_index_ref` without it, so every
index is `child`), so an extension child case is never a basic subcase: it is
a create operation with an extension link, a Save to Case block whose case id
is `uuid()` (a repeat's per row), or, where an after-submit link carries the
new case, an advanced open action whose index HQ's advanced builder writes
with its relationship (`xform.py::XForm._create_casexml_advanced`), which makes
the registration extension scenario's menu an advanced module. No path writes
an inert subcase beside it. The producer also emits two targeted documents
whole, every form of each (`<name>.m<i>f<j>.xml`), its suite and its HQ import
body: `targeted-advanced-module` and `targeted-root-case-block-names`, with
the cases a run seeds (`<name>.cases.json`, one of each type under its parent
and the worker's own case), as it does for the extension scenarios.

The HQ checks run `Application.from_source`, HQ's whole regeneration of each
form (`add_case_and_meta`, or `add_case_and_meta_advanced` for an advanced
form, then `strip_vellum_ns_attributes`),
`EntriesHelper.get_new_case_id_datums_meta` and HQ's navigation matcher, and
assert both extension indices with their attributes on both paths, no inactive
transaction on either, the create-datum list the local suite works out and the
registration link match; a separate `add_case_preloads` call checks the owner
preload. The worker
scenarios run with HQ's `USERCASE` privilege and add `XForm._add_usercase`,
`EntriesHelper.get_extra_case_id_datums` and `add_usercase_id_assertion`:
every worker-case bind equals the CCZ's, and the datum and assertion join the
suite entry. Capture and operation forms are regenerated whole
(`add_case_and_meta`, `strip_vellum_ns_attributes`) and carry no editor
attributes. The relation-instance forms are regenerated the same way for
`RelationInstanceRuntimeTest` and have no HQ check of their own: the corpus
checks build them (the bar) and hold the operation's write to a case block of
the form HQ built (intent). Expansion allocates fresh HQ ids and form
namespaces, so the recorded digests identify one run's artifacts; they are not
fixed expectations.

In Core, `CaseCaptureRuntimeTest` (twelve methods) runs `FormParseInit`,
`FormDef.initialize`, form-entry traversal, answer propagation, XPath
evaluation and `XFormSerializingVisitor` over both paths' capture forms, with
only the session and existing case data supplied. User repeats are created
through the entry controller; query repeats materialize through entry events.
It checks each capture's distinct link to its file and that neither path writes
a case attachment, hidden questions omitting both case writes, an active blank URL clearing one property,
untouched neighboring rows keeping their URL, capture fields starting empty on
followup, and child indices naming the selected parent; the multiple-parent
document writes shared links to both ids, and all-blank shared answers
omit the whole ordinary update. Two of its methods read the extension
registration form, an advanced form, on both paths, HQ's side regenerated
whole: its two extension children and its ordinary child each name the case
the form registers. `CaseOperationRuntimeTest` (22
methods, each on both paths) seeds native `Case` records in Core's indexed in-memory storage, reads
them through `CaseInstanceTreeElement`, finalizes with `postProcessInstance`
and applies the submission through `XmlFormRecordProcessor` and
`CaseXmlParser`. Its assertions inspect the stored cases: generated and
authored ids, conditional create and retype dependencies, snapshot reads,
final writes and closure, link creation and removal, scalar normalization and
bounds (a padded name stored trimmed through its question's `nova_trimmed_`
node, a hidden name question leaving the case's name as it was, and a
whitespace-only or 256-character name refused at the question), nested-menu
child selection, parent updates through the child's saved
relationship, and repeat-local relation conditions. One block reads another's
id through `current()`, so each repeat row's blocks name that row's create and
the keyed root create's block names the row form entry makes in its one-row
repeat. A failing guard of each kind (a link to a case of another type, a
retype of a case whose id an answer keyed, a whitespace-only name) leaves its
update-only block's `case_id` blank, and Core refuses the whole submission.
Two Save to Case creates in the root operations group, before the Case
Management blocks HQ's build appends, each index a case one of those later
blocks creates, the registration's own case and a basic `subcase_0`, and Core
stores each index (`operation-own-links`, from
`proof/native/producers/caseOrderScenarios.ts`); and a save made only when the
answer changed (`update_mode: edit`, HQ's side built under
`SAVE_ONLY_EDITED_FORM_FIELDS`) leaves the property out of the case block
while the answer equals the case's value and writes it once the worker changes
it (`operation-only-if-changed`). Datetime writes keep the
instant `now()` gives; active blank answers clear a saved value and excluded
answers leave it. The sequence form also captures recorded-time text with
`format-date(now(), '%Y-%m-%d %H:%M:%S %Z')` and formats a typed datetime answer
after `coalesce` unpacks it. Core's supported function-handler seam controls
only `now()`; Nova's emitted types, calculations, defaults and plain/Markdown
prompts run unchanged. Independent `java.time` expectations cover eight
instants across four writer zones and four reader zones, including year and
leap-day rollover, fractional offsets and both sides of daylight-saving
transitions. The text retains the writer's clock and offset when displayed
directly. This does not establish viewer-local conversion of stored datetime
strings or an absolute chronology scalar from them.
A two-row query reuses an authored key and confirms the
accepted same-type merge. Invalid keys, names, owners, external ids and
dynamic link targets raise `InvalidStructureException`, and the accepted
counterparts run in the same harness. `OperationRelevanceRuntimeTest` reads
the local CCZ form only: an operation reads an excluded question as blank,
keeps a hidden calculated value, and creates nothing from an excluded repeat.
`RelationInstanceRuntimeTest` runs the four relation consumers on both paths
with zero and two matching children, plus unrelated and wrong-type rows, and
keeps the pre-fix form from Nova `bffd10f7`
(`core/resources/relation-instance/before-related-count-instance.xml`), which
must fail initialization on its missing `casedb` declaration.

Three of `CaseOperationRuntimeTest`'s methods open a form from its suite entry,
Nova's local suite on one path and HQ's suite on the other
(`SuiteFormRun.java`: each case a datum asks for chosen from its list, each
value it works out computed by Core's session, every question answered as form
entry answers it, two rows in each repeat): an extension link on a create
operation, at a follow-up's root and in each row of a registration's repeat,
is stored by `CaseXmlParser` as an index whose relationship is `extension`,
beside the basic child's `child` index; and, on `targeted-root-case-block-names`
a root question named `subcase_0` or `commcare_usercase`, as
HQ's build names the block it appends for a basic child or the worker's
update, is the one element of its name, holding its answer and no case block,
and the child case and the worker's update, each in its Save to Case block,
still land. `AdvancedFormRuntimeTest` opens each
advanced form of `targeted-advanced-module` the same way on both paths and
holds the stored cases to the form's own advanced actions in the HQ import
body: each load updates the case its datum names and closes it where its close
condition holds (the household), the worker's load updates the worker's own
case, and each open action creates its case where its open condition holds,
named and written from its questions, with each index naming its tag's case
under the relationship it states, once per row in a repeat (two indexed visits
in one repeat, the second linked to the first); a case created as an
extension is owned by the worker. It first holds that
the document holds each of those shapes. `proof/native/test_advanced_emission.py`
holds HQ's side of the same forms: `XForm._create_casexml_advanced` over the
source gives the local form's case blocks element for element, with the binds
and setvalues on them, `EntriesHelper.get_datum_meta_assertions_advanced` and
the new-case datums after it give the local suite entry's datums and
assertions in order, and `validate_app` reports no error.

`proof/hq/test_advanced_rules.py` reads the `advanced-rules` family
(`proof/native/producers/emit-advanced-rule-evidence.ts`): Nova's HQ import
body of each form `proof/hq/fixtures/advanced-rule-shapes.json` holds, the
refused and accepted twins of each eligibility clause of an advanced action
(`lib/commcare/advancedPlacement.ts`), which the producer builds again on
their fixture and refuses unless Nova's commit gate admits them. HQ validates
both twins with no error, the refused twin's change is the Save to Case block
the fixture names and the accepted twin's the action it names; then the shape
Nova avoids is built from the accepted export with HQ's own models and HQ
treats it as the clause's row says (a `validate_app` error, a build that
raises, two blocks at one path, a renamed datum, a slot HQ's model lacks, a
value class the manifest check holds, or a runtime behavior).

None of this sends a submission or applies a server case transaction: Core's
in-memory storage applies records as the parser visits them, so it does not
establish rollback, and neither Android nor HQ's case processor runs.

#### XML text and well-formedness (`xml`)

`proof/native/xml/well-formedness.json` is one syntax corpus shared by Nova's
own gates (`lib/commcare/__tests__/xmlBoundary.test.ts`) and HQ's libxml:
legal Unicode range edges, illegal literal and referenced characters, scoped
namespaces, duplicate expanded attribute names, and comments and CDATA holding
literal reference spellings. libxml, as HQ's lxml runs it, must give each case
its recorded verdict. DTD and XML 1.1 refusals are Nova policy (`policyOnly`),
not malformedness, and are not claimed.

The four `proof/native/xml/before-audit-*.json` files keep source content Nova
emitted before its XML audit; their documents passed Nova's schema and commit
validation, and HQ's import must fail to parse all four. The producer checks
that admission and serialization now refuse those characters. The Unicode
scenario must parse in HQ, and in HQ's parse and the CCZ alike the label reads
its exact decoded text and the default keeps its tab, newline and carriage
return; the profile carries the app's name. `XmlTextRuntimeTest` then
initializes both forms in Core, asserts that default and reads the prompt with
accents, combining marks, non-Latin scripts, emoji and C1 characters.

That admitted document also contains adjacent reference outputs separated by
paragraph breaks, spaces, tabs and carriage returns, plus boundary whitespace,
Unicode spacing, embedded NBSP and escaped literal markup. The same fixture
feeds ordinary exported-structure tests and the proof corpus. HQ source, local
CCZ and HQ-regenerated XML retain ASCII separators as literal outputs; Unicode
whitespace and embedded NBSP use ASCII JSON outputs so HQ indentation and
Vellum's NBSP replacement preserve their values. Literal markup stays text.
The ordinary proof consumes full HQ builds and both Vellum saves. Core reads
exact plain and Markdown labels, help and options, and exact plain hints and
validation messages, which carry no markdown form (a hint has none, and a
validation message asked for its Markdown form reads its plain text), with one
and three meals in English and Spanish. Validation messages use
protected raw constraint expressions, read through `jr:constraintMsg` without
body alerts.
These are native text-value checks, not browser or Android typography checks.

#### Case tiles (`tile`)

Eight admitted native documents cover row and tile layouts, visible borders and
shading, hidden placement and sort, explicit one- and two-row groups, search,
persistent tiles and a formless browser. HQ's `DetailContributor` regenerates
every detail from the HQ JSON, and the check compares decoded grid and style,
values, sort rules, group settings and action counts with the CCZ's details.
Absent and false border flags mean the same to the consumer. Child order is
not compared: HQ can append search after the group, and Core accepts both.
This is detail regeneration, not a full HQ build.

`TileSuiteRuntimeTest` (sixteen cases) parses the whole local suite or HQ's
regenerated details through Core's `SuiteParser` with resource installation
off, and inspects `Detail` and `DetailField` values, maximum grid dimensions,
hidden sorting, each cell's explicit style, and group header depth; local
suites also resolve the form and browse entries and the entity and computed
datums of persistent details and group companion data.
`TileGroupingRuntimeTest` completes case selection in three grouped variants
and checks the computed parent ids; it also reads
`targeted-tile-session-reads`'s selected case and computed group-parent
companion through authored expressions on both archive paths. The retained pre-fix suite
(`core/resources/tile/before-grouped-tile-instances.suite.xml`) must throw for
its missing session instance. Neither is a renderer test.

#### Navigation forms and search payloads (`navigation`)

HQ regenerates the eleven forms of eight admitted documents and allocates the
registration datum (`case_id_new_patient_0`, `uuid()`) Nova's suite names.
`NavigationRuntimeTest` (six methods) covers saved-value and default
precedence (including a stored blank) and normalized registration external ids
on both paths, suite instances for module and case conditions, case nodes for
empty and whitespace owner exclusions, link and fallback frame selection, and
`RemoteQueryDatum` payloads for supplied, absent and blank prompts. It writes
the thirteen search queries Core builds (`navigation/nova-search-payloads.tsv`),
and `test_search_payload.py` compiles them in HQ's CSQL compiler to complete
filters: leap-day arithmetic, UTC half-open date and datetime ranges on the
right property, and a day range answered blank to `match-none()`. A property
wrapped in a value function must raise `CaseFilterError`. No Elasticsearch
request or search screen is claimed.

#### Search, prompts, CSQL functions, quotes and links

Seven corpora go through the same HQ suite contributors (advanced search on),
and every `<entry>` and `<remote-request>` is compared whole: attributes,
decoded text and child order.

- `search`: twelve admitted apps cover inline, browse and remote search;
  single, multiple and parent selection; automatic, hidden, advanced and
  defaulted prompts; and automatic and explicit registration links. Nothing is set aside: Nova declares an instance only where something reads it. A search
  with no input and no filter sends the same `match-all()` `_xpath_query` on
  both paths (finding 53), so it is compared whole, and each session sends
  it. `SearchRuntimeTest` parses
  both paths: entity nodesets exclude related rows and wrong case types, the
  inline open-case filter and parent selection hold, and remote search keeps
  its different status behavior. A fallback can leave a Results predicate
  unread. A conversion or count consumes that path immediately. A leading
  attribute comparison on the whole response can read its right operand
  from the displayed case. Detail templates read a typed supporting
  parent and refuse the same id under another case type. `PostRequest`
  evaluates claim parameters and relevance for single, parent and multiple
  selections. `CommCareSession` selects the query and
  `RemoteQuerySessionManager` owns default answers and input instances. Both
  form-link frames hydrate the newly created case; the retained pre-fix suites
  (`core/resources/search/before-manual-search-link.*`) must be refused,
  because the later manual datum cannot supply an earlier step. Over
  `targeted-inline-search-reads`'s archive and HQ's regeneration of its "Check
  in" form and suite, the form counts what its inline search found behind the
  related-case exclusion, reads the chosen patient's district from its own
  result and starts a hidden value from what the worker searched for
  (`search-input:results:inline`), and its after-submit link fires only when the
  search found more than one.
  `test_search_validation.py` runs HQ's own validator methods over three of
  these apps and their paired counterexamples (see `formsReadSearch.ts` and
  `caseListRegistration.ts`).
- `prompt`: four admitted documents (widget metadata and lookup choices,
  numeric and quote guards, dependent computed values with location guards,
  and `prompt-worker-place`, below) match without exception.
  `SearchPromptRuntimeTest` (six methods) runs both
  suites through the query manager with the emitted lookup rows and
  source-language strings: required conditions, combined author and CSQL
  rules, visible and hidden defaults, labels and parameters, removal of
  unavailable selections, numeric and location guards, and quote obligations
  shared by two composed answers; the lookup value is checked in the CSQL
  payload. A lookup prompt's choices come in the order of their labels on
  both paths, from the `<sort>` each itemset holds: over the emitted rows,
  and over a table the prompt producer writes beside them
  (`regions-order.fixture.xml`) whose labels order differently by UTF-16
  code unit and by any locale, with a three-way tie kept in row order
  (commcare-core `ItemsetBinding.sortChoices`). Over `prompt-worker-place`
  (`searchPromptFixture.ts::searchPromptWorkerPlaceFixture`: nine menus,
  each searching with the worker's primary place read in one slot, a
  starting value, a hidden value, a required condition, a check a starting
  value answers, a check nothing answers, a choice list's filter, a check on
  a choice field whose starting choice the list does not offer beside a
  second field, or none, and one more whose one field starts on a choice the
  list does not offer),
  the query manager is built for each menu's search, on both paths and with
  Formplayer's and Android's supported prompt types, for a worker assigned
  nowhere and one placed: it is refused, naming the place, exactly where
  Preview stops the Search screen as it opens
  (`prompt-worker-place.openings.jsonl`, from
  `searchRunState.ts::openSearchRunState` and
  `searchExpressionEvaluation.ts::resolveSearchInputChoices`), which is
  every menu but the unanswered check's, the let-go choice's and the one
  that reads nothing, for the worker assigned nowhere alone
  (`RemoteQuerySessionManager`'s constructor reads each of those); and the
  one-field menu fails for both workers on every reading with Core's own
  "Invalid itemset state", since `refreshItemSetChoices` gives its choice
  pass one round per prompt and the round that lets the choice go is dirty,
  exactly where Preview refuses it for that reason
  (`searchRunState.ts::refreshSearchChoices`, the openings' `refusal`). The evidence is the prompt family's `search-emission.evidence.json`
  and Core's JUnit report for the class.
- `function`: two admitted apps. `CsqlFunctionRuntimeTest` feeds emitted
  lookup rows to date, datetime, numeric and date-arithmetic arguments, and
  changing session data changes a conditional nested argument. It writes
  twenty query payloads and twelve relation and matcher arguments
  (`function/nova-function-*.tsv`); HQ compiles the queries to independently
  specified complete filters and parses the arguments into their relation and
  case-type trees, without running a relation query. The pre-grouping quantity
  must be refused.
- `quote`: the `runtime-quotes` app. `CsqlQuoteRuntimeTest` drives twelve
  answer states on each path through the query manager, including clearing and
  an explicitly present empty answer, and checks prompt errors and refusal
  values even when prompt validation is bypassed. It writes the 144 queries
  (`quote/nova-quote-payloads.jsonl`); HQ compiles 130 to complete filters and
  the 14 that mix both quote marks, which Core builds as `match-none()`, to the
  filter that matches no case. Query-like text stays one literal,
  and absent inputs differ from explicitly empty ones.
- `static-quote`: one admitted app. `StaticQuoteRuntimeTest` compares four
  retained pre-fix refused queries
  (`core/resources/static-quote/before-static-quote-branches.suite.xml`,
  exported before the admission fix at Nova `06f097e1`; never regenerate it
  past current validation) with four safe queries on each current path.
- `form-link`: ten admitted native apps, one per scenario of
  `lib/commcare/__tests__/formLinkWireFixture.ts::formLinkWireScenarios`, each
  read from the local suite and from HQ's build. `FormLinkRuntimeTest` checks
  ordered stack frames, conditions and selection values:
  `completionRunsEveryDestinationThatHoldsInTheAuthorsOrder` pushes every
  destination that holds and runs them in the author's order, the otherwise
  where none that may not run holds; `aSelfLinkStartsTheFormAgain` opens the
  source form's own entry with a new registration of its own;
  `aCarriedCaseNotOnTheDevicePushesNoFrame` holds the held-case guard, a
  destination carrying a case the device does not hold pushing no frame and
  the otherwise running in its place; and a missing source raises, and an
  empty source never prompts for the target case. The separate
  `targeted-form-link-session-reads` form binds
  the created case, child and worker identities to the actual submitted case
  blocks on both paths.
- `csql`: one admitted document per typed CSQL construct
  (`lib/commcare/__tests__/csqlCompositionFixture.ts`), each with its search
  answers, session values, datums and cases. `CsqlCompositionRuntimeTest`,
  zoned in `utc`, `kiritimati` and `new-york`, builds each scenario's query
  from both suites in its session (the worker enters the module's form,
  chooses the case of each menu its entry passes through, opens the search
  from the module's case list and answers its prompts, over a casedb holding
  the scenario's cases), so the worker's `today()` and a clause chosen at run
  time are read in a zone whose day differs from UTC's and in one with
  daylight saving (`csql/nova-csql-payloads.<zone>.jsonl`, each sending's
  queries with the case types its `case_type` data asks for, the module's own).
  `test_csql_payload.py` compiles each in HQ's case search compiler, with and
  without `CASE_SEARCH_RELATED_LOOKUPS` and with the domain's
  `default_timezone` set, and runs HQ's case search over the fixture's cases,
  saved through HQ's receiver into the unit's Elasticsearch, so every stored
  date and time is in HQ's own spelling, searching the case types the sending
  asks for as Formplayer's request does. A scenario whose searches measure
  distance runs in a project space configured as Nova's publish steps ask:
  with the `DATA_DICTIONARY` and `DATA_DICT_TYPES` privileges, each property
  `lib/commcare/distanceSearches.ts::distanceSearchProperties` names is typed
  GPS through the data dictionary editor's own save view
  (`data_dictionary/views.py::update_case_property`) before its cases are
  saved, since HQ's search measures distance only on such a property or the
  project's case location property (`pillows/case_search.py::_add_smart_types`).
  Each search returns the fixture's
  expected ids (a search the fixture marks as reading related cases is
  refused without the flag), and `csqlComposition.postgres.test.ts` holds
  Preview's Postgres to the same ids. Its `datetime-equality` scenario holds
  finding 75's HQ half, and also sends the closed instant ranges the
  emitter's range was cleared by, written by hand in every spelling a bound may carry.
  Every answer is in `csql/csql-payload.evidence.json` and printed as a
  table. The family's producer also writes `csql/csql-reader.jsonl`, the
  reading the reader of CommCare HQ's apps gives each CSQL text of its
  vectors (`lib/commcare/reader/expressions/__tests__/csqlVectors.ts`), and
  `test_csql_reader_parity.py` has HQ's own `eulxml` parser and
  `case_search/filter_dsl.py::build_filter_from_xpath` build each text: a
  text HQ builds is one the reader holds or claims under a manifest entry,
  never one it leaves unrecognized, and a text HQ refuses is one the reader
  refuses under a REFUSED entry (`csql/csql-reader-parity.evidence.json`).

None of these sends a claim or an HTTP request; `csql` alone runs a search,
HQ's case search inside the unit.

#### Location owners (`location`)

HQ's flat location fixture is built from real places: the check's project
space holds the location types region, district and clinic, the location data
fields `ward` and `unset`, and each scenario's places, saved through HQ's own
models, and `FlatLocationSerializer.get_xml_nodes` serializes them with its
index schema and lineage attributes. Four scenarios cover two complete
branches, an empty footprint, a missing destination and a skipped intermediate
place; HQ also regenerates the three owner forms. The step also loads
`targeted-instance-reads`, whose link condition reads a place's name, and holds
the source HQ's suite declares `locations` from on the form's entry
(`location_fixture_instances`) and in the regenerated form to the flat
`jr://fixture/locations`, never the hierarchical `commtrack:locations` a Nova
app's restore does not hold. `LocationOwnerRuntimeTest`
(six tests) parses these exact restores into Core's fixture storage and runs
both paths' forms through initialization, entry, serialization and case
processing: both branches reach their exact destination, a skipped non-owning
place stays valid, ordinary worker ownership needs no location data, and an
empty fixture or a missing destination is refused. Over the skipped restore,
`targeted-instance-reads`'s form reads its clinic's name and ward on both
paths, and its first link fires on that name in the form's entry. HQ's footprint query and a
remote restore are not claimed.

On Android, a form's case processing runs in one user-database transaction
marked successful only after `FormRecordProcessor.process` returns
(`FormRecord.updateAndProcessRecord`,
`FormSubmissionHelper.checkFormRecordStatus`, at the Android pin), so the
invalid-case guard keeps a refused form from committing. Every served
state's device runs it: wherever a device does not save a form, it records
whether the device still holds the cases it held as the form opened, and
reports a refused form that changed one
(`/walks/*/steps/*/form/saved/applied-though-refused`, "Android in the
unit").

#### Media (`media`)

The media chain interleaves HQ and Core. HQ's first pass writes each form
source with `XForm.strip_vellum_ns_attributes` (`<scenario>.validation.xml`),
the bytes HQ sends Formplayer; Core parses exactly those
(`MediaRuntimeTest.sourceFormsParseWithRealCoreBeforeHqMatching`, run alone
before HQ's main pass) and writes their digests to
`media/core-validated-sources.properties`. HQ's main pass then regenerates
each scenario's form, suite, strings, profile and media suite, and the media
suite's local resources must equal the CCZ's. With media, HQ's whole bulk
upload task runs over Nova's upload zip on the harness's Couch and blob store:
it completes with no error, unmatched or skipped file, classifies four
images, five audio files and two videos (one file of each format defect 11's
first half accepts among them: a BMP, an M4A, a FLAC, an Ogg Vorbis, an Ogg
Opus and a WebM, each in a slot of its kind), maps each zip entry to the form
path HQ derives, stores exactly the uploaded bytes and records the project
space as each file's owner. Every form HQ sends to Formplayer on the way must
be one Core certified, and Formplayer's own controller validates it.

Three more scenarios run the same bulk upload over what Nova accepts by
platform (step 4). `media-web-apps-on`, an app that declares Web Apps only,
adds an ICO and an AVIF (seven files: five images, an audio file, a video),
and executes HQ storing each through Pillow in the proof image;
`media-android-on`, an app that declares Android only, adds raw AAC, AMR,
MIDI, an HEVC MP4, an MPEG-4 Part 2 MP4 and a VP8 MKV (eleven files: three
images, four audio files, four videos). Each completes with no error,
unmatched or skipped file, each file classed as the kind Nova gives it and
stored byte for byte, and its media suite matches the CCZ's.
`media-svg-refused` is the one emission Nova would refuse, built on its own
path without the validator (`emit-media-evidence.ts::svgRefusedScenario`) so
that HQ's refusal is executed: one SVG among the base files stops the whole
upload ("Error while processing zip"), and no file of the zip is in the app's
multimedia map afterwards. Core certifies all seven scenarios' sources. A
variant HQ types as another kind or cannot store fails the family by name,
and the variant then leaves what Nova accepts.
`MediaRuntimeTest` then resolves prompts and image maps over both paths of the
first four scenarios, and
installs their media resources two ways: from files on disk, Android's shape,
where a missing file is refused; and from Nova's local archive registered
with Core's `ArchiveFileRoot`, Core's and Formplayer's shape, where a
reference to a file the archive does not hold installs too
(`ArchiveFileReference.doesBinaryExist` answers true), so that test holds the
archive itself to an entry at each location's path whose SHA-256 is the hash
the path names. No remote download or rendering is claimed: media playback is
`e2e/tests/browser/media-play.spec.ts` and `proof/android/decode/`.

#### Connect (`connect`)

Connect's metadata extractors (`commcare_connect/opportunity/app_xml.py`) run
at the pin `proof/pins.json` names. Connect's source is never in the harness
image, so the session fetches exactly that commit, shallowly, with
`proof/image/fetch-commit.sh` run as a child process (the lane's one network
reach, which the Connect proof makes too; HQ's network guard refuses only the
harness's own Python sockets), and removes it when the session ends.
Connect's receiver over these apps' submissions is the Connect proof's ("The
Connect proof", above). The module's unused database model, HQ API
exception and HTTP client imports are stood in for, and the extractors read
the same learn and deliver metadata from HQ's source, the CCZ form and HQ's
regenerated form. `ConnectRuntimeTest` computes the metadata in Core on both
paths and checks the Connect namespace in the submission.

#### The rest

The search, no-matches, endpoint, nested-menu, tile and worker comparisons
parse their known XPath carriers with HQ's pinned js-xpath model. Canonical
spacing and redundant parentheses may differ; operators, operands, paths,
predicates and literal values must match. Every other attribute, meaningful
text node, child order and instance declaration remains exact. The nested-menu
check keeps its separately scoped unread-declaration exception.

| Family | HQ | Core |
| --- | --- | --- |
| `case-list` | Suite contributors and authored app strings regenerate the eight case list scenarios for the Core class; no HQ check (the bar builds them, and no structural equivalence is claimed). | `CaseListRuntimeTest`: typed sort and ties, formatted templates, long-detail order and nodesets on both paths. `CaseListOrderRuntimeTest` reads no product of the family: Core's order of a checked-in control's rows (`core/resources/case-list-order/orders.json`) under each comparator, direction and blanks placement, which Preview's case store is held to as well. |
| `container` | Each group and repeat scenario's form regenerated for the Core class; no HQ check (the bar builds them). | `ContainerRuntimeTest`: group relevance, repeat entry, live counts, per-row values, case effects, a default read from each of four placements and a registration form's default and calculation that read its own new case id on both paths; initialization snapshots, row insertion and field-list timing on the local forms; private wire counterexamples for count types. Its count-placement scenarios: model iteration in the form builder's spelling initializes its rows at load; a count-placement query that reads an answer makes its rows as the form is filled in, each row's id read at its place on its first evaluation, a shrink of the results leaves the rows past its end, their answers and their case blocks out of the submission without removing them, growth back restores them with their answers, and a reorder moves the ids by position while each answer keeps its place (`repeat-rows-follow-query`); a nested count placement under a group that turns relevant during entry gives each outer row its own query's ids; a nested count placement shrinks and grows within its own outer row; and a Hidden Value named directly by `jr:count` is read as its own data, an integral result counting and a fraction refused. |
| `endpoint` | `<endpoint>` and reached `<remote-request>` elements equal Nova's, with `SESSION_ENDPOINTS` on. | `EndpointRuntimeTest`: argument binding, refusing missing and unexpected keys. |
| `expander` | HQ regenerates the suites and app strings the Core class reads; no HQ check (the bar publishes and builds every admitted expander document, and Core admits each build and CCZ). | `ExpanderRuntimeTest`: a case list column over eleven options shows `Tag 10` for `tag_10` on both paths, so HQ's enum key replacement keeps double-digit option keys apart. |
| `expression` | HQ's `interpolate_xpath` (with a case, without one, and with `interpolate_dots=False`) and `get_instance_names` over the `hq-json` prints of literals HQ could misread, including interpolation tokens, instance-looking text, HTML references and trailing backslashes. Image mapping conditions also exercise `dot_interpolate` and `MappingItem.key_as_condition`; XForm instance discovery reads serialized XML, while decoded attributes are evaluated for their exact literal value (`test_hq_interpolation.py`). Two cases hold the reader of CommCare HQ's apps to the same helpers: HQ's `interpolate_xpath` and `dot_interpolate` answer every vector of the reader's port (`lib/commcare/reader/__tests__/interpolationVectors.ts`, written as `reader-interpolation.json`) as the port answers it, refusals included; and for each slot HQ interpolates (`case`, `no-case`, `no-dots`), HQ's helper turns Nova's `hq-json` print of an expression that reads what the slot may read (a case's property and its parent's in the case list filter, the chosen case's own property in a form's display condition, where Nova refuses a related case, the worker's session in a form's display condition with no case and a menu's display condition, and the search's answers in a search field's tests), with the case path the reader gives the slot, into the tree of Nova's `suite` print of the same expression, as eulxml's parser reads both. | `InstantOrderingRuntimeTest`, zoned: in four device zones (`utc`, `new-york`, `kolkata`, `kiritimati`) and three Formplayer setups (a UTC JVM with a browser zone of New York or Kolkata, or New York's offset alone), each a test JVM of its own, Core's bare comparison of every pair of the instant table (`lib/commcare/__tests__/instantOrderingTable.ts`): a date and time held as text orders false both ways, two typed ones order by calendar day in the reader's zone, and `=` between two spellings of one instant is false. The same pairs lowered by Nova's emitter (`serializeWire(toWire(…))`, `lib/commcare/xpath/wire/instant.ts`), written once per pair of operand classes and operator, order and compare by instant in every setup, for `<`, `<=`, `>`, `>=`, `=` and `!=`, and no malformed text throws; the eight malformed texts the parse reads as a number are held to named decodes, and the bare comparisons stay as the family's control. `CoreDateParityRuntimeTest`, zoned in the four device zones only: Core's date functions and coercions over the table Preview's evaluator is held to in Vitest (`lib/preview/xpath/__tests__/fixtures/coreDateParity.ts`, written as `core-date-parity.json`), each row's result against that zone's column: Core's day number and `date(n)` (a day less than the calendar in Kiritimati, round-tripping), a node holding a Date rounded by `date()` and `format-date()` while a direct one keeps its clock, `double()` of a direct Date following the wall clock, widget answers in New York's repeated hour, setvalue text cast as `DateTimeData.cast` holds it (a repeated hour at its later occurrence, a skipped one forward by the gap, a `Z` time a day late, the text Core's own uncast writes for `now()`), a blank node formatting as empty text, a day before AD 1 folding to AD wherever `roundDate` runs, instants either side of 1900-01-01T00:00Z, where the JDK's zone history begins (each zone's standard offset before it, the tzdb's from it, and the offset `DateTimeData.uncast` stamps on a day whose wall clocks repeat there), a Julian February 29 that `roundDate` refuses (a refused row names the exception Core throws, and Core must throw it), a time answer read as its wall clock with no zone, and the date-and-time split's join of a date and a time read back with each zone's offset. `DatetimeSplitRuntimeTest`, zoned in the four device zones: the date-and-time split's forms (the shared original `lib/doc/__tests__/datetimeSplitFixture.ts` after Nova's planner's splits, compiled into a local archive and written as `datetime-split/`, with its rows in `datetime-split.json`), each joined value holding, for a wall clock entered, the `DateTimeData` that `DateTimeData.cast` of that wall clock holds (what the date-and-time question held) and the writer's `nova_datetime_` text being the text CommCare HQ stores for that instant (UTC, six fraction digits and `Z`), which, opened as the case's value, rejoins to the same instant and is saved back unchanged; in New York's spring-forward gap and fall-back repeated hour it lands where the question did, and the report records each zone's instant; a case value fills both questions with the device's own date and clock of its moment, in Kiritimati the day after the UTC one (`instant.ts::deviceInstantText`, since Core's cast keeps the written day), rejoins to that moment and is saved back as it was read; a blank date or time leaves the join blank, and the time question's validation passes while the date is blank. `SessionContextRuntimeTest`: the window width gate, a form whose calculates read `session/context/window_width` bare and under the count guard (`session-context/window-width.xml`, written by hand, since Nova never emits the bare read in a form), opened with a width and then again with none, on the same `FormDef` (Formplayer's cached form, `FormDefinitionService.getFormDefWithCache`) and on a freshly parsed one (the form Formplayer deserializes after a cache miss), where the fresh form's bare read throws and the guarded one reads blank, which is why Nova refuses the window width in every slot a form evaluates; and Nova's guarded prints over Core's own `SessionInstanceBuilder.getSessionInstance` with each node present and absent: the app language and the window width read blank without their node, the drift is Core's 0, and the case list's search text reads blank with no frame step carrying a last query and the text with one or two, where a bare read of two nodes throws. `RowPredicateCurrentRuntimeTest`: a repeat whose entries count rows matching their own answer through a casedb predicate Core answers through its index, one it evaluates row by row and an attribute predicate over an in-memory fixture (`row-predicates/`, from `lib/commcare/__tests__/rowPredicateFixture.ts`); Nova's `current()/../kind` print gives each entry its own count under all three, and the bare `/data/visits/kind` print, the retained control made from the same bytes, answers per entry through the index and refuses two answers row by row. Two controls hold how a starting value's read is spelled (`row-predicates/starts.xml`, `row-defaults.json`): a starting value's direct read of another question answers the same spelled absolute and through `current()`, when the form opens and when an entry is made, over one, two and three entries, since Core runs a setvalue with its target as the context; and a starting value made with an entry that counts the places named by another question of its entry answers per entry through `current()`, while the absolute spelling is refused or reads one entry's answer for every entry. `ReaderSpellingRuntimeTest`: each vector of the reader's equivalence table (`lib/commcare/reader/expressions/__tests__/spellingVectors.ts`, written as `reader-spelling.json`), both spellings parsed by Core's `XPathParseTool` and evaluated over one instance, answers alike, and each negative control answers apart as its vector says (Core's casedb answers a `name` step with a blank node). `RepeatCountRuntimeTest`: on the local form the producer writes (`repeat-counts/counts.xml`), a Hidden Value calculating an integer and an integer single select, each named by `jr:count` directly, and `int(#form/weight div 2)` through its `nova_count_<repeat>` node all count the rows the retained control counts, the same node calculating the unwrapped fraction, which Core truncates under its `xsd:int` (`Recalculate.wrapData`; `int` truncates alike, `FunctionUtils.toInt`); each direct count holds the integer text `Integer.parseInt` reads, and a direct Hidden Value count follows the answer it calculates from as a carrier did, making rows as it rises and removing none as it falls. `ProseValueRuntimeTest`, zoned in the four device zones: the calculated values a label holds, over the vector form `lib/preview/engine/__tests__/proseValue.vectors.ts` builds (compiled into a local archive and written as `prose-values/`, with its rows in `prose-values.json`), each label read through `FormEntryPrompt.getQuestionText` as the text Preview prints for it (a text, a whole number, a decimal, a date, a date and time read through `coalesce`, a yes or no, a blank and a formatted date), and two refused answers whose validation messages compose a value, alone and beside a reference, each read through `getConstraintText` as its composed text rather than its expression's. The first two build no app. `ListFilterMatchRuntimeTest` builds none either: Core's own `StringUtils.normalize` and `fuzzyMatch`, which every case list filter runs through `EntitySortUtil.sortEntities`, over the vectors Preview's port is held to in Vitest (`lib/preview/__tests__/fixtures/listFilterMatch.ts`, written as `list-filter-match.json`): each text folds to the text Preview gives (accents of U+0300 to U+036F removed, then lower case), and each pair gets Preview's verdict and distance, a source of three code units or fewer never matching and a longer target cut to the source's length plus two. `NumericCoercionRuntimeTest` builds none and reads no product of the family: Core's `=` and `!=` over a checked-in control (`core/resources/numeric-coercion/comparisons.json`), a node of text against a number (read through `FunctionUtils.toNumeric`: trimmed, digits with a minus and a point, else a `year-month-day` date's day number, else no number) and a whole number's text against that text, which Nova's case store is held to as well (`lib/case-store/sql/__tests__/recordCoercions.postgres.test.ts`). `BranchEvaluationRuntimeTest` builds none either and reads only its checked-in controls (`core/resources/branch-evaluation/`): over `rows.json`, which Preview's two evaluators are held to as well (`lib/preview/xpath/__tests__/branchEvaluation.test.ts`), Core never evaluates an arm `if()` or `cond()` leaves unselected or an `and`/`or` operand its left side decides, so `date('nope')` there refuses nothing and `random()` there draws nothing, while `coalesce()`, `checklist()`, `depend()` and every other function evaluate every argument (`coalesce()` its selected arm twice); and over `cascade.xml`, an answer reaches a calculation once, after the calculation it reads although the form declares it first, and the form's next load (Formplayer's on each request) runs it once more. |
| `hq-oracle` | `Application.wrap` fails exactly where Nova's HQ-JSON oracle reports a fatal code; `RemoteApp` dispatch. | None. |
| `localization`, `worker` | Every localization code passes HQ's `validate_lang`, which no build runs; forms, suites and each language's authored strings regenerated for the Core classes, with no stock translation catalog. | `LocalizationRuntimeTest`, `WorkerIdentityRuntimeTest`: language switching and prompts; the archive made for a project space whose stored keys and texts would set another string than their key names (`kept-text.*`, `lib/commcare/__tests__/localeSmugglingFixture.ts`), each directory's `app_strings.txt` read by Core's own `LocalizationUtils.parseLocaleInput` as exactly the compiler's table, every string the document writes at its own text; worker data through form and suite expressions, and the built-in worker identity on the local form; and, over `worker-place-owner` (a follow-up whose case change gives the patient to the worker's case-sharing group, read from the session), on both paths, form entry refuses the form as it opens for a worker assigned nowhere, naming the field, and for a placed worker fills it in and gives the patient to the worker's group, exactly where Preview's form engine refuses it at open (`worker-place-owner.refusals.jsonl`, `dataRefusal.ts::caseBlocksReadAbsentWorkerKey`). |
| `lookup` | HQ's workbook reader reads Nova's tables, a 50-column table, and strips exactly the padding Nova predicts; the lookup forms regenerated, and `targeted-instance-reads`'s form and suite. | `LookupRuntimeTest`: fixture install and replacement, dynamic choices, labels, answers and case processing; a missing fixture cannot pass as an empty list. `targeted-instance-reads`'s form reads the table by its tag (a row by its code, the row count) on both paths, and in its entry the table link fires where the place link, over a worker whose one place is a region, does not. |
| `nested-menu` | Entries and menus equal Nova's for eight native shapes; the two shapes Nova's HQ export refuses reproduce their losses. Which instances an element reads comes from HQ's own XPath parser (js-xpath, which HQ's build runs on every filter), never from pattern matching. | `NestedMenuRuntimeTest`: all ten native shapes on both paths, reproducing HQ's two losses; the separate `targeted-nested-menu-session-reads` archive binds the form's identities to its actual submitted case blocks. |
| `menu-screens` | Menus, entry stacks and endpoints equal Nova's over the four documents of menus that show their forms in the menu above and the two of registration from the case list, each of the two also written again with every list's other `afterSubmit` wherever Nova's gate admits it (`<document>-other-returns`), the three whose display conditions read a worker's place (`worker-place-read`, `worker-place-forms` and `worker-place-menus`), and `menu-landings`, built in the producer and admitted by Nova's gate: a case-first menu with a submenu, a case list menu with a submenu, a case-first menu of one form, three menus emitted advanced whose entries ask for the datum each load's tag names: a case list entry beside forms loaded under another tag, two forms a publish keeps under two tags, and two forms kept under the case list entry's own tag, and a menu emitted advanced whose two basic submenus' entries (a case list entry shown in its screen, and a form beside a case list entry on a screen of its own) align with its form, and `pinned-tile`, built in the producer and admitted by Nova's gate: two lists that keep their tile on screen as a parent-select chain's parent and child, a chain whose parent's list does not keep it, a same-type submenu under each kind of list, and a list that keeps it and offers a Search action its forms do not read (`test_menu_above_emission.py`), and each case list's Register action and its return frames equal Nova's, the health shape's media locales among them (`test_register_from_list_emission.py`). Its three controls are built past Nova's gate: `two-registrations-control`, a registration form that also creates a child of its own type at its root, offered from a list, which HQ's own `ModuleValidator.validate_case_list_form` refuses as `case list form not registration` (Nova's reason `several-registrations`); `step-back-control`, which the Core class runs; and `undeclared-worker-field-control`, a menu whose condition reads a worker field the app never declares, which Nova's gate refuses (`undeclared-worker-field`) and the Core class reads. | `MenuScreensRuntimeTest`: on both paths, along each walk of `menu-screens/pinned-tile.tiles.json` (a command chosen, a list's Search action run and answered with the walk's results, or a case chosen where Core asks for one, a search action's result then claimed as posted and its request finished, which rewinds the case into the list's datum, each step reaching the screen Preview reads it on), the tile Core frames (the earliest held datum whose definition names a persistent detail, the walk `MenuSessionRunnerService.getStepToFrame` and `BreadcrumbBarHelper.loadTile` make over `CommCareSession.findDatumDefinition`) is the case and detail Preview pins there (`lib/preview/pinnedCaseTile.ts::previewPinnedCaseTile` over the held cases `CaseListScreen`, `ModuleScreen` and `FormScreen` hand it), and on the details of a list's own case or of a search action's result Android's tile (the frame's, or the case on show with the persistent detail of the datum being chosen, `EntityDetailActivity.requestEntityContext`, which the remote request's `search_case_id` does not name) is what Preview draws there; and, Core's `MenuLoader` lists each screen as Preview shows it (`menu-screens/<document>.screens.json`, from `lib/domain/menuScreens.ts::menuScreenEntries` and `lib/preview/menuProjection.ts::previewScreenEntryVisibility` and `previewCaseListMenuEntry`), in order, as a device reaches the screen: with no case chosen, or, on a screen that chooses a case first, once Core has asked for it and been given each case of its type the device holds (the file's `deviceCases`, whose values meet and miss every form condition that reads the chosen case); for a worker whose role is blank and each role a display condition compares, so every condition is read holding and not (the documents declare `role` as a worker property, so the setup list a publish shows names the field, and in a project space that defines it HQ's restore gives a worker with no value `''`, `user_data.py::UserData.to_dict`); and each row of a submenu shown above that its parent's condition alone hides (`parentHides`) is left off; choosing each menu asks for a case first exactly where Nova says the screen chooses one first and exactly where Preview opens a case list for it (`lib/domain/navigation.ts::moduleLanding`, submenus or not); once a screen's case is chosen Core lists the screen, however many forms it shows; a worker who chooses each case-loading form as its screen offers it (after the case on a screen that chooses its case first, before any case elsewhere), steps back once (`CommCareSession.stepBack`) lands where Preview lands, the menu with the case still held where the form's command sits above the case and the case list where it sits beneath it (`stepBacks`' `oneStepBack`, `menu` exactly where `lib/domain/menuScreens.ts::screenChoosesCaseFirst` has the form chosen after its case, so this holds Core's step back to Nova's screen model; that Preview's screens hold the menu with the case, `CaseListScreen`'s `holdFormMenu` and `ModuleScreen`'s selection, is held by the browser journeys `e2e/tests/app/preview-form-refused.spec.ts` and `preview-menu-held-case.spec.ts`), and stepping on back to its case list and choosing a case again is given the form again exactly where Preview gives it (`afterStepBack`, from `previewCaseListReturn`, `previewCaseListFormRequest` and `previewRequestedForm`): where the form's command sits beneath the case, and never where it sits above it; every form with no destinations lands where Preview lands it (`lib/preview/engine/frameLanding.ts::screenOfFrame` over its after-submit frame), a form of a menu whose forms read the search given an empty result set and its claim as posted, and any other form that asks for a search or a claim failing; and the step-back control (two top-level menus above, each holding one follow-up form, of case types alpha and beta, and an ordinary alpha menu whose form links to the first): after the link's frame and a step back from the form, choosing the ordinary beta menu asks for a form and never for its case, and its form opens on the alpha case the frame left, which is why Nova refuses a frame through a first menu that shares one case. Its own test, `aScreenThatReadsAUserFieldTheDeviceLacksFailsWhereNovaSays`, reads the four worker documents (`worker-place-read`, `worker-place-forms`, `worker-place-menus` and `undeclared-worker-field-control`) on both suites for a list of workers' data: a screen whose condition reads a user field the worker's device lacks (a place key of a worker assigned nowhere, a field the project space does not define) fails whole in Core exactly where Preview refuses it, and every other worker's screens list what Preview lists; each document refuses some screen on both suites (a menu's tile, a case-first menu's form once its case is chosen, a form shown on the first menu, a submenu's form shown in its parent's screen and a submenu's tile, and the control's undeclared field). `RegisterFromListRuntimeTest`: for every host of `menu-screens/<document>.offers.json`, under both values of `afterSubmit` the rules admit for it, the Register action opens the form in its own menu with `return_to` naming the host, and, with the case created and without, the worker lands where Preview lands them (`lib/preview/engine/caseListRegisterAction.ts::caseListActionReturn`), with the new case chosen exactly where that frame selects in the host, and where the form's own after-submit says where that is in force. |
| `no-matches` | Case list action, entry stacks and menus equal Nova's. | `NoMatchesRuntimeTest`: result-count relevance, registration action and navigation state. |
| `arithmetic` | None. | `ArithmeticRuntimeTest`: integer quotients, signed remainders, a decimal holding `10` and a literal beyond int4 stored through case processing; zero division keeps Infinity and NaN. |
| `standard-case-reads` | None. | `StandardCaseReadsRuntimeTest`: identity, name, owner, status, external id and dates read from a selected record and a closed parent in native case storage. `RestoredCaseDayRuntimeTest`, zoned in every device zone and Formplayer setup: a case restored from CommCare HQ's text (`date_opened` as the UTC date, `date_modified` as UTC text with `Z`), through the restore parser and its bulk variant, reads both dates as their UTC day in Nova's form and through `format-date`, `date()` and a comparison with a date, at instants that fall on another day in the zone, since `DateUtils.parseDateTime` keeps the text's date fields and moves only the clock; a case the device writes itself, stamped with its own offset, reads the device's own day until a restore. |
| `oracle` | None. | `XFormOracleRuntimeTest`, `SuiteOracleRuntimeTest`: Core's verdicts on deliberately corrupted private XML corpora, and detail text evaluation. Not admitted apps. |
| `predicate` | None. | `PredicateRuntimeTest`: 52 programs built with the unified expression builders, parsed by `conditionSchema`, and emitted through the production suite wire path in the fixture's actual case-list filter context, then evaluated on Core's instance trees. No app admission is claimed. |
| `function-vectors` | None. | `FunctionVectorRuntimeTest`, zoned in `utc` and `new-york`: every Core function's vectors (`lib/domain/expression/vocabulary/vectors.ts`, written as `vectors.json`: each base call, and each argument replaced by a blank, NaN, two nodes, an empty node-set, text beyond the Basic Multilingual Plane, the Turkish I, a date and time at a daylight saving change, a leap day, a negative half and numeric-looking text) and the bracket's result classes, each parsed by Core's `XPathParseTool` and evaluated over a form instance whose repeats hold its nodes. Core's answers (`core-<zone>.json`: each answer's class and `FunctionUtils.toString` text, a failure's exception class, every character outside printable ASCII escaped so a lone surrogate survives) must equal the committed golden (`core/resources/function-vectors/<zone>.json`) byte for byte; each vector must finish within 20 seconds. Preview's evaluator (`lib/preview/xpath/__tests__/functionVectors.test.ts`) and the case store's compiler (`lib/case-store/sql/__tests__/functionVectors.postgres.test.ts`) are held to the golden, each difference owned by a named lane. A changed vector is recorded by copying the run's `core-<zone>.json` over the golden. |
| `xpath` | None. | `XPathCarrierCompatibilityTest`: expressions parsed in the fixture's actual `/data/normalized` calculate slot and emitted through the production wire path, evaluated in Core at that same context. Each claimed native function keeps Core's exact dispatch class, and authored arities match Core's parser. Raw `normalize-space()` stays unhandled. |

The XPath producer keeps each native function's authored and canonical
spelling in `native-functions.tsv`; `native-signatures.tsv` also keeps the
canonical print of every accepted arity. `raw-core-path-controls.tsv` holds
the root attribute and two wildcard paths separately: Core reads those
controls, and the producer asserts that Nova's authored parser refuses them.

The arithmetic and standard-case-read families prove the local CCZ path only:
HQ's import and server case processing do not run, and numeric precision is
not claimed identical across evaluators. Their provenance is the family's
producer output and Core's JUnit report in the run's `native/` directory.

## The lane in CI

The lane runs in three places, each holding every check it runs exactly as
the others do:

- **Every pull request** (`ci.yml`) runs it without the readers: what the
  evidence store holds is read, and every other group runs, however long
  that takes. Nothing is left out for time. As modelled from
  `proof/timings.json`'s measures, never promised: about six minutes when
  nothing the lane reads changed, about eleven up to about forty changed
  documents, twelve or thirteen for a hundred, and about sixteen when every
  group is observed afresh ("Timings and what the lane is expected to take", below).
- **Every night** (`proof-audit.yml`) runs it over main in both profiles
  against main's store, so every group the store lacks is observed (each
  group a merged pull request changed among them), and merges what it
  observed into the snapshot every pull request reads.
- **Every week** (`proof-audit.yml`) runs it whole and fresh in both
  profiles, the run that proves the store's keys and replaces the snapshot,
  beside the sampled comparisons ("The evidence store and its audits").

With every reader the heaviest documents are hours of one worker, so a lane
with the readers observes each of those in pieces, one configuration a
worker, and judges it whole ("Documents observed in pieces", below); the
profile without the readers names no threshold, and observes every document
whole.

A scheduled night or week that fails opens an issue that names each failing
group, why, and the command that reruns that group alone at the commit the
run checked (`python3 -m proof.lane.report`): `PROOF_READERS=0 npm run proof
-- <the group's items>` on any machine with Docker where it failed without
the readers, `proof/remote/run.sh <host> -- <the group's items>` where it
failed only with them and a proof machine is at hand, each followed by the
gate over that slice. For a lane with the readers the issue says first what
needs no machine: a document's group runs again with every reader on
GitHub's runners, by naming the document to the run started by hand.

The pull request lane runs no served reader. The nightly reads what a merge
changed with every reader and opens an issue when it fails, and the week
reads everything. Someone who wants to see a reader's verdict before merging
can start the run by hand over the documents the change touches, or run them
on a proof machine where one is at hand; the same section says what the
night after a merge takes, potentially longer than a day where the merge moved every key
("Seeing a reader's verdict before a merge").

### The pull request lane

A pull request's lane runs without the readers (`PROOF_READERS=0`, "The
lane's two profiles"): HQ, Core and HQ's editors over every document the
store does not hold, every check held to the register, and no state handed
to Formplayer, the Web Apps client, a device or Connect. `ci.yml` sets
`PROOF_READERS: '0'` for the whole workflow, and runs the lane beside the
existing jobs:

- **`proof-corpus`** ("Proof corpus", x64) emits the corpus once
  (`proof/corpus/emit.ts`) and, beside it, the native proofs' products
  (`python3 -m proof.native.produce`, carried in the corpus as `native/`),
  builds the main queue from them and the evidence store
  (`python3 -m proof.store.queue main --lane-env PROOF_READERS=0`), uploads
  both as artifacts, and ends there. It is a job of its own, with its own
  install of Nova's dependencies, so that the plan waits for the queue and
  for nothing else: lint and type-check ("Lint & type-check") are no part of
  the proofs' path, and a failure there skips no shard. A failed emission
  fails this job and the lane still runs: it uploads a failure marker, the
  shards stop waiting, and the gate names this job.
- **`proof-plan`** builds the early queue (groups that need no corpus: the
  surface block and every package whose tests read none; the lane's server
  refuses an early queue holding a document's, a control's or a package in
  `proof.lane.blocks.CORPUS_PACKAGES`) and chooses the shard count for both
  queues (`python3 -m proof.lane.plan fit`): the fewest shards whose
  expected end is within fifteen seconds of the soonest any count ends, so a
  pull request whose groups main's store holds takes one shard and leaves
  the runners to the tests and smoke, and one that changes everything takes
  what shortens it. The plan chooses a count and nothing else: every group
  the queues hold runs. It writes when the lane is expected to end into the
  job's summary and gives each shard its deadline. It waits for
  `proof-corpus`, which ends when the main queue is uploaded, and for
  `smoke-plan`, so its shards queue behind every existing job, and it runs
  whatever `proof-corpus`'s result: without a main queue (a failed emission)
  it plans the early queue alone, which is all that runs. The shards run
  whenever the plan gave them a matrix, by a condition of their own, since
  a job without one is skipped when any job behind its needs failed.
- **`proof`** ("Proof i/n", `ubuntu-24.04`, x64, the nightly's architecture,
  so the records main's audit saves are the ones it reads) installs nothing,
  runs none of Nova's TypeScript and needs no Android runtime. Its checkout
  holds `proof/`, `lib/commcare/surface/` and its two actions, and nothing
  else of the repository, and the lane's tests run from that: one that reads
  any other part of the tree (a workflow, say) passes on a machine that
  copied the whole tree and fails on every shard, so what must hold between
  the lane's code and a workflow is tested where the whole checkout is
  (`proof/ci/__tests__/laneWorkflow.test.ts`, in the test shards). It pulls the
  image and Postgres while it fetches the queues, and its fork server (`node
  proof/run.mjs --lane`) runs the early queue's blocks and the main queue's
  as it claims them, with two workers when serving readers and four without
  them. A served-reader worker takes about 5 GB, so four can exhaust a
  16 GiB hosted runner; two leave room for the shared services and the runner.
  The reader profile's estimates retain the measured worker-seconds at that
  smaller worker count. It prints its containers' memory
  every few minutes and whenever one passes its last printed peak, and writes
  their peaks into its output (`memory.json`), so a runner that dies says
  why. `proof/ci/wait.mjs` brings the main queue and the corpus into a shard:
  they are there when it starts, since the plan waited for them, and where
  the emission failed it finds the failure marker in their place and the
  shard runs the early queue alone. `proof/ci/drained.mjs` ends a shard
  that starts after every block is claimed. A shard fails when it cannot
  run its blocks, and, after its output is uploaded, when an item it ran
  failed or a group it claimed was not run (the lane's exit 1): its last step
  names each failed item its run recorded (`serve.json`'s `failing`). Whether
  the proofs hold as a whole is the gate's, which reads every shard's output
  whatever each shard's result, and names every failing item of the run once.
  Its deadline, twice
  what the plan expects the longest shard to take and never under twenty
  minutes, ends only a stuck shard, which fails the lane ("Timings and what the lane is expected to take").
  Both hosted shard workflows start that clock before checkout. At the work
  deadline the fork server records acknowledged groups and marks unfinished
  groups failed before it stops its workers. The host allows three minutes
  for shutdown. The GitHub job reserves fifteen minutes beyond its original
  work deadline for shutdown, sealing and artifact upload, including on a
  timeout. A fallback seal stops any surviving harness container before
  inspecting the files. Partial observations remain available for diagnosis;
  only completed, passing group receipts can supply a cached outcome. The
  gate also refuses an interrupted server that finished its last group
  just before the cutoff. Its hosted verdict includes the matrix job result,
  so a shard that dies before its first upload also fails the lane.
- **`proofs-gate`** ("Proofs") is the lane's one check, whatever its shard
  count.
- **`proof-store`** saves this pull request's evidence store beside the gate:
  what it held and what this run observed that main's does not hold.

### Recovering a running or interrupted reader

Both hosted shard workflows publish progress while their workers are running. A checkpoint names the
checked-out commit, runtime image, fingerprint, run attempt, runner and actual queue digests. It records
acknowledged groups inside unfinished blocks, the item outcome counts, and each active group's reader, build
state, elapsed seconds, last completed native operation and duration. If the elapsed time grows across
checkpoints while the operation and completion counts stay fixed, the worker is still reporting a stalled
operation. The active replayable scope and its exact input digest are recorded together. The most recently
completed replayable scope has separate `lastInputScope`, `lastInputSha256` and `lastInputSeconds` fields.

From a fresh checkout with GitHub CLI access, set `run`, `attempt`, and `shard` to the run number,
attempt number and shard label (for example, `audit-shard-1`). Download the latest finalized JSON:

```bash
repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
prefix="proof-progress-$shard-$attempt-"
latest=$(gh api --paginate "repos/$repo/actions/runs/$run/artifacts?per_page=100" \
  --jq '.artifacts[] | select(.expired == false) | .name' | \
  jq -Rn --arg p "$prefix" '[inputs | select(startswith($p) and endswith(".json"))] | max_by(ltrimstr($p) | rtrimstr(".json") | tonumber) // empty')
test -n "$latest" && gh run download "$run" --repo "$repo" --name "$latest" --dir "./$latest.files"
jq '{source,publishedAt,finished,active,workerLost,stop,parts,unconfirmedParts,partOmissions,partBudget}' "./$latest.files/$latest"
```

A progress record describes the instant it was saved. For the hosted job's subsequent outcome, read the
matching runner in this attempt:

```bash
runner=$(jq -r '.source.runner // empty' "./$latest.files/$latest")
gh api --paginate "repos/$repo/actions/runs/$run/attempts/$attempt/jobs?per_page=100" \
  --jq '.jobs[] | {runner_name,name,status,conclusion,html_url}' | jq --arg r "$runner" 'select(.runner_name == $r)'
```

A hosted cancellation or timeout uses GitHub's reported conclusion. A fork-server work cutoff sets
`stop` to `work-deadline` if the reporter sees it. A worker that exits during its assignment is recorded
in `workerLost`. If neither the runner nor GitHub recorded the reason for its disappearance, the exit
remains unconfirmed. The full proof verdict still accounts for each missing group.

Each `proof-part-<shard>-<attempt>-<sha256>.bin` artifact contains the complete deterministic observation
and its referenced blobs, plus its own source and queue receipt. It can be discovered in the same run
even if it finished uploading after the last progress report. The host verifies the bytes against the
source queue and the retained synthetic fixture allowlist. Each file is bounded at 32 MiB. A job makes
up to eight part-upload attempts per five minutes, 128 attempts and 256 MiB in total. Excluded stages
and sizes are reported under `partOmissions` and the transport counters under `partBudget`. Progress
is coalesced over five minutes and artifacts are retained for fourteen days. Only uploads GitHub has
finalized survive a sudden loss. Work finished since the most recent upload may need to run again. `unconfirmedParts` lists transfers
whose finalization the host could not verify. An independently verified part archive can still be read.
The original corpus, part snapshots and progress receipts are kept for fourteen days. See [Recovering complete parts from an interrupted hosted run](#recovering-complete-parts-from-an-interrupted-hosted-run).

The Android reader's runtime is built and held to the reader's own checks
(`selfcheck.py`, `predicates.py`) where the readers run: every lane with the
readers (`proof-lane.yml`'s "Android reader runtime" job, in the nightly's,
the weekly's and a run started by hand) and a proof machine. Runtime
readiness is separate: `proof.android.ready` installs a retained survey in
a real JVM before the runtime is saved. A load failure blocks shards that
need it; a failed selfcheck or predicate keeps its failed job and log
artifact while shards run on the usable runtime. Every shard restores the
runtime from the Actions cache at once, and the cache's storage refuses
some of those downloads partway ("Egress is over the account limit")
though it holds the entry, so a shard whose restore misses waits 60 to 180
seconds and restores once more, and fails only on a second miss, saying
the cache may have refused the download
(`.github/actions/proof-android-runtime`). Crashes inside distinct
proof groups fail those groups and leave unrelated groups running; only
repeated worker failures before any group starts stop that phase.

CI makes the corpus and the native products on an x64 runner, with the
runner's own Node, and the shards read them on x64 in the image. So
`proof-image.yml` also emits the corpus and produces the products weekly on
each architecture, on the runner and inside the image, and holds the four
alike: the corpus byte for byte, the products (`proof/ci/products.mjs`) up to
the ids their producers mint afresh in each production, which they draw
outside the corpus's seeded operations.

### Replaying one native operation on a hosted runner

Open the original checkpoint and choose a corpus group whose active `inputScope` or
last completed `lastInputScope` names the operation. Run the diagnostic while the original
emission artifact is available. Set `source_ref` to an existing reviewed branch or tag that points
at the original commit. Set `run`, `attempt`, and `latest` from the checkpoint download above.
These commands verify the ref and select a completed operation on minimum B.

```bash
commit=$(jq -r .source.commit "./$latest.files/$latest")
git fetch origin "$source_ref"
test "$(git rev-parse 'FETCH_HEAD^{commit}')" = "$commit" || exit 1
entry=$(jq -ce 'first((.active + .finished + .workerLost)[] |
  select(.lastInputScope and ((.lastInputStage // []) | index("minimum/b"))))' "./$latest.files/$latest")
gh workflow run proof-replay.yml --ref "$source_ref" -f run="$run" -f attempt="$attempt" -f checkpoint="$latest" \
  -f commit="$commit" -f group="$(jq -r .group <<< "$entry")" -f configuration=minimum \
  -f operation=last-completed -f stage="$(jq -r .lastInputScope <<< "$entry")" -f seconds=300
```

Choose `operation=active` to reproduce the call in progress. The read-only workflow checks
the original same-repository run, queue, group, commit, Linux amd64 image and fingerprint. A single worker
reconstructs the B state and compares the selected operation's input digest before collecting
its native result. The stage accepts a 1–1200 second deadline. The overall hosted job has a
60-minute limit for fetching, native setup, the diagnostic and teardown.

The workflow executes only the commit of the branch or tag GitHub dispatched. For an old
synthetic PR merge commit with no matching branch or tag, a maintainer can review the exact
commit and its executable workflow, then publish a temporary lightweight tag for that SHA.
With the reviewed commit available locally, choose a new diagnostic tag, create it and
verify its remote target before using the dispatch above.

```bash
replay_tag="proof-replay/$run-$attempt-$(git rev-parse --short=12 "$commit")"
git push --force-with-lease="refs/tags/$replay_tag:" origin "$commit:refs/tags/$replay_tag" || exit 1
test "$(git ls-remote --refs origin "refs/tags/$replay_tag" | cut -f1)" = "$commit" || exit 1
source_ref=$replay_tag
```

After the run finishes, remove the temporary tag with
`git push --force-with-lease="refs/tags/$replay_tag:$commit" origin ":refs/tags/$replay_tag"`.
The bounded local diagnostic also accepts the original emission in a checkout of that commit.

To exercise a repair on a different ref, use `--ref <repair-branch> -f mode=fresh` and
keep the original checkpoint and commit as the reference. The workflow emits current
inputs at the original seed and sample, uses the candidate's pinned runtime and records both
source identities. Its stage record reports the observed input digest and whether it matches
the earlier one.

The `proof-replay-<attempt>` artifact holds the input source, stage status, native result and its
checked attachments when the operation finished. The supervisor’s host status describes setup or
shutdown even if the native stage never produced its record. Collection requires the supervisor’s
completed seal, including confirmed absence of the reader on the Docker daemon. The release gate reads the
original complete proof groups.

### The gate

`python3 -m proof.lane.gate` runs on the runner's own Python with no image and
reads every shard's output, the queues and the store. Six sections, each with
its problems:

1. **Exactly once**: every queued block ran exactly once (a block two shards
   ran fails, whatever they wrote), every group ran every item its worker
   collected, cached groups ran nowhere, and the shards collected alike.
2. **Tests**: every item that ran passed, or ended as pytest's marks on it
   allow. A skipped item holds, so nothing in the lane skips for what the
   image or the corpus should hold: a missing tool (`openssl`, for the device
   network's proxy) or a missing targeted document fails its test by name.
   The one skip is the `under_determinism` tests where a run leaves HQ's
   determinism off or the corpus unseeded (the weekly's unseeded lane), which
   is that lane's purpose.
3. **Register**: the evidence of every block that ran, with the cached groups'
   evidence read from the store, held to `proof/known-defects.json`, and
   every entry seen on its document and its control; and every entry of
   `proof/fixed-defects.json` seen on its control, a failure named to the
   control's group (`control:<id>`). A run over documents named by hand (a
   queue built with `--documents only:`, or a slice run by `-k` whose
   documents the gate is told with `--documents`) holds every difference to
   the whole register and asks to see only the entries naming those
   documents; a document it was to be held to and did not run fails by
   name. Such a run holds the fixed entries of the controls it ran, run or
   cached, and leaves the rest: a fixed entry names no document, so its
   control's own run is what brings it into a slice, and a hand run may name
   the control itself (`--documents only:control:<id>`, or `control:<id>`
   among the documents of proof-audit.yml's `mechanics` dispatch). The section counts the
   fixed entries it held and those it left (`fixedHeld`, `fixedLeft`), and
   notes each known entry that shares a class with a fixed one.
4. **Walk stops**: the stops every document's and control's walks showed,
   read as the register's evidence is, held to `proof/walk-stops.json`: a
   stop no entry holds fails by name, and so does an entry whose document's
   or control's run showed no such stop. A run holds the entries of the
   readers it handed its states to and says how many it left to the run with
   every reader; a run over documents named by hand ran no other document, so
   it leaves the `document` entries naming one, and the `control` entries
   whose control it did not run, to the run that runs them, and says on how
   many documents and how many controls. Its counts (`held`,
   `leftToNightly`) are of both kinds.
5. **Surface**: the surface block's extraction, or the store's for this image
   and extractor, is byte for byte the committed `surface.json`. A run over
   documents named by hand whose queues hold no surface block leaves it to
   the lane that extracts it and says so; any other run without one fails.
6. **Bases**: every base `proof/hq-apps/` retains is a document of the run.
   A base the emission set aside (the queues' `setAside`, from the corpus's
   `index.json`) fails the run, named to the group that authors it again
   (`proof/matrix/test_retained.py[<base>]`, which every main queue over such
   a corpus runs, never from the store), saying whether that group's new
   copy came in (adopt it and run again), was refused by the reader too
   (`hq-apps-unread/`), or was never made ("Authoring bases again").

It prints each section, writes the whole to `--summary` (uploaded as the
run's verdict), and appends it to the job's summary. The verdict names each
group a problem is about (`failing`: the group, why, the items of it that
failed and every item it holds), which a failed night's issue turns into the
command that reruns that group alone (`python3 -m proof.lane.report`).

### Claims

CI and the reusable proof lane use `static` allocation by default.
`proof.checks.sharding.static_bins` sorts blocks by estimated cost and assigns
each to the least-loaded shard, with deterministic ties. Each shard runs only
its exclusive bin; allocation makes no artifact claim or listing request.
The aggregate gate still rejects every duplicate or missing block.

The explicit `create` and `steal` modes are claim diagnostics
(`proof/ci/claim.mjs`), using artifacts named
`proof-claim-<attempt>-<block>`. `create` depends on the artifact service
refusing concurrent creation of the same name. `steal` depends on a listing
after finalization including every finalized marker. GitHub's service has
violated both assumptions: it accepted duplicate names and returned listings
that omitted newly finalized owner and intent markers, allowing two shards
to run one block. Dynamic claims therefore do not establish exclusive
execution on this service. A claim that cannot be settled stops that shard.

The run steps reach the artifact service with the job's runtime token, which
`.github/actions/proof-runtime` exports and `proof/run.mjs` keeps on the host:
the claim and wait commands run there, beside the container, and the server
asks for each through its relay. `proof-claim-race.yml`, run by hand, measures
the claim modes on GitHub's service; `ci.yml`'s `proof_claims` input selects an
explicit diagnostic mode, `proof_shards` selects another shard count, and
`proof_fresh` queues every group fresh, reading nothing from the store and
keeping nothing: one whole run on a branch, which the sensitivity effects are
written from where a pull request's own run read documents from the store
("Configuration sensitivity").

### The other workflows

- **`proof-lane.yml`** runs the lane whole, fresh or against main's store
  (`fresh`), for the workflows that check the lane rather than a pull
  request, after the job that builds or
  finds the Android reader's runtime. With `readers: false` it runs the pull
  request lane's profile instead, with no Android runtime. It records a
  candidate image in the checkout's lock first (`proof/ci/candidate.mjs`), so
  every key the run computes names the image it pulls. Each shard pulls the
  image and Postgres through `proof/ci/pull.mjs`: Postgres comes through
  mirror.gcr.io, whose per-minute quota everyone pulling through it shares,
  and fourteen shards start at once, so a pull refused for throttling or
  lost in transit is tried again after 30 to 60, 60 to 120 and 120 to 240
  seconds, four tries in all, and any other refusal fails the shard at once
  in the registry's own words. As `store` asks, it
  compares the fresh records with main's store, saves them as main's newest
  snapshot, or packs them for its caller to merge (`store: pack`). A cache
  miss starts with an empty store, including the first run for an image.
  A runner startup error fails its shard; only completed checks returning
  0 or 1 defer to the gate. A shard that uploads no output fails too, so a
  green shard alone is never a passing proof verdict.
  `ci.yml`'s `lane_sample` input runs it from a branch over a sample of that
  many documents, storing nothing, to hold a change to it before main's
  audit runs it. `documents` names what it queues (`all`, `sample:<n>`, or
  `only:<id>,<id>` for those documents and their controls alone), and
  `split-above` the pieces' threshold in the profile's place ("Documents
  observed in pieces", below).
- **`proof-audit.yml`**: the nightly runs and the weekly fresh audit ("The
  evidence store and its audits", above). A night runs `proof-lane.yml`
  twice over main against main's store (`fresh: false`), without the readers
  and then with every reader, and **`proof-store-save.yml`** merges each
  one's packed store over main's snapshot as its lane ends (`python3 -m
  proof.store.pack merge`: every key names its profile, so the two never
  share one; each save is kept under a key of its own, since a cache entry
  is never written over). GitHub versions a cache by its path, so all proof
  caches save and restore `store/next`. The shared restore action places each
  restored snapshot in its own `store/main` or `store/scope` slot. Queue
  construction, shards and the verdict use the same immutable snapshot keys
  while later runs may publish new ones. A pull request that changes no proof input
  finds every group cached, and its lane is setup, the audit sample and the
  gate. Reports and store saves download each artifact into its own named
  directory, including a single match; only a digest-verified download becomes
  visible to consumers, and a failed artifact does not prevent downloading
  the other lanes' evidence. Each week it runs both profiles whole and fresh, which replace the
  snapshot, and then the sampled comparisons. A scheduled night or week that fails, or cannot save the
  store, opens an issue written from the lanes' verdicts (`python3 -m
  proof.lane.report`): each lane's failing groups, why, and the command that
  reruns each one alone at the commit the run checked, on any machine with
  Docker where it failed without the readers and through
  `proof/remote/run.sh` where it needs one; a lane that left no verdict is
  named as that. The repository is on GitHub's free plan for
  organizations (twenty jobs at once, six hours a job) and the lane with
  every reader costs about 550 worker-hours whole, so no lane runs it
  fresh every night: each lane with the readers sizes its shards from its
  queue (`python3 -m proof.lane.plan size`: no shard expected past the
  profile's budget as every shard bins the queues, its deadline twice its
  expected work; a group alone expected past that fails the plan, naming
  it; "Documents observed in pieces", below) and runs at most fourteen at
  once; the rest of its shards wait, and waiting is no job's time. That
  bound is one lane's, so the lanes are kept from running at once ("When
  the scheduled lanes run", below), which is what leaves six runners for
  pull requests. A dispatch that names documents (`mechanics`,
  with `nightly` unticked) runs the lane with every reader (or with none,
  `mechanics_readers` unticked) over those documents and the controls of
  the register's entries naming them, and nothing else of the corpus
  (`python3 -m proof.store.queue --documents only:<ids>`), in pieces as
  `mechanics_split` says, on `mechanics_shards` shards, and writes what a
  failed night's issue would say into the run's summary: it shows the queue,
  the matrix, the shards and their artifacts, the gate and the report on
  GitHub's runners in minutes (`gh workflow run proof-audit.yml --ref
  <branch> -f nightly=false -f mechanics=<id>,<id>`). One of the documents
  named must be an edited one, because proof 5's check is collected over
  those and the lane refuses to collect a check with nothing to run over;
  the queue builder refuses a selection without one. It saves no store and
  is no verdict on the corpus: its gate holds every difference on its
  documents to the whole register, asks to see only the entries naming
  them, on the document and on the control, and says what it left. It is
  also how someone sees a reader's verdict on a change before merging it
  ("Seeing a reader's verdict before a merge").
- **`proof-image.yml`** builds the image: by hand for a change to the recipe,
  weekly, and for the weekly pin pull request. Weekly and by hand it also
  holds the image's variants to each other, each lane fresh on the images
  that run built (`python3 -m proof.store.audit compare`, which pairs two
  runs' records by what they are, since their keys name different images
  and architectures). Without the readers the whole lane runs on the slim
  image and on the full one on amd64, and on the slim image on arm64: full
  against slim, and arm64 against amd64, which is the run that holds the
  lane on the arm64 image the workflow publishes for a person's arm64
  machine. The Android reader runs on amd64 alone, so the architectures are
  compared in the profile both run whole. With every reader, on amd64, the
  slim image is held to the full one over the week's sample of 24 documents,
  the one the weekly audit's comparisons turn through, so every document is
  compared within the same turn of weeks: the whole lane with every reader already
  runs on the slim image each night and week, and what this adds beside it
  is the full image. A scheduled comparison that fails opens an issue from
  the lanes' verdicts (`python3 -m proof.lane.report --kind image`), which
  says how a rerun names the image a lane ran (`PROOF_IMAGE`).
- **`upstream-pins.yml`**: the weekly pin pull request ("Changing a pin",
  below). Its prewarm runs the pull request lane's profile on the candidate
  image and saves it for the pin pull request's CI; after it the lane runs
  with every reader on the candidate, so a reader that does not hold on the
  new pins fails that run before a person merges them.

**When the scheduled lanes run.** The account runs twenty jobs at once, and
a lane's shards are at most fourteen at once (`proof-lane.yml`'s
`max-parallel`). That bound is one lane's, so six runners stay free for pull
requests only while no two lanes' shards run at once. Within a workflow each
lane waits for the one before it (`needs`) and runs whatever that one found;
across workflows full audits, pin updates and image comparisons share the
`proof-scheduled-readers` concurrency group with `queue: max` and cancellation
off. GitHub keeps up to 100 pending runs in FIFO order, rather than replacing
one pending weekly audit with the next nightly ([GitHub concurrency](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)).
A reusable image build gets its own ref-scoped group because its pin-update
caller already holds the shared group; waiting on that same group would
otherwise deadlock the caller and child.

The schedules below enqueue work; their clock times do not promise that a
previous run has finished. The hosted reader profile uses two workers for
memory capacity. Its box-second estimates preserve the earlier measured
worker-seconds, with no claim that throughput at two workers has already
been measured. Replanning the #836 fresh queue gives about 31 hours before
setup and gates; its unseeded sample about 8.6 hours, and #862's queue about
37 hours. These conservative plans can span the next schedule, which is why
serialization is enforced rather than inferred from clock spacing. A later
measured run can refine the estimates without reducing the work checked.

| Schedule (UTC) | Lanes, in order |
| --- | --- |
| Nights, 03:23 Tuesday to Saturday (`proof-audit.yml`) | without readers against main's store, its save, with every reader against main's store, its save |
| The week, 19:07 Saturday (`proof-audit.yml`) | whole and fresh without readers, whole and fresh with every reader, their save, then the baseline, unseeded and unseamed sampled lanes |
| The pin pull request, 00:37 Monday (`upstream-pins.yml`) | build and surface, prewarm without readers, then every reader on the candidate where an upstream moved |
| The image comparison, 17:17 Monday (`proof-image.yml`) | build, three whole lanes without readers, then the two sampled lanes with every reader |

No night is enqueued on Sunday or Monday. Each night's store keys still
select everything changed since the last completed snapshot. A pull request
reads that snapshot and observes for itself what its own keys no longer
match, even while a scheduled run is waiting. Full audit dispatches use the
same queue; bounded slices and mechanics dispatches remain independent so
a specific failure can be investigated while a long audit runs.

### Documents observed in pieces

A document's checks share one observation, and a group runs on one worker.
With every reader that is hours for the heaviest documents: every state
served to Formplayer, walked whole in the Web Apps client in every language
and for every case, and handed to a phone and a tablet. In the whole lane
run at head `dd12db6b` on the proof machines (471 groups, 2,053,913
worker-seconds as run) 56 of the 441 documents and controls took more than
two and a half hours on one worker, and the longest 15,711 seconds. GitHub
ends a job at six hours, and one document's seconds differ between two runs
by up to about 1.65 times (hosted run 38152876104 against proof machine runs
of the same documents: HQ's own operations took 0.8 to 1.2 times as long on
a hosted runner, a whole document's parts up to 1.65), so no budget alone
holds the heaviest document on one worker with room to spare.

The observation's own unit is one configuration of one document ("One HQ
unit per document and configuration"): each configuration is observed in a
unit of its own, every part under its own key, and shares no state with the
other. So a document or control that is observed (not judged from the
store), is exported under more than one configuration, and whose whole
measure on one worker is past the profile's split threshold is queued in
pieces (`python3 -m proof.store.queue`, `proof/timings.json`'s
`execution.split`, or `--split-above`):

- each configuration is a group of its own, a piece
  (`corpus:<id>@<configuration>`, `control:<id>@<configuration>`): one item
  (`proof/checks/pieces.py`) that observes that configuration whole into the
  run's evidence store. It calls the observation the unsplit group calls,
  for that configuration alone (`observe_document(configurations=...)`), so
  it runs the same unit and keeps the same parts under the same keys;
- the document's own group (`corpus:<id>`) follows its pieces (`after` in
  the queue): a shard hands it out once each piece has passed
  (`proof/lane/broker.py`), and it reads every part from the run's store and
  observes nothing (`held_only`). Its checks then judge the document whole,
  exactly as on a document observed whole: every judge, every comparison of
  one reader's record with another's, the register and the evidence (one
  record a check and document) are untouched.

The pieces and the group after them share one block, so one shard runs them,
on different workers (its workers write one store, and a part one kept is a
hit for the next that asks). No one worker carries the document: the longest
run of its work a shard cannot divide is its heavier configuration and the
judging after it. The heavier configuration took 0.50 to 0.64 of its document
in three runs with every reader. A worker asks for its next group before its
group's last item (so pytest knows what runs next), and a piece is one item
as long as its whole observation, so a worker that holds a piece is handed
nothing ahead: handed the document's other piece at its start, it would
carry the whole document while the others stood idle. It asks again when the
piece ends (`proof/lane/broker.py`).

The seeded lane with every reader also divides the single minimum configuration of
`starter-agriculture`. Its original hosted worker spent 312 minutes on the group
before the job deadline, with no finished observation to measure. Two workers in
the same block now run disjoint sets of HQ editor saves over B. Each view keeps
all its sections together, and both Vellum saves of a form run on the same worker.
Every state each worker serves goes through the same native readers. The whole
document's group requires both completed partitions in the current run's store
and judges the assembled record. Neither an earlier snapshot nor one successful
partition supplies a missing one. Readerless runs and the weekly run with
unseeded HQ draws keep their ordinary configuration observation. The planner
allocates 170 worker-minutes to each editor partition until a finished run
measures it. `--split-above none` still requests the whole configuration on
one worker.

The profile's budget is three hours a shard and its threshold half of that
(`proof/timings.json`, `execution.budget` and `execution.split`, set from
that whole run): the longest document's heavier configuration, counted at
0.65 of it until a run measures it (10,212 s), fits the budget with its
judging, and at 1.7 times it is inside the 345-minute deadline. 153 of the
441 documents and controls ran past the threshold, 146 as the profile counts
them (`measured.basis`: each bin at one density, where the longest is
13,321 s).

What holds it exact, each by a test or a run:

- **No new key and no recreated state.** A piece is the unit an unsplit
  observation runs for that configuration. `proof/lane/test_forkserver.py`
  runs two real documents whole and in pieces through two nested lanes, in
  the lane's own profile, and holds every check's evidence, every record
  part the store keeps and each document's entry to the same bytes, and
  the document's own group to having observed nothing.
- **The same records write the same evidence.** A record read back from the
  store is canonical JSON, so a judge reads each object's keys in sorted
  order, where a record just observed lists them as HQ built them. What a
  difference quotes and what a check adds beside its differences are
  written with their keys sorted (`proof.checks.cases.evidence`), so a
  document judged from the store writes the bytes its own observation
  writes.
- **The document's group never observes in its pieces' place.** A piece that
  fails, runs no item or is lost with its worker fails the group that
  follows it at once, by the piece's name, and that group is never handed
  out (`proof/lane/test_broker.py`). Where it runs, a part no piece kept
  raises `PartsNotHeld` naming it (`proof/checks/test_pieces.py`); a
  configuration whose create HQ refused keeps only its `a`, and reads whole.
  A lane that keeps no store (`PROOF_STORE=off`) fails each piece before it
  observes, so nothing is observed twice or for no one.
- **Exactly once.** A piece is a queued group of one item: the gate holds it
  as any group (its block ran once, its item ran and passed), and names a
  failed piece and the group it kept from running, each with why
  (`proof/lane/test_gate.py`). A queue is refused unless each piece is in its
  document's block with the group that follows it, a piece follows nothing,
  and a group that follows pieces is not fresh: the pieces carry a fresh
  lane's freshness, each part they observe held to the store as an unsplit
  fresh group's is (`proof/lane/test_blocks.py`).
- **Collected only where queued.** `proof/checks/pieces.py` is no
  `test_*.py`. A shard whose main queue names pieces collects it as a test
  module for that run (`PROOF_LANE_PIECES` names the queue, and the module
  gives one item for each piece it names), so no shard collects an item no
  queue runs, and a lane with no pieces collects none.

Executed on a proof machine with every reader, at head `a3ecaf51`
(2026-10-13): `case-list-inline` and `connect-deliver-default` ran as two
lanes over one emitted corpus, each with a store of its own, whole on two
workers and in pieces on four. Each document's two pieces ran on different
workers, and its own group after them observed nothing. The two runs wrote
the same 18 evidence records, byte for byte as written, and their stores
hold the same 16 record parts, 2 document entries and 30 transcripts under
the same keys with the same bytes. Whole, the documents took 3,846 and
1,435 seconds on one worker; in pieces their configurations took 1,866 and
1,860 seconds, and 826 and 819, and the judging after them 6.2 and 1.4, so
the lane in pieces ended in half the time. A Connect session answers at an
address its process's id names, and the admin types that address into HQ's
Connection Settings page, so a Connect document's two pieces are observed at
two addresses, neither of them the one a single worker would have used for
both: a third run observed that document's pieces at two other addresses
than the whole run's, and its nine records have the whole run's digests and
its evidence the same bytes (`proof/connect/hq.py::keyed_body` keys that
page's form without the address).

A run that observed a document in pieces measures it as it ran: each piece
under its own name, and the document's own group its judging alone
(`proof/timings.json`). The document's whole measure is their sum
(`proof.checks.sharding.documents`), which is what the threshold is held to,
so a document does not pass for light by its judging's measure. A piece no
run has measured counts at 0.65 of its document's whole where the document
is observed in two (`PIECE_SHARE`), and at that share scaled to the number
of its pieces where it is observed in more (`piece_share`: 0.43 of it in
three), by the queue builder, the planner and the shard's broker alike, so a
lane sized before its pieces are measured is oversized, never overrun.

`plan size` counts a document in pieces as its longest piece and the judging
after it, and refuses a lane in which that run alone is past the budget, by
the piece's name: a configuration is the smallest piece a document is
observed in. The smaller seams are not exact without more: a part
(`b`, `b_edit`) observed by another worker than `a` would be observed over a
recreated A, which draws other ids where HQ's determinism is off and gives a
Connect app an opportunity that never received the earlier states'
deliveries; a reader's share of one state cannot be divided from the others',
since Connect receives what Formplayer and the devices each submit, a
device's judge reads what HQ refused Formplayer in the same state, and the
client replays Formplayer's walk; and proof 4's saves inside `b` share one
record and one memo of served states.

A failed night's issue names a failed piece as one, with the line that
observes that configuration again alone
(`proof/remote/run.sh <host> -- 'proof/checks/pieces.py::<the piece's item>'`:
named by its path with no queue, the module gives an item for every
configuration of every document, and the one named runs), and the document's
group it kept from running with the line that reruns the document's checks,
which observe it whole on one worker.

### Timings and what the lane is expected to take

The pull request lane has no cap on its time: it runs every group its change
leaves out of the store, and the planner only chooses how many shards run
them. What it is expected to take is modelled here from measures, so a
reviewer knows what to expect and a change that makes it longer is seen.
`proof/timings.json` holds each
profile's group costs in box-seconds and its CI `execution` (shards, runner,
workers per shard): `readers` for the nightly's lane, `no-readers` for the
pull request lane's. The queue builder packs each profile's blocks from its
own costs (a document it does not list is counted at the 90th percentile of the
measured documents, and any other group at the longest measured package group,
since package groups are few and unalike, so a stale profile oversizes a lane), and `node
proof/run.mjs --timings <output>...` refreshes the profile its outputs ran
in, keeping the other and its execution; `--box-workers 4` measures a
run on a machine that gives each worker a vCPU, as a CI shard does, by a CI
box's four workers. Measure a change to the harness by the work it does: the
CPU-seconds the harness's and Postgres's containers use (their cgroups' CPU
usage before and after) beside the wall time and the worker count, per
document, per check and per job, since a hosted runner has four vCPUs and more
parallelism on a larger machine buys nothing there.

**The whole lane with every reader.** Serving each state to Formplayer and
the Web Apps client, walking every run of it whole in the client, a fresh
page a run, for every case and in every language, and handing it to a phone
and a tablet that walk the same beside HQ's unit, makes a document's group
cost over a hundred times what it costs without them. One run of the whole
lane measured it on 2026-10-13, every group observed afresh with no store
(357 documents, 84 controls and 30 package groups, on two proof machines;
the `readers` profile's `measured.basis` says how): 552 worker-hours at
about a vCPU a worker, 496,353 box-seconds, where the lane without the
readers is 4.5 worker-hours. The median document takes 3,361 seconds on one
worker (25 without the readers), one in ten more than 9,564, and the longest,
`fuzz-xform-20260930-9`, 13,321. Half of it is the devices: 49% of the
workers' time is inside a device's request ("Android in the unit": 24,662
requests, a JVM each). Twenty-four groups drawn across the lane's range and
run again with Formplayer alone took 8% of what they took with every reader,
HQ's, Core's and the editors' own work included, which leaves the Web Apps
client's walks about 43%. Since 2026-11-06 the profile counts a shard of two
workers (`execution.workers`, for a hosted runner's memory), each group's
box-seconds rescaled by 4/2 so its worker-seconds stand, beside the groups
measured on 2026-10-18 (`measured.basis`): 532 groups, 992,996 box-seconds.

On GitHub's free plan that is 138 hours of four-vCPU runners, about ten
hours with fourteen at once, which no pull request can wait for and no night
can spend whole, so the nightly runs it against main's store, observing what
changed, and the weekly runs it whole (`proof-audit.yml`). Each sizes its
shards from its queue's estimates, which come from the `readers` costs, to
stay within the profile's budget a shard (`execution.budget`), with its
heaviest documents observed in pieces ("Documents observed in pieces",
above). From this measure, at four workers a shard before that rescale,
`plan size` gave a whole fresh lane 56 shards,
four rounds of fourteen, none expected past 10,640 seconds: 146 documents
and controls are queued in 294 pieces, each counted at 0.65 of its document
until a run measures the pieces. Past fourteen shards the count is rounded
up to a multiple of fourteen: fourteen run at once, so the lane takes as
many rounds either way, and the same work over a full last round ends
sooner. The measuring run itself was on proof machines
("Running the lane on another machine": sixteen static bins of one queue,
every document whole, 184 workers on 224 vCPUs, each bin two and three
quarter to four and three quarter hours, gated together).

**The pull request lane.** The `no-readers` costs come from the first whole
green run of the lane without the readers over step 6's bases, measured on
2026-11-19 (`measured.at`) on hosted runners of four workers on four vCPUs,
one vCPU a worker: 637 groups (499 documents, 86 controls and 52 package
groups, the surface among them) from 27 worker sessions, 5,930 box-seconds
(about 23,700 worker-seconds), the median document 6.1 box-seconds, about 24
seconds on one worker. Before it, run 41631814297 (dispatched with
`proof_fresh`) measured 546 groups at 4,897 box-seconds on thirteen shards.
When the readers came to the lane, one run of the whole lane
without them on a 32-vCPU proof machine at 32 workers, one vCPU a worker as
on a CI shard, every group observed afresh, took 16,076 worker-seconds over
452 groups. Main's lane before the readers, run the same way on
the same machine, took 12,589 worker-seconds (its own `proof/timings.json`
held 1,941 box-seconds, measured on hosted runs that read the store): of the
22% more, most is two servers each worker started once, HQ's own
Elasticsearch (about 32 seconds at that density, in its first unit) and the
Formplayer that answered HQ's form validation (about 24, in its first build);
the rest is proof 4's editor pages on more states and the documents and
package tests added since. The validation Formplayer is now one a server,
started while HQ boots (`proof/formplayer/shared.py`): on four vCPUs with
four workers, as a CI shard runs, that took 45 worker-seconds off sixteen
documents, about 11 seconds off each worker's first build. A group runs
on one worker, so the packages whose tests took longer than a shard can
hold whole run as several groups (`proof.checks.sharding.SPLIT`), and a
module whose tests share one costly parameter runs as a group for each value
of it (`SPLIT_BY_PARAMETER`). `proof/matrix/test_retained.py`, which authors
every base in HQ and makes and reads each variant of it, took about 1,140
seconds on one worker whole (three slice runs measured 1,130 to 1,142), and
runs as one group a base (`proof/matrix/test_retained.py[<base>]`, the bases
of `proof/matrix/bases.json`): its three tests share one authoring of a base,
so it is split by base and never by test. The `no-readers` profile measures
each base's group: `hq-questions`, a quarter of the variants, is the longest
group of the lane at 125.6 box-seconds (about 500 seconds on one worker),
then `hq-search` at 116.3 and `proof/lane/test_forkserver.py` at 90.8. The
`readers` profile holds no measure of the module, so there each base is
counted at the longest measured package group until a run with the readers
measures it, which oversizes the nightly and undersizes nothing. The longest
group a lane runs is the least its shard can take.

A shard's fixed cost, from the hosted run 38152876104: about 75 seconds from
the job's start to the pulled image and Postgres (the other setup overlaps
it), about 20 to start the lane (Postgres, HQ's boot, its template, the Core
runner's classes, the warm-up) and collect, each worker's own Elasticsearch
and its first build's wait on the shard's validation Formplayer (about 45),
and 6 to upload, beside 45 for the gate after the shards. GitHub's limit of
about twenty jobs at once across CI, which the test, smoke and build jobs hold
for their first three to four minutes, starts most shards one to four minutes
late, in no fixed order (run 38081646423 started its ten shards from 44 to
205 seconds, and later shards wait for the test and smoke jobs to end). The
`no-readers` execution records those as its `slots` (when each runner frees
for a shard, none earlier than 110 seconds: the plan waits for the corpus
job, which ends when the main queue is uploaded, 88 and 96 seconds into the
two runs measured, and the plan's ten seconds and each job's few seconds of
start follow) and its
`fixed` and `gate` costs, which the planner models a lane's end from
(`python3 -m proof.lane.plan`): a lane of N shards is expected to end when
its N-th slot opens, every shard charged that late start, plus the fixed
cost, the longest span and the gate.

Every shard bins the queues alike (`proof.checks.sharding.static_bins`:
heaviest block first, each to the least loaded bin), the main queue's bins
starting from the early queue's loads so no shard holds the heaviest block of
both; each block runs on exactly one shard, which the gate holds. A shard's
expected span is its bin's box-seconds, or the longest group in it on one
worker (its box-seconds times four) when that is longer; a group that
follows pieces counts with its longest piece. For the lanes with the
readers, `plan size` refuses a group that alone is expected past a shard's
budget, naming it (a piece, by its name), so the planning step fails loudly
instead of starting a shard that would run out its six hours.
When a lane needs more shards than fit in one GitHub matrix, its reusable
workflow runs batches serially, with up to fourteen shards running at once.
Each full batch has 252 shards, a whole number of runner rounds below
GitHub's 256-job matrix limit. All batches use the same global shard
numbers and total. The verdict and store use that total to account for
all shard outputs, even when a batch fails.

More shards end the work sooner and start later, so some count ends soonest.
`plan fit` takes the fewest shards (up to `execution.shards`) whose expected
end is within fifteen seconds of that soonest end
(`FIT_TOLERANCE_SECONDS`): a small queue does not take runners it does not
need, and a large one takes what shortens it. It chooses nothing else. Every
group the queues hold runs, the gate holds every one of them, and a lane that
takes longer than modelled takes longer; nothing is dropped, sampled or put
off to make a time. Each shard's deadline is twice what the plan expects the
longest to take from its own start, never under twenty minutes: it ends a
shard that is stuck, and a shard it ends fails the lane.

What a pull request runs is what its changes leave out of main's store, which
the nightly fills with both profiles, and the audit sample (four documents or
so, observed afresh on every run to hold the store to its keys). The
expected ends below are the model's: `plan fit` over the queues the queue
builder's own code makes for each change, from the corpus of run
41631814297's commit (430 documents, 86 controls, 30 package groups: 546
groups, 4,897 box-seconds whole) and `proof/timings.json` as it then stood,
with a store taken to hold everything the change's keys do not move, over two
audit seeds and, for the rows of documents, ten draws of them. Only the last
row has been measured on hosted runners. Over the profile as it now stands
(637 groups, 5,930 box-seconds) the plan's model of a whole fresh lane, each
group binned on its own, is twelve shards ending at about 955 seconds, 15.9
minutes, its longest shard bounded by `hq-questions`' 503; and a lane of the
audit sample alone ends at about 320 to 460 seconds on one shard, by which four
documents it draws. The middle rows have not been modelled again over it. At an earlier commit, of 456 groups, pull request run 38425969767
observed every group afresh on fourteen shards, each of which ran its blocks
to the end, and its gate's job, which judged all 5,226 items (one of them, a
test of the lane's own, failed), ended 755 seconds after the workflow
started, 12 minutes 40 seconds after the pull request was opened, where the
model then expected 771. Over the corpus of 392 documents an earlier commit
held, run 39403685632 (dispatched with `proof_fresh`) observed all 508 groups
afresh on fifteen shards, and its
gate's job, which judged all 6,343 items with none failing, ended 3,967
seconds after the workflow started, where the model then expected 764 for fifteen
shards. The runners were held by other runs: its corpus job started 524
seconds in and its shards from 1,672 to 3,650 seconds, past every slot the
model counts, while each shard's job took 281 to 457 seconds, where the
model then expected the longest to take 428 (its fixed cost and its span).
At an earlier commit, over 398 documents, run 40287062122 (dispatched with
`proof_fresh`) observed all 514 groups afresh on fourteen shards, and its
gate's job, which judged all 6,428 items with none failing, ended 926
seconds after the workflow started, where its plan then expected 786. At
that commit, run 41631814297 (dispatched with `proof_fresh`, the run the
`no-readers` costs come from) observed all 546 groups afresh on thirteen
shards, the count its plan chose over the previous profile, and its gate's
job, which judged all 6,815 items with none failing, ended 1,511 seconds
after the workflow started, where that plan expected 823. The runners were
held by the pull request's own run, started six seconds before it: its
corpus job started 209 seconds in and ended at 419, its plan started at
711, and its shards started from 732 to 965 seconds, past every slot the
model counts, while each shard's job took 338 to 571 seconds. Over the
profile that run refreshed the model expected 840 for thirteen shards, the
longest shard taking 527 (its fixed cost and its span). The other rows are the
model's alone, and the table is that profile's.

| The change | Groups that run | Shards | Expected end |
| --- | --- | --- | --- |
| Nothing the lane reads (most of Nova) | 4, the audit sample | 1 | 5.6 to 5.7 min (338 to 344 s) |
| Nova's emission in 10 documents | 24 to 37: those, the audit sample and the 11 to 23 package groups whose keys name them (the 10 that read every document among them) | 2 | 11.2 min (672 s) |
| 40 documents | 59 to 70, 16 to 26 of them package groups | 2 or 3 | 11.2 to 11.3 min (672 to 680 s) |
| 100 documents | 126 to 130, 23 to 26 of them package groups | 3 or 4 | 12.1 to 12.9 min (726 to 771 s) |
| A harness file no document's key names (`proof/README.md`, `proof/native`, `proof/views`) | 34: every package group and the audit sample | 2 | 11.2 min (672 s) |
| A test module outside the checks and the rules (`proof/lane/test_plan.py`, any `proof/hq`, `proof/store` or reader test) | 34: every package group and the audit sample | 2 | 11.2 min (672 s) |
| A judge's file (`proof/checks/**`, `proof/rules/**`, a register, the surface), or HQ's branch proof | all 546, the documents and controls judged from their stored records | 3 | 12.2 min (734 s) |
| The observation's code (a module of `proof/observe`, `proof/hq`, `proof/lane`, `proof/store`, `proof/editors` or a reader's package that is not a test), the image, or most documents | all 546, observed afresh | 13 | 14.0 min (840 s) |

A test module is no part of the observation ("The evidence store and its
audits"), so an edit to one runs the package groups and leaves every
document cached; an edit to a module the observation runs is the last row.
An emission change in Nova re-emits most documents, so the last row is a
common case and not a rare one.

The pin pull request is prewarmed in the pull request lane's profile
(`upstream-pins.yml`), so its CI reads its records like any other pull
request's.

Scheduled lanes fetch their queues, shard outputs and verdicts by exact
artifact name. The run-wide GitHub listing can omit older files once
checkpoint uploads fill its limit.

## Changing a pin

`proof/pins.json` names the commit of each upstream the harness uses
(commcare-hq, commcare-core, commcare-android, commcare-connect, formplayer),
and `proof/image.lock` the image built from them, with the pins it was built
from. CI's `quality` job fails while the two disagree
(`scripts/ci/check-proof-image-lock.mjs`). Formplayer runs the Core it
vendors, the commit its own tree records for `libs/commcare`, whatever the
Core pin is: the runner announces both, and where they differ the Core
runner and Formplayer run two Cores, so a difference between their sessions
may be Core's own. Connect's source is fetched at its pin when a proof runs,
and the image's Connect virtualenv is built from that pin's lock, so moving
Connect's pin rebuilds the image like any other
(`proof/connect/test_runtime.py` holds the two to one commit).

The Android reader's runtime is no part of the image. It is built from the
commcare-android and commcare-core pins and `proof/android/toolchain.json` by
the first CI run that finds none kept under their digest, so moving either
pin (or the toolchain) builds a new runtime, and the reader's fingerprint
names all three, so every archive is read again with it. Where a new
commcare-android asks for another Gradle, another compile SDK or another
Robolectric Android runtime, the build stops and names what to move in the
toolchain.

A pin move can change what HQ answers the reads Nova's publish tests are
served (`proof/hq-reads/`) and what HQ makes of the bases (`proof/hq-apps/`),
and `proof/hq/test_retained_reads.py`, `proof/editors/test_retained_reads.py`
and `proof/matrix/test_retained.py` fail on any byte it changes, each writing
what HQ made under its block's output first. The weekly pin pull request
regenerates both trees itself (`python3 -m proof.matrix.adopt`, below); a pin
moved by hand runs the same command over every output of the failing run, and
its review reads the diff and the adopt report (`--report`: each base whose
stored app, answers or reading changed).

### The weekly pin pull request

Upstream changes reach Nova as one pull request a week, alongside the weekly
dependency upgrades. The schedule runs `upstream-pins.yml` on main. A manual
run also takes main and reports an error if another ref is selected.

1. **Plan** (`node proof/upstream/pins.mjs plan`) reads each upstream's
   default-branch head. When none differs from the pins, or the open pin pull
   request already carries exactly these heads, it does nothing. Otherwise it
   commits the new pins to the branch `upstream/pins`, one commit on top of
   the main commit that triggered the workflow, replacing last week's. Every
   job builds and runs code from that main commit. It checks that the pin
   commit has that sole parent and changes only the upstream commit SHAs in
   `proof/pins.json`, then applies that file. Image tags and build labels name
   the exact candidate commit.
2. **Image**: `proof-image.yml` builds the image at those pins.
3. **Surface**: the surface is extracted in the new image.
   **Retained**: beside it, the corpus is emitted with its native products
   (so the run and the adopt report read the one reader bundle it carries),
   the tests that write what HQ answers and makes run in the new image
   whatever their verdict, as one run on one machine, whose one output is
   every output of that run, and what they wrote is adopted from it
   (`python3 -m proof.matrix.adopt`, which `proof/ci/__tests__/laneWorkflow.test.ts`
   holds to the outputs the job's runs write) and carried as the artifact
   `upstream-retained` (`python3 -m proof.matrix.place pack`), which each
   later job of the run puts in place beside the candidate's surface
   (`python3 -m proof.matrix.place unpack`, through the retained layout). The
   surface and the run's output are uploaded only once `proof/run.mjs` has
   read the one and sealed the other.
4. **Prewarm**: the whole lane runs fresh on the candidate image over the tree
   the pull request will carry, in the pull request lane's profile (without
   the readers), and saves what it observed as main's store for that image,
   so the pull request's own CI reads its records. After it the lane runs
   with every reader on the candidate, compared with main's store, and a
   reader that does not hold on the new pins fails the run: the readers'
   verdict on new pins is there before a person merges them, as the nightly's
   is after. Its planner sets the duration on up to fourteen runners ("When the
   scheduled lanes run"), and the pull request waits only for the prewarm.
5. **Report** (`pins.mjs report`) adds the image lock and the regenerated
   surface to the one commit, with the retained trees where the retained job
   made them (never without the lock, since the trees answer the new image,
   and the description carries the adopt report or names the job that
   failed). This job holds the write token, so it reads both artifacts as
   data with the code in a separate checkout of the planned main commit. A
   pin branch that moved since planning stops the report. It reads the surface
   without following a link, checks its size and JSON items, and compares its
   recorded upstream commits to the plan's pins. It requires both retained trees
   and their report before replacing either, reads all three through the retained
   layout, and accepts only adopt's own sentences in the report. An artifact it refuses is
   handled as its job failing (main's trees, or the pins alone), the
   description says which was refused and never what the artifact named, and
   the job ends red. It opens the pull request or updates the open one,
   and requests review. GitHub holds CI on a pull request the workflow's own
   token opened: it starts when a person approves its run on the pull request
   or updates the branch, and a run dispatched on the branch would not stand
   in for it, because the held run hides its checks. Its description
   states the run's date and outcome and classifies every surface item the new
   pins add (refused wherever an app uses it until an entry names it), remove
   or change (each with the entries that name it and their dispositions). When
   the image or the surface failed, it commits the new pins alone and names
   the failed step, so CI on the pull request is red: HQ changed something the
   harness depends on.

A fixed entry has no document to fall back on, and its path can hold
upstream text (a Vellum message, an HQ function's name, a Java frame), so a
pin move can break one. The prewarm, and the lane with every reader beside
it, observe every control fresh, so the repair surfaces there and is
committed to the same branch before it merges, as rule 8 of "Fixed defects"
gives it: re-pathed from the control's evidence where the same symptom shows
at a new path, deleted with its citation where upstream changed the
behavior. A member of `HQ_OWN_REPORTS` whose reader no longer makes its
report at the new pin fails its proof, and leaves the set on the same
branch.

There is only ever one such pull request, and a week with nothing new leaves
it as it is, with a stale date. The work a change needs (an entry for a new
item, a register entry for a newly visible defect, a seam HQ's refactor moved)
is committed to the same branch before it merges; merging it moves the pins.
The workflow never merges.

### Moving a pin by hand

Edit `proof/pins.json` on a branch, run the "Proof image" workflow on that
branch, record the slim image's digest it prints in `proof/image.lock` with
the pins, regenerate the surface in that image
(`PROOF_IMAGE=<the digest reference> npm run surface`), and commit all three
together. Where the retained trees move too, adopt them from every output
of the failing run (`python3 -m proof.matrix.adopt <output>... --report
--corpus <a corpus made on your machine>`), which reads each output through
the retained layout and runs nothing the container wrote.

### Changing the image recipe

A change under `proof/image/` builds the same way: run the "Proof image"
workflow on the branch and record its digest in `proof/image.lock`. The image
the lock records changes only when its inputs do; the workflow's weekly build
proves the recipe still builds and that its variants observe alike.

The lock names the built image and the pins it was built from, and nothing
holds it to the recipe's own files (CI holds its pins to `proof/pins.json`,
`scripts/ci/check-proof-image-lock.mjs`, and the store's `image` fingerprint
is its digest), so a change under `proof/image/` that leaves what the image
holds byte for byte the same needs no new image, which is shown by running
the changed step in the pinned image as the Dockerfile runs it, comparing
every file it writes with the one the image already holds, and saying in the
commit what was run and compared.

## Step 1's decisions

The harness is step 1 of the HQ round trip
(`docs/research/2026-09-26-hq-round-trip/`). Its decisions endure as the lane's
contract, and code cites them by number ("decision 12", "plan decision 19");
each is stated here as it is built.

1. **The harness lives in `proof/`**: the pins, the image recipe, the HQ, Core
   and editor drivers, the checks, the corpus definitions and the registers.
   The native proofs moved into it, so Nova has one native-proof harness.
2. **One pins file**, `proof/pins.json`, names each upstream's commit:
   commcare-hq, commcare-core, commcare-android (its parsers, widgets and
   installers feed the surface) and commcare-connect (the Connect proof reads
   its extractors). Vellum is HQ's vendored build, held to the research's
   Vellum pin by the image's self-test. Formplayer was not pinned while the
   lane ran none of it; it is the fifth pin now that its application runs
   ("The Formplayer runner"), and it answers the form validation HQ's
   build asks Formplayer for. Changing a
   pin is a pull request that rebuilds the image and regenerates the surface.
3. **One harness image**, public at
   `ghcr.io/voidcraft-labs/commcare-nova-proof`, built for linux/amd64 and
   linux/arm64, holding only public, licensed upstream sources and the
   harness's own code ("Building the image"). Nova's checkout is mounted at
   run time, with its Linux `node_modules` in a volume keyed by
   `package-lock.json`. Connect's source is never in the image; the
   interpreter, virtualenv and services it runs on are.
4. **The image is rebuilt only when its inputs change**, by `proof-image.yml`,
   and `proof/image.lock` records its digest with the pins it was built from;
   CI's `quality` job fails while they differ from `proof/pins.json`.
5. **The manifest lives in `lib/commcare/surface/`**, inside the CommCare
   boundary, as a generated surface and authored entries
   (`lib/commcare/CLAUDE.md`, "The surface manifest"). It is the living record
   of every disposition; the research's inventory stays its evidence.
6. **An entry names what it covers by surface key**, `<family>:<name>`, with a
   value class where the inventory splits one item by value.
7. **A surface item no entry names is refused wherever an app uses it.**
8. **Gates are their own entry kind**, and a flag HQ reads while building a
   Nova export must have a gate entry.
9. **The flag probe reads each flag's identity from its gate entry** and keeps
   its behavior: which flags it checks, and for which content, stay in
   `projectSpaceCompatibilityProbePlan`.
10. **pytest orchestrates the checks** inside the image and owns the session's
    services (the Core runner, the editor driver), joined at teardown; a
    service that fails to start fails every check that needs it, and nothing
    is skipped. Core's native JUnit classes run through Core's own Gradle
    build. One fork server per job boots HQ once and forks the workers.
11. **The checks run on every pull request**, in their own CI lane, sharded,
    in parallel with the existing jobs, sharing the workflow's five-minute
    target; only the fuzz sample scales with the budget. The shard count is
    chosen from three hosted runs per candidate, counting the image pull, and
    the fixed floor (the producer and targeted documents, the editor runs,
    the Core JUnit suite) is measured first. Where the floor cannot fit the
    target at the concurrency the repository's runners allow, the pull request
    that sets the lane's shape records those measurements and the person sets
    the lane's target before it merges. Once every reader joined, the person
    set it: the pull request lane runs without the readers and runs every
    group its change invalidates, with no cap on its time (about six minutes
    with nothing changed to about fourteen with every group fresh, as
    modelled), and the nightly and weekly runs hold the lane with the readers
    ("The lane in CI", "Timings and what the lane is expected to take").
12. **A known defect is a strict register entry, not a skipped test** ("The
    registers"). A fixed one stays a strict entry, in the fixed-defect
    register, held on its control.
13. **Accepted identity moves are a register too**,
    `proof/identity-moves.json`.
14. **The harness publishes the way Nova publishes** ("A, B and B-edit"), into
    a real Postgres and an in-memory Couch, so HQ's import and save paths run
    whole. A first publish is a shell create and the update that fills it, as
    Nova's is, and a control retained before that keeps its legacy layout, one
    import, which the lane replays as it was captured.
15. **Two builds of one document are compared as well as two publishes**:
    proof 3 compares Nova's local `.ccz` with HQ's build, and proof 1 two
    local exports of one document.
16. **Absolute checks, where both sides of a comparison are wrong**: the bar
    and the intent checks, with expected values read from the document, and
    value-level checks only on targeted documents.
17. **HQ's feature-matrix apps belong to step 6**, whose reader is their first
    consumer. Step 6 holds them as bases and variants (`proof/matrix`,
    `proof/hq-apps/`).
18. **Android is run, and judged.** The decision was that Android be cited
    and not run; it no longer stands. CommCare Android's own code is handed
    every state the lane serves, beside HQ's live unit in each shard, its
    network answered by HQ's own views, and proofs 1, 3 and 4 judge what it
    did and hold it to the register ("Android in the unit"). What a defect
    does on a device is an entry, with a document and a control, never a
    citation of Android's source.
19. **A check runs only against a target Nova's publish accepts.**

These were settled while the lane was built, and stand where the plan's first
text said otherwise: HQ's database is a clone of the schema HQ's own
migrations create, not a list of models; Elasticsearch is HQ's own server at
HQ's version, its indexes written by HQ's own code and held to each unit's
marks; app-manager pages render through
HQ's own page views (`view_generic`), their JavaScript bundled at image build
time with an esbuild configuration derived from HQ's webpack configuration;
`DEBUG` stays on, with only its speed effects as seams, and a view's
exception is answered by HQ's own handlers, never Django's DEBUG pages;
HQ's soft assertions are noted as production notes them and kept as
evidence; every input is deterministic from a content key; observations are
reused only under exact keys, with audits; proof 4 saves every section and
form over B, each in a fork of its own; the warm Vellum host follows
Vellum's own tests; sensitivity runs under both the minimum and the maximum
configuration; proof 5's footprint also
holds what `proof/corpus/footprint.ts` lists beyond the reference index's
readers (among them the readers and writers of an edited case type or
property; the owner of an edited translation, and a case property's readers
for a unit its option owns; every module and form and the app's own record for
a language-catalog or Connect-type edit; the modules holding an edited form;
the module a case list registration form is lowered into, and its host
module) and every entity whose wire Nova derives from what the batch edits;
the lane's shards run on amd64, where Android runs beside HQ; the input of
the defect rows "12, same-type child" and "20, CommTrack" was once said to
come from no Nova document, and both are rows again ("The defect rows":
`targeted-same-type-child` holds the first, and from step 2 Nova's gate
refuses the second's read, which "Claims held outside a document's checks"
names the test of); the `hq-api` family
records each view's decorators
with their arguments and the module constants a view returns; and the weekly
pin pull request is opened with the workflow's own token, and the workflow
never merges.

Code also cites the plan's work items by number: 3 is the Core runner, 4 the
editor driver, 7 the manifest entries, 10 the corpus ("The corpus"), 11 the
checks ("What the lane proves"), and 12 the defect rows ("The registers").


### Lookup names on worker platforms

The form reader and suite conditions resolve table and column names against their real workers. The
pinned Core lexer decides names one UTF-16 unit at a time. The complete JDK 17 range list has
2,792 initial units. Android API 23 has 2,252, all present on Android APIs 29 and 35. All four
runtimes add the same 372 continuation-only units. The evidence index records each complete range
list’s digest, the Core revision, the three system images and their fingerprints
(`proof/android/lookup_names/runtimes.json`). The API 23 probe also reads the complete
binding paths HQ generates for Basic child case connections. It takes
`child.home` and `Ωhome`. It rejects `აhome`, `AⅣhome`, and `中home` even though
all can name XML elements. The installed Android reader separately observes
`child.home`, `Ωhome`, `აhome` and `AⅣhome` producing the correct local and
received HQ connections on its runtime. Formplayer fails to open each of the
non-ASCII cases. These tests distinguish the Android support floor, installed
Android behavior and the Web Apps form-instance boundary.

Run the probe on the same clean Core checkout as `proof/pins.json`, with JDK 17 as `JAVA_HOME`
and Core’s Guava 31.1-jre jar in the Gradle cache or passed with `--guava`:

```sh
python3 proof/android/lookup_names/probe.py ../commcare-core --output /tmp/lookup-names-jdk.json
python3 proof/android/lookup_names/probe.py ../commcare-core --avd nova_decode_api23 --output /tmp/lookup-names-api23.json
```

Repeat the second command for API 29 and API 35, one device at a time. The probe builds the same
lexer once per run, records every native range and checks it against Nova’s supported ranges. The
minimum Android and JVM runs require exact agreement. Later Android versions must retain every
minimum-version name. Each known fingerprint must reproduce its full recorded digest.

The Android Preview workflow exercises the installed parser on APIs 23, 29
and 35. Select `nativeCaseNames`, `nativeCasePropertyNames` and
`nativeNewerCaseNames` together. The receipts include the connection bind,
case update, preload and direct calculation on each version. For example,
the Georgian letter in `aაprobe` prevents a case property bind and preload
on API 23. Both open on APIs 29 and 35. A property such as `a名字` still
fails on all three. Android admission continues to require the API 23
alphabet. A Web Apps declaration uses its own runtime's grammar.

The HQ-authored `hq-lookup-names` app selects original values from both a dotted and a Unicode
table. Its form condition reads the first matching zone’s dotted column next to a digit. Two variants change that
single condition to a column where HQ interpolates the period or a table whose quoted instance
id the suite omits. A third keeps the full column projection over every matching row, the form-condition capability
tracked by `forms-and-case-writes/form-filter-outside-predicate-parent-host-user-usercase-reads`. A comparison over
all matching rows can succeed when the first row fails. The native HQ checks in `test_hq_interpolation.py` and
`test_lookup_workbook.py` exercise the suite declaration builder, actual case-filter interpolation
and HQ’s table-name validator on Unicode range boundaries. Retained row filenames use lowercase
ASCII where possible. Every other tag is recorded as its exact sequence of Unicode scalars, so
case folding and Unicode normalization by a host filesystem cannot change a spelling.
