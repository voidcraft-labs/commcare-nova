import { lookupLexicalSlots } from "@/lib/commcare/lookup/lexicalSlots";
import { resolveLookupRead } from "@/lib/commcare/lookup/read";
import { lookupRuntimeRowFindings } from "@/lib/commcare/lookup/runtimeStrings";
import type { ValidationError } from "@/lib/commcare/validator/errors";
import {
	type GlobalChoiceFixture,
	verifiedGlobalChoiceFindings,
} from "@/lib/deployment/globalChoiceFixture";
/**
 * The project data of one reading of a CommCare HQ app: the lookup tables it
 * may read, the levels and places of its project space, and what is decided
 * of each. `read.ts` gathers it; this file judges it once the reader has run,
 * since a table matters only where the app reads it and the levels and places
 * only where the app reads places.
 *
 * Pure: every function takes what was gathered and what the reader read, and
 * reaches no store.
 */

import type { HqFailure } from "@/lib/commcare/hq/failure";
import type { HqLocation, HqLocationType } from "@/lib/commcare/hq/locations";
import { lookupSelectSourceRowFindings } from "@/lib/commcare/lookup/selectSourceRows";
import { lookupXmlTextFindings } from "@/lib/commcare/lookup/xmlText";
import {
	claimsUnder,
	type IdentityResolver,
} from "@/lib/commcare/reader/identity";
import type {
	ReaderLookupCatalog,
	ReaderOrganization,
	ReadOutcome,
	UnreadTable,
} from "@/lib/commcare/reader/types";
import { levelsFromHq } from "@/lib/commcare/reader/worldEntities";
import { xmlTextIssue } from "@/lib/commcare/xmlText";
import {
	collectLookupOptionsSourceCarriers,
	extractLookupReferenceTargets,
} from "@/lib/doc/lookupReferences";
import { type BlueprintDoc, orderedLocationProperties } from "@/lib/domain";
import type { LookupColumnId, LookupTableId } from "@/lib/domain/lookupIds";
import { physicalMenuOrder } from "@/lib/domain/moduleHierarchy";
import type { Platform } from "@/lib/domain/platforms";
import { NO_ENTRIES, recordFromEntries } from "@/lib/domain/records";
import { hqManagedTagRefusal } from "@/lib/lookup/constants";
import {
	type LookupRowsMeasure,
	lookupInlineCopyExcess,
} from "@/lib/lookup/managedRules";
import type {
	LookupDataType,
	LookupFixtureDataSnapshot,
	LookupFixtureRow,
	LookupReferencingAppSummary,
	LookupRevision,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import type { ManagedPlacePlan } from "@/lib/organization/managed";
import {
	circumstanceFinding,
	type Finding,
	type HqPlace,
} from "@/lib/publish/hqFindings";
import { canonicalLookupTable } from "../../hqResourceBaseline";
import type { SiblingLookupMapping } from "../../store";
import { manifestFinding } from "./findings";

import {
	type BroughtInTableWrite,
	boundAsItStands,
	boundSourceFixture,
	type HqLookupTableRead,
	type LookupTableBinding,
	type LookupTableStanding,
	lookupBindingNames,
	lookupSourceFieldDetails,
	lookupTableFindings,
	lookupTableStanding,
	managedLookupContentOf,
	NO_FORM_OPENS_TAG_ENTRY,
	needsWorkerRows,
	provisionalLookupBinding,
	readerLookupCatalog,
	readingLookupSnapshot,
	resolveLookupBindings,
} from "./lookupTables";
import { managedPlacesOwnerRules } from "./ownerRules";
import { documentReadsPlaces, planManagedPlaces } from "./places";
import type { LookupTableChoice, ReviewOwnerRule } from "./reviewTypes";

export { resolveTableChoices } from "./lookupTables";
export {
	LOOKUP_TABLE_CHOICES,
	type LookupChoiceOffer,
	type LookupTableChoice,
} from "./reviewTypes";

/** The Project table a tag met, at the revisions the read saw. */
export interface MetProjectTable {
	readonly tableId: LookupTableId;
	readonly definitionRevision: string;
	readonly rowsRevision: string;
}

/** One candidate table of a reading, and what was decided of it. */
export interface ReadingLookupTable {
	readonly read: HqLookupTableRead;
	/** What Nova cannot hold of the table, raised only if the reader reads it. */
	readonly findings: readonly Finding[];
	/** Null where the table cannot come in. */
	readonly standing: LookupTableStanding | null;
	readonly binding: LookupTableBinding | null;
	/** The answer the binding stands under: null as the read returns it, and for a tag that asks
	 *  none. `underTableChoices` sets it. */
	readonly choice: LookupTableChoice | null;
	/** Shared scalar columns of a Project table the baseline already uses.
	 * Taking an app edit keeps these types without adopting the HQ table. */
	readonly retainedTypes?: ReadonlyMap<LookupColumnId, LookupDataType>;
	/** The Project table the tag met, at the revisions the read saw; null where none. */
	readonly projectTable: MetProjectTable | null;
	/** True where CommCare HQ failed the table's rows every time it was asked:
	 *  the definition comes in as a reference whose rows are unavailable, and a
	 *  question that takes its choices from it says that HQ couldn't send them. */
	readonly rowsUnreadable?: true;
	/** The managing HQ source returned newer content for a table this app already uses. */
	readonly refreshManaged?: true;
}

export interface ReadingProjectData {
	/** Tables whose index-dependent declarations need mobile access. */
	readonly deniedIndexTags?: ReadonlySet<string>;
	/** Fresh index evidence for source tables whose choice verdict depends on it.
	 * Held for this reading; the Project inventory keeps its own provenance. */
	readonly sourceWorkerFixtures?: ReadonlyMap<string, GlobalChoiceFixture>;
	readonly sourceIndices?: ReadonlyMap<string, ReadonlySet<string>>;
	/** The platforms whose declaration candidates `choiceFixtures.ts::readChoiceFixtures`
	 * read lookup indexes for: the only candidates `readingLookupDeclarations`
	 * judges and offers. Absent until that read has run. */
	readonly choicePlatforms?: readonly Platform[];
	readonly suiteDetails?: import("@/lib/commcare/reader/types").ReaderInput["suiteDetails"];
	readonly sourceProjectFactories?: import("@/lib/commcare/reader/types").ReaderInput["sourceProjectFactories"];
	readonly sourceSearchIndexingAvailable?: boolean;
	/** The reader's catalog over the bindings. */
	readonly lookups: ReaderLookupCatalog;
	/** CommCare HQ's levels and their codes, both empty where no place was read. */
	readonly organization: ReaderOrganization;
	/** Whether the levels and places were read. */
	readonly placesRead: boolean;
	/**
	 * The failed read of the levels and places, where only the source's text
	 * asked for them: null where they were read or never asked for. Such a read
	 * ends a reading only as `unreadPlacesFailure` says, since the text's test
	 * can say yes where nothing reads places.
	 */
	readonly placesUnread: HqFailure | null;
	/** Everything read and decided, for the functions below. Held in memory for one request. */
	readonly gathered: {
		readonly origin: { readonly server: string; readonly domain: string };
		/** The two ids every lookup id of this reading derives from. */
		readonly appId: string;
		readonly readingId: string;
		/** When the read of CommCare HQ's lookup tables began: the date a birth's write
		 *  stamps on each table it takes CommCare HQ's content into, and the date no
		 *  refresh since may pass. */
		readonly tablesReadAt: Date;
		readonly tables: readonly ReadingLookupTable[];
		/** The Project's answers, kept whole: the snapshot and the review read them. */
		readonly project: {
			readonly projectId: string;
			readonly projectRevision: LookupRevision;
			/** The rows of each Project table a candidate's tag met, by the table's id. */
			readonly rowsByTable: Readonly<
				Record<string, readonly LookupFixtureRow[]>
			>;
			/** The apps that read each of those tables, by the table's id. */
			readonly apps: Readonly<
				Record<string, readonly LookupReferencingAppSummary[]>
			>;
			readonly siblings: readonly SiblingLookupMapping[];
			readonly mayAdminister: boolean;
		};
		/** Tags of CommCare HQ's list, to tell a table that is not there from one Nova cannot hold. */
		readonly hqTags: readonly string[];
		readonly hqLevels: readonly HqLocationType[];
		readonly hqPlaces: readonly HqLocation[];
		/** Set where the place list stopped past Nova's limit: CommCare HQ's total, or null where
		 *  the list passed its byte bound. `hqPlaces` is then empty. */
		readonly inconsistent?: boolean;
	};
}

// ---------------------------------------------------------------------------
// Gathering
// ---------------------------------------------------------------------------

/** What the Project holds of the candidates' tags, as the read's step 3 answered. */
export interface ReadingProjectAnswers {
	readonly projectId: string;
	readonly projectRevision: LookupRevision;
	/** The Project's tables whose tag is a candidate's, each with its revisions. */
	readonly definitions: readonly LookupTableDefinition[];
	readonly managedDigests?: Readonly<
		Record<
			string,
			{
				digest: string | null;
				definitionDigest: string | null;
				rowCount: number;
				rowIdentities:
					| readonly (readonly [string | null, number | null])[]
					| null;
			}
		>
	>;
	readonly rowsByTable: Readonly<Record<string, readonly LookupFixtureRow[]>>;
	readonly apps: Readonly<
		Record<string, readonly LookupReferencingAppSummary[]>
	>;
	readonly siblings: readonly SiblingLookupMapping[];
	readonly mayAdminister: boolean;
}

/** The levels and places CommCare HQ answered, or null where they were not read. */
export interface ReadingPlacesRead {
	readonly hqLevels: readonly HqLocationType[];
	readonly hqPlaces: readonly HqLocation[];
	readonly inconsistent?: boolean;
}

/** Code-unit order: the same answer on every machine, unlike a locale's. */
function compareCodeUnits(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * The rows of a candidate as a table of its tag would store them, keyed by the
 * column ids derived for its fields, for Postgres to measure; null where the
 * rows have no stored form to measure: a read with no rows, a field with other
 * than one value, or a cell XML cannot carry (which Postgres cannot store
 * either), each already a finding of the table. Pure.
 */
export function rowsToMeasure(
	read: HqLookupTableRead,
	ids: { readonly appId: string; readonly readingId: string },
): readonly LookupFixtureRow[] | null {
	if (read.kind !== "read") return null;
	const hasInvalidText = (text: string) => xmlTextIssue(text) !== undefined;
	if (
		read.rows.some(
			(row) =>
				Object.values(row.itemAttributes ?? {}).some(hasInvalidText) ||
				Object.values(row.fields).some((field) =>
					typeof field === "string"
						? hasInvalidText(field)
						: field.some(
								(item) =>
									hasInvalidText(item.value) ||
									Object.values(item.properties).some(hasInvalidText),
							),
				),
		)
	)
		return null;
	return boundSourceFixture(
		read.table,
		read.rows,
		provisionalLookupBinding(read.table, ids),
	).rows;
}

/** The Project table's two revisions, as the read saw them. */
function metProjectTable(table: LookupTableDefinition): MetProjectTable {
	if (table.rowsRevision === undefined) {
		/* Named by its id, never its tag, which is a word of the Project's (layer 7's small
		 * edit, kept for the rebase). */
		throw new Error(
			`The Project's lookup table ${table.id} was read without its rows revision.`,
		);
	}
	return {
		tableId: table.id,
		definitionRevision: table.definitionRevision,
		rowsRevision: table.rowsRevision,
	};
}

/** The reader's catalog over every bound table, each as its binding and answer say. */
function catalogOf(tables: readonly ReadingLookupTable[]): ReaderLookupCatalog {
	return readerLookupCatalog(
		tables.flatMap((table) => {
			const { read, standing, binding } = table;
			if (standing === null || binding === null || read.kind !== "read") {
				return [];
			}
			return [
				{
					binding,
					name: standing.kind === "new" ? read.table.tag : standing.table.name,
					fields: read.table.fields,
					retainedTypes: table.retainedTypes,
					repeatedFields: new Set(
						Object.entries(lookupSourceFieldDetails(read.table, read.rows))
							.filter(([, detail]) => detail.repeated)
							.map(([name]) => name),
					),
					...(boundAsItStands(standing, table.choice)
						? { asItStands: standing.table }
						: {}),
				},
			];
		}),
	);
}

/**
 * Both readings of a change use the Project types the app will keep. A
 * same-tag table introduced by this edit still needs an answer. Match by
 * Project table and column identity, keeping HQ's own field set, repeated
 * values, index evidence and rows on both sides of the comparison.
 */
export function withRetainedLookupTypes(
	data: ReadingProjectData,
	reference: BlueprintDoc,
): ReadingProjectData {
	if (!data.gathered.tables.some((t) => t.standing?.kind === "choice"))
		return data;
	const retained = new Set(extractLookupReferenceTargets(reference).tableIds);
	const tables = data.gathered.tables.map((table) => {
		const { standing, choice } = table;
		if (
			standing?.kind !== "choice" ||
			choice !== null ||
			!retained.has(standing.table.id)
		)
			return table;
		const { read, binding } = table;
		if (read.kind !== "read" || !binding) return table;
		// A missing cell is one blank child on restore. Keep the presence
		// information on HQ's rows without discarding the Project type.
		const scalar = new Set(
			Object.entries(lookupSourceFieldDetails(read.table, read.rows))
				.filter(
					([, detail]) =>
						!detail.repeated ||
						(detail.singleValue && !detail.properties.length),
				)
				.map(([name]) => binding.columns[name]),
		);
		const retainedTypes = new Map(
			standing.table.columns
				.filter((column) => column.dataType !== "text" && scalar.has(column.id))
				.map(({ id, dataType }) => [id, dataType]),
		);
		return retainedTypes.size ? { ...table, retainedTypes } : table;
	});
	if (!tables.some((table) => table.retainedTypes)) return data;
	return {
		...data,
		lookups: catalogOf(tables),
		gathered: { ...data.gathered, tables },
	};
}

/** The app checks and prints expressions against retained Project types.
 * Row checks still need the native HQ fixture: an integer column in the
 * Project can have the spelling "001" in HQ's all-text rows. */
export function readingLookupDefinitions(
	data: ReadingProjectData,
	snapshot: LookupFixtureDataSnapshot,
): readonly LookupTableDefinition[] {
	const retained = new Map(
		data.gathered.tables.flatMap(({ binding, retainedTypes }) =>
			binding && retainedTypes
				? [[binding.tableId, retainedTypes] as const]
				: [],
		),
	);
	if (!retained.size) return snapshot.definitions;
	return snapshot.definitions.map((table) => {
		const types = retained.get(table.id);
		if (!types) return table;
		return {
			...table,
			columns: table.columns.map((column) => ({
				...column,
				dataType: types.get(column.id) ?? column.dataType,
			})),
		};
	});
}

/**
 * Everything a read gathered, decided: per candidate, what Nova cannot hold
 * of it (`lookupTableFindings` over `measured`, by tag); where there is
 * nothing, its standing against the Project's table of its tag, judged with
 * no field read, since a standing's kind reads none; and its binding with no
 * answer. Then the reader's catalog over the bindings, and the levels and
 * places as they were read. Pure.
 */
export function assembleReadingProjectData(input: {
	readonly origin: { readonly server: string; readonly domain: string };
	readonly appId: string;
	readonly readingId: string;
	/** When the read of CommCare HQ's lookup tables began. */
	readonly tablesReadAt: Date;
	readonly tables: readonly HqLookupTableRead[];
	readonly hqTags: readonly string[];
	readonly project: ReadingProjectAnswers;
	/** Postgres's measure of each candidate's rows, by tag; absent or null where not measured. */
	readonly measured: ReadonlyMap<string, LookupRowsMeasure | null>;
	readonly places: ReadingPlacesRead | null;
	/** The failed read of the levels and places the source's text alone asked for. */
	readonly placesUnread: HqFailure | null;
}): ReadingProjectData {
	const { origin, project } = input;
	const ids = { appId: input.appId, readingId: input.readingId };
	const byTag = new Map(
		project.definitions.map((definition) => [definition.tag, definition]),
	);
	const tables = input.tables.map((observed): ReadingLookupTable => {
		const tag = observed.table.tag;
		const measured = input.measured.get(tag) ?? null;
		const inline =
			observed.kind === "read" &&
			!lookupInlineCopyExcess(
				managedLookupContentOf(observed.table, observed.rows),
				measured ?? { dataBytes: 0, largestRowBytes: 0 },
			).length;
		// Retain the granted definition independently when the whole source
		// cannot be established within one interactive inventory observation.
		const read: Extract<HqLookupTableRead, { kind: "read" }> = inline
			? observed
			: {
					kind: "read",
					table: observed.table,
					rows: [],
					canonical: canonicalLookupTable(
						observed.table,
						null,
						observed.requireRowDetails,
					),
				};
		const existing = byTag.get(tag) ?? null;
		const projectTable = existing === null ? null : metProjectTable(existing);
		const rowsUnreadable =
			observed.kind === "rows-unreadable"
				? { rowsUnreadable: true as const }
				: {};
		const findings = lookupTableFindings(read);
		if (findings.length > 0) {
			return {
				read,
				findings,
				standing: null,
				binding: null,
				choice: null,
				projectTable,
				...rowsUnreadable,
			};
		}
		const standing = lookupTableStanding({
			read,
			origin,
			existing:
				existing === null
					? null
					: { table: existing, rows: rowsOf(project.rowsByTable, existing) },
			apps:
				existing === null
					? []
					: Object.hasOwn(project.apps, existing.id)
						? project.apps[existing.id]
						: [],
			siblings:
				existing === null
					? []
					: project.siblings.filter(
							(sibling) => sibling.tableId === existing.id,
						),
			appReads: [],
			mayAdminister: project.mayAdminister,
		});
		const previous = existing && project.managedDigests?.[existing.id];
		const priorSource = existing?.hq?.source;
		const inventoryChanged = () => {
			if (!previous) return false;
			if (read.canonical.source?.inventory === "complete") {
				const ids = previous.rowIdentities;
				return (
					previous.digest !== read.canonical.digest ||
					!ids ||
					ids.length !== read.rows.length ||
					read.rows.some(
						(row, i) =>
							ids[i][0] !== row.id || ids[i][1] !== (row.sortKey ?? null),
					)
				);
			}
			if (priorSource?.inventory === "unavailable") return false;
			// A paged generation routinely exceeds the interactive read limit.
			// A changed count or a failed HQ row read invalidates it.
			return (
				priorSource?.storage !== "generation" ||
				observed.kind === "rows-unreadable" ||
				(observed.kind === "over-row-limit" &&
					observed.totalCount !== previous.rowCount)
			);
		};
		const refreshManaged =
			standing.kind === "same-managed" &&
			previous &&
			(read.canonical.remoteId !== existing?.hq?.remoteId ||
				previous.definitionDigest !== read.canonical.definitionDigest ||
				inventoryChanged());
		const [binding] = resolveLookupBindings(
			[read],
			recordFromEntries([[tag, standing]]),
			null,
			ids,
		);
		return {
			read,
			findings,
			standing,
			binding,
			choice: null,
			projectTable,
			...(refreshManaged && { refreshManaged: true as const }),
			...rowsUnreadable,
		};
	});
	const places = input.places;
	return {
		lookups: catalogOf(tables),
		organization: {
			levelCodes: (places?.hqLevels ?? []).map((level) => level.code),
			levels: places?.hqLevels ?? [],
		},
		placesRead: places !== null,
		placesUnread: places === null ? input.placesUnread : null,
		gathered: {
			origin,
			appId: input.appId,
			readingId: input.readingId,
			tablesReadAt: input.tablesReadAt,
			tables,
			project: {
				projectId: project.projectId,
				projectRevision: project.projectRevision,
				rowsByTable: project.rowsByTable,
				apps: project.apps,
				siblings: project.siblings,
				mayAdminister: project.mayAdminister,
			},
			hqTags: input.hqTags,
			hqLevels: places?.hqLevels ?? [],
			hqPlaces: places?.hqPlaces ?? [],
			...(places?.inconsistent ? { inconsistent: true } : {}),
		},
	};
}

function rowsOf(
	rowsByTable: Readonly<Record<string, readonly LookupFixtureRow[]>>,
	table: LookupTableDefinition,
): readonly LookupFixtureRow[] | undefined {
	if (needsWorkerRows(table)) return undefined;
	if (!Object.hasOwn(rowsByTable, table.id)) {
		throw new Error(
			`The Project's lookup table ${table.id} was read without its rows.`,
		);
	}
	return rowsByTable[table.id];
}

// ---------------------------------------------------------------------------
// The answers
// ---------------------------------------------------------------------------

/**
 * The same data with each answered `choice` tag bound as its answer says: the
 * bindings resolved again with the answers, each answered table's `choice`
 * set, and the catalog over the result. Nothing else changes, and no answer
 * moves a binding the reader read. An answer for a tag that asks no choice
 * is a caller's mistake (`resolveTableChoices` names those) and throws. Pure.
 */
export function underTableChoices(
	data: ReadingProjectData,
	choices: Readonly<Record<string, LookupTableChoice>>,
): ReadingProjectData {
	const ids = {
		appId: data.gathered.appId,
		readingId: data.gathered.readingId,
	};
	const asks = new Set(
		data.gathered.tables
			.filter((table) => table.standing?.kind === "choice")
			.map((table) => table.read.table.tag),
	);
	const unasked = Object.keys(choices).filter((tag) => !asks.has(tag));
	if (unasked.length > 0) {
		/* A count, never a tag (layer 7's small edit, kept for the rebase). */
		throw new Error(
			`Answers were given for ${unasked.length} lookup table(s) that ask no choice.`,
		);
	}
	const tables = data.gathered.tables.map((table): ReadingLookupTable => {
		const tag = table.read.table.tag;
		if (
			!Object.hasOwn(choices, tag) ||
			table.standing?.kind !== "choice" ||
			table.read.kind !== "read"
		) {
			return table;
		}
		const [binding] = resolveLookupBindings(
			[table.read],
			recordFromEntries([[tag, table.standing]]),
			choices,
			ids,
		);
		const { retainedTypes: _retained, ...source } = table;
		return { ...source, binding, choice: choices[tag] };
	});
	return {
		...data,
		lookups: catalogOf(tables),
		gathered: { ...data.gathered, tables },
	};
}

// ---------------------------------------------------------------------------
// What the reader read
// ---------------------------------------------------------------------------

/** What the reader read of project data. */
export interface ReaderProjectDataReads {
	/** Field names read, by the tag of each table the document binds. */
	readonly lookupFields: Readonly<Record<string, readonly string[]>>;
	/** Tags read that the catalog does not hold (`ReadFacts.unreadTables`). */
	readonly unreadTables: readonly string[];
	/** Tags a form declares that the catalog does not hold and nothing reads
	 *  (`UnreadTable.declaredOnly`): no table comes in for one, and Core still
	 *  loads it when the form opens. */
	readonly declaredTables: readonly string[];
	readonly readsPlaces: boolean;
}

/**
 * What the reader read of project data. A `read` names the tables its
 * document reads through the bindings, with the fields of each, the tags it
 * read that the catalog lacks, and whether the document reads places. An
 * `account` holds no document: it carries the tags it read that the catalog
 * lacks and whether it reads places itself, and no table it read is bound.
 * Pure.
 */
export function projectDataReadsOf(
	data: ReadingProjectData,
	outcome: ReadOutcome,
): ReaderProjectDataReads {
	if (outcome.kind === "account") {
		return {
			lookupFields: NO_ENTRIES,
			...tablesOf(outcome.unreadTables),
			readsPlaces: outcome.readsLocations,
		};
	}
	const { doc, facts } = outcome.draft;
	const bindings = new Map<LookupTableId, LookupTableBinding>();
	for (const table of data.gathered.tables) {
		if (table.binding !== null) {
			bindings.set(table.binding.tableId, table.binding);
		}
	}
	const targets = extractLookupReferenceTargets(doc);
	const fields = new Map<string, Set<string>>();
	const bindingOf = (tableId: LookupTableId): LookupTableBinding => {
		const binding = bindings.get(tableId);
		if (binding === undefined) {
			throw new Error(
				`A reading's document reads the lookup table ${tableId}, which no binding names.`,
			);
		}
		return binding;
	};
	for (const tableId of targets.tableIds) {
		const binding = bindingOf(tableId);
		if (!fields.has(binding.tag)) fields.set(binding.tag, new Set());
	}
	const idsByTable = new Map<LookupTableId, Set<string>>();
	for (const target of [
		...targets.columnTargets,
		...(targets.memberTargets ?? []),
	]) {
		const ids = idsByTable.get(target.tableId) ?? new Set<string>();
		ids.add("memberId" in target ? target.memberId : target.columnId);
		idsByTable.set(target.tableId, ids);
	}
	for (const [tableId, ids] of idsByTable) {
		const binding = bindingOf(tableId);
		const set = fields.get(binding.tag) ?? new Set<string>();
		for (const [name, id] of lookupBindingNames(binding))
			if (ids.delete(id)) set.add(name);
		if (ids.size)
			throw new Error(
				"The app reads a data table member that its source binding does not name.",
			);
		fields.set(binding.tag, set);
	}

	return {
		lookupFields: recordFromEntries(
			[...fields.entries()]
				.sort(([left], [right]) => compareCodeUnits(left, right))
				.map(([tag, read]) => [tag, [...read].sort(compareCodeUnits)]),
		),
		...tablesOf(facts.unreadTables),
		readsPlaces: documentReadsPlaces(doc),
	};
}

/**
 * The failed read of the levels and places a reading ends with, or null.
 * `placesUnread` ends it where the app reads places: where the reader's
 * document reads them, or, for an account, where some expression of the
 * source reads them, refused or not (`readsLocations`). The reader ran
 * without CommCare HQ's levels, so a read of a place at a level names a
 * level it does not hold and is refused as an expression no runtime can
 * evaluate as its author meant; that account would name a permission as a
 * broken app, and asking for the permission first leaves only refusals that
 * are the app's own. Where nothing in the app reads a place, the failure is
 * dropped, an account's refusals standing alone. Pure.
 */
export function unreadPlacesFailure(
	data: ReadingProjectData,
	outcome: ReadOutcome,
): HqFailure | null {
	if (data.placesUnread === null) return null;
	if (outcome.kind === "account")
		return outcome.readsLocations ? data.placesUnread : null;
	return documentReadsPlaces(outcome.draft.doc) ? data.placesUnread : null;
}

/** The tags read, and the tags only declared: a tag something reads is read
 *  wherever else a form only declares it. */
function tablesOf(unread: readonly UnreadTable[]): {
	readonly unreadTables: readonly string[];
	readonly declaredTables: readonly string[];
} {
	const read = new Set(
		unread
			.filter((table) => table.declaredOnly !== true)
			.map((table) => table.tag),
	);
	const declared = new Set(
		unread.map((table) => table.tag).filter((tag) => !read.has(tag)),
	);
	return {
		unreadTables: [...read].sort(compareCodeUnits),
		declaredTables: [...declared].sort(compareCodeUnits),
	};
}

// ---------------------------------------------------------------------------
// The findings
// ---------------------------------------------------------------------------

/** A read of a table the project space's list does not hold: an expression no runtime can evaluate as its author meant. */
const MISSING_TABLE_ENTRY =
	"expressions-and-data/an-expression-core-cannot-evaluate-as-its-author-meant";

/** A table a form declares and nothing reads that the project space's list does not hold: Core
 *  loads every declared instance when the form opens, and this one fails, so the form cannot open. */
const UNSERVED_DECLARATION_ENTRY =
	"expressions-and-data/declared-unreferenced-fixture-instance-the-project-space-does";

/**
 * Every finding of project data for this read. `doc` is null where the reader
 * gave an account.
 *
 * For each tag the reader read, bound or not: the table's own findings, or,
 * where CommCare HQ's list lacks the tag, a read of a table that is not
 * there. For each tag a form only declares that the list lacks: a form that
 * cannot open; one the list holds raises nothing. Then, over the tables the document reads as the birth will hold
 * them (`readingLookupSnapshot`): a cell XML cannot carry and, with a document, one
 * `table-choices-unusable` a table whose rows cannot be the choices of a
 * question or search field that reads them. Where the app reads places:
 * `place-hierarchy-inconsistent` alone where the source still disagreed with
 * itself when read again; otherwise the levels Nova cannot hold and the places it
 * cannot. A value of a place is judged only with a document, once the rest of
 * the app can come in. An owner rule the places cannot satisfy is no finding:
 * the review asks about it (`readingOwnerRules`).
 */
export function readingProjectDataFindingsFor(
	data: ReadingProjectData,
	reads: ReaderProjectDataReads,
	doc: BlueprintDoc | null,
	resolver: IdentityResolver,
	choiceFindings?: readonly Finding[],
): readonly Finding[] {
	const findings: Finding[] = [];
	const listed = new Set(data.gathered.hqTags);
	const byTag = new Map(
		data.gathered.tables.map((table) => [table.read.table.tag, table]),
	);
	const tags = [
		...new Set([...Object.keys(reads.lookupFields), ...reads.unreadTables]),
	].sort(compareCodeUnits);
	for (const tag of tags) {
		if (!listed.has(tag)) {
			findings.push(
				manifestFinding(
					MISSING_TABLE_ENTRY,
					{ kind: "lookup-table", tag },
					tag,
				),
			);
			continue;
		}
		const table = byTag.get(tag);
		if (table !== undefined) findings.push(...table.findings);
	}
	for (const tag of reads.declaredTables)
		if (!listed.has(tag))
			findings.push(
				manifestFinding(
					UNSERVED_DECLARATION_ENTRY,
					{ kind: "lookup-table", tag },
					tag,
				),
			);
	// CommCare HQ's form builder opens no form in a project space holding a
	// table tagged hasOwnProperty, whether the app reads it or not; a table
	// the app reads names it among its own findings.
	for (const tag of listed)
		if (!byTag.has(tag) && hqManagedTagRefusal(tag)?.kind === "form-builder")
			findings.push(
				manifestFinding(
					NO_FORM_OPENS_TAG_ENTRY,
					{ kind: "lookup-table", tag },
					tag,
				),
			);

	const snapshot = readingLookupSnapshot(data, reads);
	const unrepresentable = unrepresentableCellFindings(snapshot);
	findings.push(...unrepresentable);
	if (doc !== null)
		findings.push(
			...(choiceFindings ?? readingChoiceFindings(data, doc, snapshot)),
		);

	if (reads.readsPlaces) {
		if (data.gathered.inconsistent) {
			findings.push(
				circumstanceFinding(
					"place-hierarchy-inconsistent",
					{ kind: "organization" },
					{},
				),
			);
		} else {
			const levels = levelsFromHq(
				data.gathered.hqLevels,
				claimsUnder(resolver),
			);
			const plan = planManagedPlaces({
				hqPlaces: data.gathered.hqPlaces,
				levels: levels.levels,
				properties: doc === null ? [] : orderedLocationProperties(doc),
				mode: "birth",
			});
			findings.push(...levels.findings, ...plan.findings);
		}
	}
	return findings;
}

export function readingChoiceFindings(
	data: ReadingProjectData,
	doc: BlueprintDoc,
	snapshot: LookupFixtureDataSnapshot,
) {
	return tableChoicesUnusable(
		doc,
		snapshot,
		verifiedGlobalChoiceFindings(
			data.sourceWorkerFixtures,
			doc,
			snapshot.definitions,
		),
		new Set(
			data.gathered.tables
				.filter((table) => table.rowsUnreadable)
				.map((table) => table.read.table.tag),
		),
		data.deniedIndexTags,
	);
}

/** `"<tag> (the field <field name>)"`. */
function fieldName(tag: string, wireName: string): string {
	return `${tag} (the field ${wireName})`;
}

/** One `table-cell-unrepresentable` per field of the snapshot holding a cell XML cannot carry. */
function unrepresentableCellFindings(
	snapshot: LookupFixtureDataSnapshot,
): readonly Finding[] {
	const byId = new Map(
		snapshot.definitions.map((definition) => [definition.id, definition]),
	);
	return lookupXmlTextFindings(snapshot).map((error) => {
		const table = byId.get(error.details?.tableId as LookupTableId);
		const column =
			table &&
			[...lookupLexicalSlots(table)].find(
				(slot) =>
					slot.target.columnId === error.details?.columnId &&
					slot.target.memberId === error.details?.memberId,
			);
		if (table === undefined || column === undefined) {
			throw new Error(
				"A lookup cell finding named a table or column its snapshot lacks.",
			);
		}
		const place: HqPlace = { kind: "lookup-table", tag: table.tag };
		return circumstanceFinding("table-cell-unrepresentable", place, {
			name: fieldName(table.tag, column.wireName),
		});
	});
}

/**
 * One `table-choices-unusable` per table whose rows cannot be the choices of
 * a question or search field that reads them, however many read it and
 * however many rules it fails, named by the column the table's first error
 * names, or, for a table with no rows, by the value column of the first
 * question or search field that takes its choices from it. A table whose
 * rows CommCare HQ failed every time (`unreadable`, by tag) raises
 * `table-rows-unreadable` instead, named by its tag: its rows are not known
 * to break any rule. What Nova could not settle about a table is said as
 * that, never as a rule the rows break: a filter it could not verify
 * (`table-choice-filter-unverified`), and choices that depend on an index
 * CommCare HQ refused to show (`cannot-read-worker-data`). Choices that depend
 * on an index no read showed are no fact of the app: the reading reads the
 * index of every table this project space manages that a choice needs on
 * each platform it judges, and judges no other platform
 * (`choiceFixtures.ts::readChoiceFixtures`), a table Nova manages holds its
 * indexes, and the review withdraws `use-project` wherever the Project's
 * table as it stands would raise one (`review.ts::projectDataReview`), so one
 * reaching here is Nova's own defect and throws.
 */
function tableChoicesUnusable(
	doc: BlueprintDoc,
	snapshot: LookupFixtureDataSnapshot,
	verified: ReadonlyMap<string, readonly ValidationError[]>,
	unreadable: ReadonlySet<string>,
	deniedIndexTags?: ReadonlySet<string>,
): readonly Finding[] {
	const byId = new Map(
		snapshot.definitions.map((definition) => [definition.id, definition]),
	);
	const carriers = collectLookupOptionsSourceCarriers(doc);
	const named = new Set<string>();
	const findings: Finding[] = [];
	for (const table of snapshot.definitions) {
		if (
			table.hq?.source?.distribution === "global" &&
			unreadable.has(table.tag) &&
			!snapshot.rowsByTable.has(table.id) &&
			!verified.has(table.id)
		) {
			findings.push(
				circumstanceFinding(
					"table-rows-unreadable",
					{ kind: "lookup-table", tag: table.tag },
					{ name: table.tag },
				),
			);
			named.add(table.id);
		}
	}
	const errors = [
		...snapshot.definitions.flatMap((table) =>
			lookupRuntimeRowFindings(table, snapshot.rowsByTable.get(table.id) ?? []),
		),
		...lookupSelectSourceRowFindings(doc, snapshot, verified),
	];
	for (const error of errors) {
		const tableId = error.details?.tableId as LookupTableId;
		if (error.code === "LOOKUP_SEARCH_ANDROID_DUPLICATE") {
			const id = error.location.moduleUuid;
			const module = id && doc.modules[id];
			const carrier = carriers.find(
				(item) =>
					item.location.moduleUuid === id &&
					item.location.field === error.location.field,
			);
			if (!module || carrier?.owner.kind !== "search-input")
				throw new Error("This choice has no Search field.");
			const place = {
				kind: "search" as const,
				menu: physicalMenuOrder(doc).indexOf(module.uuid),
				name: module.name,
			};
			findings.push(
				circumstanceFinding("android-search-choice-duplicate", place, {
					name: carrier.owner.inputName,
				}),
			);
			continue;
		}
		if (named.has(tableId)) continue;
		const table = byId.get(tableId);
		if (table === undefined) {
			throw new Error("A choices finding named a table its snapshot lacks.");
		}
		// Bring-in binds an assigned source without importing a worker's rows.
		// Preview and delivery acquire and validate a scoped projection.
		if (
			error.code === "LOOKUP_WORKER_SOURCE_UNAVAILABLE" &&
			table.hq?.managedBy === "commcare-hq" &&
			table.hq.source?.distribution === "assigned"
		)
			continue;
		named.add(tableId);
		if (
			error.code === "LOOKUP_CHOICE_INDEX_UNOBSERVED" &&
			deniedIndexTags?.has(table.tag)
		) {
			findings.push(
				circumstanceFinding(
					"cannot-read-worker-data",
					{ kind: "lookup-table", tag: table.tag },
					{},
				),
			);
			continue;
		}
		if (error.code === "LOOKUP_CHOICE_INDEX_UNOBSERVED")
			throw new Error(
				"A question's choices depend on a lookup index the reading never read. The reading reads the index of every table its project space manages that a choice needs on each platform it judges, a table Nova manages holds its indexes, and the review withdraws the Project's table where it would raise this. Look at projectData/choiceFixtures.ts::readChoiceFixtures and projectData/review.ts::projectDataReview.",
			);
		// A row predicate can fail before any label, sort or saved value is
		// evaluated. The first question's value column need not be involved.
		if (error.details?.role === "filter") {
			findings.push(
				circumstanceFinding(
					error.code === "LOOKUP_SELECT_SOURCE_FILTER_UNVERIFIED"
						? "table-choice-filter-unverified"
						: "table-choices-unusable",
					{ kind: "lookup-table", tag: table.tag },
					{ name: `${table.tag} (the choice filter)` },
				),
			);
			continue;
		}
		const reported = [...lookupLexicalSlots(table)].find(
			(slot) =>
				slot.target.columnId === error.details?.columnId &&
				slot.target.memberId === error.details?.memberId,
		);
		const read = carriers.find((carrier) => carrier.source.tableId === tableId)
			?.source.valueColumnId;
		const selected = read && resolveLookupRead(table, read);
		const wireName =
			reported?.wireName ??
			selected?.member?.wireName ??
			selected?.column?.wireName;
		if (!wireName)
			throw new Error(
				"The selected data detail is unavailable in the read snapshot.",
			);
		findings.push(
			circumstanceFinding(
				error.details?.problem === "runtime-value-length"
					? "table-value-too-long"
					: error.code === "LOOKUP_SELECT_SOURCE_FILTER_UNVERIFIED"
						? "table-choice-filter-unverified"
						: "table-choices-unusable",
				{ kind: "lookup-table", tag: table.tag },
				{ name: fieldName(table.tag, wireName) },
			),
		);
	}
	return findings;
}

// ---------------------------------------------------------------------------
// The write
// ---------------------------------------------------------------------------

export interface ReadingProjectDataWrite {
	readonly origin: { readonly server: string; readonly domain: string };
	/** When the read of CommCare HQ's lookup tables began (`gathered.tablesReadAt`). */
	readonly tablesReadAt: Date;
	readonly tables: readonly BroughtInTableWrite[];
	readonly places: ManagedPlacePlan | null;
}

/**
 * What the birth writes of project data, from the data under the person's
 * answers: one table write per table the document reads, and, where it reads
 * places, the plan of Nova's copy of them over CommCare HQ's levels and the
 * document's location properties. Called on a read with no finding, so a
 * table it cannot bind, a `choice` with no answer, or places that cannot come
 * in is a caller's mistake and throws. Pure.
 */
export function readingProjectDataWrite(
	data: ReadingProjectData,
	reads: ReaderProjectDataReads,
	doc: BlueprintDoc,
	resolver: IdentityResolver,
): ReadingProjectDataWrite {
	const byTag = new Map(
		data.gathered.tables.map((table) => [table.read.table.tag, table]),
	);
	const tags = Object.keys(reads.lookupFields).sort(compareCodeUnits);
	const tables = tags.map((tag, index): BroughtInTableWrite => {
		/* A table is named by its place among the tags the document reads, never by its
		 * tag: this message reaches the route's failed line and Sentry, which hold no
		 * word of an app (layer 7's small edit, kept for the rebase). */
		const which = `${index + 1} of the ${tags.length} the document reads`;
		const table = byTag.get(tag);
		if (
			table === undefined ||
			table.read.kind !== "read" ||
			table.standing === null ||
			table.binding === null
		) {
			throw new Error(
				`The document reads a lookup table that cannot come in (table ${which}, in code-unit order of their tags).`,
			);
		}
		if (table.standing.kind === "choice" && table.choice === null) {
			throw new Error(
				`A lookup table reached the write with no answer to its choice (table ${which}, in code-unit order of their tags).`,
			);
		}
		return {
			read: table.read,
			standing: table.standing,
			choice: table.choice,
			binding: table.binding,
			projectTable: table.projectTable,
		};
	});
	return {
		origin: data.gathered.origin,
		tablesReadAt: data.gathered.tablesReadAt,
		tables,
		places: reads.readsPlaces ? bornPlaces(data, doc, resolver) : null,
	};
}

/**
 * The plan of Nova's copy of CommCare HQ's places at a birth, over the levels
 * the reading brings and the document's location properties. Places that were
 * not read, a list past Nova's limit and a plan with a finding cannot come in,
 * and throw.
 */
export function bornPlaces(
	data: ReadingProjectData,
	doc: BlueprintDoc,
	resolver: IdentityResolver,
): ManagedPlacePlan {
	if (!data.placesRead) {
		throw new Error(
			"The app reads places, and the reading never read CommCare HQ's.",
		);
	}
	if (data.gathered.inconsistent) {
		throw new Error(
			"The app reads places, and the source did not return a consistent organization.",
		);
	}
	const plan = planManagedPlaces({
		hqPlaces: data.gathered.hqPlaces,
		levels: levelsFromHq(data.gathered.hqLevels, claimsUnder(resolver)).levels,
		properties: orderedLocationProperties(doc),
		mode: "birth",
	});
	if (plan.findings.length > 0) {
		throw new Error(
			"The app reads places, and CommCare HQ holds places Nova cannot hold.",
		);
	}
	return plan;
}

export { readingLookupSnapshot } from "./lookupTables";

/**
 * The owner rules of `doc` the places the reading holds cannot satisfy, as
 * the review's questions: none where the app reads no places. Called on a
 * read with no finding, as `bornPlaces` is.
 */
export function readingOwnerRules(
	data: ReadingProjectData,
	reads: ReaderProjectDataReads,
	doc: BlueprintDoc,
	resolver: IdentityResolver,
): readonly ReviewOwnerRule[] {
	if (!reads.readsPlaces) return [];
	return managedPlacesOwnerRules(doc, bornPlaces(data, doc, resolver));
}
