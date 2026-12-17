/**
 * The two readings a change made in CommCare HQ is the difference of.
 *
 * Contract (`readings.ts::makeHqChangeReadings`): the base reading reads the
 * baseline as it is stored, the reading now reads CommCare HQ's app now, and
 * both shares inputs and tracks case-key membership for the incoming version; an
 * app CommCare HQ serves again unchanged reads as one document on both sides,
 * whatever order its maps hold their keys in; each side's media index answers
 * a path by its standing (Nova's own file where the reference publishes it and
 * CommCare HQ still holds it, CommCare HQ's file where it replaced it, and the
 * file each source's own map names elsewhere); and a base reading that is an account is
 * `base-needs-project-data` where it reads a table, a column or a level the
 * Project's data no longer has, or the Project's data it reads has a finding of
 * its own, and `base-unreadable` otherwise.
 *
 * Plausible failure: a reading that depends on the order CommCare HQ serves a
 * map's keys in while the stored baseline holds them sorted, so a save that
 * changed nothing reads as a change; Nova's own upload, which a baseline's map
 * lags, reading as a file a person replaced; a file CommCare HQ no longer
 * serves reading as one the base names; or a lookup table the Project no
 * longer holds, a column renamed since the publish or a level CommCare HQ
 * removed reading as Nova's defect.
 */

import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	hasEffectiveSearch,
	NOVA_OWNED_DERIVED_PROFILE_PROPERTY_KEYS,
} from "@/lib/commcare/derivedProfile";
import {
	type HqAppSource,
	type HqMediaType,
	parseHqAppSource,
} from "@/lib/commcare/hq/appSource";
import type { HqLocationType } from "@/lib/commcare/hq/locations";
import { LOCATION_LEVELS } from "@/lib/commcare/locations/__tests__/locationOwnerFixture";
import { readHqApp } from "@/lib/commcare/reader";
import { retainedSourceBody } from "@/lib/commcare/reader/__tests__/readerInput";
import { levelsAsPublished } from "@/lib/commcare/reader/worldEntities";
import {
	DERIVED_WIRE_IDENTITY,
	targetWireIdentity,
} from "@/lib/commcare/wireIdentity";
import {
	type BlueprintDoc,
	type BlueprintDocShape,
	isOrdinaryCaseSearchConfig,
	NEW_APP_SETTINGS,
} from "@/lib/domain";
import {
	count,
	eq,
	gt,
	ifExpr,
	literal,
	now,
	qualifiedLiteral,
	term,
} from "@/lib/domain/expression";
import type { LookupColumnId, LookupTableId } from "@/lib/domain/lookupIds";
import { idMappingColumn, projectSearchOf } from "@/lib/domain/modules";
import { asMediaAssetId } from "@/lib/domain/multimedia";
import { proseText } from "@/lib/domain/prose";
import type {
	LookupFixtureDataSnapshot,
	LookupRevision,
} from "@/lib/lookup/types";
import { projectSpaceAdvisoryUse } from "@/lib/publish/projectSpaceCompatibility";
import type { HqMediaPath, HqMediaStanding } from "../../hqMedia";
import { normalizeHqAppSource } from "../../hqSourceBaseline";
import { hqImportApplication } from "../../importApplication";
import {
	lookupCatalog,
	NOVA_DOMAIN,
	NOVA_ORIGIN,
	readBackInput,
	servedExport,
} from "../../reading/__tests__/novaReading";
import { provisionalReadingMediaId } from "../../reading/mediaIds";
import type { ReadingProjectData } from "../../reading/projectData";
import {
	type ReadingMediaPlan,
	readingMediaFindings,
} from "../../reading/projectData/media";
import { readBackDifferences } from "../../reading/readBack";
import { EMPTY_TARGET_IDENTITY } from "../../targetIdentity";
import { alignedFromSource } from "../baselineSource";
import { planFromDocuments, stillLowersCoreComparison } from "../plan";
import {
	type HqChangeReadingsInput,
	makeHqChangeReadings,
	planChangeReadingMedia,
} from "../readings";

const APP_ID = "readings-app";
const TABLE = "018f0000-0000-7000-8000-0000000000a1" as LookupTableId;
const VALUE = "018f0000-0000-7000-8000-0000000000b1" as LookupColumnId;

/** A clinic whose registration saves three properties out of code-unit order. */
function clinic(options: { readonly readsTable?: boolean } = {}): BlueprintDoc {
	return buildDoc({
		appId: APP_ID,
		appName: "Clinic",
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "zeta", label: "Zeta" },
					{ name: "alpha", label: "Alpha" },
					{ name: "mid", label: "Mid" },
				],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				forms: [
					{
						name: "Register",
						type: "registration",
						fields: [
							f({
								kind: "text",
								id: "name",
								label: "Name",
								caseWrite: { caseType: "patient", property: "case_name" },
							}),
							...["zeta", "alpha", "mid"].map((property) =>
								f({
									kind: "text",
									id: property,
									label: property,
									caseWrite: { caseType: "patient", property },
								}),
							),
							...(options.readsTable === true
								? [
										f({
											kind: "single_select",
											id: "status",
											label: proseText("Status"),
											optionsSource: {
												kind: "lookup",
												tableId: TABLE,
												valueColumnId: VALUE,
												labelColumnId: VALUE,
											},
										}),
									]
								: []),
						],
					},
				],
			},
		],
	});
}

/** The Project's data of a reading that met no lookup table and read no place. */
function noProjectData(): ReadingProjectData {
	return {
		lookups: { table: () => undefined, definitions: new Map() },
		organization: { levelCodes: [], levels: [] },
		placesRead: false,
		placesUnread: null,
		gathered: {
			origin: { server: "india", domain: NOVA_DOMAIN },
			appId: APP_ID,
			readingId: "readings-reading",
			tablesReadAt: new Date("2026-11-01T00:00:00Z"),
			tables: [],
			project: {
				projectId: "project-1",
				projectRevision: "0" as LookupRevision,
				rowsByTable: {},
				apps: {},
				siblings: [],
				mayAdminister: true,
			},
			hqTags: [],
			hqLevels: [],
			hqPlaces: [],
		},
	};
}

/** The Project's table of statuses, its one column under `wireName`. */
function statuses(wireName: string): LookupFixtureDataSnapshot {
	return {
		projectId: "project-1",
		projectRevision: "1" as LookupRevision,
		definitions: [
			{
				id: TABLE,
				name: "Statuses",
				tag: "statuses",
				definitionRevision: "1" as LookupRevision,
				columns: [{ id: VALUE, wireName, label: "Value", dataType: "text" }],
			},
		],
		rowsByTable: new Map(),
	} as never;
}

/** The Project's data of a reading told `lookup`'s tables, each listed in CommCare HQ. */
function withTable(lookup: LookupFixtureDataSnapshot): ReadingProjectData {
	const data = noProjectData();
	return {
		...data,
		lookups: lookupCatalog(lookup),
		gathered: {
			...data.gathered,
			hqTags: lookup.definitions.map((table) => table.tag),
		},
	};
}

/** The Project's data of a reading told CommCare HQ's `levels`, with no place. */
function withLevels(levels: readonly HqLocationType[]): ReadingProjectData {
	const data = noProjectData();
	return {
		...data,
		organization: { levelCodes: levels.map((level) => level.code), levels },
		gathered: { ...data.gathered, hqLevels: levels },
	};
}

/** A clinic whose visit form counts the places at the level `clinic`. */
function placesReader(): BlueprintDoc {
	const clinicLevel = LOCATION_LEVELS[2];
	const doc = editDoc(
		buildDoc({
			appId: APP_ID,
			appName: "Clinic",
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Visit",
							type: "survey",
							fields: [
								f({
									kind: "hidden",
									id: "clinics",
									calculate: count({
										kind: "locations",
										where: [
											eq(
												term({ kind: "location-field", field: "type" }),
												term({
													kind: "location-level",
													levelUuid: clinicLevel.uuid,
												}),
											),
										],
									}),
								}),
							],
						},
					],
				},
			],
		}),
		(doc) => {
			doc.organizationLevels = Object.fromEntries(
				LOCATION_LEVELS.map((level) => [level.uuid, level]),
			);
			doc.organizationLevelOrder = LOCATION_LEVELS.map((level) => level.uuid);
		},
	);
	return doc;
}

function parsed(body: Record<string, unknown>): HqAppSource {
	const one = parseHqAppSource(body, { admit: "any" });
	if (one.kind !== "source") throw new Error("The body is no app source.");
	return one.source;
}

/** The value a baseline of `body` stores, parsed back as `readAppBaseline` parses it. */
function storedBaseline(body: Record<string, unknown>): unknown {
	const normalized = normalizeHqAppSource(body);
	if ("malformed" in normalized)
		throw new Error(`The body does not normalize: ${normalized.malformed}`);
	return JSON.parse(normalized.text);
}

function readingsOf(
	doc: BlueprintDoc,
	base: Record<string, unknown>,
	now: Record<string, unknown>,
	options: {
		readonly published?: readonly HqMediaPath[];
		readonly media?: HqChangeReadingsInput["media"];
		readonly data?: ReadingProjectData;
		readonly targetIdentity?: HqChangeReadingsInput["targetIdentity"];
		readonly hasInstantComparisonWarning?: boolean;
		readonly advancedCaseSearchApplied?: boolean;
		/** The profile custom properties the baseline's publish wrote or removed; by default
		 *  what Nova's publish of `doc` records where the project space applies
		 *  `CUSTOM_PROPERTIES`, which writes the Search indexing key for an app with Search. */
		readonly customProperties?: readonly string[];
	} = {},
) {
	const source = parsed(now);
	return makeHqChangeReadings({
		appId: doc.appId,
		target: { origin: NOVA_ORIGIN, domain: NOVA_DOMAIN },
		baselineSource: storedBaseline(base),
		hasInstantComparisonWarning: options.hasInstantComparisonWarning,
		baselineCustomProperties:
			options.customProperties ??
			(hasEffectiveSearch(doc)
				? [...NOVA_OWNED_DERIVED_PROFILE_PROPERTY_KEYS]
				: []),
		now: { source, modules: alignedFromSource(source) },
		data: options.data ?? noProjectData(),
		advancedCaseSearchApplied: options.advancedCaseSearchApplied,
		reference: {
			kind: "ok",
			doc,
			identityDoc: doc,
			renamesSince: [],
			actors: [],
		},
		targetIdentity: options.targetIdentity ?? EMPTY_TARGET_IDENTITY,
		media: options.media ?? {
			published: options.published ?? [],
			base: null,
			now: null,
		},
	});
}

/** The properties the registration's own operation writes, in order. */
function writtenProperties(doc: BlueprintDoc): readonly string[] {
	const form = Object.values(doc.forms).find(
		(one) => one.type === "registration",
	);
	const own = form?.caseOperations?.find((one) => one.action === "own");
	return (own?.writes ?? []).map((write) => write.property);
}

describe("both readings of one app", () => {
	it.each(["sort", "mapping", "mixed sorts"] as const)(
		"keeps adopted rules and their comparison notice across HQ saves (%s)",
		async (slot) => {
			const before = clinic();
			const condition = {
				...gt(now(), qualifiedLiteral("2020-01-01T00:00:00.000Z", "datetime")),
				heldCoreComparison: true as const,
			};
			const list = caseListConfig([{ field: "zeta", header: "Status" }]);
			if (slot !== "mapping") {
				list.calculatedSorts = [
					{
						uuid: testUuid("priority"),
						expression: ifExpr(condition, term(literal(0)), term(literal(1))),
						direction: "asc",
						priority: 0,
						label: "Earlier visits",
					},
				];
				if (slot === "mixed sorts")
					list.calculatedSorts.push({
						uuid: testUuid("independent"),
						expression: ifExpr(condition, term(literal(2)), term(literal(3))),
						direction: "asc",
						priority: 1,
						label: "Status order",
					});
			} else {
				list.columns[0] = {
					...idMappingColumn(list.columns[0].uuid, "zeta", "Status", [
						{ uuid: testUuid("late"), when: condition, label: "Late" },
					]),
					behavior: "first-match",
				};
			}
			const source = produce(before, (doc) => {
				doc.modules[doc.moduleOrder[0]].caseListConfig = list;
			});
			const served = servedExport(source);
			// The bare source minted the new rule's identity. The former
			// reader then kept a comparison that prints under a different key.
			const initial = readHqApp(await readBackInput(before, served));
			if (initial.kind !== "read")
				throw new Error(JSON.stringify(initial.findings));
			const ruleOf = (doc: BlueprintDocShape, index = 0) => {
				const config = doc.modules[doc.moduleOrder[0]].caseListConfig;
				const sort = config?.calculatedSorts?.[index];
				if (sort?.expression.kind === "if")
					return { uuid: sort.uuid, test: sort.expression.cond };
				const column = config?.columns[0];
				const row =
					column?.kind === "id-mapping" ? column.mapping[0] : undefined;
				if (!row?.when || !row.uuid) throw new Error("Missing rule.");
				return { uuid: row.uuid, test: row.when };
			};
			const prior = produce(initial.draft.doc, (draft) => {
				for (const index of slot === "mixed sorts" ? [0, 1] : [0]) {
					const { test } = ruleOf(draft, index);
					if (test.kind !== "gt" || !test.heldCoreComparison)
						throw new Error("The source must hold a bare comparison.");
					delete test.heldCoreComparison;
				}
			});
			const firstSave =
				slot === "mixed sorts"
					? servedExport(
							produce(source, (draft) => {
								const sorts =
									draft.modules[draft.moduleOrder[0]].caseListConfig
										?.calculatedSorts;
								if (!sorts) throw new Error("Missing calculations.");
								sorts.push({
									...sorts[0],
									uuid: testUuid("later"),
									direction: "desc",
									priority: 2,
									label: "Later visits",
								});
							}),
						).body
					: { ...served.body, name: "Renamed clinic" };
			const options = { hasInstantComparisonWarning: true };
			const made = readingsOf(prior, served.body, firstSave, options);
			if (made.kind !== "readings" || made.readings.now.kind !== "read")
				throw new Error("Both readings must hold the existing list.");
			const base = made.readings.base.draft.doc;
			const incoming = made.readings.now.draft.doc;
			for (const read of [base, incoming]) {
				expect(ruleOf(read).uuid).toBe(ruleOf(prior).uuid);
				expect(ruleOf(read).test).toMatchObject({ heldCoreComparison: true });
			}
			const plan = planFromDocuments({
				base,
				theirs: incoming,
				ref: prior,
				now: prior,
				renamesSince: [],
			});
			if (plan.kind !== "changes") throw new Error(JSON.stringify(plan));
			expect(ruleOf(plan.target)).toEqual(ruleOf(prior));
			expect(
				stillLowersCoreComparison(base, prior, incoming, plan.target),
			).toBe(true);
			if (slot !== "mixed sorts") return;
			// Only the newly added copy keeps the bare comparison. In the
			// adopted revision both copies are first by their own spelling.
			const adopted = plan.target;
			expect(ruleOf(adopted, 1)).toEqual(ruleOf(prior, 1));
			expect(ruleOf(adopted, 2).test).toMatchObject({
				heldCoreComparison: true,
			});
			const ids = (doc: BlueprintDoc) =>
				[0, 1, 2].map((index) => ruleOf(doc, index).uuid);
			expect(new Set(ids(adopted)).size).toBe(3);
			const next = readingsOf(
				adopted,
				firstSave,
				{ ...firstSave, name: "Renamed clinic" },
				options,
			);
			if (next.kind !== "readings" || next.readings.now.kind !== "read")
				throw new Error("Both readings must hold the new rule.");
			const saved = next.readings.base.draft.doc;
			const renamed = next.readings.now.draft.doc;
			expect(ids(saved)).toEqual(ids(adopted));
			expect(ids(renamed)).toEqual(ids(adopted));
			const second = planFromDocuments({
				base: saved,
				theirs: renamed,
				ref: adopted,
				now: adopted,
				renamesSince: [],
			});
			if (second.kind !== "changes") throw new Error(JSON.stringify(second));
			expect(ids(second.target)).toEqual(ids(adopted));
			expect(
				stillLowersCoreComparison(saved, adopted, renamed, second.target),
			).toBe(true);

			// With only one occurrence in the baseline its bare key still
			// has an owner. Don't take it or discard the independent match.
			const fewer = readingsOf(adopted, served.body, served.body, options);
			if (fewer.kind !== "readings" || fewer.readings.now.kind !== "read")
				throw new Error("Both readings must hold the original pair.");
			for (const read of [fewer.readings.base, fewer.readings.now]) {
				expect(ruleOf(read.draft.doc).uuid).toBe(ruleOf(adopted, 2).uuid);
				expect(ruleOf(read.draft.doc, 1).uuid).toBe(ruleOf(adopted, 1).uuid);
			}
		},
	);

	it.each([false, true])(
		"reviews a project Search setting change without an app source change (now enabled: %s)",
		(enabled) => {
			const [on, off] = [true, "inactive"] as const;
			const doc = buildDoc({
				appId: APP_ID,
				appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
				caseTypes: [
					{ name: "patient", properties: [] },
					{ name: "clinic", properties: [] },
				],
				modules: (["patient", "clinic"] as const).map((caseType) => ({
					name: caseType === "patient" ? "Patients" : "Clinics",
					caseType,
					forms: [
						{
							name: "Record a visit",
							type: "followup" as const,
							fields: [f({ kind: "text", id: "notes", label: "Notes" })],
						},
					],
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						...(caseType === "patient" && {
							additionalCaseTypes: ["clinic"],
							searchInputs: [
								{
									uuid: testUuid("Search question"),
									kind: "simple" as const,
									name: "name",
									label: "Name",
									type: "text" as const,
									property: "case_name",
								},
							],
						}),
					},
					...(caseType === "patient" && {
						caseSearchConfig: {
							searchOnClear: enabled ? off : on,
							...(enabled && { resultRecordTypes: "primary-only" as const }),
						},
					}),
				})),
			});
			const { body } = servedExport(doc);
			const made = readingsOf(doc, body, body, {
				advancedCaseSearchApplied: enabled,
			});
			if (made.kind !== "readings") throw new Error(made.reason);
			const { base, now } = made.readings;
			if (now.kind !== "read") throw new Error(JSON.stringify(now.findings));
			const settings = (draft: BlueprintDoc) => {
				const config = draft.modules[draft.moduleOrder[0]].caseSearchConfig;
				if (!isOrdinaryCaseSearchConfig(config))
					throw new Error("The mixed case list lost its Search settings.");
				return config;
			};
			expect(settings(base.draft.doc)).toMatchObject({
				searchOnClear: enabled ? off : on,
			});
			expect(settings(now.draft.doc)).toMatchObject({
				searchOnClear: enabled ? on : off,
			});
			expect(settings(base.draft.doc)?.resultRecordTypes).toBe(
				enabled ? "primary-only" : undefined,
			);
			expect(settings(now.draft.doc)?.resultRecordTypes).toBe(
				enabled ? undefined : "primary-only",
			);
		},
	);

	it("read a served app beside its stored baseline as one document, its writes out of code-unit order", () => {
		const doc = clinic();
		const { body } = servedExport(doc);
		const made = readingsOf(doc, body, body);
		if (made.kind !== "readings") throw new Error(`No base: ${made.reason}`);
		const { base, now } = made.readings;
		if (now.kind !== "read") throw new Error("The reading now is an account.");
		// The served map holds the writes in Nova's order, and the stored text in code-unit order.
		expect(writtenProperties(doc)).toEqual(["zeta", "alpha", "mid"]);
		expect(
			readBackDifferences(base.draft.doc, {
				doc: now.draft.doc,
				choices: null,
			}),
		).toEqual([]);
	});

	it.each([
		{
			label: "continues a shared search when both menus move",
			before: [17, 17],
			after: [22, 22],
			owners: ["first", "first"],
		},
		{
			label: "keeps the original search when its menus split",
			before: [17, 17],
			after: [17, 22],
			owners: ["first", "new"],
		},
		{
			label: "converges on the search already at the destination ID",
			before: [17, 35],
			after: [35, 35],
			owners: ["second", "second"],
		},
		{
			label: "gives two converging menus a new search at a new ID",
			before: [17, 35],
			after: [22, 22],
			owners: ["new", "new"],
		},
	])(
		"$label even when a contributor has chosen an unpublished ID",
		({ before, after, owners }) => {
			const first = testUuid("directory first");
			const second = testUuid("directory second");
			const menus = before.map((id, index) => ({
				name: `Visit ${index}`,
				caseType: "visit",
				forms: [
					{
						name: "Register",
						type: "registration" as const,
						fields: [
							f({
								kind: "text",
								id: "name",
								caseWrite: { caseType: "visit", property: "case_name" },
							}),
						],
					},
				],
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Visit" },
				]),
				caseSearchConfig: {
					projectSearch: {
						searchUuid: id === 17 ? first : second,
						defaults: [
							{
								uuid: testUuid(`region ${index}`),
								name: "region",
								value: term(literal("north")),
							},
						],
					},
				},
			}));
			const doc = buildDoc({
				appId: APP_ID,
				modules: menus,
				appSettings: {
					...NEW_APP_SETTINGS,
					projectSearches: {
						[first]: { name: "Outreach" },
						...(before.includes(35) && { [second]: { name: "Outreach" } }),
					},
				},
			});
			const issued = [
				{ searchUuid: first, endpointId: 17 },
				...(before.includes(35)
					? [{ searchUuid: second, endpointId: 35 }]
					: []),
			];
			const { body } = servedExport(doc, {
				identity: targetWireIdentity([], [], issued),
			});
			const now = structuredClone(body);
			const native = now.modules as {
				search_config: { case_search_endpoint_id: number };
			}[];
			native.forEach((module, index) => {
				module.search_config.case_search_endpoint_id = after[index];
			});
			const made = readingsOf(doc, body, now, {
				targetIdentity: {
					...EMPTY_TARGET_IDENTITY,
					projectSearches: issued.map((row) => ({
						...row,
						endpointId: row.endpointId + 100,
					})),
				},
			});
			if (made.kind !== "readings")
				throw new Error(`No baseline: ${made.reason}`);
			const changed = made.readings.now;
			if (changed.kind !== "read")
				throw new Error(JSON.stringify(changed.findings));
			const identities = changed.draft.doc.moduleOrder.map(
				(uuid) => projectSearchOf(changed.draft.doc.modules[uuid])?.searchUuid,
			);
			for (const [index, expected] of owners.entries()) {
				if (expected === "new") {
					expect(identities[index]).toBeDefined();
					expect([first, second]).not.toContain(identities[index]);
				} else
					expect(identities[index]).toBe(expected === "first" ? first : second);
			}
			expect(identities[0] === identities[1]).toBe(after[0] === after[1]);
			expect(changed.draft.identities.projectSearches).toEqual(
				expect.arrayContaining(
					after.map((endpointId, index) => ({
						searchUuid: identities[index],
						endpointId,
					})),
				),
			);
		},
	);

	it("share every input but the source, its menus and the media index", () => {
		const doc = clinic();
		const { body } = servedExport(doc);
		const made = readingsOf(doc, body, body);
		if (made.kind !== "readings") throw new Error(`No base: ${made.reason}`);
		const { base, now } = made.readings.inputs;
		const {
			source: _baseSource,
			modules: _baseModules,
			media: _baseMedia,
			knownKeyedCaseMembership: originalMembership,
			knownKeyedCaseAnchors: originalAnchors,
			knownSharedCaseKeys: originalSharedKeys,
			...baseShared
		} = base;
		const {
			source: _nowSource,
			modules: _nowModules,
			media: _nowMedia,
			knownKeyedCaseMembership,
			knownKeyedCaseAnchors,
			knownSharedCaseKeys,
			...nowShared
		} = now;
		expect(originalMembership).toBeUndefined();
		expect(knownKeyedCaseMembership).toEqual(new Map());
		expect(knownKeyedCaseAnchors).toEqual(originalAnchors);
		expect(knownSharedCaseKeys).toEqual(originalSharedKeys);
		expect(Object.keys(nowShared).sort()).toEqual(
			Object.keys(baseShared).sort(),
		);
		for (const key of Object.keys(baseShared) as (keyof typeof baseShared)[])
			expect(nowShared[key], key).toBe(baseShared[key]);
		// One resolver serves both, since a reading keeps what it claims to itself.
		expect(Object.keys(baseShared)).toContain("resolver");
		expect(base.held).toBeDefined();
	});
});

// ── The media index of each side ─────────────────────────────────────

const ASSET = asMediaAssetId("018f0000-0000-7000-8000-0000000000d1");
const PATHS = {
	recorded: "commcare/image/recorded.png",
	absent: "commcare/image/absent.png",
	replaced: "commcare/image/replaced.png",
	other: "commcare/image/other.png",
	gone: "commcare/image/gone.png",
	none: "commcare/image/none.png",
} as const;
const JR = (path: string) => `jr://file/${path}`;

function published(
	wirePath: string,
	standing: HqMediaStanding,
	id: string | null,
): HqMediaPath {
	return {
		wirePath,
		assetId: ASSET,
		contentHash: "a".repeat(64),
		kind: "image",
		hq: id === null ? null : { mediaType: "CommCareImage", multimediaId: id },
		standing,
	};
}

/** A `multimedia_map` holding each `[path, id]` as an image. */
function mediaMap(
	entries: readonly (readonly [string, string])[],
): Record<string, unknown> {
	return Object.fromEntries(
		entries.map(([path, id]) => [
			JR(path),
			{ multimedia_id: id, media_type: "CommCareImage" },
		]),
	);
}

/** A plan of the files a source names, each `missing` where `missing` names it. */
function plan(missing: readonly string[]): ReadingMediaPlan {
	return {
		files: [],
		verdicts: Object.fromEntries(
			missing.map((id) => [`CommCareImage/${id}`, { kind: "missing" }]),
		),
		staged: new Map(),
		published: {},
	};
}

describe("each reading's media index", () => {
	const doc = clinic();
	const served = servedExport(doc).body;
	const base = {
		...served,
		multimedia_map: mediaMap([
			[PATHS.recorded, "rec-1"],
			[PATHS.replaced, "rep-1"],
			[PATHS.other, "oth-1"],
			[PATHS.gone, "gon-1"],
		]),
	};
	const now = {
		...served,
		multimedia_map: mediaMap([
			[PATHS.recorded, "rec-1"],
			[PATHS.replaced, "rep-2"],
			[PATHS.other, "oth-2"],
			[PATHS.gone, "gon-2"],
		]),
	};
	const made = readingsOf(doc, base, now, {
		media: {
			published: [
				published(PATHS.recorded, "recorded", "rec-1"),
				published(PATHS.absent, "absent", null),
				published(PATHS.replaced, "replaced", "rep-2"),
			],
			base: plan(["gon-1"]),
			now: plan([]),
		},
	});
	if (made.kind !== "readings") throw new Error(`No base: ${made.reason}`);
	const { inputs } = made.readings;
	const own = { kind: "asset", assetId: ASSET, mediaKind: "image" } as const;
	const hq = (id: string) =>
		({
			kind: "asset",
			assetId: provisionalReadingMediaId(
				doc.appId,
				"CommCareImage" as HqMediaType,
				id,
			),
			mediaKind: "image",
		}) as const;
	const rows: readonly {
		readonly path: string;
		readonly base: unknown;
		readonly now: unknown;
	}[] = [
		// A published path standing `recorded` or `absent`: Nova's own file on both sides.
		{ path: PATHS.recorded, base: own, now: own },
		{ path: PATHS.absent, base: own, now: own },
		// Standing `replaced`: Nova's file in the base, CommCare HQ's file there now.
		{ path: PATHS.replaced, base: own, now: hq("rep-2") },
		// Any other path with an entry: the file each source's own map names there.
		{ path: PATHS.other, base: hq("oth-1"), now: hq("oth-2") },
		// The base's file CommCare HQ no longer serves reads as no entry.
		{ path: PATHS.gone, base: { kind: "no-entry" }, now: hq("gon-2") },
		{ path: PATHS.none, base: { kind: "no-entry" }, now: { kind: "no-entry" } },
	];
	for (const row of rows)
		it(`answers ${row.path} by its standing`, () => {
			expect(inputs.base.media.resolve(JR(row.path))).toEqual(row.base);
			expect(inputs.now.media.resolve(JR(row.path))).toEqual(row.now);
		});
});

it("remembers which missing icon an earlier HQ reading already left out", () => {
	const doc = clinic();
	const { body } = servedExport(doc);
	const modules = structuredClone(body.modules) as Record<string, unknown>[];
	const menu = modules[0] as Record<string, unknown>;
	const form = (menu.forms as Record<string, unknown>[])[0] as Record<
		string,
		unknown
	>;
	menu.media_image = { en: JR(PATHS.gone) };
	form.media_image = { en: JR(PATHS.absent) };
	const source = {
		...body,
		modules,
		multimedia_map: mediaMap([[PATHS.gone, "gone-icon"]]),
	};
	// Both sources refer to the same missing HQ icon. The other path is a
	// published Nova asset, even though the baseline's media map omits it.
	const made = readingsOf(
		doc,
		source,
		{ ...source, name: "Clinic after an edit" },
		{
			media: {
				published: [published(PATHS.absent, "absent", null)],
				base: plan(["gone-icon"]),
				now: plan(["gone-icon"]),
			},
		},
	);
	if (made.kind !== "readings") throw new Error(`No base: ${made.reason}`);
	expect(made.readings.baseMediaClaims).toEqual([
		expect.objectContaining({
			brokenPicture: true,
			reference: expect.objectContaining({ path: JR(PATHS.gone) }),
		}),
	]);
});

it("keeps a published audio label in Android's content check for the neighboring missing icon", () => {
	const doc = clinic();
	const { body } = servedExport(doc);
	const modules = structuredClone(body.modules) as Record<string, unknown>[];
	const [form] = (modules[0] as Record<string, unknown>).forms as [
		Record<string, unknown>,
	];
	const audio = JR("commcare/audio/nova.mp3");
	const image = JR(PATHS.gone);
	form.media_image = { en: image };
	form.media_audio = { en: audio };
	const source = {
		...body,
		modules,
		profile: { properties: { "cc-content-valid": "no" } },
		multimedia_map: {
			...mediaMap([[PATHS.gone, "gone-icon"]]),
			[audio]: { media_type: "CommCareAudio", multimedia_id: "nova-audio" },
		},
	};
	const made = readingsOf(doc, source, source);
	if (made.kind !== "readings" || made.readings.now.kind !== "read")
		throw new Error("Both sources must admit a media reading.");
	const { media } = planChangeReadingMedia(
		made.readings.inputs.now.source,
		doc.appId,
		made.readings.now.draft,
		new Set([audio]),
		["android"],
	);
	expect(media.files.map((file) => file.paths)).toEqual([[image]]);
	const { claims, findings } = readingMediaFindings({
		media,
		plan: plan(["gone-icon"]),
		runsOn: ["android"],
	});
	expect(claims).toEqual([]);
	expect(findings.map((finding) => finding.code)).toEqual([
		"expressions-and-data/a-media-reference-with-no-file-on-a-slot-android-s-install",
	]);
});

// ── A base that is no base ───────────────────────────────────────────

describe("a base reading that is an account", () => {
	it("is base-needs-project-data where it reads a lookup table CommCare HQ no longer lists", () => {
		const doc = clinic({ readsTable: true });
		const { body } = servedExport(doc, {
			lookup: {
				projectId: "project-1",
				projectRevision: "1" as LookupRevision,
				definitions: [
					{
						id: TABLE,
						name: "Statuses",
						tag: "statuses",
						definitionRevision: "1" as LookupRevision,
						columns: [
							{
								id: VALUE,
								wireName: "value",
								label: "Value",
								dataType: "text",
							},
						],
					},
				],
				rowsByTable: new Map(),
			} as never,
		});
		expect(readingsOf(doc, body, body)).toEqual({
			kind: "no-base",
			reason: "base-needs-project-data",
		});
	});

	it("is base-needs-project-data where it reads a column the Project's table no longer has", () => {
		// Nova published a select over the column `value`, then renamed it to `code`: CommCare HQ
		// still lists the table, and the base's choices read a column it lacks.
		const doc = clinic({ readsTable: true });
		const { body } = servedExport(doc, { lookup: statuses("value") });
		expect(
			readingsOf(doc, body, body, { data: withTable(statuses("value")) }).kind,
		).toBe("readings");
		expect(
			readingsOf(doc, body, body, { data: withTable(statuses("code")) }),
		).toEqual({ kind: "no-base", reason: "base-needs-project-data" });
	});

	it("is base-needs-project-data where it reads an organization level CommCare HQ no longer has", () => {
		const doc = placesReader();
		const { body } = servedExport(doc);
		const levels = levelsAsPublished(doc);
		expect(readingsOf(doc, body, body, { data: withLevels(levels) }).kind).toBe(
			"readings",
		);
		expect(
			readingsOf(doc, body, body, {
				data: withLevels(levels.filter((level) => level.code !== "clinic")),
			}),
		).toEqual({ kind: "no-base", reason: "base-needs-project-data" });
	});

	it("is base-unreadable where the Project's data it reads has no finding", () => {
		const doc = clinic();
		const { body } = servedExport(doc);
		const modules = structuredClone(body.modules) as Record<string, unknown>[];
		// A key no entry of the manifest names, at a value other than CommCare HQ's default.
		(modules[0] as Record<string, unknown>).nova_reading_unknown_key = 5;
		const base = { ...body, modules };
		expect(readingsOf(doc, base, body)).toEqual({
			kind: "no-base",
			reason: "base-unreadable",
		});
	});
});

describe("the Search indexing key across a publish and a later reading", () => {
	const KEY = NOVA_OWNED_DERIVED_PROFILE_PROPERTY_KEYS[0];

	/** A patients menu that lists its cases and searches them by name. */
	function searched(): BlueprintDoc {
		const doc = buildDoc({
			appId: APP_ID,
			appName: "Search profile",
			caseTypes: [
				{ name: "patient", properties: [{ name: "case_name", label: "Name" }] },
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListMenuItem: {},
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						searchInputs: [
							{
								uuid: testUuid("search profile name"),
								kind: "simple" as const,
								name: "case_name",
								label: "Name",
								type: "text" as const,
								property: "case_name",
							},
						],
					},
					forms: [],
				},
			],
		});
		expect(hasEffectiveSearch(doc)).toBe(true);
		return doc;
	}

	/**
	 * What CommCare HQ holds after Nova's publish of `doc` over the app `current` holds, to a
	 * project space whose large-Search advisory (`CUSTOM_PROPERTIES`) answers `advisory`: Nova's
	 * export under the profile the production publish sends, and the profile custom properties
	 * the deployment's baseline records it wrote or removed.
	 */
	function publishedTo(
		doc: BlueprintDoc,
		advisory: "available" | "missing" | "unverified",
		current: Record<string, unknown> = retainedSourceBody("shell/app-source"),
	) {
		const source = parsed(current);
		const { application, ownership } = hqImportApplication({
			prepared: { doc, assets: new Map(), attachmentTarget: null },
			target: { server: "production", domain: NOVA_DOMAIN },
			compatibility: {
				advisories: [
					{
						...projectSpaceAdvisoryUse("large-search-performance", []),
						state: advisory,
						message: "",
					},
				],
			},
			update: { appId: "hq-app", source },
			identity: DERIVED_WIRE_IDENTITY,
			languageNames: "nova",
			seeds: "nova",
			keyedCaseIdPrefixes: new Map(),
		});
		const profile = JSON.parse(
			JSON.stringify(application.profile ?? source.profile),
		) as Record<string, unknown>;
		return {
			body: servedExport(doc, { root: { profile } }).body,
			customProperties: ownership.profileCustomProperties,
		};
	}

	/** `body` with the Search indexing key set to `value`, or taken out where it is undefined. */
	function withKey(
		body: Record<string, unknown>,
		value: string | undefined,
	): Record<string, unknown> {
		const changed = structuredClone(body);
		const profile = (changed.profile ?? {}) as Record<string, unknown>;
		const custom = {
			...((profile.custom_properties ?? {}) as object),
		} as Record<string, unknown>;
		if (value === undefined) delete custom[KEY];
		else custom[KEY] = value;
		changed.profile = { ...profile, custom_properties: custom };
		return changed;
	}

	function keyOf(body: Record<string, unknown>): unknown {
		const profile = body.profile as
			| { custom_properties?: Record<string, unknown> }
			| undefined;
		return profile?.custom_properties?.[KEY];
	}

	/** Both readings' Search result modes, and the plan a review makes of them. */
	function reviewed(
		doc: BlueprintDoc,
		base: Record<string, unknown>,
		now: Record<string, unknown>,
		customProperties: readonly string[],
	) {
		const made = readingsOf(doc, base, now, { customProperties });
		if (made.kind !== "readings") throw new Error(`No base: ${made.reason}`);
		const { base: before, now: after } = made.readings;
		if (after.kind !== "read") throw new Error(JSON.stringify(after.findings));
		return {
			base: before.draft.doc.appSettings.searchResultMode,
			now: after.draft.doc.appSettings.searchResultMode,
			plan: planFromDocuments({
				ref: doc,
				now: doc,
				base: before.draft.doc,
				theirs: after.draft.doc,
				renamesSince: [],
			}),
		};
	}

	it("keeps the document's mode where Nova's publish wrote no key and CommCare HQ still holds none", () => {
		const doc = searched();
		const { body, customProperties } = publishedTo(doc, "missing");
		expect(keyOf(body)).toBeUndefined();
		expect(customProperties).not.toContain(KEY);
		const read = reviewed(doc, body, body, customProperties);
		expect(read).toMatchObject({ base: undefined, now: undefined });
		expect(read.plan.kind).toBe("nothing");

		/* A change made in CommCare HQ beside it takes nothing of the mode. */
		const renamed = reviewed(
			doc,
			body,
			{ ...body, name: "Search profile at HQ" },
			customProperties,
		);
		expect(renamed.now).toBeUndefined();
		if (renamed.plan.kind !== "changes") throw new Error(renamed.plan.kind);
		expect(renamed.plan.target.appName).toBe("Search profile at HQ");
		expect(renamed.plan.target.appSettings.searchResultMode).toBeUndefined();

		/* An unindexed document published there keeps its own mode too. */
		const unindexed = produce(doc, (draft) => {
			draft.appSettings.searchResultMode = "unindexed";
		});
		const plain = publishedTo(unindexed, "missing");
		expect(
			reviewed(unindexed, plain.body, plain.body, plain.customProperties),
		).toMatchObject({ base: "unindexed", now: "unindexed" });
	});

	it("reads the mode CommCare HQ holds where a reading is told nothing, as a first bring-in is", async () => {
		const doc = searched();
		const { body } = publishedTo(doc, "missing");
		const read = readHqApp(
			await readBackInput(doc, { ...servedExport(doc), body }),
		);
		if (read.kind !== "read") throw new Error(JSON.stringify(read.findings));
		expect(read.draft.doc.appSettings.searchResultMode).toBe("unindexed");
	});

	it.each([
		{ change: "removed", value: undefined },
		{ change: "set to no", value: "no" },
	])(
		"reports the key Nova's publish wrote and CommCare HQ then $change",
		({ value }) => {
			const doc = searched();
			const { body, customProperties } = publishedTo(doc, "available");
			expect(keyOf(body)).toBe("yes");
			expect(customProperties).toContain(KEY);
			const read = reviewed(doc, body, withKey(body, value), customProperties);
			expect(read).toMatchObject({ base: undefined, now: "unindexed" });
			if (read.plan.kind !== "changes") throw new Error(read.plan.kind);
			expect(read.plan.target.appSettings.searchResultMode).toBe("unindexed");
		},
	);

	it("reports a key CommCare HQ holds that Nova's publish left unwritten", () => {
		const doc = searched();
		/* Written in CommCare HQ after Nova's publish wrote none. */
		const unwritten = publishedTo(doc, "missing");
		const read = reviewed(
			doc,
			unwritten.body,
			withKey(unwritten.body, "no"),
			unwritten.customProperties,
		);
		expect(read).toMatchObject({ base: undefined, now: "unindexed" });

		/* Held by CommCare HQ before a publish whose advisory was inconclusive, which leaves
		 * the project space's key as it is, and taken out since. */
		const kept = publishedTo(
			doc,
			"unverified",
			withKey(retainedSourceBody("shell/app-source"), "yes"),
		);
		expect(keyOf(kept.body)).toBe("yes");
		expect(kept.customProperties).not.toContain(KEY);
		expect(
			reviewed(
				doc,
				kept.body,
				withKey(kept.body, undefined),
				kept.customProperties,
			),
		).toMatchObject({ base: undefined, now: "unindexed" });
	});
});
