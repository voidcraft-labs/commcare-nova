# Multilingual app authoring and translation

## Current state

This document describes the implemented multilingual capability and its
structured language identity model. The complete manual authoring/runtime
path, requested translation during app construction, and the structured
identity model are all implemented on the current stack: the domain overlay,
the generated ISO/CLDR language registry, translation-unit inventory and
resolver, granular mutation dialect, validity rules, exact JSON persistence,
replay/diff behavior, shared SA/MCP read/write tools, the language wire plan
and localized CommCare emission with oracles, global Builder language lens,
Languages workspace with progressive-disclosure pickers, inline target
editing, Preview, coverage diagnostics, and focused tests are the current
source of truth. The production capability manifest marks every direction
between distinct members of the checked-in 57-language launch set Available.
Every other registered language and every project language remains fully manual/copy-capable and
does not offer automatic translation. Capability-specific public
documentation is part of the Nova surface.

Keep this document as a description of the best current design and the actual
implementation state. When implementation teaches us something better, rewrite
the affected section in place. Do not append a decision log or preserve an
obsolete design for history; git already preserves that history.

## Product outcome

An app has an ordered catalog of languages, one canonical source language, and
one runtime default language. Authors can add a language by copying every
currently effective string from any existing language, translate it manually,
or ask Nova to translate it when the selected direction is supported well.

The Builder, Preview, Solutions Architect, MCP API, AI translator, validator,
and CommCare compiler all consume one derived translation-unit inventory. A
string cannot be visible to a worker through a supported static wire surface
while remaining undiscoverable to either the translation workspace or an
agent.

Nova does not store language pairs. “English to Spanish” is an operation whose
source and target are two members of the app's language catalog. Storing pairs
would duplicate a language's content and make three-language apps ambiguous.

The existing worker-facing values in `BlueprintDoc` remain the canonical source
content. Multilingual support is an app-level overlay, not CommCare-style
language maps threaded through every field, form, and mutation. CommCare's
localized maps and resources exist only at the `lib/commcare` boundary, which
writes them on emission and reads them when an app is brought in from CommCare
HQ.

## Language identity

A registered language has three identity axes:

```ts
interface AppLanguageIdentity {
  language: string;   // ISO 639:2023 Set 3, individual + living  ("cmn", "spa", "eng")
  script?: string;    // ISO 15924  ("Hans") — present only when the language branches
  region?: string;    // ISO 3166-1 alpha-2  ("CN") — present only when chosen
}
```

- `languageTag(identity)` joins the parts with `-` (`cmn-Hans-CN`);
  `parseLanguageTag` inverts it, unambiguously, because the segment grammars
  are disjoint. The tag is the record key in `AppLocalization`, the reference
  parameter in tag-consuming mutations, the `?lang=` URL value, and an
  internal map key. It is never rendered in any UI surface and never passed by
  agents; tools and the design contract speak the object.
- Script and region are orthogonal axes with independent rules. When a
  language has two or more customary writing systems, script is required, with
  no default and no unspecified option. Region is always skippable: a bare
  `spa` or `cmn` + `Hans` targets the language's general/international
  conventions.
- The registered choices use Set 3 scope Individual, type Living, around
  7,100 languages. Macrolanguages (`zho`), Set 1 two-letter codes (`zh`),
  special codes, and non-living languages are rejected at every authoring
  boundary with the identifiers to use instead; a macrolanguage rejection
  lists its individual members by name.
- Each registered language derives its names and direction. Display names
  (endonym, English qualified name, qualifier labels), the translator-prompt
  descriptor, and text direction all derive from the identity through the
  generated registry: direction from the script first, then the language's
  default script, then `ltr`.
- Two-letter codes exist in exactly one place in the codebase: inside
  `lib/commcare`, as emitted wire spellings.

A project language carries `{kind:"project",language:"qaa"}` and uses
`project:qaa` as its local key. Its exact code identifies its worker text,
profile membership and locale resources for the life of the app. Reading a
new code reserves all existing bindings, prefers a registered identity’s
canonical wire spelling, then compares remaining code spellings in stable
order. A project language's exact code serves as its picker name. An explicit
registered code with a collision suffix retains its registered picker name.
Together these let a clean adoption distinguish, for example, project code
`eng-gb` from a registered British English resource using `eng-gba`, including
after the shorter resource is removed. Each other code gets its own project language. On read-back the
existing source language stays selected if it still agrees with HQ’s source
evidence. A change to the actual source rebases the per-language effective
text in the same admitted batch.

### The registry

`lib/domain/languageRegistry/` holds generated TypeScript catalogs produced by
`scripts/generate-language-registry.ts` from the SIL ISO 639-3 tables and CLDR
supplemental data (customary scripts, official-status territories, RTL
scripts, endonyms, and labels). The generator reruns per ISO/CLDR release,
rejects changed ISO table column layouts before deriving catalogs,
asserts structural pins (63 macrolanguages, the living-individual count band,
the Hans/Hant region sets), and proves every emitted name round-trips the
CommCare locale-file grammar, so a bad label is a generator failure rather
than a runtime one.

The static registry API (`index.ts`) answers membership verdicts
(`languageCodeVerdict` classifies individual-living, macrolanguage,
set1-alias, non-living, and unknown inputs), identity validation
(`identityIssues`), script and region choices, macro membership and the
Classic widening target, and the derivation helpers (display label, English
qualified name, qualifier labels, direction). The full English-name catalog
(~250 KB) lives behind a lazy chunk (`search.ts`, loaded through
`load.ts::loadLanguageRegistrySearch`) so the picker's search never weighs on
the main client bundle. Neither module is exported from the `lib/domain`
barrel; registry membership is enforced at authoring boundaries, and the
persistence layer never consults catalogs.

## Binding CommCare facts

These facts constrain emission only. They do not prescribe Nova's authoring
model.

- CommCare HQ accepts a lower-case two- or three-letter language code with an
  optional lower-case suffix. The binding source is
  `commcare-hq/corehq/apps/app_manager/models/applications.py::validate_lang`.
  Nova's wire plan emits only spellings inside that grammar.
- Nova vendors Classic's picker data byte-for-byte from
  `commcare-hq/submodules/langcodes/langs.json`; the reviewed source snapshot
  and `config/commcare-classic-languages.json` both have SHA-256
  `50cc621456e6e7a1b14afcbf5cccaa5a59b03f82271fc4d8a80bf6756ad5e4a4`.
  The vendored file is formatter-excluded so source provenance remains
  directly verifiable. It is wire data quarantined in `lib/commcare`
  (`classicLanguages.ts`); its only consumers are the language wire plan and
  the language-identity migration script.
- CommCare HQ resolves a language code to a human name through its `langcodes`
  Django app, whose lookup table is keyed by the THREE-letter code except the
  exact grandfathered tuple `('en', 'sw', 'es', 'af')`
  (`commcare-hq/submodules/langcodes/__init__.py::get_name` /
  `langs_by_code`); a miss returns `None`. HQ's own picker stores that same
  canonical spelling (`langcodes/views.py::format_lang`). The Web Apps
  language menu labels come from
  `corehq/apps/cloudcare/views.py::FormplayerMain.get_main`'s
  `lang_code_name_mapping` (via `get_name`) with a falsy fallback to the raw
  code in `cloudcare/js/formplayer/menus/utils.js::showMenuDropdown` — so an
  app with lang `fr` shows the literal `fr`, while `fra` shows `French`. That
  menu never reads app strings or `Application.translations`, and the names
  are English exonyms (`langs.json` carries no endonyms). No HQ path aliases
  two- and three-letter codes; `fr` and `fra` are unrelated strings on save,
  import, suite emission, and formplayer locale selection. Emitting Classic's
  canonical code is therefore the only lever Nova has over HQ-side language
  labels. Android's change-language menu instead looks each code up as an app
  strings key (`commcare-android/.../ChangeLocaleUtil.java::translateLocales`),
  which Nova's emitted `<code>=<name>` rows and HQ-JSON `translations` overlay
  do control.
- The first member of `Application.langs` is the runtime default language.
  Module, form, detail, and Search labels are language maps in the HQ JSON.
- An XForm itext block contains one `<translation lang="...">` per language.
  Each language is unique and at most one translation is marked default. With
  no explicit default JavaRosa selects the first translation. The binding
  sources are `commcare-core`'s `XFormParser::parseIText`,
  `XFormParser::parseTranslation`, and `FormDef::initLocale`.
- JavaRosa's `Localizer(true, true)` resolves through the default locale, but
  Nova emits a complete effective table for every configured language. Runtime
  fallback is not Nova's authoring or completeness model.
- CommCare Android already exposes app-level and in-form locale selection.
  `ChangeLocaleUtil::getLocaleCodes` reads the installed locales and
  `FormEntryDialogs` changes a form's language. Formplayer likewise validates
  requested locales in `SessionUtils::setLocale` and changes an active form in
  `FormSession::changeLocale`.
- CommCare language menus resolve each language code through app strings.
  `commcare-hq/corehq/apps/app_manager/app_strings.py::_create_custom_app_strings`
  supplies language names and `lang.current`. Nova must emit the equivalent
  resources for a useful picker in a direct CCZ.
- A direct CCZ carries the initialization-only `default` locale resource plus
  one named locale resource for every configured language, including the
  default language. CommCare Android removes only the literal `default` from
  its worker-facing picker, so the named copy is what lets a worker switch back
  to the default language. The binding sources are Classic's
  `LocaleResourceContributor` and Android's `ChangeLocaleUtil`.
- The app's own display name needs localized app-string overrides in addition
  to the unlocalized HQ `Application.name` authoring value.
- Connect learn-module, delivery-unit, and task names/descriptions are plain
  data elements inside the XForm. The current accepted wire has no per-locale
  carrier for them. Nova must report this limitation rather than pretend those
  values were translated.

## Nova language model

`BlueprintDoc` has an optional localization value. Absence has one exact
meaning: source `eng`, default `eng`, ordered languages `[eng]`, and no
translation overlays. The first language mutation materializes that effective
state, and returning to that exact state dematerializes the optional value
again. The database has an optional `apps.localization` JSONB root; NULL
remains the canonical spelling of the English-only state and is never
materialized.

The persisted shape is conceptually:

```ts
interface AppLocalization {
  sourceLanguage: LanguageTag;
  defaultLanguage: LanguageTag;
  languageOrder: LanguageTag[];
  translations: Record<LanguageTag, Record<TranslationUnitId, TranslationEntry>>;
  generatedSourceWording?: Record<TranslationUnitId, TranslationEntry>;
  wireCodes: Record<LanguageTag, string>;
  rtlProjectLanguages?: Record<LanguageTag, true>;
}

interface TranslationEntry {
  value: LocalizedValue;
  sourceFingerprint: string;
  origin: "copied" | "ai" | "human";
  review: "needs-review" | "reviewed";
  translatedFrom: LanguageTag;
}
```

A generated search message has a stable unit even when the current searches never print its guard. Its default belongs to the generator. A customized source-language message lives in `generatedSourceWording`, with the same authorship, review and fingerprints as any other translation. Changing source moves the existing entry between the source and target maps. A reading can omit an unused guard. An HQ change review keeps the saved message, including when it takes the published reference over a separate unpublished edit.

Each independently worded worker output uses the generating control’s UUID and a closed output role. Case columns distinguish the case list, case details, search results and search result details. Detail tabs keep separate wording in case details and standalone search result details, with the ordinary tab title as their shared fallback. A menu or form text badge keeps its generated worker wording separate from the ordinary badge text. Form commands listed in several menus reuse the source form’s badge wording.
Web Apps reads Submit wording from the active command, so a listed route holds
a separate wording unit keyed by the listing menu and source form UUIDs.
A listed route with no saved override shows Web Apps’ standard Submit control.
The route’s wire key uses its current menu position and the form’s current
position in the source menu. Changing the badge to a calculation suppresses that wording until the control has a text badge again. An Android companion lookup heading belongs to the module whose case list owns the lookup. The case and standalone Search short details share this one output and follow the ordinary results heading when its wording has no override. Turning off the lookup or its results keeps the saved wording dormant. A Search group heading uses the group UUID and follows its ordinary Search label. The route that owns the Search owns the group, including a route that lists forms from another menu or selects a parent. Its generated locale key follows the group’s current position. A unique legacy key with its own explicitly labeled group and no competing stored destination moves with both exact source paths recorded for the first publish. An old positional key beyond the saved Search rows can move under the same rule. If a heading shares a saved key with a Search field, Nova holds the field’s identity and emits one shared key at the field’s current name. Multiple headings can share one saved key, even when they are separated by groups with other keys. Nova keeps each physical heading and assigns an independent identity to the shared key. The last physical row supplies the wording, including a blank hint. Web Apps joins consecutive fields whose group key is the same. A blank heading keeps its fields together without drawing a header. Android presents the prompts in the same order. An option’s semantic identity or image mapping value distinguishes its output within the column. The optional source wording and each target language’s translation entries share the existing metadata and mutation gate. A control’s output identity survives edits to its underlying label. Each authoring read also returns the fingerprint of the current original wording. Copied and AI translations retain the wording they were prepared against. Changing the original marks those translations out of date, including after approval. A directly authored output in another language remains attached to the control. Clearing its entry follows the ordinary slot in the selected language or the generator’s default. Removing the control prunes its entries.

A form's Web Apps submission confirmation is separate from its submit button
and from an app-string override. The released form supplies the Markdown
receipt to HQ's submission receiver. HQ finds the last form with the submitted
namespace, then tries the worker's account language and the build's default
language. Missing and blank text fall through to the ordinary receipt. The
app's language picker and the account language can differ. HQ keeps a saved
receipt for an account language after removing that language from the app.
Nova keeps the saved text and emits it under the same external code, including
a code outside the app languages' code grammar, which a worker's account
language can still name. Preview
uses its selected language as the account language and shows the custom
receipt only after the authorized submission commits. Android uses its own
receipt.


A temporarily hidden Results or Details column keeps its saved output wording,
including source and translation review metadata. Disabling Search also keeps
its columns' wording. Hiding a list entry or turning off registration after an empty search preserves the menu action and the registration form’s own saved title. Publishing suppresses each hidden output until its control is visible again. Deleting the owner removes its dependent text.

A named locale omits generated text of zero length. A worker then sees the
first nonblank text in build order from the default locale. A present
whitespace-only value still draws the blank that CommCare writes for it.
Builder’s running app and shared app tests project the same installed values
and platform controls, while the wording editor keeps the raw authored text. Automatic translation
uses the source language’s effective wording for a customized output.
An inherited control continues to use its ordinary translated text.

HQ’s generated locale keys contain changing positions. The reader resolves each exact key against the document’s current generator, and the emitter projects a saved override back through that generator after applying ordinary translations. A key with no output or a blank value stays inert. An active Search screen has a generated description even when its ordinary description is empty. A Search field hidden in Web Apps can still have a label on Android. Their overrides keep the same output identities as the description or field moves. For navigation files, compare a repeated value with the language’s own map entry because an installation may exclude the full app’s fallback language. Generated icon and audio overrides keep the exact saved address. Android resolves
its media mount and local file aliases to the installed path. The installation
includes the file only when an ordinary carrier supplies it. Web Apps receives
the saved address and uses its own media lookup.
A network icon address stays on the navigation item’s generated locale.
The ordinary image activates the icon slot and keeps its existing package
entry. Android’s list and grid menus load recognized HTTP and HTTPS addresses
on the main thread. The installed CommCare app’s Android policy denies that
request, including mixed-case HTTP and HTTPS schemes. The address is retained
in the installation. Android Preview shows the stop only when the current
language resolves a network icon on a visible choice of the current screen.
Other screens and languages continue with their own icons. Web Apps passes a direct lowercase HTTP
address to the browser and consults the released media map for other values.
For an address outside the media map, the Android reference mounts and the
network schemes, the reader holds the exact locale value without adopting
an asset. The menu falls back to its ordinary display when no image loads.
A failed request for a direct HTTP icon leaves the reserved image area
blank. Switching the item back to its shared icon removes the override.

Case list image mappings keep the files keyed by their saved language codes.
An ordinary mapping still shares one asset. A localized mapping projects
its saved file for the requested code, then consults the full app's
language order. A saved blank stops that lookup. If the named locale has
no image, the worker consults the default locale from its installation
profile. The default takes the first nonblank locale value in that
profile's order. HQ calculates which files to package from the ordinary
maps before applying the locale fallback, so the reader tracks file
packaging separately from the localization it will show. The Builder
edits one language's mapping file at a time.

An audio address saved as generated locale text replaces the ordinary recording
in that language. It stays on the owning navigation item as text. Android list
menus play local files, and a grid long press hands an HTTP or HTTPS address to
the player. Formplayer sends Web Apps the selected address. Its list plays a
direct HTTP address or looks up a different address in the released media map.
A missing map entry leaves a visible audio control without a source.
An ordinary form or menu file can carry it for the full installation, including an entry under a language the app no longer offers. Named installation profiles package ordinary navigation media only for their selected languages. A case-list lookup image or an uploaded HQ logo supplies the file across profiles. When a translated menu needs a logo to supply the file, publishing checks that the destination still holds that logo and its mapped media. Two packaged paths to the same file fold to the strict ordinary slot, so publishing and reading again give the same document. Agreeing outputs of one ordinary text slot retain the existing fold. Runtime catalog text and language-selector names keep their target ownership.

A stale translation retains its original text, provenance and fingerprint. If a source-language change leaves that language with different wording on the device, its optional `workerFallback` carries the effective value and the fingerprint against which it was carried. A later source edit expires that fallback. Languages shows the worker wording beside the editable draft. Reviewing, replacing or clearing the draft retires its fallback. A stale translation becoming the source is reviewed first, with the exact phrase reachable from the HQ change review.

The optional `rtlProjectLanguages` record names project languages whose local text direction is right to left. Other project languages open left to right. Registered languages derive direction from the registry.

`wireCodes` holds each language's stored CommCare spelling. Nova mints it for a registered language. A project language keeps the exact code entered by its author or read from CommCare HQ. The schema requires a code for
every tag of `languageOrder` and none for any other tag, and refuses two
languages that hold one code. The mutation that adds a language carries its
code (`addLanguage` and `relabelSourceLanguage` carry a required `wireCode`,
which every producer mints through `lib/doc/languageMutations.ts`), the reducer
stores it as carried, and removing the language removes it. The English-only
state with no stored root reads as `wireCodes: { eng: "en" }`; a root whose
`eng` holds any other code is not that state and stays stored.

These are the implemented domain semantics:

- The tag is the language's stable record identity. Changing an identity is
  remove-and-add, because CommCare also treats the emitted spelling as locale
  identity; the sole-language relabel is the one exception.
- `LANGUAGE_TAG_PATTERN` (`^[a-z]{3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?$`) defines the registered part of the tag grammar. Project keys use a distinct `project:` prefix. Parsing admits shape only; registry membership is enforced
  at the authoring boundaries (tool schemas, design contract, picker), so
  persistence never consults catalogs.
- The source language describes the canonical values already stored on normal
  domain entities.
- The default language controls runtime start-up and is always first in
  `languageOrder`. It may differ from the source language.
- The source language is not represented again in `translations`.
- The source language cannot be removed. The default must be changed before
  removing the current default.
- A single-language app may replace its source/default language identity
  (`relabelSourceLanguage`). Once target translations exist, changing the
  canonical source language is not offered as a casual edit.
- Every individual living language is available for manual authoring,
  copy-from-existing, Preview, and export. AI capability policy governs only
  whether Nova offers automatic translation for an exact source→target
  direction; it can never make a language unavailable.
- `translatedFrom` is historical provenance. It may continue to name a source
  language that was later removed; target overlay keys, not provenance values,
  are what remain closed over the current catalog.

## Translation units and inventory

`lib/domain` owns the pure `collectTranslationUnits(doc)` derivation,
`collectLocalizedTranslationUnits(doc, language)` status projection, and
`resolveTranslationUnitValue(doc, language, id)` effective-value resolver.
Every other surface consumes them rather than walking display slots
independently.

A translation unit contains:

- an opaque stable `TranslationUnitId` derived from the owning identities and
  semantic slot;
- the value kind and source value;
- its current explicit and effective target values;
- a deterministic source fingerprint;
- status and provenance;
- its role, such as app name, field label, hint, help, validation message,
  option label, case-list heading, interval text, Search prompt, or Search
  action copy;
- a source-language breadcrumb through module, form, field, column, or Search
  screen;
- relevant context such as field kind, option value, sibling label, and
  authored constraint;
- value-specific rules, including whether blank content is legal and which
  reference tokens must survive.

Existing UUIDs identify app structure wherever possible. Ordered label mappings and image descriptions belong to a row UUID under the
owning column. A reorder, new comparison or renamed value preserves the row’s translations.
Earlier immutable documents address a label by its original literal key under
the column. Current heads convert the row and its managed translations together.
Nested values without UUID identity, such as a case-property option, use their
existing stable semantic key under the UUID-bearing owner. Classic permits a
case-property catalog to repeat one stored value, so later same-value
occurrences add their zero-based same-value ordinal: every legal label stays
injective while the first occurrence retains its established identity. The
mutation that changes such a key also remaps or removes the corresponding
translation entry atomically. Deleting an owner prunes its overlay entries as a
deterministic dependent effect once at the end of that same replayed batch;
per-entry translation writes do not rescan the full inventory. Source text
edits preserve the unit and the old overlay as out of date. Orphan translation
entries are not a valid stored state.

The unit registry is exhaustive over worker-facing display slots and derived
defaults. A reviewed slot classification and fixtures containing every carrier
make adding a new display-text schema slot without a localization decision a
test failure.

### Reference-bearing prose

`ProseTemplate` carries typed answer, case and worker references and calculated
values. In a question, help, hint, constraint message or choice, Builder and an
explicit `updateTranslations` edit can choose what that language shows. An
entry stores `valueMode: "independent-values"` when its reference multiset
differs from the source. Its expressions resolve at the original question or
option, and participate in validation, rename, deletion, capability checks
and runtime resource discovery at that site. Automatic translation protects
the source value identities and multiplicities, and never translates over an
out-of-date entry that holds its own values: it reports how many it kept. Text outside a form keeps
its existing reference contract.

A Missing unit may commit an explicit
source-identical human value, because equality does not mean the fallback was
reviewed. Inline Builder editors likewise retain a rejected target draft and
surface the commit-gate reason. Inventory search matches source, effective
target, and retained explicit target text. The structure-tree search consumes
the same localized values it renders. Both source and target comparison panes
use their own language direction, and language-selection/search controls expose
their names and selected state to assistive technology.

Neither AI nor human tooling reparses rendered `#form/...` text. UUID-backed
identity moves and display renames leave the source and target reference atoms,
unit identity, and fingerprint unchanged. The semantic case-property rename
command rewrites both source and target reference atoms and refreshes a current
entry's fingerprint without falsely declaring the surrounding translation
stale.

## Effective values and status

Adding target language B from existing language A is one atomic language
operation. It copies every currently effective A value into explicit B entries
and records `origin: copied`, `translatedFrom: A`, and `needs-review`. B is
never born blank, and the operation works for any existing A/B pair.

Agent/MCP `set` writes echo the current source fingerprint returned by the
inventory read. `review` writes independently echo both that current source
fingerprint and the prior explicit entry's fingerprint/value. Either concurrent
source or target change refuses the atomic batch instead of binding a
translation or approval to content the caller did not inspect.

Source fingerprints use schema-canonical JSON so persisted workspace replay and
canonical app reads agree despite JSONB object-key ordering. Semantic source
comparisons validate and recognize equivalent legacy `source-v1` payloads;
existing translations keep their effective values and review status without a
data migration. Invalid encodings and changes to source text, reference identity
or prose order still fail the comparison. Request, revision and receipt digests
retain their exact existing contracts.

Status is derived per unit:

- **Missing**: no explicit target entry exists, or a current entry of a form's
  itext is blank where the source or another language has text.
- **Needs review**: an explicit copied or AI entry matches the current source
  fingerprint but has not been reviewed.
- **Out of date**: the entry's source fingerprint no longer matches.
- **Ready**: an explicit reviewed entry matches the current source.

Missing and out-of-date target content resolves to the current canonical source
value in Builder, Preview, and emission. Nova does not show a semantically stale
translation merely because it is in the target language. The old value remains
available in the translation workspace for comparison. “Keep translation” can
review the old value against the new source without forcing a textual edit.

A blank translation of a form's label, hint, help text, validation message or
option label shows the default language's text, and where that is blank the
first language that has one. This is the fill CommCare HQ's form builder
applies on every save, so Nova writes it and a save changes nothing. A label
blank in every language is written with no label at all, and a written choice
blank in every language with no media is refused.

A direct human edit is reviewed. Copied and AI-authored values need review.
Review status is advisory rather than a draft/release gate: every document is
valid and every language has a complete effective projection at every commit.

Existing labels containing two or more stacked languages remain literal source
text. Nova does not split them heuristically. They can be cleaned up manually or
through an explicit reviewed translation action.

## Coverage boundaries

The primary inventory contains static worker-facing text that Nova can emit
faithfully today:

- app, module, and form names;
- visible field and group/repeat labels;
- field hints, help, validation messages, and inline select option labels;
- case-property option labels when they provide runtime display labels for
  case-list select values;
- case-list column headings, ordered rule labels, image descriptions, interval text,
  and phrases used in a calculated value;
- Search input labels, screen title/subtitle, and action label, including
  effective Nova defaults.

A label or image description belongs to its mapping row. A phrase in a
calculation belongs to that column and phrase UUID, including while the
phrase is unused. Moving a rule or changing its condition keeps its
translations. Preview uses the worker’s selected language to compute both
the shown cell and the value that orders the list. The HQ reader preserves
the source meaning of its translated variables, including native text
replacement inside an expression’s literals.

The same inventory boundary also returns explicit coverage diagnostics through
the Languages workspace and `get_languages` for content that cannot honestly
participate. These values do not disappear behind a misleading 100 percent
score:

- lookup-backed option labels are mutable Project table data and require a
  separate localized-lookup-column model;
- Connect names and descriptions have no multilingual carrier on the current
  accepted wire;

- automation messages have recipient-language semantics independent of an app's
  currently selected locale;
- authoring-only metadata such as purposes, case-property guidance, personas,
  roles, organization descriptions, and setup instructions is outside the
  worker-app language catalog unless it feeds an emitted display surface.

### Localized media

A question label, supported help slot, and written choice keep shared image, audio and video identities and sparse role-specific entries keyed by app language. A missing itext form in a target translation follows the actual default and stays absent in that translation on export. A key introduced only outside the form default is a placed repair in HQ. A language-specific edit targets the field and choice identities so a concurrent edit to a different language survives.

The image and spoken name of a module, form, case list menu item or Register button use separate language entries. The installed default strings supply a missing strict path. The complete app can source a fallback from a language formerly present, while a named installation limits its candidates to its own languages. The reader retains the former code when that decision changes the visible file. Media referrals, Project authorization, deletion, remapping and archive budgeting enumerate shared and translated files through the same media walk.

## Builder and Preview experience

The Builder header has a compact global language selector beside Preview.
Changing it selects the worker-content lens for the structure tree, canvas,
inspector, case workspace, and running Preview. Nova's authoring chrome remains
in the author's interface language. The selected language is URL-owned (the
`?lang=` tag) so it survives reload, navigation, back/forward, and shared
links. With no explicit selection, the app's default language is effective.
Every Builder selector and edit resolves that URL-owned language against the
exact document snapshot it is reading or mutating. If the selected language is
removed locally or by a peer, the same store notification falls back to that
snapshot's default language; no descendant can project or write through a
stale locale between the store update and the provider re-render.

Within one Builder batch, translation projection follows the preceding edits
and clears in that batch. A later edit that restores the original value still
wins over an earlier change; a later clear also removes a target created in the
same batch. These ordering rules are exercised through the production projector.

A language renders only through the derivation helpers: the switcher and the
per-language cards show the endonym, the English qualified name where it
differs, and the direction word. No ISO code appears in any Builder surface;
the URL tag is the one technical exception. The switcher trigger carries a
tooltip with the full English qualified name, and a qualifier line
distinguishes two entries that share a language axis.

App setup's Languages section contains:

- the ordered language catalog with Source and Default badges;
- Ready, Needs review, Missing, and Out-of-date coverage;
- Add language, set default, sole-source language change, and remove actions;
- unsupported/dynamic coverage diagnostics;
- a searchable and filterable translation workspace.

The Add language dialog discloses progressively: search for the language by
its own name or English name (the registry's lazy search chunk loads on open;
a typed Set 3 code resolves through search like any other query, and a
macrolanguage or alias query yields a code-free notice with the member
languages as selectable rows); then a Writing system select, rendered only
when the language branches, with no default; then a Regional conventions
select, rendered only when meaningful, whose first option is the language's
general conventions. A resolved duplicate refuses inline by name. The dialog also accepts an explicit project language code. Its language card offers a local writing direction. The dialog asks for an
existing “Start with” language; copy is always available. The workspace
reports whether the exact direction belongs to the automatic launch set, but
this ordinary edit gesture never initiates a paid model call: automatic
translation is an explicit architect operation during an initial build.

The translation workspace uses source/target rows grouped by owning screen and
form. Context is concrete, for example “Intake → Patient name → Hint.” It has
status filters, answer chips for a question's or choice's text (which may show
values of its own), reference-safe prose tokens for a case property option's
label, and a jump to the owning Builder screen. Wide layouts show source and target side by side; narrow layouts edit
one target row without compressing two columns below usability.

When a target language is selected in the ordinary Builder, editing a
worker-facing value writes the target overlay. The global selector remains
visible while editing, and the Languages workspace is the authoritative
side-by-side source/target review surface. Structural IDs and authoring-only
values never change with the language lens. An existing target edit may share
one gesture with a structural edit; the target string and canonical structure
still land as separate mutations in one admitted batch. A newly-created entity
is born with canonical source content. An optional worker-facing slot that has
no source content yet is added under the source lens before a target can
translate it, so selecting a target can never put that target language into the
canonical source by accident.

Preview consumes the same effective-value resolver and selected locale. It
applies language direction to worker content and input controls. Preview-only
diagnostics and editor guidance remain Nova authoring UI rather than pretending
to be emitted app content. Its live engine resolves the presentation language
against every rebuilt document snapshot while preserving the current entry and
answers. Portaled controls provide the worker direction to Base UI's positioning
context as well as the popup DOM, so logical start/end alignment is correct for
RTL content.

Preview's platform catalog supplies English/Spanish navigation and generic
validation, live question/section/repeat positions and required announcements,
group/repeat controls, datetime Date/Time names, and Nova-owned GPS address-search,
wait/empty-state, location guidance, browser-location failure and manual-coordinate copy.

Running-app menus, breadcrumb navigation, record lists and details also follow
the selected English/Spanish language. This includes filters, counts, selection,
paging, blank-value labels, loading and empty/error states. Authoring setup and
diagnostic guidance stay in English.

Live forms and Search share `WorkerDatePicker`
for calendar text and accessible labels, placeholder and Clear. Date display
passes the canonical selected tag to Intl, retaining its regional suffix; the
calendar uses generic English/Spanish labels and week layout. The generic
authoring picker keeps its English defaults. Language rerenders retain answers
and drafts and revalidate already-invalid questions after rebuilding, including
blank required answers whose authored constraint is skipped. Previously clean
questions remain clean. Retained platform review announcements resolve in the
current language; authored and server messages keep their own wording. Ordinary
input blur still commits and normalizes values. Other worker
languages use
English platform copy. Browser location failures retain typed reasons and resolve
their catalog wording in the committed worker language when delivered. Language
changes retain the request and exact coordinates. Google's map tiles, controls,
gestures, place names and resolved addresses keep Google's own language. Clock
formatting, record metadata, media controls and other accessibility labels and
diagnostics remain outside this catalog.

## Solutions Architect and MCP experience

The shared SA/MCP surface has one coherent language family:

- `get_languages`
- `get_translatable_content`
- `add_language`
- `update_language`
- `remove_language`
- `update_translations`

The implemented names follow the registry's camelCase SA / snake_case MCP
convention. Every tool speaks identity objects wherever a language is named;
no tool passes or returns a combined tag. Registered identities are checked against the registry
at this boundary, composed from registry verdicts, each rejection naming what
was tried, what is expected, and what to use instead: a macrolanguage lists
its individual members, a two-letter code names its Set 3 replacement, a
branching language with no script names the required choice and its options.
`get_languages` returns identities plus derived display fields (endonym,
English name, qualifiers, direction, isSource, isDefault,
automatic-translation status, coverage). `add_language` is the nonblank
product operation: it composes the raw language mutation with one explicit
copied entry per current unit in a single commit. `update_language` moves a
language after another app language, makes one the runtime default by putting
it first, changes a language's identity (the source's only while it is the
app's only language), and sets a project language's writing direction
(`set-direction`).
`update_translations` accepts at most 50 unique units, treats
machine-authored values as Needs review, requires a set to echo the current
source fingerprint it translated, and requires review/keep to echo the current
source fingerprint plus the prior explicit entry's fingerprint and value. All
mutations use the same document grammar and commit gate as the Builder.
`get_translatable_content` is snapshot-bound, bounded, and pageable, supports
language, owner, role, text, and status filters, and exposes context plus
protected segments from the central inventory. An external agent may author
translations through the bounded translation mutations. Nova's durable
translator is an explicit construction operation whose exact direction must be
Available. The architect calls it for requested translation during a build.

There is deliberately no high-level existing-app automatic-translation tool.
The build's requested translation uses the same authorized model-response ledger
and private workspace as the architect. Ordinary edits, Builder and MCP retain
the bounded inventory and translation mutations; they do not start a hidden
paid translation job.

The follow-up SA responds in the language the user is speaking unless the user
asks for a different response language. That conversational choice is separate
from the app's source/default/target language choices. A French conversation
may build canonical French content and request English as a target, or may
discuss an English-source app without changing its source language. Prompt
guidance must never infer an app-language mutation merely from conversation
language.

The shared Markdown plan describes the requested source, runtime default,
target languages and any copy-only choices. The architect configures those
choices through the language tools. Distinctness compares `languageTag(...)`.
A consequential ambiguity about script, regional variety or runtime default
belongs in the conversation; conversation language alone is not such a request.

## AI translation service

Translation is a named model role using GPT-6.1 Sol at xhigh effort through Nova's installed AI
SDK structured-output path. The SDK API called “translation” is speech/audio
translation and is not used for text localization.

The translator receives batches grouped by owning screen/form and split at a
12,000 estimated-token target. A single translation unit is indivisible: an
oversized unit stays alone without truncating its source. Each batch includes:

- source and target languages, each as `{identity, descriptor}` where the
  descriptor is the registry-derived prose ("Mandarin Chinese (Simplified
  script, Singapore conventions)"), environment-stable so batch digests stay
  deterministic;
- app name and relevant workflow context;
- unit roles and breadcrumbs;
- sibling labels/options where they disambiguate meaning;
- protected prose-reference tokens;
- a bounded terminology glossary derived from current saved translations and
  prior accepted batches, including protected templates, roles and screens.
  Saved menu and form names take priority so directions use the names workers see.

The system prompt asks for natural worker-facing text that follows the target's
script and regional conventions. Saved and accepted wording is contextual
guidance, never a mechanical copy between units: identical English labels can
have different meanings or grammatical forms in different workflows. Every new,
outdated or unreviewed copied unit goes to the translator with its own role,
question and screen context. Current translations remain unchanged and are not
requested again; missing, stale and unreviewed copied values never seed the
glossary. Protected-template context retains every typed reference identity.

Actual source line breaks must survive translation. When the source contains real
line breaks and no literal backslash-`n` instructions, the codec corrects doubled
JSON newline escapes to actual line breaks before accepting the value. It leaves
authored literal escapes intact and refuses output that loses source line or
paragraph breaks. Existing malformed formatting is preserved in its current
entry but does not seed reusable wording for other screens. The codec does not
generally unescape text or reparse reference spellings.

An explicitly incomplete provider response is refused even when the SDK parsed
a complete-looking object. Its usage and failure remain durable; it cannot
advance the document or become a successful replay.

Output is structured and must cover the exact requested unit IDs. The server
rejects missing, extra, duplicate, wrong-kind, blank-illegal, or
protected-token-invalid results. Roles emitted through CommCare locale files
also pass the shared locale-file representability check before a paid batch is
accepted, so boundary whitespace, carriage returns, a literal backslash
followed by `n` or `#`, and in a menu's or form's name, a case list menu
item's or Register button's label or a Search field's label a `${` some screen
fills, cannot become a durably replayed commit failure. In those roles the
codec first leaves out each backslash a model writes before `#`, the Markdown
escape, and before a reference token, whose text starts with `#`: CommCare
Core reads `\#` as `#` in the line HQ's build and Nova's archive write
(`translator.ts::normalizeTranslatedFormatting`), so the kept text is what a
device shows. A `${` is content and is never rewritten: the refusal tells the
model what to write instead, as each refusal of the check does. Markdown delimiter preservation
is measured by the acceptance harness and judged by the bilingual reviewer;
Nova has no general markdown-validity oracle and does not claim one. Paid
results and usage are stored durably before staging. Each batch has an independent
conversation, with at most three responses to resolve invalid output. Its identity
includes the source fingerprints, payload, model, prompt and schema. Recovery
reuses accepted responses. Translation stages all accepted values together against
the invocation's current workspace and reaches the app through its normal save
gate. Current translations are preserved; missing, outdated and unreviewed copied
values are translated. Adding a target and its translations is atomic.

All AI output begins as Needs review. Translation failure never silently
degrades an accepted “translate with Nova” build into copy-only output.

### Capability policy

Manual authoring and copy support every individual living language. Automatic
translation is directional and gated separately. Nova must not claim that Sol
supports a language merely because the model can produce some text in it.

Availability is a single membership test on the language axis:
`automaticTranslationLaunchLanguage(identity)` checks
`identity.language` against the checked-in launch set. Script and region
never affect availability, so two writing systems of one language
(`cmn-Hans` and `cmn-Hant`) are Withheld as a pair: script conversion is not
translation. The checked-in launch manifest contains exactly the 57 languages
selected for Nova's initial product policy; every direction between two
distinct members is Available. Languages outside the set remain Not evaluated
for automatic translation without losing any manual, copy, Preview, or export
capability.

This launch set is a deliberate product allowlist, not an assertion that
OpenAI published those exact languages for Sol or that every directed pair has
independent benchmark certification. Public evidence remains useful context but
does not provide an exact Sol support table:

- OpenAI's current [Sol model page](https://developers.openai.com/api/docs/models/gpt-5.6-sol),
  [GPT-5.6 announcement](https://openai.com/index/gpt-5-6/), and
  [system card](https://deploymentsafety.openai.com/gpt-5-6-preview/gpt-5-6-preview.pdf)
  publish no multilingual or text-translation coverage table for Sol. The model
  accepts and produces text and supports structured output, but those interface
  capabilities are not translation-quality evidence.
- The older GPT-5 system card's translated MMLU evaluation covers thirteen
  languages, but it measures translated knowledge questions on a different
  model family rather than translation fidelity. It is a useful prior for
  selecting evaluation candidates, not a product support contract for Sol.
- The narrow third-party [BelinDoc translation review](https://belindoc.com/blog/gpt-5-6-translation-review-sol-terra-luna)
  reports strong Sol results on clean English-to-Chinese, Chinese-to-English,
  and Japanese-to-English passages. It contains only eight short passages,
  relies on LLM judges, keeps raw results private, and found a material OCR
  weakness. It demonstrates plausible capability in those tested directions;
  it does not establish broad language coverage.

Automatic translation has three plain-language availability states:

- **Available**: both language identities belong to the 57-language launch set
  on their language axis and are distinct there; the exact direction may use
  Nova's durable initial-build translator. Machine output still starts Needs
  review.
- **Not evaluated**: manual authoring and copy are fully available, but Nova
  makes no quality claim and does not offer a paid automatic run.
- **Withheld**: the pair shares one language axis (script or region conversion
  is not translation), or current evidence failed the quality threshold; Nova
  explains the limitation without describing the language itself as
  unsupported.

The policy is evaluated directionally even though the launch manifest currently
opens every distinct ordered pair within the set. That keeps future evidence
able to Withhold one weak direction without mischaracterizing its reverse. It
also supports the intended reverse test: a Nova conversation can be conducted
in French while the app preserves French canonical content and requests English
worker-facing translations.

`npm run eval:translations` is the explicit paid harness. It requires
`--confirm-paid`, one `--direction source:target` (two language tags, such as
`eng:spa`), and a new output directory; it has no default direction and never
edits the production policy. Its curated English, Spanish, and French source
fixtures exercise compact UI copy, public-health terminology, related option
sets, validation instructions, meaningful markdown delimiters, and protected
references. Any individual living language may be tested as a target. A run
writes the exact candidate, model/prompt/schema and fixture versions, usage,
deterministic structural checks, and a separate bilingual-review template. It
supplies evidence for future policy refinement but never changes the
checked-in launch manifest by itself.

## Initial build integration

The architect writes canonical source-language content and requests translation
against the current app inventory. It can refine either language through the
same shared authoring tools before saving and reviewing the app.

```text
Markdown plan → independent review → authoring and requested translation
              → valid checkpoints → actual app review → finish
```

Translation is an authoring operation, with no separate build plan or finalizer.
The architect and peer judge the actual app against the request and shared plan.
Code enforces authorized saves, canonical validity and exact completion. The
initial app remains reserved for that build until it finishes. A failed batch
returns an actionable error with no partial translation write; it does not
silently substitute copied text for the requested translation. Recorded batch
messages, reasoning summaries, repair feedback and usage appear in `/agents`.

Each batch allows at most three responses, with concise repair feedback for
invalid output. Its durable context binds the invocation, batch input, source
fingerprints, model, prompt and schema. Recovery reuses accepted responses for
that context and retains every call's usage. All accepted values stage together
through the private workspace; a failed batch publishes none of them.

Later source edits derive Missing/Out-of-date status immediately. Nova never
makes an unannounced paid call after a keystroke. Existing-app authors and
external agents use the bounded inventory and translation mutations until the
separate durable edit-translation lifecycle exists.

## CommCare emission

The compiler derives an effective localized projection without mutating or
cloning `BlueprintDoc` into a second app model.

- `lib/commcare/languageWire.ts::mintLanguageWireCode` chooses a wire code
  once, when a language is added: the identity's preferred spelling where no
  held language has it, else the suffixed form. The producer of the
  `addLanguage` or `relabelSourceLanguage` mutation calls it and the mutation
  carries the result; no reducer calls it. Each identity's preferred spelling
  is its Classic catalog row's code, reached directly or by widening a
  macrolanguage member through its macro (`cmn` widens through `zho` to
  Classic's Chinese row): three-letter except the four grandfathered
  two-letter rows (`eng`→`en`, `spa`→`es`, `swh`→`sw`, `afr`→`af`). An
  identity with no Classic reach takes its Set 3 code, which is always
  wire-valid. The suffixed form lowers the identity's script and region into
  a single suffix segment (`cmn-Hant` → `cmn-hant`), because Classic's grammar
  allows exactly one hyphen; no preferred spelling holds one, and distinct
  registered identities sharing a language differ in script or region. When
  an exact project code also occupies the suffixed spelling, Nova appends
  lowercase letters until it finds a free code and stores that binding. Reading a native macro code with a script or region considers every member that supports the suffix. A unique matching picker name can select one of those identities. An ambiguous spelling stays a project language. A previously bound code keeps its existing identity.
- `planLanguageWire` reads `localization.wireCodes` and computes no code; the
  map is total and injective because the schema holds it so. A project code is immutable. When a registered language is renamed in HQ, `rebindLanguageCodes` checks all previous bindings then records the new spellings together, carrying every translation on the existing tag. Adding or removing a
  language never renames another's; removing a language frees its code. The
  English-only state with no stored root still emits `en`.
- The device picker identifies a project language by its verbatim code. Registered name rows come from the registry's baked display labels at
  the most specific key, so two branches of one language stay distinguishable
  in the device language menu. Never runtime `Intl`: Node/ICU variance must
  not reach wire bytes.
- An `eng`-only app, including every app with an absent localization root,
  emits byte-identical output to the historical `en`-only shape: wire `en`,
  `default/` and `en/` directories, the `en=English` row, `lang.current=en`,
  itext `lang="en" default`, and HQ `langs: ["en"]`.
- HQ JSON `langs` follows `languageOrder` in wire codes, with the default
  first.
- Every localized HQ property map contains every configured language.
- Localized app-name values populate the appropriate app-string overrides while
  `Application.name` remains the canonical source authoring name.
- Every XForm receives one translation block per language and exactly one
  default. The existing itext registry is populated through the localized
  resolver so text IDs and reference-bearing output remain identical across
  languages. Optional hints, help, validation messages, and container labels
  emit when any configured language has effective content, even when the source
  template is empty. An expression that reads a question's wording
  (`jr:itext`) holds the translation unit's identity and prints the id
  `lib/commcare/xform/itextIds.ts::itextIdFor` gives the itext block, and one
  that reads a choice's label (`jr:choice-name`) holds the question's UUID and
  prints its current path, so each reads the worker's current language and
  survives renames. Wording that holds a reference cannot be read this way
  (`XPATH_FUNCTION_CONTEXT_UNAVAILABLE`, reason `itext-reference`), because
  Core returns its `${n}` placeholder.
- Suite app strings become a complete table per language rather than one map
  copied to every directory. Multi-select label expressions retain each option's
  original catalog index when non-token values are skipped. A
  `translatable-enum` column's variables, a select's labels and an interval's
  text, use fixed-width, prefix-free indices because HQ discovers them through
  ordered substring replacement. An ID mapping is HQ's `enum`, whose variables
  HQ names from each entry's value. In a list with no case tile, a column hidden
  from Results is HQ's `invisible` column on both paths: the raw property, with
  no label expression and no enum variables, under an empty header that has no
  locale id and no app string. An order rule on it is a sort element over the
  property name. Only a hidden calculated column, and a hidden column over
  `case_id`, keeps its expression and the positional
  join. In a tile list a hidden column is no field, and its order rule is a sort
  element with no stored column. A sort element's `display` holds one key, the
  first language's wire code, with empty text.
- The direct CCZ writes the default table to `default/app_strings.txt` and each
  other table to its wire-code directory. Every table carries the language
  name rows and `lang.current` values CommCare's picker expects. Values
  are written as CommCare HQ's build writes them
  (`localeFile.ts::hqLocaleFileValue`): a `#` no backslash precedes and a
  physical line break are escaped. The commit gate refuses a literal
  backslash followed by `n` or `#`, a carriage return, and boundary
  whitespace (`APP_STRING_VALUE_UNREPRESENTABLE`), because Core's locale
  reader shows each of them as other text. The same rule refuses a `${` in a
  menu's or form's name, a case list menu item's or Register button's label
  and a Search field's label (`localeFile.ts::appStringValueIssue`): Android's
  screens and every screen title read those through Core's
  `Localizer.processArguments`, which shows `Visits ${0}` as `Visits`, while
  Web Apps' menu list shows the stored text.
- HQ-upload and direct-CCZ paths consume the same projections and receive
  separate exact boundary tests.

The XForm oracle proves unique languages, one default, per-language itext
completeness, and identical referenced text-ID sets. The suite oracle validates
each locale table rather than only the default table. HQ JSON oracle fixtures
cover language maps and app-name overrides. Bilingual inline-byte fixtures are
grounded in the current HQ/Core functions named under Binding CommCare facts.

## Persistence, mutations, and validity

Language catalog operations and bounded translation updates use the granular
`relabelSourceLanguage`, `addLanguage`, `removeLanguage`,
`moveLanguage` (the language and its preceding language, or null for first),
`setDefaultLanguage`, `setTranslation`, and exact-value-fenced
`reviewTranslation` mutations. `relabelSourceLanguage` and `addLanguage` carry
an `AppLanguageIdentity` object; the other kinds reference an existing
language by its tag. `setProjectLanguageDirection` writes the local direction of a project language; `rebaseSourceLanguage` moves effective text when a new HQ source language is evidenced. The mutations participate
in admission, reducer replay, undo/redo, diffing, accepted app-change rows,
and multiplayer exactly like existing Blueprint mutations. Shared agent/MCP
tools compose these same commands rather than introducing a second write
dialect.

Builder language dialogs draft only the choice the local user is making; an
untouched control continues to follow the live document, so a concurrent peer
edit is never restored from stale component state. Names and direction are
derived at render rather than carried as drafts.

The localization schema and document-aware validator enforce catalog closure,
default ordering, source/target rules, entry kinds, unit existence, reference
tokens, and per-slot content requirements. Missing or unreviewed translations
are quality states, not validator findings, because an effective source fallback
always exists. An invalid language catalog or malformed translation entry can
never commit.

The stored shape is canonical-only. The one-off language-identity migration
(`scripts/migrate-language-identity.ts` over
`scripts/lib/languageIdentityRepair.ts`, run only through its explicit
historical-repair CLI) rewrites every store that can hold the old
code-keyed shape: `apps.localization` roots, `app_changes.mutations` payloads
(including removal of `updateLanguage` rows), `app_change_fold_baselines`
snapshots, and stored translation-batch state. The migration script's private
reader is the only place in the codebase that can parse the old shape. Each
app's rewrite applies in one transaction. An English-only root becomes SQL
NULL, and the equivalent baseline property is removed, using the same rule as
ordinary mutation replay. The result is proven by re-folding the app
from its baseline over the rewritten rows with the canonical-only schemas; a
fleet postcondition scan asserts zero old-shape occurrences remain. A tag the
mechanical rules cannot decide lands in a reviewed explicit-mapping table, and
the migrate refuses to run while an entry is missing.

## Documentation and client contracts

The Nova surface documents this capability in:

- public Languages and translation documentation;
- MCP tool documentation and examples;
- the nearest domain, doc, agent, Builder, Preview, and CommCare `CLAUDE.md`
  contracts.

The sibling `nova-plugin` is the model-facing copy of the public MCP contract.
Its build, autobuild, and edit guidance states the identity-object contract:
pass `{language, script?, region?}` objects, never combined tags; rejections
name the identifiers to use; names and direction derive and are never
authored. Tool allowlists and copied schemas/prose remain in parity. The
plugin manifest version is bumped with each contract change.

## Verification

The capability holds only while all of the following remain true:

- canonical documents pass schema, mutation, replay, undo, diff, topology, and
  multiplayer tests, and the identity-repair fixtures prove the migration's
  rewrite, re-fold, idempotence, and refusal behaviors across all four stores;
- unit IDs survive moves and identity renames, while deletion and semantic-key
  edits update overlays atomically;
- copy, manual edit, review, stale fallback, keep-translation, default change,
  remove, RTL, and unsupported-content behaviors have focused domain and UI
  coverage;
- SA and MCP expose identical language semantics and bounded inventories, and
  every registry rejection message names the identifiers to use;
- an initial multilingual build proves requested translation durability,
  bounded repair, billing, exact receipts, atomic staging and final compilation;
- compiler fixtures prove two or more languages through HQ JSON, every XForm,
  suite locales, app strings, language picker labels, local CCZ, and HQ
  upload, plus the wire plan's grandfathered spellings, macro widening, and
  collision suffixing, and the `eng`-only byte pin;
- Builder and Preview tests cover URL-owned language selection, responsive
  layouts, keyboard/touch interaction, focus, and target-language editing;
- production state tests exercise protected prose, translation inventories,
  label derivation and mutation projection without a simulated DOM. The
  language browser journey uses the real registry, persisted target writes,
  reload and Preview, plus another tab's draft edit and language removal;
- `nova-plugin` source tests and contract checks pass against the final MCP
  names and behavior;
- provider schema validation and live translation-quality evaluation run only
  after fresh approval because they spend money.


## Installation profiles

Each named installation in `appSettings.installationProfiles` has a UUID, a display name, an ordered nonempty subset of the app’s language identities and a practice-worker requirement. The first selected language opens on installation. An app language can be removed once every profile that uses it has been edited. Adding a language to the app leaves existing installations as authored. The installation with all app languages follows the app’s language order.

Builder Languages, the Solutions Architect and MCP commit granular profile changes through the same document mutation. Preview uses the selected profile as a language lens. Device export chooses the same locale list for the suite, app strings and XForm translations. A portable device archive uses the existing translation fallback for the full source document. A profile requiring a private restore directs the user to the released installation in its own project space. The deployment identity ledger holds that space’s profile key and practice-worker account.

A signed review of HQ changes resolves a profile through the destination ledger, including an HQ-assigned key that differs from Nova’s derivation. The review compares both language definitions and the project-space worker, including when only the worker changed. An older acknowledged baseline with profiles missing from Nova offers them for adoption even when the source is identical. When HQ deletes a bound key, only a person’s selection of an exact replacement in the same authorized project space can move its existing Nova UUID. The replacement receives its own practice-worker evidence. A manual HQ import lists each installation that needs a destination worker in its accompanying guide.

Changing the only app language’s identity changes that identity in every named installation in the same accepted mutation. The UUID and its deployment binding stay with the installation. A signed HQ change review names each old and new installation, ordered languages, initial language and the destination’s practice worker. A worker-only change still requires the person’s explicit decision. The fresh review digest holds the actor, project, app, target mapping generation and complete before-and-after profile rows. The baseline records an accepted digest with the actor and app revision under the write lock. If an unrelated app edit obsoletes a publish review, the person can still select an existing HQ row by its exact key. No matching worker can move from another destination.

Named installations store the ordered subset of app language tags. Their visual controls derive human names through the language registry, including qualified identities and the lazily loaded long tail. The shared app overview reports their count. A scoped read of `getLanguages` (`get_languages`) with `installations: {}` returns UUIDs, names, ordered structured language identities, and practice requirements. A cursor continues that inventory; an unusually long definition spans consecutive lossless parts. `updateApp` accepts those same language identities when creating or changing an installation.
