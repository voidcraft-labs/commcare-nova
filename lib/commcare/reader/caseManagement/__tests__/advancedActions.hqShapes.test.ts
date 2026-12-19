/**
 * An advanced form in the shapes CommCare HQ's case configuration page stores
 * that Nova's emitter does not write.
 *
 * Contract: each shape below reads into the finding its manifest entry names,
 * once, at its place, or reads as the same state; `judgeLoads` tells a tag Nova would not derive on a load that changes no
 * case from a chain that differs. The plausible failures: Nova re-tagging a
 * load, which renames a session value HQ's forms read; a hyphenated tag (HQ's
 * page derives one from a hyphenated case type) losing its original spelling; an index name Nova cannot spell held; a saved-if-
 * changed write read as saved every time in a project space that applies it.
 */
import { findOne } from "domutils";
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import {
	addCaseOperationMutations,
	updateCaseOperationMutations,
} from "@/lib/doc/caseOperationMutations";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { rebuildFieldParent } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	advancedCaseIndexNeedsAndroid,
	type BlueprintDoc,
	type CaseOperation,
	isCaseOperationLinkIdentifier,
	proseText,
	type Uuid,
} from "@/lib/domain";
import { formCaseSelections } from "@/lib/domain/advancedEntryDatums";
import { advancedKindBlockers } from "@/lib/domain/advancedModule";
import { caseCreateNameFields } from "@/lib/domain/caseScalarTextGuard";
import {
	count,
	eq,
	formField,
	literal,
	prop,
	term,
	unowned,
} from "@/lib/domain/expression/builders";
import { buildEngineInput } from "@/lib/preview/engine/engineInput";
import { FormEngine } from "@/lib/preview/engine/formEngine";
import {
	advancedFixture,
	chosen,
	HOUSEHOLD_VISIT,
	HOUSEHOLDS,
	MEMBERS,
	OP,
	read,
	U,
	VISITS,
} from "../../../__tests__/advancedPlacementFixture";
import { planFormCaseWire } from "../../../casePlacementPlan";
import { expandDoc } from "../../../expander";
import { planPlacements } from "../../../placement";
import { serializeXml } from "../../../serializeXml";
import { targetWireIdentity } from "../../../wireIdentity";
import { buildXForm } from "../../../xform/builder";
import { parseXml } from "../../../xmlParse";
import { namingFromHqPages } from "../../__tests__/hqPageNames";
import { readContext } from "../../__tests__/readerInput";
import { readerDefect } from "../../defects";
import { heldAppOf } from "../../held";
import { matchingResolver } from "../../identity";
import {
	codesOf,
	formNamed,
	type AppJson as MenuAppJson,
	readDoc,
	readMenusOf as readMenusOfDoc,
} from "../../menus/__tests__/menuReading";
import {
	guardAdvancedKind,
	judgeLoads,
	type StoredLoad,
	settleAdvancedMenu,
} from "../advancedActions";
import { knownCaseTypesOf } from "../knownCaseTypes";
import {
	type AppJson,
	findingCodes,
	readCases as readCasesOf,
} from "./caseReading";

const F = "forms-and-case-writes";

const readCases = namingFromHqPages(readCasesOf);
const readMenusOf = namingFromHqPages(readMenusOfDoc);

it("reads back a passive Advanced label with a separate close of its selected record", async () => {
	const { doc } = advancedFixture({
		menu: "members",
		formType: "followup",
		operations: () => [
			{
				uuid: OP("own"),
				id: "member",
				action: "own",
				writes: [{ property: "seen", value: read("note") }],
			},
			{
				uuid: OP("close"),
				id: "finish_member",
				action: "close",
				caseType: "member",
				target: { kind: "expression", expr: chosen(MEMBERS) },
			},
		],
	});
	const reading = await readCases(doc);
	if (reading.whole?.kind !== "read")
		throw new Error(JSON.stringify(findingCodes(reading)));
	const form = formNamed(reading.whole.draft.doc, "Under test");
	expect(form.type).toBe("followup");
	expect(form.caseOperations).toMatchObject([
		{
			action: "own",
			placement: { kind: "advanced", tag: "load_member1" },
			writes: [
				{ property: "seen", value: { kind: "term", term: { kind: "field" } } },
			],
		},
		{
			action: "close",
			caseType: "member",
			placement: {
				kind: "save-to-case",
				path: ["nova_operations", "finish_member"],
			},
		},
	]);
});

it("adds a close beside an adopted passive label without moving its held block", async () => {
	const held = {
		kind: "save-to-case",
		path: ["nova_operations", "member"],
	} as const;
	const { doc: source } = advancedFixture({
		menu: "members",
		formType: "followup",
		operations: () => [
			{
				uuid: OP("own"),
				id: "member",
				action: "own",
				placement: { ...held, path: [...held.path] },
				writes: [{ property: "seen", value: read("note") }],
			},
		],
	});
	const adopted = await readCases(source);
	if (adopted.whole?.kind !== "read")
		throw new Error("Expected the held source to read");
	const { doc, identities } = adopted.whole.draft;
	const identity = targetWireIdentity([
		...identities.modules.map((module) => ({
			entityKind: "module" as const,
			novaEntityUuid: module.uuid,
			uniqueId: module.uniqueId,
			xmlns: null,
		})),
		...identities.forms.map((form) => ({
			entityKind: "form" as const,
			novaEntityUuid: form.uuid,
			uniqueId: null,
			xmlns: form.xmlns,
		})),
	]);
	const form = formNamed(doc, "Under test");
	const own = form.caseOperations?.find((one) => one.action === "own");
	if (!own) throw new Error("Expected the adopted own change");
	expect(own.placement).toEqual(held);
	const moduleUuid = doc.moduleOrder.find((uuid) =>
		doc.formOrder[uuid]?.includes(form.uuid),
	);
	if (!moduleUuid) throw new Error("Expected the member menu");
	const otherMenu = doc.modules[moduleUuid].parentCaseModuleUuid;
	if (!otherMenu) throw new Error("Expected the household menu");

	for (const [targetMenu, caseType, selected] of [
		[moduleUuid, "member", true],
		[otherMenu, "household", false],
	] as const) {
		const close: CaseOperation = {
			uuid: OP("finish-record"),
			id: "finish_record",
			action: "close",
			caseType,
			target: { kind: "expression", expr: chosen(targetMenu) },
		};
		const verdict = mutationCommitVerdict(
			doc,
			addCaseOperationMutations(doc, form.uuid, close),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		const plan = planPlacements(verdict.nextDoc, form.uuid);
		expect(plan.placements.get(own.uuid)).toEqual({
			placement: held,
			held: true,
		});
		const closePlacement = selected
			? { kind: "save-to-case", path: ["nova_operations", "finish_record"] }
			: { kind: "advanced", tag: "load_household0" };
		expect(plan.placements.get(close.uuid)?.placement).toEqual(closePlacement);
		const reread = await readCases(verdict.nextDoc, {
			expand: { identity },
			input: (input) => ({
				...input,
				resolver: matchingResolver(input.appId, identities.entries),
			}),
		});
		if (reread.whole?.kind !== "read")
			throw new Error(JSON.stringify(findingCodes(reread)));
		const next = formNamed(reread.whole.draft.doc, "Under test");
		expect(next.type).toBe("followup");
		expect(next.caseOperations).toMatchObject([
			{ action: "own", id: own.id, uuid: own.uuid, placement: held },
			{
				action: "close",
				caseType,
				placement: closePlacement,
				target: { kind: "expression", expr: chosen(targetMenu) },
			},
		]);
	}
});

/** The stored actions of the form under test, the first advanced form. */
function actionsOf(app: AppJson | MenuAppJson): Record<string, unknown> & {
	load_update_cases: Record<string, unknown>[];
	open_cases: Record<string, unknown>[];
} {
	for (const module of app.modules)
		for (const form of module.forms)
			if (
				form.doc_type === "AdvancedForm" &&
				form.name !== undefined &&
				JSON.stringify(form.name).includes("Under test")
			)
				return form.actions as never;
	throw new Error("The app holds the advanced form under test.");
}

/** The surface keys of an advanced form's actions. */
const ACTION_KEYS = [
	"schema:LoadUpdateAction",
	"schema:AdvancedOpenCaseAction",
	"schema:AdvancedForm.actions",
];

/** The findings a form's actions raise: their entries, and every key of theirs left unclaimed. */
function actionFindings(
	reading: Awaited<ReturnType<typeof readCases>>,
): string[] {
	return reading.findings.flatMap((finding) =>
		finding.code.startsWith(F)
			? [finding.code]
			: finding.code === "unrecognized" &&
					ACTION_KEYS.some((key) =>
						(finding.detail?.name ?? "").startsWith(key),
					)
				? [`unrecognized ${finding.detail?.name}`]
				: [],
	);
}

const memberFollowup = (extra: CaseOperation[] = []) =>
	advancedFixture({
		formType: "followup",
		menu: "members",
		operations: () => [
			{
				uuid: OP("own"),
				id: "member",
				action: "own",
				writes: [{ property: "age", value: read("age") }],
			},
			...extra,
		],
	});

const registration = (extra: CaseOperation[] = []) =>
	advancedFixture({
		formType: "registration",
		operations: () => [
			{ uuid: OP("own"), id: "household", action: "own", name: read("name") },
			...extra,
		],
	});

it("keeps a Date and time registration name in Advanced Case Management", async () => {
	const { doc } = registration();
	const reading = await readCases(doc, {
		edit: (app) => {
			const [open] = actionsOf(app).open_cases;
			open.name_update = {
				...(open.name_update as Record<string, unknown>),
				question_path: "/data/name",
			};
		},
		editSource: (xml) =>
			xml.replace(
				/<bind(?=[\s>])[^>]*\bnodeset="\/data\/name"[^>]*>/g,
				(bind) => bind.replace('type="xsd:string"', 'type="xsd:dateTime"'),
			),
	});
	if (reading.whole?.kind !== "read")
		throw new Error(JSON.stringify(findingCodes(reading)));
	const adopted = reading.whole.draft.doc;
	const form = formNamed(adopted, "Under test");
	expect(form.caseOperations?.[0]).toMatchObject({
		action: "own",
		name: {
			kind: "format-date",
			pattern: "%Y-%m-%d",
			date: {
				kind: "date-coerce",
				value: { kind: "term", term: { kind: "field" } },
			},
		},
	});
	const emitted = planFormCaseWire(adopted, form.uuid);
	if (emitted.kind !== "advanced")
		throw new Error("Expected Advanced placement");
	expect(emitted.actions.open_cases[0]?.name_update.question_path).toBe(
		"/data/name",
	);
	// HQ's build requires an answer to the question an open action names its
	// case from (`xform.py::XFormCaseBlock.add_create_block`, which
	// `_create_casexml_advanced` calls), a day's too, so Nova's export and
	// Preview require it as well; a Hidden Value takes no `required`.
	const nameField = Object.values(adopted.fields).find(
		(field) =>
			field.id === "name" && adopted.fieldParent[field.uuid] === form.uuid,
	)?.uuid;
	if (nameField === undefined) throw new Error("No name question");
	expect(caseCreateNameFields(adopted, form.uuid).has(nameField)).toBe(true);
	const menu = Object.keys(adopted.formOrder).find((uuid) =>
		adopted.formOrder[uuid as Uuid]?.includes(form.uuid),
	);
	const moduleCaseType =
		menu === undefined ? undefined : adopted.modules[menu as Uuid]?.caseType;
	const nameBind = (doc: BlueprintDoc) =>
		buildXForm(doc, form.uuid, {
			xmlns: "urn:advanced-day-name",
			moduleCaseType,
		}).match(/<bind\b[^>]*\bnodeset="\/data\/name"[^>]*>/)?.[0];
	expect(nameBind(adopted)).toContain('required="true()"');
	const input = buildEngineInput(adopted, form.uuid, null);
	if (!input) throw new Error("Expected Preview to open the registration");
	const engine = new FormEngine(input);
	expect(engine.getState("/data/name").required).toBe(true);
	expect(engine.validateAll()).toBe(false);
	const hidden = produce(adopted, (draft) => {
		draft.fields[nameField] = { uuid: nameField, id: "name", kind: "hidden" };
	});
	expect(nameBind(hidden)).toBeDefined();
	expect(nameBind(hidden)).not.toContain("required=");
	const declaration = reading.whole.draft.declaration;
	if (declaration.kind !== "choices")
		throw new Error("Expected platform choices");
	const split = declaration.choices.find((choice) => choice.split);
	if (!split) throw new Error("Expected the date and time split to be offered");
	const splitVerdict = mutationCommitVerdict(
		adopted,
		split.mutations,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!splitVerdict.ok) throw new Error(JSON.stringify(splitVerdict.findings));
	const reread = await readCases(splitVerdict.nextDoc);
	if (reread.whole?.kind !== "read")
		throw new Error(JSON.stringify(findingCodes(reread)));
	expect(
		formNamed(reread.whole.draft.doc, "Under test").caseOperations?.[0],
	).toMatchObject({ name: { kind: "format-date", pattern: "%Y-%m-%d" } });
});

const kid: CaseOperation = {
	uuid: OP("kid"),
	id: "member",
	action: "create",
	caseType: "member",
	target: { kind: "new" },
	name: read("kid_name"),
	forEach: { repeat: U("kids") },
	links: [
		{
			identifier: "parent",
			targetType: "household",
			target: { kind: "op", opUuid: OP("own") },
			relationship: "child",
		},
	],
};

describe("an advanced form's tags", () => {
	it.each(["load_follow-up0", "load_follow_up0"])(
		"keeps the submitted tag %s on the selected record",
		async (tag) => {
			const { doc } = memberFollowup();
			const reading = await readCases(doc, {
				edit: (app) => {
					const loads = actionsOf(app).load_update_cases;
					(loads[loads.length - 1] as Record<string, unknown>).case_tag = tag;
				},
			});
			expect(actionFindings(reading)).toEqual([]);
			const own = reading.forms
				.filter((form) => form.docType === "AdvancedForm")
				.flatMap((form) => form.form.caseOperations ?? [])
				.find((operation) => operation.action === "own");
			expect(own?.placement).toEqual({ kind: "advanced", tag });
		},
	);

	it("keeps a hyphenated opened record tag when another case links to it", async () => {
		const { doc } = registration([kid]);
		const tag = "open-household_0";
		const reading = await readCases(doc, {
			edit: (app) => {
				const [own, child] = actionsOf(app).open_cases;
				if (!own || !child) throw new Error("The form opens two records.");
				own.case_tag = tag;
				const [link] = child.case_indices as { tag: string }[];
				if (!link) throw new Error("The child needs its household link.");
				link.tag = tag;
			},
		});
		expect(actionFindings(reading)).toEqual([]);
		const operations = reading.forms.flatMap(
			(form) => form.form.caseOperations ?? [],
		);
		const own = operations.find(
			(op) =>
				op.action === "own" &&
				op.placement?.kind === "advanced" &&
				op.placement.tag === tag,
		);
		expect(own).toBeDefined();
		const child = operations.find(
			(op) => op.action === "create" && op.caseType === "member",
		);
		expect(child?.links?.[0]?.target).toEqual({
			kind: "op",
			opUuid: own?.uuid,
		});
	});

	it("tells a write-less load tagged after the menu's case type from a chain that differs", () => {
		const { doc, formUuid } = memberFollowup();
		const plan = planFormCaseWire(doc, formUuid);
		if (plan.kind !== "advanced")
			throw new Error("The members menu is held advanced.");
		const menuId = (uuid: string) =>
			uuid === HOUSEHOLDS ? "households" : uuid === MEMBERS ? "members" : uuid;
		const stored: StoredLoad[] = plan.loads.map((load, i) => ({
			tag: load.tag,
			caseType: load.caseType,
			detailsModule: menuId(load.listModule as string),
			...(load.index !== undefined && { index: load.index }),
			changes: i === plan.loads.length - 1,
		}));
		expect(judgeLoads(plan.loads, stored, undefined, menuId)).toEqual({
			kind: "same",
		});
		// HQ's page names a new load after the menu's case type, whatever the load's.
		const parent = { ...(stored[0] as StoredLoad), tag: "load_member0" };
		const child = {
			...(stored[1] as StoredLoad),
			index: { tag: "load_member0", identifier: "parent" },
		};
		expect(judgeLoads(plan.loads, [parent, child], undefined, menuId)).toEqual({
			kind: "tag",
			tag: "load_member0",
		});
		// The same tag on a load that writes its case is no tag Nova can leave alone.
		expect(
			judgeLoads(
				plan.loads,
				[{ ...parent, changes: true }, child],
				undefined,
				menuId,
			),
		).toEqual({
			kind: "chain",
			tag: "load_member0",
		});
		// A chain one load short is the chain finding.
		expect(
			judgeLoads(plan.loads, [stored[1] as StoredLoad], undefined, menuId).kind,
		).toBe("chain");
	});
});

describe("an advanced form's loads and open actions", () => {
	it.each([
		"my-parent",
		"my.parent",
		"my.",
		"my..parent",
		"my.2parent",
		"métrique",
		"mé-trique",
		"Équipe",
		"Ωprobe",
		"probe߀",
	])(
		"keeps the exact %s connection on an explicit case list and its automatic lookup",
		async (identifier) => {
			const { doc } = advancedFixture({
				formType: "registration",
				heldKind: true,
				operations: () => [
					{
						uuid: OP("own"),
						id: "household",
						action: "own",
						name: read("name"),
					},
				],
				configure: (built) => {
					built.modules[MEMBERS] = {
						...built.modules[MEMBERS],
						heldKind: "advanced",
					};
				},
			});
			const reading = await readMenusOf(doc, (app) => {
				const memberForm = app.modules[1].forms[0];
				const actions = memberForm.actions as {
					load_update_cases: Record<string, unknown>[];
				};
				const [household, member] = actions.load_update_cases;
				member.case_index = {
					...(member.case_index as object),
					reference_id: identifier,
					relationship: "extension",
				};
				actions.load_update_cases.push({
					...household,
					case_tag: "related_household",
					details_module: "",
					preload: {},
					case_properties: {},
					auto_select: {
						doc_type: "AutoSelectCase",
						mode: "case",
						value_source: member.case_tag,
						value_key: identifier,
					},
				});
			});
			expect(codesOf(reading)).toEqual([]);
			if (reading.doc === undefined)
				throw new Error("Expected the retained app");
			const entries = Object.values(reading.doc.forms).flatMap((form) =>
				(form.caseSelections ?? []).map((row) => row.source),
			);
			expect(entries).toContainEqual(
				expect.objectContaining({
					kind: "choose",
					under: expect.objectContaining({
						identifier,
						relationship: "extension",
					}),
				}),
			);
			expect(entries).toContainEqual(
				expect.objectContaining({ kind: "index", identifier }),
			);
			const built = expandDoc(reading.doc);
			const actions = built.modules
				.filter((menu) => menu.doc_type === "AdvancedModule")
				.flatMap((menu) => menu.forms)
				.flatMap((form) =>
					form.doc_type === "AdvancedForm"
						? form.actions.load_update_cases
						: [],
				);
			expect(actions).toContainEqual(
				expect.objectContaining({
					case_index: expect.objectContaining({ reference_id: identifier }),
				}),
			);
			expect(actions).toContainEqual(
				expect.objectContaining({
					auto_select: expect.objectContaining({
						mode: "case",
						value_key: identifier,
					}),
				}),
			);
		},
	);

	const NO_WORKER = "load-index-name-no-worker-runs-in-the-list-filter";
	const RUNS = "load-index-name-a-worker-runs-that-nova-does-not-hold";
	it.each([
		["me\u0301trique", NO_WORKER],
		["mét·rique", NO_WORKER],
		["1parent", NO_WORKER],
		["", NO_WORKER],
		["my parent", NO_WORKER],
		["აprobe", RUNS],
		["ʰparent", RUNS],
		["*", NO_WORKER],
		["my/parent", NO_WORKER],
		["@relationship", NO_WORKER],
		["parent ", RUNS],
		[" ʰparent", RUNS],
		["parent[1]", RUNS],
		["parent or true()", RUNS],
		["µparent", RUNS],
		["ns:*", RUNS],
	])(
		"reads the chosen load's connection %j as %s, once",
		async (identifier, entry) => {
			// HQ's build writes the name only into the load's case list filter,
			// `[index/<name>=…]`, so the name does what that filter does: no
			// worker runs one that does not parse, `index/*` (Core's case index
			// lookup stops), a path past an index or an attribute of the index
			// element (the list stops at a node no case holds); every other
			// filter lists cases (`proof/formplayer/test_advanced_index_unicode.py`).
			const { doc } = advancedFixture({
				formType: "registration",
				heldKind: true,
				operations: () => [
					{
						uuid: OP("own"),
						id: "household",
						action: "own",
						name: read("name"),
					},
				],
				configure: (built) => {
					built.modules[MEMBERS] = {
						...built.modules[MEMBERS],
						heldKind: "advanced",
					};
				},
			});
			const reading = await readMenusOf(doc, (app) => {
				const actions = app.modules[1].forms[0].actions as {
					load_update_cases: Record<string, unknown>[];
				};
				const member = actions.load_update_cases[1] as Record<string, unknown>;
				member.case_index = {
					...(member.case_index as object),
					reference_id: identifier,
				};
			});
			expect(codesOf(reading)).toEqual([`${F}/${entry}`]);
		},
	);

	it("gates the authored Unicode write on Android and keeps ASCII producer names on both platforms", () => {
		const { doc, formUuid } = registration([kid]);
		const edit = (before: BlueprintDoc, identifier: string) => {
			const operation: CaseOperation = {
				...kid,
				links: kid.links?.map((link) => ({ ...link, identifier })),
			};
			return mutationCommitVerdict(
				before,
				updateCaseOperationMutations(before, formUuid, operation),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
		};
		expect(edit(doc, "my.parent").ok).toBe(true);
		const blocked = edit(doc, "Ωprobe");
		if (blocked.ok) throw new Error("Web Apps cannot open this producer");
		expect(blocked.findings).toContainEqual(
			expect.objectContaining({
				code: "PLATFORM_FEATURE_UNAVAILABLE",
				details: expect.objectContaining({
					feature: "advanced-index-name-requires-android",
				}),
			}),
		);
		const android = produce(doc, (draft) => {
			draft.appSettings.runsOnlyOn = "android";
		});
		expect(edit(android, "Ωprobe").ok).toBe(true);
	});

	it("offers Android only for the Unicode producer and gates changes to its deployment platform", async () => {
		const { doc } = registration([kid]);
		const reading = await readCases(doc, {
			edit: (app) => {
				const opened = actionsOf(app).open_cases[1] as {
					case_indices: { reference_id: string }[];
				};
				opened.case_indices[0].reference_id = "Ωprobe";
			},
		});
		if (reading.whole?.kind !== "read")
			throw new Error(JSON.stringify(findingCodes(reading)));
		const { doc: held, declaration } = reading.whole.draft;
		expect(declaration.kind).toBe("choices");
		if (declaration.kind !== "choices")
			throw new Error("Expected the Android deployment choice");
		expect(declaration.choices.map(({ runsOnlyOn }) => runsOnlyOn)).toEqual([
			"android",
		]);

		for (const runsOnlyOn of [undefined, "web-apps", "android"] as const) {
			const declared = produce(held, (draft) => {
				if (runsOnlyOn === undefined) delete draft.appSettings.runsOnlyOn;
				else draft.appSettings.runsOnlyOn = runsOnlyOn;
			});
			const verdict = mutationCommitVerdict(
				declared,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (runsOnlyOn === "android") expect(verdict.ok).toBe(true);
			else {
				if (verdict.ok) throw new Error("Web Apps cannot open this producer");
				expect(verdict.findings).toContainEqual(
					expect.objectContaining({
						code: "PLATFORM_FEATURE_UNAVAILABLE",
						details: expect.objectContaining({
							feature: "advanced-index-name-requires-android",
						}),
					}),
				);
			}
		}
	});

	it.each([
		"my-parent",
		"my.parent",
		"my.",
		"my..parent",
		"my.2parent",
		"métrique",
		"mé-trique",
		"Équipe",
		"Ωprobe",
		"probe߀",
	])(
		"retains the %s open index through import and advanced Case Management emission",
		async (identifier) => {
			const { doc: registered } = registration([kid]);
			const doc = /[^\x20-\x7e]/.test(identifier)
				? editDoc(registered, (doc) => {
						doc.appSettings.runsOnlyOn = "android";
					})
				: registered;
			const reading = await readCases(doc, {
				edit: (app) => {
					const opens = actionsOf(app).open_cases;
					const indices = (
						opens[1] as { case_indices: Record<string, unknown>[] }
					).case_indices;
					(indices[0] as Record<string, unknown>).reference_id = identifier;
				},
			});
			if (reading.whole?.kind !== "read")
				throw new Error(JSON.stringify(findingCodes(reading)));
			const exactReferenceClaims = [
				...reading.ctx.close().claims.records(),
			].filter(
				(record) =>
					record.key === "schema:CaseIndex.reference_id" &&
					record.where.endsWith("/open_cases/1/case_indices/0/reference_id"),
			);
			expect(exactReferenceClaims).toMatchObject(
				!isCaseOperationLinkIdentifier(identifier)
					? [
							{
								entry: advancedCaseIndexNeedsAndroid(identifier)
									? `${F}/advanced-open-connection-unicode-name`
									: `${F}/advancedopencaseaction-case-indices-child-extension-one-or-many`,
								standing: "held",
							},
						]
					: [],
			);
			const held = reading.whole.draft.doc;
			const form = formNamed(held, "Under test");
			const opened = form.caseOperations?.find((operation) =>
				operation.links?.some((link) => link.identifier === identifier),
			);
			expect(opened?.links).toEqual([
				expect.objectContaining({
					identifier,
					relationship: "child",
				}),
			]);
			const wire = planFormCaseWire(held, form.uuid);
			if (wire.kind !== "advanced")
				throw new Error("Expected advanced Case Management");
			expect(wire.actions.open_cases[1]?.case_indices).toEqual([
				expect.objectContaining({
					reference_id: identifier,
					relationship: "child",
				}),
			]);
			if (opened === undefined)
				throw new Error("Expected the indexed operation");
			// A calculated name or a new target outside the entry's selected
			// cases makes this operation fall back to Save to Case.
			const candidateOperations: CaseOperation[] = [
				{
					...opened,
					name: term(literal("Named by a calculation")),
				},
				{
					...opened,
					links: opened.links?.map((link) => ({
						...link,
						target: {
							kind: "expression",
							expr: term(literal("a-case-outside-this-entry")),
						},
					})),
				},
			];
			for (const edited of candidateOperations) {
				const verdict = mutationCommitVerdict(
					held,
					updateCaseOperationMutations(held, form.uuid, edited),
					LOOKUP_CONTEXT_UNAVAILABLE,
				);
				const findings = verdict.ok ? [] : verdict.findings;
				if (!isCaseOperationLinkIdentifier(identifier)) {
					expect(findings).toContainEqual(
						expect.objectContaining({
							code: "CASE_OPERATION_LINK_INVALID",
							details: expect.objectContaining({
								operationUuid: opened.uuid,
								linkIdentifier: identifier,
							}),
						}),
					);
				} else {
					expect(findings.map((finding) => finding.code)).not.toContain(
						"CASE_OPERATION_LINK_INVALID",
					);
				}
			}
		},
	);

	it.each([
		["my/parent", "index-identifier-invalid-xml-local-name"],
		[".parent", "index-identifier-invalid-xml-local-name"],
		["my:parent", "index-identifier-invalid-xml-local-name"],
		["me\u0301trique", "index-identifier-unaddressable-in-worker-xpath"],
		["Øst→", "index-identifier-invalid-xml-local-name"],
		["mét·rique", "index-identifier-unaddressable-in-worker-xpath"],
		["µprobe", "index-identifier-invalid-xml-local-name"],
		["აprobe", "repeat-open-index-unavailable-on-either-worker"],
	])(
		"refuses the unsupported open index %s for %s",
		async (identifier, code) => {
			const { doc } = registration([kid]);
			const reading = await readCases(doc, {
				edit: (app) => {
					const opens = actionsOf(app).open_cases;
					const indices = (
						opens[1] as { case_indices: Record<string, unknown>[] }
					).case_indices;
					(indices[0] as Record<string, unknown>).reference_id = identifier;
				},
			});
			expect(findingCodes(reading)).toContain(`${F}/${code}`);
		},
	);

	it.each([
		[undefined, { type: "always" }, "child"],
		["web-apps", { type: "always" }, "child"],
		["android", { type: "always" }, "child"],
		[undefined, { type: "if", question: "/data/age", answer: "3" }, "child"],
		[
			undefined,
			{ type: "if", question: "/data/age", answer: "3" },
			"extension",
		],
		[undefined, { type: "always" }, "question"],
	] as const)(
		"offers the runtime reason for the top-level connection with platform %s and condition %j and relationship %s",
		async (runsOnlyOn, openCondition, relationship) => {
			const { doc: followup } = memberFollowup();
			const doc =
				runsOnlyOn === undefined
					? followup
					: editDoc(followup, (doc) => {
							doc.appSettings.runsOnlyOn = runsOnlyOn;
						});
			const reading = await readCases(doc, {
				edit: (app) => {
					const actions = actionsOf(app);
					const parent = actions.load_update_cases[0] as { case_tag: string };
					actions.open_cases = [
						{
							doc_type: "AdvancedOpenCaseAction",
							case_tag: "open_new_member",
							case_type: "member",
							name_update: { question_path: "/data/age" },
							repeat_context: "",
							open_condition: openCondition,
							close_condition: { type: "never" },
							case_indices: [
								{
									doc_type: "CaseIndex",
									tag: parent.case_tag,
									reference_id: "აprobe",
									relationship,
									...(relationship === "question" && {
										relationship_question: "/data/name",
									}),
								},
							],
						},
					];
				},
			});
			expect(reading.whole).toMatchObject({ kind: "account" });
			expect(reading.findings).toContainEqual(
				expect.objectContaining({
					code: `${F}/root-open-index-unavailable-on-either-worker`,
					standing: "fix-in-hq",
					detail: { name: "აprobe" },
				}),
			);
		},
	);

	it.each([
		["აprobe", true],
		["Ωprobe", false],
	] as const)(
		"refuses the never-run open's connection %s only where no worker reads it",
		async (identifier, refused) => {
			// HQ's build writes the index element and its bind whatever the open
			// condition (`xform.py::XFormCaseBlock.add_index_ref`): Web Apps saves the
			// instance as ASCII and Android API 23 cannot lex a Georgian letter.
			const { doc } = memberFollowup();
			const reading = await readCases(doc, {
				edit: (app) => {
					const actions = actionsOf(app);
					const parent = actions.load_update_cases[0] as { case_tag: string };
					actions.open_cases = [
						{
							doc_type: "AdvancedOpenCaseAction",
							case_tag: "open_new_member",
							case_type: "member",
							name_update: { question_path: "/data/age" },
							repeat_context: "",
							open_condition: { type: "never" },
							close_condition: { type: "never" },
							case_indices: [
								{
									doc_type: "CaseIndex",
									tag: parent.case_tag,
									reference_id: identifier,
									relationship: "child",
								},
							],
						},
					];
				},
			});
			const entry = `${F}/index-identifier-outside-an-xml-element-name`;
			if (!refused) {
				expect(findingCodes(reading)).not.toContain(entry);
				return;
			}
			expect(reading.findings).toContainEqual(
				expect.objectContaining({
					code: entry,
					standing: "fix-in-hq",
					detail: { name: identifier },
				}),
			);
		},
	);

	it.each([undefined, "web-apps", "android"] as const)(
		"refuses writing the Web-lexical Georgian connection with platform %s",
		async (runsOnlyOn) => {
			const { doc: registered } = registration([kid]);
			const doc =
				runsOnlyOn === undefined
					? registered
					: editDoc(registered, (doc) => {
							doc.appSettings.runsOnlyOn = runsOnlyOn;
						});
			const reading = await readCases(doc, {
				edit: (app) => {
					const opened = actionsOf(app).open_cases[1] as {
						case_indices: { reference_id: string }[];
					};
					opened.case_indices[0].reference_id = "აprobe";
				},
			});
			expect(findingCodes(reading)).toContain(
				`${F}/repeat-open-index-unavailable-on-either-worker`,
			);

			const baseline = await readCases(doc);
			if (baseline.whole?.kind !== "read")
				throw new Error(JSON.stringify(findingCodes(baseline)));
			const held = baseline.whole.draft.doc;
			const declared = produce(held, (draft) => {
				if (runsOnlyOn === undefined) delete draft.appSettings.runsOnlyOn;
				else draft.appSettings.runsOnlyOn = runsOnlyOn;
			});
			const form = formNamed(declared, "Under test");
			const indexed = form.caseOperations?.find(
				(operation) => operation.links?.length,
			);
			if (!indexed?.links)
				throw new Error("Expected an open operation with a connection");
			const verdict = mutationCommitVerdict(
				declared,
				updateCaseOperationMutations(declared, form.uuid, {
					...indexed,
					links: indexed.links.map((link) => ({
						...link,
						identifier: "აprobe",
					})),
				}),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (verdict.ok)
				throw new Error("The writer must be supported on the declared worker");
			expect(verdict.findings).toContainEqual(
				expect.objectContaining({
					code: "CASE_OPERATION_LINK_INVALID",
					details: expect.objectContaining({ linkIdentifier: "აprobe" }),
				}),
			);
		},
	);

	it("refuses an index whose relationship a question chooses under the entry its shape is, each once", async () => {
		const { doc } = registration([kid]);
		for (const [question, entry] of [
			["", `${F}/relationship-question-without-relationship-question`],
			[
				"/data/kids/kid_age",
				`${F}/caseindex-relationship-question-inside-a-repeat`,
			],
			[
				"/data/age",
				`${F}/caseindex-relationship-question-relationship-question-the-index-naming-an`,
			],
		] as const) {
			const reading = await readCases(doc, {
				edit: (app) => {
					const opens = actionsOf(app).open_cases;
					const index = (
						opens[1] as { case_indices: Record<string, unknown>[] }
					).case_indices[0] as Record<string, unknown>;
					index.relationship = "question";
					index.relationship_question = question;
				},
			});
			expect(
				findingCodes(reading).filter((code) => code === entry),
				question,
			).toHaveLength(1);
		}
	});

	it("reads an open action with no name, which HQ's build refuses, as unrecognized and never drops it", async () => {
		const { doc } = registration([kid]);
		const reading = await readCases(doc, {
			edit: (app) => {
				const opens = actionsOf(app).open_cases;
				(opens[1] as { name_update: Record<string, unknown> }).name_update = {
					question_path: "",
				};
			},
		});
		expect(
			reading.findings.filter(
				(one) =>
					one.code === "unrecognized" &&
					one.detail?.name === "schema:AdvancedOpenCaseAction.name_update",
			),
		).toHaveLength(1);
		expect(
			reading.forms
				.flatMap((form) => form.form.caseOperations ?? [])
				.filter((one) => one.action === "create"),
		).toEqual([]);
	});

	it("refuses a load indexed to a load stored before the one right before it", async () => {
		// HQ's editor indexes a load only to the load stored right before it
		// (`advanced/actions.js`, `subcase.write`), so an index past it is one
		// no editor makes.
		const { doc } = memberFollowup();
		const reading = await readCases(doc, {
			edit: (app) => {
				const loads = actionsOf(app).load_update_cases;
				const [household] = loads;
				if (household === undefined) throw new Error("The chain loads.");
				loads.splice(1, 0, {
					...structuredClone(household),
					case_tag: "load_household_again",
					case_properties: {},
				});
			},
		});
		expect(actionFindings(reading)).toContain(
			`${F}/loadupdateaction-case-index-tag-naming-a-load-other-than-the-one`,
		);
	});

	it("reads a load's saved-if-changed write as onlyIfChanged where the project space applies it, and as saved every time where it does not", async () => {
		const { doc } = memberFollowup();
		const edit = (app: AppJson) => {
			const loads = actionsOf(app).load_update_cases;
			const properties = (
				loads[loads.length - 1] as {
					case_properties: Record<string, Record<string, unknown>>;
				}
			).case_properties;
			(properties.age as Record<string, unknown>).update_mode = "edit";
		};
		const applied = await readCases(doc, { edit, saveOnlyEditedApplied: true });
		expect(findingCodes(applied).filter((code) => code.startsWith(F))).toEqual(
			[],
		);
		expect(
			applied.forms
				.flatMap((form) => form.form.caseOperations ?? [])
				.flatMap((operation) => operation.writes ?? [])
				.filter((write) => write.onlyIfChanged === true)
				.map((write) => write.property),
		).toEqual(["age"]);
		const unapplied = await readCases(doc, {
			edit,
			saveOnlyEditedApplied: false,
		});
		expect(
			findingCodes(unapplied).filter((code) => code.startsWith(F)),
		).toEqual([]);
	});

	it("writes a load's and an open action's name and owner saved only when changed as `edit` and reads them back as the facets' flags", async () => {
		const fixture = memberFollowup();
		const followup = {
			...fixture,
			doc: editDoc(fixture.doc, (doc) => {
				const own = doc.forms[fixture.formUuid]?.caseOperations?.[0];
				if (own === undefined)
					throw new Error("The fixture holds the own load.");
				Object.assign(own, {
					name: read("name"),
					nameOnlyIfChanged: true,
					owner: read("name"),
					ownerOnlyIfChanged: true,
				});
			}),
		};
		const withKid = registration([
			{ ...kid, owner: read("kid_name"), ownerOnlyIfChanged: true },
		]);
		const loadMode = (app: AppJson) => {
			const loads = actionsOf(app).load_update_cases;
			const properties = (
				loads[loads.length - 1] as {
					case_properties: Record<string, { update_mode: string }>;
				}
			).case_properties;
			return [properties.name?.update_mode, properties.owner_id?.update_mode];
		};
		const openMode = (app: AppJson) =>
			(
				actionsOf(app).open_cases.find(
					(open) => open.case_type === "member",
				) as { case_properties: Record<string, { update_mode: string }> }
			).case_properties.owner_id?.update_mode;
		let loadModes: unknown;
		let openModes: unknown;
		const readFollowup = await readCases(followup.doc, {
			saveOnlyEditedApplied: true,
			edit: (app) => {
				loadModes = loadMode(app);
			},
		});
		const readRegistration = await readCases(withKid.doc, {
			saveOnlyEditedApplied: true,
			edit: (app) => {
				openModes = openMode(app);
			},
		});
		expect(loadModes).toEqual(["edit", "edit"]);
		expect(openModes).toBe("edit");
		for (const reading of [readFollowup, readRegistration])
			expect(actionFindings(reading)).toEqual([]);
		const underTest = (reading: typeof readFollowup) =>
			reading.forms.find((form) => form.form.name === "Under test")?.form
				.caseOperations ?? [];
		expect(
			underTest(readFollowup).find((operation) => operation.action === "own"),
		).toMatchObject({ nameOnlyIfChanged: true, ownerOnlyIfChanged: true });
		expect(
			underTest(readRegistration).find(
				(operation) => operation.action === "create",
			),
		).toMatchObject({ ownerOnlyIfChanged: true });
	});

	describe("a written key outside Nova's property grammar, or one HQ's server stores apart", () => {
		// HQ's build holds every key of every advanced action, a load's and an open
		// action's, to `validate_property` with parents and its reserved words on the
		// last step (`AdvancedFormValidator.check_actions` over `get_all_actions` →
		// `check_case_properties`), and writes each key as the update's element
		// (`xform.py::make_case_elem`).
		const ILLEGAL = `${F}/update-key-failing-hq-s-grammar-or-in-case-reserved-words-json`;
		const NON_CORE = `${F}/update-key-holding-a-character-validate-property-accepts-that-is`;
		const NON_ASCII = `${F}/update-key-holding-a-non-ascii-core-name-character`;
		const CASES: readonly (readonly [string, string])[] = [
			["dob+1", ILLEGAL],
			["status", ILLEGAL],
			["date-opened", ILLEGAL],
			["case_name", ILLEGAL],
			["parent/stat+us", ILLEGAL],
			["parent/status", ILLEGAL],
			["age\n\n", ILLEGAL],
			// One trailing newline passes HQ's grammar, and lxml refuses it as a tag.
			["age\n", NON_CORE],
			["a½", NON_CORE],
			["a名字", NON_ASCII],
		];

		/** A whole reading of `doc` with `key` written to the case of `stored`'s map. */
		async function writing(
			doc: BlueprintDoc,
			key: string,
			stored: (app: MenuAppJson) => Record<string, unknown>,
		) {
			return readMenusOf(doc, (app) => {
				const properties = stored(app).case_properties as Record<
					string,
					unknown
				>;
				const [first] = Object.values(properties);
				properties[key] = first;
			});
		}

		it("refuses the worker's load's key the same way, once, with no second finding at the load", async () => {
			const { doc } = memberFollowup([
				{
					uuid: OP("worker"),
					id: "commcare_user",
					action: "update",
					caseType: "commcare-user",
					target: { kind: "worker-record" },
					writes: [{ property: "last_household", value: read("name") }],
				},
			]);
			const workerLoad = (app: MenuAppJson) => {
				const worker = actionsOf(app).load_update_cases.find(
					(load) => load.auto_select !== null,
				);
				if (worker === undefined)
					throw new Error("The form loads the worker's record.");
				return worker;
			};
			for (const [key, entry] of [
				["status", ILLEGAL],
				["mood\n", NON_CORE],
			] as const) {
				// The key replaces the load's one write, which would leave it writing nothing.
				const reading = await readMenusOf(doc, (app) => {
					const load = workerLoad(app);
					const [value] = Object.values(
						load.case_properties as Record<string, unknown>,
					);
					load.case_properties = { [key]: value };
				});
				expect(reading.outcome.defects, key).toEqual([]);
				expect(codesOf(reading), key).toEqual([entry]);
			}
			const readWorkerKey = await readMenusOf(doc, (app) => {
				const load = workerLoad(app);
				const [value] = Object.values(
					load.case_properties as Record<string, unknown>,
				);
				load.case_properties = { hq_user_id: value };
			});
			expect(codesOf(readWorkerKey)).toEqual([]);
			const workerWrite =
				readWorkerKey.doc &&
				formNamed(readWorkerKey.doc, "Under test").caseOperations?.find(
					(operation) =>
						operation.action === "update" &&
						operation.target.kind === "worker-record",
				);
			expect(workerWrite?.writes).toMatchObject([{ property: "hq_user_id" }]);
		});

		const lastLoad = (app: MenuAppJson) => {
			const loads = actionsOf(app).load_update_cases;
			return loads[loads.length - 1] as Record<string, unknown>;
		};
		const ownOpen = (app: MenuAppJson) => {
			const open = actionsOf(app).open_cases[0] as Record<string, unknown>;
			// The registration's own open action writes nothing but its name; give it
			// a write of the form's `age` to copy.
			open.case_properties = {
				...(open.case_properties as Record<string, unknown>),
				size: {
					...(open.name_update as Record<string, unknown>),
					question_path: "/data/age",
				},
			};
			return open;
		};

		for (const [surface, fixture, stored] of [
			["a load's", () => memberFollowup().doc, lastLoad],
			["an open action's", () => registration().doc, ownOpen],
		] as const)
			it(`reads ${surface} \`location_id\` and \`hq_user_id\` as writes of those keys`, async () => {
				// HQ's build writes a load's and an open action's keys into the case
				// block's `<update>` as it writes a basic update's
				// (`_create_casexml_advanced` → `add_case_updates`), where HQ's server
				// keeps the case's location and copies its external id
				// (`update_strategy.py::_apply_update_action`), as Nova's case store does.
				const doc = fixture();
				for (const key of ["location_id", "hq_user_id"]) {
					const reading = await writing(doc, key, stored);
					expect(reading.outcome.defects, key).toEqual([]);
					expect(codesOf(reading), key).toEqual([]);
					expect(
						Object.values(reading.doc?.forms ?? {}).flatMap((form) =>
							(form.caseOperations ?? []).flatMap((operation) =>
								(operation.writes ?? []).map((write) => write.property),
							),
						),
						key,
					).toContain(key);
				}
			});

		for (const [surface, fixture, stored] of [
			["a load's", () => memberFollowup().doc, lastLoad],
			["an open action's", () => registration().doc, ownOpen],
		] as const)
			it(`refuses ${surface} key under the row HQ's build gives it, at its key, never a defect`, async () => {
				const doc = fixture();
				// The pair: the map as Nova writes it reads with no finding.
				const plain = await writing(doc, "size", stored);
				expect(codesOf(plain)).toEqual([]);
				expect(plain.outcome.defects).toEqual([]);
				for (const [key, entry] of CASES) {
					const reading = await writing(doc, key, stored);
					expect(reading.outcome.defects, key).toEqual([]);
					const found = reading.findings.filter((one) => one.code === entry);
					expect(found, key).toHaveLength(1);
					expect(found[0]?.detail?.name, key).toBe(key);
					expect(
						codesOf(reading).filter((code) => code.startsWith("unrecognized")),
						key,
					).toEqual([]);
				}
			});

		for (const [surface, fixture, stored] of [
			["a load's", () => memberFollowup().doc, lastLoad],
			["an open action's", () => registration().doc, ownOpen],
		] as const)
			it(`keeps ${surface} write keys beyond the Data Dictionary limit`, async () => {
				for (const length of [255, 256, 1024]) {
					const key = "a".repeat(length);
					const reading = await writing(fixture(), key, stored);
					expect(reading.outcome.defects).toEqual([]);
					expect(codesOf(reading)).toEqual([]);
					expect(
						Object.values(reading.doc?.forms ?? {}).flatMap((form) =>
							(form.caseOperations ?? []).flatMap(({ writes }) =>
								(writes ?? []).map(({ property }) => property),
							),
						),
					).toContain(key);
				}
			});

		// A non-ASCII key Android reads is a write Nova keeps as written, under its own row,
		// so a reading of an app made in CommCare HQ counts the entry the lane's
		// variants exhibit. An ASCII key is the pair, counted under no such row.
		const ANDROID_KEY = `${F}/advanced-case-property-unicode-name`;
		for (const [surface, fixture, stored] of [
			["a load's", () => memberFollowup().doc, lastLoad],
			["an open action's", () => registration().doc, ownOpen],
		] as const)
			it(`claims ${surface} Android-readable Unicode key under its own row and keeps the write`, async () => {
				const plain = await writing(fixture(), "size_note", stored);
				expect(codesOf(plain)).toEqual([]);
				expect(plain.outcome.claims.counts[ANDROID_KEY] ?? 0).toBe(0);
				for (const key of ["aЖ١", "aéΩ"]) {
					const reading = await writing(fixture(), key, stored);
					expect(reading.outcome.defects, key).toEqual([]);
					expect(codesOf(reading), key).toEqual([]);
					expect(reading.outcome.claims.counts[ANDROID_KEY], key).toBe(1);
					expect(
						Object.values(reading.doc?.forms ?? {}).flatMap((form) =>
							(form.caseOperations ?? []).flatMap(({ writes }) =>
								(writes ?? []).map(({ property }) => property),
							),
						),
						key,
					).toContain(key);
				}
			});

		// HQ's build writes a key whose question is an `<upload>` into the block's
		// `<attachment>`, not its `<update>` (`XFormCaseBlock.add_case_updates` over
		// `is_attachment`), so HQ's server neither stores it as the case's location nor
		// copies it to the external id: the write is the upload question's row alone.
		const UPLOAD = `${F}/update-from-an-upload-question-attachment-mode`;

		/** The fixture with an image question at the form under test's root, which writes nothing. */
		function withPhoto(fixture: {
			readonly doc: BlueprintDoc;
			readonly formUuid: Uuid;
		}): BlueprintDoc {
			return produce(fixture.doc, (draft) => {
				const uuid = testUuid("adv-photo");
				draft.fields[uuid] = {
					uuid,
					kind: "image",
					id: "photo",
					label: proseText("Photo"),
				} as never;
				draft.fieldOrder[fixture.formUuid]?.push(uuid);
				rebuildFieldParent(draft);
			});
		}

		/** A whole reading with `key` written from the image question in `stored`'s map. */
		function fromPhoto(
			doc: BlueprintDoc,
			key: string,
			stored: (app: MenuAppJson) => Record<string, unknown>,
			only = false,
		) {
			return readMenusOf(doc, (app) => {
				const load = stored(app);
				const properties = load.case_properties as Record<string, unknown>;
				const [first] = Object.values(properties);
				const write = {
					...(first as Record<string, unknown>),
					question_path: "/data/photo",
				};
				load.case_properties = only
					? { [key]: write }
					: { ...properties, [key]: write };
			});
		}

		for (const [surface, fixture, stored] of [
			["a load's", () => withPhoto(memberFollowup()), lastLoad],
			["an open action's", () => withPhoto(registration()), ownOpen],
		] as const)
			it(`reads ${surface} \`location_id\` and \`hq_user_id\` from an upload question as the upload question's write, as any key from one reads`, async () => {
				const doc = fixture();
				// The pair: a key HQ's server keeps as a property, read from the image question.
				const plain = await fromPhoto(doc, "size", stored);
				expect(codesOf(plain)).toEqual([UPLOAD]);
				expect(plain.outcome.defects).toEqual([]);
				for (const key of ["location_id", "hq_user_id"]) {
					const reading = await fromPhoto(doc, key, stored);
					expect(reading.outcome.defects, key).toEqual([]);
					expect(codesOf(reading), key).toEqual([UPLOAD]);
					expect(reading.findings[0]?.detail?.name, key).toBe(key);
				}
			});

		// HQ's build writes the reached case's block with the same attachment
		// test (`make_parent_case_block` → `add_case_updates`), so a key through
		// a link from an upload is the upload question's write too. The first
		// load is chosen under no other, so its page admits a `/` key.
		const firstLoad = (app: MenuAppJson) =>
			actionsOf(app).load_update_cases[0] as Record<string, unknown>;
		it.each(["host/size", "user/parent/size"])(
			"reads a first load's `%s` from an upload question as the upload question's write",
			async (key) => {
				const reading = await fromPhoto(
					withPhoto(memberFollowup()),
					key,
					firstLoad,
				);
				expect(reading.outcome.defects).toEqual([]);
				expect(codesOf(reading)).toEqual([UPLOAD]);
			},
		);

		it("reads the worker's load whose one write is from an upload question as that write's finding alone, never as a load writing nothing", async () => {
			const { doc, formUuid } = memberFollowup([
				{
					uuid: OP("worker"),
					id: "commcare_user",
					action: "update",
					caseType: "commcare-user",
					target: { kind: "worker-record" },
					writes: [{ property: "last_household", value: read("name") }],
				},
			]);
			const workerLoad = (app: MenuAppJson) => {
				const worker = actionsOf(app).load_update_cases.find(
					(load) => load.auto_select !== null,
				);
				if (worker === undefined)
					throw new Error("The form loads the worker's record.");
				return worker;
			};
			for (const key of ["last_household", "location_id", "hq_user_id"]) {
				const reading = await fromPhoto(
					withPhoto({ doc, formUuid }),
					key,
					workerLoad,
					true,
				);
				expect(reading.outcome.defects, key).toEqual([]);
				expect(codesOf(reading), key).toEqual([UPLOAD]);
			}
		});
	});

	it("reads an open action that names Nova's owner node of no owner as unowned", async () => {
		const { doc } = registration([
			{
				uuid: OP("pet"),
				id: "pet",
				action: "create",
				caseType: "pet",
				target: { kind: "new" },
				name: read("name"),
				owner: unowned(),
			},
		]);
		const reading = await readCases(doc);
		const pet = reading.forms
			.flatMap((form) => form.form.caseOperations ?? [])
			.find((operation) => operation.action === "create");
		expect(pet?.owner).toEqual(unowned());
	});

	it("reads an open action whose indices are all extensions and that names no owner as unowned, as HQ's build leaves it", async () => {
		const extension = (owner?: CaseOperation["owner"]): CaseOperation => ({
			...kid,
			...(owner !== undefined && { owner }),
			links: (kid.links ?? []).map((link) => ({
				...link,
				relationship: "extension" as const,
			})),
		});
		// Nova's export of an unowned extension case names no `owner_id`, the
		// shape HQ's page stores for one (`autoset_owner_id_for_advanced_action`).
		const { doc } = registration([extension(unowned())]);
		const opens = (app: AppJson) => actionsOf(app).open_cases;
		let stored: Record<string, unknown> | undefined;
		const reading = await readCases(doc, {
			edit: (app) => {
				stored = opens(app)[1]?.case_properties as Record<string, unknown>;
			},
		});
		expect(stored).toBeDefined();
		expect(stored).not.toHaveProperty("owner_id");
		expect(actionFindings(reading)).toEqual([]);
		expect(findingCodes(reading)).toEqual([]);
		const member = reading.forms
			.flatMap((form) => form.form.caseOperations ?? [])
			.find((operation) => operation.action === "create");
		expect(member?.owner).toEqual(unowned());
		// The worker's extension case carries Nova's owner node, which reads as no owner.
		const worker = await readCases(registration([extension()]).doc);
		expect(actionFindings(worker)).toEqual([]);
		expect(
			worker.forms
				.flatMap((form) => form.form.caseOperations ?? [])
				.find((operation) => operation.action === "create")?.owner,
		).toBeUndefined();
	});

	describe("a preload on an earlier load, which HQ's build reads from that load's own case", () => {
		const OTHER_CASE = `${F}/index-path-through-a-case-type-the-app-does-not-fix`;
		/** The form's stored actions with a preload of the case's name into `name` on load `at`. */
		const preloadOn = (at: number) => (app: MenuAppJson) => {
			const load = actionsOf(app).load_update_cases[at] as Record<
				string,
				unknown
			>;
			load.preload = { "/data/name": "name" };
		};
		/** The default a whole reading gives the form under test's question `name`. */
		const nameDefault = (doc: BlueprintDoc | undefined) =>
			(
				Object.values(doc?.fields ?? {}).find((field) => field.id === "name") as
					| { readonly default_value?: unknown }
					| undefined
			)?.default_value;
		/** What a whole reading assigns the form under test's question `name`
		 *  when the form opens: the load's own record and the property it
		 *  copies (`FormOpeningAssignment`), with no starting value of its own. */
		const nameAssignment = (doc: BlueprintDoc | undefined) => {
			const name = Object.values(doc?.fields ?? {}).find(
				(field) => field.id === "name",
			);
			const rows = Object.values(doc?.forms ?? {}).flatMap(
				(form) => form.openingAssignments ?? [],
			);
			const row = rows.find((assignment) => assignment.field === name?.uuid);
			return (
				row && {
					source: row.source.kind,
					property: row.property,
					...(row.via && { via: row.via }),
				}
			);
		};
		const householdName = { source: "selection", property: "case_name" };
		/** Visits chosen under Members, which holds households chosen under a household:
		 *  the chain household, household, visit, the form's own last. */
		const visitUnderTwoHouseholds = () =>
			advancedFixture({
				formType: "followup",
				menu: "visits",
				configure: (built) => {
					// A household chosen under a household: HQ's build refuses that
					// as a basic menu's `parent_select` (`validate_parent_select`),
					// and an advanced menu loads it through its named index instead.
					built.modules[MEMBERS] = {
						...built.modules[MEMBERS],
						caseType: "household",
						heldKind: "advanced",
					} as never;
					built.modules[VISITS] = {
						...built.modules[VISITS],
						parentCaseModuleUuid: MEMBERS,
					} as never;
				},
				operations: () => [
					{
						uuid: OP("own"),
						id: "visit",
						action: "own",
						writes: [{ property: "remark", value: read("name") }],
					},
				],
			});

		it("reads it as the read of the load's case type where the type sits that deep", async () => {
			const { doc } = memberFollowup();
			const reading = await readMenusOf(doc, preloadOn(0));
			expect(codesOf(reading)).toEqual([]);
			expect(nameDefault(reading.doc)).toBeUndefined();
			expect(nameAssignment(reading.doc)).toEqual(householdName);
		});

		it("refuses a preloaded property HQ's build refuses, and reads `owner_id`, which it does not", async () => {
			// `LoadUpdateAction.get_property_names` → `check_case_properties`: a reserved word or a
			// name outside the grammar keeps the form out of HQ's build.
			const { doc } = memberFollowup();
			const ILLEGAL = `${F}/update-key-failing-hq-s-grammar-or-in-case-reserved-words-json`;
			for (const property of ["status", "case_type", "dob+1"]) {
				const reading = await readMenusOf(doc, (app) => {
					const load = actionsOf(app).load_update_cases[0] as Record<
						string,
						unknown
					>;
					load.preload = { "/data/name": property };
				});
				expect(codesOf(reading), property).toContain(ILLEGAL);
			}
			const owner = await readMenusOf(doc, (app) => {
				const load = actionsOf(app).load_update_cases[0] as Record<
					string,
					unknown
				>;
				load.preload = { "/data/name": "owner_id" };
			});
			expect(codesOf(owner)).toEqual([]);
			expect(nameAssignment(owner.doc)).toEqual({
				source: "selection",
				property: "owner_id",
			});
		});

		it("reads a property HQ's grammar takes for its trailing newline as the element CommCare reads", async () => {
			// `validate_property` matches with `re.match` and a closing `$`, which takes one
			// trailing newline; HQ's build maps neither `name` nor `owner_id` spelled so, and
			// Core's lexer drops the newline: the load reads the child element of the name.
			const { doc } = memberFollowup();
			const preloadOf = (property: string) =>
				readMenusOf(doc, (app) => {
					const load = actionsOf(app).load_update_cases[0] as Record<
						string,
						unknown
					>;
					load.preload = { "/data/name": property };
				});
			const named = await preloadOf("case_name\n");
			expect(codesOf(named)).toEqual([]);
			expect(nameAssignment(named.doc)).toEqual(householdName);
			expect(named.doc).toEqual((await preloadOf("name")).doc);
			for (const property of ["name", "status", "owner_id"]) {
				const reading = await preloadOf(`${property}\n`);
				expect(codesOf(reading), property).toEqual([]);
				expect(reading.outcome.defects, property).toEqual([]);
				expect(nameDefault(reading.doc)).toMatchObject({
					kind: "project",
					of: {
						where: [
							{
								right: {
									term: {
										kind: "form-case",
										caseType: "household",
										property: "case_id",
									},
								},
							},
						],
					},
					value: { kind: "restored-property", name: property },
				});
			}
			expect(codesOf(await preloadOf("index\n"))).toContain(
				`${F}/a-source-only-record-load-with-no-equivalent-editable-initial-value`,
			);
		});

		it.each([
			["prénom", { source: "selection", property: "prénom" }],
			["p中", undefined],
			[
				"my-index/village",
				{
					source: "selection",
					property: "village",
					via: [{ identifier: "my-index" }],
				},
			],
			[
				"clinique-é/name",
				{
					source: "selection",
					property: "case_name",
					via: [{ identifier: "clinique-é" }],
				},
			],
		])(
			"reads an exact preload name %s if the worker can reach it",
			async (property, expected) => {
				const { doc } = memberFollowup();
				const reading = await readMenusOf(doc, (app) => {
					const load = actionsOf(app).load_update_cases[0] as Record<
						string,
						unknown
					>;
					load.preload = { "/data/name": property };
				});
				expect(reading.outcome.defects).toEqual([]);
				expect(nameAssignment(reading.doc)).toEqual(expected);
				if (expected) expect(codesOf(reading)).toEqual([]);
				else expect(codesOf(reading).length).toBeGreaterThan(0);
			},
		);

		it("reads one on the load next to the own where the load before it shares its type", async () => {
			const { doc } = visitUnderTwoHouseholds();
			const plain = await readMenusOf(doc, (app) => {
				expect(
					actionsOf(app).load_update_cases.map((one) => one.case_type),
				).toEqual(["household", "household", "visit"]);
			});
			expect(codesOf(plain)).toEqual([]);
			// The read walks one `parent` index from the visit: the household HQ reads it from.
			const reading = await readMenusOf(doc, preloadOn(1));
			expect(codesOf(reading)).toEqual([]);
			expect(nameDefault(reading.doc)).toBeUndefined();
			expect(nameAssignment(reading.doc)).toEqual(householdName);
		});

		it("holds one on a load a read of its type from the form's own record does not reach, as that load's own value", async () => {
			// HQ reads a load's preload from that load's own case
			// (`XForm.add_case_preloads`), so the assignment names the load and
			// walks no index from the form's own record.
			const { doc } = visitUnderTwoHouseholds();
			const reading = await readMenusOf(doc, preloadOn(0));
			expect(codesOf(reading)).not.toContain(OTHER_CASE);
			expect(nameAssignment(reading.doc)).toEqual(householdName);
			// Members holds households too: a household chosen under a household.
			const { doc: twoHouseholds } = advancedFixture({
				formType: "followup",
				menu: "members",
				configure: (built) => {
					built.modules[MEMBERS] = {
						...built.modules[MEMBERS],
						caseType: "household",
					} as never;
				},
				operations: () => [
					{
						uuid: OP("own"),
						id: "household",
						action: "own",
						writes: [{ property: "remark", value: read("name") }],
					},
				],
			});
			expect(codesOf(await readMenusOf(twoHouseholds))).toEqual([]);
			const own = await readMenusOf(twoHouseholds, preloadOn(0));
			expect(codesOf(own)).not.toContain(OTHER_CASE);
			expect(nameAssignment(own.doc)).toEqual(householdName);
		});

		it("reads one reached through an index other than `parent` where the read walks that index", async () => {
			// The app links a member to its household as `mother`, so Nova's chain chooses
			// the member by that index, and a read of the household walks `index/mother`
			// from the member (`caseTypeDepths.ts::caseTypeHopMap`): the case HQ loads.
			const { doc } = advancedFixture({
				formType: "followup",
				menu: "members",
				configure: (built) => {
					const remark = built.fieldOrder[HOUSEHOLD_VISIT]?.[0] as Uuid;
					built.forms[HOUSEHOLD_VISIT] = {
						...built.forms[HOUSEHOLD_VISIT],
						caseOperations: [
							{
								uuid: OP("baby"),
								id: "baby",
								action: "create",
								caseType: "member",
								target: { kind: "new" },
								name: term(formField(remark)),
								links: [
									{
										identifier: "mother",
										targetType: "household",
										target: { kind: "session" },
										relationship: "child",
									},
								],
							},
						],
					} as never;
				},
				operations: () => [
					{
						uuid: OP("own"),
						id: "member",
						action: "own",
						writes: [{ property: "age", value: read("age") }],
					},
				],
			});
			const plain = await readMenusOf(doc, (app) => {
				const [, own] = actionsOf(app).load_update_cases;
				const index = own?.case_index as
					| { readonly reference_id?: unknown }
					| undefined;
				expect(index?.reference_id).toBe("mother");
			});
			expect(codesOf(plain)).toEqual([]);
			const reading = await readMenusOf(doc, preloadOn(0));
			expect(codesOf(reading)).toEqual([]);
			expect(nameDefault(reading.doc)).toBeUndefined();
			expect(nameAssignment(reading.doc)).toEqual(householdName);
		});

		it("adds no refusal of its own on a load whose index the app's links do not name", async () => {
			// No link of the app joins a member to its household, and HQ chose the member by
			// `index/mother`: the load itself is what the reading cannot hold. A preload on
			// the household load reads that load's own case, so it walks no index and adds
			// nothing to what the reading gives without it.
			const { doc } = memberFollowup();
			const renamed = (app: MenuAppJson) => {
				const [, own] = actionsOf(app).load_update_cases;
				(own?.case_index as Record<string, unknown>).reference_id = "mother";
			};
			const plain = await readMenusOf(doc, renamed);
			const reading = await readMenusOf(doc, (app) => {
				renamed(app);
				preloadOn(0)(app);
			});
			expect(codesOf(reading)).not.toContain(OTHER_CASE);
			expect(codesOf(reading)).toEqual(codesOf(plain));
			expect(reading.outcome.defects).toEqual([]);
		});
	});

	it("reaches the record named by a worker data key and keeps its write on that record", async () => {
		const { doc } = memberFollowup([
			{
				uuid: OP("worker"),
				id: "commcare_user",
				action: "update",
				caseType: "commcare-user",
				target: { kind: "worker-record" },
				writes: [{ property: "last_household", value: read("name") }],
			},
		]);
		const reading = await readCases(doc, {
			edit: (app) => {
				const worker = actionsOf(app).load_update_cases.find(
					(load) => load.auto_select !== null,
				);
				if (worker === undefined)
					throw new Error("The form loads the worker's record.");
				worker.auto_select = {
					doc_type: "AutoSelectCase",
					mode: "user",
					value_source: "",
					value_key: "district",
				};
			},
		});
		expect(
			reading.whole?.kind === "account" ? reading.whole.findings : [],
		).toEqual([]);
		if (reading.whole?.kind !== "read") throw new Error("Expected a held read");
		const opened = formNamed(reading.whole.draft.doc, "Under test");
		const selected = opened.caseSelections?.find(
			(row) => row.source.kind === "worker-data",
		);
		expect(selected?.source).toEqual({
			kind: "worker-data",
			property: { kind: "session-user", field: "district" },
		});
		const change = opened.caseOperations?.find((row) =>
			row.writes?.some((write) => write.property === "last_household"),
		);
		if (!selected) throw new Error("Expected the worker's record supply");
		expect(change?.target).toEqual({
			kind: "expression",
			expr: term({
				kind: "session-datum",
				datum: { kind: "form-selection", selection: selected.uuid },
			}),
		});
	});

	it("claims every key of the worker's load Nova writes, and refuses one indexed to another load", async () => {
		const { doc } = memberFollowup([
			{
				uuid: OP("worker"),
				id: "commcare_user",
				action: "update",
				caseType: "commcare-user",
				target: { kind: "worker-record" },
				writes: [{ property: "last_household", value: read("name") }],
			},
		]);
		const whole = await readCases(doc);
		expect(actionFindings(whole)).toEqual([]);
		const indexed = await readCases(doc, {
			edit: (app) => {
				const loads = actionsOf(app).load_update_cases;
				const worker = loads.find((load) => load.auto_select !== null);
				if (worker === undefined)
					throw new Error("The form loads the worker's record.");
				worker.case_index = {
					doc_type: "CaseIndex",
					tag: loads[0]?.case_tag,
					reference_id: "parent",
					relationship: "child",
					relationship_question: "",
				};
			},
		});
		expect(findingCodes(indexed)).toContain(
			`${F}/loadupdateaction-case-index-on-an-auto-selected-load-or-on-the`,
		);
	});

	it("refuses open actions of one repeat that share the row's block, and reads them where two are indexed", async () => {
		const visit: CaseOperation = {
			uuid: OP("kid-visit"),
			id: "visit",
			action: "create",
			caseType: "visit",
			target: { kind: "new" },
			name: read("kid_name"),
			forEach: { repeat: U("kids") },
			links: [
				{
					identifier: "member",
					targetType: "member",
					target: { kind: "op", opUuid: OP("kid") },
					relationship: "child",
				},
			],
		};
		const { doc } = registration([kid, visit]);
		const nested = await readCases(doc);
		expect(actionFindings(nested)).toEqual([]);
		// One of the two indexed: HQ's build writes both blocks at the row's one `case`.
		const shared = await readCases(doc, {
			edit: (app) => {
				const open = actionsOf(app).open_cases.find(
					(one) => one.case_type === "visit",
				);
				if (open === undefined) throw new Error("The form opens a visit.");
				open.case_indices = [];
			},
		});
		expect(findingCodes(shared)).toContain(
			`${F}/two-or-more-open-actions-whose-repeat-context-is-one-repeat`,
		);
	});

	it.each(["parent", "outside.enrollment", "métrique"])(
		"keeps the named parent choice %s independent of the app's writers",
		async (identifier) => {
			const { doc } = memberFollowup();
			const reading = await readCases(doc, {
				edit: (app) => {
					const parent = actionsOf(app).load_update_cases.at(-1)?.case_index;
					Object.assign(parent as object, { reference_id: identifier });
				},
			});
			if (reading.whole?.kind !== "read")
				throw new Error(JSON.stringify(findingCodes(reading)));
			const adopted = reading.whole.draft.doc;
			const menu = Object.values(adopted.modules).find(
				(module) => module.name === doc.modules[MEMBERS]?.name,
			);
			expect(menu?.parentCaseLink).toEqual({
				parentUuid: menu?.parentCaseModuleUuid,
				identifier,
			});
			expect(
				actionsOf(
					expandDoc(adopted) as unknown as AppJson,
				).load_update_cases.at(-1)?.case_index,
			).toMatchObject({ reference_id: identifier });
		},
	);

	it("keeps each named choice when the intermediate menu has its own route", async () => {
		const { doc } = advancedFixture({
			formType: "followup",
			menu: "visits",
			configure: (built) => {
				built.modules[VISITS].parentCaseModuleUuid = MEMBERS;
			},
			operations: () => [
				{
					uuid: OP("own"),
					id: "visit",
					action: "own",
					writes: [{ property: "remark", value: read("name") }],
				},
			],
		});
		const reading = await readCases(doc, {
			edit: (app) => {
				const loads = actionsOf(app).load_update_cases;
				if (loads.length !== 3) throw new Error("Expected three source loads");
				Object.assign(loads[1].case_index as object, {
					reference_id: "external.enrollment",
				});
				Object.assign(loads[2].case_index as object, {
					reference_id: "external.referral",
				});
			},
		});
		if (reading.whole?.kind !== "read")
			throw new Error(JSON.stringify(findingCodes(reading)));
		const adopted = reading.whole.draft.doc;
		const form = formNamed(adopted, "Under test");
		expect(form.caseSelections?.map((choice) => choice.source)).toMatchObject([
			{ kind: "choose" },
			{ kind: "choose", under: { identifier: "external.enrollment" } },
			{ kind: "choose", under: { identifier: "external.referral" } },
		]);
	});

	it("does not prepend the parent of the form's first chosen list", async () => {
		const { doc } = advancedFixture({
			formType: "followup",
			menu: "visits",
			configure: (built) => {
				built.modules[MEMBERS].heldKind = "advanced";
				built.modules[VISITS].parentCaseModuleUuid = MEMBERS;
				built.formOrder[VISITS] = [built.formOrder[VISITS].at(-1) as Uuid];
			},
			operations: () => [
				{
					uuid: OP("own"),
					id: "visit",
					action: "own",
					writes: [{ property: "remark", value: read("name") }],
				},
			],
		});
		const reading = await readCases(doc, {
			edit: (app) => {
				const loads = actionsOf(app).load_update_cases;
				loads.shift();
				const [member, visit] = loads;
				member.case_tag = "load_member0";
				member.case_index = {
					doc_type: "CaseIndex",
					tag: null,
					reference_id: null,
				};
				visit.case_tag = "load_visit1";
				Object.assign(visit.case_index as object, { tag: member.case_tag });
			},
		});
		if (reading.whole?.kind !== "read")
			throw new Error(JSON.stringify(findingCodes(reading)));
		const adopted = reading.whole.draft.doc;
		const form = formNamed(adopted, "Under test");
		expect(
			formCaseSelections(adopted, form.uuid).map(({ caseType }) => caseType),
		).toEqual(["member", "visit"]);
	});

	it("keeps a separately declared relationship kind that the menu does not test", async () => {
		const { doc: followup, formUuid } = memberFollowup();
		const doc = editDoc(followup, (doc) => {
			doc.modules[MEMBERS].parentCaseLink = {
				parentUuid: HOUSEHOLDS,
				identifier: "parent",
			};
		});
		const known = knownCaseTypesOf(doc);
		expect(known.targetOf("member", "parent")).toEqual({
			caseType: "household",
			relationship: "child",
		});
		const outcome = await readCases(doc, {
			input: (input) => ({ ...input, held: heldAppOf(doc) }),
		});
		if (outcome.whole?.kind !== "read")
			throw new Error(JSON.stringify(findingCodes(outcome)));
		expect(
			outcome.whole.draft.doc.caseTypes?.find(({ name }) => name === "member"),
		).toMatchObject({
			parent_type: "household",
			relationship: "child",
		});
		const withWriter = produce(doc, (draft) => {
			draft.forms[formUuid].caseOperations?.push({
				uuid: OP("write-parent"),
				id: "create_member",
				action: "create",
				caseType: "member",
				target: { kind: "new" },
				name: read("name"),
				links: [
					{
						identifier: "parent",
						relationship: "child",
						targetType: "household",
						target: { kind: "expression", expr: chosen(HOUSEHOLDS) },
					},
				],
			});
		});
		expect(
			knownCaseTypesOf(withWriter).targetOf("member", "parent"),
		).toBeUndefined();
	});

	/** `doc` with a member create linked to its household under each of two
	 *  names in every follow-up: no one chain index, the `chain-index` blocker. */
	const withTwoLinkNames = (doc: BlueprintDoc): BlueprintDoc =>
		produce(doc, (draft) => {
			draft.forms = {
				...doc.forms,
				...Object.fromEntries(
					Object.entries(doc.forms).map(([uuid, form]) => [
						uuid,
						form.type === "registration" || form.type === "survey"
							? form
							: {
									...form,
									caseOperations: [
										...(form.caseOperations ?? []),
										...(["parent", "household"] as const).map(
											(identifier): CaseOperation => ({
												uuid: OP(`link-${uuid}-${identifier}`),
												id: `link_${identifier}`,
												action: "create",
												caseType: "member",
												target: { kind: "new" },
												name: read("name"),
												links: [
													{
														identifier,
														targetType: "household",
														target: { kind: "session" },
														relationship: "child",
													},
												],
											}),
										),
									],
								},
					]),
				),
			};
		});

	/** The members follow-up whose update names the household by `household`,
	 *  read, with its members menu. */
	const membersRead = async () => {
		const { doc } = memberFollowup([
			{
				uuid: OP("parent"),
				id: "household",
				action: "update",
				caseType: "household",
				target: { kind: "expression", expr: chosen(HOUSEHOLDS) },
				writes: [{ property: "remark", value: read("name") }],
			},
		]);
		const reading = await readCases(doc);
		const members = reading.ctx.draft.modules.find(
			(module) => module.module.name === doc.modules[MEMBERS]?.name,
		);
		if (members === undefined)
			throw new Error("The app holds the members menu.");
		return { doc, reading, members };
	};

	// No source CommCare HQ holds reaches a kind blocker no entry refuses
	// (`advancedModuleKind.retained.test.ts`): a document the settle leaves
	// blocked is the reader's own defect, so the reading still refuses it. Each
	// guard runs on a fresh context over the same input, whose books hold only
	// what the guard raises.
	it("makes an advanced menu Nova would write basic the reader's defect", async () => {
		const { doc, reading, members } = await membersRead();
		const blocked = withTwoLinkNames(doc);
		const menu = { ...members, uuid: MEMBERS };
		expect(
			advancedKindBlockers(blocked, MEMBERS).map((one) => one.kind),
		).toEqual(["chain-index"]);
		const ctx = readContext(reading.ctx.input);
		// The menu's own settle claims nothing for a menu sent back basic.
		settleAdvancedMenu(ctx, blocked, menu);
		expect(ctx.accounting.findings()).toEqual([]);
		guardAdvancedKind(ctx, blocked, menu);
		expect(
			ctx.accounting
				.findings()
				.map((one) => [one.code, one.place, one.detail.name]),
		).toEqual([["unrecognized", members.place, "schema:AdvancedModule"]]);
		const { defects } = ctx.close();
		expect(defects).toEqual([
			{
				place: members.place,
				name: "schema:AdvancedModule",
				why: readerDefect.advancedKindUnplaced(members.place, "chain-index"),
			},
		]);
	});

	it("leaves a blocked advanced menu to a finding standing in it", async () => {
		const { doc, reading, members } = await membersRead();
		const form = members.forms[0];
		if (form === undefined) throw new Error("The members menu holds a form.");
		const ctx = readContext(reading.ctx.input);
		// A finding at the menu's form: the reading is already an account.
		ctx.accounting.circumstance("unrecognized", form.place, {
			name: "schema:AdvancedForm",
		});
		guardAdvancedKind(ctx, withTwoLinkNames(doc), {
			...members,
			uuid: MEMBERS,
		});
		expect(ctx.accounting.findings().map((one) => one.place)).toEqual([
			form.place,
		]);
		expect(ctx.close().defects).toEqual([]);
	});

	for (const [why, change, expected] of [
		[
			"with a retained inline-search setting",
			{ caseSearchConfig: { formsReadSearch: true } },
			[],
		],
		[
			"whose case list menu item is narrowed (its cases are chosen after a parent's)",
			{ caseListMenuItem: {} },
			[],
		],
	] as const)
		it(`accounts for the independent list item on an advanced menu ${why}`, async () => {
			const { doc } = memberFollowup();
			const reading = await readCases(doc);
			const members = reading.ctx.draft.modules.find(
				(module) => module.module.name === doc.modules[MEMBERS]?.name,
			);
			if (members === undefined)
				throw new Error("The app holds the members menu.");
			const blocked = {
				...doc,
				modules: {
					...doc.modules,
					[MEMBERS]: { ...doc.modules[MEMBERS], ...change },
				},
			} as typeof doc;
			const before = reading.ctx.accounting.findings().length;
			settleAdvancedMenu(reading.ctx, blocked, { ...members, uuid: MEMBERS });
			const raised = reading.ctx.accounting.findings().slice(before);
			expect(raised.map((one) => one.code)).toEqual(expected);
		});

	it("reads an open action with a close back with the close sharing its place", async () => {
		const { doc } = registration([kid]);
		const reading = await readCases(doc, {
			edit: (app) => {
				const open = actionsOf(app).open_cases.find(
					(one) => one.case_type === "member",
				);
				if (open === undefined) throw new Error("The form opens a member.");
				open.close_condition = {
					type: "always",
					doc_type: "FormActionCondition",
				};
			},
		});
		const operations = reading.forms.flatMap(
			(form) => form.form.caseOperations ?? [],
		);
		const create = operations.find(
			(one) => one.action === "create" && one.caseType === "member",
		);
		const close = operations.find((one) => one.action === "close");
		expect(close?.target).toEqual({ kind: "op", opUuid: create?.uuid });
		expect(close?.placement).toBeUndefined();
		expect(findingCodes(reading).filter((code) => code.startsWith(F))).toEqual(
			[],
		);
	});

	it("keeps a manual list's stored connection question through minting and a rebuild", async () => {
		const { doc } = memberFollowup();
		const reading = await readMenusOf(doc, (app) => {
			const second = actionsOf(app as unknown as AppJson).load_update_cases[1];
			if (!second) throw new Error("Expected the member load");
			Object.assign(second.case_index as Record<string, unknown>, {
				relationship: "question",
				relationship_question: "/data/age",
			});
		});
		expect(codesOf(reading)).toEqual([]);
		if (!reading.doc) throw new Error("Expected a read");
		const form = formNamed(reading.doc, "Under test");
		const field = Object.values(reading.doc.fields).find(
			(question) => question.id === "age",
		);
		expect(field).toBeDefined();
		expect(form.caseSelections?.[1]?.source).toMatchObject({
			under: { relationship: { question: field?.uuid } },
		});
		const wire = planFormCaseWire(reading.doc, form.uuid);
		expect(
			wire.kind === "advanced" && wire.actions.load_update_cases[1]?.case_index,
		).toMatchObject({
			relationship: "question",
			relationship_question: "/data/age",
		});
	});

	it("keeps a tag on a selection that writes no case and the following selection that uses it", async () => {
		const { doc } = memberFollowup();
		const reading = await readMenusOf(doc, (app) => {
			const loads = actionsOf(app as unknown as AppJson).load_update_cases;
			const [parent, own] = loads;
			if (parent === undefined || own === undefined)
				throw new Error("The form loads a parent and its own case.");
			const old = parent.case_tag as string;
			// HQ's page names a new load after the menu's case type, whatever the load's.
			parent.case_tag = "load_member0";
			const index = own.case_index as Record<string, unknown>;
			if (index.tag !== old)
				throw new Error("The own load names the parent's tag.");
			index.tag = "load_member0";
		});
		expect(codesOf(reading)).toEqual([]);
		if (!reading.doc) throw new Error("Expected a held read");
		const form = formNamed(reading.doc, "Under test");
		const [first, second] = formCaseSelections(reading.doc, form.uuid);
		expect(first?.tag).toBe("load_member0");
		expect(second?.source).toMatchObject({
			kind: "choose",
			under: { selection: first?.uuid, identifier: "parent" },
		});
		const wire = planFormCaseWire(reading.doc, form.uuid);
		expect(
			wire.kind === "advanced" &&
				wire.actions.load_update_cases[1]?.case_index.tag,
		).toBe("load_member0");
	});

	it("keeps independent selections for two forms in one menu", async () => {
		const { doc } = memberFollowup();
		const reading = await readMenusOf(doc, (app) => {
			const module = app.modules.find((one) =>
				one.forms.some((form) =>
					JSON.stringify(form.name).includes("Under test"),
				),
			);
			const form = module?.forms.find((one) =>
				JSON.stringify(one.name).includes("Under test"),
			);
			if (module === undefined || form === undefined)
				throw new Error("The app holds the form under test.");
			// A second form of the menu, as HQ's page copies one, whose own load chooses its case
			// with no parent first.
			const copy = JSON.parse(JSON.stringify(form)) as Record<string, unknown>;
			const attachments = app._attachments as Record<string, string>;
			const source = attachments[`${form.unique_id as string}.xml`] as string;
			copy.unique_id = "0123456789abcdef0123456789abcde0";
			copy.xmlns =
				"http://openrosa.org/formdesigner/0123456789ABCDEF0123456789ABCDE0";
			copy.name = { en: "Second" };
			attachments[`${copy.unique_id as string}.xml`] = source.replace(
				form.xmlns as string,
				copy.xmlns as string,
			);
			const loads = (
				copy.actions as { load_update_cases: Record<string, unknown>[] }
			).load_update_cases;
			const own = loads[loads.length - 1] as Record<string, unknown>;
			own.case_index = {
				doc_type: "CaseIndex",
				tag: "",
				reference_id: "parent",
				relationship: "child",
			};
			(
				copy.actions as { load_update_cases: Record<string, unknown>[] }
			).load_update_cases = [own];
			module.forms.push(copy);
		});
		expect(codesOf(reading)).toEqual([]);
		if (!reading.doc) throw new Error("Expected a held read");
		const original = formNamed(reading.doc, "Under test"),
			copy = formNamed(reading.doc, "Second");
		const originalSteps = formCaseSelections(reading.doc, original.uuid);
		const copySteps = formCaseSelections(reading.doc, copy.uuid);
		expect(originalSteps.map((step) => step.caseType)).toEqual([
			"household",
			"member",
		]);
		expect(copySteps.map((step) => step.caseType)).toEqual(["member"]);
		expect(copySteps[0]?.uuid).not.toBe(originalSteps[1]?.uuid);
		expect(copySteps[0]?.source).not.toHaveProperty("under");
		expect(originalSteps[1]?.source).toMatchObject({
			under: { selection: originalSteps[0]?.uuid },
		});
	});
});

describe("a chain through a basic menu", () => {
	function visitsUnderMembers() {
		// The Basic menu follows child connections. The Advanced form follows the
		// exact names in its own loads, even when those are the only type evidence.
		const followup = (name: string, caseType: string) => ({
			name,
			type: "followup" as const,
			fields: [
				f({
					kind: "text",
					id: "note",
					caseWrite: { caseType, property: "note" },
				}),
			],
		});
		return produce(
			buildDoc({
				caseTypes: [
					{ name: "household", properties: [] },
					{ name: "member", parent_type: "household", properties: [] },
					{ name: "visit", parent_type: "member", properties: [] },
				],
				modules: [
					{
						uuid: "chain-households",
						name: "Households",
						caseType: "household",
						forms: [
							{
								name: "Add household",
								type: "registration",
								fields: [
									f({
										kind: "text",
										id: "name",
										caseWrite: { caseType: "household", property: "case_name" },
									}),
								],
							},
						],
					},
					{
						uuid: "chain-members",
						name: "Members",
						caseType: "member",
						parentCaseModuleUuid: "chain-households",
						forms: [followup("Check member", "member")],
					},
					{
						uuid: "chain-visits",
						name: "Visits",
						caseType: "visit",
						parentCaseModuleUuid: "chain-members",
						forms: [followup("Review visit", "visit")],
					},
				],
			}),
			(draft) => {
				const visits = draft.modules[testUuid("chain-visits")];
				if (visits !== undefined) visits.heldKind = "advanced";
			},
		);
	}

	it("reads the chain of an advanced menu chosen under a basic menu with its own parent selection, where the selections are the only evidence of the parent types", async () => {
		const doc = visitsUnderMembers();
		// A first reading: nothing Nova holds tells it the parent types, so the
		// selections and the loads are all it has of them.
		const reading = await readMenusOf(doc, undefined, true, "first");
		expect(menuCodes(reading)).toEqual([]);
		const read = readDoc(reading);
		const named = (name: string) =>
			Object.values(read.modules).find((one) => one.name === name);
		expect(named("Visits")?.heldKind).toBe("advanced");
		expect(named("Members")?.parentCaseModuleUuid).toBe(
			named("Households")?.uuid,
		);
		expect(
			read.caseTypes?.find((type) => type.name === "member"),
		).toMatchObject({
			parent_type: "household",
		});
		expect(read.caseTypes?.find((type) => type.name === "visit")).toMatchObject(
			{
				relations: [{ identifier: "parent", targetType: "member" }],
			},
		);
		// A re-read of the app Nova holds keeps the parent its catalog declares.
		const held = await readMenusOf(doc);
		expect(menuCodes(held)).toEqual([]);
		expect(
			readDoc(held).caseTypes?.find((type) => type.name === "visit"),
		).toMatchObject({ parent_type: "member" });
		// The loads the reading's chain gives are the ones the source stores, tag by tag.
		const visitsUuid = named("Visits")?.uuid as string;
		const form = read.formOrder[visitsUuid]?.[0];
		const planned = planFormCaseWire(read, form as never);
		const visitsForm = reading.app.modules[2]?.forms[0];
		if (visitsForm === undefined) throw new Error("The source holds the form.");
		const stored = (
			visitsForm.actions as {
				load_update_cases: {
					case_tag: string;
					case_type: string;
					case_index?: { reference_id?: string; tag?: string };
				}[];
			}
		).load_update_cases;
		expect(
			planned.kind === "advanced" &&
				planned.actions.load_update_cases.map((load) => [
					load.case_tag,
					load.case_type,
					load.case_index?.reference_id,
					load.case_index?.tag,
				]),
		).toEqual(
			stored.map((load) => [
				load.case_tag,
				load.case_type,
				load.case_index?.reference_id,
				load.case_index?.tag,
			]),
		);
		expect(stored.map((load) => load.case_type)).toEqual([
			"household",
			"member",
			"visit",
		]);
	});

	it("keeps separate district checks for the earlier member and the selected visit", async () => {
		// Neither form saves district. Each ID must identify its row before
		// the reader can declare the property used by the second predicate.
		const reading = await readMenusOf(
			visitsUnderMembers(),
			(app) => {
				const visit = app.modules[2].forms[0];
				const files = app._attachments as Record<string, string>;
				const key = `${visit.unique_id as string}.xml`;
				const xml = parseXml(files[key]);
				const note = findOne(
					(node) =>
						node.name === "bind" && node.attribs.nodeset === "/data/note",
					xml.children,
				);
				if (!note) throw new Error("Expected the visit note.");
				const cases = "instance('casedb')/casedb/case";
				const session = "instance('commcaresession')/session/data";
				const east = (tag: string) =>
					`count(${cases}[@case_id = ${session}/case_id_${tag}][district = 'east']) > 0`;
				note.attribs.relevant = `${east("load_member1")} and ${east("load_visit2")}`;
				files[key] = serializeXml(xml);
			},
			true,
			"first",
		);
		expect(reading.outcome.defects).toEqual([]);
		expect(menuCodes(reading)).toEqual([]);
		const read = reading.doc;
		if (!read) throw new Error("Expected a first reading.");
		expect(
			read.caseTypes
				?.filter((type) => type.properties.some((p) => p.name === "district"))
				.map((type) => type.name)
				.sort(),
		).toEqual(["member", "visit"]);
		const form = formNamed(read, "Review visit");
		const [, member, visit] = formCaseSelections(read, form.uuid);
		expect(member.uuid).not.toBe(visit.uuid);
		const check = (caseType: string, selection: Uuid) => ({
			kind: "gt",
			left: count({
				kind: "cases",
				source: "casedb",
				where: [
					eq(prop(caseType, "case_id"), {
						kind: "session-datum",
						datum: { kind: "form-selection", selection },
					}),
					eq(prop(caseType, "district"), literal("east")),
				],
			}),
		});
		expect(read.fields[read.fieldOrder[form.uuid][0]]).toMatchObject({
			id: "note",
			relevant: {
				kind: "and",
				clauses: [check("member", member.uuid), check("visit", visit.uuid)],
			},
		});
	});
});

/** An open action of a member, its one index under `parent` to the action tagged `tag`. */
function memberOpen(
	tag: string,
	relationship: "child" | "extension",
): Record<string, unknown> {
	const condition = (type: string) => ({
		type,
		question: null,
		answer: null,
		operator: "=",
		doc_type: "FormActionCondition",
	});
	return {
		doc_type: "AdvancedOpenCaseAction",
		case_type: "member",
		case_tag: "open_member_0",
		name_update: {
			question_path: "/data/name",
			update_mode: "always",
			doc_type: "ConditionalCaseUpdate",
		},
		case_properties: {},
		repeat_context: "",
		case_indices: [
			{
				tag,
				reference_id: "parent",
				relationship,
				relationship_question: "",
				doc_type: "CaseIndex",
			},
		],
		open_condition: condition("always"),
		close_condition: condition("never"),
	};
}

describe("an open action's index beside the form's parent selection", () => {
	it.each([
		["a Text", "name"],
		["a Number", "age"],
		["a Single choice", "status"],
	] as const)(
		"holds a named link's relationship from %s answer under the text-or-choice answer entry",
		async (_kind, id) => {
			// HQ's build binds the index's relationship to the answer whatever the
			// question's type (`xform.py::XForm._create_casexml_advanced`).
			const { doc } = memberFollowup();
			const reading = await readCases(doc, {
				edit: (app) => {
					const actions = actionsOf(app);
					const opened = memberOpen(
						String(actions.load_update_cases[0]?.case_tag),
						"child",
					);
					opened.case_indices = [
						{
							tag: actions.load_update_cases[0]?.case_tag,
							reference_id: "host",
							relationship: "question",
							relationship_question: `/data/${id}`,
							doc_type: "CaseIndex",
						},
					];
					actions.open_cases = [opened];
				},
			});
			expect(actionFindings(reading)).toEqual([]);
			if (reading.whole?.kind !== "read")
				throw new Error(JSON.stringify(findingCodes(reading)));
			const held = reading.whole.draft.doc;
			const form = formNamed(held, "Under test");
			const field = held.fieldOrder[form.uuid].find(
				(uuid) => held.fields[uuid].id === id,
			);
			const create = form.caseOperations?.find(
				({ action }) => action === "create",
			);
			expect(create?.links).toMatchObject([
				{
					identifier: "host",
					targetType: "household",
					relationshipQuestion: field,
				},
			]);
			const claimed = [...reading.ctx.close().claims.records()]
				.filter(
					({ key, where }) =>
						where.includes("/open_cases/") &&
						(key === "schema:CaseIndex.relationship" ||
							key === "schema:CaseIndex.relationship_question"),
				)
				.map(({ key, entry }) => ({ key, entry }));
			expect(claimed).toEqual([
				{
					key: "schema:CaseIndex.relationship",
					entry: `${F}/advanced-open-relationship-from-text-or-choice-answer`,
				},
				{
					key: "schema:CaseIndex.relationship_question",
					entry: `${F}/advanced-open-relationship-from-text-or-choice-answer`,
				},
			]);
		},
	);

	it("retains two independent question-driven links on a conditional Advanced case creation", async () => {
		const { doc } = memberFollowup();
		const reading = await readMenusOf(doc, (app) => {
			const actions = actionsOf(app);
			const opened = memberOpen(
				String(actions.load_update_cases[0]?.case_tag),
				"child",
			);
			opened.open_condition = {
				type: "if",
				question: "/data/status",
				answer: "yes",
				operator: "=",
				doc_type: "FormActionCondition",
			};
			opened.case_indices = [
				{
					reference_id: "sponsor",
					tag: actions.load_update_cases[1]?.case_tag,
					relationship_question: "/data/name",
				},
				{
					reference_id: "referrer",
					tag: actions.load_update_cases[0]?.case_tag,
					relationship_question: "/data/owner_q",
				},
			].map((link) => ({
				...link,
				relationship: "question",
				doc_type: "CaseIndex",
			}));
			actions.open_cases = [opened];
		});
		expect(reading.outcome.defects).toEqual([]);
		expect(codesOf(reading)).toEqual([]);
		if (!reading.doc)
			throw new Error("Expected the question-driven links to read.");
		const held = reading.doc;
		const form = formNamed(held, "Under test");
		const fields = new Map(
			held.fieldOrder[form.uuid].map((uuid) => [held.fields[uuid].id, uuid]),
		);
		const create = form.caseOperations?.find(
			({ action }) => action === "create",
		);
		expect(create?.links).toMatchObject([
			{
				identifier: "sponsor",
				targetType: "member",
				relationshipQuestion: fields.get("name"),
			},
			{
				identifier: "referrer",
				targetType: "household",
				relationshipQuestion: fields.get("owner_q"),
			},
		]);
		const type = held.caseTypes?.find(({ name }) => name === create?.caseType);
		expect(type?.relations).toEqual(
			expect.arrayContaining([
				{ identifier: "sponsor", targetType: "member", relationship: "child" },
				{
					identifier: "sponsor",
					targetType: "member",
					relationship: "extension",
				},
				{
					identifier: "referrer",
					targetType: "household",
					relationship: "child",
				},
				{
					identifier: "referrer",
					targetType: "household",
					relationship: "extension",
				},
			]),
		);
		expect(create?.condition).toBeDefined();
		const wire = planFormCaseWire(held, form.uuid);
		expect(
			wire.kind === "advanced" && wire.actions.open_cases[0]?.case_indices,
		).toEqual(actionsOf(reading.app).open_cases[0]?.case_indices);
	});

	it("keeps the form's parent selection beside a parent index to another type or as an extension", async () => {
		// A follow-up chooses the member under the selected household. The
		// open action can independently write a different child or extension index.
		const { doc } = memberFollowup();
		for (const relationship of ["child", "extension"] as const) {
			const reading = await readMenusOf(doc, (app) => {
				const actions = actionsOf(app);
				const loads = actions.load_update_cases;
				// The member's own load as its parent, or the household load as an extension's.
				const tag = String(
					(relationship === "child" ? loads[loads.length - 1] : loads[0])
						?.case_tag,
				);
				actions.open_cases = [memberOpen(tag, relationship)];
			});
			expect(reading.outcome.defects, relationship).toEqual([]);
			expect(codesOf(reading), relationship).toEqual([]);
			if (!reading.doc) throw new Error("Expected a held read");
			const read = Object.values(reading.doc.modules);
			const members = read.find((menu) => menu.name === "Members");
			const households = read.find((menu) => menu.name === "Households");
			if (!members || !households)
				throw new Error("Expected the two case menus");
			const form = formNamed(reading.doc, "Under test");
			expect(form.type).toBe("followup");
			const selections = formCaseSelections(reading.doc, form.uuid);
			expect(selections).toHaveLength(2);
			const [household, member] = selections;
			if (!household || !member)
				throw new Error("Expected the two form selections");
			expect(household).toMatchObject({
				caseType: "household",
				source: { kind: "choose", module: households.uuid },
			});
			expect(member).toMatchObject({
				caseType: "member",
				source: {
					kind: "choose",
					module: members.uuid,
					under: { selection: household.uuid, identifier: "parent" },
				},
			});
			const create = form.caseOperations?.find(
				(operation) => operation.action === "create",
			);
			const targetType = relationship === "child" ? "member" : "household";
			expect(create?.links).toMatchObject([
				{ identifier: "parent", relationship, targetType },
			]);
			const wire = planFormCaseWire(reading.doc, form.uuid);
			const sourceIndices = actionsOf(reading.app).open_cases[0]?.case_indices;
			expect(
				wire.kind === "advanced" && wire.actions.open_cases[0]?.case_indices,
			).toEqual(sourceIndices);
		}
	});

	it("retains a registration linked to one selection of a different type", async () => {
		const { doc } = memberFollowup();
		const reading = await readMenusOf(doc, (app) => {
			const actions = actionsOf(app);
			const [household] = actions.load_update_cases;
			actions.load_update_cases = [household as Record<string, unknown>];
			actions.open_cases = [memberOpen(String(household?.case_tag), "child")];
		});
		expect(reading.outcome.defects).toEqual([]);
		expect(codesOf(reading)).toEqual([]);
		if (!reading.doc) throw new Error("Expected a held read");
		const form = formNamed(reading.doc, "Under test");
		expect(form.type).toBe("registration");
		const steps = formCaseSelections(reading.doc, form.uuid);
		expect(steps.map((step) => step.caseType)).toEqual(["household"]);
		const own = form.caseOperations?.find(
			(operation) => operation.action === "own",
		);
		const selected = steps[0];
		if (!selected) throw new Error("Expected the household choice");
		expect(own?.links).toMatchObject([
			{
				targetType: "household",
				target: {
					kind: "expression",
					expr: term({
						kind: "session-datum",
						datum: { kind: "form-selection", selection: selected.uuid },
					}),
				},
			},
		]);
	});
});

function menuCodes(reading: Awaited<ReturnType<typeof readMenusOf>>): string[] {
	return reading.findings.map((one) => one.code);
}
