"""The native proof families and the chains between them.

A family is one corpus: the directory ``$PROOF_OUT/native/<family>`` its
producer writes, the HQ step (``steps.STEPS``) that regenerates HQ's artifacts
into the same directory, and the resource namespace (``/<family>/...``) the
Core classes that read it load from. The chains run in this order, per family:

    producer -> HQ step -> Core class -> HQ payload check

with two families that interleave further: ``media``, whose HQ pass waits for
Core's parse of the exact sources HQ asks Formplayer to validate (the
certificate ``MediaRuntimeTest.sourceFormsParseWithRealCoreBeforeHqMatching``
writes), and the payload families (``navigation``, ``function``, ``quote``,
``csql``), whose Core classes write the search queries HQ's compiler then
reads (and, for ``csql``, HQ's case search then runs over saved cases).
"""

from dataclasses import dataclass

VITEST = "node_modules/.bin/vitest"
# How every one of Nova's TypeScript commands here runs, as the corpus emitter
# runs: Nova's server modules start with `import "server-only"`, which throws
# at import under Node's default conditions and is an empty module under
# `react-server`, so a producer that reaches one (the csql producer reads the
# manifest's inventory) runs only with the condition.
NODE = ("node", "--conditions=react-server", "--import", "tsx")


@dataclass(frozen=True)
class Family:
    name: str
    # The command that writes the corpus, run from the checkout's root. A
    # script producer takes the output directory as its last argument; a
    # Vitest writer reads it from ``output_variable``.
    command: tuple[str, ...]
    output_variable: str | None = None

    @property
    def uses_vitest(self):
        return self.command[0] == VITEST


@dataclass(frozen=True)
class Zone:
    label: str
    jvm: str
    provider: str | None = None
    offset_only: bool = False


# A zone changes the test JVM itself: Core's epoch is fixed when DateUtils
# loads, so swapping its provider alone cannot exercise another device zone.
# The provider rows hold the browser contexts Formplayer installs on a UTC JVM.
ZONES = (
    Zone("utc", "UTC"),
    Zone("new-york", "America/New_York"),
    Zone("kolkata", "Asia/Kolkata"),
    Zone("kiritimati", "Pacific/Kiritimati"),
    Zone("formplayer-new-york", "UTC", "America/New_York"),
    Zone("formplayer-kolkata", "UTC", "Asia/Kolkata"),
    Zone("formplayer-new-york-offset", "UTC", "America/New_York", offset_only=True),
)
DEVICE_ZONES = ZONES[:4]

# Each listed class runs in these zones' own JVMs, never the suite's JVM.
# CORE_CLASSES still names its family, so its upstream failures are reported.
# Date parity is the device's own behaviour, so it runs in the device zones only.
ZONED_CLASSES = {
    "CoreDateParityRuntimeTest": DEVICE_ZONES,
    # The worker's today() and a date and time ordering in a clause chosen at
    # run time, in a zone whose day differs from UTC's and in one with
    # daylight saving (the csql fixture's CSQL_DEVICE_ZONES).
    "CsqlCompositionRuntimeTest": (ZONES[0], ZONES[3], ZONES[1]),
    # The date-and-time split's join holds the instant the question held for a
    # wall clock, in a gap and a repeated hour too, as a device reads it.
    "DatetimeSplitRuntimeTest": DEVICE_ZONES,
    # The function vectors' golden: a zone with no daylight saving and one with it, where a date and time at the
    # change reads another day number.
    "FunctionVectorRuntimeTest": (ZONES[0], ZONES[1]),
    "InstantOrderingRuntimeTest": ZONES,
    # A phone writes a date and time as CommCare HQ stores it, UTC, whatever the
    # device's zone: Core prints %Z in it and fixes its epoch at class load.
    "StoredInstantRuntimeTest": DEVICE_ZONES,
    # A calculated value in a text prints as Preview prints it; the date and
    # time vector reads the device's zone.
    "ProseValueRuntimeTest": DEVICE_ZONES,
    # The day a restored case's date_opened and last_modified read as, against
    # an unsynced device write's, on a device and in Web Apps' browser zones.
    "RestoredCaseDayRuntimeTest": ZONES,
}


def _script(name, producer):
    return Family(name, (*NODE, f"proof/native/producers/{producer}"))


# Vitest's options for a writer (proof/corpus/emissionProcess.ts::VITEST_WRITER_OPTIONS says why each): the config
# loaded by Node's own import rather than bundled into node_modules/.vite-temp, and neither Vitest's results cache
# nor its module cache, so a producer writes nothing under node_modules, which the harness mounts read-only.
VITEST_WRITER_OPTIONS = ("--configLoader", "native", "--no-cache", "--fsModuleCache=false")


def _vitest(name, test_file, variable):
    return Family(name, (VITEST, "run", test_file, "--project", "unit", *VITEST_WRITER_OPTIONS), variable)


FAMILIES = {
    family.name: family
    for family in [
        # Nova's export of each form proof/hq/fixtures/advanced-rule-shapes.json holds, which
        # proof/hq/test_advanced_rules.py builds beside HQ's own models.
        _script("advanced-rules", "emit-advanced-rule-evidence.ts"),
        _script("arithmetic", "emit-arithmetic-evidence.ts"),
        _script("case", "emit-case-evidence.ts"),
        _script("case-choice", "emit-case-choice-evidence.ts"),
        _script("case-list", "emit-case-list-evidence.ts"),
        _script("connect", "emit-connect-evidence.ts"),
        _script("container", "emit-container-evidence.ts"),
        _script("csql", "emit-csql-evidence.ts"),
        _script("endpoint", "emit-endpoint-evidence.ts"),
        _script("expression", "emit-expression-evidence.ts"),
        _script("form-link", "emit-form-link-evidence.ts"),
        _script("function", "emit-function-evidence.ts"),
        # The function vectors Core's answers are recorded for (FunctionVectorRuntimeTest), the golden Preview and
        # the case store are held to.
        _script("function-vectors", "emit-function-vectors.ts"),
        # One local archive whose streamed lookup rows put its suite past 16 MiB, which
        # proof/native/test_large_device_lookup.py installs in Core.
        _script("large-device-lookup", "emit-large-device-lookup.ts"),
        _script("localization", "emit-localization-evidence.ts"),
        _script("location", "emit-location-evidence.ts"),
        _script("lookup", "emit-lookup-evidence.ts"),
        # Nova's lookup workbook writer and readers bundled for the image's Node, which
        # proof/hq/test_assigned_lookup_runtime.py runs on the rows and workbooks HQ makes.
        Family("lookup-workbooks", ("node", "proof/native/producers/build-lookup-workbook-tools.mjs")),
        _script("media", "emit-media-evidence.ts"),
        _script("menu-screens", "emit-menu-screens-evidence.ts"),
        _script("navigation", "emit-navigation-evidence.ts"),
        _script("nested-menu", "emit-nested-menu-evidence.ts"),
        _script("no-matches", "emit-no-matches-evidence.ts"),
        _script("oracle", "emit-oracle-evidence.ts"),
        _script("predicate", "emit-predicate-evidence.ts"),
        _script("prompt", "emit-prompt-evidence.ts"),
        _script("quote", "emit-quote-evidence.ts"),
        _script("relation-instance", "emit-relation-instance-evidence.ts"),
        _script("search", "emit-search-evidence.ts"),
        _script("standard-case-reads", "emit-standard-case-reads.ts"),
        _script("static-quote", "emit-static-quote-evidence.ts"),
        _script("tile", "emit-tile-evidence.ts"),
        _script("worker", "emit-worker-evidence.ts"),
        _script("worker-journey", "emit-worker-journey-evidence.ts"),
        _script("xml", "emit-xml-evidence.ts"),
        _script("xpath", "emit-xpath-evidence.ts"),
        # The admitted expander corpus and the HQ-JSON oracle probes are
        # written by the Vitest suites that already build them.
        _vitest("expander", "lib/commcare/__tests__/expander.test.ts", "NOVA_EXPANDER_EVIDENCE_DIR"),
        _vitest("hq-oracle", "lib/commcare/__tests__/hqJsonOracle.test.ts", "NOVA_HQ_ORACLE_EVIDENCE_DIR"),
    ]
}

# Each Core class and the one family it reads. A class runs after its
# family's producer and HQ step (steps.STEPS, where the family has one).
CORE_CLASSES = {
    # targeted-advanced-module's advanced forms, from their suite sessions, on HQ's build and the local injection.
    "AdvancedFormRuntimeTest": "case",
    "IndependentFormChoicesRuntimeTest": "case",
    "SharedFormEntryRuntimeTest": "case",
    "ArithmeticRuntimeTest": "arithmetic",
    "CaseCaptureRuntimeTest": "case",
    "CaseChoiceRuntimeTest": "case-choice",
    "ChoiceStartingValueRuntimeTest": "case-choice",
    # Reads only its checked-in control (/branch-evaluation/rows.json), which Preview's evaluators are held to too.
    "BranchEvaluationRuntimeTest": "expression",
    "CaseListRuntimeTest": "case-list",
    # Reads only its checked-in control (/case-list-order/orders.json), which Preview's case store is held to too.
    "CaseListOrderRuntimeTest": "case-list",
    "CaseOperationRuntimeTest": "case",
    # The case family's sequence form and targeted-datetime-saved's "Revisit" form in each device zone
    # (ZONED_CLASSES), over /case/stored-instants.json.
    "StoredInstantRuntimeTest": "case",
    "ConnectRuntimeTest": "connect",
    "ContainerRuntimeTest": "container",
    "CoreDateParityRuntimeTest": "expression",
    "CsqlCompositionRuntimeTest": "csql",
    "CsqlFunctionRuntimeTest": "function",
    # Every Core function's vectors, answered by Core and held to the committed golden in each zone it names.
    "FunctionVectorRuntimeTest": "function-vectors",
    "CsqlQuoteRuntimeTest": "quote",
    "DatetimeSplitRuntimeTest": "expression",
    "EndpointRuntimeTest": "endpoint",
    "ExpanderRuntimeTest": "expander",
    "FormLinkRuntimeTest": "form-link",
    "InstantOrderingRuntimeTest": "expression",
    # Core's StringUtils.normalize and fuzzyMatch over the vectors Preview's list filter is held to.
    "ListFilterMatchRuntimeTest": "expression",
    # Reads only its checked-in control (/numeric-coercion/comparisons.json), which Nova's case store is held to too.
    "NumericCoercionRuntimeTest": "expression",
    "LocalizationRuntimeTest": "localization",
    "LocationOwnerRuntimeTest": "location",
    "LookupRuntimeTest": "lookup",
    "MediaRuntimeTest": "media",
    "NavigationRuntimeTest": "navigation",
    "NestedMenuRuntimeTest": "nested-menu",
    # The menus of menus that show their forms above, and the step-back control (built past the gate).
    "MenuScreensRuntimeTest": "menu-screens",
    "NoMatchesRuntimeTest": "no-matches",
    "OperationRelevanceRuntimeTest": "case",
    "PredicateRuntimeTest": "predicate",
    # The labels and validation messages of /expression/prose-values/, in each device zone (ZONED_CLASSES).
    "ProseValueRuntimeTest": "expression",
    # Registration from the case list: the Register action and its return frames, by host shape.
    "RegisterFromListRuntimeTest": "menu-screens",
    # The reader's equivalence table: each row's two spellings, read by Core alike.
    "ReaderSpellingRuntimeTest": "expression",
    "RelationInstanceRuntimeTest": "relation-instance",
    # The whole-number counts Nova admits, and the fractional carrier they replaced, on one local form.
    "RepeatCountRuntimeTest": "expression",
    # The calendar day a restored case's dates read as, in each zone (ZONED_CLASSES).
    "RestoredCaseDayRuntimeTest": "standard-case-reads",
    "RowPredicateCurrentRuntimeTest": "expression",
    "SearchPromptRuntimeTest": "prompt",
    "SearchRuntimeTest": "search",
    "SessionContextRuntimeTest": "expression",
    "StandardCaseReadsRuntimeTest": "standard-case-reads",
    "StaticQuoteRuntimeTest": "static-quote",
    "SuiteOracleRuntimeTest": "oracle",
    "TileGroupingRuntimeTest": "tile",
    "TileSuiteRuntimeTest": "tile",
    "WorkerIdentityRuntimeTest": "worker",
    "XFormOracleRuntimeTest": "oracle",
    "XPathCarrierCompatibilityTest": "xpath",
    "XmlTextRuntimeTest": "xml",
}

# The one Core method whose parse of the media sources HQ's media pass waits for.
MEDIA_CERTIFICATE = "MediaRuntimeTest.sourceFormsParseWithRealCoreBeforeHqMatching"
