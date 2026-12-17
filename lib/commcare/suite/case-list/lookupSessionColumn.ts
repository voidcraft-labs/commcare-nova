/**
 * The hidden column Nova writes so CommCare HQ's build loads the worker's
 * session for an Android case list lookup that sends it.
 *
 * HQ's build declares an entry's instances from the XPath it collects for
 * that entry (`suite_xml/post_process/instances.py::
 * InstancesHelper._get_all_xpaths_for_entry`): its datums, stack, queries and
 * the details it asks for, whose part is `xml_models.py::Detail.get_all_xpaths`
 * (each field's header and template text, variables, nodeset, actions). A
 * lookup's arguments are no part of it, so where a value the lookup sends
 * reads the session and nothing else on a route into the list does, the
 * route declares no session and Android stops opening the list
 * (`proof/android/test_case_list_lookup.py::
 * test_lookup_worker_argument_uses_the_opening_command_instances`).
 *
 * A field's template is scanned, and an `invisible` field is a field
 * (`detail_screen.py::Invisible`, width 0, no header text on the short
 * detail), so Nova writes one more stored column on that list: hidden on
 * Results and on Details, calculated as blank text read from the worker's
 * session. Blank, because both runtimes match a worker's search text against
 * every field and skip a blank one (commcare-core
 * `util/EntitySortUtil.sortEntities`), and a column with no rule has no
 * `<sort>`. It is the last stored column, so no authored column's position,
 * header id or positional sort element moves, and it is never the first
 * field the implicit order rule takes (the list it is written on holds
 * another column).
 *
 * The column is derived from the document at emission and stored nowhere in
 * it: Preview, the builder, tiles and the order plan never see it, and the
 * reader drops it where the emission of what it read writes it again
 * (`reader/caseList/lookupSessionColumn.ts`). A list with a tile layout gets
 * none. A named tile holds no lookup: HQ replaces the list's detail with the
 * tile's template, which carries no callout
 * (`suite_xml/features/case_tiles.py::CaseTileHelper.build_case_tile_detail`),
 * and Nova's schema refuses the pair. On a custom tile a column with no cell
 * is no column HQ's Case List page keeps: a save gives it a cell over the top
 * left of the tile (`menus-and-case-lists/custom-tile-column-with-grid-null-unplaced`).
 * The commit gate refuses such a list for an app that runs on Android
 * (`validator/rules/case-list/caseListDeviceLookupSession.ts`).
 */
import { type ChildNode, type Element, isTag } from "domhandler";
import { freeze } from "immer";
import { v5 as uuidv5 } from "uuid";
import { deepEqual } from "@/lib/doc/deepEqual";
import {
	asUuid,
	type BlueprintDoc,
	type Column,
	calculatedColumn,
	columnOnList,
	type Module,
	orderedColumns,
	type Uuid,
} from "@/lib/domain";
import { documentAnswerBy } from "@/lib/domain/answers";
import type { Expression } from "@/lib/domain/expression/types";
import { workerModuleOrder } from "@/lib/domain/moduleHierarchy";
import { settledEditOf } from "@/lib/domain/settled";
import { uuidSchema } from "@/lib/domain/uuid";
import { el } from "../../elementBuilders";
import { emissionPlan } from "../../emissionPlan";
import {
	caseListLookupDetails,
	caseListLookupScopes,
	lookupArgumentsReadSession,
	lookupSessionUnloaded,
} from "../../hq/lookupArgumentSession";
import { readSuiteDetailSources } from "../../hq/suiteDetailSources";
import { serializeXml } from "../../serializeXml";
import type { HqApplication } from "../../types";
import { rethrowWorkStop } from "../../workMeter";

/** Namespace for the generated column's uuid; changing it re-ids no wire
 *  text, since HQ stores a column by position. */
const LOOKUP_SESSION_COLUMN_NAMESPACE = "cee07d5d-8aa0-4591-a64d-93174756eb08";

/** A domain no legacy lookup rule applies to: Nova's own build evaluates
 *  every argument it writes, so a value that reads the session reads it. */
const BUILD_DOMAIN = "nova-lookup-validation";

/** The options a build that decides the column is made under: no wire
 *  identity, a domain no legacy lookup rule applies to, lookup tables named
 *  by identity, entry metadata only, and the lists that hold the generated
 *  column (none for the build that decides them). */
export interface LookupSessionBuildOptions {
	readonly runtimeTarget: {
		readonly server: "production";
		readonly appId: string;
		readonly domain: string;
	};
	readonly installationProfileUuid: Uuid | undefined;
	readonly entryMetadataOnly: true;
	readonly lookupSessionLists: ReadonlySet<Uuid>;
}

/** Nova's build of a document under `options`: the HQ app and the suite
 *  navigation compiled from it. The expander provides it as it loads, so this
 *  module imports no emitter and both emitters can ask it which lists hold
 *  the column. A caller outside them imports `lookupSessionBuild.ts`, which
 *  loads the expander, and passes no build: only a verdict under the provided
 *  build is kept. */
export type LookupSessionBuild = (
	doc: BlueprintDoc,
	options: LookupSessionBuildOptions,
) => { readonly app: HqApplication; readonly navigation: readonly Element[] };

/** The build the expander provides, held in an object of its own that
 *  stands for it: a function keys no answer, so the verdicts under this
 *  build are kept under this object, and a new one replaces it whenever a
 *  build is provided. */
interface ProvidedBuild {
	readonly build: LookupSessionBuild;
}

let provided: ProvidedBuild | undefined;

/** Called once, by the expander as it loads. */
export function provideLookupSessionBuild(build: LookupSessionBuild): void {
	provided = { build };
}

function theBuild(): ProvidedBuild {
	if (provided === undefined)
		throw new Error(
			"Nova's build was asked which case lists load the worker's session before the expander loaded. Import the expander before compiling an app.",
		);
	return provided;
}

/** The generated column's uuid on one list. */
export function lookupSessionColumnUuid(moduleUuid: Uuid): Uuid {
	return asUuid(uuidv5(moduleUuid, LOOKUP_SESSION_COLUMN_NAMESPACE));
}

/** Blank text read from the worker's session:
 *  `substr(instance('commcaresession')/session/context/userid, 0, 0)`. */
export const LOOKUP_SESSION_COLUMN_EXPRESSION: Expression = Object.freeze({
	kind: "call",
	fn: "substr",
	args: [
		{ kind: "term", term: { kind: "session-context", field: "userid" } },
		{ kind: "term", term: { kind: "literal", value: 0 } },
		{ kind: "term", term: { kind: "literal", value: 0 } },
	],
}) as Expression;

/** The generated column of one list. */
export function lookupSessionColumn(moduleUuid: Uuid): Column {
	return calculatedColumn(
		lookupSessionColumnUuid(moduleUuid),
		"",
		LOOKUP_SESSION_COLUMN_EXPRESSION,
		{ visibleInList: false, visibleInDetail: false },
	);
}

/** Whether a column is the generated one, whatever its uuid: a reading gives
 *  a column its own. */
export function isLookupSessionColumnShape(column: Column): boolean {
	if (column.kind !== "calculated") return false;
	const { uuid, ...rest } = column;
	const { uuid: _generated, ...generated } = lookupSessionColumn(uuid);
	return deepEqual(rest, generated);
}

/** Whether the list's lookup may send a session read at all: a worker's
 *  detail or a calculation. Only such a list is asked of the build. */
export function lookupMayReadSession(mod: Module | undefined): boolean {
	const extras = mod?.caseListConfig?.deviceLookup?.extras ?? [];
	return extras.some(
		(extra) =>
			"formula" in extra ||
			("expression" in extra && extra.expression.kind === "term"),
	);
}

/** Whether the list may hold the generated column: its lookup may send a
 *  session read, it has no tile layout, and it holds a column on the list,
 *  so the generated one is never field 0, which HQ's implicit order rule
 *  takes. */
function mayHoldLookupSessionColumn(mod: Module): boolean {
	const config = mod.caseListConfig;
	if (config === undefined || config.tile !== undefined) return false;
	return (
		lookupMayReadSession(mod) &&
		orderedColumns(config, "list").some(columnOnList)
	);
}

/** `doc` with the generated column on each list of `lists`: the document
 *  the short detail's projections read, whose expression contexts resolve
 *  the column. Itself where `lists` is empty. */
export function withLookupSessionColumns(
	doc: BlueprintDoc,
	lists: ReadonlySet<Uuid>,
): BlueprintDoc {
	if (lists.size === 0) return doc;
	return settledEditOf(doc, (draft) => {
		for (const uuid of lists) {
			const mod = doc.modules[uuid];
			if (mod !== undefined) draft.modules[uuid] = withLookupSessionColumn(mod);
		}
	});
}

/** `mod` with its generated column, the last of its Results and Details
 *  sequences. */
export function withLookupSessionColumn(mod: Module): Module {
	const config = mod.caseListConfig;
	if (config === undefined) return mod;
	const column = lookupSessionColumn(mod.uuid);
	return {
		...mod,
		caseListConfig: {
			...config,
			columns: [...config.columns, column],
			listColumnOrder: [...config.listColumnOrder, column.uuid],
			detailColumnOrder: [...config.detailColumnOrder, column.uuid],
		},
	};
}

/** What Nova's own build says of the lists whose lookup may read the session:
 *  the ones where a value it sends reads the worker's session and no route
 *  into the list loads it, under any installation profile. */
export type UnloadedLookupLists =
	| { readonly kind: "built"; readonly unloaded: ReadonlySet<Uuid> }
	| { readonly kind: "unbuildable"; readonly error: Error };

/**
 * The lists of `doc` whose lookup sends a session read no route into them
 * loads, as Nova's build gives them: with the generated columns
 * (`generated: true`, what Nova ships) or without them (what the emission
 * decides the columns from). Asked of the suite navigation, with a stand-in
 * for each list a route asks for, as the reader asks it of HQ's built suite
 * (`reader/caseList/details.ts::lookupSessionIsMissing`).
 *
 * With no `build`, or the one the expander provides, the verdict is that
 * build's, an answer of the document (`lib/domain/answers.ts`) per
 * `generated` and per provided build. A build is a function, which keys no
 * answer, so a verdict under any other build passed here is derived for the
 * ask and kept nowhere.
 */
export function unloadedLookupLists(
	doc: BlueprintDoc,
	generated: boolean,
	build?: LookupSessionBuild,
): UnloadedLookupLists {
	if (build === undefined)
		return providedBuildVerdict(doc, generated, theBuild());
	if (provided !== undefined && build === provided.build)
		return providedBuildVerdict(doc, generated, provided);
	return deriveUnloadedLookupLists(doc, generated, build);
}

/** The verdict under a provided build, kept per document, `generated` and
 *  the object standing for the build, so a verdict under one build is never
 *  served under the next. */
const providedBuildVerdict = documentAnswerBy(
	"unloadedLookupLists",
	(generated: boolean, provided: ProvidedBuild) => [generated, provided],
	(doc: BlueprintDoc, generated: boolean, provided: ProvidedBuild) =>
		deriveUnloadedLookupLists(doc, generated, provided.build),
);

function deriveUnloadedLookupLists(
	doc: BlueprintDoc,
	generated: boolean,
	build: LookupSessionBuild,
): UnloadedLookupLists {
	return generated
		? generatedUnloadedLookupLists(doc, build)
		: buildUnloadedLookupLists(doc, NONE_SET, build);
}

/**
 * The verdict of the build Nova ships, from the verdict without the columns.
 * A column only adds a read to the entries that ask for its list, and an
 * entry declares every instance something it asks for reads, so a list the
 * build without columns loads stays loaded, and so does each list given a
 * column. Only the rest is asked of the build again, with the columns the
 * first verdict decided.
 */
function generatedUnloadedLookupLists(
	doc: BlueprintDoc,
	build: LookupSessionBuild,
): UnloadedLookupLists {
	const authored = unloadedLookupLists(doc, false, build);
	if (authored.kind !== "built") return authored;
	const lists = columnLists(doc, authored);
	if ([...authored.unloaded].every((uuid) => lists.has(uuid))) return NONE;
	return buildUnloadedLookupLists(doc, lists, build);
}

/** No list, shared by every verdict and frozen as a kept answer is. */
const NONE_SET: ReadonlySet<Uuid> = freeze(new Set<Uuid>(), true);

const NONE: UnloadedLookupLists = freeze(
	{ kind: "built", unloaded: NONE_SET },
	true,
);

function buildUnloadedLookupLists(
	doc: BlueprintDoc,
	lookupSessionLists: ReadonlySet<Uuid>,
	build: LookupSessionBuild,
): UnloadedLookupLists {
	// Only a list whose lookup may send a session read is asked of the build.
	if (!Object.values(doc.modules).some(lookupMayReadSession)) return NONE;
	const order = workerModuleOrder(emissionPlan(doc).doc);
	const candidates = order.flatMap((uuid, index) =>
		lookupMayReadSession(doc.modules[uuid]) ? [{ uuid, index }] : [],
	);
	if (candidates.length === 0) return NONE;
	const unloaded = new Set<Uuid>();
	try {
		const reads = new Map(
			candidates.flatMap(({ index }) =>
				caseListLookupScopes(index).map(
					(scope) => [scope, new Set(["commcaresession"])] as const,
				),
			),
		);
		const profiles = Object.keys(
			doc.appSettings.installationProfiles ?? {},
		).map((id) => uuidSchema.parse(id));
		for (const installationProfileUuid of [undefined, ...profiles]) {
			const { app, navigation } = build(doc, {
				runtimeTarget: {
					server: "production",
					appId: doc.appId,
					domain: BUILD_DOMAIN,
				},
				installationProfileUuid,
				entryMetadataOnly: true,
				lookupSessionLists,
			});
			const reading = candidates.filter(({ index }) =>
				lookupArgumentsReadSession(
					(
						app.modules[index] as
							| { case_details?: { short?: { lookup_extras?: unknown } } }
							| undefined
					)?.case_details?.short?.lookup_extras,
					BUILD_DOMAIN,
				),
			);
			if (reading.length === 0) continue;
			// The navigation carries every route into each list; each list a
			// route asks for stands in as its detail, which the reading of
			// routes keys them by.
			const asked = new Set<string>();
			const walk = (nodes: readonly ChildNode[]) => {
				for (const node of nodes) {
					if (!isTag(node)) continue;
					const detail = node.attribs["detail-select"];
					if (detail !== undefined) asked.add(detail);
					walk(node.children);
				}
			};
			walk(navigation);
			const details = reading.flatMap(({ index }) =>
				caseListLookupDetails(index).flatMap((id) =>
					asked.has(id) ? [el("detail", { id })] : [],
				),
			);
			const sources = readSuiteDetailSources(
				serializeXml(el("suite", {}, [...details, ...navigation])),
				reads,
				undefined,
				true,
			);
			for (const { uuid, index } of reading)
				if (lookupSessionUnloaded(sources, index)) unloaded.add(uuid);
		}
	} catch (error) {
		rethrowWorkStop(error);
		if (!(error instanceof Error)) throw error;
		return { kind: "unbuildable", error };
	}
	return { kind: "built", unloaded };
}

/** The lists Nova writes the generated column on: each list that may hold it
 *  where, without it, Nova's build leaves the session its lookup reads
 *  unloaded. A document Nova cannot build gets none, and its own findings. */
export function lookupSessionColumnModules(
	doc: BlueprintDoc,
	build?: LookupSessionBuild,
): ReadonlySet<Uuid> {
	return columnLists(doc, unloadedLookupLists(doc, false, build));
}

function columnLists(
	doc: BlueprintDoc,
	authored: UnloadedLookupLists,
): ReadonlySet<Uuid> {
	if (authored.kind !== "built" || authored.unloaded.size === 0)
		return NONE_SET;
	return new Set(
		[...authored.unloaded].filter((uuid) => {
			const mod = doc.modules[uuid];
			return mod !== undefined && mayHoldLookupSessionColumn(mod);
		}),
	);
}
