/**
 * An advanced form read back from Nova's own emission.
 *
 * Contract: for a document whose menu Nova emits advanced (its kind held),
 * `readCaseManagement` over `expandDoc(D)` gives each form D's type, D's case
 * operations with the placements `planPlacements(D)` gives them (every tag
 * held, the canonical member of `unheld-placements-are-held`), the menu its
 * held kind, and the menu's parent selection the one chain its forms' loads
 * agree on. The plausible failures: a chain read as another parent
 * selection, a tag lost (a publish would rename a session value HQ's forms
 * read), an open action read as the registration's own case or the reverse.
 */
import fc from "fast-check";
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import type { BlueprintDoc, CaseOperation, Uuid } from "@/lib/domain";
import { matchAll } from "@/lib/domain/expression/builders";
import { projectedModulePreorder } from "@/lib/domain/moduleHierarchy";
import { advancedDocArbitrary } from "../../../__tests__/advancedDocArbitrary";
import {
	type AdvancedFixtureOptions,
	advancedFixture,
	chosen,
	HOUSEHOLDS,
	MEMBERS,
	OP,
	read,
	U,
} from "../../../__tests__/advancedPlacementFixture";
import { expandDoc } from "../../../expander";
import { planPlacements } from "../../../placement";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { READER_CANONICAL_CHOICES } from "../../assemble";
import {
	comparableOperations,
	docNames,
	docPaths,
	named,
	plannedOperations,
	readCases,
	readNames,
	readPaths,
} from "./caseReading";
import { readHqApp } from "./heldReading";

/** How many documents of `advancedDocArbitrary` the round trip reads. */
const ADVANCED_FUZZ_RUNS = 8;
let advancedFuzzDrawn: readonly BlueprintDoc[] | undefined;
/** The advanced fuzz documents, drawn once for the file at a fixed seed. */
function advancedFuzzDocs(): readonly BlueprintDoc[] {
	advancedFuzzDrawn ??= fc.sample(advancedDocArbitrary, {
		seed: 20261116,
		numRuns: ADVANCED_FUZZ_RUNS,
	});
	return advancedFuzzDrawn;
}

/** D's operations of a form, each with the placement the plan gives it. */
function written(doc: BlueprintDoc, formUuid: Uuid): unknown {
	const placements = planPlacements(doc, formUuid).placements;
	return (doc.forms[formUuid]?.caseOperations ?? []).map((operation) => {
		const planned = placements.get(operation.uuid);
		const { uuid: _uuid, id: _id, placement: _held, ...rest } = operation;
		return planned === undefined || planned.sharesWith !== undefined
			? rest
			: { ...rest, placement: planned.placement };
	});
}

const CASES: { name: string; options: AdvancedFixtureOptions }[] = [
	{
		name: "a follow-up of a chained menu that writes its own case",
		options: {
			formType: "followup",
			menu: "members",
			operations: (): CaseOperation[] => [
				{
					uuid: OP("own"),
					id: "member",
					action: "own",
					writes: [{ property: "age", value: read("age") }],
				},
			],
		},
	},
	{
		// Its own load writes and closes nothing, and its own arm is still the form's first change.
		name: "a follow-up whose own load changes nothing",
		options: {
			formType: "followup",
			menu: "members",
			operations: (): CaseOperation[] => [
				{ uuid: OP("own"), id: "member", action: "own" },
			],
		},
	},
	{
		name: "a follow-up that updates the parent it chose",
		options: {
			formType: "followup",
			menu: "members",
			operations: (): CaseOperation[] => [
				{
					uuid: OP("own"),
					id: "member",
					action: "own",
					writes: [{ property: "age", value: read("age") }],
				},
				{
					uuid: OP("parent"),
					id: "household",
					action: "update",
					caseType: "household",
					target: { kind: "expression", expr: chosen(HOUSEHOLDS) },
					writes: [{ property: "remark", value: read("name") }],
				},
			],
		},
	},
	{
		name: "a registration whose own case is its one open action, with a child in each row",
		options: {
			formType: "registration",
			operations: (): CaseOperation[] => [
				{ uuid: OP("own"), id: "household", action: "own", name: read("name") },
				{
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
				},
			],
		},
	},
	{
		// Two indexed open actions in one repeat: HQ's build nests each under its own
		// `case_<tag>`, so neither shares the row's block.
		name: "a registration with two indexed creates in one repeat",
		options: {
			formType: "registration",
			operations: (): CaseOperation[] => [
				{ uuid: OP("own"), id: "household", action: "own", name: read("name") },
				{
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
				},
				{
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
				},
			],
		},
	},
];

describe("an advanced form read back from Nova's own emission", () => {
	// The whole reading, its acceptance over the bound document included: the
	// plan is advanced, its loads and placements are the ones read, and the
	// actions it writes are the stored ones.
	for (const { name, options } of CASES)
		it(`reads ${name} whole, with no finding`, async () => {
			const { doc } = advancedFixture(options);
			const outcome = readHqApp(await inputFor(exportedBody(doc)));
			expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
		});
	for (const { name, options } of CASES)
		it(`reads ${name} into D's operations, each tag held`, async () => {
			const { doc, formUuid, moduleUuid } = advancedFixture(options);
			const reading = await readCases(doc);
			const form = reading.forms.find(
				(one) => one.form.name === doc.forms[formUuid]?.name,
			);
			if (form === undefined)
				throw new Error("The app holds the form under test.");
			expect(form.form.type).toBe(doc.forms[formUuid]?.type);
			const modules = new Map<string, string>();
			for (const module of reading.ctx.draft.modules)
				modules.set(module.uuid, module.module.name ?? "");
			for (const [uuid, module] of Object.entries(doc.modules))
				modules.set(uuid, module.name);
			const ops = (form.form.caseOperations ?? []).map(
				({ uuid: _uuid, id: _id, ...rest }) => rest,
			);
			const readOps = named(named(ops, readNames(form)), modules);
			// A link to an earlier operation of the form names it by its id.
			const opIds = (operations: readonly CaseOperation[]) =>
				new Map(
					operations.map((operation) => [operation.uuid, `op:${operation.id}`]),
				);
			expect(named(readOps, opIds(form.form.caseOperations ?? []))).toEqual(
				named(
					named(named(written(doc, formUuid), docNames(doc)), modules),
					opIds(doc.forms[formUuid]?.caseOperations ?? []),
				),
			);
			const menu = reading.ctx.draft.modules.find(
				(module) => module.module.name === doc.modules[moduleUuid]?.name,
			);
			expect(menu?.module.heldKind).toBe("advanced");
			expect(
				reading.findings.filter((one) =>
					one.code.startsWith("forms-and-case-writes/"),
				),
			).toEqual([]);
		});

	it("reads the question that names an opened case with no required of its own, as the canonical document holds it", async () => {
		// HQ's build writes `required="true()"` on the question an open action
		// names its case from, over whatever the question held; the reading
		// holds no required there, and neither does the canonical document.
		const registration = CASES.find(
			(one) =>
				one.name ===
				"a registration whose own case is its one open action, with a child in each row",
		);
		if (registration === undefined) throw new Error("No registration case.");
		const { doc } = advancedFixture(registration.options);
		const names = new Set(["name", "kid_name"]);
		const authored = produce(doc, (draft) => {
			for (const field of Object.values(draft.fields))
				if (names.has(field.id))
					(field as { required?: unknown }).required = matchAll();
		});
		expect(
			Object.values(authored.fields).filter((field) => "required" in field),
		).toHaveLength(2);
		const outcome = readHqApp(await inputFor(exportedBody(authored)));
		expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The export did not read.");
		const want = READER_CANONICAL_CHOICES.reduce(
			(current, choice) => choice.apply(current),
			authored,
		);
		const requiredOf = (held: BlueprintDoc) =>
			Object.values(held.fields)
				.filter((field) => "required" in field && field.required !== undefined)
				.map((field) => field.id)
				.sort();
		expect(requiredOf(want)).toEqual([]);
		expect(requiredOf(outcome.draft.doc)).toEqual(requiredOf(want));
	});

	// Each document is its own case: a reading of one, whole and by stage, is
	// half a second or more, and the draws are made once for the file.
	it.each(Array.from({ length: ADVANCED_FUZZ_RUNS }, (_, index) => index))(
		"reads every form of advanced fuzz document %i back into its operations, each tag held",
		async (index) => {
			const doc = advancedFuzzDocs()[index];
			if (doc === undefined)
				throw new Error(`No advanced fuzz document ${index}.`);
			const reading = await readCases(doc);
			expect(
				reading.findings.filter((one) =>
					one.code.startsWith("forms-and-case-writes/"),
				),
			).toEqual([]);
			const modules = new Map<string, string>();
			for (const [uuid, module] of Object.entries(doc.modules))
				modules.set(uuid, `menu:${module.name}`);
			for (const module of reading.ctx.draft.modules)
				modules.set(module.uuid, `menu:${module.module.name ?? ""}`);
			const docForms = projectedModulePreorder(doc).flatMap(
				(moduleUuid) => doc.formOrder[moduleUuid] ?? [],
			);
			expect(reading.forms.length).toBe(docForms.length);
			const withoutIds = (operations: readonly CaseOperation[]) =>
				operations.map(
					({ id: _id, ...rest }) => rest,
				) as unknown as CaseOperation[];
			reading.forms.forEach((form, formIndex) => {
				const formUuid = docForms[formIndex] as Uuid;
				const read = (form.form.caseOperations ??
					[]) as readonly CaseOperation[];
				expect(
					comparableOperations(withoutIds(read), readPaths(form), modules),
				).toEqual(
					comparableOperations(
						withoutIds(plannedOperations(doc, formUuid)),
						docPaths(doc, formUuid),
						modules,
					),
				);
			});
		},
	);

	it("draws advanced fuzz documents some form of which the export writes advanced", () => {
		expect(
			advancedFuzzDocs().some((doc) =>
				expandDoc(doc).modules.some((module) =>
					module.forms.some((form) => form.doc_type === "AdvancedForm"),
				),
			),
		).toBe(true);
	});

	// Whether a leaf menu's forms take its chain from the menus above it is a
	// fact of the source, never of the order the reading meets the menus in:
	// the same app with its leaf menu ahead of its middle menu reads the same.
	it.each([
		["its menus in chain order", false],
		["its leaf menu ahead of its middle menu", true],
	])(
		"reads a three-menu chain from its forms' loads with %s",
		async (_name, leafFirst) => {
			const columns = () =>
				caseListConfig([{ field: "case_name", header: "Name" }]);
			const followup = (name: string) => ({
				name,
				type: "followup" as const,
				fields: [f({ kind: "text", id: "remark" })],
			});
			const menus = [
				{
					uuid: "chain-households",
					name: "Households",
					caseType: "household",
					caseListConfig: columns(),
					forms: [followup("Visit")],
				},
				{
					uuid: "chain-members",
					name: "Members",
					caseType: "member",
					parentCaseModuleUuid: "chain-households",
					caseListConfig: columns(),
					forms: [followup("Check in")],
				},
				{
					uuid: "chain-checks",
					name: "Checks",
					caseType: "check",
					parentCaseModuleUuid: "chain-members",
					caseListConfig: columns(),
					forms: [followup("Review")],
				},
			];
			const remark = { name: "remark", label: "Remark" };
			const built = buildDoc({
				caseTypes: [
					{ name: "household", properties: [remark] },
					{ name: "member", parent_type: "household", properties: [remark] },
					{ name: "check", parent_type: "member", properties: [remark] },
				],
				modules: leafFirst ? [menus[0], menus[2], menus[1]] : menus,
			});
			const doc = editDoc(built, (doc) => {
				for (const key of ["chain-members", "chain-checks"])
					doc.modules[testUuid(key)] = {
						...doc.modules[testUuid(key)],
						heldKind: "advanced",
					};
			});
			const reading = await readCases(doc);
			expect(
				reading.findings.filter((one) =>
					one.code.startsWith("forms-and-case-writes/"),
				),
			).toEqual([]);
			const byName = (name: string) =>
				reading.ctx.draft.modules.find((module) => module.module.name === name);
			expect(byName("Checks")?.module.parentCaseModuleUuid).toBe(
				byName("Members")?.uuid,
			);
			expect(byName("Members")?.module.parentCaseModuleUuid).toBe(
				byName("Households")?.uuid,
			);
			const review = reading.forms.find((one) => one.form.name === "Review");
			expect(review?.form.caseSelections).toBeUndefined();
		},
	);

	it("reads the menu's parent selection from the chain its forms' loads agree on", async () => {
		const { doc } = advancedFixture({
			formType: "followup",
			menu: "members",
			operations: () => [
				{
					uuid: OP("own"),
					id: "member",
					action: "own",
					writes: [{ property: "age", value: read("age") }],
				},
			],
		});
		const reading = await readCases(doc);
		const byName = (name: string | undefined) =>
			reading.ctx.draft.modules.find((module) => module.module.name === name);
		const members = byName(doc.modules[MEMBERS]?.name);
		const households = byName(doc.modules[HOUSEHOLDS]?.name);
		expect(members?.module.parentCaseModuleUuid).toBe(households?.uuid);
	});
});
