# proof: the proof harness

The proof lane holds every Nova export to CommCare's own code at pinned
upstream commits: HQ's import, build, case processing, editors, receiver,
restore and Connect repeater, CommCare Core's runtime, Formplayer's
application, HQ's Web Apps client, CommCare Android's own app and CommCare
Connect's own server, over a reproducible corpus of Nova's documents and of
apps HQ's own pages and models made. Every pull request runs it
without the readers (`PROOF_READERS=0`, `proof/lane/readers.py`: HQ and Core
whole, no state served to Formplayer, the client, a device or Connect), and
still holds every reader test to the fixtures and corpus files its source
names (`proof/lane/static_reads.py`), so a test it deselects cannot wait for
the night to meet a fixture its package lacks or a file its document does not
hold; each
scheduled night runs it with every reader over what changed since main's last
store snapshot, and each week runs it whole and fresh, which is what proves the
store's keys; a scheduled failure of either opens an issue.
`proof/README.md` says what it proves, how to run it and read a failure, how
to add a document, a targeted document, a spelling rule, a register entry and
its control, how a fixed defect's control keeps running, and how a pin
changes. These are the rules every change to the
harness keeps, each with its reason.

- **HQ's real code produces every observation.** The lane's claims are about
  what HQ and Core do, so a stand-in proves only the stand-in. HQ runs its own
  views, decorators, templates and models over a real Postgres (HQ's own
  migrated schema) and its own in-memory Couch; the seams answer only what HQ
  reads from outside its state (flags, privileges, project settings, the
  previous build, resource overrides), each recorded, and every other read
  is HQ's. Elasticsearch is HQ's own server at HQ's version, one a worker,
  its indexes written only by HQ's own code (a user's save, and the
  Elasticsearch processors of HQ's own pillows over every change the unit
  records) and held to each unit's marks as Postgres is
  (`proof/hq/elasticsearch.py`); HQ's client is refused outside a unit and on
  an index the lane keeps nothing in, never answered by the harness. The form validation HQ asks Formplayer for is
  answered by Formplayer's own application, sent the request HQ wrote
  (`proof/hq/seams.py::formplayer_validation`); a lane server starts one such Formplayer for all its workers
  (`proof/formplayer/shared.py`), which holds only because Formplayer's validation keeps no state between
  requests: a seam that made it keep any would need a Formplayer a worker again. A speed seam computes exactly
  what HQ computes and can be switched off to compare (`PROOF_HQ_SPEED=0`). `DEBUG` stays on, since HQ branches on
  it in what it does, but a view's exception is answered by HQ's own handlers (`handler500`, `handler404`, `handler400`), never Django's DEBUG pages
  (which formats every frame local and prints per-process addresses); HQ's soft assertions are noted as production
  notes them, never raised, and each one is evidence. A view or Couch query the harness does not answer raises
  rather than returning empty.
- **Formplayer runs whole, and HQ answers it with its own views.** A claim
  about Formplayer or Web Apps' server side is observed on Formplayer's own
  application (`proof/formplayer`), started by its own `main` on its boot
  jar's classes, its own Postgres schema and a real Redis, never on Core
  alone and never on a controller taken out of its filters and aspects. HQ's
  address is the runner's peer, and each request Formplayer makes of HQ is
  answered by the view HQ's URLconf names, behind HQ's own middleware, over
  the unit's state (`proof/formplayer/hq.py`): a worker HQ made, the
  document's cases saved through HQ's receiver, a build HQ released. The
  worker's user case starts at the date the case database supplies: HQ creates it
  synchronously inside its worker save, so only that setup call uses the supplied
  clock (`proof/formplayer/hq.py::create_worker`), also in the unseeded audit.
  Its entropy and every subsequent operation keep the audit's chosen mode;
  later user-case timestamps remain observed and compared.
  A request no view answers is HQ's 404; a harness refusal ends the
  observation. Never answer one of Formplayer's requests with a function
  called on HQ's behalf, a restore written beside HQ, or a submission
  acknowledged without being processed, in the packages' own tests as in
  the lane's records (`proof/formplayer/apps.py::served`). What HQ lacks
  here is named where it
  is answered, and stays that narrow: Nova's local archive, which HQ does
  not hold and Formplayer is handed as bytes. The worker signs in through
  HQ's own sign-in form (`proof/formplayer/hq.py::sign_in`), as every
  person the lane signs in does. HQ's locks are real (HQ shares
  Formplayer's Redis, as production does, and relies on it), and what HQ
  runs when a transaction commits runs where the commit would
  (`Unit.committing`). Each run of a walk is a fork of the unit, so no run
  reads what another's submission left; start each run as a worker who
  cleared their data, and give each runner its own database and Redis.
- **The accepted seams are these five, each for its reason; a new one is a
  claim to justify here.**
  - *A restore hands a worker's cases, and HQ's lookup table and level
    resources list a project space's tables and levels, in id order*
    (`proof/formplayer/hq.py::cases_in_id_order`,
    `proof/hq/operations.py::lookup_tables_in_id_order`,
    `location_types_in_id_order`). HQ asks its database for no order
    (`livequery.py::batch_cases`, `LookupTableManager.by_domain`,
    `LocationTypeResource`'s unordered queryset), so the order is whatever Postgres
    returns, which follows what earlier units wrote and rolled back in the
    worker's database, and every fixed order is one production can give;
    the lane needs one for its records to be byte-identical. What a device
    shows is not the restore's order where it matters: HQ's build gives an
    unsorted list a default sort on its first column, and Nova reads the
    table list by id and tag and the levels by code.
  - *An app made in HQ holds the lane's own media files*
    (`proof/matrix/media.py::stand_in`). HQ fetches a template app's media
    from addresses the lane does not reach, and attaches whatever it
    fetched; the lane attaches a file of the same kind at each path with the
    same calls (`load_app_from_slug`'s, `proof/matrix/bases/_pages.py`), and
    the bases that put media in through HQ's own uploaders (`hq-media`, with
    its videos, `hq-menus`' picture and `hq-kept-settings`' logos) send the
    same stand-ins. What a picture, a sound or a video shows is no claim the
    lane makes; where it sits, what kind it is and that Nova keeps it there
    are, and `proof/matrix/stand-ins.json` holds each stand-in to HQ's own
    classification (`test_media.py`) and to Nova's judge of a file
    (`proof/matrix/__tests__/standIns.test.ts`).
  - *A page's repeating timers of 10 s or more are held*
    (`proof/editors/driver/steps/page/polls.js`), and so is Elasticsearch's
    own refresh timer (`proof/hq/elasticsearch.py`, each written index
    refreshed as its operation or request ends). Holding them models a
    person who saves within 20 s and a pillow that has caught up before the
    next request, both real; what a poll or a timer does once it fires is
    not a claim the lane makes.
  - *Connect's opportunity, worker, payment unit and claim rows are made
    with Connect's own factories* (`proof/connect/driver.py`). They are
    setup state, like the seeded cases a worker starts with, not anything
    Nova exports; what Connect does with what HQ forwards is Connect's own
    code.
  - *Connect's source is fetched at run time at its pin*
    (`proof/connect/checkout.py`). It works, and keeps a repository that
    carries no license out of a public image; its environment is built from
    its own lock in the image.
- **The harness's own settings are these six, each for its reason; a new
  one is a claim to justify here.** None changes what HQ, Formplayer or the
  client decide of a Nova export; each takes away something of the
  machine a run happens on.
  - *Elasticsearch's disk watermarks are off* (`proof/hq/elasticsearch.py`).
    They measure the host's whole volume, and past the flood stage the
    server makes every index read-only, so a lane on a fuller runner would
    read differently: no result may depend on how full a runner's disk is.
  - *HQ's ordinary Elasticsearch timeout is its deployment default*
    (`proof/hq/boot.py` reads HQ's `settings.ES_SEARCH_TIMEOUT` before
    constructing clients), not `testsettings`' five-second shortcut.
    The lane indexes through real services beside the readers; a unit-test
    fail-fast setting must not reject work the normal deployment allows.
    The export client's longer timeout stays intact. A transport failure
    still fails the check and retains the server logs under
    `elasticsearch-failures/` before session teardown removes them.
  - *Postgres takes 125 clients a worker, and never fewer than 500*
    (`proof/compose.yaml`, set by `proof/run.mjs` from the worker count).
    Each worker holds HQ's connections and a pool for every Formplayer it
    runs, and the default of 100 ran out, as a fixed 500 did for a box of
    forty-eight workers; how many connections a machine allows is no claim
    about an export.
  - *HQ names a map layer with a placeholder token*
    (`proof/hq/localsettings.py::MAPBOX_ACCESS_TOKEN`). The client draws no
    map, and takes no answer to a location question, without one
    (`entries.js::GeoPointEntry`), and its address search reads the token's
    public payload before it draws (`entries.js::AddressEntry`), so the
    token has a public token's shape around a synthetic payload; production
    names one. The token is no credential, and the provider's hosts are ones
    the browser does not reach, so the map is drawn without its pictures and
    moves and answers the same.
  - *A step waits for the client's own timers under a second*
    (`proof/editors/driver/steps/page/timers.js`). A worker acts once the
    page has settled (an answer's throttle, a dialog's transition), and a
    step that went on while one was set read the client mid-reaction. The
    client's progress bar's own timers (nprogress's trickle, which re-arms
    itself while the bar shows, and its fade) are not waited for: a
    lifetime a worker watches, as a notification's fade is, which changes
    nothing but the bar.
  - *A page's repeating timers of 10 s or more are held*, the accepted seam
    above: a person who saves within 20 s.
- **Web Apps is HQ's own client, clicked and read.** A claim about what a
  worker sees in Web Apps is observed on HQ's client itself
  (`proof/webapps`): HQ's `FormplayerMain` page, the bundle built from HQ's
  entry, HQ's own compiled stylesheets, and Formplayer's own answers to the
  client's own requests, over a build HQ released in a project space that
  has Web Apps (every configuration of a document that declares Web Apps
  grants it, `proof/checks/configurations.py::_needs_cloudcare`), on a desktop,
  on a phone and in App Preview: HQ's `PreviewAppView` page at the size of
  the builder's frame, for the project space's admin, who logs in as the
  worker through the client's own Log in as, which HQ draws only where the
  plan has Log In As, so App Preview's runs alone state that it has
  (`proof/hq/seams.py::also_granted`, as Connect's Data Forwarding is
  stated). Where the build omits breadcrumbs, its menu offers no language
  switch. The worker opens the app with their HQ account's Language setting
  and the admin uses App Preview's Settings before Start. The native replay
  verifies the first navigation's locale in both cases. Never copy a
  client function into a test or call the client's code from a step: a step
  clicks what a worker clicks, gives what a worker gives through the
  browser itself (a file chosen in the file chooser, a stroke of the
  pointer on a signature pad or a map: the driver's `files` and `draw`
  steps), or reads the document. Every question a worker can answer, the
  client answers: HQ names a map layer as production does
  (`proof/hq/localsettings.py`), so a location question draws its map and
  is answered by dragging it, though the layer's pictures are on a host the
  browser does not reach. Formplayer's walk submits what the client submits
  (`proof/webapps/observe.py::submitted_alike` holds the two alike): it sends
  the answers the client's own reconciliation sends, chooses an option as the
  client binds it (by its label), and gives a location the place the
  client's map gave, each window's own (`derived_places`), which every
  replay gives again by the same drags. A map's place and drag targets follow
  Formplayer's full field binding and Core's nested repeat occurrence numbers
  across builds. Each state sends its own current question index, including
  when an earlier date-and-time question becomes two controls. The walk sends
  a desktop's window width, so where a phone's or App Preview's search differs
  from it and the client
  sent its own window's width, the run is walked again with that width and
  the search is held to that walk (`walked_in_window`); a difference between
  the two is the harness's to find, never a check to loosen. The client
  reads some things from the app HQ stores and never from the build (the logo,
  `cc-show-incomplete`), so a claim that two builds are alike says nothing
  of them: release the state and read the page. A step waits on what the
  client itself waits on (its route, its own request-in-flight flag, a
  dialog done opening or closing) and on the client's own short timers
  having run (`steps/page/timers.js`: its answer throttle, a dialog's
  transition), never on a time or on the page merely being quiet: the client
  asks Formplayer after timers and animations of its own, and a screen read,
  or a click made, before it got there is a race the record would hold (a
  hosted run once submitted a form before the client's throttled answer, and
  its list showed a case more). A worker acts once the page has finished
  reacting. A computed style means
  something only under HQ's stylesheets; never read one from a page that
  loaded none. The client has a browser of its own (proof 4 shows a saved
  app while the page that saved it is still open), and is shown a state only
  where Formplayer's answers or what HQ's page hands it of the app are not
  its baseline's: the client reads nothing else.
- **A served state is judged like every other observation.** The unit serves
  A, B aligned to A, Nova's local archive, B and each editor save
  (`proof/observe/served.py`), and proofs 3 and 4 compare what Formplayer
  and the client made of them (`proof/checks/served.py`), one
  difference a symptom. A saved state is always the one HQ's own editor page
  saved in proof 4, never an app document written by hand to look saved.
- **Observation is separate from judgment.** The observation partition
  (`proof/observe/partition.py::observes`: `proof/observe`, `proof/hq`,
  `proof/core`, `proof/formplayer`, `proof/webapps`, `proof/connect`,
  `proof/android`,
  `proof/editors` with its driver fingerprinted apart as the browser's,
  `proof/lane`, `proof/store`,
  the comparators, the few checks files it runs, the session's fixtures and
  the gate entries) runs HQ, Core, Formplayer
  and the browsers and writes records; the judges (the rest of `proof/checks`,
  and `proof/rules`) are pure functions of records and import neither HQ nor
  Django. Two judges run one product of Nova's: `proof/checks/proof6.py` and
  `proof/checks/parity.py` run the reader bundle the corpus carries
  (`native/reader/reader.mjs`, and sharp's runtime beside it, each of its
  files held by name, `readerbundle.py::held_runtime`; built by
  `proof/reader/build.mjs` in the corpus job, on the shard's architecture)
  under the image's Node, through
  `proof/checks/readerbundle.py`; the first-publish judge reads the claim log
  parity's judge read (`parity.claim_places_of`). Parity joins an appearance
  attribute once, on the inventory row the lane's own classifier puts its
  whole value in (`proof/checks/appearance_rows.py`, written from the rows'
  predicates and the upstream readers, never from Nova's reader), because the
  inventory sorts an appearance into one row while the manifest check makes a
  use of each token a runtime reads in it; an appearance the classifier does
  not decide is listed in the evidence, and one a retained base exhibits
  fails `test_appearance_rows.py`. A Search calculation shared by Results and
  Details has two physical fields. The saved Search proof checks each field's
  formula, column claim and answer instance on each HQ read
  (`parity.search_detail_uses`, `webapps/test_search_answer_checks.py`).
  A first publish can guard an answer without moving the field, so subtracting
  the prior reading's uses would lose that evidence. The bundle reads its requests file
  and nothing else, and its digest is part of every corpus document's judged
  key (`proof/store/keys.py::judged_under`), so a judgment stands for the
  reader that made it. No other judge runs a product of Nova's while it
  judges (`test_judge_purity.py`); beside those two, only `proof/matrix`
  runs the bundle, to read the bases and their variants
  (`retain.py::run_bundle`), and every package whose tests reach it carries
  the `reader` kind in its stored key (`proof/store/queue.py::PACKAGE_DATA`,
  held by `proof/lane/test_blocks.py`). The bundle is never
  run inside an observation, so a reader change observes no Nova-born
  document again; a base whose reading changes is emitted anew and observed
  again, as an emission change would be. Records and judgments are reused across runs under keys
  fingerprinted by each side's files (`proof/store/fingerprints.py`; the
  observation's fingerprint, `in_observation`, covers the partition and the
  lane's container configuration, `LANE_FILES`), so a judge that ran HQ, or an
  observation that ran code or read a file outside its partition, would make
  that reuse wrong: put code a record depends on in the partition
  (`observes`), and `test_judge_purity.py` and the store's read guard hold the
  rest. A pytest test module (`test_*.py`) is in no observation, so an edit
  to a test observes no document again (on the nightly that would be the
  whole lane with every reader); it stays exact only while nothing the
  observation can import is a test module, which
  `proof/store/test_partition.py` holds from the sources: a module the
  observation can reach never imports a test module (what it needs of one
  moves into a helper beside it). A test module whose items run in
  documents' groups is the judge's (`fingerprints.DOCUMENT_GROUP_TESTS`,
  HQ's branch proof); the same test fails while another collects one
  unnamed. The surface extractor, the spelling rules' proofs and the native
  proofs also run HQ or Core, as package groups keyed by every file of the
  harness.
- **Every HQ, Core and browser input is deterministic from a content key.**
  The ids Nova's exports still draw come from a generator seeded by (corpus
  seed, operation ordinal, configuration); HQ's entropy and clock inside an
  operation come from the unit's key and depth; the browser's clock is fixed
  and its randomness seeded from the run's spec. The store, its audits and
  every byte comparison rest on records being byte-identical run to run, and
  the ordinals keep apart what a regression would mint apart. Never read the
  wall clock or the system's entropy inside an operation, and wait with
  `time.perf_counter` or a C-level wait: `time.monotonic` is frozen there, so
  its timeouts never arrive.
- **An existing fuzz sample keeps its draws.** A generator change that
  repairs an inadmissible value maps the value after its draw, without a
  new random call or a retry: a select's default becomes its first drawn
  option. A new family (the expression family, the advanced family) draws
  a stream of its own, so its draws move no other family's; the expression
  family's plans, applied after the document's draw, leave an absent target
  alone rather than drawing again. Existing document ids and every unrelated draw stay the
  same, so the frozen comparison can identify each deliberate change.
- **A zoned Core class runs in a test JVM of its own, once per zone, never
  in the suite's.** Core reads the JVM's default zone where no installed
  provider reaches (`DateUtils.fractionalDaysSinceEpoch`, and `EPOCH_DATE`,
  built at class load), so a provider swap cannot move it and one JVM proves
  one zone. `proof/native/families.py::ZONED_CLASSES` names each such class
  with its zones; each zone is a Gradle `Test` task with
  `systemProperty('user.timezone', …)` (`GRADLE_OPTS` reaches only Gradle's
  client), and each class's first assertion is its own zone, so a mechanism
  that stops applying fails by name before any value is read. Core's logs
  and reports stay in `native-core/`, beside the `native/` classpath root;
  each task owns its own report directory, never another task's input.
- **The capture moves with publish.** A change to what `publishAppToHq` reads
  or sends changes `proof/corpus/publish.ts` in the same pull request, the
  peer answers a read only with what the HQ side then holds to HQ's own view,
  and retained controls replay the layout they were captured in. That holds
  HQ's save counter too, which a publish binds its baseline to: the capture
  records the peer's counter around each import and media upload, including
  the extra save when an import prunes an unused media mapping. The HQ side
  replays each physical media POST in order, comparing the actual mapped file
  with the submitted ZIP member. An unchanged recorded file is checked by
  path and SHA-256 after import and sends no POST. An import with multiple
  uploads names each body and counter in `mediaBatches`; retained one-body
  sidecars still use `media` and `mediaSaveCounter`. The HQ side
  compares the change in HQ's own counter over the same write
  (`proof/observe/publish.py`, `operations.hold_save_counter`), the facts the
  model rests on held to HQ's views by `proof/hq/test_publish.py`. So does a
  change to the review or the bring-in of changes made in CommCare HQ
  (`lib/deployment/hqChanges`): the capture runs them over the peer where a
  document states `brings-in` or `records` (`bringInOverPeer`), the peer
  stores each content save as HQ's view does (`targetPeer.ts::sourceAfterContentSaves`),
  keeps each upload's files and the app's media map as HQ's uploads leave
  them and serves each file Nova reads, and models HQ's question summary of
  the forms it holds (`hqSummary.ts`), and what the review read is recorded
  beside the republish (`broughtIn`) for the HQ side to hold to HQ's own
  answers after the same saves; a `brings-in` statement names the changes
  of the next publish the review lists (`publishChanges`), and a review that
  lists others fails the capture. A document stating `proceeds` goes through
  with no stop: a stop over it fails the capture, never a review. A
  document stating `brings-in` is written as the document its republish
  sends (`entryWriter.ts::republishedDocument`: its `document.json`, local
  archives and import file), which A after the saves and B both hold, so
  every check holds HQ's states and Nova's archive to one document; and
  where that republish names an id the capture's peer drew in HQ's place,
  the HQ side writes HQ's own in its stead (`observe/publish.py::held_ids`),
  never the reverse.
- **An HQ-authored A is HQ's own.** A base is made by HQ's views, models
  and form builder in `proof/matrix`, retained under `proof/hq-apps/` and
  held to the pin byte for byte (`test_retained.py`); the unit saves it again
  from its stored document (`proof/hq/operations.py::save_authored_app`,
  `Application.from_source` and `save_attachments`) and never through Nova's
  import. Its case database is seeded from A alone (`proof/matrix/seed.py`),
  so a reader that drops something cannot empty both walks. A base that uses
  a project search retains its synthetic active service in `project-searches.json`
  beside the app. HQ recreates the service on the original project space. For
  its ProjectDB provider the lane owns a separate database and domain SQL role,
  pools their real connections before a unit opens, and populates the service's
  visit table with the cases that walk is given. Formplayer's request executes
  through HQ's service, and the worker's submitted instance identifies the case
  they claimed and updated. What a person
  writes about a base (`proof/matrix/hand/`) is written from A's authored
  meaning, never from a reading. A retained base is written only by
  `python3 -m proof.matrix.adopt` over every output of a run, never deleted
  or edited by hand: a base Nova's reading refuses is set aside by the
  emission, the run authors it again and its gate fails until that new copy
  is adopted (`proof/README.md`, "Authoring bases again"). Where a person's
  saves in HQ precede a republish (`brings-in`, `records`), HQ's own answer
  after the same saves is held to what Nova's review read of the capture's
  peer (proof 6's `document@saved`), each file of it named by the bytes HQ
  serves at its path and never by a path the review recorded
  (`laneReading.ts::servedFiles`), so the peer never stands for HQ
  unchecked.
- **A republish after a migration is observed on its witness.** A migration
  that changes the wire or an identity has a targeted witness whose A is the
  retained export from before it (`proof/migrations/<id>/`) and whose B is
  Nova's republish of the migrated document; proof 1 accepts there only the
  identity moves `proof/identity-moves.json` scopes to it, and nowhere else.
  Never widen a move to other documents or write its path by hand: write it
  from the witness's proof 1 evidence.
- **A state made again under a stored part is made by every call of the first
  observation that can write to HQ.** A part the store lacks is observed over
  A or B made again (`proof/observe/unit.py::recreate_a`, `recreate_b`), and
  its bytes are the first observation's only where HQ's state is. HQ writes
  inside some reads: with `USERCASE`, the first read of its case property map
  creates the project space's user field definition. So a build made again
  asks for its identities as the first did and keeps none of the answer
  (`_build`), and `proof/checks/test_record_determinism.py` holds it on a
  document granted the privilege. Before leaving a call out of a state made
  again, read whether HQ can write inside it, and leave out only what cannot.
- **The register is strict, and the spelling rules are a closed set.** Every
  difference a check reports is held by an entry of `known-defects.json` or
  erased by a spelling rule, and every entry must hold some difference no
  other entry holds on its document and still show on its control (step 1's
  decision 12, `proof/README.md`). Two other things a check may accept, each
  a row of a change the changes register (`first-publish-changes.json`,
  `proof/checks/changes.py`) holds for the document: on a document made in HQ
  (`hq-authored`), a change its reading says Nova's first publish makes
  (`first-publish.json`), and only at the places the reading gives it there
  (a form, a node of its data, a menu's or the app's key, a case property;
  `lib/deployment/reading/firstPublishPlaces.ts`), the most exact place
  holding a difference, so `forms-and-settings-rewritten`, the one change
  that stands everywhere, keeps only what no other change's place holds, and
  never a form's whole source, only the part classes a run's evidence writes
  and the register types with the function of Nova's builder that writes each
  again (`firstPublishChanges.ts::RESPELLED_FORM_PARTS`), a slot's expression
  only where both texts are one expression (`:respelled`, a path from
  `current()` only outside a predicate; a bind type only as the
  `xsd:string` every reader reads the node as, `:implied-string`;
  `proof/checks/xpath_tree.py`);
  a difference of proofs 2 and 3 is placed by what the document's records say
  of where its build element, run, step or case stands (`changes.Sites`), and
  one no record places stands nowhere a change's own place is; on a
  document whose saves in CommCare HQ Nova brings in, a change its review
  lists for the next publish (the statement's `publishChanges`), on proofs 1
  to 3. A newly listed `unshown-form-media-removed` stands only at the
  current reading's itext, form listing and media map places recorded by the
  capture. A hidden column that loads worker details for a case lookup
  stands at the disclosed column and that list's lookup arguments. The
  installed entry must select the list. Formplayer must add exactly the
  blank field and adjust only the widths Core derives from the field count.
  Android must have failed at the missing session in the callout. Each
  recovered phone and tablet walk must agree with the original Core list
  and reach the expected forms and submissions. These checks bind a served
  difference to the exact observed values at its pointer. The `changes` check
  holds each list strict both ways (a change no difference shows at its
  places is unseen, and a difference no applying change holds is unsaid once,
  of the one entry whose own row names it, never of every entry a shared row
  of which matches it: the check that reports it says it) and reads it on no
  other document; it writes beside its differences everything it read
  (`changes.evidence`), so a run's judgment is made again from its output
  alone (`python3 -m proof.checks.changes replay`); an entry declares the
  kinds of place it stands at, and one that declares none of its own is
  refused, since it could never be seen apart; rows other than `source`'s are
  written from the document's evidence (`python3 -m proof.checks.changes
  rows`, which names the change whose place stands where each unheld
  difference is), never typed. Proof 6, parity, the stored-app
  comparison and the changes judge take no known-defect entry: a difference
  of theirs means Nova's reader, its manifest, the review's list or the
  register's rows are wrong, and it is fixed where it is found
  (`registers.py` refuses such an entry). A fix moves its entries to
  `fixed-defects.json` in the same pull request, where each must still show
  on its control and is held on no document. From step 5 the known register
  is empty; an entry added later names a defect `OPEN_DEFECTS` gives to a
  later step. A fixed entry is re-pathed (or its pinned values re-spelled)
  only when the check's vocabulary, a spelling rule's writing of what it
  compares, or pinned upstream text moved, deleted only
  when upstream changed the behavior, a judge change deliberately stops
  reporting the class on its control, or a change to how the lane runs a
  control (the privileges its oracle grants it) takes the symptom off the
  control with no configuration left that shows it, and its control is never
  retained again, nor is a control a held stop's `control` entry names.
  Retaining an HQ-authored app preserves the native files under `authored/` that
  recreate A, and the case database from its original seed. Its control still
  runs only the checks its register entries name. Formplayer exposes its
  form instance when it opens and sends another instance on submission.
  A nested validation-message carrier in an opening needs both installed
  translations and the empty hidden node beside its declared question in
  a unique group occurrence. Core resolves a relative control from its
  enclosing group and a bind ID from the model. An original alert with a
  long text form can show another message and needs its own evidence.
  Both forms must have one identifiable itext source under Core's first
  model, and every model binding must name a fixed target so a competing
  rule cannot make the carrier visible or writable. When the message reads the selected case
  name, both installations must preload that read into the same field and
  both native instances must show the same name and selected case ID.
  For a nested `case-names-checked` helper, both native records being
  compared must identify the declared source field and the case action
  that reads it. The installed binds, relevance, case ID and repeat
  occurrence tie the helper to that write. An initially empty repeat
  reveals its helper only after the worker adds a row. A submitted case
  name can change by exactly Java `String.trim()` at its declared write.
  Core's submission and HQ's processed block can also
  show that trim on a repeated child case. Both builds must agree on the
  source field, form, case type, repeat occurrence and case ID. The case
  block must agree with the submitted write on each side.
  Every directory under `proof/controls/` is named by an entry of one of the
  two registers or by a `control` entry of `proof/walk-stops.json`, so a
  control never stops running unnoticed. Never skip, mark, loosen a comparator or widen a path to make the
  lane pass; what HQ's own editors, CommCare's runtimes or Connect report on
  an app Nova never touched is dropped only by a member of `HQ_OWN_REPORTS`
  (`proof/checks/hq_own_reports.py`), a closed set whose every member has a
  proof that runs that reader's own code over an app made in HQ's own
  editors, as a spelling rule has: each member names its proof module, which
  holds `test_<member id>` and runs no Nova export, and the check that reports
  the class asks the set rather than carrying a condition of its own. A
  skipped item holds at the gate, so a test never skips for
  what the image or the corpus should hold (a tool, a document every
  emission writes): it fails by name. The one skip is `under_determinism`
  where a lane leaves HQ's determinism off, which is that lane's purpose. A spelling rule erases exactly one spelling, and tests run both
  spellings on every reader of it to show none depends on it: HQ's build
  and Core's trace in the rule's own test, and, where its readers are
  others, each of those too, run for real and named by the rule
  (`SpellingRule.readers`): Formplayer's walk of both spellings served by
  HQ's own views, the Web Apps client's screens on them, HQ's own Connect
  repeater and Connect's own receiver, and CommCare Android, whose test is
  a method of `proof/android/predicates.py` that installs both spellings on
  a device (it runs where the reader's runtime is, on every run of the
  runtime's job, never in the image). `test_closed_set.py` refuses a rule
  naming a test that is not there. An equivalence is a rule or it is
  nothing: the register holds no entry marked as one, and its loader
  refuses the field. Before calling two spellings equivalent, look for the
  state in which a reader reads them apart, and run it: a forced profile
  default reads as an absent one on a device that never held another value
  and replaces the value on one that did (finding 40), which makes it a
  defect, never a rule. A rule that normalizes what one reader hands the
  next (Formplayer's answer, which the client reads) must name the test of
  the reader that reads it.
- **A walk reaches its end or a held stop.** Proofs 3 and 4 compare two
  states' walks, so a run cut short alike on both sides passes with the rest
  of it unseen. `proof/checks/stops.py` reads each walk on its own, and
  `walk-stops.json` holds every stop by its document or its control, reader
  and cause, strict both ways as the register is (`proof/README.md`, "Walk
  stops"). A fix that takes a stop off its document moves the stop's entry
  to the control that still shows it, or removes it where none does, in the
  same pull request; an entry is never left naming a document the corpus
  does not hold. A stop a worker would get past is never an entry: give the walk what a
  worker gives (the table's next answer, a question cleared, a repeat's Add,
  a search sent the way the client sends it, App Preview's own "Use one
  question per screen" switched off), on Formplayer's walk and the client's
  replay alike. An entry is a reader's own end, with a reason a reviewer can
  check at the reader's source. A walk's bounds are safety nets: reaching
  one fails by the bound's name, never ends a run, and none is a time.
- **A precise witness writes its precise edit.** The fixed producers' edits
  are balanced together, so an unrelated document can change which admitted
  edit another gets. A harness test or registered symptom that needs one
  particular edit belongs in a targeted document with explicit identities,
  D and D′, planned and admitted through the same production gates. Keep the
  original assertion and defect class, retain its frozen control, and prove
  the witness's emitted inputs stay fixed as unrelated documents change.
- **A structural path names a symptom, never a document.** A register entry
  matches one exact path across every document, so a name the app authored (a
  question, group or repeat id, a case property or type, an operation name, a
  minted id, a language code) is `*` in `path` and kept in `at`, while
  CommCare's own vocabulary stays as it is, decided from the format's readers
  at source. Compare collections the way their readers key them, never by
  position where position is not what the reader reads; name a refusal's cause
  in its path; report nothing the bar already reports.
- **Settle every CommCare fact at source.** Read the pinned checkouts
  (`proof/pins.json`; the image holds the same trees at `/opt/hq`,
  `/opt/core`, `/opt/android` and `/opt/formplayer`), cite `file::symbol`,
  search every reader of a value and its enclosing condition, and execute
  where reading leaves doubt. Never
  switch a shared checkout, never read one through `git show <commit>:<path>`
  or raw URLs. A fact a brief or plan states and the source contradicts is
  reported with the evidence, never coded around.
- **Never read XPath or XML with regular expressions.** XML is parsed with
  lxml; XPath is read through Core's own parser (the Core runner's
  `xpathParse`, `xpathStrings`, `xpathSame`), HQ's (eulxml, js-xpath), or
  `proof/rules/_xpath.py`, the port of Core's lexer that its test holds to
  Core. The surface extractor matches no source text by pattern either.
- **Three lanes, and nothing is left out for time.** (`proof/README.md`,
  "The lane in CI".) If something cannot be properly verified where it
  runs, it is not truncated to fit: it runs whole, or it runs in a lane that
  can hold it and says so.
  - **Pull request** (`ci.yml`): the lane without the readers
    (`PROOF_READERS=0`). Every group the store does not hold runs, however
    long the lane then takes; there is no cap on its time and no group is
    deferred, sampled or dropped to meet one. `python3 -m proof.lane.plan fit`
    chooses only the shard count (the fewest whose expected end is within
    fifteen seconds of the soonest any count ends) and says in the job's
    summary when the lane is expected to end, as modelled from
    `proof/timings.json`: about six minutes with nothing changed, about
    eleven up to about forty changed documents, about sixteen with every
    group fresh. A shard's deadline is twice its expected time, never under
    twenty minutes: it ends a stuck shard, which fails the lane, and never
    decides what is verified. Both hosted shard workflows start the clock
    before checkout and reserve fifteen additional minutes for shutdown,
    sealing and upload. On expiry the fork server records finished and
    interrupted groups before teardown. An interrupted shard fails the gate
    even if every group finished. An incomplete group cannot supply a cached pass. While a shard works,
    the host independently uploads bounded progress and complete deterministic parts of retained synthetic
    apps. The container receives no upload credential. Each part has its own checked source and queue
    receipt and exact content digests. Only the ordinary store and gate decide what a later run can use.
    See “Recovering a running or interrupted reader” in `proof/README.md`.
  - **Nightly** (`proof-audit.yml`, Tuesday to Saturday): both profiles over
    main against main's store, without the readers and then with them, so
    every group main's store lacks is observed, and each is merged into the
    snapshot every pull request reads as its lane ends. A cache miss is an
    empty store, never a missing-directory refusal. Runner exceptions fail
    the shard; only the server's check statuses 0 and 1 defer to the gate,
    and an absent shard output fails its upload.
    Verdict and packed-store downloads retain artifact-named directories even
    for one artifact. Failed downloads remain outside consumers' paths, and
    independent artifacts are still downloaded before reporting the failure.
  - **Weekly** (`proof-audit.yml`): both profiles whole and fresh, the run
    that proves the store's keys and replaces the snapshot, beside the
    comparisons over a 24-document sample that turns each week (its seed
    the run's ISO year and week, so every document is compared within the
    corpus's size over 24 weeks, rounded up, and a dispatch that names the
    seed runs the same sample again). The whole run without the readers also holds the committed
    sensitivity effects to its own flips both ways, so an effect no flip
    shows any longer fails the week by name.
  The lane with every reader costs about 550 worker-hours whole, against
  GitHub's free plan of twenty jobs at once and six hours a job, so each
  lane with the readers sizes its shards from its queue
  (`python3 -m proof.lane.plan size`: within the profile's budget a shard,
  `proof/timings.json`'s `execution.budget`, fourteen at once). Fourteen is
  one lane's bound across its serial batches. Every batch uses the lane's
  global shard numbers, count and deadline, so splitting a GitHub matrix
  never changes which blocks a shard runs or which outputs the gate expects.
  No two lanes' shards may run at once: a workflow's lanes wait for one another (`needs`), and full reader workflows share the
  `proof-scheduled-readers` FIFO concurrency group (`queue: max`, no cancellation;
  `proof/README.md`, "When the scheduled lanes run"); keep
  both true when a lane or a schedule is added, or pull requests lose the
  six runners left to them. A document
  or control too heavy for one worker is observed in pieces
  (`proof/README.md`, "Documents observed in pieces"): each configuration
  by a group of its own into the run's store, and the document's own group
  after them judges it whole, reading every part and observing nothing. A
  configuration is normally the smallest piece. The seeded all-reader lane also
  partitions the oversized single-configuration agriculture starter by complete HQ
  views and Vellum forms. The Vellum save comparison leaves out a successful,
  read-only submission check only when it echoed the flag HQ supplied at
  open. The driver's exchanges still retain the request and response. All readers observe each assigned save together. The
  whole-document group requires both current-run fragments of the same B and
  judges the complete record. Connect opportunities stay in one observation.
  Never divide an observation finer (by part, by reader,
  by walk) without proving the divided observation keeps the same bytes;
  never let a document's group observe in a failed piece's place; and a
  configuration that alone outgrows the budget is refused by name, not
  truncated. A scheduled night or week that fails opens an issue
  that names each failing group, why, and the command that reruns that
  group alone at the commit the run checked (`python3 -m proof.lane.report`:
  `PROOF_READERS=0 npm run proof -- <its items>` where it failed without the
  readers; where it failed with them, the run started by hand that reruns a
  document's group on GitHub's runners, and then `proof/remote/run.sh <host>
  -- <its items>` for whoever has a proof machine),
  so whoever fixes it reruns the smallest slice; keep that true when the
  gate's verdict or a lane's labels change. The two profiles are one lane:
  nothing loosens between them, every check that runs holds exactly as it
  does nightly, the gate leaves only the served readers' register entries to
  the nightly, and every key the store keeps names its profile. The pull
  request lane runs no served reader, and nothing more is asked of a pull
  request: the nightly reads what a merge changed with every reader and
  opens an issue when it fails, and the week reads everything. The night
  after a merge that moves every key (a change to the emission, to the
  observation's code or to a pin) is the whole lane with every reader,
  potentially spanning the next schedule on up to fourteen of the account's
  twenty runners. Someone who wants
  to see a reader's verdict before merging a change to Nova's emission or to
  what a reader observes (`proof/formplayer`, `proof/webapps`,
  `proof/android`, `proof/connect`, `proof/observe/served.py`, a reader's
  judge or register entry, a pin) can start the run by hand over the
  documents it touches on GitHub's runners (`gh workflow run proof-audit.yml
  --ref <branch> -f nightly=false -f mechanics=<id>,<id>`), whose gate holds
  them and their controls. It names documents, never a package or a test: a
  reader package's own tests run with the readers in the nightly lanes,
  which a dispatch also starts at a branch's head and which are rarely worth
  starting so: the run costs a night, saves no store and opens no issue. A
  proof machine is never required: where one is at hand it runs that
  reader's slice, held with the gate told the slice's documents (`python3 -m
  proof.lane.gate <output> --documents <id>,<id>`; `proof/README.md`,
  "Seeing a reader's verdict before a merge"). A test that starts a served
  reader is marked `reader`, by its fixture or by hand, and the readers-off
  run refuses one left unmarked. A shard's container sees `proof/`,
  `lib/commcare/surface/`, the two XML name-range JSON files used by the
  manifest and Advanced editor checks, and the dependency pins, with no
  installed `node_modules`. The shard's checkout also holds its own actions.
  A local proof copies the whole tree. The hosted view limits what a lane
  test can read from the repository. What
  the lane's code and a workflow must say alike is tested on the vitest
  side, where the checkout is whole (`proof/ci/__tests__/`). Hosted jobs have
  four vCPUs and 16 GiB: the served-reader profile runs two workers (about
  5 GB each), while the readers-off profile runs four. Reducing the worker
  count rescales the group's box-seconds to preserve its measured
  worker-seconds until another run measures them. Optimize
  the work, never the parallelism: measure a change in CPU-seconds (the
  harness's and Postgres's container cgroups) and wall time with the worker
  count, per document, per check, per group and per job's fixed cost, and
  refresh `proof/timings.json` from such a run (`node proof/run.mjs
  --timings`), which every plan reads; never buy speed with more workers or
  processes than a four-vCPU job serves, with a seam that computes something
  HQ would not, or by running less.
- A focused B replay (`proof/diagnostics/replay.py`) rebuilds the selected emitted
  configuration through HQ's seeded create, republish and build. A digest issued
  at the original operation binds its B input key, actual archive, case/restore
  inputs, runtime, reader profile and call arguments. An editor's native
  observation also identifies the exact save. Only the selected completed response
  and named blobs enter the diagnostic output. The ordinary checks still require
  their full observation records. Connect's opportunity spans states and its calls
  stay with the ordinary observation.

- **Android runs beside HQ's live unit, and HQ answers its network with its
  own views.** A claim about what a device does is observed on
  commcare-android's own classes (`proof/android`, Robolectric, one JVM and
  one device a request, Android 10 drawing with Robolectric's native
  graphics, a phone and a tablet held in landscape), handed each state a
  shard serves, as Formplayer and the Web Apps client are
  (`proof/android/observe.py`, called from `proof/observe/served.py` and
  `proof4.py`), so the lane's shards run on amd64 (the pull request lane's
  too, which serves no state, so the records the nightly saves are the ones
  it reads), the only Linux Robolectric's native runtime ships for, with the reader's
  runtime and its JDK mounted at the paths it was built at
  (`proof/run.mjs::androidRuntime`). The hosted runtime builder caches the
  checksum-pinned JDK archive with the runtime; consumers verify and extract
  it before readiness and never discover or download a JDK independently
  (`proof/android/jdk.py`). Every request the app's own HTTP client
  makes goes through the reader's loopback proxy (`proof/android/peer.py`:
  `https` through a tunnel whose TLS speaks for the host the app named with a
  certificate of the harness's own authority, the one trust the app's client
  is given, `Peer.java`) and is answered by the view HQ's URLconf names for
  its path, over the state's fork (`proof/android/hq.py`): the worker signs
  in through the app's own sign-in pipeline (`LoginController`, HQ's key
  record and restore views), each form a walk saves is the app's own send to
  HQ's receiver (and Connect's forward behind it), a search goes to HQ's
  search view and real Elasticsearch, a claim to HQ's claim view. The device
  signs in at the state's base and each walk is a fork of the unit, as each
  Formplayer run is; Core's random source is seeded at each walk
  (`Peer.seed`), so what the device sends HQ is the same on every run. A local
  archive names its configuration's project space, so its device reaches HQ at
  the addresses the archive names. A control retained before the archive named
  one holds an archive that names no server (finding 59), so its device meets
  Android's own defaults, and a second device on it, and the device updated from one
  local export to the other, are given the input the lane gives Core over
  that archive (the worker's credentials on every request, HQ's restore
  view's answer for the worker, each form taken by HQ's receiver under the
  app's id, every other request where the archive addressed it): only the
  transport differs, never a reader (`DevicePeer.delivered`; Core's own
  input path is the local restore and the receiver under the app's id). A
  device's network is its configuration's HQ, so a device on the one local
  archive is judged against the same configuration's A. Never cite an
  Android symbol in place of a run (the register's loader refuses an
  `android` field), never copy or rewrite an Android class to observe it
  (call the app's own, by reflection where it is private; where the test
  application stands a mock in for one of the app's own methods, call the
  app's method itself, `ProofApplication.java`), and never answer the
  device's network with anything but HQ's views. Never read the wall clock on
  the device: the app's clock is the lane's fixed instant. A record holds
  nothing two readings of one archive give differently: an id the device
  drew is written by what its case holds, a file Android kept for a capture
  question by the file the walk gave, a widget's answer only where the form
  holds one, and no two forms are given their answer files in one second
  (Android names a form's answer file by the second its load finished in, so
  the next form opens only in a later second). The device's libraries are
  the app's own, ahead of the unit tests' (`reader.init.gradle`): a method
  the unit-test classpath lacks raises on the reader and on no worker's
  device. A walk follows the app's own navigation (a menu's own click, a
  list's own tap, a form's own finish button, a language chosen on home's
  own Change Language dialog); what the walk cannot do as a worker does it
  names and stops at. The walks take the shape every reader's walk takes
  (`proof/observe/walks.py`): every case a list shows and every language the
  app holds, each a walk named by what it chose, in the one device. A
  screen is read once where the device is the same (the walk that ends at a
  list reads it, the walk that ends with a case reads its detail, and a walk
  that goes on records only what it chooses), and each walk's screens end
  with it: every screen is built through `Opened.java`, never with
  Robolectric's builder, which keeps a screen and its themes until its
  controller is closed (`test_screens.py`). A drawn picture is compared only where
  nothing else of what it shows differs, and a tablet's difference only
  where the phone does not show it (`android-tablet@...`): one symptom is
  one difference. An `android@...` entry is held like every other, by the
  check that reports it (`proof/checks/android.py`, called from proofs 1, 3
  and 4). commcare-android's own code is also held
  where its runtime is built or restored, alongside the shards (`selfcheck.py`, `predicates.py`, which the lane's pytest does not
  collect). `ready.py` alone gates runtime readiness, by installing a retained survey in a real JVM:
  a behavioral assertion fails the runtime job and retains its log without blocking usable readers;
  a runtime that cannot load blocks its shards; the proxy's transport is held in the lane (`test_peer.py`).
  A failed request keeps its full JVM log under the run's `android-failures/`
  before removing its scratch files; the assertion's message also includes
  the preceding log, since the test application prints a background thread's
  original exception before JUnit reports the generic failure.
- **A check runs only against a target Nova's publish accepts** (step 1's
  decision 19). A symptom that shows only where Nova refuses to publish
  reaches no one, so a configuration lacking a flag or confirmation Nova
  requires is never checked. The one exception is configuration sensitivity:
  a gate's effects are what HQ's build changes when the gate flips, wherever
  that is, so a flip into such a configuration is still built and its
  differences are held to the gate's effects alone, never to the register
  (`proof/checks/sensitivity.py`). Corpus collection and aggregate audits share
  `proof/checks/eligibility.py`; a queue preserves each corpus source, even
  for cached groups and configuration pieces. Missing eligible evidence
  still fails, and a selected or sampled queue cannot hold whole-corpus effects.
- **A reader reads an app on the platforms it declares.** An app declares
  Web Apps, Android, or both (`appSettings.runsOnlyOn`, absent for both),
  and Nova refuses what a declared platform cannot run, so what a reader
  shows on a platform the app does not declare reaches no worker (decision
  19, read for platforms). The Web Apps client, in App Preview too, replays
  a state only where its app declares Web Apps. On an HQ-authored A with Web Apps off,
  the desktop and phone each read HQ’s worker page and confirm the release is absent from
  its app list and the client’s tiles. App Preview opens the working app independently
  and still replays every script. A device reads a state only where its app declares Android, and proof 3 compares Nova's local archive
  with HQ's build only for an app that declares Android, the only app Nova
  hands one (`proof/lane/readers.py::PLATFORM_OF`,
  `proof/observe/served.py`). Formplayer reads every app: its walk is how
  every state is served to the other readers and to Connect (`BRINGS`), and
  it models the client's placeholder for a question it draws no widget for
  (`walk.py::UNSUPPORTED`) only where the app declares Web Apps; elsewhere
  it answers the date and time question the client cannot. After a reviewed split, the two installed
  forms must prove which controls replaced that question. Each reader compares the actual inputs,
  widget order and neighboring answers, including Formplayer's received instance. A different
  validation helper, unexpected user value or omitted sibling stays a difference. A document's
  declaration is read from its `document.json` and a control's from its
  `derived.json` (`Document.platforms`), never derived again from what the
  app holds, and a control retained before step 4 reads as both, as it was
  published. A corpus document declares what Nova's own rule gives its
  content, or what a targeted document states for its witness: a declaration
  is never chosen to make the lane pass.
- **Tests follow `docs/testing.md`.** Each names its contract and the
  plausible failure it catches, pairs every refusal with an accepted case,
  never sleeps, and owns every process it starts: run commands through
  `proof/processes.py`, which stops and reaps a command's whole process group.
  Python in the image is CPython 3.13 with the standard library and HQ's
  virtualenv, no new dependencies; `proof/connect/driver.py` alone runs on
  Connect's interpreter and virtualenv, and imports only the standard
  library, Django and Connect
  (`uvx ruff check --line-length 120 --select F,E,W,I,B`,
  `uvx ruff format --line-length 120`). pytest tests are `test_*.py`; the
  TypeScript tests under `proof/**/__tests__/` run in ordinary CI's Vitest.
  Only the per-document checks run over `Corpus.documents`, the run's sample
  of the corpus where the weekly audits sample it; every other test reads
  `Corpus.emitted`, so it holds alike over a sample and the whole corpus. A
  test that parametrizes over an emitted document carries that document's
  group only where the run checks it (`test_branches.py`'s `Branched`,
  `test_controls.py`'s `Retained`), else its items run in a document group no
  queue holds and the gate's "Every block ran exactly once" fails.
  A self-test's private corpus keeps its known defects, fixed defects and
  identity moves together under `PROOF_KNOWN_DEFECTS`; the repository's
  migration witnesses never leak into its private identity check. Nested
  forkserver logs stay in the outer output's `nested-runs/`, including on
  failure, because a log tail can conceal the first failing check. That
  boundary also promotes nested `elasticsearch-failures/` directories,
  preserving their block paths before the temporary output is removed.
- **What runs with no image stays on Python 3.12's standard library.** The
  gate, the queue builder, `proof.store.pack`, `proof.store.audit` and
  `proof.native.produce` run on a hosted runner's own `python3` (no workflow
  sets one up, and `ubuntu-24.04`'s is 3.12), `proof.store.fingerprints` on
  the host `npm run proof` starts from, and `registers verify` and
  `sensitivity effects` wherever a person runs them, and the Android
  reader's own checks (`selfcheck.py`, `predicates.py`, and the judge
  `proof.checks.android` as they import and call it) where its runtime is
  built or restored (`proof/android/test_standard_library.py`, which that
  job runs first). Each imports only the
  standard library and the proof's own standard-library modules, and uses no
  API newer than 3.12. `proof/lane/test_gate.py` holds the gate's imports to
  the standard library, but on the image's 3.13, so a 3.13-only API passes the
  lane's tests and breaks CI's gate.
- **Connect runs as Connect, and is given only what HQ sent.** A Connect app
  declares Android only, so Formplayer's runs of it are Core's sessions on a
  server, kept because Connect reads them as it reads a device's, all but the
  location; a `connect` run brings Formplayer and no device. A claim
  about what Connect makes of a Nova app is observed on Connect's own
  server at its pin, in its own process, on its own interpreter, database
  and Redis (`proof/connect/runtime.py`): never import Connect or its
  Django into the harness's process, which is HQ's. What reaches Connect is
  what HQ's own Connect repeater sent after HQ's own receiver took a form
  whole (`proof/connect/hq.py::forwarding`), over a real connection, with a
  token HQ asked Connect for; and what Connect asks of HQ is answered by
  HQ's own view. Never write a payload or a submission by hand, call HQ's
  receiver or payload functions on its behalf, hand Connect an archive HQ
  did not serve where the unit runs, or acknowledge a forward that did not
  reach Connect's receiver. A Connect document's unit makes one
  opportunity from A's release and every later state is received by it
  (`proof/observe/connect.py`); each run meets Connect as that opportunity
  stood, as each run meets HQ as the unit's fork leaves it. Connect is the
  reader, so the judge compares what Connect did (its answers, tasks and
  rows) (`proof/checks/connect.py`). The phone on the local archive as installed and
  the phone with the lane’s worker and delivery inputs each compare to the phone
  on HQ’s release. Each tablet compares to the release tablet. A first-publish GPS
  change on a delivery visit requires the fix the device saved, HQ’s accepted
  form and successful forward, and a matching visit for that form and deliver
  unit in Connect. What stands in for
  a person or a machine the lane does not have is named where it is done
  (the opportunity's rows, the 404 retry production's Connect forwarder
  gets, Data Forwarding on the
  plan, the fix a device's GPS gives the app, ConnectID), and a new
  stand-in is a claim to justify there.
- **What reaches a person through another of HQ's pages or views is run
  there.** A harm the per-document checks cannot show (what a page offers,
  what an upload answers, which fixture a restore hands a worker) is a test
  of `proof/views` over a real Nova export: the request a client sends,
  answered by HQ's URLconf, middleware and the view's own decorators
  (`ask`), or HQ's page loaded in Chromium and read for what it holds
  (`offered`). Never call the view's inner function, never read a template
  for what a page offers, and pair every observation with its counterpart
  (the flag on, the privilege granted), so a page or a view that answered
  nothing cannot pass. "No system the lane runs shows it" is a hole to
  close there, never a reason to leave a harm to a citation.
- **The harness never changes how a stored form source is spelled.** HQ
  reads a stored source as text in one place (its CommTrack test for the
  session's supply point is a substring test), and a source written again
  by a serializer spells its apostrophes another way. A state the harness
  makes of B (aligned to A) keeps B's own bytes but for the namespace's
  name (`proof/observe/alignment.py::renamespace_xform`).
- **What a container or another job wrote is data.** The lane's container
  runs upstream code at its pins, and an artifact holds whatever the job that
  uploaded it wrote, so the host follows no link in either, runs nothing from
  either, and promotes into the repository only plain files at paths the
  retained layout names (`proof/matrix/retained-layout.json`), within its
  bounds. The container sees only the files git lists of the checkout
  (`proof/run.mjs::checkoutView`: never `.git`, an `.env` or a key) with
  `node_modules` read-only, and no credential: a shard's claim and wait
  commands run on the host (`proof/ci/hostCommands.mjs`, through
  `proof/lane/relay.py`). Only their exit status returns to the container.
  Their diagnostics go to the host job log for credential masking. A successful
  seal of the run's output gates its upload and adoption
  (`proof/ci/untrusted.mjs`). A surface is read without following
  a link and as JSON, and the retained trees move only through
  `proof/matrix/layout.py` (`adopt`, `place`, `lane_input`), which checks
  every name before a byte is read and refuses the whole tree by name;
  adopting merges every output of one run by file through it, and reads the
  run's held records with `layout.read_held`, each able to name only a file
  its directory may hold. A tool the container runs that would write into
  the view or `node_modules` is pointed at its own temporary directory or the
  output by its own switch (Vitest's writers:
  `proof/corpus/emissionProcess.ts::VITEST_WRITER_OPTIONS`). Never
  copy a run's output or an artifact with `cp`, `rglob` or a download
  straight into the checkout, never join a path from a value a container
  wrote, and never give the container a writable host path but its output
  and the relay's requests directory, of which the host reads names alone.
  No test runner discovers in a retained tree or in a run's output
  (`vitest.config.mts`'s exclude, `proof/pytest.ini`'s `norecursedirs`).
- **The repository is public.** Nothing here describes an HQ route usable
  without a credential or any other HQ weakness, holds client data, or
  references a scratch directory or private script.
