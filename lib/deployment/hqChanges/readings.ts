import "server-only";

/**
 * The two readings a change made in CommCare HQ is the difference of: the
 * baseline's stored source, CommCare HQ's own answer when Nova last left the
 * app there, and CommCare HQ's app as it is now. One reader, one identity
 * map and one set of the Project's data serve both, so whatever CommCare HQ
 * and the reader do to an app is in both and cancels.
 *
 * They differ in three inputs: the source, its aligned menus, and the media
 * index. Both sources are read in the key order a baseline stores, so a map
 * the reader reads in its key order reads alike on both sides. Both take one `matchingResolver` over the reference
 * document's identities under the identity a publish to this deployment
 * sends, which holds nothing a reading claims, so an entity CommCare HQ still
 * holds under the key Nova published it with carries Nova's UUID in both, and
 * one CommCare HQ added is minted the same in both.
 *
 * Both passes share the request's held emissions (`ReaderOptions.heldExpansions`), so a later
 * reading of the request that emits a document either pass emitted under the same inputs (the
 * fixed point's re-read of the reading now) is answered with that emission.
 *
 * Pure: it reads its arguments and nothing else.
 */

import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
import { sourceSettingsWouldDropAdditionalCaseTypes } from "@/lib/commcare/hq/advancedCaseSearchSetting";
import type { HqAlignedModule } from "@/lib/commcare/hq/appReading";
import type { HqAppSource } from "@/lib/commcare/hq/appSource";
import { lookupWireNaming } from "@/lib/commcare/lookup/naming";
import {
	heldAppOf,
	knownFormOpenings,
	knownUnwrittenSearchIndexingOf,
	type ReadDraft,
	type ReaderInput,
	type ReaderMediaIndex,
	type ReadOutcome,
	readHqAppSteps,
} from "@/lib/commcare/reader";
import type { HeldExpansions } from "@/lib/commcare/reader/heldExpansions";
import { matchingResolver } from "@/lib/commcare/reader/identity";
import { externalIdentityMap } from "@/lib/commcare/reader/identityMap";
import {
	baselineSearchBindings,
	projectSearchLineage,
} from "@/lib/commcare/reader/projectSearchLineage";
import {
	type ProjectSearchBinding,
	targetWireIdentity,
} from "@/lib/commcare/wireIdentity";
import type { FormParseIssueCode } from "@/lib/commcare/xpath/formParseIssues";
import type { Uuid } from "@/lib/domain";
import type { CheckErrorCode } from "@/lib/domain/expression/typeChecker";
import { effectiveCaseSearchConfig } from "@/lib/domain/modules";
import { isMediaKind } from "@/lib/domain/multimedia";
import type { KeyedCaseScope } from "@/lib/domain/placements";
import { PLATFORMS, type Platform } from "@/lib/domain/platforms";
import type { Finding } from "@/lib/publish/hqFindings";
import {
	type HqCaseKeyObservation,
	keyedCaseObservationsForTarget,
	localKeyedCaseNamespaces,
} from "../adoption";
import type { HqMediaPath } from "../hqMedia";
import {
	hqSourceBaselineText,
	normalizedHqAppSource,
	sourceRequestsSearchIndexing,
	unrecordedPreloadNamespaces,
} from "../hqSourceBaseline";
import { readingAppStrings } from "../reading/appStrings";
import { readerLookupContext } from "../reading/gather";
import {
	projectDataReadsOf,
	type ReadingProjectData,
	readingProjectDataFindingsFor,
} from "../reading/projectData";
import {
	type HqMediaClaim,
	hqMediaReferencesOf,
	mediaFindings,
	planReadingMedia,
	type ReadingMediaPlan,
	readingMediaIndex,
} from "../reading/projectData/media";
import type { TargetIdentity } from "../targetIdentity";

import {
	alignedFromSource,
	inStoredKeyOrder,
	sourceFromBaseline,
} from "./baselineSource";
import { earlierComparisonKeys } from "./instantComparisons";
import type { RetainedKeyNamespaces } from "./keyedCaseHistory";
import type { ReferenceDocument } from "./reference";

export interface HqChangeReadings {
	/** The reading of the baseline's source. */
	readonly base: Extract<ReadOutcome, { readonly kind: "read" }>;
	/** The reading of CommCare HQ's app now. */
	readonly now: ReadOutcome;
	/** The reader's input of each reading, for acceptance of the reading now and for the
	 *  first-publish register over each. */
	readonly inputs: { readonly base: ReaderInput; readonly now: ReaderInput };
	/** Aliases authenticated against the confirmed source and target ledger. */
	readonly caseKeyAliases: readonly HqCaseKeyObservation[];
	/** Media references with no file the base reading leaves out where the app runs: the
	 *  base's side of the register's `mediaClaims`. */
	readonly baseMediaClaims: readonly HqMediaClaim[];
	/** Forms whose former saved source did not keep starting-value order. */
	readonly unrecordedPreloadForms?: readonly Uuid[];
}

/** Why there is no base: the Project's data changed under the base source (it reads a table,
 *  a column or a level the Project's data no longer has, or what it reads has a finding of its
 *  own now: a table CommCare HQ no longer lists, a table or places Nova cannot hold), its
 *  reading passed the work limit Nova gives a reading of its size (`reader/work.ts`), or
 *  nothing says so, which is Nova's to fix. */
export type HqChangeBaseUnavailable =
	| "base-needs-project-data"
	| "comparison-too-intricate"
	| "base-unreadable";

export type HqChangeReadingsResult =
	| { readonly kind: "readings"; readonly readings: HqChangeReadings }
	| { readonly kind: "no-base"; readonly reason: HqChangeBaseUnavailable };

export interface HqChangeReadingsInput {
	/** The Nova app's id. */
	readonly appId: string;
	/** The project space the deployment publishes to, as a reading names it. */
	readonly target: { readonly origin: string; readonly domain: string };
	/** The baseline's normalized source (`AppBaseline.source`), verified by `readAppBaseline`. */
	readonly baselineSource: unknown;
	/** The historical publish list still names a comparison of moments. */
	readonly hasInstantComparisonWarning?: boolean;
	/** The profile custom properties the baseline's publish wrote or removed
	 *  (`AppBaseline.ownership.profileCustomProperties`). */
	readonly baselineCustomProperties: readonly string[];
	/** CommCare HQ's app now, as a bring-in's bracketed read gives it. */
	readonly now: {
		readonly source: HqAppSource;
		readonly modules: readonly HqAlignedModule[];
	};
	/** The Project's data, read once for the request, as a bring-in reads it. */
	readonly data: ReadingProjectData;
	/** The flag answer where the source now holds a write saved only if changed. */
	readonly saveOnlyEditedApplied?: boolean;
	readonly caseListActionsApplied?: boolean;
	readonly advancedCaseSearchApplied?: boolean;
	readonly reference: Extract<ReferenceDocument, { readonly kind: "ok" }>;
	/** The entities of the deployment's target-identity record (`store.ts::readTargetIdentity`). */
	/** Includes Nova-authored writers that are newer than the published reference. */
	readonly headDoc?: import("@/lib/domain").BlueprintDoc;
	readonly targetIdentity: TargetIdentity;
	readonly retiredKeys?: RetainedKeyNamespaces;
	readonly media: {
		/** Every file the reference publishes to the deployment, settled against the source now
		 *  (`hqMediaStandings`, then `settleHqMedia`): no path `moved` or `unrecorded`. */
		readonly published: readonly HqMediaPath[];
		/** The verdicts of the files each source's map names, judged as a bring-in judges a file;
		 *  null before any is fetched. */
		readonly base: ReadingMediaPlan | null;
		readonly now: ReadingMediaPlan | null;
	};
	/** Nova's emissions the readings of the request share; absent, every emission is made afresh. */
	readonly heldExpansions?: HeldExpansions;
}

const JR_FILE = "jr://file/";

/** Plan the HQ file reads while retaining the app's full set of slots for Android content verification. */
export function planChangeReadingMedia(
	source: HqAppSource,
	appId: string,
	draft: ReadDraft,
	own: ReadonlySet<string>,
	runsOn: readonly Platform[],
) {
	return planReadingMedia({
		source,
		appId,
		references: hqMediaReferencesOf(draft.facts),
		ownPaths: own,
		runsOn,
	});
}

/** Every path the reference publishes, which the base reading names Nova's own file by. */
export function ownPathsBase(
	published: readonly HqMediaPath[],
): ReadonlySet<string> {
	return new Set(published.map((path) => `${JR_FILE}${path.wirePath}`));
}

/** The asset of each published path a reading names Nova's own file by, keyed by its path
 *  as a source's map keys it. */
function publishedAssets(
	paths: readonly HqMediaPath[],
	take: (path: HqMediaPath) => boolean,
): ReadonlyMap<string, HqMediaPath> {
	const byPath = new Map<string, HqMediaPath>();
	for (const path of paths)
		if (take(path)) byPath.set(`${JR_FILE}${path.wirePath}`, path);
	return byPath;
}

/**
 * A media index that answers a published path with Nova's own asset where
 * `own` holds it, and every other path as `rest` answers it.
 */
function withOwnFiles(
	own: ReadonlyMap<string, HqMediaPath>,
	rest: ReaderMediaIndex,
): ReaderMediaIndex {
	return {
		resolve(path) {
			const file = own.get(path);
			if (file === undefined) return rest.resolve(path);
			return isMediaKind(file.kind)
				? { kind: "asset", assetId: file.assetId, mediaKind: file.kind }
				: { kind: "unreadable" };
		},
	};
}

/**
 * The base reading's index: every path the reference publishes is its own
 * file; any other path the baseline's map names is the file it names there,
 * and one CommCare HQ no longer serves reads as no entry.
 */
function baseIndex(
	source: HqAppSource,
	appId: string,
	published: readonly HqMediaPath[],
	plan: ReadingMediaPlan | null,
): ReaderMediaIndex {
	const byPath = new Map(
		(source.multimediaMap ?? []).map((item) => [item.path, item]),
	);
	const rest = readingMediaIndex({ source, appId, plan });
	return withOwnFiles(
		publishedAssets(published, () => true),
		{
			resolve(path) {
				const resolution = rest.resolve(path);
				const item = byPath.get(path);
				// An entry that names a file Nova can ask for reads as unreadable here only where its
				// verdict is `missing`: CommCare HQ no longer serves the file the baseline named.
				const readable =
					item !== undefined &&
					!item.unreadable &&
					item.multimediaId !== null &&
					item.mediaType !== null &&
					item.mediaType !== "CommCareMultimedia";
				return resolution.kind === "unreadable" && readable
					? { kind: "no-entry" }
					: resolution;
			},
		},
	);
}

/**
 * The reading now's index: a published path whose file stands `recorded`
 * or `absent` is Nova's own file, so neither a map that lags Nova's upload
 * nor an upload that failed reads as a change; a `replaced` one, and every
 * other path, is CommCare HQ's file there now.
 */
function nowIndex(
	source: HqAppSource,
	appId: string,
	published: readonly HqMediaPath[],
	plan: ReadingMediaPlan | null,
): ReaderMediaIndex {
	return withOwnFiles(
		publishedAssets(
			published,
			(path) => path.standing === "recorded" || path.standing === "absent",
		),
		readingMediaIndex({ source, appId, plan }),
	);
}

/** The form parser's reasons for a read of the Project's data the reading was not given: a
 *  table, a column of a table it holds, an organization level. The reader gives an itemset
 *  naming a column its table lacks the same reason (`xform/options.ts`, `search/prompts.ts`). */
const PROJECT_DATA_PARSE_REASONS: ReadonlySet<string> = new Set(
	(
		[
			"unknown-table",
			"unknown-column",
			"unknown-level",
		] as const satisfies readonly FormParseIssueCode[]
	).map((code) => `parse:${code}`),
);

/** The checker's codes for a read of a table or a column the Project's catalog lacks, as the
 *  reader writes them into a finding's reason (`<code>` or `<code>:<reason>`). */
const PROJECT_DATA_CHECK_CODES: ReadonlySet<string> = new Set([
	"unknown-lookup-table",
	"unknown-lookup-column",
] as const satisfies readonly CheckErrorCode[]);

/**
 * Whether the reader refused a read of the Project's data that is not there
 * now: a table, a column or a level the published app read, renamed or
 * removed since, in Nova or in CommCare HQ. Such a base would read again once
 * the Project's data reads as it did when Nova published.
 */
function readsProjectDataNotThere(finding: Finding): boolean {
	const reason = finding.detail.reason;
	if (reason === undefined) return false;
	if (PROJECT_DATA_PARSE_REASONS.has(reason)) return true;
	const colon = reason.indexOf(":");
	return PROJECT_DATA_CHECK_CODES.has(
		colon < 0 ? reason : reason.slice(0, colon),
	);
}

function declaredBy(runsOnlyOn: Platform | undefined): readonly Platform[] {
	return runsOnlyOn === undefined ? PLATFORMS : [runsOnlyOn];
}

/** Both readings, over the inputs they share, or why the base reading is no base. */
export function makeHqChangeReadings(
	input: HqChangeReadingsInput,
): HqChangeReadingsResult {
	const steps = makeHqChangeReadingsSteps(input);
	for (;;) {
		const step = steps.next();
		if (step.done) return step.value;
	}
}

/**
 * `makeHqChangeReadings` one stage at a time: it stops after each source is
 * parsed and after each stage of each reader pass, so a caller can let the
 * event loop turn between them.
 */
export function* makeHqChangeReadingsSteps(
	input: HqChangeReadingsInput,
): Generator<void, HqChangeReadingsResult, void> {
	const { appId, reference, data } = input;
	const target = input.targetIdentity;
	const lookup = readerLookupContext(data);
	const reserved = new Set(
		Object.keys(
			reference.identityDoc.appSettings.projectSearches ?? {},
		) as Uuid[],
	);
	const naming = lookupWireNaming(lookup.definitions);
	const identitiesWith = (bindings: readonly ProjectSearchBinding[]) =>
		externalIdentityMap(
			reference.identityDoc,
			targetWireIdentity(
				target.entities,
				target.columnWords,
				bindings,
				target.installationProfiles,
			),
			naming,
		);
	const current = data.suiteDetails
		? normalizedHqAppSource(input.now.source.raw)
		: undefined;
	const baseline = input.baselineSource;
	const baseSource = sourceFromBaseline(baseline);
	const unrecorded = unrecordedPreloadNamespaces(baseline);
	yield;
	const publishedBindings = baselineSearchBindings(
		reference.doc,
		baseSource,
		targetWireIdentity(
			target.entities,
			target.columnWords,
			[],
			target.installationProfiles,
		),
		target.projectSearches ?? [],
	);
	const known = identitiesWith(publishedBindings);
	const resolver = matchingResolver(appId, known, reserved);

	const identity = targetWireIdentity(
		target.entities,
		target.columnWords,
		publishedBindings,
		target.installationProfiles,
	);
	const retainedOrigins = Object.values(reference.doc.forms).flatMap(
		({ caseOperations }) =>
			(caseOperations ?? []).flatMap(({ placement }) =>
				placement?.kind === "save-to-case" &&
				placement.keyedCaseOrigin !== undefined
					? [placement.keyedCaseOrigin]
					: [],
			),
	);
	const targetKeys = keyedCaseObservationsForTarget(
		reference.doc,
		target.keyedCaseIds,
		target.caseKeyWires,
	);
	const confirmed = new Map(
		[...targetKeys].map(([wire, fact]) => [wire, fact.localPrefix]),
	);
	for (const row of target.keyedCaseIds)
		if (row.localPrefix !== undefined && !confirmed.has(row.prefix))
			confirmed.set(row.prefix, row.localPrefix);
	for (const { wirePrefix, localPrefix } of target.caseKeyWires ?? [])
		if (!confirmed.has(wirePrefix)) confirmed.set(wirePrefix, localPrefix);

	/* Both readings are told what the baseline's publish left of the Search
	 * indexing key, so a key Nova never wrote reads on neither side as a
	 * mode CommCare HQ chose. */
	const unwrittenSearchIndexing = knownUnwrittenSearchIndexingOf(
		reference.doc,
		input.baselineCustomProperties,
		baseSource,
	);
	const shared = {
		knownOpenings: knownFormOpenings(reference.doc, baseSource),
		knownKeyedCaseOrigins: confirmed,
		knownNewCaseNamespaces: new Set(
			retainedOrigins.flatMap((origin) =>
				origin.newNamespace ? [origin.prefix] : [],
			),
		),
		knownKeyedCaseAnchors: new Map(
			retainedOrigins.flatMap((origin) =>
				origin.legacyAnchor
					? [[origin.prefix, origin.legacyAnchor] as const]
					: [],
			),
		),
		knownSharedCaseKeys: new Map(
			retainedOrigins.flatMap((origin) =>
				origin.legacyScopes
					? [[origin.prefix, origin.legacyScopes] as const]
					: [],
			),
		),
		appId,
		target: input.target,
		resolver,
		lookup: data.lookups,
		organization: data.organization,
		sourceProjectFactories: data.sourceProjectFactories,
		appStrings: readingAppStrings(lookup),
		recordDialect: recordDialectRoundTrip,
		...(unwrittenSearchIndexing !== undefined && {
			knownUnwrittenSearchIndexing: unwrittenSearchIndexing,
		}),
		held: heldAppOf(reference.doc),
		...(input.saveOnlyEditedApplied !== undefined && {
			saveOnlyEditedApplied: input.saveOnlyEditedApplied,
		}),
		...(input.caseListActionsApplied !== undefined && {
			caseListActionsApplied: input.caseListActionsApplied,
		}),
	} satisfies Omit<ReaderInput, "source" | "modules" | "media">;

	const baseNeedsOriginalSettings =
		sourceSettingsWouldDropAdditionalCaseTypes(baseSource.raw) ||
		Object.values(reference.doc.modules).some((menu) => {
			const search = effectiveCaseSearchConfig(menu);
			return (
				search?.resultRecordTypes === "primary-only" ||
				search?.searchOnClear === "inactive" ||
				menu.caseListConfig?.searchInputs.some(
					(input) => input.startingValueInactive === true,
				)
			);
		});
	let baseInput: ReaderInput = {
		...shared,
		sourceSearchIndexingAvailable: sourceRequestsSearchIndexing(baseSource.raw)
			? reference.doc.appSettings.searchResultMode !== "indexing-unavailable"
			: undefined,
		...(baseNeedsOriginalSettings && { advancedCaseSearchApplied: false }),
		suiteDetails:
			current &&
			"normalized" in current &&
			hqSourceBaselineText(current.normalized) ===
				hqSourceBaselineText(baseline)
				? data.suiteDetails
				: undefined,
		source: baseSource,
		modules: alignedFromSource(baseSource, {
			doc: reference.identityDoc,
			identity,
		}),
		media: baseIndex(
			baseSource,
			appId,
			input.media.published,
			input.media.base,
		),
	};
	const nowSource = inStoredKeyOrder(input.now.source);
	yield;
	const knownNow = publishedBindings.length
		? identitiesWith(
				projectSearchLineage(publishedBindings, baseSource, nowSource),
			)
		: known;
	let nextSourceInput: ReaderInput = {
		...shared,
		sourceSearchIndexingAvailable: data.sourceSearchIndexingAvailable,
		...(input.advancedCaseSearchApplied !== undefined && {
			advancedCaseSearchApplied: input.advancedCaseSearchApplied,
		}),
		// A legacy preload must come back in its observed position. The old
		// document may have represented it by a field default.
		knownOpenings: unrecorded.size
			? {
					...shared.knownOpenings,
					stages: new Map(
						[...shared.knownOpenings.stages].filter(
							([xmlns]) => !unrecorded.has(xmlns),
						),
					),
				}
			: shared.knownOpenings,
		suiteDetails: data.suiteDetails,
		resolver:
			knownNow === known
				? resolver
				: matchingResolver(appId, knownNow, reserved),
		source: nowSource,
		modules: input.now.modules,
		media: nowIndex(nowSource, appId, input.media.published, input.media.now),
	};

	const options =
		input.heldExpansions === undefined
			? {}
			: { heldExpansions: input.heldExpansions };
	/* A reference that holds no level was read with none: its reading read no places, so Nova
	 * holds no level for it. The base is read as it was then, so the levels CommCare HQ's change
	 * newly reads come in as that change's own, beside the rule that reads them. A base that
	 * reads a level all the same is read with the Project's levels, as before. */
	const levelless =
		(reference.doc.organizationLevelOrder ?? []).length === 0 &&
		data.organization.levels.length > 0;
	let original = levelless
		? { ...baseInput, organization: { levelCodes: [], levels: [] } }
		: baseInput;
	let base = yield* readHqAppSteps(original, options);
	if (levelless && base.kind === "account") {
		original = baseInput;
		base = yield* readHqAppSteps(original, options);
	}
	if (input.hasInstantComparisonWarning && base.kind === "read") {
		const keys = earlierComparisonKeys(
			base.draft,
			reference.identityDoc,
			known,
			naming,
		);
		if (keys.size) {
			// Rebind both passes together. The corrected baseline also gives
			// translations and any other references the row's original UUID.
			const corrected = (entries: typeof known) =>
				matchingResolver(
					appId,
					entries.map((entry) => keys.get(entry.uuid) ?? entry),
					reserved,
				);
			const matched = corrected(known);
			baseInput = { ...baseInput, resolver: matched };
			nextSourceInput = {
				...nextSourceInput,
				resolver: knownNow === known ? matched : corrected(knownNow),
			};
			base = yield* readHqAppSteps({ ...original, resolver: matched }, options);
		}
	}
	if (base.kind === "account")
		return {
			kind: "no-base",
			reason: base.findings.some((finding) => finding.code === "too-intricate")
				? "comparison-too-intricate"
				: base.findings.some(readsProjectDataNotThere) ||
						readingProjectDataFindingsFor(
							data,
							projectDataReadsOf(data, base),
							null,
							baseInput.resolver,
						).length > 0
					? "base-needs-project-data"
					: "base-unreadable",
		};
	// A single block can move to a different form or path while keeping its
	// case ID prefix. Read the previous identities from the baseline as well
	// as the persisted placement, since older documents did not hold origins.
	const knownSharedCaseKeys = new Map<string, readonly KeyedCaseScope[]>(
		shared.knownSharedCaseKeys,
	);
	const caseKeyAliases = new Map<string, HqCaseKeyObservation>();
	const baselineKeys = base.draft.identities.keyedCreates;
	const originAt = (
		doc: typeof base.draft.doc,
		{ formUuid, operationUuid }: (typeof baselineKeys)[number],
	) => {
		const placement = doc.forms[formUuid]?.caseOperations?.find(
			({ uuid }) => uuid === operationUuid,
		)?.placement;
		return placement?.kind === "save-to-case"
			? placement.keyedCaseOrigin?.prefix
			: undefined;
	};
	const knownKeyedCaseOrigins =
		baselineKeys.length || input.retiredKeys?.aliases.size
			? new Map<string, string>()
			: confirmed;
	for (const key of baselineKeys) {
		const { prefix } = key;
		const fact = targetKeys.get(prefix);
		const localPrefix =
			originAt(base.draft.doc, key) ?? confirmed.get(prefix) ?? prefix;
		knownKeyedCaseOrigins.set(prefix, localPrefix);
		caseKeyAliases.set(
			prefix,
			fact?.localPrefix === localPrefix
				? fact
				: { wirePrefix: prefix, localPrefix },
		);
	}
	for (const [wire, local] of input.retiredKeys?.aliases ?? [])
		if (!knownKeyedCaseOrigins.has(wire))
			knownKeyedCaseOrigins.set(wire, local);
	for (const [wire, local] of confirmed)
		if (!knownKeyedCaseOrigins.has(wire))
			knownKeyedCaseOrigins.set(wire, local);

	const knownKeyedCaseMembership = new Map(input.retiredKeys?.memberships);
	const currentKeyedPlacements = new Map(
		Object.values(reference.doc.forms).flatMap(({ caseOperations }) =>
			(caseOperations ?? []).flatMap(({ uuid, placement }) =>
				placement?.kind === "save-to-case" &&
				placement.keyedCaseOrigin !== undefined
					? [[uuid, placement.keyedCaseOrigin] as const]
					: [],
			),
		),
	);
	for (const { prefix, formUuid, operationUuid, caseType } of base.draft
		.identities.keyedCreates) {
		const origin = knownKeyedCaseOrigins.get(prefix) ?? prefix;
		knownKeyedCaseMembership.set(operationUuid, { prefix: origin, caseType });
		const placed = currentKeyedPlacements.get(operationUuid);
		if (
			placed?.prefix === origin &&
			(placed.legacyScopes !== undefined || placed.newNamespace)
		)
			continue;
		knownSharedCaseKeys.set(origin, [
			...(knownSharedCaseKeys.get(origin) ?? []),
			{ formUuid, operationUuid, caseType },
		]);
	}
	const knownKeyedCaseAnchors = new Map(shared.knownKeyedCaseAnchors);
	for (const [prefix, scopes] of knownSharedCaseKeys) {
		if (scopes.length === 1 && !shared.knownNewCaseNamespaces.has(prefix))
			knownKeyedCaseAnchors.set(prefix, scopes[0]);
	}
	const knownNewCaseNamespaces = new Set(shared.knownNewCaseNamespaces);
	for (const [prefix, scopes] of input.retiredKeys?.scopes ?? []) {
		if (knownSharedCaseKeys.has(prefix) || knownNewCaseNamespaces.has(prefix))
			continue;
		knownSharedCaseKeys.set(prefix, scopes);
		const anchor = input.retiredKeys?.anchors.get(prefix);
		if (anchor !== undefined) knownKeyedCaseAnchors.set(prefix, anchor);
		if (input.retiredKeys?.fresh.has(prefix))
			knownNewCaseNamespaces.add(prefix);
	}
	const occupiedCaseKeyOrigins = new Set([
		...localKeyedCaseNamespaces(input.headDoc ?? reference.doc),
		...(input.retiredKeys?.scopes.keys() ?? []),
		...(input.retiredKeys?.occupied ?? []),
	]);

	const nowInput: ReaderInput = {
		...nextSourceInput,
		knownSharedCaseKeys,
		knownNewCaseNamespaces:
			knownNewCaseNamespaces.size === shared.knownNewCaseNamespaces.size
				? shared.knownNewCaseNamespaces
				: knownNewCaseNamespaces,
		knownKeyedCaseOrigins,
		knownKeyedCaseMembership,
		knownKeyedCaseAnchors,
		...(occupiedCaseKeyOrigins.size > 0 && { occupiedCaseKeyOrigins }),
	};
	const now = yield* readHqAppSteps(nowInput, options);
	if (now.kind === "read")
		for (const key of now.draft.identities.keyedCreates) {
			const localPrefix = originAt(now.draft.doc, key);
			if (localPrefix !== undefined && !caseKeyAliases.has(key.prefix))
				caseKeyAliases.set(key.prefix, { wirePrefix: key.prefix, localPrefix });
		}
	yield;
	const runsOn = declaredBy(reference.doc.appSettings.runsOnlyOn);
	const { media } = planChangeReadingMedia(
		baseSource,
		appId,
		base.draft,
		ownPathsBase(input.media.published),
		runsOn,
	);
	// A read or bring-in can record a source that already points at a missing
	// HQ file. A later edit compares the same file verdict on both sides.
	const baseMediaClaims =
		input.media.base === null
			? media.claims
			: [
					...media.claims,
					...mediaFindings({
						plan: media,
						verdicts: input.media.base.verdicts,
						runsOn,
					}).claims,
				];
	const unrecordedPreloadForms = base.draft.identities.forms
		.filter(({ xmlns }) => unrecorded.has(xmlns))
		.map(({ uuid }) => uuid);
	return {
		kind: "readings",
		readings: {
			...(unrecordedPreloadForms.length && { unrecordedPreloadForms }),
			base,
			now,
			inputs: { base: baseInput, now: nowInput },
			baseMediaClaims,
			caseKeyAliases: [...caseKeyAliases.values()],
		},
	};
}
