import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	type CaseListConfigSpec,
	editDoc,
} from "@/lib/__tests__/docHelpers";
import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
import { localAppStringTable } from "@/lib/commcare/appStrings";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	type CaseTileLayout,
	calculatedColumn,
	NAMED_TILE_SLOTS,
	plainColumn,
	proseText,
	tileCell,
} from "@/lib/domain";
import { casePropertyIn } from "@/lib/domain/caseTypes";
import { prop, term } from "@/lib/domain/expression";
import { generatedWordingId } from "@/lib/domain/generatedWording";
import {
	makeTranslationUnitId,
	translationSourceFingerprint,
} from "@/lib/domain/localization";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { READER_CANONICAL_CHOICES } from "../../assemble";
import { heldAppOf } from "../../held";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";
import { readHqApp } from "../../index";
import { visitMenus } from "./fixtures";

async function reread(
	doc: BlueprintDoc,
	body: ReturnType<typeof exportedBody>,
) {
	const result = await readHqApp(
		await inputFor(body, {
			appStrings: (app) => localAppStringTable(app, []),
			held: heldAppOf(doc),
			recordDialect: recordDialectRoundTrip,
			resolver: matchingResolver(
				doc.appId,
				externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
			),
		}),
	);
	expect(result.defects).toEqual([]);
	expect(result.kind === "account" ? result.findings : []).toEqual([]);
	if (result.kind !== "read") throw new Error(result.kind);
	return result.draft.doc;
}

it("keeps a listing’s visit columns distinct from a patient choice with the same name", async () => {
	const listing = testUuid("clinic");
	const patients = testUuid("patients");
	const tab = testUuid("visits-tab");
	const patientStatus = testUuid("patient-status");
	const status = testUuid("visit-status");
	const label = testUuid("visit-label");
	const code = testUuid("visit-code");
	const identifier = testUuid("visit-identifier");
	const details = { visibleInList: false, notOnList: true } as const;
	const doc = buildDoc(
		{
			caseTypes: [
				{
					name: "patient",
					properties: [
						{
							name: "status_code",
							label: "Patient status",
							data_type: "single_select",
							options: [{ value: "active", label: "Active" }],
						},
					],
				},
				{
					name: "visit",
					parent_type: "patient",
					properties: [
						{ name: "status_code", label: "Visit status", data_type: "text" },
						{
							name: "visit_kind",
							label: "Visit kind",
							data_type: "single_select",
							options: [{ value: "home", label: "Home visit" }],
						},
					],
				},
			],
			modules: [
				{
					uuid: listing,
					name: "Clinic",
					caseListConfig: {
						searchInputs: [],
						// The unseen list positions move on read. Only columns
						// with the same physical kind can exchange identities.
						listColumnOrder: [status, patientStatus, code, label, identifier],
						optimizations: true,
						columns: [
							plainColumn(patientStatus, "status_code", "Status", {
								visibleInDetail: false,
							}),
							plainColumn(status, "status_code", "Status", details),
							plainColumn(label, "visit_kind", "Visit kind", details),
							plainColumn(code, "visit_kind", "Code", {
								...details,
								showChoice: "saved-value",
							}),
							{
								...calculatedColumn(
									identifier,
									"Visit ID",
									term(prop("visit", "case_id")),
									details,
								),
								loadBehavior: "cache",
							},
						],
						detailTabs: [
							{
								uuid: tab,
								title: "Visits",
								startColumnUuid: status,
								rowSource: { kind: "children", caseType: "visit" },
							},
						],
					},
				},
				...visitMenus(patients),
			],
		},
		(draft) => {
			draft.modules[listing].formsFromMenu = { menuUuid: patients };
		},
	);
	const body = exportedBody(doc);
	expect((body.modules as unknown[])[0]).toMatchObject({
		case_details: {
			short: { columns: [{ format: "translatable-enum" }] },
			long: {
				columns: [
					{ format: "plain", field: "status_code" },
					{
						format: "translatable-enum",
						enum: [{ value: { en: "Home visit" } }],
					},
					{ format: "plain", field: "visit_kind" },
					{ format: "plain", field: "@case_id", optimization: "cache" },
				],
			},
		},
	});
	const check = (result: BlueprintDoc) => {
		const list = result.modules[listing].caseListConfig;
		expect(list?.detailTabs).toMatchObject([
			{ uuid: tab, startColumnUuid: status },
		]);
		expect(list?.columns).toMatchObject([
			{ uuid: patientStatus, field: "status_code", visibleInDetail: false },
			{ uuid: status, field: "status_code" },
			{ uuid: label, field: "visit_kind" },
			{ uuid: code, field: "visit_kind", showChoice: "saved-value" },
			{ uuid: identifier, kind: "calculated", loadBehavior: "cache" },
		]);
		expect(
			casePropertyIn(result.caseTypes, "visit", "visit_kind")?.options,
		).toEqual([{ value: "home", label: proseText("Home visit") }]);
	};
	check(await reread(doc, body));
	check(
		READER_CANONICAL_CHOICES.reduce(
			(current, rule) => rule.apply(current),
			doc,
		),
	);
});

it.each([false, true])(
	"splits shared fields only when Results and the child tab print different formats (hidden and ordering fields: %s)",
	async (withHidden) => {
		const listing = testUuid("shared-clinic");
		const patients = testUuid("shared-patients");
		const statusTab = testUuid("shared-status-tab");
		const kindTab = testUuid("shared-kind-tab");
		const status = testUuid("shared-status");
		const kind = testUuid("shared-kind");
		const name = testUuid("shared-name");
		const otherStatus = testUuid("same-status");
		const otherKind = testUuid("another-kind");
		const hidden = testUuid("hidden-status");
		const details = { visibleInList: false, notOnList: true } as const;
		const visits = { kind: "children", caseType: "visit" } as const;
		const doc = buildDoc(
			{
				caseTypes: [
					{
						name: "patient",
						properties: [
							{
								name: "status_code",
								label: "Patient status",
								data_type: "single_select",
								options: [{ value: "active", label: "Active" }],
							},
							{ name: "visit_kind", label: "Kind", data_type: "text" },
						],
					},
					{
						name: "visit",
						parent_type: "patient",
						properties: [
							{ name: "status_code", label: "Visit status", data_type: "text" },
							{
								name: "visit_kind",
								label: "Visit kind",
								data_type: "single_select",
								options: [{ value: "home", label: "Home visit" }],
							},
						],
					},
				],
				modules: [
					{
						uuid: listing,
						name: "Clinic",
						caseListConfig: {
							searchInputs: [],
							columns: [
								plainColumn(status, "status_code", "Status"),
								plainColumn(kind, "visit_kind", "Kind"),
								plainColumn(name, "case_name", "Name"),
								...(withHidden
									? [
											plainColumn(hidden, "status_code", "Status", {
												visibleInList: false,
												visibleInDetail: false,
											}),
										]
									: []),
								plainColumn(otherStatus, "status_code", "Status", details),
								plainColumn(otherKind, "visit_kind", "Another kind", details),
							],
							detailColumnOrder: [
								status,
								otherStatus,
								kind,
								otherKind,
								name,
								...(withHidden ? [hidden] : []),
							],
							detailTabs: [
								{
									uuid: statusTab,
									title: "Status",
									startColumnUuid: status,
									rowSource: visits,
								},
								{
									uuid: kindTab,
									title: "Kind",
									startColumnUuid: kind,
									rowSource: visits,
									...(withHidden && { orderFields: [kind] }),
								},
							],
						},
					},
					...visitMenus(patients),
				],
			},
			(draft) => {
				draft.modules[listing].formsFromMenu = { menuUuid: patients };
			},
		);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const body = exportedBody(doc);
		expect((body.modules as unknown[])[0]).toMatchObject({
			case_details: {
				short: {
					columns: [
						{
							format: "translatable-enum",
							enum: [{ value: { en: "Active" } }],
						},
						{ format: "plain", field: "visit_kind" },
						{ format: "plain" },
						...(withHidden
							? [{ format: "invisible", field: "status_code" }]
							: []),
					],
				},
				long: {
					columns: [
						{ format: "plain", field: "status_code" },
						{ format: "plain", field: "status_code" },
						withHidden
							? { format: "invisible", field: "visit_kind" }
							: {
									format: "translatable-enum",
									enum: [{ value: { en: "Home visit" } }],
								},
						{
							format: "translatable-enum",
							enum: [{ value: { en: "Home visit" } }],
						},
						{ format: "plain" },
					],
				},
			},
		});
		const list = (await reread(doc, body)).modules[listing].caseListConfig;
		expect(list?.columns).toMatchObject([
			{ uuid: status, visibleInDetail: false },
			{ uuid: kind, ...(!withHidden && { visibleInDetail: false }) },
			{ uuid: name },
			// The hidden Results field takes the first raw Status. The
			// next occurrence still belongs to the other Details column.
			withHidden
				? { uuid: hidden, field: "status_code", visibleInList: false }
				: { field: "status_code", notOnList: true },
			{ uuid: otherStatus, notOnList: true },
			...(withHidden ? [] : [{ field: "visit_kind", notOnList: true }]),
			{ uuid: otherKind, notOnList: true },
		]);
		expect(new Set(list?.columns.map((column) => column.uuid)).size).toBe(
			withHidden ? 6 : 7,
		);
		expect(list?.detailTabs).toMatchObject([
			{ uuid: statusTab, startColumnUuid: list?.columns[3].uuid },
			{
				uuid: kindTab,
				startColumnUuid: withHidden ? kind : list?.columns[5].uuid,
				...(withHidden && { orderFields: [kind] }),
			},
		]);
		const canonical = READER_CANONICAL_CHOICES.reduce(
			(current, rule) => rule.apply(current),
			doc,
		);
		expect(canonical.modules[listing].caseListConfig).toEqual(list);
	},
);

type VisitList = Pick<
	CaseListConfigSpec,
	"columns" | "detailColumnOrder" | "tile"
>;
function visitList(spec: VisitList) {
	const listing = testUuid("visit-listing");
	const patients = testUuid("visit-patients");
	const tab = testUuid("visit-tab");
	const doc = buildDoc(
		{
			caseTypes: [
				{
					name: "patient",
					properties: [
						{
							name: "status_code",
							label: "Patient status",
							data_type: "single_select",
							options: [{ value: "active", label: "Active" }],
						},
					],
				},
				{
					name: "visit",
					parent_type: "patient",
					properties: [
						{ name: "status_code", label: "Visit status", data_type: "text" },
					],
				},
			],
			modules: [
				{
					uuid: listing,
					name: "Clinic",
					caseListConfig: {
						...spec,
						searchInputs: [],
						detailTabs: [
							{
								uuid: tab,
								title: "Visits",
								startColumnUuid:
									spec.detailColumnOrder?.[0] ?? spec.columns[0].uuid,
								rowSource: { kind: "children", caseType: "visit" },
							},
						],
					},
				},
				...visitMenus(patients),
			],
		},
		(draft) => {
			draft.modules[listing].formsFromMenu = { menuUuid: patients };
		},
	);
	return { doc, listing, tab };
}

async function readVisitList(spec: VisitList) {
	const { doc, listing, tab } = visitList(spec);
	expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const body = exportedBody(doc);
	const list = (await reread(doc, body)).modules[listing].caseListConfig;
	expect(list?.detailTabs).toMatchObject([
		{ uuid: tab, startColumnUuid: list?.detailColumnOrder[0] },
	]);
	const canonical = READER_CANONICAL_CHOICES.reduce(
		(current, rule) => rule.apply(current),
		doc,
	);
	expect(canonical.modules[listing].caseListConfig).toEqual(list);
	return { list, menu: (body.modules as unknown[])[0] };
}

it("moves the visit header and its translation to the split Details field", async () => {
	const status = testUuid("shared-with-wording");
	const { doc, listing } = visitList({
		columns: [plainColumn(status, "status_code", "Status")],
	});
	const header = (id: string, role: "caseDetails" | "caseRows") =>
		generatedWordingId(id, role, makeTranslationUnitId("column", id, "header"));
	const wording = (value: string) => ({
		value,
		sourceFingerprint: translationSourceFingerprint("text", "Status"),
		origin: "human" as const,
		review: "reviewed" as const,
		translatedFrom: "eng",
	});
	const source = editDoc(doc, (draft) => {
		draft.localization = {
			sourceLanguage: "eng",
			defaultLanguage: "eng",
			languageOrder: ["eng", "spa"],
			wireCodes: { eng: "en", spa: "es" },
			generatedSourceWording: {
				[header(status, "caseRows")]: wording("Patient status"),
				[header(status, "caseDetails")]: wording("Visit status"),
			},
			translations: {
				spa: {
					[header(status, "caseDetails")]: wording("Estado de la visita"),
				},
			},
		};
	});
	expect(runValidation(source, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const body = exportedBody(source);
	const read = await reread(source, body);
	const canonical = READER_CANONICAL_CHOICES.reduce(
		(app, rule) => rule.apply(app),
		source,
	);
	for (const app of [read, canonical]) {
		const visit = app.modules[listing].caseListConfig?.detailColumnOrder[0];
		if (!visit) throw new Error("Missing Visit field");
		expect(visit).not.toBe(status);
		expect(
			app.localization?.generatedSourceWording?.[header(status, "caseRows")]
				?.value,
		).toBe("Patient status");
		expect(
			app.localization?.generatedSourceWording?.[header(visit, "caseDetails")]
				?.value,
		).toBe("Visit status");
		expect(
			app.localization?.translations.spa[header(visit, "caseDetails")]?.value,
		).toBe("Estado de la visita");
		expect(exportedBody(app).translations).toEqual(body.translations);
	}
});

it("keeps the next column's identity when a shared Name joins a duplicate first", async () => {
	const name = testUuid("shared-visit-name");
	const duplicate = testUuid("duplicate-visit-name");
	const alias = testUuid("visit-alias");
	const details = { visibleInList: false, notOnList: true } as const;
	const { list } = await readVisitList({
		columns: [
			plainColumn(name, "case_name", "Name"),
			plainColumn(duplicate, "case_name", "Name", details),
			plainColumn(alias, "case_name", "Alias", details),
		],
		detailColumnOrder: [duplicate, name, alias],
	});
	expect(list?.columns).toMatchObject([
		{ uuid: name, header: "Name" },
		{ uuid: duplicate, header: "Name", notOnList: true },
		{ uuid: alias, header: "Alias", notOnList: true },
	]);
});

it("keeps Alias after a shared Status splits and two other fields merge", async () => {
	const status = testUuid("patient-and-visit");
	const hidden = testUuid("hidden-legacy");
	const alias = testUuid("visit-alias");
	const legacy = testUuid("visit-legacy");
	const details = { visibleInList: false, notOnList: true } as const;
	const { list } = await readVisitList({
		columns: [
			plainColumn(status, "status_code", "Status"),
			plainColumn(hidden, "status_code", "Legacy", {
				visibleInList: false,
				visibleInDetail: false,
			}),
			plainColumn(alias, "status_code", "Alias", details),
			plainColumn(legacy, "status_code", "Legacy", details),
		],
		detailColumnOrder: [status, alias, legacy, hidden],
	});
	expect(list?.columns).toMatchObject([
		{ uuid: status, header: "Status", visibleInDetail: false },
		{ uuid: hidden, header: "Legacy", visibleInList: false },
		{ header: "Status", notOnList: true },
		{ uuid: alias, header: "Alias", notOnList: true },
	]);
	expect(list?.detailColumnOrder).toEqual([
		list?.columns[2].uuid,
		alias,
		hidden,
		status,
	]);
});

it.each(["Android-only", "raw named"])(
	"keeps one Status when the %s tile cell takes the visit's format",
	async (layout) => {
		const status = testUuid("tile-status");
		const named = layout === "raw named";
		const columns = [
			plainColumn(
				status,
				"status_code",
				"Status",
				named
					? {}
					: {
							tile: tileCell(0, 0, 6, 1, { androidOnly: true }),
						},
			),
			...(named
				? NAMED_TILE_SLOTS.slice(1).map((slot) =>
						plainColumn(testUuid(slot), "case_name", slot),
					)
				: [
						plainColumn(testUuid("tile-name"), "case_name", "Name", {
							tile: tileCell(6, 0, 6, 1),
						}),
					]),
		];
		const tile: CaseTileLayout = named
			? {
					namedSlots: Object.fromEntries(
						NAMED_TILE_SLOTS.map((slot, i) => [slot, columns[i].uuid]),
					) as NonNullable<CaseTileLayout["namedSlots"]>,
					rawSlots: [NAMED_TILE_SLOTS[0]],
				}
			: {};
		const { list, menu } = await readVisitList({ columns, tile });
		expect(menu).toHaveProperty(
			"case_details.short.columns.0.format",
			"invisible",
		);
		expect(menu).toHaveProperty("case_details.long.columns.0.format", "plain");
		expect(list?.columns).toEqual(columns);
		expect(list?.tile).toEqual(tile);
	},
);
