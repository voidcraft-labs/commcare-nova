import type { CaseIndexRow } from "@/lib/case-store";
import {
	coveringFixtureColumn,
	fixtureUsesIdSpans,
	orderedFixtureRows,
} from "@/lib/commcare/lookup/fixtureIteration";
import type { LookupTableWireNaming } from "@/lib/commcare/lookup/naming";
import {
	LookupFixtureShape,
	workerFixtureRow,
} from "@/lib/commcare/lookup/row";
import { INLINE_SEARCH_RESULTS_INSTANCE } from "@/lib/commcare/session";
import {
	CASE_LIST_LOOKUP_COUNT_DATA_NAME,
	COMMCARE_SESSION_CONTEXT_FIELDS,
} from "@/lib/commcare/sessionContext";
import { inlineSearchInstance } from "@/lib/commcare/suite/case-search/types";
import { GROUPS_INSTANCE } from "@/lib/commcare/workerGroupsWire";
import {
	caseDbInstance,
	LOCATION_ROWS,
	locationsInstance,
	SEARCH_INPUT_ROWS,
	SELECTED_ENTITY_ROWS,
	sessionInstance,
} from "@/lib/commcare/xpath/wire/instances";
import { formExpressionSlotValues } from "@/lib/doc/fieldWalk";
import {
	afterEmptySearchRegistrationFormOf,
	type BlueprintDoc,
	type CasePropertyDataType,
	type CaseType,
	hqInstantText,
	type OrganizationCollections,
	orderedLocationProperties,
	orderedOrganizationLevels,
	type Uuid,
} from "@/lib/domain";
import { normalizeCaseScalarTextValue } from "@/lib/domain/caseScalarText";
import {
	entryDatumSupplies,
	loadedSearchModules,
} from "@/lib/domain/entryDatumSupplies";
import type { Expression } from "@/lib/domain/expression/types";
import {
	walkExpressionNodes,
	walkInputRefs,
	walkPropertyRefs,
} from "@/lib/domain/expression/walk";
import { formContentUuid } from "@/lib/domain/formEntryCases";
import {
	restoredCasePropertyText,
	restoredLegacyWallClock,
} from "@/lib/domain/restoredCaseText";
import { RESTORED_CASE_ATTRIBUTE_FALLBACKS } from "@/lib/domain/standardCaseProperties";
import type { LookupFixtureRow } from "@/lib/lookup/types";
import type { LocationFixtureRow } from "@/lib/organization/footprint";
import { locationFixtureCoordinateText } from "@/lib/organization/locationFixtureCoordinate";
import { javaTrim } from "@/lib/preview/xpath/javaString";
import type {
	XPathInstance,
	XPathNode,
} from "@/lib/preview/xpath/runtimeValues";
import type { XPathValue } from "@/lib/preview/xpath/types";
import type { CaseRow, JsonValue } from "./caseDataBindingTypes";
import type { PreviewDataRefusalReason } from "./dataRefusal";
import { deviceCaseDate } from "./deviceCaseDate";
import type { PreviewSearchSessionValues } from "./identity";
import type { PreviewLookupData } from "./lookupEvaluation";
import { orderSearchAnswers } from "./searchAnswerOrder";
import { PREVIEW_UNKNOWN_WORKER_KEYS } from "./workerSessionKeys";

/** The complete set of case rows the selected worker's restore would place on
 * their device. Rows are already authorization- and restore-scoped server-side;
 * this client shape deliberately carries no Project or actor identifier. */
export interface CaseDatabaseSnapshot {
	readonly workerGroups?: readonly import("@/lib/domain/workerGroups").WorkerGroupRow[];
	readonly rows: readonly CaseRow[];
	readonly indices: readonly CaseIndexRow[];
	/** Server-created identities suppressed by the signed run's submission receipts. */
	readonly unsyncedReceivedCaseIds?: readonly string[];
	/** Stored-schema types survive case-type retirement and let Preview preserve
	 * the exact Java lexical form of typed JSONB values. */
	readonly propertyTypes?: Readonly<
		Record<string, Readonly<Record<string, CasePropertyDataType>>>
	>;
	/** The worker's `locations` fixture: every place their device can name
	 * (`lib/organization/footprint.ts::personaFootprint`). It travels with the
	 * device's cases because a restore delivers both. Absent where nothing
	 * read the organization; empty for a worker assigned nowhere. */
	readonly locations?: readonly LocationFixtureRow[];
}

/** One case a completed search found, as plain JSON. */
export interface SearchResultRow {
	readonly status?: "open" | "closed";
	readonly case_id: string;
	readonly case_type: string;
	readonly owner_id: string | null;
	readonly case_name: string | null;
	/** ISO instants. */
	readonly opened_on: string | null;
	readonly modified_on: string | null;
	readonly external_id: string | null;
	readonly properties: Readonly<Record<string, JsonValue>>;
	readonly indices: readonly {
		readonly identifier: string;
		readonly ancestor_id: string;
		readonly target_case_type: string;
		readonly relationship: string;
	}[];
}

/** What a completed search returned to the forms of its module: the primary
 * matches the server returned within its cap, before the detail filters them. */
export interface SearchResultsSnapshot {
	/** Server matches used to choose cases. Related cases can be read but not selected. */
	readonly primaryIds?: readonly string[];
	/** A history replay's confirmed choice: exactly the cases the worker chose
	 * on the list of the response it replayed, which the form must open on. */
	readonly confirmedSelectionIds?: readonly string[];
	readonly rows: readonly SearchResultRow[];
	readonly totalMatches: number;
	/** Rows the link can choose after Search's case list applies its own filter. */
	readonly selectableIds?: readonly string[];
	/** Formplayer loaded the XML into case storage; older receipts hold the raw XML shape. */
	readonly indexed?: true;
	/** The case declarations that supplied this response. Older receipts may not have them. */
	readonly propertyTypes?: Readonly<
		Record<string, Readonly<Record<string, CasePropertyDataType>>>
	>;
	/** The submitted prompt values as the form's Search instance reads them. */
	readonly formSearchAnswers?: readonly [string, string][];
	/** The Search Web Apps runs again from its starting values past a
	 * registration's return: an opening holds its answers to those values. */
	readonly fromStart?: true;
}

/** The cases a worker can choose from a served response's list: the server's
 * primary matches, never a related case it returned beside them. */
export function searchSnapshotSelectableIds(
	snapshot: SearchResultsSnapshot,
): readonly string[] {
	return (
		snapshot.primaryIds ??
		snapshot.rows
			.filter((row) => !row.properties.commcare_is_related_case)
			.map((row) => row.case_id)
	);
}

export type LoadSearchResultsSnapshotResult =
	| {
			readonly kind: "data";
			readonly snapshot: SearchResultsSnapshot;
			readonly keptFrame?: import("./formOpeningSnapshot").FormSearchFrameReference;
	  }
	| {
			readonly kind: "invalid-search";
			readonly message: string;
			readonly reason?: import("@/lib/case-store/searchRequest").SearchUnavailableReason;
	  }
	| {
			readonly kind: "data-refused";
			readonly reason: PreviewDataRefusalReason;
	  }
	| {
			readonly kind:
				| "persona-unavailable"
				| "platform-unavailable"
				| "language-unavailable";
			readonly message: string;
	  }
	| { readonly kind: "unauthenticated" }
	| {
			readonly kind: "error";
			readonly message: string;
			/** The time zone the worker's browser reported, where the server
			 *  cannot read it (`caseDataBindingTypes.ts::ReadErrorResult`). */
			readonly timeZone?: string;
	  };

export type LoadCaseDatabaseSnapshotResult =
	| { readonly kind: "data"; readonly snapshot: CaseDatabaseSnapshot }
	| {
			readonly kind:
				| "persona-unavailable"
				| "platform-unavailable"
				| "language-unavailable";
			readonly message: string;
	  }
	| { readonly kind: "unauthenticated" }
	| { readonly kind: "error"; readonly message: string };

interface ElementSpec {
	/** A server-side fixture can reopen a single row on demand. */
	readonly rowContent?: () => Pick<ElementSpec, "attributes" | "children">;
	readonly invalidCaseOpenedDate?: true;
	readonly fixtureSourceIndex?: number;
	readonly fixtureIndexOnlyQuery?: boolean;
	readonly indexedFixtureFields?: readonly string[];
	readonly plainFixtureElement?: true;
	readonly fixedFixtureTemplate?: true;
	readonly name: string;
	readonly value?: XPathValue;
	readonly attributes?: Readonly<Record<string, XPathValue>>;
	readonly attributeTemplates?: readonly string[];
	readonly children?: readonly ElementSpec[];
	/** Schema-known children that may have zero material occurrences. */
	readonly childTemplates?: readonly string[];
	readonly templateChildren?: readonly ElementSpec[];
}

/** Immutable structural instance used for server-projected secondary data.
 * The root is virtual, matching JavaRosa's TreeElement instance wrapper: an
 * XPath beginning `/session` or `/casedb` selects its one document element. */
class StaticXPathInstance implements XPathInstance {
	readonly id: string;
	readonly strictAttributeTemplate?: true;
	private readonly rootNode: StaticXPathNode;

	constructor(id: string, document: ElementSpec) {
		this.id = id;
		this.rootNode = new StaticXPathNode({
			instance: this,
			name: "",
			path: "/",
			multiplicity: 0,
			children: [document],
		});
	}

	root(): XPathNode {
		return this.rootNode;
	}
}

class CaseXPathInstance extends StaticXPathInstance {
	override readonly strictAttributeTemplate = true;
}

class StaticXPathNode implements XPathNode {
	readonly invalidCaseOpenedDate?: true;
	readonly fixtureSourceIndex?: number;
	readonly fixtureIndexOnlyQuery?: boolean;
	readonly indexedFixtureFields?: readonly string[];
	readonly plainFixtureElement?: true;
	readonly fixedFixtureTemplate?: true;
	readonly instanceId: string;
	readonly path: string;
	readonly name: string;
	readonly kind: "element" | "attribute";
	readonly multiplicity: number;
	private readonly scalar: XPathValue;
	private readonly childrenInMemory: readonly ElementSpec[];
	private readonly rowContent?: ElementSpec["rowContent"];
	private readonly childTemplates: ReadonlySet<string>;
	private readonly templateChildSpecs: readonly ElementSpec[];
	private readonly attributesInMemory: Readonly<Record<string, XPathValue>>;
	private readonly attributeTemplates: ReadonlySet<string>;
	private readonly parentNode?: StaticXPathNode;
	private readonly instance: StaticXPathInstance;

	constructor(args: {
		readonly invalidCaseOpenedDate?: true;
		readonly rowContent?: ElementSpec["rowContent"];
		readonly instance: StaticXPathInstance;
		readonly fixtureSourceIndex?: number;
		readonly fixtureIndexOnlyQuery?: boolean;
		readonly indexedFixtureFields?: readonly string[];
		readonly plainFixtureElement?: true;
		readonly fixedFixtureTemplate?: true;
		readonly name: string;
		readonly path: string;
		readonly multiplicity: number;
		readonly kind?: "element" | "attribute";
		readonly value?: XPathValue;
		readonly children?: readonly ElementSpec[];
		readonly childTemplates?: readonly string[];
		readonly templateChildren?: readonly ElementSpec[];
		readonly attributes?: Readonly<Record<string, XPathValue>>;
		readonly attributeTemplates?: readonly string[];
		readonly parent?: StaticXPathNode;
	}) {
		this.instance = args.instance;
		this.invalidCaseOpenedDate = args.invalidCaseOpenedDate;
		this.fixedFixtureTemplate = args.fixedFixtureTemplate;
		this.fixtureSourceIndex = args.fixtureSourceIndex;
		this.fixtureIndexOnlyQuery = args.fixtureIndexOnlyQuery;
		this.indexedFixtureFields = args.indexedFixtureFields;
		this.plainFixtureElement =
			args.plainFixtureElement ?? args.parent?.plainFixtureElement;
		this.instanceId = args.instance.id;
		this.name = args.name;
		this.path = args.path;
		this.multiplicity = args.multiplicity;
		this.kind = args.kind ?? "element";
		this.scalar = args.value ?? "";
		this.childrenInMemory = args.children ?? [];
		this.rowContent = args.rowContent;
		this.childTemplates = new Set(args.childTemplates ?? []);
		this.templateChildSpecs = args.templateChildren ?? [];
		this.attributesInMemory = args.attributes ?? {};
		this.attributeTemplates = new Set(args.attributeTemplates ?? []);
		this.parentNode = args.parent;
	}

	get strictAttributeTemplate() {
		return this.instance.strictAttributeTemplate;
	}

	private get childSpecs() {
		return this.rowContent?.().children ?? this.childrenInMemory;
	}

	private get attributeSpecs() {
		return this.rowContent?.().attributes ?? this.attributesInMemory;
	}

	value(): XPathValue {
		return this.scalar;
	}

	parent(): XPathNode | undefined {
		return this.parentNode;
	}

	children(name?: string): readonly XPathNode[] {
		const multiplicities = new Map<string, number>();
		const nodes: XPathNode[] = [];
		for (const child of this.childSpecs) {
			const multiplicity = multiplicities.get(child.name) ?? 0;
			multiplicities.set(child.name, multiplicity + 1);
			if (name !== undefined && name !== "*" && child.name !== name) continue;
			const base =
				this.path === "/" ? `/${child.name}` : `${this.path}/${child.name}`;
			nodes.push(
				new StaticXPathNode({
					instance: this.instance,
					name: child.name,
					invalidCaseOpenedDate: child.invalidCaseOpenedDate,
					fixtureSourceIndex: child.fixtureSourceIndex,
					rowContent: child.rowContent,
					fixtureIndexOnlyQuery: child.fixtureIndexOnlyQuery,
					indexedFixtureFields: child.indexedFixtureFields,
					plainFixtureElement: child.plainFixtureElement,
					fixedFixtureTemplate: child.fixedFixtureTemplate,
					path: multiplicity === 0 ? base : `${base}[${multiplicity}]`,
					multiplicity,
					value: child.value,
					children: child.children,
					childTemplates: child.childTemplates,
					templateChildren: child.templateChildren,
					attributes: child.attributes,
					attributeTemplates: child.attributeTemplates,
					parent: this,
				}),
			);
		}
		return nodes;
	}

	templateChildren(name?: string): readonly XPathNode[] {
		/* A no-name read is the structured-clone schema inventory, not a runtime
		 * selection. Return declared templates independently of concrete children
		 * so a wildcard casedb index template survives beside an existing `parent`
		 * index. Named reads retain ordinary JavaRosa selection semantics. */
		if (name === undefined) return this.templateNodes();
		const actual = this.children(name);
		if (actual.length > 0) return actual;
		return this.templateNodes(name);
	}

	private templateNodes(name?: string): readonly XPathNode[] {
		return this.templateChildSpecs
			.filter(
				(spec) =>
					name === undefined ||
					name === "*" ||
					spec.name === name ||
					spec.name === "*",
			)
			.map((spec) => {
				const nodeName =
					spec.name === "*" && name !== undefined ? name : spec.name;
				const base =
					this.path === "/" ? `/${nodeName}` : `${this.path}/${nodeName}`;
				return new StaticXPathNode({
					instance: this.instance,
					name: nodeName,
					path: base,
					multiplicity: 0,
					value: spec.value,
					children: spec.children,
					childTemplates: spec.childTemplates,
					templateChildren: spec.templateChildren,
					attributes: spec.attributes,
					attributeTemplates: spec.attributeTemplates,
					parent: this,
				});
			});
	}

	attributes(name?: string): readonly XPathNode[] {
		return Object.entries(this.attributeSpecs)
			.filter(([attributeName]) =>
				name === undefined || name === "*" ? true : attributeName === name,
			)
			.map(
				([attributeName, value]) =>
					new StaticXPathNode({
						instance: this.instance,
						name: attributeName,
						path: `${this.path}/@${attributeName}`,
						multiplicity: 0,
						kind: "attribute",
						value,
						parent: this,
					}),
			);
	}

	templateAttributes(name?: string): readonly XPathNode[] {
		const actual = this.attributes(name);
		if (actual.length > 0) return actual;
		return [...this.attributeTemplates]
			.filter(
				(attributeName) =>
					name === undefined || name === "*" || attributeName === name,
			)
			.map(
				(attributeName) =>
					new StaticXPathNode({
						instance: this.instance,
						name: attributeName,
						path: `${this.path}/@${attributeName}`,
						multiplicity: 0,
						kind: "attribute",
						parent: this,
					}),
			);
	}

	childTemplateNames(): readonly string[] {
		return [...this.childTemplates];
	}

	attributeTemplateNames(): readonly string[] {
		return [...this.attributeTemplates];
	}

	hasChildTemplate(name?: string): boolean {
		if (this.fixedFixtureTemplate)
			return name === undefined || name === "*"
				? this.childTemplates.size > 0
				: this.childTemplates.has(name);
		return (
			(name === undefined || name === "*"
				? this.childTemplates.size > 0
				: this.childTemplates.has("*") || this.childTemplates.has(name)) ||
			this.childSpecs.some(
				(child) => name === undefined || name === "*" || child.name === name,
			) ||
			this.templateChildSpecs.some(
				(child) =>
					name === undefined ||
					name === "*" ||
					child.name === "*" ||
					child.name === name,
			)
		);
	}

	hasAttributeTemplate(name?: string): boolean {
		if (this.fixedFixtureTemplate)
			return name === undefined || name === "*"
				? this.attributeTemplates.size > 0
				: this.attributeTemplates.has(name);
		return (
			(name === undefined || name === "*"
				? this.attributeTemplates.size > 0
				: this.attributeTemplates.has(name)) ||
			Object.keys(this.attributeSpecs).some(
				(attributeName) =>
					name === undefined || name === "*" || attributeName === name,
			)
		);
	}

	isRelevant(): boolean {
		return true;
	}
}

const CASE_ATTRIBUTE_TEMPLATES = [
	"case_id",
	"case_type",
	"owner_id",
	"status",
	"external_id",
	"category",
	"state",
] as const;

/** `index` as Core's casedb spec names it: any identifier, each with its
 * `case_type` and `relationship`. */
const CASE_INDEX_TEMPLATE: ElementSpec = {
	name: "index",
	childTemplates: ["*"],
	templateChildren: [
		{ name: "*", attributeTemplates: ["case_type", "relationship"] },
	],
};

const CASE_ATTACHMENT_TEMPLATE: ElementSpec = {
	name: "attachment",
	childTemplates: ["*"],
};

/**
 * Core's `casedb_instance_structure.xml`, the spec a case-shaped instance's
 * paths are checked against (`CaseDataInstance.hasTemplatePath`): `casedb`
 * by its id, and a `template="case"` source such as `results:inline`. The
 * check reads the spec, never the data, so these paths are valid with no
 * case at all and with cases that lack an `index` or `attachment`.
 */
function caseTemplate(): ElementSpec {
	return {
		name: "case",
		childTemplates: ["*"],
		attributeTemplates: CASE_ATTRIBUTE_TEMPLATES,
		children: [
			{ name: "case_name" },
			{ name: "date_opened" },
			{ name: "last_modified" },
			CASE_INDEX_TEMPLATE,
			CASE_ATTACHMENT_TEMPLATE,
		],
	};
}

function caseElement(
	row: CaseRow,
	indices: readonly CaseIndexRow[],
	propertyTypes: ReadonlyMap<string, CasePropertyDataType>,
): ElementSpec {
	const properties = Object.entries(row.properties).map(
		([name, value]): ElementSpec => ({
			name,
			// CaseChildElement enumerates the stored keys, then calls Case.getProperty.
			// The hyphenated key reads the real ID only when the key exists.
			value:
				name === "case-id"
					? row.case_id
					: normalizeCaseScalarTextValue(
							restoredCasePropertyText(
								restoredLegacyWallClock(row, name, value),
								propertyTypes.get(name),
							),
						),
		}),
	);
	const metadata = (name: keyof typeof RESTORED_CASE_ATTRIBUTE_FALLBACKS) => {
		const key =
			row.properties[name] == null
				? RESTORED_CASE_ATTRIBUTE_FALLBACKS[name]
				: name;
		const value = row.properties[key];
		return value == null
			? {}
			: {
					[name]: normalizeCaseScalarTextValue(
						restoredCasePropertyText(value, propertyTypes.get(key)),
					),
				};
	};
	// Core stores the restored owner under Case.USER_ID_KEY. A later
	// <update><userid> writes that same entry in the device case map.
	const externalId = row.external_id;
	const hasExternalId =
		externalId !== null &&
		(externalId !== "" || row.deviceEmptyExternalId === true);
	const hasLocationId =
		typeof row.location_id === "string" &&
		(row.location_id !== "" || row.deviceEmptyLocationId === true);
	const hasStoredUserId = Object.hasOwn(row.properties, "userid");
	const restoreOwner = row.owner_id || row.modified_by;
	const deviceOwner = normalizeCaseScalarTextValue(
		hasStoredUserId
			? restoredCasePropertyText(
					row.properties.userid,
					propertyTypes.get("userid"),
				)
			: (restoreOwner ?? ""),
	);
	return {
		name: "case",
		invalidCaseOpenedDate: row.deviceInvalidOpenedOn,
		// casedb properties and case-index identifiers are dynamic XML names.
		// Authoring validates them against the Blueprint; runtime absence must
		// still be a valid empty nodeset rather than an invalid path.
		childTemplates: ["*"],
		attributes: {
			case_id: row.case_id,
			case_type: normalizeCaseScalarTextValue(row.case_type),
			owner_id: deviceOwner,
			status: row.status ?? "open",
			...(!hasExternalId
				? {}
				: { external_id: normalizeCaseScalarTextValue(externalId) }),
			...metadata("category"),
			...metadata("state"),
		},
		attributeTemplates: CASE_ATTRIBUTE_TEMPLATES,
		children: [
			{ name: "case_name", value: normalizeCaseScalarTextValue(row.case_name) },
			{
				name: "date_opened",
				value: deviceCaseDate(row.opened_on, row.deviceLocalOpenedOn) ?? "",
			},
			{
				name: "last_modified",
				value: deviceCaseDate(row.modified_on, row.deviceLocalModifiedOn) ?? "",
			},
			...(!hasStoredUserId && restoreOwner != null
				? [{ name: "userid", value: deviceOwner }]
				: []),
			// Core also copies external_id from Case.data into a child element.
			...(!hasExternalId
				? []
				: [
						{
							name: "external_id",
							value: normalizeCaseScalarTextValue(externalId),
						},
					]),
			// The case's own location column, which CommCare HQ's restore
			// writes as a `location_id` element where it holds text
			// (`V2CaseXMLGenerator.add_custom_properties`) and a device's own
			// write keeps as a property of that name (`CaseXmlParser.updateCase`).
			...(hasLocationId
				? [
						{
							name: "location_id",
							value: normalizeCaseScalarTextValue(row.location_id),
						},
					]
				: []),
			...properties,
			...(row.saved_case_properties?.status === undefined
				? []
				: [
						{
							name: "status",
							value: normalizeCaseScalarTextValue(
								row.saved_case_properties.status,
							),
						},
					]),
			{
				...CASE_INDEX_TEMPLATE,
				children: indices.map((index) => ({
					name: index.identifier,
					// Core trims restored index element text, while HQ keeps the
					// exact target identifier and case_id attributes stay exact.
					value: normalizeCaseScalarTextValue(index.ancestor_id),
					attributes: {
						case_type: index.target_case_type,
						relationship: index.relationship,
					},
				})),
			},
			CASE_ATTACHMENT_TEMPLATE,
		],
	};
}

/** Project the selected worker's device-scoped case rows and direct index
 * edges to Core's casedb shape. Both parent and custom authored identifiers
 * come from the tenant-bound case-store snapshot; the client infers none. */
export function caseDatabaseXPathInstance(
	snapshot: CaseDatabaseSnapshot | null,
	caseTypes: readonly CaseType[] = [],
): XPathInstance {
	const rows = snapshot?.rows ?? [];
	const propertyTypesByCaseType = new Map(
		caseTypes.map((caseType) => [
			caseType.name,
			new Map(
				caseType.properties.map((property) => [
					property.name,
					property.data_type ?? "text",
				]),
			),
		]),
	);
	const storedPropertyTypesByCaseType = new Map(
		Object.entries(snapshot?.propertyTypes ?? {}).map(
			([caseType, properties]) => [
				caseType,
				new Map(Object.entries(properties)),
			],
		),
	);
	const propertyTypesFor = (caseType: string) =>
		new Map([
			...(propertyTypesByCaseType.get(normalizeCaseScalarTextValue(caseType)) ??
				[]),
			...(storedPropertyTypesByCaseType.get(caseType) ??
				storedPropertyTypesByCaseType.get(
					normalizeCaseScalarTextValue(caseType),
				) ??
				[]),
		]);
	const indicesByCaseId = new Map<string, CaseIndexRow[]>();
	for (const index of snapshot?.indices ?? []) {
		const current = indicesByCaseId.get(index.case_id) ?? [];
		current.push(index);
		indicesByCaseId.set(index.case_id, current);
	}
	return new CaseXPathInstance("casedb", {
		name: "casedb",
		childTemplates: ["case"],
		templateChildren: [caseTemplate()],
		children: rows.map((row) =>
			caseElement(
				row,
				indicesByCaseId.get(row.case_id) ?? [],
				propertyTypesFor(row.case_type),
			),
		),
	});
}

/**
 * Project the browser/server-shared identity into the session instance.
 *
 * `user/data` holds exactly the keys the worker's device holds: HQ's restore
 * writes a key for each field the project space defines (`''` where the
 * worker has none) and the built-in keys it gives that worker
 * (`user_data.py::UserData.to_dict`, `models.py::get_user_session_data`), and
 * nothing else, so a read of any other key is refused as Core refuses it
 * (`DataInstance.hasTemplatePath`, then `XPathNodeset.unpack`): the place
 * keys of a worker assigned nowhere, and a field nothing declares.
 */
export function commcareSessionXPathInstance(
	session: PreviewSearchSessionValues,
	data: Readonly<Record<string, string>> = {},
	lookupCounts: readonly number[] = [],
): XPathInstance {
	const children = (record: Readonly<Record<string, string | undefined>>) =>
		Object.entries(record).flatMap(([name, value]) =>
			value === undefined ? [] : [{ name, value }],
		);
	return new StaticXPathInstance("commcaresession", {
		name: "session",
		children: [
			{
				name: "context",
				childTemplates: COMMCARE_SESSION_CONTEXT_FIELDS,
				children: COMMCARE_SESSION_CONTEXT_FIELDS.flatMap((name) => {
					const value = session.context[name];
					return value === undefined ? [] : [{ name, value }];
				}),
			},
			{
				name: "user",
				children: [
					{
						name: "data",
						childTemplates: [...PREVIEW_UNKNOWN_WORKER_KEYS],
						children: children(session.user),
					},
				],
			},
			{
				name: "data",
				// Core's session has no template for a result or datum that this
				// opening did not supply. An unpacked read throws while counting
				// its nodes or taking a guarded branch remains valid.
				children: [
					...children(data),
					...lookupCounts.map((count) => ({
						name: CASE_LIST_LOOKUP_COUNT_DATA_NAME,
						value: String(count),
					})),
				],
			},
		],
	});
}

/** A fixture row as a device holds it: Core's `TreeElementParser.parse`
 * keeps each attribute as written and each element's text trimmed as Java's
 * `String.trim` trims it, so a cell HQ serves as ` 007 ` reads `007`. */
function deviceFixtureRow(
	row: ReturnType<typeof workerFixtureRow>,
	template?: ReturnType<LookupFixtureShape["template"]>,
): ElementSpec {
	return {
		...row,
		...(template?.indexed && {
			fixedFixtureTemplate: true,
			childTemplates: template.templateChildren.map((c) => c.name),
		}),
		attributeTemplates: template?.attributeTemplates,
		templateChildren: template?.templateChildren,
		children: row.children.map((child) => ({
			...child,
			...(template?.indexed && { fixedFixtureTemplate: true }),
			attributeTemplates: template?.propertiesByColumn.get(child.name),
			value: javaTrim(child.value),
		})),
	};
}

/** The row context for a fixture-only predicate. Sibling positions are
 * supplied by the ordered filter evaluating the worker's fixture. */
export function deviceLookupRowNode(
	row: ReturnType<typeof workerFixtureRow>,
	template?: ReturnType<LookupFixtureShape["template"]>,
	plain = false,
	indexedFixtureFields?: readonly string[],
) {
	return new StaticXPathInstance("lookup", {
		name: `${row.name}_list`,
		indexedFixtureFields,
		...(plain && { plainFixtureElement: true }),
		children: [deviceFixtureRow(row, template)],
	})
		.root()
		.children()[0]
		.children()[0];
}

/** Use the same device nodes with row bodies reopened from temporary storage.
 * Positions are one-based source ordinals in the worker's traversal order. */
export function stagedLookupXPathInstance(
	id: string,
	table: LookupTableWireNaming,
	positions: readonly number[],
	reopen: (position: number) => LookupFixtureRow,
): XPathInstance {
	const indexed = table.columns
		.filter(({ index }) => index === "indexed")
		.map(({ wireName }) => wireName);
	const shape = new LookupFixtureShape(indexed.length > 0);
	if (indexed.length && positions.length) shape.observe(table, reopen(1));
	const template = shape.template();
	return new StaticXPathInstance(id, {
		name: table.listElementName,
		indexedFixtureFields: indexed,
		plainFixtureElement: table.columns.every(({ index }) => index === undefined)
			? true
			: undefined,
		children: positions.map((position) => ({
			name: table.rowElementName,
			fixtureSourceIndex: position - 1,
			...(template.indexed && {
				fixedFixtureTemplate: true,
				childTemplates: template.templateChildren.map(({ name }) => name),
			}),
			attributeTemplates: template.attributeTemplates,
			templateChildren: template.templateChildren,
			rowContent: () =>
				deviceFixtureRow(workerFixtureRow(table, reopen(position)), template),
		})),
	});
}

/** Each Search expression can ask for a different fixture. Select those
 * tables by name, keeping catalog order and building an aliased table once. */
function requestedLookupTables(
	data: PreviewLookupData,
	required: ReadonlySet<string> | undefined,
) {
	if (!required) return data.naming.tables;
	const indices = new Set<number>();
	for (const id of required) {
		const index = data.tableIndexByInstance.get(id);
		if (index !== undefined) indices.add(index);
	}
	return [...indices]
		.sort((a, b) => a - b)
		.map((index) => data.naming.tables[index]);
}

/** Build every XForm-local lookup instance from the
 * exact lookup snapshot the engine captured at activation.
 *
 * A device parses a lookup table into a plain `TreeElement`
 * (`FixtureXmlParser`), which holds no templates, so Core's path check
 * (`DataInstance.hasTemplatePath`) finds a row step only where a row exists:
 * a table with no rows refuses every read below its list, and `count()` of
 * its rows is 0. The instance therefore declares its rows and nothing more. */
export function lookupXPathInstances(
	data: PreviewLookupData | null,
	options: {
		readonly requiredInstances?: ReadonlySet<string>;
		readonly includeFixtureAliases?: boolean;
		readonly suiteScope?: ReadonlyMap<string, string>;
		readonly fixtureIteration?: PreviewSearchSessionValues["fixtureIteration"];
	} = {},
): ReadonlyMap<string, XPathInstance> {
	if (data === null) return new Map();
	return new Map(
		requestedLookupTables(data, options.requiredInstances).flatMap((table) => {
			const ids = [table.xformInstanceId];
			if (
				options.includeFixtureAliases &&
				table.fixtureId !== table.xformInstanceId
			)
				ids.push(table.fixtureId);
			const requested = options.requiredInstances;
			const names = requested ? ids.filter((id) => requested.has(id)) : ids;
			if (!names.length) return [];
			const suiteScope = options.suiteScope;
			if (
				suiteScope &&
				suiteScope.get(table.fixtureId) !== `jr://fixture/${table.fixtureId}`
			)
				return [];
			const rows = data.rowsByTable.get(table.tableId);
			if (rows === undefined) return [];
			const shape = new LookupFixtureShape(
				table.columns.some((c) => c.index === "indexed"),
			);
			for (const row of rows) shape.observe(table, row);
			const template = shape.template();
			const children = rows.map((row, fixtureSourceIndex) => ({
				...deviceFixtureRow(workerFixtureRow(table, row), template),
				fixtureSourceIndex,
			}));
			const indexedFields = table.columns
				.filter((c) => c.index === "indexed")
				.map((c) => c.wireName);
			const column =
				!fixtureUsesIdSpans(options.fixtureIteration, rows.length) &&
				coveringFixtureColumn(indexedFields);
			const deviceOrder = column
				? orderedFixtureRows(children, (row) =>
						String(row.children?.find((c) => c.name === column)?.value ?? ""),
					)
				: children;
			const create = (instanceId: string) =>
				new StaticXPathInstance(instanceId, {
					name: table.listElementName,
					indexedFixtureFields: indexedFields,
					fixtureIndexOnlyQuery: options.fixtureIteration === "dense-id-spans",
					plainFixtureElement: table.columns.every((c) => c.index === undefined)
						? true
						: undefined,
					children: deviceOrder,
				});
			return names.map((id) => [id, create(id)] as const);
		}),
	);
}

/**
 * The selected-entities instance a several-case datum fills
 * (`org/commcare/data/xml/VirtualInstances.java::buildSelectedValuesInstance`):
 * `<results><value>id</value>…</results>` in selection order, under the
 * datum's own id, which the form declares as the instance id. It is a plain
 * `TreeElement` with no templates, so with nothing selected `count()` of its
 * values is 0 and every value read is refused.
 */
export function selectedCasesXPathInstance(
	datumId: string,
	caseIds: readonly string[],
): XPathInstance {
	return new StaticXPathInstance(datumId, {
		name: SELECTED_ENTITY_ROWS.root,
		children: caseIds.map((caseId) => ({
			name: SELECTED_ENTITY_ROWS.row,
			value: caseId,
		})),
	});
}

const LOCATION_FIXTURE_FIELDS = [
	"name",
	"site_code",
	"external_id",
	"latitude",
	"longitude",
	"location_type",
	"supply_point_id",
] as const;

/**
 * Places by site code, in code-point order. HQ sorts them in SQL
 * (`FlatLocationSerializer._get_fixture_node`: `order_by('site_code')`), and
 * `SQLLocation.site_code` declares no `db_collation`, so its order is the
 * HQ database's default collation, which the deployment sets and Nova cannot
 * read. A site code is lowercase letters, digits, `_` and `-`
 * (`lib/organization/schema.ts::SITE_CODE_PATTERN`). Codes of letters and
 * digits alone sort the same under code point, `C` and the usual libc and
 * ICU collations; codes that differ at a `_` or `-` can sort differently on
 * an HQ database that collates punctuation by language rules.
 */
function bySiteCode(a: LocationFixtureRow, b: LocationFixtureRow): number {
	return a.siteCode < b.siteCode ? -1 : a.siteCode > b.siteCode ? 1 : 0;
}

/**
 * HQ's flat location fixture for one worker
 * (`corehq/apps/locations/fixtures.py::FlatLocationSerializer._get_fixture_node`):
 * `<locations>` with one `<location type id <code>_id…>` per place, ordered
 * by site code ({@link bySiteCode} says where that order can differ), an `@<code>_id` for every level of the organization (the
 * place's own and its ancestors' filled, the rest empty), then `name`,
 * `site_code`, `external_id`, `latitude`, `longitude`, `location_type` (the
 * level's NAME, as `str(LocationType)` prints it), `supply_point_id` and
 * `location_data` with one child per place-information field, empty where
 * the place holds none (`::_fill_in_location_element`, `::_get_metadata_node`).
 *
 * A worker assigned nowhere gets an empty `<locations>`, and on a device that
 * empty list has no `location` step at all. HQ marks the fixture indexed, but
 * `IndexedFixtureXmlParser.processRoot` registers index paths only for a list
 * with an entry, so Formplayer and Android read the flat copy, a plain
 * `TreeElement` with no templates. Core's path check
 * (`DataInstance.hasTemplatePath`) then refuses every read below the list
 * ("not a valid question or value") while `count()` of its places is 0. With
 * places, the indexed fixture's template is its first place, and every place
 * has the same attributes and children, so a place that is not there reads
 * as blank. The instance therefore declares its places and nothing more.
 */
export function locationsXPathInstance(
	rows: readonly LocationFixtureRow[],
	organization: OrganizationCollections,
): XPathInstance {
	const levels = orderedOrganizationLevels(organization);
	const levelByUuid = new Map<string, (typeof levels)[number]>(
		levels.map((level) => [level.uuid, level]),
	);
	const properties = orderedLocationProperties(organization);
	return new StaticXPathInstance(locationsInstance().id, {
		name: LOCATION_ROWS.root,
		children: [...rows].sort(bySiteCode).flatMap((row): ElementSpec[] => {
			const level = levelByUuid.get(row.levelUuid);
			if (level === undefined) return [];
			const text: Record<(typeof LOCATION_FIXTURE_FIELDS)[number], string> = {
				name: row.name,
				site_code: row.siteCode,
				external_id: row.externalId ?? "",
				latitude: locationFixtureCoordinateText(row.latitude),
				longitude: locationFixtureCoordinateText(row.longitude),
				location_type: level.name,
				supply_point_id: "",
			};
			return [
				{
					name: LOCATION_ROWS.row,
					attributes: {
						type: level.code,
						id: row.id,
						...Object.fromEntries(
							levels.map((candidate) => [
								`${candidate.code}_id`,
								/* HQ writes the place's own id, then walks up its parents,
								 * so an ancestor at the same level wins. */
								row.lineage[candidate.uuid] ??
									(candidate.uuid === level.uuid ? row.id : ""),
							]),
						),
					},
					children: [
						...LOCATION_FIXTURE_FIELDS.map((name) => ({
							name,
							value: text[name],
						})),
						{
							name: "location_data",
							children: properties.map((property) => ({
								name: property.slug,
								value: row.values[property.uuid] ?? "",
							})),
						},
					],
				},
			];
		}),
	});
}

/** `json_format_datetime`: UTC, six fraction digits, `Z` (`hqInstantText`). */
function hqDatetimeText(value: string | null): string {
	if (value === null) return "";
	const instant = new Date(value).getTime();
	if (Number.isNaN(instant)) return "";
	const year = new Date(instant).getUTCFullYear();
	return year < 0 || year > 9999 ? "" : hqInstantText(instant);
}

/** `json_format_date` of the UTC instant: its UTC calendar day. */
function hqDateText(value: string | null): string {
	if (value === null) return "";
	const instant = new Date(value);
	if (Number.isNaN(instant.getTime())) return "";
	return instant.toISOString().slice(0, 10);
}

/** A stored custom property as the text HQ's case holds: a `datetime` as
 * `json_format_datetime` of its instant, everything else as the restore
 * prints it. */
function searchResultPropertyText(
	value: JsonValue,
	dataType: CasePropertyDataType | undefined,
): string {
	if (dataType === "datetime" && typeof value === "string") {
		const text = hqDatetimeText(value);
		if (text !== "") return text;
	}
	return normalizeCaseScalarTextValue(
		restoredCasePropertyText(value, dataType),
	);
}

/**
 * The inline search's results instance as HQ builds it
 * (`casexml/apps/case/xml/generator.py::CaseDBXMLGenerator`): `<results>`
 * with one `<case case_id case_type owner_id status>` per case, then
 * `case_name`, `last_modified` (`json_format_datetime`, only when the case
 * has one), `external_id` only when set, `date_opened` (the UTC day of
 * `opened_on`, as text, not a device date), each stored property, and
 * `index` (present only when the case has indices, its children sorted by
 * identifier, `@relationship` written only for an extension). The primary hits come first. Supporting rows carry their actual status
 * and the related-case marker HQ supplies. When the profile enables
 * indexing, Formplayer's CaseSearchHelper loads those results into Core's
 * case storage, which preserves the instance's Results path but exposes
 * case attributes, relation kinds and device dates on the result rows.
 *
 * The suite declares the instance `template="case"`, so Core checks its
 * paths against the casedb spec ({@link caseTemplate}), not its data: every
 * case read is valid with no case found, and a case without indices still
 * reads `index/<identifier>/@case_type` as blank. The spec names no
 * attribute on the list, so HQ's `<results id="case">` id is not readable
 * and is not built.
 */
export function searchResultsXPathInstance(
	rows: readonly SearchResultRow[],
	catalog: readonly CaseType[],
	instanceId: string = INLINE_SEARCH_RESULTS_INSTANCE,
	indexed?: true,
	snapshotTypes?: SearchResultsSnapshot["propertyTypes"],
): XPathInstance {
	const propertyTypes = new Map(
		catalog.map((caseType) => [
			caseType.name,
			new Map(
				caseType.properties.map((property) => [
					property.name,
					property.data_type ?? "text",
				]),
			),
		]),
	);
	return new CaseXPathInstance(instanceId, {
		name: "results",
		childTemplates: ["case"],
		templateChildren: [caseTemplate()],
		children: rows.map((row): ElementSpec => {
			const types = propertyTypes.get(row.case_type);
			const indices = [...row.indices].sort((a, b) =>
				a.identifier < b.identifier ? -1 : a.identifier > b.identifier ? 1 : 0,
			);
			const externalId =
				row.external_id == null
					? ""
					: normalizeCaseScalarTextValue(row.external_id);
			const sourceOwner = row.owner_id ?? "";
			const owner =
				indexed && Object.hasOwn(row.properties, "userid")
					? normalizeCaseScalarTextValue(
							restoredCasePropertyText(
								row.properties.userid,
								types?.get("userid"),
							),
						)
					: sourceOwner;
			const metadata = (
				name: keyof typeof RESTORED_CASE_ATTRIBUTE_FALLBACKS,
			) => {
				const value =
					row.properties[name] ??
					row.properties[RESTORED_CASE_ATTRIBUTE_FALLBACKS[name]];
				return value == null
					? {}
					: { [name]: searchResultPropertyText(value, types?.get(name)) };
			};
			return {
				name: "case",
				childTemplates: ["*"],
				// An unindexed Search supplies a plain TreeElement. Core
				// batches its leading attribute tests in the outer context.
				...(!indexed && { plainFixtureElement: true as const }),
				attributes: {
					case_id: row.case_id,
					case_type: row.case_type,
					owner_id: owner,
					status: row.status ?? "open",
					...(indexed && {
						...(externalId !== "" && { external_id: externalId }),
						...metadata("category"),
						...metadata("state"),
					}),
				},
				attributeTemplates: CASE_ATTRIBUTE_TEMPLATES,
				templateChildren: [CASE_INDEX_TEMPLATE, CASE_ATTACHMENT_TEMPLATE],
				children: [
					{
						name: "case_name",
						value: normalizeCaseScalarTextValue(row.case_name ?? ""),
					},
					...(row.modified_on === null && !indexed
						? []
						: [
								{
									name: "last_modified",
									value: indexed
										? (deviceCaseDate(row.modified_on) ?? "")
										: hqDatetimeText(row.modified_on),
								},
							]),
					...(row.external_id === null || row.external_id === ""
						? []
						: [
								{
									name: "external_id",
									value: externalId,
								},
							]),
					...(row.opened_on === null && !indexed
						? []
						: [
								{
									name: "date_opened",
									value: indexed
										? (deviceCaseDate(row.opened_on) ?? "")
										: hqDateText(row.opened_on),
								},
							]),
					...(indexed && !Object.hasOwn(row.properties, "userid")
						? [{ name: "userid", value: owner }]
						: []),
					...Object.entries(row.properties).map(
						([name, value]): ElementSpec => ({
							name,
							value:
								indexed && name === "case-id"
									? row.case_id
									: searchResultPropertyText(
											value,
											snapshotTypes === undefined
												? types?.get(name)
												: snapshotTypes[row.case_type]?.[name],
										),
						}),
					),
					...(indices.length === 0 && !indexed
						? []
						: [
								{
									...CASE_INDEX_TEMPLATE,
									children: indices.map((index) => ({
										name: index.identifier,
										value: normalizeCaseScalarTextValue(index.ancestor_id),
										attributes: {
											case_type: index.target_case_type,
											...(indexed || index.relationship === "extension"
												? { relationship: index.relationship }
												: {}),
										},
									})),
								},
							]),
					...(indexed ? [CASE_ATTACHMENT_TEMPLATE] : []),
				],
			};
		}),
	});
}

/** A completed query step of a form entry. Menu and attempt identify the source even when two
 * searches use the same prompt names. Only result sets read by the form are materialized. */
export interface CompletedFormSearch {
	readonly menu: Uuid;
	readonly submission: string;
	/** One entry per retained answer, including an explicitly blank field. */
	readonly answers: readonly [string, string][];
	/** The response is a rerun from the Search's starting values
	 * (`SearchResultsSnapshot.fromStart`). */
	readonly fromStart?: true;
	readonly results?: SearchResultsSnapshot;
	/** The server-held completed Search used to construct this frame. */
	readonly resultReceipt?: string;
}

export function formSearchReads(doc: BlueprintDoc, formUuid: Uuid, menu: Uuid) {
	const sources = new Map<
		Uuid,
		{ readsResults: boolean; readsAnswers: boolean }
	>();
	function need(supplier: Uuid) {
		let source = sources.get(supplier);
		if (!source) {
			source = { readsResults: false, readsAnswers: false };
			sources.set(supplier, source);
		}
		return source;
	}
	const loaded = loadedSearchModules(
		entryDatumSupplies(doc, { kind: "form", module: menu, form: formUuid }),
	);
	const lastQuery = loaded.at(-1) ?? menu;
	for (const { expression } of entryExpressionSlots(doc, formUuid)) {
		walkInputRefs(expression, (input) => {
			need(input.supplier ?? menu).readsAnswers = true;
		});
		walkExpressionNodes(expression, (node) => {
			if (node.kind === "cases" && node.source === "search-results")
				need(node.supplier ?? lastQuery).readsResults = true;
		});
	}
	const ordered = new Map<
		Uuid,
		{ readsResults: boolean; readsAnswers: boolean }
	>();
	for (const supplier of [...loaded, ...sources.keys()]) {
		const source = sources.get(supplier);
		if (source) ordered.set(supplier, source);
	}
	return ordered;
}

/** The Searches a form's opening stands on, by the menu that runs each: the
 * ones it reads (`formSearchReads`) and, for the registration its menu offers
 * only after its Search found nothing, that Search, read or not. Only that
 * empty Search offers the form, and no link or entry point opens it. */
export function formOpeningSearches(
	doc: BlueprintDoc,
	formUuid: Uuid,
	menu: Uuid,
) {
	const reads = formSearchReads(doc, formUuid, menu);
	if (
		afterEmptySearchRegistrationFormOf(doc, menu) === formUuid &&
		!reads.has(menu)
	)
		reads.set(menu, { readsResults: false, readsAnswers: false });
	return reads;
}

function entryExpressionSlots(doc: BlueprintDoc, entry: Uuid) {
	const content = formContentUuid(doc, entry);
	const own = formExpressionSlotValues(doc, entry);
	return content === entry
		? own
		: [...own, ...formExpressionSlotValues(doc, content)];
}

/** Whether any path in this expression reads the results of a query. */
function readsSearchResults(expression: Expression): boolean {
	let found = false;
	walkExpressionNodes(expression, (node) => {
		if (node.kind === "cases" && node.source === "search-results") found = true;
	});
	return found;
}

export function formReadsSearchResults(
	doc: BlueprintDoc,
	formUuid: Uuid,
): boolean {
	return entryExpressionSlots(doc, formUuid).some(({ expression }) =>
		readsSearchResults(expression),
	);
}

/** A form can read a persisted score from its restore and a different
 * result-only score from the submitted search. Only the latter needs HQ. */
export function formReadsSearchScore(
	doc: BlueprintDoc,
	formUuid: Uuid,
): boolean {
	return entryExpressionSlots(doc, formUuid).some(({ expression }) => {
		let found = false;
		const scoreIn = (where: Expression) =>
			walkPropertyRefs(where, (ref) => {
				if (ref.property === "commcare_search_score") found = true;
			});
		walkExpressionNodes(expression, (node) => {
			if (node.kind === "cases" && node.source === "search-results")
				for (const condition of node.where) scoreIn(condition);
			if (
				node.kind === "project" &&
				readsSearchResults(node.of) &&
				node.value.kind === "prop" &&
				node.value.property === "commcare_search_score"
			)
				found = true;
		});
		return found;
	});
}

/** One resolver map for a form engine's immutable evaluation world. */
export function secondaryXPathInstances(args: {
	/** The session the device holds: the worker's values and the device's
	 *  (`identity.ts::previewSessionValues`). */
	readonly session: PreviewSearchSessionValues;
	readonly lookupData: PreviewLookupData | null;
	readonly caseDatabase: CaseDatabaseSnapshot | null;
	readonly caseTypes?: readonly CaseType[];
	readonly caseListLookupCounts?: readonly number[];
	readonly sessionData?: Readonly<Record<string, string>>;
	/** The entry's projected Search answers, including present empty fields. */
	readonly searchAnswers?: ReadonlyMap<string, string>;
	readonly searchResultsName?: string;
	readonly searches?: readonly CompletedFormSearch[];
	readonly menus?: BlueprintDoc["modules"];
	/** The entry's several-case selections: datum id → case ids in
	 * selection order. */
	readonly selectedCases?: Readonly<Record<string, readonly string[]>>;
	/** What the entry's search returned, in a search-first module's form. */
	readonly searchResults?: SearchResultsSnapshot;
	readonly searchResultsInstance?: string;
	/** The organization the `locations` fixture's levels and fields come
	 * from; with the device snapshot's places it builds `locations`. */
	readonly organization?: OrganizationCollections;
	/** The current entry and menu declarations for Android companion evaluation.
	 * The selected cases and completed queries come from the session frame. */
	readonly suiteScope?: ReadonlyMap<string, string>;
	readonly includeFixtureAliases?: boolean;
}): ReadonlyMap<string, XPathInstance> {
	const locations = args.caseDatabase?.locations;
	const groups = args.caseDatabase?.workerGroups;
	const ownResults =
		args.searchResultsInstance ?? inlineSearchInstance(args.searchResultsName);
	const ownInputs = `search-input:${ownResults}`;
	const keepsSearchAnswers =
		args.session.keepsSearchAnswersAfterQuery !== false;
	const declared = ({ id, src }: { id: string; src: string }) =>
		args.suiteScope === undefined || args.suiteScope.get(id) === src;
	return new Map<string, XPathInstance>([
		...(declared(sessionInstance())
			? [
					[
						"commcaresession",
						commcareSessionXPathInstance(
							args.session,
							args.sessionData,
							args.caseListLookupCounts,
						),
					] as const,
				]
			: []),
		...(declared(caseDbInstance())
			? [
					[
						"casedb",
						caseDatabaseXPathInstance(args.caseDatabase, args.caseTypes ?? []),
					] as const,
				]
			: []),
		...(groups && declared(GROUPS_INSTANCE)
			? [[GROUPS_INSTANCE.id, workerGroupsXPathInstance(groups)] as const]
			: []),
		...lookupXPathInstances(args.lookupData, {
			fixtureIteration: args.session.fixtureIteration,
			suiteScope: args.suiteScope,
			includeFixtureAliases: args.includeFixtureAliases,
		}),
		...(args.searchAnswers === undefined || !keepsSearchAnswers
			? []
			: [
					[
						ownInputs,
						searchInputXPathInstance(args.searchAnswers, ownInputs),
					] as const,
				]),
		...Object.entries(args.selectedCases ?? {}).map(
			([datumId, caseIds]) =>
				[datumId, selectedCasesXPathInstance(datumId, caseIds)] as const,
		),
		...(args.searchResults === undefined
			? []
			: [
					[
						ownResults,
						searchResultsXPathInstance(
							args.searchResults.rows,
							args.caseTypes ?? [],
							ownResults,
							args.searchResults.indexed,
							args.searchResults.propertyTypes,
						),
					] as const,
				]),
		...(args.searches ?? []).flatMap((search): [string, XPathInstance][] => {
			const menu = args.menus?.[search.menu];
			if (!menu) return [];
			const result = inlineSearchInstance(menu.searchResultsName);
			const answers = `search-input:${result}`;
			const instances: [string, XPathInstance][] = keepsSearchAnswers
				? [
						[
							answers,
							searchInputXPathInstance(new Map(search.answers), answers),
						],
					]
				: [];
			if (search.results !== undefined)
				instances.push([
					result,
					searchResultsXPathInstance(
						search.results.rows,
						args.caseTypes ?? [],
						result,
						search.results.indexed,
						search.results.propertyTypes,
					),
				]);
			return instances;
		}),
		...(locations === undefined ||
		args.organization === undefined ||
		!declared(locationsInstance())
			? []
			: [
					[
						"locations",
						locationsXPathInstance(locations, args.organization),
					] as const,
				]),
	]);
}

/** The inline search's answers instance, `search-input:results:inline`. */
export const INLINE_SEARCH_INPUT_INSTANCE_ID = "search-input:results:inline";

/** The Search screen's answers instance, `search-input:<datum id>` over the
 * query datum the suite names `results`. */
export const SEARCH_INPUT_INSTANCE_ID = "search-input:results";

/**
 * The device's search-input instance
 * (`org/commcare/data/xml/VirtualInstances.java::buildSearchInputInstance`):
 * `<input><field name="<prompt>">value</field>…</input>`, one field per
 * answered prompt. A no-matches form's search reads print as
 * `instance('search-input:results:inline')/input/field[@name='<name>']`, and
 * the Search screen's as `instance('search-input:results')/…`, so the same
 * path resolves here. Only answered prompts have a field
 * (`RemoteQuerySessionManager.getUserQueryValues(false)`). Android clears
 * with null and Web Apps omits a cleared widget. A blank default when the
 * screen opens or an explicit Web Apps "Search for blank" supplies an empty
 * string instead. A check can count that node (`query.js::encodeValue`).
 *
 * Core's instance has no templates, so when NO prompt was answered it
 * refuses every `field` read, and so does this one. Nova prints each prompt
 * read guarded by the answers' count
 * (`lib/commcare/xpath/wire/fromExpression.ts`, `guardValue`), which reads
 * blank here as on a device.
 */
export function searchInputXPathInstance(
	answers: ReadonlyMap<string, string>,
	instanceId: string = INLINE_SEARCH_INPUT_INSTANCE_ID,
): XPathInstance {
	return new StaticXPathInstance(instanceId, {
		name: SEARCH_INPUT_ROWS.root,
		children: orderSearchAnswers([...answers]).map(([name, value]) => ({
			name: SEARCH_INPUT_ROWS.row,
			value,
			attributes: { name },
		})),
	});
}

/**
 * The instances the Search screen evaluates over, as the device's query
 * screen holds them
 * (`org/commcare/session/RemoteQuerySessionManager.java::getEvaluationContextWithUserInputInstance`):
 * the session with the datums chosen so far, the answers as
 * `search-input:results` and under the legacy id `search-input` too, and every
 * lookup table under its suite fixture id.
 */
export function searchScreenXPathInstances(args: {
	/** When the query has already been printed, avoid constructing
	 * restored data trees the expression cannot read. */
	readonly requiredInstances?: ReadonlySet<string>;
	readonly session: PreviewSearchSessionValues;
	readonly answers: ReadonlyMap<string, string>;
	readonly lookupData?: PreviewLookupData;
	readonly sessionData?: Readonly<Record<string, string>>;
	readonly caseDatabase?: CaseDatabaseSnapshot;
	readonly caseTypes?: readonly CaseType[];
	readonly organization?: OrganizationCollections;
}): ReadonlyMap<string, XPathInstance> {
	const needs = (id: string) => args.requiredInstances?.has(id) ?? true;
	const locations = needs("locations")
		? args.caseDatabase?.locations
		: undefined;
	const groups = needs(GROUPS_INSTANCE.id)
		? args.caseDatabase?.workerGroups
		: undefined;
	const searchAnswers = searchInputXPathInstance(
		args.answers,
		SEARCH_INPUT_INSTANCE_ID,
	);
	return new Map<string, XPathInstance>([
		[
			"commcaresession",
			commcareSessionXPathInstance(args.session, args.sessionData),
		],
		[SEARCH_INPUT_INSTANCE_ID, searchAnswers],
		["search-input", searchAnswers],
		...(args.caseDatabase === undefined || !needs("casedb")
			? []
			: [
					[
						"casedb",
						caseDatabaseXPathInstance(args.caseDatabase, args.caseTypes),
					] as const,
				]),
		...(groups === undefined
			? []
			: [[GROUPS_INSTANCE.id, workerGroupsXPathInstance(groups)] as const]),
		...(locations === undefined || args.organization === undefined
			? []
			: [
					[
						"locations",
						locationsXPathInstance(locations, args.organization),
					] as const,
				]),
		...lookupXPathInstances(args.lookupData ?? null, {
			requiredInstances: args.requiredInstances,
			fixtureIteration: args.session.fixtureIteration,
			includeFixtureAliases: true,
		}),
	]);
}

/** Locate one concrete main-instance node for `.` / `current()` context. */
export function xpathNodeAtPath(
	instance: XPathInstance,
	path: string,
): XPathNode | undefined {
	const visit = (node: XPathNode): XPathNode | undefined => {
		if (node.path === path) return node;
		for (const child of node.children()) {
			const found = visit(child);
			if (found !== undefined) return found;
		}
		return undefined;
	};
	return visit(instance.root());
}

export function workerGroupsXPathInstance(
	groups: NonNullable<CaseDatabaseSnapshot["workerGroups"]>,
): XPathInstance {
	return new StaticXPathInstance(GROUPS_INSTANCE.id, {
		name: "groups",
		children: groups.map((group) => ({
			name: "group",
			attributes: { id: group.id },
			// A device reads each text trimmed (Core's `TreeElementParser.parse`).
			children: [
				{ name: "name", value: javaTrim(group.name) },
				...(group.details.length
					? [
							{
								name: "group_data",
								children: group.details.map((detail) => ({
									name: "data",
									attributes: { key: detail.key },
									value: javaTrim(detail.value),
								})),
							},
						]
					: []),
			],
		})),
	});
}
